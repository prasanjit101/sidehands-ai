import { describe, expect, it } from 'vitest';
import { CURATED_MODELS, isValidModelId, modelOption } from '../../lib/agent/models';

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
