// Recording in the worker (record and repeat design, sections 2 and 4): the one recording there can be, the steps it
// streams to the sidebar, and the check of their tidied version. All of it is in memory only: a restarted worker loses
// it, which is intended.

import { NO_ANSWER, startRecorder, type Recorder } from '../cdp/recorder';
import { diag, withoutAddresses } from '../shared/diag';
import { LIMITS } from '../shared/limits';
import { CUT, isFaithful, RecordedSteps } from './recorded-steps';

type EndReason = 'stopped' | 'detached' | 'panel_closed' | 'tab_closed' | 'start_failed';

interface Slot {
  tabId: number;
  /** The panels that last reported themselves visible; steps are taken only while there is one (section 4). */
  visible: Set<object>;
  steps: RecordedSteps | null;
  /** Null when it was ended before the debugger was asked for. */
  started: Promise<Recorder | null>;
  ending?: Promise<void>;
  /** The panel or tab is gone: the steps go with it. */
  lost?: boolean;
}

const textOf = (steps: RecordedSteps | null) => (steps?.count ? steps.text() : '');

export class Recording {
  private slot: Slot | null = null;
  /** The steps of each tab's last recording, for a Stop that comes after it ended by itself. */
  private readonly finished = new Map<number, string>();

  constructor(
    private readonly on: {
      steps(tabId: number, ev: { steps: string; ended: boolean }): void;
      /** Whether a tab is recorded changed. */
      changed(): void;
    },
  ) {}

  get busy(): boolean {
    return this.slot !== null;
  }

  isRecording(tabId: number): boolean {
    return this.slot?.tabId === tabId;
  }

  /**
   * Takes the slot at once, then waits for `ready`, which gives the tab's address. `view`: the panel that asked, visible
   * until it says otherwise.
   */
  start(tabId: number, view: object, ready: () => Promise<string>): Promise<void> {
    if (this.slot) {
      throw new Error(this.slot.tabId === tabId ? 'This tab is already being recorded.' : 'Another tab is being recorded. Stop that recording first.');
    }
    const slot = { tabId, visible: new Set([view]), steps: null } as Slot;
    this.slot = slot;
    this.finished.delete(tabId);
    this.on.changed();
    slot.started = this.open(slot, ready);
    return slot.started.then(
      () => {},
      async (e) => {
        await this.end(slot, 'start_failed');
        throw e;
      },
    );
  }

  private async open(slot: Slot, ready: () => Promise<string>): Promise<Recorder | null> {
    const url = await ready();
    if (slot.ending) return null;
    const steps = (slot.steps = new RecordedSteps(url));
    const take = (record: () => void) => {
      if (slot.ending || !slot.visible.size) return;
      record();
      this.on.steps(slot.tabId, { steps: textOf(steps), ended: false });
    };
    try {
      const recorder = await startRecorder(slot.tabId, {
        event: (e) => take(() => steps.add(e)),
        navigated: (to, byUser) => take(() => steps.navigated(to, byUser)),
        ended: () => void this.end(slot, 'detached'),
      });
      diag('recording.start', { tabId: slot.tabId });
      return recorder;
    } catch (e) {
      diag('recording.refused', { message: withoutAddresses(String((e as Error | null)?.message)).slice(0, 200) });
      throw new Error((e as Error | null)?.message === NO_ANSWER ? NO_ANSWER : 'This page can’t be recorded (a browser page, another debugger, or a closed tab).');
    }
  }

  /** Stops the recorder, as soon as it has started, and only then frees the slot. */
  private end(slot: Slot, reason: EndReason): Promise<void> {
    return (slot.ending ??= (async () => {
      const recorder = await slot.started.catch(() => null);
      await recorder?.stop().catch((e) => diag('recording.stop_failed', { error: String((e as Error | null)?.name) }));
      const steps = textOf(slot.steps);
      if (!slot.lost) this.finished.set(slot.tabId, steps);
      this.slot = null;
      diag('recording.end', { reason, steps: slot.steps?.count ?? 0 });
      this.on.changed();
      if (reason === 'detached') this.on.steps(slot.tabId, { steps, ended: true });
    })());
  }

  /** Done or Cancel: the steps of the tab's recording, the running one or the last. */
  async stop(tabId: number): Promise<string> {
    if (this.slot?.tabId === tabId) await this.end(this.slot, 'stopped');
    return this.finished.get(tabId) ?? '';
  }

  /** The tab, or the last panel of it, is gone. */
  drop(tabId: number, reason: 'panel_closed' | 'tab_closed'): void {
    this.finished.delete(tabId);
    if (this.slot?.tabId !== tabId) return;
    this.slot.lost = true;
    void this.end(this.slot, reason);
  }

  setVisible(tabId: number, view: object, visible: boolean): void {
    if (this.slot?.tabId !== tabId) return;
    if (visible) this.slot.visible.add(view);
    else this.slot.visible.delete(view);
  }

  /** A panel that disconnected shows nothing any more. */
  forget(view: object): void {
    this.slot?.visible.delete(view);
  }
}

/** The tidied steps from `request`, or why the recorded ones stay (section 2). */
export async function tidySteps(recorded: string, request: (signal: AbortSignal) => Promise<string>): Promise<string> {
  const signal = AbortSignal.timeout(LIMITS.tidyTimeoutMs);
  let reply: string;
  try {
    reply = await request(signal);
  } catch (e) {
    throw signal.aborted ? new Error('The model took too long, so the recorded steps were kept.') : e;
  }
  let text = reply.trim().replace(/^```[^\n]*\n([\s\S]*?)\n\s*```$/, '$1').trim();
  // The notice of a cut recording is the host's to keep, whatever the model did with it: a cut routine never looks whole.
  const cut = recorded.trimEnd().endsWith(CUT);
  if (cut) text = text.split('\n').filter((l) => l.trim() !== CUT).join('\n').trim();
  const faithful = isFaithful(recorded, text);
  if (cut) text = `${text}\n${CUT}`;
  if (!faithful || text.length > LIMITS.recordedStepsMax) throw new Error('The model changed the steps, so the recorded ones were kept.');
  return text;
}
