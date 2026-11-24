// The AI SDK model for a session's provider (spec §7.2, §7.2.1). Every provider gets the destination-restricted
// transport for its own origin (lib/engine/gateway-fetch.ts), so a key can only reach the provider it belongs to.

import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createGateway, type LanguageModel } from 'ai';
import type { ModelRoute } from './types';

/**
 * Go's inference URLs, one per API family. Constants on purpose: the catalog's `base_url` is network input and is
 * never used to decide where a key goes (spec §13).
 */
const GO_BASE = {
  'chat-completions': 'https://opencode.ai/inference/go/openai/v1',
  messages: 'https://opencode.ai/inference/go/anthropic/v1',
} as const;

/**
 * `sessionId`: OpenCode Go requires a stable `x-opencode-session` per conversation (it routes and caches by it).
 */
export function languageModel(route: ModelRoute, apiKey: string, fetch: typeof globalThis.fetch, sessionId = ''): LanguageModel {
  switch (route.provider) {
    case 'gateway':
      return createGateway({ apiKey, fetch })(route.model);
    case 'openrouter':
      return createOpenRouter({ apiKey, fetch, compatibility: 'strict', headers: { 'X-OpenRouter-Title': 'Gentic Browser AI' } }).chat(route.model);
    case 'opencode-go': {
      const headers = { 'x-opencode-session': sessionId };
      // Go documents `Authorization: Bearer` for every family; `authToken` sends that instead of Anthropic's x-api-key.
      if (route.api === 'messages') return createAnthropic({ baseURL: GO_BASE.messages, authToken: apiKey, fetch, headers })(route.model);
      return createOpenAICompatible({ name: 'opencode-go', baseURL: GO_BASE['chat-completions'], apiKey, fetch, headers, includeUsage: true })(route.model);
    }
  }
}
