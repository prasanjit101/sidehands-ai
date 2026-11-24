# Session logic: status machine, sidebar-close classifier, grant rules

| | |
| --- | --- |
| Files | `lib/session/state.ts`, `lib/session/lifecycle.ts`, `lib/session/grants.ts` |
| Tests | `tests/unit/state.test.ts`, `tests/unit/lifecycle.test.ts`, `tests/unit/grants.test.ts` |
| Spec | §2, §2.1, §3.3–§3.6, §4, §4.1, §8.2, §8.3, §9.5.3, §9.6.5, §10, §10.1, §11.2; acceptance A01, A03, A04, A06–A10, A16, A38, A43–A47 |
| Supersedes | `docs/implementation/session-logic.md` (pre-review version; out of date) |

## Purpose

These are three pure, deterministic modules. They hold no state, do no I/O, and make no extension or
CDP calls. The session controller owns the session record, the lifecycle event history, and the grant
list. It calls these modules to decide:

- **`state.ts`**: whether a status change is legal, and what the next status is (§8.2).
- **`lifecycle.ts`**: whether a sidebar Port disconnect was a tab-switch hide, an explicit close, a
  tab close, or unknown, and what to do about it (§4.1).
- **`grants.ts`**: whether an "Allow this tool for this task" grant covers a call, and which grants
  survive a navigation (§10.1, §9.5.3, §9.6.5).

## Public API (final)

```ts
// lib/session/state.ts
export type SessionEvent = 'start' | 'pause' | 'respond' | 'stop' | 'stopped' | 'complete' | 'fail' | 'interrupt' | 'resume' | 'settle';
export function transition(from: SessionStatus, ev: SessionEvent, attention?: AttentionCategory | null): SessionStatus | null;
export function isActive(s: SessionStatus): boolean;
export function canResume(s: SessionStatus, attention?: AttentionCategory | null): boolean;
export function acceptsMessage(s: SessionStatus): 'steer' | 'follow_up' | 'reject';

// lib/session/lifecycle.ts
export type LifecycleInput =
  | { kind: 'panel_connected'; tabId: number; at: number }
  | { kind: 'panel_disconnected'; tabId: number; at: number }
  | { kind: 'panel_closed_event'; tabId?: number; windowId: number; at: number }   // sidePanel.onClosed
  | { kind: 'tab_activated'; tabId: number; windowId: number; at: number }
  | { kind: 'tab_removed'; tabId: number; windowClosing: boolean; at: number }
  | { kind: 'tab_replaced'; addedTabId: number; removedTabId: number; at: number }
  | { kind: 'tab_moved_window'; tabId: number; windowId: number; at: number };
export type CloseClassification = 'hidden' | 'explicit_close' | 'tab_closed' | 'unclassified';
export const DISCONNECT_SKEW_MS = 1_000;
export function classifyDisconnect(tabId: number, history: LifecycleInput[],
  tabState: { exists: boolean; active: boolean; windowId?: number }): CloseClassification;
export function closeAction(c: CloseClassification, policy?: 'pause' | 'stop'): 'none' | 'pause' | 'stop';

// lib/session/grants.ts
export function actionScriptGrantable(req: { world: 'isolated' | 'page'; effects: ScriptEffect[] }): boolean;
export function actionGrantCovers(g: Grant, req: { origin: string; world: 'isolated' | 'page'; effects: ScriptEffect[] }): boolean;
export function webmcpGrantCovers(g: Grant, req: { toolName: string; origin: string; definitionHash: string }): boolean;
export function grantsAfterOriginChange(grants: Grant[], newOrigin: string, previousOrigin: string): Grant[];
```

Differences from `00-architecture.md`:

- `transition` and `canResume` take an optional `attention` category.
- `classifyDisconnect` takes an optional `tabState.windowId`.
- `closeAction` and `DISCONNECT_SKEW_MS` are extra exports.
- `grantsAfterOriginChange` requires `previousOrigin`.

The reasons are given below.

---

## 1. `state.ts`: status transitions (§8.2)

### Transition table

`transition` returns `null` for every pair not listed here. On `null`, the caller ignores the event:
it persists nothing and dispatches nothing.

| From | Event | To | Notes |
| --- | --- | --- | --- |
| idle | start | running | New task, or a follow-up turn. |
| running | pause | needs_attention | Approval, information, dialog, foreground, sidebar_closed, user_navigation, and so on. |
| running | stop | stopping | Advance the generation and close the dispatch gate first (§8.3). |
| running | complete | completed | Engine turn ended after a host-verified `finish`. |
| running | fail | failed | |
| running | interrupt | interrupted | Debugger lost, worker died, or browser restarted. |
| running | settle | idle | Engine turn ended without a verified finish. Waits for a follow-up. |
| needs_attention | respond | running | The pending request was answered, including Reject (the tool then returns `rejected`). |
| needs_attention | resume | running | **Only if `attention === 'sidebar_closed'`.** Any other category, or none, returns `null`. |
| needs_attention | stop | stopping | |
| needs_attention | fail | failed | |
| needs_attention | interrupt | interrupted | |
| needs_attention | complete | completed | The engine turn ended while paused. The controller clears `pendingAttention`. |
| needs_attention | settle | idle | The engine turn ended while paused. The controller clears `pendingAttention`. |
| stopping | stopped | stopped | |
| stopping | interrupt | **stopped** | The worker died or the browser restarted during cleanup. The user already chose Stop. |
| stopped / failed / interrupted | resume | running | Fresh run from a new observation plus a recovery summary (§3.4, §11.2). |
| completed | start | running | Follow-up task in the same session. |

### Decisions

- **Resume can never answer a pending request (§9.5.3, §10.1, A43).**
  - The table itself refuses `needs_attention --resume-->` unless the category is `sidebar_closed`.
    That pause is the §4.1 fallback, which offers Resume and Stop.
  - Every other pause is answered through `respond`, which the controller fences by `requestId` and
    `generation`.
  - A caller that skips `canResume` and only checks `transition(...) !== null` is still safe.
  - Omitting `attention` fails closed.
- **The end of an engine turn always leaves `needs_attention` (A04).**
  - An external pause (sidebar_closed, user_navigation, dialog, popup) can land while a model request
    is in flight. Pausing only blocks side effects, so the model can still answer with text and end
    the turn.
  - The engine can't end a turn while a host tool's `execute()` is pending. So when the turn has
    ended, nothing is waiting on the user's answer.
  - `settle → idle` and `complete → completed` reflect that fact. Before this fix, these were
    illegal, so a later Resume moved a session with no live turn to `running`. It then held the
    single-task slot (§2.1) forever, and `acceptsMessage` steered messages into a turn that didn't
    exist.
- **No self-loops.** A second `pause` while paused, or a second `stop` while stopping, returns `null`.
  Treat it as "already paused" or "already stopping". If a newer request should replace the pending
  one, the controller decides that.
- **`stopping` only ends in `stopped` (§3.4, §8.3).** These events are late results of the cancelled
  run, so they are illegal from `stopping`: `complete`, `fail`, `settle`, `pause`, `respond`,
  `resume`, `start`. A cleanup error goes to diagnostics, and the controller still sends `stopped`.
- **`respond` is legal only from `needs_attention` (A16).** A response that arrives after Stop can't
  restart anything. This is the second line of defense; the first is the `requestId`/`generation`
  fence.
- **`interrupt` is legal only from running, needs_attention, or stopping.** At browser restart, mark
  only those (§4 "Browser restarts").
- **`start` is legal only from idle and completed.** A tab whose session is stopped, failed, or
  interrupted gets a `new_session`, which starts at idle. Grants never carry over (§10.1).
- **Unknown values fail safely.** An unknown status or event, including prototype keys such as
  `constructor` or `__proto__` from a corrupt persisted record, yields `null`, `'reject'`, or
  `false`.

### Helpers

- **`isActive(s)`**: `running | needs_attention | stopping`. These hold the extension's single
  running-task slot (§2.1). A stopping session still blocks a new start until cleanup ends.
- **`canResume(s, attention?)`**: `transition(s, 'resume', attention) !== null`. True for stopped,
  failed, interrupted, and for needs_attention with `sidebar_closed`. Whenever it is true, resume
  leads to `running`.
- **`acceptsMessage(s)`**:

  | Status | Result |
  | --- | --- |
  | running | `steer` (§3.6, A47). With an engine that lacks `steer`, the controller queues the message until the turn settles. |
  | idle, completed | `follow_up` (a `start`). |
  | everything else | `reject`. While paused, the user answers through `respond` (for example `provide_info` with `text`). After stop, fail, or interrupt, the user must explicitly Resume (§3.4). |

### Controller obligations (state)

1. **Persist only non-null results.** Process events serially per session.
2. **Report `complete` or `settle` only after `turn.result` has resolved**, never from inside a tool.
   If the status was `needs_attention`, set `pendingAttention = null` in the same write.
3. **Map commands to events:**
   - The `resume` PanelCommand, and a `respond` whose `response === 'resume'`, both map to
     `transition(s, 'resume', session.pendingAttention?.category)`.
   - A `respond` whose `response === 'stop'` maps to `stop`.
   - Every other `respond` maps to `respond`.
   - Validate every `respond` against `pendingAttention.requestId`, `generation`, and `responses`
     before calling `transition`.
4. **Resume behaves differently depending on where it comes from.**
   - From `needs_attention`: reopen the dispatch gate for the live turn (it is still live; if it had
     ended, the status would already be idle or completed).
   - From stopped, failed, or interrupted: start a fresh run with a new `runId`, `generation + 1`, a
     re-observation, and a recovery summary (§11.2).
5. **A dialog pause that settles leaves the page dialog open.** Once the status is idle, nothing
   dispatches. The next turn's driver call surfaces the open dialog again, or the user handles it
   natively on the tab.

---

## 2. `lifecycle.ts`: sidebar close classification (§4.1)

### Inputs

- **`history`**: every `LifecycleInput`, for all tabs, in the order the service worker received
  them, with `at = Date.now()`.
  - Sources: the panel Port's connect and disconnect (`panel:<tabId>`), `sidePanel.onClosed`,
    `tabs.onActivated`, `tabs.onRemoved` (`removeInfo.isWindowClosing`), `tabs.onReplaced`, and
    `tabs.onAttached` (as `tab_moved_window`).
  - Keep it in memory. Bound it to a few hundred events, and never carry it across a browser restart.
  - It must still contain the `panel_connected` that started the current panel view.
- **`tabState`**: a fresh `tabs.get(tabId)` taken when classifying: `{exists, active, windowId}`.
  Chrome updates its tab model before it dispatches `onActivated`, so `active: false` catches a switch
  whose event hasn't been recorded yet.
- **The disconnect classified** is the latest recorded `panel_disconnected` for `tabId`. If none is
  recorded, the disconnect is taken to be "now".

### Panel view and skew window

- **`before`**: the events after A's last `panel_connected` that precedes the disconnect, up to the
  disconnect.
- **`after`**: the events within `DISCONNECT_SKEW_MS` (1 s) after the disconnect. These cover an
  `onActivated`, `onClosed`, or reconnect delivered after the Port disconnect that relates to it.
- **`view`**: `before` plus `after`.

### Rules (first match wins)

| # | Signal | Class |
| --- | --- | --- |
| 1 | `tab_removed` for A anywhere in history (tab IDs are not reused within a browser session) | `tab_closed` |
| 2 | `tab_replaced` with `removedTabId === A` | `hidden` |
| 3 | `tabState.exists === false` | `tab_closed` |
| 4 | `tabState.active === false` | `hidden` |
| 5 | `tab_moved_window` for A in `view` | `hidden` |
| 6 | In A's window, the last `tab_activated` in `before` or the first one in `after` is for another tab | `hidden` |
| 7 | `panel_closed_event` with `tabId === A` after the last in-window `tab_activated` in `before`, or anywhere in `after` | `explicit_close` |
| 8 | `panel_connected` for A in `after` | `hidden` |
| 9 | Nothing correlates | `unclassified` |

Notes on the rules:

- **A's window (rules 6 and 7)** is `tabState.windowId`, or else the last window recorded for A in
  the history (from `tab_activated`, `tab_moved_window`, or `panel_closed_event`). If neither is
  known, activations in every window count, which errs toward hidden.
- **Rule 6 applies even if the user has since returned to A** (A03, A08). An activation that is
  separated from the disconnect by a re-activation of A doesn't count, so a switch early in a
  long-lived view can't mask a later real close.
- **Rule 7 ignores an `onClosed` that came before A's last re-activation.** That event belonged to an
  earlier hide in the same surviving view, so it is ignored (fixes the stale-onClosed stop). An
  `onClosed` with no `tabId` (window-level panel), for another tab, or from an earlier view never
  counts.
- **Rule 8 (A10)** covers a panel view that reloaded or recovered: it reconnected right away with no
  close signal. An explicit close followed by a quick reopen still matches rule 7 first.

### `closeAction(c, policy = UNCLASSIFIED_PANEL_CLOSE)`

| Class | Action |
| --- | --- |
| `hidden` | `none`. Hiding is not a status change (§8.2). |
| `tab_closed` | `stop` (§3.4, §4). |
| `explicit_close` | `stop` (§2, §3.4). |
| `unclassified` | `policy`, currently `'pause'`. The controller sends `pause` with category `sidebar_closed`, so reopening the panel offers Resume and Stop. |

### Controller flow on a panel Port disconnect for A

1. **Record the disconnect.** Call `tabs.get(A)` and classify.
2. **Act immediately on `hidden` or `tab_closed`.** No later signal can turn `hidden` into a stop:
   tab removal is handled separately (below).
3. **Defer `explicit_close` or `unclassified`.**
   - Suspend new side effects without changing status (§4.1, "suspend new side effects while
     resolving").
   - Once `DISCONNECT_SKEW_MS` has passed since the disconnect, call `tabs.get(A)` again, classify
     again, and apply `closeAction` to that result. If the result is `none`, reopen the gate.
   - The deferral matters. If `onClosed` comes before the disconnect and `onActivated(B)` comes just
     after, an immediate classification says `explicit_close`, but after the window it is `hidden`.
     Likewise, a reload's reconnect only becomes visible within the window.
4. **Separate stop paths.** These stop whatever the panel's state is:
   - `tabs.onRemoved(A)` (A06: the panel may have been hidden long before).
   - The debugger's `onDetach` with reason `canceled_by_user` (A49).
   - The extension's Stop and Close commands.
5. **`tab_replaced → hidden` only says the user didn't close the panel.** The controller still has to
   rebind `ownerTabId` to `addedTabId` (and give the new id tab-specific panel options), or interrupt if
   the debugger target is lost.
6. **`sidePanel.onClosed` with no view connected.** No disconnect will follow, so the controller
   classifies as if the view's disconnect were now (it appends one to a copy of the history). With a
   view connected it waits for that view's own disconnect. Only a view on the task tab itself counts
   (`hasOwnView`): the task's sidebar shown on a helper tab (`&on=`, spec §3.7) records no
   `panel_connected`/`panel_disconnected` and never takes part in classification.

---

## 3. `grants.ts`: task-grant coverage (§10.1, §9.5.3, §9.6.5)

### Rules

- **Origins.** Origins are compared as exact `URL.origin` strings (scheme + host + port).
  - Callers pass `new URL(url).origin` or the CDP frame's `securityOrigin`.
  - http vs https, different ports, subdomains, parent domains, and suffix tricks never match.
  - A non-canonical serialization (for example an uppercase host) doesn't match either. That fails
    closed: the user is asked again.
- **Origin and identity values that never match.**
  - Opaque origins (`"null"`: sandboxed frames, `data:`, `about:blank`) never match.
  - The empty string, and any value that isn't a string (a corrupt record or an unresolved frame
    origin), never matches. This holds even when the grant has the same missing value.
- **`actionScriptGrantable` (§9.5.3)** requires all of the following:
  - `world === 'isolated'` (A45: a page-world script is never grantable).
  - A non-empty `effects` array.
  - Every effect in `{ui_state, form_values}`. An empty, missing, or unknown effect list is not
    grantable.
- **`actionGrantCovers`** requires all of the following:
  - `kind === 'action_script'`.
  - A request origin that is a real site origin.
  - The grant's origin equals the request origin.
  - `actionScriptGrantable(req)`.

  It covers the class of script, not a specific source.
- **`webmcpGrantCovers` (§9.6.5)** requires all of the following:
  - `kind === 'webmcp'`.
  - The same site origin.
  - The same non-empty `toolName`.
  - The same non-empty `definitionHash`. A38: a re-registered tool with a changed definition is not
    covered.
- **`grantsAfterOriginChange(grants, newOrigin, previousOrigin)`** implements §10.1 and A46.
  - It returns `grants` unchanged only when `newOrigin` is a site origin and equals `previousOrigin`.
    Otherwise it returns `[]`.
  - All grants end on a top-level origin change. That includes a grant whose own origin equals the
    new one, such as a grant made for a cross-origin frame on that origin.
  - Returning to the earlier origin revives nothing.
  - `previousOrigin` is required. The earlier optional form took a grant's own origin as a stand-in
    for the tab's origin, which kept a frame grant when the tab navigated to the frame's origin.
  - A missing `previousOrigin` (an untyped caller) fails closed.

### Controller obligations (grants)

- **Navigation.** On every committed main-frame navigation of the assigned tab, call
  `grantsAfterOriginChange(grants, newTopOrigin, previousTopOrigin)`. A same-document navigation
  can't change the origin.
- **Grants end with the task, and with the turn.** Clear `session.grants` on `completed`, `stopped`,
  `new_session`, and when a turn settles (`idle`): the agent handed control back to the user, the next
  instruction is approved afresh, and navigation while the debugger is detached between turns is
  never observed (A46). Each bulk end is logged as `grant.revoke` with a reason (spec §15).
- **Revocation takes effect before the next dispatch**, including for a call already past the grant
  lookup: the tools layer re-checks the `grantId` after its last await before dispatch.
- **A44: an uncertain granted script.** If a granted script shows navigation, network activity, or a
  dialog, mark the result `uncertain`, remove that grant by `grantId`, then pause.
- **Offering "Allow this tool for this task".**
  - For an action script, offer it only when `actionScriptGrantable(req)` is true and the origin is a
    site origin.
  - For a WebMCP tool, never offer it when `grantForbidden(...)` (`lib/webmcp/policy.ts`) is true.
- **Re-check risk at call time.** `definitionHash` excludes annotations, so re-run `riskSignals` on
  every call made under a grant.
- **Revocation.** Revoking a grant filters it out of `session.grants` before the next dispatch.
- **Journal.** Record the `grantId` on every action dispatched under a grant.

---

## Security and invariant notes

- **No tab switch causes a stop.** Every deactivation signal (rules 2, 4, 5, 6) is checked before
  `onClosed` (rule 7). Ambiguity resolves to `hidden` or to the `pause` policy, never to a silent stop
  (§4.1 release gate, A08).
- **Nothing runs without an answered approval.** Resume can't answer a pending request (the state
  table refuses it). A response after Stop can't restart a run (A16).
- **Grants fail closed** on any representation mismatch, opaque or missing origin, missing tool
  identity, or unknown effect.
- **No live turn is ever stranded.** A session in `running` or `needs_attention` either has an engine
  turn behind it or is on its way to a terminal state (the turn-end transitions out of
  `needs_attention`).
- **No I/O.** These modules make no extension API or CDP calls and need no CSP exceptions.

## Known limitations and ponytail ceilings

| Ceiling | Effect | Upgrade path |
| --- | --- | --- |
| `DISCONNECT_SKEW_MS = 1000` is fixed | Signals arriving later than this aren't correlated. A close followed by a switch within the window reads as `hidden` (the task keeps running; this is the deliberate direction of error). | Tune from Phase 0 traces. Make it per-Chrome-version only if the traces differ. |
| `tab_moved_window` marks the whole panel view `hidden` | An explicit close after a window move in the same view is not stopped. | Restrict the rule to moves adjacent to the disconnect, like rule 6, if Phase 0 shows panels survive moves. |
| Rule 8 trusts any reconnect of A within the skew | A user who closes the panel and reopens it within 1 s without Chrome firing `onClosed` keeps the task running. | Acceptable: the user reopened the panel. |
| A turn that ends during a dialog pause goes to `idle` | The page dialog stays open with no pending request in the sidebar. | Have the controller re-raise an open dialog at the next turn start (driver dialog state). |
| `UNCLASSIFIED_PANEL_CLOSE = 'pause'` | Real closes that can't be classified pause instead of stopping (the §4.1 fallback). | Flip to `'stop'` in `lib/shared/limits.ts` only after Phase 0 shows that rule 7 is reliable. |

## Phase 0: what must be verified on real Chrome (minimum 142 and current stable)

1. **When `sidePanel.onClosed` fires.**
   - Does it fire on a user close, on a tab-switch hide, and on a window close?
   - Does it carry `tabId` for tab-specific panels? Rule 7 depends on this.
2. **Event order and latency.** Measure the gap between the Port disconnect, `tabs.onActivated`, and
   `onClosed` for a switch and for a close. Set `DISCONNECT_SKEW_MS` from the 99th percentile.
3. **`tabs.get(A).active` on a switch.** Confirm it is already `false` when the Port disconnect for a
   switch is processed (rule 4).
4. **What happens to the panel document on a switch.** Is a tab-specific panel destroyed or kept
   alive? This decides whether every switch starts a new view (`panel_connected`).
5. **Reconnect latency.** Measure how fast the panel reconnects after a view reload or crash (rule 8,
   A10).
6. **`tabs.onReplaced` on Chrome 142+.** Does it still occur, given that prerender2 activates in
   place? Partial answer (Chromium 156, throwaway probe): `chrome.tabs.discard` keeps the tab id and fires no
   `onReplaced`, and no replacement was observed otherwise. A speculation-rules prerender did not activate in the
   headless harness, so prerender is still unmeasured.
7. **The fallback decision.** Decide whether the explicit close vs hide distinction is reliable
   enough to flip `UNCLASSIFIED_PANEL_CLOSE`.

## Tests

Run:

```sh
pnpm exec vitest run tests/unit/state.test.ts tests/unit/lifecycle.test.ts tests/unit/grants.test.ts
```

The three files hold 59 tests.

- **`state.test.ts`**
  - The full status × event matrix against the table above.
  - Journeys: approval pause, then complete, then follow-up; A16 response after Stop; late results
    during stopping; A09 stays stopped.
  - A04: Resume gated by category, including when a caller skips `canResume`.
  - A04: a turn ending during a pause goes to idle or completed, and a late Resume is ignored.
  - Browser-restart marking; message routing (A47); the run slot; prototype-key and unknown-value
    safety.
- **`lifecycle.test.ts`**
  - A01, A03, A08: repeated switches with `onClosed` on every hide never stop.
  - Activation after the disconnect; background at re-query; window move; tab replaced; unknown
    window.
  - A10: reconnect after a disconnect (and the negatives: another tab's reconnect, a reconnect beyond
    the window).
  - Explicit close, including `onClosed` after the disconnect, close-and-quick-reopen, and a stale
    `onClosed` from an earlier switch in the same view.
  - Cross-window switches; uncorrelated late switches; foreign or tabless `onClosed`.
  - A06, A07, and window close; the fallback policy.
- **`grants.test.ts`**
  - Grantable effects and worlds (A45); exact-origin matching (scheme, port, subdomain, suffix, case).
  - Opaque, empty, and missing origins; missing tool identity.
  - A38 changed definition.
  - A46 origin change: frame grant, same-origin keep, no revival, opaque target, missing
    `previousOrigin`.
