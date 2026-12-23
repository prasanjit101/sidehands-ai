// Recording as the message box sees it (record and repeat design, sections 1, 2 and 4): the steps arrive in the box as
// they happen, Done has them tidied, and the worker is told while the box is out of view. The Composer draws the rest.

import { useEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { PanelCommandBody } from '../../lib/shared/protocol';
import { UncertainError, type PanelClient } from './client';

const RECORDING_LINE = 'Recording this tab. Done sends these steps to your model provider to tidy them up.';
const TIDYING = 'Tidying up steps…';

/** A line under the box; `quiet` ones are only said to screen readers, the box showing the change itself. */
export interface Line {
  text: string;
  quiet?: boolean;
}

interface Take {
  /** What the box held before, kept exactly. */
  base: string;
  /** The steps as last streamed. */
  steps: string;
  wasRecorded: boolean;
  sessionId: string | null;
  /** `record_start` has been sent: events from here on are this recording's. */
  asked: boolean;
  /** Whether the worker started it. */
  started: Promise<boolean>;
}

/** The box with the steps below what was typed; `caret` is the empty line for what to do with them (section 1). */
function layout(base: string, steps: string): { value: string; caret: number } {
  if (!steps) return { value: base, caret: base.length };
  return { value: base ? `${base}\n\n${steps}` : `\n${steps}`, caret: base ? base.length + 1 : 0 };
}

/** The last place where `steps` stand unchanged on lines of their own (a new recording goes at the end), or -1. */
function findSteps(value: string, steps: string): number {
  for (let at = value.lastIndexOf(steps); at >= 0; at = at ? value.lastIndexOf(steps, at - 1) : -1) {
    const end = at + steps.length;
    if ((at === 0 || value[at - 1] === '\n') && (end === value.length || value[end] === '\n')) return at;
  }
  return -1;
}

const STEP_LINE = /^\s*\d+\. \S/;

export function useRecording(p: {
  client: PanelClient;
  tabId: number;
  /** The model that tidies: the session's own, otherwise the one chosen in the box. */
  modelId: string;
  sessionId: string | null;
  /** The worker's snapshot, for a reconnect: is it still recording, and is there a connection. */
  recording: boolean;
  connected: boolean;
  /** The conversation is not the view shown: that ends a recording. */
  left: boolean;
  /** The sidebar is shown over another tab: steps are not taken (section 4). */
  offscreen: boolean;
  input: RefObject<HTMLTextAreaElement | null>;
  /** The box's buttons: focus on one that is about to go moves to the box. */
  actions: RefObject<HTMLElement | null>;
  setText(value: string): void;
  setError(message: string | null): void;
}) {
  const [phase, setPhase] = useState<'off' | 'starting' | 'on'>('off');
  const [line, setLine] = useState<Line | null>(null);
  const done = useRef<HTMLButtonElement>(null);
  const take = useRef<Take | null>(null);
  /** Moves on when a tidied text no longer has a place: a send, an emptied box, a new recording. */
  const epoch = useRef(0);
  /** The box holds recorded steps, so the message says so (section 5). */
  const recorded = useRef(false);
  /**
   * Every numbered step line the box has been given. The mark goes with an emptied box, while cut and paste or an undo
   * can bring the steps back: the text itself then says that it is a recording.
   */
  const stepLines = useRef(new Set<string>());
  /** A tidied text that waits until the editor can take it. */
  const held = useRef<{ mine: number; from: string; to: string } | null>(null);
  const replacing = useRef(false);
  const composing = useRef(false);
  /** The last `record_stop`: the next start waits for it, so it does not find the tab still being recorded. */
  const stopping = useRef<Promise<unknown>>(Promise.resolve());
  const [letting, setLetting] = useState(false);
  const latest = useRef(p);
  latest.current = p;

  const send = (body: PanelCommandBody) => latest.current.client.send(body);
  const box = () => latest.current.input.current!;
  const stop = () => {
    const reply = send({ type: 'record_stop', tabId: latest.current.tabId });
    setLetting(true);
    stopping.current = reply.catch(() => {}).finally(() => setLetting(false));
    return reply as Promise<{ steps: string }>;
  };
  const reportVisible = () => {
    if (!take.current?.asked) return;
    const visible = !latest.current.offscreen && document.visibilityState === 'visible';
    void send({ type: 'record_visible', tabId: latest.current.tabId, visible }).catch(() => {});
  };

  const remember = (steps: string) => {
    for (const l of steps.split('\n')) if (STEP_LINE.test(l)) stepLines.current.add(l);
  };

  const show = (value: string, caret = value.length) => {
    flushSync(() => latest.current.setText(value));
    box().setSelectionRange(caret, caret);
  };

  /**
   * Puts `to` where `from` stands, leaving cursor, selection and focus where the user has them. With `undoable` it goes
   * through the editor, so that Cmd/Ctrl+Z brings `from` back. False when `from` no longer stands there.
   */
  const replace = (from: string, to: string, undoable: boolean): boolean => {
    const el = box();
    const at = findSteps(el.value, from);
    if (at < 0) return false;
    const { selectionStart, selectionEnd, scrollTop, value } = el;
    const moved = (i: number) => (i <= at ? i : i >= at + from.length ? i + to.length - from.length : Math.min(i, at + to.length));
    const focused = document.activeElement;
    replacing.current = true;
    let done = false;
    if (undoable) {
      el.focus({ preventScroll: true });
      // A box that is not on screen takes no focus, and the command would then type into something else.
      if (document.activeElement === el) {
        el.setSelectionRange(at, at + from.length);
        done = document.execCommand('insertText', false, to);
      }
    }
    if (!done) flushSync(() => latest.current.setText(value.slice(0, at) + to + value.slice(at + from.length)));
    replacing.current = false;
    el.setSelectionRange(moved(selectionStart), moved(selectionEnd));
    el.scrollTop = scrollTop;
    if (document.activeElement !== focused) {
      // Blurred first: what had the focus may be gone from view, and would not take it back.
      el.blur();
      if (focused instanceof HTMLElement && focused !== document.body) focused.focus({ preventScroll: true });
    }
    return true;
  };

  const tidy = async (steps: string, mine: number, modelId: string) => {
    setLine({ text: TIDYING });
    let tidied: string;
    try {
      ({ steps: tidied } = (await send({ type: 'tidy_steps', tabId: latest.current.tabId, steps, modelId })) as { steps: string });
    } catch {
      if (mine === epoch.current) setLine({ text: 'The steps couldn’t be tidied up, so they’re kept as recorded.' });
      return;
    }
    if (mine !== epoch.current) return;
    held.current = { mine, from: steps, to: tidied };
    putTidied();
  };

  /**
   * Puts a held tidy text in once the box is on screen, so that it goes through the editor and can be undone, and no
   * input method is composing, whose composition it would end. What it needs of the box is checked then.
   */
  const putTidied = () => {
    const h = held.current;
    if (!h) return;
    if (h.mine !== epoch.current) return void (held.current = null);
    const { left, offscreen } = latest.current;
    if (left || offscreen || composing.current || document.visibilityState !== 'visible') return;
    held.current = null;
    if (!replace(h.from, h.to, true)) return setLine({ text: 'You changed the steps, so they were not tidied up.' });
    remember(h.to);
    setLine({ text: 'Steps tidied up.', quiet: true });
  };

  /**
   * The recording is over and its steps stay in the box. `how`: 'done' tidies them, 'keep' ends it as recorded, and
   * 'ended' is for one the worker no longer has.
   */
  const finish = async (how: 'done' | 'keep' | 'ended', steps?: string) => {
    const t = take.current;
    if (!t) return;
    take.current = null;
    const mine = epoch.current;
    const modelId = latest.current.modelId;
    const reply = how === 'ended' || !t.asked ? null : stop();
    reply?.catch(() => {});
    const shown = steps ?? t.steps;
    const hadFocus = how === 'done' || !!latest.current.actions.current?.contains(document.activeElement);
    const { value, caret } = layout(t.base, shown);
    flushSync(() => setPhase('off'));
    show(value, caret);
    if (hadFocus) box().focus();
    recorded.current = !!shown || t.wasRecorded;
    remember(shown);
    const nothing = { text: 'Nothing was recorded.' };
    const kept = { text: 'Recording stopped. The steps are as recorded.' };
    setLine(how === 'done' ? (shown ? { text: TIDYING } : null) : shown ? kept : nothing);

    // The reply has the last word on the steps: one may still have been on its way when the button was pressed.
    let last = shown;
    try {
      if (reply) last = (await t.started) ? (await reply).steps : '';
    } catch (e) {
      if (mine !== epoch.current) return;
      setLine(shown ? kept : null);
      latest.current.setError(e instanceof Error ? e.message : 'Something went wrong.');
      return;
    }
    if (mine !== epoch.current) return;
    if (last && last !== shown) {
      if (shown) {
        if (!replace(shown, last, false)) return setLine({ text: 'You changed the steps, so they were not tidied up.' });
      } else {
        const now = box();
        const at = now.selectionStart;
        show(now.value ? `${now.value}\n\n${last}` : `\n${last}`, at);
        recorded.current = true;
      }
      remember(last);
    }
    if (!last && !shown) return setLine(nothing);
    if (how === 'done') await tidy(last || shown, mine, modelId);
  };

  const start = () => {
    if (take.current) return;
    const mine = ++epoch.current;
    const base = box().value;
    const t: Take = { base, steps: '', wasRecorded: recorded.current, sessionId: latest.current.sessionId, asked: false, started: Promise.resolve(false) };
    take.current = t;
    latest.current.setError(null);
    setLine(null);
    flushSync(() => setPhase('starting'));
    done.current?.focus();
    t.started = (async () => {
      await stopping.current;
      if (take.current !== t) return false; // cancelled before it was asked for
      const reply = send({ type: 'record_start', tabId: latest.current.tabId });
      t.asked = true;
      reportVisible();
      try {
        await reply;
        if (take.current === t) setPhase('on');
        return true;
      } catch (e) {
        // No reply: it may be recording all the same. A refusal must not stop what another view records.
        if (e instanceof UncertainError) void stop().catch(() => {});
        if (take.current === t) {
          take.current = null;
          const hadFocus = !!latest.current.actions.current?.contains(document.activeElement);
          flushSync(() => setPhase('off'));
          show(t.base);
          if (hadFocus) box().focus();
        }
        if (mine === epoch.current) {
          setLine(null);
          latest.current.setError(e instanceof Error ? e.message : 'Something went wrong.');
        }
        return false;
      }
    })();
  };

  const cancel = () => {
    const t = take.current;
    if (!t) return;
    take.current = null;
    epoch.current++;
    if (t.asked) void stop().catch(() => {});
    flushSync(() => setPhase('off'));
    show(t.base);
    box().focus();
    recorded.current = t.wasRecorded;
    setLine({ text: 'Recording cancelled.', quiet: true });
  };

  useEffect(
    () =>
      latest.current.client.onRecording(({ steps, ended }) => {
        const t = take.current;
        if (!t?.asked) return;
        if (ended) return void finish('ended', steps);
        t.steps = steps;
        setPhase('on');
        flushSync(() => latest.current.setText(layout(t.base, steps).value));
        box().scrollTop = box().scrollHeight;
      }),
    [],
  );

  // finish() renders at once, which React does not allow from inside an effect: hence the microtask.
  const later = (how: 'keep' | 'ended') => queueMicrotask(() => void finish(how));

  useEffect(() => {
    if (p.left) later('keep');
  }, [p.left]);

  // The box may be on screen again. From a microtask, for the reason above.
  useEffect(() => queueMicrotask(putTidied), [p.left, p.offscreen]);

  useEffect(() => {
    if (take.current && take.current.sessionId !== p.sessionId) later('keep');
  }, [p.sessionId]);

  // A reconnect: the worker may have lost the recording, and the new port has not said that it is on screen.
  const wasConnected = useRef(p.connected);
  useEffect(() => {
    const again = p.connected && !wasConnected.current;
    wasConnected.current = p.connected;
    if (again && take.current && !latest.current.recording) later('ended');
    else if (again) reportVisible();
  }, [p.connected]);

  useEffect(() => {
    if (phase === 'off') return;
    reportVisible();
    const newest = () => void (box().scrollTop = box().scrollHeight);
    window.addEventListener('resize', newest);
    document.addEventListener('visibilitychange', reportVisible);
    return () => {
      window.removeEventListener('resize', newest);
      document.removeEventListener('visibilitychange', reportVisible);
    };
  }, [phase, p.offscreen]);

  useEffect(() => {
    const el = box();
    const begin = () => void (composing.current = true);
    const end = () => {
      composing.current = false;
      setTimeout(putTidied); // after the composed text is in
    };
    el.addEventListener('compositionstart', begin);
    el.addEventListener('compositionend', end);
    document.addEventListener('visibilitychange', putTidied);
    return () => {
      el.removeEventListener('compositionstart', begin);
      el.removeEventListener('compositionend', end);
      document.removeEventListener('visibilitychange', putTidied);
      // The box is going away, and a recording with it.
      if (take.current?.asked) void stop().catch(() => {});
      take.current = null;
      epoch.current++;
    };
  }, []);

  return {
    active: phase !== 'off',
    /** The worker has not yet let go of this view's last recording: it may still say the tab is recorded. */
    stopping: letting,
    line: phase === 'off' ? line : { text: phase === 'on' ? RECORDING_LINE : 'Starting to record…' },
    done,
    start,
    finish: () => void finish('done'),
    cancel,
    /** The user changed the box. */
    edited(value: string) {
      if (replacing.current) return;
      if (!value) {
        epoch.current++;
        recorded.current = false;
        setLine(null);
      } else setLine((cur) => (cur?.text === TIDYING ? cur : null));
    },
    /**
     * The box, holding `text`, was sent: returns whether that is a recording (edited steps are still marked), and how to
     * put the mark back after a refusal.
     */
    sent(text: string) {
      const marked = recorded.current;
      epoch.current++;
      recorded.current = false;
      setLine(null);
      return {
        recorded: marked || text.split('\n').some((l) => stepLines.current.has(l)),
        putBack: () => void (recorded.current = marked),
      };
    },
  };
}
