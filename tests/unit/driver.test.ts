import { diagSnapshot } from '../../lib/shared/diag';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { attachPassiveTarget, attachTabTarget, frameSession } from '../../lib/cdp/driver';
import { startRecorder } from '../../lib/cdp/recorder';
import type { RecordedEvent } from '../../lib/session/recorded-steps';
import type { TabTarget, TargetSignal } from '../../lib/cdp/target';
import { LIMITS } from '../../lib/shared/limits';

// A fake chrome.debugger: records commands, lets the test emit CDP events and detaches.
function fakeDebugger() {
  const events = new Set<(...a: any[]) => void>();
  const detaches = new Set<(...a: any[]) => void>();
  const sent: { target: any; method: string; params?: any }[] = [];
  const api = {
    attach: vi.fn(async (_t: unknown, _v: string) => {}),
    detach: vi.fn(async (_t: unknown) => {}),
    sendCommand: vi.fn(async (target: any, method: string, params?: any) => {
      sent.push({ target, method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN', url: 'https://a.test/start' } } };
      return {};
    }),
    onEvent: { addListener: (f: any) => events.add(f), removeListener: (f: any) => events.delete(f) },
    onDetach: { addListener: (f: any) => detaches.add(f), removeListener: (f: any) => detaches.delete(f) },
  };
  (fakeBrowser as any).debugger = api;
  return {
    api,
    sent,
    emit: (source: object, method: string, params: object) => [...events].forEach((f) => f(source, method, params)),
    detach: (source: object, reason: string) => [...detaches].forEach((f) => f(source, reason)),
    listenerCount: () => events.size + detaches.size,
  };
}

const TAB = 11;
const main = (url: string, extra: object = {}) => ({ frame: { id: 'MAIN', loaderId: 'L', url, ...extra }, type: 'Navigation' });

let dbg: ReturnType<typeof fakeDebugger>;
let signals: TargetSignal[];
let targets: TabTarget[];
beforeEach(() => {
  dbg = fakeDebugger();
  signals = [];
  targets = [];
});
afterEach(async () => {
  for (const t of targets) await t.detach();
});
const attach = async () => {
  const t = await attachTabTarget(TAB, (s) => signals.push(s));
  targets.push(t);
  return t;
};

describe('attachTabTarget', () => {
  test('attaches protocol 1.3 to the given tab only and enables the background-safe domains', async () => {
    const t = await attach();
    expect(dbg.api.attach).toHaveBeenCalledWith({ tabId: TAB }, '1.3');
    const methods = dbg.sent.map((s) => s.method);
    for (const m of ['Page.enable', 'Runtime.enable', 'DOM.enable', 'Log.enable', 'Page.setLifecycleEventsEnabled', 'Emulation.setFocusEmulationEnabled', 'Target.setAutoAttach']) {
      expect(methods).toContain(m);
    }
    expect(methods).not.toContain('Page.bringToFront');
    expect(dbg.sent.every((s) => s.target.tabId === TAB)).toBe(true);
    expect(dbg.sent.find((s) => s.method === 'Target.setAutoAttach')?.params).toMatchObject({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    expect(t).toMatchObject({ tabId: TAB, attached: true, mainFrameId: 'MAIN', url: 'https://a.test/start' });
  });

  test('a refused frame attach is logged without the page address', async () => {
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation(async (target: any, method: string, params?: any): Promise<any> => {
      if (method === 'Target.setAutoAttach') throw new Error('Cannot access "https://secret.example/o\'brien?id=7"');
      return base(target, method, params);
    });
    await attach();
    const logged = diagSnapshot().findLast((d) => d.kind === 'cdp.auto_attach_failed')!;
    expect(String(logged.data?.error)).toContain('Cannot access');
    expect(String(logged.data?.error)).not.toMatch(/secret|brien/);
  });

  test('a failed attach throws and leaves no listeners behind', async () => {
    dbg.api.attach.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
    await expect(attach()).rejects.toThrow('chrome://');
    expect(dbg.listenerCount()).toBe(0);
    expect(dbg.api.detach).not.toHaveBeenCalled();
  });

  test('the diagnostics keep the browser\'s refusal without the page address in it', async () => {
    dbg.api.attach.mockRejectedValueOnce(new Error('Cannot access contents of url "https://secret.example/p?id=7".'));
    await expect(attach()).rejects.toThrow('secret.example');
    const logged = diagSnapshot().findLast((d) => d.kind === 'cdp.attach_failed')!;
    expect(String(logged.data?.error)).toContain('Cannot access contents of url');
    expect(JSON.stringify(logged)).not.toContain('secret.example');
  });
});

// status.md A1: a page the user interacted with before the attach may hold their unsaved input, so its leave-page guard
// is kept. Read once, at attach, where the page cannot fake it; every later document is the agent's.
describe('userTouched (status.md A1)', () => {
  const activation = (value: unknown) => {
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation(async (target: any, method: string, params?: any): Promise<any> => {
      if (method === 'Page.createIsolatedWorld') return value === 'hang' ? new Promise(() => {}) : { executionContextId: 5 };
      if (params?.contextId === 5) return { result: { value } };
      return base(target, method, params);
    });
  };

  test('a page with user activation at attach is touched until the tab shows another document', async () => {
    activation(true);
    const t = await attach();
    expect(t.userTouched).toBe(true);
    t.expectNavigation(); // the agent's navigate
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/next'));
    expect(t.userTouched).toBe(false);
  });

  test('a page nobody interacted with is not touched', async () => {
    activation(false);
    expect((await attach()).userTouched).toBe(false);
  });

  // Review finding: a pause hands the tab to the user (a login, "do that step yourself"); the page may then hold their input.
  test('a step the user did on the tab makes the page it shows theirs, until the next document', async () => {
    activation(false);
    const t = await attach();
    t.userActed();
    expect(t.userTouched).toBe(true);
    t.expectNavigation(); // the agent's navigate
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/next'));
    expect(t.userTouched).toBe(false);
  });

  // Security review: a document the user opened themselves (omnibox, back button) is theirs, card or no card.
  test('a document the user navigated to is theirs; one the agent or the page navigated to is not', async () => {
    activation(false);
    const t = await attach();
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/typed'));
    expect(t.userTouched).toBe(true);
    t.expectNavigation();
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/agent'));
    expect(t.userTouched).toBe(false);
    dbg.emit({ tabId: TAB }, 'Page.frameRequestedNavigation', { frameId: 'MAIN', url: 'https://a.test/redirect', disposition: 'currentTab' });
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/redirect'));
    expect(t.userTouched).toBe(false);
  });

  test('a document that replaced the page while its activation was read counts as touched', async () => {
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation(async (target: any, method: string, params?: any): Promise<any> => {
      if (method === 'Page.createIsolatedWorld') {
        dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/redirected'));
        return { executionContextId: 5 };
      }
      if (params?.contextId === 5) return { result: { value: false } };
      return base(target, method, params);
    });
    expect((await attach()).userTouched).toBe(true);
  });

  test('an activation that cannot be read counts as touched, and a page that never answers does not hold up the attach', async () => {
    activation('yes');
    expect((await attach()).userTouched).toBe(true);
    activation('hang');
    const started = Date.now();
    expect((await attach()).userTouched).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('navigation and epochs', () => {
  // Epochs are one sequence across attachments and tabs (below), so each test reads the epoch it started at.
  test('main-frame document changes bump the epoch; subframes and other tabs do not', async () => {
    const t = await attach();
    const e0 = t.documentEpoch;
    dbg.emit({ tabId: 99 }, 'Page.frameNavigated', main('https://other.test/'));
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', { frame: { id: 'SUB', parentId: 'MAIN', url: 'https://ads.test/' } });
    expect(t.documentEpoch).toBe(e0);
    expect(signals).toEqual([]);

    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/next', { urlFragment: '#top' }));
    expect(t.documentEpoch).toBe(e0 + 1);
    expect(t.url).toBe('https://a.test/next#top');
    expect(signals).toEqual([{ type: 'navigated', url: 'https://a.test/next#top', epoch: e0 + 1, sameDocument: false, userInitiated: true }]);
  });

  test('renderer-requested and agent-expected navigations are not user-initiated', async () => {
    const t = await attach();
    const e0 = t.documentEpoch;
    dbg.emit({ tabId: TAB }, 'Page.frameRequestedNavigation', { frameId: 'MAIN', url: 'https://a.test/link', disposition: 'currentTab', reason: 'anchorClick' });
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/link'));
    t.expectNavigation(1_000);
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/typed'));
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/omnibox')); // expectation was consumed
    expect(signals.map((s) => s.type === 'navigated' && s.userInitiated)).toEqual([false, false, true]);
    expect(t.documentEpoch).toBe(e0 + 3);
  });

  // Spec §8.1, §9.6.3 (regression): the controller detaches while idle and re-attaches for the next turn. Epochs restarted
  // at 0 on every attach, so a page tool or record bound to an epoch before a navigation matched again afterwards.
  test('a re-attach never reuses an epoch from an earlier attachment of the tab', async () => {
    const first = await attach();
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/next'));
    const seen = new Set([first.documentEpoch - 1, first.documentEpoch]);
    await first.detach();
    const second = await attach(); // navigations while detached are never observed
    expect(seen.has(second.documentEpoch)).toBe(false);
    expect(second.documentEpoch).toBeGreaterThan(first.documentEpoch);
  });

  // Review of the helper-tab change (spec §3.7): a run moves between tabs, so a ref or a card from one tab must never
  // match the document of another.
  test('two tabs never share a document epoch', async () => {
    const a = await attachTabTarget(501, () => {});
    const b = await attachTabTarget(502, () => {});
    targets.push(a, b);
    expect(b.documentEpoch).not.toBe(a.documentEpoch);
  });

  test('same-document navigations keep the epoch; only history traversal can be the user', async () => {
    const t = await attach();
    const e0 = t.documentEpoch;
    dbg.emit({ tabId: TAB }, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://a.test/spa/2', navigationType: 'historyApi' });
    dbg.emit({ tabId: TAB }, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://a.test/spa/1', navigationType: 'other' });
    expect(t.documentEpoch).toBe(e0);
    expect(t.url).toBe('https://a.test/spa/1');
    expect(signals).toEqual([
      { type: 'navigated', url: 'https://a.test/spa/2', epoch: e0, sameDocument: true, userInitiated: false },
      { type: 'navigated', url: 'https://a.test/spa/1', epoch: e0, sameDocument: true, userInitiated: true },
    ]);
  });
});

describe('dialogs (spec §4, A17)', () => {
  test('alerts are accepted automatically and reported', async () => {
    await attach();
    dbg.emit({ tabId: TAB }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Saved!', url: 'https://a.test/', hasBrowserHandler: true });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(dbg.sent.find((s) => s.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: true });
    expect(signals[0]).toMatchObject({ type: 'dialog', dialogType: 'alert', message: 'Saved!', autoHandled: true });
  });

  test('confirm waits for the user; handleDialog answers once', async () => {
    const t = await attach();
    dbg.emit({ tabId: TAB }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?', url: 'https://a.test/' });
    expect(signals).toEqual([{ type: 'dialog', dialogType: 'confirm', message: 'Delete?', defaultPrompt: undefined, url: 'https://a.test/', autoHandled: false }]);
    expect(dbg.sent.some((s) => s.method === 'Page.handleJavaScriptDialog')).toBe(false);
    await t.handleDialog(false);
    await t.handleDialog(true); // nothing open any more: no second command
    expect(dbg.sent.filter((s) => s.method === 'Page.handleJavaScriptDialog').map((s) => s.params)).toEqual([{ accept: false }]);
  });
});

// Phase 0 P8: a child tab's tabs.openerTabId is whichever tab was active, so the task page's own Page.windowOpen is
// the popup signal, from the main session or an OOPIF's. A popup with no user gesture is blocked by Chrome (probed:
// Page.windowOpen still fires, and no tab opens).
describe('popups (spec §9.4, A17)', () => {
  test('window.open with a gesture, from any frame of the tab, signals a popup; a blocked one does not', async () => {
    await attach();
    dbg.emit({ tabId: TAB }, 'Page.windowOpen', { url: 'https://a.test/blocked', userGesture: false, windowName: '_blank', windowFeatures: [] });
    dbg.emit({ tabId: TAB }, 'Page.windowOpen', { url: 'https://a.test/later', userGesture: true, windowName: '_blank', windowFeatures: [] });
    dbg.emit({ tabId: TAB, sessionId: 'S1' }, 'Page.windowOpen', { url: 'https://pay.test/', userGesture: true, windowName: 'pay', windowFeatures: [] });
    dbg.emit({ tabId: 99 }, 'Page.windowOpen', { url: 'https://other.test/', userGesture: true, windowName: '_blank', windowFeatures: [] });
    expect(signals).toEqual([
      { type: 'popup', url: 'https://a.test/later' },
      { type: 'popup', url: 'https://pay.test/' },
    ]);
  });
});

// Spec §3.2, A02: a file chooser the page opens (input.click() from a handler) would take the foreground, and uploads
// need the user. The driver intercepts it, signals it, and stops intercepting so the user's own upload on A works.
describe('file choosers (spec §3.2)', () => {
  test('are intercepted from attach on; one opening is signalled once, and interception ends for the user', async () => {
    await attach();
    expect(dbg.sent.find((s) => s.method === 'Page.setInterceptFileChooserDialog')?.params).toEqual({ enabled: true });
    dbg.emit({ tabId: TAB }, 'Page.fileChooserOpened', { frameId: 'MAIN', mode: 'selectSingle', backendNodeId: 30 });
    expect(signals).toEqual([{ type: 'file_chooser' }]);
    expect(dbg.sent.filter((s) => s.method === 'Page.setInterceptFileChooserDialog').map((s) => s.params)).toEqual([{ enabled: true }, { enabled: false }]);
  });

  // status.md F2: a chooser opened in a cross-origin iframe belongs to that frame's own session, where the main
  // session's interception does not reach; it took the foreground. Interception ends everywhere once one opened.
  test('are intercepted in cross-origin iframes too, and the first one ends interception on every session', async () => {
    const intercepts = () => dbg.sent.filter((s) => s.method === 'Page.setInterceptFileChooserDialog').map((s) => [s.target.sessionId, s.params.enabled]);
    const oopif = (sessionId: string, targetId: string) =>
      dbg.emit({ tabId: TAB }, 'Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId }, waitingForDebugger: false });
    await attach();
    oopif('S1', 'F1');
    await vi.waitFor(() => expect(intercepts()).toContainEqual(['S1', true]));
    dbg.emit({ tabId: TAB, sessionId: 'S1' }, 'Page.fileChooserOpened', { frameId: 'F1', mode: 'selectSingle' });
    expect(signals).toEqual([{ type: 'file_chooser' }]);
    await vi.waitFor(() => expect(intercepts()).toEqual(expect.arrayContaining([[undefined, false], ['S1', false]])));
    oopif('S2', 'F2'); // a frame that loads later: the user's own upload there must work
    await new Promise((r) => setTimeout(r, 0));
    expect(intercepts()).not.toContainEqual(['S2', true]);
  });
});

describe('detach (A20, A49)', () => {
  test('cancelling the infobar signals detached, stops sends, and ignores later events', async () => {
    const t = await attach();
    const e0 = t.documentEpoch;
    dbg.detach({ tabId: 99 }, 'canceled_by_user'); // another tab's debugger
    expect(t.attached).toBe(true);
    dbg.detach({ tabId: TAB }, 'canceled_by_user');
    expect(signals).toEqual([{ type: 'detached', reason: 'canceled_by_user' }]);
    expect(t.attached).toBe(false);
    await expect(t.send('Page.reload')).rejects.toThrow('not attached');
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/late'));
    expect(t.documentEpoch).toBe(e0);
    expect(dbg.listenerCount()).toBe(0);
  });

  test('detach() is idempotent and does not report itself as an unexpected detach', async () => {
    const t = await attach();
    await t.detach();
    await t.detach();
    expect(dbg.api.detach).toHaveBeenCalledTimes(1);
    expect(dbg.api.detach).toHaveBeenCalledWith({ tabId: TAB });
    expect(signals).toEqual([]);
  });

  test('re-attaching the same tab replaces the previous driver', async () => {
    const first = await attach();
    const second = await attach();
    expect(first.attached).toBe(false);
    expect(second.attached).toBe(true);
  });

  test('overlapping attaches to one tab leave exactly one driver handling its events (regression)', async () => {
    // Chrome allows one attachment per extension and tab, and rejects a second attach.
    let held = false;
    dbg.api.attach.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      if (held) throw new Error(`Another debugger is already attached to the tab with id: ${TAB}.`);
      held = true;
    });
    dbg.api.detach.mockImplementation(async () => {
      held = false;
    });
    const [a, b] = await Promise.all([attach(), attach()]);
    expect([a.attached, b.attached].filter(Boolean)).toHaveLength(1);
    dbg.emit({ tabId: TAB }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi', url: 'https://a.test/' });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(dbg.sent.filter((s) => s.method === 'Page.handleJavaScriptDialog')).toHaveLength(1);
  });
});

describe('child sessions and console', () => {
  test('OOPIF sessions are routed with the tab id; unknown sessions are refused', async () => {
    const t = await attach();
    dbg.emit({ tabId: TAB }, 'Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'iframe', targetId: 'F1' }, waitingForDebugger: false });
    expect(frameSession(t, 'F1')).toBe('S1');
    await t.send('DOM.getDocument', {}, 'S1');
    expect(dbg.sent.at(-1)).toMatchObject({ target: { tabId: TAB, sessionId: 'S1' }, method: 'DOM.getDocument' });
    await expect(t.send('DOM.getDocument', {}, 'S-from-elsewhere')).rejects.toThrow('Unknown CDP session');
    dbg.emit({ tabId: TAB }, 'Target.detachedFromTarget', { sessionId: 'S1' });
    expect(frameSession(t, 'F1')).toBeUndefined();
  });

  test('keeps a bounded ring of errors and warnings only', async () => {
    const t = await attach();
    dbg.emit({ tabId: TAB }, 'Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'noise' }] });
    dbg.emit({ tabId: TAB }, 'Runtime.consoleAPICalled', { type: 'warning', args: [{ type: 'string', value: 'careful' }, { type: 'number', value: 3 }] });
    dbg.emit({ tabId: TAB }, 'Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is undefined' }, url: 'https://a.test/app.js' } });
    dbg.emit({ tabId: TAB }, 'Log.entryAdded', { entry: { level: 'info', text: 'fyi' } });
    expect(t.consoleEntries().map((e) => [e.level, e.text])).toEqual([
      ['warning', 'careful 3'],
      ['error', 'TypeError: x is undefined'],
    ]);
    for (let i = 0; i < LIMITS.consoleEntries + 10; i++) dbg.emit({ tabId: TAB }, 'Log.entryAdded', { entry: { level: 'error', text: `e${i}` } });
    const entries = t.consoleEntries();
    expect(entries).toHaveLength(LIMITS.consoleEntries);
    expect(entries.at(-1)?.text).toBe(`e${LIMITS.consoleEntries + 9}`);
  });
});

/** Answers Target.setAutoAttach by attaching a cross-origin frame, as a tab that already shows one does. */
function withFrame(sessionId: string) {
  const base = dbg.api.sendCommand.getMockImplementation()!;
  dbg.api.sendCommand.mockImplementation(async (target: any, method: string, params?: any): Promise<any> => {
    const result = await base(target, method, params);
    if (method === 'Target.setAutoAttach' && !target.sessionId) oopif(sessionId);
    return result;
  });
}
const oopif = (sessionId: string) =>
  dbg.emit({ tabId: TAB }, 'Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: `F-${sessionId}` }, waitingForDebugger: false });
const flush = () => new Promise((r) => setTimeout(r, 0));

// Spec §14: the glow around the page the agent works in. What it looks like is journeys J49 to J55; here, when it is sent.
describe('setGlow', () => {
  const WORLD = 41;
  const glow = () => dbg.sent.filter((s) => s.params?.contextId === WORLD);
  /** The page was last told to show the working colour. */
  const blue = () => glow().at(-1)!.params.expression.includes('#1a73e8');
  /** The tab is the selected one of its window. */
  let front: boolean;
  const select = (tabId: number) => {
    front = tabId === TAB;
    return fakeBrowser.tabs.onActivated.trigger({ tabId, windowId: 1 });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    front = true;
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation(async () => ({ active: front }) as any);
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation(async (target: any, method: string, params?: any): Promise<any> => {
      const r = await base(target, method, params);
      return method === 'Page.createIsolatedWorld' && params.worldName === 'sidehands-glow' ? { executionContextId: WORLD } : r;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(fakeBrowser.tabs.get).mockRestore();
  });

  test('a tab nobody looks at is sent nothing; selecting it shows the glow, and leaving it takes it off', async () => {
    front = false;
    const t = await attach();
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(10_000);
    t.setGlow('attention');
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(glow()).toEqual([]);
    expect(dbg.sent.filter((s) => s.params?.worldName === 'sidehands-glow')).toEqual([]);
    await select(TAB);
    await vi.advanceTimersByTimeAsync(0);
    expect(blue()).toBe(true);
    await select(TAB + 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(blue()).toBe(false);
    const sent = glow().length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(glow()).toHaveLength(sent);
  });

  test('the page is told to drop it before the debugger lets go, and is not told anything after', async () => {
    const t = await attach();
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(0);
    const before = glow().length;
    expect(before).toBeGreaterThan(0);
    let atDetach = 0;
    dbg.api.detach.mockImplementationOnce(async () => void (atDetach = glow().length));
    await t.detach();
    expect(atDetach).toBe(before + 1);
    t.setGlow('attention');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(glow()).toHaveLength(before + 1);
  });

  test('a lost connection ends it', async () => {
    const t = await attach();
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(0);
    dbg.detach({ tabId: TAB }, 'canceled_by_user');
    const sent = dbg.sent.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(dbg.sent).toHaveLength(sent);
  });

  test('nothing piles up behind an open dialog, which holds every answer; it is back when the dialog closes', async () => {
    const t = await attach();
    t.setGlow('attention');
    await vi.advanceTimersByTimeAsync(0);
    dbg.emit({ tabId: TAB }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?', url: 'https://a.test/' });
    const open = glow().length;
    t.setGlow('working');
    t.setGlow('attention');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(glow()).toHaveLength(open);
    dbg.emit({ tabId: TAB }, 'Page.javascriptDialogClosed', { result: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(glow().length).toBeGreaterThan(open);
  });

  test('waiting for the user does not shift the beat, which a page can time', async () => {
    const t = await attach();
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(1_000);
    t.setGlow('attention');
    await vi.advanceTimersByTimeAsync(999);
    const before = glow().length;
    await vi.advanceTimersByTimeAsync(1);
    expect(glow()).toHaveLength(before + 1);
  });

  test('a screenshot given up on does not bring it back into the next one', async () => {
    const t = await attach();
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(0);
    const base = dbg.api.sendCommand.getMockImplementation()!;
    const shots: (() => void)[] = [];
    dbg.api.sendCommand.mockImplementation((target: any, method: string, params?: any): Promise<any> =>
      method === 'Page.captureScreenshot' ? new Promise((r) => shots.push(() => r({}))) : base(target, method, params),
    );
    expect(blue()).toBe(true);
    void t.send('Page.captureScreenshot', {});
    await vi.advanceTimersByTimeAsync(5_000);
    void t.send('Page.captureScreenshot', {});
    await vi.advanceTimersByTimeAsync(0);
    shots[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(blue()).toBe(false);
    shots[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(blue()).toBe(true);
  });

  test('a screenshot that never comes back does not keep it away', async () => {
    const t = await attach();
    t.setGlow('working');
    await vi.advanceTimersByTimeAsync(0);
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation((target: any, method: string, params?: any): Promise<any> =>
      method === 'Page.captureScreenshot' ? new Promise(() => {}) : base(target, method, params),
    );
    expect(blue()).toBe(true);
    void t.send('Page.captureScreenshot', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(blue()).toBe(false); // dropped for the picture
    await vi.advanceTimersByTimeAsync(15_000);
    expect(blue()).toBe(true);
  });
});

// Record and repeat, sections 3 and 4: the recorder watches the tab; the page behaves as if nothing was attached.
describe('passive attach', () => {
  test('answers no dialog, catches no file chooser, fakes no focus and leaves the lifecycle alone', async () => {
    const t = await attachPassiveTarget(TAB, (s) => signals.push(s));
    targets.push(t);
    oopif('S1');
    dbg.emit({ tabId: TAB }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Saved!', url: 'https://a.test/' });
    await flush();
    const methods = dbg.sent.map((s) => s.method);
    for (const m of [
      'Page.handleJavaScriptDialog', 'Page.setInterceptFileChooserDialog', 'Emulation.setFocusEmulationEnabled',
      'Page.setWebLifecycleState', 'Page.setLifecycleEventsEnabled', 'Page.createIsolatedWorld',
    ]) {
      expect(methods).not.toContain(m);
    }
    expect(dbg.sent.filter((s) => s.target.sessionId === 'S1').map((s) => s.method)).toContain('Target.setAutoAttach');
    expect(frameSession(t, 'F-S1')).toBe('S1');
  });

  test('shares the per-tab queue with the normal attach: one driver per tab', async () => {
    const [a, b] = await Promise.all([attach(), attachPassiveTarget(TAB, () => {})]);
    targets.push(b);
    expect([a.attached, b.attached]).toEqual([false, true]);
  });
});

describe('startRecorder', () => {
  let events: RecordedEvent[];
  let loads: [string, boolean][];
  let ended: number;
  beforeEach(() => {
    events = [];
    loads = [];
    ended = 0;
  });
  const start = () => startRecorder(TAB, { event: (e) => events.push(e), navigated: (url, byUser) => loads.push([url, byUser]), ended: () => void ended++ });
  const sentTo = (method: string) => dbg.sent.filter((s) => s.method === method);
  const context = (id: number, sessionId?: string, name = 'sidehands-recorder') =>
    dbg.emit({ tabId: TAB, sessionId }, 'Runtime.executionContextCreated', { context: { id, name } });
  const binding = (payload: object | string, sessionId?: string, name = '__sidehandsRecord', executionContextId = 7) =>
    dbg.emit({ tabId: TAB, sessionId }, 'Runtime.bindingCalled', {
      name, executionContextId, payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  const stopped = () => sentTo('Runtime.evaluate').filter((s) => s.params.expression.includes('stop()')).map((s) => [s.target.sessionId, s.params.contextId]);

  test('puts the listener in an isolated world of the tab and of every frame, attached before or after', async () => {
    withFrame('S1');
    const r = await start();
    oopif('S2');
    await flush();
    for (const sessionId of [undefined, 'S1', 'S2']) {
      const to = dbg.sent.filter((s) => s.target.sessionId === sessionId);
      expect(to.find((s) => s.method === 'Runtime.addBinding')?.params).toEqual({ name: '__sidehandsRecord', executionContextName: 'sidehands-recorder' });
      expect(to.find((s) => s.method === 'Page.addScriptToEvaluateOnNewDocument')?.params).toMatchObject({ worldName: 'sidehands-recorder', runImmediately: true });
    }
    expect(sentTo('Runtime.addBinding')).toHaveLength(3);
    await r.stop();
  });

  test('delivers and acknowledges its own binding only, and drops what is not an event', async () => {
    const r = await start();
    binding({ kind: 'key', key: 'Enter' });
    binding({ kind: 'key', key: 'Enter' }, undefined, '__somethingElse');
    binding('{"kind":');
    expect(events).toEqual([{ kind: 'key', key: 'Enter' }]);
    const acks = sentTo('Runtime.evaluate').filter((s) => s.params.expression.includes('ack()'));
    expect(acks.map((s) => s.params.contextId)).toEqual([7, 7]);
    await r.stop();
  });

  test('tells a load the user caused from one the page caused; a same-document change counts when the path changes', async () => {
    const r = await start();
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/typed'));
    dbg.emit({ tabId: TAB }, 'Page.frameRequestedNavigation', { frameId: 'MAIN', disposition: 'currentTab' });
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/link'));
    for (const url of ['https://a.test/link?tab=2', 'https://a.test/link#top', 'https://a.test/link/3']) {
      dbg.emit({ tabId: TAB }, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url, navigationType: 'historyApi' });
    }
    expect(loads).toEqual([['https://a.test/typed', true], ['https://a.test/link', false], ['https://a.test/link/3', false]]);
    await r.stop();
  });

  test('stop() removes the listener in every live context, detaches once, and nothing is delivered afterwards', async () => {
    withFrame('S1');
    const r = await start();
    context(7);
    context(8, 'S1');
    context(9); // a frame that navigated: its document is gone
    context(3, undefined, ''); // the page's own world
    dbg.emit({ tabId: TAB }, 'Runtime.executionContextDestroyed', { executionContextId: 9 });
    oopif('S2');
    context(10, 'S2');
    dbg.emit({ tabId: TAB }, 'Target.detachedFromTarget', { sessionId: 'S2' });
    await Promise.all([r.stop(), r.stop()]);
    await r.stop();
    expect(stopped()).toEqual([[undefined, 7], ['S1', 8]]);
    expect(dbg.api.detach).toHaveBeenCalledTimes(1);
    expect(dbg.listenerCount()).toBe(0);
    binding({ kind: 'key', key: 'Enter' });
    dbg.detach({ tabId: TAB }, 'target_closed');
    expect([events, ended]).toEqual([[], 0]);
  });

  test('stop() finishes although a page under a dialog never answers', async () => {
    const r = await start();
    context(7);
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation((target: any, method: string, params?: any): Promise<any> =>
      method === 'Runtime.evaluate' ? new Promise(() => {}) : base(target, method, params));
    const began = Date.now();
    await r.stop();
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(dbg.api.detach).toHaveBeenCalledTimes(1);
  });

  test('a detach it did not ask for ends it once; stop() then does nothing more', async () => {
    const r = await start();
    dbg.detach({ tabId: TAB }, 'canceled_by_user');
    dbg.detach({ tabId: TAB }, 'canceled_by_user');
    expect(ended).toBe(1);
    await r.stop();
    expect(dbg.api.detach).not.toHaveBeenCalled();
  });

  test('the debugger going away while stop() is under way is not reported', async () => {
    const r = await start();
    context(7);
    const stopping = r.stop();
    dbg.detach({ tabId: TAB }, 'target_closed');
    await stopping;
    expect(ended).toBe(0);
  });

  test('an attach that fails rejects and leaves nothing behind', async () => {
    dbg.api.attach.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
    await expect(start()).rejects.toThrow('chrome://');
    expect(dbg.listenerCount()).toBe(0);
    expect(ended).toBe(0);
  });

  test('a listener that cannot be installed rejects, detaches, and does not report an end', async () => {
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation((target: any, method: string, params?: any): Promise<any> =>
      method === 'Runtime.addBinding' ? Promise.reject(new Error('no binding')) : base(target, method, params));
    await expect(start()).rejects.toThrow('no binding');
    expect(dbg.api.detach).toHaveBeenCalledTimes(1);
    expect(dbg.listenerCount()).toBe(0);
    expect(ended).toBe(0);
  });
});

describe('startRecorder, fix round 1', () => {
  let events: RecordedEvent[];
  let loads: [string, boolean][];
  beforeEach(() => {
    events = [];
    loads = [];
  });
  afterEach(() => void vi.useRealTimers());
  const start = () => startRecorder(TAB, { event: (e) => events.push(e), navigated: (url, byUser) => loads.push([url, byUser]), ended: () => {} });
  const context = (id: number, sessionId?: string) =>
    dbg.emit({ tabId: TAB, sessionId }, 'Runtime.executionContextCreated', { context: { id, name: 'sidehands-recorder' } });
  const enter = () => dbg.emit({ tabId: TAB }, 'Runtime.bindingCalled', { name: '__sidehandsRecord', executionContextId: 7, payload: '{"kind":"key","key":"Enter"}' });
  const stops = () => dbg.sent.filter((s) => s.method === 'Runtime.evaluate' && s.params.expression.includes('stop()')).map((s) => [s.target.sessionId, s.params.contextId]);
  /** `method` (of one session, or any) is never answered. */
  const hang = (method: string, sessionId?: string) => {
    const base = dbg.api.sendCommand.getMockImplementation()!;
    dbg.api.sendCommand.mockImplementation((target: any, m: string, params?: any): Promise<any> => {
      const result = base(target, m, params);
      return m === method && (!sessionId || target.sessionId === sessionId) ? new Promise(() => {}) : result;
    });
  };

  test('a load within 2 seconds of a step is its result, also when it looks like the user navigating', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const r = await start();
    enter();
    now += 1_900; // the page's own "Back" button: history traversal, nothing requested
    dbg.emit({ tabId: TAB }, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://a.test/back', navigationType: 'other' });
    now += 200;
    dbg.emit({ tabId: TAB }, 'Page.frameNavigated', main('https://a.test/typed'));
    expect(loads).toEqual([['https://a.test/back', false], ['https://a.test/typed', true]]);
    clock.mockRestore();
    await r.stop();
  });

  test('a new tab the page opens is a step', async () => {
    const r = await start();
    dbg.emit({ tabId: TAB }, 'Page.windowOpen', { url: 'https://a.test/popup', userGesture: true });
    expect(events).toEqual([{ kind: 'unrecorded', what: 'new tab' }]);
    await r.stop();
  });

  test('stop() reaches the known listeners although a frame never finishes arming, and those that show up meanwhile', async () => {
    hang('Runtime.addBinding', 'S1');
    const r = await start();
    context(7);
    oopif('S1');
    vi.useFakeTimers();
    const stopping = r.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(stops()).toEqual([[undefined, 7]]);
    context(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(stops()).toEqual([[undefined, 7], [undefined, 8]]);
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    expect(dbg.api.detach).toHaveBeenCalledTimes(1);
  });

  test.each(['Page.enable', 'Runtime.addBinding'])('fails after 5 seconds, detached, when the page never answers %s', async (method) => {
    hang(method);
    vi.useFakeTimers();
    let failed: Error | undefined;
    start().catch((e) => (failed = e));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(failed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(failed?.message).toMatch(/dialog.*try again/);
    expect(dbg.api.detach).toHaveBeenCalledWith({ tabId: TAB });
  });
});
