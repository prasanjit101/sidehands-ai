// Recovery summary for a fresh run after an interruption or a lost conversation (spec §11.2 step 7).
// Pure and bounded: the original task, the action journal (verified / failed / outcome unknown), and the
// recent conversation, as plain one-line items. It is evidence for the model, never a replay script:
// unfinished actions that are not safe to retry are marked DO NOT REPEAT (spec §11.2, A18).
// Only actions after the latest finish can be unfinished: that run observed the page and reported the result,
// and the run that finished was itself told about every earlier open action. Earlier ones are history. So are actions
// before the user's answer to a recovery card (a `reconciled` status entry): the user checked the page for them.

import { RECOVERY_MAX_CHARS } from '../shared/limits';
import type { ActionRecord, ActivityEntry } from '../shared/types';

const TASK_MAX = 800;
const LINE_MAX = 280;
const PROGRESS_MAX = 450;
const UNFINISHED_MAX = 12;
const SETTLED_MAX = 15;
const MESSAGES_MAX = 8;

const UNFINISHED: ReadonlySet<ActionRecord['status']> = new Set(['prepared', 'dispatched', 'uncertain']);
const LABEL: Record<ActionRecord['status'], string> = {
  prepared: 'about to run when the task stopped; may or may not have happened',
  dispatched: 'sent to the page; result never recorded',
  uncertain: 'uncertain outcome',
  verified: 'done, verified',
  failed: 'failed',
  cancelled: 'cancelled before it was sent',
};
const SPEAKER: Partial<Record<ActivityEntry['kind'], string>> = { user: 'User', assistant: 'Agent', result: 'Result', error: 'Error' };

/** One line of untrusted text: no control characters or newlines (no forged sections), bounded. */
export function oneLine(text: string, max = LINE_MAX): string {
  const s = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const SETTLED_BY_FINISH = 'outcome not recorded at the time; the task was finished after it';
const SETTLED_BY_USER = 'outcome not recorded at the time; the user checked the page after it, so do not repeat it unless asked';

function action(a: ActionRecord, label = LABEL[a.status]): string {
  const where = a.target.url ? ` on ${oneLine(a.target.url, 120)}` : '';
  const evidence = a.evidence ? `; evidence: ${oneLine(a.evidence, 120)}` : '';
  return oneLine(`${a.tool} ${a.argsSummary}${where} [${label}]${evidence}`);
}

const isFinish = (e: ActivityEntry) => e.kind === 'result';
const isReconciled = (e: ActivityEntry) => e.kind === 'status' && e.reconciled === true;
const latest = (activity: ActivityEntry[], settles: (e: ActivityEntry) => boolean) =>
  Math.max(-Infinity, ...activity.filter(settles).map((e) => e.at));

/**
 * Actions whose outcome is unknown: prepared, dispatched, or uncertain, and created after the latest finish ('result'
 * activity entry) or answered recovery card (`reconciled` status entry). `activity` should reach back to that entry;
 * without one, every open action counts as unfinished, the safe side.
 */
export function unfinishedActions(activity: ActivityEntry[], actions: ActionRecord[]): ActionRecord[] {
  const settledAt = latest(activity, (e) => isFinish(e) || isReconciled(e));
  return actions.filter((a) => UNFINISHED.has(a.status) && a.createdAt > settledAt);
}

/** One line for an unfinished action, for the recovery card (spec §11.2 step 6). */
export function actionLine(a: ActionRecord): string {
  return action(a);
}

export function buildRecoverySummary(
  input: { task: string | null; activity: ActivityEntry[]; actions: ActionRecord[] },
  maxChars = RECOVERY_MAX_CHARS,
): string {
  const lines = [`Original task: ${oneLine(input.task ?? '(none recorded)', TASK_MAX)}`];
  // Near the top, so truncation keeps it: where a long task goes on from. The row the tool wrote (spec §11.2).
  // A report from before the latest finish belongs to a task that is over.
  const reportedAfter = latest(input.activity, isFinish);
  const progress = input.activity.findLast((e) => e.at > reportedAfter && e.kind === 'tool' && e.tool === 'update_progress' && e.status === 'success');
  if (progress?.kind === 'tool') lines.push(`Latest progress the agent reported: ${oneLine(progress.summary, PROGRESS_MAX)}`);
  // First, so truncation never drops them: these are the actions that could be duplicated.
  const unfinished = unfinishedActions(input.activity, input.actions);
  const open = new Set(unfinished);
  if (unfinished.length) {
    lines.push('', 'Unfinished actions (outcome unknown; check the page before doing anything else):');
    if (unfinished.length > UNFINISHED_MAX) lines.push(`- (${unfinished.length - UNFINISHED_MAX} older unfinished actions omitted)`);
    for (const a of unfinished.slice(-UNFINISHED_MAX)) {
      const advice =
        a.retry === 'safe'
          ? 'safe to repeat if still needed'
          : 'DO NOT REPEAT until the page shows it did not happen; if that stays unclear, ask the user';
      lines.push(`- ${action(a)} => ${advice}`);
    }
  }

  const messages = input.activity.filter((e) => SPEAKER[e.kind]).slice(-MESSAGES_MAX);
  if (messages.length) {
    lines.push('', 'Recent conversation (oldest first):');
    for (const e of messages) {
      const text = 'text' in e ? e.text : '';
      const who = e.kind === 'user' && e.steering ? 'User (during the run)' : SPEAKER[e.kind];
      // A message's files are named, not inlined: a Resume may carry files and no text (spec §7.7).
      const files = e.kind === 'user' && e.files?.length ? ` (attached ${e.files.map((f) => f.name).join(', ')})` : '';
      lines.push(`- ${who}: ${oneLine(text + files)}`);
    }
  }

  const settled = input.actions.filter((a) => !open.has(a));
  if (settled.length) {
    const finishedAt = latest(input.activity, isFinish);
    const label = (a: ActionRecord) => (!UNFINISHED.has(a.status) ? undefined : a.createdAt <= finishedAt ? SETTLED_BY_FINISH : SETTLED_BY_USER);
    lines.push('', 'Earlier actions (oldest first):');
    if (settled.length > SETTLED_MAX) lines.push(`- (${settled.length - SETTLED_MAX} older actions omitted)`);
    for (const a of settled.slice(-SETTLED_MAX)) lines.push(`- ${action(a, label(a))}`);
  }
  if (!input.actions.length) lines.push('', 'No browser actions were recorded.');

  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 14)}\n…[truncated]` : text;
}
