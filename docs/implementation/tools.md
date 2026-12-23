# Host tools (`lib/tools/index.ts`)

The tool layer between the engine and the browser modules. Each tool call the model proposes is validated, fenced
to the run, approved where needed, journaled, dispatched through `lib/cdp/*` or `lib/webmcp/bridge.ts`, settled, and
returned as a `ToolOutcome`. `execute()` never throws (spec §7.3: a model-chosen tool is only a proposal). The session
controller implements the `ToolContext` it runs against (`lib/tools/context.ts`).

## Spec coverage

| Spec | Where |
| --- | --- |
| §7.3, §9 narrow arguments, validated independently of the model | `obj()` schemas (`additionalProperties:false`, bounded strings); `validateArgs` in `wrap()` before any fence or dispatch |
| §8.3, §10 run fence: no dispatch while paused or after Stop | `admit()` (budget, then `ctx.gate`), and again in `journaled()` after the journal write, the last await before the module; inside the module, `held(t, signal)` on `ctx.target.dispatchOpen` right before dispatch |
| §3.5, A33 approvals and calls apply to the document they were made for | admitted epoch checked before dispatch (`movedFrom`); `pinDocument()` for action scripts; `PAGE_CHANGED` after an approval |
| §9.2, §11.1 journal intent before dispatch, evidence after, redacted | `journaled()`, `summarize()`, `settledAs()` |
| §3.5, §10, A14, A17 outcomes that need the user pause the run | `askFor()` in `wrap()`: popup, leave-page guard, page-tool step, unresponsive tab (`foreground`) |
| §9.2 step 5 observe the resulting state | `withObservation()` in `act()`; `followNavigation()` in `lib/cdp/actions.ts` |
| §9.5 run_script extract/action, datasets | `runScriptTool()`, `saveRows()` |
| §9.5.3, §10.1, A43–A45 action-script approval, frame origin, grants, undeclared effects | `runScriptTool()` action branch, `frameOrigin()`, `pinDocument()` |
| §9.6.3–§9.6.6, A37, A38, A41, A42 WebMCP exposure, validation, approval, untrusted output | `buildHostTools()` page defs, `exposableSchema()`, `callTool()`, `listTools()`, `redactResult()` |
| §2.1, A13 screenshots only for image-capable runs | `capture_page` dropped unless `ctx.imageResults` |
| §13, A25 no secrets in logs | `logged()` on activity labels/summaries and journal evidence; fill values never logged |

## Public API

```ts
export function buildHostTools(ctx: ToolContext, startTools: PageToolRecord[]): { tools: HostToolSpec[]; pageToolNames: string[] };
```

Built once per conversation. `startTools` is the start snapshot of page tools (the controller passes listed,
non-oversized tools); `pageToolNames` are the exposed `page__*` names for the instructions and the sidebar.

Host tools: `inspect_page`, `navigate`, `navigate_history`, `click`, `hover`, `fill`, `press_key`, `select_option`,
`set_checked`, `scroll`, `wait_for`, `extract`, `read_console`, `run_script`, `webmcp_list`, `webmcp_describe`,
`webmcp_call`, `capture_page` (image-capable runs only), `request_user_input`, `update_progress`, `finish`. Plus up to 20 `page__<name>`
tools (§9.6.3).

`click` takes a `ref` and an optional `text`: the one visible element inside the ref with that whole text is clicked, for
rows, list items and cards that have no ref (cdp doc "`click` and `hover`"). The journal records both.

`finish` ends the run with a status, a summary, and the evidence observed. Its contract asks the model for a compact
result: the description bounds the summary to at most 4 short lines in total (a bullet counting as one line), outcome
first, with no preamble, no restating the task, no headings, and no long page quotations; the supporting detail belongs
in `evidence`, which the sidebar shows collapsed under the result and renders as plain text. The same bound is in the
system instructions (`# Finishing`). `summary` gained a description; the required fields, `pattern`, and `maxLength` are
unchanged.

`update_progress` takes `done`, an optional `total` (at least `done`, else `invalid_input`) and a `note` of at most 400
characters, and calls `ctx.reportProgress`. It is not a browser action: no gate, approval, journal entry or action
budget, though its activity row is written like any other. The controller refuses it after `finish`. What a higher `done`
allows is the controller's business (spec §11.3,
[controller-and-background.md](controller-and-background.md#budgets-spec-113)).

## How it works

### Every call (`wrap`)

1. Calls are serialized per conversation, so input never interleaves and two cards are never raised by parallel calls.
2. `validateArgs(inputSchema, input)`; on failure, `invalid_input` with no fence, journal, or dispatch.
3. Activity row with a redacted label (`logged()`); `script` details for run_script.
4. While `run()` executes, a listener notes any non-alert `Page.javascriptDialogOpening` on the target.
5. A thrown error becomes an outcome (`thrown()`: detached → `error`, `PageTimeout` → `needs_attention`, anything
   else → `error` "The tool failed unexpectedly." with the defanged message in `evidence`: the model gets it, the
   activity log does not, spec §14).
6. `needs_attention` → `askFor()` picks the card, then `requestAttention(..., ['completed','stop'])` is awaited
   (a leave-page card also offers `allow_once`: if the tab still shows the same document, `dropLeaveGuard()` removes
   its guard and the tool runs once more; still guarded then, the second refusal below declines it. Another document
   by then: nothing is removed or resent. After every run, `restoreLeaveGuard()` puts back a guard the step did not
   leave; refusals are per document, not per URL):

   | Outcome | Card |
   | --- | --- |
   | a blocking dialog was seen | none: the controller raised `dialog` from the driver signal; the next gate waits |
   | `data.popupUrl` | `popup` |
   | `data.reason === 'beforeunload'` (leave-page guard, nothing sent) | `manual_step`; with `data.checked === false` it says the check could not be done and nothing was done, not that the page has a guard |
   | the same, a second time for a page the user was already asked about | none: `rejected`, so a retry cannot raise the card again (spec §10) |
   | `data.reason === 'user_interaction'` (set by `callTool`) | `manual_step` |
   | anything else (input not acknowledged, renderer unresponsive, stuck `wait_for`) | `foreground` (A14) |

7. Activity updated with a redacted summary and any `datasetId`, and `diag('tool.outcome', {tool, status})`, so the
   diagnostics tell `uncertain` from `success` for every tool (the engine's `tool_end` has only `isError`, spec §15).
8. `bounded()`: an outcome whose JSON is over `LIMITS.toolResultMaxChars` (160,000) reaches the model cut, with its
   status, a clipped summary and hint, and `data.truncatedResult`. Every module bounds its own output; this is the
   backstop for page functions that run in the page's own world, where the page can defeat an in-page limit.

### Effects (`admit` → `journaled`)

`admit()` runs `checkBudget`, then `gate`, and returns the admitted document epoch. `journaled()` writes intent
(`journalPrepare`), then checks `gate` **again**, the document (`moved()`), and that the grant the call relies on
(`entry.grantId`) was not revoked meanwhile. If any fails, nothing is dispatched and the row settles `cancelled`
(outcome `cancelled`, `MOVED` — a `stale_reference` with an inspect hint — or `REVOKED`, a `rejected` saying it now
needs approval). The action-script and page-tool dispatchers check the grant once more after their leave-page check,
their last await before the module (spec §10.1 "Revoking takes effect before the next dispatch"). Otherwise it
dispatches and settles with `settledAs(out)`:

| Outcome | Journal |
| --- | --- |
| `success` | `verified` |
| `needs_attention` with `data.reason: 'beforeunload'`, or `data.reason: 'grant_revoked'` | `cancelled` |
| any other non-success with `data.dispatched: true` (input, navigation, script, or page tool already reached the page) | `uncertain` |
| `uncertain`, `needs_attention` (input may still arrive) | `uncertain` |
| `cancelled` | `cancelled` |
| anything else (nothing was sent) | `failed` |

`failed` is only ever "nothing reached the page", because recovery may take it as safe to repeat (spec §11.1, §11.2,
A18). `data.dispatched` comes from `lib/cdp/actions.ts` (cdp doc, "Wiring"), from the runner for an action script that
threw, and from `callTool` for a bridge `error` (the bridge returns `error` only after the call reached the page).

Retry classes: `navigate`, `hover`, `scroll`, `wait_for`, extraction, and unflagged page-tool calls are `safe`;
`navigate_history` reload is `unsafe`; back/forward (a repeat moves one page further), clicks, fills, keys, selects,
checks, action scripts, and risky page-tool calls are `reconcile`.

Read tools (`inspect_page`, `extract`, `read_console`, `capture_page`, `webmcp_list`, `webmcp_describe`) pass the gate
but are not journaled.

### The page after an action (`withObservation`)

Spec §9.2 step 5. Every `act()` tool except `scroll` (extraction loops scroll often and read with scripts) returns, on
`success` or `uncertain`, `data.observation`: a bounded (4,000 characters) `inspect_page` delta against the model's last
snapshot, taken by the host after the action settled. A new document has no earlier snapshot, so it shows the top of
the new page with fresh refs and the truncation footer. The hint points at the observation (an `uncertain` outcome
keeps its own hint after it). Nothing is observed after an outcome that did not happen (`stale_reference`, `rejected`,
…) or that pauses for the user, after Stop, while the run is paused or fenced off (`held()`: like every other read,
spec §8.3, §10; security review), or on a detached tab; a page that can't be read returns the outcome unchanged. The observation becomes the registry's last snapshot, so the model's next delta is relative to it.

### run_script

- Input is validated twice: the tool schema, then `validateScriptRequest` (frameRef → `frameId`).
- **extract:** admitted, journaled `safe`, run on `ctx.target`; real rows go to `appendDataset(label, rows, provenance)`.
  Empty stays empty (A29).
- **action:**
  1. Target frame = `frameRef` or the main frame. Origin = `ctx.origin()` for the main frame, else `frameOrigin()`:
     `Page.getFrameTree` on the frame's own session (`frameSession`), its `securityOrigin`. A frame that isn't in the
     tree returns `not_found`, and an unreadable tree returns `unavailable`. Nothing is asked or run in either case.
  2. `pinDocument(target, frameId)` starts watching before the lookup. `moved()` is true once the main epoch changes, or
     the frame sees `frameNavigated`, `frameDetached`, or a target attach/detach for its id (an OOPIF swap).
  3. A grant covers the call only via `actionGrantCovers({origin: frameOrigin, world, effects})`. Otherwise the
     approval card shows the purpose, source, args, effects, world, frame origin, and frame id. "Allow for task" is
     offered only for isolated `ui_state`/`form_values` scripts on an http(s) origin, and it grants **that frame's origin**.
  4. After approval, `moved()` returns `PAGE_CHANGED`, and nothing is granted or run.
  5. `journaled(moved = pin.moved)` dispatches. First, when the effects include `navigate` or `submit`, the leave-page
     guard (`leaveGuard(ctx.target, signal, true, 'Action script')`, fail closed, Phase 0 P8): a hit returns its
     `needs_attention` outcome, nothing runs, `wrap()` raises `manual_step`, and the row settles `cancelled`. Then
     `runScript(pin.target, …)`. `pin.target` refuses `Runtime.evaluate`
     once `moved()` is true. The runner maps that refusal to `stale_reference` ("nothing was executed"), so a commit
     during the runner's own awaits (hash, queue) can't run approved code on another document.
  6. A44: under a grant, if the script was **evaluated** (`success`, `uncertain`, `error`), any observed navigation,
     network request, or dialog → outcome `uncertain`, the grant is revoked, and an `uncertain_outcome` card is awaited.
     The controller queues it behind any dialog card that is showing.
  7. A43, spec §3.5 "after approval, observe the page again": a script that ran (`success` or `uncertain`) comes back
     with `data.observation`, a bounded (4,000 characters) `inspect_page` delta taken by the host, unless a dialog the
     script opened blocks the page; if the page can't be read, the hint says to call `inspect_page`. Other approvals
     and manual steps (page tools, `request_user_input`, attention cards) still re-observe through the hint: the model
     must call `inspect_page` before acting.

### Helper tabs (`open_tab`, `switch_tab`, `close_tab`; spec §3.7)

- `ctx.target` is the working tab. `open_tab` checks the URL in its schema (`^https?://`, so nothing opens for a bad
  one), asks the controller for a background tab (`ctx.openTab`), then runs the same `navigate` step as the `navigate`
  tool on it. Its result adds `data.tab` and `data.tabs`.
- `switch_tab` and `close_tab` pass the fence, then the controller decides: only the main tab and the task's helper
  tabs are reachable, and `close_tab` leaves open a helper tab the user has looked at. Every result lists the task's
  tabs in `data.tabs`, so the model can recover a lost id.
- Refs, page tools and the observation baseline belong to one tab: the attachment changes, so `attach()` clears them
  as it does for a new turn.

### WebMCP

- `listTools()` refreshes through the controller. It revokes any webmcp grant whose tool (same name and origin) is now
  listed only with other definition hashes (A38). It is used by `inspect_page` (summary line) and by
  `webmcp_list`/`describe`/`call` and the `page__*` tools.
- `webmcp_call`: admit, then list. If the document changed since admission, it returns `MOVED`: the listing would be
  another page's. Next it resolves the name (and `frameRef` when several frames offer the name), then calls `callTool`.
- `page__*`: bound to the start record's origin, frame, epoch, and definition hash. Any mismatch returns `unavailable`
  with a `webmcp_list` hint.
- `callTool`:
  1. Validates the args against the page schema (Chrome doesn't; fail closed). Risk signals are recomputed on every call.
  2. A purchase, send, or delete-class tool is never covered by a grant and is never offered one (A41).
  3. An approval re-checks the epoch and the top-level origin afterwards.
  4. Journaled. A call with any risk signal first runs the leave-page guard (`leaveGuard(ctx.target, signal, false,
     'Page tool')`, fail open, unlike a leaving click, Phase 0 P8); a hit returns its outcome and nothing is called. Then
     `callPageTool` re-confirms the registration before it dispatches. A bridge `error` gets `data.dispatched: true`.
  5. A result too large for the model (`data.truncated`) becomes a dataset (spec §9.6.4): an array's records, the one
     array a wrapper like `{results: [...], total}` holds, or else the whole result as one row.
  6. The output gets `redactResult()` (secret-named keys are hidden; JWT, bearer, and `key=value` tokens are redacted;
     long ids are kept) and is tagged untrusted on every path that reached the bridge (a guard outcome is host text).
  7. If the tool needs the user, the outcome carries `data.reason: 'user_interaction'`, and `wrap()` raises `manual_step`.

## Edge cases handled

- A pause or Stop that arrives during the listing, the approval, or the journal write: nothing is dispatched, and the
  row settles `cancelled`.
- A pause that arrives later, during a module's own awaits (`resolveRef`, the leave-page checks here and in the
  modules, the runner's setup, the `callPageTool` re-confirmation): the module's last check, `held(t, signal)` on the
  controller's `dispatchOpen`, returns `cancelled` and nothing is sent (spec §10; fixed after the e2e journeys, tests
  in `cdp-actions`, `script-request`, `webmcp-policy`, and `controller-attention`). `pinDocument`'s wrapper forwards
  `dispatchOpen` to the runner.
- A main-frame or target-frame navigation while an approval card is open: `PAGE_CHANGED`. A navigation after
  approval, inside the runner: `stale_reference`.
- Cross-origin frames: the card, the grant check, and a new grant all use the frame's origin. An opaque or empty
  origin never gets a grant.
- A pre-dispatch `cancelled` or `stale_reference` from the runner never trips A44.
- A guarded page: an action script declaring `navigate`/`submit` and a consequential page tool are not dispatched; the
  user does that step (`manual_step`), and the row settles `cancelled`. A failure after input was sent settles
  `uncertain`, never `failed`.
- A dialog during any tool adds no second card. The popup and dialog cards are deduped by the controller.
- Large or deep page-tool results: depth over 32 is replaced with a marker.

## Security and invariants

- Model input is never trusted. Every tool schema is enforceable by the host validator (a test covers this), and
  unknown fields are rejected.
- Nothing touches the active tab: all effects go through `ctx.target` (the session's own `TabTarget`).
- Fill values, args of run_script, and secret-named keys never reach the journal or activity log. Labels, summaries,
  and evidence are passed through `redactSecrets`.
- Page-authored text (tool names, descriptions, results, error messages) is defanged or marked untrusted, and never
  sits in host-authored summaries unbounded.
- Approvals are bound to their target document; grants are bound to origin (and, for WebMCP, name + definition hash).

## Known limitations (ponytail ceilings)

| Ceiling | Upgrade path |
| --- | --- |
| `pinDocument` relies on the runner dispatching with `Runtime.evaluate` | Add an expected epoch and frame document to `ScriptRequest` and check it in `script.ts` `execute()` just before dispatch |
| `redactTokens` copies three regexes from `redactSecrets` (without its long-id rule) | Export a no-ids variant from `lib/cdp/actions.ts` |
| A frame nested inside an OOPIF (same process as it) has no session here, so action scripts there get `not_found` | Walk every OOPIF session's frame tree |
| Dialog detection watches `Page.javascriptDialogOpening` events, and the page-tool step uses a `data.reason` marker | Have `actions.ts` and the bridge put `data.dialog` / `data.reason` in their outcomes |
| Allow once on a leave-page card runs the tool again from the start: an action script or consequential page tool asks for approval a second time, and the call counts twice against the action budget | Re-dispatch only the step after the approval, if it ever matters |
| An action script in a frame is checked against the top page's leave-page guard, though it may only navigate its frame (an extra pause, never a missed one) | Check the target frame's own guard and predict its scope |
| A page tool without risk signals is not guard-checked; if it navigates a guarded page, Chrome shows the prompt | Check before every page-tool call (more pauses on guarded pages) |
| Leave-page guard only before dispatches that predictably leave the page: an action script that does not declare `navigate`/`submit` (a grant-covered `ui_state` one included), `select_option`/`set_checked` whose change handler navigates, and a button handler that sets `location` are not checked; on a guarded page Chrome then brings the tab forward. Not changed on purpose: dirty-form guards are common exactly where scripts, selects, and checkboxes fill forms, and checking every such dispatch would pause routine, authorized form work (spec §3.5). The undeclared navigation is still detected afterwards (A44: `uncertain`, grant revoked, a pause) | A "proceed here" card response that accepts the foreground for one step |
| `page__*` calls carry no stated purpose, so the "agent's stated purpose" risk signal (spec §9.6.5) only applies to `webmcp_call`; name, description, schema, and annotations still apply to both. A purpose argument can't be added to a page's own schema without colliding with its fields | Route risky page tools through `webmcp_call` only |
| One tool call at a time per conversation | Fine for v1; parallel calls would need per-tab input locks |
| `switch_tab` and `close_tab` don't count against the action budget; only the model-request budget bounds a loop of them | Count them in `checkBudget` if a model ever loops on them |

## Needs verification on real Chrome

- `Page.getFrameTree` on an OOPIF child session returns that frame (root) with `securityOrigin`. Check whether the parent
  tree lists OOPIF children.
- A cross-process subframe navigation emits `Page.frameDetached` (swap) or a `Target.*` event for the frame id, which
  `pinDocument` needs.
- The dialog event reaches `ctx.target.on` before the action's or bridge's outcome returns, for both `confirm` from
  a click and a page tool.
- The `foreground` card for an unacknowledged input on a hidden tab, end to end (A14).

## Tests

`tests/unit/tools.test.ts` runs the tools against a fake `ToolContext` and a fake target (a frame tree with a
cross-origin `PAY` frame, and an event emitter). `click`, `fill`, `navigate`, `inspectPage`, `runScript`, and
`callPageTool` are mocked at their boundary; validation, policy, and grant rules run for real. The tests cover:

- validation before the fence; a closed gate; journal ordering, including the second gate; redaction of fill values,
  secret args, and activity tokens
- the `finish` contract: the tool description and the `summary` property both bound the summary to four short lines, and
  the `evidence` property says it is plain text (the sidebar renders it literally)
- needs_attention cards (foreground, popup, leave-page; none for a dialog)
- leave-page guard for scripts and page tools (regression, Phase 0 P8), through the real `leaveGuard` against the fake
  target's CDP answers: a `submit`/`navigate` script on a guarded page does not run, raises `manual_step` after its
  approval, and settles `cancelled`; a `ui_state` script there and a `submit` script on a plain page run; a failed check
  does not run the script and the card says "Could not check … Nothing was done."; a consequential page tool is not
  called on a guarded page (and its outcome is not tagged untrusted), a read-only one is
- journal after dispatch (regression, spec §11.1): `stale_reference`/`error`/`timeout` with `data.dispatched` and a
  thrown action script settle `uncertain`, a pre-dispatch `stale_reference` stays `failed`; a page tool whose own code
  failed settles `uncertain`, an unavailable one `failed`
- run_script: datasets, approval, A43–A45, the cross-origin frame origin and grant, a frame that navigated after
  approval, a commit inside the runner, and no A44 without evaluation
- WebMCP: A41, A42, A37, A38 (grant revoke), argument validation, a pause or page change during listing, result
  redaction and untrusted tagging, and the exposure limits
- regressions seen failing first: a grant revoked during the journal write or a page tool's leave-page check
  dispatches nothing and settles `cancelled`; an unexpected browser error stays out of the activity log; a
  `{results: [...]}` page-tool result is saved, any other large result as one row; an approved action script returns
  a fresh observation; `tool.outcome` is in the diagnostics

```sh
pnpm exec vitest run tests/unit/tools.test.ts
pnpm compile
```
