// Sidebar side of the panel protocol (spec §6.1). One Port per sidebar view, named `panel:<tabId>`.
// The sidebar renders the worker's PanelState and sends commands; it never owns the agent loop, so a
// lost port only means reconnecting and taking the fresh 'state' snapshot (A10). Nothing is ever
// resent on reconnect: a task or answer in flight is reported as failed, never replayed (A03).

import { useState, useSyncExternalStore } from 'react';
import { LIMITS } from '../../lib/shared/limits';
import { PANEL_PORT_PREFIX, type PanelCommandBody, type PanelState } from '../../lib/shared/protocol';
import type { ActivityEntry } from '../../lib/shared/types';

/** The subset of a runtime Port the client uses (a real `browser.runtime.Port` satisfies it). */
export interface PortLike {
  postMessage(msg: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (msg: unknown) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}

export interface PanelView {
  state: PanelState | null;
  /** A 'state' snapshot arrived on the current port. */
  connected: boolean;
}

export type Send = (body: PanelCommandBody) => Promise<unknown>;

/** The steps recorded so far; `ended` when the recording stopped by itself. */
export interface RecordingSteps {
  steps: string;
  ended: boolean;
}

export const REPLY_TIMEOUT_MS = 30_000;

/**
 * The command may have reached the worker (lost connection, no reply in time): its outcome is unknown
 * until the next snapshot, so the UI must not offer to resend it as-is (A03).
 */
export class UncertainError extends Error {}
export const BACKOFF_MS = [200, 500, 1_000, 2_000, 5_000];

interface Pending {
  resolve(data: unknown): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class PanelClient {
  private port: PortLike | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<() => void>();
  private readonly recordingListeners = new Set<(ev: RecordingSteps) => void>();
  private view: PanelView = { state: null, connected: false };
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly tabId: number,
    private readonly connectPort: (name: string) => PortLike,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const port = this.port;
    this.port = null;
    try {
      port?.disconnect();
    } catch {
      // already gone
    }
    this.failPending('The sidebar was closed.');
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  onRecording = (fn: (ev: RecordingSteps) => void): (() => void) => {
    this.recordingListeners.add(fn);
    return () => void this.recordingListeners.delete(fn);
  };

  getSnapshot = (): PanelView => this.view;

  /** Sends one command with a fresh id; resolves with the reply's data or rejects with its error. */
  send: Send = (body) => {
    const port = this.port;
    if (!port) return Promise.reject(new Error('Not connected to the extension yet. Try again in a moment.'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UncertainError('The extension did not answer in time. Check the status before trying again.'));
      }, REPLY_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        port.postMessage({ ...body, id });
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('Lost the connection to the extension. Try again in a moment.'));
      }
    });
  };

  private connect(): void {
    this.retryTimer = null;
    if (!this.running) return;
    let port: PortLike;
    try {
      port = this.connectPort(PANEL_PORT_PREFIX + this.tabId);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.port = port;
    // Events from a superseded port are ignored.
    port.onMessage.addListener((msg) => {
      if (this.port === port) this.onEvent(msg);
    });
    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = null;
      // The worker may or may not have acted on these; the fresh snapshot shows what happened.
      this.failPending('Lost the connection to the extension. Check the status before trying again.');
      this.update({ ...this.view, connected: false });
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (!this.running || this.retryTimer) return;
    const delay = BACKOFF_MS[Math.min(this.attempts, BACKOFF_MS.length - 1)]!;
    this.attempts++;
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private onEvent(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const ev = msg as Record<string, unknown>;
    if (ev.type === 'state') {
      const state = ev.state as PanelState | undefined;
      // Only this tab's snapshot is ever rendered (spec §6.4: the sidebar is bound to its tab).
      if (!state || typeof state !== 'object' || state.tabId !== this.tabId) return;
      this.attempts = 0;
      this.update({ state, connected: true });
    } else if (ev.type === 'activity') {
      const state = this.view.state;
      if (!state || !Array.isArray(ev.entries)) return;
      const activity = upsertActivity(state.activity, ev.entries as ActivityEntry[], state.session?.sessionId);
      if (activity !== state.activity) this.update({ ...this.view, state: { ...state, activity } });
    } else if (ev.type === 'recording' && typeof ev.steps === 'string' && typeof ev.ended === 'boolean') {
      for (const fn of this.recordingListeners) fn({ steps: ev.steps, ended: ev.ended });
    } else if (ev.type === 'reply' && typeof ev.id === 'string') {
      const p = this.pending.get(ev.id);
      if (!p) return;
      this.pending.delete(ev.id);
      clearTimeout(p.timer);
      if (ev.ok === true) p.resolve(ev.data);
      else p.reject(new Error(typeof ev.error === 'string' && ev.error ? ev.error : 'Something went wrong.'));
    }
  }

  private failPending(message: string): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new UncertainError(message));
    }
    this.pending.clear();
  }

  private update(view: PanelView): void {
    this.view = view;
    for (const fn of this.listeners) fn();
  }
}

/**
 * Upsert streamed entries by id (protocol: "Upsert by `id`"). Entries for another session are
 * dropped; the next snapshot carries them if they belong here. Returns `list` itself when nothing
 * changed, so React skips the render.
 */
export function upsertActivity(
  list: ActivityEntry[],
  entries: ActivityEntry[],
  sessionId: string | undefined,
): ActivityEntry[] {
  const fresh = entries.filter((e) => e && typeof e.id === 'string' && sessionId !== undefined && e.sessionId === sessionId);
  if (!fresh.length) return list;
  const next = list.slice();
  const index = new Map(next.map((e, i) => [e.id, i]));
  for (const e of fresh) {
    const i = index.get(e.id);
    if (i === undefined) {
      index.set(e.id, next.length);
      next.push(e);
    } else {
      next[i] = e;
    }
  }
  return next.length > LIMITS.activityInState ? next.slice(-LIMITS.activityInState) : next;
}

export function usePanel(client: PanelClient): PanelView {
  return useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
}

/** One command button's in-flight flag and user-facing error. */
export function useCommand(send: Send) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (body: PanelCommandBody): Promise<{ ok: true; data: unknown } | { ok: false; uncertain: boolean }> => {
    setBusy(true);
    setError(null);
    try {
      return { ok: true, data: await send(body) };
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Something went wrong.');
      return { ok: false, uncertain: e instanceof UncertainError };
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, setError };
}

/** User-initiated file save through a temporary <a download> (spec §9.5.5); no downloads permission. */
export function downloadText(text: string, filename: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Dataset labels come from the model: keep them out of paths and control characters. */
export function safeFilename(label: string, ext: string): string {
  const base = label
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 80);
  return `${base || 'dataset'}.${ext}`;
}
