// Runs the real libfx WebAssembly core against a scripted, in-memory AI Gateway (no network).
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fxEngine } from '../../lib/engine/fx';
import { createGatewayFetch } from '../../lib/engine/gateway-fetch';
import { createRouteFetch } from '../../lib/engine/route-fetch';
import type {
  CreateConversationConfig,
  EngineConversation,
  EngineDiagnostic,
  EngineEvent,
  EngineTurn,
  HostToolSpec,
} from '../../lib/engine/types';
import type { ToolOutcome } from '../../lib/shared/types';

const API_KEY = 'vck_test_0123456789abcdefSECRET';
const INSTRUCTIONS = 'You operate tab 7. INSTRUCTION-MARKER';
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const wasmBytes = await readFile(resolve('node_modules/libfx/fx-core.wasm'));
const jspi = await fxEngine.checkSupport().then(
  () => true,
  () => false,
);

type Part = Record<string, unknown>;
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
};
const finish = (reason: 'stop' | 'tool-calls' | 'length' | 'content-filter'): Part => ({
  type: 'finish',
  finishReason: { unified: reason, raw: reason },
  usage,
});
const say = (id: string, delta: string): Part[] => [
  { type: 'text-start', id },
  { type: 'text-delta', id, delta },
  { type: 'text-end', id },
];
const callTool = (id: string, name: string, input: unknown): Part[] => [
  { type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) },
  finish('tool-calls'),
];
// Both tags are required for fx to forward tool images (see lib/agent/models.ts).
const VISION_CATALOG = [{ id: 'anthropic/claude-sonnet-5.5', type: 'language', tags: ['tool-use', 'vision', 'file-input'] }];

const BODY_MARKER = 'GATEWAY-BODY-MARKER';

/** Scripted Gateway: each model request consumes the next step, stream parts or an HTTP error status. */
function gateway(script: (Part[] | number)[], catalog: unknown[] = []) {
  const requests: { prompt: { role: string; content: unknown }[] }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === browser.runtime.getURL('/fx-core.wasm' as '/')) return new Response(wasmBytes);
    if (url.endsWith('/coding-agent/v1/models')) return Response.json({ object: 'list', data: catalog });
    requests.push(JSON.parse(new TextDecoder().decode(init.body as Uint8Array)));
    const step = script.shift() ?? [...say('end', 'Done.'), finish('stop')];
    if (typeof step === 'number') {
      const error = { message: `Model nope/nope not found ${BODY_MARKER}`, type: 'model_not_found' };
      return Response.json({ error }, { status: step });
    }
    return new Response(step.map((p) => `data: ${JSON.stringify(p)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return requests;
}

const open: EngineConversation[] = [];
async function converse(tools: HostToolSpec[], extra: Partial<CreateConversationConfig> = {}) {
  const diagnostics: EngineDiagnostic[] = [];
  const conversation = await fxEngine.createConversation({
    modelId: 'anthropic/claude-sonnet-5.5',
    apiKey: API_KEY,
    instructions: INSTRUCTIONS,
    tools,
    fetch: createGatewayFetch(),
    onDiagnostic: (d) => diagnostics.push(d),
    ...extra,
  });
  open.push(conversation);
  return { conversation, diagnostics };
}

function tool(name: string, execute: HostToolSpec['execute']): HostToolSpec {
  return { name, description: `${name} tool`, inputSchema: { type: 'object' }, execute };
}

async function drain(turn: EngineTurn, onEvent?: (e: EngineEvent) => unknown) {
  const events: EngineEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    await onEvent?.(event);
  }
  return events;
}

type ToolResultPart = { toolCallId: string; output: { type: string; value: unknown } };
type ModelRequest = { prompt: { role: string; content: unknown }[] };

/** The tool result the model received in a later request (AI SDK v4 tool-result output); first by default. */
function toolOutput(request: ModelRequest, callId?: string): ToolResultPart['output'] {
  const parts = request.prompt.filter((m) => m.role === 'tool').flatMap((m) => m.content as ToolResultPart[]);
  return (callId ? parts.find((p) => p.toolCallId === callId) : parts[0])!.output;
}

/** The text the model received for a tool call in a later request. */
function toolResultText(request: ModelRequest, callId?: string): string {
  const output = toolOutput(request, callId);
  if (typeof output.value === 'string') return output.value;
  return (output.value as { text: string }[])[0]!.text;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((c) => c.close()));
  vi.unstubAllGlobals();
});

describe.skipIf(!jspi)('fxEngine with the libfx wasm core', () => {
  it('streams normalized events, runs host tools, and keeps content out of diagnostics', async () => {
    const requests = gateway([
      [
        { type: 'reasoning-start', id: 'r' },
        { type: 'reasoning-delta', id: 'r', delta: 'private reasoning' },
        { type: 'reasoning-end', id: 'r' },
        ...say('a', 'Looking. '),
        ...callTool('call_1', 'inspect_page', { mode: 'interactive' }),
      ],
    ]);
    const inputs: unknown[] = [];
    const { conversation, diagnostics } = await converse([
      tool('inspect_page', async (input) => {
        inputs.push(input);
        return { status: 'success', summary: 'Snapshot taken', data: { text: 'PAGE-CONTENT-MARKER' } };
      }),
    ]);

    const turn = conversation.startTurn('Collect the prices TASK-MARKER', new AbortController().signal);
    expect(await drain(turn)).toEqual([
      { type: 'text', delta: 'Looking. ' },
      { type: 'tool_start', callId: 'call_1', name: 'inspect_page' },
      { type: 'tool_end', callId: 'call_1', name: 'inspect_page', isError: false },
      { type: 'text', delta: 'Done.' },
    ]);
    expect(await turn.result).toEqual({ stopReason: 'end_turn', usage: expect.objectContaining({ inputTokens: 20 }) });
    expect(inputs).toEqual([{ mode: 'interactive' }]);
    expect(JSON.parse(toolResultText(requests[1]!))).toEqual({
      status: 'success',
      summary: 'Snapshot taken',
      data: { text: 'PAGE-CONTENT-MARKER' },
    });

    expect(diagnostics.map((d) => d.kind)).toContain('fx.transport.response');
    expect(JSON.stringify(diagnostics)).not.toMatch(/SECRET|TASK-MARKER|PAGE-CONTENT-MARKER|INSTRUCTION-MARKER|private reasoning/);
  });

  it('sends screenshots as image parts and keeps them out of the tool text (spec §7.7)', async () => {
    const requests = gateway([callTool('c1', 'capture_page', {})], VISION_CATALOG);
    const { conversation } = await converse([
      tool('capture_page', async (): Promise<ToolOutcome> => ({
        status: 'success',
        summary: 'Captured',
        images: [{ mimeType: 'image/png', data: PNG_1PX }],
      })),
    ]);
    const turn = conversation.startTurn('Look at the page', new AbortController().signal);
    await drain(turn);
    await turn.result;

    expect(JSON.parse(toolResultText(requests[1]!))).toEqual({ status: 'success', summary: 'Captured' });
    const imagePart = requests[1]!.prompt
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find((p: { type?: string }) => p.type === 'file');
    expect(imagePart).toMatchObject({ mediaType: 'image/png', data: { data: PNG_1PX } });
  });

  it('turns a throwing tool into an error outcome without the credential', async () => {
    const requests = gateway([callTool('c1', 'click', { ref: 'e1' })]);
    const { conversation } = await converse([
      tool('click', async () => {
        throw new Error(`debugger send failed (auth ${API_KEY})`);
      }),
    ]);
    const turn = conversation.startTurn('Click it', new AbortController().signal);
    const events = await drain(turn);
    await turn.result;

    const result = JSON.parse(toolResultText(requests[1]!));
    expect(result).toMatchObject({ status: 'error', summary: expect.stringContaining('debugger send failed') });
    expect(result.summary).toContain('[redacted]');
    expect(JSON.stringify(requests)).not.toContain(API_KEY);
    expect(events).toContainEqual({ type: 'tool_end', callId: 'c1', name: 'click', isError: true });
  });

  it('flags failed outcomes as tool errors, but not uncertain ones (spec §9.2)', async () => {
    const requests = gateway([callTool('c1', 'click', { ref: 'e9' }), callTool('c2', 'submit', {})]);
    const { conversation } = await converse([
      tool('click', async () => ({ status: 'not_found', summary: 'No element e9', hint: 'call inspect_page' })),
      tool('submit', async () => ({ status: 'uncertain', summary: 'Navigation started; outcome unknown' })),
    ]);
    const turn = conversation.startTurn('Submit the form', new AbortController().signal);
    const events = await drain(turn);
    await turn.result;

    expect(events).toContainEqual({ type: 'tool_end', callId: 'c1', name: 'click', isError: true });
    expect(events).toContainEqual({ type: 'tool_end', callId: 'c2', name: 'submit', isError: false });
    // The model still receives the whole outcome, flagged as an error result.
    expect(toolOutput(requests[1]!).type).toBe('error-text');
    expect(JSON.parse(toolResultText(requests[1]!))).toEqual({
      status: 'not_found',
      summary: 'No element e9',
      hint: 'call inspect_page',
    });
    expect(toolOutput(requests[2]!, 'c2').type).toBe('text');
  });

  it('cancel() aborts the running tool and resolves as cancelled', async () => {
    gateway([callTool('c1', 'wait_for', { text: 'Done' })]);
    let toolSignal: AbortSignal | undefined;
    const { conversation } = await converse([
      tool('wait_for', (_input, { signal }) => {
        toolSignal = signal;
        return new Promise<ToolOutcome>(() => {}); // only cancellation ends it
      }),
    ]);
    const turn = conversation.startTurn('Wait', new AbortController().signal);
    await drain(turn, (e) => e.type === 'tool_start' && turn.cancel());

    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
    expect(toolSignal?.aborted).toBe(true);
  });

  it("the turn's AbortSignal cancels it, and an already-aborted one sends nothing", async () => {
    const requests = gateway([callTool('c1', 'wait_for', {})]);
    const { conversation } = await converse([tool('wait_for', () => new Promise<ToolOutcome>(() => {}))]);

    const stop = new AbortController();
    const turn = conversation.startTurn('Wait', stop.signal);
    await drain(turn, (e) => e.type === 'tool_start' && stop.abort());
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });

    const sent = requests.length;
    const aborted = new AbortController();
    aborted.abort();
    const skipped = conversation.startTurn('Never sent', aborted.signal);
    expect(await drain(skipped)).toEqual([]);
    expect(await skipped.result).toMatchObject({ stopReason: 'cancelled' });
    expect(requests).toHaveLength(sent);
  });

  it('applies steering mid-turn and shows it to the model (spec §3.6)', async () => {
    const requests = gateway([callTool('c1', 'scroll', { direction: 'down' })]);
    const { conversation } = await converse([
      tool('scroll', async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { status: 'success', summary: 'Scrolled' };
      }),
    ]);
    const turn = conversation.startTurn('Read the page', new AbortController().signal);
    const events = await drain(turn, (e) => e.type === 'tool_start' && turn.steer!('Also check the footer.'));
    await turn.result;

    expect(events).toContainEqual({ type: 'steering_applied', text: 'Also check the footer.' });
    expect(JSON.stringify(requests[1])).toContain('Also check the footer.');
    await expect(turn.steer!('too late')).rejects.toThrow();
    await expect(turn.steer!('')).rejects.toThrow();
  });

  it('a transport failure ends the event stream and rejects the result', async () => {
    gateway([]);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/fx-core.wasm')) return new Response(wasmBytes);
      throw new TypeError('network down');
    });
    const { conversation, diagnostics } = await converse([]);
    const turn = conversation.startTurn('Hello', new AbortController().signal);
    expect(await drain(turn)).toEqual([]);
    await expect(turn.result).rejects.toThrow();
    expect(diagnostics.map((d) => d.kind)).toContain('fx.transport.error');
  });

  it.each([400, 401, 402, 403])(
    'a Gateway HTTP %i rejects the result and keeps the response body out of events',
    async (status) => {
      gateway([status]);
      const { conversation } = await converse([]);
      const turn = conversation.startTurn('Hello', new AbortController().signal);
      expect(await drain(turn)).toEqual([]);
      const error = await turn.result.then(
        () => null,
        (e: unknown) => e as Error & { status?: number },
      );
      expect(error).toMatchObject({ name: 'GatewayHttpError', status });
      expect(error!.message).toContain(`HTTP ${status}`);
      expect(error!.message).not.toMatch(new RegExp(`${BODY_MARKER}|${API_KEY}`));
    },
  );

  it('a Gateway error mid-turn keeps the earlier model output and rejects the result', async () => {
    gateway([[...say('a', 'Looking. '), ...callTool('c1', 'noop', {})], 402]);
    const { conversation } = await converse([tool('noop', async () => ({ status: 'success', summary: 'ok' }))]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    expect(await drain(turn)).toEqual([
      { type: 'text', delta: 'Looking. ' },
      { type: 'tool_start', callId: 'c1', name: 'noop' },
      { type: 'tool_end', callId: 'c1', name: 'noop', isError: false },
    ]);
    await expect(turn.result).rejects.toMatchObject({ name: 'GatewayHttpError', status: 402 });
  });

  it('outcomes of a successful model response are left as fx reports them', async () => {
    gateway([[...say('a', 'Partial answer'), finish('length')], [...say('b', 'Blocked.'), finish('content-filter')]]);
    const { conversation } = await converse([]);
    const long = conversation.startTurn('Write a lot', new AbortController().signal);
    expect(await drain(long)).toContainEqual({ type: 'text', delta: 'Partial answer' }); // fx appends a notice
    await expect(long.result).resolves.toMatchObject({ stopReason: 'max_output_tokens' });

    const filtered = conversation.startTurn('Hello', new AbortController().signal);
    await drain(filtered);
    const error = await filtered.result.then(() => null, (e: unknown) => e as Error);
    expect(error?.name).not.toBe('GatewayHttpError'); // fx's own ModelError, not an HTTP failure
  });

  it('leaves context-overflow recovery to fx: compacts, retries, and the turn succeeds', async () => {
    const requests = gateway([
      [...say('a', 'Reading. '), ...callTool('c1', 'noop', {})],
      [...say('b', 'First answer.'), finish('stop')],
      413,
    ]);
    const { conversation } = await converse([tool('noop', async () => ({ status: 'success', summary: 'ok' }))]);
    const first = conversation.startTurn('First task', new AbortController().signal);
    await drain(first);
    await first.result;

    const turn = conversation.startTurn('Second task', new AbortController().signal);
    expect(await drain(turn)).toEqual([{ type: 'text', delta: 'Done.' }]);
    await expect(turn.result).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(requests.length).toBeGreaterThan(4); // the 413, then fx's compaction and retry
  });

  it('a transient 429 is retried by fx and the turn succeeds', async () => {
    gateway([429]);
    const { conversation } = await converse([]);
    const turn = conversation.startTurn('Hello', new AbortController().signal);
    expect(await drain(turn)).toEqual([{ type: 'text', delta: 'Done.' }]);
    await expect(turn.result).resolves.toMatchObject({ stopReason: 'end_turn' });
  });

  it('gives up on a Gateway that keeps answering 5xx after about a minute', async () => {
    const requests = gateway(Array(100).fill(503));
    const { conversation } = await converse([]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const turn = conversation.startTurn('Hello', new AbortController().signal);
    const events = drain(turn);
    let settled = false;
    void turn.result.then(
      () => (settled = true),
      () => (settled = true),
    );

    await vi.advanceTimersByTimeAsync(45_000);
    expect(settled).toBe(false); // fx's own backoff gets its chance first
    for (let i = 0; i < 20 && !settled; i++) await vi.advanceTimersByTimeAsync(5_000);
    await expect(turn.result).rejects.toMatchObject({ name: 'GatewayHttpError', status: 503 });
    expect(await events).toEqual([]);

    const sent = requests.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests).toHaveLength(sent);
  });

  it('cancelling while fx backs off from 5xx resolves as cancelled, not as a Gateway failure', async () => {
    gateway(Array(100).fill(500));
    const { conversation, diagnostics } = await converse([]);
    const turn = conversation.startTurn('Hello', new AbortController().signal);
    await vi.waitFor(() => expect(diagnostics.map((d) => d.kind)).toContain('fx.transport.response'));
    turn.cancel();
    expect(await drain(turn)).toEqual([]);
    await expect(turn.result).resolves.toMatchObject({ stopReason: 'cancelled' });
  });

  it('checkpoints when idle and restores history into a new conversation', async () => {
    const requests = gateway([]);
    const first = await converse([]);
    const turn = first.conversation.startTurn('Remember HISTORY-MARKER', new AbortController().signal);
    await drain(turn);
    await turn.result;
    const bytes = await first.conversation.checkpoint!();
    expect(bytes.byteLength).toBeGreaterThan(0);

    const restored = await converse([], { checkpoint: bytes });
    const next = restored.conversation.startTurn('Continue', new AbortController().signal);
    await drain(next);
    await next.result;
    expect(JSON.stringify(requests.at(-1))).toContain('HISTORY-MARKER');
  });

  it('allows a single event consumer and one turn at a time', async () => {
    gateway([]);
    const { conversation } = await converse([]);
    const turn = conversation.startTurn('Hi', new AbortController().signal);
    expect(() => conversation.startTurn('Again', new AbortController().signal)).toThrow();
    await drain(turn);
    expect(() => turn.events[Symbol.asyncIterator]()).toThrow(/single consumer/);
    await turn.result;
  });

  it('lists Gateway models through the restricted fetch', async () => {
    gateway([], VISION_CATALOG);
    expect(await fxEngine.listModels(API_KEY, createGatewayFetch())).toEqual(['anthropic/claude-sonnet-5.5']);
  });
});

// spec §7.2: an OpenRouter or Qwen session runs the same fx core, with its Gateway calls answered by the provider's
// chat completions API (lib/engine/route-fetch.ts). Only the provider's origin is ever contacted.
describe.skipIf(!jspi)('fxEngine through a provider route', () => {
  const OR_KEY = 'sk-or-v1-ROUTE-SECRET-0123456789';
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });

  /** A scripted OpenAI-compatible provider; records every request that left the extension. */
  function openRouter(script: unknown[][]) {
    const requests: { url: string; headers: Record<string, string>; body: { messages: { role: string; content: unknown }[]; tools?: unknown[] } }[] = [];
    const others: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === browser.runtime.getURL('/fx-core.wasm' as '/')) return new Response(wasmBytes);
      if (url !== 'https://openrouter.ai/api/v1/chat/completions') {
        others.push(url);
        return new Response('unexpected', { status: 500 });
      }
      requests.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: JSON.parse(String(init.body)) });
      const events = script.shift() ?? [chunk({ content: 'Done.' }, 'stop')];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\ndata: [DONE]\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    });
    return { requests, others };
  }

  it('runs a tool turn on OpenRouter, sends the tool image to the model, and never contacts the Gateway', async () => {
    const net = openRouter([[chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'capture_page', arguments: '{}' } }] }, 'tool_calls')]]);
    const executed: unknown[] = [];
    const capture = tool('capture_page', async (input) => {
      executed.push(input);
      return { status: 'success', summary: 'Captured the page.', images: [{ mimeType: 'image/png', data: PNG_1PX }] } as ToolOutcome;
    });
    const { conversation } = await converse([capture], {
      modelId: 'openrouter:qwen/qwen3-vl-plus',
      apiKey: OR_KEY,
      providerLabel: 'OpenRouter',
      fetch: createRouteFetch(
        { label: 'OpenRouter', chatUrl: 'https://openrouter.ai/api/v1/chat/completions', model: 'qwen/qwen3-vl-plus', catalogId: 'openrouter:qwen/qwen3-vl-plus', maxOutput: 16_000, dialect: 'openrouter' },
        createGatewayFetch({ origin: 'https://openrouter.ai' }),
      ),
    });
    const turn = conversation.startTurn('What does the page look like?', new AbortController().signal);
    const events = await drain(turn);
    expect((await turn.result).stopReason).not.toBe('cancelled');
    expect(executed).toEqual([{}]);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('')).toContain('Done.');

    expect(net.others).toEqual([]); // the Gateway and everything else stayed untouched
    expect(net.requests).toHaveLength(2);
    expect(net.requests.every((r) => r.headers.authorization === `Bearer ${OR_KEY}`)).toBe(true);
    expect(net.requests[0]!.body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'capture_page' }) })]));
    const second = net.requests[1]!.body.messages;
    expect(second.find((m) => m.role === 'tool')).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    // The catalog tags the model as image-capable, so fx forwards the screenshot; chat completions get it as image_url.
    expect(JSON.stringify(second)).toContain(`data:image/png;base64,${PNG_1PX}`);
  });

  it("reports the provider's own error status in its terms", async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === browser.runtime.getURL('/fx-core.wasm' as '/')) return new Response(wasmBytes);
      return Response.json({ error: { code: 'insufficient_quota', message: 'Your token-plan quota has been exhausted.' } }, { status: 429 });
    });
    const { conversation } = await converse([], {
      modelId: 'qwen:qwen3.8-max',
      apiKey: 'sk-sp-QWEN-SECRET-0123456789',
      providerLabel: 'Qwen Cloud Token Plan',
      fetch: createRouteFetch(
        { label: 'Qwen Cloud Token Plan', chatUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/chat/completions', model: 'qwen3.8-max', catalogId: 'qwen:qwen3.8-max', dialect: 'qwen' },
        createGatewayFetch({ origin: 'https://token-plan.maas.qwencloudapi.com' }),
      ),
    });
    const turn = conversation.startTurn('Hi', new AbortController().signal);
    await drain(turn).catch(() => {});
    const error = await turn.result.then(() => null, (e: Error & { status?: number }) => e);
    expect(error).toMatchObject({ name: 'GatewayHttpError', status: 402 });
    expect(error!.message).toBe('Qwen Cloud Token Plan reports insufficient credits (HTTP 402).');
    expect(error!.message).not.toContain('QWEN-SECRET');
  });
});
