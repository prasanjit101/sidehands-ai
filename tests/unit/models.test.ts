import { describe, expect, it } from 'vitest';
import { CURATED_MODELS, isValidModelId, modelOption, openRouterModels, providerModelId, providerOf, QWEN_MODELS } from '../../lib/agent/models';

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
  it.each(['openrouter:qwen/qwen3-vl-235b-a22b-instruct', 'openrouter:google/gemini-3-flash:free', 'qwen:qwen3.8-max'])('accepts %s', (id) =>
    expect(isValidModelId(id)).toBe(true),
  );

  it.each([
    ['an OpenRouter ID without a vendor', 'openrouter:gpt-6'],
    ['an empty OpenRouter ID', 'openrouter:'],
    ['a Qwen ID with a slash', 'qwen:qwen/qwen3.8-max'],
    ['an empty Qwen ID', 'qwen:'],
    ['an unknown prefix', 'anthropic:claude'],
    ['a header injection', 'qwen:qwen3.8-max\r\nx-evil: 1'],
    ['an env injection', 'openrouter:a/b=FX_GATEWAY_CHAT_URL'],
  ])('rejects %s', (_label, id) => expect(isValidModelId(id)).toBe(false));

  it('names the provider and its own model ID', () => {
    expect([providerOf('qwen:qwen3.8-max'), providerModelId('qwen:qwen3.8-max')]).toEqual(['qwen', 'qwen3.8-max']);
    expect([providerOf('openrouter:a/b:free'), providerModelId('openrouter:a/b:free')]).toEqual(['openrouter', 'a/b:free']);
    expect([providerOf('anthropic/claude-sonnet-5.5'), providerModelId('anthropic/claude-sonnet-5.5')]).toEqual(['gateway', 'anthropic/claude-sonnet-5.5']);
  });

  it('lists only image-capable Qwen models with valid IDs and known limits', () => {
    expect(QWEN_MODELS.map((m) => m.id)).toContain('qwen:qwen3.8-max');
    for (const m of QWEN_MODELS) {
      expect(isValidModelId(m.id)).toBe(true);
      expect(m).toMatchObject({ provider: 'qwen', image: true });
      expect(m.maxOutput).toBeGreaterThan(0);
    }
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
