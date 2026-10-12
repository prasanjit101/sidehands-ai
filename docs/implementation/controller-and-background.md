# Session controller and background worker

Files: `lib/session/controller.ts`, `lib/session/recovery.ts`, `entrypoints/background.ts`.

The service worker's single owner of sessions, runs, the engine turn consumer, the dispatch gate, attention requests,
grants, the action journal, datasets, sidebar ports, and tab/sidebar lifecycle (spec §6.2, §8). The sidebar only
renders `state` and sends commands (spec §6.1). The controller implements `ToolContext` (`lib/tools/context.ts`) for
the host tools, one instance per run, bound to that run's fence.

## Spec coverage

| Spec | Where |
| --- | --- |
| §6.2 listeners registered synchronously at worker start | `entrypoints/background.ts` `main()` |
| §12.3 no global panel; panel bound to its tab | `sidePanel.setOptions({enabled:false})` at start; per-tab `path: sidepanel.html?tabId=N` on action click; `open()` not awaited (user gesture) |
| §13 validate sender, session, schema | `panelPortTabId()`, `parseCommand()`, `own()` / `sameTab()` |
| §2.1 one running task across the extension | `assertNoActiveTask()` then `claim()` with no await between |
| §3.1, §3.6, A47 start, follow-up, steering | `start()`, `followUp()`, `message()`, `startTurn()` (folds queued messages) |
| §3.4 Stop → stopping → stopped | `endRun()` then `finalize()` |
| §4, A06, A07, A19, A20, A49 tab/worker/debugger lifecycle | `onTabRemoved`, `onTabReplaced`, `init()`, `onDetached` |
| §4.1 sidebar close, suspend side effects while classifying | `onPanelDisconnected` → `classifyClose()` (serialized per tab), `run.suspended` |
| §7.4 single turn consumer, batched activity | `consume()`, `activity()` / `flushActivity()` |
| §7.5 cancel | `endRun()`: generation++, abort, `turn.cancel()`, `STOP_GRACE_MS` |
| §7.6 idle checkpoint (restore is Phase 2) | `checkpoint()` after a settled or completed turn |
| §8.2 status only through `state.ts` | `move()` |
| §8.3 run fence | `stale()`, `gate()`, generation advance first in `endRun()` |
| §10, A15, A16, A17 attention | `raise()`, `show()`, `respond()`, `answer()`, `dialogGone()`, badge |
| §10.1, A46 grants | cleared on `claim`, `complete`, `endRun`; `grantsAfterOriginChange` on navigation and reattach |
| §11.1 journal | `journalPrepare()` (durable before dispatch), `journalSettle()` |
| §11.2 resume | `resume()`, `recoverySummary()`, `buildRecoverySummary()` |
| §11.3 budgets | `TurnBudget`, model requests in `gatewayFetch()`, per-turn wall clock, consecutive failures → replan once, then fail |
| §9.5.5 datasets | `appendRows()` (serialized per run), `dataset_*` commands |
| §9.6.3 start-snapshot page tools | `setupRun()` passes listed, non-oversized tools, capped at `pageToolsFirstClass` |
| §14, §15 user-facing failures, diagnostics | `failureFor()`, `diagnostics_export` |

## Public API

```ts
// lib/session/controller.ts
export class SessionController {
  readonly ready: Promise<void>; // startup reconciliation; never rejects
  onConnect(port); onTabRemoved(tabId, windowClosing); onTabActivated(tabId, windowId);
  onTabReplaced(added, removed); onTabAttached(tabId, windowId); onTabUpdated(tabId, change, tab);
  onTabCreated(tab); onPanelClosed(info);
}
export function panelPortTabId(port, extensionId, panelUrl): number | null;
export function parseCommand(raw): { ok: true; cmd: PanelCommand } | { ok: false; id: string; error: string };
export class TurnBudget { started(tool); action(tool, args); request(); toolEnded(isError) }

// lib/session/recovery.ts
export const RECOVERY_MAX_CHARS = 5_000;
export function buildRecoverySummary(input: { task; activity; actions }, maxChars?): string;
```

### Port protocol (`lib/shared/protocol.ts`)

- A port is accepted only when its name is `panel:<tabId>`, its sender id is this extension, and its sender URL is
  exactly our `sidepanel.html` with one `tabId` parameter equal to the name's. Anything else is disconnected.
- Commands are rebuilt from known fields only, with bounded strings and integers. A malformed command gets a reply
  with no echoed id. An invalid command gets a reply to its id.
- `start`, `new_session`, `clear_history` must name the port's own tab. `message`, `resume`, `close`, `respond`,
  `revoke_grant` must name the tab's current session. `stop` may also name the task running on another tab (the
  sidebar offers that instead of a transfer, spec §3.1).
- Events: `state` (debounced 50 ms, pushed to every open sidebar), `activity` (batched every `activityFlushMs`),
  `reply`. The key never appears in state (spec §13.1).

## How it works

### Startup

`init()` checks engine support, reads the browser-lifetime id, and loads every session. Any session left active by
a lost worker is interrupted (or stopped, from `stopping`), gets generation + 1, loses its grants and pending request,
and never resumes on its own (spec §4, A19). Stale debugger attachments on this lifetime's tabs are detached. Every
handler waits for `ready`.

### Start, setup, turn

1. `start` preflight: no environment error, a valid model id, a key. A start on an idle or completed session with a
   task becomes a follow-up (same model only, spec §7.2).
2. `claim()` drops any idle run, moves to `running`, advances the generation, issues a new `runId`, and clears grants.
3. `setupRun()`: attach to the owner tab (never the active one), detect WebMCP, list page tools, take the first
   snapshot, build the host tools and instructions, create the conversation. A stale fence at any step releases
   everything.
4. `startTurn()` resets the per-turn budget. Messages the user sent during setup or a reattach (`run.queued`) are
   appended to the turn input (A47). Then the wall-clock timer starts and `consume()` drains the events.
5. Turn end: `finished` → `complete()` (result, grants cleared, checkpoint, release). No finish → `settle()` to
   `idle`, checkpoint, then the debugger detaches until the next turn. An error → `fail`. A cancel nobody asked for →
   `interrupt`. Messages queued while the turn ended are sent as a follow-up.

A follow-up on a live conversation is a new turn of the same run (same fence), after reattaching. Once the
conversation is gone (completed, or the worker restarted), a fresh run starts with a recovery summary.

### Steering

`message()` while `running` calls `turn.steer()`. The user row is written when the engine reports
`steering_applied`. If the turn just settled and the run went idle, the message becomes a follow-up. If there is no
turn yet, it is queued (above). If the run ends first (Stop, failed setup), a status row says the queued messages
were not delivered.

### Stop, fail, interrupt

`endRun()` is synchronous up to the cleanup: the transition, then generation + 1 (so the gate closes before any await),
abort, attention cleared as `cancelled`, `turn.cancel()`, and grants cleared. `finalize()` runs once the consumer has
drained, or after `STOP_GRACE_MS`. It detaches the debugger, closes the conversation, and moves `stopping` →
`stopped`. Late tool results still settle their journal rows (A05).

### Dispatch gate (`ToolContext.gate`)

`true` only while the fence holds, the signal is live, the target is attached, the status is `running`, and no
lifecycle classification is in progress. It waits while `needs_attention` or `suspended > 0`, woken by `answer()`,
`dialogGone()`, `clearAttention()`, and the end of a classification. The tools call it before the journal write and
again right before dispatch.

### Attention

- One request shows at a time. The rest queue. `show()` moves `running` → `needs_attention` and sets the `!` badge.
  The task tab is never activated.
- `respond` is accepted only for the shown request's id, the current generation and run, and a listed response.
  Anything else is "no longer pending" (A16). `stop` stops. `resume` is legal only for `sidebar_closed`.
- `answer()` runs the request's `onRespond` first (answering the page dialog), then shows the next request or
  returns to `running`, then resolves every waiter and wakes the gate.
- Dialogs: the driver signal raises a `dialog` card whose `onRespond` calls `target.handleDialog`. A card never
  outlives its dialog. `Page.javascriptDialogClosed` without our answer (the user clicked Chrome's own dialog)
  removes the card and wakes the gate, and a new dialog signal first drops any older dialog card. So an answer
  always goes to the dialog whose text the card showed (A17).
- Popups: `tabs.onCreated` with the task tab as opener, and the action's own `popupUrl` outcome, join one pending
  `popup` card. An answered card is never reused. A later popup pauses again.
- Driver navigation: a user-initiated navigation while `running` raises `user_navigation`. On "continue", the agent
  is steered to re-inspect.

### Sidebar close (spec §4.1)

On port disconnect, the classifier (`lib/session/lifecycle.ts`) runs per tab, one event at a time. `hidden` does
nothing, `tab_closed` stops. `explicit_close` and `unclassified` hold the gate (`suspended`) for
`DISCONNECT_SKEW_MS`, then classify again. Explicit close stops. An unclassifiable close pauses with a
`sidebar_closed` card that Resume or Stop answers.

### Recovery summary (spec §11.2 step 7)

`recoverySummary()` flushes activity, reads the last `RECOVERY_SCAN` (1,000) activity entries and the session's
journal, and calls `buildRecoverySummary()`:

- `prepared`, `dispatched`, and `uncertain` actions created after the latest finish (`result` activity entry) are
  listed first as unfinished. `retry: 'safe'` ones may be repeated. All others are marked DO NOT REPEAT.
- Actions before the latest finish are history: the finishing run observed the page and was itself told about every
  earlier open action. Their open statuses read "outcome not recorded at the time; the task was finished after it".
- Then the last 8 conversation lines, then the last 15 settled actions.
- Every item is one sanitized line (no control characters or newlines, so page text cannot forge sections). The
  whole summary is capped at 5,000 characters.

### Budgets (spec §11.3)

| Limit | Scope | On exceed |
| --- | --- | --- |
| `actionsPerRun` | per turn, counted in `checkBudget` | fail the run |
| `identicalActionRepeats` | same tool and args with no other tool call in between (reads included, via `activityStart`) | reject that call |
| `modelRequestsPerRun` | per turn, in the gateway fetch hook | fail the run |
| `consecutiveFailures` | per turn, `tool_end` errors | first time: steer a replan note; second time: fail |
| `runDurationMs` | per turn wall clock, deferred while paused | fail the run |

### Persistence and UI

Session writes go through `changed()`: save, badge, state push. Activity is upserted by id and flushed in batches.
Tool rows stream in place. The badge is per tab: `•` while active, `!` while waiting, set only on change.

## Edge cases handled

- A start/resume racing another start: check and claim with no await between. The driver queues attaches per tab.
- The debugger is detached while idle and reattached per turn. Refs are cleared on reattach (new epochs). Grants are
  re-filtered if the origin changed while detached.
- Tab replaced (prerender): the session follows the new id; a live run is interrupted.
- Debugger detach: `canceled_by_user` stops (A49). Otherwise the run stops if the tab is gone, else it is interrupted (A20).
- A turn that ends while paused clears the request (A04).
- A dialog answered natively, or a missed close followed by a new dialog: the stale card goes (above).
- Messages during setup or reattach reach the turn. Messages lost to an ending run are reported.
- Stop while the engine never settles: `STOP_GRACE_MS` frees the one-task slot.
- `revoke_grant` takes effect before the next dispatch. Grants are never recorded for a stale run.
- Dataset commands check that the dataset's session belongs to this tab and this browser lifetime.

## Security and invariant notes

- Only our own sidebar page, for its own tab, can drive a session. Command objects are rebuilt, so extra or
  `__proto__` fields cannot leak through.
- The key is read from the vault only inside the worker and passed to the engine. It is never in state, activity,
  the journal, or diagnostics.
- Never activates tabs, focuses windows, or uses the clipboard. The sidebar is closed only by the `close` command.
- The generation advances before any async cleanup, so a late answer, tool result, or event cannot restart anything.
- The recovery summary is evidence, never a replay script. Page text in it is one-line and bounded, and the
  instructions mark it untrusted.

## Known limitations and ponytail ceilings

| Ceiling | Upgrade path |
| --- | --- |
| Native dialog closes are seen through the raw `Page.javascriptDialogClosed` event on `target.on` | A `dialog_closed` `TargetSignal` from `lib/cdp/driver.ts` |
| A second popup opening while the first popup card is pending joins it (one card, first URL) | Key popup cards by tab id and correlate the action's `popupUrl` with `tabs.onCreated` |
| A finish further back than `RECOVERY_SCAN` activity entries is not seen, so older open actions stay "unfinished" (the safe side) | Persist the last finish time on the session |
| A follow-up after completion goes through the instructions' "Resumed task / interrupted" framing | `lib/agent/instructions.ts` takes a `recoveryKind: 'resume' \| 'follow_up'` |
| Wall-clock limit per turn, re-checked each minute while paused | Track active time only |
| Without engine steering, host notes (replan, user navigation) are dropped | Queue them as the next turn's prefix |
| Fixed `STOP_GRACE_MS` | Engine-reported cancel completion |
| Tab replaced: the new tab has no tab-specific panel options until the action is clicked | `sidePanel.setOptions` for the new tab id |
| Sessions from earlier browser lifetimes stay in IndexedDB until the profile is cleared | Age-based cleanup at startup |
| Lifecycle history bounded by count | Per-tab windows |

## Needs verification on real Chrome

- `Page.javascriptDialogClosed` arrives on the task tab's debugger session when the user answers the dialog in
  Chrome's UI, including for a dialog from an OOPIF, and before any next `Page.javascriptDialogOpening`.
- `tabs.onCreated` carries `openerTabId` (and `pendingUrl`) for `window.open` and `target=_blank` from the task tab,
  so popups pause even without an agent action.
- An idle detach and a reattach per turn keep the infobar behavior acceptable, and refs from before the detach never resolve.
- Stop during model inference and during a tool (testing-and-phase0.md row 6) with the real fx engine: the turn
  settles as cancelled within `STOP_GRACE_MS`.
- The badge survives navigation (re-asserted on URL change).

## Tests

```sh
pnpm exec vitest run tests/unit/controller-boundary.test.ts tests/unit/controller-attention.test.ts tests/unit/recovery.test.ts
```

- `controller-boundary.test.ts`: port acceptance (wrong tab, extension, page, duplicated or non-canonical ids),
  command parsing and bounds, `__proto__` smuggling; `TurnBudget` driven as production drives it (paging with an
  observation between identical clicks is allowed, back-to-back repeats are refused, action and request caps,
  replan then fail).
- `controller-attention.test.ts`: the controller end to end through a fake port. Only the driver, engine, vault,
  WebMCP detection, and first snapshot are faked; the state machine, store (fake IndexedDB), and tools wiring are
  real. Regressions: a natively answered dialog removes its card and the next dialog gets its own card and answer;
  a new dialog never joins an older card; a second popup after an answered one pauses again; a message during
  setup reaches the first turn; messages lost to a failed setup are reported.
- `recovery.test.ts`: DO NOT REPEAT vs. safe, settled labels, no line or section injection, bounds under hundreds
  of actions, actions before a finish treated as history while later ones stay unfinished.
