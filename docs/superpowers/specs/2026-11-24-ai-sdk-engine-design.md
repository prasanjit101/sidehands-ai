# AI SDK engine and OpenCode Go — design

Date: 2026-11-24. Status: approved 2026-11-24.

## Intent

Gentic Browser AI is going to be published as a public, production, open-source Chrome/Edge extension. Its agent
engine, libfx (`lib/engine/fx.ts`), is a 0.0.x experimental package. It speaks only the AI Gateway protocol, so every
other provider goes through about 580 lines of hand-written translation (`openai-chat.ts`, `route-fetch.ts`). The
adapter also depends on fx internals (`acp.receive` event shapes) to tell fx-written error text apart from model output.

Replace fx with the Vercel AI SDK (`ai` v7) behind the existing `AgentEngine` interface (`lib/engine/types.ts`;
spec §6.3 already names it as the alternative). Through the SDK's provider packages, OpenCode Go offers every model
in its catalog that keeps no data and doesn't train on inputs, on whichever API family it speaks. On the 2026-11-24
catalog that is 20 models (15 on chat completions, 5 on Anthropic messages), up from the 5 offered today.

## Goals

- One engine, built on the AI SDK. fx, libfx, the packaged WASM, the JSPI check and the translation layer are deleted.
- Providers: **Vercel AI Gateway, OpenRouter, OpenCode Go**. OpenCode Console (pay-as-you-go) is removed.
- OpenCode Go offers every catalog model that streams text, calls tools, has zero data retention (`go.zdr: true`) and
  doesn't train on inputs (`go.training: false`). Each model uses the AI SDK package that matches its API family.
- Behavior the user can see stays the same: streaming activity, tools, images, steering, Stop, error messages that
  name the provider and the cause, request and time budgets, and the security rules (spec §13).

## Non-goals

- Direct Anthropic, OpenAI or Google keys, or local endpoints (Ollama, LM Studio). The new engine makes each one a
  small later addition.
- Restoring checkpoints, and switching models mid-session. Both remain Phase 2. JSON history makes them easier later.
- LLM-written summaries for compaction.
- UI redesign. The provider picker only loses the Console entry.
- Applying the retention and training rule to the Gateway or OpenRouter *(my call)*. The user decided it for Go's
  catalog. The Gateway's curated list and OpenRouter's list keep their current filters.

## Anti-goals (failure even if it "works")

- A key reaches any origin other than its own provider's.
- An extension page needs `unsafe-eval`, or a Node built-in ends up in the service worker bundle.
- Behavior depends on `experimental_` AI SDK APIs, which carry no semver guarantee.
- Prompts, page content, tool results or model output appear in diagnostics.
- fx and the AI SDK ship side by side.

## Constraints

- Spec §6.1 and §6.3: the service worker owns the loop. Nothing outside `lib/engine/` imports `ai` or `@ai-sdk/*`.
- MV3 service worker. CSP is `script-src 'self'`. Minimum Chrome/Edge version 142.
- One running task at a time. Each task belongs to exactly one tab (CLAUDE.md invariants).
- CLAUDE.md testing rules: test observable behavior at boundaries, add negative and security tests, and write a failing
  regression test before each fix.
- The user runs real-browser and live-key checks by hand (memory). Automated tests use scripted providers.
- The working tree already has uncommitted sidepanel and AGENTS.md changes that are not part of this work. Leave them
  alone, and commit only this work's files.

## Approaches

| | Approach | Trade-off | Verdict |
| --- | --- | --- | --- |
| **A** | Replace fx in one change. The first step proves the SDK runs in the worker. | One larger change. Every e2e journey must pass on the new engine. One engine afterwards. | **Chosen by the user.** There are no published users to protect. |
| B | Run both engines behind a switch, migrate provider by provider, then delete fx. | A fallback during testing, at the cost of two engines and two tested paths for a while. | Rejected: that only pays off with live users. |
| C | Keep fx and use libfx 0.0.16's built-in custom providers (chat completions only). | Deletes the translation layer, but can't reach Go's Anthropic-messages models (the Qwen models and MiniMax M3) and keeps the 0.0.x dependency. | Dropped: it works against the reason for the change. |

## Decisions made by the user

1. Approach A: replace fx in one change.
2. Providers: Gateway, OpenRouter, OpenCode Go. Remove OpenCode Console.
3. Go is opened to every model family through its catalog.
4. Go models that train on inputs (`go.training: true`) are excluded.
5. Go models without zero data retention (`go.zdr` not true) are excluded. This removes Go's Claude, GPT, Gemini and
   Grok models. What remains, on today's catalog, speaks chat completions or Anthropic messages.

## Design

Points marked *(my call)* were decided during design. The user can override them.

### 0. Prove it first (gate)

Before anything is deleted, add `ai` and the AI SDK engine, build the extension, and run one existing Gateway e2e
journey in real Chrome. Expected results:

- The service worker bundle loads, with no Node built-ins. `@ai-sdk/gateway` imports `@vercel/oidc`, which has a
  browser build; make sure the bundler picks it.
- No CSP violation. The `ai`/`@ai-sdk/*` dist has no `eval` or `new Function`. zod v4 probes `new Function` once;
  configure zod as jitless if the probe causes a violation.
- Streaming, a tool call, and Stop all work.

If this fails, stop and report before removing fx.

### 1. Engine: `lib/engine/ai-sdk.ts` (replaces `fx.ts`)

`aiSdkEngine: AgentEngine` with `id: 'ai-sdk'` and `capabilities: {checkpoint: true, steer: true, imageToolResults: true}`.

**Loop *(my call)*.** The host owns the loop. It calls `streamText` once per step. A step is one model call plus
execution of the tools it asked for, since tools are given with `execute`. Per turn:

1. Before each step:
   - Move any queued steering messages into the history as user messages. Emit `steering_applied` for each once the
     provider accepts that step's request (changed in review), so it means delivered, not just queued.
   - Apply compaction (§4).
2. Run `streamText({model, instructions, messages: history, tools, abortSignal, maxRetries, maxOutputTokens})`. Map
   stream parts to `EngineEvent`:
   - `text-delta` → `text`
   - `tool-call` → `tool_start`
   - `tool-result` / `tool-error` → `tool_end`, with `isError` set by the outcome rule below
   - Reasoning is dropped.
3. Append the step's response messages to the history.
4. Continue while the step returned tool results. v7 runs tools when a call finishes with `stop` or `tool-calls`, so
   the finish reason alone is not enough. When the step returned none, continue only if a steering message is
   waiting: this matches fx's J7c behavior, where a steer that arrives during the last response gets one more
   request. Otherwise the turn ends.

Each step also sets:

- `toolCallConcurrency: 1`. Browser actions are stateful and tab-scoped, so no two may run at once (fx ran them one at
  a time too).
- No stream retries (changed in review): the SDK re-streams already-shown text with no retry marker, so a stream that
  fails partway fails the step and the user Resumes.

Why a host-owned loop instead of `stopWhen`/`prepareStep` plus `experimental_createSteering`: the host already owns
history, steering, compaction and the request budget. A per-step loop makes each of these a few plain lines, and it
uses no `experimental_` API.

**Contract kept from `engine.md`:**

- Single-consumer `events`: a second iteration throws, and breaking out of the loop cancels the turn.
- One turn at a time.
- `result` resolves `{stopReason:'cancelled'}` on cancel or abort, and rejects with a redacted error on failure.
- `steer()` rejects when the text is empty, longer than 64 KiB, or the turn has already settled.
- `close()` is idempotent.
- Normalized stop reasons: `end_turn`, `max_output_tokens`, `cancelled`. A content-filter finish rejects with a
  user-presentable error.
- Usage is summed across steps:
  - `inputTokenDetails.cacheReadTokens` → `cacheReadTokens`
  - `cacheWriteTokens` → `cacheWriteTokens`
  - `outputTokenDetails.reasoningTokens` → `reasoningTokens`

**Tool outcomes.** A tool's `execute` returns the `ToolOutcome`. A throw becomes `{status:'error'}` with the key
redacted, and an abort becomes `{status:'cancelled'}`, as today. `toModelOutput` maps the outcome:

- `success`, `uncertain`, `needs_attention`: `{type:'text', value: json}`.
- Any other status: `{type:'error-text', value: json}`, and `tool_end.isError: true`.

`uncertain` and `needs_attention` are never flagged as errors (spec §9.2).

**Tool images *(my call)*.** For every provider, a tool result is text only. Its images go in a host-written user
message placed right after that step's tool results, saying "Attached image(s) from the tool result." This is the
shape fx used for every provider and that `openai-chat.ts` reproduces, so it is the shape proven today. Plain chat
completions only allow text in tool messages. `@ai-sdk/openai-compatible` would otherwise stringify the base64 into
the tool message, so the model couldn't see it and the context would fill up. Using one shape for every family keeps
a single code path.

These host-written image messages are marked as such, and compaction may remove their images (§4). Images never go
to a model without image input, so `CreateConversationConfig` gains `imageInput: boolean`.

**Errors.**

- `APICallError` → `GatewayHttpError {name, status}`. Its message is user-presentable and names the provider
  (`providerLabel`). The response body and the key never appear in it.
- `RetryError` is unwrapped to its last error.
- Provider quirks move here from `route-fetch.ts`'s `providerStatus`:
  - An exhausted quota or credit balance, even when sent as 429, becomes **402**.
  - An over-long prompt with a 400 becomes **413**, which triggers compaction (§4).
  - A Go `EntitlementError` (403) keeps 403. The controller already says "the model may not be in your plan".
- Every other rejection goes through `redactError`.

**Retries.** Set `maxRetries` so that persistent 429/5xx responses give up after about 60 s, as spec §11.3 and
`GATEWAY_RETRY_WINDOW_MS` require. The SDK honors `retry-after` and `retry-after-ms`, which the dist confirms. The
builder checks the SDK's backoff schedule and picks N. Cancelling during backoff resolves the turn as `cancelled`.

**Diagnostics.** Content-free only: step start and end, status, provider, elapsed ms, numeric usage, and the error name.
Prompts, tool I/O, model output and reasoning never appear.

**Checkpoint.** `checkpoint()` returns the history as UTF-8 JSON with image data removed, and works only while idle.
Nothing restores it yet. The store and controller paths stay as they are.

### 2. Providers: `lib/engine/providers.ts`

`languageModel(route, apiKey, fetch)` builds the AI SDK model. Every provider gets
`fetch = createGatewayFetch({origin})`. That transport is unchanged: one origin per conversation, no redirects, no
cookies, header and idle timeouts, and request accounting for the budget.

| Provider | Package and setup |
| --- | --- |
| Gateway | `createGateway({apiKey, fetch})`, using the model ID as is. |
| OpenRouter | `createOpenRouter({apiKey, fetch, headers:{'X-OpenRouter-Title':'Gentic Browser AI'}})`. `maxOutputTokens` is capped at 16,384, because OpenRouter reserves credit for it. |
| OpenCode Go, `chat-completions` | `createOpenAICompatible({name:'opencode-go', baseURL:'https://opencode.ai/inference/go/openai/v1', includeUsage:true, …})` |
| OpenCode Go, `messages` | `createAnthropic({baseURL:'https://opencode.ai/inference/go/anthropic/v1', …})` |

Go's `responses` and `generate-content` families aren't needed: no model on them passes the retention rule today
(decision 5). Adding one later means one more table row and one more package (`@ai-sdk/openai` or `@ai-sdk/google`).
Until then, the filter drops those models.

Go settings that apply to every family:

- Every request carries `x-opencode-session: ses_<random>`, stable for the whole conversation. Go requires it.
- `maxOutputTokens` is capped at 32,768.
- The four base URLs are constants *(my call)*. The catalog's `base_url` is network input, so it is ignored.

Facts the builder must verify with tests, adding the smallest fix if a check fails:

- **Auth.** Go documents `Authorization: Bearer`, but `@ai-sdk/anthropic` sends `x-api-key` by default. Confirm what
  Go's messages endpoint accepts, and use the package's bearer option or headers if it needs Bearer.
- **Reasoning passback.** Go's chat-completions models declare `reasoning_field: reasoning_content`. The reviewer
  checked `@ai-sdk/openai-compatible@3.0.94`, and it already sends `reasoning_content` back. A test pins this.
- **OpenRouter reasoning signatures.** OpenRouter reasoning details (Claude and Gemini signatures) must come back
  across tool calls. The official provider handles this; a test confirms it.

### 3. Models and providers (`lib/agent/models.ts`, `lib/shared/types.ts`)

**Provider IDs and catalogs.**

- `ProviderId` becomes `'gateway' | 'openrouter' | 'opencode-go'`. The following are removed: the Console
  `PROVIDERS` entry, `CHAT_URLS`, `OPENCODE_MODELS_URL`, `isOpencode`, `OPENCODE_GO_MODELS`, and the `opencode:` ID
  form.
- The Go catalog is `https://opencode.ai/inference/go/v1/models`. It is public, needs no key, and is fetched once per
  worker.

**`opencodeGoModels(catalog)`** keeps an entry when all of these hold:

- Its ID is valid.
- Its output includes `text`.
- `capabilities.tools.supported` is true.
- It is paid. Free models get a 403 outside OpenCode.
- `go.training` is `false` and `go.zdr` is `true` (decisions 4 and 5). Treat a missing or non-boolean field as failing.
- It has a supported family. Take `recommended_api` when that is `chat-completions` or `messages`; otherwise take the
  first of those two present.

This drops the decision models (`systemone`), embeddings, and every model that is non-ZDR or trains on inputs. For
each kept entry:

- `image` is true when the input lists any `image/*` type.
- Text-only models are kept and labeled "(text only)", like the Gateway's GLM *(my call)*. Attachments for them are
  already refused, and their instructions already have a text-only variant.
- `ModelOption` gains `api?: GoFamily`.
- `contextWindow` and `maxOutput` come from `limit`, with the output capped as in §2.

**Tested label *(my call)*.** Every Go entry is `tested: false`, so it shows the untested label until the user's live
acceptance run. After that run, the models that passed are promoted. The old five-model shortlist goes away.

**Gateway suggestions.** These come from a plain `GET https://ai-gateway.vercel.sh/v1/models`, which is public.
`listModels` and `checkSupport` are removed from `AgentEngine`, and the JSPI environment error goes with them.
`envError` stays for other startup failures.

**Console leftovers *(my call)*.** On worker start, stored `opencodeKey*` vault entries are deleted, so a stale secret
doesn't linger. A session whose model is `opencode:` is refused by preflight like any model that isn't offered.

### 4. Compaction *(my call)*

Screenshots and page snapshots make up most of the context.

- **Always:** only the latest 2 host-written image messages (§1, "Tool images") keep their image data. Older images are
  replaced with a short text note. The user's own attachments are never removed.
- **On 413**, whether the provider sent it or the quirk mapping produced it: replace tool-result text older than the
  last 6 steps with `[older observation omitted]`, then retry once. If the retry fails too, the turn fails with the 413
  message.
- The task, the instructions and every user message are never dropped.

Mark this with a `ponytail:` comment. The upgrade path is an LLM summary, or provider-native compaction.

### 5. Controller (`lib/session/controller.ts`)

- `engine = aiSdkEngine`.
- `modelFetch` loses the `createRouteFetch` branch.
- **Steering delivery *(my call)*.** The POST-based heuristic (`run.steered.length = 0` on each non-GET) is removed.
  On `steering_applied`, the delivered text is removed from `run.steered` instead. Steers that were never delivered
  still become a follow-up when the turn settles, as today.
- `createConversation` passes `imageInput`. For Go it also passes the route, meaning the model's `api` family.
- The Console branches in `listModels`, `loadOpencodeModels` and `preflight` become Go-only.

### 6. Packaging (`wxt.config.ts`, `package.json`)

- Remove the `fx-core.wasm` public-asset hook and `libfx`.
- Remove `'wasm-unsafe-eval'` from the CSP, provided nothing else needs it. The builder checks.
- `host_permissions` and `connect-src` stay as they are: Gateway, openrouter.ai and opencode.ai.
- Add, with exact pins as the repo does today:
  - `ai@7.0.180`
  - `@ai-sdk/gateway@4.0.153`, installed by `ai` itself (`createGateway` is imported from `ai`), so not a direct dependency
  - `@ai-sdk/openai-compatible@3.0.94`
  - `@ai-sdk/anthropic@4.0.107`
  - `@openrouter/ai-sdk-provider@3.1.0`
  - `zod@4.x`, the peer dependency (pin the current 4.x)

### 7. Removed

- `lib/engine/fx.ts`, `lib/engine/openai-chat.ts`, `lib/engine/route-fetch.ts`
- Their tests: `fx-engine`, `openai-chat`, `route-fetch`
- `libfx`
- OpenCode Console in the UI: the picker entry and the key setup in `Credentials.tsx` and `App.tsx`

### 8. Spec and docs

All updated in the same change:

- `spec.md`: §1 table, §6.3 (the v1 engine is the AI SDK), §7 rewritten as "AI SDK integration", §7.2.1 as
  "OpenRouter and OpenCode Go", §12.2 CSP, §12.4 build, and any fx mentions in §16 and §18.
- `docs/implementation/engine.md` and `providers.md`, rewritten.
- The README's provider section.
- The CLAUDE.md "Stack" line.

## Testing

**Automated.** These use scripted providers and no network, following the CLAUDE.md rules.

- **Engine.** Run through the real provider packages against a scripted `fetch`, one wire format per family: Gateway
  SSE, chat completions (OpenRouter and Go), and Anthropic messages (Go). Cover:
  - Streaming text.
  - The tool round trip with a screenshot result, whose images reach the model in the following user message.
  - A failed outcome giving `isError` with the full JSON sent to the model.
  - `uncertain` not flagged.
  - Cancel and abort, including during backoff.
  - Steering delivered mid-turn, and again after the final response (J7c).
  - HTTP 401, 402, 403 and 413, and 429/5xx giving up at about 60 s.
  - The quota quirk mapped to 402.
  - Overflow, then compaction, then a successful retry.
  - Key redaction.
  - Content-free diagnostics.
  - A stable `x-opencode-session` per conversation.
  - Reasoning passback on a Go chat-completions tool turn.
- **Models.** `opencodeGoModels`:
  - Keeps chat-completions and messages models, text-only ones included.
  - Drops free, decision, embedding, tool-less, training, non-ZDR and unsupported-family entries, including entries
    whose `go` field is missing.
  - Caps the output.
  - Rejects malformed entries.

  Console IDs are refused.
- **Security and negative cases.**
  - A Go key never reaches the Gateway or OpenRouter, and the reverse holds too.
  - The catalog's `base_url` is ignored.
  - Stale Console vault entries are deleted.
  - No key appears in errors or diagnostics.
- **Existing suites.** The controller tests and e2e journeys keep their behavior. Update the stubs: the Gateway path
  and protocol version if `@ai-sdk/gateway` differs, and the Go catalog shape. Add one e2e journey for a Go
  Anthropic-messages model, such as `qwen3.8-flash`.

**By hand (the user).** Real keys for each provider, and on Go one chat-completions model and one messages model. Run
in Chrome and in Edge.

## Left to the builder

- Exact v7 `streamText` options and stream-part field names (check the installed types).
- The file split inside `lib/engine/`.
- The retry count N.
- The compaction constants, if 2 and 6 prove wrong.
- Diagnostic event names.
- The order of the plan's tasks, after the gate in §0.

## Risks

- **`@vercel/oidc` Node built-ins in the worker bundle.** It has a browser export. The gate in §0 catches this.
- **Go auth headers** for the messages family are unverified (§2).
- **Tool images in a following user message** have been proven with fx and the scripted stubs, but not yet against
  Go's live messages family. The user's live run covers this.
- **The retention rule can shrink the list.** If Go changes `zdr` flags, models disappear from the picker. A session on
  one of them is refused at start, like any model that isn't offered.
- **Go's terms target coding agents and say traffic is monitored for abuse.** The existing key-setup notice stays.
  A service worker can't set `User-Agent`, which Go's docs ask clients to customize.
- **The AI SDK v7 release cadence is high** (7.0.180). Pin exact versions, and upgrade deliberately.
