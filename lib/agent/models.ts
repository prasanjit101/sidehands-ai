// Model providers, curated models, and model-ID validation (spec §2, §7.2).
//
// A model ID names its provider: Gateway IDs are plain "provider/model"; OpenRouter IDs are "openrouter:<id>", and
// OpenCode Console IDs are "opencode:<id>" (pay-as-you-go) or "opencode-go:<id>". The ID is fixed per session, so a
// session's provider is too.

import { GATEWAY_ORIGIN } from '../shared/limits';
import type { ModelOption, ProviderId } from '../shared/types';

/** OpenCode Console's origin: inference for both plans, and the public model catalog. */
const OPENCODE_ORIGIN = 'https://opencode.ai';

export const PROVIDERS: Record<ProviderId, { label: string; short: string; keyLabel: string; keyHint: string; origin: string }> = {
  gateway: { label: 'Vercel AI Gateway', short: 'Gateway', keyLabel: 'Gateway API key', keyHint: 'From the AI Gateway section of your Vercel dashboard.', origin: GATEWAY_ORIGIN },
  openrouter: { label: 'OpenRouter', short: 'OpenRouter', keyLabel: 'OpenRouter API key', keyHint: 'From openrouter.ai → Settings → Keys (starts with sk-or-).', origin: 'https://openrouter.ai' },
  opencode: {
    label: 'OpenCode Console',
    short: 'OpenCode',
    keyLabel: 'OpenCode Console API key',
    keyHint: 'From opencode.ai/console → Account → Personal API keys (starts with oc_sk_). Requests are charged to your workspace credits.',
    origin: OPENCODE_ORIGIN,
  },
  'opencode-go': {
    label: 'OpenCode Go',
    short: 'OpenCode Go',
    keyLabel: 'OpenCode Go API key',
    keyHint: 'A Console API key from a workspace subscribed to Go, Go Plus, or Go Teams (starts with oc_sk_).',
    origin: OPENCODE_ORIGIN,
  },
};

/** OpenAI-compatible chat completions endpoint per non-Gateway provider. */
export const CHAT_URLS: Record<Exclude<ProviderId, 'gateway'>, string> = {
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  // OpenCode Console serves every paid text model from any of its API families, but only these speak chat completions
  // natively; the others are translated by Console, which this extension does not rely on (see opencodeModels).
  opencode: `${OPENCODE_ORIGIN}/inference/openai/v1/chat/completions`,
  'opencode-go': `${OPENCODE_ORIGIN}/inference/go/openai/v1/chat/completions`,
};

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const OPENCODE_MODELS_URL = `${OPENCODE_ORIGIN}/inference/v1/models`;

/** Both OpenCode Console plans share one catalog, one dialect, and one origin. */
export const isOpencode = (p: ProviderId): p is 'opencode' | 'opencode-go' => p === 'opencode' || p === 'opencode-go';

/**
 * Tool-capable language models present in https://ai-gateway.vercel.sh/v1/models and the
 * /coding-agent/v1/models catalog fx uses, checked 2026-10-12. `tested: true` marks the set we
 * commit to the browser-tool acceptance suite (spec §16); drop any model that fails it.
 *
 * `image` is our own data (spec §7.2): true only when the catalog tags the model with both `vision`
 * and `file-input`. libfx 0.0.13 withholds tool-result images from models lacking either tag
 * (verified against fx-core.wasm), so a `vision`-only model is text-only for capture_page.
 */
export const CURATED_MODELS: ModelOption[] = [
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', image: true, tested: true, provider: 'gateway' },
  { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', image: true, tested: true, provider: 'gateway' },
  { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', image: true, tested: true, provider: 'gateway' },
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5', image: true, tested: true, provider: 'gateway' },
  { id: 'zai/glm-5.3', label: 'GLM 5.3 (text only)', image: false, tested: true, provider: 'gateway' },
];

const MAX_MODEL_ID_LENGTH = 160;
// The ID reaches fx as an environment entry and a request header, so whitespace, "=", NUL, and control characters
// are rejected outright.
const GATEWAY_ID = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i;
// OpenRouter IDs are "vendor/model", optionally with a ":variant" such as ":free".
const OPENROUTER_ID = /^openrouter:[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)?$/i;
// OpenCode Console IDs have no vendor prefix ("kimi-k3", "glm-5.3-flash").
const OPENCODE_ID = /^opencode(-go)?:[a-z0-9][a-z0-9._-]*$/i;

export function providerOf(id: string): ProviderId {
  if (id.startsWith('openrouter:')) return 'openrouter';
  if (id.startsWith('opencode-go:')) return 'opencode-go';
  if (id.startsWith('opencode:')) return 'opencode';
  return 'gateway';
}

/** The provider's own model ID (without our prefix). */
export function providerModelId(id: string): string {
  const p = providerOf(id);
  return p === 'gateway' ? id : id.slice(p.length + 1);
}

/** Well-formed for its provider. Availability (an image-capable, tool-capable model) is checked separately. */
export function isValidModelId(id: string): boolean {
  if (typeof id !== 'string' || id.length > MAX_MODEL_ID_LENGTH) return false;
  return { gateway: GATEWAY_ID, openrouter: OPENROUTER_ID, opencode: OPENCODE_ID, 'opencode-go': OPENCODE_ID }[providerOf(id)].test(id);
}

/** Curated entry (copied), a known listed entry, or an untested, text-only entry for a custom Gateway ID. */
export function modelOption(id: string, known: ModelOption[] = []): ModelOption {
  const found = [...CURATED_MODELS, ...known].find((m) => m.id === id);
  return found ? { ...found } : { id, label: id, image: false, tested: false, provider: providerOf(id) };
}

interface OpenRouterModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  architecture?: { input_modalities?: unknown; output_modalities?: unknown };
  supported_parameters?: unknown;
  top_provider?: { max_completion_tokens?: unknown };
}

const has = (list: unknown, v: string) => Array.isArray(list) && list.includes(v);

/**
 * OpenRouter reserves credit for max_tokens, which fx sends from the catalog's max_tokens: a model's full maximum (often
 * 64k–128k) would get a small balance a 402. A browser step needs far less.
 */
const OPENROUTER_MAX_OUTPUT = 16_384;
const positive = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined);

/**
 * The models of an OpenRouter /api/v1/models response that this extension supports: text and image in, text out,
 * and tool calling. Everything else is dropped, including entries with malformed fields.
 */
export function openRouterModels(response: unknown): ModelOption[] {
  const data = (response as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: ModelOption[] = [];
  for (const m of data as OpenRouterModel[]) {
    if (typeof m?.id !== 'string') continue;
    const id = `openrouter:${m.id}`;
    const a = m.architecture;
    if (!isValidModelId(id) || !has(a?.input_modalities, 'image') || !has(a?.input_modalities, 'text') || !has(a?.output_modalities, 'text')) continue;
    if (!has(m.supported_parameters, 'tools')) continue;
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 100) : m.id;
    out.push({ id, label: name, image: true, tested: false, provider: 'openrouter', contextWindow: positive(m.context_length), maxOutput: Math.min(positive(m.top_provider?.max_completion_tokens) ?? OPENROUTER_MAX_OUTPUT, OPENROUTER_MAX_OUTPUT) });
  }
  return out.sort((x, y) => x.label.localeCompare(y.label));
}

interface OpenCodeModel {
  id?: unknown;
  name?: unknown;
  modalities?: { input?: unknown; output?: unknown };
  capabilities?: { tools?: { supported?: unknown } };
  limit?: { context?: unknown; output?: unknown };
  api?: unknown;
  cost?: { text?: { output?: { price?: unknown } } };
}

/**
 * OpenCode's models are served by whichever API family the model speaks; Console translates for the others. Only the
 * chat completions natives are offered here, because that is the only family this extension sends (docs:
 * opencode.ai/docs/console/api/inference). A browser step needs far less output than most of these allow, and the
 * plan's limits are per request: cap it like OpenRouter's.
 */
const OPENCODE_MAX_OUTPUT = 32_768;
const isImage = (list: unknown) => Array.isArray(list) && list.some((m) => typeof m === 'string' && m.startsWith('image/'));

/**
 * OpenCode Go's shortlist (spec §7.2.1): the five most capable models of Console's Go catalog, in the picker's
 * alphabetical order. Curated here, so they are offered as tested — the picker adds no untested label — while
 * Console's own catalog entry still supplies each name and limits. DeepSeek V4.1 Flash stays for its cheap, high
 * allowance coding. Pay-as-you-go offers the whole catalog.
 */
export const OPENCODE_GO_MODELS: readonly string[] = ['deepseek-v4.1-flash', 'kimi-k3', 'kimi-k3.1-pro', 'mimo-v2.6-pro', 'step-5-preview'];

/**
 * The Console models this extension supports for `provider`: text and image in, text out, tool calling, and chat
 * completions native. Free-tier models are dropped: Console answers other clients with 403 for them (Go included).
 */
export function opencodeModels(response: unknown, provider: 'opencode' | 'opencode-go'): ModelOption[] {
  const data = (response as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: ModelOption[] = [];
  for (const m of data as OpenCodeModel[]) {
    if (typeof m?.id !== 'string' || !OPENCODE_ID.test(`${provider}:${m.id}`)) continue;
    if (provider === 'opencode-go' && !OPENCODE_GO_MODELS.includes(m.id)) continue;
    const a = m.modalities;
    if (!has(a?.input, 'text') || !isImage(a?.input) || !has(a?.output, 'text')) continue;
    if (m.capabilities?.tools?.supported !== true) continue;
    if (typeof m.api !== 'object' || m.api === null || !('chat-completions' in m.api)) continue;
    if (m.cost?.text?.output?.price === 0) continue;
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 100) : m.id;
    out.push({
      id: `${provider}:${m.id}`,
      label: name,
      image: true,
      tested: provider === 'opencode-go', // the Go shortlist is ours, so it carries no untested label
      provider,
      contextWindow: positive(m.limit?.context),
      maxOutput: Math.min(positive(m.limit?.output) ?? OPENCODE_MAX_OUTPUT, OPENCODE_MAX_OUTPUT),
    });
  }
  return out.sort((x, y) => x.label.localeCompare(y.label));
}
