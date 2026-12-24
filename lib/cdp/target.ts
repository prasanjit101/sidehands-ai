// Contract for the debugger-backed target of one assigned tab (spec §6.4).
// Implemented by lib/cdp/driver.ts; consumed by snapshot, actions, script runner, and WebMCP bridge.

import type { Glow } from './glow';

export type CdpListener = (method: string, params: any, sessionId?: string) => void;

export interface CdpTarget {
  readonly tabId: number;
  readonly attached: boolean;
  /** Increments on every main-frame document change; invalidates refs and contexts (spec §8.1). */
  readonly documentEpoch: number;
  readonly mainFrameId: string | null;
  /** Last known main-frame URL. */
  readonly url: string;
  /**
   * Send a CDP command to this tab only (or to a flattened child session for OOPIFs).
   * Rejects when detached. Never targets another tab.
   */
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Subscribe to CDP events from this tab (and its child sessions). Returns unsubscribe. */
  on(listener: CdpListener): () => void;
  /**
   * False while the run may not send effects: paused for the user, suspended while a lifecycle event is classified,
   * or fenced off (spec §4.1, §10). Set by the session controller. Absent means always open.
   */
  readonly dispatchOpen?: () => boolean;
}

/**
 * True when an action must not start dispatching now: Stop, or a pause that began during its own awaits (spec §10).
 * Checked as the last step before input, navigation, or page code is sent; the tools layer gates before that.
 */
export function held(t: CdpTarget, signal: AbortSignal): boolean {
  return signal.aborted || t.dispatchOpen?.() === false;
}

/**
 * The top document's sticky user activation, read in an isolated world, where the page cannot redefine
 * navigator.userActivation; undefined when it can't be read that way. Reading it grants nothing (no userGesture).
 * ponytail: a new isolated world per read (they go with the document); cache it per document epoch if reads get hot.
 */
export async function stickyActivation(t: CdpTarget): Promise<boolean | undefined> {
  try {
    const world = await t.send('Page.createIsolatedWorld', { frameId: t.mainFrameId, worldName: 'sidehands-activation' });
    const contextId = world?.executionContextId;
    if (typeof contextId !== 'number') return undefined;
    const r = await t.send('Runtime.evaluate', { expression: 'navigator.userActivation.hasBeenActive', contextId, returnByValue: true, silent: true });
    return typeof r?.result?.value === 'boolean' ? r.result.value : undefined;
  } catch {
    return undefined;
  }
}

/** High-level signals the driver raises to the session controller. */
export type TargetSignal =
  | {
      type: 'navigated';
      url: string;
      epoch: number;
      sameDocument: boolean;
      /** True when no agent action or page script requested it (omnibox, user back button). */
      userInitiated: boolean;
    }
  | {
      type: 'dialog';
      dialogType: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
      message: string;
      defaultPrompt?: string;
      url: string;
      /** alert dialogs are accepted by the driver and only reported (spec §2). */
      autoHandled: boolean;
    }
  /**
   * The page asked for a new tab or window with a user gesture (Page.windowOpen on any frame of this tab), so one
   * opened, and Chrome made it the active tab (Phase 0 P8). The agent never controls it (spec §9.4, A17).
   */
  | { type: 'popup'; url: string }
  /** The page opened a file chooser; the driver intercepted it, so nothing was shown (spec §3.2). Uploads need the user. */
  | { type: 'file_chooser' }
  | { type: 'detached'; reason: string };

export interface ConsoleEntry {
  level: 'error' | 'warning';
  text: string;
  url?: string;
  at: number;
}

export interface TabTarget extends CdpTarget {
  /** The glow around the page: the agent works in it, waits for the user, or neither (spec §14). detach() removes it. */
  setGlow(glow: Glow | null): void;
  /** Idempotent. Releases all listeners. */
  detach(): Promise<void>;
  /** Respond to the currently open confirm/prompt/beforeunload dialog. */
  handleDialog(accept: boolean, promptText?: string): Promise<void>;
  /** Tell the driver the next main-frame navigation is agent-caused (navigate tool, clicks). */
  expectNavigation(windowMs?: number): void;
  /**
   * True when this tab is the active tab of a focused window: the user is looking at it. The leave-page guard needs it
   * because Chrome activates a *background* tab to show a beforeunload prompt (Phase 0 P8, spec §3.2). Not from the
   * page: `Emulation.setFocusEmulationEnabled` makes even a hidden tab report `visible` and `hasFocus()`.
   */
  inFront(): Promise<boolean>;
  /**
   * False only while the tab shows a document that had no user activation when this attachment began, and no step the
   * user did since: anything done on it was the agent's, so it holds none of the user's unsaved input and its
   * leave-page guard may be removed (status.md A1). True for the document the user had interacted with, and when that
   * could not be read. ponytail: input the user gives the tab outside a card (switching to it mid-turn) is not seen; a
   * "user input" signal from the driver would cover that if it ever matters.
   */
  readonly userTouched: boolean;
  /** The user had the tab in hand (a card answered "completed", or Resume): the document it shows now counts as touched. */
  userActed(): void;
  /** Recent errors/warnings, oldest first, bounded. */
  consoleEntries(): ConsoleEntry[];
}
