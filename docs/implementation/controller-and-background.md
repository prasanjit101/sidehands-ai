# Session controller and background worker

Files: `lib/session/controller.ts`, `lib/session/recovery.ts`, `entrypoints/background.ts`.

The service worker's single owner of sessions, runs, the engine turn consumer, the dispatch gate, attention requests,
grants, the action journal, datasets, sidebar ports, and tab/sidebar lifecycle (spec §6.2, §8). The sidebar only
renders `state` and sends commands (spec §6.1). The controller implements `ToolContext` (`lib/tools/context.ts`) for
the host tools, one instance per run, bound to that run's fence.

## Spec coverage

| Spec | Where |
| --- | --- |
| §6.2 listeners registered synchronously at worker start | `entrypoints/background.ts` `main()` (`listenForNoticeClicks()`, the startup `clearAttentionNotices()` sweep, and `permissions.onAdded` → `listenForNoticeClicks`) |
| §12.3 no global panel; panel bound to its tab | `wxt.config.ts` strips WXT's `side_panel.default_path`, and `sidePanel.setOptions({enabled:false})` runs at start; per-tab `path: sidepanel.html?tabId=N` on action click through `openSidebar()` (`lib/shared/sidebar.ts`, shared with the sidebar's Edge hand-over button; and for the new id in `onTabReplaced`); `open()` not awaited (user gesture). Edge differences: [edge-support.md](edge-support.md) |
| §13 validate sender, session, schema | `panelPortTabId()`, `parseCommand()`, `own()` / `sameTab()` |
| §2.1 one running task across the extension | `assertNoActiveTask()` then `claim()` with no await between |
| §3.1, §3.6, A47 start, follow-up, steering | `start()`, `followUp()`, `message()`, `startTurn()` (folds queued messages) |
| §3.4 Stop → stopping → stopped | `endRun()` then `finalize()` |
| §4, A06, A07, A19, A20, A49 tab/worker/debugger lifecycle | `onTabRemoved`, `onTabReplaced`, `init()`, `onDetached` |
| §4 browser restart "restore history", §8.1, §13, A19 | `unreachable()` lists earlier sessions in `PanelState.earlier`; `open_session` (explicit rebinding), `delete_session`, `clear_history {all}`; retention prune in `init()` |
| §4.1 sidebar close, suspend side effects while classifying | `onPanelDisconnected` → `classifyClose()` (serialized per tab), `run.suspended`; `onPanelClosed` with no view connected classifies too |
| §6.1, §8.3 commands fenced by generation | `fenced()` on `message`, `stop`, `resume`, `close` |
| §7.4 single turn consumer, batched activity | `consume()`, `activity()` / `flushActivity()` |
| §7.7 user attachments | `attachmentsInput()` on `start`/`message`, `imagesAllowed()` before the turn, `promptInput()` in `startTurn()`; `files` names on the user entry |
| §7.5 cancel | `endRun()`: generation++, abort, `turn.cancel()`, `STOP_GRACE_MS` |
| §7.6 idle checkpoint (restore is Phase 2) | `checkpoint()` after a settled or completed turn |
| §8.2 status only through `state.ts` | `move()` |
| §8.3 run fence | `stale()`, `gate()`, generation advance first in `endRun()` |
| §10, §12.1, A15, A16, A17 attention, notices | `raise()`, `show()`, `respond()`, `answer()`, `dialogGone()`, global badge (`badge()`), notice through `showAttentionNotice()` / `clearAttentionNotice()` (`lib/shared/attention-notice.ts`); `entrypoints/background.ts` registers the click listener and calls the startup sweep |
| §9.4, A17 child tabs and popups | driver `popup` signal (A's own `Page.windowOpen`) → `onPopup()` |
| §3.2 file choosers | driver `file_chooser` signal → `manual_step` card |
| §10.1, A46 grants | ended (`endGrants`) on `claim`, `settle` (turn end), `complete`, `endRun`, restart; `grantsAfterOriginChange` on navigation and reattach |
| §11.1 journal | `journalPrepare()` (durable before dispatch), `journalSettle()` |
| §11.2 resume | `resume()`, `recoverySummary()`, `buildRecoverySummary()`; steps 4–6: the `recovery` card in `setupRun()` |
| §11.3 budgets | `TurnBudget`, model requests in `gatewayFetch()`, per-turn active-time clock, consecutive failures → replan once, then fail |
| §7.2, §11.3 compaction and continuing | `beforeStep()`, `compactionNote()`, `reportProgress()`, `restartClock()` / `startClock()` / `stopClock()` |
| §9.5.5 datasets | `appendRows()` (serialized per run; row, page, and per-run limits; `incomplete` until the turn ends cleanly), `dataset_*` commands |
| §9.6.3 start-snapshot page tools, rediscovery | `setupRun()` passes listed, non-oversized tools, capped at `pageToolsFirstClass`; `rediscover()` after a document change or a re-attach |
| §14, §15 user-facing failures, diagnostics | `failureFor()`, attach and engine errors in user terms (raw text in diag), `run.end` cause, the export's `session` summary, `diagRestore()` (`lib/shared/diag.ts`), `grant.revoke` for bulk ends, `store.journal_failed`, `diagnostics_export` |

## Public API

```ts
// lib/session/controller.ts
export class SessionController {
  readonly ready: Promise<void>; // startup reconciliation; never rejects
  onConnect(port); onTabRemoved(tabId, windowClosing); onTabActivated(tabId, windowId);
  onTabReplaced(added, removed); onTabAttached(tabId, windowId); onTabUpdated(tabId, change, tab);
  onPanelClosed(info);
}
export function panelPortTabId(port, extensionId, panelUrl): number | null;
export function parseCommand(raw): { ok: true; cmd: PanelCommand } | { ok: false; id: string; error: string };
export class TurnBudget { started(tool); action(tool, args); request(); toolEnded(isError) }

// lib/session/recovery.ts (RECOVERY_MAX_CHARS, 5,000, is in lib/shared/limits.ts)
export function buildRecoverySummary(input: { task; activity; actions }, maxChars?): string;
export function unfinishedActions(activity, actions): ActionRecord[];   // open (prepared/dispatched/uncertain) after the latest finish or answered recovery card
export function actionLine(a: ActionRecord): string;                     // one sanitized line, for the recovery card
```

`onTabCreated` is gone: Chrome gives a child tab whichever tab was active as its `openerTabId` (Phase 0 P8), so a tab
the user opened while on A paused the run, and a real popup from a background A was missed. Popups come from the
driver's `popup` signal instead.

### Port protocol (`lib/shared/protocol.ts`)

- A port is accepted only when its name is `panel:<tabId>`, its sender id is this extension, and its sender URL is
  exactly our `sidepanel.html` with one `tabId` parameter equal to the name's. Anything else is disconnected.
- Commands are rebuilt from known fields only, with bounded strings and integers. A malformed command gets a reply
  with no echoed id. An invalid command gets a reply to its id.
- `start` and `message` take an optional `attachments` array (spec §7.7). `attachmentsInput()` validates the whole list
  or refuses the command: at most `attachmentFilesMax` files, a name up to `attachmentNameMax`, canonical base64 for an
  image (pad bits included), the bytes matching the declared image type, and the per-file and total
  byte/character limits. An image's optional `thumb` (the card preview the sidebar drew) is kept only when it is a
  `data:image/(jpeg|png|webp|gif);base64,` URL within `attachmentThumbChars`; anything else in that field is dropped, not
  a reason to refuse a message the user can see is fine. It never reaches the prompt. `imagesAllowed()` refuses an image
  for a model without image support before the turn starts; `message` refuses files while the turn is running (steering is
  text only). `fileRefs()` records the accepted files as cards on the user's activity entry — name, kind, and the preview
  for an image — never the files' bytes.
- `start`, `new_session`, `clear_history`, `open_session` must name the port's own tab. `message`, `resume`, `close`,
  `respond`, `revoke_grant` must name the tab's current session. `stop` may also name the task running on another tab
  (the sidebar offers that instead of a transfer, spec §3.1; `otherRunning` carries its generation).
  `delete_session` and `open_session` accept only a session in `earlier` (see below).
- `message`, `stop`, `resume`, `close` carry the session `generation` the sidebar rendered (spec §6.1, §8.3). A
  mismatch is refused with "The task changed; check its status." So a command from a view that lags behind never
  applies to a newer run (e.g. a Stop meant for a run that already ended reaching the one Resume started).
- `resume` takes an optional `text` (trimmed, bounded by `TEXT_MAX`): the line the user typed with Resume. It is appended
  to the first turn's input as "The user added: …" and noted once as their message. The resume itself is unchanged — a
  fresh conversation with a fresh observation and the recovery summary (spec §11.2), never a replay.
- `record_start`, `record_stop`, `record_visible`, `tidy_steps` (spec §3.8) name the port's own tab; `record_start` is
  refused from a helper-tab view. `start` and `message` carry an optional `recorded: true`.
- Events: `state` (debounced 50 ms, pushed to every open sidebar; `recording` says whether the tab is being recorded),
  `activity` (batched every `activityFlushMs`), `recording` (the steps so far; `ended` when it ended by itself),
  `reply`. The key never appears in state (spec §13.1).

## How it works

### Startup

`init()` checks engine support, reads the browser-lifetime id, and loads every session. Any session left active by
a lost worker is interrupted (or stopped, from `stopping`), gets generation + 1, loses its grants and pending request,
and never resumes on its own (spec §4, A19). Every tab target the extension still has attached is detached, a task's
or a recording's: a recording is stored nowhere. Every handler waits for `ready`.

### Earlier sessions, retention, clearing (spec §4, §8.1, §9.5.5, §13, A19)

- `unreachable()`: sessions that are not running and that no open tab's sidebar shows: from an earlier browser
  lifetime (tab ids aren't durable across restarts), of a closed tab, or replaced by New session. Those with a task are
  listed in `PanelState.earlier` (most recent 20) with title, URL, task, status, and time.
- `open_session {tabId, sessionId}` binds one to this tab at the user's explicit request; spec §8.1 forbids only
  automatic rebinding. It sets `ownerTabId`, `ownerWindowId`, `browserSessionId`, and `boundAt` (so `current()` picks
  it over the tab's earlier sessions), advances the generation, and clears grants and any pending request. It never
  resumes: the panel then shows its history and data, and Resume confirms this tab, observes it afresh, and reconciles
  the journal (spec §11.2). Refused while this tab's own task is active. A blank session the tab had is deleted.
- `open_session` releases the conversation of both sessions (`dropRun`), as New session does for the one it replaces.
  The displaced session is only listed now. A run kept for the opened session would be fenced out by the generation
  bump, so a follow-up would reuse a run that can never start a turn (the session then showed running and held the
  one-task slot until Stop). A follow-up therefore takes the fresh-conversation path: a claim on this tab and an
  "Earlier work in this session" summary. `followUp()` also reuses a live run only while it still owns the session
  (`!stale()`, the same check `continueRun()` makes).
- `delete_session` deletes one earlier session with all its rows (`store.clearSessionData`).
- `clear_history {all: true}` deletes every session that is not running, in every lifetime, and resets prefs
  (`infobarNoticeSeen`, `lastModelId`): spec §13 "clear conversation history, checkpoints, and settings". The key has
  its own Lock and Forget.
- Retention: `init()` deletes unreachable sessions untouched for `LIMITS.historyRetentionMs` (30 days), datasets
  included (spec §11.3 storage growth).

### Start, setup, turn

1. `start` preflight: no environment error, a valid model id, a key. A start on an idle or completed session with a
   task becomes a follow-up (same model only, spec §7.2).
2. `claim()` drops any idle run, moves to `running`, advances the generation, issues a new `runId`, and clears grants.
3. `setupRun()`: attach to the owner tab (never the active one), detect WebMCP, list page tools, take the first
   snapshot, build the host tools and instructions, create the conversation. A stale fence at any step releases
   everything.
4. `startTurn()` resets the per-turn budget. Messages the user sent during setup or a reattach (`run.queued`) are
   appended to the turn input (A47). The clock starts just before the turn does (the engine asks `beforeStep` at once), and `consume()` drains the events.
5. Turn end: `finished` → `complete()` (result, grants cleared, checkpoint, release). No finish → `settle()` to
   `idle`, checkpoint, then the debugger detaches until the next turn. An error → `fail`. A cancel nobody asked for →
   `interrupt`. Messages queued while the turn ended are sent as a follow-up.

A follow-up on a live conversation is a new turn of the same run (same fence), after reattaching. Once the
conversation is gone (completed, or the worker restarted), a fresh run starts with a recovery summary framed as
`recoveryKind: 'follow_up'` ("Earlier work in this session"). Only an explicit Resume (after Stop, a failure, or an
interruption) passes `'resume'` ("Resumed task", "interrupted"). `setupRun()` takes `{ summary, kind }`.

### Steering

`message()` while `running` calls `turn.steer()`. The user row (`steering: true`) is written once the turn accepts it.
The text goes into `run.steered` just before the call.

The engine queues the steer and moves it into the conversation before its next model request, then emits
`steering_applied` ([engine.md](engine.md#steering)). That event means delivered, so on it the controller removes the
text from `run.steered`. It adds no row for it: every steer comes from `message()`, which shows it, or from
`steerInternal()` (host notes, never shown).

What is left in `run.steered` was never delivered to the model. It moves to `queued` when the turn ends normally (a
follow-up delivers it), and is counted in "not delivered" when the run ends by Stop, failure, or interruption (spec
§3.6, §7.4). When a steer arrives during the response that ends the turn, the engine makes one more request in the
same turn that carries it (J7c), and its `steering_applied` takes it out of `run.steered`, so no follow-up repeats it. If the turn just settled and
the run went idle, the message becomes a follow-up. If there is no turn yet, it is queued (above). If `steer()` refuses
the text after the turn's end already moved it to `queued`, only its row is written, and the follow-up delivers it once.

### Recording and repeating (spec §3.8)

**The recording** (`lib/session/recording.ts`) is one in-memory slot for the whole extension. `record_start` is refused
while any task is active, and a task is refused while it is taken (`assertNoActiveTask`), since a task's attach would
take over the recorder's debugger session. `startRecorder` (`lib/cdp/recorder.ts`) attaches passively and streams
events into `RecordedSteps`; an event is taken only while some panel of the tab last reported itself visible. It ends by
`record_stop`, the debugger detaching, the last panel of the tab disconnecting, or the tab closing or being replaced.
The last steps of a tab stay in memory for a later `record_stop`.

**Tidy-up.** `tidy_steps` sends one `engine.complete()` request (`TIDY_INSTRUCTIONS` and the steps, no tools), bounded
by `tidyTimeoutMs`, and returns the reply only if `isFaithful` accepts it. It belongs to no session, so its tokens are
in no usage total.

**Repeating.** A `recorded` message sets the session's `routine` (at most `routineMax`), which `buildInstructions` gets
for every new conversation unless the task already starts with it, and makes the first-entry check due
(`SessionRecord.check`, stored so that a restart does not lose it; Resume sets it again when there is a `routine`).

- `reportProgress` raises the `first_entry` card on the first report with something done and more than
  `firstCheckMinLeft` left (or no total). The tool call waits on the card.
- **Backstop:** `checkBudget` counts browser actions in `check`; after `firstCheckActions` it raises the same card, and
  the dispatch gate holds the action.
- **Tell the agent something** goes through `deliver()`, as typed steering does. Until the engine reports it delivered
  (or a new turn carries it), actions, `open_tab` and `finish` are refused (`run.unread`).

### Stop, fail, interrupt

`endRun()` is synchronous up to the cleanup: the transition, then generation + 1 (so the gate closes before any await),
abort, attention cleared as `cancelled`, `turn.cancel()`, and grants cleared. `finalize()` runs once the consumer has
drained, or after `STOP_GRACE_MS`. It detaches the debugger, closes the conversation, and moves `stopping` →
`stopped`. Late tool results still settle their journal rows (A05).

### Resume with unfinished actions (spec §11.2 steps 4–6, A18)

`recoverySummary()` also returns the unfinished actions (`unfinishedActions()`) whose `retry` is not `safe`. When there
are any, `setupRun()` raises a `recovery` card right after the attach and before the first observation, WebMCP
listing, or model request: the actions (last 5, one sanitized line each, with a count of older ones) and the page's
current URL, with "I've completed this step" and Stop. Nothing reaches the model until the user answers; the
observation and the summary (still marking them DO NOT REPEAT) are taken afterwards. A follow-up after completion has
none by construction.

The card's reason does not claim the actions were in flight. An `uncertain` action may have finished long before the
stop without the page confirming its effect, for example one whose popup or dialog card was answered during the run.

The answer is recorded. "I've completed this step" writes a status entry with `reconciled: true` ("You checked the
unconfirmed actions on the task tab."). `unfinishedActions()` treats that entry like a finish: actions before it are
history, so a later Resume does not raise the card again for them. Answering Stop records nothing, so the next
Resume asks again.

### Dispatch gate (`ToolContext.gate`)

`true` only while the fence holds, the signal is live, the target is attached, the status is `running`, and no
lifecycle classification is in progress. It waits while `needs_attention` or `suspended > 0`, woken by `answer()`,
`dialogGone()`, `clearAttention()`, and the end of a classification. The tools call it before the journal write and
again right before dispatch.

The same condition, synchronously (`!stale && status === 'running' && suspended === 0`), goes to `attachTabTarget` as
the target's `dispatchOpen`. The action modules, the script runner, and the WebMCP bridge check it with `held(t,
signal)` as their last step before dispatch, so a pause that begins during their own awaits (ref resolution, the
leave-page check, the runner's setup, the page-tool re-check) sends nothing and the tool returns `cancelled` (spec
§4.1, §10).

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
- Popups: the driver's `popup` signal (a user-gesture `Page.windowOpen` from any frame of A, whenever it happens, e.g.
  600 ms after a click) and the action's own `popupUrl` outcome join one pending `popup` card. An answered card is
  never reused. A later popup pauses again. A tab the user opens while on A is not a popup.
- File choosers: the driver's `file_chooser` signal raises a `manual_step` card ("File uploads need you").
- Driver navigation: a user-initiated navigation while `running` raises `user_navigation`. On "continue", the agent
  is steered to re-inspect.
- Notifications (spec §10, §12.1): the notice mirrors the badge and nothing else. When `badge()` switches its text to
  `!`, it records `noticeTab` and calls `showAttentionNotice(tabId, () => noticeTab === tabId)`, logging the outcome as
  `attention.notice` (`shown`, `no_permission`, `in_view`, `unwanted`, or `failed`). Leaving `!` clears that notice and
  drops `noticeTab`. A notice appears only when the permission is granted and the task tab is not the active tab of a
  focused window; the module checks both and re-reads `wanted()` after `create()` resolves, so a card answered while the
  call was in flight leaves nothing on screen. A queued second card never changes the badge, so it shows no second
  notice, and a card raised while the user is on the task tab is not offered later. Routine progress never reaches `!`,
  so it never notifies (spec §14). A click clears the notice, starts activating the tab (its window is focused once that
  resolves), and opens the tab's own sidebar in the same gesture without awaiting the activation; a click for a closed tab
  activates nothing. `listenForNoticeClicks()` is idempotent, so the startup call and
  `permissions.onAdded` together register one listener even when the user grants the permission mid-run.

### Sidebar close (spec §4.1)

On port disconnect, the classifier (`lib/session/lifecycle.ts`) runs per tab, one event at a time. `hidden` does
nothing, `tab_closed` stops. `explicit_close` and `unclassified` hold the gate (`suspended`) for
`DISCONNECT_SKEW_MS`, then classify again. Explicit close stops. An unclassifiable close pauses with a
`sidebar_closed` card that Resume or Stop answers.

`sidePanel.onClosed` also schedules a classification, which runs only when no view of the tab is connected (it closed
before its page connected, or between reconnects): then the view counts as gone now, so the close is still acted on.
With a view connected, its own disconnect (within ~400 ms, Phase 0 P4) does the classifying.

### Recovery summary (spec §11.2 step 7)

`recoverySummary()` flushes activity, reads the last `RECOVERY_SCAN` (1,000) activity entries and the session's
journal, and calls `buildRecoverySummary()`:

- `prepared`, `dispatched`, and `uncertain` actions created after the latest finish (`result` activity entry) or
  answered recovery card (`reconciled` status entry) are listed first as unfinished. `retry: 'safe'` ones may be
  repeated. All others are marked DO NOT REPEAT.
- Actions before the latest finish are history: the finishing run observed the page and was itself told about every
  earlier open action. Their open statuses read "outcome not recorded at the time; the task was finished after it".
- Actions before an answered recovery card (and after any finish) are history too: the user checked the page for
  them. Their open statuses read "outcome not recorded at the time; the user checked the page after it, so do not
  repeat it unless asked".
- Then the last 8 conversation lines, then the last 15 settled actions.
- Every item is one sanitized line (no control characters or newlines, so page text cannot forge sections). The
  whole summary is capped at 5,000 characters.

### Helper tabs (spec §3.7)

- One attachment at a time. `useTab(s, run, tabId)` detaches the working tab and attaches another of the task's tabs
  (`moveTo` → `attach(s, run, tabId)`), then clears page tools and rediscovers them. Each turn reattaches the main tab.
- Every attachment change goes through one queue per run (`inTabChain`): tool switches, lifecycle returns to the main
  tab (`leaveTab`), and a follow-up turn's reattach. Two at once would leave a tab attached with nothing watching it.
- After an attach, `moveTo` checks again: a turn that ended meanwhile is detached (nothing stays attached while idle),
  and if the main tab can't be attached
  again, the run is interrupted. `closeTab` re-reads the tab right before closing, and `openTab` appends to the list
  as it is after its awaits.
- `openTab`: refuses at `LIMITS.helperTabs` (5) of the agent's own helper tabs, then `tabs.create({ active: false })`
  with no index (appended, so never inside a group of the user's, which may be shared), `autoDiscardable: false`, and
  `tabs.group` into `s.helperGroupId` if it is still in the task tab's window, else a new group named
  `Agent · <task>`, collapsed.
- `s.helperTabs` is persisted and pushed to the sidebar. `onTabActivated` marks a helper `seen: true`: the agent keeps
  working in it (the user is watching), but `closeTab` on a seen or active tab only drops it from the list and
  `tabs.ungroup`s it, leaving it open for the user. `onTabRemoved` drops the id.
- The task's sidebar on a helper tab is `sidepanel.html?tabId=<main>&on=<helper>` (`openSidebar(helper, main)`, from
  Show or from the toolbar via `taskTabOf`). `onConnect` keeps its port in `ports` for state pushes but in
  `helperViews`, out of the close classification: its disconnects record nothing and never stop or pause the task.
  `onPanelClosed` for the main tab classifies when no view of the main tab itself is connected (`hasOwnView`).
  Commands run for the main tab; Stop and close closes the sidebar of the tab the view is on (`panelViewTab`).
- `taskTabOf(tab)` maps a helper tab to its task only while that session is the one its main tab shows, and never a
  tab with a session of its own. `onTabRemoved` for the main tab empties its `helperTabs`: they stay open, but belong
  to no task.
- `handOver` gives a helper tab to the user, left open: dropped from `helperTabs`, ungrouped only from the task's own
  group, `autoDiscardable` again. `closeTab` uses it for a seen or active tab. `onTabUpdated` with a new URL on a seen
  helper the run isn't attached to uses it too (`helperMoved`): the user took the tab elsewhere, and the driver, which
  only sees navigations while attached, can't tell. `moveTo` checks after an attach that the helper is still the
  task's, and goes back to the main tab if not.
- `closeTab` returns to the main tab first if needed, then `tabs.discard` and `tabs.remove`. Without the discard, a page
  with a leave-page prompt made Chrome bring the tab forward to ask, and the call never returned (J30b).
- A helper target that detaches (closed, crashed) returns the run to the main tab with a note; `canceled_by_user`
  still stops the task.
- Only the main tab updates `s.tabUrl` and `s.documentEpoch`; the journal records the working tab's id.
- `openSession` forgets helper tabs from an earlier browser session: tab ids restart, so they may name the user's tabs.

### Budgets (spec §11.3)

| Limit | Scope | On exceed |
| --- | --- | --- |
| `actionsPerRun` | per turn, counted in `checkBudget` | fail the run |
| `identicalActionRepeats` | same tool and args with no other tool call in between (reads included, via `activityStart`) | reject that call |
| `modelRequestsPerRun` | per turn, in the gateway fetch hook | fail the run |
| `consecutiveFailures` | per turn, `tool_end` errors | first time: steer a replan note; second time: fail |
| `runDurationMs` | per turn, active time only: `move()` stops the clock in `needs_attention` | fail the run |

The engine asks `beforeStep()` before every model request (spec §7.2). It returns a note, meaning "compact now", for one
of two reasons, and never after `finish`:

- **Limit.** Actions, requests or active time are at `limitContinueShare` (80%), the latest `update_progress` has a
  higher `done` than at the previous continue, and there were fewer than `continuesPerMessage` (10). Then the
  `TurnBudget` (failure and repeat counts included) and the clock are replaced, before the summary request
  (`budget.continued`). A new turn or a message from the user restarts the count of continues.
- **Context.** The last step's tokens reach `compactContextShare` (40%) of the model's window (`unknownContextWindow`,
  200,000, when it states none), at most `compactContextMaxTokens` (400,000), and have grown by half of that since the
  last attempt. `/compact` counts as an attempt only when it made a summary.

The note quotes the latest progress and up to 10 actions whose outcome is unclear (`run.journal` keeps those), one line
each, and asks for `inspect_page` first. `run.refs.last` is cleared, so the next snapshot is reported whole. The engine's
`compacted` event becomes a status row in the activity log. Progress reports are held on the run (`run.progress`); their
tool rows are how Resume finds the latest one (`recovery.ts`), so nothing new is stored.

### Persistence and UI

Session writes go through `changed()`: save, badge, state push. Activity is upserted by id and flushed in batches.
Tool rows stream in place. The badge is global, not per tab: `•` while a task is active, `!` while it waits for the
user, empty otherwise, set only on change. A tab-specific badge shows only while that tab is selected, so the user on
B never saw it (spec §3.5, A15); one task is active at a time, so the global badge is its badge. A new worker sets it
from scratch.

`run.end` says why a run ended (spec §15). `endRun()` and both `Failure` constructions require a `RunEndCause`:
`cancelled` (Stop, a closed tab or sidebar, the debugging bar), `provider_or_network`, `browser`, `limit`, `setup`,
`engine`, or `restart`. A `Failure` carries it as `endCause` (named apart from `Error.cause`) and `failureFor()` passes
it through; anything else from the engine or the transport is `provider_or_network`. The entry is
`diag('run.end', { sessionId, kind, cause, reason })`. The one entry without a `reason` is the worker-restart interrupt in
`init()`: `{ sessionId, kind: 'interrupt', cause: 'restart' }`, since no failure text applies. A successful run emits no
`run.end`: it shows in the export as the session's `status` (a completed task also logs `run.finish`).

Diagnostics persistence lives in `lib/shared/diag.ts`. `init()` awaits `diagRestore()` before its first `diag()` call,
which puts the entries a lost worker left in `storage.session['diagnostics']` before the new ones, keeps the newest
2,000, and turns on a debounced (1,000 ms) write of the whole ring. A malformed stored value is ignored, and without
`diagRestore()` (tests, other contexts) nothing is written. The export's `session` object is the exporting sidebar's own
tab: `status`, `failure`, `modelId`, `provider`, `engineId`, `engineVersion`, `generation`, `usage`, `createdAt`,
`updatedAt`, and `journal` (a count per action status). It never carries the task, tab title or URL, result, pending
request, activity, or an action's arguments or evidence (spec §13, §15).

Datasets: `appendRows()` refuses a 21st dataset in a run (`datasetsPerRun`), stops adding batches at
`datasetBatchesMax` (the batch is not added and the dataset becomes partial), caps rows at `datasetRowsMax`, and marks
the dataset `incomplete` until the turn that added to it ends cleanly (`closeDatasets()` in `settle`/`complete`). Stop,
a failure, or worker loss leave it set, and the sidebar shows "partial" (spec §9.5.5). `dataset_delete` runs on the
run's dataset chain, after any batch being added, so the batch cannot write the deleted dataset back. Deleting a
session (Clear history, Delete, Clear all) likewise waits for its run's dataset chain, so a just-settled turn's
`closeDatasets()` cannot write a dataset back as an orphan. A checkpoint saved, or an activity row noted, after the
session was deleted is dropped as well (`checkpoint()` clears again; `flushActivity()` skips unknown sessions). A CSV
export of
a dataset with more than 500 columns is refused (JSON keeps every field) instead of silently dropping columns.

## Edge cases handled

- A start/resume racing another start: check and claim with no await between. The driver queues attaches per tab.
- The debugger is detached while idle and reattached per turn. Refs are cleared on reattach (new epochs). Grants are
  re-filtered if the origin changed while detached.
- Tab replaced (prerender): the session follows the new id and so do its tab-specific panel options; a live run is
  interrupted.
- Debugger detach: `canceled_by_user` stops (A49). Otherwise the run stops if the tab is gone, else it is interrupted (A20).
- Attach refused (a chrome:// page, another debugger, a closed tab): "This page can't be controlled …" with a next
  step; the browser's message goes to the diagnostics only (spec §14). An engine that can't run: a fixed banner text;
  its message is in the diagnostics.
- Page tools are rediscovered 500 ms after a document change and after a re-attach, so the registry and "This page
  offers N tools" follow the document (spec §4, §9.6.3).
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
| A second popup opening while the first popup card is pending joins it (one card, first URL) | Key popup cards by the signal's URL and window name |
| A popup a site may open without a user gesture (popups allowed for the site) is not signalled: Chrome reports blocked ones the same way | Correlate `tabs.onCreated` within a short window after a non-gesture `Page.windowOpen` |
| A finish or answered recovery card further back than `RECOVERY_SCAN` activity entries is not seen, so older open actions stay "unfinished" (the safe side) | Persist the last settle time on the session |
| Without engine steering, host notes (replan, user navigation) are dropped | Queue them as the next turn's prefix |
| Fixed `STOP_GRACE_MS` | Engine-reported cancel completion |
| Tab replaced: a panel already open for the old tab id keeps its `panel:<old id>` port. Not reproduced: on Chromium 156, `tabs.discard` keeps the tab id and fires no `tabs.onReplaced`, and no replacement was seen otherwise (prerender2 activates in place) | Reconcile the old `panel:<id>` port with the session's new id, once a Chrome path that fires `onReplaced` is found |
| Earlier sessions: the newest 20 are listed; older ones are reached by Clear all or retention | Paging in the list |
| Lifecycle history bounded by count | Per-tab windows |
| Helper tabs stay open when the task's tab closes or the browser restarts; the user closes their group | Close the agent's untouched helper tabs in `onTabRemoved` for the main tab |
| A helper tab Chrome brings forward by itself (a page's own leave-page prompt, Phase 0 P8) counts as seen, so the agent won't close it | Tell a Chrome-caused activation from the user's |
| After a worker restart, a toolbar click on a helper tab can come before the sessions load, and opens that tab's own sidebar | Load the helper-to-task map synchronously (none is available in the gesture) |
| A notice follows the badge's entry into `!` only: a card that queues while the badge already shows `!`, and one that arrives while the user is on the task tab, get no notice and are not offered later | Re-offer once when the user switches away from the task tab while attention is pending |
| A replaced task tab (prerender) leaves its old tab id in a notice already on screen: clicking it activates nothing, though the badge and the sidebar name the new id | Rebuild the notice for the new id in `onTabReplaced` |
| A worker that dies inside the 1,000 ms diagnostics debounce loses the entries it logged in that second | Write on every entry, or flush on suspend |
| On Edge a notification click may activate the tab without opening the sidebar: activation is asynchronous, so `sidePanel.open()` can still see the old active tab. The toolbar click works (edge-support.md E3) | Wait for activation before opening, which the click gesture does not allow |

## Needs verification on real Chrome

- `Page.javascriptDialogClosed` arrives on the task tab's debugger session when the user answers the dialog in
  Chrome's UI, including for a dialog from an OOPIF, and before any next `Page.javascriptDialogOpening`.
- `Page.windowOpen` reaches the task tab's debugger session for popups from OOPIFs too (the J13 journey covers the
  main frame), and `Page.setInterceptFileChooserDialog` holds back choosers in branded Chrome 142.
- The native panel close button (CDP cannot press it; J14 uses `sidePanel.close()`), and that the extension is absent
  from Chrome's side panel picker right after a browser start (no `side_panel.default_path`).
- An idle detach and a reattach per turn keep the infobar behavior acceptable, and refs from before the detach never resolve.
- Stop during model inference and during a tool (testing-and-phase0.md row 6) with the real engine and a real provider: the turn
  settles as cancelled within `STOP_GRACE_MS`.
- The badge survives navigation (re-asserted on URL change).

## Tests

```sh
pnpm exec vitest run tests/unit/controller-boundary.test.ts tests/unit/controller-attention.test.ts tests/unit/attention-notice.test.ts tests/unit/diag.test.ts tests/unit/recovery.test.ts
```

- `controller-boundary.test.ts`: port acceptance (wrong tab, extension, page, duplicated or non-canonical ids),
  command parsing and bounds, `__proto__` smuggling; attachment validation (valid text and image files kept, too many,
  unknown kind, bad name, empty text, wrong image type, non-base64, non-canonical padding, byte/mime mismatch, over the
  per-file and total limits); `TurnBudget` driven as production drives it (paging with an
  observation between identical clicks is allowed, back-to-back repeats are refused, action and request caps,
  replan then fail).
- `controller-attention.test.ts`: the controller end to end through a fake port. Only the driver, engine, vault,
  WebMCP detection, and first snapshot are faked; the state machine, store (fake IndexedDB), and tools wiring are
  real. Regressions: a natively answered dialog removes its card and the next dialog gets its own card and answer;
  a new dialog never joins an older card; a second popup after an answered one pauses again; a message during
  setup reaches the first turn; messages lost to a failed setup are reported.
- `controller-attention.test.ts` also (regression): a follow-up after a completed task creates the fresh conversation
  with "Earlier work in this session" and no "interrupted"; Stop then Resume creates one with "Resumed task".
- `controller-attention.test.ts` also (regression, spec §10): a confirm dialog that opens while `navigate` checks the
  leave-page guard pauses the run, and the real tools and actions then send no `Page.navigate` (`cancelled`); after
  the dialog card is answered, the next navigate is sent.
- `controller-attention.test.ts` also (regression, spec §7.7): a start with a text file reaches the turn prompt as an
  `<attachment>` block and the user entry names the file; files sent with a message while the turn runs are refused with
  the steering message.
- `attention-notice.test.ts`: the notice module against the fake browser, with the real `openSidebar()`. A click opens
  the task tab's own sidebar inside the gesture (`sidePanel.open` with no await before it, after `tabs.update`); foreign
  or malformed ids do nothing; a click for a closed tab activates nothing and throws nothing; granting the permission
  while the worker runs still handles a later click (two `listenForNoticeClicks()` calls register one listener); one
  fixed-text notice only with the permission and only while the tab is out of view; a notice no longer wanted after the
  checks is not shown, and one answered while `create()` was in flight is cleared; a revoked permission or a failed
  check never throws; a leftover `attention:*` notice is cleared at startup while unrelated notifications survive.
- `diag.test.ts`: entries logged before a worker restart survive it (a fresh module reads what `storage.session` holds),
  the restored ring keeps the newest 2,000, nothing is written until `diagRestore()` opts in, a corrupt stored value is
  ignored and a malformed entry dropped without losing its intact neighbours, and a burst of entries costs one write.
- `controller-attention.test.ts` (spec §10, A15): a card on a background task tab shows one notice with no page details,
  and answering it clears the notice; no notice while the user is on the task tab (`attention.notice` `in_view`);
  without the permission the `!` badge still shows and nothing throws; routine progress never notifies; a card answered
  before the permission and tab checks finish leaves no notice.
- `controller-attention.test.ts` (spec §15): each abnormal end names its cause (`cancelled`, `provider_or_network`,
  `browser`, `restart`); the `session` summary counts an `uncertain` action in `journal`; the export carries no task text,
  typed value, page URL, or key.
- `recovery.test.ts`: DO NOT REPEAT vs. safe, settled labels, no line or section injection, bounds under hundreds
  of actions, actions before a finish or an answered recovery card treated as history while later ones stay
  unfinished.
- `controller-attention.test.ts` also covers, as regressions seen failing first: the recovery card holding the first
  turn of a Resume with an unsafe unfinished action; earlier-lifetime sessions listed, opened here, resumed explicitly,
  deleted, cleared with Clear all, and pruned after the retention period; a CSV wider than CSV allows refused; a
  dataset deleted while a batch is being added staying deleted; history cleared while a settled turn still marks its
  dataset complete leaving no dataset behind, and no checkpoint or `result` activity row either; the page limit; `incomplete` after Stop but not after
  a clean turn end; a panel close with no view connected stopping the run; a replaced tab keeping panel options; a
  failed attach in user terms; a Stop from a lagging view refused;
  grants ending with the turn; page tools rediscovered after navigation; a session displaced by Open and reopened
  answering a follow-up in a fresh conversation (the displaced conversation closed); a recovery card answered with
  "completed" not raised again on the next Resume (one answered with Stop is). Steering, with a fake turn that emits
  `steering_applied` when it delivers a steer: an undelivered steer is shown once and reported as not delivered on
  Stop, and becomes a follow-up when the turn ends; a delivered one is neither reported nor resent; one refused after
  the turn's end took it along is delivered once.
  And as coverage of existing behavior: an
  explicit close during a model request (stopped, late tool call cancelled with no CDP sends, reopen shows it), an
  unclassified close (`sidebar_closed`, the held tool dispatches only after Resume), the three debugger-detach
  outcomes, a user navigation pause with the re-observe steer, the A46 origin change, and Revoke.
