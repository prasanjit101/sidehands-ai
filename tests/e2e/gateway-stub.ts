// Scripted AI Gateway for journey tests: no API key, no network (spec §16.1).
//
// The engine reaches the Gateway through globalThis.fetch, read lazily (lib/engine/gateway-fetch.ts), so an
// override installed in the extension service worker answers every model request. Other URLs (e.g.
// chrome-extension://) pass through to the real fetch.
//
// The script runs in Node, not in the worker: the worker parks each model request and the Node side takes it,
// computes the reply (a step may be a function of the request, e.g. find [ref=e5] in the last snapshot) and
// posts the reply back. Steps can therefore close over test state, await test-controlled promises (to hold a
// request open), and use Node helpers, while the code passed to sw.evaluate stays self-contained.
//
// Wire format: the one proven in tests/unit/ai-sdk-engine.test.ts: a POST answered with `text/event-stream` lines
// `data: <AI SDK stream part>\n\n`, or a JSON error body with an HTTP status; GET /v1/models answered with
// `{ object: 'list', data: catalog }`.
//
// OpenRouter and OpenCode Go sessions (spec §7.2) reach their providers instead: the same override answers
// POST …/chat/completions with the scripted parts re-encoded as OpenAI chat-completion chunks, POST …/messages
// (Go's Anthropic family) as Anthropic stream events, and the catalog GETs with OPENROUTER_CATALOG or
// OPENCODE_GO_CATALOG. A request in either shape gets a `prompt` view (asPrompt) so the helpers below read it the
// same way.

import type { Worker } from '@playwright/test';

/** One AI SDK stream part, e.g. text-start/text-delta/text-end, tool-call, finish. */
export type Part = Record<string, unknown>;
/** Stream parts, or an HTTP error status, alone or with headers (e.g. a short `retry-after-ms`). */
export type Reply = Part[] | number | { status: number; headers: Record<string, string> };
export interface ModelRequest {
  /** Order of arrival, from 1. */
  seq: number;
  url: string;
  /** The parsed request body: AI SDK language-model call options (prompt, tools, …). */
  body: { prompt: { role: string; content: unknown }[]; tools?: { name: string }[]; [k: string]: unknown };
  /** Raw body text, for substring assertions. */
  raw: string;
  /** Whether the request carried `authorization: Bearer <something>`; the value never leaves the worker. */
  bearer: boolean;
  /** `x-opencode-session` when the request carried one (OpenCode routes a conversation by it). */
  session: string | null;
}

/** OpenRouter's catalog for the e2e build: one supported model, plus a text-only and a tool-less one it must hide. */
export const OPENROUTER_CATALOG = [
  { id: 'acme/vision-agent', name: 'Acme Vision Agent', context_length: 128_000, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools', 'tool_choice'], top_provider: { max_completion_tokens: 16_000 } },
  { id: 'acme/text-only', name: 'Acme Text Only', context_length: 128_000, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'] },
  { id: 'acme/vision-no-tools', name: 'Acme Vision No Tools', context_length: 128_000, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['temperature'] },
];

/**
 * OpenCode Go's catalog for the e2e build (spec §7.2.1): a chat-completions model and an Anthropic-messages model it
 * offers, and three it must hide (trains on inputs, keeps data, speaks only the responses API).
 */
const goEntry = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  type: 'chat',
  modalities: { input: ['text', 'image/jpeg', 'image/png'], output: ['text'] },
  capabilities: { tools: { supported: true } },
  limit: { context: 128_000, output: 64_000 },
  api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
  recommended_api: 'chat-completions',
  cost: { text: { output: { price: 3 } } },
  go: { training: false, zdr: true },
  ...extra,
});
export const OPENCODE_GO_CATALOG = [
  goEntry('kimi-k3', 'Kimi K3'),
  goEntry('qwen3.8-flash', 'Qwen3.8 Flash', { api: { messages: { base_url: 'https://opencode.ai/inference/go/anthropic/v1' } }, recommended_api: 'messages' }),
  goEntry('acme-trains', 'Acme Trains', { go: { training: true, zdr: true } }),
  goEntry('acme-keeps-data', 'Acme Keeps Data', { go: { training: false, zdr: false } }),
  goEntry('acme-responses', 'Acme Responses', { api: { responses: { base_url: 'https://opencode.ai/inference/go/openai/v1' } }, recommended_api: 'responses' }),
];

type ChatMessage = {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
type AnthropicBlock = { type: string; text?: string; id?: string; name?: string; tool_use_id?: string; content?: unknown; source?: { media_type?: string } };

/** An OpenAI chat or Anthropic messages request seen as the Gateway prompt the helpers read (tool results as tool-result parts). */
function asPrompt(messages: ChatMessage[]): ModelRequest['body']['prompt'] {
  const names = new Map<string, string>();
  const result = (id: string, value: unknown) => ({ type: 'tool-result', toolCallId: id, toolName: names.get(id), output: { type: 'text', value: String(value) } });
  return messages.flatMap((m) => {
    for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name);
    if (m.role === 'tool') return [{ role: 'tool', content: [result(m.tool_call_id ?? '', m.content)] }];
    if (typeof m.content === 'string') return [{ role: m.role, content: [{ type: 'text', text: m.content }] }];
    // OpenRouter sends `content: null` on an assistant message that only calls tools.
    const blocks = Array.isArray(m.content) ? (m.content as AnthropicBlock[]) : [];
    for (const b of blocks) if (b.type === 'tool_use') names.set(b.id ?? '', b.name ?? '');
    // Anthropic: tool results ride in the user message; split them out as a tool message, as the AI SDK prompt has them.
    const results = blocks.filter((b) => b.type === 'tool_result');
    const text = (c: unknown) => (typeof c === 'string' ? c : Array.isArray(c) ? (c as AnthropicBlock[]).map((x) => x.text ?? '').join('') : '');
    const rest = blocks.filter((b) => b.type !== 'tool_result').map((b) => (b.type === 'image' ? { type: 'file', mediaType: b.source?.media_type } : b));
    return [
      ...(results.length ? [{ role: 'tool', content: results.map((b) => result(b.tool_use_id ?? '', text(b.content))) }] : []),
      ...(rest.length ? [{ role: m.role, content: rest }] : []),
    ];
  });
}
/** A scripted step: a fixed reply, or a function of the request (may await, e.g. to hold the request open). */
export type Step = Reply | ((req: ModelRequest) => Reply | Promise<Reply>);

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
};
export const finish = (reason: 'stop' | 'tool-calls' | 'length' | 'content-filter'): Part => ({
  type: 'finish',
  finishReason: { unified: reason, raw: reason },
  usage,
});
export const say = (text: string, id = 't'): Part[] => [
  { type: 'text-start', id },
  { type: 'text-delta', id, delta: text },
  { type: 'text-end', id },
];
let callSeq = 0;
/** One tool call ending the model response. */
export const callTool = (name: string, input: unknown, id = `call_${++callSeq}`): Part[] => [
  { type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) },
  finish('tool-calls'),
];
/** A final answer that ends the turn. */
export const done = (text = 'Done.'): Part[] => [...say(text), finish('stop')];

type ToolResultPart = { type?: string; toolCallId: string; toolName?: string; output: { type: string; value: unknown } };

/** Tool results the model received in this request, oldest first (AI SDK tool-result parts). */
export function toolResults(req: ModelRequest): ToolResultPart[] {
  return req.body.prompt.filter((m) => m.role === 'tool').flatMap((m) => (Array.isArray(m.content) ? (m.content as ToolResultPart[]) : []));
}

/** The latest tool result as the host's ToolOutcome JSON ({status, summary, data, …}), or null. */
export function lastOutcome(req: ModelRequest): { status: string; summary: string; data?: any; evidence?: string; hint?: string } | null {
  const last = toolResults(req).at(-1);
  if (!last) return null;
  const v = last.output.value;
  const text = typeof v === 'string' ? v : Array.isArray(v) ? String((v as { text?: string }[])[0]?.text ?? '') : JSON.stringify(v);
  try {
    return JSON.parse(text);
  } catch {
    return { status: last.output.type, summary: text };
  }
}

/** The text of every user message, in order. */
export function userTexts(req: ModelRequest): string[] {
  return req.body.prompt
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : (m.content as { type?: string; text?: string }[]).map((p) => p.text ?? '').join('')));
}

/** The latest page snapshot the model saw: the last inspect_page result, else the first page observation. */
export function snapshotText(req: ModelRequest): string {
  for (const r of toolResults(req).reverse()) {
    if (r.toolName && r.toolName !== 'inspect_page') continue;
    const v = r.output.value;
    try {
      const o = JSON.parse(typeof v === 'string' ? v : String((v as { text?: string }[])[0]?.text ?? ''));
      if (typeof o?.data?.text === 'string') return o.data.text;
    } catch {}
  }
  const first = userTexts(req)[0] ?? '';
  return /<page_observation>([\s\S]*?)<\/page_observation>/.exec(first)?.[1] ?? '';
}

/** The ref on the first snapshot line matching `line` (e.g. /textbox "Name"/), or throws with the snapshot. */
export function refIn(text: string, line: RegExp): string {
  for (const l of text.split('\n')) {
    const ref = /\[ref=(e\d+)\]/.exec(l)?.[1];
    if (ref && line.test(l)) return ref;
  }
  throw new Error(`no ref for ${line} in snapshot:\n${text.slice(0, 3000)}`);
}

/** Tool names offered to the model in this request. */
export function offeredTools(req: ModelRequest): string[] {
  const tools = req.body.tools as unknown;
  if (Array.isArray(tools)) return tools.map((t: { name?: string; function?: { name?: string } }) => String(t.function?.name ?? t.name));
  if (tools && typeof tools === 'object') return Object.keys(tools);
  return [];
}

/** Worker-side bookkeeping, inspected by tests. */
export interface SwRequestLog {
  id: number;
  aborted: boolean;
  answered: boolean;
}

/** Runs inside the extension service worker (self-contained: no closures over this module). */
function installInWorker([catalog, openRouterCatalog, goCatalog]: [unknown[], unknown[], unknown[]]): void {
  type Waiter = { resolve(r: Response): void; reject(e: unknown): void };
  interface State {
    orig: typeof fetch;
    seq: number;
    queue: { id: number; url: string; raw: string; bearer: boolean; session: string | null }[];
    waiters: Map<number, Waiter & { wire: 'gateway' | 'openai' | 'anthropic' }>;
    log: { id: number; aborted: boolean; answered: boolean }[];
    catalog: unknown[];
    openRouterCatalog: unknown[];
    goCatalog: unknown[];
    ignoreAbort: boolean;
  }
  const g = globalThis as unknown as { __gw?: State; __gwAnswer?: (id: number, reply: unknown) => boolean };
  if (g.__gw) {
    // Re-install: a fresh script, nothing parked from an earlier test.
    for (const w of g.__gw.waiters.values()) w.reject(new DOMException('stub reset', 'AbortError'));
    Object.assign(g.__gw, { seq: 0, queue: [], waiters: new Map(), log: [], catalog, openRouterCatalog, goCatalog, ignoreAbort: false });
    return;
  }
  const st: State = { orig: globalThis.fetch.bind(globalThis), seq: 0, queue: [], waiters: new Map(), log: [], catalog, openRouterCatalog, goCatalog, ignoreAbort: false };
  g.__gw = st;
  const GATEWAY = 'https://ai-gateway.vercel.sh/';
  const PROVIDERS = ['https://openrouter.ai/', 'https://opencode.ai/'];
  const FINISH: Record<string, string> = { stop: 'stop', 'tool-calls': 'tool_calls', length: 'length', 'content-filter': 'content_filter' };

  /** Scripted Gateway parts as OpenAI chat-completion chunks (the providers' wire format). */
  const toChunks = (parts: { type: string; [k: string]: unknown }[]) => {
    const chunks: unknown[] = [];
    let calls = 0;
    for (const p of parts) {
      if (p.type === 'text-delta') chunks.push({ choices: [{ index: 0, delta: { content: p.delta } }] });
      else if (p.type === 'tool-call') {
        const call = { index: calls++, id: p.toolCallId, type: 'function', function: { name: p.toolName, arguments: p.input } };
        chunks.push({ choices: [{ index: 0, delta: { tool_calls: [call] } }] });
      } else if (p.type === 'finish') {
        const reason = FINISH[(p.finishReason as { unified: string }).unified] ?? 'stop';
        chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
        chunks.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
      }
    }
    const frame = (c: object) => `data: ${JSON.stringify({ id: 'gen-e2e', object: 'chat.completion.chunk', created: 1, model: 'stub', ...c })}\n\n`;
    return [...chunks.map((c) => frame(c as object)), 'data: [DONE]\n\n'].join('');
  };

  /** Scripted Gateway parts as Anthropic messages stream events (OpenCode Go's messages family). */
  const toAnthropic = (parts: { type: string; [k: string]: unknown }[]) => {
    const events: [string, unknown][] = [
      ['message_start', { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'stub', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }],
    ];
    let index = 0;
    let stop = 'end_turn';
    for (const p of parts) {
      if (p.type === 'text-delta') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: p.delta } }]);
        events.push(['content_block_stop', { type: 'content_block_stop', index: index++ }]);
      } else if (p.type === 'tool-call') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: p.toolCallId, name: p.toolName, input: {} } }]);
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: p.input } }]);
        events.push(['content_block_stop', { type: 'content_block_stop', index: index++ }]);
        stop = 'tool_use';
      }
    }
    events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 4 } }]);
    events.push(['message_stop', { type: 'message_stop' }]);
    return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  };

  g.__gwAnswer = (id, reply) => {
    const w = st.waiters.get(id);
    if (!w) return false;
    st.waiters.delete(id);
    const entry = st.log.find((e) => e.id === id);
    if (entry) entry.answered = true;
    if (!Array.isArray(reply)) {
      const { status, headers } = typeof reply === 'number' ? { status: reply, headers: undefined } : (reply as { status: number; headers: Record<string, string> });
      w.resolve(Response.json({ error: { message: 'stubbed provider error', type: 'stub', code: status } }, { status, headers }));
    } else {
      const parts = reply as { type: string }[];
      const sse = w.wire === 'openai' ? toChunks(parts) : w.wire === 'anthropic' ? toAnthropic(parts) : parts.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('');
      w.resolve(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
    }
    return true;
  };

  globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const provider = PROVIDERS.some((p) => url.startsWith(p));
    if (!url.startsWith(GATEWAY) && !provider) return st.orig(input, init);
    const wire = !provider ? 'gateway' : new URL(url).pathname.endsWith('/messages') ? 'anthropic' : 'openai';
    const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'GET') {
      if (provider && new URL(url).pathname === '/api/v1/models') return Response.json({ data: st.openRouterCatalog });
      if (provider && new URL(url).pathname === '/inference/go/v1/models') return Response.json({ object: 'list', data: st.goCatalog });
      if (!provider && /\/models$/.test(new URL(url).pathname)) return Response.json({ object: 'list', data: st.catalog });
      return Response.json({ error: { message: 'not found' } }, { status: 404 });
    }
    const body = init.body ?? (input instanceof Request ? await input.clone().text() : '');
    const raw =
      typeof body === 'string'
        ? body
        : body instanceof ArrayBuffer || ArrayBuffer.isView(body)
          ? new TextDecoder().decode(body as ArrayBuffer)
          : await new Response(body as BodyInit).text();
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const id = ++st.seq;
    const entry = { id, aborted: false, answered: false };
    st.log.push(entry);
    st.queue.push({ id, url, raw, bearer: /^Bearer \S+$/.test(headers.get('authorization') ?? ''), session: headers.get('x-opencode-session') });
    const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
    return new Promise<Response>((resolve, reject) => {
      st.waiters.set(id, { resolve, reject, wire });
      const onAbort = () => {
        entry.aborted = true;
        // ignoreAbort simulates output already on its way: the late reply still arrives (spec A04).
        if (st.ignoreAbort || !st.waiters.has(id)) return;
        st.waiters.delete(id);
        reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
}

export const DEFAULT_CATALOG = [{ id: 'anthropic/claude-sonnet-5.5', type: 'language', tags: ['tool-use', 'vision', 'file-input'] }];

/**
 * Scripted Gateway bound to the extension's service worker. Steps are consumed in arrival order; once the
 * script is exhausted every request gets `done()`. Call `dispose()` when the test ends.
 */
export class GatewayStub {
  readonly requests: ModelRequest[] = [];
  private steps: Step[] = [];
  private stopped = false;
  private loop: Promise<void>;
  private failures: unknown[] = [];

  private constructor(private sw: Worker) {
    this.loop = this.poll();
  }

  static async install(sw: Worker, catalog: unknown[] = DEFAULT_CATALOG): Promise<GatewayStub> {
    await sw.evaluate(installInWorker, [catalog, OPENROUTER_CATALOG, OPENCODE_GO_CATALOG] as [unknown[], unknown[], unknown[]]);
    return new GatewayStub(sw);
  }

  /** Append steps to the script. */
  script(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  /** Late replies still resolve aborted requests (the worker-side fetch ignores the abort signal). */
  async ignoreAbort(on = true): Promise<void> {
    await this.sw.evaluate((v) => void ((globalThis as any).__gw.ignoreAbort = v), on);
  }

  /** Worker-side log: which requests were aborted by the engine and which got a reply. */
  async log(): Promise<SwRequestLog[]> {
    return this.sw.evaluate(() => (globalThis as any).__gw.log as SwRequestLog[]);
  }

  async waitForRequests(n: number, timeoutMs = 20_000): Promise<ModelRequest> {
    const deadline = Date.now() + timeoutMs;
    while (this.requests.length < n) {
      this.rethrow();
      if (Date.now() > deadline) throw new Error(`gateway stub: ${this.requests.length} of ${n} model requests within ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, 50));
    }
    return this.requests[n - 1]!;
  }

  /** Errors thrown by step functions (e.g. a ref not found) surface in the test, not only as a stalled run. */
  rethrow(): void {
    if (this.failures.length) throw this.failures[0];
  }

  /** Point at a restarted worker and install the override there (the old worker's state is gone). */
  async rebind(sw: Worker, catalog: unknown[] = DEFAULT_CATALOG): Promise<void> {
    this.sw = sw;
    await sw.evaluate(installInWorker, [catalog, OPENROUTER_CATALOG, OPENCODE_GO_CATALOG] as [unknown[], unknown[], unknown[]]);
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }

  private async poll(): Promise<void> {
    while (!this.stopped) {
      const fresh = await this.sw
        .evaluate(() => (globalThis as any).__gw?.queue.splice(0) as { id: number; url: string; raw: string; bearer: boolean; session: string | null }[] | undefined)
        .catch(() => undefined); // worker restarting: rebind() picks up the new one
      for (const r of fresh ?? []) {
        let body: ModelRequest['body'];
        try {
          body = JSON.parse(r.raw);
          if (Array.isArray((body as { messages?: unknown }).messages)) body = { ...body, prompt: asPrompt((body as unknown as { messages: ChatMessage[] }).messages) };
        } catch {
          body = { prompt: [] };
        }
        const req: ModelRequest = { seq: this.requests.length + 1, url: r.url, body, raw: r.raw, bearer: r.bearer, session: r.session };
        this.requests.push(req);
        const step = this.steps.shift() ?? done();
        const sw = this.sw;
        // Not awaited: a held step must not block the requests behind it.
        void (async () => {
          let reply: Reply;
          try {
            reply = typeof step === 'function' ? await step(req) : step;
          } catch (e) {
            this.failures.push(e);
            reply = done('Scripted step failed.');
          }
          await sw.evaluate(([id, rep]) => (globalThis as any).__gwAnswer?.(id, rep), [r.id, reply] as const).catch(() => {});
        })();
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }
}

/** A promise the test resolves later: holds a model request open until `release()`. */
export function gate<T = void>(): { wait: Promise<T>; release(v: T): void } {
  let release!: (v: T) => void;
  const wait = new Promise<T>((r) => (release = r));
  return { wait, release };
}
