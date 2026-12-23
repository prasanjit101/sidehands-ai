// Sidebar port client (spec §6.1, A03, A10): reply correlation, snapshot/activity handling, and
// reconnect without resending anything.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKOFF_MS, PanelClient, REPLY_TIMEOUT_MS, UncertainError, type PortLike } from '../../entrypoints/sidepanel/client';
import type { PanelState } from '../../lib/shared/protocol';
import type { ActivityEntry, SessionRecord } from '../../lib/shared/types';

class FakePort implements PortLike {
  sent: Record<string, unknown>[] = [];
  closed = false;
  private onMsg: ((m: unknown) => void)[] = [];
  private onDisc: (() => void)[] = [];
  constructor(readonly name: string) {}
  postMessage(m: unknown) {
    if (this.closed) throw new Error('Attempting to use a disconnected port object');
    this.sent.push(m as Record<string, unknown>);
  }
  disconnect() {
    this.closed = true;
  }
  onMessage = { addListener: (cb: (m: unknown) => void) => void this.onMsg.push(cb) };
  onDisconnect = { addListener: (cb: () => void) => void this.onDisc.push(cb) };
  emit(m: unknown) {
    for (const cb of this.onMsg) cb(m);
  }
  /** The worker side went away (worker restart). */
  drop() {
    this.closed = true;
    for (const cb of this.onDisc) cb();
  }
}

const TAB = 7;

function state(patch: Partial<PanelState> = {}): PanelState {
  return {
    tabId: TAB,
    session: { sessionId: 's1' } as SessionRecord,
    activity: [],
    datasets: [],
    earlier: [],
    recording: false,
    credentials: {
      gateway: { state: 'set', remembered: false, passkey: null },
      openrouter: { state: 'not_set', remembered: false, passkey: null },
      'opencode-go': { state: 'not_set', remembered: false, passkey: null },
    },
    models: [],
    lastModelId: null,
    otherRunning: null,
    infobarNoticeSeen: true,
    environmentError: null,
    ...patch,
  };
}

function entry(id: string, text: string, sessionId = 's1'): ActivityEntry {
  return { id, sessionId, runId: 'r1', at: 1, kind: 'assistant', text };
}

let ports: FakePort[];
let client: PanelClient;
const last = () => ports[ports.length - 1]!;

beforeEach(() => {
  vi.useFakeTimers();
  ports = [];
  client = new PanelClient(TAB, (name) => {
    const p = new FakePort(name);
    ports.push(p);
    return p;
  });
  client.start();
});

afterEach(() => {
  client.stop();
  vi.useRealTimers();
});

describe('PanelClient', () => {
  it('delivers recording events to whoever listens, and drops malformed ones', () => {
    const seen: unknown[] = [];
    const off = client.onRecording((ev) => seen.push(ev));
    last().emit({ type: 'recording', steps: 'Recorded steps', ended: false });
    last().emit({ type: 'recording', steps: 7, ended: false });
    last().emit({ type: 'recording', steps: 'x' });
    last().emit({ type: 'recording', steps: '', ended: true });
    off();
    last().emit({ type: 'recording', steps: 'late', ended: false });
    expect(seen).toEqual([
      { steps: 'Recorded steps', ended: false },
      { steps: '', ended: true },
    ]);
  });

  it("connects on its own tab's port and renders that tab's snapshot", () => {
    expect(last().name).toBe('panel:7');
    expect(client.getSnapshot()).toEqual({ state: null, connected: false });
    const seen = vi.fn();
    client.subscribe(seen);
    const s = state();
    last().emit({ type: 'state', state: s });
    expect(client.getSnapshot()).toEqual({ state: s, connected: true });
    expect(seen).toHaveBeenCalled();
  });

  it("never renders another tab's snapshot", () => {
    last().emit({ type: 'state', state: state({ tabId: 8 }) });
    expect(client.getSnapshot().state).toBeNull();
  });

  it('ignores malformed events', () => {
    const s = state();
    last().emit({ type: 'state', state: s });
    for (const bad of [null, 'state', 42, {}, { type: 'state' }, { type: 'activity', entries: 'x' }, { type: 'reply' }]) {
      expect(() => last().emit(bad)).not.toThrow();
    }
    expect(client.getSnapshot().state).toBe(s);
  });

  it('correlates replies by id: data resolves, an error rejects with its text, unknown ids are ignored', async () => {
    const a = client.send({ type: 'list_models', provider: 'gateway' });
    const b = client.send({ type: 'credential_lock', provider: 'gateway' });
    const [ca, cb] = last().sent;
    expect(ca).toMatchObject({ type: 'list_models', provider: 'gateway' });
    expect(cb).toMatchObject({ type: 'credential_lock', provider: 'gateway' });
    expect(ca!.id).not.toBe(cb!.id);

    last().emit({ type: 'reply', id: 'nope', ok: true, data: 'wrong' });
    last().emit({ type: 'reply', id: cb!.id, ok: false, error: 'Key is locked.' });
    last().emit({ type: 'reply', id: ca!.id, ok: true, data: ['m1'] });
    await expect(a).resolves.toEqual(['m1']);
    await expect(b).rejects.toThrow('Key is locked.');
  });

  it('times out a command that gets no reply and ignores the late reply', async () => {
    const p = client.send({ type: 'diagnostics_export' });
    const id = last().sent[0]!.id;
    vi.advanceTimersByTime(REPLY_TIMEOUT_MS);
    await expect(p).rejects.toThrow(/did not answer in time/);
    expect(() => last().emit({ type: 'reply', id, ok: true })).not.toThrow();
  });

  it('upserts activity by id and drops entries for another session', () => {
    last().emit({ type: 'state', state: state({ activity: [entry('a', 'one'), entry('b', 'two')] }) });
    last().emit({ type: 'activity', entries: [entry('a', 'one, updated'), entry('c', 'three'), entry('x', 'other', 's2')] });
    expect(client.getSnapshot().state!.activity.map((e) => [e.id, (e as { text: string }).text])).toEqual([
      ['a', 'one, updated'],
      ['b', 'two'],
      ['c', 'three'],
    ]);
  });

  it('reconnects after the worker restarts without resending anything, then takes the fresh snapshot', async () => {
    last().emit({ type: 'state', state: state() });
    const inFlight = client.send({ type: 'start', tabId: TAB, task: 'Fill the form', modelId: 'a/b' });
    const first = last();
    first.drop();
    await expect(inFlight).rejects.toThrow(/Lost the connection/);
    expect(client.getSnapshot().connected).toBe(false);
    expect(ports).toHaveLength(1);

    vi.advanceTimersByTime(BACKOFF_MS[0]!);
    expect(ports).toHaveLength(2);
    expect(last().name).toBe('panel:7');
    expect(last().sent).toEqual([]); // the task is never replayed (A03)

    const fresh = state({ activity: [entry('a', 'running')] });
    last().emit({ type: 'state', state: fresh });
    first.emit({ type: 'state', state: state({ activity: [] }) }); // a superseded port is ignored
    expect(client.getSnapshot()).toEqual({ state: fresh, connected: true });
  });

  it('backs off while the worker is unreachable and resets after a snapshot', () => {
    last().drop();
    vi.advanceTimersByTime(BACKOFF_MS[0]!);
    expect(ports).toHaveLength(2);
    last().drop();
    vi.advanceTimersByTime(BACKOFF_MS[0]!);
    expect(ports).toHaveLength(2); // second wait is longer
    vi.advanceTimersByTime(BACKOFF_MS[1]! - BACKOFF_MS[0]!);
    expect(ports).toHaveLength(3);

    last().emit({ type: 'state', state: state() });
    last().drop();
    vi.advanceTimersByTime(BACKOFF_MS[0]!);
    expect(ports).toHaveLength(4);
  });

  it('reports a command whose reply was lost as uncertain, never as a safe-to-resend failure (A03)', async () => {
    last().emit({ type: 'state', state: state() });
    const timedOut = client.send({ type: 'message', sessionId: 's1', generation: 1, text: 'also collect the price' });
    vi.advanceTimersByTime(REPLY_TIMEOUT_MS);
    await expect(timedOut).rejects.toBeInstanceOf(UncertainError);

    const rejected = client.send({ type: 'start', tabId: TAB, task: 'x', modelId: 'a/b' });
    last().emit({ type: 'reply', id: last().sent[1]!.id, ok: false, error: 'Another task is running.' });
    const err = await rejected.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UncertainError);

    const lost = client.send({ type: 'start', tabId: TAB, task: 'Fill the form', modelId: 'a/b' });
    last().drop();
    await expect(lost).rejects.toBeInstanceOf(UncertainError);

    const unsent = await client.send({ type: 'start', tabId: TAB, task: 'x', modelId: 'a/b' }).catch((e: unknown) => e);
    expect(unsent).not.toBeInstanceOf(UncertainError); // never left the sidebar
  });

  it('rejects sends while disconnected', async () => {
    last().drop();
    await expect(client.send({ type: 'list_models', provider: 'gateway' })).rejects.toThrow(/Not connected/);
  });

  it('stop() disconnects, fails pending commands, and never reconnects', async () => {
    const p = client.send({ type: 'list_models', provider: 'gateway' });
    const port = last();
    client.stop();
    expect(port.closed).toBe(true);
    await expect(p).rejects.toThrow();
    vi.advanceTimersByTime(60_000);
    expect(ports).toHaveLength(1);
  });
});
