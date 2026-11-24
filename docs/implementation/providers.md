# Model providers: AI Gateway, OpenRouter, OpenCode Go

Spec §7.2, §7.2.1, §13, §13.1, and acceptance criterion A51. What every provider shares (the loop, tool results,
screenshots, steering, compaction, error messages, retries) is in [engine.md](engine.md). This doc covers what differs
per provider: the AI SDK package and its settings, which models are offered and why, keys and network isolation, and
what still needs a real key.

## How a provider is reached

Each provider is reached through its own AI SDK provider package, so each speaks its own wire format: there is no
translation layer. `languageModel(route, apiKey, fetch, sessionId)` in `lib/engine/providers.ts` picks the package from
the session's route. Every package gets the same `fetch`: `createGatewayFetch({ origin })` for the session provider's
origin, so a key can reach only its own provider.

| Provider | Model ID form | Package and endpoint | Settings |
| --- | --- | --- | --- |
| Vercel AI Gateway | `provider/model` | `createGateway({ apiKey, fetch })` from `ai`; `https://ai-gateway.vercel.sh` | The model ID as is |
| OpenRouter | `openrouter:<vendor>/<model>` | `createOpenRouter({ …, compatibility: 'strict' }).chat()` from `@openrouter/ai-sdk-provider@3.1.0`; `https://openrouter.ai/api/v1` | `X-OpenRouter-Title: Gentic Browser AI`; output ≤ 16,384 |
| OpenCode Go, `chat-completions` | `opencode-go:<model>` | `createOpenAICompatible({ name: 'opencode-go', includeUsage: true })` from `@ai-sdk/openai-compatible@3.0.94`; `https://opencode.ai/inference/go/openai/v1` | Bearer key; `x-opencode-session`; output ≤ 32,768 |
| OpenCode Go, `messages` | `opencode-go:<model>` | `createAnthropic({ authToken })` from `@ai-sdk/anthropic@4.0.107`; `https://opencode.ai/inference/go/anthropic/v1` | Bearer key; `x-opencode-session`; output ≤ 32,768 |

- **OpenRouter's output cap.** OpenRouter reserves credit for the requested maximum, so a model's full maximum (often
  64k–128k) would give a small balance a 402. A browser step needs far less. No `HTTP-Referer` is sent: there is no
  site to name. The official provider passes OpenRouter's reasoning details (Claude and Gemini signatures) back across
  tool calls.
- **Go's chat-completions family.** These models declare `reasoning_field: reasoning_content`;
  `@ai-sdk/openai-compatible` sends earlier reasoning back in that field (a test pins it). `includeUsage` asks for
  usage in the stream.
- **Go's messages family.** Go documents `Authorization: Bearer` for every family, while `@ai-sdk/anthropic` sends
  `x-api-key` by default; `authToken` makes it send Bearer.
- **Go's session header.** Every Go request carries `x-opencode-session: ses_<32 hex>` (a random UUID without dashes),
  one per conversation. Go requires it, and routes the conversation and reuses its prompt cache by it.
- **Go's base URLs are constants.** The catalog's `base_url` is network input and never decides where a key goes
  (spec §13).
- **Go families not wired.** `responses` and `generate-content`: no model on them passes the retention rule today.
  Adding one is one more table row and one more package (`@ai-sdk/openai` or `@ai-sdk/google`).

## Which models

- **Gateway.** The curated list, plus any custom `provider/model` ID labeled untested ([engine.md](engine.md#models-modelsts)).
  Suggestions for the custom field come from a plain `GET https://ai-gateway.vercel.sh/v1/models`, which is public.
- **OpenRouter.** `GET https://openrouter.ai/api/v1/models?supported_parameters=tools&input_modalities=image`. The
  request needs no key: OpenRouter is the only destination, and the key isn't sent. `openRouterModels()` keeps only
  entries with `input_modalities` ⊇ {text, image}, `output_modalities` ∋ text, and `supported_parameters` ∋ tools, and
  drops malformed entries. The list is loaded when the user picks OpenRouter, kept for the worker's lifetime, and
  reloaded on demand (preflight reloads it if a worker restart emptied it). Entries are untested until a live run.
- **OpenCode Go.** `GET https://opencode.ai/inference/go/v1/models`, which is public, needs no key, and is fetched once
  per worker (again after a failure). `opencodeGoModels()` keeps an entry only when all of these hold:
  - its ID is valid and it is a `chat` model whose output includes `text`;
  - `capabilities.tools.supported` is `true`;
  - it is paid: Go refuses free models (`cost.text.output.price === 0`) outside OpenCode itself;
  - `go.zdr` is `true` and `go.training` is `false`. A missing or non-boolean field fails;
  - it offers `chat-completions` or `messages` under `api`. The family is `recommended_api` when that is one of the two,
    otherwise the first of the two the model offers.

  For each kept entry, `image` is true when its input lists any `image/*` type; a text-only model is labeled
  "(text only)", gets no screenshots, and refuses image attachments. `api` records the family. `contextWindow` and
  `maxOutput` come from `limit`, with the output capped at 32,768. Every entry is `tested: false`, so it shows the
  untested label until the user's live acceptance run; models that pass are then promoted.

  **Why the retention rule.** The agent sends page content, so a model that keeps it or trains on it is excluded. The
  rule removes Go's Claude, GPT, Gemini and Grok models; it also drops the decision and embedding models. On the
  2026-11-24 catalog 20 models remain: 15 on chat completions and 5 on Anthropic messages (the Qwen models and
  MiniMax M3). If Go changes a model's flags, it leaves the picker, and a session on it is refused at start.
- **Refusals.** A start with a model that is not in its provider's list is refused. If the list could not be loaded,
  the refusal says so ("Couldn't load …'s model list…") instead of blaming the model. Custom IDs stay Gateway-only.

## Errors per provider

Messages name the provider through `providerLabel`, for example "OpenRouter reports insufficient credits (HTTP 402)."
The engine's mapping ([engine.md](engine.md#errors)) covers the quirks:

- An exhausted quota or credit balance, even one sent as 429, becomes 402: retrying cannot help.
- A 400 saying the prompt is too long becomes 413, which triggers compaction.
- OpenRouter can send an error inside a 200 stream; its `code` is taken as the status.
- Go's `EntitlementError` (403, a model outside the user's plan) stays 403.

The controller's `failureFor(e, provider)` keeps the Gateway's original wording. For the others it says "OpenRouter
rejected your key." (401), "… refused this request: the model may not be in your plan, or the content was flagged."
(403: a Go model the plan lacks, OpenRouter moderation), and "Your <provider> account is out of credits or quota." (402).

## Keys and network (spec §13, §13.1)

- **One key per provider** (`keyVault(provider)`), each session-only by default or passkey-encrypted. The Gateway keeps
  its original storage names (`gatewayKey`, `gatewayKeyPasskey`), so existing users keep their key. The others are
  `openrouterKey…` and `opencode-goKey…`.
- **OpenCode Console leftovers.** Console (pay-as-you-go) was removed on 2026-11-24. On worker start, its `storage.session`
  `opencodeKey` and `storage.local` `opencodeKeyPasskey` are deleted, exactly those two, so a stale secret doesn't
  linger; Go's `opencode-goKey…` entries are kept. A saved session whose model is `opencode:<model>` is refused at start
  like any model not offered.
- **One origin per conversation.** An OpenRouter conversation cannot reach the Gateway or opencode.ai, and the reverse
  holds too. Redirects are refused and cookies omitted.
- **Manifest.** `host_permissions` and `connect-src` list `https://ai-gateway.vercel.sh`, `https://openrouter.ai`, and
  `https://opencode.ai`.
- **CORS.** OpenRouter allows `*`. Whatever a provider sends, the service worker's fetch to a host-permitted origin is
  not subject to CORS, so it works from the worker; it would not from a web page.
- **Go's terms.** Go is meant for coding-agent traffic, and its docs say traffic is monitored for abuse; the key setup
  says so. Go also asks clients to set a custom `User-Agent`, which a service worker cannot do.

## Tests

| Test | What it proves |
| --- | --- |
| `ai-sdk-engine.test.ts` › "aiSdkEngine through other providers" | The real provider packages against scripted providers: an OpenRouter tool turn over chat completions, with the title header, the output cap, and no Gateway request; Go chat completions with a Bearer key, a stable `x-opencode-session`, and reasoning passed back on the tool step; a Go messages tool round trip with the screenshot after the tool result; Go errors named for Go, with 403 kept; a Go transport refusing every other origin |
| `gateway-fetch.test.ts` | A provider transport reaches only its own origin: not the Gateway, not the other provider, not lookalikes |
| `vault.test.ts` | Keys per provider are independent across restarts, Forget, and backoff; the Gateway's storage names are unchanged |
| `models.test.ts` | Provider ID validation (header injection refused, `opencode:` IDs rejected), the OpenRouter filter, and `opencodeGoModels`: chat-completions and messages models kept, text-only ones included and labeled; free, decision, embedding, tool-less, training, non-ZDR, missing-`go` and unsupported-family entries dropped; output capped; malformed entries rejected |
| `controller-attention.test.ts` › "model providers" | A text-only OpenRouter model is refused; a failed list load is reported as such; each list comes from its own provider only; a session's model request goes to its provider with that provider's own key; a Go session passes its route, family and label; an `opencode:` session is refused at start; stale Console vault entries are deleted and Go's kept |
| `sidepanel-ui.test.ts` | A remembered model no longer offered is never sent (the shown, offered model is); a session's provider is its model's, with the picker locked |
| J27, J29, J29b (e2e) | The real extension with scripted providers. J27: an OpenRouter session offers only image- and tool-capable models and works A through OpenRouter alone. J29: a Go session offers only retention-free models and runs a chat-completions model through Go alone. J29b: a Go messages-family model runs a tool turn with a screenshot through Go alone. |

## Not verified (needs real keys)

- **The live APIs.** Tool calls, reasoning, and mid-stream errors follow the provider packages and the providers' docs;
  nothing has been checked against a live response.
- **Go's messages family.** Bearer auth follows Go's docs, and screenshots in a user message after the tool results are
  proven only against scripted providers.
- **Go's catalog shape.** `opencodeGoModels()` reads `type`, `modalities`, `capabilities.tools`, `cost`, `go`, `api`,
  `recommended_api`, and `limit`. A schema change would empty the list rather than break a run: the picker would say
  the list is unavailable.
- **Image limits.** Screenshot size: OpenRouter documents none, and Go's catalog says only which `image/*` types a
  model takes.
- **Rate-limit timing.** How each provider's `Retry-After` interacts with the SDK's backoff.

A quick live check, with keys exported in your shell, is in [README.md](../../README.md#model-providers).
