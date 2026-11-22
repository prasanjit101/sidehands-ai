# Model providers: OpenRouter and OpenCode Console

Spec §7.2.1, §13, §13.1, and acceptance criterion A51. The AI Gateway route is unchanged ([engine.md](engine.md)).
This doc covers the other routes: what each sends, how the translation works, what was measured, and what still needs a
real key.

## Why a translation layer

libfx 0.0.13 speaks only the AI Gateway protocol. `AgentOptions` has no provider or base-URL option; fx's OpenRouter
support is a CLI feature (docs: https://fx.sh/docs/lib/api.md, …/configure-fx/custom-model-connections.md). It does let
the host supply `fetch`. The extension already supplies one (the destination-restricted transport), so for an
OpenRouter or OpenCode session that fetch answers fx's Gateway calls itself.

What fx sends was captured from the real WASM core in this repo:

| fx call | Shape |
| --- | --- |
| `POST https://ai-gateway.vercel.sh/v4/ai/language-model` | Headers `ai-language-model-id`, `ai-language-model-specification-version: 4`, `ai-language-model-streaming: true`, `authorization: Bearer <key>`, plus fx's own `http-referer`, `x-title`, `x-session-id`. Body: AI SDK LanguageModel **v4** call options: `prompt` (system/user/assistant/tool messages), `tools` (`{type:'function', name, description, inputSchema}`), `toolChoice`, `maxOutputTokens`. Reply: `text/event-stream` of `data: <stream part>`. |
| `GET https://ai-gateway.vercel.sh/coding-agent/v1/models` | fx reads the model's entry: `tags` (it forwards tool-result images only when both `vision` and `file-input` are present), `context_window`, and `max_tokens` (sent as `maxOutputTokens`). |

Other facts measured on the WASM core:

- fx accepts any model ID string, including our `openrouter:`/`opencode:`/`opencode-go:` prefixes.
- Tool-result images go to the model in a separate user message ("Attached image(s) from the tool result."), which
  suits chat completions: a `tool` message can carry only text.
- fx keeps `reasoning` parts in the history. Provider metadata from `reasoning-start`/`-delta`/`-end` comes back as the
  part's `providerOptions`, merged per provider key.
- A stream part of type `error`, or a stream that ends without a `finish` part, makes fx print "[Response interrupted.
  Restarting.]" and retry the request, three times. The turn then ends as `refused`.

## The pieces

| File | Role |
| --- | --- |
| `lib/agent/models.ts` | `PROVIDERS` (labels, key hints, origins), `CHAT_URLS`, `QWEN_MODELS`, `openRouterModels()`/`opencodeModels()` (the filters), `providerOf()`/`providerModelId()`, and `isValidModelId()` per provider |
| `lib/engine/openai-chat.ts` | Pure translation. `toChatRequest(call, model, dialect)` maps v4 call options to a chat completions body. `toStreamParts()` maps chat chunks to Gateway stream parts, with `sseEvents`/`partsToSse` for the SSE framing. |
| `lib/engine/route-fetch.ts` | `createRouteFetch(route, send)`: answers the catalog GET, translates the model POST, forwards a per-conversation session id where the provider wants one (`sessionHeader`), maps provider errors (`providerStatus`), and passes everything else to `send` |
| `lib/engine/gateway-fetch.ts` | The restricted transport, now with `origin`: exactly one provider origin per conversation |
| `lib/credentials/vault.ts` | `keyVault(provider)`: one independent key, ciphertext, and backoff per provider (`vault` is the Gateway's) |
| `lib/session/controller.ts` | `preflight` (supported model + key), `modelFetch` (transport per session), `loadOpenRouterModels`, per-provider credential commands and `credentials` in `PanelState` |
| `entrypoints/sidepanel/*` | Provider picker, per-provider key setup/unlock/settings, model list per provider |

### Request mapping (`toChatRequest`)

- `system` → `{role:'system', content}`. `user` text → a string; with images → content parts; image `file` parts
  (png, jpeg, gif, webp; base64 or an https/data URL) → `{type:'image_url', image_url:{url:'data:…'}}`. Any other file,
  an http/javascript URL, or an unknown role throws `UnsupportedRequest` → HTTP 400 to fx, and the provider is never
  called.
- `assistant` → `content` plus `tool_calls` (`arguments` as a JSON string). `content` is null only beside tool calls;
  a turn with only reasoning sends `''`, because a message with neither is invalid and would fail every later request.
- `tool` → one `{role:'tool', tool_call_id, content}` per result. `text`/`error-text` pass as is; `json`/`error-json` are
  stringified; `execution-denied` becomes a sentence. Images in a `content` result follow as a user message.
- `tools` → `{type:'function', function:{name, description, parameters}}`. `toolChoice` auto/none/required/tool maps
  directly. `maxOutputTokens` → `max_tokens`; temperature, topP, seed, penalties, and stop pass through.
- **Dialect** (`'openrouter' | 'opencode'`):
  - **OpenCode** gets `stream_options: {include_usage: true}`, which it needs for usage. Earlier reasoning goes back as
    `reasoning_content` on the assistant message: the field Console's chat completions models declare
    (`compatibility.reasoning_field` in its catalog).
  - **OpenRouter** gets no `stream_options` (deprecated there; usage always streams). Earlier reasoning goes back as
    `reasoning_details`, collected from the reasoning parts' `providerOptions.openrouter`, deduplicated, with `reasoning.text`
    entries of format `anthropic-claude-v1`/`google-gemini-v1` that lack a signature dropped (as OpenRouter's own AI SDK
    provider 3.1.0 does), plus `reasoning` text. Claude and Gemini need the signatures across tool calls.
- The key is fx's own `Authorization` header, forwarded. fx's other headers are not. OpenRouter also gets
  `X-OpenRouter-Title: Gentic Browser AI`. No `HTTP-Referer` is sent (there is no site to name).

### Response mapping (`toStreamParts`)

- `stream-start` first. `delta.content` → `text-start`/`-delta`/`-end`.
- `delta.reasoning_content` (OpenCode) or `delta.reasoning` → reasoning parts. With `delta.reasoning_details` (OpenRouter)
  the details' text and summary are the reasoning (no doubling with `reasoning`). The details are merged like OpenRouter's
  provider does (consecutive text or summary entries concatenated, the first signature and format kept) and attached
  to `reasoning-end` as `providerMetadata.openrouter.reasoning_details`, so fx stores them on the reasoning part.
- `delta.tool_calls` are assembled and emitted whole, in arrival order, as `tool-call` parts when the stream ends:
  - By `index`: id and name from the first fragment, arguments concatenated.
  - A different id at an index already in use starts a new call (some servers reuse index 0 for parallel calls).
  - Without an `index`, a fragment with a new id starts a call and any other fragment continues the last one.
  - A missing id becomes `call_<random>_<n>`, unique per response, so the history never repeats a `tool_call_id`.
  - Empty arguments become `{}`.
- `finish` is emitted at the end of the stream, after the trailing usage chunk: `stop`/`length`/`tool_calls`/
  `content_filter`/`error` → unified reasons. A response with tool calls whose finish reason says `stop` is reported as
  `tool-calls`. Usage maps `prompt_tokens`, `cached_tokens`, `cache_write_tokens`, `completion_tokens`, and
  `reasoning_tokens`.
- A stream with no finish reason gets no `finish` part: fx treats it as interrupted.
- SSE framing: lines may end in CRLF, LF, or CR; comment lines (`: OPENROUTER PROCESSING`) and malformed data are
  skipped. Reading stops at `data: [DONE]`, and the body is cancelled, even if the server keeps the connection open.
- When fx stops reading (cancel or abort), the provider request is aborted at once, through its own `AbortController`
  merged with fx's signal. A `return()` alone would wait behind a read pending on a silent provider, such as OpenRouter
  sending only comments during hidden reasoning.
- The translated stream reads nothing ahead of fx (`highWaterMark: 0`), so the provider's idle timer
  (`gateway-fetch.ts`) runs only while fx waits for a part. A pause by fx between reads is never cut off as stalled.
- A chunk carrying `error` (OpenRouter streams these with HTTP 200) ends the stream with an `error` part and no
  `finish`.

### Errors (`route-fetch.ts`)

- A non-2xx reply is answered with the same status and a clipped message (≤ 300 characters) in Gateway shape. fx and
  `lib/engine/fx.ts` read only the status. At most 16 KiB of the provider's error body is read. The request body and
  key are never echoed.
- An error event that arrives **first** in a 200 stream is answered as an HTTP error with its `code` (or 502), instead
  of a stream fx would retry three times.
- `providerStatus` corrections: `insufficient_quota`/`insufficient_credits`, or "quota … exhausted", → **402** (some
  providers send 429 for an exhausted balance; retrying cannot help, so it reads as out of credits). Over-long prompt
  messages ("maximum context length", "Range of input length", …) with 400 → **413**, which lets fx compact and retry.
- Messages name the provider:
  - `lib/engine/fx.ts` takes `providerLabel` ("OpenRouter reports insufficient credits (HTTP 402).").
  - The controller's `failureFor(e, provider)` keeps the Gateway's original wording. For the others it says "OpenRouter
    rejected your key." (401), "… refused this request: the model may not be in your plan, or the content was flagged."
    (403: an OpenCode model your plan lacks, OpenRouter moderation), and "Your <provider> account is out of credits or
    quota." (402).

### The model catalog fx reads

`GET …/coding-agent/v1/models` is answered locally with one entry: the session's model ID, `tags: ['tool-use',
'vision', 'file-input']` (every offered model is multimodal, so fx forwards `capture_page` screenshots), and
`context_window`/`max_tokens` when known:

- **OpenRouter:** `context_length` from its list, and `top_provider.max_completion_tokens` capped at 16,384. OpenRouter
  reserves credit for `max_tokens`, so a model's full maximum (often 64k–128k) would give a small balance a 402.

## Which models

- **OpenRouter:** `GET https://openrouter.ai/api/v1/models?supported_parameters=tools&input_modalities=image`. The
  request needs no key: OpenRouter is the only destination, and the key isn't sent. The client filter keeps only
  entries with `input_modalities` ⊇ {text, image}, `output_modalities` ∋ text, and `supported_parameters` ∋ tools, and
  drops malformed entries. The list is loaded when the user picks OpenRouter, kept for the worker's lifetime, and
  reloaded on demand (preflight reloads it if a worker restart emptied it). A start with an OpenRouter model not in the
  list is refused. If the list can't be loaded, the refusal says so ("Couldn't load OpenRouter's model list…") instead
  of blaming the model.
- **OpenCode Console:** `GET https://opencode.ai/inference/v1/models`, which needs no key. The filter keeps entries whose
  `modalities.input` include text and an `image/*` type, whose `modalities.output` include text, whose
  `capabilities.tools.supported` is true, and that list `chat-completions` under `api`. Two exclusions are deliberate:
  - Entries whose native API is `responses`, `messages`, or `generate-content` are dropped. Console documents
    translating between its API families, but its inference page also says each model is served by one family; until a
    live check settles that, this extension sends only what a model speaks natively.
  - Free-tier entries (`cost.text.output.price === 0`) are dropped: Console answers other clients with 403 for them,
    Go included.
  The catalog is fetched once per worker and shared by both plans; `limit.context` and `limit.output` become the
  catalog's `context_window`/`max_tokens`, with output capped at 32,768 (a browser step needs far less).
- **OpenCode Go** offers a shortlist instead of that whole filtered catalog: `OPENCODE_GO_MODELS` in
  `lib/agent/models.ts` keeps DeepSeek V4.1 Flash, Kimi K3, Kimi K3.1 Pro, MiMo-V2.6-Pro, and Step 5 Preview, the most
  capable Go models that take images, call tools, and speak chat completions natively. Console's entry still supplies
  each label and limits, and a Go model outside the shortlist is refused by the same preflight. Since the shortlist is
  ours, its entries are `tested: true`, so the picker lists them without the untested label.
- A start with a model of either provider that is not in its list is refused; if the list could not be loaded, the
  refusal says so ("Couldn’t load …'s model list…") instead of blaming the model.
- OpenRouter and OpenCode pay-as-you-go models are marked untested in the picker: no real-API acceptance run yet (A22,
  A51). The curated Go shortlist carries no such label. Custom IDs stay Gateway-only.

## Keys and network (spec §13, §13.1)

- One key per provider (`keyVault(provider)`), each session-only by default or passkey-encrypted, with its own
  unlock backoff. The Gateway keeps its original storage names (`gatewayKey`, `gatewayKeyEncrypted`,
  `gatewayKeyUnlockFailures`), so existing users keep their key. The others are `openrouterKey…`, `opencodeKey…`, and
  `opencode-goKey…`.
- Each conversation's transport allows exactly one origin: the session provider's. An OpenRouter conversation cannot
  reach the Gateway or OpenCode, and the reverse holds too. fx's Gateway URLs are answered by the route layer before the
  transport. Redirects are refused and cookies omitted, as before.
- Manifest: `host_permissions` and `connect-src` now list `https://openrouter.ai` and `https://opencode.ai` beside the
  Gateway.
- OpenCode's two plans are separate providers (`opencode`, `opencode-go`) because one key is billed differently at each
  base URL: credits at `/inference`, plan usage at `/inference/go`. They share one origin and one catalog, so the
  transport's origin allowlist cannot tell them apart — which is fine, since both take the same Console key.
- **CORS:** OpenRouter allows `*`. Whatever a provider sends, the service worker's fetch to a host-permitted origin is
  not subject to CORS, so it works from the worker; it would not from a web page.

## OpenCode Console and Go

Two providers, one vendor and one key format (`oc_sk_…` from the Console's **Account → Personal API keys**):

| Provider | Chat URL | Billed |
| --- | --- | --- |
| `opencode:` | `https://opencode.ai/inference/openai/v1/chat/completions` | Workspace credits, per request |
| `opencode-go:` | `https://opencode.ai/inference/go/openai/v1/chat/completions` | The Go/Go Plus/Go Teams monthly allowance |

- Both use the `opencode` dialect (plain chat completions, `stream_options.include_usage`, reasoning back as
  `reasoning_content`).
- Every request carries `x-opencode-session`, taken from fx's own `x-session-id`, so one conversation keeps one id across
  its requests. Console routes by it and reuses its prompt cache; Go requires it.
- There is no Go-specific catalog, so both plans filter the same list; Go then keeps only the shortlist above. A model
  the plan does not include comes back 403, which the controller already reports as "the model may not be in your plan".
- Console reports what each request cost beside the usual usage (`usage.cost`), which the translation ignores: the
  sidebar's own accounting is model requests, not dollars.
- Go is meant for coding-agent traffic and its docs say traffic is monitored for abuse; the key setup says so.
- Nothing here is verified against the live API: tool-call streaming, images, and reasoning frames are taken from
  Console's documentation and catalog.

## Tests

| Test | What it proves |
| --- | --- |
| `openai-chat.test.ts` (22) | Request mapping on the real captured fx body: tools, results, images, choices, refusals, reasoning-only turns. Stream assembly: fragmented parallel tool calls, deltas without an index, a reused index, unique fallback ids, usage after finish, reasoning in both dialects, the `reasoning_details` merge and passback, errors, truncation. SSE framing: CR line ends, `[DONE]` with the connection left open. |
| `route-fetch.test.ts` (10) | The catalog answer; the exact request the provider gets (key forwarded, fx's headers not); error status, clipping, and the 16 KiB read limit; first-event errors; cancelling while the provider is silent aborts the request; a pause by fx between reads never times out (regression); refusals that never reach the provider; quota and context status mapping |
| `fx-engine.test.ts` › "through a provider route" (2) | The real WASM core runs a tool turn on a fake OpenRouter: the screenshot arrives as `image_url`, and nothing but OpenRouter is contacted. An OpenCode quota error surfaces as 402 named for OpenCode, without the key. |
| `gateway-fetch.test.ts` | An OpenRouter or OpenCode transport reaches only its own origin: not the Gateway, not the other provider, not lookalikes |
| `vault.test.ts` | Keys per provider are independent across restarts, Forget, and backoff; the Gateway's storage names are unchanged |
| `models.test.ts` | Provider ID validation (header and env injection refused), the OpenRouter filter |
| `controller-attention.test.ts` › "model providers" | A text-only OpenRouter model is refused; a failed list load is reported as such; the list comes from openrouter.ai only; a session's model request goes to its provider with that provider's own key (each provider's fake key differs) |
| `sidepanel-ui.test.ts` | A remembered OpenRouter model no longer offered is never sent (the shown, offered model is); a session's provider is its model's, with the picker locked |
| `models.test.ts` › `opencodeModels` | The catalog filter keeps chat-completions natives that take images and tools, drops text-only, tool-less, translated-family, free-tier, and malformed entries, caps the output, and prefixes each plan's IDs |
| `openai-chat.test.ts` › dialects | The OpenCode dialect asks for usage and sends reasoning back as `reasoning_content` |
| `route-fetch.test.ts` › session header | fx's `x-session-id` becomes `x-opencode-session`, and only for routes that ask for it |
| `controller-attention.test.ts` › model providers | An unlisted or text-only OpenCode model is refused; the catalog comes from opencode.ai only; a Console request carries the Console key and the session id; Go uses the Go endpoint with the Go key; a failed catalog load is reported as such |
| J27, J29, J29b (e2e) | The real extension with the scripted stub speaking OpenAI chunks. OpenRouter: only the supported model is offered, A's form is filled, the screenshot reaches the model as an image, and every request goes to OpenRouter with a key. OpenCode: only the chat-completions model is offered, the screenshot arrives as an image, every request carries one `x-opencode-session`, and Go uses the Go endpoint. |

## Not verified (needs real keys)

- **The live APIs.** Tool calls, reasoning frames, and mid-stream errors were taken from the docs and OpenRouter's own
  provider source. Nothing has been checked against a live response.
- **OpenCode's catalog shape.** `opencodeModels()` reads `modalities`, `capabilities.tools`, `limit`, `api`, and
  `cost` from `https://opencode.ai/inference/v1/models` as observed on 2026-11-08: 81 entries, 26 declaring chat
  completions, 9 of those paid and image- and tool-capable. A schema change would empty the list rather than break a run:
  the picker would say the list is unavailable.
- **Console's translated families.** Claude, GPT, Gemini, Grok, and Qwen3.8 Flash are reachable from both plans but are
  not offered, because they do not speak chat completions natively (see "Which models").
  `x-opencode-session` for pay-as-you-go is optional in the docs and required for Go; it is always sent.
- **Image limits.** Screenshot size: OpenRouter documents none, and Console's catalog says only which `image/*` types a
  model takes.
- **Rate-limit timing.** OpenRouter's `Retry-After`: the transport ignores it, as for the Gateway.

A quick live check, with keys exported in your shell, is in [README.md](../../README.md#model-providers).
