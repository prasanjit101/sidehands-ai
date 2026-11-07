// fx calls the AI Gateway: POST /v4/ai/language-model for each model request and GET /coding-agent/v1/models for the
// catalog that tells it a model's limits and whether tool-result images may be sent (lib/agent/models.ts). For an
// OpenRouter or OpenCode session, this fetch answers both itself: model requests are translated to the provider's
// chat completions endpoint (lib/engine/openai-chat.ts), and the catalog lists the session's model as image- and
// tool-capable. `send` must be the destination-restricted transport for that provider's origin only (spec §7.2, §13).

import { GATEWAY_ORIGIN } from '../shared/limits';
import { chunkError, partsToSse, sseEvents, toChatRequest, toStreamParts, UnsupportedRequest, type Dialect } from './openai-chat';

export interface ProviderRoute {
  /** Shown in error messages, e.g. "OpenRouter". */
  label: string;
  chatUrl: string;
  /** The provider's own model ID. */
  model: string;
  /** The model ID fx was given (the session's), which the catalog entry must match. */
  catalogId: string;
  contextWindow?: number;
  maxOutput?: number;
  dialect: Dialect;
  /** Extra request headers (never the key: that comes from fx's own Authorization header). */
  extraHeaders?: Record<string, string>;
  /**
   * Providers that route a conversation by a client-supplied session id (OpenCode's `x-opencode-session`): fx's own
   * `x-session-id` is forwarded under this name, so a conversation keeps one id across its requests.
   */
  sessionHeader?: string;
}

const MAX_ERROR_BODY = 16 * 1024;

/** A Gateway-shaped error response: fx and lib/engine/fx.ts read only the status; the message is clipped text. */
function errorResponse(status: number, message: string): Response {
  return Response.json({ error: { message: message.slice(0, 300), type: 'provider_error' } }, { status });
}

/**
 * The status fx should see. A quota that ran out is a credit problem (402), not a rate limit to retry (some providers
 * send 429 `insufficient_quota`); an over-long prompt is 413, which lets fx compact and retry (spec §7.2).
 */
export function providerStatus(status: number, error: { code?: unknown; type?: unknown; message?: unknown } | undefined): number {
  const code = `${String(error?.code ?? '')} ${String(error?.type ?? '')}`;
  const message = String(error?.message ?? '');
  if (/insufficient_quota|insufficient_credits/i.test(code) || /quota (has been )?exhausted|insufficient credits/i.test(message)) return 402;
  if (status === 400 && /context (length|window)|maximum context|too many tokens|range of input length|prompt is too long/i.test(message)) return 413;
  return status;
}

/** At most MAX_ERROR_BODY bytes of the body as text; the rest is never read. */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_ERROR_BODY) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) bytes.set(p, (at += p.length) - p.length);
  return new TextDecoder().decode(bytes.subarray(0, MAX_ERROR_BODY));
}

async function readError(response: Response): Promise<{ code?: unknown; type?: unknown; message?: unknown } | undefined> {
  try {
    const body = JSON.parse(await readCapped(response)) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    return typeof body?.error === 'object' && body.error ? body.error : undefined;
  } catch {
    return undefined;
  }
}

/** `first`, then the rest; stopping early stops `rest` too (which cancels the provider's response body). */
async function* prepend<T>(first: T, rest: AsyncIterator<T>): AsyncGenerator<T> {
  let done = false;
  try {
    yield first;
    for (;;) {
      const next = await rest.next();
      if ((done = !!next.done)) return;
      yield next.value;
    }
  } finally {
    if (!done) await rest.return?.(undefined);
  }
}

export function createRouteFetch(route: ProviderRoute, send: typeof fetch): typeof fetch {
  const isGateway = (u: URL) => u.origin === GATEWAY_ORIGIN;

  async function chat(init: RequestInit | undefined): Promise<Response> {
    let call: unknown;
    try {
      const raw = init?.body;
      call = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer | Uint8Array));
    } catch {
      return errorResponse(400, 'The model request could not be read.');
    }
    let body: Record<string, unknown>;
    try {
      body = toChatRequest(call, route.model, route.dialect);
    } catch (e) {
      if (e instanceof UnsupportedRequest) return errorResponse(400, e.message);
      throw e;
    }
    const incoming = new Headers(init?.headers);
    const auth = incoming.get('authorization');
    if (!auth) return errorResponse(401, 'No API key.');
    const session = route.sessionHeader ? incoming.get('x-session-id') : null;
    // Aborted by fx's own signal, or when fx stops reading the translated stream (see below).
    const upstream = new AbortController();
    const response = await send(route.chatUrl, {
      method: 'POST',
      headers: {
        ...route.extraHeaders,
        ...(route.sessionHeader && session ? { [route.sessionHeader]: session } : {}),
        authorization: auth,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: init?.signal ? AbortSignal.any([init.signal, upstream.signal]) : upstream.signal,
    });
    if (!response.ok || !response.body) {
      const error = await readError(response);
      return errorResponse(providerStatus(response.status, error), String(error?.message ?? `${route.label} returned HTTP ${response.status}.`));
    }
    // An error before any output is answered as an HTTP error, so fx and the owner see its status (credits, rate
    // limit, key) instead of an interrupted response fx would retry blindly.
    const events = sseEvents(response.body)[Symbol.asyncIterator]();
    const first = await events.next();
    if (!first.done) {
      const err = chunkError(first.value);
      if (err) {
        await events.return?.(undefined);
        return errorResponse(providerStatus(err.status, { message: err.message }), err.message);
      }
    }
    const chunks = first.done ? (async function* () {})() : prepend(first.value, events);
    // fx stopping early aborts the provider request, closing the connection now rather than at the idle timeout, even
    // while a read waits on a silent provider.
    const translated = partsToSse(toStreamParts(chunks), () => upstream.abort(new DOMException('The engine stopped reading.', 'AbortError')));
    return new Response(translated, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    let url: URL | null = null;
    try {
      url = new URL(raw);
    } catch {
      // `send` refuses it below.
    }
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url && isGateway(url) && method === 'GET' && url.pathname === '/coding-agent/v1/models') {
      const entry = {
        id: route.catalogId,
        type: 'language',
        name: route.model,
        // Both image tags: fx forwards tool-result images (capture_page) only to models tagged with both.
        tags: ['tool-use', 'vision', 'file-input'],
        ...(route.contextWindow ? { context_window: route.contextWindow } : {}),
        ...(route.maxOutput ? { max_tokens: route.maxOutput } : {}),
      };
      return Response.json({ object: 'list', data: [entry] });
    }
    if (url && isGateway(url) && method === 'POST' && /^\/v\d+\/ai\/language-model$/.test(url.pathname)) return chat(init);
    // Anything else, including any other Gateway call, goes to `send`, which only reaches this provider's origin.
    return send(input, init);
  }) as typeof fetch;
}
