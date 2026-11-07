// fx speaks only the AI Gateway wire format: a POST of AI SDK language-model (spec v4) call options, answered with
// `data: <stream part>` server-sent events. OpenRouter and OpenCode speak OpenAI chat completions. These pure functions
// translate one into the other, both ways (spec §7.2). Wire format measured from libfx 0.0.13; see
// docs/implementation/providers.md.

/** OpenAI chat completions request body (the subset we send). */
export type ChatRequest = Record<string, unknown> & { model: string; messages: ChatMessage[]; stream: true };

type ChatContent = string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
type ChatToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: ChatContent }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[]; reasoning_content?: string; reasoning?: string; reasoning_details?: Part[] }
  | { role: 'tool'; tool_call_id: string; content: string };

type Part = Record<string, unknown>;

/** A request fx made that the translation cannot express. Never contains prompt content. */
export class UnsupportedRequest extends Error {
  override name = 'UnsupportedRequest';
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const arr = (v: unknown): Part[] => (Array.isArray(v) ? (v as Part[]) : []);

/** data: URL for an image file part; null for anything that is not an image. */
function imageUrl(part: Part): string | null {
  const mediaType = str(part.mediaType);
  if (!/^image\/(png|jpeg|gif|webp)$/.test(mediaType)) return null;
  const data = part.data as unknown;
  // v4 tags file data; a plain string is base64 (earlier spec versions).
  if (typeof data === 'string') return `data:${mediaType};base64,${data}`;
  const d = data as { type?: unknown; data?: unknown; url?: unknown } | null;
  if (d?.type === 'data' && typeof d.data === 'string') return `data:${mediaType};base64,${d.data}`;
  if (d?.type === 'url' && typeof d.url === 'string' && /^(https:|data:)/.test(d.url)) return d.url;
  return null;
}

function userContent(parts: Part[]): ChatContent {
  const out: Exclude<ChatContent, string> = [];
  for (const p of parts) {
    if (p.type === 'text') out.push({ type: 'text', text: str(p.text) });
    else if (p.type === 'file') {
      const url = imageUrl(p);
      if (!url) throw new UnsupportedRequest('Only image files can be sent to this model.');
      out.push({ type: 'image_url', image_url: { url } });
    }
  }
  return out.every((c) => c.type === 'text') ? out.map((c) => (c as { text: string }).text).join('') : out;
}

/** Tool output as the text a `tool` message carries; images go to a following user message. */
function toolOutput(output: unknown): { text: string; images: string[] } {
  const o = (output ?? {}) as { type?: unknown; value?: unknown; reason?: unknown };
  switch (o.type) {
    case 'text':
    case 'error-text':
      return { text: str(o.value), images: [] };
    case 'json':
    case 'error-json':
      return { text: JSON.stringify(o.value ?? null), images: [] };
    case 'execution-denied':
      return { text: `Tool execution denied.${o.reason ? ` ${str(o.reason)}` : ''}`, images: [] };
    case 'content': {
      const texts: string[] = [];
      const images: string[] = [];
      for (const c of arr(o.value)) {
        if (c.type === 'text') texts.push(str(c.text));
        else {
          const url = imageUrl({ mediaType: c.mediaType, data: c.data });
          if (url) images.push(url);
        }
      }
      return { text: texts.join('\n'), images };
    }
    default:
      return { text: JSON.stringify(output ?? null), images: [] };
  }
}

/**
 * Provider dialect. OpenRouter: earlier reasoning goes back as `reasoning_details` (Claude and Gemini need their
 * signatures across tool calls), and usage is always streamed. OpenCode: earlier reasoning goes back as
 * `reasoning_content` (the field its chat completions models declare), and usage must be asked for.
 */
export type Dialect = 'openrouter' | 'opencode';

/** Reasoning-details formats whose text entries are refused upstream without their signature. */
const SIGNED_FORMATS = new Set(['anthropic-claude-v1', 'google-gemini-v1']);

/** OpenRouter reasoning details kept on the reasoning parts (see toStreamParts), deduplicated, unsigned ones dropped. */
function reasoningDetails(parts: Part[]): Part[] {
  const seen = new Set<string>();
  const out: Part[] = [];
  for (const p of parts) {
    if (p.type !== 'reasoning') continue;
    const details = ((p.providerOptions as { openrouter?: { reasoning_details?: unknown } } | undefined)?.openrouter?.reasoning_details);
    for (const d of arr(details)) {
      if (d.type === 'reasoning.text' && SIGNED_FORMATS.has(str(d.format)) && !d.signature) continue;
      const key = JSON.stringify(d);
      if (!seen.has(key)) out.push(d), seen.add(key);
    }
  }
  return out;
}

function messages(prompt: unknown, dialect: Dialect): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of arr(prompt)) {
    const content = m.content;
    switch (m.role) {
      case 'system':
        out.push({ role: 'system', content: str(content) });
        break;
      case 'user':
        out.push({ role: 'user', content: userContent(arr(content)) });
        break;
      case 'assistant': {
        const parts = arr(content);
        const text = parts.filter((p) => p.type === 'text').map((p) => str(p.text)).join('');
        const calls: ChatToolCall[] = parts
          .filter((p) => p.type === 'tool-call')
          .map((p) => ({
            id: str(p.toolCallId),
            type: 'function',
            function: { name: str(p.toolName), arguments: typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {}) },
          }));
        const thought = parts.filter((p) => p.type === 'reasoning').map((p) => str(p.text)).join('');
        const details = dialect === 'openrouter' ? reasoningDetails(parts) : [];
        out.push({
          role: 'assistant',
          // null only beside tool calls: an assistant message with neither content nor tool calls is invalid.
          content: text || (calls.length ? null : ''),
          ...(calls.length ? { tool_calls: calls } : {}),
          ...(dialect !== 'openrouter' && thought ? { reasoning_content: thought } : {}),
          ...(details.length ? { reasoning_details: details, ...(thought ? { reasoning: thought } : {}) } : {}),
        });
        break;
      }
      case 'tool': {
        const images: string[] = [];
        for (const p of arr(content)) {
          if (p.type !== 'tool-result') continue;
          const r = toolOutput(p.output);
          out.push({ role: 'tool', tool_call_id: str(p.toolCallId), content: r.text });
          images.push(...r.images);
        }
        // Chat completions carry no images in tool messages: they follow as user content.
        if (images.length) {
          out.push({ role: 'user', content: [{ type: 'text', text: 'Images from the tool result.' }, ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] });
        }
        break;
      }
      default:
        throw new UnsupportedRequest(`Unsupported message role: ${str(m.role).slice(0, 20)}`);
    }
  }
  return out;
}

function toolChoice(choice: unknown): unknown {
  const c = (choice ?? {}) as { type?: unknown; toolName?: unknown };
  if (c.type === 'tool') return { type: 'function', function: { name: str(c.toolName) } };
  return c.type === 'none' || c.type === 'required' ? c.type : 'auto';
}

/** Gateway call options (as fx sent them) to a streaming chat completions request for `model`. */
export function toChatRequest(call: unknown, model: string, dialect: Dialect): ChatRequest {
  const c = (call ?? {}) as Record<string, unknown>;
  const tools = arr(c.tools).filter((t) => t.type === 'function');
  const body: ChatRequest = { model, messages: messages(c.prompt, dialect), stream: true };
  // OpenRouter always streams usage and calls stream_options deprecated; OpenCode streams it only when asked.
  if (dialect !== 'openrouter') body.stream_options = { include_usage: true };
  if (tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: str(t.name), description: str(t.description), parameters: t.inputSchema ?? { type: 'object' } } }));
    body.tool_choice = toolChoice(c.toolChoice);
  }
  if (typeof c.maxOutputTokens === 'number') body.max_tokens = c.maxOutputTokens;
  for (const [from, to] of [['temperature', 'temperature'], ['topP', 'top_p'], ['seed', 'seed'], ['presencePenalty', 'presence_penalty'], ['frequencyPenalty', 'frequency_penalty']] as const) {
    if (typeof c[from] === 'number') body[to] = c[from];
  }
  if (Array.isArray(c.stopSequences) && c.stopSequences.length) body.stop = c.stopSequences;
  return body;
}

// --- Response stream ------------------------------------------------------------------------------------------------

const FINISH: Record<string, string> = { stop: 'stop', length: 'length', tool_calls: 'tool-calls', function_call: 'tool-calls', content_filter: 'content-filter', error: 'error' };

type ChatUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
};

function usage(u: ChatUsage | undefined): Part {
  const input = u?.prompt_tokens;
  const output = u?.completion_tokens;
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  const reasoning = u?.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    inputTokens: { total: input, noCache: input === undefined ? undefined : input - cached, cacheRead: cached, cacheWrite: u?.prompt_tokens_details?.cache_write_tokens ?? 0 },
    outputTokens: { total: output, text: output === undefined ? undefined : output - reasoning, reasoning },
  };
}

/** The `data: [DONE]` event that ends an OpenAI-style stream. */
const DONE = Symbol('done');

/** One upstream SSE event (lines already split on \n): its data, DONE, or null for comments and blank lines. */
function parseEvent(block: string): unknown | null {
  const data = block
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).replace(/^ /, ''))
    .join('\n');
  if (data === '[DONE]') return DONE;
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch {
    return null; // ponytail: a malformed event is skipped; fx retries a turn that never finishes
  }
}

/**
 * Splits an SSE byte stream into events, ending at `data: [DONE]` (a server may keep the connection open after it).
 * Lines may end in CRLF, LF, or CR. Stopping early (return, or DONE) cancels the body, closing the connection.
 */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = body.getReader();
  let ended = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      // Normalize line ends; a CR at the very end may be the first half of a CRLF still in transit.
      const held = !done && buffer.endsWith('\r') ? '\r' : '';
      buffer = buffer.slice(0, buffer.length - held.length).replace(/\r\n?/g, '\n');
      let at: number;
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const event = parseEvent(buffer.slice(0, at));
        buffer = buffer.slice(at + 2);
        if (event === DONE) return;
        if (event !== null) yield event;
      }
      buffer += held;
      if (done) break;
    }
    ended = true;
    const last = parseEvent(buffer);
    if (last !== null && last !== DONE) yield last;
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The error a chat chunk carries (OpenRouter streams `{error: {code, message}}`), if any. */
export function chunkError(chunk: unknown): { status: number; message: string } | null {
  const e = (chunk as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (!e || typeof e !== 'object') return null;
  const code = typeof e.code === 'number' ? e.code : Number(e.code);
  return { status: Number.isInteger(code) && code >= 400 && code <= 599 ? code : 502, message: str(e.message).slice(0, 300) };
}

/**
 * Chat completion chunks to Gateway stream parts. Tool calls are assembled from their deltas and emitted whole when the
 * response finishes; the finish part is emitted at the end of the stream, after any trailing usage chunk.
 */
export async function* toStreamParts(chunks: AsyncIterable<unknown>): AsyncGenerator<Part> {
  /** Tool calls in arrival order; `byIndex` maps a delta's index to the call it currently continues. */
  const calls: { id: string; name: string; args: string }[] = [];
  const byIndex = new Map<number, number>();
  // Unique per response: a provider that omits ids would otherwise repeat call_0 across turns (duplicate tool_call_id).
  const fallbackId = `call_${crypto.randomUUID().slice(0, 8)}`;
  let text: string | null = null;
  let reasoning: string | null = null;
  /** OpenRouter reasoning details of the open reasoning block, merged as OpenRouter's own AI SDK provider does. */
  let details: Part[] = [];
  let finish: string | null = null;
  let lastUsage: ChatUsage | undefined;
  let n = 0;
  const closeText = function* () {
    if (text !== null) yield { type: 'text-end', id: text };
    text = null;
  };
  const closeReasoning = function* () {
    // fx keeps a reasoning part's provider metadata and sends it back as providerOptions (verified on libfx 0.0.13).
    if (reasoning !== null) yield { type: 'reasoning-end', id: reasoning, ...(details.length ? { providerMetadata: { openrouter: { reasoning_details: details } } } : {}) };
    reasoning = null;
    details = [];
  };
  const mergeDetail = (d: Part) => {
    const last = details.at(-1);
    if (d.type === 'reasoning.text' && last?.type === 'reasoning.text') {
      last.text = str(last.text) + str(d.text);
      last.signature ||= d.signature;
      last.format ||= d.format;
    } else if (d.type === 'reasoning.summary' && last?.type === 'reasoning.summary') {
      last.summary = str(last.summary) + str(d.summary);
      last.format ||= d.format;
    } else details.push({ ...d });
  };

  yield { type: 'stream-start', warnings: [] };
  for await (const chunk of chunks) {
    const err = chunkError(chunk);
    if (err) {
      yield* closeReasoning();
      yield* closeText();
      yield { type: 'error', error: { message: err.message, status: err.status } };
      finish = 'error';
      break;
    }
    const c = chunk as { usage?: ChatUsage; choices?: { delta?: Record<string, unknown>; finish_reason?: unknown }[] };
    if (c.usage) lastUsage = c.usage;
    const choice = c.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    // OpenRouter: `reasoning_details` (structured, with signatures) and its plain-text copy `reasoning`; OpenCode:
    // `reasoning_content`. With details present, their text is the reasoning, as in OpenRouter's provider.
    const structured = arr(delta.reasoning_details);
    const thought = structured.length
      ? structured.map((d) => (d.type === 'reasoning.text' ? str(d.text) : d.type === 'reasoning.summary' ? str(d.summary) : '')).join('')
      : str(delta.reasoning) || str(delta.reasoning_content);
    if (thought || structured.length) {
      yield* closeText();
      if (reasoning === null) yield { type: 'reasoning-start', id: (reasoning = `reasoning-${n++}`) };
      structured.forEach(mergeDetail);
      if (thought) yield { type: 'reasoning-delta', id: reasoning, delta: thought };
    }
    const content = str(delta.content);
    if (content) {
      yield* closeReasoning();
      if (text === null) yield { type: 'text-start', id: (text = `text-${n++}`) };
      yield { type: 'text-delta', id: text, delta: content };
    }
    for (const tc of arr(delta.tool_calls)) {
      const fn = (tc.function ?? {}) as { name?: unknown; arguments?: unknown };
      const id = str(tc.id);
      let at: number | undefined;
      if (typeof tc.index === 'number') {
        at = byIndex.get(tc.index);
        // Some servers reuse an index for the next parallel call: a different id there is a new call.
        if (at !== undefined && id && calls[at]!.id && calls[at]!.id !== id) at = undefined;
      } else if (calls.length && (!id || calls.at(-1)!.id === id)) {
        at = calls.length - 1; // no index: a fragment without a new id continues the last call
      }
      if (at === undefined) {
        at = calls.push({ id: '', name: '', args: '' }) - 1;
        if (typeof tc.index === 'number') byIndex.set(tc.index, at);
      }
      const call = calls[at]!;
      if (id) call.id = id;
      if (typeof fn.name === 'string' && fn.name) call.name = fn.name;
      call.args += str(fn.arguments);
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason;
  }
  yield* closeReasoning();
  yield* closeText();
  if (finish === 'error') return; // fx retries an errored response; a finish part would end the turn as done
  for (const [i, call] of calls.entries()) {
    yield { type: 'tool-call', toolCallId: call.id || `${fallbackId}_${i}`, toolName: call.name, input: call.args.trim() || '{}' };
  }
  // No finish reason means the stream was cut: end without a finish part, so fx treats it as interrupted.
  if (finish === null) return;
  const unified = calls.length && finish === 'stop' ? 'tool-calls' : (FINISH[finish] ?? 'other');
  yield { type: 'finish', finishReason: { unified, raw: finish }, usage: usage(lastUsage) };
}

/**
 * Gateway stream parts as the `text/event-stream` body fx reads. `onCancel` runs when the reader gives up. Nothing is
 * read ahead of fx, so the provider's idle timer runs only while fx waits for a part (gateway-fetch.ts).
 */
export function partsToSse(parts: AsyncIterable<Part>, onCancel?: () => unknown): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const it = parts[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { value, done } = await it.next();
          if (done) controller.close();
          else controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
        } catch (e) {
          controller.error(e);
        }
      },
      cancel(reason) {
        // First stop the source (aborting the provider request); a return() would queue behind a read that is waiting
        // on a silent provider.
        onCancel?.();
        it.return?.(reason)?.catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}
