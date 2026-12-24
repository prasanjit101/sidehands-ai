# Auto-compact and continue

Status: approved 2026-12-24. Build this before [record and repeat](2026-12-24-record-and-repeat-design.md),
which depends on it.

**(my call)** marks a proposal the user has not decided on.

## Why

Repeating a routine over many entries runs into the per-turn limits (300 actions, 150 model requests, 30 minutes) and
fills the model's context. Today either one ends the task. The agent should shrink its own conversation and carry on, but
never keep spending the user's key when it is getting nowhere.

## Goals

- A task over hundreds of items finishes without the user pressing Resume.
- What the user wrote survives any number of compactions word for word.
- After a compaction the agent knows which item is next.
- A stuck task still stops.

Not goals: provider-native compaction, a user-facing setting, new cards for limits.

It has failed if a compaction makes the agent redo or skip an item, or if a stuck task keeps spending unattended.

## How it works today

- `lib/engine/ai-sdk.ts` owns the history and the step loop. It drops old screenshots before each step, and old tool
  results only after the provider refuses the prompt as too long (413).
- `/compact` works between turns only and replaces everything, the user's messages included, with a short summary.
- `TurnBudget` in `lib/session/controller.ts` counts actions and requests. Reaching a limit fails the run; Resume starts a
  new conversation from a recovery summary.

## Approaches

| | Approach | Trade-off |
| --- | --- | --- |
| **A (picked)** | Compact between two steps of the running turn | The task stays `running`, so task approvals and the debugger attachment survive. One new hook in the engine adapter |
| B | End the turn, compact, start a new one | Reuses `/compact` as it is, but ends approvals and shows the task as idle each time |
| C | The provider's own compaction | Least code, but differs per provider and cannot guarantee what is kept |

## Design

### 1. When

Before every model request the engine calls a synchronous host hook, `beforeStep({ contextTokens })`. The host returns
either nothing, or a short note, which means "compact now and end with this note".

| Trigger | Condition | Effect |
| --- | --- | --- |
| Context | The last request's input + output tokens reach 40% of the model's window, at most 400,000 | Compact |
| Limit | 80% of a limit is used (240 actions, 120 requests, 24 minutes) **and** progress was made (section 3) | Reset the limits, then compact |

- At a limit without progress, nothing new happens: the task runs on to today's hard limit and ends with Resume. A long
  task that reports no progress therefore behaves exactly as it does now.
- At most 10 automatic continues per user message **(my call)**, then the hard limit applies. That is roughly 1,300
  requests, or very roughly 200 items of a five-step routine.
- The context trigger waits until the conversation has grown by half the trigger size since the last attempt, successful
  or not. Otherwise a small model with a large page would compact, and pay, every few steps.
- Reset the limits **before** compacting: the summary is a request too. A failed summary does not undo the reset.
- Time spent waiting for the user does not count toward the time limit. This also fixes a fault in today's timer, which
  can end a task moments after a slow answer.
- Neither trigger applies once the agent has called `finish`.
- Window sizes: OpenRouter and OpenCode Go models already carry theirs. Add them to the five curated Gateway models (all at
  least 1M). Other Gateway IDs count as 200,000 **(my call)**, so they compact at 80,000: early, but safe.

**Cost.** Every request resends the conversation. At an average of 200,000 tokens, 1,300 requests send about 260 million
input tokens, though providers discount the cached part. The 40% and 400,000 are constants in `lib/shared/limits.ts`;
lowering them is the main way to make long runs cheaper. Decide after the first real run.

### 2. What is kept

| Part | Treatment |
| --- | --- |
| First message (task, recorded steps, attachments, first page observation) | Unchanged |
| The user's later messages, steering included | Word for word, grouped as "sent during the work summarized below" |
| Everything else before the last steps, an earlier summary included | One model-written summary |
| The last 6 steps | Unchanged |
| Host note | New each time: the last progress note, actions whose outcome was unclear, and "call inspect_page before the next action" |

- **Only real user messages are kept.** Host notes and screenshot placeholders also have the `user` role today, so tag the
  user's when they are added.
- The summary must say which of the user's messages were one-off and already handled. "Skip this one", sent at item 12,
  must not read as an instruction at item 48. It quotes corrections given in answers exactly, and never repeats
  passwords or codes.
- A step is an assistant message with its tool results. Never split one: providers reject a result without its call.
- When the host asks for a compaction it also clears `refs.last`. Actions report only what changed since the last snapshot,
  and that snapshot may be summarized away; cleared, the next report is a full one.
- `/compact` uses the same layout without the host note, and is not subject to the growth rule.

**The summary request** sends the whole history with the same instructions and tools, tool use switched off, and a final
"summarize now" message. That keeps the cached prefix and avoids histories some providers refuse. Raise the output cap from
1,500 to 16,000 tokens (never more than the model's own limit): models that think count their thinking against it. Reject an empty or cut-off summary. On failure, keep the history and carry on.

### 3. Progress

One new host tool, `update_progress`:

| Field | Meaning |
| --- | --- |
| `done` | Items, or parts of a long task, handled and verified so far. Includes ones found already done |
| `total` | How many in all, when known |
| `note` | At most 400 characters: last item, next item, and the names of any skipped |

- **Progress was made** when `done` is higher than at the last limit trigger. Skipped items do not raise it, so a stretch
  of failures does not count.
- The latest report is held in memory for the host note. Its tool row ("47 of 120 done…") is saved in the activity log
  like any other, and Resume reads the latest one from there. No new stored field.
- It touches nothing on the page: no approval, no journal entry, not counted as an action.
- The full list of items is not stored. After a compaction the agent reads the page again and continues from the note.
- The number is the model's claim, so the instructions tell it to check that an item is not already done before acting.

### 4. Saved answers

The saved copy of a conversation (`checkpoint()`) includes what the user typed in answer to `request_user_input`, which can
be a password or a code. Nothing reads that copy yet. Replace those answers with a placeholder when saving it.

The saved copy was dropped altogether on 2026-12-24 (spec §7.6).

### 5. Code changes

| Where | Change |
| --- | --- |
| `lib/engine/types.ts` | `beforeStep` in the conversation config; a way to mark steering as the host's |
| `lib/engine/ai-sdk.ts` | One compaction function for the loop and `/compact`; remember the last request's tokens; Stop cancels a summary; its tokens count as usage; placeholder for answers in checkpoints |
| `lib/session/controller.ts` | The hook, limit reset, paused time, latest progress, unclear outcomes |
| `lib/tools/index.ts`, `context.ts` | `update_progress` |
| `lib/agent/models.ts`, `lib/shared/limits.ts` | Context windows, constants |
| `lib/agent/instructions.ts` | When to report progress; not to end a turn while items remain |
| `lib/session/recovery.ts` | The latest progress report |

No new permission, network destination, dependency or stored field.

Same change: `spec.md` §6.3, §7.2, §7.4, §7.6, §9, §11.2, §11.3, §14 and acceptance rows; `docs/implementation/engine.md`,
`controller-and-background.md`, `tools.md`.

## Tests

Unit:

- The rebuilt history keeps the first message and the user's messages word for word, drops host notes, never separates a
  call from its result, and folds an earlier summary into the new one.
- Triggers: 1M, 200k and unknown windows; growth since the last attempt; limit with progress, without, and after ten
  continues; paused time.
- A saved copy contains no answer to `request_user_input`.

End to end, with the scripted model:

- A task passes a limit, stays `running`, keeps its task approval and finishes. The first action after the compaction acts
  on the current page.
- Stop during a summary ends the task. A failed summary does not.

Before release, with a real key for each provider family: one run that compacts at least twice.

## Left to the builder

Names, exact summary wording, how tests lower the limits.
