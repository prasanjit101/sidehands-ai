// The debugger session behind recording (record and repeat design, sections 3, 4 and 6): a passive attach, the page
// listener in every frame, and its messages as events.

import { parseRecorded, type RecordedEvent } from '../session/recorded-steps';
import { diag } from '../shared/diag';
import { attachPassiveTarget, frameSessionIds } from './driver';
import { armRecorder, RECORDER_ACK, RECORDER_BINDING, RECORDER_STOP, RECORDER_WORLD } from './recorder-page';

/** A page under a dialog never answers; stopping does not wait for it longer than this. */
const STOP_WAIT_MS = 1_000;

export interface Recorder {
  stop(): Promise<void>;
}

export async function startRecorder(
  tabId: number,
  on: {
    event(e: RecordedEvent): void;
    /** `byUser`: the address bar, back or forward, not something the page did. */
    navigated(url: string, byUser: boolean): void;
    /** The debugger went away without stop(). */
    ended(): void;
  },
): Promise<Recorder> {
  /** The listener's execution contexts, one per document: where stop() removes it. */
  const contexts = new Map<string, { contextId: number; sessionId?: string }>();
  const arming = new Map<string | undefined, Promise<void>>();
  let started = false;
  let over = false;
  let path = '';

  const target = await attachPassiveTarget(tabId, (s) => {
    if (over) return;
    if (s.type === 'detached') {
      over = true;
      if (started) on.ended();
    } else if (s.type === 'navigated') {
      const next = URL.canParse(s.url) ? new URL(s.url).pathname : '';
      const moved = next !== path;
      path = next;
      if (!s.sameDocument || moved) on.navigated(s.url, s.userInitiated);
    }
  });
  path = URL.canParse(target.url) ? new URL(target.url).pathname : '';

  const arm = (sessionId?: string) => {
    let run = arming.get(sessionId);
    if (!run) arming.set(sessionId, (run = armRecorder((method, params) => target.send(method, params, sessionId))));
    return run;
  };
  // A frame that is gone again, or cannot run the listener, is not recorded; the rest of the tab is.
  const armFrame = (sessionId: string) => void arm(sessionId).catch(() => diag('cdp.recorder_frame_failed'));
  const forget = (sessionId: string | undefined) => {
    for (const [k, c] of contexts) if (c.sessionId === sessionId) contexts.delete(k);
  };
  const seen = (contextId: number, sessionId?: string) => contexts.set(`${sessionId ?? ''}:${contextId}`, { contextId, sessionId });
  const evaluate = (expression: string, c: { contextId: number; sessionId?: string }) =>
    target.send('Runtime.evaluate', { expression, contextId: c.contextId, silent: true }, c.sessionId).catch(() => {});

  target.on((method, p, sessionId) => {
    switch (method) {
      case 'Runtime.bindingCalled': {
        if (over || p.name !== RECORDER_BINDING) return;
        // Also how a document restored from the back/forward cache becomes known again.
        seen(p.executionContextId, sessionId);
        void evaluate(RECORDER_ACK, { contextId: p.executionContextId, sessionId });
        const e = parseRecorded(String(p.payload));
        if (e) on.event(e);
        return;
      }
      case 'Runtime.executionContextCreated':
        if (p.context?.name === RECORDER_WORLD) seen(p.context.id, sessionId);
        return;
      case 'Runtime.executionContextDestroyed':
        contexts.delete(`${sessionId ?? ''}:${p.executionContextId}`);
        return;
      case 'Runtime.executionContextsCleared':
        return forget(sessionId);
      case 'Target.attachedToTarget':
        if (!over && p.targetInfo?.type === 'iframe') armFrame(p.sessionId);
        return;
      case 'Target.detachedFromTarget':
        arming.delete(p.sessionId);
        return forget(p.sessionId);
    }
  });

  try {
    const main = arm();
    frameSessionIds(target).forEach(armFrame);
    await main;
    if (!target.attached) throw new Error('The debugger was detached from the tab');
  } catch (e) {
    over = true;
    await target.detach();
    throw e;
  }
  started = true;

  async function remove() {
    over = true;
    const removed = Promise.allSettled(arming.values()).then(() => Promise.all([...contexts.values()].map((c) => evaluate(RECORDER_STOP, c))));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([removed, new Promise((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
    clearTimeout(timer);
    await target.detach();
  }
  let stopping: Promise<void> | undefined;
  return {
    stop() {
      // After a detach nobody asked for there is nothing left to remove; the listeners end on their own.
      return (stopping ??= over ? Promise.resolve() : remove());
    },
  };
}
