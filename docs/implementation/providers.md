# Model providers: OpenRouter and the Qwen Cloud Token Plan

Spec §7.2.1, §13, §13.1, and acceptance criterion A51. The AI Gateway route is unchanged ([engine.md](engine.md)).
This doc covers the two other routes: what each sends, how the translation works, what was measured, and what still
needs a real key.

## Why a translation layer

libfx 0.0.13 speaks only the AI Gateway protocol. `AgentOptions` has no provider or base-URL option; fx's OpenRouter
support is a CLI feature (docs: https://fx.sh/docs/lib/api.md, …/configure-fx/custom-model-connections.md). It does let
the host supply `fetch`. The extension already supplies one (the destination-restricted transport), so for an
OpenRouter or Qwen session that fetch answers fx's Gateway calls itself.

What fx sends was captured from the real WASM core in this repo:

| fx call | Shape |
| --- | --- |
| `POST https://ai-gateway.vercel.sh/v4/ai/language-model` | Headers `ai-language-model-id`, `ai-language-model-specification-version: 4`, `ai-language-model-streaming: true`, `authorization: Bearer <key>`, plus fx's own `http-referer`, `x-title`, `x-session-id`. Body: AI SDK LanguageModel **v4** call options: `prompt` (system/user/assistant/tool messages), `tools` (`{type:'function', name, description, inputSchema}`), `toolChoice`, `maxOutputTokens`. Reply: `text/event-stream` of `data: <stream part>`. |
| `GET https://ai-gateway.vercel.sh/coding-agent/v1/models` | fx reads the model's entry: `tags` (it forwards tool-result images only when both `vision` and `file-input` are present), `context_window`, and `max_tokens` (sent as `maxOutputTokens`). |

Other facts measured on the WASM core:

- fx accepts any model ID string, including our `openrouter:`/`qwen:` prefixes.
- Tool-result images go to the model in a separate user message ("Attached image(s) from the tool result."), which
  suits chat completions: a `tool` message can carry only text.
- fx keeps `reasoning` parts in the history. Provider metadata from `reasoning-start`/`-delta`/`-end` comes back as the
  part's `providerOptions`, merged per provider key.
- A stream part of type `error`, or a stream that ends without a `finish` part, makes fx print "[Response interrupted.
  Restarting.]" and retry the request, three times. The turn then ends as `refused`.

## The pieces

| File | Role |
| --- | --- |
| `lib/agent/models.ts` | `PROVIDERS` (labels, key hints, origins), `CHAT_URLS`, `QWEN_MODELS`, `openRouterModels()` (the filter), `providerOf()`/`providerModelId()`, and `isValidModelId()` per provider |
| `lib/engine/openai-chat.ts` | Pure translation. `toChatRequest(call, model, dialect)` maps v4 call options to a chat completions body. `toStreamParts()` maps chat chunks to Gateway stream parts, with `sseEvents`/`partsToSse` for the SSE framing. |
| `lib/engine/route-fetch.ts` | `createRouteFetch(route, send)`: answers the catalog GET, translates the model POST, maps provider errors (`providerStatus`), and passes everything else to `send` |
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
- **Dialect** (`'openrouter' | 'qwen'`):
  - **Qwen** gets `stream_options: {include_usage: true}`, which it needs for usage. Earlier reasoning goes back as
    `reasoning_content` on the assistant message: Qwen 3.8's `preserve_thinking` default expects it.
  - **OpenRouter** gets no `stream_options` (deprecated there; usage always streams). Earlier reasoning goes back as
    `reasoning_details`, collected from the reasoning parts' `providerOptions.openrouter`, deduplicated, with `reasoning.text`
    entries of format `anthropic-claude-v1`/`google-gemini-v1` that lack a signature dropped (as OpenRouter's own AI SDK
    provider 3.1.0 does), plus `reasoning` text. Claude and Gemini need the signatures across tool calls.
- The key is fx's own `Authorization` header, forwarded. fx's other headers are not. OpenRouter also gets
  `X-OpenRouter-Title: Gentic Browser AI`. No `HTTP-Referer` is sent (there is no site to name).

### Response mapping (`toStreamParts`)

- `stream-start` first. `delta.content` → `text-start`/`-delta`/`-end`.
- `delta.reasoning_content` (Qwen) or `delta.reasoning` → reasoning parts. With `delta.reasoning_details` (OpenRouter)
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
- `providerStatus` corrections: `insufficient_quota`/`insufficient_credits`, or "quota … exhausted", → **402**. Qwen
  sends 429 for an exhausted Token Plan; retrying cannot help, so it reads as out of credits. Over-long prompt messages
  ("maximum context length", "Range of input length", …) with 400 → **413**, which lets fx compact and retry.
- Messages name the provider:
  - `lib/engine/fx.ts` takes `providerLabel` ("OpenRouter reports insufficient credits (HTTP 402).").
  - The controller's `failureFor(e, provider)` keeps the Gateway's original wording. For the others it says "OpenRouter
    rejected your key." (401), "… refused this request: the model may not be in your plan, or the content was flagged."
    (403: Qwen's Team-only models, OpenRouter moderation), and "Your Qwen Cloud Token Plan account is out of credits or
    quota." (402).

### The model catalog fx reads

`GET …/coding-agent/v1/models` is answered locally with one entry: the session's model ID, `tags: ['tool-use',
'vision', 'file-input']` (every offered model is multimodal, so fx forwards `capture_page` screenshots), and
`context_window`/`max_tokens` when known:

- **OpenRouter:** `context_length` from its list, and `top_provider.max_completion_tokens` capped at 16,384. OpenRouter
  reserves credit for `max_tokens`, so a model's full maximum (often 64k–128k) would give a small balance a 402.
- **Qwen:** 1,000,000 and 32,768. 32,768 is the documented `max_tokens` cap while thinking is on, which these models
  default to.

## Which models

- **OpenRouter:** `GET https://openrouter.ai/api/v1/models?supported_parameters=tools&input_modalities=image`. The
  request needs no key: OpenRouter is the only destination, and the key isn't sent. The client filter keeps only
  entries with `input_modalities` ⊇ {text, image}, `output_modalities` ∋ text, and `supported_parameters` ∋ tools, and
  drops malformed entries. The list is loaded when the user picks OpenRouter, kept for the worker's lifetime, and
  reloaded on demand (preflight reloads it if a worker restart emptied it). A start with an OpenRouter model not in the
  list is refused. If the list can't be loaded, the refusal says so ("Couldn't load OpenRouter's model list…") instead
  of blaming the model.
- **Qwen Token Plan:** fixed list (no models endpoint works with Token Plan keys), from the Personal plan list on
  docs.qwencloud.com, 2026-10-12: `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-plus`, `qwen3.6-flash`. Left out:
  - `qwen3.7-max`: text only;
  - `deepseek-v4.1-flash`: vision unconfirmed;
  - Team-only models: a Personal key gets 403.

  A start with another `qwen:` ID is refused.
- Both are marked untested in the picker: no real-API acceptance run yet (A22, A51). Custom IDs stay Gateway-only.

## Keys and network (spec §13, §13.1)

- One key per provider (`keyVault(provider)`), each session-only by default or passphrase-encrypted, with its own
  unlock backoff. The Gateway keeps its original storage names (`gatewayKey`, `gatewayKeyEncrypted`,
  `gatewayKeyUnlockFailures`), so existing users keep their key. The others are `openrouterKey…` and `qwenKey…`.
- Each conversation's transport allows exactly one origin: the session provider's. An OpenRouter conversation cannot
  reach the Gateway or Qwen, and the reverse holds too. fx's Gateway URLs are answered by the route layer before the
  transport. Redirects are refused and cookies omitted, as before.
- Manifest: `host_permissions` and `connect-src` now list `https://openrouter.ai` and
  `https://token-plan.maas.qwencloudapi.com` beside the Gateway.
- **CORS:** Qwen sends no `Access-Control-Allow-*` headers. OpenRouter allows `*`. The service worker's fetch to a
  host-permitted origin is not subject to CORS, so both work from the worker; neither would from a web page.

## Qwen Token Plan terms

The Personal plan is "limited to interactive use within programming and agent tools … must not be used for automation
scripts, custom application backends, or any non-interactive batch call scenarios", with a risk of key suspension.
A user-driven sidebar agent is not named either way. The key setup states the limit; the risk is on the user's key.

## Tests

| Test | What it proves |
| --- | --- |
| `openai-chat.test.ts` (22) | Request mapping on the real captured fx body: tools, results, images, choices, refusals, reasoning-only turns. Stream assembly: fragmented parallel tool calls, deltas without an index, a reused index, unique fallback ids, usage after finish, reasoning in both dialects, the `reasoning_details` merge and passback, errors, truncation. SSE framing: CR line ends, `[DONE]` with the connection left open. |
| `route-fetch.test.ts` (10) | The catalog answer; the exact request the provider gets (key forwarded, fx's headers not); error status, clipping, and the 16 KiB read limit; first-event errors; cancelling while the provider is silent aborts the request; a pause by fx between reads never times out (regression); refusals that never reach the provider; quota and context status mapping |
| `fx-engine.test.ts` › "through a provider route" (2) | The real WASM core runs a tool turn on a fake OpenRouter: the screenshot arrives as `image_url`, and nothing but OpenRouter is contacted. A Qwen quota error surfaces as 402 named for Qwen, without the key. |
| `gateway-fetch.test.ts` | An OpenRouter or Qwen transport reaches only its own origin: not the Gateway, not the other provider, not lookalikes |
| `vault.test.ts` | Keys per provider are independent across restarts, Forget, and backoff; the Gateway's storage names are unchanged |
| `models.test.ts` | Provider ID validation (header and env injection refused), the OpenRouter filter, the Qwen list |
| `controller-attention.test.ts` › "model providers" | A text-only OpenRouter model and an unlisted Qwen model are refused; a failed list load is reported as such; the list comes from openrouter.ai only; a session's model request goes to its provider with that provider's own key (each provider's fake key differs) |
| `sidepanel-ui.test.ts` | A remembered OpenRouter model no longer offered is never sent (the shown, offered model is); a session's provider is its model's, with the picker locked |
| J27, J28, J28b (e2e) | The real extension with the scripted stub speaking OpenAI chunks. OpenRouter: only the supported model is offered, A's form is filled, the screenshot reaches the model as an image, and every request goes to OpenRouter with a key. Qwen: the four models, the terms note, `stream_options`; a rejected key fails with a Qwen message and contacts nothing else. |

## Not verified (needs real keys)

- **The live APIs.** Tool calls, reasoning frames, and mid-stream errors were taken from the docs and OpenRouter's own
  provider source. Nothing has been checked against a live response.
- **Qwen parameter support.** Whether Qwen honours `max_tokens` with thinking on: its docs disagree on
  `max_completion_tokens` support in compatible mode.
- **Repeated identical tool calls.** Qwen's "Repetitive tool calls detected" (400) when an agent repeats one; it would
  fail the turn as a 400.
- **Image limits.** Screenshot size: Qwen's per-data-URI limit is documented as 10 MB in one place and 20 MB in
  another, and OpenRouter documents none.
- **Rate-limit timing.** OpenRouter's `Retry-After`: the transport ignores it, as for the Gateway.

A quick live check, with keys exported in your shell, is in [README.md](../../README.md#model-providers).
