// Live check of the OpenRouter and OpenCode routes (spec §7.2.1, A51): the real libfx core, our translation, and the
// real provider API. Opt-in and never part of `pnpm test`: run `pnpm test:live` with OPENROUTER_API_KEY and/or
// OPENCODE_API_KEY exported (and optionally OPENROUTER_MODEL, OPENCODE_MODEL, and OPENCODE_GO=1 for the Go endpoint).
// Each run makes a few small, paid requests. Keys stay in this process: they are sent only as the Authorization header
// to their own provider.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_URLS, OPENCODE_MODELS_URL, opencodeModels, OPENROUTER_MODELS_URL, openRouterModels, PROVIDERS } from '../../lib/agent/models';
import { fxEngine } from '../../lib/engine/fx';
import { createGatewayFetch } from '../../lib/engine/gateway-fetch';
import { createRouteFetch } from '../../lib/engine/route-fetch';
import type { EngineEvent, HostToolSpec } from '../../lib/engine/types';
import type { ToolOutcome } from '../../lib/shared/types';

const wasm = await readFile(resolve('node_modules/libfx/fx-core.wasm'));
const realFetch = globalThis.fetch;
// A 64x64 PNG: top half red, bottom half blue.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAe0lEQVR4nO3RsQnAAAzEQO+/dDJEiuOJwL3+8D130+cXBBg/vyDA+PkFAcbPLwgwfn5BgPHzCwKMn18QYPz8ggDj5xcEGD+/IMD4+QVfAXpAP9D5ADofQOcD6HwAnQ+g8wF0PoDOB9D5ADofQOcD6HwAnQ+g8wF0/veAF7js8OKpNfm9AAAAAElFTkSuQmCC';

afterEach(() => vi.unstubAllGlobals());

/** The real network, except the packaged WASM, which the fake extension URL can't reach. */
function network() {
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input).endsWith('/fx-core.wasm') ? Promise.resolve(new Response(wasm)) : realFetch(input, init),
  );
}

async function run(provider: 'openrouter' | 'opencode' | 'opencode-go', key: string, model: string) {
  network();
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
  const conversation = await fxEngine.createConversation({
    modelId: `${provider}:${model}`,
    apiKey: key,
    instructions: 'You are a test agent. Use the tools when asked. Answer in one short sentence.',
    tools,
    providerLabel: PROVIDERS[provider].label,
    fetch: createRouteFetch(
      { label: PROVIDERS[provider].label, chatUrl: CHAT_URLS[provider], model, catalogId: `${provider}:${model}`, maxOutput: 4_096, dialect: provider === 'openrouter' ? 'openrouter' : 'opencode' },
      createGatewayFetch({ origin: PROVIDERS[provider].origin }),
    ),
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

/** A supported OpenCode model from Console's live catalog: the first one listed, unless OPENCODE_MODEL says otherwise. */
async function defaultOpencodeModel(provider: 'opencode' | 'opencode-go'): Promise<string> {
  const response = await realFetch(OPENCODE_MODELS_URL);
  const models = opencodeModels(await response.json(), provider);
  return process.env.OPENCODE_MODEL ?? models[0]!.id.slice(`${provider}:`.length);
}

describe('live providers', () => {
  const or = process.env.OPENROUTER_API_KEY;
  const oc = process.env.OPENCODE_API_KEY;
  const ocProvider = process.env.OPENCODE_GO ? ('opencode-go' as const) : ('opencode' as const);

  it.skipIf(!or)('OpenRouter: a tool call round trip and a screenshot the model can see', async () => {
    const model = process.env.OPENROUTER_MODEL ?? (await defaultOpenRouterModel());
    console.log('[live] OpenRouter model:', model);
    const r = await run('openrouter', or!, model);
    console.log('[live] OpenRouter:', JSON.stringify({ calls: r.calls, stop: r.result.stopReason, usage: r.result.usage, text: r.text.slice(-300) }));
    expect(r.calls).toEqual(expect.arrayContaining(['get_secret_word', 'capture_page']));
    expect(r.text).toMatch(/pelican/i);
    expect(r.text).toMatch(/red|blue/i);
  }, 180_000);

  it.skipIf(!oc)('OpenCode: a tool call round trip and a screenshot the model can see', async () => {
    const model = await defaultOpencodeModel(ocProvider);
    console.log(`[live] OpenCode (${ocProvider}) model:`, model);
    const r = await run(ocProvider, oc!, model);
    console.log('[live] OpenCode:', JSON.stringify({ calls: r.calls, stop: r.result.stopReason, usage: r.result.usage, text: r.text.slice(-300) }));
    expect(r.calls).toEqual(expect.arrayContaining(['get_secret_word', 'capture_page']));
    expect(r.text).toMatch(/pelican/i);
    expect(r.text).toMatch(/red|blue/i);
  }, 180_000);
});
