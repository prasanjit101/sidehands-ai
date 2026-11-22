import { describe, expect, it } from 'vitest';
import { CURATED_MODELS, isOpencode, isValidModelId, modelOption, OPENCODE_GO_MODELS, opencodeModels, openRouterModels, providerModelId, providerOf } from '../../lib/agent/models';

describe('isValidModelId', () => {
  it.each(['anthropic/claude-sonnet-5.5', 'openai/gpt-6.1-sol', 'xiaomi/mimo-v2.6-pro-ultraspeed', 'a/b'])(
    'accepts %s',
    (id) => expect(isValidModelId(id)).toBe(true),
  );

  it.each([
    ['empty', ''],
    ['no provider', 'gpt-6'],
    ['empty model', 'openai/'],
    ['empty provider', '/gpt-6'],
    ['two slashes', 'openai/gpt/6'],
    ['whitespace', 'openai/gpt 6'],
    ['leading space', ' openai/gpt-6'],
    ['newline', 'openai/gpt-6\nx'],
    ['env injection', 'openai/gpt-6=FX_GATEWAY_CHAT_URL'],
    ['NUL', 'openai/gpt-6\u0000x'],
    ['path traversal start', 'openai/../x'],
    ['URL', 'https://evil.example/model'],
    ['too long', `openai/${'a'.repeat(200)}`],
  ])('rejects %s', (_label, id) => expect(isValidModelId(id)).toBe(false));
});

describe('curated models', () => {
  it('are a short list of valid, unique, tested IDs', () => {
    expect(CURATED_MODELS.length).toBeGreaterThanOrEqual(4);
    expect(CURATED_MODELS.length).toBeLessThanOrEqual(6);
    expect(new Set(CURATED_MODELS.map((m) => m.id)).size).toBe(CURATED_MODELS.length);
    for (const m of CURATED_MODELS) {
      expect(isValidModelId(m.id)).toBe(true);
      expect(m.tested).toBe(true);
    }
  });

  it('include at least one image-capable and one text-only model', () => {
    expect(CURATED_MODELS.some((m) => m.image)).toBe(true);
    expect(CURATED_MODELS.some((m) => !m.image)).toBe(true);
  });
});

describe('modelOption', () => {
  it('returns curated data for a curated ID', () => {
    const curated = CURATED_MODELS[0]!;
    expect(modelOption(curated.id)).toEqual(curated);
  });

  it('marks a custom ID untested and text-only', () => {
    expect(modelOption('mistral/mistral-large-4')).toEqual({
      id: 'mistral/mistral-large-4',
      label: 'mistral/mistral-large-4',
      image: false,
      tested: false,
      provider: 'gateway',
    });
  });

  it('cannot be used to alter the curated list', () => {
    const curated = CURATED_MODELS[0]!;
    const option = modelOption(curated.id);
    option.image = !option.image;
    option.tested = false;
    expect(modelOption(curated.id)).toEqual(curated);
  });
});

describe('provider model IDs (spec §7.2)', () => {
  it.each(['openrouter:qwen/qwen3-vl-235b-a22b-instruct', 'openrouter:google/gemini-3-flash:free', 'opencode:kimi-k3', 'opencode-go:kimi-k3'])('accepts %s', (id) =>
    expect(isValidModelId(id)).toBe(true),
  );

  it.each([
    ['an OpenRouter ID without a vendor', 'openrouter:gpt-6'],
    ['an empty OpenRouter ID', 'openrouter:'],
    ['an OpenCode ID with a slash', 'opencode:kimi/k3'],
    ['an empty OpenCode ID', 'opencode:'],
    ['an OpenCode ID with a vendor', 'opencode:vendor/kimi-k3'],
    ['a Go ID with a vendor', 'opencode-go:vendor/kimi-k3'],
    ['an unknown prefix', 'anthropic:claude'],
    ['a header injection', 'opencode:kimi-k3\r\nx-evil: 1'],
    ['an env injection', 'openrouter:a/b=FX_GATEWAY_CHAT_URL'],
  ])('rejects %s', (_label, id) => expect(isValidModelId(id)).toBe(false));

  it('names the provider and its own model ID', () => {
    expect([providerOf('openrouter:a/b:free'), providerModelId('openrouter:a/b:free')]).toEqual(['openrouter', 'a/b:free']);
    expect([providerOf('opencode:kimi-k3'), providerModelId('opencode:kimi-k3')]).toEqual(['opencode', 'kimi-k3']);
    expect([providerOf('opencode-go:kimi-k3'), providerModelId('opencode-go:kimi-k3')]).toEqual(['opencode-go', 'kimi-k3']);
    expect([providerOf('anthropic/claude-sonnet-5.5'), providerModelId('anthropic/claude-sonnet-5.5')]).toEqual(['gateway', 'anthropic/claude-sonnet-5.5']);
  });

  it('keeps the two OpenCode plans apart', () => {
    for (const p of ['opencode', 'opencode-go'] as const) expect(providerOf(`${p}:model`)).toBe(p);
    expect(isOpencode('opencode')).toBe(true);
    expect(isOpencode('opencode-go')).toBe(true);
    expect([isOpencode('gateway'), isOpencode('openrouter')]).toEqual([false, false]);
  });
});

describe('openRouterModels', () => {
  const model = (id: string, input: string[], params: string[], extra: Record<string, unknown> = {}) => ({
    id,
    name: `Name of ${id}`,
    context_length: 200_000,
    architecture: { input_modalities: input, output_modalities: ['text'] },
    supported_parameters: params,
    top_provider: { max_completion_tokens: 32_000 },
    ...extra,
  });

  it('keeps only models that take text and images, return text, and call tools', () => {
    const out = openRouterModels({
      data: [
        model('z-ai/vision-tools', ['text', 'image'], ['tools', 'tool_choice']),
        model('a/text-only', ['text'], ['tools']),
        model('a/vision-no-tools', ['text', 'image'], ['temperature']),
        model('a/image-only', ['image'], ['tools']),
        model('a/image-out', ['text', 'image'], ['tools'], { architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] } }),
        model('bad id with space/x', ['text', 'image'], ['tools']),
        { id: 42 },
        null,
        model('b/vision:free', ['text', 'image', 'file'], ['tools'], { context_length: -1, top_provider: null, name: '' }),
      ],
    });
    expect(out).toEqual([
      { id: 'openrouter:b/vision:free', label: 'b/vision:free', image: true, tested: false, provider: 'openrouter', contextWindow: undefined, maxOutput: 16_384 },
      { id: 'openrouter:z-ai/vision-tools', label: 'Name of z-ai/vision-tools', image: true, tested: false, provider: 'openrouter', contextWindow: 200_000, maxOutput: 16_384 },
    ]);
  });

  it("caps the output reservation at 16,384 tokens, a model's larger maximum notwithstanding (OpenRouter reserves credit for it)", () => {
    const big = { data: [model('a/big', ['text', 'image'], ['tools'], { top_provider: { max_completion_tokens: 128_000 } })] };
    expect(openRouterModels(big)[0]!.maxOutput).toBe(16_384);
  });

  it('returns nothing for a malformed response', () => {
    for (const bad of [null, {}, { data: 'x' }, 'text']) expect(openRouterModels(bad)).toEqual([]);
  });
});

describe('opencodeModels', () => {
  /** One Console catalog entry, shaped like opencode.ai/inference/v1/models. */
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `Name of ${id}`,
    modalities: { input: ['text', 'image/png'], output: ['text'] },
    capabilities: { tools: { supported: true } },
    limit: { context: 200_000, output: 64_000 },
    api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/openai/v1' } },
    cost: { text: { output: { price: 3 } } },
    ...extra,
  });
  const input = (modalities: unknown) => ({ modalities: { input: modalities, output: ['text'] } });

  it('keeps only models that take text and images, call tools, and speak chat completions natively', () => {
    const out = opencodeModels(
      {
        data: [
          entry('z-vision-tools'),
          entry('a-text-only', input(['text'])),
          entry('a-no-tools', { capabilities: { tools: { supported: false } } }),
          entry('a-image-only', input(['image/png'])),
          entry('a-image-out', { modalities: { input: ['text', 'image/png'], output: ['image/png'] } }),
          entry('a-native-messages', { api: { messages: { base_url: 'https://opencode.ai/inference/anthropic/v1' } } }),
          entry('a-native-responses', { api: { responses: { base_url: 'https://opencode.ai/inference/openai/v1' } } }),
          entry('bad id/with slash'),
          { id: 42 },
          null,
          entry('b-fallback', { limit: null, name: '  ' }),
        ],
      },
      'opencode',
    );
    expect(out).toEqual([
      { id: 'opencode:b-fallback', label: 'b-fallback', image: true, tested: false, provider: 'opencode', contextWindow: undefined, maxOutput: 32_768 },
      { id: 'opencode:z-vision-tools', label: 'Name of z-vision-tools', image: true, tested: false, provider: 'opencode', contextWindow: 200_000, maxOutput: 32_768 },
    ]);
  });

  it('drops free-tier models: other clients get 403 for them, Go included', () => {
    const paid = entry('deepseek-v4.1-flash', { cost: { text: { output: { price: 3 } } } });
    const catalog = { data: [paid, entry('free', { cost: { text: { output: { price: 0 } } } })] };
    expect(opencodeModels(catalog, 'opencode').map((m) => m.id)).toEqual(['opencode:deepseek-v4.1-flash']);
    expect(opencodeModels(catalog, 'opencode-go').map((m) => m.id)).toEqual(['opencode-go:deepseek-v4.1-flash']);
  });

  it("caps the output at 32,768 tokens and keeps each plan's own ID prefix", () => {
    const big = { data: [entry('kimi-k3', { limit: { context: 1_000_000, output: 384_000 } })] };
    expect(opencodeModels(big, 'opencode')[0]).toMatchObject({ id: 'opencode:kimi-k3', maxOutput: 32_768 });
    expect(opencodeModels(big, 'opencode-go')[0]).toMatchObject({ id: 'opencode-go:kimi-k3', provider: 'opencode-go' });
  });

  it('offers Go the shortlist only, as tested models, while pay-as-you-go keeps the whole catalog', () => {
    const data = [...OPENCODE_GO_MODELS.map((id) => entry(id)), entry('glm-5.3'), entry('kimi-k9')];
    const go = opencodeModels({ data }, 'opencode-go');
    expect(go.map((m) => m.id)).toEqual([...OPENCODE_GO_MODELS].sort().map((id) => `opencode-go:${id}`));
    expect(go.every((m) => m.tested && m.provider === 'opencode-go')).toBe(true);
    expect(opencodeModels({ data }, 'opencode').map((m) => m.id)).toHaveLength(data.length);
  });

  it('shortlists five distinct Go models, DeepSeek V4.1 Flash among them', () => {
    expect(OPENCODE_GO_MODELS).toHaveLength(5);
    expect(new Set(OPENCODE_GO_MODELS).size).toBe(5);
    expect(OPENCODE_GO_MODELS).toContain('deepseek-v4.1-flash');
  });

  it('returns nothing for a malformed response', () => {
    for (const bad of [null, {}, { data: 'x' }, 'text']) expect(opencodeModels(bad, 'opencode')).toEqual([]);
  });
});
