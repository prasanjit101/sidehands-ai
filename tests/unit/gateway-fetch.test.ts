import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayFetch, type GatewayRequestInfo } from '../../lib/engine/gateway-fetch';

const GATEWAY = 'https://ai-gateway.vercel.sh/v4/ai/language-model';

/** Stand-in network: records each request and rejects when its signal aborts, like real fetch. */
function stubNetwork(respond: () => Promise<Response> | Response = () => new Response('ok')) {
  const calls: { url: string; init: RequestInit }[] = [];
  const network = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), init });
    return new Promise<Response>((resolve, reject) => {
      const signal = init.signal!;
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      Promise.resolve(respond()).then(resolve, reject);
    });
  });
  vi.stubGlobal('fetch', network);
  return { network, calls };
}

const never = () => new Promise<Response>(() => {});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('createGatewayFetch destinations', () => {
  it.each([
    ['plain http to the Gateway host', 'http://ai-gateway.vercel.sh/v4/ai/language-model'],
    ['lookalike suffix host', 'https://ai-gateway.vercel.sh.evil.com/v4/ai/language-model'],
    ['lookalike prefix host', 'https://evil-ai-gateway.vercel.sh/v4'],
    ['subdomain of the Gateway', 'https://x.ai-gateway.vercel.sh/v4'],
    ['Gateway host in the path', 'https://evil.com/ai-gateway.vercel.sh/v4'],
    ['credentials in the URL', 'https://user:pass@ai-gateway.vercel.sh/v4/ai/language-model'],
    ['username only', 'https://ai-gateway.vercel.sh@evil.com/v4'],
    ['non-default port', 'https://ai-gateway.vercel.sh:8443/v4'],
    ['trailing-dot host', 'https://ai-gateway.vercel.sh./v4'],
    ['another extension', 'chrome-extension://other-extension-id/fx-core.wasm'],
    ['relative URL', '/v4/ai/language-model'],
    ['data URL', 'data:text/plain,hello'],
    ['javascript URL', 'javascript:alert(1)'],
    ['file URL', 'file:///etc/passwd'],
    ['garbage', 'not a url'],
  ])('rejects %s before any network I/O', async (_label, url) => {
    const { network } = stubNetwork();
    const onRequest = vi.fn();
    const gatewayFetch = createGatewayFetch({ onRequest });
    await expect(gatewayFetch(url, { headers: { authorization: 'Bearer sk-secret-key' } })).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(network).not.toHaveBeenCalled();
    expect(onRequest).toHaveBeenCalledWith(expect.objectContaining({ error: 'blocked_destination' }));
    expect(JSON.stringify(onRequest.mock.calls)).not.toMatch(/user:pass|sk-secret-key/);
  });

  // spec §13: a conversation's transport reaches only its own provider, so no key can go to another provider's host.
  it.each([
    ['OpenRouter', 'https://openrouter.ai', ['https://ai-gateway.vercel.sh/v4/ai/language-model', 'https://opencode.ai/inference/openai/v1/chat/completions', 'https://openrouter.ai.evil.com/api/v1/chat/completions']],
    // Both OpenCode plans share one origin; their keys are the same Console key.
    ['OpenCode', 'https://opencode.ai', ['https://ai-gateway.vercel.sh/v4/ai/language-model', 'https://openrouter.ai/api/v1/chat/completions', 'https://opencode.ai.evil.com/inference/openai/v1/chat/completions']],
  ])('a %s transport reaches only its own origin', async (_label, origin, others) => {
    const { network, calls } = stubNetwork();
    const send = createGatewayFetch({ origin });
    for (const url of others) await expect(send(url, { method: 'POST', headers: { authorization: 'Bearer sk-x' } })).rejects.toBeInstanceOf(TypeError);
    expect(network).not.toHaveBeenCalled();
    await send(`${origin}/x`, { method: 'POST' });
    expect(calls[0]).toMatchObject({ init: { redirect: 'error', credentials: 'omit' } });
  });

  it('rejects a Request object aimed at another host', async () => {
    const { network } = stubNetwork();
    await expect(createGatewayFetch()(new Request('https://evil.example/collect'))).rejects.toBeInstanceOf(TypeError);
    expect(network).not.toHaveBeenCalled();
  });

  it('allows the Gateway, refusing redirects and ambient credentials', async () => {
    const { calls } = stubNetwork();
    const response = await createGatewayFetch()(GATEWAY, { method: 'POST', body: '{}' });
    expect(await response.text()).toBe('ok');
    expect(calls[0]).toMatchObject({ url: GATEWAY, init: { method: 'POST', redirect: 'error', credentials: 'omit' } });
  });

  it('allows the default-port spelling and Request objects for the Gateway', async () => {
    const { calls } = stubNetwork();
    await createGatewayFetch()(new URL('https://ai-gateway.vercel.sh:443/coding-agent/v1/models'));
    await createGatewayFetch()(new Request(GATEWAY, { method: 'POST', body: '{}' }));
    expect(calls).toHaveLength(2);
  });

  it("allows the extension's own packaged assets", async () => {
    const { calls } = stubNetwork();
    const url = browser.runtime.getURL('/fx-core.wasm' as '/');
    await createGatewayFetch()(url);
    expect(calls[0]?.url).toBe(url);
  });
});

describe('createGatewayFetch signals', () => {
  it("propagates the caller's abort to the network request", async () => {
    const { calls } = stubNetwork(never);
    const caller = new AbortController();
    const pending = createGatewayFetch()(GATEWAY, { signal: caller.signal });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls[0]!.init.signal!.aborted).toBe(true);
  });

  it('honours an already-aborted caller signal', async () => {
    stubNetwork();
    const caller = new AbortController();
    caller.abort();
    await expect(createGatewayFetch()(GATEWAY, { signal: caller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it("keeps a Request's own signal when init has none", async () => {
    const { calls } = stubNetwork(never);
    const caller = new AbortController();
    const pending = createGatewayFetch()(new Request(GATEWAY, { signal: caller.signal }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('times out a request that gets no response and reports it without headers', async () => {
    stubNetwork(never);
    const reports: GatewayRequestInfo[] = [];
    const gatewayFetch = createGatewayFetch({ timeoutMs: 20, onRequest: (r) => reports.push(r) });
    await expect(
      gatewayFetch(`${GATEWAY}?token=abc`, { headers: { authorization: 'Bearer sk-secret-key' } }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(reports).toEqual([{ url: GATEWAY, ms: expect.any(Number), error: 'TimeoutError' }]);
  });

  it('does not cut off a response body that streams past the timeout', async () => {
    const { calls } = stubNetwork();
    const response = await createGatewayFetch({ timeoutMs: 20 })(GATEWAY);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls[0]!.init.signal!.aborted).toBe(false);
    expect(response.status).toBe(200);
  });

  it('reports each answered request once: status and timing, no query or headers', async () => {
    stubNetwork(() => new Response('no', { status: 401 }));
    const reports: GatewayRequestInfo[] = [];
    const gatewayFetch = createGatewayFetch({ onRequest: (r) => reports.push(r) });
    const response = await gatewayFetch(`${GATEWAY}?token=abc#frag`, {
      headers: { authorization: 'Bearer sk-secret-key' },
    });
    expect(response.status).toBe(401);
    expect(reports).toEqual([{ url: GATEWAY, status: 401, ms: expect.any(Number) }]);
  });

  it('survives a throwing reporter', async () => {
    stubNetwork(() => new Response('no', { status: 401 }));
    const gatewayFetch = createGatewayFetch({
      onRequest: () => {
        throw new Error('reporter bug');
      },
    });
    expect((await gatewayFetch(GATEWAY)).status).toBe(401);
  });
});

// Spec §11.3, A21 (regression): the timeout used to stop at the response headers, so a body that went silent mid-stream
// hung the turn until its 30-minute limit. Now the body errors after a stretch with no data; a live stream is untouched.
describe('streamed response bodies', () => {
  /** A body that sends `chunks` (one every `everyMs`), then either ends or goes silent. */
  const streamed = (chunks: string[], everyMs: number, end: boolean) =>
    new Response(
      new ReadableStream<Uint8Array>({
        async start(c) {
          for (const s of chunks) {
            await new Promise((r) => setTimeout(r, everyMs));
            c.enqueue(new TextEncoder().encode(s));
          }
          if (end) c.close(); // otherwise: headers sent, then silence
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );

  it('errors a body that stalls mid-stream after the idle timeout', async () => {
    stubNetwork(() => streamed(['data: 1\n\n'], 5, false));
    const res = await createGatewayFetch({ idleMs: 60 })(GATEWAY, { method: 'POST' });
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 1\n\n');
    const started = Date.now();
    await expect(reader.read()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  // Regression: the idle timer ran while the reader was not reading, aborting a healthy response as stalled.
  it('never times out a reader that pauses between reads, however long the pause', async () => {
    const chunks = Array.from({ length: 4 }, (_, i) => `data: ${i}\n\n`);
    stubNetwork(() => streamed(chunks, 1, true));
    const res = await createGatewayFetch({ idleMs: 60 })(GATEWAY, { method: 'POST' });
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    await new Promise((r) => setTimeout(r, 200)); // the reader is busy elsewhere
    let rest = '';
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(first + rest).toBe(chunks.join(''));
  });

  it('leaves a body that keeps streaming alone, however long it runs in total', async () => {
    stubNetwork(() => streamed(Array.from({ length: 8 }, (_, i) => `data: ${i}\n\n`), 20, true));
    const res = await createGatewayFetch({ idleMs: 60 })(GATEWAY, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(Array.from({ length: 8 }, (_, i) => `data: ${i}\n\n`).join(''));
  });
});
