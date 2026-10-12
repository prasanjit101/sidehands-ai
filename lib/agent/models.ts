// Model providers, curated models, and model-ID validation (spec §2, §7.2).
//
// A model ID names its provider: Gateway IDs are plain "provider/model"; OpenRouter IDs are "openrouter:<id>" and Qwen
// Token Plan IDs are "qwen:<id>". The ID is fixed per session, so a session's provider is too.

import { GATEWAY_ORIGIN } from '../shared/limits';
import type { ModelOption, ProviderId } from '../shared/types';

export const PROVIDERS: Record<ProviderId, { label: string; short: string; keyLabel: string; keyHint: string; origin: string }> = {
  gateway: { label: 'Vercel AI Gateway', short: 'Gateway', keyLabel: 'Gateway API key', keyHint: 'From the AI Gateway section of your Vercel dashboard.', origin: GATEWAY_ORIGIN },
  openrouter: { label: 'OpenRouter', short: 'OpenRouter', keyLabel: 'OpenRouter API key', keyHint: 'From openrouter.ai → Settings → Keys (starts with sk-or-).', origin: 'https://openrouter.ai' },
  qwen: {
    label: 'Qwen Cloud Token Plan',
    short: 'Token Plan',
    keyLabel: 'Token Plan API key',
    keyHint: 'Your Token Plan key (starts with sk-sp-). Pay-as-you-go keys don’t work here.',
    origin: 'https://token-plan.maas.qwencloudapi.com',
  },
};

/** OpenAI-compatible chat completions endpoint per non-Gateway provider. */
export const CHAT_URLS: Record<Exclude<ProviderId, 'gateway'>, string> = {
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  qwen: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/chat/completions',
};

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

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

/**
 * Qwen Token Plan models that take image and text input and call tools (Personal plan list, docs.qwencloud.com,
 * checked 2026-10-12; qwen3.7-max is text-only and left out). Untested against the live API. `maxOutput` is 32,768:
 * the documented cap on max_tokens while thinking is on, which these models default to.
 */
export const QWEN_MODELS: ModelOption[] = [
  { id: 'qwen:qwen3.8-max', label: 'Qwen3.8 Max', image: true, tested: false, provider: 'qwen', contextWindow: 1_000_000, maxOutput: 32_768 },
  { id: 'qwen:qwen3.8-flash', label: 'Qwen3.8 Flash', image: true, tested: false, provider: 'qwen', contextWindow: 1_000_000, maxOutput: 32_768 },
  { id: 'qwen:qwen3.7-plus', label: 'Qwen3.7 Plus', image: true, tested: false, provider: 'qwen', contextWindow: 1_000_000, maxOutput: 32_768 },
  { id: 'qwen:qwen3.6-flash', label: 'Qwen3.6 Flash', image: true, tested: false, provider: 'qwen', contextWindow: 1_000_000, maxOutput: 32_768 },
];

const MAX_MODEL_ID_LENGTH = 160;
// The ID reaches fx as an environment entry and a request header, so whitespace, "=", NUL, and control characters
// are rejected outright.
const GATEWAY_ID = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i;
// OpenRouter IDs are "vendor/model", optionally with a ":variant" such as ":free".
const OPENROUTER_ID = /^openrouter:[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)?$/i;
const QWEN_ID = /^qwen:[a-z0-9][a-z0-9._-]*$/i;

export function providerOf(id: string): ProviderId {
  return id.startsWith('openrouter:') ? 'openrouter' : id.startsWith('qwen:') ? 'qwen' : 'gateway';
}

/** The provider's own model ID (without our prefix). */
export function providerModelId(id: string): string {
  const p = providerOf(id);
  return p === 'gateway' ? id : id.slice(p.length + 1);
}

/** Well-formed for its provider. Availability (an image-capable, tool-capable model) is checked separately. */
export function isValidModelId(id: string): boolean {
  if (typeof id !== 'string' || id.length > MAX_MODEL_ID_LENGTH) return false;
  return { gateway: GATEWAY_ID, openrouter: OPENROUTER_ID, qwen: QWEN_ID }[providerOf(id)].test(id);
}

/** Curated entry (copied), a known OpenRouter entry, or an untested, text-only entry for a custom Gateway ID. */
export function modelOption(id: string, known: ModelOption[] = []): ModelOption {
  const found = [...CURATED_MODELS, ...QWEN_MODELS, ...known].find((m) => m.id === id);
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
