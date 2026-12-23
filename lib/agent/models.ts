// Model providers, curated models, and model-ID validation (spec §2, §7.2).
//
// A model ID names its provider: Gateway IDs are plain "provider/model"; OpenRouter IDs are "openrouter:<id>", and
// OpenCode Go IDs are "opencode-go:<id>". The ID is fixed per session, so a session's provider is too.

import { GATEWAY_ORIGIN } from '../shared/limits';
import type { GoFamily, ModelOption, ProviderId } from '../shared/types';

export const PROVIDERS: Record<ProviderId, { label: string; short: string; keyLabel: string; keyHint: string; origin: string }> = {
  gateway: { label: 'Vercel AI Gateway', short: 'Gateway', keyLabel: 'Gateway API key', keyHint: 'From the AI Gateway section of your Vercel dashboard.', origin: GATEWAY_ORIGIN },
  openrouter: { label: 'OpenRouter', short: 'OpenRouter', keyLabel: 'OpenRouter API key', keyHint: 'From openrouter.ai → Settings → Keys (starts with sk-or-).', origin: 'https://openrouter.ai' },
  'opencode-go': {
    label: 'OpenCode Go',
    short: 'OpenCode Go',
    keyLabel: 'OpenCode Go API key',
    keyHint: 'A Console API key from a workspace subscribed to Go, Go Plus, or Go Teams (starts with oc_sk_).',
    origin: 'https://opencode.ai',
  },
};

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
/** Public (no key): the Gateway's model list, for suggestions only. */
export const GATEWAY_MODELS_URL = `${GATEWAY_ORIGIN}/v1/models`;

/** IDs of the language models in a Gateway /v1/models response; anything malformed is dropped. */
export function gatewayModelIds(response: unknown): string[] {
  const data = (response as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((m: { id?: unknown; type?: unknown } | null) => (typeof m?.id === 'string' && (m.type === undefined || m.type === 'language') ? [m.id] : []));
}
/** Public (no key): OpenCode Go's model catalog. */
export const OPENCODE_GO_MODELS_URL = 'https://opencode.ai/inference/go/v1/models';

/**
 * Tool-capable language models present in https://ai-gateway.vercel.sh/v1/models, checked 2026-10-12. `tested: true`
 * marks the set we commit to the browser-tool acceptance suite (spec §16); drop any model that fails it.
 *
 * `image` is our own data (spec §7.2): whether the model reads images. Only then does the engine send it screenshots,
 * and only then may the user attach images.
 */
export const CURATED_MODELS: ModelOption[] = [
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', image: true, tested: true, provider: 'gateway', contextWindow: 1_000_000 },
  { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', image: true, tested: true, provider: 'gateway', contextWindow: 1_000_000 },
  { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', image: true, tested: true, provider: 'gateway', contextWindow: 1_000_000 },
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5', image: true, tested: true, provider: 'gateway', contextWindow: 1_000_000 },
  { id: 'zai/glm-5.3', label: 'GLM 5.3 (text only)', image: false, tested: true, provider: 'gateway', contextWindow: 1_000_000 },
];

const MAX_MODEL_ID_LENGTH = 160;
// The ID reaches the provider in request headers and bodies, so whitespace, "=", NUL, and control characters are
// rejected outright.
const GATEWAY_ID = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i;
// OpenRouter IDs are "vendor/model", optionally with a ":variant" such as ":free".
const OPENROUTER_ID = /^openrouter:[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)?$/i;
// OpenCode Go IDs have no vendor prefix ("kimi-k3", "glm-5.3-flash").
const OPENCODE_GO_ID = /^opencode-go:[a-z0-9][a-z0-9._-]*$/i;

export function providerOf(id: string): ProviderId {
  if (id.startsWith('openrouter:')) return 'openrouter';
  if (id.startsWith('opencode-go:')) return 'opencode-go';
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
  return { gateway: GATEWAY_ID, openrouter: OPENROUTER_ID, 'opencode-go': OPENCODE_GO_ID }[providerOf(id)].test(id);
}

/**
 * Curated entry (copied), a known listed entry, or an untested, text-only entry for an ID no list has confirmed. The
 * label of that last one is the provider's own ID: ours is a namespace (`opencode-go:kimi-k3`), not a name.
 */
export function modelOption(id: string, known: ModelOption[] = []): ModelOption {
  const found = CURATED_MODELS.find((m) => m.id === id) ?? known.find((m) => m.id === id);
  return found ? { ...found } : { id, label: providerModelId(id), image: false, tested: false, provider: providerOf(id) };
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
 * OpenRouter reserves credit for max_tokens, which the engine sends from maxOutput: a model's full maximum (often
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
  const seen = new Set<string>();
  for (const m of data as OpenRouterModel[]) {
    if (typeof m?.id !== 'string') continue;
    const id = `openrouter:${m.id}`;
    const a = m.architecture;
    if (!isValidModelId(id) || !has(a?.input_modalities, 'image') || !has(a?.input_modalities, 'text') || !has(a?.output_modalities, 'text')) continue;
    if (!has(m.supported_parameters, 'tools')) continue;
    // IDs are case-insensitive in practice: a repeated entry must not show twice (React keys, duplicate rows).
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 100) : m.id;
    out.push({ id, label: name, image: true, tested: false, provider: 'openrouter', contextWindow: positive(m.context_length), maxOutput: Math.min(positive(m.top_provider?.max_completion_tokens) ?? OPENROUTER_MAX_OUTPUT, OPENROUTER_MAX_OUTPUT) });
  }
  return out.sort((x, y) => x.label.localeCompare(y.label));
}

interface GoModel {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  modalities?: { input?: unknown; output?: unknown };
  capabilities?: { tools?: { supported?: unknown } };
  limit?: { context?: unknown; output?: unknown };
  api?: unknown;
  recommended_api?: unknown;
  cost?: { text?: { output?: { price?: unknown } } };
  go?: { training?: unknown; zdr?: unknown };
}

/** A browser step needs far less output than most Go models allow, and the plan's limits are per request. */
const GO_MAX_OUTPUT = 32_768;
/** The API families lib/engine/providers.ts serves Go models on, in order of preference. */
const GO_FAMILIES: readonly GoFamily[] = ['chat-completions', 'messages'];
// Image input means JPEG, which page screenshots are (lib/cdp/actions.ts); a bare `image` (as some entries list it) means
// any type.
const isImage = (list: unknown) => Array.isArray(list) && list.some((m) => m === 'image' || m === 'image/jpeg');

/**
 * The OpenCode Go models this extension offers (spec §7.2.1): chat models that return text and call tools, are paid (Go
 * answers other clients with 403 for free ones), keep no data (`go.zdr`), don't train on inputs (`go.training`), and
 * speak an API family the engine serves. The catalog's `base_url` is never used. Every offered model has passed a live
 * run against Go, so none carries the untested label; a model without image input is kept and labeled text only.
 */
export function opencodeGoModels(catalog: unknown): ModelOption[] {
  const data = (catalog as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const m of data as GoModel[]) {
    if (typeof m?.id !== 'string') continue;
    const id = `opencode-go:${m.id}`;
    if (seen.has(id) || !isValidModelId(id) || m.type !== 'chat' || !has(m.modalities?.output, 'text')) continue;
    // Paid only: Go answers other clients with 403 for free models, and an unknown price may be free.
    const price = m.cost?.text?.output?.price;
    if (m.capabilities?.tools?.supported !== true || typeof price !== 'number' || !(price > 0)) continue;
    if (m.go?.training !== false || m.go?.zdr !== true) continue;
    const api = goFamily(m);
    if (!api) continue;
    seen.add(id);
    const image = isImage(m.modalities?.input);
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 100) : m.id;
    out.push({
      id,
      label: image ? name : `${name} (text only)`,
      image,
      tested: true,
      provider: 'opencode-go',
      api,
      contextWindow: positive(m.limit?.context),
      maxOutput: Math.min(positive(m.limit?.output) ?? GO_MAX_OUTPUT, GO_MAX_OUTPUT),
    });
  }
  return out.sort((x, y) => x.label.localeCompare(y.label));
}

/** The recommended family when the engine serves it and the model offers it; else the first served one it offers. */
function goFamily(m: GoModel): GoFamily | undefined {
  const api = m.api;
  if (typeof api !== 'object' || api === null) return undefined;
  const offered = GO_FAMILIES.filter((f) => f in api);
  return offered.find((f) => f === m.recommended_api) ?? offered[0];
}
