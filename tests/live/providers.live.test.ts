// Live check of OpenRouter and OpenCode Go (spec §7.2.1, A51): the AI SDK engine against the real provider API. Opt-in
// and never part of `pnpm test`: run `pnpm test:live` with OPENROUTER_API_KEY and/or OPENCODE_GO_API_KEY exported (and
// optionally OPENROUTER_MODEL, OPENCODE_GO_MODEL). Each run makes a few small, paid requests. Keys stay in this process:
// they are sent only to their own provider.
import { describe, expect, it } from 'vitest';
import { OPENCODE_GO_MODELS_URL, opencodeGoModels, OPENROUTER_MODELS_URL, openRouterModels, PROVIDERS } from '../../lib/agent/models';
import { aiSdkEngine } from '../../lib/engine/ai-sdk';
import { createGatewayFetch } from '../../lib/engine/gateway-fetch';
import type { EngineEvent, HostToolSpec } from '../../lib/engine/types';
import type { GoFamily, ToolOutcome } from '../../lib/shared/types';

const realFetch = globalThis.fetch;
// A 64x64 PNG: top half red, bottom half blue.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAe0lEQVR4nO3RsQnAAAzEQO+/dDJEiuOJwL3+8D130+cXBBg/vyDA+PkFAcbPLwgwfn5BgPHzCwKMn18QYPz8ggDj5xcEGD+/IMD4+QVfAXpAP9D5ADofQOcD6HwAnQ+g8wF0PoDOB9D5ADofQOcD6HwAnQ+g8wF0/veAF7js8OKpNfm9AAAAAElFTkSuQmCC';


async function run(provider: 'openrouter' | 'opencode-go', key: string, model: string, api?: GoFamily) {
  const calls: string[] = [];
  const tools: HostToolSpec[] = [
    {
      name: 'get_secret_word',
      description: 'Returns the secret word the user asked about.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => (calls.push('get_secret_word'), { status: 'success', summary: 'The secret word is PELICAN.' }),
    },
    {
      name: 'capture_page',
      description: 'Returns a screenshot of the page as an image.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => (calls.push('capture_page'), { status: 'success', summary: 'Captured.', images: [{ mimeType: 'image/png', data: PNG }] } as ToolOutcome),
    },
  ];
  const conversation = await aiSdkEngine.createConversation({
    route: { provider, model, api, maxOutputTokens: 4_096 },
    apiKey: key,
    instructions: 'You are a test agent. Use the tools when asked. Answer in one short sentence.',
    tools,
    imageInput: true,
    providerLabel: PROVIDERS[provider].label,
    fetch: createGatewayFetch({ origin: PROVIDERS[provider].origin }),
  });
  try {
    const turn = conversation.startTurn(
      'Call get_secret_word, then call capture_page, then tell me the secret word and the colours you see in the screenshot.',
      new AbortController().signal,
    );
    let text = '';
    for await (const e of turn.events as AsyncIterable<EngineEvent>) if (e.type === 'text') text += e.delta;
    const result = await turn.result;
    return { text, result, calls };
  } finally {
    await conversation.close();
  }
}

/** A supported OpenRouter model from its live list: a Gemini Flash if there is one, else the first. */
async function defaultOpenRouterModel(): Promise<string> {
  const response = await realFetch(`${OPENROUTER_MODELS_URL}?supported_parameters=tools&input_modalities=image`);
  const ids = openRouterModels(await response.json()).map((m) => m.id.slice('openrouter:'.length));
  return ids.find((id) => /gemini.*flash/i.test(id) && !id.endsWith(':free')) ?? ids[0]!;
}

/** An image-capable OpenCode Go model from the live catalog: OPENCODE_GO_MODEL if set, else the first listed. */
async function defaultGoModel(): Promise<{ model: string; api?: GoFamily }> {
  const response = await realFetch(OPENCODE_GO_MODELS_URL);
  const models = opencodeGoModels(await response.json()).filter((m) => m.image);
  const id = process.env.OPENCODE_GO_MODEL ? `opencode-go:${process.env.OPENCODE_GO_MODEL}` : models[0]!.id;
  return { model: id.slice('opencode-go:'.length), api: models.find((m) => m.id === id)?.api };
}

describe('live providers', () => {
  const or = process.env.OPENROUTER_API_KEY;
  const go = process.env.OPENCODE_GO_API_KEY;

  it.skipIf(!or)('OpenRouter: a tool call round trip and a screenshot the model can see', async () => {
    const model = process.env.OPENROUTER_MODEL ?? (await defaultOpenRouterModel());
    console.log('[live] OpenRouter model:', model);
    const r = await run('openrouter', or!, model);
    console.log('[live] OpenRouter:', JSON.stringify({ calls: r.calls, stop: r.result.stopReason, usage: r.result.usage, text: r.text.slice(-300) }));
    expect(r.calls).toEqual(expect.arrayContaining(['get_secret_word', 'capture_page']));
    expect(r.text).toMatch(/pelican/i);
    expect(r.text).toMatch(/red|blue/i);
  }, 180_000);

  it.skipIf(!go)('OpenCode Go: a tool call round trip and a screenshot the model can see', async () => {
    const { model, api } = await defaultGoModel();
    console.log(`[live] OpenCode Go model: ${model} (${api})`);
    const r = await run('opencode-go', go!, model, api);
    console.log('[live] OpenCode Go:', JSON.stringify({ calls: r.calls, stop: r.result.stopReason, usage: r.result.usage, text: r.text.slice(-300) }));
    expect(r.calls).toEqual(expect.arrayContaining(['get_secret_word', 'capture_page']));
    expect(r.text).toMatch(/pelican/i);
    expect(r.text).toMatch(/red|blue/i);
  }, 180_000);
});
