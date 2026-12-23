// run_script runner (spec §9.5). Model-supplied JavaScript reaches a page only through here, sent as
// a string over chrome.debugger. It is never parsed or evaluated in an extension context (spec §12.2).

import { jsonCopy, normalizeRecords } from '../data/export';
import { diag } from '../shared/diag';
import { LIMITS } from '../shared/limits';
import type { ScriptEffect, ToolOutcome, ToolStatus } from '../shared/types';
import { held, type CdpTarget } from './target';

export interface ScriptRequest {
  mode: 'extract' | 'action';
  purpose: string;
  code: string;
  args?: unknown;
  frameId?: string;
  effects?: ScriptEffect[];
  world?: 'isolated' | 'page';
  /** Required when `world` is 'page' (spec §9.5.1). */
  worldReason?: string;
  limit?: number;
  deadlineMs?: number;
}

export interface ScriptRun {
  outcome: ToolOutcome;
  records?: Record<string, unknown>[];
  value?: unknown;
  truncated: boolean;
  frameId: string;
  url: string;
  codeHash: string;
  durationMs: number;
  observed: { navigated: boolean; network: boolean; dialog: boolean };
}

const EFFECTS: readonly ScriptEffect[] = ['ui_state', 'form_values', 'submit', 'navigate', 'network', 'destructive'];
const FIELDS = new Set(['mode', 'purpose', 'code', 'args', 'frameId', 'effects', 'world', 'worldReason', 'limit', 'deadlineMs']);
const TEXT_MAX = 1_000;
// ponytail: args share the source-size cap; give them their own LIMITS entry if bigger inputs are needed.
const ARGS_MAX_BYTES = LIMITS.scriptSourceMaxBytes;
const WORLD = 'sidehands-script';
// Extraction's browser-side `timeout` should always fire first; this host backstop covers a stuck
// transport or a renderer busy with page work. It also bounds the calls made before dispatch.
const EXTRACT_GRACE_MS = 1_000;
// Navigation, request, and dialog events a script triggers can arrive just after its result.
const SETTLE_MS = 250;

const enc = new TextEncoder();
const utf8 = (s: string) => enc.encode(s).length;
const clip = (s: string, maxBytes: number) => {
  const { read } = enc.encodeInto(s, new Uint8Array(maxBytes));
  return read < s.length ? `${s.slice(0, read)}…` : s;
};
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// The approval card's visible source is the control (spec §9.5.3). Defense in depth behind the sidebar's reveal():
// format characters (bidi overrides, zero-width), U+2028/U+2029, and a lone CR, which JS treats as a line break that
// the card does not show as one, never reach an action script's card.
export const HIDDEN = /[\p{Cf}\u2028\u2029]|\r(?!\n)/u;
function hiddenIn(field: string, value: unknown): string | null {
  const m = typeof value === 'string' ? HIDDEN.exec(value) : null;
  if (!m) return null;
  const cp = m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
  return `${field} contains U+${cp}, an invisible, bidirectional, or line-breaking character that the approval card would not show as it runs. Remove it; inside a string literal, write it as a \\u escape.`;
}

// ---------------------------------------------------------------------------------------------
// Validation (spec §9.5.1). The source is only measured, never parsed: syntax is checked in the
// target page with Runtime.compileScript.

export function validateScriptRequest(input: unknown): { ok: true; req: ScriptRequest } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (!isPlainObject(input)) return fail('run_script input must be an object.');
  const unknown = Object.keys(input).find((k) => !FIELDS.has(k));
  if (unknown !== undefined) return fail(`Unknown field "${unknown.slice(0, 64)}".`);
  const { mode, purpose, code, args, frameId, effects, world, worldReason, limit, deadlineMs } = input;

  if (mode !== 'extract' && mode !== 'action') return fail('mode must be "extract" or "action".');
  if (typeof purpose !== 'string' || !purpose.trim()) return fail('purpose is required: say what the script does and why.');
  if (purpose.length > TEXT_MAX) return fail(`purpose must be at most ${TEXT_MAX} characters.`);
  if (typeof code !== 'string' || !code.trim()) return fail('code must be a JavaScript function expression.');
  if (utf8(code) > LIMITS.scriptSourceMaxBytes) return fail(`code must be at most ${LIMITS.scriptSourceMaxBytes} bytes.`);
  const req: ScriptRequest = { mode, purpose: purpose.trim(), code };

  if (args !== undefined) {
    try {
      req.args = jsonCopy(args, 'args');
    } catch (e) {
      return fail(`args must be JSON data (${errText(e).slice(0, 200)}).`);
    }
    if (utf8(JSON.stringify(req.args)) > ARGS_MAX_BYTES) return fail(`args must be at most ${ARGS_MAX_BYTES} bytes as JSON.`);
  }
  if (frameId !== undefined) {
    if (typeof frameId !== 'string' || !/^[\w.:-]{1,128}$/.test(frameId)) return fail('frameId must be a frame id reported by the browser tools.');
    req.frameId = frameId;
  }

  if (mode === 'extract') {
    if (effects !== undefined || world !== undefined || worldReason !== undefined) {
      return fail('effects, world, and worldReason are only allowed in action mode.');
    }
  } else {
    if (!Array.isArray(effects) || effects.length === 0 || !effects.every((e) => (EFFECTS as readonly unknown[]).includes(e))) {
      return fail(`Action mode needs effects: one or more of ${EFFECTS.join(', ')}.`);
    }
    req.effects = [...new Set(effects as ScriptEffect[])];
    if (world !== undefined && world !== 'isolated' && world !== 'page') return fail('world must be "isolated" or "page".');
    req.world = world ?? 'isolated';
    if (req.world === 'page') {
      if (typeof worldReason !== 'string' || !worldReason.trim()) return fail('world "page" needs a worldReason.');
      if (worldReason.length > TEXT_MAX) return fail(`worldReason must be at most ${TEXT_MAX} characters.`);
      req.worldReason = worldReason.trim();
    } else if (worldReason !== undefined) {
      return fail('worldReason is only allowed with world "page".');
    }
    const hidden = hiddenIn('purpose', purpose) ?? hiddenIn('code', code) ?? hiddenIn('worldReason', worldReason);
    if (hidden) return fail(hidden);
  }

  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || (limit as number) < 1) return fail('limit must be a positive integer.');
    req.limit = Math.min(limit as number, LIMITS.batchRecordsCeiling);
  }
  if (deadlineMs !== undefined) {
    if (!Number.isSafeInteger(deadlineMs) || (deadlineMs as number) < 1) return fail('deadlineMs must be a positive integer.');
    req.deadlineMs = Math.min(deadlineMs as number, mode === 'extract' ? LIMITS.extractDeadlineCeilingMs : LIMITS.actionDeadlineCeilingMs);
  }
  return { ok: true, req };
}

// ---------------------------------------------------------------------------------------------
// Page main-world contexts, per tab, fed straight from the debugger transport. CdpTarget.on can't
// supply these: the driver enables Runtime inside attachTabTarget, so executionContextCreated for
// the current document fires before any caller can subscribe, and Runtime.enable does not replay
// contexts while already enabled. A listener registered at module load (service-worker start)
// sees every attach. Only page-world scripts and frame→session lookups use this.

interface MainWorld { id: number; uniqueId?: string; frameId: string; sessionId?: string }
const mainWorlds = new Map<number, MainWorld[]>();

function trackMainWorlds(source: { tabId?: number; sessionId?: string }, method: string, params?: any): void {
  const { tabId, sessionId } = source;
  if (tabId === undefined) return;
  const list = mainWorlds.get(tabId) ?? [];
  let next: MainWorld[];
  if (method === 'Runtime.executionContextCreated') {
    const c = params?.context;
    if (!c?.auxData?.isDefault || typeof c.auxData.frameId !== 'string') return;
    const w: MainWorld = { id: c.id, uniqueId: c.uniqueId, frameId: c.auxData.frameId, sessionId };
    next = [...list.filter((x) => x.frameId !== w.frameId), w];
  } else if (method === 'Runtime.executionContextDestroyed') {
    const gone = (x: MainWorld) =>
      x.sessionId === sessionId && (x.id === params?.executionContextId || (!!x.uniqueId && x.uniqueId === params?.executionContextUniqueId));
    next = list.filter((x) => !gone(x));
  } else if (method === 'Runtime.executionContextsCleared') {
    next = list.filter((x) => x.sessionId !== sessionId);
  } else if (method === 'Target.detachedFromTarget') {
    next = list.filter((x) => x.sessionId !== params?.sessionId);
  } else return;
  mainWorlds.set(tabId, next);
}

try {
  browser.debugger.onEvent.addListener(trackMainWorlds);
  // ponytail: onDetach fires only for browser-side detaches, not our own debugger.detach(), so a few
  // dead entries per detached tab can linger; a lookup on one fails closed ("Cannot find context").
  browser.debugger.onDetach.addListener((source) => {
    if (source.tabId !== undefined) mainWorlds.delete(source.tabId);
  });
} catch {
  // No debugger API (unit tests): page-world scripts then report 'unavailable'.
}

interface Ctx { id: number; sessionId?: string }

/** Explicit context for the frame (spec §9.5.2). Never falls back to another world or the default context. */
async function contextFor(t: CdpTarget, frameId: string, world: 'isolated' | 'page'): Promise<Ctx | undefined> {
  const main = mainWorlds.get(t.tabId)?.find((w) => w.frameId === frameId);
  if (world === 'page') return main && { id: main.id, sessionId: main.sessionId };
  // Idempotent per (frame, world name): returns the live context of the frame's current document,
  // so there is no cache to go stale. CDP spells the parameter "grantUniveralAccess".
  const { executionContextId } = await t.send<{ executionContextId: number }>(
    'Page.createIsolatedWorld',
    { frameId, worldName: WORLD, grantUniveralAccess: false },
    main?.sessionId,
  );
  return { id: executionContextId, sessionId: main?.sessionId };
}

// ---------------------------------------------------------------------------------------------
// In-page result check. Runs in the script's own context, after the script, inside the same
// evaluation, so extraction's side-effect check covers it. It only reads, and writes only to
// objects it created: V8 rejects closure-variable writes from nested functions and some builtins
// (e.g. Object.fromEntries) as possible side effects. returnByValue would silently turn Promises,
// DOM nodes, and functions into {}, so they are named here instead. It also caps records at
// `limit` and stops at a rough character budget, so oversized output never crosses CDP; the host
// re-checks exact bytes. In the page world the page can tamper with globals this uses, so the host
// treats the envelope as untrusted and validates it again.

const CHECK = `function (v, limit, budget) {
  var BAD = {}, st = { b: budget }, stack = [];
  function fail(path, what) { throw { bad: BAD, path: path, what: what }; }
  function spend(n) { st.b -= n; if (st.b < 0) throw { bad: BAD, big: true }; }
  function walk(x, path, depth) {
    var t = typeof x;
    if (t === 'string') return spend(x.length + 2);
    if (x === null || t === 'undefined' || t === 'boolean' || t === 'number') return spend(8);
    if (t !== 'object') fail(path, 'a ' + t);
    var arr = Array.isArray(x), proto = Object.getPrototypeOf(x);
    if (!arr && proto !== Object.prototype && proto !== null)
      fail(path, x instanceof Promise ? 'a Promise' : 'a ' + Object.prototype.toString.call(x).slice(8, -1));
    for (var i = 0; i < depth; i++) if (stack[i] === x) fail(path, 'a circular reference');
    if (depth >= 64) fail(path, 'nesting deeper than 64 levels');
    stack[depth] = x;
    spend(2);
    if (arr) for (var j = 0; j < x.length; j++) walk(x[j], path + '[' + j + ']', depth + 1);
    else { var ks = Object.keys(x); for (var k = 0; k < ks.length; k++) { spend(ks[k].length + 4); walk(x[ks[k]], path + '.' + ks[k], depth + 1); } }
  }
  try {
    if (!Array.isArray(v)) { walk(v, 'result', 0); return { ok: true, value: v }; }
    var out = [], n = Math.min(v.length, limit);
    stack[0] = v;
    for (var i = 0; i < n; i++) {
      try { walk(v[i], '[' + i + ']', 1); }
      catch (e) { if (e && e.bad === BAD && e.big && i > 0) return { ok: true, records: out, total: v.length }; throw e; }
      out[i] = v[i];
    }
    return { ok: true, records: out, total: v.length };
  } catch (e) {
    if (e && e.bad === BAD) return { ok: false, big: !!e.big, path: e.path, what: e.what };
    throw e;
  }
}`;

type Shaped =
  | { ok: true; records: Record<string, unknown>[]; total: number; truncated: boolean }
  | { ok: true; value: unknown }
  | { ok: false; reason: string };

/** Host-side validation of the envelope, with exact byte and count bounds (spec §9.5.4). */
function shape(env: any, limit: number): Shaped {
  if (!isPlainObject(env) || typeof env.ok !== 'boolean') return { ok: false, reason: 'The script result could not be read.' };
  if (!env.ok) {
    if (env.big) return { ok: false, reason: `The result is larger than ${LIMITS.batchMaxBytes} bytes. Return fewer rows or fields.` };
    // Path and type names can carry page text (keys, or a page-world envelope), and they land in a
    // host-authored summary: keep only identifier-like characters.
    const safe = (v: unknown, max: number) => clip(String(v).replace(/[^\w.[\]$ -]/g, '?'), max);
    const what = safe(env.what, 80);
    const at = safe(env.path, 120);
    return {
      ok: false,
      reason: `The result contains ${what} at ${at}. Return plain JSON data (strings, numbers, booleans, null, arrays, plain objects), not DOM nodes, Promises, or functions.`,
    };
  }
  if (Array.isArray(env.records)) {
    const n = normalizeRecords(env.records);
    if ('error' in n) return { ok: false, reason: `The result is not plain JSON data (${n.error}).` };
    let size = 2;
    let kept = 0;
    for (const row of n.rows) {
      size += utf8(JSON.stringify(row)) + 1;
      if (kept >= limit || size > LIMITS.batchMaxBytes) break;
      kept++;
    }
    // CHECK's budget counts UTF-16 units, so a first record can pass it and still be over the exact
    // UTF-8 limit. Report that as too large, never as an empty result (spec §9.5, A29).
    if (kept === 0 && n.rows.length > 0) {
      return { ok: false, reason: `The result is larger than ${LIMITS.batchMaxBytes} bytes. Return fewer rows or fields.` };
    }
    const reported = env.total;
    const total = typeof reported === 'number' && Number.isSafeInteger(reported) && reported >= n.rows.length ? reported : n.rows.length;
    return { ok: true, records: n.rows.slice(0, kept), total, truncated: kept < total };
  }
  if (env.value === undefined) return { ok: true, value: undefined };
  try {
    const value = jsonCopy(env.value, 'result');
    if (utf8(JSON.stringify(value)) > LIMITS.batchMaxBytes) {
      return { ok: false, reason: `The result is larger than ${LIMITS.batchMaxBytes} bytes. Return fewer rows or fields.` };
    }
    return { ok: true, value };
  } catch (e) {
    return { ok: false, reason: `The result is not plain JSON data (${errText(e).slice(0, 200)}).` };
  }
}

function preview(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let size = 2;
  for (const row of rows) {
    size += utf8(JSON.stringify(row)) + 1;
    if (size > LIMITS.modelPreviewMaxBytes) break;
    out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Running

interface ExceptionDetails { text?: string; lineNumber?: number; exception?: { description?: string; className?: string; objectId?: string } }
interface EvalResult { result?: { value?: unknown; objectId?: string }; exceptionDetails?: ExceptionDetails }

const RE_OBSERVE = 'Call inspect_page to see what changed before doing anything else.';
const REWRITE =
  'Extraction must be read-only and synchronous. Common causes: assigning to an outer variable inside a callback ' +
  '(use for...of, map, filter, or reduce), Object.fromEntries, DOM changes, network, timers, storage, or async code. ' +
  'Rewrite the script; do not resend it unchanged. To change the page, use mode "action" (needs approval).';

const excText = (d: ExceptionDetails) => clip((d.exception?.description ?? d.text ?? 'unknown error').split('\n')[0] ?? '', 300);

function release(t: CdpTarget, r: { result?: { objectId?: string }; exceptionDetails?: ExceptionDetails }, sessionId?: string): void {
  for (const objectId of [r.result?.objectId, r.exceptionDetails?.exception?.objectId]) {
    if (typeof objectId === 'string') t.send('Runtime.releaseObject', { objectId }, sessionId).catch(() => {});
  }
}

type Raced<T> = { r: T } | { error: unknown } | { deadline: true } | { aborted: true };

function race<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<Raced<T>> {
  return new Promise((resolve) => {
    const done = (x: Raced<T>) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(x);
    };
    const onAbort = () => done({ aborted: true });
    const timer = setTimeout(() => done({ deadline: true }), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    p.then((r) => done({ r }), (error) => done({ error }));
  });
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

// One evaluation at a time per tab (spec §9.5.4).
const queues = new Map<number, Promise<unknown>>();
function serial<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(tabId) ?? Promise.resolve()).then(fn);
  const tail = next.catch(() => {});
  queues.set(tabId, tail);
  void tail.then(() => {
    if (queues.get(tabId) === tail) queues.delete(tabId);
  });
  return next;
}

export async function runScript(t: CdpTarget, req: ScriptRequest, signal: AbortSignal): Promise<ScriptRun> {
  // Re-validate: callers may hand over a request that skipped validateScriptRequest.
  const checked = validateScriptRequest(req);
  const code = typeof (req as Partial<ScriptRequest> | null)?.code === 'string' ? req.code : '';
  const codeHash = sha256Hex(code);
  const run: ScriptRun = {
    outcome: { status: 'error', summary: '' },
    truncated: false,
    frameId: (checked.ok && checked.req.frameId) || t.mainFrameId || '',
    url: t.url,
    codeHash: '',
    durationMs: 0,
    observed: { navigated: false, network: false, dialog: false },
  };
  if (!checked.ok) {
    run.codeHash = await codeHash;
    run.outcome = { status: 'invalid_input', summary: checked.error };
    return run;
  }
  // In the queue before anything is awaited: hashes finish in any order, and a later request must not overtake this one.
  return serial(t.tabId, async () => {
    run.codeHash = await codeHash;
    return execute(t, checked.req, signal, run);
  });
}

async function execute(t: CdpTarget, req: ScriptRequest, signal: AbortSignal, run: ScriptRun): Promise<ScriptRun> {
  const start = Date.now();
  const action = req.mode === 'action';
  const world = req.world ?? 'isolated';
  const limit = req.limit ?? LIMITS.batchRecordsDefault;
  const deadline = req.deadlineMs ?? (action ? LIMITS.actionDeadlineMs : LIMITS.extractDeadlineMs);
  const untrusted = world === 'page';

  const finish = (status: ToolStatus, summary: string, extra: { hint?: string; evidence?: string; data?: Record<string, unknown> } = {}) => {
    run.durationMs = Date.now() - start;
    run.outcome = {
      status,
      summary,
      hint: extra.hint,
      evidence: extra.evidence,
      data: {
        mode: req.mode,
        ...(action && { world, observed: run.observed }),
        frameId: run.frameId,
        url: run.url,
        capturedAt: new Date().toISOString(),
        durationMs: run.durationMs,
        ...extra.data,
      },
    };
    diag('run_script', { mode: req.mode, world, status, ms: run.durationMs, records: run.records?.length });
    return run;
  };
  // Calls before dispatch are bounded and cancellable too: a renderer busy in a long task or behind a
  // confirm()/prompt() dialog may never answer, and must not hold Stop or the per-tab queue (spec §9.5.4).
  const prepBy = start + deadline + EXTRACT_GRACE_MS;
  const prep = <T>(p: Promise<T>) => race(p, Math.max(0, prepBy - Date.now()), signal);
  const notRun = (got: Raced<unknown>) => {
    if ('aborted' in got) return finish('cancelled', 'Cancelled before the script ran.');
    if ('deadline' in got) {
      return finish('unavailable', 'The page did not respond in time; nothing was executed.', { hint: `It may be busy or showing a dialog. ${RE_OBSERVE}` });
    }
    const m = 'error' in got ? errText(got.error) : '';
    if (/No frame/i.test(m)) return finish('not_found', 'That frame is not in the assigned tab.', { hint: 'Call inspect_page for current frames.' });
    if (/Cannot find context|navigated or closed/i.test(m)) {
      return finish('stale_reference', 'The document changed before the script ran; nothing was executed.', { hint: RE_OBSERVE });
    }
    return finish('unavailable', 'Could not reach the page to run the script; nothing was executed.', { evidence: clip(m, 200) });
  };

  if (signal.aborted) return finish('cancelled', 'Cancelled before the script ran.');
  const frameId = req.frameId ?? t.mainFrameId;
  if (!t.attached || !frameId) return finish('unavailable', 'The assigned tab has no attached document to run the script in.', { hint: RE_OBSERVE });
  run.frameId = frameId;
  // Provenance is the document the run is bound to, not the one current when it was queued (spec §9.5.5).
  run.url = t.url;
  const epoch = t.documentEpoch;

  const found = await prep(contextFor(t, frameId, world));
  if (!('r' in found)) return notRun(found);
  const ctx = found.r;
  if (!ctx) {
    return finish('unavailable', "The page's own JavaScript world is not known for this frame yet; nothing was executed.", {
      hint: 'Call inspect_page and retry, or use world "isolated".',
    });
  }
  const { id: contextId, sessionId } = ctx;

  // The script's call comes first, at the top level: it starts on line 1 of the expression and
  // nothing the host adds is in its scope. Args are a JSON literal, which is valid JavaScript.
  // ponytail: a "__proto__" key in args sets the literal's prototype instead of an own property.
  const call = `(${req.code}\n)(${req.args === undefined ? '' : JSON.stringify(req.args)})`;
  const expression = action
    ? `(async (v, c) => c(await v, ${limit}, ${LIMITS.batchMaxBytes}))(${call}, ${CHECK})`
    : `((v, c) => c(v, ${limit}, ${LIMITS.batchMaxBytes}))(${call}, ${CHECK})`;

  // Syntax check of exactly what will run, in the target context (spec §9.5.1). The response is
  // released whenever it arrives, including after a Stop or host deadline.
  const compiled = t.send<{ exceptionDetails?: ExceptionDetails }>(
    'Runtime.compileScript',
    { expression, sourceURL: '', persistScript: false, executionContextId: contextId },
    sessionId,
  );
  compiled.then((r) => release(t, r, sessionId), () => {});
  const c = await prep(compiled);
  if (!('r' in c)) return notRun(c);
  if (c.r.exceptionDetails) {
    const line = typeof c.r.exceptionDetails.lineNumber === 'number' ? ` (line ${c.r.exceptionDetails.lineNumber + 1})` : '';
    return finish('invalid_input', `Syntax error${line}: ${excText(c.r.exceptionDetails)}`, {
      hint: 'code must be a single JavaScript function expression, e.g. ({ selector }) => [...].',
    });
  }

  // Action scripts: watch the target for what declared effects can't prove (spec §9.5.3, A44).
  const observed = run.observed;
  const sessions = [...new Set([undefined, sessionId])];
  let off = () => {};
  try {
    if (action) {
      off = t.on((method, params) => {
        if (method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument' || method === 'Page.frameRequestedNavigation') {
          observed.navigated = true;
        } else if (method === 'Network.requestWillBeSent' && !/^(data|blob):/i.test(String(params?.request?.url ?? ''))) {
          observed.network = true;
        } else if (method === 'Page.javascriptDialogOpening') {
          observed.dialog = true;
        }
      });
      // ponytail: Network is on only for the run, and only for the main and the script's frame sessions (other
      // OOPIF sessions unwatched); if the driver ever keeps Network on permanently, refcount enable/disable.
      const ready = await prep(Promise.all(sessions.map((s) => t.send('Network.enable', {}, s).catch(() => {}))));
      if (!('r' in ready)) return notRun(ready);
    }

    // Last checks, after the final await before dispatch: no new evaluation after Stop (A32) or, for an action,
    // while the run is paused (spec §10), and none in a document other than the one the context was resolved for (A33).
    if (action ? held(t, signal) : signal.aborted) return finish('cancelled', 'Cancelled before the script ran.');
    if (t.documentEpoch !== epoch) return finish('stale_reference', 'The document changed before the script ran; nothing was executed.', { hint: RE_OBSERVE });

    const sent = t.send<EvalResult>(
      'Runtime.evaluate',
      {
        expression,
        contextId,
        returnByValue: true,
        userGesture: false,
        includeCommandLineAPI: false,
        silent: true,
        timeout: deadline,
        throwOnSideEffect: !action,
        awaitPromise: action,
      },
      sessionId,
    );
    // A late result is discarded, but its remote objects are still released (spec §9.5.1).
    sent.then((r) => release(t, r, sessionId), () => {});
    // No Runtime.terminateExecution: a delayed target-wide termination could hit unrelated page code (spec §9.5.4).
    const got = await race(sent, action ? deadline : deadline + EXTRACT_GRACE_MS, signal);

    if ('aborted' in got) {
      return action
        ? finish('uncertain', 'Stopped while the action script was running; its effect is unknown.', { hint: RE_OBSERVE })
        : finish('cancelled', 'Cancelled during extraction; the result was discarded.');
    }
    if ('deadline' in got) {
      return action
        ? finish('uncertain', `The action script was still running after ${deadline} ms; its late result will be ignored.`, { hint: RE_OBSERVE })
        : finish('timeout', `The extraction did not finish within ${deadline} ms.`, { hint: 'Narrow the query or return fewer rows.' });
    }
    if ('error' in got) {
      const m = errText(got.error);
      if (/Cannot find context|No frame/i.test(m)) {
        return finish('stale_reference', 'The document changed before the script ran; nothing was executed.', { hint: RE_OBSERVE });
      }
      if (action) {
        // Browser-side timeout ("Internal error" when awaiting), navigation, or detach mid-run.
        if (/navigated or closed/i.test(m)) observed.navigated = true;
        return finish('uncertain', 'The action script was interrupted; its effect is unknown.', { hint: RE_OBSERVE, evidence: clip(m, 200) });
      }
      if (/terminated/i.test(m)) return finish('timeout', `The extraction did not finish within ${deadline} ms.`, { hint: 'Narrow the query or return fewer rows.' });
      if (/navigated or closed/i.test(m)) return finish('stale_reference', 'The document changed during extraction; the result was discarded.', { hint: RE_OBSERVE });
      return finish('error', 'The browser could not run the extraction.', { evidence: clip(m, 200) });
    }

    const r = got.r;
    if (action) await race(new Promise<never>(() => {}), SETTLE_MS, signal);
    if (t.documentEpoch !== epoch) {
      // Stale document (spec A33): whatever came back belongs to a page that is gone.
      if (action) {
        observed.navigated = true;
        return finish('uncertain', 'The page navigated during the action script; its result was discarded.', { hint: RE_OBSERVE });
      }
      return finish('stale_reference', 'The document changed during extraction; the result was discarded.', { hint: 'Call inspect_page, then extract again.' });
    }

    if (r.exceptionDetails) {
      const text = excText(r.exceptionDetails);
      // The browser could not rule out a side effect. Never retried without checks (spec §9.5.2, A30).
      if (!action && /Possible side-effect/i.test(text)) {
        return finish('rejected', 'The browser could not rule out a side effect, so the extraction was blocked.', { hint: REWRITE, evidence: text });
      }
      // The thrown message can be page text, so it goes in evidence, not the host-authored summary.
      // It ran up to the throw: dispatched, so the journal records it as uncertain, not failed (spec §11.1, A18).
      return action
        ? finish('error', 'The action script threw an error.', { hint: `It may have changed part of the page. ${RE_OBSERVE}`, evidence: text, data: { dispatched: true } })
        : finish('error', 'The extraction script threw an error.', { evidence: text });
    }

    const s = shape(r.result?.value, limit);
    const noted = untrusted ? ' Its return value is untrusted page content.' : '';
    const effects = [observed.navigated && 'navigation', observed.network && 'a network request', observed.dialog && 'a dialog'].filter(Boolean);
    const seen = effects.length ? ` Observed during the run: ${effects.join(', ')}.` : '';
    if (!s.ok) {
      return action
        ? finish('success', `The action script completed, but its return value was dropped: ${s.reason}${seen}`)
        : finish('invalid_input', s.reason);
    }
    const tag = untrusted ? { untrusted: true } : {};
    if ('records' in s) {
      run.records = s.records;
      run.truncated = s.truncated;
      const n = s.records.length;
      const p = preview(s.records);
      const data = { ...tag, recordCount: n, totalCount: s.total, truncated: s.truncated, preview: p, previewCount: p.length };
      const cut = s.truncated ? ` (truncated: ${n} of ${s.total}, by the ${limit}-record or ${LIMITS.batchMaxBytes}-byte limit)` : '';
      if (action) return finish('success', `The action script completed and returned ${n} record(s)${cut}.${seen}${noted}`, { data });
      if (n === 0) {
        return finish('success', 'The extraction returned 0 records.', {
          data,
          hint: 'The query matched nothing. Check the page with inspect_page before concluding the data is absent.',
        });
      }
      return finish('success', `Extracted ${n} record(s)${cut}.${noted}`, { data });
    }
    run.value = s.value;
    const json = s.value === undefined ? undefined : JSON.stringify(s.value);
    const data =
      json === undefined ? tag : utf8(json) <= LIMITS.modelPreviewMaxBytes ? { ...tag, value: s.value } : { ...tag, valuePreview: clip(json, LIMITS.modelPreviewMaxBytes) };
    const what = json === undefined ? 'no value' : 'a value';
    return finish('success', action ? `The action script completed and returned ${what}.${seen}${noted}` : `The extraction returned ${what}.${noted}`, { data });
  } finally {
    if (action) {
      off();
      for (const s of sessions) t.send('Network.disable', {}, s).catch(() => {});
    }
  }
}
