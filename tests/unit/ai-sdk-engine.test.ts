// Runs the AI SDK engine and the real provider packages against scripted providers (no network): the AI Gateway's
// stream protocol, OpenAI chat completions (OpenRouter, OpenCode Go) and Anthropic messages (OpenCode Go).
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiSdkEngine, providerStatus } from '../../lib/engine/ai-sdk';
import { createGatewayFetch } from '../../lib/engine/gateway-fetch';
import type { CreateConversationConfig, EngineConversation, EngineDiagnostic, EngineEvent, EngineTurn, HostToolSpec, ModelRoute } from '../../lib/engine/types';
import type { ToolOutcome } from '../../lib/shared/types';

const API_KEY = 'vck_test_0123456789abcdefSECRET';
const INSTRUCTIONS = 'You operate tab 7. INSTRUCTION-MARKER';
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const BODY_MARKER = 'PROVIDER-BODY-MARKER';
const GATEWAY: ModelRoute = { provider: 'gateway', model: 'anthropic/claude-sonnet-5.5' };

// --- Gateway stream parts (the protocol @ai-sdk/gateway reads) -------------------------------------------------------
type Part = Record<string, unknown>;
const usage = { inputTokens: { total: 10, noCache: 8, cacheRead: 2, cacheWrite: 0 }, outputTokens: { total: 4, text: 3, reasoning: 1 } };
const finish = (reason: 'stop' | 'tool-calls' | 'length' | 'content-filter'): Part => ({ type: 'finish', finishReason: { unified: reason, raw: reason }, usage });
const say = (id: string, delta: string): Part[] => [{ type: 'text-start', id }, { type: 'text-delta', id, delta }, { type: 'text-end', id }];
const callTool = (id: string, name: string, input: unknown): Part[] => [{ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) }, finish('tool-calls')];
const done = (text = 'Done.'): Part[] => [...say('end', text), finish('stop')];

/** `drop`: the stream sends these parts, then the connection breaks (once `when` resolves), as Chrome reports it. */
type Step = Part[] | number | { drop: Part[]; when?: Promise<void> } | { status: number; body: unknown; headers?: Record<string, string> } | ((req: Req) => Promise<Part[] | number>);
const offline: Step = async () => {
  throw new TypeError('Failed to fetch');
};
interface Req {
  url: string;
  body: Record<string, unknown> & { prompt?: { role: string; content: unknown }[] };
  raw: string;
  headers: Headers;
  signal?: AbortSignal | null;
}

const bodyText = (b: unknown) => (typeof b === 'string' ? b : new TextDecoder().decode(b as Uint8Array));

/** Scripted provider: each model request consumes the next step; `encode` turns Gateway parts into the wire format. */
function provider(script: Step[], encode: (parts: Part[]) => string = (parts) => parts.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('')) {
  const requests: Req[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const raw = bodyText(init.body);
    const req: Req = { url, body: JSON.parse(raw), raw, headers: new Headers(init.headers), signal: init.signal };
    requests.push(req);
    let step = script.shift() ?? done();
    if (typeof step === 'function') step = await step(req);
    if (typeof step === 'number') step = { status: step, body: { error: { message: `Model nope not found ${BODY_MARKER} ${API_KEY}`, type: 'model_not_found' } } };
    if ('drop' in step) {
      const { drop, when } = step;
      const sent = [new TextEncoder().encode(encode(drop))];
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (sent.length) return c.enqueue(sent.shift()!);
          await when;
          c.error(new TypeError('network error'));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (!Array.isArray(step)) return Response.json(step.body, { status: step.status, headers: step.headers });
    return new Response(encode(step), { headers: { 'content-type': 'text/event-stream' } });
  });
  return requests;
}

const open: EngineConversation[] = [];
async function converse(tools: HostToolSpec[], extra: Partial<CreateConversationConfig> = {}) {
  const diagnostics: EngineDiagnostic[] = [];
  const route = extra.route ?? GATEWAY;
  const origin = { gateway: 'https://ai-gateway.vercel.sh', openrouter: 'https://openrouter.ai', 'opencode-go': 'https://opencode.ai' }[route.provider as 'gateway'];
  const conversation = await aiSdkEngine.createConversation({
    route,
    apiKey: API_KEY,
    instructions: INSTRUCTIONS,
    tools,
    imageInput: true,
    fetch: createGatewayFetch({ origin }),
    onDiagnostic: (d) => diagnostics.push(d),
    ...extra,
  });
  open.push(conversation);
  return { conversation, diagnostics };
}

function tool(name: string, execute: HostToolSpec['execute']): HostToolSpec {
  return { name, description: `${name} tool`, inputSchema: { type: 'object', properties: { ref: { type: 'string' } } }, execute };
}
const ok = (summary = 'ok'): ToolOutcome => ({ status: 'success', summary });
const shot = (): ToolOutcome => ({ status: 'success', summary: 'captured', images: [{ mimeType: 'image/png', data: PNG_1PX }] });

async function drain(turn: EngineTurn, onEvent?: (e: EngineEvent) => unknown) {
  const events: EngineEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    await onEvent?.(event);
  }
  return events;
}

/** Runs a turn to its end on fake timers, so the waits between retries take no time. Its outcome is the result or the error. */
async function runOut(turn: EngineTurn) {
  let over = false;
  const outcome: Promise<unknown> = turn.result.then((r) => r, (e: unknown) => e).finally(() => (over = true));
  const events = drain(turn);
  for (let i = 0; i < 100 && !over; i++) await vi.advanceTimersByTimeAsync(1_000);
  return { events: await events, outcome: await outcome };
}
/** `n` model responses that each ask for one inspect_page call: `n` steps of a turn. */
const looks = (n: number, from = 0): Step[] => Array.from({ length: n }, (_, i) => callTool(`c${from + i}`, 'inspect_page', {}));
const NOTE = 'Host note: call inspect_page before the next action.';
/** A beforeStep that asks for compaction before the model requests with these 1-based numbers. */
function compactBefore(...at: number[]) {
  const seen: number[] = [];
  return { seen, beforeStep: ({ contextTokens }: { contextTokens: number }) => (seen.push(contextTokens), at.includes(seen.length) ? NOTE : undefined) };
}
/** Every tool call in the request is answered by the tool message right after it. */
function expectPaired(messages: Msg[]) {
  const ids = (m: Msg | undefined, type: string) =>
    Array.isArray(m?.content) ? (m.content as { type: string; toolCallId?: string }[]).filter((p) => p.type === type).map((p) => p.toolCallId) : [];
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && ids(m, 'tool-call').length) expect(ids(messages[i + 1], 'tool-result')).toEqual(ids(m, 'tool-call'));
    if (m.role === 'tool') expect(messages[i - 1]!.role).toBe('assistant');
  });
}
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

type Msg = { role: string; content: unknown };
/** Gateway request prompt (AI SDK language-model call options). */
const prompt = (r: Req) => r.body.prompt as Msg[];
const toolResults = (r: Req) =>
  prompt(r)
    .filter((m) => m.role === 'tool')
    .flatMap((m) => m.content as { toolCallId: string; output: { type: string; value: unknown } }[]);
const hasImage = (m: Msg) => Array.isArray(m.content) && (m.content as { type: string; mediaType?: string }[]).some((p) => p.type === 'file' && p.mediaType?.startsWith('image/'));
const userTexts = (r: Req) =>
  prompt(r)
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : (m.content as { type: string; text?: string }[]).map((p) => p.text ?? '').join('')));

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((c) => c.close()));
  vi.unstubAllGlobals();
});

describe('aiSdkEngine on the AI Gateway', () => {
  it('streams text, runs a tool, and resolves end_turn with usage summed across steps', async () => {
    const requests = provider([callTool('c1', 'inspect_page', {}), done('All done.')]);
    const seen: unknown[] = [];
    const { conversation, diagnostics } = await converse([tool('inspect_page', async (input) => (seen.push(input), ok('inspected')))]);
    const turn = conversation.startTurn('Inspect the page', new AbortController().signal);
    const events = await drain(turn);
    expect(events).toEqual([
      { type: 'tool_start', callId: 'c1', name: 'inspect_page' },
      { type: 'tool_end', callId: 'c1', name: 'inspect_page', isError: false },
      { type: 'text', delta: 'All done.' },
    ]);
    expect(await turn.result).toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 2 },
    });
    expect(seen).toEqual([{}]);
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.url === 'https://ai-gateway.vercel.sh/v4/ai/language-model')).toBe(true);
    expect(requests[0]!.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(requests[0]!.raw).toContain('INSTRUCTION-MARKER');
    expect(JSON.parse(toolResults(requests[1]!)[0]!.output.value as string)).toEqual({ status: 'success', summary: 'inspected' });
    // Diagnostics are content-free.
    const dump = JSON.stringify(diagnostics);
    expect(dump).not.toMatch(/INSTRUCTION-MARKER|inspected|All done|Inspect the page|SECRET/);
    expect(diagnostics.some((d) => d.kind === 'engine.step')).toBe(true);
  });

  it('allows a single event consumer and one turn at a time', async () => {
    provider([done()]);
    const { conversation } = await converse([]);
    const turn = conversation.startTurn('Hi', new AbortController().signal);
    expect(() => conversation.startTurn('Again', new AbortController().signal)).toThrow(/already running/);
    turn.events[Symbol.asyncIterator]();
    expect(() => turn.events[Symbol.asyncIterator]()).toThrow(/single consumer/);
    await turn.result;
    // The next turn can start once this one settled, and continues the same history.
    const requests = provider([done('Second.')]);
    const next = conversation.startTurn('Next', new AbortController().signal);
    await drain(next);
    expect(userTexts(requests[0]!)).toEqual(['Hi', 'Next']);
  });

  it('a failed outcome is an error result with the full JSON; uncertain and needs_attention are not errors (spec §9.2)', async () => {
    const requests = provider([callTool('c1', 'click', {}), callTool('c2', 'fill', {}), callTool('c3', 'ask', {}), done()]);
    const outcomes: Record<string, ToolOutcome> = {
      click: { status: 'not_found', summary: 'No such element.', hint: 'call inspect_page' },
      fill: { status: 'uncertain', summary: 'Maybe typed.' },
      ask: { status: 'needs_attention', summary: 'Waiting for the user.' },
    };
    const { conversation } = await converse(Object.keys(outcomes).map((n) => tool(n, async () => outcomes[n]!)));
    const events = await drain(conversation.startTurn('Go', new AbortController().signal));
    expect(events.filter((e) => e.type === 'tool_end').map((e) => [e.type === 'tool_end' && e.name, e.type === 'tool_end' && e.isError])).toEqual([
      ['click', true],
      ['fill', false],
      ['ask', false],
    ]);
    const [click] = toolResults(requests[1]!);
    expect(click!.output.type).toBe('error-text');
    expect(JSON.parse(click!.output.value as string)).toEqual(outcomes.click);
    expect(toolResults(requests[2]!).at(-1)!.output.type).toBe('text');
  });

  it('a throwing tool becomes an error outcome without the credential', async () => {
    const requests = provider([callTool('c1', 'boom', {}), done()]);
    const { conversation, diagnostics } = await converse([
      tool('boom', async () => {
        throw new Error(`exploded with ${API_KEY}`);
      }),
    ]);
    const events = await drain(conversation.startTurn('Go', new AbortController().signal));
    expect(events).toContainEqual({ type: 'tool_end', callId: 'c1', name: 'boom', isError: true });
    const sent = JSON.parse(toolResults(requests[1]!)[0]!.output.value as string);
    expect(sent.status).toBe('error');
    expect(sent.summary).toContain('[redacted]');
    expect(requests[1]!.raw).not.toContain(API_KEY);
    expect(diagnostics).toContainEqual({ kind: 'engine.tool_threw', data: { tool: 'boom', error: 'Error' } });
  });

  it('sends screenshots in a user message after the tool result, never inside it (spec §7.7)', async () => {
    const requests = provider([callTool('c1', 'capture_page', {}), done()]);
    const { conversation } = await converse([tool('capture_page', async () => shot())]);
    await drain(conversation.startTurn('Look', new AbortController().signal));
    const p = prompt(requests[1]!);
    const at = p.findIndex((m) => m.role === 'tool');
    expect(JSON.stringify(p[at]!.content)).not.toContain(PNG_1PX);
    expect(JSON.parse(toolResults(requests[1]!)[0]!.output.value as string)).toEqual({ status: 'success', summary: 'captured' });
    const next = p[at + 1]!;
    expect(next.role).toBe('user');
    expect(JSON.stringify(next.content)).toContain('Attached image(s) from the tool result.');
    expect(JSON.stringify(next.content)).toContain(PNG_1PX);
  });

  it('withholds screenshots from a model without image input', async () => {
    const requests = provider([callTool('c1', 'capture_page', {}), done()]);
    const { conversation } = await converse([tool('capture_page', async () => shot())], { imageInput: false });
    await drain(conversation.startTurn('Look', new AbortController().signal));
    expect(requests[1]!.raw).not.toContain(PNG_1PX);
    expect(requests[1]!.raw).not.toContain('Attached image(s)');
  });

  it('keeps image data in the latest two screenshots only; the user attachment is never removed', async () => {
    const steps = [1, 2, 3, 4].flatMap((n) => [callTool(`c${n}`, 'capture_page', {})]);
    const requests = provider([...steps, done()]);
    const { conversation, diagnostics } = await converse([tool('capture_page', async () => shot())]);
    const input = [
      { type: 'text' as const, text: 'Compare with this' },
      { type: 'image' as const, data: PNG_1PX, mimeType: 'image/png' },
    ];
    await drain(conversation.startTurn(input, new AbortController().signal));
    const last = prompt(requests.at(-1)!);
    expect(last.filter(hasImage)).toHaveLength(3); // the attachment and the latest two screenshots
    expect(hasImage(last.find((m) => m.role === 'user')!)).toBe(true);
    expect(JSON.stringify(last)).toContain('[earlier screenshot omitted]');
    expect(diagnostics).toContainEqual({ kind: 'engine.compacted', data: { kind: 'images' } });
  });

  it('delivers steering before the next step and reports it as applied (spec §3.6)', async () => {
    let turn!: EngineTurn;
    const requests = provider([callTool('c1', 'inspect_page', {}), done()]);
    const { conversation } = await converse([
      tool('inspect_page', async () => {
        await turn.steer!('Also check the footer');
        return ok();
      }),
    ]);
    turn = conversation.startTurn('Go', new AbortController().signal);
    const events = await drain(turn);
    expect(events).toContainEqual({ type: 'steering_applied', text: 'Also check the footer' });
    expect(userTexts(requests[1]!)).toEqual(['Go', 'Also check the footer']);
    expect(userTexts(requests[0]!)).toEqual(['Go']);
  });

  it('a steer that arrives during the final response gets one more request (J7c)', async () => {
    let turn!: EngineTurn;
    const requests = provider([
      async () => {
        await turn.steer!('Wait, one more thing');
        return done('First answer.');
      },
      done('Second answer.'),
    ]);
    const { conversation } = await converse([]);
    turn = conversation.startTurn('Go', new AbortController().signal);
    const events = await drain(turn);
    expect(await turn.result).toMatchObject({ stopReason: 'end_turn' });
    expect(requests).toHaveLength(2);
    expect(userTexts(requests[1]!)).toEqual(['Go', 'Wait, one more thing']);
    expect(events.filter((e) => e.type === 'text').map((e) => e.type === 'text' && e.delta)).toEqual(['First answer.', 'Second answer.']);
  });

  it('steer rejects empty or oversized text, and after the turn settled — a steer is never silently dropped', async () => {
    provider([done()]);
    const { conversation } = await converse([]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await expect(turn.steer!('')).rejects.toThrow(/empty/);
    await expect(turn.steer!('   ')).rejects.toThrow(/empty/);
    await expect(turn.steer!('x'.repeat(64 * 1024 + 1))).rejects.toThrow(/too long/);
    // Racing the end: every accepted steer is either applied or the call rejects.
    const events: EngineEvent[] = [];
    const attempts: Promise<boolean>[] = [];
    for await (const e of turn.events) {
      events.push(e);
      if (attempts.length < 3) attempts.push(turn.steer!(`late ${attempts.length}`).then(() => true, () => false));
    }
    await turn.result;
    attempts.push(turn.steer!('after').then(() => true, () => false));
    const accepted = (await Promise.all(attempts)).filter(Boolean).length;
    expect(events.filter((e) => e.type === 'steering_applied')).toHaveLength(accepted);
    expect((await Promise.all(attempts)).at(-1)).toBe(false);
  });

  it('cancel() stops a running tool and resolves cancelled', async () => {
    provider([callTool('c1', 'wait', {}), done()]);
    let aborted = false;
    const { conversation } = await converse([
      tool('wait', (_input, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => ((aborted = true), resolve({ status: 'cancelled', summary: 'stopped' }))))),
    ]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    const drained = drain(turn, (e) => (e.type === 'tool_start' ? turn.cancel() : undefined));
    await drained;
    expect(await turn.result).toEqual(expect.objectContaining({ stopReason: 'cancelled' }));
    expect(aborted).toBe(true);
  });

  it("the turn's AbortSignal cancels it, and an already-aborted one sends nothing", async () => {
    const requests = provider([done()]);
    const { conversation } = await converse([]);
    const controller = new AbortController();
    controller.abort();
    const turn = conversation.startTurn('Go', controller.signal);
    await drain(turn);
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
    expect(requests).toHaveLength(0);
  });

  it('leaving the event loop early cancels the turn', async () => {
    provider([callTool('c1', 'wait', {}), done()]);
    const { conversation } = await converse([
      tool('wait', (_i, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'cancelled', summary: 'x' })))),
    ]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    for await (const e of turn.events) if (e.type === 'tool_start') break;
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
  });

  it.each([
    [401, /rejected the API key \(HTTP 401\)/],
    [402, /insufficient credits \(HTTP 402\)/],
    [403, /denied this API key access \(HTTP 403\)/],
    [404, /rejected the request; check the model ID \(HTTP 404\)/],
  ])('HTTP %i rejects with a user-presentable error that names the provider, without the body or key', async (status, message) => {
    provider([status]);
    const { conversation, diagnostics } = await converse([], { providerLabel: 'AI Gateway' });
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    const error = await turn.result.then(() => null, (e: Error & { status?: number }) => e);
    expect(error).toMatchObject({ name: 'GatewayHttpError', status });
    expect(error!.message).toMatch(/^The AI Gateway /);
    expect(error!.message).toMatch(message);
    expect(error!.message).not.toContain(BODY_MARKER);
    expect(JSON.stringify(diagnostics)).not.toMatch(/SECRET|PROVIDER-BODY/);
  });

  it('a quota exhausted as 429 is a credit problem (402), not a rate limit to retry', async () => {
    const requests = provider([{ status: 429, body: { error: { message: 'You exceeded your quota', code: 'insufficient_quota' } } }]);
    const { conversation } = await converse([], { providerLabel: 'OpenRouter' });
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ status: 402, message: 'OpenRouter reports insufficient credits (HTTP 402).' });
    expect(requests.length).toBeLessThanOrEqual(6);
  });

  it('a string error body with a quota message is a 402 credit failure, not a retried 429', async () => {
    const requests = provider([{ status: 429, body: { error: 'You exceeded your current quota' } }]);
    const { conversation } = await converse([], { providerLabel: 'OpenRouter' });
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ status: 402 });
    expect(requests).toHaveLength(1);
  });

  it('maps the curated providers context-overflow prose and codes to 413', () => {
    expect(providerStatus(400, { message: 'The input token count (200000) exceeds the maximum number of tokens allowed (128000)' })).toBe(413);
    expect(providerStatus(400, { message: 'input length and `max_tokens` exceed context limit: 197372 + 8192 > 200000' })).toBe(413);
    expect(providerStatus(400, { code: 'context_length_exceeded', message: 'request too big' })).toBe(413);
    expect(providerStatus(400, { message: 'model not found' })).toBe(400);
  });

  it('the reported engine version matches the pinned ai package', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
    expect(aiSdkEngine.version).toBe(pkg.dependencies.ai);
  });

  it('an over-long prompt compacts older observations, retries once, and succeeds', async () => {
    const steps: Step[] = Array.from({ length: 8 }, (_, n) => callTool(`c${n}`, 'inspect_page', {}));
    const tooLong = { status: 400, body: { error: { message: 'prompt is too long: 300000 tokens > 200000 maximum' } } };
    const requests = provider([...steps, tooLong, done('Recovered.')]);
    let n = 0;
    const { conversation, diagnostics } = await converse([tool('inspect_page', async () => ok(`observation ${n++}`))]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    expect(await turn.result).toMatchObject({ stopReason: 'end_turn' });
    const retry = requests.at(-1)!;
    const outputs = toolResults(retry).map((p) => p.output.value as string);
    expect(outputs.filter((v) => v === '[older observation omitted]')).toHaveLength(2);
    expect(outputs.at(-1)).toContain('observation 7');
    expect(userTexts(retry)[0]).toBe('Go'); // the task is never dropped
    expect(diagnostics).toContainEqual({ kind: 'engine.compacted', data: { kind: 'observations' } });
  });

  // Regression: one network blip or broken stream ended the task with "The agent engine or the network failed."
  const partial: Part[] = [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Partial ' }];
  it.each<[string, Step]>([
    ['the connection drops mid-stream', { drop: partial }],
    ['the provider reports 503 inside the stream', [...partial, { type: 'error', error: { code: 503, message: 'upstream overloaded' } }]],
    ['the provider reports an error without a status', [...partial, { type: 'error', error: { message: 'upstream broke' } }]],
  ])('sends the same request again when %s, and says the text so far is void', async (_what, broken) => {
    fakeTimers();
    const requests = provider([broken, done('Full answer.')]);
    const { conversation } = await converse([]);
    const { events, outcome } = await runOut(conversation.startTurn('Go', new AbortController().signal));
    expect(outcome).toMatchObject({ stopReason: 'end_turn' });
    expect(events).toEqual([
      { type: 'text', delta: 'Partial ' },
      { type: 'retry', attempt: 1, of: 3, discardText: true },
      { type: 'text', delta: 'Full answer.' },
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.raw).toBe(requests[0]!.raw);
  });

  it('gives up after 3 retries, and a dropped connection is not reported as a refusal by the provider', async () => {
    fakeTimers();
    const requests = provider(Array.from({ length: 10 }, () => ({ drop: partial })));
    const { conversation } = await converse([]);
    const { events, outcome } = await runOut(conversation.startTurn('Go', new AbortController().signal));
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toMatchObject({ name: 'GatewayHttpError' });
    expect(requests).toHaveLength(4);
    expect(events.filter((e) => e.type === 'retry').map((e) => e.type === 'retry' && e.attempt)).toEqual([1, 2, 3]);
  });

  it('every step gets its own 3 retries', async () => {
    fakeTimers();
    const drop = { drop: partial };
    provider([drop, drop, callTool('c1', 'inspect_page', {}), drop, drop, done()]);
    const { conversation } = await converse([tool('inspect_page', async () => ok())]);
    const { outcome } = await runOut(conversation.startTurn('Go', new AbortController().signal));
    expect(outcome).toMatchObject({ stopReason: 'end_turn' });
  });

  // Spec §11.2: an action that may have happened is never replayed.
  it('a connection that breaks while the tool it asked for runs is not sent again', async () => {
    fakeTimers();
    let started!: () => void;
    const when = new Promise<void>((r) => (started = r));
    const requests = provider([{ drop: callTool('c1', 'click', {}), when }, callTool('c2', 'click', {}), done()]);
    let clicks = 0;
    const { conversation } = await converse([tool('click', async () => (clicks++, started(), ok('clicked')))]);
    const { events, outcome } = await runOut(conversation.startTurn('Buy', new AbortController().signal));
    expect(outcome).toBeInstanceOf(Error);
    expect(clicks).toBe(1);
    expect(requests).toHaveLength(1);
    expect(events.some((e) => e.type === 'retry')).toBe(false);
  });

  it('a response that breaks before it is complete is sent again, and the tool it asked for runs once', async () => {
    fakeTimers();
    const [call] = callTool('c1', 'click', {});
    provider([{ drop: [call!] }, callTool('c2', 'click', {}), done()]);
    let clicks = 0;
    const { conversation } = await converse([tool('click', async () => (clicks++, ok('clicked')))]);
    const { outcome } = await runOut(conversation.startTurn('Buy', new AbortController().signal));
    expect(outcome).toMatchObject({ stopReason: 'end_turn' });
    expect(clicks).toBe(1);
  });

  it('Stop while waiting to retry resolves cancelled and sends nothing more', async () => {
    fakeTimers();
    const requests = provider([{ drop: partial }, done()]);
    const { conversation } = await converse([]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    const drained = drain(turn, (e) => e.type === 'retry' && turn.cancel());
    await vi.advanceTimersByTimeAsync(100);
    await drained;
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
    expect(requests).toHaveLength(1);
  });

  it.each([
    [{ code: 402, message: 'Insufficient credits' }, 402],
    [{ code: 429, type: 'insufficient_quota', message: 'Quota exceeded' }, 402],
  ])('an in-stream error (%j) gets the provider quirk mapping and is not retried', async (error, status) => {
    const requests = provider([[{ type: 'error', error }], done()]);
    const { conversation } = await converse([], { providerLabel: 'OpenRouter' });
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ name: 'GatewayHttpError', status });
    expect(requests).toHaveLength(1);
  });

  it('an over-long prompt reported inside the stream compacts and retries once', async () => {
    const steps: Step[] = Array.from({ length: 8 }, (_, n) => callTool(`c${n}`, 'inspect_page', {}));
    const tooLong: Part[] = [{ type: 'error', error: { code: 400, message: "This endpoint's maximum context length is 131072 tokens" } }];
    const requests = provider([...steps, tooLong, done('Recovered.')]);
    const { conversation } = await converse([tool('inspect_page', async () => ok('observation'))]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    expect(await turn.result).toMatchObject({ stopReason: 'end_turn' });
    expect(requests).toHaveLength(10);
    expect(requests.at(-1)!.raw).toContain('[older observation omitted]');
  });

  it('a steer is reported as applied only once the provider accepted the request that carries it', async () => {
    let turn!: EngineTurn;
    const requests = provider([callTool('c1', 'inspect_page', {}), 401]);
    const { conversation } = await converse([
      tool('inspect_page', async () => {
        await turn.steer!('Also check the footer');
        return ok();
      }),
    ]);
    turn = conversation.startTurn('Go', new AbortController().signal);
    const events = await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ status: 401 });
    expect(requests[1]!.raw).toContain('Also check the footer');
    expect(events.filter((e) => e.type === 'steering_applied')).toEqual([]);
  });

  it('a second over-long prompt rejects with 413', async () => {
    const tooLong = { status: 400, body: { error: { message: "This model's maximum context length is 128000 tokens" } } };
    const steps: Step[] = Array.from({ length: 7 }, (_, n) => callTool(`c${n}`, 'inspect_page', {}));
    provider([...steps, tooLong, tooLong]);
    const { conversation } = await converse([tool('inspect_page', async () => ok())]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ name: 'GatewayHttpError', status: 413 });
  });

  it('gives up on a provider that keeps answering 5xx after about a minute', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const requests = provider(Array.from({ length: 10 }, () => 503));
    const { conversation } = await converse([]);
    const started = performance.now();
    const turn = conversation.startTurn('Go', new AbortController().signal);
    const settled = turn.result.then(() => null, (e: Error) => e);
    void drain(turn);
    for (let i = 0; i < 200 && requests.length < 6; i++) await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await settled).toMatchObject({ name: 'GatewayHttpError', status: 503 });
    expect(requests).toHaveLength(6);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(60_000);
    expect(elapsed).toBeLessThan(70_000);
  });

  it('cancelling while backing off from 429 resolves cancelled, not as a provider failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const requests = provider(Array.from({ length: 10 }, () => 429));
    const { conversation } = await converse([]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    void drain(turn);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    turn.cancel();
    await vi.advanceTimersByTimeAsync(10);
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
  });

  it('a content-filter finish rejects with a user-presentable error; length is max_output_tokens', async () => {
    provider([[...say('a', 'Partial'), finish('content-filter')]]);
    const { conversation } = await converse([], { providerLabel: 'OpenRouter' });
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ name: 'ContentFilterError', message: 'OpenRouter blocked the response with its content filter.' });

    provider([[...say('b', 'Cut'), finish('length')]]);
    const next = conversation.startTurn('Again', new AbortController().signal);
    await drain(next);
    expect(await next.result).toMatchObject({ stopReason: 'max_output_tokens' });
  });

  it('checkpoints only between turns, as JSON history without image data', async () => {
    provider([callTool('c1', 'capture_page', {}), done()]);
    const { conversation } = await converse([tool('capture_page', async () => shot())]);
    const turn = conversation.startTurn('Look', new AbortController().signal);
    await expect(conversation.checkpoint!()).rejects.toThrow(/between turns/);
    await drain(turn);
    await turn.result;
    const text = new TextDecoder().decode(await conversation.checkpoint!());
    const history = JSON.parse(text) as Msg[];
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(text).not.toContain(PNG_1PX);
    expect(text).not.toContain(API_KEY);
  });

  it('compact() replaces the older steps with a model-written summary, between turns only', async () => {
    const requests = provider([...looks(7), done('The page says 42.'), done('TASK-SUMMARY-MARKER'), done('Carrying on.')]);
    let n = 0;
    const { conversation, diagnostics } = await converse([tool('inspect_page', async () => ok(`observed-${n++}`))]);
    const turn = conversation.startTurn('Look', new AbortController().signal);
    await expect(conversation.compact!()).rejects.toThrow(/between turns/);
    await drain(turn);
    await turn.result;
    // Eight steps: the two oldest (a call and its result each) are replaced.
    expect(await conversation.compact!()).toMatchObject({ summarized: true, replaced: 4, usage: { inputTokens: 10, outputTokens: 4 } });
    expect(diagnostics).toContainEqual({ kind: 'engine.compacted', data: { kind: 'summary', messages: 4 } });
    // The summary costs one call, and the conversation it was written from is what that call carried.
    expect(requests[8]!.raw).toContain('observed-0');
    // The next turn starts from the summary and the latest steps, not from the whole transcript.
    await drain(conversation.startTurn('Again', new AbortController().signal));
    const sent = requests.at(-1)!.raw;
    expect(sent).toContain('TASK-SUMMARY-MARKER');
    expect(sent).not.toContain('observed-1');
    expect(sent).toContain('observed-2');
    expect(sent).toContain('The page says 42.');
    expect(sent).not.toContain(NOTE);
  });

  it('compact() refuses overlapping turns and compactions, and checkpoints wait for it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const requests = provider([...looks(7), done('First.'), async () => (await gate, done('SUMMARY-MARKER')), done('After.')]);
    const { conversation } = await converse([tool('inspect_page', async () => ok())]);
    await drain(conversation.startTurn('Hi', new AbortController().signal));
    const summarizing = conversation.compact!();
    await vi.waitFor(() => expect(requests).toHaveLength(9));
    expect(() => conversation.startTurn('Too soon', new AbortController().signal)).toThrow(/being compacted/);
    await expect(conversation.compact!()).rejects.toThrow(/already being compacted/);
    await expect(conversation.checkpoint!()).rejects.toThrow(/between turns/);
    release();
    expect(await summarizing).toMatchObject({ summarized: true, replaced: 4 });
    await drain(conversation.startTurn('After', new AbortController().signal));
    expect(requests.at(-1)!.raw).toContain('SUMMARY-MARKER');
  });

  it('compact() summarizes nothing in a short conversation, and keeps the history when the model returns no summary', async () => {
    const requests = provider([done('Short.'), ...looks(7), done('First answer.'), done(''), done('Still here.')]);
    const { conversation } = await converse([tool('inspect_page', async () => ok('observed-first'))]);
    // Nothing has been said yet, then nothing older than the last six steps: no model call is spent.
    expect(await conversation.compact!()).toEqual({ summarized: false, replaced: 0 });
    await drain(conversation.startTurn('Look', new AbortController().signal));
    expect(await conversation.compact!()).toEqual({ summarized: false, replaced: 0 });
    expect(requests).toHaveLength(1);
    await drain(conversation.startTurn('Look closer', new AbortController().signal));
    // An empty summary is a failure, not a conversation wiped for nothing.
    // Refused, but paid for.
    await expect(conversation.compact!()).rejects.toMatchObject({ message: expect.stringMatching(/no summary/), usage: { inputTokens: 10, outputTokens: 4 } });
    await drain(conversation.startTurn('Again', new AbortController().signal));
    expect(prompt(requests.at(-1)!).slice(0, -1)).toEqual(prompt(requests.at(-2)!).slice(0, -1));
  });

  it('close() cancels the running turn and is idempotent', async () => {
    provider([callTool('c1', 'wait', {}), done()]);
    const { conversation } = await converse([
      tool('wait', (_i, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'cancelled', summary: 'x' })))),
    ]);
    const turn = conversation.startTurn('Go', new AbortController().signal);
    const drained = drain(turn, async (e) => {
      if (e.type === 'tool_start') {
        await conversation.close();
        await conversation.close();
      }
    });
    await drained;
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
    expect(() => conversation.startTurn('Again', new AbortController().signal)).toThrow(/closed/);
  });
});

// --- Compaction between two steps of a turn (spec §7.2) --------------------------------------------------------------

describe('aiSdkEngine compaction inside a turn', () => {
  const HEADER = /messages below are from the user/;
  const SUMMARY = /^Summary of the earlier work/;
  const inspect = () => {
    let n = 0;
    return tool('inspect_page', async () => ok(`observed-${n++}`));
  };
  const run = async (conversation: EngineConversation, input = 'THE TASK') => {
    const turn = conversation.startTurn(input, new AbortController().signal);
    const events = await drain(turn);
    return { events, result: await turn.result };
  };

  it("keeps the first message and the user's messages word for word, drops host steering, and ends with the note", async () => {
    let turn!: EngineTurn;
    const requests = provider([...looks(8), done('SUMMARY-ONE'), done()]);
    let n = 0;
    const { beforeStep } = compactBefore(9);
    const { conversation, diagnostics } = await converse(
      [
        tool('inspect_page', async () => {
          if (n === 0) {
            await turn.steer!('Skip the third one');
            await turn.steer!('HOST-STEER', { host: true });
          }
          return ok(`observed-${n++}`);
        }),
      ],
      { beforeStep },
    );
    turn = conversation.startTurn('THE TASK', new AbortController().signal);
    const events = await drain(turn);
    await turn.result;

    const rebuilt = prompt(requests[9]!).filter((m) => m.role !== 'system');
    expect(rebuilt[0]).toEqual(prompt(requests[0]!).find((m) => m.role === 'user'));
    const texts = userTexts(requests[9]!);
    expect(texts).toHaveLength(5);
    expect(texts[0]).toBe('THE TASK');
    expect(texts[1]).toMatch(HEADER);
    expect(texts[2]).toBe('Skip the third one');
    expect(texts[3]).toMatch(SUMMARY);
    expect(texts[3]).toContain('SUMMARY-ONE');
    expect(texts[4]).toBe(NOTE);
    expect(rebuilt.at(-1)!.role).toBe('user');
    expect(requests[9]!.raw).not.toContain('HOST-STEER');
    // The last six steps are kept as they were, each call with its result.
    expect(toolResults(requests[9]!).map((p) => p.toolCallId)).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    expectPaired(prompt(requests[9]!));
    expect(events.filter((e) => e.type === 'compacted')).toEqual([{ type: 'compacted', replaced: 5 }]);
    expect(diagnostics).toContainEqual({ kind: 'engine.compacted', data: { kind: 'summary', messages: 5 } });
    expect(JSON.stringify(diagnostics)).not.toMatch(/SUMMARY-ONE|THE TASK|Skip the third/);
  });

  it('a second compaction folds the first summary in, keeps the same user messages, and leaves one note', async () => {
    let turn!: EngineTurn;
    // Requests 9 (summary) and 10..: the second compaction comes after two more steps, with the first note still recent.
    const requests = provider([...looks(8), done('SUMMARY-ONE'), ...looks(2, 8), done('SUMMARY-TWO'), done()]);
    let n = 0;
    const { beforeStep } = compactBefore(9, 11);
    const { conversation } = await converse(
      [
        tool('inspect_page', async () => {
          if (n === 0) await turn.steer!('Skip the third one');
          return ok(`observed-${n++}`);
        }),
      ],
      { beforeStep },
    );
    turn = conversation.startTurn('THE TASK', new AbortController().signal);
    const events = await drain(turn);
    await turn.result;

    expect(requests[11]!.raw).toContain('SUMMARY-ONE');
    const texts = userTexts(requests[12]!);
    expect(texts.filter((t) => t === NOTE)).toHaveLength(1);
    expect(texts.at(-1)).toBe(NOTE);
    expect(texts.filter((t) => HEADER.test(t))).toHaveLength(1);
    expect(texts.filter((t) => t === 'Skip the third one')).toHaveLength(1);
    expect(texts.filter((t) => SUMMARY.test(t))).toEqual([expect.stringContaining('SUMMARY-TWO')]);
    expect(requests[12]!.raw).not.toContain('SUMMARY-ONE');
    expectPaired(prompt(requests[12]!));
    expect(events.filter((e) => e.type === 'compacted')).toHaveLength(2);
  });

  it('keeps a user message inside the last six steps where it was', async () => {
    let turn!: EngineTurn;
    const requests = provider([...looks(8), done('First.'), ...looks(1, 8), done('SUMMARY'), done()]);
    let n = 0;
    const { beforeStep } = compactBefore(11);
    const { conversation } = await converse(
      [
        tool('inspect_page', async () => {
          if (n === 8) await turn.steer!('RECENT STEER');
          return ok(`observed-${n++}`);
        }),
      ],
      { beforeStep },
    );
    await run(conversation);
    turn = conversation.startTurn('Go on', new AbortController().signal);
    await drain(turn);
    await turn.result;
    // Delivered right before the compaction: still after the step it followed, before the note.
    expect(userTexts(requests.at(-1)!).slice(-2)).toEqual(['RECENT STEER', NOTE]);
  });

  it('never splits a step with several tool calls from its results', async () => {
    const two = (i: number): Part[] => [
      { type: 'tool-call', toolCallId: `a${i}`, toolName: 'inspect_page', input: '{}' },
      ...callTool(`b${i}`, 'inspect_page', {}),
    ];
    const requests = provider([...Array.from({ length: 8 }, (_, i) => two(i)), done('SUMMARY'), done()]);
    const { conversation } = await converse([inspect()], { beforeStep: compactBefore(9).beforeStep });
    await run(conversation);
    expect(toolResults(requests[9]!)).toHaveLength(12);
    expectPaired(prompt(requests[9]!));
  });

  it.each<[string, Step]>([
    ['fails', 400],
    ['is empty', done('  ')],
    ['is cut off', [...say('s', 'Half a summ'), finish('length')]],
    ['is filtered', [...say('s', 'Half'), finish('content-filter')]],
    ['is a tool call', callTool('evil', 'inspect_page', {})],
    ['has text and a tool call but ends like any answer', [...say('s', 'Half a summary'), callTool('evil', 'inspect_page', {})[0]!, finish('stop')]],
  ])('a summary that %s leaves the history as it was, runs no tool, and the turn carries on', async (_what, summary) => {
    const requests = provider([...looks(8), summary, done('Carried on.')]);
    let calls = 0;
    const { conversation, diagnostics } = await converse([tool('inspect_page', async () => ok(`observed-${calls++}`))], {
      beforeStep: compactBefore(9).beforeStep,
    });
    const { events, result } = await run(conversation);
    expect(result.stopReason).toBe('end_turn');
    expect(requests).toHaveLength(10);
    // What the summary request carried, minus its own instructions: nothing removed, no note added.
    expect(prompt(requests[9]!)).toEqual(prompt(requests[8]!).slice(0, -1));
    expect(calls).toBe(8);
    expect(events.filter((e) => e.type === 'compacted')).toEqual([]);
    expect(events.filter((e) => e.type === 'text')).toEqual([{ type: 'text', delta: 'Carried on.' }]);
    expect(diagnostics.filter((d) => d.kind === 'engine.compaction_failed')).toHaveLength(1);
    expect(JSON.stringify(diagnostics)).not.toMatch(/SECRET|PROVIDER-BODY|Half/);
  });

  it('Stop during a summary ends the turn as cancelled and keeps the history', async () => {
    let turn!: EngineTurn;
    // Never answers: like fetch, it only ends when the request's own signal aborts.
    const requests = provider([
      ...looks(8),
      (req) =>
        new Promise((_, reject) => {
          req.signal!.addEventListener('abort', () => reject(req.signal!.reason));
          turn.cancel();
        }),
      done(),
    ]);
    const { conversation } = await converse([inspect()], { beforeStep: compactBefore(9).beforeStep });
    turn = conversation.startTurn('THE TASK', new AbortController().signal);
    const events = await drain(turn);
    expect(await turn.result).toMatchObject({ stopReason: 'cancelled' });
    expect(events.filter((e) => e.type === 'compacted')).toEqual([]);
    expect(requests).toHaveLength(9);
    expect(requests[8]!.signal!.aborted).toBe(true);
    await run(conversation, 'Again');
    expect(toolResults(requests[9]!)).toHaveLength(8);
  });

  it('asks nothing of the model when there is nothing older than the last six steps', async () => {
    const requests = provider([...looks(6), done()]);
    const { conversation } = await converse([inspect()], { beforeStep: () => NOTE });
    const { events } = await run(conversation);
    expect(requests).toHaveLength(7);
    expect(requests.at(-1)!.raw).not.toContain(NOTE);
    expect(events.filter((e) => e.type === 'compacted')).toEqual([]);
  });

  it("counts the summary's tokens in the turn's usage", async () => {
    provider([...looks(8), done('SUMMARY'), done()]);
    const { conversation } = await converse([inspect()], { beforeStep: compactBefore(9).beforeStep });
    const { result } = await run(conversation);
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 40 });
  });

  it("reports the last step's tokens, across turns too", async () => {
    provider([...looks(7), done(), done(), done('SUMMARY'), done()]);
    const { seen, beforeStep } = compactBefore(10);
    const { conversation } = await converse([inspect()], { beforeStep });
    await run(conversation);
    await run(conversation, 'Next');
    await run(conversation, 'Last');
    expect(seen).toEqual([0, ...Array(8).fill(14), 14]);
    provider([done()]);
    await run(conversation, 'After');
    expect(seen.at(-1)).toBe(14);
  });

  it('gives 0 tokens to the next step after /compact', async () => {
    provider([...looks(7), done(), done('SUMMARY'), done()]);
    const { seen, beforeStep } = compactBefore();
    const { conversation } = await converse([inspect()], { beforeStep });
    await run(conversation);
    await conversation.compact!();
    await run(conversation, 'Next');
    expect(seen).toEqual([0, ...Array(7).fill(14), 0]);
  });

  it('does not call beforeStep again for the retry of a step', async () => {
    fakeTimers();
    const requests = provider([{ drop: [] }, done()]);
    const { seen, beforeStep } = compactBefore();
    const { conversation } = await converse([], { beforeStep });
    await runOut(conversation.startTurn('Go', new AbortController().signal));
    expect(requests).toHaveLength(2);
    expect(seen).toEqual([0]);
  });

  it('a checkpoint holds no answer the user gave; the live conversation keeps it', async () => {
    const requests = provider([callTool('c1', 'request_user_input', {}), done(), done()]);
    const { conversation } = await converse([
      tool('request_user_input', async () => ({ status: 'success', summary: 'The user answered.', data: { answer: 'hunter2-SECRET-CODE' } })),
    ]);
    await run(conversation);
    const saved = new TextDecoder().decode(await conversation.checkpoint!());
    expect(saved).not.toContain('hunter2');
    expect(saved).toContain("[the user's answer is not saved]");
    expect(saved).toContain('The user answered.');
    await run(conversation, 'Next');
    expect(requests[2]!.raw).toContain('hunter2-SECRET-CODE');
  });

  it("keeps a later turn's message and image, unchanged and once, through two compactions", async () => {
    const requests = provider([done('First.'), ...looks(7), done('SUMMARY-ONE'), ...looks(2, 7), done('SUMMARY-TWO'), done()]);
    const { conversation } = await converse([inspect()], { beforeStep: compactBefore(9, 11).beforeStep });
    await run(conversation);
    const turn = conversation.startTurn(
      [
        { type: 'text', text: 'Like this picture' },
        { type: 'image', data: PNG_1PX, mimeType: 'image/png' },
      ],
      new AbortController().signal,
    );
    await drain(turn);
    await turn.result;
    const original = prompt(requests[1]!).at(-1)!;
    expect(hasImage(original)).toBe(true);
    for (const request of [requests[9]!, requests[12]!]) {
      const texts = userTexts(request);
      expect(texts[1]).toMatch(HEADER);
      expect(texts[2]).toBe('Like this picture');
      expect(texts.filter((t) => t === 'Like this picture')).toHaveLength(1);
      expect(prompt(request).filter(hasImage)).toEqual([original]);
    }
    expect(requests[12]!.raw).toContain('SUMMARY-TWO');
  });

  it('reads a message the user sent during the summary before the next step', async () => {
    let turn!: EngineTurn;
    const requests = provider([
      ...looks(8),
      async () => {
        await turn.steer!("Don't submit that");
        return done('SUMMARY');
      },
      done(),
    ]);
    const { conversation } = await converse([inspect()], { beforeStep: compactBefore(9).beforeStep });
    turn = conversation.startTurn('THE TASK', new AbortController().signal);
    const events = await drain(turn);
    await turn.result;
    expect(requests).toHaveLength(10);
    expect(userTexts(requests[9]!).at(-1)).toBe("Don't submit that");
    expect(events).toContainEqual({ type: 'steering_applied', text: "Don't submit that" });
  });

  it('does not call beforeStep again for the retry after an over-long prompt', async () => {
    const tooLong = { status: 400, body: { error: { message: 'prompt is too long: 300000 tokens > 200000 maximum' } } };
    const requests = provider([...looks(8), tooLong, done()]);
    const { seen, beforeStep } = compactBefore();
    const { conversation } = await converse([inspect()], { beforeStep });
    await run(conversation);
    expect(requests).toHaveLength(10);
    expect(seen).toHaveLength(9);
  });

  const thought = (i: number): Part[] => [
    { type: 'reasoning-start', id: `r${i}` },
    { type: 'reasoning-delta', id: `r${i}`, delta: `THOUGHT-${i}` },
    { type: 'reasoning-end', id: `r${i}` },
  ];

  // Dropping old screenshots or observations changes earlier messages too, so Claude would refuse its old thinking.
  it.each<[string, boolean]>([
    ['anthropic/claude-sonnet-5.5', false],
    ['acme/thinker', true],
  ])('%s: thinking is sent back after a screenshot was dropped: %s', async (model, kept) => {
    const requests = provider([...[0, 1, 2].map((i) => [...thought(i), ...callTool(`c${i}`, 'capture_page', {})]), done()]);
    const { conversation } = await converse([tool('capture_page', async () => shot())], { route: { provider: 'gateway', model } });
    await run(conversation);
    expect(requests[2]!.raw).toContain('THOUGHT-0');
    expect(requests[3]!.raw).toContain('[earlier screenshot omitted]');
    expect(requests[3]!.raw.includes('THOUGHT-')).toBe(kept);
  });

  it.each<[string, boolean]>([
    ['anthropic/claude-sonnet-5.5', false],
    ['acme/thinker', true],
  ])('%s: thinking is sent back after old observations were dropped: %s', async (model, kept) => {
    const tooLong = { status: 400, body: { error: { message: 'prompt is too long: 300000 tokens > 200000 maximum' } } };
    const requests = provider([...Array.from({ length: 8 }, (_, i) => [...thought(i), ...callTool(`c${i}`, 'inspect_page', {})]), tooLong, done()]);
    const { conversation } = await converse([inspect()], { route: { provider: 'gateway', model } });
    await run(conversation);
    expect(requests[9]!.raw).toContain('[older observation omitted]');
    expect(requests[9]!.raw.includes('THOUGHT-')).toBe(kept);
  });

  it('an OpenRouter Claude route sends no reasoning data with the kept tool calls after a compaction', async () => {
    const details = (i: number): Part => ({
      type: 'reasoning-details',
      details: [{ type: 'reasoning.text', text: `THOUGHT-${i}`, signature: `SIGNATURE-${i}`, format: 'anthropic-claude-v1', index: 0 }],
    });
    const requests = provider([...Array.from({ length: 8 }, (_, i) => [details(i), ...callTool(`c${i}`, 'inspect_page', {})]), done('SUMMARY'), done()], chatSse);
    const { conversation } = await converse([inspect()], {
      route: { provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5' },
      beforeStep: compactBefore(9).beforeStep,
    });
    await run(conversation);
    expect(requests[8]!.raw).toContain('SIGNATURE-7');
    expect(requests[9]!.raw).toContain('SUMMARY');
    expect(requests[9]!.raw).not.toMatch(/SIGNATURE|THOUGHT|reasoning_details/);
  });

  // A password or code the user typed travels on: into a fill call, the model's words and a summary (spec §13).
  const ANSWER = 'pa"ss\nword-9137';
  const asks = () => tool('request_user_input', async () => ({ status: 'success', summary: 'The user answered.', data: { answer: ANSWER } }));
  const saved = async (conversation: EngineConversation) => new TextDecoder().decode(await conversation.checkpoint!());
  /** Every string in the saved copy, with JSON inside strings (tool results) read too. */
  const strings = (value: unknown): string[] => {
    if (typeof value === 'string') {
      try {
        const inner: unknown = JSON.parse(value);
        if (inner && typeof inner === 'object') return [value, ...strings(inner)];
      } catch {
        // plain text
      }
      return [value];
    }
    return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
  };
  const expectHidden = (text: string) => {
    expect(text).not.toContain('word-9137');
    expect(strings(JSON.parse(text)).filter((t) => t.includes('word-9137'))).toEqual([]);
    expect(text).toContain("[the user's answer is not saved]");
  };

  it('a checkpoint hides an answer wherever it went; the model still gets it', async () => {
    const requests = provider([
      callTool('c1', 'request_user_input', {}),
      [...thought(0), ...say('t', `Typing ${ANSWER} now`), ...callTool('c2', 'fill', { ref: ANSWER, type: ANSWER })],
      done(),
      done(),
    ]);
    const { conversation } = await converse([asks(), tool('fill', async () => ({ status: 'success', summary: `Filled ${JSON.stringify(ANSWER)}` }))]);
    await run(conversation);
    const text = await saved(conversation);
    expectHidden(text);
    const history = JSON.parse(text) as Msg[];
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    expect(text).toContain('"toolName":"request_user_input"');
    expect(text).toContain('"toolCallId":"c2"');
    await run(conversation, 'Next');
    const call = prompt(requests[3]!).flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string; toolCallId?: string; input?: unknown }[]) : []));
    expect(call.find((p) => p.type === 'tool-call' && p.toolCallId === 'c2')!.input).toEqual({ ref: ANSWER, type: ANSWER });
  });

  it('still hides an answer after its result was compacted away and a summary quotes it', async () => {
    const requests = provider([callTool('c1', 'request_user_input', {}), ...looks(7), done(`The user gave ${ANSWER}.`), done(), done()]);
    const { conversation } = await converse([asks(), inspect()], { beforeStep: compactBefore(9).beforeStep });
    await run(conversation);
    const text = await saved(conversation);
    expect(text).not.toContain('"toolName":"request_user_input"');
    expectHidden(text);
    await run(conversation, 'Next');
    expect(userTexts(requests.at(-1)!).join()).toContain(ANSWER);
  });

  // A code can travel in shapes no text match finds, so no input is saved once the user has answered.
  it.each<[string, number]>([
    ['', 0],
    [', also after the answered result was compacted away', 7],
  ])('a checkpoint keeps no tool input after an answer%s', async (_what, between) => {
    const sent = { code: 482913, '482913': true, first: '482', last: '913' };
    provider([callTool('a1', 'request_user_input', {}), ...looks(between), ...(between ? [done('SUMMARY')] : []), callTool('f1', 'fill', sent), done()]);
    const { conversation } = await converse(
      [tool('request_user_input', async () => ({ status: 'success', summary: 'The user answered.', data: { answer: '482913' } })), inspect(), tool('fill', async () => ok())],
      // Compacts before the fill call is asked for.
      { beforeStep: compactBefore(between ? 9 : -1).beforeStep },
    );
    await run(conversation);
    const text = await saved(conversation);
    expect(text.includes('"toolName":"request_user_input"')).toBe(!between);
    expect(text).not.toMatch(/482|913/);
    expect(text).toContain('"toolCallId":"f1","toolName":"fill"');
    expect(text).toContain('[inputs are not saved after the user answered a question]');
  });

  it('a checkpoint of a conversation without an answer keeps its tool inputs', async () => {
    provider([callTool('c1', 'request_user_input', {}), callTool('c2', 'fill', { ref: 'e1', code: 482913 }), done()]);
    const { conversation } = await converse([
      tool('request_user_input', async () => ({ status: 'rejected', summary: 'The user declined to answer.' })),
      tool('fill', async () => ok()),
    ]);
    await run(conversation);
    const text = await saved(conversation);
    expect(text).toContain('"input":{"ref":"e1","code":482913}');
    expect(text).not.toContain('not saved');
  });

  it('hides a very short answer in its own result only', async () => {
    provider([callTool('c1', 'request_user_input', {}), done('Going on.')]);
    const { conversation } = await converse([tool('request_user_input', async () => ({ status: 'success', summary: 'The user answered.', data: { answer: 'on' } }))]);
    await run(conversation);
    const text = await saved(conversation);
    expect(text).toContain("[the user's answer is not saved]");
    expect(text).toContain('Going on.');
  });

  type Body = Record<string, unknown> & { messages?: { role: string; content: unknown }[] };
  it.each<[string, ModelRoute, ((parts: Part[]) => string) | undefined, unknown, string]>([
    ['the Gateway', GATEWAY, undefined, { type: 'none' }, 'maxOutputTokens'],
    ['a model that writes less than 16,000', { ...GATEWAY, maxOutputTokens: 8_192 }, undefined, { type: 'none' }, 'maxOutputTokens'],
    ['chat completions (OpenRouter)', { provider: 'openrouter', model: 'acme/agent' }, chatSse, 'none', 'max_tokens'],
    ['chat completions (OpenCode Go)', { provider: 'opencode-go', model: 'kimi-k3', api: 'chat-completions' }, chatSse, 'none', 'max_tokens'],
    ['Anthropic messages', { provider: 'opencode-go', model: 'qwen3.8-flash', api: 'messages', maxOutputTokens: 32_768 }, anthropicSse, { type: 'none' }, 'max_tokens'],
  ])('%s: the summary request keeps the instructions and tools, switches tool use off and caps the output', async (_what, route, encode, choice, cap) => {
    const requests = provider([...looks(8), done('SUMMARY-MARKER'), done()], encode);
    const { conversation } = await converse([inspect()], { route, beforeStep: compactBefore(9).beforeStep });
    const { events } = await run(conversation);
    expect(events.filter((e) => e.type === 'compacted')).toHaveLength(1);
    const step = requests[8 - 1]!.body as Body;
    const summary = requests[8]!.body as Body;
    expect(summary.toolChoice ?? summary.tool_choice).toEqual(choice);
    expect(summary.tools).toEqual(step.tools);
    expect((summary.tools as unknown[]).length).toBe(1);
    // Thinking counts against it, so it is well above the summary's own size.
    expect(summary[cap]).toBe(Math.min(16_000, route.maxOutputTokens ?? 16_000));
    expect(requests[8]!.raw).toContain('INSTRUCTION-MARKER');
    const messages = (summary.messages ?? summary.prompt) as { role: string; content: unknown }[];
    expect(messages.at(-1)!.role).toBe('user');
    expect(JSON.stringify(messages.at(-1)!.content)).toContain('Summarize');
    expect(requests[9]!.raw).toContain('SUMMARY-MARKER');
  });

  // Claude binds thinking blocks to the history before them: replayed after that history changed, the request is refused.
  it.each<[string, boolean]>([
    ['anthropic/claude-sonnet-5.5', false],
    ['acme/thinker', true],
  ])('%s: thinking in the kept steps is sent back after a compaction: %s', async (model, kept) => {
    const thought = (i: number): Part[] => [
      { type: 'reasoning-start', id: `r${i}` },
      { type: 'reasoning-delta', id: `r${i}`, delta: `THOUGHT-${i}` },
      { type: 'reasoning-end', id: `r${i}` },
      ...callTool(`c${i}`, 'inspect_page', {}),
    ];
    const requests = provider([...Array.from({ length: 8 }, (_, i) => thought(i)), done('SUMMARY'), done()]);
    const { conversation } = await converse([inspect()], { route: { provider: 'gateway', model }, beforeStep: compactBefore(9).beforeStep });
    await run(conversation);
    expect(requests[8]!.raw).toContain('THOUGHT-7');
    expect(requests[9]!.raw.includes('THOUGHT-7')).toBe(kept);
    expect(toolResults(requests[9]!)).toHaveLength(6);
  });
});

// --- OpenAI chat completions (OpenRouter, OpenCode Go) ---------------------------------------------------------------

/** Re-encodes scripted Gateway parts as OpenAI chat-completion chunks. */
function chatSse(parts: Part[]): string {
  const chunks: unknown[] = [];
  let finish: string | null = null;
  let index = 0;
  for (const p of parts) {
    if (p.type === 'text-delta') chunks.push({ choices: [{ index: 0, delta: { content: p.delta } }] });
    if (p.type === 'reasoning-delta') chunks.push({ choices: [{ index: 0, delta: { reasoning_content: p.delta } }] });
    if (p.type === 'reasoning-details') chunks.push({ choices: [{ index: 0, delta: { reasoning_details: p.details } }] });
    if (p.type === 'tool-call') {
      chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: index++, id: p.toolCallId, type: 'function', function: { name: p.toolName, arguments: p.input } }] } }] });
    }
    if (p.type === 'finish') finish = (p.finishReason as { unified: string }).unified === 'tool-calls' ? 'tool_calls' : 'stop';
  }
  chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
  return chunks.map((c) => `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(c as object) })}\n\n`).join('') + 'data: [DONE]\n\n';
}

/** Re-encodes scripted Gateway parts as Anthropic messages stream events. */
function anthropicSse(parts: Part[]): string {
  const events: [string, unknown][] = [['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }]];
  let index = 0;
  let stop = 'end_turn';
  for (const p of parts) {
    if (p.type === 'text-delta') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: p.delta } }]);
      events.push(['content_block_stop', { type: 'content_block_stop', index: index++ }]);
    }
    if (p.type === 'tool-call') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: p.toolCallId, name: p.toolName, input: {} } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: p.input } }]);
      events.push(['content_block_stop', { type: 'content_block_stop', index: index++ }]);
      stop = 'tool_use';
    }
  }
  events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 4 } }]);
  events.push(['message_stop', { type: 'message_stop' }]);
  return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
}

type ChatMsg = { role: string; content: unknown; tool_call_id?: string; reasoning_content?: string };

describe('aiSdkEngine through other providers', () => {
  it('OpenRouter: a tool turn over chat completions, titled, output capped, and never the Gateway', async () => {
    const requests = provider([callTool('c1', 'capture_page', {}), done()], chatSse);
    const { conversation } = await converse([tool('capture_page', async () => shot())], {
      route: { provider: 'openrouter', model: 'acme/vision-agent', maxOutputTokens: 16_384 },
      providerLabel: 'OpenRouter',
    });
    const events = await drain(conversation.startTurn('Look', new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(['tool_start', 'tool_end', 'text']);
    expect(requests.map((r) => r.url)).toEqual(['https://openrouter.ai/api/v1/chat/completions', 'https://openrouter.ai/api/v1/chat/completions']);
    expect(requests[0]!.headers.get('x-openrouter-title')).toBe('Sidehands AI');
    expect(requests[0]!.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(requests[0]!.body).toMatchObject({ model: 'acme/vision-agent', max_tokens: 16_384, stream: true });
    const messages = requests[1]!.body.messages as ChatMsg[];
    const at = messages.findIndex((m) => m.role === 'tool');
    expect(JSON.stringify(messages[at]!.content)).not.toContain(PNG_1PX);
    expect(messages[at + 1]!.role).toBe('user');
    expect(JSON.stringify(messages[at + 1]!.content)).toContain(`data:image/png;base64,${PNG_1PX}`);
  });

  it('OpenCode Go (chat completions): Bearer key, a stable session id, and reasoning passed back on the tool step', async () => {
    const reasoning: Part = { type: 'reasoning-delta', id: 'r', delta: 'thinking about it' };
    const requests = provider([[reasoning, ...callTool('c1', 'inspect_page', {})], done()], chatSse);
    const { conversation } = await converse([tool('inspect_page', async () => ok())], {
      route: { provider: 'opencode-go', model: 'kimi-k3', api: 'chat-completions', maxOutputTokens: 32_768 },
      providerLabel: 'OpenCode Go',
    });
    await drain(conversation.startTurn('Go', new AbortController().signal));
    expect(requests.map((r) => r.url)).toEqual(Array(2).fill('https://opencode.ai/inference/go/openai/v1/chat/completions'));
    expect(requests[0]!.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    const session = requests[0]!.headers.get('x-opencode-session');
    expect(session).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(requests[1]!.headers.get('x-opencode-session')).toBe(session);
    expect(requests[0]!.body).toMatchObject({ model: 'kimi-k3', max_tokens: 32_768 });
    const assistant = (requests[1]!.body.messages as ChatMsg[]).find((m) => m.role === 'assistant')!;
    expect(assistant.reasoning_content).toBe('thinking about it');

    // Another conversation gets its own session id.
    const other = await converse([], { route: { provider: 'opencode-go', model: 'kimi-k3', api: 'chat-completions' } });
    const more = provider([done()], chatSse);
    await drain(other.conversation.startTurn('Hi', new AbortController().signal));
    expect(more[0]!.headers.get('x-opencode-session')).not.toBe(session);
  });

  it('OpenCode Go (Anthropic messages): tool round trip with the screenshot after the tool result', async () => {
    const requests = provider([callTool('c1', 'capture_page', {}), done()], anthropicSse);
    const { conversation } = await converse([tool('capture_page', async () => shot())], {
      route: { provider: 'opencode-go', model: 'qwen3.8-flash', api: 'messages', maxOutputTokens: 32_768 },
      providerLabel: 'OpenCode Go',
    });
    const turn = conversation.startTurn('Look', new AbortController().signal);
    const events = await drain(turn);
    expect(await turn.result).toMatchObject({ stopReason: 'end_turn' });
    expect(events.map((e) => e.type)).toEqual(['tool_start', 'tool_end', 'text']);
    expect(requests.map((r) => r.url)).toEqual(Array(2).fill('https://opencode.ai/inference/go/anthropic/v1/messages'));
    expect(requests[0]!.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(requests[0]!.headers.get('x-api-key')).toBeNull();
    expect(requests[0]!.headers.get('x-opencode-session')).toMatch(/^ses_/);
    expect(requests[0]!.body).toMatchObject({ model: 'qwen3.8-flash', max_tokens: 32_768 });
    const last = (requests[1]!.body.messages as { role: string; content: { type: string; source?: { data?: string } }[] }[]).at(-1)!;
    expect(last.role).toBe('user');
    const types = last.content.map((b) => b.type);
    expect(types.indexOf('tool_result')).toBeLessThan(types.indexOf('image'));
    expect(last.content.find((b) => b.type === 'image')!.source!.data).toBe(PNG_1PX);
  });

  it('an OpenCode Go error names the provider and keeps 403 for a model outside the plan', async () => {
    provider([{ status: 403, body: { type: 'error', error: { type: 'EntitlementError', message: 'Model not in plan' } } }], chatSse);
    const { conversation } = await converse([], { route: { provider: 'opencode-go', model: 'kimi-k3', api: 'chat-completions' }, providerLabel: 'OpenCode Go' });
    const turn = conversation.startTurn('Go', new AbortController().signal);
    await drain(turn);
    await expect(turn.result).rejects.toMatchObject({ status: 403, message: 'OpenCode Go denied this API key access (HTTP 403).' });
  });

  // Chrome's "Failed to fetch" carries no cause or code, so the SDK does not retry it for these providers.
  it.each<ModelRoute>([
    { provider: 'openrouter', model: 'openai/gpt-6.1' },
    { provider: 'opencode-go', model: 'kimi-k3', api: 'chat-completions' },
  ])('$provider: a request that could not connect is sent again', async (route) => {
    fakeTimers();
    const requests = provider([offline, offline, offline, done('Back online.')], chatSse);
    const { conversation } = await converse([], { route });
    const { events, outcome } = await runOut(conversation.startTurn('Go', new AbortController().signal));
    expect(outcome).toMatchObject({ stopReason: 'end_turn' });
    expect(requests).toHaveLength(4);
    expect(events[0]).toEqual({ type: 'retry', attempt: 1, of: 3, discardText: false });
    expect(events.at(-1)).toEqual({ type: 'text', delta: 'Back online.' });
  });

  it("a Go conversation's transport refuses every other origin, so its key can't reach the Gateway", async () => {
    const send = createGatewayFetch({ origin: 'https://opencode.ai' });
    await expect(send('https://ai-gateway.vercel.sh/v4/ai/language-model', { method: 'POST' })).rejects.toThrow(/Blocked request/);
    await expect(send('https://openrouter.ai/api/v1/chat/completions', { method: 'POST' })).rejects.toThrow(/Blocked request/);
  });
});
