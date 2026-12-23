# Engine module: AI SDK adapter, transport, models, instructions

## Purpose

This module runs the agent loop behind the engine-neutral `AgentEngine` contract (`lib/engine/types.ts`), on the
Vercel AI SDK (`ai@7.0.180`). It also:

- restricts each conversation's network access to its own provider's origin;
- holds the curated model list and its per-model image support;
- builds the system instruction for a browser task.

The session controller uses only the exports below. Nothing outside `lib/engine/` imports `ai`, `@ai-sdk/*` or
`@openrouter/*` (spec §6.3), and no `experimental_` AI SDK API is used.

| File | Role |
| --- | --- |
| `lib/engine/ai-sdk.ts` | `aiSdkEngine: AgentEngine`: the loop, tool outcomes, steering, images, compaction, errors, checkpoint |
| `lib/engine/providers.ts` | `languageModel()`: the AI SDK model for a route (provider and, for OpenCode Go, API family). See [providers.md](providers.md). |
| `lib/engine/gateway-fetch.ts` | `createGatewayFetch()`, the destination-restricted `fetch` every provider package uses |
| `lib/engine/types.ts` | The contract |
| `lib/agent/models.ts` | Curated models, provider catalogs and filters, model-ID validation |
| `lib/agent/instructions.ts` | `buildInstructions()` |

## Spec sections implemented

- **§6.3 Engine adapter.** Conversation creation, turn events, terminal outcome, cancel, steer, checkpoint, close.
- **§7.1 Runtime.** Pinned packages, plain bundled JavaScript, zod set `jitless`.
- **§7.2 Model access.** A model per route, the restricted transport, retries, error mapping, compaction.
- **§7.3 Instructions.** The system instruction and the host tools passed at creation; one tool call at a time.
- **§7.4 Streaming.** The host-owned loop, a single consumer, normalized events, reasoning dropped, steering.
- **§7.5 Cancellation.** `cancel()`, the `AbortSignal`, or leaving the event loop early.
- **§7.6 Checkpoint.** JSON history without images, idle only.
- **§7.7 Images and attachments.** Prompt image blocks, text tool results, screenshots in a following user message.
- **§9.2 Outcome statuses.** These map to tool-error flags.
- **§11.3 Host-owned limits.** The retry window, and the transport's header and idle timeouts.
- **§13 Credentials and authority.** Key redaction, no redirects, no ambient credentials, page input neutralized.
- **§15 Observability.** Provider failures are distinguishable, and diagnostics never carry content.

## Public API

```ts
// lib/engine/ai-sdk.ts
export const aiSdkEngine: AgentEngine; // id 'ai-sdk', version '7.0.180', capabilities {checkpoint, steer, imageToolResults}: all true
export function redactError(error: unknown, secret: string): Error;
export function providerStatus(status: number, error: { code?: unknown; type?: unknown; message?: unknown } | undefined): number;
// aiSdkEngine.complete({ route, apiKey, instructions, input, signal, fetch, providerLabel? }): Promise<string>
// One request without tools or history, for the recording tidy-up (spec §3.8). Rejects on an empty or cut-off reply.

// lib/engine/providers.ts
export function languageModel(route: ModelRoute, apiKey: string, fetch: typeof globalThis.fetch, sessionId?: string): LanguageModel;

// lib/engine/types.ts — what a conversation and a turn are given
interface ModelRoute { provider: ProviderId; model: string /* the provider's own ID */; api?: GoFamily; maxOutputTokens?: number }
interface CreateConversationConfig {
  route: ModelRoute;
  apiKey: string;
  instructions: string;
  tools: HostToolSpec[];
  imageInput: boolean;            // whether the model reads images; screenshots are withheld otherwise
  fetch: typeof fetch;            // createGatewayFetch({ origin }) for the route's provider
  providerLabel?: string;         // names the provider in errors; default "AI Gateway"
  beforeStep?(info: { contextTokens: number }): string | undefined; // a note means: compact now (Compaction, below)
  onDiagnostic?(d: EngineDiagnostic): void;
}
// EnginePromptBlock = {type:'text'; text} | {type:'image'; data: string; mimeType: string}  (data: canonical base64)
type EnginePrompt = string | EnginePromptBlock[];

// lib/engine/gateway-fetch.ts
export interface GatewayRequestInfo { url: string; status?: number; ms: number; error?: string }
export function createGatewayFetch(opts?: {
  timeoutMs?: number;   // default LIMITS.gatewayRequestTimeoutMs (120 s): wait for headers
  idleMs?: number;      // default LIMITS.gatewayIdleTimeoutMs (60 s): longest a read of a response body waits for data
  origin?: string;      // the one provider origin allowed; default the AI Gateway
  onRequest?(info: GatewayRequestInfo): void;
}): typeof fetch;

// lib/agent/instructions.ts
export interface InstructionContext { tabId: number; url: string; title: string; task: string; image: boolean;
  webmcpAvailable: boolean; pageToolNames: string[]; recoverySummary?: string; recoveryKind?: 'resume' | 'follow_up';
  routine?: string /* the latest recording, when the task does not already hold it (spec §3.8) */ }
export function buildInstructions(ctx: InstructionContext): string;
```

**Errors from `result`.** A provider HTTP error rejects with an `Error` whose `name` is `'GatewayHttpError'` and whose
`status` is the HTTP status. The message is user-presentable and names the provider, for example `The AI Gateway
rejected the API key (HTTP 401).` or `OpenRouter reports insufficient credits (HTTP 402).` It never contains the
response body or the key. Use `status` to choose a follow-up: 401/403 → the key (or, on Go, the plan), 402 → credits,
413 → the conversation is too large, 429/5xx → try later, anything else → the model ID. A content-filter finish rejects
with `name: 'ContentFilterError'`. Any other failure rejects with the original error, redacted.

### Wiring (session controller)

```ts
const conversation = await aiSdkEngine.createConversation({
  route: { provider, model: providerModelId(modelId), api: m.api, maxOutputTokens: m.maxOutput },
  apiKey, tools, imageInput: m.image,
  instructions: buildInstructions({ tabId, url, title, task, image: m.image, webmcpAvailable, pageToolNames, recoverySummary, recoveryKind }),
  fetch: createGatewayFetch({ origin: PROVIDERS[provider].origin, onRequest: (r) => { diag('gateway.request', { ...r }); /* budget */ } }),
  providerLabel,
  onDiagnostic: (d) => diag(d.kind, d.data),
});
const turn = conversation.startTurn(promptInput(task, files), runAbort.signal); // throws if a turn is running or it is closed
for await (const event of turn.events) { /* batch into activity (spec §7.4) */ }
try { const { stopReason, usage } = await turn.result; }
catch (e) { /* e.name === 'GatewayHttpError' → e.status; otherwise transport/engine failure */ }
const bytes = await conversation.checkpoint?.();      // idle only
await conversation.close();
```

## How it works

### The loop (`ai-sdk.ts`)

The host owns the loop. The conversation keeps a JSON message history (`ModelMessage[]`), and each step is one
`streamText` call: one model call plus the tools it asked for. Per turn:

1. The prompt becomes a user message (image blocks become file parts).
2. Before each step, queued steering moves into the history as user messages, old screenshots lose their image
   data, and the history is summarized if the host's `beforeStep` asks (Compaction, below). Once the provider accepts that step's request (its `start-step` part), each steer gets a
   `steering_applied` event.
3. The step runs `streamText({ model, instructions, messages: history, tools, toolCallConcurrency: 1, maxRetries: 5,
   maxOutputTokens: route.maxOutputTokens, abortSignal })`. Stream parts map to events:
   - `text-delta` → `text`
   - `tool-call` → `tool_start{callId, name}`
   - `tool-result` → `tool_end{callId, name, isError}`, with `isError` set by the outcome rule below
   - `tool-error` → `tool_end{…, isError: true}`
   - reasoning is dropped; `finish-step` gives the finish reason and usage
4. The step's response messages are appended to the history, then the screenshot message, if any (Images, below).
5. The turn continues while the step produced tool results, or while a steer is waiting. Otherwise it settles:
   `length` → `max_output_tokens`, a `content-filter` finish → rejects with `ContentFilterError`, anything else →
   `end_turn`.

Why the host owns the loop instead of `stopWhen`/`prepareStep` and `experimental_createSteering`: history, steering,
compaction (`beforeStep`) and the request budget are already host concerns. A per-step loop makes each of them a few plain lines, and
it uses no `experimental_` API. `toolCallConcurrency: 1` because browser actions are stateful and tab-scoped: no two may
run at once.

`streamText`'s default `onError` would log raw provider bodies, so it is a no-op; errors are reported once, redacted,
through `result`.

### Tool outcomes (`toolSet`, `runTool`)

- `execute` returns the host tool's `ToolOutcome`, with `images` held back for the screenshot message.
- **A host tool should not throw.** One that does becomes `{status:'error', summary:'Tool failed: <message>'}`, capped
  at 300 characters with the key redacted. An abort becomes `{status:'cancelled'}`. Either way an `engine.tool_threw`
  diagnostic carries only the tool name and the error name.
- A non-object result becomes an `error` outcome; one that cannot be serialized becomes a fixed error JSON.
- **What the model sees.** `toModelOutput` sends the outcome's JSON as `{type:'text'}`, or as `{type:'error-text'}` when
  the status is anything other than `success`, `uncertain` or `needs_attention`. The model gets both the error flag and
  the full outcome.
- **Why `uncertain` and `needs_attention` are not flagged.** Flagging either as an error invites a blind retry of an
  action that may already have happened (spec §9.2).

### Images (spec §7.7)

- **Prompt images.** A user's attached images are file parts of the turn's user message.
- **Tool screenshots.** A tool result is text only. After the step's tool results, the host writes one user message,
  `Attached image(s) from the tool result.`, followed by every screenshot that step's tools returned. The shape is the
  same for every provider. Plain chat completions allow only text in a `tool` message, and
  `@ai-sdk/openai-compatible` would otherwise stringify the base64 into it, so the model could not see the image and the
  context would fill. One shape keeps one code path.
- **Text-only models.** With `imageInput: false` the screenshot message is never written. The controller refuses
  image attachments for such a model before the turn starts.

### Steering

- `steer(text, {host})` is async. `host` marks a note from the extension, which compaction does not keep word for word.
  It rejects when the text is empty, longer than 64 KiB (UTF-8), or the turn has settled.
  Otherwise the text is queued.
- The queue is emptied before the next step: each text is appended as a user message, and reported with
  `steering_applied{text}` once the provider accepts that request (its `start-step` part). So `steering_applied` means
  **delivered**: a request that fails or is stopped before the provider answers reports nothing, and the controller
  still counts the steer as not delivered. The controller removes the text from its undelivered list on that event ([controller-and-background.md](controller-and-background.md#steering)).
- A steer that arrives during the response that would end the turn makes the loop take one more step (J7c). The check
  and the turn's `settled` flag are set in one synchronous run, so a steer cannot slip between them: it either gets the
  extra step or `steer()` rejects, and the controller then sends it as a follow-up.
- A steer is delivered at a step boundary, never mid-response: one queued while a step's tools run waits for them.

### Compaction

Screenshots and page observations make up most of the context (spec §7.2).

- **Always (`ponytail:`).** Only the latest 2 host-written screenshot messages keep their image data. Older ones become
  `[earlier screenshot omitted]` (`engine.compacted {kind:'images'}`). The user's own attachments are never removed.
- **On 413 (`ponytail:`)**, whether the provider sent it or `providerStatus` mapped it: tool results older than the last
  6 tool messages become `[older observation omitted]` (`engine.compacted {kind:'observations'}`), and the step is
  retried once. If there was nothing to cut, or the retry fails too, the turn rejects with the 413 message.
- **Summary.** `compactHistory()` serves both callers: the loop, when `beforeStep` returns a note, and
  `EngineConversation.compact()` (`/compact`), between turns and without a note.
  - `beforeStep({contextTokens})` is asked once before every model request of a turn, not before a retried step.
    `contextTokens` is the last step's input + output tokens, 0 when unknown and right after a compaction. The host owns
    the triggers ([controller-and-background.md](controller-and-background.md#budgets-spec-113)).
  - The history becomes: the first message; the user's own later messages word for word under a header; the summary (an
    earlier one is folded into it); the messages of the last `KEEP_STEPS` (6) steps; the note. The cut is always before
    an assistant message, so a tool call is never parted from its result. Only messages from `startTurn` and from
    `steer()` without `host` count as the user's. An earlier note is removed.
  - With nothing older than the last 6 steps to summarize, nothing changes and no request is made.
  - The request sends the whole history with the same instructions and tool definitions (no `execute`),
    `toolChoice: 'none'`, so the cached prefix is reused. At most 16,000 output tokens, and never more than the model's
    own limit: thinking counts against it. Anything but a clean `stop`
    with text is a failure.
  - Success emits `{type:'compacted', replaced}` (`engine.compacted {kind:'summary', messages}`). A failure inside a turn
    leaves the history as it was and the turn carries on (`engine.compaction_failed {error, status}`); `compact()`
    rejects. Stop cancels the request. Its tokens are added to the turn's usage.
  - Steering queued while the summary was written is delivered before the next step.
- **Claude thinking.** On a model whose ID names Claude or Anthropic, reasoning parts (and the provider data on the
  assistant's other parts) are removed after any of the three edits above: Claude refuses a thinking block once something
  before it changed. Other models keep theirs, since some require it back on a tool step.
- Upgrade path: provider-native compaction.

### Errors

- **Status.** An `APICallError`'s `statusCode`, after a `RetryError` is unwrapped to its last error. OpenRouter can
  report an error inside a 200 stream with the status in `code`; that counts too.
- **Message.** `<The AI Gateway | provider label> <reason> (HTTP n).`: 401 rejected the API key, 402 reports
  insufficient credits, 403 denied this API key access, 413 rejected the conversation as too large for this model,
  429 is rate limiting requests, 5xx is unavailable, anything else rejected the request; check the model ID.
- **Provider quirks (`providerStatus`, `withProviderStatus`).** A 400 or 429 response is read (at most 16 KiB) and
  rewritten before the SDK sees it:
  - `insufficient_quota`/`insufficient_credits` codes, or "quota exhausted"/"insufficient credits" messages → **402**.
    Some providers send 429 for a spent balance; as a 402 it is reported as a credit problem and never retried.
  - A 400 whose message says the context or prompt is too long → **413**, which triggers compaction.
  - OpenCode Go's `EntitlementError` stays **403**. The controller says the model may not be in the user's plan.
- **Redaction.** Any other error is kept unless its message or stack contains the API key (keys of at least 8
  characters are checked); then a copy with the key replaced by `[redacted]` is thrown.

### Retries

- `maxRetries: 5`. The SDK retries 408, 409, 429 and 5xx responses, waiting 2 s before the first retry and
  doubling each wait (2 + 4 + 8 + 16 + 32 s), so a provider that keeps answering 429/5xx fails the turn about 62 s in
  (spec §11.3). 402 and 413 are not retried by the SDK.
- A provider's `retry-after-ms`/`retry-after` replaces a wait when it is under 60 s, so a provider can stretch the
  window; the run's 30-minute limit still bounds it.
- `STEP_RETRIES: 3`. The turn loop sends a step again, after 2, 4 and 8 s, when it failed in a way the SDK does not
  retry: no HTTP status (Chrome's `Failed to fetch`, a header or idle timeout, a stream that broke) or a 429/5xx sent
  inside the stream. A provider's error inside the stream gets the same quirk mapping and statuses as an HTTP error.
  Each step has its own 3 retries.
- Each retry emits `{type:'retry', attempt, of, discardText}`. The controller notes it in the activity log and, with
  `discardText`, lets the retried answer replace the half-shown one. The SDK's `streamRetries` is not used: it covers
  neither a failed connection nor a timeout, and has no such marker.
- A step that started a tool is never sent again, since the action may have happened (spec §11.2). The SDK starts tools
  only once the response is complete, so this is a connection that broke while a tool ran.
- Cancelling during a backoff resolves the turn `{stopReason:'cancelled'}`, not as a provider failure.

### Results, cancellation, checkpoints

- **Result.** `{stopReason, usage}`. Usage is summed across steps: input, output, cache-read, cache-write and reasoning
  tokens.
- **Cancellation wins.** If `cancel()` was called, the turn's signal aborted, or the consumer left the event loop
  early, the result resolves `{stopReason:'cancelled'}`, even when a request failed meanwhile. Running tools see their
  signal abort. An already-aborted signal sends nothing.
- **One turn at a time.** `startTurn` throws synchronously while a turn runs or after `close()`.
- **`events` single consumer.** A second `[Symbol.asyncIterator]()` throws. Finishing the loop normally leaves the turn
  alone; leaving it early (`break` or a throw) cancels it. A failed turn ends the stream quietly, and its error is
  reported once, through `result`. The event queue is unbounded, so the loop never waits for a slow reader.
- **`checkpoint()`.** Idle only. The history as UTF-8 JSON, with image data replaced by `[image omitted]`. What the user
  typed for `request_user_input` can be a password or a code (spec §7.6): the answer is replaced in its result, and its
  text (as typed or JSON-escaped, 3 characters or more) wherever else it appears. After any answer, every tool call's
  input is saved as a placeholder, because an answer travels in inputs in shapes no text match finds. `ponytail:` an
  answer the model rewrites in its own words can still be there. Nothing restores this copy yet (Phase 2).
- **`compact()`.** Idle only. The same compaction as inside a turn, without a note (see Compaction). Resolves
  with the summary's `usage` (a rejection carries it too), or `{summarized: false}` when there is nothing older than the last 6 steps; rejects on a provider failure or an unusable
  summary, leaving the history untouched.
- **`close()`.** Idempotent; cancels a running turn.

### Diagnostics

Content-free only:

| Kind | Data |
| --- | --- |
| `engine.step` | step number, provider, finish reason, tool-result count, elapsed ms |
| `engine.step_failed` | step number, error name, status |
| `engine.compacted` | `kind: 'images' \| 'observations' \| 'summary'`, and for a summary the number of messages replaced |
| `engine.compaction_failed` | error name, status |
| `engine.tool_threw` | tool name, error name |

The controller adds the transport's `gateway.request` accounting. No prompt, tool input or output, model output,
reasoning or key reaches any of them.

### Transport (`gateway-fetch.ts`)

`createGatewayFetch({ origin })` allows one provider origin, the AI Gateway by default. Every provider package gets the
transport for its session's provider ([providers.md](providers.md)).

- **Allowed destinations.** Only `https:` URLs whose origin is exactly the allowed one and that contain no username or
  password. Nothing else is fetched through it, not even the extension's own URLs (fx needed those for its WASM).
- **Rejected before any network I/O.** Everything else throws `TypeError`: `http:` URLs, lookalike hosts and
  subdomains, trailing-dot hosts, non-default ports, URLs with credentials, `chrome-extension://` URLs, and relative,
  `data:`, `javascript:` and `file:` URLs.
- **Request options.** `redirect: 'error'` and `credentials: 'omit'`. A 307/308 redirect would otherwise re-POST the
  key and the page-derived prompt (spec §13).
- **Signals and timeout.** The timeout is combined with every caller signal (`init.signal` and a `Request`'s own
  signal) through `AbortSignal.any`.
  - The timeout covers only the wait for response headers, so long streamed answers are not cut off.
  - After the headers, the body is read through an idle timer (`idleBounded()`): a read that waits `idleMs` without a
    chunk errors the body and aborts the request (spec §11.3, A21). Only a waiting read is timed: the body is pulled on
    demand (`highWaterMark: 0`), so a reader that pauses between reads is never cut off. Stop still ends it at once.
  - Both fire as a `TimeoutError` `DOMException`, a transport failure, not a user cancellation.
- **Accounting.** Each answered request is reported once, as `onRequest({url: protocol//host/path, status, ms})`;
  failures report `{url, ms, error: <error name> | 'blocked_destination'}`. Reports never include the query, fragment,
  headers or body, and a throwing reporter cannot break the transport.

### Models (`models.ts`)

- **Curated list.** Five tool-capable Gateway IDs from the public `/v1/models` catalog (checked 2026-10-12):
  - `anthropic/claude-sonnet-5.5`
  - `openai/gpt-6.1-sol`
  - `google/gemini-3.8-flash`
  - `anthropic/claude-haiku-5.5`
  - `zai/glm-5.3`, which is text-only and keeps the text-only path exercised
- **`image`.** Our own data (spec §7.2): whether the model reads images. Only then are screenshots sent and image
  attachments accepted. OpenRouter and OpenCode Go entries get it from their catalogs ([providers.md](providers.md)).
- **`isValidModelId`.** Each provider has its own form (`provider/model`, `openrouter:<vendor>/<model>`,
  `opencode-go:<model>`), case-insensitive, at most 160 characters. Whitespace, `=`, NUL and control characters are
  rejected, because the ID reaches the provider in request headers and bodies. All 408 Gateway catalog IDs pass.
- **Gateway suggestions.** A plain `GET https://ai-gateway.vercel.sh/v1/models` (public, no key); `gatewayModelIds()`
  keeps the language-model IDs.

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
- **Task and recovery summary.** Clipped to 6,000 and 5,000 characters, inside `<task>` and `<recovery_summary>` blocks; the latest recording, given in full (at most 6,000), inside `<routine>`. Any embedded open or close delimiter tag, whitespace and case variants included, has its `<` replaced with `‹`. Clipping only removes a suffix, so it cannot rebuild a tag.
- **Page tool names.** Must match `page__[A-Za-z0-9_-]{1,58}`, and at most `LIMITS.pageToolsFirstClass` are listed.
- **Size and clipping.** Even in the worst case, the output stays under 64 KiB, or 72 KiB with a recording. Clipping never splits a surrogate pair.

## Edge cases handled

| Case | Behavior |
| --- | --- |
| Bad key (401), forbidden (403), no credits (402), unknown model (400/404) | `result` rejects with `GatewayHttpError` and its `status`. No `text` event, and the raw body is never exposed. |
| A quota exhausted, sent as 429 | Rewritten to 402 before the SDK sees it, so it is not retried and reads as a credit problem. |
| Provider error after earlier successful steps in the same turn | Earlier text and tool events are kept, and `result` rejects with the failing status. |
| Context overflow (413, or a 400 saying the prompt is too long) | Older observations are cut and the step is retried once. A second 413 rejects with 413. |
| Transient 429/5xx | The SDK's backoff retries, and the turn succeeds when the provider recovers. |
| Persistent 429/5xx | The turn rejects with `GatewayHttpError` about 62 s in. |
| No connection, a timeout, or a stream that breaks | The step is sent again up to 3 times, then `result` rejects with the original error, which has no `status`. |
| The connection breaks while a tool runs | Not sent again; `result` rejects. |
| Cancel or abort during backoff, a tool, or the stream | `result` resolves `{stopReason:'cancelled'}`, and running tools see `signal.aborted`. |
| Signal already aborted | Nothing is sent, and `result` resolves as cancelled. |
| A tool throws, or its message contains the key | `{status:'error'}` with the key redacted, sent to the model as an error result. |
| A tool returns `not_found` (or another failure) | `tool_end.isError: true`. The model gets the full outcome JSON as an error result. |
| A tool returns `uncertain` or `needs_attention` | Not flagged as an error. |
| A tool returns a non-object, or an unserializable value | `{status:'error'}` with a fixed summary. |
| A tool returns screenshots to a text-only model | No image is sent; the model gets the outcome text only. |
| A steer during the final response | One more step carries it (J7c). |
| A second `startTurn` while a turn runs | Throws. |
| `events` iterated twice | The second iterator throws. |
| A provider redirect | The request fails (`redirect: 'error'`). |
| A response that streams past the timeout | It is not cut off; the timeout covers headers only. |
| A response body that goes silent after the headers | Errors after `idleMs` (`TimeoutError`); the turn fails. |

## Security and invariants

- **Engine isolation.** `ai-sdk.ts` and `providers.ts` are the only importers of the AI SDK. No `eval` or
  `new Function` is used, and zod is set `jitless` before any use so its `Function('')` probe never runs (spec §12.2).
- **The API key.** It never appears in diagnostics, in error messages from the adapter, or in tool summaries sent to
  the model. Errors are redacted when the key appears in their message or stack.
- **Content stays out of `onDiagnostic`.** No prompts, task text, page content, tool results, model output or
  reasoning reach it.
- **Provider error bodies.** These can echo request content, so they never reach `events` or error messages. Only the
  numeric status leaves the adapter.
- **Destinations.** Each conversation can reach only its provider's origin. Requests omit cookies and refuse redirects.
- **Prompt text is guidance only.** Tab ownership, the fixed tool set, approvals and destinations are enforced in code
  (spec §13).

## Known limitations and ponytail ceilings

- **Fixed cuts** (2 screenshots, 6 observations; `ponytail:` in `ai-sdk.ts`), and a fixed 6 steps kept beside the
  model-written summary. Upgrade: provider-native compaction. `/compact`
  ([sidepanel-ui.md](sidepanel-ui.md) "Slash commands") runs the same summary on demand; `/new` is the way to shed
  context entirely.
- **Retry window.** It follows the SDK's backoff schedule (about 62 s), and a long `Retry-After` stretches it. During
  backoff the turn shows no activity; only `gateway.request` diagnostics with the status appear. Upgrade: a normalized
  "retrying" event the UI can show.
- **Checkpoints are written, never restored.** The history holds provider-shaped parts (reasoning, provider options), so
  restoring it into another model may need cleanup. Phase 2.
- **`tested: true` on curated models** means each is committed to the acceptance suite (spec §16). The browser-tool
  acceptance runs have not happened yet.
- **Error messages are in English.** The UI can map `status` to its own text.

## Phase 0 (real Chrome)

Every e2e journey runs this engine in the MV3 service worker, under the production CSP (P12), against a scripted
provider that replaces the worker's `fetch`. Still to verify against the real providers:

- The `redirect: 'error'` and `credentials: 'omit'` request options are accepted by the worker's real `fetch`.
- Each provider's real error status codes match the ones assumed here.
- Each curated model (A22), and live OpenRouter and OpenCode Go runs (A51).

## Tests

```sh
pnpm exec vitest run tests/unit/{ai-sdk-engine,gateway-fetch,models,instructions,attachments}.test.ts
```

- **`ai-sdk-engine.test.ts`.** Runs the real AI SDK and provider packages against a scripted `fetch`, with no network,
  one wire format per family: Gateway SSE, chat completions (OpenRouter and Go), and Anthropic messages (Go). Covers:
  - streaming text, a tool round trip, and usage summed across steps
  - single consumer and one turn at a time
  - failed vs `uncertain`/`needs_attention` outcomes: `isError`, plus the model receiving the full JSON as an error result
  - a throwing tool redacted
  - screenshots in a user message after the tool result, withheld from a text-only model, and only the latest two
    keeping their data while the user's attachment stays
  - steering delivered before the next step, a steer during the final response getting one more request (J7c), and
    `steer()` rejecting empty, oversized and late text
  - `cancel()`, the turn's signal, an already-aborted signal, and leaving the event loop early
  - a quota sent as 429 becoming 402; overflow compacting and succeeding; a second overflow rejecting with 413
  - giving up on persistent 5xx after about a minute, and cancelling during a 429 backoff
  - content-filter and `length` finishes
  - checkpoint idle only and without image data; `close()` cancelling and idempotent
  - through other providers: OpenRouter (title header, output cap, never the Gateway), Go chat completions (Bearer key,
    stable `x-opencode-session`, reasoning passed back), Go messages (tool round trip with the screenshot after the
    tool result), Go errors named and 403 kept, and a Go transport refusing every other origin
- **`gateway-fetch.test.ts`.** Covers:
  - 15 rejected destination shapes, with no network I/O and no secrets in reports
  - `Request` objects
  - the request options, and the extension's own URLs refused too
  - caller and `Request` signal propagation
  - an already-aborted signal
  - the header timeout, and a body that streams past it
  - a body that stalls mid-stream errors after the idle timeout (regression, A21), and one that keeps streaming is untouched
  - a reader that pauses between reads is never timed out (regression)
  - exact success-path accounting (no query or headers)
  - a throwing reporter
  - a provider transport reaching only its own origin
- **`models.test.ts` and `instructions.test.ts`.** Cover:
  - model-ID validation per provider, including negative cases
  - curated-entry copies and the provider catalog filters ([providers.md](providers.md#tests))
  - prompt-injection neutralization
  - worst-case size under 64 KiB, and under 72 KiB with a recording
  - surrogate-safe clipping
  - page-tool name filtering
  - the image and text-only variants, including `capture_page` offered only to image-capable models
  - the extraction guidance (rejected and allowed APIs, rewrite on `rejected`) and the leave-page guard and new-tab pauses (Phase 0 P8, P9)
  - **the leave-page guard line never tells the model to call `request_user_input`** (regression: the host already raised the card, so the user would be asked twice)
  - **a `follow_up` recovery block is "Earlier work in this session" without "interrupted"; `resume` and the default stay "Resumed task"** (regression: a follow-up after completion was told the task had been interrupted)
  - the finishing guidance asks for a bounded result (outcome first, at most four short lines) with the detail in evidence, and for brief narration between tool calls
- **`attachments.test.ts`.** Covers `promptInput`/`appendText`: no files leaves the text untouched, text files become `<attachment name type>` blocks with `</attachment>` defanged, the name attribute is escaped, per-file clipping and the total-limit omission note, images become blocks after the text, and a queued note is appended after the prompt text (string and block forms).
