// The debugger session behind recording (record and repeat design, sections 3, 4 and 6): a passive attach, the page
// listener in every frame, and its messages as events.

import { parseRecorded, type RecordedEvent } from '../session/recorded-steps';
import { diag } from '../shared/diag';
import { attachPassiveTarget, frameSessionIds } from './driver';
import { armRecorder, RECORDER_ACK, RECORDER_BINDING, RECORDER_STOP, RECORDER_WORLD } from './recorder-page';
import type { CdpListener, TabTarget, TargetSignal } from './target';

/** A page under a dialog never answers; stopping does not wait for it longer than this. */
const STOP_WAIT_MS = 1_000;
/** Nor does starting, which gives up after this. */
const START_WAIT_MS = 5_000;
/** A new address this soon after something done in the page is what that did. */
const RESULT_WAIT_MS = 2_000;
export const NO_ANSWER = 'The page did not answer. Close any dialog it is showing and try again.';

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
  let lastEvent = -Infinity;
  /** Set by stop(): every listener known now or showing up later is told to stop. */
  let stops: Promise<unknown>[] | undefined;
  const report = (e: RecordedEvent) => {
    lastEvent = Date.now();
    on.event(e);
  };
  let target: TabTarget | undefined;
  const onSignal = (s: TargetSignal) => {
    if (over) return;
    if (s.type === 'detached') {
      over = true;
      if (started) on.ended();
    } else if (s.type === 'navigated') {
      const next = URL.canParse(s.url) ? new URL(s.url).pathname : '';
      const moved = next !== path;
      path = next;
      // ponytail: a page's own history.back() looks like the browser's button, so the time decides. The user pressing
      // Back or typing an address within that time of their last step reads as its result, and a page that navigates
      // by itself later as the user's. The navigation's initiator would tell them apart; the debugger does not say it.
      if (!s.sameDocument || moved) on.navigated(s.url, s.userInitiated && Date.now() - lastEvent >= RESULT_WAIT_MS);
    } else if (s.type === 'popup') {
      report({ kind: 'unrecorded', what: 'new tab' });
    }
  };

  const arm = (sessionId?: string) => {
    let run = arming.get(sessionId);
    if (!run) arming.set(sessionId, (run = armRecorder((method, params) => target!.send(method, params, sessionId))));
    return run;
  };
  // A frame that is gone again, or cannot run the listener, is not recorded; the rest of the tab is.
  const armFrame = (sessionId: string) => void arm(sessionId).catch(() => diag('cdp.recorder_frame_failed'));
  const forget = (sessionId: string | undefined) => {
    for (const [k, c] of contexts) if (c.sessionId === sessionId) contexts.delete(k);
  };
  const seen = (contextId: number, sessionId?: string) => {
    const c = { contextId, sessionId };
    contexts.set(`${sessionId ?? ''}:${contextId}`, c);
    stops?.push(evaluate(RECORDER_STOP, c));
  };
  const evaluate = (expression: string, c: { contextId: number; sessionId?: string }) =>
    target!.send('Runtime.evaluate', { expression, contextId: c.contextId, silent: true }, c.sessionId).catch(() => {});

  const onCdp: CdpListener = (method, p, sessionId) => {
    switch (method) {
      case 'Runtime.bindingCalled': {
        if (p.name !== RECORDER_BINDING) return;
        // Also how a document restored from the back/forward cache becomes known again.
        seen(p.executionContextId, sessionId);
        if (over) return;
        void evaluate(RECORDER_ACK, { contextId: p.executionContextId, sessionId });
        const e = parseRecorded(String(p.payload));
        if (e) report(e);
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
  };

  let gaveUp = false;
  async function begin() {
    const attached = await attachPassiveTarget(tabId, onSignal);
    target = attached;
    if (gaveUp) return attached.detach();
    path = URL.canParse(attached.url) ? new URL(attached.url).pathname : '';
    attached.on(onCdp);
    const main = arm();
    frameSessionIds(attached).forEach(armFrame);
    await main;
    if (!attached.attached) throw new Error('The debugger was detached from the tab');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      gaveUp = true;
      reject(new Error(NO_ANSWER));
    }, START_WAIT_MS);
  });
  try {
    await Promise.race([begin(), tooLong]);
  } catch (e) {
    over = true;
    // Still attaching: there is no target to detach yet, and detaching the tab ends the commands that wait.
    if (target) await target.detach();
    else if (gaveUp) await browser.debugger.detach({ tabId }).catch(() => {});
    throw e;
  } finally {
    clearTimeout(timer);
  }
  started = true;

  async function remove() {
    over = true;
    // At once, not after every frame has armed: one that never answers must not keep the others listening.
    stops = [...contexts.values()].map((c) => evaluate(RECORDER_STOP, c));
    const removed = Promise.allSettled(arming.values()).then(() => Promise.all(stops!));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([removed, new Promise((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
    clearTimeout(timer);
    await target!.detach();
  }
  let stopping: Promise<void> | undefined;
  return {
    stop() {
      // After a detach nobody asked for there is nothing left to remove; the listeners end on their own.
      return (stopping ??= over ? Promise.resolve() : remove());
    },
  };
}
