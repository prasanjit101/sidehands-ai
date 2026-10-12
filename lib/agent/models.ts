// Curated Gateway models and custom-ID validation (spec §2, §7.2).

import type { ModelOption } from '../shared/types';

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
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', image: true, tested: true },
  { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', image: true, tested: true },
  { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', image: true, tested: true },
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5', image: true, tested: true },
  { id: 'zai/glm-5.3', label: 'GLM 5.3 (text only)', image: false, tested: true },
];

const MAX_MODEL_ID_LENGTH = 128;
// One "provider/model" pair. The ID reaches fx as an environment entry and a request header, so
// whitespace, "=", NUL, and control characters are rejected outright.
const MODEL_ID = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i;

export function isValidModelId(id: string): boolean {
  return typeof id === 'string' && id.length <= MAX_MODEL_ID_LENGTH && MODEL_ID.test(id);
}

/** Curated entry (copied), or an untested, text-only entry for a custom ID. */
export function modelOption(id: string): ModelOption {
  const curated = CURATED_MODELS.find((m) => m.id === id);
  return curated ? { ...curated } : { id, label: id, image: false, tested: false };
}
