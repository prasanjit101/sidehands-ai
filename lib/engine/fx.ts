// fx implementation of the engine adapter (spec §6.3, §7). The only file that imports libfx.
// `libfx/wasm` names no packaged asset, so we pass our own `wasm` URL (packaged by wxt.config.ts); the
// `libfx/browser` entry would hard-code a URL the MV3 build cannot resolve.

import {
  createFxEngine,
  listModels as fxListModels,
  supportsJspi,
  type FxEngine,
  type FxEngineEvent,
  type FxEngineTurn,
  type FxHostTool,
  type FxToolResult,
  type FxTurnEvent,
} from 'libfx/wasm';
import type { PublicPath } from 'wxt/browser';
import type { ToolOutcome, ToolStatus } from '../shared/types';
import type {
  AgentEngine,
  EngineConversation,
  EngineDiagnostic,
  EngineEvent,
  EnginePrompt,
  EngineTurn,
  EngineTurnResult,
  HostToolSpec,
} from './types';

/** Pinned in package.json; tags checkpoints (spec §6.3, §7.1). */
const FX_VERSION = '0.0.16';
const ERROR_SUMMARY_MAX = 300;
// ponytail: fx 0.0.16 retries 429/5xx forever (backoff 0.25 s doubling, capped at 30 s; re-verified on 0.0.16). Give up once
// they have lasted this long (in practice ~61 s); a hosted retry policy or Retry-After support is the upgrade.
const GATEWAY_RETRY_WINDOW_MS = 60_000;

type Redact = (error: unknown) => Error;
type Diagnose = ((d: EngineDiagnostic) => void) | undefined;

/**
 * One turn's view of its Gateway model requests. Fed by the transport and by fx's `acp.receive`
 * diagnostic, both synchronous with fx's own processing, so it follows the order in which fx queues
 * events and never races the event consumer.
 */
interface GatewayWatch {
  /** Status of the latest model response if it was an HTTP error; null after a success or while in flight. */
  failedStatus: number | null;
  /** performance.now() when the current run of 429/5xx responses began. */
  retryingSince: number | null;
  /** Status that exhausted the retry window; the transport then refuses further model requests. */
  gaveUp: number | null;
  /** Text fx wrote itself after a failed model response (never model output); dropped from `events`. */
  fxText: string[];
}

/** The running turn's watch, and the provider named in errors ("AI Gateway", "OpenRouter", …). */
interface Holder {
  turn: GatewayWatch;
  label: string;
}
const newWatch = (): GatewayWatch => ({ failedStatus: null, retryingSince: null, gaveUp: null, fxText: [] });

export const fxEngine: AgentEngine = {
  id: 'fx',
  version: FX_VERSION,
  capabilities: { checkpoint: true, steer: true, imageToolResults: true },

  async checkSupport() {
    if (!supportsJspi()) {
      throw new Error(
        'This browser cannot run the agent engine: WebAssembly JSPI is unavailable. Update Chrome or Edge to version 142 or newer.',
      );
    }
  },

  async createConversation(config) {
    const redact: Redact = (error) => redactError(error, config.apiKey);
    const holder = { turn: newWatch(), label: config.providerLabel ?? 'AI Gateway' };
    let agent: FxEngine;
    try {
      // `createFxEngine` keeps the conversation in this process, with `checkpoint()` for our own storage.
      // 0.0.16's `createFxAgent` is the *durable* agent: it owns the session, so turns lose steer/cancel.
      agent = await createFxEngine({
        apiKey: config.apiKey,
        model: config.modelId,
        instructions: config.instructions,
        tools: config.tools.map((spec) => toFxTool(spec, redact, config.onDiagnostic)),
        checkpoint: config.checkpoint,
        fetch: watchGateway(config.fetch, holder),
        // Packaged by wxt.config.ts; added at build time, so not in the generated PublicPath union (spec §7.1).
        wasm: browser.runtime.getURL('/fx-core.wasm' as PublicPath),
        onEvent: (event) => {
          noteFxText(event, holder.turn);
          forwardDiagnostic(event, config.onDiagnostic);
        },
      });
    } catch (error) {
      throw redact(error);
    }
    return conversation(agent, redact, holder);
  },

  async listModels(apiKey, fetchFn) {
    try {
      return await fxListModels({ apiKey, fetch: fetchFn });
    } catch (error) {
      throw redactError(error, apiKey);
    }
  },
};

function conversation(agent: FxEngine, redact: Redact, holder: Holder): EngineConversation {
  return {
    /** Throws synchronously if a turn is already running or the conversation is closed. */
    startTurn(input: EnginePrompt, signal): EngineTurn {
      const previous = holder.turn;
      const watch = (holder.turn = newWatch());
      let turn: FxEngineTurn;
      try {
        turn = agent.prompt(input, { signal });
      } catch (error) {
        holder.turn = previous; // the running turn keeps its watch
        throw error;
      }
      let cancelRequested = false;
      const cancelled = (stopReason?: string) => cancelRequested || signal.aborted || stopReason === 'cancelled';
      // A turn whose latest model request got an HTTP error ended on it. fx resolves 4xx as 'refused'
      // (after trying its own recovery, e.g. compaction on overflow), so the status decides (spec §6.3, §15).
      const gatewayFailure = () => {
        const status = watch.gaveUp ?? watch.failedStatus;
        return status === null ? null : gatewayError(status, holder.label);
      };
      const result: Promise<EngineTurnResult> = turn.result.then(
        (r) => {
          const failure = cancelled(r.stopReason) ? null : gatewayFailure();
          if (failure) throw failure;
          return { stopReason: typeof r.stopReason === 'string' ? r.stopReason : 'unknown', usage: r.usage ?? {} };
        },
        (error: unknown) => {
          // Contract: a cancelled turn resolves, even if fx surfaced the cancellation as a failure.
          if (cancelled()) return { stopReason: 'cancelled' };
          throw gatewayFailure() ?? redact(error);
        },
      );
      void result.catch(() => {}); // the owner awaits it; avoid an unhandled rejection meanwhile
      return {
        events: singleConsumer(turn, watch),
        result,
        // async: fx throws synchronously for empty/oversized text; callers get a rejection instead.
        async steer(text) {
          await turn.steer(text);
        },
        cancel() {
          cancelRequested = true;
          turn.cancel();
        },
      };
    },
    checkpoint: () => agent.checkpoint(),
    close: () => agent.close(),
  };
}

/**
 * The service worker is the single consumer (spec §7.4). Iterating twice throws. Normal completion
 * leaves the turn alone; leaving the loop early (break/throw) cancels it, as fx does, because an
 * unread turn would otherwise stall under fx's backpressure. A failed turn ends the stream quietly:
 * the (redacted) error is reported once, through `result`.
 */
function singleConsumer(turn: FxEngineTurn, watch: GatewayWatch): AsyncIterable<EngineEvent> {
  let taken = false;
  return {
    [Symbol.asyncIterator]() {
      if (taken) throw new Error('EngineTurn.events has a single consumer');
      taken = true;
      return mapEvents(turn, watch);
    },
  };
}

async function* mapEvents(turn: FxEngineTurn, watch: GatewayWatch): AsyncGenerator<EngineEvent, void, undefined> {
  try {
    for await (const event of turn) {
      if (event.type === 'text_delta') {
        // fx's own report of a failed request (it embeds the raw Gateway body). The failure reaches the
        // owner once, redacted, through `result`; raw transport data stays out of the activity log (spec §13, §15).
        const at = watch.fxText.indexOf(event.delta);
        if (at >= 0) {
          watch.fxText.splice(0, at + 1); // earlier entries were chunks fx filtered out itself
          continue;
        }
      }
      const mapped = mapEvent(event);
      if (mapped) yield mapped;
    }
  } catch {
    // Surfaced by `result`.
  }
}

function mapEvent(event: FxTurnEvent): EngineEvent | null {
  switch (event.type) {
    case 'text_delta':
      return { type: 'text', delta: event.delta };
    case 'tool_start':
      return { type: 'tool_start', callId: event.id, name: event.name };
    case 'tool_end':
      return { type: 'tool_end', callId: event.id, name: event.name, isError: event.isError };
    case 'user_message':
      return { type: 'steering_applied', text: event.text };
    default:
      return null; // reasoning is never displayed or relied on (spec §7.4)
  }
}

function toFxTool(spec: HostToolSpec, redact: Redact, onDiagnostic: Diagnose): FxHostTool {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    // fx 0.0.16 runs a call alone (`writes` defaults to `!idempotent`). Browser control is stateful and
    // tab-scoped, so no call here is safe to run twice or concurrently (spec §5.4, §9.6).
    idempotent: false,
    async execute(input, { signal }) {
      let outcome: ToolOutcome;
      try {
        outcome = await spec.execute(input, { signal });
      } catch (error) {
        // Tools are expected to return outcomes; a throw is a bug. Never hand fx the raw error.
        const name = error instanceof Error ? error.name : 'Error';
        try {
          onDiagnostic?.({ kind: 'engine.tool_threw', data: { tool: spec.name, error: name } });
        } catch {
          // diagnostics are best-effort
        }
        outcome =
          signal.aborted || name === 'AbortError'
            ? { status: 'cancelled', summary: 'The tool call was cancelled.' }
            : { status: 'error', summary: `Tool failed: ${redact(error).message}`.slice(0, ERROR_SUMMARY_MAX) };
      }
      return toFxResult(outcome);
    },
  };
}

// The action may have happened (`uncertain`) or waits on the user (`needs_attention`): flagging either
// as a tool error would invite a blind retry (spec §9.2). Every other non-success status is a failure.
const NOT_FAILED = new Set<ToolStatus>(['success', 'uncertain', 'needs_attention']);

/**
 * JSON text, or fx's typed result when there are images (spec §7.7). A failed outcome is thrown, which
 * is libfx's own idiom for a tool error (libfx/mcp): fx then reports tool_end.isError and sends the model
 * the same JSON as an error result. A typed result cannot carry the flag alone, because the 0.0.13 core
 * rejects `images: []` as an invalid typed tool result.
 */
function toFxResult(outcome: ToolOutcome): string | FxToolResult {
  if (!outcome || typeof outcome !== 'object') {
    return toFxResult({ status: 'error', summary: 'The tool returned no result.' });
  }
  const { images, ...rest } = outcome;
  let text: string;
  try {
    text = JSON.stringify(rest);
  } catch {
    return toFxResult({ status: 'error', summary: 'The tool result could not be serialized.' });
  }
  const rich: FxToolResult | undefined = images?.length
    ? {
        type: 'libfx.tool-result',
        text,
        images: images.map((image) => ({ type: 'image', mimeType: image.mimeType, data: image.data })),
      }
    : undefined;
  if (NOT_FAILED.has(rest.status)) return rich ?? text;
  throw Object.assign(new Error(text), rich && { toolResult: rich });
}

/**
 * Wraps the transport to watch model requests (catalog GETs are fx's business and it tolerates their
 * failure). HTTP errors pass through so fx can recover (it compacts and retries on context overflow);
 * the turn's outcome is decided when it settles. Persistent 429/5xx, which fx would retry indefinitely,
 * are cut off after GATEWAY_RETRY_WINDOW_MS (spec §7.2, §11.3).
 */
function watchGateway(fetchFn: typeof fetch, holder: Holder): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'GET') return fetchFn(input, init);
    const watch = holder.turn;
    if (watch.gaveUp !== null) throw gatewayError(watch.gaveUp, holder.label); // fx retries a throw once; no new request
    watch.failedStatus = null;
    const response = await fetchFn(input, init);
    const { status } = response;
    const retryable = status === 429 || status >= 500;
    watch.failedStatus = status >= 400 ? status : null;
    watch.retryingSince = retryable ? (watch.retryingSince ?? performance.now()) : null;
    if (retryable && performance.now() - watch.retryingSince! >= GATEWAY_RETRY_WINDOW_MS) {
      watch.gaveUp = status;
      void response.body?.cancel().catch(() => {});
      throw gatewayError(status, holder.label);
    }
    return response;
  }) as typeof fetch;
}

/** Records text fx queues after a failed model response: fx wrote it, the model did not. */
function noteFxText(event: FxEngineEvent, watch: GatewayWatch): void {
  if (event.type !== 'acp.receive' || (watch.failedStatus === null && watch.gaveUp === null)) return;
  const message = event.message as
    | { method?: unknown; params?: { update?: { sessionUpdate?: unknown; content?: { text?: unknown } } } }
    | undefined;
  const update = message?.method === 'session/update' ? message.params?.update : undefined;
  const text = update?.sessionUpdate === 'agent_message_chunk' ? update.content?.text : undefined;
  if (typeof text === 'string' && text) watch.fxText.push(text);
}

const GATEWAY_REASONS: Record<number, string> = {
  401: 'rejected the API key',
  402: 'reports insufficient credits',
  403: 'denied this API key access',
  413: 'rejected the conversation as too large for this model',
  429: 'is rate limiting requests; try again later',
};

/** User-presentable and free of the response body; `status` lets the owner choose what to ask for (spec §15). */
function gatewayError(status: number, label: string): Error {
  const reason =
    GATEWAY_REASONS[status] ??
    (status >= 500 ? 'is unavailable; try again later' : 'rejected the request; check the model ID');
  // "The AI Gateway …", but "OpenRouter …": other providers are proper names.
  const subject = label === 'AI Gateway' ? 'The AI Gateway' : label;
  return Object.assign(new Error(`${subject} ${reason} (HTTP ${status}).`), { name: 'GatewayHttpError', status });
}

// fx diagnostics that carry no conversation content. acp.* events hold full prompts, tool results,
// and model output, and permission.* holds tool requests, so they never leave the adapter (spec §15).
const FORWARDED_EVENTS = new Set([
  'runtime.start',
  'runtime.ready',
  'runtime.exit',
  'transport.start',
  'transport.response',
  'transport.error',
  'transport.retry',
  'output.backpressure',
  'output.discarded',
]);
const FORWARDED_FIELDS = [
  'attempt',
  'nextAttempt',
  'method',
  'endpoint',
  'model',
  'status',
  'elapsedMs',
  'requestId',
  'generationId',
  'provider',
  'error',
  'code',
  'bufferedBytes',
  'bufferedEvents',
  'bytes',
  'reason',
] as const;

function forwardDiagnostic(event: FxEngineEvent, onDiagnostic: Diagnose): void {
  if (!onDiagnostic || !FORWARDED_EVENTS.has(event.type)) return;
  const data: Record<string, unknown> = {};
  // The real `FxEngineEvent` is a discriminated union with no index signature, so look up the forwarded
  // fields through a record; only primitives are copied, so nothing structural leaks (spec §17).
  const fields = event as unknown as Record<string, unknown>;
  for (const key of FORWARDED_FIELDS) {
    const value = fields[key];
    if (typeof value === 'number' || typeof value === 'boolean') data[key] = value;
    else if (typeof value === 'string') data[key] = value.slice(0, 200);
  }
  onDiagnostic({ kind: `fx.${event.type}`, data });
}

/** Keeps the original error (and its code/type) unless its message or stack contains the credential. */
function redactError(error: unknown, secret: string): Error {
  const checkable = secret.length >= 8; // real Gateway keys are far longer; avoids matching trivial strings
  const leaks = (text: string | undefined) => checkable && !!text?.includes(secret);
  if (error instanceof Error && !leaks(error.message) && !leaks(error.stack)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const copy = new Error(checkable ? message.split(secret).join('[redacted]') : message);
  if (error instanceof Error) copy.name = error.name;
  return copy;
}
