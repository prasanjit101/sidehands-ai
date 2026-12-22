// AI SDK implementation of the engine adapter (spec §6.3, §7). With lib/engine/providers.ts, the only code that
// imports the AI SDK.
//
// The host owns the loop: one `streamText` call per step (a model call plus the tools it asked for), over a JSON
// history this file keeps. Steering, compaction and screenshots are applied between steps, so nothing depends on an
// `experimental_` API.

import './zod-jitless'; // first: before the AI SDK builds any zod schema
import { jsonSchema, RetryError, streamText, tool, type LanguageModelUsage, type ModelMessage, type ToolSet } from 'ai';
import type { ToolOutcome, ToolStatus } from '../shared/types';
import { languageModel } from './providers';
import type {
  AgentEngine,
  CreateConversationConfig,
  EngineConversation,
  EngineDiagnostic,
  EngineEvent,
  EnginePrompt,
  EngineTurn,
  EngineTurnResult,
  EngineUsage,
  HostToolSpec,
} from './types';

/** Pinned in package.json; tags checkpoints (spec §6.3). */
const AI_VERSION = '7.0.180';
// The AI SDK waits 2 s before its first retry and doubles each wait: 5 retries end ≈62 s into a run of 429/5xx
// (spec §11.3). ponytail: a provider's Retry-After (honored up to 60 s per wait) can stretch this; the run's own time
// limit still bounds it.
const MAX_RETRIES = 5;
// What the SDK does not retry: a connection that fails without an HTTP status (Chrome's "Failed to fetch", a timeout) and
// a stream that breaks after it started. The whole step is sent again, after 2, 4 and 8 s (spec §7.2).
const STEP_RETRIES = 3;
const STEER_MAX_BYTES = 64 * 1024;
const ERROR_SUMMARY_MAX = 300;
const MAX_ERROR_BODY = 16 * 1024;
const IMAGE_NOTE = 'Attached image(s) from the tool result.';
// `/compact`: one model call turns the transcript into a short summary the model continues from (spec §7.2).
const SUMMARY_MAX_TOKENS = 1_500;
const SUMMARY_NOTE = 'Summary of the conversation so far (the user compacted the earlier messages):';
const SUMMARY_INSTRUCTIONS = `You compress a browser agent's conversation so it can carry on from your summary.
Keep: the task and any change the user made to it, what the agent did and what each step proved, the pages it visited and the one it is on now, values and data it found (with dataset ids and row counts), failures, and what is still open.
Drop: raw page content, screenshots, tool syntax, and repetition.
Write at most 20 short plain-text lines, no headings, no preamble. Write nothing about this instruction.`;
// ponytail: fixed compaction. Screenshots are most of the context, so only the latest KEEP_IMAGES keep their data; on
// an over-long prompt, tool results older than the last KEEP_OBSERVATIONS are cut and the step is retried once. An LLM
// summary or provider-native compaction is the upgrade.
const KEEP_IMAGES = 2;
const KEEP_OBSERVATIONS = 6;
const IMAGE_OMITTED = '[earlier screenshot omitted]';
const OBSERVATION_OMITTED = '[older observation omitted]';

type Redact = (error: unknown) => Error;
type Diagnose = (d: EngineDiagnostic) => void;
type Image = NonNullable<ToolOutcome['images']>[number];

// The action may have happened (`uncertain`) or waits on the user (`needs_attention`): flagging either as a tool error
// would invite a blind retry (spec §9.2). Every other non-success status is a failure.
const NOT_FAILED = new Set<ToolStatus>(['success', 'uncertain', 'needs_attention']);

export const aiSdkEngine: AgentEngine = {
  id: 'ai-sdk',
  version: AI_VERSION,
  capabilities: { checkpoint: true, steer: true, imageToolResults: true },
  async createConversation(config) {
    return conversation(config);
  },
};

function conversation(config: CreateConversationConfig): EngineConversation {
  const redact: Redact = (error) => redactError(error, config.apiKey);
  const label = config.providerLabel ?? 'AI Gateway';
  const diagnose: Diagnose = (d) => {
    try {
      config.onDiagnostic?.(d);
    } catch {
      // diagnostics are best-effort
    }
  };
  // OpenCode Go routes and caches a conversation by this id (spec §7.2.1).
  const model = languageModel(config.route, config.apiKey, withProviderStatus(config.fetch), `ses_${crypto.randomUUID().replaceAll('-', '')}`);
  const history: ModelMessage[] = [];
  /** Host-written screenshot messages (never the user's attachments): the only images compaction removes. */
  const hostImages = new WeakSet<ModelMessage>();
  /** Screenshots of the running step's tool calls, by call id, until the step's messages are in the history. */
  const pendingImages = new Map<string, Image[]>();
  /** Tool calls started so far: a failed step that started one is never sent again (spec §11.2). */
  let toolsStarted = 0;
  const counted = config.tools.map((t): HostToolSpec => ({ ...t, execute: (input, ctx) => (toolsStarted++, t.execute(input, ctx)) }));
  const tools = toolSet(counted, pendingImages, redact, diagnose);
  let current: { cancel(): void } | null = null;
  /** A `/compact` request is in flight: it mutates the history, so no turn or second compaction may overlap it. */
  let compacting: AbortController | null = null;
  let closed = false;

  return {
    /** Throws synchronously if a turn is already running or the conversation is closed. */
    startTurn(input: EnginePrompt, signal): EngineTurn {
      if (closed) throw new Error('The conversation is closed.');
      if (compacting) throw new Error('The conversation is being compacted.');
      if (current) throw new Error('A turn is already running.');
      const abort = new AbortController();
      const stop = AbortSignal.any([signal, abort.signal]);
      const events = channel<EngineEvent>();
      const steering: string[] = [];
      /** Steering in the history whose request the provider has not accepted yet: not reported as applied. */
      const unconfirmed: string[] = [];
      let settled = false;
      /** The running step has shown text. */
      let textShown = false;
      const cancel = () => abort.abort(new DOMException('The turn was cancelled.', 'AbortError'));
      current = { cancel };
      history.push(userMessage(input));

      const deliverSteering = () => {
        for (const text of steering.splice(0)) {
          history.push({ role: 'user', content: text });
          unconfirmed.push(text);
        }
      };

      /** One model call and its tools. Returns how many tool results it produced, and why the model stopped. */
      const step = async (attempt: AbortSignal): Promise<{ toolResults: number; finishReason: string; usage?: LanguageModelUsage }> => {
        textShown = false;
        const run = streamText({
          model,
          instructions: config.instructions,
          messages: history,
          tools,
          // Browser actions are stateful and tab-scoped: never two at once (spec §7.3).
          toolCallConcurrency: 1,
          maxRetries: MAX_RETRIES,
          // The SDK's own `streamRetries` stays off: it covers neither a failed connection nor a timeout, and gives no
          // marker of where the retry began, so text already shown would repeat. The turn loop below retries instead.
          maxOutputTokens: config.route.maxOutputTokens,
          abortSignal: AbortSignal.any([stop, attempt]),
          // Errors are reported once, redacted, through `result`; the default handler would log raw provider bodies.
          onError: () => {},
        });
        let failure: { error: unknown } | null = null;
        let toolResults = 0;
        let finishReason = 'other';
        let usage: LanguageModelUsage | undefined;
        for await (const part of run.fullStream) {
          switch (part.type) {
            case 'start-step':
              // The provider accepted the request: the steering it carries reached the model (spec §3.6).
              for (const text of unconfirmed.splice(0)) events.push({ type: 'steering_applied', text });
              break;
            case 'text-delta':
              if (!part.text) break;
              textShown = true;
              events.push({ type: 'text', delta: part.text });
              break;
            case 'tool-call':
              events.push({ type: 'tool_start', callId: part.toolCallId, name: part.toolName });
              break;
            case 'tool-result':
              toolResults++;
              events.push({ type: 'tool_end', callId: part.toolCallId, name: part.toolName, isError: failed(part.output) });
              break;
            case 'tool-error':
              toolResults++;
              events.push({ type: 'tool_end', callId: part.toolCallId, name: part.toolName, isError: true });
              break;
            case 'finish-step':
              finishReason = part.finishReason;
              usage = part.usage;
              break;
            case 'error':
              failure = { error: part.error };
              break;
          }
        }
        if (failure) throw failure.error;
        if (stop.aborted) throw stop.reason;
        history.push(...(await run.responseMessages));
        const images = [...pendingImages.values()].flat();
        pendingImages.clear();
        if (images.length && config.imageInput) {
          const message: ModelMessage = {
            role: 'user',
            content: [
              { type: 'text', text: IMAGE_NOTE },
              ...images.map((i) => ({ type: 'file' as const, mediaType: i.mimeType, data: { type: 'data' as const, data: i.data } })),
            ],
          };
          hostImages.add(message);
          history.push(message);
        }
        return { toolResults, finishReason, usage };
      };

      const result: Promise<EngineTurnResult> = (async () => {
        const usage: EngineUsage = {};
        let stepNo = 0;
        let retries = 0;
        try {
          for (;;) {
            if (stop.aborted) return { stopReason: 'cancelled', usage };
            deliverSteering();
            if (dropOldImages(history, hostImages)) diagnose({ kind: 'engine.compacted', data: { kind: 'images' } });
            const started = performance.now();
            stepNo++;
            const startedBefore = toolsStarted;
            const attempt = new AbortController();
            let outcome: Awaited<ReturnType<typeof step>>;
            try {
              outcome = await step(attempt.signal);
            } catch (error) {
              pendingImages.clear();
              attempt.abort(); // nothing of the failed request may still run beside its retry
              if (stop.aborted) throw error;
              if (statusOf(error) === 413 && dropOldObservations(history)) {
                // Over-long prompt: cut older observations and retry the step (spec §7.2). A second 413 finds none to cut.
                diagnose({ kind: 'engine.compacted', data: { kind: 'observations' } });
                continue;
              }
              if (retries >= STEP_RETRIES || toolsStarted > startedBefore || !transient(error)) throw error;
              retries++;
              diagnose({ kind: 'engine.step_retry', data: { step: stepNo, attempt: retries, error: engineError(error, label, redact).name, status: statusOf(error) } });
              events.push({ type: 'retry', attempt: retries, of: STEP_RETRIES, discardText: textShown });
              await pause(2_000 * 2 ** (retries - 1), stop);
              continue;
            }
            retries = 0;
            addUsage(usage, outcome.usage);
            diagnose({
              kind: 'engine.step',
              data: { step: stepNo, provider: config.route.provider, finishReason: outcome.finishReason, tools: outcome.toolResults, elapsedMs: Math.round(performance.now() - started) },
            });
            if (outcome.finishReason === 'content-filter') throw contentFilterError(label);
            // Tool results go back to the model. Steering that arrived during the last response gets one more request
            // instead of being dropped (spec §3.6). Checked and settled in one synchronous run, so a steer can't slip
            // between the check and `settled`.
            if (outcome.toolResults > 0 || steering.length > 0) continue;
            settled = true;
            return { stopReason: outcome.finishReason === 'length' ? 'max_output_tokens' : 'end_turn', usage };
          }
        } catch (error) {
          settled = true;
          if (stop.aborted) return { stopReason: 'cancelled', usage };
          const failure = engineError(error, label, redact);
          diagnose({ kind: 'engine.step_failed', data: { step: stepNo, error: failure.name, status: (failure as { status?: number }).status } });
          throw failure;
        } finally {
          settled = true;
          current = null;
          events.end();
        }
      })();
      void result.catch(() => {}); // the owner awaits it; avoid an unhandled rejection meanwhile

      let taken = false;
      return {
        events: {
          [Symbol.asyncIterator]() {
            if (taken) throw new Error('EngineTurn.events has a single consumer');
            taken = true;
            // Leaving the loop early cancels the turn: nobody would see its events. A failed turn ends the stream
            // quietly; the error is reported once, through `result`.
            return (async function* () {
              let finished = false;
              try {
                yield* events.drain();
                finished = true;
              } finally {
                if (!finished) cancel();
              }
            })();
          },
        },
        result,
        async steer(text) {
          if (typeof text !== 'string' || !text.trim()) throw new Error('Steering text is empty.');
          if (new TextEncoder().encode(text).length > STEER_MAX_BYTES) throw new Error('Steering text is too long.');
          if (settled) throw new Error('The turn has ended.');
          steering.push(text);
        },
        cancel,
      };
    },

    async checkpoint() {
      if (current || compacting) throw new Error('A checkpoint can only be taken between turns.');
      return new TextEncoder().encode(JSON.stringify(history.map(withoutImages)));
    },

    /**
     * On-demand `/compact` (spec §7.2): replace the history with a model-written summary, so a long conversation
     * continues from its state rather than its transcript. Between turns only; a failed summary leaves the history as
     * it was, so nothing is lost by retrying.
     */
    async compact() {
      if (closed) throw new Error('The conversation is closed.');
      if (current) throw new Error('The conversation can only be compacted between turns.');
      if (compacting) throw new Error('The conversation is already being compacted.');
      // One message is the task itself: there is no conversation to summarize yet.
      if (history.length < 2) return { summarized: false, replaced: 0 };
      const abort = new AbortController();
      compacting = abort;
      let text: string;
      try {
        const run = streamText({
          model,
          system: SUMMARY_INSTRUCTIONS,
          // Images would cost the most and say the least in a summary; the text says what they showed.
          messages: history.map(withoutImages),
          maxOutputTokens: SUMMARY_MAX_TOKENS,
          maxRetries: MAX_RETRIES,
          abortSignal: abort.signal,
          // Reported once, redacted, below; the default handler would log raw provider bodies.
          onError: () => {},
        });
        text = (await run.text).trim();
      } catch (error) {
        if (closed) throw new Error('The conversation is closed.');
        throw engineError(error, label, redact);
      } finally {
        if (compacting === abort) compacting = null;
      }
      if (closed) throw new Error('The conversation is closed.');
      if (!text) throw new Error('The model returned no summary, so the conversation was left as it was.');
      const replaced = history.length;
      history.splice(0, replaced, { role: 'user', content: `${SUMMARY_NOTE}\n\n${text}` });
      diagnose({ kind: 'engine.compacted', data: { kind: 'summary', messages: replaced } });
      return { summarized: true, replaced };
    },

    async close() {
      closed = true;
      current?.cancel();
      compacting?.abort(new DOMException('The conversation was closed.', 'AbortError'));
    },
  };
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

/** Unbounded single-reader queue: the loop never waits for the reader. */
function channel<T>() {
  const items: T[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const notify = () => {
    wake?.();
    wake = null;
  };
  return {
    push(item: T) {
      if (done) return;
      items.push(item);
      notify();
    },
    end() {
      done = true;
      notify();
    },
    async *drain(): AsyncGenerator<T, void, undefined> {
      for (;;) {
        if (items.length) yield items.shift()!;
        else if (done) return;
        else await new Promise<void>((r) => (wake = r));
      }
    },
  };
}

function userMessage(input: EnginePrompt): ModelMessage {
  if (typeof input === 'string') return { role: 'user', content: input };
  return {
    role: 'user',
    content: input.map((b) =>
      b.type === 'text' ? { type: 'text' as const, text: b.text } : { type: 'file' as const, mediaType: b.mimeType, data: { type: 'data' as const, data: b.data } },
    ),
  };
}

const failed = (output: unknown) => !NOT_FAILED.has((output as ToolOutcome | null)?.status as ToolStatus);

function toolSet(specs: HostToolSpec[], pendingImages: Map<string, Image[]>, redact: Redact, diagnose: Diagnose): ToolSet {
  const set: ToolSet = {};
  for (const spec of specs) {
    set[spec.name] = tool({
      description: spec.description,
      // Each tool validates its own input (lib/tools); the schema is for the model.
      inputSchema: jsonSchema(spec.inputSchema),
      async execute(input: unknown, { toolCallId, abortSignal }) {
        const { images, ...rest } = await runTool(spec, input, abortSignal ?? new AbortController().signal, redact, diagnose);
        if (images?.length) pendingImages.set(toolCallId, images);
        return rest as ToolOutcome;
      },
      // A failed outcome is an error result, with the same JSON the model would otherwise see (spec §7.7).
      toModelOutput: ({ output }) => ({ type: failed(output) ? 'error-text' : 'text', value: serialize(output) }),
    });
  }
  return set;
}

async function runTool(spec: HostToolSpec, input: unknown, signal: AbortSignal, redact: Redact, diagnose: Diagnose): Promise<ToolOutcome> {
  let outcome: ToolOutcome;
  try {
    outcome = await spec.execute(input, { signal });
  } catch (error) {
    // Tools are expected to return outcomes; a throw is a bug. Never hand the model the raw error.
    const name = error instanceof Error ? error.name : 'Error';
    diagnose({ kind: 'engine.tool_threw', data: { tool: spec.name, error: name } });
    return signal.aborted || name === 'AbortError'
      ? { status: 'cancelled', summary: 'The tool call was cancelled.' }
      : { status: 'error', summary: `Tool failed: ${redact(error).message}`.slice(0, ERROR_SUMMARY_MAX) };
  }
  if (!outcome || typeof outcome !== 'object') return { status: 'error', summary: 'The tool returned no result.' };
  return outcome;
}

function serialize(outcome: unknown): string {
  try {
    return JSON.stringify(outcome);
  } catch {
    return JSON.stringify({ status: 'error', summary: 'The tool result could not be serialized.' });
  }
}

function addUsage(total: EngineUsage, u: LanguageModelUsage | undefined): void {
  if (!u) return;
  const add = (key: keyof EngineUsage, n: number | undefined) => {
    if (typeof n === 'number') total[key] = (total[key] ?? 0) + n;
  };
  add('inputTokens', u.inputTokens);
  add('outputTokens', u.outputTokens);
  add('cacheReadTokens', u.inputTokenDetails?.cacheReadTokens);
  add('cacheWriteTokens', u.inputTokenDetails?.cacheWriteTokens);
  add('reasoningTokens', u.outputTokenDetails?.reasoningTokens);
}

/** Keeps image data in the latest KEEP_IMAGES host screenshot messages only. True when it removed any. */
function dropOldImages(history: ModelMessage[], hostImages: WeakSet<ModelMessage>): boolean {
  let kept = 0;
  let changed = false;
  for (let i = history.length - 1; i >= 0; i--) {
    if (!hostImages.has(history[i]!) || ++kept <= KEEP_IMAGES) continue;
    history[i] = { role: 'user', content: IMAGE_OMITTED };
    changed = true;
  }
  return changed;
}

/** Replaces the results of tool messages older than the last KEEP_OBSERVATIONS. True when it cut anything. */
function dropOldObservations(history: ModelMessage[]): boolean {
  let seen = 0;
  let changed = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.role !== 'tool' || ++seen <= KEEP_OBSERVATIONS) continue;
    history[i] = {
      ...m,
      content: m.content.map((p) => {
        if (p.type !== 'tool-result' || (p.output.type !== 'text' && p.output.type !== 'error-text') || p.output.value === OBSERVATION_OMITTED) return p;
        changed = true;
        return { ...p, output: { type: p.output.type, value: OBSERVATION_OMITTED } };
      }),
    };
  }
  return changed;
}

/** For checkpoints: the history with image data replaced by a note. */
function withoutImages(m: ModelMessage): ModelMessage {
  if (m.role !== 'user' || typeof m.content === 'string') return m;
  return { ...m, content: m.content.map((p) => (p.type === 'text' ? p : { type: 'text' as const, text: '[image omitted]' })) };
}

// --- Errors ---------------------------------------------------------------------------------------------------------

const GATEWAY_REASONS: Record<number, string> = {
  401: 'rejected the API key',
  402: 'reports insufficient credits',
  403: 'denied this API key access',
  413: 'rejected the conversation as too large for this model',
  429: 'is rate limiting requests; try again later',
};

/** User-presentable and free of the response body; `status` lets the owner choose what to ask for (spec §15). */
function httpError(status: number, label: string): Error {
  const reason =
    GATEWAY_REASONS[status] ??
    (status >= 500 ? 'is unavailable; try again later' : 'rejected the request; check the model ID');
  return Object.assign(new Error(`${subject(label)} ${reason} (HTTP ${status}).`), { name: 'GatewayHttpError', status });
}

// "The AI Gateway …", but "OpenRouter …": other providers are proper names.
const subject = (label: string) => (label === 'AI Gateway' ? 'The AI Gateway' : label);

function contentFilterError(label: string): Error {
  return Object.assign(new Error(`${subject(label)} blocked the response with its content filter.`), { name: 'ContentFilterError' });
}

interface ErrorBody {
  code?: unknown;
  type?: unknown;
  message?: unknown;
}

/**
 * The status a provider error stands for, after provider quirks. HTTP errors (APICallError, the Gateway's own) and errors
 * sent inside a stream (StreamProviderError, with the provider's `code`, `type` and `message`) all carry `statusCode`.
 * A stream that broke carries the 200 it started with, which says nothing about the failure: no status.
 */
function statusOf(error: unknown): number | undefined {
  const e = (RetryError.isInstance(error) ? error.lastError : error) as ({ statusCode?: unknown } & ErrorBody) | null;
  if (!e || typeof e !== 'object' || typeof e.statusCode !== 'number' || e.statusCode < 400) return undefined;
  return providerStatus(e.statusCode, e);
}

/** Worth sending the step again: no HTTP status (network, timeout, broken stream), or a 429/5xx the SDK has not retried. */
function transient(error: unknown): boolean {
  const status = statusOf(error);
  return status === undefined || (!RetryError.isInstance(error) && (status === 429 || status >= 500));
}

/**
 * The status the SDK should see. A quota that ran out is a credit problem (402), not a rate limit to retry (some
 * providers send 429 `insufficient_quota`); an over-long prompt is 413, which triggers compaction (spec §7.2).
 */
export function providerStatus(status: number, error: ErrorBody | undefined): number {
  const code = `${String(error?.code ?? '')} ${String(error?.type ?? '')}`;
  const message = String(error?.message ?? '');
  if (/insufficient_quota|insufficient_credits/i.test(code) || /quota (has been )?exhausted|exceeded (?:your )?(?:current )?quota|insufficient credits/i.test(message)) return 402;
  if (
    status === 400 &&
    (/context[_ ](length|window|limit)|maximum context|maximum number of tokens|too many tokens|range of input length|prompt is too long|input (?:token count|length)/i.test(message) ||
      /context_length_exceeded/i.test(code))
  ) {
    return 413;
  }
  return status;
}

/** Applies providerStatus to error responses before the SDK reads them, so a spent quota is never retried. */
function withProviderStatus(send: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await send(input, init);
    if (response.status !== 400 && response.status !== 429) return response;
    const text = await readCapped(response);
    let body: { error?: unknown } | null = null;
    try {
      body = JSON.parse(text) as { error?: unknown } | null;
    } catch {
      // not JSON: match the text itself
    }
    const raw = body && typeof body === 'object' ? (body as { error?: unknown }) : null;
    const error = (
      typeof raw?.error === 'string'
        ? { message: raw.error }
        : raw?.error && typeof raw.error === 'object'
          ? raw.error
          : (raw ?? { message: text })
    ) as ErrorBody;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(text, { status: providerStatus(response.status, error), statusText: response.statusText, headers });
  }) as typeof fetch;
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
  } catch {
    // a stalled or aborted error body: classify what arrived
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) bytes.set(p, (at += p.length) - p.length);
  return new TextDecoder().decode(bytes.subarray(0, MAX_ERROR_BODY));
}

function engineError(error: unknown, label: string, redact: Redact): Error {
  if (error instanceof Error && (error.name === 'GatewayHttpError' || error.name === 'ContentFilterError')) return error;
  const status = statusOf(error);
  return status === undefined ? redact(RetryError.isInstance(error) ? error.lastError : error) : httpError(status, label);
}

/** Keeps the original error (and its code/type) unless its message or stack contains the credential. */
export function redactError(error: unknown, secret: string): Error {
  const checkable = secret.length >= 8; // real keys are far longer; avoids matching trivial strings
  const leaks = (text: string | undefined) => checkable && !!text?.includes(secret);
  if (error instanceof Error && !leaks(error.message) && !leaks(error.stack)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const copy = new Error(checkable ? message.split(secret).join('[redacted]') : message);
  if (error instanceof Error) copy.name = error.name;
  return copy;
}
