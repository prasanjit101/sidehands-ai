import vm from 'node:vm';
import { describe, expect, test, vi } from 'vitest';
import { runScript, validateScriptRequest, type ScriptRequest } from '../../lib/cdp/script';
import type { CdpListener, CdpTarget } from '../../lib/cdp/target';
import { LIMITS } from '../../lib/shared/limits';

const extract = (extra: Record<string, unknown> = {}) => ({ mode: 'extract', purpose: 'Read rows', code: '() => []', ...extra });
const action = (extra: Record<string, unknown> = {}) => ({ mode: 'action', purpose: 'Expand rows', code: '() => 1', effects: ['ui_state'], ...extra });
const error = (r: ReturnType<typeof validateScriptRequest>) => (r.ok ? '' : r.error);

describe('validateScriptRequest', () => {
  test('accepts a minimal extraction and trims purpose', () => {
    expect(validateScriptRequest(extract({ purpose: '  Read rows  ' }))).toEqual({ ok: true, req: { mode: 'extract', purpose: 'Read rows', code: '() => []' } });
  });

  test('rejects anything that is not a plain object', () => {
    for (const bad of [null, undefined, 'x', 1, [], [extract()]]) expect(validateScriptRequest(bad).ok).toBe(false);
  });

  test('rejects unknown fields, so the model cannot pick a tab, target, or context', () => {
    for (const k of ['tabId', 'targetId', 'contextId', 'sessionId', 'frameRef']) {
      expect(error(validateScriptRequest(extract({ [k]: 1 })))).toContain(k);
    }
  });

  test('requires a known mode, a purpose, and non-empty code', () => {
    expect(validateScriptRequest(extract({ mode: 'eval' })).ok).toBe(false);
    expect(validateScriptRequest(extract({ purpose: '   ' })).ok).toBe(false);
    expect(validateScriptRequest(extract({ code: '' })).ok).toBe(false);
    expect(validateScriptRequest(extract({ code: 42 })).ok).toBe(false);
  });

  test('measures the source cap in UTF-8 bytes, not characters', () => {
    expect(validateScriptRequest(extract({ code: 'x'.repeat(LIMITS.scriptSourceMaxBytes) })).ok).toBe(true);
    const multibyte = 'é'.repeat(LIMITS.scriptSourceMaxBytes / 2 + 1); // fewer chars than the cap, more bytes
    expect(error(validateScriptRequest(extract({ code: multibyte })))).toContain('bytes');
  });

  test('accepts JSON args as a copy and rejects anything else', () => {
    const args = { sel: 'tr', n: [1, { deep: true }] };
    const r = validateScriptRequest(extract({ args }));
    expect(r.ok && r.req.args).toEqual(args);
    args.sel = 'changed';
    expect(r.ok && (r.req.args as { sel: string }).sel).toBe('tr');

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [() => 1, 10n, new Date(0), cyclic, { f: () => 1 }, [Symbol('s')]]) {
      expect(validateScriptRequest(extract({ args: bad })).ok).toBe(false);
    }
    expect(error(validateScriptRequest(extract({ args: { s: 'x'.repeat(LIMITS.scriptSourceMaxBytes) } })))).toContain('bytes');
  });

  test('effects, world, and worldReason are action-only', () => {
    expect(validateScriptRequest(extract({ effects: ['ui_state'] })).ok).toBe(false);
    expect(validateScriptRequest(extract({ world: 'isolated' })).ok).toBe(false);
    expect(validateScriptRequest(extract({ worldReason: 'x' })).ok).toBe(false);
  });

  test('action needs declared effects from the fixed list; duplicates collapse; world defaults to isolated', () => {
    expect(validateScriptRequest(action({ effects: undefined })).ok).toBe(false);
    expect(validateScriptRequest(action({ effects: [] })).ok).toBe(false);
    expect(validateScriptRequest(action({ effects: ['ui_state', 'teleport'] })).ok).toBe(false);
    const r = validateScriptRequest(action({ effects: ['ui_state', 'form_values', 'ui_state'] }));
    expect(r.ok && r.req).toMatchObject({ effects: ['ui_state', 'form_values'], world: 'isolated' });
  });

  test('page world needs a reason; a reason without page world is rejected', () => {
    expect(validateScriptRequest(action({ world: 'page' })).ok).toBe(false);
    expect(validateScriptRequest(action({ world: 'page', worldReason: '  ' })).ok).toBe(false);
    expect(validateScriptRequest(action({ world: 'main' })).ok).toBe(false);
    expect(validateScriptRequest(action({ worldReason: 'because' })).ok).toBe(false);
    const r = validateScriptRequest(action({ world: 'page', worldReason: ' needs app state ' }));
    expect(r.ok && r.req).toMatchObject({ world: 'page', worldReason: 'needs app state' });
  });

  test('clamps limit and deadline to the mode ceilings; rejects non-positive or fractional values', () => {
    const big = validateScriptRequest(extract({ limit: 1e9, deadlineMs: 1e9 }));
    expect(big.ok && big.req).toMatchObject({ limit: LIMITS.batchRecordsCeiling, deadlineMs: LIMITS.extractDeadlineCeilingMs });
    const act = validateScriptRequest(action({ deadlineMs: 1e9 }));
    expect(act.ok && act.req.deadlineMs).toBe(LIMITS.actionDeadlineCeilingMs);
    for (const bad of [0, -1, 1.5, '10', Number.NaN, Infinity]) {
      expect(validateScriptRequest(extract({ limit: bad })).ok).toBe(false);
      expect(validateScriptRequest(extract({ deadlineMs: bad })).ok).toBe(false);
    }
  });

  // Defense in depth behind the sidebar's reveal() (sidepanel-ui.md): the approval card's visible source is the control
  // (spec §9.5.3), so an action script carrying invisible or bidi formatting characters, or a lone CR (a JS line break
  // the card does not show as one), is refused before anyone is asked.
  test('action code, purpose, and worldReason with hidden or bidi characters are refused with a fixable error', () => {
    for (const hidden of ['‮', '⁦', '​', '‍', '­', '﻿', ' ', ' ', '\r']) {
      const code = error(validateScriptRequest(action({ code: `() => { /* ok${hidden} */ document.forms[0].submit(); }` })));
      expect(code, JSON.stringify(hidden)).toMatch(/^code contains .*U\+/);
      expect(code).toMatch(/escape/);
      expect(error(validateScriptRequest(action({ purpose: `Expand${hidden} rows` })))).toMatch(/^purpose contains/);
      expect(error(validateScriptRequest(action({ world: 'page', worldReason: `needs${hidden} app state` })))).toMatch(/^worldReason contains/);
    }
    // CRLF line ends, tabs, and non-Latin text are fine; extraction, which has no approval card, is not affected.
    expect(validateScriptRequest(action({ code: '() => {\r\n\treturn "héllo мир שלום";\r\n}' })).ok).toBe(true);
    expect(validateScriptRequest(extract({ code: '() => "a​b"' })).ok).toBe(true);
  });

  test('frameId must look like a browser frame id', () => {
    expect(validateScriptRequest(extract({ frameId: '6447C5DF6DF9B1CA6E2B303CE45FB807' })).ok).toBe(true);
    for (const bad of ['', 'has space', 'x'.repeat(129), 7]) expect(validateScriptRequest(extract({ frameId: bad })).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// runScript against a fake CDP target. Runtime.evaluate really runs the expression in a separate
// node:vm realm, standing in for the isolated world; responses use the shapes Chrome returns.

type Call = { method: string; params: any };
type Evaluate = (params: any, t: FakeTarget) => Promise<unknown> | unknown;
type Hooks = Record<string, (params: any, t: FakeTarget) => Promise<unknown> | unknown>;
interface FakeTarget extends CdpTarget {
  calls: Call[];
  documentEpoch: number;
  url: string;
  emit(method: string, params: unknown): void;
}

function realEvaluate(params: any): Promise<unknown> {
  const fail = (e: any) => ({
    result: { type: 'object' },
    exceptionDetails: { text: 'Uncaught', exception: { description: `${e?.name}: ${e?.message}`, className: e?.name, objectId: 'exc-1' } },
  });
  try {
    const v = vm.runInNewContext(params.expression, {}, { timeout: params.timeout });
    return Promise.resolve(params.awaitPromise ? v : v).then(
      (x) => ({ result: { type: typeof x, value: x === undefined ? undefined : JSON.parse(JSON.stringify(x)) } }),
      fail,
    );
  } catch (e: any) {
    if (/timed out/.test(String(e?.message))) return Promise.reject(new Error('Execution was terminated'));
    return Promise.resolve(fail(e));
  }
}

/** `hooks` replace the fake's response for a method, e.g. to hang, abort, or navigate mid-call. */
function fakeTarget(evaluate: Evaluate = realEvaluate, hooks: Hooks = {}): FakeTarget {
  const listeners = new Set<CdpListener>();
  const t: FakeTarget = {
    tabId: Math.floor(Math.random() * 1e9),
    attached: true,
    documentEpoch: 1,
    mainFrameId: 'MAIN',
    url: 'https://shop.example/list',
    calls: [],
    emit: (method, params) => listeners.forEach((l) => l(method, params)),
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    async send(method: string, params: any = {}) {
      t.calls.push({ method, params });
      const hook = hooks[method];
      if (hook) return (await hook(params, t)) as any;
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 } as any;
      if (method === 'Runtime.compileScript') {
        try {
          new vm.Script(params.expression);
          return {} as any;
        } catch (e: any) {
          return { exceptionDetails: { text: 'Uncaught', lineNumber: 0, exception: { description: `SyntaxError: ${e.message}`, objectId: 'syn-1' } } } as any;
        }
      }
      if (method === 'Runtime.evaluate') return (await evaluate(params, t)) as any;
      return {} as any;
    },
  };
  return t;
}

const live = () => new AbortController().signal;
const methods = (t: FakeTarget) => t.calls.map((c) => c.method);
const req = (r: Record<string, unknown>) => r as unknown as ScriptRequest;

describe('runScript', () => {
  test('extracts records with args, in a dedicated isolated world, with side-effect checks and no gesture', async () => {
    const t = fakeTarget();
    const code = '({ items, suffix }) => items.map((name) => ({ name: name + suffix }))';
    const run = await runScript(t, req(extract({ code, args: { items: ['a', 'b'], suffix: '!' } })), live());

    expect(run.outcome.status).toBe('success');
    expect(run.records).toEqual([{ name: 'a!' }, { name: 'b!' }]);
    expect(run).toMatchObject({ frameId: 'MAIN', url: 'https://shop.example/list', truncated: false });
    expect(run.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(t.calls.find((c) => c.method === 'Page.createIsolatedWorld')?.params).toEqual({ frameId: 'MAIN', worldName: 'sidehands-script', grantUniveralAccess: false });
    expect(t.calls.find((c) => c.method === 'Runtime.evaluate')?.params).toMatchObject({
      contextId: 42,
      throwOnSideEffect: true,
      userGesture: false,
      includeCommandLineAPI: false,
      awaitPromise: false,
      returnByValue: true,
      timeout: LIMITS.extractDeadlineMs,
    });
  });

  test('a side-effect rejection is reported once and never retried without checks', async () => {
    const t = fakeTarget(() => ({
      result: { type: 'object' },
      exceptionDetails: { text: 'Uncaught', exception: { className: 'EvalError', description: 'EvalError: Possible side-effect in debug-evaluate', objectId: 'e1' } },
    }));
    const run = await runScript(t, req(extract({ code: '() => fetch("/x")' })), live());
    expect(run.outcome.status).toBe('rejected');
    expect(run.records).toBeUndefined();
    expect(methods(t).filter((m) => m === 'Runtime.evaluate')).toHaveLength(1);
    expect(t.calls).toContainEqual({ method: 'Runtime.releaseObject', params: { objectId: 'e1' } });
  });

  test('a syntax error is reported without evaluating anything', async () => {
    const t = fakeTarget();
    const run = await runScript(t, req(extract({ code: '() => {' })), live());
    expect(run.outcome.status).toBe('invalid_input');
    expect(run.outcome.summary).toContain('Syntax error');
    expect(methods(t)).not.toContain('Runtime.evaluate');
  });

  test('a code fragment cannot break out of the function call', async () => {
    const t = fakeTarget();
    const run = await runScript(t, req(extract({ code: '() => 1) ; (() => 2' })), live());
    expect(run.outcome.status).toBe('invalid_input');
    expect(methods(t)).not.toContain('Runtime.evaluate');
  });

  test('a cancelled run dispatches nothing', async () => {
    const t = fakeTarget();
    const ac = new AbortController();
    ac.abort();
    const run = await runScript(t, req(extract()), ac.signal);
    expect(run.outcome.status).toBe('cancelled');
    expect(t.calls).toEqual([]);
  });

  test('an invalid request dispatches nothing', async () => {
    const t = fakeTarget();
    const run = await runScript(t, req({ mode: 'extract', purpose: 'p', code: '() => 1', tabId: 99 }), live());
    expect(run.outcome.status).toBe('invalid_input');
    expect(t.calls).toEqual([]);
  });

  test('a document change during extraction discards the result (A33)', async () => {
    const t = fakeTarget(async (params, target) => {
      const r = await realEvaluate(params);
      target.documentEpoch++;
      return r;
    });
    const run = await runScript(t, req(extract({ code: '() => [{ a: 1 }]' })), live());
    expect(run.outcome.status).toBe('stale_reference');
    expect(run.records).toBeUndefined();
  });

  test('a Promise, DOM-like object, or function in the result is refused, not returned as {}', async () => {
    for (const code of ['async () => [1]', '() => [{ f() {} }]', '() => [new Date(0)]']) {
      const run = await runScript(fakeTarget(), req(extract({ code })), live());
      expect(run.outcome.status).toBe('invalid_input');
      expect(run.records).toBeUndefined();
    }
  });

  test('records are capped at the limit and the cut is reported', async () => {
    const run = await runScript(fakeTarget(), req(extract({ code: '() => Array.from({ length: 50 }, (_, i) => ({ i }))', limit: 10 })), live());
    expect(run.records).toHaveLength(10);
    expect(run.truncated).toBe(true);
    expect(run.outcome.data).toMatchObject({ recordCount: 10, totalCount: 50, truncated: true });
  });

  test('an empty result is reported honestly', async () => {
    const run = await runScript(fakeTarget(), req(extract({ code: '() => []' })), live());
    expect(run.outcome).toMatchObject({ status: 'success', data: { recordCount: 0 } });
    expect(run.outcome.hint).toContain('inspect_page');
  });

  test('a browser-side timeout is reported as timeout', async () => {
    const run = await runScript(fakeTarget(), req(extract({ code: '() => { while (true) {} }', deadlineMs: 20 })), live());
    expect(run.outcome.status).toBe('timeout');
  });

  test('stopping mid-extraction returns at once and discards the late result', async () => {
    const ac = new AbortController();
    const t = fakeTarget(() => new Promise(() => {}));
    const pending = runScript(t, req(extract({ deadlineMs: 1000 })), ac.signal);
    setTimeout(() => ac.abort(), 10);
    const run = await pending;
    expect(run.outcome.status).toBe('cancelled');
    expect(run.durationMs).toBeLessThan(500);
  });

  test('page world never falls back to another context when its context is unknown', async () => {
    const t = fakeTarget();
    const run = await runScript(t, req(action({ world: 'page', worldReason: 'needs app state' })), live());
    expect(run.outcome.status).toBe('unavailable');
    expect(methods(t)).not.toContain('Runtime.evaluate');
    expect(methods(t)).not.toContain('Page.createIsolatedWorld');
  });

  test('action runs without side-effect checks, awaits, and reports observed network and dialogs', async () => {
    const t = fakeTarget(async (params, target) => {
      target.emit('Network.requestWillBeSent', { request: { url: 'data:text/plain,x' } });
      target.emit('Network.requestWillBeSent', { request: { url: 'blob:https://shop.example/1' } });
      const r = await realEvaluate(params);
      target.emit('Page.javascriptDialogOpening', { type: 'alert' });
      return r;
    });
    const run = await runScript(t, req(action({ code: 'async () => "done"' })), live());
    expect(run.outcome.status).toBe('success');
    expect(run.value).toBe('done');
    expect(run.observed).toEqual({ navigated: false, network: false, dialog: true });
    expect(t.calls.find((c) => c.method === 'Runtime.evaluate')?.params).toMatchObject({ throwOnSideEffect: false, awaitPromise: true, userGesture: false });
    const m = methods(t);
    expect(m.indexOf('Network.enable')).toBeLessThan(m.indexOf('Runtime.evaluate'));
    expect(m).toContain('Network.disable');

    const t2 = fakeTarget(async (params, target) => {
      target.emit('Network.requestWillBeSent', { request: { url: 'https://tracker.example/beacon' } });
      return realEvaluate(params);
    });
    expect((await runScript(t2, req(action()), live())).observed.network).toBe(true);
  });

  test('an action still running at the deadline is uncertain, and the next script is not blocked', async () => {
    const t = fakeTarget((params) => (params.awaitPromise ? new Promise(() => {}) : realEvaluate(params)));
    const run = await runScript(t, req(action({ deadlineMs: 30 })), live());
    expect(run.outcome.status).toBe('uncertain');
    expect(run.value).toBeUndefined();
    const next = await runScript(t, req(extract({ code: '() => 7' })), live());
    expect(next.value).toBe(7);
  });

  test('an action script that throws may have acted, so its error is marked dispatched (spec §11.1, A18)', async () => {
    const run = await runScript(fakeTarget(), req(action({ code: '() => { throw new Error("failed halfway"); }' })), live());
    expect(run.outcome).toMatchObject({ status: 'error', data: { dispatched: true } });
    // Not evaluated at all: nothing to mark.
    const syntax = await runScript(fakeTarget(), req(action({ code: '() => {' })), live());
    expect(syntax.outcome.status).toBe('invalid_input');
    expect(syntax.outcome.data).not.toHaveProperty('dispatched');
  });

  test('an action during which the page navigates is uncertain and its result discarded', async () => {
    const t = fakeTarget(async (params, target) => {
      const r = await realEvaluate(params);
      target.emit('Page.frameRequestedNavigation', { frameId: 'MAIN', url: 'https://shop.example/next' });
      target.documentEpoch++;
      return r;
    });
    const run = await runScript(t, req(action({ code: '() => 1', effects: ['navigate'] })), live());
    expect(run.outcome.status).toBe('uncertain');
    expect(run.observed.navigated).toBe(true);
    expect(run.value).toBeUndefined();
  });

  test('scripts on one tab run one at a time', async () => {
    let running = 0;
    let peak = 0;
    const t = fakeTarget(async (params) => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return realEvaluate(params);
    });
    const runs = await Promise.all([1, 2, 3].map((i) => runScript(t, req(extract({ code: `() => ${i}` })), live())));
    expect(runs.map((r) => r.value)).toEqual([1, 2, 3]);
    expect(peak).toBe(1);
  });

  // Regression (review): Stop or a document change during the awaited Network.enable still dispatched the action.
  test('an action is not dispatched when Stop or a navigation lands while observation is being set up (A32, A33)', async () => {
    const ac = new AbortController();
    const stopped = fakeTarget(realEvaluate, { 'Network.enable': () => (ac.abort(), {}) });
    const run = await runScript(stopped, req(action()), ac.signal);
    expect(run.outcome.status).toBe('cancelled');
    expect(methods(stopped)).not.toContain('Runtime.evaluate');
    expect(methods(stopped)).toContain('Network.disable');

    const moved = fakeTarget(realEvaluate, { 'Network.enable': (_p, target) => (target.documentEpoch++, {}) });
    const run2 = await runScript(moved, req(action()), live());
    expect(run2.outcome.status).toBe('stale_reference');
    expect(methods(moved)).not.toContain('Runtime.evaluate');
    expect(methods(moved)).toContain('Network.disable');
  });

  // Regression (spec §10): a pause (dialog, popup, sidebar close) that began during the runner's own setup still ran the
  // approved action. An extraction is a read and is not held.
  test('an action is not dispatched when the run pauses while observation is being set up', async () => {
    let open = true;
    const paused = fakeTarget(realEvaluate, { 'Network.enable': () => ((open = false), {}) });
    Object.assign(paused, { dispatchOpen: () => open });
    const run = await runScript(paused, req(action()), live());
    expect(run.outcome.status).toBe('cancelled');
    expect(methods(paused)).not.toContain('Runtime.evaluate');
    expect(methods(paused)).toContain('Network.disable');

    const reading = fakeTarget();
    Object.assign(reading, { dispatchOpen: () => false });
    expect((await runScript(reading, req(extract({ code: '() => [{ a: 1 }]' })), live())).outcome.status).toBe('success');
  });

  // Regression (review): a renderer that never answered compileScript ignored Stop and held the tab's queue.
  test('Stop ends a run whose page is not answering, and the next script on the tab is not blocked', async () => {
    let compiles = 0;
    const t = fakeTarget(realEvaluate, {
      'Runtime.compileScript': () => (++compiles === 1 ? new Promise(() => {}) : {}),
    });
    const ac = new AbortController();
    const pending = runScript(t, req(extract({ deadlineMs: 1000 })), ac.signal);
    setTimeout(() => ac.abort(), 10);
    const run = await pending;
    expect(run.outcome.status).toBe('cancelled');
    expect(run.durationMs).toBeLessThan(500);
    expect(methods(t)).not.toContain('Runtime.evaluate');

    const next = await runScript(t, req(extract({ code: '() => 7' })), live());
    expect(next.value).toBe(7);
  });

  test('a page that never answers before dispatch fails closed at the host deadline, with nothing executed', async () => {
    const t = fakeTarget(realEvaluate, { 'Page.createIsolatedWorld': () => new Promise(() => {}) });
    const run = await runScript(t, req(extract({ deadlineMs: 20 })), live());
    expect(run.outcome.status).toBe('unavailable');
    expect(run.outcome.summary).toContain('nothing was executed');
    expect(methods(t)).not.toContain('Runtime.evaluate');
  });

  // Regression (review): a first record over 1 MiB of UTF-8 (but under it in UTF-16) was reported as "matched nothing".
  test('a first record too large in UTF-8 is reported as too large, not as an empty result', async () => {
    const run = await runScript(fakeTarget(), req(extract({ code: `() => [{ text: '中'.repeat(400000) }, { a: 1 }]` })), live());
    expect(run.outcome.status).toBe('invalid_input');
    expect(run.outcome.summary).toContain('larger than');
    expect(run.records).toBeUndefined();
  });

  // Regression (review): provenance named the page the tab was on when the run was queued, not when it ran.
  test('a queued extraction reports the URL of the document it actually ran on (spec §9.5.5)', async () => {
    const t = fakeTarget(async (params, target) => {
      const r = await realEvaluate(params);
      if (params.awaitPromise) {
        target.url = 'https://shop.example/page-2';
        target.documentEpoch++;
      }
      return r;
    });
    // The first request's code takes longer to hash: it still goes first.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      await new Promise((r) => setTimeout(r, 20));
      return digest(...args);
    });
    const [, read] = await Promise.all([
      runScript(t, req(action({ effects: ['navigate'] })), live()),
      runScript(t, req(extract({ code: '() => [{ a: 1 }]' })), live()),
    ]);
    expect(read.outcome.status).toBe('success');
    expect(read.url).toBe('https://shop.example/page-2');
    expect(read.outcome.data).toMatchObject({ url: 'https://shop.example/page-2' });
  });
});
