// fx's Gateway calls answered by an OpenAI-compatible provider (lib/engine/route-fetch.ts): what reaches the provider,
// what fx gets back, and how provider errors are reported (spec §7.2, §13).
import { describe, expect, it, vi } from 'vitest';
import { createGatewayFetch } from '../../lib/engine/gateway-fetch';
import { createRouteFetch, providerStatus, type ProviderRoute } from '../../lib/engine/route-fetch';

const GATEWAY_CHAT = 'https://ai-gateway.vercel.sh/v4/ai/language-model';
const CATALOG = 'https://ai-gateway.vercel.sh/coding-agent/v1/models';
const ROUTE: ProviderRoute = {
  label: 'OpenRouter',
  chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
  model: 'qwen/qwen3-vl-plus',
  catalogId: 'openrouter:qwen/qwen3-vl-plus',
  contextWindow: 262_144,
  maxOutput: 32_768,
  dialect: 'openrouter',
  extraHeaders: { 'X-OpenRouter-Title': 'Gentic Browser AI' },
};
const CALL = { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], toolChoice: { type: 'auto' } };
const fxInit = (body: unknown = CALL) => ({
  method: 'POST',
  headers: { authorization: 'Bearer sk-or-SECRET', 'ai-language-model-id': ROUTE.catalogId, 'x-session-id': 'S', 'http-referer': 'https://github.com/vercel-labs/fx' },
  body: new TextEncoder().encode(JSON.stringify(body)),
});
const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const partsOf = async (r: Response) =>
  (await r.text())
    .split('\n\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);

function provider(respond: (req: { url: string; init: RequestInit; body: Record<string, unknown> }) => Response) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const send = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init, body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    return respond(call);
  });
  return { send: send as unknown as typeof fetch, calls };
}

describe('createRouteFetch', () => {
  it('lists the session model as tool- and image-capable with its limits, without a network request', async () => {
    const p = provider(() => new Response('unexpected'));
    const r = await createRouteFetch(ROUTE, p.send)(CATALOG, { method: 'GET', headers: { authorization: 'Bearer x' } });
    expect(await r.json()).toEqual({
      object: 'list',
      data: [{ id: ROUTE.catalogId, type: 'language', name: ROUTE.model, tags: ['tool-use', 'vision', 'file-input'], context_window: 262_144, max_tokens: 32_768 }],
    });
    expect(p.calls).toHaveLength(0);
  });

  it("sends a translated chat request with fx's key and our headers only, and streams back Gateway parts", async () => {
    const p = provider(() => sse([{ choices: [{ delta: { content: 'Hi' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }, '[DONE]']));
    const r = await createRouteFetch(ROUTE, p.send)(GATEWAY_CHAT, fxInit());
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.url).toBe(ROUTE.chatUrl);
    expect(p.calls[0]!.init.headers).toEqual({ 'X-OpenRouter-Title': 'Gentic Browser AI', authorization: 'Bearer sk-or-SECRET', 'content-type': 'application/json', accept: 'text/event-stream' });
    expect(p.calls[0]!.body).toMatchObject({ model: 'qwen/qwen3-vl-plus', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    expect((await partsOf(r)).map((x) => x.type)).toEqual(['stream-start', 'text-start', 'text-delta', 'text-end', 'finish']);
  });

  it("forwards fx's session id under the provider's own header, and only for routes that ask for one", async () => {
    const p = provider(() => sse([{ choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]']));
    const opencode: ProviderRoute = {
      label: 'OpenCode Go',
      chatUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
      model: 'kimi-k3',
      catalogId: 'opencode-go:kimi-k3',
      dialect: 'opencode',
      sessionHeader: 'x-opencode-session',
    };
    const send = createRouteFetch(opencode, p.send);
    await (await send(GATEWAY_CHAT, fxInit())).text();
    expect(p.calls[0]!.init.headers).toEqual({ 'x-opencode-session': 'S', authorization: 'Bearer sk-or-SECRET', 'content-type': 'application/json', accept: 'text/event-stream' });
    expect(p.calls[0]!.body).toMatchObject({ stream_options: { include_usage: true } }); // the OpenCode dialect

    // Without fx's own header there is nothing to forward, and the request still goes out.
    await (await send(GATEWAY_CHAT, { ...fxInit(), headers: { authorization: 'Bearer k' } })).text();
    expect(p.calls[1]!.init.headers).not.toHaveProperty('x-opencode-session');
  });

  it('reports a provider error as its HTTP status with a clipped message, never the request', async () => {
    const p = provider(() => Response.json({ error: { code: 402, message: 'Insufficient credits. '.repeat(40) } }, { status: 402 }));
    const r = await createRouteFetch(ROUTE, p.send)(GATEWAY_CHAT, fxInit());
    expect(r.status).toBe(402);
    const body = (await r.json()) as { error: { message: string } };
    expect(body.error.message.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(body)).not.toContain('sk-or-SECRET');
  });

  it('answers an error that arrives as the first stream event with its status, so fx does not retry it blindly', async () => {
    const p = provider(() => sse([{ error: { code: 429, message: 'Rate limit exceeded' }, choices: [{ delta: {}, finish_reason: 'error' }] }]));
    const r = await createRouteFetch(ROUTE, p.send)(GATEWAY_CHAT, fxInit());
    expect(r.status).toBe(429);
  });

  it("closes the provider's response when fx stops reading, even while the provider is silent", async () => {
    // Like real fetch: aborting the request's signal errors the body and closes the connection. The provider sends one
    // event, then nothing (OpenRouter sends only comments during hidden reasoning).
    let aborted = false;
    const p = provider(({ init }) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`));
          init.signal!.addEventListener('abort', () => ((aborted = true), c.error(init.signal!.reason)));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const r = await createRouteFetch(ROUTE, p.send)(GATEWAY_CHAT, fxInit());
    const reader = r.body!.getReader();
    await reader.read(); // stream-start
    const pending = reader.read(); // waits on the silent provider
    const settled = await Promise.race([reader.cancel().then(() => 'cancelled'), new Promise((r) => setTimeout(r, 500, 'hung'))]);
    expect(settled).toBe('cancelled');
    expect(aborted).toBe(true);
    await pending.catch(() => {});
  });

  // Regression: the translated stream read ahead of fx, so the provider's idle timer ran while fx was not reading.
  it('never times out while fx pauses between reads, through the idle-bounded provider transport', async () => {
    const event = (e: unknown) => new TextEncoder().encode(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
    vi.stubGlobal('fetch', async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(event({ choices: [{ delta: { content: 'a' } }] }));
          await new Promise((r) => setTimeout(r, 150)); // silent while fx is busy elsewhere
          c.enqueue(event({ choices: [{ delta: { content: 'b' } }] }));
          c.enqueue(event({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
          c.enqueue(event('[DONE]'));
          c.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    try {
      const send = createGatewayFetch({ idleMs: 60, origin: new URL(ROUTE.chatUrl).origin });
      const reader = (await createRouteFetch(ROUTE, send)(GATEWAY_CHAT, fxInit())).body!.getReader();
      const text: string[] = [];
      const next = async () => {
        const { value, done } = await reader.read();
        if (done) return null;
        const part = JSON.parse(new TextDecoder().decode(value).slice(6)) as { type: string; delta?: string };
        if (part.type === 'text-delta') text.push(part.delta!);
        return part;
      };
      while ((await next())?.type !== 'text-delta');
      await new Promise((r) => setTimeout(r, 300)); // fx is not reading
      while (await next());
      expect(text.join('')).toBe('ab');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads at most 16 KiB of a provider's error body", async () => {
    let pulled = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(64 * 1024).fill(0x61));
      },
    });
    const p = provider(() => new Response(huge, { status: 500 }));
    const r = await createRouteFetch(ROUTE, p.send)(GATEWAY_CHAT, fxInit());
    expect(r.status).toBe(500);
    expect(pulled).toBeLessThanOrEqual(3);
  });

  it('refuses a request it cannot translate (a non-image file) without contacting the provider', async () => {
    const p = provider(() => new Response('unexpected'));
    const pdf = { prompt: [{ role: 'user', content: [{ type: 'file', mediaType: 'application/pdf', data: { type: 'data', data: 'AA' } }] }] };
    const r = await createRouteFetch(ROUTE, p.send)(GATEWAY_CHAT, fxInit(pdf));
    expect(r.status).toBe(400);
    expect(p.calls).toHaveLength(0);
  });

  it('passes every other request to the restricted transport, which decides', async () => {
    const p = provider(() => new Response('asset'));
    const route = createRouteFetch(ROUTE, p.send);
    await route('https://ai-gateway.vercel.sh/v1/credits', { method: 'GET' });
    await route('chrome-extension://abc/fx-core.wasm');
    expect(p.calls.map((c) => c.url)).toEqual(['https://ai-gateway.vercel.sh/v1/credits', 'chrome-extension://abc/fx-core.wasm']);
  });
});

describe('providerStatus', () => {
  it('treats an exhausted quota as out of credits and an over-long prompt as too large', () => {
    expect(providerStatus(429, { code: 'insufficient_quota', message: 'Your balance is exhausted.' })).toBe(402);
    expect(providerStatus(429, { message: 'Requests rate limit exceeded' })).toBe(429);
    expect(providerStatus(400, { message: "This model's maximum context length is 262144 tokens" })).toBe(413);
    expect(providerStatus(400, { message: 'Range of input length should be [1, 991808]' })).toBe(413);
    expect(providerStatus(400, { code: 'data_inspection_failed', message: 'Input data may contain inappropriate content.' })).toBe(400);
    expect(providerStatus(401, undefined)).toBe(401);
  });
});
