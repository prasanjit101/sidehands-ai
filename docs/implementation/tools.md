# Host tools (`lib/tools/index.ts`)

The tool layer between the engine and the browser modules. Each tool call the model proposes is validated, fenced
to the run, approved where needed, journaled, dispatched through `lib/cdp/*` or `lib/webmcp/bridge.ts`, settled, and
returned as a `ToolOutcome`. `execute()` never throws (spec §7.3: a model-chosen tool is only a proposal). The session
controller implements the `ToolContext` it runs against (`lib/tools/context.ts`).

## Spec coverage

| Spec | Where |
| --- | --- |
| §7.3, §9 narrow arguments, validated independently of the model | `obj()` schemas (`additionalProperties:false`, bounded strings); `validateArgs` in `wrap()` before any fence or dispatch |
| §8.3, §10 run fence: no dispatch while paused or after Stop | `admit()` (budget, then `ctx.gate`), and again in `journaled()` after the journal write, the last await before dispatch |
| §3.5, A33 approvals and calls apply to the document they were made for | admitted epoch checked before dispatch (`movedFrom`); `pinDocument()` for action scripts; `PAGE_CHANGED` after an approval |
| §9.2, §11.1 journal intent before dispatch, evidence after, redacted | `journaled()`, `summarize()`, `settledAs()` |
| §3.5, §10, A14, A17 outcomes that need the user pause the run | `askFor()` in `wrap()`: popup, leave-page guard, page-tool step, unresponsive tab (`foreground`) |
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
`webmcp_call`, `capture_page` (image-capable runs only), `request_user_input`, `finish`. Plus up to 20 `page__<name>`
tools (§9.6.3).

## How it works

### Every call (`wrap`)

1. Calls are serialized per conversation, so input never interleaves and two cards are never raised by parallel calls.
2. `validateArgs(inputSchema, input)`; on failure, `invalid_input` with no fence, journal, or dispatch.
3. Activity row with a redacted label (`logged()`); `script` details for run_script.
4. While `run()` executes, a listener notes any non-alert `Page.javascriptDialogOpening` on the target.
5. A thrown error becomes an outcome (`thrown()`: detached → `error`, `PageTimeout` → `needs_attention`).
6. `needs_attention` → `askFor()` picks the card, then `requestAttention(..., ['completed','stop'])` is awaited:

   | Outcome | Card |
   | --- | --- |
   | a blocking dialog was seen | none: the controller raised `dialog` from the driver signal; the next gate waits |
   | `data.popupUrl` | `popup` |
   | `data.reason === 'beforeunload'` (leave-page guard, nothing sent) | `manual_step` |
   | `data.reason === 'user_interaction'` (set by `callTool`) | `manual_step` |
   | anything else (input not acknowledged, renderer unresponsive, stuck `wait_for`) | `foreground` (A14) |

7. Activity updated with a redacted summary and any `datasetId`.

### Effects (`admit` → `journaled`)

`admit()` runs `checkBudget`, then `gate`, and returns the admitted document epoch. `journaled()` writes intent
(`journalPrepare`), then checks `gate` **again** and the document (`moved()`). If either fails, nothing is dispatched
and the row settles `cancelled` (outcome `cancelled` or `MOVED`, a `stale_reference` with an inspect hint). Otherwise
it dispatches and settles with `settledAs(out)`:

| Outcome | Journal |
| --- | --- |
| `success` | `verified` |
| `uncertain`, `needs_attention` (input may still arrive) | `uncertain` |
| `needs_attention` with `data.reason: 'beforeunload'` | `cancelled` |
| `cancelled` | `cancelled` |
| anything else | `failed` |

Retry classes: `navigate`, `navigate_history` back/forward, `hover`, `scroll`, `wait_for`, extraction, and unflagged
page-tool calls are `safe`; `navigate_history` reload is `unsafe`; clicks, fills, keys, selects, checks, action scripts, and risky page-tool calls
are `reconcile`.

Read tools (`inspect_page`, `extract`, `read_console`, `capture_page`, `webmcp_list`, `webmcp_describe`) pass the gate
but are not journaled.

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
  5. `journaled(moved = pin.moved)` dispatches `runScript(pin.target, …)`. `pin.target` refuses `Runtime.evaluate`
     once `moved()` is true. The runner maps that refusal to `stale_reference` ("nothing was executed"), so a commit
     during the runner's own awaits (hash, queue) can't run approved code on another document.
  6. A44: under a grant, if the script was **evaluated** (`success`, `uncertain`, `error`), any observed navigation,
     network request, or dialog → outcome `uncertain`, the grant is revoked, and an `uncertain_outcome` card is awaited.
     The controller queues it behind any dialog card that is showing.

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
  4. Journaled; `callPageTool` re-confirms the registration before it dispatches.
  5. Large array results become a dataset.
  6. The output gets `redactResult()` (secret-named keys are hidden; JWT, bearer, and `key=value` tokens are redacted;
     long ids are kept) and is tagged untrusted on every path.
  7. If the tool needs the user, the outcome carries `data.reason: 'user_interaction'`, and `wrap()` raises `manual_step`.

## Edge cases handled

- A pause or Stop that arrives during the listing, the approval, or the journal write: nothing is dispatched, and the
  row settles `cancelled`.
- A main-frame or target-frame navigation while an approval card is open: `PAGE_CHANGED`. A navigation after
  approval, inside the runner: `stale_reference`.
- Cross-origin frames: the card, the grant check, and a new grant all use the frame's origin. An opaque or empty
  origin never gets a grant.
- A pre-dispatch `cancelled` or `stale_reference` from the runner never trips A44.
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
| A pause (not Stop) during a module's own pre-dispatch awaits (`resolveRef`, a leave-guard check, `callPageTool` re-confirmation, runner prep) does not stop that dispatch; page changes there are still caught by epochs and refs | Pass the gate into the modules, or have the controller abort the tool signal on pause |
| One tool call at a time per conversation | Fine for v1; parallel calls would need per-tab input locks |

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
- needs_attention cards (foreground, popup, leave-page; none for a dialog)
- run_script: datasets, approval, A43–A45, the cross-origin frame origin and grant, a frame that navigated after
  approval, a commit inside the runner, and no A44 without evaluation
- WebMCP: A41, A42, A37, A38 (grant revoke), argument validation, a pause or page change during listing, result
  redaction and untrusted tagging, and the exposure limits

```sh
pnpm exec vitest run tests/unit/tools.test.ts
pnpm compile
```
