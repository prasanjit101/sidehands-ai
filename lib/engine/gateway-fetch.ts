// Destination-restricted transport for the engine (spec §7.2, §13).
// Only the AI Gateway (and the extension's own packaged assets) can be reached; anything else is
// rejected before any network I/O, so page content can never steer requests elsewhere.

import { GATEWAY_ORIGIN, LIMITS } from '../shared/limits';

export interface GatewayRequestInfo {
  /** protocol//host/path only: no query, fragment, credentials, headers, or body. */
  url: string;
  status?: number;
  ms: number;
  /** Error name only (e.g. TimeoutError, AbortError, TypeError) or 'blocked_destination'. */
  error?: string;
}

export function createGatewayFetch(
  opts: { timeoutMs?: number; onRequest?(info: GatewayRequestInfo): void } = {},
): typeof fetch {
  const timeoutMs = opts.timeoutMs ?? LIMITS.gatewayRequestTimeoutMs;
  const report = (info: GatewayRequestInfo) => {
    try {
      opts.onRequest?.(info);
    } catch {
      // Accounting must never break transport.
    }
  };

  const gatewayFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : String(input);
    const target = classify(raw);
    if (!target) {
      report({ url: describe(raw), ms: 0, error: 'blocked_destination' });
      throw new TypeError(`Blocked request to a destination other than the AI Gateway: ${describe(raw)}`);
    }

    // Keep every caller signal (init and Request) and add the timeout (spec §7.2).
    const timeout = new AbortController();
    const signals = [timeout.signal];
    if (input instanceof Request) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);
    const timer = setTimeout(
      () => timeout.abort(new DOMException(`Gateway request timed out after ${timeoutMs} ms`, 'TimeoutError')),
      timeoutMs,
    );

    const started = performance.now();
    const ms = () => Math.round(performance.now() - started);
    try {
      const response = await globalThis.fetch(input, {
        ...init,
        signal: AbortSignal.any(signals),
        // A redirect would re-send the credential and page-derived prompt to wherever it points (spec §13).
        ...(target === 'gateway' ? { redirect: 'error' as const, credentials: 'omit' as const } : {}),
      });
      report({ url: describe(raw), status: response.status, ms: ms() });
      return response;
    } catch (error) {
      report({ url: describe(raw), ms: ms(), error: error instanceof Error ? error.name : 'Error' });
      throw error;
    } finally {
      // ponytail: the timeout covers the wait for response headers only. Streaming model output may
      // legitimately run longer; a stalled body is bounded by the run budget and Stop (spec §11.3).
      clearTimeout(timer);
    }
  };
  return gatewayFetch as typeof fetch;
}

function classify(raw: string): 'gateway' | 'extension' | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:' && url.origin === GATEWAY_ORIGIN) return 'gateway';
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
