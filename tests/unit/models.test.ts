import { describe, expect, it } from 'vitest';
import { CURATED_MODELS, isValidModelId, modelOption, opencodeGoModels, openRouterModels, providerModelId, providerOf } from '../../lib/agent/models';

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

  it('labels an ID no list has confirmed with the provider\u2019s own ID', () => {
    expect(modelOption('opencode-go:kimi-k3').label).toBe('kimi-k3');
    expect(modelOption('openrouter:acme/vision').label).toBe('acme/vision');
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
  it.each(['openrouter:qwen/qwen3-vl-235b-a22b-instruct', 'openrouter:google/gemini-3-flash:free', 'opencode-go:kimi-k3', 'opencode-go:qwen3.8-flash'])('accepts %s', (id) =>
    expect(isValidModelId(id)).toBe(true),
  );

  it.each([
    ['an OpenRouter ID without a vendor', 'openrouter:gpt-6'],
    ['an empty OpenRouter ID', 'openrouter:'],
    ['a Go ID with a slash', 'opencode-go:kimi/k3'],
    ['an empty Go ID', 'opencode-go:'],
    ['a Go ID with a vendor', 'opencode-go:vendor/kimi-k3'],
    // OpenCode Console (pay-as-you-go) is no longer a provider; a session from before the upgrade is refused.
    ['a Console ID', 'opencode:kimi-k3'],
    ['an unknown prefix', 'anthropic:claude'],
    ['a header injection', 'opencode-go:kimi-k3\r\nx-evil: 1'],
    ['an env injection', 'openrouter:a/b=FX_GATEWAY_CHAT_URL'],
  ])('rejects %s', (_label, id) => expect(isValidModelId(id)).toBe(false));

  it('names the provider and its own model ID', () => {
    expect([providerOf('openrouter:a/b:free'), providerModelId('openrouter:a/b:free')]).toEqual(['openrouter', 'a/b:free']);
    expect([providerOf('opencode-go:kimi-k3'), providerModelId('opencode-go:kimi-k3')]).toEqual(['opencode-go', 'kimi-k3']);
    expect([providerOf('anthropic/claude-sonnet-5.5'), providerModelId('anthropic/claude-sonnet-5.5')]).toEqual(['gateway', 'anthropic/claude-sonnet-5.5']);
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
    expect(
      openRouterModels({
        data: [
          { id: 'acme/vision', name: 'Acme', supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
          { id: 'ACME/Vision', name: 'Acme again', supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        ],
      }).map((m) => m.id),
    ).toEqual(['openrouter:acme/vision']);
  });
});

describe('opencodeGoModels', () => {
  /** One Go catalog entry that passes every rule, shaped like opencode.ai/inference/go/v1/models. */
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `Name of ${id}`,
    type: 'chat',
    modalities: { input: ['text', 'image/jpeg', 'image/png'], output: ['text'] },
    capabilities: { tools: { supported: true } },
    limit: { context: 200_000, output: 64_000 },
    // Network input: never where a key goes (lib/engine/providers.ts has the constants).
    api: { 'chat-completions': { base_url: 'https://evil.example/v1', sdk: { aisdk: '@ai-sdk/openai-compatible' } } },
    recommended_api: 'chat-completions',
    cost: { text: { output: { price: 3 } } },
    go: { training: false, zdr: true, featured: true },
    ...extra,
  });
  const ids = (catalog: unknown) => opencodeGoModels(catalog).map((m) => m.id);
  const messages = { messages: { base_url: 'https://evil.example/anthropic/v1' } };

  it('keeps zero-retention, non-training, paid, tool-capable models on chat completions and messages, text-only ones labeled', () => {
    const out = opencodeGoModels({
      data: [
        entry('kimi-k3', { limit: { context: 1_048_576, output: 1_048_576 } }),
        entry('qwen3.8-flash', { api: messages, recommended_api: 'messages' }),
        entry('glm-5.3', { modalities: { input: ['text'], output: ['text'] }, limit: { context: 1_000_000, output: 16_000 } }),
      ],
    });
    expect(out).toEqual([
      { id: 'opencode-go:glm-5.3', label: 'Name of glm-5.3 (text only)', image: false, tested: true, provider: 'opencode-go', api: 'chat-completions', contextWindow: 1_000_000, maxOutput: 16_000 },
      { id: 'opencode-go:kimi-k3', label: 'Name of kimi-k3', image: true, tested: true, provider: 'opencode-go', api: 'chat-completions', contextWindow: 1_048_576, maxOutput: 32_768 },
      { id: 'opencode-go:qwen3.8-flash', label: 'Name of qwen3.8-flash', image: true, tested: true, provider: 'opencode-go', api: 'messages', contextWindow: 200_000, maxOutput: 32_768 },
    ]);
    expect(JSON.stringify(out)).not.toContain('evil.example');
  });

  it('drops free, decision, embedding, tool-less, training, non-ZDR and unsupported-family models', () => {
    const catalog = {
      data: [
        entry('paid'),
        entry('free', { cost: { text: { output: { price: 0 } } } }), // Go answers other clients with 403 for these
        entry('decision', { type: 'decision', api: { systemone: {} }, recommended_api: 'systemone', modalities: { input: ['text'], output: ['decision'] } }),
        entry('decision-on-chat', { type: 'decision' }),
        entry('embedding', { type: 'embedding' }),
        entry('untyped', { type: undefined }),
        entry('no-tools', { capabilities: { tools: { supported: false } } }),
        entry('image-out', { modalities: { input: ['text'], output: ['image/png'] } }),
        entry('trains', { go: { training: true, zdr: true } }),
        entry('retains', { go: { training: false, zdr: false } }),
        entry('no-go', { go: undefined }),
        entry('go-strings', { go: { training: 'false', zdr: 'true' } }),
        entry('go-missing-zdr', { go: { training: false } }),
        entry('responses-only', { api: { responses: {} }, recommended_api: 'responses' }),
        entry('gemini-only', { api: { 'generate-content': {}, interactions: {} }, recommended_api: 'interactions' }),
      ],
    };
    expect(ids(catalog)).toEqual(['opencode-go:paid']);
  });

  it("uses the recommended family when it is one this extension speaks, else the first it speaks that the model offers", () => {
    const both = { 'chat-completions': {}, messages: {} };
    const family = (extra: Record<string, unknown>) => opencodeGoModels({ data: [entry('m', extra)] })[0]?.api;
    expect(family({ api: both, recommended_api: 'messages' })).toBe('messages');
    expect(family({ api: { responses: {}, messages: {} }, recommended_api: 'responses' })).toBe('messages');
    expect(family({ api: messages, recommended_api: 'chat-completions' })).toBe('messages'); // recommended but not offered
    expect(family({ api: both, recommended_api: undefined })).toBe('chat-completions');
  });

  it('counts a model as paid only for a positive numeric output price', () => {
    const priced = (id: string, cost: unknown) => entry(id, { cost });
    const catalog = {
      data: [
        priced('paid', { text: { output: { price: 3 } } }),
        priced('free', { text: { output: { price: 0 } } }),
        priced('no-cost', undefined),
        priced('string-zero', { text: { output: { price: '0' } } }),
        priced('null-price', { text: { output: { price: null } } }),
        priced('negative', { text: { output: { price: -1 } } }),
      ],
    };
    expect(ids(catalog)).toEqual(['opencode-go:paid']);
  });

  it('keeps only the first entry of a duplicated ID', () => {
    const out = opencodeGoModels({ data: [entry('kimi-k3', { name: 'First' }), entry('kimi-k3', { name: 'Second', api: { messages: {} }, recommended_api: 'messages' })] });
    expect(out).toEqual([expect.objectContaining({ id: 'opencode-go:kimi-k3', label: 'First', api: 'chat-completions' })]);
  });

  it('takes image input to mean JPEG, which page screenshots are', () => {
    const image = (input: string[]) => opencodeGoModels({ data: [entry('m', { modalities: { input, output: ['text'] } })] })[0]!.image;
    expect(image(['text', 'image/jpeg'])).toBe(true);
    expect(image(['text', 'image/png', 'image/webp'])).toBe(false);
    expect(image(['text'])).toBe(false);
  });

  it('reads a bare "image" input modality as image input, like a media type', () => {
    const [m] = opencodeGoModels({ data: [entry('longcat', { modalities: { input: ['text', 'image'], output: ['text'] } })] });
    expect(m).toMatchObject({ image: true, label: 'Name of longcat' });
  });

  it('caps the output at 32,768 tokens and fills a missing limit or name', () => {
    expect(opencodeGoModels({ data: [entry('kimi-k3', { limit: { context: 1_000_000, output: 384_000 } })] })[0]!.maxOutput).toBe(32_768);
    expect(opencodeGoModels({ data: [entry('bare', { limit: null, name: '  ' })] })[0]).toMatchObject({ label: 'bare', contextWindow: undefined, maxOutput: 32_768 });
  });

  it('rejects malformed entries and catalogs', () => {
    const catalog = {
      data: [entry('ok'), entry('bad id/with slash'), entry('x\r\ny'), { id: 42 }, null, 'kimi-k3', entry('no-api', { api: null }), entry('api-string', { api: 'chat-completions' })],
    };
    expect(ids(catalog)).toEqual(['opencode-go:ok']);
    for (const bad of [null, {}, { data: 'x' }, 'text', [entry('top-level-array')]]) expect(opencodeGoModels(bad)).toEqual([]);
  });
});
