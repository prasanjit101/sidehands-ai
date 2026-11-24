# AI SDK engine and OpenCode Go Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace libfx with the Vercel AI SDK behind `AgentEngine`, and offer every zero-retention, non-training OpenCode Go model on its own API family; remove OpenCode Console.

**Architecture:** `lib/engine/ai-sdk.ts` runs a host-owned loop (one `streamText` per step) over a JSON message history; `lib/engine/providers.ts` builds the AI SDK model per provider/family on top of the unchanged `createGatewayFetch` transport. The controller loses the translation layer and the POST-based steering heuristic.

**Tech Stack:** WXT MV3, TypeScript, vitest, Playwright; `ai@7.0.180`, `@ai-sdk/gateway@4.0.153`, `@ai-sdk/openai-compatible@3.0.94`, `@ai-sdk/anthropic@4.0.107`, `@openrouter/ai-sdk-provider@3.1.0`, `zod@4` (peer).

**Spec:** `docs/superpowers/specs/2026-11-24-ai-sdk-engine-design.md` (read it; this plan only adds names and order).

## Global Constraints

- Nothing outside `lib/engine/` imports `ai`, `@ai-sdk/*` or `@openrouter/*` (spec §6.3).
- No `experimental_` AI SDK API. No `unsafe-eval`. No Node built-in in the service-worker bundle.
- Exact dependency pins (no `^`), as `package.json` does today.
- Every provider request goes through `createGatewayFetch({origin})` for that provider's origin only.
- Diagnostics are content-free: no prompt, page, tool I/O, model output, reasoning, key.
- `uncertain` and `needs_attention` outcomes are never tool errors (spec §9.2).
- Go keeps a catalog entry only if: valid ID, text output, tools supported, paid, `go.training === false`, `go.zdr === true`, family `chat-completions` or `messages`.
- Go output cap 32,768; OpenRouter 16,384. Go base URLs are constants: `https://opencode.ai/inference/go/openai/v1`, `https://opencode.ai/inference/go/anthropic/v1`.
- `pnpm run compile` and `pnpm test` pass before each commit; commit only this work's files.

## Review Focus

1. Steer arriving while the final step's stream is ending → delivered in one more step or returned as a follow-up, never lost (engine test `steer racing the last step`).
2. Stale Console vault cleanup must delete exactly `opencodeKey` / `opencodeKeyPasskey`, never `opencode-goKey*` (controller test).
3. Persisted session with an `opencode:` model ID after upgrade → refused by preflight with a clear message, no crash in state/model lookup (controller test).
4. Text-only Go model: tool screenshots never sent as images; user image attachments refused (engine test `imageInput:false`; existing controller check).
5. 429/5xx persisting → turn rejects in ≈60 s with the provider-named error, and Stop during the backoff resolves `cancelled` (engine tests with fake timers).

---

### Task 1: Gate — AI SDK engine on the Gateway, in the real worker

**Files:**
- Modify: `package.json` (add the pinned deps; keep `libfx` for now)
- Modify: `lib/engine/types.ts`
- Create: `lib/engine/ai-sdk.ts`, `lib/engine/providers.ts`
- Modify: `lib/session/controller.ts` (only `const engine = aiSdkEngine`, config fields, remove `checkSupport`/`listModels` calls)
- Test: `tests/unit/ai-sdk-engine.test.ts`

**Interfaces:**
- Produces (`lib/shared/types.ts`): `export type GoFamily = 'chat-completions' | 'messages'`; `ModelOption.api?: GoFamily`.
- Produces (`types.ts`):
  - `AgentEngine { id: 'ai-sdk'; version: string; capabilities; createConversation(config) }` — `checkSupport` and `listModels` removed.
  - `ModelRoute { provider: ProviderId; model: string /* provider's own ID */; api?: GoFamily; maxOutputTokens?: number }`
  - `CreateConversationConfig` replaces `modelId` with `route: ModelRoute` and adds `imageInput: boolean`; keeps `apiKey, instructions, tools, checkpoint?, fetch, providerLabel?, onDiagnostic?`.
- Produces (`providers.ts`): `languageModel(route: ModelRoute, apiKey: string, fetch: typeof fetch): LanguageModel` (Gateway only in this task).
- Produces (`ai-sdk.ts`): `export const aiSdkEngine: AgentEngine`; `export function redactError(error: unknown, secret: string): Error` (moved verbatim from fx.ts).

- [ ] **Step 1:** `pnpm add -E ai@7.0.180 @ai-sdk/gateway@4.0.153 @ai-sdk/openai-compatible@3.0.94 @ai-sdk/anthropic@4.0.107 @openrouter/ai-sdk-provider@3.1.0 zod@<current 4.x>`.
- [ ] **Step 2: failing tests** in `tests/unit/ai-sdk-engine.test.ts`, scripted `fetch` answering `POST https://ai-gateway.vercel.sh/v4/ai/language-model` with `text/event-stream` lines `data: <stream part>` (same wire as `tests/e2e/gateway-stub.ts`):
  - `streams text, runs a tool, and resolves end_turn with summed usage` — events `[tool_start, tool_end{isError:false}, text]`, `result.stopReason === 'end_turn'`, usage = sum of both steps.
  - `allows a single event consumer and one turn at a time` — second `[Symbol.asyncIterator]()` throws; `startTurn` while running throws.
  - `cancel() and the turn signal resolve cancelled` (also an already-aborted signal sends no request).
- [ ] **Step 3:** run `pnpm vitest run tests/unit/ai-sdk-engine.test.ts` → FAIL (module missing).
- [ ] **Step 4:** implement the loop of spec §1 (steps 1–4, `toolCallConcurrency: 1`), tool outcome mapping, single-consumer channel, usage summing. Gateway model via `createGateway({apiKey, fetch})`.
- [ ] **Step 5:** tests PASS; `pnpm run compile` passes.
- [ ] **Step 6: gate.** `pnpm run build`; then:
  - `grep -l "node:\|require(\"fs\")\|require(\"os\")\|require(\"path\")" .output/chrome-mv3/background.js` → no match.
  - `grep -c "new Function\|eval(" .output/chrome-mv3/*.js .output/chrome-mv3/chunks/*.js` → only zod's guarded probe if any; if zod's probe exists, set `z.config({ jitless: true })` in `ai-sdk.ts`.
  - `pnpm test:e2e -g "<one Gateway tool journey>"` passes (stub Gateway, real Chrome).
  If any check fails: stop and report; do not delete fx.

### Task 2: Engine behavior — errors, retries, steering, images, compaction, checkpoint

**Files:** Modify `lib/engine/ai-sdk.ts`; Test `tests/unit/ai-sdk-engine.test.ts`.

**Interfaces:** Consumes Task 1. Errors thrown from `result`: `Error & {name:'GatewayHttpError', status:number}` (message `"<The AI Gateway|label> <reason> (HTTP n)."`, same `GATEWAY_REASONS` as fx.ts) or a `redactError` result.

- [ ] **Step 1: failing tests:**
  - `a failed outcome is an error result with the full JSON; uncertain is not` — `tool_end.isError` true/false; the next request body carries the outcome JSON.
  - `screenshots go to the model in a following user message` — next request has a tool result without image data, then a user message `Attached image(s) from the tool result.` with the image; with `imageInput:false` no image is sent.
  - `only the latest two tool screenshots keep their image data`; a user attachment in the first prompt is never removed.
  - `steering mid-turn is delivered before the next step and emits steering_applied`; `a steer after the final response gets one more step (J7c)`; `steer racing the last step` (steer called in the same tick the last step finishes → delivered or rejects, never silently dropped); `steer rejects empty, >64 KiB, or after settle`.
  - HTTP `401`, `402`, `403` → `GatewayHttpError` with that status and the provider label; body text and key never in `message`.
  - `insufficient_quota with 429 maps to 402`; `a context-length 400 maps to 413, compacts older observations, retries once, and succeeds`; a second 413 rejects with 413.
  - `429/5xx give up after about a minute` and `cancel during backoff resolves cancelled` (fake timers or injected delay).
  - `diagnostics carry no content and no key`; `a throwing tool becomes an error outcome without the key`.
  - `checkpoint returns JSON history without image data, idle only`.
  - `content-filter finish rejects with a user-presentable error`; `length` → `stopReason: 'max_output_tokens'`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement per spec §1 Errors/Retries/Diagnostics/Checkpoint and §4. Quirk mapping: move `providerStatus` from `route-fetch.ts` (read `APICallError.data`/`responseBody`, capped). Pick `maxRetries` from the installed backoff schedule so retries stop at ≈60 s; mark compaction with `// ponytail:`.
- [ ] **Step 4:** tests PASS, compile passes.

### Task 3: Providers — OpenRouter and OpenCode Go (both families)

**Files:** Modify `lib/engine/providers.ts`; Test `tests/unit/ai-sdk-engine.test.ts` (provider block).

**Interfaces:** `languageModel(route, apiKey, fetch)` complete. Go conversations carry `x-opencode-session: ses_<16+ random base36>` stable per conversation (generated in `createConversation`, passed to `languageModel` via an optional 4th arg `opts?: { sessionId?: string }`).

- [ ] **Step 1: failing tests** (scripted fetch per wire format):
  - `OpenRouter: tool turn over chat completions, X-OpenRouter-Title sent, max_tokens ≤ 16384, never contacts the Gateway`.
  - `Go chat-completions: Bearer key, stable x-opencode-session across steps, reasoning_content passed back on the tool step, max_tokens ≤ 32768`.
  - `Go messages: Anthropic wire to /inference/go/anthropic/v1/messages, tool round trip, screenshot in following user message, auth header` (Bearer via `authToken` if Go's docs require it; record the choice in a comment).
  - `a Go key never reaches another origin` (transport origin is fixed by the caller; assert every URL starts with `https://opencode.ai/inference/go/`).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement the §2 table. **Step 4:** PASS, compile.

### Task 4: Models, controller, sidebar — Go catalog, Console removal

**Files:**
- Modify: `lib/shared/types.ts` (`ProviderId = 'gateway' | 'openrouter' | 'opencode-go'`), `lib/agent/models.ts`, `lib/session/controller.ts`, `entrypoints/sidepanel/App.tsx`, `entrypoints/sidepanel/Credentials.tsx`, anything `pnpm run compile` flags.
- Test: `tests/unit/models.test.ts`, `tests/unit/controller-attention.test.ts`, `tests/unit/controller-boundary.test.ts`, sidepanel tests.

**Interfaces:**
- `models.ts`: remove `opencode` from `PROVIDERS`, `CHAT_URLS`, `OPENCODE_MODELS_URL`, `isOpencode`, `OPENCODE_GO_MODELS`, `opencodeModels`; add `OPENCODE_GO_MODELS_URL = 'https://opencode.ai/inference/go/v1/models'`, `GATEWAY_MODELS_URL = 'https://ai-gateway.vercel.sh/v1/models'`, `opencodeGoModels(catalog: unknown): ModelOption[]` (spec §3 rules; `tested:false`; label + " (text only)" when no image input; `api` set; output capped), `gatewayModelIds(response: unknown): string[]`.
- Controller: `engine = aiSdkEngine`; `modelFetch` = transport + budget only; config `route: { provider, model: providerModelId(id), api: m.api, maxOutputTokens: m.maxOutput }`, `imageInput: m.image`; steering: on `steering_applied` remove that text from `run.steered`; Go catalog fetched once per worker (retry on failure); on init delete `storage.session` `opencodeKey` and `storage.local` `opencodeKeyPasskey`.

- [ ] **Step 1: failing tests:**
  - models: `opencodeGoModels keeps zdr, non-training, paid, tool-capable chat-completions and messages models` (incl. a text-only one labeled "(text only)" with `image:false`); drops free, `type` decision/embedding, tool-less, `training:true`, `zdr:false`, missing `go`, `responses`-only; caps output at 32,768; rejects malformed entries; `isValidModelId('opencode:x') === false`.
  - controller: Go session start passes `route {provider:'opencode-go', model:'kimi-k3', api:'chat-completions'}` and `providerLabel 'OpenCode Go'`; catalog fetched only from `https://opencode.ai/inference/go/v1/models`; `an opencode: session is refused at start`; `stale Console vault entries are deleted, Go's are kept`; steering row/follow-up behavior unchanged (existing tests, updated to emit `steering_applied`).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement; update the engine mock in controller tests (`vi.mock('../../lib/engine/ai-sdk', …)`). **Step 4:** `pnpm test` (unit) and compile PASS.

### Task 5: Remove fx, packaging, e2e

**Files:**
- Delete: `lib/engine/fx.ts`, `lib/engine/openai-chat.ts`, `lib/engine/route-fetch.ts`, `tests/unit/fx-engine.test.ts`, `tests/unit/openai-chat.test.ts`, `tests/unit/route-fetch.test.ts`.
- Modify: `package.json` (remove `libfx`), `wxt.config.ts` (remove the wasm hook; drop `'wasm-unsafe-eval'` if `grep -r WebAssembly .output` shows no remaining user), `tests/e2e/gateway-stub.ts`, `tests/e2e/journeys.spec.ts`, `tests/e2e/phase0.spec.ts`, `tests/live/providers.live.test.ts`.

- [ ] **Step 1:** delete files and dep; `pnpm install`; compile PASS.
- [ ] **Step 2:** e2e stub: drop the fx catalog GET and Console branches; Go catalog in the new shape (`go`, `api`, `recommended_api`); answer `POST /inference/go/anthropic/v1/messages` with Anthropic SSE; add journey `Go messages model runs a tool turn with a screenshot` (`opencode-go:qwen3.8-flash`-like stub entry).
- [ ] **Step 3:** `pnpm test`, `pnpm test:e2e`, `pnpm run compile`, `pnpm run build` all PASS.
- [ ] **Step 4: commit** code + tests + spec + this plan.

### Task 6: Spec and docs

**Files:** `spec.md` (§1, §6.3, §7, §7.2.1, §12.2, §12.4, §16, §18 fx mentions), `docs/implementation/engine.md`, `docs/implementation/providers.md`, `README.md`, `CLAUDE.md` (overview line + Stack line).

- [ ] **Step 1:** rewrite per design §8; `grep -rn "libfx\|fx-core\|OpenCode Console\|route-fetch\|openai-chat" spec.md docs README.md CLAUDE.md` returns only historical notes.
- [ ] **Step 2: commit.**

### Task 7: Whole-change review

- [ ] **Step 1:** fresh reviewer(s) on the full diff for edge cases and bugs (Review Focus first).
- [ ] **Step 2:** fix confirmed findings with a failing test first; re-run `pnpm test`, `pnpm test:e2e`, compile; commit.
