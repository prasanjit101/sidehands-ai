# Engine module: fx adapter, Gateway transport, models, instructions

## Purpose

This module runs the agent loop behind the engine-neutral `AgentEngine` contract (`lib/engine/types.ts`), using libfx's WebAssembly core. It also:

- restricts the engine's network access to the Vercel AI Gateway;
- holds the curated model list and its per-model image support;
- builds the system instruction for a browser task.

The session controller uses only the exports below. Nothing outside `lib/engine/` imports `libfx` (spec §6.3).

| File | Role |
| --- | --- |
| `lib/engine/fx.ts` | `fxEngine: AgentEngine`. The only file that imports libfx. |
| ~~`lib/engine/libfx.d.ts`~~ | **Gone.** libfx 0.0.16 ships `types/wasm.d.ts`, so `libfx/wasm` is typed for real (`FxEngine`, `FxEngineTurn`, `FxHostTool`, `FxToolResult`, `FxEngineEvent`). |
| `lib/engine/gateway-fetch.ts` | `createGatewayFetch()`, the destination-restricted `fetch`. |
| `lib/agent/models.ts` | `CURATED_MODELS`, `modelOption()`, `isValidModelId()`. |
| `lib/agent/instructions.ts` | `buildInstructions()`. |

## Spec sections implemented

- **§6.3 Engine adapter.** Conversation creation, turn events, terminal outcome, cancel, steer, checkpoint, close.
- **§7.1 Runtime.** JSPI check, packaged `fx-core.wasm`, no native addon, no terminal UI.
- **§7.2 Model access.** Curated models with our own image data, custom-ID validation, and a `fetch` that enforces destination, timeout, signal and accounting.
- **§7.3 Instructions.** The system instruction and the host tools passed at creation.
- **§7.4 Streaming.** A single consumer, normalized events, and reasoning dropped.
- **§7.5 Cancellation.** Cancel through `cancel()` or the `AbortSignal`, which aborts host tools.
- **§7.7 Images and attachments.** Image tool results and prompt blocks, and the attachment rules.
- **§9.2 Outcome statuses.** These map to tool-error flags.
- **§11.3 Host-owned limits.** Gateway request timeout and the retry window.
- **§13 Credentials and authority.** Key redaction, no redirects, no ambient credentials, and page input neutralized in the prompt.
- **§15 Observability.** Provider failures are distinguishable, and diagnostics never carry content.

## Public API

```ts
// lib/engine/fx.ts
export const fxEngine: AgentEngine; // id 'fx', version '0.0.16', capabilities {checkpoint, steer, imageToolResults}: all true

// lib/engine/gateway-fetch.ts
export interface GatewayRequestInfo { url: string; status?: number; ms: number; error?: string }
export function createGatewayFetch(opts?: {
  timeoutMs?: number;                              // default LIMITS.gatewayRequestTimeoutMs (120 s): wait for headers
  idleMs?: number;                                 // default LIMITS.gatewayIdleTimeoutMs (60 s): longest a read of a Gateway body waits for data
  onRequest?(info: GatewayRequestInfo): void;
}): typeof fetch;

// lib/agent/models.ts
export const CURATED_MODELS: ModelOption[];
export function modelOption(id: string): ModelOption; // a copy of the curated entry, or {id, label: id, image: false, tested: false}
export function isValidModelId(id: string): boolean;

// lib/agent/instructions.ts
export interface InstructionContext { tabId: number; url: string; title: string; task: string; image: boolean;
  webmcpAvailable: boolean; pageToolNames: string[]; recoverySummary?: string; recoveryKind?: 'resume' | 'follow_up' }
export function buildInstructions(ctx: InstructionContext): string;

// lib/engine/types.ts — what a turn is given
// EnginePromptBlock = {type:'text'; text} | {type:'image'; data: string; mimeType: string}  (data: canonical base64)
type EnginePrompt = string | EnginePromptBlock[];
interface EngineConversation { startTurn(input: EnginePrompt, signal: AbortSignal): EngineTurn; /* … */ }
```

**Prompt blocks and images.** A turn's input is a string or an array of text and image blocks. `fx.ts` passes it to
`agent.prompt()` unchanged: libfx takes text, image and resource blocks, an image as raw bytes or canonical base64 with
explicit `mimeType`, and refuses anything but PNG, JPEG, GIF and WebP (`checkPromptInput`). libfx allows at most 8
images per prompt, 3.75 MiB of raw bytes per image, 6 MiB for a prompt's images, and an 8 MiB prompt frame. The host
uses tighter limits (`lib/shared/limits.ts`: 8 files, 3.5 MB per image, 4.5 MB for all images, 40 000 characters per
text file, 80 000 for all of them) and turns attachments into a prompt in `lib/agent/attachments.ts`; the controller
refuses images for a model without image support before the turn starts.

The engine adds two semantics that `types.ts` leaves open:

- **`EngineTurn.result` and Gateway errors.** When a Gateway HTTP error ends a turn, `result` rejects with an `Error`:
  - `name` is `'GatewayHttpError'`, and `status` is the HTTP status as a number.
  - The message is user-presentable, for example `The AI Gateway rejected the API key (HTTP 401).`
  - The message never contains the response body or the key.
  - Use `status` to choose a follow-up: 401/403 → re-enter the key, 402 → credits, 400/404/422 → model ID, 429/5xx → try later.

  Any other failure rejects with fx's error after redaction.
- **`tool_end.isError`.** This is `true` when the host tool's `ToolOutcome.status` is anything other than `success`, `uncertain` or `needs_attention`. It is also `true` for an fx-level failure, such as an unknown tool or an oversized result.

### Wiring (session controller)

```ts
await fxEngine.checkSupport();                        // throws a user-presentable Error without JSPI
const conversation = await fxEngine.createConversation({
  modelId, apiKey, tools,                             // tools: HostToolSpec[] (fx limit: 64)
  instructions: buildInstructions({ tabId, url, title, task, image: modelOption(modelId).image,
                                    webmcpAvailable, pageToolNames, recoverySummary, recoveryKind }),
  fetch: createGatewayFetch({ onRequest: (r) => diag('gateway.request', { ...r }) }),
  onDiagnostic: (d) => diag(d.kind, d.data),
});
const turn = conversation.startTurn(promptInput(task, files), runAbort.signal); // throws if a turn is running or it is closed
for await (const event of turn.events) { /* batch into activity (spec §7.4) */ }
try { const { stopReason, usage } = await turn.result; }
catch (e) { /* e.name === 'GatewayHttpError' → e.status; otherwise transport/engine failure */ }
const bytes = await conversation.checkpoint?.();      // idle only
await conversation.close();
```

Always drain `events`, even when you only need `result`. An unread fx turn stalls under backpressure.

## How it works

### Runtime and assets (`fx.ts`)

- The adapter imports `libfx/wasm` (`fx-sdk.js`), not `libfx/browser`. The browser entry resolves `fx-term.wasm` through `new URL(…, import.meta.url)`, which would bundle the 5 MB terminal core.
- The engine wasm is passed as `browser.runtime.getURL('/fx-core.wasm')`, which `wxt.config.ts` packages.
- fx fetches the wasm with the global `fetch`, not the supplied transport, and caches the compiled module per URL.
- `checkSupport()` calls `supportsJspi()`.

### Data flow

1. **Requests.** Every Gateway request fx makes passes through `watchGateway(config.fetch)` and then the controller's `createGatewayFetch`. Model calls are `POST https://ai-gateway.vercel.sh/v4/ai/language-model` with the key in `authorization`. Capability lookups are `GET /coding-agent/v1/models`.
2. **Events.** fx's `onEvent` diagnostics are first used to tag fx-written text (below). Then only allowlisted, content-free fields are forwarded to `onDiagnostic` as `fx.<type>`.
3. **Event mapping.** Turn events map as follows:
   - `text_delta` → `text`
   - `tool_start` → `tool_start{callId, name}`
   - `tool_end` → `tool_end{callId, name, isError}`
   - `user_message` → `steering_applied`
   - `reasoning_delta` is dropped.

### Tool results (`toFxTool`, `toFxResult`)

- **`execute` never throws a host error to fx.**
  - A host tool that throws becomes `{status:'error', summary:'Tool failed: <message>'}`. The summary is capped at 300 characters, and the API key is redacted.
  - An abort becomes `{status:'cancelled'}`.
  - In both cases an `engine.tool_threw` diagnostic carries only the tool name and the error name.
- **The outcome is serialized once with `JSON.stringify`** (with `images` removed).
  - With images, it becomes `{type:'libfx.tool-result', text, images:[{type:'image', mimeType, data}]}`.
  - Without images, it is the JSON text.
- **A failed outcome is thrown back to fx as `new Error(json)`.** "Failed" means a status outside `success`, `uncertain` and `needs_attention`. If the outcome has images, the error also carries `toolResult: rich`.
  - This is libfx's own idiom: `libfx/mcp` signals MCP `isError` the same way.
  - fx then marks the call `failed`, so `tool_end.isError` is `true`.
  - The model receives the same JSON as an `error-text` tool result, so it sees both the error flag and the full outcome.
- **Why a typed result cannot carry the flag alone.** The 0.0.13 core rejects `{type:'libfx.tool-result', images: []}` as `invalid typed tool result`, and the model then loses the outcome entirely (verified).
- **Why `uncertain` and `needs_attention` are not flagged.** Flagging either as an error invites a blind retry of an action that may already have happened (spec §9.2).
- **Bad results.** A non-object result, or one that cannot be serialized, becomes an `error` outcome.

### Gateway outcome tracking (`GatewayWatch`, one per turn)

fx 0.0.13 handles Gateway HTTP errors itself, as follows (verified against the wasm core):

| Response | fx behavior |
| --- | --- |
| Any 4xx except 429 | Writes its own assistant text and resolves `stopReason: 'refused'`. The text is `HTTP <n>: <raw body>`; for 401 it is `AI_GATEWAY_API_KEY authentication failed · HTTP 401`. 402, 404, 408, 409 and 422 are labelled `HTTP 502`. |
| 413, or a 400 saying the context is too long, with compactable history | Compacts the conversation, retries, and the turn succeeds. |
| 429 and 5xx | Retries indefinitely. Backoff is 0.25 s, doubling, capped at 30 s: attempts at about 0, 0.25, 1.25, 3.25, 7.25, 15.25, 31.25 and 61.25 s. |

The adapter therefore lets HTTP errors through, so that fx's recovery still works, and decides the outcome when the turn settles:

- **Transport wrapper.** For each non-GET request, `failedStatus` is cleared when the request starts. It is then set to the response status if that status is ≥ 400. A 200 clears it, and so does a thrown `fetch`, because a transport error is not an HTTP failure. GETs (catalog lookups) are ignored, because fx tolerates their failure.
- **Text fx writes after a failed response.** Each time fx queues a session update, it emits `acp.receive` synchronously first. While `failedStatus` is set, the adapter records the text of each such `agent_message_chunk`. Model output from earlier responses is always queued before the next request is sent, so nothing recorded here is model output. `mapEvents` then drops text events whose delta matches a recorded entry. Matching by content keeps this correct when the consumer lags.
- **Settlement.** If the turn settles while the latest model request failed, and it was not cancelled, `result` rejects with `GatewayHttpError(status)`. This applies whether fx resolved `refused` or rejected.
- **Retry window.** When 429/5xx responses have lasted at least `GATEWAY_RETRY_WINDOW_MS` (60 s, about 61 s with fx's schedule), the wrapper gives up:
  1. It throws `GatewayHttpError` instead of returning the response, and cancels the response body.
  2. fx retries a thrown fetch once. That retry is refused without any network I/O.
  3. The turn rejects with the 429/5xx status.
- **Cancellation.** Cancellation always wins. A turn cancelled during backoff resolves `{stopReason:'cancelled'}`.
- **Turn isolation.** `startTurn` creates the watch before calling `agent.prompt()`. It restores the previous watch if `prompt()` throws, so a rejected second `startTurn` cannot reset the running turn's tracking.

### Results, steering, checkpoints

- **Result.** `{stopReason, usage}`. If `cancel()` was called, the signal aborted, or fx reported `cancelled`, the result resolves `{stopReason:'cancelled'}`, even when fx rejected.
- **Other rejections are redacted.** The original error is kept unless its message or stack contains the API key. Only keys of at least 8 characters are checked.
- **Stop reasons observed from fx 0.0.13:**
  - `end_turn`
  - `cancelled`
  - `max_output_tokens`: fx also appends its own notice text, `response hit provider length limit; output may be incomplete`.
  - `refused`: only for HTTP errors, which the adapter turns into rejections.
- **Rejections from fx.** A `content-filter` finish rejects with fx's `ModelError`. Network failures reject with `HostStreamFailed`.
- **`steer()`.** It is `async`, so fx's synchronous throws (empty text, more than 64 KiB, turn already settled) arrive as rejections.
- **`checkpoint()` and `close()`.** Both delegate to fx. fx rejects a checkpoint while a turn is active, and `close()` is idempotent.
- **`events` single consumer.** `events` can be iterated only once; a second `[Symbol.asyncIterator]()` throws.
  - Finishing the loop normally leaves the turn alone.
  - Leaving it early (`break` or a throw) cancels the turn, as fx does.
  - A failed turn ends the stream quietly, and its error is reported once, through `result`.

### Diagnostics allowlist

- **Forwarded event types.** Only `runtime.{start,ready,exit}`, `transport.{start,response,error,retry}` and `output.{backpressure,discarded}` are forwarded.
- **Forwarded fields.** These come from a fixed list: attempt, nextAttempt, method, endpoint, model, status, elapsedMs, requestId, generationId, provider, error name, code, buffer sizes, bytes and reason. Strings are capped at 200 characters.
- **Never forwarded.** `acp.*` events carry full prompts, instructions, tool results and model output. They are read only to tag fx-written text and never leave the adapter. `transport.activity` (every 250 ms) is dropped.
- **On give-up.** `transport.error` shows `error: 'GatewayHttpError'`.

### Gateway transport (`gateway-fetch.ts`)

`createGatewayFetch({ origin })` allows one provider origin, the AI Gateway by default. OpenRouter and OpenCode sessions
pass their own origin and wrap the transport in `createRouteFetch` (`route-fetch.ts`), which answers fx's Gateway calls
by translating them to the provider's chat completions API (`openai-chat.ts`). See [providers.md](providers.md). fx
names the provider in transport errors through `CreateConversationConfig.providerLabel`.

- **Allowed destinations.**
  - `https:` URLs whose `origin === GATEWAY_ORIGIN` and that contain no username or password.
  - The extension's own `chrome-extension://<id>/` assets. These are matched on protocol and host, because WHATWG `URL` gives non-special schemes the origin `"null"` outside Chrome.
- **Rejected before any network I/O.** Everything else throws `TypeError`:
  - `http:` URLs
  - lookalike hosts and subdomains
  - trailing-dot hosts
  - non-default ports
  - URLs with credentials
  - other extensions
  - relative, `data:`, `javascript:` and `file:` URLs
- **Gateway request options.** Requests are sent with `redirect: 'error'` and `credentials: 'omit'`. A 307/308 redirect would otherwise re-POST the key and the page-derived prompt (spec §13).
- **Signals and timeout.** The timeout is combined with every caller signal (`init.signal` and a `Request`'s own signal) through `AbortSignal.any`.
  - The timeout covers only the wait for response headers. It is cleared when headers arrive, so long streamed answers are not cut off.
  - After the headers, a Gateway body is read through an idle timer (`idleBounded()`): a read that waits `idleMs` without a chunk errors the body and aborts the request (spec §11.3, A21). A stream that keeps sending is never cut off, however long it runs; one that goes silent mid-turn fails instead of hanging until the turn's 30-minute limit. Only a waiting read is timed: the body is pulled on demand (`highWaterMark: 0`), so a reader that pauses between reads is never cut off as stalled. The caller's own signal (Stop) still ends it at once.
  - Both fire as a `TimeoutError` `DOMException`, which fx treats as a transport failure, not a user cancellation.
- **Accounting.** Each answered request is reported once, as `onRequest({url: protocol//host/path, status, ms})`.
  - Failures report `{url, ms, error: <error name> | 'blocked_destination'}`.
  - Reports never include the query, fragment, headers or body.
  - A throwing reporter cannot break the transport.

### Models (`models.ts`)

- **Curated list.** Five tool-capable IDs, present in both the public `/v1/models` catalog and fx's `/coding-agent/v1/models` catalog (checked 2026-10-12):
  - `anthropic/claude-sonnet-5.5`
  - `openai/gpt-6.1-sol`
  - `google/gemini-3.8-flash`
  - `anthropic/claude-haiku-5.5`
  - `zai/glm-5.3`, which is text-only and keeps the text-only path exercised
- **`image`.** This is our own data (spec §7.2). It is `true` only when the catalog tags the model with both `vision` and `file-input`. fx withholds tool images from a model that lacks either tag.
- **`isValidModelId`.**
  - Accepts exactly one `provider/model` pair, matching `[a-z0-9][a-z0-9_-]*` / `[a-z0-9][a-z0-9._-]*`, case-insensitive, at most 128 characters.
  - Rejects whitespace, `=`, NUL and control characters, because the ID becomes an fx environment entry and a request header.
  - All 408 Gateway catalog IDs pass.

### Instructions (`instructions.ts`)

**Content.** About 7.5 KiB, covering the spec §7.3 points:

- tab scope and the observe → act → verify loop
- every outcome status, including the rule never to repeat an `uncertain` submit
- every spec §9 tool
- `run_script` extract vs action, with the side-effect checker's real behavior (Phase 0 P9): it also rejects harmless-looking `closest`, `matches`, `new URL` and `document.createElement`, besides timers, network, storage and page changes; the model is told to use `querySelector`/`querySelectorAll`, `textContent`/`innerText`, `getAttribute`, `a.href`, `dataset`, `getBoundingClientRect` and `Array.from`/`map`/`filter`, and to rewrite a `rejected` script rather than resend it
- the `rejected` status covers host checks as well as the user's refusal; either way the call is never resent unchanged
- WebMCP preference and the start-snapshot page tools
- approvals, `request_user_input` and finishing with a compact result, whose supporting detail goes in the collapsed evidence
- dialogs, and the rule that other tabs are off-limits
- new tabs/windows and leave-page guards pause for the user (Phase 0 P8). Links, buttons and keys that would open a new tab are refused, and the model uses `navigate` with the link's URL instead. Leaving a guarded page (navigate, history, a link or submit click, Enter on a link or in a form, Space on a submit button) is not dispatched. **The host** raises the `manual_step` card. When the run resumes, the model calls `inspect_page` and does not ask again; a second `request_user_input` would ask the user twice
- `capture_page` only for image-capable models (Phase 0 P7 confirmed target-specific capture works on hidden tabs); a text-only notice for models without image support
- an optional recovery block (spec §11.2). `recoveryKind: 'resume'` (the default; the controller passes it for an
  explicit Resume after Stop, a failure, or an interruption) heads it "# Resumed task" and calls the run a fresh run of
  an interrupted task. `'follow_up'` (a new message after the task completed or went idle, once its conversation is
  gone) heads it "# Earlier work in this session", with no "interrupted" sentence. Both keep the untrusted note,
  `inspect_page` first, and the rule not to repeat uncertain or consequential actions, because open actions can be
  listed either way

**Neutralizing page-controlled input:**

- **URL and title.** Clipped to 2,000 and 300 characters. Control characters (C0, DEL, C1, U+2028 and U+2029) become spaces, and the value is JSON-quoted, so page text cannot start a new line or section.
- **Task and recovery summary.** Clipped to 6,000 characters each, inside `<task>` and `<recovery_summary>` blocks. Any embedded open or close delimiter tag, whitespace and case variants included, has its `<` replaced with `‹`. Clipping only removes a suffix, so it cannot rebuild a tag.
- **Page tool names.** Must match `page__[A-Za-z0-9_-]{1,58}`, and at most `LIMITS.pageToolsFirstClass` are listed.
- **Size and clipping.** Even in the worst case, the output stays under fx's 64 KiB instruction limit. Clipping never splits a surrogate pair.

## Edge cases handled

| Case | Behavior |
| --- | --- |
| Bad key (401), forbidden (403), no credits (402), unknown model (400/404) | `result` rejects with `GatewayHttpError` and its `status`. No `text` event, and the raw body is never exposed. |
| Gateway error after earlier successful steps in the same turn | Earlier text and tool events are kept, and `result` rejects with the failing status. |
| Context overflow (413, or a 400 saying the prompt is too long) | fx compacts and retries, and the turn succeeds. The adapter does not intercept it. If fx cannot recover, the turn rejects with 413/400. |
| Transient 429/5xx | fx's backoff retries, and the turn succeeds when the Gateway recovers. |
| Persistent 429/5xx | The turn rejects with `GatewayHttpError` after about 61 s. No further requests are sent. |
| Cancel or abort during backoff, a tool, or the stream | `result` resolves `{stopReason:'cancelled'}`, and running tools see `signal.aborted`. |
| Signal already aborted | Nothing is sent, and `result` resolves as cancelled. |
| A tool throws, or its message contains the key | `{status:'error'}` with the key redacted, sent to the model as an error result. |
| A tool returns `not_found` (or another failure) | `tool_end.isError: true`. The model gets the full outcome JSON as an error result. |
| A tool returns `uncertain` or `needs_attention` | Not flagged as an error. |
| A tool returns a non-object, or an unserializable value | `{status:'error'}` with a fixed summary. |
| A second `startTurn` while a turn runs | Throws. The running turn's Gateway tracking is untouched. |
| `events` iterated twice | The second iterator throws. |
| A Gateway redirect | The request fails (`redirect: 'error'`). |
| A response that streams past the timeout | It is not cut off; the timeout covers headers only. |
| A response body that goes silent after the headers | Errors after `idleMs` (`TimeoutError`); the turn fails with "The agent engine or the network failed." |

## Security and invariants

- **Engine isolation.** `fx.ts` is the only importer of libfx. No `eval` or `new Function` is used. `RegExp` construction is only for fixed tag names.
- **The API key.**
  - It never appears in diagnostics, in error messages from the adapter, or in tool summaries sent to the model.
  - fx errors are redacted when the key appears in their message or stack.
- **Content stays out of `onDiagnostic`.** No prompts, task text, page content, tool results, model output or reasoning reach it. A test asserts this with markers.
- **Gateway error bodies.** These can echo request content, so they never reach `events` or error messages. Only the numeric status leaves the adapter.
- **Destinations.** The engine can reach only the Gateway and its own packaged assets. Gateway requests omit cookies and refuse redirects.
- **Prompt text is guidance only.** Tab ownership, the fixed tool set, approvals and destinations are enforced in code (spec §13).

## Known limitations and ponytail ceilings

- **`GATEWAY_RETRY_WINDOW_MS = 60_000`** (`ponytail:` in `fx.ts`). This is a fixed window, and `Retry-After` is ignored. It depends on fx 0.0.13's backoff schedule to land at about 61 s. Upgrade: honor `Retry-After`, or expose a normalized "retrying" event so the UI can show progress. During the window the turn shows no activity; only `fx.transport.response` diagnostics with the status appear.
- **fx-internal coupling.** fx-written text is detected through the `acp.receive` → `session/update` → `agent_message_chunk` shape and fx's "queue in push order" behavior. A libfx upgrade must re-run `fx-engine.test.ts`, whose 4xx tests fail if this changes.
  - A model chunk byte-identical to a still-pending fx error chunk would also be dropped. This has not been observed, and is implausible for `HTTP <n>: …` text.
- **Terminal-request assumption.** A turn is judged failed when its latest model request failed. If a future fx made a request after the final answer, such as a post-turn compaction, and that request failed, a completed task would be reported as failed. fx 0.0.13 does not do this.
- **Compaction is fx's alone, so there is no `/compact`.** fx compacts when a request would overflow the model's context (413, or a 400 saying the prompt is too long; above) and cannot be asked to do it on demand: `FxEngine` exposes `prompt`, `resume`, `followUp`, `checkpoint` and `close`, with no `compact()`, and `checkpoint()` is opaque, bounded, versioned bytes that are only written when no prompt runs (restore, never edit). The host therefore cannot shrink or rewrite history, which is why the composer's commands are all shortcuts for an existing `PanelCommandBody` (sidepanel-ui.md "Slash commands") and `/new` is the only way to shed context. Upgrade: a libfx `compact()`, or history injection, would make `/compact` one more panel command; a host-side summarize-then-restart is the larger alternative spec §7.2 already sketches for model switching.
- **fx-written notices after successful responses** are passed through as `text`, for example the `max_output_tokens` notice. Only text after HTTP errors is dropped.
- **Steering timing.** `steering_applied` fires when fx queues the steer, which is the wasm backend's behavior, not at the model's safe boundary. fx takes its queue while building the next model request, and drops what is still queued when the turn ends or is cancelled. So `steering_applied` does not mean the model received the steer, and the controller does not use it for delivery: it treats a steer as delivered once a model request starts after it (controller-and-background.md "Steering"; J7b, J7c). When a steer is queued during the response that ends a turn, fx makes one more request in the same turn to carry it (J7c).
- **`tested: true` on curated models** means each is committed to the acceptance suite (spec §16). The browser-tool acceptance runs have not happened yet.
- **Error messages are in English.** The UI can map `status` to its own text.

## Phase 0 (real Chrome)

Every e2e journey runs the fx engine in the MV3 service worker (Chromium 156; Chrome for Testing 142): JSPI is
available there, `fx-core.wasm` loads from the packaged `chrome-extension://` URL, and cancellation works (J3a, J5).
The Gateway is scripted by replacing the worker's `fetch`, so these remain to verify against the real Gateway:

- The `redirect: 'error'` and `credentials: 'omit'` request options are accepted by the worker's real `fetch`.
- The Gateway's real error status codes match the ones assumed here. The reviewer saw HTTP 400 for an unknown model ID.
- Each curated model (A22).

## Tests

```sh
pnpm exec vitest run tests/unit/{fx-engine,gateway-fetch,models,instructions,attachments}.test.ts   # 122 tests, about 1 s
```

- **`fx-engine.test.ts` (23).** Runs the real libfx wasm core against a scripted, in-memory Gateway that streams AI SDK v4 parts over SSE or returns HTTP error statuses. No network is used. It is skipped without JSPI, and runs on Node 25. It covers:
  - event normalization, with reasoning dropped
  - the tool input/output round trip
  - image parts
  - thrown-tool redaction and its `isError`
  - failed vs `uncertain` outcomes: `isError`, plus the model receiving `error-text` with the full JSON
  - `cancel()` and `AbortSignal` cancellation, including an already-aborted signal
  - steering
  - transport failure
  - Gateway 400/401/402/403: rejection with `status`, no `text` event, no body or key in the message
  - a mid-turn 402 that keeps the earlier output
  - non-HTTP outcomes left unchanged (`max_output_tokens`, the `content-filter` `ModelError`)
  - 413 overflow recovery through fx compaction
  - a transient 429 recovering
  - persistent 503 cut off at about 60 s, using fake timers that drive fx's own backoff, with no further requests
  - cancellation during 5xx backoff
  - checkpoint and restore
  - single consumer and one turn at a time
  - `listModels`
  - diagnostics free of key, task, page content, instructions and reasoning
- **`gateway-fetch.test.ts` (31).** Covers:
  - 15 rejected destination shapes, with no network I/O and no secrets in reports
  - `Request` objects
  - the Gateway request options and the extension's own assets
  - caller and `Request` signal propagation
  - an already-aborted signal
  - the header timeout, and a body that streams past it
  - a body that stalls mid-stream errors after the idle timeout (regression, A21), and one that keeps streaming is untouched
  - a reader that pauses between reads is never timed out (regression)
  - exact success-path accounting (no query or headers)
  - a throwing reporter
- **`models.test.ts` (44) and `instructions.test.ts` (13).** Cover:
  - model-ID validation, including negative cases
  - curated-entry copies
  - prompt-injection neutralization
  - worst-case size under 64 KiB
  - surrogate-safe clipping
  - page-tool name filtering
  - the image and text-only variants, including `capture_page` offered only to image-capable models
  - the extraction guidance (rejected and allowed APIs, rewrite on `rejected`) and the leave-page guard and new-tab pauses (Phase 0 P8, P9)
  - **the leave-page guard line never tells the model to call `request_user_input`** (regression: the host already raised the card, so the user would be asked twice)
  - **a `follow_up` recovery block is "Earlier work in this session" without "interrupted"; `resume` and the default stay "Resumed task"** (regression: a follow-up after completion was told the task had been interrupted)
  - the finishing guidance asks for a bounded result (outcome first, at most four short lines) with the detail in evidence, and for brief narration between tool calls
- **`attachments.test.ts` (11).** Covers `promptInput`/`appendText`: no files leaves the text untouched, text files become `<attachment name type>` blocks with `</attachment>` defanged, the name attribute is escaped, per-file clipping and the total-limit omission note, images become blocks after the text, and a queued note is appended after the prompt text (string and block forms).

**Regression checks.** Each fix was mutation-checked by disabling it and confirming that a test fails:

- the result conversion
- the fx-text filter
- the retry window
- the tool-failure flag
- the `uncertain` exemption
- a naive throw on every 4xx, which breaks overflow recovery
- success-path reporting and URL scrubbing in `gateway-fetch`
