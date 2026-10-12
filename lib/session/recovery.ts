// Recovery summary for a fresh run after an interruption or a lost conversation (spec §11.2 step 7).
// Pure and bounded: the original task, the action journal (verified / failed / outcome unknown), and the
// recent conversation, as plain one-line items. It is evidence for the model, never a replay script:
// unfinished actions that are not safe to retry are marked DO NOT REPEAT (spec §11.2, A18).
// Only actions after the latest finish can be unfinished: that run observed the page and reported the result,
// and the run that finished was itself told about every earlier open action. Earlier ones are history.

import type { ActionRecord, ActivityEntry } from '../shared/types';

export const RECOVERY_MAX_CHARS = 5_000;
const TASK_MAX = 800;
const LINE_MAX = 280;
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
function one(text: string, max = LINE_MAX): string {
  const s = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const SETTLED_BY_FINISH = 'outcome not recorded at the time; the task was finished after it';

function action(a: ActionRecord, label = LABEL[a.status]): string {
  const where = a.target.url ? ` on ${one(a.target.url, 120)}` : '';
  const evidence = a.evidence ? `; evidence: ${one(a.evidence, 120)}` : '';
  return one(`${a.tool} ${a.argsSummary}${where} [${label}]${evidence}`);
}

/**
 * `activity` should reach back to the latest 'result' entry (the finish); without one, every open action
 * counts as unfinished, the safe side.
 */
export function buildRecoverySummary(
  input: { task: string | null; activity: ActivityEntry[]; actions: ActionRecord[] },
  maxChars = RECOVERY_MAX_CHARS,
): string {
  const lines = [`Original task: ${one(input.task ?? '(none recorded)', TASK_MAX)}`];
  const finishedAt = Math.max(-Infinity, ...input.activity.filter((e) => e.kind === 'result').map((e) => e.at));
  const open = (a: ActionRecord) => UNFINISHED.has(a.status) && a.createdAt > finishedAt;

  // First, so truncation never drops them: these are the actions that could be duplicated.
  const unfinished = input.actions.filter(open);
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
      lines.push(`- ${who}: ${one(text)}`);
    }
  }

  const settled = input.actions.filter((a) => !open(a));
  if (settled.length) {
    lines.push('', 'Earlier actions (oldest first):');
    if (settled.length > SETTLED_MAX) lines.push(`- (${settled.length - SETTLED_MAX} older actions omitted)`);
    for (const a of settled.slice(-SETTLED_MAX)) lines.push(`- ${action(a, UNFINISHED.has(a.status) ? SETTLED_BY_FINISH : undefined)}`);
  }
  if (!input.actions.length) lines.push('', 'No browser actions were recorded.');

  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 14)}\n…[truncated]` : text;
}
