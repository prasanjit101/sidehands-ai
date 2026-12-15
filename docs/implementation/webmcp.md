# WebMCP: policy and bridge

## Purpose

These modules let the agent use tools a page registers through WebMCP, and they treat everything the page supplies as untrusted.

| File | Role |
| --- | --- |
| `lib/webmcp/bridge.ts` | Detects, lists, and calls page tools through a debugger-created isolated world. It is the only file that names WebMCP APIs. |
| `lib/webmcp/policy.ts` | Pure helpers: `page__` names, definition hash, risk signals, grant eligibility, argument validation, untrusted-description framing. |
| `tests/unit/webmcp-policy.test.ts` | Policy unit tests, plus bridge boundary tests. The bridge tests run the real in-page function sources in `node:vm` behind a fake CDP target. |

The tools layer and the session controller wire these into `page__*` tools, `webmcp_list`, `webmcp_describe`, `webmcp_call`, approvals, grants, and the journal. That wiring is not part of these modules.

## Spec sections implemented

| Section | Where |
| --- | --- |
| §9.6.1 Availability: detect the API shape, record the shape and Chrome version in diagnostics | `detectWebMcp` |
| §9.6.2 Transport: own isolated world, never the main world | `bridge.ts` (`worldFor`, `inWorld`) |
| §9.6.3 Exposure: `page__` names, origin-prefixed truncated descriptions, 1 KiB / 8 KiB limits, binding to origin, frame, epoch, and hash | `sanitizeToolName`, `untrustedDescription`, `definitionHash`, `ListedPageTool.oversized` |
| §9.6.4 Validation and execution: CSP-safe validator, reject unsupported schemas, re-confirm registration, 30 s deadline, bounded results | `validateArgs`, `callPageTool` |
| §9.6.5 Approval policy: risky signals, no task grant for purchase/payment/send/delete/transfer, user interaction leads to `needs_attention` | `riskSignals`, `grantForbidden`, `callPageTool` |
| §9.6.6 Untrusted metadata: same-origin frames only, tool-set hash in diagnostics | `listPageTools` |
| §10.1 Grants are never offered for purchase, payment, send, delete, or transfer | `grantForbidden` |
| §12.2 No `eval` or `new Function` | `@cfworker/json-schema` (interpretive); in-page code is static source sent through `Runtime.callFunctionOn` |
| §10, §16 A31: Stop and other tabs stay usable | Validation-work bounds, listing budgets |
| §16 A36–A42 | Covered by the behaviour below; A38, A41, and A42 have unit tests |

## Public API

```ts
// lib/webmcp/bridge.ts
export interface WebMcpDetection { available: boolean; apiShape?: string; reason?: string }
export interface ListedPageTool extends PageToolRecord { oversized?: true }
export async function detectWebMcp(t: CdpTarget): Promise<WebMcpDetection>;   // never throws
export async function listPageTools(t: CdpTarget): Promise<{ tools: ListedPageTool[]; toolSetHash: string }>;
export async function callPageTool(t: CdpTarget, tool: PageToolRecord, args: unknown, signal: AbortSignal):
  Promise<{ outcome: ToolOutcome; raw?: unknown; needsUserInteraction?: boolean }>;   // never throws

// lib/webmcp/policy.ts
export function sanitizeToolName(name: string, taken: Set<string>): string;
export async function definitionHash(name: string, description: string, schema: unknown): Promise<string>;
export function riskSignals(
  tool: { name: string; description: string; inputSchema: unknown; annotations?: PageToolAnnotations },
  purpose?: string,
): string[];
export function grantForbidden(signals: string[], tool: { name: string; description: string }): boolean;
export function validateArgs(schema: unknown, args: unknown): { ok: true } | { ok: false; error: string };
export function untrustedDescription(origin: string, description: string): string;
// helpers the bridge also uses
export async function sha256Hex(text: string): Promise<string>;
export function utf8Length(s: string): number;
export function truncateUtf8(s: string, maxBytes: number): string;   // ends in '…' when cut; never splits a code point
```

**Differences from `00-architecture.md`:**
- `listPageTools` returns `ListedPageTool[]`, a superset of `PageToolRecord` with an `oversized` flag. It can still be assigned to `PageToolRecord[]`.
- The bridge probes `document.modelContext` first, not `navigator.modelContextTesting`. See *Consumer API shapes* below.

## How it works

### Consumer API shapes (researched 2026-10-12)

The sources were the Chrome WebMCP overview and Imperative API pages (updated 2026-09-21), the W3C WebML CG draft (<https://webmachinelearning.github.io/webmcp>), and the Model Context Tool Inspector extension source.

| `apiShape` | Builds | List | Execute |
| --- | --- | --- | --- |
| `document.modelContext` | Current draft; Chrome docs since 2026-05/06 | `getTools()` → `RegisteredTool[]` sorted by name, with fields `name, title, description, inputSchema, window, origin, annotations` | `executeTool(tool, inputObject, {signal})` → JSON string, or `null` when the tool started a navigation |
| `navigator.modelContext` | Around 2026-05 | `getTools()` | `executeTool(tool, input)` |
| `navigator.modelContextTesting` | Testing flag, 2025-12 to around 2026-05 | `listTools()`, synchronous; `inputSchema` is a JSON string | `executeTool(name, inputJson)` |

How the bridge reads these shapes:
- **Probe order and validity.** The probe order is the table order. A shape counts only when both of its methods are functions.
- **Shadowing.** `document.modelContext` is read through the getter on `Document.prototype`, because `<form name="modelContext">` would shadow the attribute.
- **Same-origin descendants.** `getTools()` also returns tools from same-origin descendant documents. Each frame keeps only the tools whose `window` is that frame's own window.
- **Input format.** From Chrome 155, passing a JSON string as input is deprecated. Older builds reject object input with a `TypeError` whose message starts `Failed to parse input…`, which means the tool did not run, so the bridge retries once with the string form. Only that `TypeError` is retried, so a tool's own thrown error can never cause a second dispatch.
- **Annotations.** `ToolAnnotations` has `readOnlyHint`, `untrustedContentHint`, `consequentialHint`, and `debugging`; each defaults to `false`. MCP's `destructiveHint` is also honoured.
- **Errors.** The draft defines errors raised before the tool runs: `NotFoundError`, `DataError`, `NotAllowedError`, `InvalidStateError`, and `NotSupportedError`. Errors raised after the tool starts are `OperationError` and `AbortError`. There is no `requestUserInteraction` in the current draft.

### CDP usage
- **Commands.** The bridge sends:
  - `Page.getFrameTree` to find the main frame and same-origin frames;
  - `Page.createIsolatedWorld({frameId, worldName: 'sidehands-webmcp'})`;
  - `Runtime.callFunctionOn({functionDeclaration, executionContextId, arguments: [{value}], returnByValue: true, awaitPromise: true, userGesture: false, silent: true})`.
- **Events.** It listens for `Page.javascriptDialogOpening` through `CdpTarget.on` while a call is running.
- **Static in-page code.** The in-page functions (`DETECT_FN`, `LIST_FN`, `CALL_FN`, `ABORT_FN`) are static strings. Tool names, arguments, limits, and call ids arrive only as CDP `arguments`, so nothing is spliced into source. Arguments travel as a JSON string value.
- **Context cache.** Execution-context ids are cached per `(target, documentEpoch, frameId)`, and the whole cache is dropped when the epoch changes.
  - During listing, a "Cannot find context" error re-creates the world once, because a subframe navigated.
  - The pre-call re-check and the call itself never retry. A vanished context means the document that was verified is gone.

### Detection
`detectWebMcp` runs `DETECT_FN` in the main frame with a 2 s timeout.
- **Success** returns `{available: true, apiShape}`.
- **No API** returns `{available: false, reason}`, where `reason` explains the secure-context and flag requirements.
- **Any failure** also returns `{available: false, reason}`.
- **Diagnostics:** it emits `diag('webmcp.detect', {available, apiShape, chrome})`.

### Listing
1. **Frames.** Listing covers the main frame, plus frames in `Page.getFrameTree` whose `securityOrigin` equals the main frame's, up to 32. If the main origin is opaque, only the main frame is listed.
2. **Per frame.** `LIST_FN(LIST_LIMITS, remainingBudget, onlyName)` runs in the page and builds `{name, description, schemaJson, annotations}` for each tool. `onlyName` filters only when it is a string: chrome.debugger delivers a `{ value: null }` CallArgument as `undefined` (probed on Chromium 156), so in-page code never tests an argument with `=== null`. A tool is **skipped before transfer** when any of these holds:
   - the frame already has 128 tools;
   - the name is empty or longer than 256 characters;
   - the description is longer than 4 Ki characters;
   - the schema JSON is longer than 32 Ki characters;
   - the annotations JSON is longer than 4 Ki characters;
   - the tool does not fit in the remaining listing budget.

   Skipped tools are counted in `skipped`.
3. **Budget.** One listing carries at most 1 Mi characters of page text across all frames. The host subtracts what each frame actually returned (`rawSize`) before listing the next frame.
4. **Records.** `toRecord` builds each record:
   - `inputSchema` is parsed from JSON. Text that does not parse stays a string, and `validateArgs` rejects it; no schema becomes `undefined`.
   - `annotations` keeps at most 32 keys, and only scalar values.
   - The record also gets `origin`, `frameId`, `documentEpoch` (read when listing starts), and `definitionHash`.
   - `oversized: true` marks a description over `LIMITS.pageToolDescriptionBytes` (1 KiB) or a schema over `LIMITS.pageToolSchemaBytes` (8 KiB). Such a tool must not become a first-class `page__` tool, but the meta-tools can still reach it.
   - If building the record fails, that one tool is skipped, not the listing.
5. **Failures and epoch changes.**
   - If the main frame can't be listed, `listPageTools` throws. A subframe that fails is skipped and logged with `diag('webmcp.frame_list_failed')`.
   - If the document epoch changes during listing, the listing is repeated once.
6. **Tool-set hash.** `toolSetHash` is the SHA-256 of the sorted definition hashes joined with `\n`. The listing emits `diag('webmcp.tools', {count, toolSetHash, apiShape, skipped, frames})`, which contains no tool names.

### Calling
The run fence, `validateArgs`, and approval are the caller's job. `callPageTool` then runs these steps:
1. **Abort check.** If `signal` is already aborted, it returns `cancelled`.
2. **Epoch check.** If `t.documentEpoch !== tool.documentEpoch`, it returns `unavailable` with the hint "Call webmcp_list…".
3. **Argument check.** `args ?? {}` must be a plain object that `JSON.stringify` accepts. Otherwise it returns `invalid_input`.
4. **Re-confirmation (spec §9.6.4, A37/A38).** The frame must still be same-origin with the recorded origin. The bridge then re-lists **only this tool by name** and recomputes its hash, which must equal `tool.definitionHash`. Any mismatch or error returns `unavailable`, and nothing is dispatched.
5. **Dispatch fence.** Right before dispatch, `held(t, signal)` (`lib/cdp/target.ts`) returns `cancelled` on Stop or when the run paused during the re-confirmation (`t.dispatchOpen()` false, spec §10). Nothing reaches the page.
6. **Dispatch.** `CALL_FN` runs and races four things: the result, `LIMITS.webmcpCallDeadlineMs` (30 s), `signal`, and a non-alert `Page.javascriptDialogOpening`.

| Outcome | Status |
| --- | --- |
| String result | `success`; the result is parsed as JSON when possible |
| `null` result | `success`, with the hint to `inspect_page`, because the tool navigated |
| Deadline reached, or `signal` aborted mid-call | `uncertain`; the late result is discarded and the in-page `AbortController` is aborted (best effort) |
| Confirm, prompt, or beforeunload dialog | `needs_attention` with `needsUserInteraction: true` |
| Error text matching `requestUserInteraction` or `user (interaction\|activation\|confirmation\|gesture)` | `needs_attention` with `needsUserInteraction: true` |
| `NotFoundError`, `NotAllowedError`, `NotSupportedError`, `InvalidStateError` | `unavailable` |
| `DataError` | `invalid_input` |
| `AbortError` | `uncertain` |
| Other page errors | `error` with `data.error = {name, message ≤ 1 KiB}` |
| CDP "Cannot find context" | `unavailable` (not dispatched) |
| Other CDP failure | `uncertain` |

**Result data:**
- `outcome.data` has the shape `{result, truncated, bytes?}`. When the result text is at most 64 KiB (`LIMITS.webmcpResultMaxBytes`), `result` is the parsed value; otherwise it is UTF-8-safe truncated text.
- `raw` holds the full parsed value when it is at most `LIMITS.batchMaxBytes` (1 MiB), so the caller can store it as a dataset: the tools layer saves an array's records, the one array of a wrapper such as `{results: [...]}`, or else the whole result as one row.
- Declarative tools are also shown in the page snapshot (`(webmcp tool "name": description)` on the form's line, `lib/cdp/snapshot.ts`), so with WebMCP unavailable the agent still sees them (spec §9.6.1).
- The page cuts the text at 1 Mi characters before transfer.

The bridge emits `diag('webmcp.call', {status, ms, tool: <hash prefix>, needsUserInteraction})`.

### `sanitizeToolName`
- **Shape:** `page__` plus the name, with every character outside `[A-Za-z0-9_-]` replaced by `_`. An empty name becomes `tool`. The result is cut to 64 characters.
- **Collisions:** the first free `_2`, `_3`, … suffix is added, and the result stays at most 64 characters.
- **Side effect:** the result **is added to `taken`**. Seed `taken` with the host tool names, then map page tools in a stable order.

### `definitionHash`
- **Input:** SHA-256 hex over a canonical JSON of `{name, description, schema}`. Annotations are not part of it (spec §9.6.3).
- **Canonical form:** object keys are sorted at every level, `undefined` values and functions are dropped (they become `null` in arrays), and array order matters.
- **Deep subtrees:** below depth 64, a subtree is serialized with native `JSON.stringify`, so key order there is the listed order. This keeps a deeply nested page schema from overflowing the stack. Such a schema is unusable anyway, because `validateArgs` rejects it, and its hash is still stable across listings of the same definition.

### `riskSignals` and `grantForbidden` (spec §9.6.5)
Signals are fixed-vocabulary strings and never contain page text. They come out in this order:
1. `annotation: not read-only`, when a `readOnlyHint` key is present with any value other than `true`.
2. `annotation: destructive`, when `destructiveHint` is truthy.
3. `annotation: needs confirmation`, when `consequentialHint` or any key matching `/confirm/i` is truthy.
4. `<source>: <base word>`, where `<source>` is `name`, `description`, `schema`, or `purpose`.

**Absence rule.** A tool with no annotations, or with no `readOnlyHint` key, gets no annotation signal. This follows the spec's wording "annotations *mark* the tool". Chrome fills in IDL defaults (`readOnlyHint: false`) when a page passes any annotations object. `readOnlyHint: true` never suppresses another signal (A42).

**Word matching.** Words are matched whole, case-insensitively, after splitting on non-letters and camelCase boundaries.
- **Schema text.** The scan covers property names, `title`, `description`, `const`, `default`, `enum`, and `examples` strings in every reachable schema node. A schema that is too large to walk, or an unparsed schema string, is scanned as raw text.
- **Grantable classes** need approval, but a task grant may be offered: submit, post, publish, comment, tweet, upload, cancel, book, reserve, rsvp, register, enroll, subscribe.
- **Never-grantable classes** are purchase, payment, transfer, send, and delete:
  - buy, purchase, sell, order, checkout, pay, payment, payout, charge, refund, donate, withdraw, deposit, remit, transfer;
  - send, reply, invite, notify;
  - delete, remove, destroy, erase, wipe, purge, trash, discard;
  - and the leading-word set below.
- **Inflections.** Explicit forms include re-, un-, and pre- variants: resend, repost, reorder, preorder, prepay, unsubscribe, unpublish, and both cancellation spellings.
- **Plural nouns left out.** Some plural noun forms are excluded on purpose so read tools don't need approval: comments, replies, tweets, selling, sold. A third-person verb with the same spelling ("Replies to…") is then missed in descriptions.
- **Leading-word set.** email, message, mail, share, forward, wire, and trade count only as the **first word of the tool name or the purpose**, where they are verbs. So `email_customer` and "Share the report" are flagged, while `get_user_email` and `get_share_price` are not.
- **Deliberately absent:** drop (dropdown, drag-and-drop), apply (apply filters), text, clear.

`grantForbidden(signals, tool)` returns true in any of these cases:
- a signal word is in a never-grantable class;
- the tool's own name (leading-word rule included) or description contains such a word, even when `signals` is empty;
- a signal is `destructive` or `needs confirmation`.

### `validateArgs` (spec §9.6.4)
1. **Arguments.** They must be a plain object (prototype `Object.prototype` or `null`).
2. **Schema shortcuts.** `undefined` or `true` accepts any plain object, and `false` rejects everything.
3. **Copy.** The schema is copied as plain JSON (`JSON.parse(JSON.stringify(schema))`). The checks and the validator both use this copy, so getters and `toJSON` can't show them different schemas, and the listed record is never modified. A schema that is not an object after copying is rejected.
4. **Structural checks.** They walk **every node `dereference()` indexes**. That means every value under a key not in cfworker's `ignoredKeyword`, including unknown keys and `dependencies`, because any of those nodes can be a `$ref` target. The schema is rejected for any of these:
   - an unknown `$schema`;
   - `$dynamicRef` or `$dynamicAnchor`;
   - any `$recursiveRef`;
   - a `$ref` that is not a `#…` fragment;
   - more than 32 `$ref`;
   - more than 5,000 nodes or depth beyond 64;
   - a `pattern` or `patternProperties` key that is invalid under the `u` flag, longer than 1,000 characters, or has a nested quantifier.
5. **Root type.** A root `type` that excludes `object` is rejected.
6. **`format: "url"`.** It is removed from the copy and not asserted. It is not a JSON Schema format, and cfworker's `url` regex backtracks exponentially: 26 characters plus `_` already took 1.1 s. Unknown formats are annotations in 2019-09 and 2020-12. Other formats, such as `uri` and `email`, are still asserted.
7. **Dereference.** `dereference(copy)` builds the `$ref` lookup. A duplicate `$id` throws, which counts as rejection.
8. **Expanded size.** The schema's size is computed with every `$ref` inlined, using memoized depth-first search over the keywords `validate()` applies, and counting enum entries.
   - A `$ref` cycle (a recursive schema) is rejected, because argument nesting would then drive exponential work.
   - A size over 10,000 is rejected.
9. **Work bound.** Each inlined node is evaluated at most once per argument value. So the arguments are rejected when `expanded × values` would exceed 2,000,000, where values include object keys. That is about 0.3 s worst case at the measured 7–13 k evaluations/ms.
10. **Validation.** `validate(args, copy, draft, lookup)` runs with short-circuit on. The draft comes from the root `$schema` (04, 07, 2019-09, or 2020-12) and defaults to 2020-12.
11. **Errors.** Up to 5 distinct `instanceLocation: message` entries, capped at 600 characters. A throw (unresolved `$ref`, stack overflow, non-JSON argument values) becomes `ok: false`.

### `untrustedDescription`
Produces `[untrusted page tool from <origin>] <description>`.
- Runs of whitespace, `Cc`, and `Cf` characters (newlines, bidi overrides, zero-width characters) collapse to one space.
- The result is cut to `LIMITS.pageToolDescriptionBytes` UTF-8 bytes with `encodeInto`, so no surrogate pair is split, and ends with `…` when cut.

## Edge cases handled

- **Named-property shadowing** of `document.modelContext`.
- **Duplicate tools across frames.** `getTools()` also returns same-origin descendants' tools; a `window` filter keeps each tool in one frame.
- **Definition changed after listing** (A38): `unavailable` without dispatch.
- **Navigation:**
  - A main-frame navigation changes the epoch, so the call returns `unavailable` (A37).
  - A subframe reload makes its context vanish, so the call returns `unavailable`, and the next listing recovers.
  - A navigation during a call gives either a `null` result (success, then re-observe) or `uncertain`.
- **Forged records** that point at a cross-origin frame are refused before dispatch.
- **Legacy shapes.** The testing API gets a JSON string. A build that rejects object input gets a single retry with the string, and only after the rejection proved the tool did not run.
- **Hidden schema nodes:**
  - A `$ref` into an unknown keyword or into `dependencies` is still checked. This covers a hidden ReDoS pattern, hidden `$dynamicRef`, and hidden fan-out.
  - Exponential `$ref` DAGs that stay within the `$ref` count are rejected by the expanded-size bound.
  - Recursive schemas are rejected.
- **Deep schemas.** A 5,000-level schema neither overflows the hash nor breaks listing for the rest of the page.
- **Hostile volume.** A listing is capped at 1 Mi characters, and per-field ceilings are enforced in the page. The pre-call re-check moves one tool, not the frame's whole inventory.
- **Hostile descriptions.** Control and bidi characters are stripped, and the byte bound holds at every surrogate alignment.
- **Signals** contain only fixed vocabulary, even when names and annotations are adversarial.

## Security and invariants

- **Never the page's main world** (spec §9.6.2). Page scripts can't patch the globals or prototypes the in-page code uses.
- **No dynamic code in extension contexts** (spec §12.2). Validation is interpretive, and the in-page functions are static.
- **No tab activation, focus, or user gesture.** `userGesture: false` means the agent never grants a page activation-gated APIs (spec §9.4).
- **Fail closed.** An unsupported schema rejects the call; validation is never skipped (spec §9.6.4). The only exception is the non-standard `format: "url"` annotation (step 6 above).
- **Validation can't freeze the worker.** Every synchronous step in `validateArgs` is bounded by node count, depth, `$ref` count, expanded size, and the work product (spec §10: the worker keeps handling Stop; A31).
- **Untrusted page data.** Everything the page supplies is data. Signals, diagnostics, and summaries carry no page text, except the tool name in summaries, which has control characters collapsed and is cut to 64 bytes.
- **Annotations are not hashed** (per the spec). Callers must recompute `riskSignals` and `grantForbidden` from the **current** listing on every call. A grant that matches name, origin, and hash must still be refused if `grantForbidden` is now true.

## Fixes after the e2e journeys

| Bug | Root cause | Fix | Regression test |
| --- | --- | --- | --- |
| Every listing was empty, so no `page__` tools were offered and `webmcp_list`/`webmcp_call` saw nothing (J8, A36–A38, A41, A42) | `listFrame` passes `onlyName = null` as a `Runtime.callFunctionOn` argument; chrome.debugger delivers `{ value: null }` as `undefined`, and `LIST_FN`'s `onlyName !== null` check then skipped every tool without counting it | `LIST_FN` filters only when `typeof onlyName === 'string'` | The bridge fake now delivers null as undefined: 12 bridge tests failed before the fix. e2e: J8 (flag on) |
| A pause (dialog, popup, sidebar close) that began during the re-confirmation still called the tool | The tools layer's gate ran before `callPageTool`; its own awaits were unfenced | `held(t, signal)` as the last check before dispatch | "does not call the tool when the run pauses while its registration is re-confirmed" |

## Known limitations and ponytail ceilings

| Ceiling | Effect | Upgrade path |
| --- | --- | --- |
| Risk words are a fixed English list, matched as whole words; all-caps run-ons and unlisted synonyms are missed | A consequential tool with no listed word and no annotations runs without approval | Treat a missing `readOnlyHint` as not read-only (the WebMCP IDL default), so every unannotated tool asks once per task, if Phase 0 shows Chrome omits annotations. Or add a model-free classifier. |
| Leading-word rule | Noun-first names such as `email_settings` and `share_price` are flagged (false positive: an approval card, no grant) | Per-word part-of-speech hints |
| ReDoS guard catches nested quantifiers only | Overlapping alternation `(a|aa)+` and polynomial chains `.*.*.*x` still run against model strings | Bound string length for patterned properties, or use a linear-time regex engine when one is available |
| `uniqueItems` is quadratic in array length | About 4 s at 10,000 object items, which needs a model output of that size | Cap array length when `uniqueItems` is present |
| Recursive schemas (`$ref` cycles, `$recursiveRef`) are rejected | Such tools can't be called | Allow cycles with an argument-depth cap and a per-level cost bound |
| Listing ceilings: 32 frames, 128 tools per frame, name 256 / description 4 Ki / schema 32 Ki / annotations 4 Ki characters, 1 Mi characters per listing | Tools past them are invisible (counted in `skipped`) | Page through the listing via meta-tools |
| Same-origin frames that run out of process (OOPIF), and cross-origin tools exposed via `fromOrigins`/`exposedTo`, are not listed | Those tools are unreachable | List through the driver's OOPIF sessions, and add an explicit frame reference to `webmcp_call` |
| No `toolchange` subscription | Changes appear on the next listing. The controller also re-lists 500 ms after every document change and re-attach, so the registry and the sidebar follow navigation (spec §4, §9.6.3); a registration without navigation waits for the next listing | `Runtime.addBinding` scoped to the world |
| `page__*` calls have no stated purpose | The "agent's stated purpose" risk signal (spec §9.6.5) applies to `webmcp_call` only; the other signals apply to both | Route risky tools through `webmcp_call` |
| Declarative (form) tool results across navigation (`getCrossDocumentScriptToolResult`) are not retrieved | A `null` result means "navigated, re-observe" | Read the result on the target document |
| Window between the hash re-check and `executeTool` (one CDP round trip) | A hostile page can change behaviour without changing its definition anyway | None needed: the hash protects honest pages and grant binding |
| Up to 32 frames × 5 s list timeout when the page's main thread is busy | `inspect_page` waits; the worker is not blocked | An overall listing deadline |
| No redaction of results | The caller must redact them as for other observations (spec §9.6.4) | None needed in this module |

## Phase 0 checks on real Chrome

- **Isolated-world exposure:** `document.modelContext` (or the other shapes) is exposed in a `Page.createIsolatedWorld` world (spec §9.6.2). Otherwise the content-script fallback is needed.
- **Window filter:** inside the isolated world, `RegisteredTool.window === window` holds for the frame's own tools. If wrappers differ per world, every tool would be filtered out.
- **Annotations default:** whether `getTools()` returns `annotations` (with `readOnlyHint: false`) for a tool registered without any. That decides the absence rule above.
- **`executeTool` input:** it accepts an object on the Chrome under test. The `Failed to parse input` message string is what string-only builds send.
- **`userGesture: false`:** check how this affects tools that need activation. Expect a dialog, `NotAllowedError`, or a pending promise; each maps to `needs_attention` or `uncertain`.
- **Dialogs:** a tool's `confirm()` arrives as `Page.javascriptDialogOpening` on the tab's target while the call is pending.

## Tests

Run `pnpm exec vitest run tests/unit/webmcp-policy.test.ts`. There are 51 tests.

The bridge's fake CDP delivers arguments the way chrome.debugger does: a `{ value: null }` CallArgument reaches the
page as `undefined` (probed on Chromium 156). Before, the fake passed `null` through, so the unit tests missed the
bug below.

**Policy:**
- **Naming:** collisions, the 64-character bound.
- **Hash:** stability and sensitivity, plus a 5,000-deep schema.
- **Risk signals:**
  - A41: a table of purchase, send, delete, and transfer names and synonyms, never grantable;
  - grantable synonyms;
  - the leading-word rule;
  - `default` and `examples` scanning;
  - A42;
  - the annotation-absence rule;
  - word boundaries;
  - that signals carry only fixed vocabulary.
- **`validateArgs`:**
  - accept and reject cases, and dialects;
  - fail-closed features;
  - hidden nodes under unknown keywords and `dependencies`;
  - recursive schemas;
  - exponential `$ref` chains;
  - the work bound;
  - `format: "url"`;
  - `toJSON` schemas;
  - that the schema is not modified.
- **Descriptions:** truncation.

**Bridge** (real in-page sources in `node:vm`, fake CDP):
- detection;
- same-origin frame filtering;
- the `oversized` flag;
- a deep subframe schema;
- the 1 Mi listing budget and name ceiling;
- the single-tool pre-call re-check;
- the success path;
- the legacy JSON-string path;
- A38;
- the epoch, forged-record, and cancel refusals;
- subframe reload;
- the deadline;
- large results;
- user interaction;
- a pause during the re-confirmation calls nothing (spec §10).

**Regression check:** the review fix added 13 tests and extended the A41 table, 14 in all. The 13 that can run on the pre-fix code all fail there. The `format: "url"` test was left out of that run because it hangs on the old code. Two inputs were shrunk for that run only, since at full size they hang the old code: the hidden fan-out depth (30 → 12) and the self-reference nesting (40 → 10).
