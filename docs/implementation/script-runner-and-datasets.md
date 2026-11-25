# Script runner and datasets: `run_script`, records, CSV/JSON export

| | |
| --- | --- |
| Files | `lib/cdp/script.ts`, `lib/data/export.ts` |
| Tests | `tests/unit/script-request.test.ts`, `tests/unit/export.test.ts` |
| Spec | §9.5 (all subsections), §12.2, §14 (script details, data view, export), §16 A28–A35, A43–A45 |
| Depends on | `lib/cdp/target.ts` (`CdpTarget`), `lib/shared/limits.ts`, `lib/shared/types.ts`, `lib/shared/diag.ts` |

This file supersedes `docs/implementation/script-runner.md`, which predates the review fixes in §6. Where the two
disagree, this file is correct.

## 1. Purpose

- `script.ts` is the only path by which model-written JavaScript reaches a page. The source travels as a string over
  `chrome.debugger` and is never parsed or evaluated in an extension context (§12.2). The runner picks the tab, the
  frame, the execution context, the deadline, and the effective limits. The model cannot override any of these (§9.5.1).
- `export.ts` has no side effects. It turns script results into dataset rows, merges batches with optional dedupe, and
  writes the JSON/CSV files the user exports from the sidebar (§9.5.5).

Out of scope here and owned by the caller (the controller / tool layer): approval cards and grants (§9.5.3), journaling
before dispatch, dataset storage and paging, and the `LIMITS.datasetRowsMax` cap.

## 2. Spec coverage

| Spec | Implemented as |
| --- | --- |
| §9.5.1 input | `validateScriptRequest`: a strict field allowlist, `worldReason` required for the page world, source size counted in UTF-8 bytes, JSON-only `args`. |
| §9.5.1 syntax | `Runtime.compileScript` (`persistScript: false`) of the exact expression that will run, in the target context. |
| §9.5.1 output | `ScriptRun` plus `outcome.data`: status, frame, URL, `capturedAt`, `durationMs`, counts, truncation, a bounded preview. |
| §9.5.1 no DOM/functions/cycles | The in-page `CHECK` rejects them by name; the host re-validates (`shape`). Every `objectId` is released. |
| §9.5.2 extract boundary | A dedicated isolated world (`sidehands-script`), `grantUniveralAccess: false`, `throwOnSideEffect: true`, a finite `timeout`, no gesture, no command-line API, an explicit `contextId`, bound to the epoch. No fallback to another world. |
| §9.5.3 action | Isolated by default; page world only when explicitly requested. `awaitPromise`, a host deadline (2 s default, 10 s ceiling), a late result discarded as `uncertain`, observation of navigation, network, and dialogs, and page-world output tagged untrusted. |
| §9.5.4 limits/stop | 32 KiB source, 250 ms / 1 s extract deadline, 500 / 2,000 records, 1 MiB batch, 8 KiB preview. One evaluation per tab at a time. Cancellation checked before every CDP call and raced against every call. No `Runtime.terminateExecution`. |
| §9.5.5 datasets | `normalizeRecords`, `inferFields`, `mergeRows` (explicit-key dedupe), `toCsv` (RFC 4180 plus a formula guard), `toJson`. Provenance fields: `url`, `frameId`, `capturedAt`, `codeHash`. |
| §12.2 CSP | No `eval`, no `new Function`, no dynamic code in the extension. `CHECK` is a host-authored string that runs only in the page. |

## 3. Public API (final)

```ts
// lib/cdp/script.ts
export interface ScriptRequest {
  mode: 'extract' | 'action';
  purpose: string;
  code: string;                       // a JavaScript function expression
  args?: unknown;                     // JSON data
  frameId?: string;                   // default: t.mainFrameId
  effects?: ScriptEffect[];           // action only, required there
  world?: 'isolated' | 'page';        // action only, default 'isolated'
  worldReason?: string;               // required when world === 'page'
  limit?: number;                     // clamped to LIMITS.batchRecordsCeiling
  deadlineMs?: number;                // clamped to the mode's ceiling
}
export interface ScriptRun {
  outcome: ToolOutcome;
  records?: Record<string, unknown>[]; // set only on success with an array result
  value?: unknown;                     // set only on success with a non-array result
  truncated: boolean;
  frameId: string;
  url: string;                         // the tab's top-level URL when the run started executing
  codeHash: string;                    // SHA-256 hex of `code`
  durationMs: number;
  observed: { navigated: boolean; network: boolean; dialog: boolean }; // action only
}
export function validateScriptRequest(input: unknown): { ok: true; req: ScriptRequest } | { ok: false; error: string };
export async function runScript(t: CdpTarget, req: ScriptRequest, signal: AbortSignal): Promise<ScriptRun>;

// lib/data/export.ts
type Row = Record<string, unknown>;
export function jsonCopy(v: unknown, path?: string, ancestors?: object[]): unknown;   // throws on non-JSON
export function normalizeRecords(value: unknown): { rows: Row[] } | { error: string };
export function inferFields(rows: Row[]): string[];
export function toCsv(rows: Row[], fields: string[]): string;
export function toJson(rows: Row[]): string;
export function mergeRows(existing: Row[], incoming: Row[], key?: string):
  { rows: Row[]; added: number; duplicates: number; missingKey: number };
```

`runScript` never throws for a page-side failure. Every failure becomes `outcome.status`.

Differences from `00-architecture.md` (all additive):

- `ScriptRequest.worldReason`: §9.5.1 requires a reason for the page world, and the contract had no field for it.
- `mergeRows(...).missingKey`: the number of incoming rows with no dedupe key. They are kept, and also counted in `added`.
- `jsonCopy` is exported because the args validator and `normalizeRecords` share it.

## 4. How it works

### 4.1 Validation (`validateScriptRequest`)

The source is measured but never parsed. The function returns a new request object with `args` deep-copied, so later
changes to the caller's object can't alter what was approved.

| Field | Rule |
| --- | --- |
| any other key | Rejected, and named in the error. `tabId`, `targetId`, `contextId`, `sessionId`, and `frameRef` cannot be passed. |
| `mode` | `'extract'` or `'action'`. |
| `purpose` | A non-empty string after trimming, at most 1,000 characters. Returned trimmed. |
| `code` | A non-empty string of at most 32 KiB, counted in **UTF-8 bytes**. |
| `args` | JSON data (`jsonCopy`), at most 32 KiB as JSON. Functions, symbols, bigints, Dates, Maps, class instances, and cycles are rejected. |
| `frameId` | `^[\w.:-]{1,128}$`. |
| `effects` | Action only, and required there. A non-empty subset of `ui_state, form_values, submit, navigate, network, destructive`. Duplicates collapse. |
| `world` | Action only. `'isolated'` or `'page'`; the default `'isolated'` is always filled in. |
| `worldReason` | Required with `world: 'page'`, non-empty, at most 1,000 characters. Rejected in any other case. |
| `limit`, `deadlineMs` | A positive safe integer, clamped to its ceiling. `0`, negative numbers, fractions, NaN, Infinity, and numeric strings are rejected, not clamped. |
| hidden characters (action only) | `purpose`, `code`, and `worldReason` with a format character (`\p{Cf}`: bidi overrides and isolates, zero-width characters, soft hyphen, BOM, tag characters), U+2028, U+2029, or a lone CR are rejected. The error names the code point and says to remove it or write it as a `\u` escape in a string literal. CRLF, tabs, and non-Latin text pass. Extraction is not affected (no approval card). |

The hidden-character rule is defense in depth behind the sidebar's `reveal()` (sidepanel-ui.md): the approval card's
visible source is the control (spec §9.5.3), and these characters either don't show or (lone CR, U+2028/9) end a JS
line where the card shows none.

`runScript` validates the request again itself. A request that fails validation returns `invalid_input` and makes no
CDP call.

### 4.2 `runScript` flow

```
validate ─► per-tab queue ─► aborted? ─► attached + frame? ─► bind url, epoch
  ─► context (prep) ─► compileScript (prep) ─► [action: t.on + Network.enable (prep)]
  ─► aborted? epoch? ─► Runtime.evaluate raced (host deadline, Stop)
  ─► [action: settle 250 ms] ─► epoch? ─► exception? ─► shape ─► outcome
  finally (action): unsubscribe, Network.disable
```

1. **Queue.** One evaluation per tab at a time, on a module-level promise chain keyed by `tabId` (§9.5.4). Only
   `execute()` holds the queue. Every await inside it is bounded, so a run always returns and frees the queue.
2. **Binding.** After the queue is acquired, `run.frameId`, `run.url = t.url`, and `epoch = t.documentEpoch` are
   captured together. The result is valid only for that epoch.
3. **Preparation calls ("prep").** The context lookup, `Page.createIsolatedWorld`, `Runtime.compileScript`, and
   `Network.enable` are each raced against `signal` and against a shared budget that ends at
   `start + deadline + 1 s`. Stop gives `cancelled`. Running out of budget gives `unavailable` ("The page did not
   respond in time; nothing was executed"). A CDP error is mapped as described in §4.4.
4. **Context** (§9.5.2, §9.5.3). Neither world ever falls back to another.
   - Isolated: `Page.createIsolatedWorld({ frameId, worldName: 'sidehands-script', grantUniveralAccess: false })`, sent to
     the frame's own session for an OOPIF (CDP really spells the parameter `Univeral`). Chrome returns the same live
     context for the same frame and world name on a given document, so the host keeps no cache that could go stale.
   - Page: the frame's main-world context id comes from the registry (§4.6). If it isn't known, the run returns
     `unavailable` and nothing is evaluated.
5. **Syntax check.** `Runtime.compileScript({ expression, sourceURL: '', persistScript: false, executionContextId })`
   compiles the full expression that will run. An error gives `invalid_input` and names the 1-based line in the model's
   code. The response is released whenever it arrives, even after Stop or the deadline.
6. **Observation setup (action only).** The runner subscribes with `t.on`, then sends `Network.enable` to the main
   session and to the script's frame session. Both are inside the `try` whose `finally` undoes them.
7. **Final pre-dispatch check.** This runs after the last await. If the run was aborted, or for an action script the
   run paused (`held(t, signal)`: `t.dispatchOpen()` false, spec §10), it returns `cancelled`. If the epoch changed,
   it returns `stale_reference` ("nothing was executed"). Either way, no `Runtime.evaluate` is sent (A32, A33). An
   extraction is a read and is not held by a pause.
8. **Evaluate.** It is called with `{ expression, contextId, returnByValue: true, userGesture: false,
   includeCommandLineAPI: false, silent: true, timeout: deadline }`:
   - Extract adds `throwOnSideEffect: true, awaitPromise: false`. The host backstop is `deadline + 1 s`, so the
     browser `timeout` should fire first.
   - Action adds `throwOnSideEffect: false, awaitPromise: true`. The host deadline is `deadline` itself. A pending
     promise cannot be cancelled, so its late result is discarded and the run returns `uncertain`.
   - `Runtime.terminateExecution` is never sent. A delayed termination affects the whole target and could hit unrelated
     page code (§9.5.4).
   - Every `objectId` in the response is released with `Runtime.releaseObject`, including late responses. That covers
     the exception object, which Chrome wraps even with `returnByValue`.
9. **Settle (action only).** The runner keeps observing for 250 ms after the result. A submit's request, a navigation
   commit, or a dialog can arrive just after the script returns. Stop cuts the settle short.
10. **Post-result epoch check** (A33). If the epoch changed, the data is discarded. Extract returns `stale_reference`.
    Action returns `uncertain` and sets `observed.navigated = true`.
11. **Shape** the result (§4.5).

### 4.3 Expression and in-page check

```js
// extract
((v, c) => c(v, LIMIT, BUDGET))((CODE\n)(ARGS_JSON), CHECK)
// action
(async (v, c) => c(await v, LIMIT, BUDGET))((CODE\n)(ARGS_JSON), CHECK)
```

- The model's call is evaluated as an argument at the top level. No host-defined name (`v`, `c`) is in its scope.
- The call comes first in the text, so V8's line numbers match the model's own code.
- The `\n` before the closing `)` lets the code end with a `// comment`.
- `ARGS_JSON` is `JSON.stringify(args)`, and JSON is valid JavaScript. Page-world code therefore can't intercept the
  args through a patched `JSON.parse`. With no args, the call is `(CODE\n)()`.
- A breakout fragment such as `() => 1) ; (() => 2` fails the compile step, because the compiler sees the whole
  expression.

`CHECK` is a fixed function written by the host. It runs **in the same evaluation**, so the extraction side-effect
check covers it too. It is needed because `returnByValue` silently turns a Promise, a DOM node, or a function into
`{}`, which would show up as fake empty records (A29). `CHECK`:

- rejects non-plain values (Promise, DOM node, NodeList, Date, Map, class instances, functions, symbols, bigints),
  cycles, and depth over 64, and names the type and the path;
- caps a top-level array at `limit` and reports the original `total`;
- spends a rough budget measured in UTF-16 units (`LIMITS.batchMaxBytes`), so oversized output never crosses CDP. A
  first record that exceeds the budget is reported as `big`;
- writes only to objects it created and uses plain loops. Under side-effect mode, V8 rejects writes to closure
  variables from nested functions, and also rejects `Object.fromEntries`.

The envelope is `{ ok: true, value } | { ok: true, records, total } | { ok: false, big } | { ok: false, path, what }`.

### 4.4 Status mapping

| Situation | Extract | Action |
| --- | --- | --- |
| Request fails validation | `invalid_input`, no CDP call | same |
| Aborted before or during prep, or at the final check | `cancelled`, nothing evaluated | same |
| Prep budget exhausted (renderer busy, dialog open, transport stuck) | `unavailable`, nothing evaluated | same |
| Not attached, or no main frame | `unavailable` | same |
| `No frame…` during prep | `not_found` | same |
| `Cannot find context…` or `navigated or closed` during prep, or the epoch changed before dispatch | `stale_reference`, nothing evaluated | same |
| Page world: main-world context unknown | n/a | `unavailable`, nothing evaluated |
| Syntax error from compileScript | `invalid_input` and the line number | same |
| `EvalError: Possible side-effect in debug-evaluate` | `rejected` with a rewrite hint; never retried | n/a |
| Browser `timeout` (`Execution was terminated`) or the host backstop | `timeout` | n/a |
| Host deadline reached | n/a | `uncertain`; the late result is ignored |
| Stop during evaluation | `cancelled`; the late result is discarded | `uncertain` |
| CDP error during evaluation | `stale_reference` (navigated) or `error` | `uncertain`, with `navigated` set if the page navigated |
| Script threw | `error`; the message goes in `evidence` | `error`, `data.dispatched: true` (it ran up to the throw, so the journal records `uncertain`, spec §11.1), and a re-observe hint; the message goes in `evidence` |
| Epoch changed by the time the result arrives | `stale_reference`, data discarded | `uncertain`, data discarded |
| Non-plain value in the result | `invalid_input`, naming the type and path | `success`, value dropped, summary says why |
| The first record or the value exceeds 1 MiB of UTF-8 | `invalid_input` ("larger than …") | `success`, value dropped |
| Plain data | `success` | `success` |

Page text (thrown messages, CDP error text) goes only in `evidence`, never in the host-written `summary`. Paths and
type names that do appear in a summary are reduced to the characters `[A-Za-z0-9_.[]$ -]`.

### 4.5 Result shaping and output format

- The envelope is treated as untrusted. A page-world script runs where the page can patch every global that `CHECK`
  uses.
- Records go through `normalizeRecords`. The host then applies exact bounds: at most `limit` rows and at most
  `LIMITS.batchMaxBytes` of UTF-8 JSON. `truncated` is set when fewer rows are kept than the page reported. If
  **zero** rows fit but some exist, the result is reported as too large, not as empty.
- A single value goes through `jsonCopy` and the same byte limit.
- `outcome.data`:
  - Always present: `{ mode, frameId, url, capturedAt (ISO 8601), durationMs }`.
  - Action runs add `world` and `observed`.
  - Record results add `{ recordCount, totalCount, truncated, preview, previewCount }`. `preview` holds as many whole
    rows as fit in 8 KiB.
  - Value results add `value` when its JSON is 8 KiB or less, and otherwise `valuePreview` (the JSON text, clipped on a
    UTF-8 boundary).
  - Page-world results add `untrusted: true`, and the summary says the value is untrusted page content (§9.5.3).
- An empty extraction is `success` with `recordCount: 0`, plus a hint to check with `inspect_page` before concluding
  the data is absent (A29). No row is ever invented.
- `ScriptRun.records` and `ScriptRun.value` are set only on `success`.

### 4.6 Page main-world context registry

The page world needs the frame's main-world `executionContextId`, and only `Runtime.executionContextCreated`
(`auxData.isDefault`) reports it. `CdpTarget.on` can't provide it: the driver enables Runtime inside `attachTabTarget`,
so those events fire before any caller can subscribe, and `Runtime.enable` doesn't replay them while Runtime is already
enabled. To work around this, `script.ts` registers one `browser.debugger.onEvent` listener when the module loads
(service-worker start). It keeps `{ id, uniqueId, frameId, sessionId }` for each frame's default context, per tab:

| Event | Effect |
| --- | --- |
| `executionContextCreated` | Replaces the frame's entry. |
| `executionContextDestroyed` | Removes the entry, matched by id or `uniqueId` within the session. |
| `executionContextsCleared` | Removes that session's entries. |
| `Target.detachedFromTarget` | Removes that child session's entries. |
| `debugger.onDetach` | Removes the tab's entries. |

The registry also maps a frame to its child session, so OOPIF commands go to the correct session. It only listens:
every command still goes through `t.send`, and lookups are keyed by `t.tabId`. In unit tests the debugger API throws,
so registration is wrapped in `try`, and page-world runs report `unavailable`.

### 4.7 Action observation (§9.5.3, A44)

During the run and the settle window:

- `navigated`: set by `Page.frameNavigated`, `Page.navigatedWithinDocument`, `Page.frameRequestedNavigation`, an epoch
  change, or a `navigated or closed` error.
- `network`: set by `Network.requestWillBeSent`, except for `data:` and `blob:` URLs.
- `dialog`: set by `Page.javascriptDialogOpening`.

The runner only reports these flags; the controller decides what happens next (mark `uncertain`, revoke the grant,
pause). Observation errs toward reporting: any frame and any request count, including the page's own polling.

### 4.8 `export.ts`

- **`jsonCopy`** copies with JSON semantics and strict types.
  - An `undefined` property is dropped. An `undefined` array slot or hole becomes `null`. NaN and ±Infinity become
    `null`.
  - Functions, symbols, bigints, and non-plain objects throw `"<path>: …"`.
  - Cycles are detected against the ancestor list, so fan-out cycles stay linear. Depth is capped at 64.
  - `__proto__` stays an own data key and never changes a prototype.
- **`normalizeRecords`** keeps plain objects as rows. Any other JSON value becomes `{ value }`. An `undefined` slot
  becomes `{}`. A non-array input or a non-JSON value gives `{ error }`. It always returns copies.
- **`inferFields(rows, max = FIELDS_MAX)`** returns the union of keys in first-seen order, capped at `max` (500 by
  default, which bounds the data view). The CSV export asks for `FIELDS_MAX + 1` and refuses a wider dataset ("Export
  it as JSON instead"), so a CSV never silently drops columns the JSON has (A35).
- **`toCsv`** writes RFC 4180:
  - CRLF after every record, including the last.
  - A cell is quoted when it contains `"`, `,`, CR, or LF, and `"` is doubled.
  - `null` and missing values become empty cells. Nested values become JSON text.
  - Only own properties are read.
  - Formula guard: a **string** cell or header that starts with `=`, `+`, `-`, `@`, TAB, or CR gets a `'` prefix
    (OWASP CSV injection). Numbers such as `-5` are left alone.
  - With no fields the output is `''`.
- **`toJson`** returns `JSON.stringify(rows, null, 2) + '\n'`, which keeps each row's key order.
- **`mergeRows`** has two modes.
  - With no key, it appends.
  - With a key, it drops an incoming row whose key value was already seen in `existing` or earlier in the same batch.
    The comparison is type-sensitive (`1` ≠ `"1"`). Rows with a missing or `null` key are kept and counted in
    `missingKey`.
  - The inputs are not mutated.

### Datasets in the controller (spec §9.5.5, §11.3)

`appendRows()` (lib/session/controller.ts) owns the dataset records:

- **Limits:** `datasetRowsMax` rows (20,000), `datasetBatchesMax` batches, i.e. pages, per dataset (200: the batch is
  not added, `truncated` is set, and the model is told to stop and report a partial result), and `datasetsPerRun`
  datasets per run (20: a new label beyond it is refused; "only the preview is available").
- **Partial on interruption:** a batch marks its dataset `incomplete`; a turn that ends cleanly (settle or complete)
  clears it. Stop, a failure, an interruption, or worker loss leave it set, and the sidebar shows "partial".
- **Delete:** `dataset_delete` runs on the run's dataset chain, after any batch being added, so that batch cannot
  write the deleted dataset back (A35, regression).
- **What delete does not remove:** the bounded preview the model already saw (`LIMITS.modelPreviewMaxBytes`) stays in
  the live conversation and in its idle checkpoint until the session's history is cleared (Clear history, Delete in
  Earlier sessions, Clear all, or retention). The dataset record itself is gone.

## 5. Edge cases handled

- Stop, or a main-frame commit, during `createIsolatedWorld`, `compileScript`, or `Network.enable`: no evaluation is
  sent (regression test). The same holds for an action when the run pauses there (regression test).
- A renderer that never answers a prep call: Stop returns at once. Otherwise the run fails closed at the prep budget,
  and the per-tab queue is released (regression tests).
- A hung action promise returns `uncertain` at the host deadline, and the next script on the tab still runs.
- A record that fits `CHECK`'s UTF-16 budget but exceeds 1 MiB in UTF-8 is reported as too large, never as "0 records"
  (regression test).
- An extraction queued behind a navigating action reports the URL of the document it actually ran on (regression test).
- Promises, DOM nodes, and functions are named, not silently turned into `{}`. An `async` extraction is reported as
  `a Promise`.
- A trailing `// comment` in code, breakout fragments, and syntax errors are caught by compiling the full expression.
- Fan-out cycles in `args` or the result: an ancestor-list check, under 500 ms in the test.
- A CSV column named `constructor` or `toString` reads only own properties.
- Negative numbers are not formula-guarded; strings are.
- Late `evaluate` and `compileScript` responses still have their remote objects released.

## 6. Review fixes (this round)

| Finding | Root cause | Fix |
| --- | --- | --- |
| Action dispatched after Stop or a navigation during `Network.enable` | The abort and epoch checks ran before the awaited `Network.enable`. | Moved the checks after the last pre-dispatch await, inside the `try` whose `finally` disables Network. |
| Prep calls ignored Stop and had no deadline | Only `Runtime.evaluate` was raced. | `prep()` races every pre-dispatch call against `signal` and a shared `deadline + 1 s` budget. |
| Over-1 MiB first record reported as "matched nothing" | `CHECK` counts UTF-16 units while `shape()` counts UTF-8 bytes, and zero kept rows fell through to the empty-result branch. | `shape()` returns "larger than …" when no row fits but some exist. |
| `ScriptRun.url` taken at queue time | `url` was set in `runScript`, before `serial()`. | `execute()` sets `run.url = t.url` together with the epoch. |
| An action script that threw was journaled `failed`, which recovery could repeat | The tools layer mapped `error` to `failed` with no sign that the script had run. | `data.dispatched: true` on that outcome; the tools layer settles it `uncertain`. |
| Hidden or bidi characters could reach an action script's approval card (sidepanel-ui.md remaining risk) | Only the sidebar's `reveal()` marked them. | `validateScriptRequest` rejects them in action-mode `purpose`, `code`, and `worldReason`. |
| An approved action script ran although the run paused (dialog, popup, sidebar close) during the runner's own setup (spec §10) | The tools layer's gate ran before `runScript`; the runner's final check looked only at Stop and the epoch. | For action mode the final check is `held(t, signal)`, which also reads the controller's `dispatchOpen`. |

## 7. Security and invariants

- No dynamic code runs in the extension. Model source is only measured on the host; the page compiles it (§12.2).
- The model cannot pick a tab, target, session, or context. Unknown fields are rejected, and the context always comes
  from `t` (§9.5.1).
- Extraction always uses the isolated world with `throwOnSideEffect: true`. A side-effect rejection is never retried
  without checks (§9.5.2, A30).
- `grantUniveralAccess: false` is always set. No synthetic user gesture is sent, and the command-line API is never
  exposed.
- No `Runtime.terminateExecution`, no tab activation, no `Page.bringToFront`, no clipboard (§9.5.4, §3.2).
- No extension data is passed into the page world. Page-world return values are tagged `untrusted` (§9.5.3).
- Page text never reaches a host-written `summary`.
- `runScript` does not ask for approval. The caller must validate, show the approval card built from the **validated**
  request, journal the action, and only then call `runScript` (A43).

## 8. Known limitations and ponytail ceilings

| Ceiling (`ponytail:` in code) | Upgrade path |
| --- | --- |
| `args` share the 32 KiB source cap. | Add `LIMITS.scriptArgsMaxBytes`. |
| A `__proto__` key in `args` sets the literal's prototype; the value is still reachable as `args.__proto__`. | Emit `JSON.parse(<string literal>)` in the isolated world only, or rewrite the key. |
| Network observation covers the main session and the script's frame session only. | Enable Network on every attached child session for the run. |
| `Network.enable`/`disable` per action run. If the driver ever keeps Network on permanently, this module will turn it off. | Reference-count enable/disable in the driver. |
| `debugger.onDetach` doesn't fire for the extension's own `detach()`, so dead registry entries can linger. They fail closed. | Have the driver expose a detach hook, or clear entries on `attachTabTarget`. |
| The data view is capped at 500 columns; a wider dataset exports as JSON only. | Make it a `LIMITS` entry. |
| `ScriptRun.url` is the tab's top-level URL, not a child frame's URL. | Read the frame URL from `Page.getFrameTree` when `frameId` is not the main frame. |
| The prep budget is `deadline + 1 s`. A legitimately slow but healthy renderer can make an extraction `unavailable`. | Tune it from Phase 0 measurements. |
| Same-document navigations (`pushState`) don't bump the epoch, so an extraction across one is still `success`. | The driver's epoch definition (spec §8.1). |

## 9. Phase 0: still to verify on real Chrome (142+)

Earlier notes record checks against Chrome 155 through CDP: the side-effect allowlist and denylist, the
`Possible side-effect` error, timeout error strings, stable `createIsolatedWorld` ids, the `objectId` on exceptions,
and event ordering for `frameRequestedNavigation`. Still open:

1. Re-run the side-effect allowlist on the **minimum** supported Chrome (142), not only on 155.
2. `Page.createIsolatedWorld` and `Runtime.compileScript` while a `confirm()`/`prompt()` dialog is open, and during a
   long page task. Confirm they block or queue, and that the prep budget gives `unavailable` with no later evaluation.
3. Cross-process navigation (site isolation swap) between prep and dispatch. Confirm the epoch bump arrives before the
   final check, or that a stale `contextId` fails with `Cannot find context`.
4. OOPIF: `createIsolatedWorld` and `evaluate` on the child session, and `Network.enable` on it.
5. The `timeout` parameter together with `awaitPromise: true` (the `Internal error` path) on 142.
6. Stress for A31: a 1 MiB result, 2,000 records, and an infinite loop, while editing in another tab. Check CPU, memory,
   and responsiveness of the other tab.
7. Network observation false positives on pages that poll, since these affect grant revocation (A44).

## 10. Tests

Run:

```sh
pnpm exec vitest run tests/unit/script-request.test.ts tests/unit/export.test.ts
pnpm compile
```

- `script-request.test.ts` has 36 tests.
  - The `validateScriptRequest` tests cover the field allowlist (negative cases for `tabId`, `targetId`, `contextId`,
    `sessionId`, `frameRef`), the UTF-8 size cap, rejection of non-JSON `args` and copy-on-validate, the action-only
    fields, the page-world reason, clamping versus rejection, the `frameId` format, and (regression) hidden, bidi, and
    line-breaking characters in action-mode `code`, `purpose`, and `worldReason` (CRLF and non-Latin text pass,
    extraction unaffected).
  - The `runScript` tests use a fake `CdpTarget` whose `Runtime.evaluate` runs the real expression in a `node:vm`
    realm, with Chrome's response shapes. Per-method hooks can hang, abort, or navigate in the middle of a call.
  - They cover: isolated-world parameters, side-effect rejection without retry and with release, syntax and breakout
    errors, cancellation before and during a run, stale document, refusal of non-plain results, limit truncation, an
    honest empty result, timeout, page-world fail-closed, action observation, the action deadline, navigation during an
    action, and per-tab serialization.
  - Regression: an action script that throws is `error` with `data.dispatched: true`; a syntax error is not marked.
  - Regression (spec §10): an action is not evaluated when the run pauses during `Network.enable`; an extraction on a
    paused target still runs.
  - Regression tests for the four review fixes: Stop or navigation during `Network.enable`, a hung `compileScript`
    with Stop and the queue, a hung `createIsolatedWorld` at the deadline, a UTF-8-oversized first record, and queued
    URL provenance.
  - The deadline regression waits about 1 s, for the real prep budget.
- `export.test.ts` has 17 tests: RFC 4180 quoting and CRLF, null/missing/nested cells, the formula guard (cells and
  headers, numbers not guarded), own properties only, `toJson` key order, `inferFields` order and cap, `mergeRows`
  dedupe (type-sensitive, within a batch, missing keys, no mutation), and `normalizeRecords` (wrapping, NaN, rejected
  types, fan-out cycles, `__proto__`, copies).
- These are not covered by unit tests and must be checked in Phase 0 or e2e: real-Chrome side-effect behavior, OOPIF
  sessions, the page-world registry fed by real `debugger.onEvent`, and A28/A31 responsiveness.
