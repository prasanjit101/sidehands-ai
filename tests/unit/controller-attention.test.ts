// SessionController at its boundaries: a sidebar port in, panel state and driver calls out. Only the outside
// world is faked (the debugger driver, the engine, the key vault, WebMCP detection, the first snapshot);
// the state machine, attention queue, tools wiring and IndexedDB store run for real.
// Regressions for reported bugs: stale dialog cards (spec §10, A17), popup answers reused for another popup
// (A17), and messages sent while a run is set up (spec §3.6, A47).

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { CdpListener, TabTarget, TargetSignal } from '../../lib/cdp/target';
import type { EngineTurnResult } from '../../lib/engine/types';
import { SessionController } from '../../lib/session/controller';
import type { PanelEvent, PanelState } from '../../lib/shared/protocol';
import type { ActivityEntry } from '../../lib/shared/types';

const h = vi.hoisted(() => ({
  inputs: [] as string[],
  attach: null as null | Promise<void>,
  signal: null as null | ((s: TargetSignal) => void),
  target: null as null | (TabTarget & { handleDialog: ReturnType<typeof vi.fn> }),
  listeners: new Set<(method: string, params: unknown) => void>(),
}));

vi.mock('../../lib/cdp/driver', async (orig) => ({
  ...(await orig<typeof import('../../lib/cdp/driver')>()),
  attachTabTarget: async (tabId: number, onSignal: (s: TargetSignal) => void) => {
    await h.attach;
    h.signal = onSignal;
    const t = {
      tabId,
      attached: true,
      documentEpoch: 1,
      mainFrameId: 'MAIN',
      url: 'https://shop.test/',
      send: async () => ({}),
      on: (l: CdpListener) => (h.listeners.add(l), () => void h.listeners.delete(l)),
      detach: async () => void (t.attached = false),
      handleDialog: vi.fn(async () => {}),
      expectNavigation: () => {},
      consoleEntries: () => [],
    };
    h.target = t as unknown as typeof h.target;
    return t;
  },
}));

vi.mock('../../lib/engine/fx', () => ({
  fxEngine: {
    id: 'fx',
    version: 'test',
    capabilities: { checkpoint: false, steer: true, imageToolResults: false },
    checkSupport: async () => {},
    listModels: async () => [],
    createConversation: async () => ({
      close: async () => {},
      startTurn: (input: string) => {
        h.inputs.push(input);
        let end!: (r: EngineTurnResult) => void;
        const result = new Promise<EngineTurnResult>((r) => (end = r));
        return { events: (async function* () { await result; })(), result, steer: async () => {}, cancel: () => end({ stopReason: 'cancelled' }) };
      },
    }),
  },
}));

vi.mock('../../lib/credentials/vault', () => ({
  vault: { getKey: async () => 'vck_test', state: async () => 'unlocked', remembered: async () => false },
}));
vi.mock('../../lib/webmcp/bridge', async (orig) => ({
  ...(await orig<typeof import('../../lib/webmcp/bridge')>()),
  detectWebMcp: async () => ({ available: false }),
}));
vi.mock('../../lib/cdp/snapshot', async (orig) => ({
  ...(await orig<typeof import('../../lib/cdp/snapshot')>()),
  inspectPage: async () => ({ text: '- heading "Shop"' }),
}));

const MODEL = 'openai/gpt-6.1-sol';
const URL0 = 'https://shop.test/';

beforeEach(() => {
  h.inputs = [];
  h.attach = null;
  h.signal = null;
  h.target = null;
  h.listeners.clear();
  // Startup reconciliation lists debugger targets; nothing stale here.
  vi.spyOn(fakeBrowser.debugger, 'getTargets').mockImplementation((async () => []) as never);
});

/** A sidebar for a fresh tab, talking to a fresh controller over a fake port (messages cloned like a real port). */
async function sidebar() {
  const tab = await fakeBrowser.tabs.create({ url: URL0 });
  const tabId = tab.id!;
  const c = new SessionController();
  const events: PanelEvent[] = [];
  let deliver: (m: unknown) => void = () => {};
  const port = {
    name: `panel:${tabId}`,
    sender: { id: browser.runtime.id, url: browser.runtime.getURL(`/sidepanel.html?tabId=${tabId}`) },
    onMessage: { addListener: (f: (m: unknown) => void) => void (deliver = f) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m: PanelEvent) => void events.push(structuredClone(m)),
    disconnect: () => {},
  };
  c.onConnect(port as never);
  let n = 0;
  const send = async (body: Record<string, unknown>) => {
    const id = `c${++n}`;
    deliver({ id, ...body });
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
  return { c, tabId, send, state, activity, start, respond };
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

describe('popup cards (A17)', () => {
  test('a second popup right after the first was answered still pauses with its own card', async () => {
    const p = await sidebar();
    const sessionId = await p.start('Sign in and pay');
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1));

    p.c.onTabCreated({ id: 9001, openerTabId: p.tabId, url: 'https://accounts.example/' } as never);
    await vi.waitFor(() => expect(p.state()?.session?.pendingAttention).toMatchObject({ category: 'popup', evidence: 'https://accounts.example/' }));
    expect(await p.respond(sessionId, 'completed')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(p.state()?.session?.status).toBe('running'));

    p.c.onTabCreated({ id: 9002, openerTabId: p.tabId, pendingUrl: 'https://pay.example/' } as never);
    await vi.waitFor(() =>
      expect(p.state()?.session).toMatchObject({ status: 'needs_attention', pendingAttention: { category: 'popup', evidence: 'https://pay.example/' } }),
    );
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
