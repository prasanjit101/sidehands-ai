import { describe, expect, test } from 'vitest';
import { classifyDisconnect, closeAction, type LifecycleInput } from '../../lib/session/lifecycle';
import { UNCLASSIFIED_PANEL_CLOSE } from '../../lib/shared/limits';

const A = 1;
const B = 2;
const C = 3;
const W1 = 10;
const W2 = 20;

const connected = (tabId: number, at: number): LifecycleInput => ({ kind: 'panel_connected', tabId, at });
const disconnected = (tabId: number, at: number): LifecycleInput => ({ kind: 'panel_disconnected', tabId, at });
const closed = (tabId: number | undefined, windowId: number, at: number): LifecycleInput => ({
  kind: 'panel_closed_event',
  tabId,
  windowId,
  at,
});
const activated = (tabId: number, windowId: number, at: number): LifecycleInput => ({ kind: 'tab_activated', tabId, windowId, at });
const removed = (tabId: number, at: number, windowClosing = false): LifecycleInput => ({ kind: 'tab_removed', tabId, windowClosing, at });

const ACTIVE = { exists: true, active: true, windowId: W1 };
const BACKGROUND = { exists: true, active: false, windowId: W1 };
const GONE = { exists: false, active: false };

describe('tab switching never stops the task (A01, A03, A08)', () => {
  test('A01: switching A→B hides A', () => {
    const h = [connected(A, 0), activated(B, W1, 100), disconnected(A, 101)];
    expect(classifyDisconnect(A, h, BACKGROUND)).toBe('hidden');
    expect(closeAction('hidden', 'stop')).toBe('none');
  });

  test('A03: switch and return before the disconnect is processed is still hidden', () => {
    const h = [connected(A, 0), activated(B, W1, 100), disconnected(A, 101), activated(A, W1, 200), connected(A, 201)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('hidden');
  });

  test('activation delivered just after the disconnect it caused is hidden', () => {
    const h = [connected(A, 0), disconnected(A, 100), activated(B, W1, 105)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('hidden');
  });

  test('A08: repeated switches with onClosed fired on every hide never classify as a close', () => {
    const h: LifecycleInput[] = [connected(A, 0)];
    for (let i = 1; i <= 5; i++) {
      const t = i * 1000;
      h.push(activated(i % 2 ? B : C, W1, t), closed(A, W1, t + 1), disconnected(A, t + 1));
      // Classified while still away…
      expect(classifyDisconnect(A, h, BACKGROUND)).toBe('hidden');
      // …and as if processed after the user already came back.
      expect(classifyDisconnect(A, h, ACTIVE)).toBe('hidden');
      expect(closeAction(classifyDisconnect(A, h, ACTIVE), 'stop')).toBe('none');
      h.push(activated(A, W1, t + 500), connected(A, t + 501));
    }
  });

  test('A is in the background at re-query even though no activation was recorded yet', () => {
    expect(classifyDisconnect(A, [connected(A, 0), disconnected(A, 50)], BACKGROUND)).toBe('hidden');
  });

  test('tab moved to another window is hidden', () => {
    const h: LifecycleInput[] = [
      connected(A, 0),
      { kind: 'tab_moved_window', tabId: A, windowId: W2, at: 50 },
      disconnected(A, 50),
      activated(A, W2, 51),
    ];
    expect(classifyDisconnect(A, h, { exists: true, active: true, windowId: W2 })).toBe('hidden');
  });

  test('A10: a panel that reconnects right after disconnecting was not closed', () => {
    const reload = [connected(A, 0), disconnected(A, 100), connected(A, 150)];
    expect(classifyDisconnect(A, reload, ACTIVE)).toBe('hidden');
    expect(closeAction(classifyDisconnect(A, reload, ACTIVE), 'stop')).toBe('none');
    // Another tab's panel connecting is not A coming back.
    expect(classifyDisconnect(A, [connected(A, 0), disconnected(A, 100), connected(B, 150)], ACTIVE)).toBe('unclassified');
    // A reconnect long after the disconnect is a reopen, not evidence about the disconnect.
    expect(classifyDisconnect(A, [connected(A, 0), disconnected(A, 100), connected(A, 60_000)], ACTIVE)).toBe('unclassified');
  });

  test('tab replaced (prerender/instant) is hidden, not closed', () => {
    const h: LifecycleInput[] = [connected(A, 0), { kind: 'tab_replaced', addedTabId: 99, removedTabId: A, at: 50 }, disconnected(A, 50)];
    expect(classifyDisconnect(A, h, GONE)).toBe('hidden');
  });

  test('unknown window: an activation anywhere errs toward hidden', () => {
    const h = [connected(A, 0), activated(C, W2, 50), closed(A, W2, 50), disconnected(A, 50)];
    // onClosed tells us A's window is W2 here, so C's activation there hides A.
    expect(classifyDisconnect(A, h, { exists: true, active: true })).toBe('hidden');
    const noWindowInfo = [connected(A, 0), activated(C, W2, 50), disconnected(A, 50)];
    expect(classifyDisconnect(A, noWindowInfo, { exists: true, active: true })).toBe('hidden');
  });
});

describe('explicit close (spec §3.4, §4.1)', () => {
  test('onClosed for A while A is the active tab is an explicit close and stops', () => {
    const h = [connected(A, 0), closed(A, W1, 50), disconnected(A, 50)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('explicit_close');
    expect(closeAction('explicit_close', 'pause')).toBe('stop');
  });

  test('onClosed delivered just after the disconnect still counts', () => {
    const h = [connected(A, 0), disconnected(A, 50), closed(A, W1, 52)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('explicit_close');
  });

  test('a switch earlier in the same panel view does not mask a later explicit close', () => {
    const h = [connected(A, 0), activated(B, W1, 10), activated(A, W1, 20), closed(A, W1, 100), disconnected(A, 100)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('explicit_close');
  });

  test('an explicit close is still a close when the user reopens the panel right away', () => {
    const h = [connected(A, 0), closed(A, W1, 100), disconnected(A, 100), connected(A, 300)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('explicit_close');
  });

  test('A08: an onClosed fired by an earlier tab switch in the same panel view is not a later close', () => {
    // Panel survived a switch away and back; it disconnects a minute later for another reason.
    const stale = [connected(A, 0), activated(B, W1, 100), closed(A, W1, 101), activated(A, W1, 200), disconnected(A, 60_000)];
    expect(classifyDisconnect(A, stale, ACTIVE)).toBe('unclassified');
    expect(closeAction(classifyDisconnect(A, stale, ACTIVE), 'pause')).toBe('pause');
    // A fresh onClosed after the return still counts.
    const fresh = [...stale.slice(0, -1), closed(A, W1, 60_000), disconnected(A, 60_000)];
    expect(classifyDisconnect(A, fresh, ACTIVE)).toBe('explicit_close');
  });

  test('switching tabs in another window does not hide A', () => {
    const h = [connected(A, 0), activated(C, W2, 50), closed(A, W1, 50), disconnected(A, 50)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('explicit_close');
    // Window derived from history when the caller doesn't pass it.
    const h2 = [activated(A, W1, 0), connected(A, 1), activated(C, W2, 50), closed(A, W1, 50), disconnected(A, 50)];
    expect(classifyDisconnect(A, h2, { exists: true, active: true })).toBe('explicit_close');
  });

  test('a tab switch long after the disconnect is not correlated with it', () => {
    const h = [connected(A, 0), closed(A, W1, 50), disconnected(A, 50), activated(B, W1, 60_000)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('explicit_close');
  });

  test('onClosed for another tab, without a tab, or from an earlier panel view is not an explicit close', () => {
    expect(classifyDisconnect(A, [connected(A, 0), closed(B, W1, 50), disconnected(A, 50)], ACTIVE)).toBe('unclassified');
    expect(classifyDisconnect(A, [connected(A, 0), closed(undefined, W1, 50), disconnected(A, 50)], ACTIVE)).toBe(
      'unclassified',
    );
    const earlierView = [connected(A, 0), closed(A, W1, 5), disconnected(A, 5), connected(A, 10), disconnected(A, 90)];
    expect(classifyDisconnect(A, earlierView, ACTIVE)).toBe('unclassified');
  });
});

describe('tab closure stops the task (A06, window close)', () => {
  test('A06: background tab A closed while working on B', () => {
    const h = [connected(A, 0), activated(B, W1, 10), removed(A, 500), disconnected(A, 500)];
    expect(classifyDisconnect(A, h, GONE)).toBe('tab_closed');
    expect(closeAction('tab_closed', 'pause')).toBe('stop');
  });

  test('closing the window containing A', () => {
    const h = [connected(A, 0), closed(A, W1, 50), disconnected(A, 50), removed(A, 51, true)];
    expect(classifyDisconnect(A, h, GONE)).toBe('tab_closed');
  });

  test('tab gone at re-query before its removal event arrived', () => {
    expect(classifyDisconnect(A, [connected(A, 0), disconnected(A, 50)], GONE)).toBe('tab_closed');
  });

  test('A07: closing unrelated tab B is not a close of A', () => {
    const h = [connected(A, 0), removed(B, 40), disconnected(A, 50)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('unclassified');
  });
});

describe('unclassified disconnects use the decided fallback', () => {
  test('no correlating signal is unclassified and follows the policy', () => {
    const h = [connected(A, 0), disconnected(A, 50)];
    expect(classifyDisconnect(A, h, ACTIVE)).toBe('unclassified');
    expect(closeAction('unclassified', 'pause')).toBe('pause');
    expect(closeAction('unclassified', 'stop')).toBe('stop');
    expect(closeAction('unclassified')).toBe(UNCLASSIFIED_PANEL_CLOSE);
  });

  test('empty history or no recorded disconnect is classified as of now', () => {
    expect(classifyDisconnect(A, [], ACTIVE)).toBe('unclassified');
    expect(classifyDisconnect(A, [connected(A, 0), closed(A, W1, 50)], ACTIVE)).toBe('explicit_close');
  });
});
