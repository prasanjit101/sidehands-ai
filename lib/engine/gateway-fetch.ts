// Destination-restricted transport for the engine (spec §7.2, §13).
// Exactly one model provider's origin (the AI Gateway unless `origin` says otherwise) and the extension's own packaged
// assets can be reached; anything else is rejected before any network I/O, so page content can never steer requests
// elsewhere, and a provider's key can never reach another provider.

import { GATEWAY_ORIGIN, LIMITS } from '../shared/limits';

export interface GatewayRequestInfo {
  /** protocol//host/path only: no query, fragment, credentials, headers, or body. */
  url: string;
  status?: number;
  ms: number;
  /** Error name only (e.g. TimeoutError, AbortError, TypeError) or 'blocked_destination'. */
  error?: string;
}

/**
 * `timeoutMs` bounds the wait for response headers; `idleMs` bounds each read of a provider's response body after them
 * (spec §11.3, A21: a stream that stalls mid-turn fails instead of hanging until the turn's time limit). `origin`
 * is the one provider origin allowed (one of PROVIDERS' origins; default: the AI Gateway).
 */
export function createGatewayFetch(
  opts: { timeoutMs?: number; idleMs?: number; origin?: string; onRequest?(info: GatewayRequestInfo): void } = {},
): typeof fetch {
  const origin = opts.origin ?? GATEWAY_ORIGIN;
  const timeoutMs = opts.timeoutMs ?? LIMITS.gatewayRequestTimeoutMs;
  const idleMs = opts.idleMs ?? LIMITS.gatewayIdleTimeoutMs;
  const report = (info: GatewayRequestInfo) => {
    try {
      opts.onRequest?.(info);
    } catch {
      // Accounting must never break transport.
    }
  };

  const gatewayFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : String(input);
    const target = classify(raw, origin);
    if (!target) {
      report({ url: describe(raw), ms: 0, error: 'blocked_destination' });
      throw new TypeError(`Blocked request to a destination other than the model provider: ${describe(raw)}`);
    }

    // Keep every caller signal (init and Request) and add the timeout (spec §7.2).
    const timeout = new AbortController();
    const signals = [timeout.signal];
    if (input instanceof Request) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);
    const timer = setTimeout(
      () => timeout.abort(new DOMException(`Model request timed out after ${timeoutMs} ms`, 'TimeoutError')),
      timeoutMs,
    );

    const started = performance.now();
    const ms = () => Math.round(performance.now() - started);
    try {
      const response = await globalThis.fetch(input, {
        ...init,
        signal: AbortSignal.any(signals),
        // A redirect would re-send the credential and page-derived prompt to wherever it points (spec §13).
        ...(target === 'provider' ? { redirect: 'error' as const, credentials: 'omit' as const } : {}),
      });
      report({ url: describe(raw), status: response.status, ms: ms() });
      return target === 'provider' ? idleBounded(response, idleMs, timeout) : response;
    } catch (error) {
      report({ url: describe(raw), ms: ms(), error: error instanceof Error ? error.name : 'Error' });
      throw error;
    } finally {
      // The headers arrived: from here only silence in the body times out (idleBounded); a long stream is fine.
      clearTimeout(timer);
    }
  };
  return gatewayFetch as typeof fetch;
}

/**
 * The body errors when a read waits `ms` with no data, and the request is aborted (the caller's own signal still
 * works). Only a waiting read is timed: a reader that pauses between reads never stalls the response.
 */
function idleBounded(response: Response, ms: number, request: AbortController): Response {
  if (!response.body) return response;
  const source = response.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      // With no buffer (highWaterMark 0), pull runs only while the reader waits for a chunk.
      async pull(c) {
        const timer = setTimeout(() => {
          const reason = new DOMException(`The model response stalled for ${ms} ms`, 'TimeoutError');
          c.error(reason);
          request.abort(reason);
        }, ms);
        try {
          const { value, done } = await source.read();
          if (done) c.close();
          else c.enqueue(value);
        } catch (e) {
          c.error(e); // a no-op once the stall errored it
        } finally {
          clearTimeout(timer);
        }
      },
      cancel: (reason) => source.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function classify(raw: string, origin: string): 'provider' | 'extension' | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:' && url.origin === origin) return 'provider';
  // Compare protocol + host, not `origin`: non-special schemes have origin "null" outside Chrome.
  const own = extensionBase();
  if (own && own.host && url.protocol === own.protocol && url.host === own.host) return 'extension';
  return null;
}

function extensionBase(): URL | null {
  try {
    return new URL(browser.runtime.getURL('/'));
  } catch {
    return null;
  }
}

function describe(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 200);
  } catch {
    return 'invalid-url';
  }
}
