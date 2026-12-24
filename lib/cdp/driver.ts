// chrome.debugger transport for one assigned tab (spec §6.4, §9.4).
// Everything here is scoped to `{tabId}` (and its flattened OOPIF child sessions): never the active tab,
// never Page.bringToFront, never tab/window activation (spec §3.2).

import { diag, withoutAddresses } from '../shared/diag';
import { LIMITS } from '../shared/limits';
import { pageGlow } from './glow';
import { stickyActivation, type CdpListener, type ConsoleEntry, type TabTarget, type TargetSignal } from './target';

const PROTOCOL_VERSION = '1.3';
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] };
const CONSOLE_TEXT_MAX = 1_000;
const DIALOG_TEXT_MAX = 2_000;
/** A page under a dialog never answers the activation read; the attach does not wait for it longer than this. */
const ACTIVATION_READ_MS = 1_000;

/** frameId -> flattened child session, per target. An OOPIF's root frame id equals its target id. */
const frameSessions = new WeakMap<object, Map<string, string>>();
/** One driver per tab inside this worker; a new attach replaces the old one. */
const live = new Map<number, TabTarget>();
/** The latest attach per tab. Attaches to one tab run one after another (CLAUDE.md: one task, one tab). */
const attaching = new Map<number, Promise<unknown>>();
/**
 * Last document epoch, across attachments and tabs: the controller detaches while idle, and a navigation in between is
 * never observed, so every attach starts a new epoch and none is ever reused (spec §8.1, §9.6.3). One sequence for all
 * tabs: a run moves between its tabs (spec §3.7), and a ref or a card from one tab must never match another's document.
 */
let lastEpoch = -1;

/** The OOPIF child session that owns `frameId`, or undefined for frames rendered by the tab's main session. */
export function frameSession(t: object, frameId: string): string | undefined {
  return frameSessions.get(t)?.get(frameId);
}

/** Every OOPIF child session of this tab: frames in other processes, which the main session's page code can't read. */
export function frameSessionIds(t: object): string[] {
  return [...(frameSessions.get(t)?.values() ?? [])];
}

/** `dispatchOpen`: the run's dispatch fence, exposed on the target for the action modules (spec §10). */
export function attachTabTarget(tabId: number, onSignal: (s: TargetSignal) => void, dispatchOpen?: () => boolean): Promise<TabTarget> {
  return queued(tabId, () => attachOnce(tabId, onSignal, false, dispatchOpen));
}

/**
 * An attach that only watches, for recording: the user is working in the page, so it answers no dialog, catches no file
 * chooser, fakes no focus and leaves the lifecycle state alone (record and repeat design, section 6).
 */
export function attachPassiveTarget(tabId: number, onSignal: (s: TargetSignal) => void): Promise<TabTarget> {
  return queued(tabId, () => attachOnce(tabId, onSignal, true));
}

function queued(tabId: number, attach: () => Promise<TabTarget>): Promise<TabTarget> {
  // Overlapping attaches (start vs. resume, reattach racing a new run) would both pass the `live` check, and the
  // second would take the first's live session for a stale one and detach it, leaving two drivers on one tab.
  // Queued, each attach sees the previous one in `live` and replaces it.
  const run = (attaching.get(tabId) ?? Promise.resolve()).catch(() => {}).then(attach);
  attaching.set(tabId, run);
  const forget = () => {
    if (attaching.get(tabId) === run) attaching.delete(tabId);
  };
  run.then(forget, forget);
  return run;
}

async function attachOnce(tabId: number, onSignal: (s: TargetSignal) => void, passive: boolean, dispatchOpen?: () => boolean): Promise<TabTarget> {
  await live.get(tabId)?.detach();

  const debuggee = { tabId };
  const listeners = new Set<CdpListener>();
  const sessions = new Map<string, string>(); // sessionId -> frameId
  const frames = new Map<string, string>(); // frameId -> sessionId
  const ring: ConsoleEntry[] = [];
  let attached = false;
  let closed = false;
  /** File choosers are intercepted, on the main session and every OOPIF session, until one opens (spec §3.2). */
  let intercepting = false;
  let epoch = ++lastEpoch;
  let mainFrameId: string | null = null;
  /** The document the user had interacted with (before this attach, or on a step they did), or -1 (status.md A1). */
  let touchedEpoch = epoch;
  let url = '';
  let expectUntil = 0;
  let requestedAt = 0;
  let dialog: { sessionId?: string } | null = null;

  const signal = (s: TargetSignal) => {
    try {
      onSignal(s);
    } catch {
      diag('cdp.signal_handler_error', { type: s.type });
    }
  };

  async function send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
    if (!attached) throw new Error('Debugger is not attached to the tab');
    // Child sessions must belong to this tab's attachment; never route anywhere else.
    if (sessionId !== undefined && !sessions.has(sessionId)) throw new Error('Unknown CDP session for this tab');
    const target = sessionId === undefined ? debuggee : { tabId, sessionId };
    const command = () => browser.debugger.sendCommand(target, method, params) as Promise<T>;
    // The model sees the page, not our glow on it (spec §14).
    return method === 'Page.captureScreenshot' ? glow.away(command) : command();
  }

  function pushConsole(level: 'error' | 'warning', text: string, src?: string) {
    ring.push({ level, text: text.slice(0, CONSOLE_TEXT_MAX), url: src || undefined, at: Date.now() });
    if (ring.length > LIMITS.consoleEntries) ring.splice(0, ring.length - LIMITS.consoleEntries);
  }

  // ponytail: user-initiated heuristic. A main-frame navigation counts as agent/page-caused when it follows
  // Page.frameRequestedNavigation (renderer-initiated: link, form, script) or lands inside an
  // expectNavigation() window. Misses: page-script history.back() looks user-initiated, and a user
  // navigation inside an agent's expect window looks agent-caused. Upgrade if Chrome exposes the
  // navigation initiator to extensions.
  function consumeAgentOrPage(): boolean {
    const now = Date.now();
    const caused = now < expectUntil || now - requestedAt < LIMITS.navigationTimeoutMs;
    expectUntil = 0;
    requestedAt = 0;
    return caused;
  }

  function onDialog(p: any, sessionId?: string) {
    if (passive) return; // the user answers it
    if (dialog) return; // the same dialog can be reported by the page and a child session
    dialog = { sessionId };
    const base = {
      type: 'dialog' as const,
      dialogType: p.type as 'alert' | 'confirm' | 'prompt' | 'beforeunload',
      message: String(p.message ?? '').slice(0, DIALOG_TEXT_MAX),
      defaultPrompt: p.defaultPrompt,
      url: String(p.url ?? ''),
    };
    if (base.dialogType !== 'alert') return signal({ ...base, autoHandled: false });
    // alert: acknowledge and report (spec §4). If that fails, the user decides.
    send('Page.handleJavaScriptDialog', { accept: true }, sessionId).then(
      () => signal({ ...base, autoHandled: true }),
      () => signal({ ...base, autoHandled: false }),
    );
  }

  function handle(method: string, p: any, sid?: string) {
    switch (method) {
      case 'Target.attachedToTarget': {
        if (p.targetInfo?.type !== 'iframe') return;
        sessions.set(p.sessionId, p.targetInfo.targetId);
        frames.set(p.targetInfo.targetId, p.sessionId);
        const setup: [string, Record<string, unknown>?][] = [
          ['Page.enable'],
          ['Runtime.enable'],
          ['DOM.enable'],
          ...(passive ? [] : [['Emulation.setFocusEmulationEnabled', { enabled: true }] as [string, Record<string, unknown>]]),
          ['Target.setAutoAttach', AUTO_ATTACH],
        ];
        // A chooser opened in this frame belongs to its own session, out of the main session's reach (status.md F2).
        if (intercepting) setup.push(['Page.setInterceptFileChooserDialog', { enabled: true }]);
        if (p.waitingForDebugger) setup.push(['Runtime.runIfWaitingForDebugger']);
        for (const [m, prm] of setup) send(m, prm, p.sessionId).catch(() => {});
        return;
      }
      case 'Target.detachedFromTarget': {
        const frameId = sessions.get(p.sessionId);
        sessions.delete(p.sessionId);
        if (frameId && frames.get(frameId) === p.sessionId) frames.delete(frameId);
        return;
      }
      case 'Page.javascriptDialogOpening':
        return onDialog(p, sid);
      case 'Page.javascriptDialogClosed':
        dialog = null;
        return;
      // Phase 0 P8: the child tab's openerTabId is whichever tab was active, so this is the only reliable popup signal.
      // Without a gesture Chrome blocks the popup, though the event still fires (probed).
      // ponytail: a site the user allowed to open popups without a gesture is not reported; correlate tabs.onCreated
      // within a short window if that matters.
      case 'Page.windowOpen':
        if (p.userGesture) signal({ type: 'popup', url: String(p.url ?? '') });
        return;
      // Intercepted, so no chooser took the foreground (spec §3.2). The user uploads instead: stop intercepting for the
      // rest of this attachment, or their own click on the task tab would be swallowed too.
      // ponytail: a second chooser in the same attachment is not intercepted; the next turn's re-attach restores it.
      case 'Page.fileChooserOpened':
        intercepting = false;
        for (const s of [undefined, ...sessions.keys()]) send('Page.setInterceptFileChooserDialog', { enabled: false }, s).catch(() => {});
        signal({ type: 'file_chooser' });
        return;
      case 'Log.entryAdded':
        if (p.entry?.level === 'error' || p.entry?.level === 'warning') pushConsole(p.entry.level, String(p.entry.text ?? ''), p.entry.url);
        return;
      case 'Runtime.consoleAPICalled': {
        const level = p.type === 'error' || p.type === 'assert' ? 'error' : p.type === 'warning' ? 'warning' : null;
        if (level) pushConsole(level, formatArgs(p.args), p.stackTrace?.callFrames?.[0]?.url);
        return;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails ?? {};
        pushConsole('error', String(d.exception?.description ?? d.text ?? 'Uncaught exception'), d.url);
        return;
      }
    }
    if (sid) return; // navigation state below tracks the tab's main frame only
    switch (method) {
      case 'Page.domContentEventFired':
        return glow.refresh(true);
      case 'Page.frameRequestedNavigation':
        if (p.frameId === mainFrameId && p.disposition === 'currentTab') requestedAt = Date.now();
        return;
      case 'Page.frameNavigated': {
        if (p.frame?.parentId) return;
        mainFrameId = p.frame.id;
        url = String(p.frame.url ?? '') + String(p.frame.urlFragment ?? '');
        epoch = ++lastEpoch; // new document: refs and contexts from the old one are invalid (spec §8.1)
        dialog = null;
        const userInitiated = !consumeAgentOrPage();
        if (userInitiated) touchedEpoch = epoch; // a page the user opened is theirs (status.md A1)
        signal({ type: 'navigated', url, epoch, sameDocument: false, userInitiated });
        return;
      }
      case 'Page.navigatedWithinDocument': {
        if (p.frameId !== mainFrameId) return;
        url = String(p.url ?? '');
        const caused = consumeAgentOrPage();
        // pushState/hash changes are almost always page script; only 'other' (history traversal) can be the user.
        signal({ type: 'navigated', url, epoch, sameDocument: true, userInitiated: !caused && p.navigationType === 'other' });
        return;
      }
    }
  }

  const onEvent = (source: { tabId?: number; sessionId?: string }, method: string, params?: object) => {
    if (source.tabId !== tabId || closed) return;
    const p: any = params ?? {};
    handle(method, p, source.sessionId);
    for (const l of [...listeners]) {
      try {
        l(method, p, source.sessionId);
      } catch {
        diag('cdp.listener_error', { method });
      }
    }
  };

  function release() {
    glow.stop();
    closed = true;
    attached = false;
    listeners.clear();
    sessions.clear();
    frames.clear();
    browser.debugger.onEvent.removeListener(onEvent);
    browser.debugger.onDetach.removeListener(onDetach);
    browser.tabs.onActivated.removeListener(onActivated);
    if (live.get(tabId) === target) live.delete(tabId);
  }

  // Includes 'canceled_by_user' (infobar Cancel, spec §4 / A49) and 'target_closed'.
  function onDetach(source: { tabId?: number }, reason: string) {
    if (source.tabId !== tabId || closed) return;
    release();
    diag('cdp.detached', { reason });
    signal({ type: 'detached', reason });
  }

  const target: TabTarget = {
    tabId,
    get attached() {
      return attached;
    },
    get documentEpoch() {
      return epoch;
    },
    get mainFrameId() {
      return mainFrameId;
    },
    get url() {
      return url;
    },
    get userTouched() {
      return epoch === touchedEpoch;
    },
    userActed() {
      touchedEpoch = epoch;
    },
    send,
    dispatchOpen,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setGlow(next) {
      if (!closed) glow.set(next);
    },
    async detach() {
      if (closed) return;
      // A newer attach of this tab replaces `live`; detaching this stale target must not detach the new session.
      const wasLive = live.get(tabId) === target;
      release();
      if (wasLive) await browser.debugger.detach(debuggee).catch(() => {});
    },
    async handleDialog(accept, promptText) {
      const d = dialog;
      if (!d) return; // already closed (e.g. the user answered Chrome's own dialog)
      await send('Page.handleJavaScriptDialog', promptText === undefined ? { accept } : { accept, promptText }, d.sessionId);
      dialog = null;
    },
    expectNavigation(windowMs = LIMITS.navigationTimeoutMs) {
      expectUntil = Date.now() + windowMs;
    },
    // Best effort: an unreadable tab or window counts as not in front, which leaves the guard as it was (spec §3.2).
    async inFront() {
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (!tab?.active) return false;
      const win = await browser.windows.get(tab.windowId).catch(() => null);
      return !!win?.focused;
    },
    consoleEntries() {
      return ring.slice();
    },
  };
  const glow = pageGlow(
    target,
    () => !!dialog,
    async () => !!(await browser.tabs.get(tabId).catch(() => null))?.active,
  );
  const onActivated = (tab: { tabId: number }) => glow.refresh(tab.tabId === tabId);
  frameSessions.set(target, frames);

  browser.debugger.onEvent.addListener(onEvent);
  browser.debugger.onDetach.addListener(onDetach);
  browser.tabs.onActivated.addListener(onActivated);
  let didAttach = false;
  try {
    try {
      await browser.debugger.attach(debuggee, PROTOCOL_VERSION);
    } catch (e) {
      // A stale attachment of ours (e.g. from before a worker restart) blocks re-attach; drop it once. No live or
      // pending driver of this worker can own it: attaches are queued and the previous one was detached above.
      // Another extension's attachment can't be detached by us, so the retry fails with its error.
      if (!/already attached/i.test(String((e as Error)?.message ?? e))) throw e;
      await browser.debugger.detach(debuggee).catch(() => {});
      await browser.debugger.attach(debuggee, PROTOCOL_VERSION);
    }
    didAttach = true;
    attached = true;
    await Promise.all([send('Page.enable'), send('Runtime.enable'), send('DOM.enable'), send('Log.enable')]);
    if (!passive) await takeOver();
    const { frameTree } = await send('Page.getFrameTree');
    mainFrameId = frameTree.frame.id;
    url = String(frameTree.frame.url ?? '') + String(frameTree.frame.urlFragment ?? '');
    // Whether the user had touched this page before the agent: unknown, or no answer in time, counts as touched.
    // A document that replaced the page during the read was not the one read.
    const read = epoch;
    const active = passive ? true : await Promise.race([stickyActivation(target), new Promise<undefined>((r) => setTimeout(r, ACTIVATION_READ_MS))]);
    touchedEpoch = active === false && epoch === read ? -1 : epoch;
    // OOPIF child sessions (spec §9.3). Best effort: same-process frames work without it.
    await send('Target.setAutoAttach', AUTO_ATTACH).catch((e) => diag('cdp.auto_attach_failed', { error: withoutAddresses(String((e as Error)?.message ?? e)).slice(0, 200) }));
  } catch (e) {
    release();
    if (didAttach) await browser.debugger.detach(debuggee).catch(() => {});
    diag('cdp.attach_failed', { error: withoutAddresses(String((e as Error)?.message ?? e)).slice(0, 200) });
    throw e;
  }
  live.set(tabId, target);
  diag('cdp.attached', { tabId });
  return target;

  /** What the agent needs to work in a tab the user is not looking at. */
  async function takeOver() {
    await send('Page.setLifecycleEventsEnabled', { enabled: true });
    // A file chooser would take the foreground from the user's tab (spec §3.2): intercept it and report it instead, here
    // and in each OOPIF session as it attaches.
    await send('Page.setInterceptFileChooserDialog', { enabled: true }).then(
      () => void (intercepting = true),
      (e) => diag('cdp.file_chooser_unavailable', { error: String(e).slice(0, 200) }),
    );
    // Focus-dependent widgets behave as if focused without focusing the window (spec §9.4).
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // ponytail: unfreezes once at attach; re-assert before actions if Phase 0 shows tabs freeze mid-run.
    await send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  }
}

function formatArgs(args: any[] | undefined): string {
  return (args ?? [])
    .map((a) => (a?.type === 'string' ? String(a.value) : a?.value !== undefined ? JSON.stringify(a.value) : (a?.unserializableValue ?? a?.description ?? a?.type ?? '')))
    .join(' ');
}
