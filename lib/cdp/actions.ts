// Interaction tools on the assigned tab (spec §9, §9.2, §9.4). Each one resolves its ref fresh, dispatches
// through this tab's debugger target only, observes the result, and returns a structured, verified outcome.
// Never: tab/window activation, Page.bringToFront, captureVisibleTab, OS input, or the clipboard (spec §3.2).

import { LIMITS } from '../shared/limits';
import type { ToolOutcome } from '../shared/types';
import { frameSessionIds } from './driver';
import { Aborted, defang, DOCUMENT_TEXT_FN, INTERACTIVE, PAGE_CALL_TIMEOUT_MS, PAGE_IS_SECRET, PageTimeout, resolveRef, timed, type ElementRef, type RefRegistry } from './snapshot';
import { held, stickyActivation, type CdpTarget, type TabTarget } from './target';

type Modifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

const INPUT_TIMEOUT_MS = 5_000;
const CHECK_TIMEOUT_MS = 2_000;
const CHECK_FLOOR_MS = 250;
const CAPTURE_TIMEOUT_MS = 5_000;
const CLICK_NAV_WINDOW_MS = 5_000;
const SETTLE_MS = 250;
const LOAD_GRACE_MS = 3_000;
const DEFAULT_WAIT_MS = 5_000;
const FILL_MAX_CHARS = 50_000;
const SCROLL_MAX_PX = 20_000;

// ---------------------------------------------------------------------------------------------------
// Pure helpers (unit-tested)

/**
 * http(s) only: rejects javascript:, data:, file:, chrome:, extension and other schemes (spec §9). With `base` (the
 * tab's URL), a path like "/search?page=2" resolves against it, as the snapshot shows same-origin links.
 */
export function validateNavigationUrl(raw: unknown, base?: string): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8_192) return { ok: false, error: 'Provide an absolute http(s) URL' };
  let u: URL;
  try {
    u = new URL(raw.trim(), base || undefined);
  } catch {
    return { ok: false, error: 'Not a valid URL (include https://, or give a path on the current site)' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: `Only http and https URLs are allowed (got ${u.protocol})` };
  if (u.username || u.password) return { ok: false, error: 'URLs with embedded credentials are not allowed' };
  return { ok: true, url: u.href };
}

export interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  location?: number;
}

const NAMED: Record<string, [code: string, keyCode: number, text?: string, location?: number]> = {
  Enter: ['Enter', 13, '\r'],
  Tab: ['Tab', 9],
  Escape: ['Escape', 27],
  Backspace: ['Backspace', 8],
  Delete: ['Delete', 46],
  ArrowUp: ['ArrowUp', 38],
  ArrowDown: ['ArrowDown', 40],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowRight: ['ArrowRight', 39],
  Home: ['Home', 36],
  End: ['End', 35],
  PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34],
  ' ': ['Space', 32, ' '],
  Shift: ['ShiftLeft', 16, undefined, 1],
  Control: ['ControlLeft', 17, undefined, 1],
  Alt: ['AltLeft', 18, undefined, 1],
  Meta: ['MetaLeft', 91, undefined, 1],
};
const ALIASES: Record<string, string> = {
  esc: 'Escape', return: 'Enter', space: ' ', spacebar: ' ', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft',
  right: 'ArrowRight', del: 'Delete', ctrl: 'Control', cmd: 'Meta', command: 'Meta', option: 'Alt', pgup: 'PageUp', pgdn: 'PageDown',
};
const NAMED_LOWER = new Map(Object.keys(NAMED).map((k) => [k.toLowerCase(), k]));
const PUNCT: Record<string, [code: string, keyCode: number]> = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};
const MODIFIERS: Modifier[] = ['Alt', 'Control', 'Meta', 'Shift'];
const MOD_BIT: Record<Modifier, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** CDP key definition for a named key or one character (US layout); undefined if unknown. */
export function keyDefinition(input: string): KeyDef | undefined {
  if (typeof input !== 'string' || !input) return undefined;
  const named = NAMED[input] ? input : (NAMED_LOWER.get(input.toLowerCase()) ?? ALIASES[input.toLowerCase()]);
  if (named !== undefined && NAMED[named]) {
    const [code, keyCode, text, location] = NAMED[named]!;
    return { key: named, code, keyCode, ...(text !== undefined && { text }), ...(location !== undefined && { location }) };
  }
  if ([...input].length !== 1) return undefined;
  if (/^[a-z]$/i.test(input)) return { key: input, code: `Key${input.toUpperCase()}`, keyCode: input.toUpperCase().charCodeAt(0), text: input };
  if (/^[0-9]$/.test(input)) return { key: input, code: `Digit${input}`, keyCode: input.charCodeAt(0), text: input };
  const p = PUNCT[input];
  return { key: input, code: p?.[0] ?? '', keyCode: p?.[1] ?? 0, text: input };
}

// With Control/Meta only editing chords reach the page; anything else could touch the clipboard or the browser
// outside this tab (spec §3.2): copy/cut/paste, tab switching, close, print, Ctrl+U view-source, Cmd+Y history.
// Extra Shift only where it means redo or extending a selection (Ctrl+Shift+I/Delete/A/B are browser UI), and
// never Alt with them (Cmd+Alt+I/U/J/B open DevTools, view-source, bookmarks).
const SELECTION_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
const CHORD_OK = new Set(['a', 'z', 'b', 'i', 'Enter', 'Backspace', 'Delete', ...SELECTION_KEYS]);
const CHORD_SHIFT_OK = new Set(['z', ...SELECTION_KEYS]);
const ALT_OK = new Set(['Enter', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);

/** Parses "Enter", "a", or "Control+a" (+ explicit modifiers) and applies the shortcut policy. */
export function parseKeyCombo(input: string, modifiers: Modifier[] = []): { def: KeyDef; modifiers: Modifier[] } | { error: string; blocked?: true } {
  const mods = new Set<Modifier>();
  for (const m of modifiers) {
    if (!MODIFIERS.includes(m)) return { error: `Unknown modifier "${String(m)}"` };
    mods.add(m);
  }
  let key = typeof input === 'string' ? input : '';
  if (key.length > 1 && key.includes('+')) {
    const parts = key.split('+');
    let last = parts.pop() ?? '';
    if (last === '' && parts.at(-1) === '') {
      parts.pop();
      last = '+';
    }
    const asMods = parts.map((p) => keyDefinition(p)?.key as Modifier | undefined);
    if (parts.length && asMods.every((m) => m !== undefined && MODIFIERS.includes(m))) {
      for (const m of asMods) mods.add(m!);
      key = last;
    }
  }
  const def = keyDefinition(key);
  if (!def) return { error: `Unknown key "${String(input).slice(0, 40)}". Use a named key (Enter, Escape, Tab, ArrowDown…) or one character.` };
  const base = /^[a-z]$/i.test(def.key) ? def.key.toLowerCase() : def.key;
  const ctrl = mods.has('Control') || mods.has('Meta');
  const shift = mods.has('Shift');
  const blocked = ctrl
    ? !CHORD_OK.has(base) || mods.has('Alt') || (shift && !CHORD_SHIFT_OK.has(base))
    : (mods.has('Alt') && !ALT_OK.has(base)) || (shift && base === 'Delete'); // Shift+Delete is cut
  if (blocked) {
    return { error: `The shortcut ${[...mods, def.key].join('+')} is not allowed: it could affect the clipboard or the browser outside this tab`, blocked: true };
  }
  return { def, modifiers: MODIFIERS.filter((m) => mods.has(m)) };
}

/** Redacts token-like and key=value secrets from console text (spec §9 read_console, §15). */
export function redactSecrets(s: string): string {
  return s
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]')
    .replace(/((?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth(?:orization)?|session(?:id)?|cookie|otp)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
}

/** Center of the first quad with visible area after clipping to the viewport; null when none. */
export function visibleCenter(quads: number[][], dx: number, dy: number, vw: number, vh: number): { x: number; y: number } | null {
  for (const q of quads) {
    if (q.length < 8) continue;
    const pts = [0, 1, 2, 3].map((i) => ({ x: Math.min(Math.max(q[2 * i]! + dx, 0), vw), y: Math.min(Math.max(q[2 * i + 1]! + dy, 0), vh) }));
    let area = 0;
    for (let i = 0; i < 4; i++) area += pts[i]!.x * pts[(i + 1) % 4]!.y - pts[(i + 1) % 4]!.x * pts[i]!.y;
    if (Math.abs(area) / 2 < 1) continue;
    return { x: pts.reduce((s, p) => s + p.x, 0) / 4, y: pts.reduce((s, p) => s + p.y, 0) / 4 };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Shared plumbing

/** An input event the background renderer did not acknowledge; it may still be delivered later. */
class InputTimeout extends PageTimeout {}

const input = <T>(p: Promise<T>) => timed(p, INPUT_TIMEOUT_MS, undefined, () => new InputTimeout());
/** Renderer-side command with a bound: it never answers while a confirm/prompt is open or the page is stuck (spec §9.3). */
const ask = <T = any>(t: CdpTarget, method: string, params: Record<string, unknown>, sessionId?: string) =>
  timed(t.send<T>(method, params, sessionId), PAGE_CALL_TIMEOUT_MS);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const describe = (el: ElementRef) => `${el.role}${el.name ? ` ${JSON.stringify(clip(el.name, 60))}` : ''} (${el.ref})`;
const cancelled = (): ToolOutcome => ({ status: 'cancelled', summary: 'Cancelled before anything was dispatched' });
const noop = () => {};

async function call<T>(t: CdpTarget, objectId: string, fn: string, args: unknown[], sessionId?: string): Promise<T> {
  const r = await ask(t, 'Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true }, sessionId);
  if (r?.exceptionDetails) throw new Error(`page function threw: ${String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 160)}`);
  return r?.result?.value as T;
}

function failure(t: CdpTarget, e: unknown, what: string): ToolOutcome {
  if (!t.attached) return { status: 'error', summary: `${what} failed: the debugger is no longer attached to the tab` };
  // Only pre-dispatch waits take the signal, so an abort here means nothing was dispatched.
  if (e instanceof Aborted) return cancelled();
  if (e instanceof InputTimeout) {
    return {
      status: 'needs_attention',
      summary: `${what}: the tab did not process input in the background; it may still be delivered when the tab is shown`,
      hint: 'Ask the user for help with request_user_input; do not retry blindly.',
    };
  }
  if (e instanceof PageTimeout) {
    return { status: 'needs_attention', summary: `${what}: ${e.message}`, hint: 'Ask the user for help with request_user_input; do not retry blindly.' };
  }
  const msg = String((e as Error)?.message ?? e);
  if (/no node|node with given id|could not find node|node is detached|unknown cdp session|cannot find context|no such session/i.test(msg)) {
    return { status: 'stale_reference', summary: `${what}: the element is gone`, hint: 'Call inspect_page and use a fresh ref.' };
  }
  // Spec §14: protocol text stays out of the activity log; the model still gets it.
  return { status: 'error', summary: `${what} failed unexpectedly`, evidence: defang(msg.slice(0, 200)) };
}

/**
 * Set once input or navigation that may change the page was sent. A pointer move alone does not count, and hover and
 * scroll never set it: they are journaled safe to repeat.
 */
interface Sent {
  sent: boolean;
}

/**
 * Spec §11.1, §11.2, A18: a non-success outcome reached after input or navigation was sent carries
 * `data.dispatched: true`. It may still have taken effect, so the journal records it as uncertain, never as a clean
 * failure that recovery could repeat.
 */
function afterSend(o: ToolOutcome, sent: boolean): ToolOutcome {
  return sent && o.status !== 'success' ? { ...o, data: { ...(o.data as object | undefined), dispatched: true } } : o;
}

const notInteractable = (el: ElementRef, reason: string, hint?: string): ToolOutcome => ({
  status: 'not_interactable',
  summary: `Cannot act on ${describe(el)}: ${reason}`,
  hint: hint ?? 'Call inspect_page to find an interactable element (close overlays or scroll first if needed).',
});

async function withRef(
  t: CdpTarget,
  refs: RefRegistry,
  ref: string,
  signal: AbortSignal,
  what: string,
  body: (el: ElementRef, objectId: string, d: Sent) => Promise<ToolOutcome>,
): Promise<ToolOutcome> {
  if (signal.aborted) return cancelled();
  if (typeof ref !== 'string' || !ref) return { status: 'invalid_input', summary: `${what}: a ref from inspect_page is required` };
  let r: Awaited<ReturnType<typeof resolveRef>>;
  const resolving = resolveRef(t, refs, ref);
  try {
    // Nothing is dispatched yet, so Stop may end this wait immediately (spec §8.3, A21).
    r = await timed(resolving, PAGE_CALL_TIMEOUT_MS, signal);
  } catch (e) {
    resolving.then((late) => late.ok && t.send('Runtime.releaseObject', { objectId: late.objectId }, late.el.sessionId), noop).catch(noop);
    return failure(t, e, what);
  }
  if (!r.ok) return { status: r.status, summary: `${what}: ${ref} is ${r.status === 'not_found' ? 'not a known element reference' : 'stale'}`, hint: r.hint };
  const { el, objectId } = r;
  const d: Sent = { sent: false };
  try {
    // From here on the body may dispatch: a pause that began while the ref was resolved sends nothing (spec §10).
    if (held(t, signal)) return cancelled();
    return afterSend(await body(el, objectId, d), d.sent);
  } catch (e) {
    return afterSend(failure(t, e, what), d.sent);
  } finally {
    t.send('Runtime.releaseObject', { objectId }, el.sessionId).catch(noop);
  }
}

/** Observes navigation, lifecycle, and dialogs on this tab while an action runs. */
interface PageWatch {
  st: { loaderId?: string; bfcache: boolean; sameDoc: boolean; requestedUrl?: string; popupUrl?: string; dialog?: string; lifecycle: Set<string> };
  poke(): void;
  until(pred: () => boolean, ms: number, signal?: AbortSignal): Promise<'ok' | 'timeout' | 'aborted'>;
  stop(): void;
}

function watchPage(t: CdpTarget): PageWatch {
  const st: PageWatch['st'] = { bfcache: false, sameDoc: false, lifecycle: new Set() };
  let wake = noop;
  const off = t.on((m, p, sid) => {
    if (m === 'Page.javascriptDialogOpening') st.dialog = String(p.type);
    // A new tab/window from any frame of this tab (window.open, target=_blank, form target) (spec §9.4, A17).
    else if (m === 'Page.windowOpen') st.popupUrl = String(p.url ?? '');
    else if (m === 'Page.frameRequestedNavigation' && /^new(Tab|Window)$/.test(String(p.disposition))) st.popupUrl = String(p.url ?? '');
    else if (!sid) {
      if (m === 'Page.lifecycleEvent' && p.frameId === t.mainFrameId) st.lifecycle.add(`${p.loaderId}:${p.name}`);
      else if (m === 'Page.frameNavigated' && !p.frame?.parentId) {
        st.loaderId = p.frame.loaderId;
        st.bfcache = p.type === 'BackForwardCacheRestore';
      } else if (m === 'Page.navigatedWithinDocument' && p.frameId === t.mainFrameId) st.sameDoc = true;
      else if (m === 'Page.frameRequestedNavigation' && p.frameId === t.mainFrameId) st.requestedUrl = String(p.url);
    }
    wake();
  });
  return {
    st,
    poke: () => wake(),
    until(pred, ms, signal) {
      return new Promise((resolve) => {
        if (pred()) return resolve('ok');
        if (signal?.aborted) return resolve('aborted');
        const done = (r: 'ok' | 'timeout' | 'aborted') => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          wake = noop;
          resolve(r);
        };
        const onAbort = () => done('aborted');
        const timer = setTimeout(() => done(pred() ? 'ok' : 'timeout'), Math.max(0, ms));
        signal?.addEventListener('abort', onAbort, { once: true });
        wake = () => {
          if (pred()) done('ok');
        };
      });
    },
    stop: off,
  };
}

/** A confirm/prompt/beforeunload dialog blocks the page until the user answers (alerts are auto-accepted). */
const blockingDialog = (w: PageWatch) => (w.st.dialog && w.st.dialog !== 'alert' ? w.st.dialog : undefined);

const dialogOutcome = (type: string): ToolOutcome => ({
  status: 'needs_attention',
  summary: `A ${type} dialog is open on the page and needs the user's response`,
  hint: 'The run pauses for the user; observe the page again after it is answered.',
  data: { dialog: type },
});

function effects(t: CdpTarget, w: PageWatch): string {
  const parts: string[] = [];
  if (w.st.dialog) parts.push(w.st.dialog === 'alert' ? 'an alert was shown and acknowledged' : `a ${w.st.dialog} dialog opened and waits for the user`);
  if (w.st.loaderId) parts.push(`the page navigated to ${t.url}`);
  else if (w.st.sameDoc) parts.push(`the URL changed to ${t.url}`);
  else if (w.st.requestedUrl) parts.push(`navigation requested to ${w.st.requestedUrl}`);
  // New tabs/windows are outside v1's workflow (spec §9.4): surface it so the run can pause for the user.
  if (w.st.popupUrl !== undefined) parts.push(`the page asked to open a new tab or window (${w.st.popupUrl || 'no URL'}); it is not controlled by the agent`);
  return defang(parts.join('; ')) || 'no navigation or dialog observed';
}

// Leave-page guard (spec §3.2, §4, A14, A17). Phase 0 P8: Chrome ACTIVATES a background tab to show its beforeunload
// prompt, whatever starts the navigation (Page.navigate/reload, history, location change, link, form submit). So a
// guarded page is never left by the agent: the outcome asks for the user instead, and nothing is dispatched.
// A tab the user is already looking at is not guarded (`inFront`): there is nothing to bring to the front, so leaving it
// is dispatched and a real prompt is answered on the dialog card the driver raises from its own signal.
// Chrome shows the prompt only on a page with sticky user activation (probed on Chromium 158: no gesture, or script
// without one, never prompts; a CDP click, key press, or insertText grants it). So a dispatch that brings no gesture of
// its own (navigate, history, scripts, page tools) leaves a guarded page nobody interacted with; a click or key press
// (`activates`) always checks, since it grants activation itself.
// ponytail: listener presence, not "will prompt": a handler that never calls preventDefault, or a dirty-form guard the
// page clears in its submit handler or around a router (pushState) link, still pauses. Upgrade: a "proceed here" response on the
// card (spec §3.5: an explicit user action may bring the tab forward) that re-dispatches without this check.
// ponytail: only the top-level window is checked; a guard inside an iframe is missed.
// `checked: false`: the check itself failed, so whether a prompt would show is unknown (the card must not claim one).
const leaveGuardOutcome = (checked: boolean): ToolOutcome => ({
  status: 'needs_attention',
  summary: checked
    ? 'Leaving this page would show a leave-page prompt that brings the tab to the foreground; nothing was sent'
    : 'Could not check whether leaving this page would show a leave-page prompt (which brings the tab to the foreground); nothing was sent',
  data: { reason: 'beforeunload', checked },
  // The tools layer raises the manual_step card itself (spec §10): the model must not ask a second time.
  hint: 'The run pauses for the user to do this step on the tab. When it resumes, call inspect_page and continue; do not ask again.',
});

/**
 * Removes the top window's leave-page guard: its main-world beforeunload listeners and `onbeforeunload` (status.md A1).
 * Called only for a page the user has not touched, or when the user allowed it: unsaved input on the page is lost, as
 * it would be if the user left it themselves. Whatever is left (a listener without a handler object, one the page adds
 * back) is found by the guard check that follows, which then pauses as before. restoreLeaveGuard() puts it back if
 * the step stays on the page.
 */
export async function dropLeaveGuard(t: CdpTarget): Promise<void> {
  await restoreLeaveGuard(t); // one at a time: the object group holds the last removal only
  // Recorded before the awaits, so a restore that arrives while the removal is still in flight waits for it.
  const rec: RemovedGuard = { epoch: t.documentEpoch, drop: Promise.resolve() };
  removedGuards.set(t, rec);
  let failure: unknown;
  rec.drop = (async () => {
    try {
      // A named group: handler objects come back only in the window handle's object group, and live until released.
      const r = await t.send('Runtime.evaluate', { expression: 'window', returnByValue: false, silent: true, objectGroup: LEAVE_GROUP });
      const objectId: string | undefined = r?.result?.objectId;
      if (!objectId) throw new Error('no window handle');
      const l = await t.send('DOMDebugger.getEventListeners', { objectId });
      const found = (l?.listeners ?? []).filter((x: { type?: string; handler?: { objectId?: string } }) => x.type === 'beforeunload' && x.handler?.objectId);
      // Returns the function that puts the guard back (in the same object group).
      const putBack = await t.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function () {
          var win = this, on = null, removed = [];
          try { on = win.onbeforeunload; win.onbeforeunload = null; } catch (e) {}
          for (var i = 0; i < arguments.length; i += 2) {
            if (arguments[i] === on) continue; // the property's own handler: put back as the property
            win.removeEventListener('beforeunload', arguments[i], arguments[i + 1]);
            removed.push([arguments[i], arguments[i + 1]]);
          }
          return function () {
            try { if (on && win.onbeforeunload == null) win.onbeforeunload = on; } catch (e) {}
            removed.forEach(function (x) { win.addEventListener('beforeunload', x[0], x[1]); });
          };
        }`,
        arguments: found.flatMap((x: { useCapture?: boolean; handler: { objectId: string } }) => [{ objectId: x.handler.objectId }, { value: x.useCapture === true }]),
        returnByValue: false,
      });
      rec.putBack = putBack?.result?.objectId;
    } catch (e) {
      failure = e;
      if (removedGuards.get(t) === rec) removedGuards.delete(t);
    }
  })();
  await rec.drop;
  if (failure) throw failure;
}

const LEAVE_GROUP = 'sidehands-leave';
/** The guard dropLeaveGuard last removed, per tab: its document, the page function that puts it back, and the in-flight removal. */
interface RemovedGuard {
  epoch: number;
  putBack?: string;
  drop: Promise<void>;
}
const removedGuards = new WeakMap<CdpTarget, RemovedGuard>();

/**
 * Puts back the guard dropLeaveGuard removed when the tab still shows that document: the step stayed on the page (an
 * in-app link, a failed submit, a download), where the user may keep working. The tools layer calls it after every
 * tool call. ponytail: a navigation the page starts after that (from a timer) meets the guard again, like any
 * navigation the agent cannot predict (cdp doc, known limitations).
 */
export async function restoreLeaveGuard(t: CdpTarget): Promise<void> {
  const r = removedGuards.get(t);
  if (!r) return;
  removedGuards.delete(t);
  try {
    // A timed-out drop may still be finishing the removal: wait for it so the guard is put back, not left off.
    await r.drop;
    if (r.putBack && t.attached && t.documentEpoch === r.epoch) {
      await t.send('Runtime.callFunctionOn', { objectId: r.putBack, functionDeclaration: 'function () { this(); }', returnByValue: true });
    }
  } finally {
    if (t.attached) t.send('Runtime.releaseObjectGroup', { objectGroup: LEAVE_GROUP }).catch(noop);
  }
}

async function hasLeaveGuard(t: CdpTarget, activates: boolean): Promise<boolean> {
  // The main world's default context: an isolated-world `window` handle lists none of the page's listeners (P8).
  const r = await t.send('Runtime.evaluate', { expression: 'window', returnByValue: false, silent: true });
  const objectId: string | undefined = r?.result?.objectId;
  if (!objectId) throw new Error('no window handle');
  try {
    const [l, prop] = await Promise.all([
      t.send('DOMDebugger.getEventListeners', { objectId }),
      t.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this.onbeforeunload != null; }', returnByValue: true }),
    ]);
    const guarded = (l?.listeners ?? []).some((x: { type?: string }) => x.type === 'beforeunload') || prop?.result?.value === true;
    // Only a definite "never activated" lets a gesture-less dispatch through; unknown counts as activated.
    return guarded && (activates || (await stickyActivation(t)) !== false);
  } finally {
    t.send('Runtime.releaseObject', { objectId }).catch(noop);
  }
}

/**
 * Pre-dispatch leave-page guard check of the tab's top-level page (Phase 0 P8). Undefined when it is fine to leave;
 * otherwise the outcome to return without dispatching: `needs_attention` with `data.reason: 'beforeunload'`, or
 * `cancelled`/`error` on Stop or detach. When the check itself fails, `failClosed` pauses with `data.checked: false`:
 * every caller that knows it leaves the top-level page (navigate/history, a link or submit click, Enter/Space that
 * follows or submits), since a page can make the check fail on purpose (security review; spec §3.2). Exported for the
 * other dispatchers that can leave the page (action scripts declaring navigate/submit; WebMCP calls fail open).
 * `activates`: the dispatch is itself a user gesture (a click or key press), so the page's own activation is moot.
 */
export async function leaveGuard(t: TabTarget, signal: AbortSignal, failClosed: boolean, what: string, activates = false): Promise<ToolOutcome | undefined> {
  try {
    // Only a hidden tab needs the user: showing the prompt there is what activates it (spec §3.2, Phase 0 P8).
    if (await timed(t.inFront(), CHECK_TIMEOUT_MS, signal)) return undefined;
    // A page only the agent touched holds none of the user's input: its guard goes, so no prompt shows (status.md A1).
    if (t.userTouched === false) await timed(dropLeaveGuard(t), CHECK_TIMEOUT_MS, signal);
    return (await timed(hasLeaveGuard(t, activates), CHECK_TIMEOUT_MS, signal)) ? leaveGuardOutcome(true) : undefined;
  } catch (e) {
    if (e instanceof Aborted || !t.attached) return failure(t, e, what);
    return failClosed ? leaveGuardOutcome(false) : undefined;
  }
}

// A form's fields hide its DOM properties of the same name (<input name="children">, "matches", "parentNode"), so page
// functions that walk over arbitrary elements read through the prototypes. `n[name]` is for what no prototype has.
export const PROP = `function (n, name) {
  for (var p = Object.getPrototypeOf(n); p; p = Object.getPrototypeOf(p)) {
    var d = Object.getOwnPropertyDescriptor(p, name);
    if (d) return d.get ? d.get.call(n) : d.value;
  }
  return n[name];
}`;

// A link that loads another document: not a same-document #fragment, not a javascript: URL.
// ponytail: navigation from arbitrary click/key handlers (javascript: links, router code) can't be predicted.
const PAGE_LINK_LEAVES = `function (a) {
  var href = String(a.href || ''), here = String((a.ownerDocument && a.ownerDocument.URL) || '');
  if (!href || /^javascript:/i.test(href)) return false;
  return !(href.indexOf('#') !== -1 && href.split('#')[0] === here.split('#')[0]);
}`;

// Where activating a link (`form` absent) or a form's submitter (`el` null: no submit button) loads, from the effective
// target as HTML resolves it: the link's target or the submitter's formtarget, else the form's target, else the first
// <base target> (spec §9.4). 'new': a new tab or window, which Chrome makes the active tab (Phase 0 P8), so it is
// refused (§3.2). 'top': this tab's top-level document, whose leave-page guard is checked first. 'frame': a subframe
// only; the top document's beforeunload does not fire then.
// ponytail: frames named in other documents of the tab count as 'new' (refused); an iframe's own guard is not checked.
const PAGE_NAV_SCOPE = `function (el, form) {
  var prop = ${PROP}, has = function (e, a) { return prop(e, 'hasAttribute').call(e, a); }, get = function (e, a) { return prop(e, 'getAttribute').call(e, a); };
  var doc = prop(el || form, 'ownerDocument'), win = doc.defaultView, base = doc.querySelector('base[target]');
  var name = base ? base.getAttribute('target') : '';
  if (form && has(form, 'target')) name = get(form, 'target');
  if (el && has(el, form ? 'formtarget' : 'target')) name = get(el, form ? 'formtarget' : 'target');
  var top = !win || !win.top || win === win.top;
  if (!name || /^_self$/i.test(name)) return top ? 'top' : 'frame';
  if (/^_top$/i.test(name)) return 'top';
  if (/^_parent$/i.test(name)) return top || win.parent === win.top ? 'top' : 'frame';
  return Array.prototype.some.call(doc.getElementsByName(name), function (f) { return f.nodeName === 'IFRAME' || f.nodeName === 'FRAME'; }) ? 'frame' : 'new';
}`;

// Where pressing Enter or Space on the focused element (or `this` element) loads; null when nowhere. Enter follows a
// link, presses a submit button, or implicitly submits the field's form through its default button; Space presses a
// submit button. Shift, Control, or Meta turn a link or a submission into a new tab or window (Blink takes the
// disposition from the key event's modifiers). ponytail: focus inside an iframe (activeElement is the frame) is not
// predicted; a popup from it is still detected afterwards.
const KEY_NAV_FN = `function (key, mods) {
  var el = this.nodeType === 9 ? this.activeElement : this;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || (key !== 'Enter' && key !== ' ')) return null;
  var scope = ${PAGE_NAV_SCOPE}, tag = el.nodeName, type = String(el.type || '').toLowerCase(), to = null;
  var modified = mods.some(function (m) { return m !== 'Alt'; });
  if (tag === 'A' || tag === 'AREA') {
    if (key !== 'Enter' || !el.href) return null;
    to = modified ? 'new' : scope(el);
    if (to !== 'new' && !(${PAGE_LINK_LEAVES})(el)) return null;
    return { to: to, href: el.href, modified: modified };
  }
  if (!el.form || (tag !== 'BUTTON' && tag !== 'INPUT')) return null;
  if (type === 'submit' || type === 'image') to = scope(el, el.form);
  else if (key === 'Enter' && tag === 'INPUT' && type !== 'button' && type !== 'reset') {
    var dflt = Array.prototype.find.call(el.form.elements || [], function (c) {
      return (c.nodeName === 'BUTTON' || c.nodeName === 'INPUT') && (c.type === 'submit' || c.type === 'image');
    });
    to = scope(dflt || null, el.form);
  }
  return to && { to: modified ? 'new' : to, modified: modified };
}`;

type KeyNav = { to: 'new' | 'top' | 'frame'; href?: string; modified: boolean } | null;

/** A key press that would open a new tab or window: refused before any input, like a new-tab click (spec §3.2, §9.4). */
function keyNewTab(combo: string, nav: NonNullable<KeyNav>): ToolOutcome {
  const v = nav.href ? validateNavigationUrl(nav.href) : undefined;
  return {
    status: 'not_interactable',
    summary: `Cannot press ${combo} here: it would open a new tab or window, which is not supported`,
    hint: v?.ok
      ? `Open it in this tab with navigate {"url": ${JSON.stringify(v.url)}}.`
      : nav.modified
        ? 'Press the key without Shift, Control, or Meta to stay in this tab.'
        : 'Ask the user with request_user_input; new tabs are outside this task.',
  };
}

/**
 * After dispatched input: a confirm/prompt/beforeunload dialog or a new tab/window means the run must pause for the
 * user (spec §9.4, A17). `data.popupUrl` lets the tools layer pick the 'popup' attention category.
 */
function attentionAfter(t: CdpTarget, w: PageWatch, done: string): ToolOutcome | undefined {
  const dialog = blockingDialog(w);
  if (dialog) return { status: 'needs_attention', summary: `${done}; a ${dialog} dialog opened and needs the user's response`, evidence: effects(t, w), hint: 'The run pauses for the user; observe the page again after it is answered.' };
  if (w.st.popupUrl !== undefined) {
    return {
      status: 'needs_attention',
      summary: `${done}; the page opened a new tab or window, which the agent does not control`,
      evidence: effects(t, w),
      data: { popupUrl: w.st.popupUrl },
      hint: 'The run pauses for the user. Continue in this tab (e.g. navigate to that URL) only if the user agrees.',
    };
  }
  return undefined;
}

/**
 * After input that asked this tab to load another page (a link, a submit, a location change): wait for that page, so
 * the next observation reads it rather than the page being left (spec §9.2 step 5). Bounded: CLICK_NAV_WINDOW_MS for
 * the new page to commit, then the navigation timeout for its load. Ends early on a dialog, a popup, or Stop.
 * '' when there is nothing to add to the evidence.
 */
async function followNavigation(w: PageWatch, signal: AbortSignal): Promise<string> {
  if (w.st.requestedUrl === undefined && w.st.loaderId === undefined) return '';
  const deadline = Date.now() + LIMITS.navigationTimeoutMs;
  const interrupted = () => !!blockingDialog(w) || w.st.popupUrl !== undefined;
  const r = await w.until(() => w.st.loaderId !== undefined || w.st.sameDoc || interrupted(), CLICK_NAV_WINDOW_MS, signal);
  if (r === 'aborted' || interrupted() || w.st.sameDoc || w.st.bfcache) return '';
  if (w.st.loaderId === undefined) return `; the new page had not arrived after ${CLICK_NAV_WINDOW_MS / 1000} s`;
  const load = await waitLoad(w, w.st.loaderId, deadline, signal);
  return load === 'load' ? '; load event fired' : load === 'dcl' ? '; DOMContentLoaded fired (subresources still loading)' : load === 'timeout' ? '; the new page was still loading' : '';
}

// ---------------------------------------------------------------------------------------------------
// Pointer actions

// Whether `el` can be acted on at this point. With `forClick`, what may not be clicked is checked twice: from `el` and,
// after the hit test, from the element under the point, which gets the events (a row's centre may be a link). Both walks
// go up through slots and shadow hosts, as the events and a link's or button's action do (spec §3.2, §9.4).
const HIT_FN = `function (x, y, forClick) {
  var prop = ${PROP};
  var is = function (e, sel) { return prop(e, 'matches').call(e, sel); };
  var attr = function (e, name) { return prop(e, 'getAttribute').call(e, name); };
  var up = function (n) { return prop(n, 'parentNode') || prop(n, 'host'); };
  var el = prop(this, 'nodeType') === 1 ? this : prop(this, 'parentElement');
  if (!el || !prop(el, 'isConnected')) return { ok: false, reason: 'it is no longer in the document' };
  var disabled = { ok: false, reason: 'it is disabled' };
  if (!forClick && (is(el, ':disabled') || attr(el, 'aria-disabled') === 'true')) return disabled;
  var scope = ${PAGE_NAV_SCOPE};
  // Why a click from \`from\` must not be sent, else whether it leaves this tab's top-level document.
  var check = function (from) {
    var tag = prop(from, 'nodeName'), type = String(from.type || '').toLowerCase(), aria = null, a = null, sub = null, label = null;
    for (var n = from; n; n = prop(n, 'assignedSlot') || up(n)) {
      if (prop(n, 'nodeType') !== 1) continue;
      var name = prop(n, 'nodeName');
      // Above the element itself a disabled fieldset leaves its links and text working; a disabled button does not.
      if ((n === el || name === 'BUTTON' || (n === from && name !== 'FIELDSET')) && is(n, ':disabled')) return disabled;
      // The nearest element that has aria-disabled decides.
      if (aria === null) aria = attr(n, 'aria-disabled');
      if (!label && name === 'LABEL') label = n;
      // A link in an editable area takes the caret, not the click.
      if (!a && is(n, 'a[href], area[href]') && !prop(n, 'isContentEditable')) a = n;
      if (!sub && is(n, 'button, input')) sub = n;
    }
    if (aria === 'true') return disabled;
    if (tag === 'SELECT') return { ok: false, reason: 'it is a native select; use select_option' };
    if (tag === 'INPUT' && /^(file|color|date|datetime-local|month|week|time)$/.test(type))
      return { ok: false, reason: type === 'file' ? 'file uploads need the user' : 'it opens a native picker; use fill with the value' };
    // A label activates its control: one for a file input opens the chooser too (spec §3.2). A script calling
    // input.click() is caught by the driver's file-chooser interception instead.
    var control = label && label.control;
    if (control && control.nodeName === 'INPUT' && String(control.type).toLowerCase() === 'file') return { ok: false, reason: 'file uploads need the user' };
    // A link or submit whose effective target is a new tab would take focus (§3.2, §9.4). ponytail: script-driven
    // window.open is only detected after the click (Page.windowOpen -> needs_attention).
    var linkTo = a ? scope(a) : null;
    if (linkTo === 'new') return { ok: false, newTab: true, reason: 'the link opens a new tab, which is not supported', href: a.href };
    var form = sub && (sub.type === 'submit' || sub.type === 'image') ? sub.form : null;
    var submitTo = form ? scope(sub, form) : null;
    if (submitTo === 'new') return { ok: false, newTab: true, reason: 'it submits the form into a new tab, which is not supported' };
    // Leaving this tab's top-level document: checked for a leave-page guard before dispatch (Phase 0 P8).
    return { ok: true, navigates: submitTo === 'top' || (linkTo === 'top' && (${PAGE_LINK_LEAVES})(a)) };
  };
  var own = forClick ? check(el) : { ok: true, navigates: false };
  if (!own.ok) return own;
  var visible = prop(el, 'checkVisibility');
  if (typeof visible === 'function' && !visible.call(el, { visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
  var rootOf = prop(el, 'getRootNode'), root = rootOf && rootOf.call(el);
  var from = root && typeof root.elementFromPoint === 'function' ? root : prop(el, 'ownerDocument');
  var hit = from.elementFromPoint(x, y);
  while (hit && prop(hit, 'shadowRoot')) { var inner = prop(hit, 'shadowRoot').elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
  if (!hit) return { ok: false, reason: 'nothing is rendered at its position' };
  var reached = false;
  for (var n = hit; n && !reached; n = up(n)) reached = n === el;
  // What names a control: its words, or, with none, its markup, so that one icon button is told from another.
  var describe = function (c) {
    var img = prop(c, 'querySelector').call(c, 'img[alt]');
    var words = [String(prop(c, 'textContent') || '').trim(), attr(c, 'href'), attr(c, 'aria-label'), attr(c, 'title'), attr(c, 'name'),
      attr(c, 'value'), attr(c, 'alt'), img && attr(img, 'alt')].map(function (w) { return String(w || '').slice(0, 100); });
    var named = words.join('');
    return [prop(c, 'nodeName'), attr(c, 'type') || ''].concat(words, named ? '' : String(prop(c, 'outerHTML')).slice(0, 500)).join('\\n');
  };
  // The innermost control strictly inside the target that the point is in, described, or ''. Through slots too: a shadow
  // root may put its button around one.
  var control = '', roles = ${JSON.stringify([...INTERACTIVE])};
  for (var c = hit; reached && !control && c && c !== el; c = prop(c, 'assignedSlot') || up(c))
    if (prop(c, 'nodeType') === 1 && (is(c, 'a[href], area[href], button, input, select, textarea, label, summary') || roles.indexOf(attr(c, 'role')) !== -1))
      control = describe(c);
  var near = !reached && prop(hit, 'closest'), label = near ? near.call(hit, 'label') : null;
  if (reached || (label && label.control === el)) {
    if (!forClick) return own;
    var under = check(hit);
    if (under.ok) return { ok: true, navigates: own.navigates || under.navigates, control: control };
    under.control = control;
    under.reason = 'what is at its centre cannot be clicked: ' + under.reason;
    return under;
  }
  var id = prop(hit, 'id'), cls = prop(hit, 'className');
  var d = prop(hit, 'nodeName').toLowerCase() + (id ? '#' + id : '') +
    (typeof cls === 'string' && cls.trim() ? '.' + cls.trim().split(/\\s+/).slice(0, 2).join('.') : '');
  return { ok: false, covered: true, reason: 'it is covered by another element (' + d.slice(0, 80) + ')' };
}`;

/**
 * Run on an iframe element: is it on top at this point of the page around it? ponytail: an iframe that itself sits in a
 * same-origin frame counts as uncovered; its point would first need converting to that frame's coordinates.
 */
const FRAME_HIT_FN = `function (x, y) {
  return this.ownerDocument.defaultView === top ? (${HIT_FN}).call(this, x, y, false) : { ok: true };
}`;

/** Offset of the element's frame viewport in top-level viewport coordinates; null when it can't be computed. */
async function frameOffset(t: CdpTarget, el: ElementRef): Promise<{ dx: number; dy: number; owner?: number } | null> {
  if (!el.sessionId && (!el.frameId || el.frameId === t.mainFrameId)) return { dx: 0, dy: 0 };
  // ponytail: one cross-process level (owner iframe in the tab's main session); nested OOPIFs report not_interactable.
  try {
    const { backendNodeId } = await ask(t, 'DOM.getFrameOwner', { frameId: el.frameId });
    if (el.sessionId) await ask(t, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(noop);
    const { model } = await ask(t, 'DOM.getBoxModel', { backendNodeId });
    return { dx: Number(model.content[0]), dy: Number(model.content[1]), owner: backendNodeId };
  } catch (e) {
    if (e instanceof PageTimeout) throw e;
    return null;
  }
}

/**
 * In top-level viewport coordinates. `navigates`: a click here likely leaves the top-level document (link or submit), so
 * the leave guard applies. `frame`: the point is in an OOPIF, whose own session gets the input (see sendMouse).
 */
/** `control`: the control inside the element that the point is in, described; '' for none. */
type Point = { x: number; y: number; navigates?: boolean; control?: string; frame?: { sessionId: string; dx: number; dy: number }; local?: [number, number] };
type HitFailure = { error: string; covered?: boolean; href?: string; newTab?: boolean };
type PointResult = Point | HitFailure;

/**
 * Fresh geometry for `objectId` (an element in `el`'s frame): scroll into view, clip to the viewport, and hit-test.
 * Same-process frame quads are already top-level; OOPIF quads are frame-local and get the owner offset.
 */
async function pointerAt(t: CdpTarget, el: ElementRef, objectId: string, forClick: boolean): Promise<PointResult> {
  const sid = el.sessionId;
  await ask(t, 'DOM.scrollIntoViewIfNeeded', { objectId }, sid).catch((e) => (e instanceof PageTimeout ? Promise.reject(e) : undefined));
  const off = await frameOffset(t, el);
  if (!off) return { error: 'it is inside a nested cross-origin frame that cannot be targeted' };
  const [quads, metrics] = await Promise.all([
    ask(t, 'DOM.getContentQuads', { objectId }, sid).then(
      (r) => (r?.quads ?? []) as number[][],
      (e) => (e instanceof PageTimeout ? Promise.reject(e) : ([] as number[][])),
    ),
    ask(t, 'Page.getLayoutMetrics', {}),
  ]);
  const vp = metrics?.cssLayoutViewport ?? {};
  const pt = visibleCenter(quads, sid ? off.dx : 0, sid ? off.dy : 0, Number(vp.clientWidth ?? 0), Number(vp.clientHeight ?? 0));
  if (!pt) return { error: 'it has no visible area in the viewport' };
  const local: [number, number] = [pt.x - off.dx, pt.y - off.dy];
  const hit = await call<{ ok: boolean; reason?: string; navigates?: boolean; control?: string } & Omit<HitFailure, 'error'>>(t, objectId, HIT_FN, [...local, forClick], sid);
  if (!hit?.ok) return { error: defang(String(hit?.reason ?? 'the hit test failed')), covered: hit?.covered, href: hit?.href, newTab: hit?.newTab };
  const found = { ...pt, local, navigates: hit.navigates === true, control: String(hit.control ?? '') };
  if (!sid) return found;
  // The frame can't see what the page around it puts on top, and input sent to the frame would go straight through it.
  const { object } = await ask(t, 'DOM.resolveNode', { backendNodeId: off.owner });
  try {
    const over = await call<{ ok: boolean; reason?: string }>(t, object.objectId, FRAME_HIT_FN, [pt.x, pt.y]);
    if (!over?.ok) return { error: `its frame cannot be clicked there: ${defang(String(over?.reason ?? 'the hit test failed'))}`, covered: true };
  } finally {
    t.send('Runtime.releaseObject', { objectId: object.objectId }).catch(noop);
  }
  return { ...found, frame: { sessionId: sid, dx: off.dx, dy: off.dy } };
}

function pointerFailure(el: ElementRef, r: HitFailure): ToolOutcome {
  if (r.href) {
    const v = validateNavigationUrl(r.href);
    if (v.ok) return notInteractable(el, r.error, `Open it in this tab with navigate {"url": ${JSON.stringify(v.url)}}.`);
  }
  if (r.newTab) return notInteractable(el, r.error, 'Ask the user with request_user_input; new tabs are outside this task.');
  return notInteractable(el, r.error, r.covered ? 'Close the covering dialog/overlay or scroll, then inspect_page again.' : undefined);
}

/**
 * A point in an OOPIF goes to that frame's own session, in its coordinates. Sent through the main session, Chrome has to
 * work out which frame is under the point, and in a background tab it can miss: the input is acknowledged and the frame
 * never gets it (about half the clicks on Linux, J22b).
 */
function sendMouse(t: CdpTarget, p: Point, event: { type: string } & Record<string, unknown>) {
  return t.send('Input.dispatchMouseEvent', { ...event, x: p.x - (p.frame?.dx ?? 0), y: p.y - (p.frame?.dy ?? 0), pointerType: 'mouse' }, p.frame?.sessionId);
}

function mouse(t: CdpTarget, type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', p: Point) {
  const press = type !== 'mouseMoved';
  return input(sendMouse(t, p, { type, button: press ? 'left' : 'none', buttons: type === 'mousePressed' ? 1 : 0, clickCount: press ? 1 : 0 }));
}

/** `still`: asked after the pointer arrived, right before the press; an outcome means nothing is pressed. */
async function pointerClick(t: TabTarget, el: ElementRef, p: Point, signal: AbortSignal, d: Sent, still?: () => Promise<ToolOutcome | undefined>): Promise<ToolOutcome> {
  if (signal.aborted) return cancelled();
  if (p.navigates) {
    const guard = await leaveGuard(t, signal, true, 'Click', true);
    if (guard) return guard;
  }
  if (held(t, signal)) return cancelled(); // a pause during the checks above (spec §10)
  const w = watchPage(t);
  try {
    t.expectNavigation(CLICK_NAV_WINDOW_MS);
    let pressed = false;
    try {
      await mouse(t, 'mouseMoved', p);
      const changed = await still?.();
      if (changed) {
        t.expectNavigation(0);
        return changed;
      }
      // The move ack can take up to INPUT_TIMEOUT_MS in a background tab: Stop or a pause during it must not press
      // (spec §8.3, §10, A05).
      if (held(t, signal)) {
        t.expectNavigation(0); // nothing was pressed: a navigation now is not ours
        return { status: 'cancelled', summary: `Cancelled: the pointer moved over ${describe(el)} but nothing was pressed` };
      }
      pressed = d.sent = true;
      await mouse(t, 'mousePressed', p);
      pressed = false;
      await mouse(t, 'mouseReleased', p);
    } catch (e) {
      // Queue the matching release so a renderer that catches up later doesn't keep the button down.
      if (pressed) sendMouse(t, p, { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1 }).catch(noop);
      // confirm()/prompt() blocks the renderer until answered, so the release isn't acknowledged.
      if (!(e instanceof InputTimeout && w.st.dialog)) throw e;
    }
    await sleep(SETTLE_MS); // dispatched: finish observing even if cancelled now
    const loaded = await followNavigation(w, signal);
    return (
      attentionAfter(t, w, `Clicked ${describe(el)}`) ?? {
        status: 'success',
        summary: `Clicked ${describe(el)}`,
        evidence: effects(t, w) + loaded,
        hint: 'A delivered click is not proof of its effect; verify with inspect_page mode "delta".',
      }
    );
  } finally {
    w.stop();
  }
}

// The visible element inside `this` whose whole text is `want`, whitespace collapsed (record and repeat §5): rows,
// list items and cards get no ref. Returns that element, or else how many there are (-1: more than `max` elements to
// search). Nested elements with the same text are one match, the innermost. Open shadow roots are searched.
// ponytail: the text compared is innerText: CSS ::before/::after text and text in a nested shadow root are not part of
// it, and text inside a frame is not searched.
const BY_TEXT_FN = `function (want, max) {
  var norm = function (s) { return String(s || '').replace(/\\s+/g, ' ').trim(); };
  var target = norm(want), prop = ${PROP};
  var up = function (n) { return prop(n, 'parentNode') || prop(n, 'host'); };
  var kind = prop(this, 'nodeType');
  var root = kind === 9 ? this.body || this.documentElement : kind === 1 ? this : prop(this, 'parentElement');
  var all = root ? [root] : [], found = [];
  for (var i = 0; i < all.length; i++) {
    var el = all[i], shadow = prop(el, 'shadowRoot'), lists = [shadow && prop(shadow, 'children'), prop(el, 'children')];
    for (var l = 0; l < 2; l++) for (var k = 0; lists[l] && k < lists[l].length; k++) all.push(lists[l][k]);
    if (all.length > max) return -1;
    if (!prop(el, 'checkVisibility').call(el, { visibilityProperty: true, opacityProperty: true })) continue;
    if (!Array.prototype.some.call(prop(el, 'getClientRects').call(el), function (r) { return r.width > 0 && r.height > 0; })) continue;
    if (norm(prop(el, 'innerText')) === target) found.push(el);
  }
  var outer = new Set();
  found.forEach(function (e) { for (var p = up(e); p; p = up(p)) outer.add(p); });
  var inner = found.filter(function (e) { return !outer.has(e); });
  return inner.length === 1 ? inner[0] : inner.length;
}`;

// Run on the element found, just before the press: a list that reuses its rows while scrolling may have put another
// entry in it, or moved it. :hover applies by now, so added text is accepted: CSS that reveals some leaves textContent
// as it was when the element was found, and what a script adds keeps the wanted words whole and in order. The same
// checks must also still pass at the point that will be pressed, and hover must not have put a control or a link that
// leaves the page there. Returns '' to press, 'control' or 'changed'.
// ponytail: text that a script replaces on hover, or adds run together with a wanted word, reads as a changed entry.
// Accepted wrongly: a reused element with the same whole words in the same order ("Ann Lee", then "Ann Marie Lee"), or
// one that only shows another part of unchanged content.
const STILL_THERE_FN = `function (want, before, x, y, control, navigates) {
  var prop = ${PROP};
  var words = function (s) { return String(s || '').replace(/\\s+/g, ' ').trim().split(' '); };
  var same = prop(this, 'textContent') === before;
  if (!same) {
    var now = words(prop(this, 'innerText')), at = 0;
    same = words(want).every(function (w) { return (at = now.indexOf(w, at) + 1) > 0; });
  }
  if (!prop(this, 'isConnected') || !same) return 'changed';
  var hit = (${HIT_FN}).call(this, x, y, true);
  if ((hit.control && hit.control !== control) || (hit.navigates && !navigates)) return 'control';
  return hit.ok ? '' : 'changed';
}`;

// The textContent to compare with later, only if the element still has the wanted text in this same call.
const TEXT_CONTENT_FN = `function (want) {
  var prop = ${PROP};
  var norm = function (s) { return String(s || '').replace(/\\s+/g, ' ').trim(); };
  return norm(prop(this, 'innerText')) === norm(want) ? prop(this, 'textContent') : null;
}`;

/** The one element inside the region with that text, or why nothing is clicked. No page text in either (spec §9.2). */
async function findByText(t: CdpTarget, region: ElementRef, objectId: string, text: string): Promise<{ found: string } | ToolOutcome> {
  const r = await ask(
    t,
    'Runtime.callFunctionOn',
    { objectId, functionDeclaration: BY_TEXT_FN, arguments: [{ value: text }, { value: LIMITS.clickTextMaxElements }], returnByValue: false },
    region.sessionId,
  );
  if (r?.exceptionDetails) throw new Error(`page function threw: ${String(r.exceptionDetails.text).slice(0, 160)}`);
  if (r?.result?.objectId) return { found: r.result.objectId };
  const n = Number(r?.result?.value) || 0;
  const where = `${region.role} (${region.ref})`;
  if (n < 0) return { status: 'invalid_input', summary: `Click: ${where} is too large to search for a text`, hint: 'Use a narrower region ref, or the element\'s own ref.' };
  if (n === 0) {
    return {
      status: 'not_found',
      summary: `Click: no visible element inside ${where} has exactly that text`,
      hint: 'Check the spelling and case with inspect_page or extract, then use the region ref that holds it, or the element\'s own ref. Text inside a frame needs a ref from inside that frame.',
    };
  }
  return {
    status: 'invalid_input',
    summary: `Click: ${n} elements inside ${where} have that text, so none was clicked`,
    hint: 'Use a narrower region ref that holds only one of them, a text only that one has, or its own ref.',
  };
}

export function click(t: TabTarget, refs: RefRegistry, i: { ref: string; text?: string }, signal: AbortSignal): Promise<ToolOutcome> {
  const text = i?.text;
  if (text !== undefined && (typeof text !== 'string' || !text.trim() || text.length > LIMITS.clickTextMaxChars)) {
    return Promise.resolve({ status: 'invalid_input', summary: `Click: text must be 1 to ${LIMITS.clickTextMaxChars} characters, not only spaces` });
  }
  return withRef(t, refs, i?.ref, signal, 'Click', async (el, objectId, d) => {
    const press = async (target: ElementRef, id: string, still?: (p: Point) => Promise<ToolOutcome | undefined>) => {
      const p = await pointerAt(t, target, id, true);
      if ('error' in p) return pointerFailure(target, p);
      return pointerClick(t, target, p, signal, d, still && (() => still(p)));
    };
    if (text === undefined) return press(el, objectId);
    const match = await findByText(t, el, objectId, text);
    if (!('found' in match)) return match;
    try {
      const changed: ToolOutcome = {
        status: 'stale_reference',
        summary: `Click: the element with that text in ${el.role} (${el.ref}) changed or was covered before the press; nothing was clicked`,
        hint: 'Try again.',
      };
      const before = await call<string | null>(t, match.found, TEXT_CONTENT_FN, [text], el.sessionId);
      if (typeof before !== 'string') return changed;
      // The element found is in the region's frame; outcomes name the region, never the page's text.
      return await press({ ...el, role: `the text match in ${el.role}` }, match.found, async (p) => {
        const now = await call<string>(t, match.found, STILL_THERE_FN, [text, before, ...p.local!, p.control, p.navigates], el.sessionId);
        if (now === '') return undefined;
        if (now !== 'control') return changed;
        return {
          status: 'not_interactable',
          summary: `Click: a control appeared under the pointer on the text match in ${el.role} (${el.ref}); nothing was clicked`,
          hint: 'Use the text of a smaller part of the entry, such as its name.',
        };
      });
    } finally {
      t.send('Runtime.releaseObject', { objectId: match.found }, el.sessionId).catch(noop);
    }
  });
}

export function hover(t: TabTarget, refs: RefRegistry, i: { ref: string }, signal: AbortSignal): Promise<ToolOutcome> {
  return withRef(t, refs, i?.ref, signal, 'Hover', async (el, objectId) => {
    const p = await pointerAt(t, el, objectId, false);
    if ('error' in p) return pointerFailure(el, p);
    if (held(t, signal)) return cancelled();
    await mouse(t, 'mouseMoved', p);
    await sleep(SETTLE_MS);
    return { status: 'success', summary: `Pointer is over ${describe(el)}`, evidence: `virtual pointer at (${Math.round(p.x)}, ${Math.round(p.y)}) in this tab`, hint: 'Call inspect_page to see menus or tooltips it revealed.' };
  });
}

// ---------------------------------------------------------------------------------------------------
// fill

const FILL_CHECK_FN = `function () {
  var el = this, tag = el.nodeName, type = String(el.type || '').toLowerCase();
  if (el.isContentEditable) return { ok: true };
  if (tag === 'SELECT') return { ok: false, reason: 'it is a select; use select_option' };
  if (tag === 'INPUT' && /^(checkbox|radio)$/.test(type)) return { ok: false, reason: 'it is a checkbox or radio; use set_checked' };
  if (tag !== 'TEXTAREA' && !(tag === 'INPUT' && !/^(file|button|submit|reset|image|hidden)$/.test(type))) return { ok: false, reason: 'it is not an editable field' };
  if (el.matches(':disabled')) return { ok: false, reason: 'it is disabled' };
  if (el.readOnly) return { ok: false, reason: 'it is read-only' };
  return { ok: true };
}`;

// Runs after DOM.focus. Clears through the native value setter so React-style controlled inputs see the change.
const FILL_PREP_FN = `function (mode) {
  var el = this, tag = el.nodeName, type = String(el.type || '').toLowerCase();
  var secret = (${PAGE_IS_SECRET})(el);
  if (el.isContentEditable) {
    var doc = el.ownerDocument, sel = doc.getSelection(), r = doc.createRange();
    r.selectNodeContents(el);
    if (mode === 'append') r.collapse(false);
    sel.removeAllRanges(); sel.addRange(r);
    return { plan: 'type', kind: 'editable', secret: secret, beforeLen: mode === 'append' ? el.innerText.replace(/\\n$/, '').length : 0 };
  }
  var beforeLen = String(el.value).length;
  if (/^(date|time|datetime-local|month|week|range|color)$/.test(type)) return { plan: 'setter', kind: 'input', secret: secret, beforeLen: beforeLen };
  if (mode === 'append') {
    try { el.setSelectionRange(beforeLen, beforeLen); } catch (e) { return { plan: 'setter', kind: 'input', secret: secret, beforeLen: beforeLen }; }
    return { plan: 'type', kind: 'input', secret: secret, beforeLen: beforeLen };
  }
  var proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  return { plan: 'type', kind: 'input', secret: secret, beforeLen: 0 };
}`;

const SET_FN = `function (value, mode) {
  var el = this;
  var proto = el.nodeName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, mode === 'append' ? el.value + value : value);
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

// Compares inside the page so a password value never travels back to the extension.
const VERIFY_FN = `function (value, mode, beforeLen, fireChange) {
  var el = this, editable = el.isContentEditable;
  var cur = editable ? el.innerText.replace(/\\u00a0/g, ' ').replace(/\\n$/, '') : String(el.value);
  var want = editable ? value.replace(/\\u00a0/g, ' ') : value;
  var ok = mode === 'append'
    ? cur.length === beforeLen + want.length && cur.slice(cur.length - want.length) === want
    : cur === want;
  if (ok && fireChange && !editable) el.dispatchEvent(new Event('change', { bubbles: true }));
  var invalid = !!((el.validity && !el.validity.valid) || el.getAttribute('aria-invalid') === 'true');
  var secret = (${PAGE_IS_SECRET})(el);
  return { ok: ok, length: cur.length, shown: secret ? null : cur.slice(0, 120),
    invalid: invalid, message: invalid && !secret ? String(el.validationMessage || '').slice(0, 120) : '' };
}`;

interface FillPrep {
  plan: 'type' | 'setter';
  kind: 'input' | 'editable';
  secret: boolean;
  beforeLen: number;
}
interface FillVerify {
  ok: boolean;
  length: number;
  shown: string | null;
  invalid: boolean;
  message: string;
}

export function fill(t: TabTarget, refs: RefRegistry, i: { ref: string; value: string; mode?: 'replace' | 'append' }, signal: AbortSignal): Promise<ToolOutcome> {
  if (typeof i?.value !== 'string') return Promise.resolve({ status: 'invalid_input', summary: 'Fill: value must be a string' });
  if (i.value.length > FILL_MAX_CHARS) return Promise.resolve({ status: 'invalid_input', summary: `Fill: value exceeds ${FILL_MAX_CHARS} characters` });
  const mode = i.mode === 'append' ? 'append' : 'replace';
  return withRef(t, refs, i.ref, signal, 'Fill', async (el, objectId, d) => {
    const sid = el.sessionId;
    const check = await call<{ ok: boolean; reason?: string }>(t, objectId, FILL_CHECK_FN, [], sid);
    if (!check?.ok) return notInteractable(el, check?.reason ?? 'it is not editable');
    await ask(t, 'DOM.scrollIntoViewIfNeeded', { objectId }, sid).catch(noop);
    if (held(t, signal)) return cancelled();
    try {
      await ask(t, 'DOM.focus', { objectId }, sid);
    } catch (e) {
      if (e instanceof PageTimeout) throw e;
      return notInteractable(el, 'it cannot be focused');
    }
    d.sent = true; // the prep step already clears the field in replace mode
    const prep = await call<FillPrep>(t, objectId, FILL_PREP_FN, [mode], sid);
    let via = 'typing (Input.insertText)';
    if (prep.plan === 'setter') {
      await call(t, objectId, SET_FN, [i.value, mode], sid);
      via = 'the value setter';
    } else if (i.value) {
      // Never the clipboard (spec §3.2). Text goes to this tab's focused element; an OOPIF session that lacks
      // the Input domain falls back to the tab's session, which routes to the focused frame.
      const insert = (session?: string) => input(t.send('Input.insertText', { text: i.value }, session));
      await insert(sid).catch((e) => (sid && !(e instanceof InputTimeout) ? insert(undefined) : Promise.reject(e)));
    } else if (prep.kind === 'editable') {
      await call(t, objectId, 'function () { this.ownerDocument.execCommand("delete"); }', [], sid);
    }
    let v = await call<FillVerify>(t, objectId, VERIFY_FN, [i.value, mode, prep.beforeLen, prep.plan === 'type'], sid);
    if (!v.ok && v.length === 0 && i.value && prep.plan === 'type' && prep.kind === 'input' && mode === 'replace') {
      // Typing left the field empty (input never arrived, or the framework swallowed it): set the full value once.
      // Only then: a non-empty different value is the page's own maxlength/mask/formatting and must not be
      // overwritten past its constraints (spec §9.2); it is reported as uncertain below.
      await call(t, objectId, SET_FN, [i.value, 'replace'], sid);
      via = 'the value setter (typing did not stick)';
      v = await call<FillVerify>(t, objectId, VERIFY_FN, [i.value, 'replace', 0, false], sid);
    }
    const hidden = prep.secret || v.shown === null;
    const validity = v.invalid
      ? `; the field reports invalid${v.message ? `: ${defang(String(v.message).replace(/\s+/g, ' ').trim())}` : ''}`
      : '';
    if (v.ok) {
      return { status: 'success', summary: `Filled ${describe(el)}${hidden ? ' (value hidden)' : ''}`, evidence: `value verified via ${via} (${v.length} chars)${validity}` };
    }
    return {
      status: 'uncertain',
      summary: `Typed into ${describe(el)} but its value differs from the requested text`,
      evidence: (hidden ? `the field holds ${v.length} chars` : `the field shows ${JSON.stringify(defang(String(v.shown)))}`) + validity,
      hint: 'The field may format or reject input; inspect_page and decide before retrying.',
    };
  });
}

// ---------------------------------------------------------------------------------------------------
// press_key

const EDIT_COMMANDS: Record<string, string> = { a: 'selectAll', z: 'undo' };

export async function pressKey(
  t: TabTarget,
  refs: RefRegistry,
  i: { key: string; modifiers?: Modifier[]; ref?: string },
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const parsed = parseKeyCombo(i?.key, Array.isArray(i?.modifiers) ? i.modifiers : []);
  if ('error' in parsed) return { status: parsed.blocked ? 'rejected' : 'invalid_input', summary: parsed.error };
  if (signal.aborted) return cancelled();
  const { def, modifiers } = parsed;
  const combo = [...modifiers, def.key === ' ' ? 'Space' : def.key].join('+');
  // Enter or Space may follow a link or submit a form: a new tab is refused, leaving the top document is guarded
  // (Phase 0 P8). The check fails open (null): a popup is still detected afterwards.
  const activates = def.key === 'Enter' || def.key === ' ';
  let nav = null as KeyNav;
  if (i.ref) {
    const focused = await withRef(t, refs, i.ref, signal, 'Press key', async (el, objectId) => {
      if (activates) nav = (await call<KeyNav>(t, objectId, KEY_NAV_FN, [def.key, modifiers], el.sessionId).catch(() => null)) ?? null;
      if (nav?.to === 'new') return keyNewTab(combo, nav);
      try {
        await ask(t, 'DOM.focus', { backendNodeId: el.backendNodeId }, el.sessionId);
      } catch (e) {
        if (e instanceof PageTimeout) throw e;
        return notInteractable(el, 'it cannot be focused');
      }
      return { status: 'success', summary: 'focused' };
    });
    if (focused.status !== 'success') return focused;
    if (signal.aborted) return cancelled();
  } else if (activates) {
    const expression = `(${KEY_NAV_FN}).call(document, ${JSON.stringify(def.key)}, ${JSON.stringify(modifiers)})`;
    const r = await timed(t.send('Runtime.evaluate', { expression, returnByValue: true }), CHECK_TIMEOUT_MS, signal).catch(() => null);
    if (signal.aborted) return cancelled();
    nav = r?.result?.value ?? null;
    if (nav?.to === 'new') return keyNewTab(combo, nav);
  }
  if (nav?.to === 'top') {
    const guard = await leaveGuard(t, signal, true, `Press ${combo}`, true);
    if (guard) return guard;
  }
  if (held(t, signal)) return cancelled(); // a pause during the checks above (spec §10)
  const w = watchPage(t);
  try {
    t.expectNavigation(CLICK_NAV_WINDOW_MS);
    try {
      if (!(await dispatchKeys(t, def, modifiers, signal))) {
        t.expectNavigation(0);
        return { status: 'cancelled', summary: `Cancelled before ${combo} was pressed (modifiers were released)` };
      }
    } catch (e) {
      if (!(e instanceof InputTimeout && w.st.dialog)) throw e;
    }
    await sleep(SETTLE_MS);
    const loaded = await followNavigation(w, signal);
    const done = attentionAfter(t, w, `Pressed ${combo}`);
    if (done) return afterSend(done, true);
    const active = await timed(t.send('Runtime.evaluate', { expression: ACTIVE_EXPR, returnByValue: true }), CHECK_TIMEOUT_MS).catch(() => null);
    const focus = active?.result?.value ? `; focus is on ${defang(String(active.result.value))}` : '';
    return { status: 'success', summary: `Pressed ${combo}`, evidence: `${effects(t, w)}${loaded}${focus}` };
  } catch (e) {
    // Only key events (or the waits after them) throw here: they may have reached the page.
    return afterSend(failure(t, e, `Press ${combo}`), true);
  } finally {
    w.stop();
  }
}

/** False when `signal` aborted after the modifiers went down: they are released and the key itself is not sent. */
async function dispatchKeys(t: CdpTarget, def: KeyDef, modifiers: Modifier[], signal: AbortSignal): Promise<boolean> {
  const send = (p: Record<string, unknown>) => input(t.send('Input.dispatchKeyEvent', p));
  const ev = (d: KeyDef, bits: number) => ({ modifiers: bits, key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, ...(d.location !== undefined && { location: d.location }) });
  let bits = 0;
  const releaseModifiers = async () => {
    for (const m of [...modifiers].reverse()) {
      bits &= ~MOD_BIT[m];
      await send({ type: 'keyUp', ...ev(keyDefinition(m)!, bits) });
    }
  };
  for (const m of modifiers) {
    bits |= MOD_BIT[m];
    await send({ type: 'rawKeyDown', ...ev(keyDefinition(m)!, bits) });
  }
  // Each ack can take up to INPUT_TIMEOUT_MS in a background tab: Stop or a pause during it must not send the key
  // (spec §8.3, §10).
  if (held(t, signal)) {
    await releaseModifiers();
    return false;
  }
  const shift = (bits & MOD_BIT.Shift) !== 0;
  const letter = /^[a-z]$/.test(def.key);
  const key: KeyDef = shift && letter ? { ...def, key: def.key.toUpperCase(), text: def.key.toUpperCase() } : def;
  const text = key.text !== undefined && (bits & (MOD_BIT.Alt | MOD_BIT.Control | MOD_BIT.Meta)) === 0 ? key.text : undefined;
  const chord = bits & (MOD_BIT.Control | MOD_BIT.Meta) ? EDIT_COMMANDS[def.key.toLowerCase()] : undefined;
  const command = chord === 'undo' && shift ? 'redo' : chord;
  if (!MODIFIERS.includes(def.key as Modifier)) {
    await send({ type: text ? 'keyDown' : 'rawKeyDown', ...ev(key, bits), ...(text && { text, unmodifiedText: text }), ...(command && { commands: [command] }) });
    await send({ type: 'keyUp', ...ev(key, bits) });
  } else {
    await send({ type: 'rawKeyDown', ...ev(key, bits) });
    await send({ type: 'keyUp', ...ev(key, bits) });
  }
  await releaseModifiers();
  return true;
}

const ACTIVE_EXPR = `(function () {
  var a = document.activeElement;
  if (!a || a === document.body || a === document.documentElement) return 'the page body';
  var label = a.getAttribute('aria-label') || a.getAttribute('name') || '';
  return a.nodeName.toLowerCase() + (a.type ? '[type=' + a.type + ']' : '') + (a.id ? '#' + a.id : '') + (label ? ' "' + label.slice(0, 40) + '"' : '');
})()`;

// ---------------------------------------------------------------------------------------------------
// select_option / set_checked

const SELECT_FN = `function (value, label) {
  var el = this;
  if (el.nodeName !== 'SELECT') return { native: false };
  if (el.matches(':disabled')) return { native: true, ok: false, reason: 'disabled' };
  var norm = function (s) { return String(s).replace(/\\s+/g, ' ').trim(); };
  var opts = Array.prototype.slice.call(el.options), opt = null;
  if (value != null) opt = opts.find(function (o) { return o.value === value; }) || null;
  if (!opt && label != null) {
    opt = opts.find(function (o) { return norm(o.label) === norm(label); }) ||
      opts.find(function (o) { return norm(o.label).toLowerCase() === norm(label).toLowerCase(); }) || null;
  }
  if (!opt && value != null && label == null) opt = opts.find(function (o) { return norm(o.label) === norm(value); }) || null;
  if (!opt) return { native: true, ok: false, reason: 'no_match', options: opts.slice(0, 30).map(function (o) { return norm(o.label).slice(0, 60); }) };
  if (opt.disabled) return { native: true, ok: false, reason: 'option_disabled' };
  if (el.multiple) opt.selected = true; else el.selectedIndex = opt.index;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { native: true, ok: true, index: opt.index, label: norm(opt.label).slice(0, 80) };
}`;

const OPTION_STATE_FN = `function () {
  return { connected: this.isConnected, selected: this.getAttribute('aria-selected') === 'true' || this.getAttribute('aria-checked') === 'true' };
}`;

const CLICKABLE_OPTION_ROLES = /^(option|menuitem|menuitemradio|menuitemcheckbox|treeitem|gridcell)$/;

export function selectOption(
  t: TabTarget,
  refs: RefRegistry,
  i: { ref: string; value?: string; label?: string },
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const value = typeof i?.value === 'string' ? i.value : null;
  const label = typeof i?.label === 'string' ? i.label : null;
  return withRef(t, refs, i?.ref, signal, 'Select option', async (el, objectId, d) => {
    const sid = el.sessionId;
    if (CLICKABLE_OPTION_ROLES.test(el.role)) {
      // A custom listbox/menu option: click it like a user, then check it took.
      const p = await pointerAt(t, el, objectId, true);
      if ('error' in p) return pointerFailure(el, p);
      const r = await pointerClick(t, el, p, signal, d);
      if (r.status !== 'success') return r;
      const s = await call<{ connected: boolean; selected: boolean }>(t, objectId, OPTION_STATE_FN, [], sid).catch(() => ({ connected: false, selected: false }));
      if (s.selected) return { ...r, summary: `Selected ${describe(el)}`, evidence: `${r.evidence}; the option is marked selected` };
      if (!s.connected) return { ...r, summary: `Clicked option ${describe(el)}`, evidence: `${r.evidence}; the option list closed`, hint: 'Confirm the control now shows the choice with inspect_page.' };
      return { ...r, status: 'uncertain', summary: `Clicked ${describe(el)} but it is not marked selected` };
    }
    if (value === null && label === null) return { status: 'invalid_input', summary: 'Select option: provide value or label' };
    if (held(t, signal)) return cancelled();
    d.sent = true; // until SELECT_FN answers, it may have changed the selection
    const r = await call<{ native: boolean; ok?: boolean; reason?: string; options?: string[]; index?: number; label?: string }>(t, objectId, SELECT_FN, [value, label], sid);
    d.sent = r?.native === true && r.ok === true;
    if (!r?.native) {
      return notInteractable(el, 'it is not a native select', 'For a custom dropdown, click it to open, inspect_page, then click the option ref.');
    }
    if (!r.ok) {
      if (r.reason === 'no_match') return { status: 'not_found', summary: `No option matches in ${describe(el)}`, evidence: defang(`options: ${JSON.stringify(r.options ?? [])}`) };
      return notInteractable(el, r.reason === 'disabled' ? 'it is disabled' : 'that option is disabled');
    }
    await sleep(100); // a controlled select may revert asynchronously
    const still = await call<boolean>(t, objectId, 'function (i) { return !!(this.options[i] && this.options[i].selected); }', [r.index], sid);
    if (!still) return { status: 'uncertain', summary: `Selected "${defang(String(r.label))}" in ${describe(el)} but the page reverted it`, hint: 'The page may need a different interaction; inspect_page.' };
    return { status: 'success', summary: `Selected "${defang(String(r.label))}" in ${describe(el)}`, evidence: 'the option is selected after input/change events' };
  });
}

const READ_CHECKED_FN = `function () {
  var el = this, type = String(el.type || '').toLowerCase();
  if (el.nodeName === 'INPUT' && (type === 'checkbox' || type === 'radio'))
    return { native: true, radio: type === 'radio', checked: el.checked, disabled: el.matches(':disabled') };
  var role = el.getAttribute('role') || '';
  if (!/^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(role)) return null;
  var ac = el.getAttribute('aria-checked');
  return { native: false, radio: role === 'radio' || role === 'menuitemradio', checked: ac === 'true' ? true : ac === 'mixed' ? 'mixed' : false,
    disabled: el.getAttribute('aria-disabled') === 'true' };
}`;

const VISIBLE_LABEL_FN = `function () {
  var ls = this.labels ? Array.prototype.slice.call(this.labels) : [];
  return ls.find(function (l) { return l.getClientRects().length > 0; }) || null;
}`;

interface CheckState {
  native: boolean;
  radio: boolean;
  checked: boolean | 'mixed';
  disabled: boolean;
}

export function setChecked(t: TabTarget, refs: RefRegistry, i: { ref: string; checked: boolean }, signal: AbortSignal): Promise<ToolOutcome> {
  if (typeof i?.checked !== 'boolean') return Promise.resolve({ status: 'invalid_input', summary: 'Set checked: checked must be true or false' });
  return withRef(t, refs, i.ref, signal, 'Set checked', async (el, objectId, d) => {
    const sid = el.sessionId;
    const read = () => call<CheckState | null>(t, objectId, READ_CHECKED_FN, [], sid);
    const s0 = await read();
    if (!s0) return notInteractable(el, 'it is not a checkbox, radio button, or switch');
    if (s0.disabled) return notInteractable(el, 'it is disabled');
    if (s0.checked === i.checked) return { status: 'success', summary: `${describe(el)} is already ${i.checked ? 'checked' : 'unchecked'}`, evidence: 'state read before acting; no click needed' };
    if (s0.radio && !i.checked) return { status: 'invalid_input', summary: 'A radio button cannot be unchecked directly', hint: 'Select another option in the same group.' };

    let p = await pointerAt(t, el, objectId, true);
    if ('error' in p && s0.native) {
      // Styled checkboxes often hide the native input; click its visible <label> like a user would.
      const lr = await ask(t, 'Runtime.callFunctionOn', { objectId, functionDeclaration: VISIBLE_LABEL_FN, returnByValue: false }, sid);
      const labelId: string | undefined = lr?.result?.objectId;
      if (labelId) {
        try {
          p = await pointerAt(t, el, labelId, true);
        } finally {
          t.send('Runtime.releaseObject', { objectId: labelId }, sid).catch(noop);
        }
      }
    }
    if ('error' in p) return pointerFailure(el, p);
    const r = await pointerClick(t, el, p, signal, d);
    if (r.status !== 'success') return r;
    for (const wait of [0, 150, 350]) {
      await sleep(wait);
      const s = await read();
      if (s?.checked === i.checked) return { status: 'success', summary: `${describe(el)} is now ${i.checked ? 'checked' : 'unchecked'}`, evidence: `state verified after click; ${r.evidence}` };
    }
    return { status: 'uncertain', summary: `Clicked ${describe(el)} but it is not ${i.checked ? 'checked' : 'unchecked'}`, evidence: r.evidence, hint: 'inspect_page before retrying; avoid blind toggles.' };
  });
}

// ---------------------------------------------------------------------------------------------------
// scroll

// Scrolls the document or the nearest scrollable ancestor of the ref, inside this tab only (spec §3.2).
const SCROLL_FN = `function (dir, amount) {
  var doc = this.nodeType === 9 ? this : this.ownerDocument, win = doc.defaultView;
  var vertical = dir === 'up' || dir === 'down', sign = dir === 'up' || dir === 'left' ? -1 : 1;
  var root = doc.scrollingElement || doc.documentElement;
  var can = function (e) {
    if (e === root) return true;
    var cs = win.getComputedStyle(e), ov = vertical ? cs.overflowY : cs.overflowX;
    return /(auto|scroll|overlay)/.test(ov) && (vertical ? e.scrollHeight > e.clientHeight : e.scrollWidth > e.clientWidth);
  };
  var up = function (e) { return e.parentElement || (e.getRootNode && e.getRootNode().host) || null; };
  var range = function (e) { return vertical ? e.scrollHeight - e.clientHeight : e.scrollWidth - e.clientWidth; };
  var el = this.nodeType === 9 ? root : (this.nodeType === 1 ? this : this.parentElement);
  var nameOf = function (e) { return e === root ? 'the page' : e.nodeName.toLowerCase() + (e.id ? '#' + e.id : ''); };
  // A region that clips overflowing content (overflow hidden/clip) moves for a user only through its own wheel handler:
  // report it as not scrollable, so the host sends that wheel, rather than scroll the page around it (status.md F3).
  if (el && el !== root && this.nodeType !== 9) {
    var own = win.getComputedStyle(el), clip = vertical ? own.overflowY : own.overflowX;
    if (/^(hidden|clip)$/.test(clip) && range(el) > 0) {
      return { before: 0, after: 0, max: 0, container: nameOf(el), scrollable: false, size: Math.round(vertical ? el.clientHeight : el.clientWidth) };
    }
  }
  while (el && !can(el)) el = up(el);
  if (!el) el = root;
  // Many apps keep html/body fixed and scroll an inner region: use the scroller under the viewport center.
  // ponytail: a side panel scroller off-center is not found; the model passes its ref instead.
  if (this.nodeType === 9 && range(root) <= 0) {
    var c = doc.elementFromPoint(win.innerWidth / 2, win.innerHeight / 2);
    while (c && c !== root && !can(c)) c = up(c);
    if (c) el = c;
  }
  var isRoot = el === root;
  var size = isRoot ? (vertical ? win.innerHeight : win.innerWidth) : (vertical ? el.clientHeight : el.clientWidth);
  var delta = sign * Math.max(1, Math.round(amount != null ? amount : size * 0.8));
  var pos = function () { return vertical ? el.scrollTop : el.scrollLeft; };
  var before = pos();
  el.scrollBy({ left: vertical ? 0 : delta, top: vertical ? delta : 0, behavior: 'instant' });
  var after = pos();
  var max = range(el);
  var name = nameOf(el);
  return { before: Math.round(before), after: Math.round(after), max: Math.max(0, Math.round(max)), container: name, scrollable: max > 0, size: Math.round(size) };
}`;

interface ScrollResult {
  before: number;
  after: number;
  max: number;
  container: string;
  /** False when the container has no scroll range on that axis: "did not move" then says nothing about the content's end. */
  scrollable: boolean;
  /** The container's extent on that axis (the viewport for the page): the default distance is 80% of it. */
  size: number;
}

export async function scroll(
  t: TabTarget,
  refs: RefRegistry,
  i: { ref?: string; direction: 'up' | 'down' | 'left' | 'right'; amount?: number },
  signal: AbortSignal,
): Promise<ToolOutcome> {
  if (!['up', 'down', 'left', 'right'].includes(i?.direction)) return { status: 'invalid_input', summary: 'Scroll: direction must be up, down, left, or right' };
  if (i.amount !== undefined && !(typeof i.amount === 'number' && Number.isFinite(i.amount) && i.amount > 0)) {
    return { status: 'invalid_input', summary: 'Scroll: amount must be a positive number of pixels' };
  }
  const amount = i.amount === undefined ? null : Math.min(i.amount, SCROLL_MAX_PX);
  const outcome = (r: ScrollResult): ToolOutcome => {
    const container = defang(String(r.container));
    if (!r.scrollable) {
      return {
        status: 'success',
        summary: `Nothing scrolled: ${container} cannot scroll ${i.direction === 'up' || i.direction === 'down' ? 'vertically' : 'horizontally'}`,
        evidence: 'no scrollable container found for this direction',
        hint: 'If content continues out of view, pass the ref of its scrolling region (list, feed, main) from inspect_page.',
        data: { ...r, container, moved: false },
      };
    }
    const moved = r.after - r.before;
    const edge = i.direction === 'down' || i.direction === 'right' ? 'end' : 'start';
    return {
      status: 'success',
      summary: moved ? `Scrolled ${container} ${i.direction} by ${Math.abs(moved)}px` : `${container} did not move: already at the ${edge}`,
      evidence: `scroll position ${r.before} -> ${r.after} of ${r.max}`,
      data: { ...r, container, moved: moved !== 0, atEnd: r.after >= r.max, atStart: r.after <= 0 },
    };
  };
  // status.md F3: lists, grids, and canvases that scroll in their own wheel handler have no native scroll range, so
  // scrollBy does nothing there. One mouse wheel over the target instead; its effect is not measurable from here.
  const wheel = async (r: ScrollResult, at: Point, where: string): Promise<ToolOutcome> => {
    if (held(t, signal)) return cancelled();
    const vertical = i.direction === 'up' || i.direction === 'down';
    const px = Math.max(1, Math.round(amount ?? r.size * 0.8));
    const delta = (i.direction === 'up' || i.direction === 'left' ? -1 : 1) * px;
    await input(sendMouse(t, at, { type: 'mouseWheel', deltaX: vertical ? 0 : delta, deltaY: vertical ? delta : 0 }));
    await sleep(SETTLE_MS);
    return {
      status: 'success',
      summary: `${where} has no native scroll range, so a mouse wheel ${i.direction} (${px}px) was sent over it`,
      evidence: 'a wheel handler on the page may scroll, zoom, or ignore it; the effect is not measured here',
      hint: 'Call inspect_page (mode "delta") to see what changed.',
      data: { ...r, container: defang(String(r.container)), wheel: true },
    };
  };
  if (i.ref) {
    return withRef(t, refs, i.ref, signal, 'Scroll', async (el, objectId) => {
      const r = await call<ScrollResult>(t, objectId, SCROLL_FN, [i.direction, amount], el.sessionId);
      if (r?.scrollable !== false) return outcome(r);
      const p = await pointerAt(t, el, objectId, false);
      return 'error' in p ? outcome(r) : wheel(r, p, describe(el));
    });
  }
  if (held(t, signal)) return cancelled();
  try {
    const r = await ask(t, 'Runtime.evaluate', { expression: `(${SCROLL_FN}).call(document, ${JSON.stringify(i.direction)}, ${JSON.stringify(amount)})`, returnByValue: true });
    if (r?.exceptionDetails || !r?.result?.value) return { status: 'error', summary: 'Scroll failed in the page' };
    const res = r.result.value as ScrollResult;
    if (res.scrollable) return outcome(res);
    const vp = (await ask(t, 'Page.getLayoutMetrics', {}))?.cssLayoutViewport ?? {};
    const [w, h] = [Number(vp.clientWidth), Number(vp.clientHeight)];
    return w > 0 && h > 0 ? wheel(res, { x: w / 2, y: h / 2 }, 'The page') : outcome(res);
  } catch (e) {
    return failure(t, e, 'Scroll');
  }
}

// ---------------------------------------------------------------------------------------------------
// wait_for

const VISIBLE_FN = `function () {
  var el = this.nodeType === 1 ? this : this.parentElement;
  return !!el && el.isConnected && el.getClientRects().length > 0 &&
    (typeof el.checkVisibility !== 'function' || el.checkVisibility({ visibilityProperty: true }));
}`;

// The document and its same-origin frames; each out-of-process frame answers through its own session (status.md F1).
const textCheckExpr = (want: string | null, gone: string | null) => `(function (want, gone) {
  var b = (${DOCUMENT_TEXT_FN})(window, 0);
  b = b.replace(/\\s+/g, ' ').toLowerCase();
  return { has: want === null || b.indexOf(want) !== -1, gone: gone === null || b.indexOf(gone) === -1 };
})(${JSON.stringify(want)}, ${JSON.stringify(gone)})`;

const OOPIFS_CHECKED = 10;

const normText = (s: unknown) => (typeof s === 'string' && s.trim() ? s.replace(/\s+/g, ' ').trim().toLowerCase() : null);

export async function waitFor(
  t: TabTarget,
  refs: RefRegistry,
  i: { text?: string; textGone?: string; urlIncludes?: string; ref?: string; refGone?: string; timeoutMs?: number },
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const want = normText(i?.text);
  const gone = normText(i?.textGone);
  const urlPart = typeof i?.urlIncludes === 'string' && i.urlIncludes ? i.urlIncludes : null;
  const ref = typeof i?.ref === 'string' && i.ref ? i.ref : null;
  const refGone = typeof i?.refGone === 'string' && i.refGone ? i.refGone : null;
  if (want === null && gone === null && urlPart === null && ref === null && refGone === null) {
    return { status: 'invalid_input', summary: 'wait_for needs at least one condition: text, textGone, urlIncludes, ref, or refGone' };
  }
  const timeoutMs = Math.min(Math.max(Number.isFinite(i.timeoutMs) ? Number(i.timeoutMs) : DEFAULT_WAIT_MS, 0), LIMITS.waitForMaxMs);
  const what = [
    want !== null && `text ${JSON.stringify(i.text)}`,
    gone !== null && `text ${JSON.stringify(i.textGone)} to disappear`,
    urlPart !== null && `URL containing ${JSON.stringify(urlPart)}`,
    ref !== null && `${ref} to be visible`,
    refGone !== null && `${refGone} to disappear`,
  ]
    .filter(Boolean)
    .join(' and ');

  const visible = async (r: string): Promise<{ status?: 'stale_reference' | 'not_found'; hint?: string; visible: boolean }> => {
    const res = await resolveRef(t, refs, r);
    if (!res.ok) return { status: res.status, hint: res.hint, visible: false };
    try {
      return { visible: (await call<boolean>(t, res.objectId, VISIBLE_FN, [], res.el.sessionId)) === true };
    } finally {
      t.send('Runtime.releaseObject', { objectId: res.objectId }, res.el.sessionId).catch(noop);
    }
  };

  // Polls a fresh check with backoff; never waits for network idle (spec §9.3).
  const started = Date.now();
  const deadline = started + timeoutMs;
  // Every page check is bounded by the time left and ends on Stop: a renderer blocked by a confirm()/prompt() or a
  // busy main thread never answers (spec §9.3, A21). `undefined` = the page did not answer in time.
  const unresponsive = 'the page did not respond (a dialog may be open, or the tab is busy or frozen)';
  const probe = <T>(p: Promise<T>): Promise<T | undefined> =>
    timed(p, Math.min(CHECK_TIMEOUT_MS, Math.max(deadline - Date.now(), CHECK_FLOOR_MS)), signal).catch((e) =>
      e instanceof PageTimeout ? undefined : Promise.reject(e),
    );
  let delay = 100;
  try {
    for (;;) {
      if (signal.aborted) return { status: 'cancelled', summary: `Stopped waiting for ${what}` };
      const misses: string[] = [];
      if (urlPart !== null && !t.url.includes(urlPart)) misses.push(`the URL is ${defang(t.url)}`);
      if (want !== null || gone !== null) {
        const expression = textCheckExpr(want, gone);
        const [r, ...inFrames] = await Promise.all(
          [undefined, ...frameSessionIds(t).slice(0, OOPIFS_CHECKED)].map((sid) => probe(t.send('Runtime.evaluate', { expression, returnByValue: true }, sid).catch(() => null))),
        );
        const v = r?.result?.value;
        // A frame that doesn't answer (detaching, busy) neither shows nor hides the text.
        const frames = inFrames.map((f) => f?.result?.value).filter((f): f is { has: boolean; gone: boolean } => !!f);
        if (r === undefined) misses.push(unresponsive);
        else if (!v) misses.push('the page text is not readable yet');
        else {
          if (!v.has && !frames.some((f) => f.has)) misses.push(`text ${JSON.stringify(i.text)} is not present`);
          if (!v.gone || frames.some((f) => !f.gone)) misses.push(`text ${JSON.stringify(i.textGone)} is still present`);
        }
      }
      if (ref !== null) {
        const v = await probe(visible(ref));
        // A ref from an older document or a removed node can never become visible again.
        if (v?.status) return { status: v.status, summary: `Cannot wait for ${ref}: it is ${v.status === 'not_found' ? 'unknown' : 'stale'}`, hint: v.hint };
        if (!v) misses.push(unresponsive);
        else if (!v.visible) misses.push(`${ref} is not visible`);
      }
      if (refGone !== null) {
        const v = await probe(visible(refGone));
        if (v?.status === 'not_found') return { status: 'not_found', summary: `Cannot wait for ${refGone}: unknown ref`, hint: v.hint };
        if (!v) misses.push(unresponsive);
        else if (v.visible) misses.push(`${refGone} is still visible`);
      }
      if (signal.aborted) return { status: 'cancelled', summary: `Stopped waiting for ${what}` };
      if (!misses.length) return { status: 'success', summary: `Condition met: ${what}`, evidence: `after ${Date.now() - started} ms` };
      const left = deadline - Date.now();
      if (left <= 0) {
        const stuck = misses.includes(unresponsive);
        return {
          status: stuck ? 'needs_attention' : 'timeout',
          summary: stuck ? `Wait: ${unresponsive} within ${timeoutMs} ms` : `Timed out after ${timeoutMs} ms waiting for ${what}`,
          evidence: [...new Set(misses)].join('; '),
          hint: stuck ? 'Ask the user for help with request_user_input; the tab may need attention.' : 'Call inspect_page to see the current state.',
        };
      }
      await sleep(Math.min(delay, left), signal);
      delay = Math.min(delay * 2, 1_000);
    }
  } catch (e) {
    if (e instanceof Aborted) return { status: 'cancelled', summary: `Stopped waiting for ${what}` };
    return failure(t, e, 'Wait');
  }
}

// ---------------------------------------------------------------------------------------------------
// navigate / navigate_history

/** Sends `p` while watching for a blocking dialog, cancellation, and the deadline. */
async function raceSend<T>(w: PageWatch, p: Promise<T>, deadline: number, signal: AbortSignal): Promise<{ value: T } | { why: 'timeout' | 'aborted' | 'dialog' }> {
  let settled = false;
  let value: T | undefined;
  let error: unknown;
  let failed = false;
  p.then(
    (v) => {
      settled = true;
      value = v;
      w.poke();
    },
    (e) => {
      settled = true;
      failed = true;
      error = e;
      w.poke();
    },
  );
  const r = await w.until(() => settled || !!blockingDialog(w), deadline - Date.now(), signal);
  if (failed) throw error;
  if (settled) return { value: value as T };
  if (r === 'aborted') return { why: 'aborted' };
  return { why: blockingDialog(w) ? 'dialog' : 'timeout' };
}

type LoadResult = 'load' | 'dcl' | 'samedoc' | 'bfcache' | 'timeout' | 'aborted' | 'dialog';

/** Waits for the main frame's load for `loaderId`; after DOMContentLoaded allows a short grace for load. */
async function waitLoad(w: PageWatch, loaderId: string, deadline: number, signal: AbortSignal): Promise<LoadResult> {
  const has = (n: string) => w.st.lifecycle.has(`${loaderId}:${n}`);
  let r = await w.until(() => has('load') || has('DOMContentLoaded') || !!blockingDialog(w), deadline - Date.now(), signal);
  if (r === 'aborted' || r === 'timeout') return r;
  if (blockingDialog(w)) return 'dialog';
  if (has('load')) return 'load';
  r = await w.until(() => has('load') || !!blockingDialog(w), Math.min(LOAD_GRACE_MS, deadline - Date.now()), signal);
  if (r === 'aborted') return r;
  return blockingDialog(w) ? 'dialog' : has('load') ? 'load' : 'dcl';
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function navOutcome(t: CdpTarget, w: PageWatch, load: LoadResult, expected: string | undefined, verb: string): ToolOutcome {
  const final = t.url;
  const shown = defang(final);
  if (load === 'aborted') return { status: 'uncertain', summary: `${verb} started but was cancelled before it finished`, evidence: `the tab is at ${shown}` };
  if (load === 'dialog') return dialogOutcome(blockingDialog(w) ?? 'page');
  if (final.startsWith('chrome-error:')) return { status: 'error', summary: `${verb} failed: the page could not be loaded`, evidence: `the tab shows a browser error page` };
  if (load === 'timeout') {
    return { status: 'timeout', summary: `${verb}: the page did not finish loading within ${LIMITS.navigationTimeoutMs / 1000}s`, evidence: `the tab is at ${shown}`, hint: 'inspect_page to see what loaded.' };
  }
  const redirected = expected !== undefined && !sameUrl(final, expected);
  const how =
    load === 'load'
      ? 'load event fired'
      : load === 'dcl'
        ? 'DOMContentLoaded fired (subresources still loading)'
        : load === 'samedoc'
          ? 'same-document navigation'
          : 'restored from the back/forward cache';
  return {
    status: 'success',
    summary: redirected ? `${verb}: redirected to ${shown}` : `${verb}: now at ${shown}`,
    evidence: `${how}; document epoch ${t.documentEpoch}`,
    data: { url: final, requestedUrl: expected, redirected, documentEpoch: t.documentEpoch },
  };
}

export async function navigate(t: TabTarget, i: { url: string }, signal: AbortSignal): Promise<ToolOutcome> {
  const v = validateNavigationUrl(i?.url, t.url);
  if (!v.ok) return { status: 'invalid_input', summary: `Navigate: ${v.error}` };
  if (signal.aborted) return cancelled();
  // ponytail: a fragment-only change fires no beforeunload but is still checked (and paused) on a guarded page.
  const guard = await leaveGuard(t, signal, true, 'Navigation');
  if (guard) return guard;
  if (held(t, signal)) return cancelled(); // a pause during the check (spec §10)
  const deadline = Date.now() + LIMITS.navigationTimeoutMs;
  const w = watchPage(t);
  // Page.navigate is the first send below: every outcome from here on is after dispatch (spec §11.1).
  const sent = (o: ToolOutcome) => afterSend(o, true);
  try {
    t.expectNavigation(LIMITS.navigationTimeoutMs);
    const r = await raceSend(w, t.send('Page.navigate', { url: v.url }), deadline, signal);
    if ('why' in r) return sent(navOutcome(t, w, r.why, v.url, 'Navigation'));
    const res = r.value;
    if (res?.errorText) return sent({ status: 'error', summary: `Navigation failed: ${String(res.errorText).slice(0, 120)}`, evidence: `the tab is at ${defang(t.url)}` });
    if (res?.isDownload) return sent({ status: 'unsupported', summary: 'The URL starts a download instead of opening a page' });
    if (!res?.loaderId) {
      // Same-document (fragment, pushState): only the URL changes. A reply with neither a loader nor a change means
      // nothing navigated; never report that as a successful load.
      const wait = await w.until(() => w.st.sameDoc, 1_000, signal);
      if (wait === 'aborted') return sent(navOutcome(t, w, 'aborted', v.url, 'Navigation'));
      if (w.st.sameDoc || sameUrl(t.url, v.url)) return sent(navOutcome(t, w, 'samedoc', v.url, 'Navigation'));
      return sent({
        status: 'uncertain',
        summary: `Navigation: the page did not navigate to ${defang(v.url)}`,
        evidence: `the tab is at ${defang(t.url)}`,
        hint: 'Call inspect_page to see the page.',
      });
    }
    return sent(navOutcome(t, w, await waitLoad(w, res.loaderId, deadline, signal), v.url, 'Navigation'));
  } catch (e) {
    return sent(failure(t, e, 'Navigation'));
  } finally {
    w.stop();
  }
}

export async function navigateHistory(t: TabTarget, i: { action: 'back' | 'forward' | 'reload' }, signal: AbortSignal): Promise<ToolOutcome> {
  const action = i?.action;
  if (action !== 'back' && action !== 'forward' && action !== 'reload') return { status: 'invalid_input', summary: 'navigate_history: action must be back, forward, or reload' };
  if (signal.aborted) return cancelled();
  const deadline = Date.now() + LIMITS.navigationTimeoutMs;
  const w = watchPage(t);
  const verb = action === 'reload' ? 'Reload' : `Go ${action}`;
  let sent = false;
  try {
    let expected: string;
    let send: () => Promise<unknown>;
    const h = await ask(t, 'Page.getNavigationHistory', {});
    if (action === 'reload') {
      // CDP's Page.reload skips Chrome's "Confirm form resubmission" check, so reloading a page produced by a form
      // submission would silently re-POST it (duplicate order/payment). Never do that (spec §11.2, A18).
      // ponytail: NavigationEntry has no method field, so GET forms (search) are refused too; navigate is the way.
      const current = h?.entries?.[Number(h.currentIndex)];
      if (!current || current.transitionType === 'form_submit') {
        return {
          status: 'rejected',
          summary: current
            ? 'Reload refused: this page came from a form submission, and reloading could submit it again'
            : 'Reload refused: the current history entry could not be checked for a form submission',
          hint: 'To refresh without resubmitting, call navigate with the current URL (a plain GET), or ask the user with request_user_input.',
        };
      }
      expected = t.url;
      send = () => t.send('Page.reload', {});
    } else {
      const entry = h?.entries?.[Number(h.currentIndex) + (action === 'back' ? -1 : 1)];
      if (!entry) return { status: 'invalid_input', summary: `There is no ${action === 'back' ? 'previous' : 'next'} page in this tab's history` };
      // Same rule as navigate: never land on chrome:, file:, extension, or other non-web pages.
      if (!validateNavigationUrl(entry.url).ok) return { status: 'rejected', summary: `The ${action} history entry is not an http(s) page` };
      expected = String(entry.url);
      send = () => t.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    }
    // ponytail: a same-document (pushState) history entry fires no beforeunload but is still checked.
    const guard = await leaveGuard(t, signal, true, verb);
    if (guard) return guard;
    if (held(t, signal)) return cancelled(); // a pause during the checks above (spec §10)
    t.expectNavigation(LIMITS.navigationTimeoutMs);
    sent = true; // from here on every outcome is after dispatch (spec §11.1)
    const s = await raceSend(w, send(), deadline, signal);
    if ('why' in s) return afterSend(navOutcome(t, w, s.why, expected, verb), true);
    const r = await w.until(() => w.st.loaderId !== undefined || w.st.sameDoc || !!blockingDialog(w), deadline - Date.now(), signal);
    if (r !== 'ok') return afterSend(navOutcome(t, w, r, expected, verb), true);
    if (blockingDialog(w)) return afterSend(navOutcome(t, w, 'dialog', expected, verb), true);
    // Same-document and back/forward-cache restores fire no new load event.
    if (w.st.loaderId === undefined || w.st.bfcache) return afterSend(navOutcome(t, w, w.st.loaderId === undefined ? 'samedoc' : 'bfcache', expected, verb), true);
    return afterSend(navOutcome(t, w, await waitLoad(w, w.st.loaderId, deadline, signal), expected, verb), true);
  } catch (e) {
    return afterSend(failure(t, e, verb), sent);
  } finally {
    w.stop();
  }
}

// ---------------------------------------------------------------------------------------------------
// read_console / capture_page

const CONSOLE_SHOWN = 50;
const CONSOLE_TEXT_SHOWN = 300;

export function readConsole(t: TabTarget): ToolOutcome {
  const all = t.consoleEntries();
  const entries = all.slice(-CONSOLE_SHOWN).map((e) => ({
    level: e.level,
    text: clip(redactSecrets(e.text), CONSOLE_TEXT_SHOWN),
    url: e.url ? clip(redactSecrets(e.url.split(/[?#]/)[0]!), 200) : undefined,
    at: e.at,
  }));
  const errors = entries.filter((e) => e.level === 'error').length;
  return {
    status: 'success',
    summary: entries.length ? `${errors} errors and ${entries.length - errors} warnings (oldest first)` : 'No console errors or warnings recorded',
    data: { entries, total: all.length, truncated: all.length > entries.length },
  };
}

/** Screenshot of THIS tab's own surface (spec §9.4, A13). Never captureVisibleTab; unsupported when it can't. */
export async function capturePage(t: TabTarget): Promise<ToolOutcome> {
  try {
    for (const quality of [80, 50]) {
      const r = await timed(t.send('Page.captureScreenshot', { format: 'jpeg', quality, fromSurface: true, captureBeyondViewport: false }), CAPTURE_TIMEOUT_MS);
      const data = String(r?.data ?? '');
      if (!data) throw new Error('empty screenshot');
      const bytes = Math.floor((data.length * 3) / 4);
      if (bytes <= LIMITS.screenshotMaxBytes) {
        return { status: 'success', summary: `Captured the visible area of the tab (${Math.round(bytes / 1024)} KB JPEG)`, images: [{ mimeType: 'image/jpeg', data }] };
      }
    }
    return { status: 'unsupported', summary: 'A screenshot of this tab is not available within the size limit', hint: 'Use inspect_page or extract instead.' };
  } catch {
    if (!t.attached) return { status: 'error', summary: 'Capture failed: the debugger is no longer attached to the tab' };
    // Phase 0 P7: a hidden tab returns its own pixels (Chromium 156), so failure here is unexpected, not routine.
    return { status: 'unsupported', summary: 'A screenshot of this tab is not available while it is in the background', hint: 'Use inspect_page or extract instead.' };
  }
}
