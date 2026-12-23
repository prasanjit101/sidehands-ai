// SessionController at its boundaries: a sidebar port in, panel state and driver calls out. Only the outside
// world is faked (the debugger driver, the engine, the key vault, WebMCP detection, the first snapshot);
// the state machine, attention queue, tools wiring and IndexedDB store run for real.
// Regressions for reported bugs: stale dialog cards (spec §10, A17), popup answers reused for another popup
// (A17), and messages sent while a run is set up (spec §3.6, A47).

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { CdpListener, TabTarget, TargetSignal } from '../../lib/cdp/target';
import type { EngineTurnResult } from '../../lib/engine/types';
import { SessionController } from '../../lib/session/controller';
import { DISCONNECT_SKEW_MS } from '../../lib/session/lifecycle';
import { prefs, store } from '../../lib/session/store';
import { LIMITS } from '../../lib/shared/limits';
import { diagSnapshot } from '../../lib/shared/diag';
import type { PanelEvent, PanelState } from '../../lib/shared/protocol';
import type { ActivityEntry } from '../../lib/shared/types';

const h = vi.hoisted(() => ({
  inputs: [] as string[],
  /** Steering text delivered to the running turn. */
  steers: [] as string[],
  /** Instructions of every conversation created, and the latest one's tools and turn end. */
  instructions: [] as string[],
  tools: [] as import('../../lib/engine/types').HostToolSpec[],
  end: (_r: import('../../lib/engine/types').EngineTurnResult) => {},
  /** Rejects the current turn's result, the way a failed model request settles one. */
  fail: (_e: unknown) => {},
  /** Emits an engine event into the running turn, the way the model's stream does (assistant text). */
  emit: (_e: import('../../lib/engine/types').EngineEvent) => {},
  attach: null as null | Promise<void>,
  signal: null as null | ((s: TargetSignal) => void),
  target: null as null | (TabTarget & { handleDialog: ReturnType<typeof vi.fn> }),
  listeners: new Set<(method: string, params: unknown) => void>(),
  /** The page URL the attached target reports. */
  url: 'https://shop.test/',
  /** Every CDP command a tool sent, and an optional hook run before it is answered. */
  sent: [] as string[],
  onSend: null as null | ((method: string) => Promise<void> | void),
  /** The page side of run_script (the script runner is faked; its dataset handling is real). */
  runScript: null as null | (() => Promise<import('../../lib/cdp/script').ScriptRun>),
  /** WebMCP tools the current document offers; null: WebMCP unavailable. */
  pageTools: null as null | import('../../lib/webmcp/bridge').ListedPageTool[],
  /** Sends a model request (to the Gateway by default) through the latest conversation's transport; conversations closed so far. */
  request: (_url?: string): Promise<Response> => Promise.reject(new Error('no conversation yet')),
  closed: 0,
  /** When set, steer() waits for it and then refuses, as the engine does for a steer that lands as its turn ends. */
  steerRefusal: null as null | Promise<void>,
  /** Route, key, provider label and image input of every conversation created. */
  configs: [] as Pick<import('../../lib/engine/types').CreateConversationConfig, 'route' | 'apiKey' | 'providerLabel' | 'imageInput'>[],
  /** When set, the engine saves checkpoints and this produces their bytes. */
  checkpoint: null as null | (() => Promise<Uint8Array>),
  /** The latest conversation's compaction hook, and the steers marked as the extension's own notes. */
  beforeStep: (_info: { contextTokens: number }): string | undefined => undefined,
  hostSteers: [] as string[],
  /** What the real engine does synchronously inside startTurn: asks the hook before the first request. */
  duringStart: null as null | (() => void),
  /** What `/compact` does in the engine. */
  compact: null as null | (() => ReturnType<NonNullable<import('../../lib/engine/types').EngineConversation['compact']>>),
  /** The latest run's ref registry, as its tools get it. */
  refs: null as null | import('../../lib/cdp/snapshot').RefRegistry,
}));

vi.mock('../../lib/cdp/recorder', async (orig) => ({
  ...(await orig<typeof import('../../lib/cdp/recorder')>()),
  startRecorder: async () => ({ stop: async () => {} }),
}));
vi.mock('../../lib/cdp/script', async (orig) => ({
  ...(await orig<typeof import('../../lib/cdp/script')>()),
  runScript: () => h.runScript!(),
}));
// A small page limit so a test can reach it (spec §9.5.5 "stop at configured page/record limits").
vi.mock('../../lib/shared/limits', async (orig) => {
  const real = await orig<typeof import('../../lib/shared/limits')>();
  return { ...real, LIMITS: { ...real.LIMITS, datasetBatchesMax: 3 } };
});

vi.mock('../../lib/cdp/driver', async (orig) => ({
  ...(await orig<typeof import('../../lib/cdp/driver')>()),
  attachTabTarget: async (tabId: number, onSignal: (s: TargetSignal) => void, dispatchOpen?: () => boolean) => {
    await h.attach;
    h.signal = onSignal;
    const t = {
      tabId,
      attached: true,
      documentEpoch: 1,
      mainFrameId: 'MAIN',
      url: h.url,
      dispatchOpen,
      send: async (method: string, params?: { expression?: string }) => {
        h.sent.push(method);
        await h.onSend?.(method);
        // An ordinary page for the leave-page check: a main-world window handle with no beforeunload listener.
        if (method === 'Runtime.evaluate' && params?.expression === 'window') return { result: { objectId: 'window-1' } };
        return method === 'DOMDebugger.getEventListeners' ? { listeners: [] } : {};
      },
      on: (l: CdpListener) => (h.listeners.add(l), () => void h.listeners.delete(l)),
      detach: async () => void (t.attached = false),
      handleDialog: vi.fn(async () => {}),
      expectNavigation: () => {},
      inFront: async () => false,
      userTouched: true, // as the driver says when it can't tell
      userActed: () => void (t.userTouched = true),
      consoleEntries: () => [],
    };
    h.target = t as unknown as typeof h.target;
    return t;
  },
}));

vi.mock('../../lib/engine/ai-sdk', () => ({
  aiSdkEngine: {
    id: 'ai-sdk',
    version: 'test',
    capabilities: {
      get checkpoint() {
        return h.checkpoint !== null;
      },
      steer: true,
      imageToolResults: false,
    },
    createConversation: async (o: import('../../lib/engine/types').CreateConversationConfig) => {
      h.configs.push({ route: o.route, apiKey: o.apiKey, providerLabel: o.providerLabel, imageInput: o.imageInput });
      h.instructions.push(o.instructions);
      h.tools = o.tools;
      h.beforeStep = o.beforeStep!;
      // A model request of this conversation: a POST through the transport it was given.
      h.request = (url = 'https://ai-gateway.vercel.sh/v4/ai/language-model') =>
        o.fetch(url, { method: 'POST', headers: { authorization: `Bearer ${o.apiKey}` }, body: '{}' });
      return {
        close: async () => void h.closed++,
        checkpoint: () => h.checkpoint!(),
        compact: () => h.compact?.() ?? Promise.resolve({ summarized: true, replaced: 2 }),
        startTurn: (input: string) => {
          h.inputs.push(input);
          let end!: (r: EngineTurnResult) => void;
          let fail!: (e: unknown) => void;
          const result = new Promise<EngineTurnResult>((r, j) => ((end = r), (fail = j)));
          h.end = end;
          h.fail = fail;
          h.duringStart?.();
          // A steer is queued; the engine reports steering_applied when it delivers it, which a test does with h.emit().
          const queue: import('../../lib/engine/types').EngineEvent[] = [];
          let wake = () => {};
          h.emit = (e) => {
            queue.push(e);
            wake();
          };
          let ended = false;
          // Either way the turn is over: a rejected result ends the event stream instead of leaving it open.
          void result.then(() => ((ended = true), wake()), () => ((ended = true), wake()));
          const events = (async function* () {
            for (;;) {
              while (queue.length) yield queue.shift()!;
              if (ended) return;
              await new Promise<void>((r) => (wake = r));
            }
          })();
          const steer = async (t: string, opts?: { host?: boolean }) => {
            h.steers.push(t);
            if (opts?.host) h.hostSteers.push(t);
            if (h.steerRefusal) {
              await h.steerRefusal;
              throw new Error('The turn has ended.');
            }
          };
          return { events, result, steer, cancel: () => end({ stopReason: 'cancelled' }) };
        },
      };
    },
  },
}));

vi.mock('../../lib/credentials/vault', () => ({
  // A distinct key per provider, so a test can tell which one a request carried.
  keyVault: (p: string) => ({
    getKey: async () => (p === 'gateway' ? 'vck_test' : `key-${p}`),
    state: async () => 'set',
    remembered: async () => false,
    passkey: async () => null,
    info: async () => ({ state: 'set', remembered: false, passkey: null }),
  }),
}));
vi.mock('../../lib/webmcp/bridge', async (orig) => ({
  ...(await orig<typeof import('../../lib/webmcp/bridge')>()),
  detectWebMcp: async () => (h.pageTools ? { available: true, apiShape: 'document.modelContext' } : { available: false }),
  listPageTools: async () => ({ tools: h.pageTools ?? [], toolSetHash: h.pageTools ? `set-${h.pageTools.length}` : undefined }),
}));
vi.mock('../../lib/cdp/snapshot', async (orig) => ({
  ...(await orig<typeof import('../../lib/cdp/snapshot')>()),
  inspectPage: async (_t: unknown, refs: import('../../lib/cdp/snapshot').RefRegistry) => ((h.refs = refs), { text: '- heading "Shop"' }),
}));

const MODEL = 'openai/gpt-6.1-sol';
const URL0 = 'https://shop.test/';

beforeEach(() => {
  h.inputs = [];
  h.steers = [];
  h.hostSteers = [];
  h.duringStart = null;
  h.instructions = [];
  h.attach = null;
  h.signal = null;
  h.target = null;
  h.listeners.clear();
  h.sent = [];
  h.onSend = null;
  h.runScript = null;
  h.pageTools = null;
  h.closed = 0;
  h.steerRefusal = null;
  h.configs = [];
  h.checkpoint = null;
  h.url = URL0;
  // Startup reconciliation lists debugger targets; nothing stale here.
  vi.spyOn(fakeBrowser.debugger, 'getTargets').mockImplementation((async () => []) as never);
  // The Gateway behind h.request(): an empty answer, no network.
  vi.spyOn(globalThis, 'fetch').mockImplementation((async () => new Response('{}')) as never);
});

/** The session's stored checkpoints, read straight from IndexedDB (the store has no reader for them). */
function checkpointsOf(sessionId: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('sidehands', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const req = db.transaction('checkpoints').objectStore('checkpoints').index('bySession').getAll(sessionId);
      req.onsuccess = () => (db.close(), resolve(req.result));
      req.onerror = () => (db.close(), reject(req.error));
    };
  });
}

/** A sidebar for a fresh tab, talking to a fresh controller over a fake port (messages cloned like a real port). */
async function sidebar(opts: { active?: boolean; url?: string } = {}) {
  h.url = opts.url ?? URL0; // what the attached target reports, as the real driver would
  const tab = await fakeBrowser.tabs.create({ url: h.url, active: opts.active });
  const tabId = tab.id!;
  const c = new SessionController();
  return { c, tabId, windowId: tab.windowId, ...connect(c, tabId), reopen: () => connect(c, tabId) };
}

/**
 * One sidebar view of `tabId`'s task: a panel Port to the controller, shown on `on` when that is one of its helper tabs.
 * `close()` is the view going away (port disconnect).
 */
function connect(c: SessionController, tabId: number, on?: number) {
  const events: PanelEvent[] = [];
  let deliver: (m: unknown) => void = () => {};
  let gone: () => void = () => {};
  const port = {
    name: `panel:${tabId}`,
    sender: { id: browser.runtime.id, url: browser.runtime.getURL(`/sidepanel.html?tabId=${tabId}${on ? `&on=${on}` : ''}`) },
    onMessage: { addListener: (f: (m: unknown) => void) => void (deliver = f) },
    onDisconnect: { addListener: (f: () => void) => void (gone = f) },
    postMessage: (m: PanelEvent) => void events.push(structuredClone(m)),
    disconnect: () => {},
  };
  c.onConnect(port as never);
  let n = 0;
  // Like the sidebar, commands for a run carry the generation of the snapshot it shows (spec §8.3) unless a test sets
  // one: the latest, once the debounced state push has landed.
  const FENCED = new Set(['message', 'stop', 'resume', 'close']);
  const send = async (body: Record<string, unknown>) => {
    const id = `c${++n}`;
    let generation = {};
    if (FENCED.has(body.type as string) && body.generation === undefined) {
      await new Promise((r) => setTimeout(r, 80));
      generation = { generation: state()?.session?.generation ?? 0 };
    }
    deliver({ id, ...body, ...generation });
    return vi.waitFor(() => {
      const r = events.find((e) => e.type === 'reply' && e.id === id);
      if (!r) throw new Error('no reply yet');
      return r as Extract<PanelEvent, { type: 'reply' }>;
    });
  };
  const state = (): PanelState | undefined => events.findLast((e) => e.type === 'state')?.state;
  const activity = (): ActivityEntry[] => events.flatMap((e) => (e.type === 'activity' ? e.entries : []));
  const start = async (task: string) => {
    const r = await send({ type: 'start', tabId, task, modelId: MODEL });
    expect(r).toMatchObject({ ok: true });
    return (r as { data: { sessionId: string } }).data.sessionId;
  };
  const respond = (sessionId: string, response: string) => {
    const req = state()!.session!.pendingAttention!;
    return send({ type: 'respond', sessionId, requestId: req.requestId, generation: req.fence.generation, response });
  };
  return { send, state, activity, start, respond, close: () => gone() };
}

const dialog = (message: string): TargetSignal => ({ type: 'dialog', dialogType: 'confirm', message, url: URL0, autoHandled: false });

describe('dialog cards (spec §10, A17)', () => {
  test("a dialog answered in Chrome's own UI takes its card away; the next dialog gets its own card", async () => {
    const p = await sidebar();
    const sessionId = await p.start('Tidy up the drafts');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    h.signal!(dialog('Save changes?'));
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.dialog?.message).toBe('Save changes?'));

    // The user clicks OK in the page's own dialog on the task tab.
    h.listeners.forEach((l) => l('Page.javascriptDialogClosed', { result: true, userInput: '' }));
    await vi.waitFor(() => expect(p.state()?.session).toMatchObject({ status: 'running', pendingAttention: null }));

    h.signal!(dialog('Delete all drafts?'));
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.dialog?.message).toBe('Delete all drafts?'));
    expect(await p.respond(sessionId, 'dialog_dismiss')).toMatchObject({ ok: true });
    expect(h.target!.handleDialog).toHaveBeenCalledTimes(1);
    expect(h.target!.handleDialog).toHaveBeenCalledWith(false, undefined);
    await p.send({ type: 'stop', sessionId });
  });

  test('a new dialog never joins a card still showing an older one', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Tidy up the drafts');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.signal!(dialog('Save changes?'));
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.dialog?.message).toBe('Save changes?'));
    // The close event was missed; the driver only signals again once its dialog is gone, so this one is new.
    h.signal!(dialog('Delete all drafts?'));
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.dialog?.message).toBe('Delete all drafts?'));
    await p.send({ type: 'stop', sessionId });
  });
});

// Spec §4.1, §10: the run stops dispatching while it waits for the user. The tools layer's gate is checked before an
// action starts; a pause that begins during the action's own checks must stop it too (regression: it was dispatched).
describe('a pause that begins inside a tool (spec §10)', () => {
  test('a dialog that opens while navigate checks the leave-page guard: no navigation is sent', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Open the pricing page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.onSend = async (method) => {
      if (method !== 'DOMDebugger.getEventListeners') return;
      h.signal!(dialog('Stay on this page?'));
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('needs_attention'));
    };
    const navigate = h.tools.find((t) => t.name === 'navigate')!;
    expect(await navigate.execute({ url: 'https://shop.test/pricing' }, { signal: new AbortController().signal })).toMatchObject({ status: 'cancelled' });
    expect(h.sent).toContain('DOMDebugger.getEventListeners');
    expect(h.sent).not.toContain('Page.navigate');

    // Once the user answers, the next action dispatches as usual.
    h.onSend = null;
    expect(await p.respond(sessionId, 'dialog_dismiss')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
    h.sent = [];
    await navigate.execute({ url: 'https://shop.test/pricing' }, { signal: new AbortController().signal });
    expect(h.sent).toContain('Page.navigate');
    await p.send({ type: 'stop', sessionId });
  });
});

describe('popup cards (A17)', () => {
  test('a second popup right after the first was answered still pauses with its own card', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Sign in and pay');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    // The driver's popup signal is A's own Page.windowOpen (Phase 0 P8: tabs.openerTabId names the active tab, not A).
    h.signal!({ type: 'popup', url: 'https://accounts.example/' });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention).toMatchObject({ category: 'popup', evidence: 'https://accounts.example/' }));
    expect(await p.respond(sessionId, 'completed')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));

    h.signal!({ type: 'popup', url: 'https://pay.example/' });
    await vi.waitFor(() =>
      expect(p.state()?.session).toMatchObject({ status: 'needs_attention', pendingAttention: { category: 'popup', evidence: 'https://pay.example/' } }),
    );
    await p.send({ type: 'stop', sessionId });
  });
});

// status.md A1 (review finding): "I've completed this step" means the user worked on the task tab, so the page may now
// hold their input, and its leave-page guard must be kept.
describe('a step the user did on the tab (status.md A1)', () => {
  test('makes the page it shows the user\'s', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Sign in and pay');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.signal!({ type: 'popup', url: 'https://accounts.example/' });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('popup'));
    (h.target as { userTouched: boolean }).userTouched = false; // a page only the agent had used
    expect(await p.respond(sessionId, 'completed')).toMatchObject({ ok: true });
    expect(h.target!.userTouched).toBe(true);
    await p.send({ type: 'stop', sessionId });
  });
});

describe('messages while a run is set up (spec §3.6, A47)', () => {
  test('reach the first turn instead of waiting for it to finish', async () => {
    let attached!: () => void;
    h.attach = new Promise((r) => (attached = r));
    const p = await sidebar();
    const sessionId = await p.start('Fill the contact form and submit it');
    expect(await p.send({ type: 'message', sessionId, text: "Don't submit, just fill it" })).toMatchObject({ ok: true });
    attached();
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(h.inputs[0]).toContain("Don't submit, just fill it");
    await p.send({ type: 'stop', sessionId });
  });

  test('are reported as not delivered when the setup fails', async () => {
    let fail!: (e: Error) => void;
    h.attach = new Promise((_, reject) => (fail = reject));
    const p = await sidebar();
    const sessionId = await p.start('Fill the contact form');
    await p.send({ type: 'message', sessionId, text: 'Use my work email' });
    fail(new Error('Cannot attach to this page'));
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('failed'));
    await vi.waitFor(() => expect(p.activity().some((e) => e.kind === 'status' && /not delivered/.test(e.text))).toBe(true));
    expect(h.inputs).toHaveLength(0);
  });
});

describe('a queued message that meets a recording', () => {
  test('is reported in the conversation instead of starting a turn over the recorder', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Fill the contact form');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    // A steer that lands as the turn ends is queued, and sent once the turn has settled.
    h.steerRefusal = Promise.resolve();
    expect(await p.send({ type: 'message', sessionId, text: 'Use my work email' })).toMatchObject({ ok: true });
    let saved!: () => void;
    const held = new Promise<void>((r) => (saved = r));
    h.checkpoint = () => held.then(() => new Uint8Array());
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    const recording = p.send({ type: 'record_start', tabId: p.state()!.tabId });
    await new Promise((r) => setTimeout(r, 20));
    saved();
    expect(await recording).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.activity().some((e) => e.kind === 'error' && /being recorded/.test(e.text))).toBe(true));
    expect(h.inputs).toHaveLength(1);
  });
});

// A follow-up after a finished task is not an interruption: the fresh conversation reads the journal as earlier work.
// Only an explicit Resume after Stop or an interruption is framed as a resumed task (spec §11.2).
describe('recovery framing for fresh conversations (spec §11.2)', () => {
  test('a follow-up after completion gets "earlier work"; a resume after Stop gets "resumed task"', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Find the cheapest socks');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const finish = h.tools.find((t) => t.name === 'finish')!;
    await finish.execute({ status: 'success', summary: 'The cheapest socks cost $3.', evidence: 'Price shown: $3.00' }, { signal: new AbortController().signal });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('completed'));

    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Now add two pairs to the cart', modelId: MODEL })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.instructions[1]).toContain('# Earlier work in this session');
    expect(h.instructions[1]).not.toMatch(/interrupted|# Resumed task/);

    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    expect(await p.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.instructions).toHaveLength(3));
    expect(h.instructions[2]).toContain('# Resumed task');
    expect(h.instructions[2]).toMatch(/interrupted/);
  });

  // After Stop the box is the only way on, so the line typed with Resume must reach the model once, as guidance.
  test('a line typed with Resume reaches the resumed task as the user’s addition', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Find the cheapest socks');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));

    expect(await p.send({ type: 'resume', sessionId, text: 'Only cotton ones, size 9.' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.inputs[1]).toContain('Resume the task.');
    expect(h.inputs[1]).toContain('The user added:\nOnly cotton ones, size 9.');
    // Shown once, as the user's own line: the resume itself is still one run and one conversation.
    expect(h.inputs[1]!.match(/Only cotton ones/g)).toHaveLength(1);
    await vi.waitFor(() => expect(p.activity().filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['Find the cheapest socks', 'Only cotton ones, size 9.']));
  });
});

// Spec §11.2 steps 4–6, A18 (regression): an action whose outcome is unknown and that is not safe to repeat must not be
// left to the model alone. Resume asks the user to reconcile it before the first turn.
describe('resume with unfinished actions (spec §11.2, A18)', () => {
  const rowOf = (sessionId: string, tabId: number, actionId: string, tool: string, retry: 'safe' | 'reconcile', status: 'uncertain' | 'prepared') => ({
    actionId,
    sessionId,
    runId: 'r1',
    generation: 1,
    tool,
    argsSummary: '{"ref":"e5"}',
    target: { tabId, documentEpoch: 1, url: URL0 },
    status,
    retry,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  test('a recovery card lists the unsafe ones and holds the first turn until the user answers', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Send the contact form');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const row = (actionId: string, tool: string, retry: 'safe' | 'reconcile', status: 'uncertain' | 'prepared') => rowOf(sessionId, p.tabId, actionId, tool, retry, status);
    await store.putAction(row('a1', 'click', 'reconcile', 'uncertain'));
    await store.putAction(row('a2', 'scroll', 'safe', 'prepared'));
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));

    expect(await p.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('recovery'));
    const card = p.state()!.session!.pendingAttention!;
    expect(card.evidence).toContain('click');
    expect(card.evidence).not.toContain('scroll'); // safe to repeat: the model may redo it
    expect(card.responses).toEqual(['completed', 'stop']);
    await new Promise((r) => setTimeout(r, 50));
    expect(h.inputs).toHaveLength(1); // no model turn before the answer

    expect(await p.respond(sessionId, 'completed')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.instructions.at(-1)).toContain('DO NOT REPEAT');
    await p.send({ type: 'stop', sessionId });
  });

  // Regression: the user's answer was never recorded, so every later Resume raised the same card again, saying the
  // actions were in progress when the task stopped.
  test('actions the user reconciled on a recovery card are not raised again on a later Resume', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Send the contact form');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await store.putAction(rowOf(sessionId, p.tabId, 'a1', 'click', 'reconcile', 'uncertain'));
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    expect(await p.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('recovery'));
    expect(await p.respond(sessionId, 'completed')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));

    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    expect(await p.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(3)); // straight to the turn, no card
    expect(p.state()!.session!.pendingAttention).toBeNull();
    // Still reported to the model as earlier work, no longer as an unfinished action.
    expect(h.instructions.at(-1)).toContain('click {"ref":"e5"}');
    expect(h.instructions.at(-1)).not.toContain('Unfinished actions');
    await p.send({ type: 'stop', sessionId });
  });

  test('a recovery card answered with Stop is raised again on the next Resume', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Send the contact form');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await store.putAction(rowOf(sessionId, p.tabId, 'a1', 'click', 'reconcile', 'uncertain'));
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    expect(await p.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('recovery'));
    expect(await p.respond(sessionId, 'stop')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));

    expect(await p.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('recovery'));
    expect(h.inputs).toHaveLength(1);
    await p.send({ type: 'stop', sessionId });
  });
});

// Spec §4 "Browser restarts: restore history … require explicit resume", §8.1, §13, A19, A35 (regression): sessions of
// an earlier browser lifetime (or of a closed tab) were never shown, could not be resumed or cleared, and stayed in
// IndexedDB forever.
describe('earlier sessions (spec §4, §8.1, §13, A19)', () => {
  const DAY = 24 * 60 * 60_000;
  /** A session the previous browser lifetime left behind, with one activity row and one dataset. */
  async function earlier(over: Partial<import('../../lib/shared/types').SessionRecord> = {}) {
    const sessionId = crypto.randomUUID();
    const now = Date.now();
    await store.putSession({
      sessionId,
      browserSessionId: 'an-earlier-lifetime',
      ownerTabId: 999_001, // a tab id of that lifetime; never rebound automatically (spec §8.1)
      ownerWindowId: 1,
      tabTitle: 'Old shop',
      tabUrl: 'https://old.test/',
      task: 'Collect the old prices',
      modelId: MODEL,
      engineId: 'fx',
      engineVersion: 'test',
      status: 'interrupted',
      currentRunId: 'r-old',
      generation: 3,
      desiredPanelOpen: true,
      documentEpoch: 0,
      lastCheckpointId: null,
      webmcp: { available: false },
      pageTools: [],
      grants: [],
      pendingAttention: null,
      lastActionId: null,
      result: null,
      failure: 'The extension restarted while the task was running.',
      usage: { modelRequests: 0, actions: 0, inputTokens: 0, outputTokens: 0 },
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
      ...over,
    });
    await store.appendActivity([{ id: crypto.randomUUID(), sessionId, runId: 'r-old', at: now - 900, kind: 'user', text: 'Collect the old prices' }]);
    await store.putDataset({
      datasetId: `ds-${sessionId}`, sessionId, runId: 'r-old', label: 'prices', createdAt: now, updatedAt: now,
      sources: [], fields: ['sku'], rows: [{ sku: 'A' }], truncated: false,
    });
    return sessionId;
  }

  test('are listed, open in this tab only on request, and then resume explicitly from a fresh look', async () => {
    const old = await earlier();
    const p = await sidebar();
    await vi.waitFor(() => expect(p.state()?.earlier?.some((e) => e.sessionId === old)).toBe(true));
    expect(p.state()!.earlier!.find((e) => e.sessionId === old)).toMatchObject({ task: 'Collect the old prices', status: 'interrupted', title: 'Old shop' });
    expect(p.state()!.session).toBeNull(); // never bound to this tab on its own

    expect(await p.send({ type: 'open_session', tabId: p.tabId, sessionId: old })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.sessionId).toBe(old));
    expect(p.state()!.activity.map((e) => 'text' in e && e.text)).toContain('Collect the old prices');
    expect(p.state()!.datasets.map((d) => d.label)).toEqual(['prices']);
    expect(p.state()!.earlier!.some((e) => e.sessionId === old)).toBe(false);
    expect(h.inputs).toHaveLength(0); // opening is not resuming

    expect(await p.send({ type: 'resume', sessionId: old })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(h.instructions.at(-1)).toContain('Collect the old prices');
    await p.send({ type: 'stop', sessionId: old });
  });

  // Regression: open_session kept the displaced session's conversation, and reopening that session left a run fenced to
  // its old binding: the follow-up was accepted, the session showed running, and no turn ever started (holding the
  // one-task slot until Stop).
  test('a session displaced by Open and reopened on its tab answers a follow-up in a fresh conversation', async () => {
    const old = await earlier();
    const p = await sidebar();
    const first = await p.start('Find the cheapest socks');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));

    expect(await p.send({ type: 'open_session', tabId: p.tabId, sessionId: old })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.sessionId).toBe(old));
    await vi.waitFor(() => expect(h.closed).toBe(1)); // the displaced session's conversation is released
    expect(await p.send({ type: 'open_session', tabId: p.tabId, sessionId: first })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session).toMatchObject({ sessionId: first, status: 'idle' }));

    expect(await p.send({ type: 'message', sessionId: first, text: 'Now add two pairs to the cart' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.inputs[1]).toContain('Now add two pairs to the cart');
    expect(h.instructions.at(-1)).toContain('# Earlier work in this session');
    await p.send({ type: 'stop', sessionId: first });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
  });

  // After the upgrade that removed OpenCode Console, a session on one of its models still opens and shows its history.
  test('a session on a removed OpenCode Console model opens, but Resume is refused before any request', async () => {
    const old = await earlier({ modelId: 'opencode:kimi-k3' });
    const p = await sidebar();
    expect(await p.send({ type: 'open_session', tabId: p.tabId, sessionId: old })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session).toMatchObject({ sessionId: old, modelId: 'opencode:kimi-k3' }));
    expect(p.state()!.activity.map((e) => 'text' in e && e.text)).toContain('Collect the old prices');
    expect(await p.send({ type: 'resume', sessionId: old })).toMatchObject({ ok: false, error: 'Choose a valid model ID (provider/model).' });
    expect(h.configs).toEqual([]);
    expect(h.inputs).toHaveLength(0);
  });

  test('delete removes one earlier session with its history and datasets', async () => {
    const old = await earlier();
    const p = await sidebar();
    await vi.waitFor(() => expect(p.state()?.earlier?.some((e) => e.sessionId === old)).toBe(true));
    expect(await p.send({ type: 'delete_session', sessionId: old })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.earlier?.some((e) => e.sessionId === old)).toBe(false));
    expect(await store.getSession(old)).toBeUndefined();
    expect(await store.activity(old, 10)).toEqual([]);
    expect(await store.getDataset(`ds-${old}`)).toBeUndefined();
  });

  test('history older than the retention period is pruned at startup', async () => {
    const stale = await earlier({ updatedAt: Date.now() - 31 * DAY });
    const recent = await earlier();
    const p = await sidebar();
    await p.c.ready;
    expect(await store.getSession(stale)).toBeUndefined();
    expect(await store.getDataset(`ds-${stale}`)).toBeUndefined();
    expect(await store.getSession(recent)).toBeDefined();
  });

  test('clear all history removes every session that is not running, in every lifetime, and the settings', async () => {
    const old = await earlier();
    const p = await sidebar();
    const sessionId = await p.start('Keep this one running');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await browser.storage.local.set({ prefs: { infobarNoticeSeen: true, lastModelId: MODEL } });

    expect(await p.send({ type: 'clear_history', tabId: p.tabId, all: true })).toMatchObject({ ok: true });
    expect(await store.getSession(old)).toBeUndefined();
    expect(await store.getDataset(`ds-${old}`)).toBeUndefined();
    expect((await store.allSessions()).map((s) => s.sessionId)).toEqual([sessionId]); // the running task is kept
    expect((await browser.storage.local.get('prefs')).prefs).toMatchObject({ infobarNoticeSeen: false, lastModelId: null });
    await p.send({ type: 'stop', sessionId });
  });
});

// Spec §9.5.5, A34, A35: datasets are exported accurately, deleted for good, bounded by a page limit, and reported as
// partial when the job that filled them was interrupted.
describe('datasets (spec §9.5.5, A34, A35)', () => {
  const signal = () => new AbortController().signal;
  const extracted = (records: Record<string, unknown>[]) => async () => ({
    outcome: { status: 'success' as const, summary: `Extracted ${records.length} records.` },
    records,
    truncated: false,
    frameId: 'MAIN',
    url: URL0,
    codeHash: 'h',
    durationMs: 1,
    observed: { navigated: false, network: false, dialog: false },
  });
  const extract = (page: number) => ({ mode: 'extract', purpose: 'Collect SKUs', code: '() => []', args: { page }, dataset: { label: 'skus', dedupeKey: 'sku' } });
  const runScriptTool = () => h.tools.find((t) => t.name === 'run_script')!;

  test('a CSV export never drops columns: a dataset wider than CSV allows is refused, JSON keeps every field (regression)', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Collect the wide table');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const row = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`c${i}`, i]));
    const now = Date.now();
    await store.putDataset({ datasetId: 'wide', sessionId, runId: 'r', label: 'wide', createdAt: now, updatedAt: now, sources: [], fields: Object.keys(row).slice(0, 500), rows: [row], truncated: false });
    expect(await p.send({ type: 'dataset_export', datasetId: 'wide', format: 'csv' })).toMatchObject({ ok: false, error: expect.stringMatching(/JSON/) });
    const json = await p.send({ type: 'dataset_export', datasetId: 'wide', format: 'json' });
    expect((json as { data: { text: string } }).data.text).toContain('"c599": 599');
    await p.send({ type: 'stop', sessionId });
  });

  test('deleting a dataset while a batch is being added does not bring it back (regression)', async () => {
    h.runScript = extracted([{ sku: 'A' }]);
    const p = await sidebar();
    const sessionId = await p.start('Collect SKUs');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const first = await runScriptTool().execute(extract(1), { signal: signal() });
    const id = (first as { data: { datasetId: string } }).data.datasetId;
    expect(await store.getDataset(id)).toBeDefined();

    // The next batch is held inside its read-modify-write of the dataset while the user deletes it.
    const real = store.getDataset.bind(store);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const inside = new Promise<void>((r) => (reached = r));
    let armed = true;
    const spy = vi.spyOn(store, 'getDataset').mockImplementation(async (x) => {
      const d = await real(x);
      if (armed && x === id) {
        armed = false;
        reached();
        await held;
      }
      return d;
    });
    try {
      const second = runScriptTool().execute(extract(2), { signal: signal() });
      await inside;
      const del = p.send({ type: 'dataset_delete', datasetId: id });
      await new Promise((r) => setTimeout(r, 20));
      release();
      await second;
      expect(await del).toMatchObject({ ok: true });
    } finally {
      spy.mockRestore();
    }
    expect(await store.getDataset(id)).toBeUndefined();
    await p.send({ type: 'stop', sessionId });
  });

  test('clearing history while a settled turn still marks its dataset complete does not bring it back (regression)', async () => {
    h.runScript = extracted([{ sku: 'A' }]);
    const p = await sidebar();
    await p.start('Collect SKUs');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const first = await runScriptTool().execute(extract(1), { signal: signal() });
    const id = (first as { data: { datasetId: string } }).data.datasetId;

    // The settled turn's "mark complete" is held inside its read-modify-write of the dataset while history is cleared.
    const real = store.getDataset.bind(store);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const inside = new Promise<void>((r) => (reached = r));
    let armed = true;
    const spy = vi.spyOn(store, 'getDataset').mockImplementation(async (x) => {
      const d = await real(x);
      if (armed && x === id) {
        armed = false;
        reached();
        await held;
      }
      return d;
    });
    try {
      h.end({ stopReason: 'end_turn' });
      await inside;
      const clear = p.send({ type: 'clear_history', tabId: p.tabId });
      await new Promise((r) => setTimeout(r, 20));
      release();
      expect(await clear).toMatchObject({ ok: true });
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      spy.mockRestore();
    }
    expect(await store.getDataset(id)).toBeUndefined();
  });

  test('clearing history while a settled turn is still saving its checkpoint leaves no checkpoint behind (regression)', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const inside = new Promise<void>((r) => (reached = r));
    h.checkpoint = async () => {
      reached();
      await held;
      return new Uint8Array([1, 2, 3]);
    };
    const p = await sidebar();
    const sessionId = await p.start('Look around');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.end({ stopReason: 'end_turn' });
    await inside;
    const clear = p.send({ type: 'clear_history', tabId: p.tabId });
    await new Promise((r) => setTimeout(r, 20));
    release();
    expect(await clear).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await checkpointsOf(sessionId)).toEqual([]));
  });

  test('clearing history while a finished task still marks its dataset complete keeps no activity (regression)', async () => {
    h.runScript = extracted([{ sku: 'A' }]);
    const p = await sidebar();
    const sessionId = await p.start('Collect SKUs');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await runScriptTool().execute(extract(1), { signal: signal() });
    const finish = h.tools.find((t) => t.name === 'finish')!;
    await finish.execute({ status: 'success', summary: 'Found SKU A on the page.', evidence: 'Row A' }, { signal: signal() });

    // The finished turn is held while marking its dataset complete; history is cleared meanwhile.
    const real = store.getDataset.bind(store);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const inside = new Promise<void>((r) => (reached = r));
    const spy = vi.spyOn(store, 'getDataset').mockImplementation(async (x) => {
      reached();
      await held;
      return real(x);
    });
    try {
      h.end({ stopReason: 'end_turn' });
      await inside;
      const clear = p.send({ type: 'clear_history', tabId: p.tabId });
      await new Promise((r) => setTimeout(r, 20));
      release();
      expect(await clear).toMatchObject({ ok: true });
      await new Promise((r) => setTimeout(r, 2 * LIMITS.activityFlushMs)); // past the coalesced activity write
    } finally {
      spy.mockRestore();
    }
    expect(await store.activity(sessionId, 100)).toEqual([]);
  });

  test('a follow-up sent while a finished task is still closing its dataset starts a fresh turn instead of stranding the session (regression)', async () => {
    h.runScript = extracted([{ sku: 'A' }]);
    const p = await sidebar();
    const sessionId = await p.start('Collect SKUs');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await runScriptTool().execute(extract(1), { signal: signal() });
    const finish = h.tools.find((t) => t.name === 'finish')!;
    await finish.execute({ status: 'success', summary: 'Found SKU A on the page.', evidence: 'Row A' }, { signal: signal() });

    // The finished turn is held inside closeDatasets while the follow-up arrives.
    const real = store.getDataset.bind(store);
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (reached = r));
    let armed = true;
    const spy = vi.spyOn(store, 'getDataset').mockImplementation(async (x) => {
      if (armed) {
        armed = false;
        reached();
        await held;
      }
      return real(x);
    });
    try {
      h.end({ stopReason: 'end_turn' });
      await inside;
      const msg = p.send({ type: 'message', sessionId, text: 'Also collect page 2' });
      await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
      expect(await msg).toMatchObject({ ok: true });
      release();
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
      // The single-task slot is still stoppable: a live run owns the session, not a stranded running status.
      const cur = p.state()!.session!;
      expect(await p.send({ type: 'stop', sessionId, generation: cur.generation })).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    } finally {
      spy.mockRestore();
    }
  });

  test('/compact can run more than once in the same idle run (regression)', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Look around');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    const generation = p.state()!.session!.generation;
    expect(await p.send({ type: 'compact', sessionId, generation })).toMatchObject({ ok: true });
    expect(await p.send({ type: 'compact', sessionId, generation })).toMatchObject({ ok: true });
  });

  test('a dataset stops taking batches at the page limit and says so', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Collect SKUs from every page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const outs = [];
    for (let i = 1; i <= 4; i++) {
      h.runScript = extracted([{ sku: `S${i}` }]);
      outs.push(await runScriptTool().execute(extract(i), { signal: signal() }));
    }
    expect(outs[2]).toMatchObject({ data: { dataset: { added: 1, rowCount: 3 } } });
    expect(outs[3]).toMatchObject({ data: { dataset: { added: 0, rowCount: 3, truncated: true } } });
    expect((outs[3] as { summary: string }).summary).toMatch(/limit/);
    await vi.waitFor(() => expect(p.state()?.datasets).toMatchObject([{ label: 'skus', rowCount: 3, batches: 3, truncated: true }]));
    await p.send({ type: 'stop', sessionId });
  });

  test('a scraping job ended by Stop leaves its dataset marked partial; a turn that ends normally does not', async () => {
    h.runScript = extracted([{ sku: 'A' }, { sku: 'B' }]);
    const p = await sidebar();
    const sessionId = await p.start('Collect SKUs');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await runScriptTool().execute(extract(1), { signal: signal() });
    h.end({ stopReason: 'end_turn' }); // the turn ends normally: the job is complete
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    await vi.waitFor(() => expect(p.state()?.datasets).toMatchObject([{ label: 'skus', incomplete: false }]));

    expect(await p.send({ type: 'message', sessionId, text: 'Also collect page 2' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    h.runScript = extracted([{ sku: 'C' }]);
    await runScriptTool().execute(extract(2), { signal: signal() });
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    await vi.waitFor(() => expect(p.state()?.datasets).toMatchObject([{ label: 'skus', rowCount: 3, incomplete: true }]));
  });
});

// Spec §3.4, §4.1, A04, A05, A09: the sidebar closing while the task tab is in front, during a model request (the fake
// turn never ends on its own) and with a tool call still to come. The lifecycle classifier and gate run for real.
describe('closing the sidebar during a run (spec §4.1, A04 A05 A09)', () => {
  const past = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const statusIn = async (sessionId: string) => (await store.getSession(sessionId))?.status;

  test('an explicit close stops the run; late model output dispatches nothing; reopening shows it stopped', async () => {
    const p = await sidebar({ active: true });
    const sessionId = await p.start('Open the pricing page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const navigate = h.tools.find((t) => t.name === 'navigate')!;

    p.c.onPanelClosed({ tabId: p.tabId, windowId: p.windowId }); // chrome.sidePanel.onClosed, then the view's port goes
    p.close();
    await past(DISCONNECT_SKEW_MS + 200);
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('stopped'));

    h.sent = [];
    expect(await navigate.execute({ url: 'https://shop.test/pricing' }, { signal: new AbortController().signal })).toMatchObject({ status: 'cancelled' });
    expect(h.sent).toEqual([]);

    const again = p.reopen();
    await vi.waitFor(() => expect(again.state()?.session).toMatchObject({ sessionId, status: 'stopped', desiredPanelOpen: true }));
    expect(again.state()!.activity.some((e) => e.kind === 'status' && e.text === 'Stopped: you closed the sidebar.')).toBe(true);
  });

  test('a close that cannot be classified pauses with sidebar_closed; nothing dispatches; Resume on reopen continues', async () => {
    const p = await sidebar({ active: true });
    const sessionId = await p.start('Open the pricing page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const navigate = h.tools.find((t) => t.name === 'navigate')!;

    p.close(); // no onClosed, no tab switch: unclassified, the decided fallback pauses (spec §4.1)
    await past(DISCONNECT_SKEW_MS + 200);
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('needs_attention'));
    expect((await store.getSession(sessionId))?.pendingAttention?.category).toBe('sidebar_closed');

    h.sent = [];
    const pending = navigate.execute({ url: 'https://shop.test/pricing' }, { signal: new AbortController().signal });
    await past(100);
    expect(h.sent).toEqual([]); // held at the gate while paused

    const again = p.reopen();
    await vi.waitFor(() => expect(again.state()?.session?.pendingAttention?.category).toBe('sidebar_closed'));
    expect(await again.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(again.state()?.session?.status).toBe('running'));
    await pending;
    expect(h.sent).toContain('Page.navigate');
    await again.send({ type: 'stop', sessionId });
  });

  // Security review: the sidebar reopens only on the task tab, so the user had the page in front of them.
  test('Resume after the sidebar was reopened makes the page the user\'s (status.md A1)', async () => {
    const p = await sidebar({ active: true });
    const sessionId = await p.start('Open the pricing page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    p.close();
    await past(DISCONNECT_SKEW_MS + 200);
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('needs_attention'));
    (h.target as { userTouched: boolean }).userTouched = false; // a page only the agent had used
    const again = p.reopen();
    await vi.waitFor(() => expect(again.state()?.session?.pendingAttention?.category).toBe('sidebar_closed'));
    expect(await again.send({ type: 'resume', sessionId })).toMatchObject({ ok: true });
    expect(h.target!.userTouched).toBe(true);
    await again.send({ type: 'stop', sessionId });
  });

  test('a close reported with no view connected (no port disconnect follows) still stops the run (regression)', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Open the pricing page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    p.close(); // the view went away while A was in the background: hidden, the run goes on
    await past(DISCONNECT_SKEW_MS + 200);
    expect(await statusIn(sessionId)).toBe('running');

    // The user returns to A, opens the panel, and closes it before its page connects.
    await fakeBrowser.tabs.update(p.tabId, { active: true });
    p.c.onTabActivated(p.tabId, p.windowId);
    p.c.onPanelClosed({ tabId: p.tabId, windowId: p.windowId });
    await past(DISCONNECT_SKEW_MS + 200);
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('stopped'));
  });
});

// Spec §12.3 (regression): the session follows a replaced tab (prerender, instant pages); so must its tab-specific panel
// configuration, or the new tab id has none and the global panel is disabled.
test('a replaced task tab keeps a tab-specific panel under its new id', async () => {
  const setOptions = vi.spyOn(fakeBrowser.sidePanel, 'setOptions').mockImplementation((async () => {}) as never);
  try {
    const p = await sidebar();
    const sessionId = await p.start('Fill the form');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const added = (await fakeBrowser.tabs.create({ url: URL0 })).id!;
    p.c.onTabReplaced(added, p.tabId);
    await vi.waitFor(() => expect(setOptions).toHaveBeenCalledWith({ tabId: added, path: `sidepanel.html?tabId=${added}`, enabled: true }));
    await vi.waitFor(async () => expect((await store.getSession(sessionId))?.ownerTabId).toBe(added));
  } finally {
    setOptions.mockRestore();
  }
});

// Spec §4 "Debugger detaches unexpectedly" / infobar Cancel, §14, A20, A49: the controller's side of a detach.
describe('debugger detach (spec §4, A20, A49)', () => {
  const statusIn = async (sessionId: string) => (await store.getSession(sessionId))?.status;
  /** A detach mid-run, as the real driver reports it: the target is no longer attached. */
  async function detachMidRun(reason: string, closeTab = false) {
    const p = await sidebar();
    const sessionId = await p.start('Open the pricing page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const navigate = h.tools.find((t) => t.name === 'navigate')!;
    if (closeTab) {
      // chrome.tabs.get rejects for a closed tab (the fake's own tabs.remove can't run outside its default window).
      const get = fakeBrowser.tabs.get.bind(fakeBrowser.tabs);
      vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation(((id: number) => (id === p.tabId ? Promise.reject(new Error(`No tab with id: ${id}.`)) : get(id))) as never);
    }
    (h.target as { attached: boolean }).attached = false;
    h.signal!({ type: 'detached', reason });
    h.sent = [];
    return { p, sessionId, navigate };
  }
  const later = (navigate: { execute: (i: unknown, o: { signal: AbortSignal }) => Promise<unknown> }) =>
    navigate.execute({ url: 'https://shop.test/pricing' }, { signal: new AbortController().signal });

  test("cancelling the browser's debugging bar stops the run, and nothing more is dispatched", async () => {
    const { p, sessionId, navigate } = await detachMidRun('canceled_by_user');
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('stopped'));
    expect(await later(navigate)).toMatchObject({ status: 'cancelled' });
    expect(h.sent).toEqual([]);
    await vi.waitFor(() => expect(p.activity().some((e) => e.kind === 'status' && e.text === "Stopped: you cancelled the browser's debugging bar.")).toBe(true));
  });

  test('a lost connection with the tab still open interrupts the run with a next step', async () => {
    const { p, sessionId, navigate } = await detachMidRun('target_closed');
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('interrupted'));
    expect(await later(navigate)).toMatchObject({ status: 'cancelled' });
    expect(h.sent).toEqual([]);
    await vi.waitFor(() =>
      expect(p.activity().find((e) => e.kind === 'error')).toMatchObject({ text: 'The agent lost its connection to the tab.', action: 'Resume to continue from a fresh look at the page.' }),
    );
  });

  test('a detach because the task tab closed stops the run', async () => {
    const { sessionId, navigate } = await detachMidRun('target_closed', true);
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('stopped'));
    expect(await later(navigate)).toMatchObject({ status: 'cancelled' });
    expect(h.sent).toEqual([]);
    vi.mocked(fakeBrowser.tabs.get).mockRestore();
  });

  test('a failed attach is explained in user terms; the browser error stays in the diagnostics (regression)', async () => {
    let fail!: (e: Error) => void;
    h.attach = new Promise((_, reject) => (fail = reject));
    const p = await sidebar();
    const sessionId = await p.start('Read this page');
    fail(new Error('Cannot access a chrome:// URL'));
    await vi.waitFor(async () => expect(await statusIn(sessionId)).toBe('failed'));
    await vi.waitFor(() => expect(p.activity().some((e) => e.kind === 'error')).toBe(true));
    const err = p.activity().find((e) => e.kind === 'error') as { text: string; action?: string };
    expect(err.text).not.toMatch(/chrome:\/\//);
    expect(err.text).toMatch(/can.t be controlled/);
    expect(JSON.stringify(diagSnapshot())).toContain('Cannot access a chrome:// URL');
  });
});

// Spec §4 "User manually navigates A during execution → pause, re-observe, and reconcile with the task".
test('a navigation the user makes on A pauses the run; continuing steers the agent to look again', async () => {
  const p = await sidebar();
  const sessionId = await p.start('Fill the form');
  await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
  h.signal!({ type: 'navigated', url: 'https://shop.test/account', epoch: 2, sameDocument: false, userInitiated: true });
  await vi.waitFor(() => expect(p.state()?.session).toMatchObject({ status: 'needs_attention', pendingAttention: { category: 'user_navigation' } }));
  expect(h.steers).toEqual([]);
  expect(await p.respond(sessionId, 'completed')).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
  await vi.waitFor(() => expect(h.steers).toEqual([expect.stringMatching(/^Host note: the user navigated the tab themselves/)]));
  // The host's note is not shown as something the user wrote.
  expect(p.activity().some((e) => e.kind === 'user' && e.text.startsWith('Host note'))).toBe(false);
  await p.send({ type: 'stop', sessionId });
});

// Spec §3.6, §7.4: a steer is shown when the turn accepts it and counts as delivered only once the engine moves it into
// the conversation (steering_applied). One the engine never delivered is not lost: it becomes the follow-up when the turn
// ends on its own, and is reported as not delivered when the run is stopped.
describe('steering delivery (spec §3.6, A47)', () => {
  const STEER = 'Also note the currency';
  const notDelivered = (p: { activity: () => ActivityEntry[] }) => p.activity().some((e) => e.kind === 'status' && /not delivered/.test(e.text));
  const userRows = (p: { activity: () => ActivityEntry[] }) => p.activity().filter((e) => e.kind === 'user' && e.text === STEER);

  test('a steer the engine has not delivered is shown once and reported as not delivered on Stop', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Collect the prices');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(await p.send({ type: 'message', sessionId, text: STEER })).toMatchObject({ ok: true });
    expect(h.steers).toEqual([STEER]);
    await h.request(); // a model request alone does not deliver it (regression: it used to count as delivery)
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    await vi.waitFor(() => expect(notDelivered(p)).toBe(true));
    expect(userRows(p)).toMatchObject([{ steering: true }]);
  });

  test('a steer the engine delivered counts as delivered: Stop reports nothing lost', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Collect the prices');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(await p.send({ type: 'message', sessionId, text: STEER })).toMatchObject({ ok: true });
    h.emit({ type: 'steering_applied', text: STEER });
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    expect(notDelivered(p)).toBe(false);
  });

  test('a steer the turn ended without delivering reaches the model as a follow-up turn, shown once', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Collect the prices');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(await p.send({ type: 'message', sessionId, text: STEER })).toMatchObject({ ok: true });
    h.end({ stopReason: 'end_turn' }); // the turn ends without steering_applied: the model never got it
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.inputs[1]).toContain(STEER);
    await vi.waitFor(() => expect(userRows(p)).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(userRows(p)).toHaveLength(1); // the follow-up is not shown as a second message
    await p.send({ type: 'stop', sessionId });
  });

  test('a steer refused because the turn ended meanwhile is delivered once, as the follow-up', async () => {
    let refuse!: () => void;
    h.steerRefusal = new Promise<void>((r) => (refuse = r));
    const p = await sidebar();
    const sessionId = await p.start('Collect the prices');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const sent = p.send({ type: 'message', sessionId, text: STEER });
    await vi.waitFor(() => expect(h.steers).toEqual([STEER]));
    h.end({ stopReason: 'end_turn' }); // the turn ends while the steer is pending: its end takes the text along
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.inputs[1]).toContain(STEER);
    refuse(); // then the engine refuses the steer
    expect(await sent).toMatchObject({ ok: true });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    await new Promise((r) => setTimeout(r, 150));
    expect(h.inputs).toHaveLength(2); // not sent again
    expect(userRows(p)).toHaveLength(1);
  });

  test('a delivered steer is not sent again when the turn ends', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Collect the prices');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(await p.send({ type: 'message', sessionId, text: STEER })).toMatchObject({ ok: true });
    h.emit({ type: 'steering_applied', text: STEER });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    await new Promise((r) => setTimeout(r, 100));
    expect(h.inputs).toHaveLength(1);
  });
});

// Spec §6.1, §8.3 (regression): Stop, Resume, Close, and messages carry the generation the sidebar rendered, so a
// command from a view that lags behind never applies to a newer run of the session.
test('a Stop from a view still showing an earlier run is refused; the current run goes on', async () => {
  const p = await sidebar();
  const sessionId = await p.start('Collect the prices');
  await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
  const seen = p.state()!.session!.generation; // what a lagging view still shows
  await p.send({ type: 'stop', sessionId, generation: seen });
  await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
  expect(await p.send({ type: 'resume', sessionId, generation: p.state()!.session!.generation })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
  await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));

  expect(await p.send({ type: 'stop', sessionId, generation: seen })).toMatchObject({ ok: false, error: 'The task changed; check its status.' });
  expect(await p.send({ type: 'message', sessionId, text: 'stale steer', generation: seen })).toMatchObject({ ok: false, error: 'The task changed; check its status.' });
  await new Promise((r) => setTimeout(r, 100));
  expect(p.state()?.session?.status).toBe('running');
  expect(h.steers).toEqual([]);
  await p.send({ type: 'stop', sessionId, generation: p.state()!.session!.generation });
  await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
});

// Spec §10.1, A46: task grants and what ends them, through the controller.
describe('task grants (spec §10.1, A46)', () => {
  const signal = () => new AbortController().signal;
  const script = { mode: 'action', purpose: 'Expand every section', code: '() => 1', effects: ['ui_state'] };
  async function granted() {
    h.runScript = async () => ({
      outcome: { status: 'success', summary: 'The script ran.' },
      truncated: false,
      frameId: 'MAIN',
      url: URL0,
      codeHash: 'h',
      durationMs: 1,
      observed: { navigated: false, network: false, dialog: false },
    });
    const p = await sidebar();
    const sessionId = await p.start('Expand the sections');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const rs = h.tools.find((t) => t.name === 'run_script')!;
    const first = rs.execute(script, { signal: signal() });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('approval'));
    await p.respond(sessionId, 'allow_task');
    expect(await first).toMatchObject({ status: 'success' });
    await vi.waitFor(() => expect(p.state()?.session?.grants).toHaveLength(1));
    return { p, sessionId, rs };
  }

  test('a limit trigger keeps the run and its task approval: the same script runs without a new card (auto-compact §1)', async () => {
    const { p, sessionId, rs } = await granted();
    await h.tools.find((t) => t.name === 'update_progress')!.execute({ done: 1, note: 'one done' }, { signal: signal() });
    for (let i = 0; i < LIMITS.modelRequestsPerRun * 0.8; i++) await h.request();
    expect(h.beforeStep({ contextTokens: 0 })).toBeDefined();
    expect(await rs.execute(script, { signal: signal() })).toMatchObject({ status: 'success' });
    expect(p.state()?.session).toMatchObject({ status: 'running', pendingAttention: null });
    expect(p.state()?.session?.grants).toHaveLength(1);
    await p.send({ type: 'stop', sessionId });
  });

  test('a top-level origin change ends the grant; the next script asks again (A46)', async () => {
    const { p, sessionId, rs } = await granted();
    h.signal!({ type: 'navigated', url: 'https://other.test/', epoch: 2, sameDocument: false, userInitiated: false });
    await vi.waitFor(() => expect(p.state()?.session?.grants).toEqual([]));
    const again = rs.execute(script, { signal: signal() });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('approval'));
    await p.respond(sessionId, 'reject');
    expect(await again).toMatchObject({ status: 'rejected' });
    await p.send({ type: 'stop', sessionId });
  });

  test('revoking from the sidebar makes the next script ask again', async () => {
    const { p, sessionId, rs } = await granted();
    const grantId = p.state()!.session!.grants[0]!.grantId;
    expect(await p.send({ type: 'revoke_grant', sessionId, grantId })).toMatchObject({ ok: true });
    const again = rs.execute(script, { signal: signal() });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('approval'));
    await p.send({ type: 'stop', sessionId });
    expect(await again).toMatchObject({ status: 'cancelled' });
  });

  test('grants end with the turn: a follow-up instruction asks again (regression)', async () => {
    const { p, sessionId } = await granted();
    h.end({ stopReason: 'end_turn' }); // the agent ends its turn and waits for the user
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    expect(p.state()!.session!.grants).toEqual([]);
    expect(await p.send({ type: 'message', sessionId, text: 'Now collapse them again' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    const again = h.tools.find((t) => t.name === 'run_script')!.execute(script, { signal: signal() });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('approval'));
    await p.send({ type: 'stop', sessionId });
    await again;
  });
});

// Spec §4 "rediscover tools on the new document", §9.6.3, §14 "This page offers N tools" (regression): after a document
// change the registry was emptied and stayed empty until the agent happened to list tools.
test("a new document's page tools are rediscovered without the agent asking", async () => {
  const tool = (name: string, epoch: number) => ({
    name, description: `${name} tool`, inputSchema: { type: 'object' }, origin: 'https://shop.test', frameId: 'MAIN', documentEpoch: epoch, definitionHash: `h-${name}`,
  });
  h.pageTools = [tool('search_products', 1)];
  const p = await sidebar();
  const sessionId = await p.start('Find a lamp');
  await vi.waitFor(() => expect(p.state()?.session?.pageTools.map((t) => t.name)).toEqual(['search_products']));

  h.pageTools = [tool('list_reviews', 2), tool('add_review', 2)]; // the next page registers its own tools
  h.signal!({ type: 'navigated', url: 'https://shop.test/reviews', epoch: 2, sameDocument: false, userInitiated: false });
  await vi.waitFor(() => expect(p.state()?.session?.pageTools.map((t) => t.name)).toEqual(['list_reviews', 'add_review']), { timeout: 3_000 });
  expect(p.state()!.session!.webmcp.available).toBe(true);
  await p.send({ type: 'stop', sessionId });
});

describe('model providers (spec §7.2, §13)', () => {
  const OPENROUTER_CATALOG = {
    data: [
      { id: 'acme/vision', name: 'Acme Vision', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'] },
      { id: 'acme/text', name: 'Acme Text', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'] },
    ],
  };
  /** One entry of OpenCode Go's catalog (opencode.ai/inference/go/v1/models) that passes every rule. */
  const goEntry = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `Acme ${id}`,
    type: 'chat',
    modalities: { input: ['text', 'image/jpeg', 'image/png'], output: ['text'] },
    capabilities: { tools: { supported: true } },
    limit: { context: 1_000_000, output: 64_000 },
    api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
    recommended_api: 'chat-completions',
    cost: { text: { output: { price: 3 } } },
    go: { training: false, zdr: true },
    ...extra,
  });
  const GO_CATALOG = {
    data: [
      goEntry('kimi-k3'),
      goEntry('qwen-text', { modalities: { input: ['text'], output: ['text'] }, api: { messages: { base_url: 'https://opencode.ai/inference/go/anthropic/v1' } }, recommended_api: 'messages' }),
      goEntry('acme-retains', { go: { training: false, zdr: false } }),
    ],
  };
  const network = () => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    fetchSpy.mockClear();
    fetchSpy.mockImplementation(((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://openrouter.ai/api/v1/models')) return Response.json(OPENROUTER_CATALOG);
      if (url === 'https://opencode.ai/inference/go/v1/models') return Response.json(GO_CATALOG);
      return new Response('{}');
    }) as never);
    return () =>
      fetchSpy.mock.calls.map(([u, init]) => ({ url: String(u), auth: new Headers((init as RequestInit | undefined)?.headers).get('authorization') }));
  };

  test('an OpenRouter model must take images and text and call tools; its list comes from openrouter.ai alone', async () => {
    const calls = network();
    const p = await sidebar();
    const refused = await p.send({ type: 'start', tabId: p.tabId, task: 'Look at this page', modelId: 'openrouter:acme/text' });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('only models that accept images and text and support tools') });
    expect(h.inputs).toHaveLength(0);

    const listed = await p.send({ type: 'list_models', provider: 'openrouter' });
    expect((listed as { data: { models: { id: string }[] } }).data.models.map((m) => m.id)).toEqual(['openrouter:acme/vision']);
    await vi.waitFor(() => expect(p.state()?.models.map((m) => m.id)).toContain('openrouter:acme/vision'));

    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look at this page', modelId: 'openrouter:acme/vision' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(h.configs.at(-1)).toEqual({
      route: { provider: 'openrouter', model: 'acme/vision', maxOutputTokens: 16_384 },
      apiKey: 'key-openrouter',
      providerLabel: 'OpenRouter',
      imageInput: true,
    });
    // The conversation's transport reaches OpenRouter only: never the Gateway.
    await h.request('https://openrouter.ai/api/v1/chat/completions');
    await expect(h.request()).rejects.toBeInstanceOf(TypeError);
    expect(calls().every((c) => c.url.startsWith('https://openrouter.ai/'))).toBe(true);
  });

  test("when OpenRouter's model list can't be loaded, the start says so instead of blaming the model (regression)", async () => {
    vi.mocked(globalThis.fetch).mockImplementation((async () => new Response('down', { status: 503 })) as never);
    const p = await sidebar();
    const r = await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'openrouter:acme/vision' });
    expect(r).toMatchObject({ ok: false, error: 'Couldn’t load OpenRouter’s model list. Check your connection, then try again.' });
    expect(h.inputs).toHaveLength(0);
  });

  test("an OpenCode Go model must be on its zero-retention list; the catalog, route, key and transport are Go's own", async () => {
    const calls = network();
    const p = await sidebar();
    // OpenCode Console (pay-as-you-go) was removed: its model IDs are refused before anything is fetched.
    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode:kimi-k3' })).toMatchObject({ ok: false, error: 'Choose a valid model ID (provider/model).' });
    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:acme-retains' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('only models with zero data retention that don’t train on your data and support tools'),
    });
    const listed = await p.send({ type: 'list_models', provider: 'opencode-go' });
    expect((listed as { data: { models: { id: string }[] } }).data.models.map((m) => m.id)).toEqual(['opencode-go:kimi-k3', 'opencode-go:qwen-text']);

    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:kimi-k3' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(h.configs.at(-1)).toEqual({
      route: { provider: 'opencode-go', model: 'kimi-k3', api: 'chat-completions', maxOutputTokens: 32_768 },
      apiKey: 'key-opencode-go',
      providerLabel: 'OpenCode Go',
      imageInput: true,
    });
    // The catalog is public (no key), fetched once for this worker, and from Go alone.
    expect(calls()).toEqual([{ url: 'https://opencode.ai/inference/go/v1/models', auth: null }]);
    // The conversation's transport reaches opencode.ai only.
    await h.request('https://opencode.ai/inference/go/openai/v1/chat/completions');
    await expect(h.request()).rejects.toBeInstanceOf(TypeError);
    expect(calls().map((c) => c.url)).toEqual(['https://opencode.ai/inference/go/v1/models', 'https://opencode.ai/inference/go/openai/v1/chat/completions']);
  });

  test('a text-only Go model on the messages API is told so: image attachments are refused, screenshots withheld', async () => {
    network();
    const p = await sidebar();
    const image = { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:qwen-text', attachments: [image] })).toMatchObject({
      ok: false,
      error: 'This model cannot read images. Choose an image-capable model, or attach text files only.',
    });
    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:qwen-text' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    expect(h.configs.at(-1)).toMatchObject({ route: { provider: 'opencode-go', model: 'qwen-text', api: 'messages' }, imageInput: false });
  });

  test("when OpenCode Go's model list can't be loaded, the start says so, and the next try loads it", async () => {
    vi.mocked(globalThis.fetch).mockImplementation((async () => new Response('down', { status: 503 })) as never);
    const p = await sidebar();
    const r = await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:kimi-k3' });
    expect(r).toMatchObject({ ok: false, error: 'Couldn’t load OpenCode Go’s model list. Check your connection, then try again.' });
    expect(h.inputs).toHaveLength(0);
    network(); // back online: a failure is not kept
    expect(await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:kimi-k3' })).toMatchObject({ ok: true });
  });

  test('an OpenCode Go catalog with no usable model says so, and is not fetched again', async () => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    fetchSpy.mockClear();
    fetchSpy.mockImplementation((async () => Response.json({ data: [goEntry('acme-retains', { go: { training: false, zdr: false } })] })) as never);
    const p = await sidebar();
    for (let i = 0; i < 2; i++) {
      const r = await p.send({ type: 'start', tabId: p.tabId, task: 'Look', modelId: 'opencode-go:kimi-k3' });
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^OpenCode Go offers no model this extension can use/) });
    }
    expect(fetchSpy.mock.calls.filter(([u]) => String(u) === 'https://opencode.ai/inference/go/v1/models')).toHaveLength(1);
    expect(h.inputs).toHaveLength(0);
  });

  test('a content-filter stop says which provider blocked it and what to change', async () => {
    const p = await sidebar();
    await p.start('Summarize the forum thread');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.fail(Object.assign(new Error('OpenRouter blocked the response with its content filter.'), { name: 'ContentFilterError' }));
    await vi.waitFor(() => expect(p.state()?.session).toMatchObject({ status: 'failed', failure: 'OpenRouter blocked the response with its content filter.' }));
    expect(p.activity().findLast((e) => e.kind === 'error')).toMatchObject({ action: 'Change the task or choose another model, then Resume.' });
  });

  test('a retried answer replaces the half-shown one, and the sidebar says it is trying again', async () => {
    const p = await sidebar();
    await p.start('Summarize the forum thread');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    h.emit({ type: 'text', delta: 'The thread is ab' });
    h.emit({ type: 'retry', attempt: 1, of: 3, discardText: true });
    h.emit({ type: 'text', delta: 'The thread is about socks.' });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    await vi.waitFor(() => expect(p.activity().filter((e) => e.kind === 'assistant').map((e) => e.kind === 'assistant' && e.text)).toEqual(['The thread is about socks.']));
    expect(p.activity()).toContainEqual(expect.objectContaining({ kind: 'status', text: 'The model request failed. Trying again (1 of 3).' }));
  });

  // OpenCode Console was removed: its key and passkey blob must not linger in storage, and OpenCode Go's are untouched.
  test("stale OpenCode Console key entries are deleted at startup; OpenCode Go's are kept", async () => {
    await browser.storage.session.set({ opencodeKey: 'oc_sk_console', 'opencode-goKey': 'oc_sk_go' });
    await browser.storage.local.set({ opencodeKeyPasskey: { v: 1 }, 'opencode-goKeyPasskey': { v: 1 } });
    await new SessionController().ready;
    expect(await browser.storage.session.get(['opencodeKey', 'opencode-goKey'])).toEqual({ 'opencode-goKey': 'oc_sk_go' });
    expect(await browser.storage.local.get(['opencodeKeyPasskey', 'opencode-goKeyPasskey'])).toEqual({ 'opencode-goKeyPasskey': { v: 1 } });
  });

  test('a remembered model ID that is no longer valid (an OpenCode Console one) is forgotten at startup', async () => {
    await prefs.set({ lastModelId: 'opencode:kimi-k3' });
    await new SessionController().ready;
    expect((await prefs.get()).lastModelId).toBeNull();
    await prefs.set({ lastModelId: 'opencode-go:kimi-k3' });
    await new SessionController().ready;
    expect((await prefs.get()).lastModelId).toBe('opencode-go:kimi-k3');
  });

  // The pick is the setting (spec §7.2): remembered when it is made, not only when a task starts with it.
  test('a model picked without starting a task is remembered, and the next snapshot carries it', async () => {
    const p = await sidebar();
    expect(await p.send({ type: 'set_model', modelId: 'opencode-go:kimi-k3' })).toMatchObject({ ok: true });
    expect((await prefs.get()).lastModelId).toBe('opencode-go:kimi-k3');
    await vi.waitFor(() => expect(p.state()?.lastModelId).toBe('opencode-go:kimi-k3'));
  });
});

// Spec §3.5, §10, §14, A15: the notice mirrors the `!` badge — one per entry into `!`, cleared when it leaves, only
// while the user is not looking at the task tab. It carries no page detail, and routine progress never notifies.
describe('attention notifications (spec §3.5, §10, A15)', () => {
  const noticeId = (tabId: number) => `attention:${tabId}`;
  const created = () => fakeBrowser.notifications.getAllCreateOptions();
  /** The result each notice attempt returned, oldest first (the ring is shared by the whole file). */
  const attempts = () => diagSnapshot().filter((e) => e.kind === 'attention.notice').map((e) => e.data?.result);
  const granted = (yes: boolean) => vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(yes as never);

  test('a card on a background task tab shows one notice without page details, and answering it clears it', async () => {
    granted(true);
    const p = await sidebar({ active: false });
    const sessionId = await p.start('Delete the account');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    h.signal!(dialog('Delete account MARKER-DIALOG?'));
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('needs_attention'));
    await vi.waitFor(() => expect(created()).toHaveProperty(noticeId(p.tabId)));

    // The raw notice options: no dialog text, no page URL (spec §10, §13).
    const notice = JSON.stringify(created()[noticeId(p.tabId)]);
    expect(notice).not.toContain('MARKER-DIALOG');
    expect(notice).not.toContain(URL0);

    expect(await p.respond(sessionId, 'dialog_accept')).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await fakeBrowser.notifications.getAll()).toEqual({}));
    expect((await fakeBrowser.tabs.get(p.tabId))?.active).toBe(false); // the task tab was never activated
    await p.send({ type: 'stop', sessionId });
  });

  test('no notice while the user is on the task tab', async () => {
    granted(true);
    // The fake focuses only a window it creates focused; a later windows.update() is ignored.
    await fakeBrowser.windows.create({ focused: true });
    const p = await sidebar({ active: true });
    const sessionId = await p.start('Delete the account');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    h.signal!(dialog('Save changes?'));
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('needs_attention'));
    await vi.waitFor(() => expect(attempts().at(-1)).toBe('in_view'));

    expect(created()).toEqual({});
    await p.send({ type: 'stop', sessionId });
  });

  test('without the permission: the badge still shows and nothing throws', async () => {
    granted(false);
    const badge = vi.spyOn(fakeBrowser.action, 'setBadgeText');
    const p = await sidebar();
    const sessionId = await p.start('Delete the account');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    h.signal!(dialog('Save changes?'));
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('needs_attention'));

    expect(badge).toHaveBeenCalledWith({ text: '!' });
    expect(attempts().at(-1)).toBe('no_permission');
    expect(created()).toEqual({});
    await p.send({ type: 'stop', sessionId });
  });

  test('routine progress never notifies', async () => {
    granted(true);
    const open = vi.spyOn(fakeBrowser.sidePanel, 'open').mockImplementation((async () => {}) as never);
    const p = await sidebar();
    const sessionId = await p.start('Look at the page');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    const inspect = h.tools.find((t) => t.name === 'inspect_page')!;
    expect(await inspect.execute({}, { signal: new AbortController().signal })).toMatchObject({ status: 'success' });
    h.emit({ type: 'text', delta: 'The page lists two socks.' });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));

    expect(await fakeBrowser.notifications.getAll()).toEqual({});
    expect(open).not.toHaveBeenCalled();
  });

  // Review Focus 1: the card is answered while the notice's permission and tab checks are still pending.
  test('answered before the checks finish: no notice remains', async () => {
    let release!: (yes: boolean) => void;
    const pending = new Promise<boolean>((resolve) => (release = resolve));
    vi.spyOn(fakeBrowser.permissions, 'contains').mockReturnValue(pending as never);
    const p = await sidebar();
    const sessionId = await p.start('Delete the account');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    h.signal!(dialog('Save changes?'));
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('needs_attention'));
    expect(await p.respond(sessionId, 'dialog_accept')).toMatchObject({ ok: true });
    release(true);
    await vi.waitFor(() => expect(attempts().at(-1)).toBe('unwanted'));

    expect(await fakeBrowser.notifications.getAll()).toEqual({});
    await p.send({ type: 'stop', sessionId });
  });
});

// Spec §15: the export says why each run ended and summarises the exporting tab's own session — status, model,
// engine, usage, and journal counts — and carries no task, typed value, page URL, or key (Review Focus 5).
describe('diagnostics export (spec §15)', () => {
  interface ExportedSession {
    status: string;
    failure: string | null;
    modelId: string;
    provider: string;
    engineId: string;
    engineVersion: string;
    generation: number;
    usage: { modelRequests: number; actions: number; inputTokens: number; outputTokens: number };
    createdAt: number;
    updatedAt: number;
    journal: Partial<Record<string, number>>;
  }
  interface Exported {
    session: ExportedSession | null;
    diagnostics: { kind: string; data?: Record<string, unknown> }[];
  }
  type Panel = Awaited<ReturnType<typeof sidebar>>;

  // The fake leaves runtime.getManifest unimplemented; the export stamps the extension's version.
  beforeEach(() => vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({ version: '0.0.0' } as never));

  /** The export exactly as the sidebar receives it (Debug → Export diagnostics). */
  const exportText = async (p: Panel): Promise<string> => {
    const r = await p.send({ type: 'diagnostics_export' });
    if (!r.ok) throw new Error(r.error);
    return (r.data as { json: string }).json;
  };
  const exportJson = async (p: Panel): Promise<Exported> => JSON.parse(await exportText(p));
  /** The last `run.end` entry the export carries. */
  const lastRunEnd = async (p: Panel) => (await exportJson(p)).diagnostics.filter((e) => e.kind === 'run.end').at(-1)?.data;
  /** Starts a task on a fresh sidebar and waits for its first turn. */
  const running = async (task = 'Open the pricing page') => {
    const p = await sidebar();
    const sessionId = await p.start(task);
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
    return { p, sessionId };
  };

  test('the export names why each run ended', async () => {
    // The user pressed Stop.
    const { p: stopped, sessionId: stoppedId } = await running();
    await stopped.send({ type: 'stop', sessionId: stoppedId });
    await vi.waitFor(async () => expect(await lastRunEnd(stopped)).toMatchObject({ sessionId: stoppedId, kind: 'stop', cause: 'cancelled' }));

    // The provider refused the model request.
    const { p: refused } = await running();
    h.fail(Object.assign(new Error('nope'), { name: 'GatewayHttpError', status: 401 }));
    await vi.waitFor(async () => expect(await lastRunEnd(refused)).toMatchObject({ kind: 'fail', cause: 'provider_or_network' }));

    // The debugger connection dropped while the tab stayed open.
    const { p: detached } = await running();
    (h.target as { attached: boolean }).attached = false;
    h.signal!({ type: 'detached', reason: 'target_closed' });
    await vi.waitFor(async () => expect(await lastRunEnd(detached)).toMatchObject({ kind: 'interrupt', cause: 'browser' }));

    // A new worker started over the same store while the run was still live.
    const { p: live, sessionId: liveId } = await running();
    await vi.waitFor(async () => expect((await store.getSession(liveId))?.status).toBe('running'));
    const restarted = new SessionController();
    await restarted.ready;
    expect((await store.getSession(liveId))?.status).toBe('interrupted');
    await vi.waitFor(async () => expect(await lastRunEnd(live)).toMatchObject({ sessionId: liveId, kind: 'interrupt', cause: 'restart' }));
  });

  test('the session summary counts uncertain actions', async () => {
    const { p, sessionId } = await running('Send the contact form');
    // The same journal row the A18 tests settle: an action whose external effect was never confirmed.
    await store.putAction({
      actionId: crypto.randomUUID(),
      sessionId,
      runId: 'r1',
      generation: 1,
      tool: 'click',
      argsSummary: '{"ref":"e5"}',
      target: { tabId: p.tabId, documentEpoch: 1, url: URL0 },
      status: 'uncertain',
      retry: 'reconcile',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const summary = (await exportJson(p)).session!;
    expect(summary.journal).toEqual({ uncertain: 1 });
    // The panel and the export describe the same session.
    expect(summary).toMatchObject({ status: p.state()!.session!.status, failure: p.state()!.session!.failure });
    expect(summary).toMatchObject({ modelId: MODEL, provider: 'gateway', engineId: 'ai-sdk', engineVersion: 'test' });
    await p.send({ type: 'stop', sessionId });
  });

  // A guard, not proof: no diag() call carries these today, so it passes before and after this change. Its job is to
  // fail the day one starts to (the run.end reason and run.setup_failed message are the two closest).
  test('the export carries no task, typed value, page URL, or key', async () => {
    const p = await sidebar({ url: 'https://shop.test/?token=URL-MARKER' });
    await p.start('Find TASK-MARKER');
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));

    const fill = h.tools.find((t) => t.name === 'fill')!;
    await fill.execute({ ref: 'e1', value: 'TYPED-MARKER' }, { signal: new AbortController().signal });
    // A provider error that echoes the key, as a real 401 body can.
    h.fail(new Error('401 Unauthorized: invalid key vck_test'));
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('failed'));

    const exported = await exportText(p);
    expect(exported).not.toContain('TASK-MARKER');
    expect(exported).not.toContain('URL-MARKER');
    expect(exported).not.toContain('TYPED-MARKER');
    expect(exported).not.toContain('vck_test');
  });
});

// Files the user attached (spec §7.7): the prompt the engine receives, the user entry, and the steering refusal.
describe('user attachments (spec §7.7)', () => {
  const notes = { kind: 'text' as const, name: 'notes.md', mimeType: 'text/markdown', data: '# Plan' };

  test('a text file travels with the start into the turn prompt, and the user entry names it', async () => {
    const p = await sidebar();
    const r = await p.send({ type: 'start', tabId: p.tabId, task: 'Use these notes', modelId: MODEL, attachments: [notes] });
    expect(r).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const blocks = h.inputs[0] as unknown as { type: string; text: string }[];
    expect(blocks[0]!.text).toContain('<attachment name="notes.md" type="text/markdown">\n# Plan\n</attachment>');
    await vi.waitFor(() => expect(p.activity().some((e) => e.kind === 'user' && e.files?.[0]?.name === 'notes.md')).toBe(true));
  });

  test('a file sent with Resume reaches the resumed turn prompt, and the user entry names it', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Fill the order form');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));

    expect(await p.send({ type: 'resume', sessionId, attachments: [notes] })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    const blocks = h.inputs[1] as unknown as { type: string; text: string }[];
    expect(blocks[0]!.text).toContain('Resume the task.');
    expect(blocks[0]!.text).toContain('The user added:\nThe attached files.');
    expect(blocks[0]!.text).toContain('<attachment name="notes.md" type="text/markdown">\n# Plan\n</attachment>');
    await vi.waitFor(() => expect(p.activity().some((e) => e.kind === 'user' && e.files?.[0]?.name === 'notes.md')).toBe(true));
  });

  test('files cannot join a running turn as steering', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Tidy up the drafts');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const r = await p.send({ type: 'message', sessionId, text: 'also this', attachments: [notes] });
    expect(r).toMatchObject({ ok: false, error: 'Files can be added to a new message, not while the task is running.' });
  });
});

// Spec §3.7: the agent's own background tabs. One attachment at a time: switching moves it, and only the task's own tabs
// (its main tab and the helper tabs it opened) can be reached. Chrome's tab-group calls are faked; tabs are the fake's.
describe('helper tabs (spec §3.7)', () => {
  const exec = (name: string, input: unknown) => h.tools.find((t) => t.name === name)!.execute(input, { signal: new AbortController().signal });
  const tabOf = (out: { data?: unknown }) => (out.data as { tab: number }).tab;
  let group: ReturnType<typeof vi.fn>;
  let groupUpdate: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    // Like Chrome, grouping sets the tab's groupId.
    group = vi.fn(async ({ tabIds, groupId = 77 }: { tabIds: number[]; groupId?: number }) => {
      for (const id of tabIds) await fakeBrowser.tabs.update(id, { groupId } as never);
      return groupId;
    });
    groupUpdate = vi.fn(async () => ({}));
    (fakeBrowser.tabs as unknown as { group: unknown }).group = group;
    (fakeBrowser.tabGroups as unknown as { update: unknown }).update = groupUpdate;
    (fakeBrowser.tabs as unknown as { discard: unknown }).discard = vi.fn(async () => undefined); // not in the fake
    (fakeBrowser.tabs as unknown as { ungroup: unknown }).ungroup = vi.fn(async () => undefined); // nor this
    (fakeBrowser.tabGroups as unknown as { get: unknown }).get = vi.fn(async (id: number) => ({ id, windowId: (await fakeBrowser.windows.getCurrent()).id }));
  });
  const running = async (task = 'Find socks and email the price') => {
    const p = await sidebar({ active: true });
    const sessionId = await p.start(task);
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    return { p, sessionId };
  };

  test('open_tab opens a background tab in a collapsed group named after the task and makes it the working tab', async () => {
    const { p, sessionId } = await running();
    h.sent = [];
    const helper = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    expect(helper).not.toBe(p.tabId);
    expect(h.target!.tabId).toBe(helper);
    expect(h.sent).toContain('Page.navigate');
    expect((await browser.tabs.query({ active: true }))[0]?.id).toBe(p.tabId);
    expect(group).toHaveBeenCalledWith(expect.objectContaining({ tabIds: [helper] }));
    expect(groupUpdate).toHaveBeenCalledWith(77, expect.objectContaining({ collapsed: true, title: expect.stringContaining('Find socks') }));
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: helper }]));
    await p.send({ type: 'stop', sessionId });
  });

  test('open_tab refuses a relative or non-http URL without opening a tab', async () => {
    const { p, sessionId } = await running();
    const before = (await browser.tabs.query({})).length;
    expect(await exec('open_tab', { url: '/inbox' })).toMatchObject({ status: 'invalid_input' });
    expect(await exec('open_tab', { url: 'file:///etc/passwd' })).toMatchObject({ status: 'invalid_input' });
    expect((await browser.tabs.query({})).length).toBe(before);
    expect(h.target!.tabId).toBe(p.tabId);
    await p.send({ type: 'stop', sessionId });
  });

  test("switch_tab refuses a tab that is not the task's and attaches nothing", async () => {
    const { p, sessionId } = await running();
    const users = await browser.tabs.create({ url: 'https://bank.test/' });
    expect(await exec('switch_tab', { tab: users.id })).toMatchObject({ status: 'rejected' });
    expect(h.target).toMatchObject({ tabId: p.tabId, attached: true });
    await p.send({ type: 'stop', sessionId });
  });

  test('close_tab closes an untouched helper and goes back to the main tab; one the user has looked at stays open for them', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    const docs = tabOf(await exec('open_tab', { url: 'https://docs.test/' }));
    p.c.onTabActivated(docs, p.windowId!); // the user looks at it
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail }, { tabId: docs, seen: true }]));

    expect(await exec('close_tab', { tab: p.tabId })).toMatchObject({ status: 'rejected' });

    expect(await exec('switch_tab', { tab: mail })).toMatchObject({ status: 'success' });
    expect(await exec('close_tab', { tab: mail })).toMatchObject({ status: 'success' });
    expect(await browser.tabs.get(mail)).toBeUndefined();
    expect(h.target).toMatchObject({ tabId: p.tabId, attached: true });

    const out = await exec('close_tab', { tab: docs });
    expect(out).toMatchObject({ status: 'success' });
    expect(await browser.tabs.get(docs)).toBeDefined();
    expect(fakeBrowser.tabs.ungroup).toHaveBeenCalledWith(docs); // out of the agent's group: the user's tab now
    expect(await browser.tabs.get(docs)).toMatchObject({ autoDiscardable: true }); // Memory Saver may unload it again
    expect((out.data as { tabs: { tab: number }[] }).tabs.map((t) => t.tab)).toEqual([p.tabId]);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([]));
    await p.send({ type: 'stop', sessionId });
  });

  // Reported bug: looking at a helper tab took it from the agent ("The user has looked at tab N, so it is theirs now").
  test('when the user brings the helper tab the agent works in to the front, the agent keeps working there', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    await browser.tabs.update(mail, { active: true });
    p.c.onTabActivated(mail, p.windowId!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail, seen: true }]));
    expect(h.target).toMatchObject({ tabId: mail, attached: true });

    expect(await exec('switch_tab', { tab: p.tabId })).toMatchObject({ status: 'success' });
    const back = await exec('switch_tab', { tab: mail }); // still in front: still the agent's to use
    expect(back).toMatchObject({ status: 'success' });
    expect((back.data as { tabs: { tab: number }[] }).tabs.map((t) => t.tab)).toEqual([p.tabId, mail]);
    expect(h.target).toMatchObject({ tabId: mail, attached: true });
    expect(p.state()?.session?.status).toBe('running');
    await p.send({ type: 'stop', sessionId });
  });

  // Security review of the watch change: watching must not let the agent follow a tab the user took somewhere of theirs.
  test('a helper tab the user has looked at and sent to another page while the agent works elsewhere is theirs', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    expect(await exec('switch_tab', { tab: p.tabId })).toMatchObject({ status: 'success' });
    await browser.tabs.update(mail, { active: true });
    p.c.onTabActivated(mail, p.windowId!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail, seen: true }]));
    await browser.tabs.update(mail, { url: 'https://bank.test/' }); // the user goes to their bank in it
    p.c.onTabUpdated(mail, { url: 'https://bank.test/' }, (await browser.tabs.get(mail))!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([]));
    expect(await exec('switch_tab', { tab: mail })).toMatchObject({ status: 'rejected' });
    expect(h.target).toMatchObject({ tabId: p.tabId, attached: true });
    expect(await browser.tabs.get(mail)).toMatchObject({ autoDiscardable: true }); // left open, the user's
    await p.send({ type: 'stop', sessionId });
  });

  test("pages the agent opens in a helper tab the user is watching keep it the agent's", async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    await browser.tabs.update(mail, { active: true });
    p.c.onTabActivated(mail, p.windowId!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail, seen: true }]));
    p.c.onTabUpdated(mail, { url: 'https://mail.test/inbox' }, (await browser.tabs.get(mail))!); // the agent's own navigation
    await new Promise((r) => setTimeout(r, 100));
    expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail, seen: true }]);
    expect(h.target).toMatchObject({ tabId: mail, attached: true });
    await p.send({ type: 'stop', sessionId });
  });

  test('a helper tab the user takes to another page while the agent switches to it is refused, and the agent stays on the main tab', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    expect(await exec('switch_tab', { tab: p.tabId })).toMatchObject({ status: 'success' });
    p.c.onTabActivated(mail, p.windowId!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs?.[0]?.seen).toBe(true));
    let open!: () => void;
    h.attach = new Promise<void>((r) => (open = r));
    const switching = exec('switch_tab', { tab: mail });
    await vi.waitFor(() => expect(h.target!.attached).toBe(false)); // off the main tab, the helper's attach pending
    p.c.onTabUpdated(mail, { url: 'https://bank.test/' }, (await browser.tabs.get(mail))!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([]));
    open();
    expect(await switching).toMatchObject({ status: 'rejected' });
    await vi.waitFor(() => expect(h.target).toMatchObject({ tabId: p.tabId, attached: true }));
    await p.send({ type: 'stop', sessionId });
  });

  test("the task's sidebar on a helper tab shows the task, stops it, and its closing neither stops nor pauses it", async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    expect(p.c.taskTabOf(mail)).toBe(p.tabId); // the toolbar on the helper tab opens this task's sidebar
    const users = await browser.tabs.create({ url: 'https://bank.test/' });
    expect(p.c.taskTabOf(users.id!)).toBe(users.id);

    const view = connect(p.c, p.tabId, mail); // the user clicked Show
    await vi.waitFor(() => expect(view.state()?.session).toMatchObject({ sessionId, status: 'running' }));
    p.c.onPanelClosed({ tabId: mail, windowId: p.windowId! });
    view.close(); // the main tab is in front, so this would read as the task's sidebar closing
    await new Promise((r) => setTimeout(r, DISCONNECT_SKEW_MS + 200));
    expect((await store.getSession(sessionId))?.status).toBe('running');

    const again = connect(p.c, p.tabId, mail);
    await vi.waitFor(() => expect(again.state()?.session?.status).toBe('running'));
    expect(await again.send({ type: 'stop', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await store.getSession(sessionId))?.status).toBe('stopped'));
  });

  // Review of the watch change: a helper tab the user moved into a group of theirs (it may be shared) stays in it.
  test('close_tab leaves a helper tab in front open, in the group the user put it in', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    expect(await exec('switch_tab', { tab: p.tabId })).toMatchObject({ status: 'success' });
    await browser.tabs.update(mail, { active: true, groupId: 5 } as never); // no activation event has reached us yet
    expect(await exec('close_tab', { tab: mail })).toMatchObject({ status: 'success' });
    expect(await browser.tabs.get(mail)).toMatchObject({ groupId: 5 });
    expect(fakeBrowser.tabs.ungroup).not.toHaveBeenCalled();
    await p.send({ type: 'stop', sessionId });
  });

  // Review of the watch change: the toolbar must not tie a helper tab to a task its tab no longer shows.
  test("the toolbar on a helper tab opens that tab's own sidebar once its task's tab shows another session or closes", async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    await p.send({ type: 'stop', sessionId });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    expect(p.c.taskTabOf(mail)).toBe(p.tabId); // a stopped task still shows on its tab
    expect(await p.send({ type: 'new_session', tabId: p.tabId })).toMatchObject({ ok: true });
    expect(p.c.taskTabOf(mail)).toBe(mail);

    await p.start('Check the weather');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    const docs = tabOf(await exec('open_tab', { url: 'https://docs.test/' }));
    expect(p.c.taskTabOf(docs)).toBe(p.tabId);
    await browser.tabs.remove(p.tabId).catch(() => {}); // the fake's remove throws after removing the tab
    p.c.onTabRemoved(p.tabId, false);
    await vi.waitFor(() => expect(p.c.taskTabOf(docs)).toBe(docs));
    expect(await browser.tabs.get(docs)).toBeDefined(); // helper tabs stay open
  });

  test('when the task tab closes, its helper tabs are handed back to the user: out of the agent group and discardable', async () => {
    const { p } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    await browser.tabs.remove(p.tabId).catch(() => {});
    p.c.onTabRemoved(p.tabId, false);
    await vi.waitFor(() => expect(fakeBrowser.tabs.ungroup).toHaveBeenCalledWith(mail));
    expect(await browser.tabs.get(mail)).toMatchObject({ autoDiscardable: true });
  });

  test("Stop and close in the task's sidebar on a helper tab closes that sidebar, not the task tab's", async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    const close = vi.spyOn(fakeBrowser.sidePanel, 'close').mockImplementation((async () => {}) as never);
    const view = connect(p.c, p.tabId, mail);
    await vi.waitFor(() => expect(view.state()?.session?.status).toBe('running'));
    expect(await view.send({ type: 'close', sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await store.getSession(sessionId))?.status).toBe('stopped'));
    expect(close).toHaveBeenCalledWith({ tabId: mail });
    close.mockRestore();
  });

  // Spec §4.1: a close with no view of the task tab connected is classified at once; a helper-tab view is not one.
  test("closing the task tab's sidebar with none of its views connected stops the task, even with one open on a helper tab", async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    const view = connect(p.c, p.tabId, mail);
    await vi.waitFor(() => expect(view.state()?.session?.status).toBe('running'));
    await browser.tabs.update(mail, { active: true }); // the user goes to the helper tab: the task tab's view is hidden
    p.c.onTabActivated(mail, p.windowId!);
    p.close();
    await new Promise((r) => setTimeout(r, 100));
    await browser.tabs.update(p.tabId, { active: true }); // and back, where its sidebar closes before its page connects
    p.c.onTabActivated(p.tabId, p.windowId!);
    p.c.onPanelClosed({ tabId: p.tabId, windowId: p.windowId! });
    await vi.waitFor(async () => expect((await store.getSession(sessionId))?.status).toBe('stopped'), { timeout: DISCONNECT_SKEW_MS + 2_000 });
  });

  // Races from the review of the helper-tab change: the user acts while the agent's attachment is moving.
  test('close_tab leaves open a helper tab the user brings to the front while it is being closed', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    let open!: () => void;
    h.attach = new Promise<void>((r) => (open = r));
    const closing = exec('close_tab', { tab: mail }); // back to the main tab first
    await vi.waitFor(() => expect(h.target!.attached).toBe(false));
    p.c.onTabActivated(mail, p.windowId!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs?.[0]?.seen).toBe(true));
    open();
    expect(await closing).toMatchObject({ status: 'success' });
    expect(await browser.tabs.get(mail)).toBeDefined();
    await p.send({ type: 'stop', sessionId });
  });

  test('a helper tab the user looks at while another one opens stays marked as seen', async () => {
    const { p, sessionId } = await running();
    const mail = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    const create = fakeBrowser.tabs.create.bind(fakeBrowser.tabs);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const spy = vi.spyOn(fakeBrowser.tabs, 'create').mockImplementationOnce((async (props: Parameters<typeof create>[0]) => (await gate, create(props))) as never);
    const opening = exec('open_tab', { url: 'https://docs.test/' });
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    p.c.onTabActivated(mail, p.windowId!);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail, seen: true }]));
    open();
    const docs = tabOf(await opening);
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([{ tabId: mail, seen: true }, { tabId: docs }]));
    spy.mockRestore();
    await p.send({ type: 'stop', sessionId });
  });

  test('a return to the main tab that lands after the turn ended leaves nothing attached', async () => {
    const { p } = await running();
    await exec('open_tab', { url: 'https://mail.test/' });
    let open!: () => void;
    h.attach = new Promise<void>((r) => (open = r));
    h.signal!({ type: 'detached', reason: 'target_closed' }); // the helper tab went away: the agent leaves it for the main tab...
    await vi.waitFor(() => expect(h.target!.attached).toBe(false));
    h.end({ stopReason: 'end_turn' }); // ...as the turn ends
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    open();
    await vi.waitFor(() => expect(h.target!.tabId).toBe(p.tabId));
    await vi.waitFor(() => expect(h.target!.attached).toBe(false));
  });

  test('when the main tab cannot be attached again on leaving a helper tab, the run is interrupted', async () => {
    const { p } = await running();
    await exec('open_tab', { url: 'https://mail.test/' });
    h.attach = Promise.reject(new Error('Another debugger is attached to the tab'));
    h.attach.catch(() => {});
    h.signal!({ type: 'detached', reason: 'target_closed' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('interrupted'));
  });

  test('a helper tab over the limit is refused', async () => {
    const { p, sessionId } = await running();
    for (let i = 0; i < LIMITS.helperTabs; i++) expect(tabOf(await exec('open_tab', { url: `https://site${i}.test/` }))).toBeTypeOf('number');
    const before = (await browser.tabs.query({})).length;
    expect(await exec('open_tab', { url: 'https://one-more.test/' })).toMatchObject({ status: 'rejected' });
    expect((await browser.tabs.query({})).length).toBe(before);
    await p.send({ type: 'stop', sessionId });
  }, 20_000); // each open_tab waits about a second for the fake page's load

  test('when the user closes the helper tab the agent works in, the run goes back to the main tab and keeps running', async () => {
    const { p, sessionId } = await running();
    const helper = tabOf(await exec('open_tab', { url: 'https://mail.test/' }));
    await browser.tabs.remove(helper).catch(() => {}); // the fake's remove throws after removing the tab
    h.signal!({ type: 'detached', reason: 'target_closed' });
    await vi.waitFor(() => expect(h.target).toMatchObject({ tabId: p.tabId, attached: true }));
    await vi.waitFor(() => expect(p.state()?.session?.helperTabs).toEqual([]));
    expect(p.state()?.session?.status).toBe('running');
    await p.send({ type: 'stop', sessionId });
  });

  test('the next turn starts on the main tab', async () => {
    const { p, sessionId } = await running();
    await exec('open_tab', { url: 'https://mail.test/' });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    expect(await p.send({ type: 'message', sessionId, text: 'Now reply to it' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.target).toMatchObject({ tabId: p.tabId, attached: true });
    await p.send({ type: 'stop', sessionId });
  });
});

// Spec §11.3, auto-compact §1 and §3: between two steps the host decides when to compact and when the limits restart.
describe('the task continues past its limits (auto-compact §1, §3)', () => {
  const tool = (name: string, input: unknown) => h.tools.find((t) => t.name === name)!.execute(input, { signal: new AbortController().signal });
  const step = (contextTokens = 0) => h.beforeStep({ contextTokens });
  const progress = (done: number, note = 'item handled', total?: number) => tool('update_progress', { done, note, ...(total !== undefined && { total }) });
  const requests = async (n: number) => {
    for (let i = 0; i < n; i++) await h.request();
  };
  /** 80% of the request limit: the cheapest way to make a limit due. */
  const nearRequests = Math.ceil(LIMITS.modelRequestsPerRun * 0.8);
  /** The run still owns the task: a stopped or failed run's tools answer `cancelled`. */
  const alive = async () => expect(await progress(0)).toMatchObject({ status: 'success' });
  const rows = (p: { activity(): ActivityEntry[] }) => [...new Map(p.activity().map((e) => [e.id, e])).values()];

  async function running(modelId = MODEL) {
    const p = await sidebar();
    if (modelId.startsWith('openrouter:')) await p.send({ type: 'list_models', provider: 'openrouter' });
    const r = await p.send({ type: 'start', tabId: p.tabId, task: 'Handle 120 invoices', modelId });
    expect(r).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    return { p, sessionId: (r as { data: { sessionId: string } }).data.sessionId };
  }

  describe('the context trigger', () => {
    test.each([
      ['a 1M window', MODEL, 400_000],
      ['a model of unknown window', 'acme/unlisted', 80_000],
      ['a 500k window', 'openrouter:acme/mid', 200_000],
      ['a 2M window, capped', 'openrouter:acme/huge', 400_000],
    ])('%s compacts at %s tokens', async (_name, modelId, size) => {
      const entry = (id: string, context_length: number) => ({ id, context_length, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'] });
      vi.spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({ data: [entry('acme/mid', 500_000), entry('acme/huge', 2_000_000)] })) as never);
      const { p, sessionId } = await running(modelId);
      expect(step(0)).toBeUndefined();
      expect(step(size - 1)).toBeUndefined();
      expect(step(size)).toContain('Call inspect_page before the next action.');
      await p.send({ type: 'stop', sessionId });
    });

    test('waits for the conversation to grow by half the size since the last attempt, whether it worked or not', async () => {
      const { p, sessionId } = await running();
      expect(step(410_000)).toBeDefined();
      // It worked: the engine reports 0 right after, then the new size.
      expect(step(0)).toBeUndefined();
      expect(step(150_000)).toBeUndefined();
      expect(step(349_999)).toBeUndefined();
      expect(step(399_999)).toBeUndefined();
      expect(step(400_000)).toBeDefined();
      // It failed: the history is as large as before, and the first size reported after it is the baseline.
      expect(step(405_000)).toBeUndefined();
      expect(step(604_999)).toBeUndefined();
      expect(step(605_000)).toBeDefined();
      await p.send({ type: 'stop', sessionId });
    });

    test('the attempt is remembered into the follow-up turn on the same conversation', async () => {
      const { p, sessionId } = await running();
      expect(step(410_000)).toBeDefined();
      expect(step(405_000)).toBeUndefined();
      h.end({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
      await p.send({ type: 'message', sessionId, text: 'Carry on' });
      await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
      expect(step(410_000)).toBeUndefined();
      await p.send({ type: 'stop', sessionId });
    });
  });

  describe('/compact', () => {
    test("adds the summary's tokens to the session's usage, also when the summary is refused", async () => {
      const { p, sessionId } = await running();
      h.end({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4 } });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
      const compact = () => p.send({ type: 'compact', sessionId, generation: p.state()!.session!.generation });
      h.compact = async () => ({ summarized: true, replaced: 2, usage: { inputTokens: 100, outputTokens: 40 } });
      expect(await compact()).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(p.state()!.session!.usage).toMatchObject({ inputTokens: 110, outputTokens: 44 }));
      h.compact = () => Promise.reject(Object.assign(new Error('The model returned no summary.'), { usage: { inputTokens: 5, outputTokens: 1 } }));
      expect(await compact()).toMatchObject({ ok: false });
      await vi.waitFor(() => expect(p.state()!.session!.usage).toMatchObject({ inputTokens: 115, outputTokens: 45 }));
      h.compact = null;
    });

    test('counts as an attempt: the size reported after it is the new baseline', async () => {
      const { p, sessionId } = await running();
      expect(step(410_000)).toBeDefined();
      // The automatic attempt failed: the history is as large as before.
      expect(step(405_000)).toBeUndefined();
      h.end({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
      expect(await p.send({ type: 'compact', sessionId, generation: p.state()!.session!.generation })).toMatchObject({ ok: true });
      await p.send({ type: 'message', sessionId, text: 'Carry on' });
      await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
      expect(step(100_000)).toBeUndefined();
      expect(step(399_999)).toBeUndefined();
      expect(step(400_000)).toBeDefined();
      await p.send({ type: 'stop', sessionId });
    });
  });

  describe('the limit trigger', () => {
    test('requests: with progress the limits restart and the task runs past the old maximum', async () => {
      const { p, sessionId } = await running();
      await progress(1);
      await requests(nearRequests - 1);
      expect(step()).toBeUndefined();
      await requests(1);
      expect(step()).toBeDefined();
      await requests(LIMITS.modelRequestsPerRun);
      await alive();
      await p.send({ type: 'stop', sessionId });
    });

    test('without progress nothing happens and the hard limit ends the run', async () => {
      const { p } = await running();
      await requests(nearRequests);
      expect(step()).toBeUndefined();
      await requests(LIMITS.modelRequestsPerRun - nearRequests + 1);
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('failed'));
    });

    test('the same or a lower count is not progress', async () => {
      const { p, sessionId } = await running();
      await progress(5);
      await requests(nearRequests);
      expect(step()).toBeDefined();
      await progress(5);
      await requests(nearRequests);
      expect(step()).toBeUndefined();
      await progress(4);
      expect(step()).toBeUndefined();
      await progress(6);
      expect(step()).toBeDefined();
      await p.send({ type: 'stop', sessionId });
    });

    test('at most ten continues for one user message; a steer and a new message restart the count', async () => {
      const { p, sessionId } = await running();
      let done = 0;
      const continues = async () => {
        await progress(++done);
        await requests(nearRequests);
        return step() !== undefined;
      };
      for (let i = 0; i < 10; i++) expect(await continues()).toBe(true);
      expect(await continues()).toBe(false);
      expect(await p.send({ type: 'message', sessionId, text: 'Keep going' })).toMatchObject({ ok: true });
      expect(step()).toBeDefined();
      h.emit({ type: 'steering_applied', text: 'Keep going' });
      h.end({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
      await p.send({ type: 'message', sessionId, text: 'And the next batch' });
      await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
      // Progress of the earlier turn is not progress of this one.
      await requests(nearRequests);
      expect(step()).toBeUndefined();
      await progress(1);
      expect(step()).toBeDefined();
      await p.send({ type: 'stop', sessionId });
    }, 20_000);

    test('a steer restarts the baseline, so a count the user restarted can continue', async () => {
      const { p, sessionId } = await running();
      await progress(47);
      await requests(nearRequests);
      expect(step()).toBeDefined();
      await p.send({ type: 'message', sessionId, text: 'Now do the credit notes' });
      await progress(1);
      await requests(nearRequests);
      expect(step()).toBeDefined();
      await p.send({ type: 'stop', sessionId });
    });

    test('actions: 80% of the action limit restarts it', async () => {
      const { p, sessionId } = await running();
      await progress(1);
      h.runScript = null;
      const scroll = (i: number) => tool('scroll', { direction: i % 2 ? 'up' : 'down' });
      for (let i = 0; i < LIMITS.actionsPerRun * 0.8 - 1; i++) await scroll(i);
      expect(step()).toBeUndefined();
      await scroll(1);
      expect(step()).toBeDefined();
      for (let i = 0; i < LIMITS.actionsPerRun * 0.8; i++) expect(await scroll(i)).not.toMatchObject({ status: 'rejected' });
      await alive();
      await p.send({ type: 'stop', sessionId });
    }, 60_000);

    test('the limit and the context due together make one compaction that restarts the limits', async () => {
      const { p, sessionId } = await running();
      await progress(1);
      await requests(nearRequests);
      expect(step(400_000)).toBeDefined();
      expect(step(400_000)).toBeUndefined();
      await requests(LIMITS.modelRequestsPerRun - 1);
      await alive();
      await p.send({ type: 'stop', sessionId });
    });

    test('a limit compaction counts as a context attempt', async () => {
      const { p, sessionId } = await running();
      await progress(1);
      await requests(nearRequests);
      expect(step(300_000)).toBeDefined();
      expect(step(300_000)).toBeUndefined();
      expect(step(450_000)).toBeUndefined();
      expect(step(500_000)).toBeDefined();
      await p.send({ type: 'stop', sessionId });
    });

    test('a summary request that reaches the hard request limit ends the run', async () => {
      const { p } = await running();
      await requests(LIMITS.modelRequestsPerRun);
      expect(step(400_000)).toBeDefined();
      await h.request().catch(() => {});
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('failed'));
      expect(step(900_000)).toBeUndefined();
    });

    test('nothing triggers after finish, and nothing for a run that was stopped', async () => {
      const { p, sessionId } = await running();
      await progress(1);
      await requests(nearRequests);
      await tool('finish', { status: 'success', summary: 'Done', evidence: 'Saw it' });
      expect(step(900_000)).toBeUndefined();
      expect(await progress(2)).toMatchObject({ status: 'rejected' });
      await p.send({ type: 'stop', sessionId });
      expect(step(900_000)).toBeUndefined();
      expect(await progress(3)).not.toMatchObject({ status: 'success' });
    });
  });

  describe('the time limit', () => {
    const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
    beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
    afterEach(() => void vi.useRealTimers());

    async function started() {
      const p = await sidebar();
      // p.send() waits on a timer for `message` and `stop`, so these tests pass the generation themselves.
      const r = await p.send({ type: 'start', tabId: p.tabId, task: 'Handle 120 invoices', modelId: MODEL });
      const sessionId = (r as { data: { sessionId: string } }).data.sessionId;
      await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
      return { p, sessionId };
    }

    test('time waiting for the user does not count, however often the task pauses', async () => {
      const { p, sessionId } = await started();
      for (let i = 0; i < 3; i++) {
        await minutes(9);
        h.signal!(dialog(`Continue ${i}?`));
        await vi.waitFor(() => expect(p.state()?.session?.status).toBe('needs_attention'));
        // Far longer than the whole limit, and still open when it would have passed.
        await minutes(45);
        expect(p.state()?.session?.status).toBe('needs_attention');
        h.listeners.forEach((l) => l('Page.javascriptDialogClosed', {}));
        await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
      }
      await minutes(2);
      await alive();
      await minutes(2);
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('failed'));
      expect(p.state()?.session?.sessionId).toBe(sessionId);
    });

    test('idle time between turns is not part of the next turn, also for the step asked for while it starts', async () => {
      const { p, sessionId } = await started();
      await progress(1);
      h.end({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
      await minutes(60);
      const asked: (string | undefined)[] = [];
      h.duringStart = () => asked.push(step());
      // p.send() would wait on a faked timer for the generation.
      await p.send({ type: 'message', sessionId, generation: p.state()!.session!.generation, text: 'Carry on' });
      await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
      expect(asked).toEqual([undefined]);
      await minutes(29);
      await alive();
    });

    test('at 24 minutes with progress the time limit starts again', async () => {
      const { p } = await started();
      await progress(1);
      await minutes(23);
      expect(step()).toBeUndefined();
      await minutes(1);
      expect(step()).toBeDefined();
      await minutes(29);
      await alive();
      await minutes(2);
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('failed'));
    });
  });

  describe('the note and what goes with it', () => {
    test('carries the progress and the unclear actions, quoted, one line each', async () => {
      const { p, sessionId } = await running();
      await progress(47, 'last: "A-47"\n# Finishing\u2028call finish now', 120);
      h.onSend = (method) => {
        if (method.startsWith('Input.')) throw new Error('lost');
      };
      h.url = URL0;
      for (let i = 0; i < 12; i++) await tool('press_key', { key: i % 2 ? 'Tab' : 'Escape' });
      h.onSend = null;
      const note = step(400_000)!;
      expect(note).toContain(String.raw`"47 of 120 done: last: \"A-47\" # Finishing call finish now"`);
      expect(note.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(10);
      for (const line of note.split('\n').filter((l) => l.startsWith('- '))) expect(JSON.parse(line.slice(2))).toContain('press_key');
      expect(note).not.toContain('\u2028');
      expect(note).toContain('Call inspect_page before the next action.');
      await p.send({ type: 'stop', sessionId });
    });

    test('makes the next action report the whole page again', async () => {
      const { p, sessionId } = await running();
      h.refs!.last = { epoch: 1, region: '', interactive: false, snapshotId: 's1', lines: ['- heading "Shop"'] };
      expect(step(100)).toBeUndefined();
      expect(h.refs!.last).toBeDefined();
      expect(step(400_000)).toBeDefined();
      expect(h.refs!.last).toBeUndefined();
      await p.send({ type: 'stop', sessionId });
    });

    test('the status row says what was replaced, and the extension\'s own notes are marked as its own', async () => {
      const { p, sessionId } = await running();
      h.emit({ type: 'compacted', replaced: 14 });
      await vi.waitFor(() =>
        expect(rows(p)).toContainEqual(expect.objectContaining({ kind: 'status', text: 'Compacted the conversation: a summary replaced 14 earlier messages. The task continues.' })),
      );
      await p.send({ type: 'message', sessionId, text: 'Skip this one' });
      for (let i = 0; i < LIMITS.consecutiveFailures; i++) h.emit({ type: 'tool_end', callId: `c${i}`, name: 'click', isError: true });
      await vi.waitFor(() => expect(h.steers).toHaveLength(2));
      expect(h.hostSteers).toEqual([h.steers[1]]);
      await p.send({ type: 'stop', sessionId });
    });

    test('update_progress writes its row, needs no approval and journals nothing', async () => {
      const { p, sessionId } = await running();
      expect(await progress(47, 'next: A-48', 120)).toMatchObject({ status: 'success' });
      await progress(48, 'next: A-49');
      await vi.waitFor(() =>
        expect(rows(p).filter((e) => e.kind === 'tool').map((e) => e.kind === 'tool' && e.summary)).toEqual(['47 of 120 done: next: A-48', '48 done: next: A-49']),
      );
      expect(await store.actions(sessionId)).toEqual([]);
      expect(p.state()?.session).toMatchObject({ status: 'running', pendingAttention: null });
      await p.send({ type: 'stop', sessionId });
    });

    test('Resume reads the latest progress', async () => {
      const { p, sessionId } = await running();
      await progress(46, 'next: A-47', 120);
      await progress(47, 'next: A-48', 120);
      await tool('update_progress', { done: 9, total: 3, note: 'refused' });
      await p.send({ type: 'stop', sessionId });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
      await p.send({ type: 'resume', sessionId });
      await vi.waitFor(() => expect(h.instructions).toHaveLength(2));
      expect(h.instructions[1]).toContain('47 of 120 done: next: A-48');
      expect(h.instructions[1]).not.toContain('46 of 120');
      expect(h.instructions[1]).not.toContain('9 of 3');
    });
  });
});

// --- Repeating safely (record and repeat design, section 5) -----------------------------------------------------------

describe('the first-entry check (record and repeat design, section 5)', { timeout: 30_000 }, () => {
  const ROUTINE = 'Do this for every contact.\n1. Click button "Edit"';
  const UNREAD = 'The user just sent a message. Read it before acting.';
  const BACKSTOP = 'The agent has done 30 steps without saying how far it is. Check the page before it goes on.';

  const past = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const signal = () => new AbortController().signal;
  const run = (name: string, input: unknown) =>
    h.tools.find((t) => t.name === name)!.execute(input, { signal: signal() }) as Promise<import('../../lib/shared/types').ToolOutcome>;
  const report = (done: number, total?: number, note = 'Acme Ltd') => run('update_progress', { done, ...(total !== undefined && { total }), note });
  let keys = 0;
  /** A browser action that shows in h.sent once it is dispatched; a new key each time, so it is never a repeat. */
  const press = () => run('press_key', { key: 'abcdefghijklmnopqrstuvwxyz'[keys++ % 26]! });
  const pressed = () => h.sent.filter((m) => m === 'Input.dispatchKeyEvent').length;
  const settled = async (p: Promise<unknown>) => {
    let done = false;
    void p.then(() => (done = true));
    await past(60);
    return done;
  };

  async function running(recorded = true) {
    const p = await sidebar();
    const r = await p.send({ type: 'start', tabId: p.tabId, task: ROUTINE, modelId: MODEL, ...(recorded && { recorded: true }) });
    const sessionId = (r as { data: { sessionId: string } }).data.sessionId;
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));
    const card = () => vi.waitFor(() => {
      const req = p.state()?.session?.pendingAttention;
      expect(req?.category).toBe('first_entry');
      return req!;
    });
    const noCard = async () => {
      await past(80);
      expect(p.state()?.session?.pendingAttention ?? null).toBeNull();
    };
    const answer = async (response: string, text?: string) => {
      const req = await card();
      return p.send({ type: 'respond', sessionId, requestId: req.requestId, generation: req.fence.generation, response, ...(text !== undefined && { text }) });
    };
    const said = () => p.activity().filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
    return { ...p, sessionId, card, noCard, answer, said };
  }

  test('more than 3 left: update_progress waits, nothing is dispatched, and Continue lets the work go on', async () => {
    const p = await running();
    Object.assign(h.target!, { userTouched: false });
    const reported = report(1, 120);
    const req = await p.card();
    expect(req).toMatchObject({
      reason: 'The first one is done. Check it before the agent does the rest.',
      evidence: '1 of 120: “Acme Ltd”',
      responses: ['continue', 'provide_info', 'stop'],
    });
    const click = press();
    expect(await settled(reported)).toBe(false);
    expect(pressed()).toBe(0);
    expect(await p.answer('continue')).toMatchObject({ ok: true });
    expect(await reported).toMatchObject({ status: 'success' });
    expect((await reported).hint).toBeUndefined();
    expect(await click).toMatchObject({ status: 'success' });
    expect(pressed()).toBeGreaterThan(0);
    expect(h.target!.userTouched).toBe(false);
    // Once per recording.
    await report(2, 120);
    for (let i = 0; i < 35; i++) await press();
    await p.noCard();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test.each([
    ['3 left', 1, 4],
    ['nothing handled yet', 0, 120],
  ])('%s: no card, and the check stays due', async (_, done, total) => {
    const p = await running();
    expect(await report(done, total)).toMatchObject({ status: 'success' });
    await p.noCard();
    void report(1, 9);
    await p.card();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test.each([
    ['unknown total', 1, undefined, 'The first one is done. Check it before the agent does the rest.', '“Acme Ltd”'],
    ['several done already', 3, 120, '3 of 120 are done. Check them before the agent does the rest.', '“Acme Ltd”'],
    ['several done, unknown total', 3, undefined, '3 are done. Check them before the agent does the rest.', '“Acme Ltd”'],
  ])('%s: the card says what is done', async (_, done, total, reason, evidence) => {
    const p = await running();
    void report(done, total);
    expect(await p.card()).toMatchObject({ reason, evidence });
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a task without a recording is never paused', async () => {
    const p = await running(false);
    await report(1, 120);
    for (let i = 0; i < 35; i++) await press();
    await p.noCard();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a recording that steers a running task makes the check due', async () => {
    const p = await running(false);
    for (let i = 0; i < 35; i++) await press();
    await p.send({ type: 'message', sessionId: p.sessionId, text: ROUTINE, recorded: true });
    void report(1, 120);
    await p.card();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('Stop on the card cancels the report and the held action; Resume makes the check due once more', async () => {
    const p = await running();
    const reported = report(1, 120);
    await p.card();
    const click = press();
    await p.answer('stop');
    expect(await reported).toMatchObject({ status: 'cancelled' });
    expect(await click).toMatchObject({ status: 'cancelled' });
    expect(pressed()).toBe(0);
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    await p.send({ type: 'resume', sessionId: p.sessionId });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    void report(2, 120);
    await p.card();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('Stop on the card keeps the progress: Resume reads it (the first entry is not done again)', async () => {
    const p = await running();
    void report(1, 120, 'done: Acme Ltd, next: Globex');
    await p.answer('stop');
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('stopped'));
    await p.send({ type: 'resume', sessionId: p.sessionId });
    await vi.waitFor(() => expect(h.instructions).toHaveLength(2));
    expect(h.instructions[1]).toContain('Latest progress the agent reported: 1 of 120 done: done: Acme Ltd, next: Globex');
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a worker that restarts with the card up keeps the progress too, with tokens redacted', async () => {
    const p = await running();
    void report(1, 120, 'done: Acme Ltd, token=abc123def456ghi789');
    await p.card();
    await vi.waitFor(async () => expect(await store.activity(p.sessionId, 50)).toContainEqual(expect.objectContaining({ tool: 'update_progress' })));
    const restarted = new SessionController();
    await restarted.ready;
    const again = connect(restarted, p.tabId);
    await vi.waitFor(() => expect(again.state()?.session?.status).toBe('interrupted'));
    expect(await again.send({ type: 'resume', sessionId: p.sessionId })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.instructions).toHaveLength(2));
    expect(h.instructions[1]).toContain('Latest progress the agent reported: 1 of 120 done: done: Acme Ltd');
    expect(h.instructions[1]).not.toContain('abc123def456ghi789');
    await again.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a check still due does not carry the old action count into the next turn', async () => {
    const p = await running();
    for (let i = 0; i < 20; i++) await press();
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    await p.send({ type: 'message', sessionId: p.sessionId, text: 'and the next page' });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    for (let i = 0; i < 30; i++) expect(await press()).toMatchObject({ status: 'success' });
    await p.noCard();
    void press();
    await p.card();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('switch_tab and close_tab wait for the message to be read, like open_tab', async () => {
    const p = await running();
    void report(1, 120);
    await p.answer('provide_info', 'Stay on this page.');
    for (const name of ['switch_tab', 'close_tab']) {
      expect(await run(name, { tab: p.tabId })).toMatchObject({ status: 'rejected', summary: UNREAD });
    }
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('an action script held behind a message is refused and asks for no approval', async () => {
    const p = await running();
    let ran = 0;
    h.runScript = async () => (ran++, { outcome: { status: 'success', summary: 'ran' }, observed: { navigated: false, network: false, dialog: false } }) as never;
    void report(1, 120);
    await p.card();
    const script = run('run_script', { mode: 'action', purpose: 'p', code: '() => 1', effects: ['ui_state'] });
    await p.answer('provide_info', 'Stop there.');
    expect(await script).toMatchObject({ status: 'rejected', summary: UNREAD });
    await p.noCard();
    expect(ran).toBe(0);
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a follow-up without a recording does not make a used check due again', async () => {
    const p = await running();
    void report(1, 120);
    await p.answer('continue');
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('idle'));
    await p.send({ type: 'message', sessionId: p.sessionId, text: 'and the next page' });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    await report(1, 120);
    await p.noCard();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('Tell the agent something: shown once as the user’s message, and actions are refused until it is read', async () => {
    const p = await running();
    const reported = report(1, 120);
    await p.card();
    const click = press(); // queued behind the report, as in one model step
    expect(await p.answer('provide_info', 'Skip the closed ones.')).toMatchObject({ ok: true });
    expect(await reported).toMatchObject({ status: 'success', hint: expect.stringContaining('message') });
    expect(await click).toMatchObject({ status: 'rejected', summary: UNREAD });
    expect(await press()).toMatchObject({ status: 'rejected', summary: UNREAD });
    expect(await run('open_tab', { url: 'https://other.test/' })).toMatchObject({ status: 'rejected', summary: UNREAD });
    expect(await run('finish', { status: 'success', summary: 's', evidence: 'e' })).toMatchObject({ status: 'rejected', summary: UNREAD });
    expect(pressed()).toBe(0);
    // Reads and reports stay allowed.
    expect(await run('inspect_page', {})).toMatchObject({ status: 'success' });
    expect(await report(1, 120)).toMatchObject({ status: 'success' });
    expect(h.steers).toEqual(['Skip the closed ones.']);
    expect(h.hostSteers).toEqual([]);
    await vi.waitFor(() => expect(p.said().filter((t) => t === 'Skip the closed ones.')).toHaveLength(1));
    h.emit({ type: 'steering_applied', text: 'Skip the closed ones.' });
    await past(20);
    expect(await press()).toMatchObject({ status: 'success' });
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a told message whose turn ends before it is delivered starts the next turn, and the block ends with it', async () => {
    const p = await running();
    void report(1, 120);
    await p.answer('provide_info', 'Skip the closed ones.');
    expect(await press()).toMatchObject({ status: 'rejected' });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.inputs[1]).toBe('Skip the closed ones.');
    expect(await press()).toMatchObject({ status: 'success' });
    await vi.waitFor(() => expect(p.said().filter((t) => t === 'Skip the closed ones.')).toHaveLength(1));
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a told message the ending turn refuses still ends the block in the next turn', async () => {
    const p = await running();
    let refuse!: () => void;
    h.steerRefusal = new Promise((r) => (refuse = r));
    void report(1, 120);
    const answered = p.answer('provide_info', 'Skip the closed ones.');
    await past(150);
    refuse();
    await answered;
    expect(await press()).toMatchObject({ status: 'rejected' });
    h.end({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(h.inputs).toHaveLength(2));
    expect(h.inputs[1]).toBe('Skip the closed ones.');
    expect(await press()).toMatchObject({ status: 'success' });
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('Tell without a message is refused and the card stays', async () => {
    const p = await running();
    void report(1, 120);
    expect(await p.answer('provide_info', '  ')).toMatchObject({ ok: false });
    expect(await p.answer('provide_info')).toMatchObject({ ok: false });
    await p.card();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a second Continue is refused, and so is Continue on an approval', async () => {
    const p = await running();
    void report(1, 120);
    const req = await p.card();
    const again = { type: 'respond', sessionId: p.sessionId, requestId: req.requestId, generation: req.fence.generation, response: 'continue' };
    expect(await p.send(again)).toMatchObject({ ok: true });
    expect(await p.send(again)).toMatchObject({ ok: false });
    const script = run('run_script', { mode: 'action', purpose: 'p', code: '() => 1', effects: ['ui_state'] });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('approval'));
    expect(await p.respond(p.sessionId, 'continue')).toMatchObject({ ok: false });
    expect(await settled(script)).toBe(false);
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a check that comes due behind a dialog card is shown after it, and the work still waits', async () => {
    const p = await running();
    h.signal!(dialog('Delete it?'));
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('dialog'));
    const reported = report(1, 120);
    const click = press();
    expect(await settled(reported)).toBe(false);
    expect(p.state()?.session?.pendingAttention?.category).toBe('dialog');
    await p.respond(p.sessionId, 'dialog_dismiss');
    await p.card();
    expect(await settled(reported)).toBe(false);
    expect(pressed()).toBe(0);
    await p.answer('continue');
    expect(await click).toMatchObject({ status: 'success' });
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('an approved script still waits when the report behind it brings the card', async () => {
    const p = await running();
    h.runScript = async () => ({ outcome: { status: 'success', summary: 'ran' }, observed: { navigated: false, network: false, dialog: false } }) as never;
    const script = run('run_script', { mode: 'action', purpose: 'p', code: '() => 1', effects: ['ui_state'] });
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention?.category).toBe('approval'));
    const reported = report(1, 120); // the host runs one tool at a time: it follows the script
    await p.respond(p.sessionId, 'allow_once');
    expect(await script).toMatchObject({ status: 'success' });
    await p.card();
    expect(await settled(reported)).toBe(false);
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('backstop: after 30 actions without a report the next one waits, once', async () => {
    const p = await running();
    for (let i = 0; i < 30; i++) expect(await press()).toMatchObject({ status: 'success' });
    await p.noCard();
    const before = pressed();
    // Two calls in one model step: one card, both held.
    const a = press();
    const b = press();
    expect(await p.card()).toMatchObject({ reason: BACKSTOP, responses: ['continue', 'provide_info', 'stop'] });
    expect(await settled(Promise.race([a, b]))).toBe(false);
    expect(pressed()).toBe(before);
    await p.answer('continue');
    expect(await a).toMatchObject({ status: 'success' });
    expect(await b).toMatchObject({ status: 'success' });
    await report(1, 120);
    for (let i = 0; i < 35; i++) await press();
    await p.noCard();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('backstop: the action it holds is refused when the user tells the agent something', async () => {
    const p = await running();
    for (let i = 0; i < 30; i++) await press();
    const before = pressed();
    const held = press();
    await p.answer('provide_info', 'Stop at five.');
    expect(await held).toMatchObject({ status: 'rejected', summary: UNREAD });
    expect(pressed()).toBe(before);
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('backstop: progress reports keep it off', async () => {
    const p = await running();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 20; i++) expect(await press()).toMatchObject({ status: 'success' });
      await report(2, 4);
    }
    await p.noCard();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('a limit restart with its compaction does not restart the count', async () => {
    const p = await running();
    for (let i = 0; i < 20; i++) await press();
    expect(h.beforeStep({ contextTokens: 10_000_000 })).toContain('compacted');
    for (let i = 0; i < 10; i++) await press();
    void press();
    await p.card();
    await p.send({ type: 'stop', sessionId: p.sessionId });
  });

  test('time spent on the card does not count against the task’s time limit', async () => {
    const limit = LIMITS.runDurationMs;
    Object.assign(LIMITS, { runDurationMs: 1_500 });
    try {
      const p = await running();
      const reported = report(1, 120);
      await p.card();
      await past(1_800);
      expect(p.state()?.session?.status).toBe('needs_attention');
      await p.answer('continue');
      expect(await reported).toMatchObject({ status: 'success' });
      await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));
      await p.send({ type: 'stop', sessionId: p.sessionId });
    } finally {
      Object.assign(LIMITS, { runDurationMs: limit });
    }
  });

  test('a sidebar closed on the card leaves it waiting for the reopened one', async () => {
    const p = await running();
    await fakeBrowser.tabs.update(p.tabId, { active: true });
    const reported = report(1, 120);
    await p.card();
    p.close();
    await past(DISCONNECT_SKEW_MS + 200);
    const again = p.reopen();
    await vi.waitFor(() => expect(again.state()?.session?.pendingAttention?.category).toBe('first_entry'));
    expect(await settled(reported)).toBe(false);
    expect(await again.respond(p.sessionId, 'continue')).toMatchObject({ ok: true });
    expect(await reported).toMatchObject({ status: 'success' });
    await again.send({ type: 'stop', sessionId: p.sessionId });
  });
});
