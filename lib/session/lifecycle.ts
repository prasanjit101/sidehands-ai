// Sidebar close classification (spec §4.1). Pure over the lifecycle history the controller records
// in arrival order and processes serially per session. Hide-vs-close is a release gate: when the
// signals disagree, the classifier errs toward 'hidden' — never silently stop on a tab switch (A08).
// Signal table and rationale: docs/implementation/session-state-lifecycle-grants.md.

import { UNCLASSIFIED_PANEL_CLOSE } from '../shared/limits';

export type LifecycleInput =
  | { kind: 'panel_connected'; tabId: number; at: number }
  | { kind: 'panel_disconnected'; tabId: number; at: number }
  | { kind: 'panel_closed_event'; tabId?: number; windowId: number; at: number } // chrome.sidePanel.onClosed
  | { kind: 'tab_activated'; tabId: number; windowId: number; at: number }
  | { kind: 'tab_removed'; tabId: number; windowClosing: boolean; at: number }
  | { kind: 'tab_replaced'; addedTabId: number; removedTabId: number; at: number }
  | { kind: 'tab_moved_window'; tabId: number; windowId: number; at: number };

export type CloseClassification = 'hidden' | 'explicit_close' | 'tab_closed' | 'unclassified';

type Activation = Extract<LifecycleInput, { kind: 'tab_activated' }>;

/**
 * How long after a panel disconnect its correlated signals (tabs.onActivated, sidePanel.onClosed, the
 * panel reconnecting) may still arrive. Only events within it count as "after" the disconnect, so the
 * controller classifies once this long after the disconnect (spec §4.1: suspend side effects while
 * resolving), not immediately.
 * ponytail: fixed allowance; tune from Phase 0 traces.
 */
export const DISCONNECT_SKEW_MS = 1_000;

/**
 * Classify the latest `panel_disconnected` for `tabId` (if none is recorded, the disconnect is taken
 * to be "now", after every event). `tabState` must be re-queried (tabs.get) when classifying;
 * `windowId` is the tab's current window when known.
 */
export function classifyDisconnect(
  tabId: number,
  history: LifecycleInput[],
  tabState: { exists: boolean; active: boolean; windowId?: number },
): CloseClassification {
  // Tab IDs are never reused within a browser session, so these hold regardless of when they happened.
  if (history.some((e) => e.kind === 'tab_removed' && e.tabId === tabId)) return 'tab_closed';
  if (history.some((e) => e.kind === 'tab_replaced' && e.removedTabId === tabId)) return 'hidden';
  if (!tabState.exists) return 'tab_closed';
  // Only the active tab's panel is visible, so a background tab's panel went away by being hidden.
  if (!tabState.active) return 'hidden';

  const isOwn = (kind: LifecycleInput['kind']) => (e: LifecycleInput) => e.kind === kind && 'tabId' in e && e.tabId === tabId;
  const found = history.findLastIndex(isOwn('panel_disconnected'));
  const disc = found < 0 ? history.length : found;
  const discAt = history[disc]?.at ?? Infinity;

  // The panel view's lifetime: from its last connect before the disconnect up to the disconnect…
  const before = history.slice(history.slice(0, disc).findLastIndex(isOwn('panel_connected')) + 1, disc);
  // …plus events delivered just after it (skew).
  const after = history.slice(disc + 1).filter((e) => e.at - discAt <= DISCONNECT_SKEW_MS);
  const view = [...before, ...after];

  if (view.some(isOwn('tab_moved_window'))) return 'hidden';

  // Deactivation adjacent to the disconnect (no re-activation of the tab in between) means hidden,
  // even if the user has since returned (A03/A08). Unknown window: any window counts (errs to hidden).
  const win = tabState.windowId ?? lastWindowOf(tabId, history);
  const inWin = (e: LifecycleInput): e is Activation =>
    e.kind === 'tab_activated' && (win === undefined || e.windowId === win);
  const lastBefore = before.filter(inWin).at(-1);
  const firstAfter = after.find(inWin);
  if ((lastBefore && lastBefore.tabId !== tabId) || (firstAfter && firstAfter.tabId !== tabId)) return 'hidden';

  // onClosed for this tab while it is the active, existing tab: since A last became active in its
  // window (an earlier one belonged to a hide, A08), or just after the disconnect.
  const sinceActive = before.slice(before.findLastIndex(inWin) + 1);
  if ([...sinceActive, ...after].some((e) => e.kind === 'panel_closed_event' && e.tabId === tabId)) {
    return 'explicit_close';
  }

  // A's panel came straight back with no close signal (view reload, crash recovery): not closed (A10).
  if (after.some(isOwn('panel_connected'))) return 'hidden';
  return 'unclassified';
}

function lastWindowOf(tabId: number, history: LifecycleInput[]): number | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const e = history[i]!;
    if ((e.kind === 'tab_activated' || e.kind === 'tab_moved_window' || e.kind === 'panel_closed_event') && e.tabId === tabId) {
      return e.windowId;
    }
  }
  return undefined;
}

/**
 * What the controller does with a classification (spec §2, §3.4, §4.1). `policy` is the decided
 * fallback for a close that cannot be classified (UNCLASSIFIED_PANEL_CLOSE, 'pause' until Phase 0).
 */
export function closeAction(
  c: CloseClassification,
  policy: 'pause' | 'stop' = UNCLASSIFIED_PANEL_CLOSE,
): 'none' | 'pause' | 'stop' {
  if (c === 'hidden') return 'none';
  if (c === 'unclassified') return policy;
  return 'stop'; // tab_closed, explicit_close
}
