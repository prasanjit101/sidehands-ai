// Engine-neutral adapter (spec §6.3). Nothing outside lib/engine/ may import an engine package.

import type { GoFamily, ProviderId, ToolOutcome } from '../shared/types';

export type JsonSchema = Record<string, unknown>;

/** A turn's prompt: a string, or text and image blocks (spec §6.3). Image data is canonical base64. */
export type EnginePromptBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type EnginePrompt = string | EnginePromptBlock[];

export interface EngineCapabilities {
  checkpoint: boolean;
  steer: boolean;
  /** Per engine; the model's own image support is tracked in lib/agent/models.ts. */
  imageToolResults: boolean;
}

export interface HostToolSpec {
  /** 1–64 chars: letters, digits, _ or - */
  name: string;
  description: string;
  inputSchema: JsonSchema;
  execute(input: unknown, ctx: { signal: AbortSignal }): Promise<ToolOutcome>;
}

export type EngineEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; callId: string; name: string }
  | { type: 'tool_end'; callId: string; name: string; isError: boolean }
  /** Accepted steering entered the turn (spec §3.6). */
  | { type: 'steering_applied'; text: string }
  /** The history was compacted between two steps of the turn (spec §7.2); `replaced` messages went into the summary. */
  | { type: 'compacted'; replaced: number }
  /** The model request failed and is sent again after a wait. `discardText`: the text it streamed is void. */
  | { type: 'retry'; attempt: number; of: number; discardText: boolean };

export interface EngineUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface EngineTurnResult {
  /** 'cancelled' when the turn was cancelled; otherwise the engine's normalized stop reason. */
  stopReason: string;
  usage?: EngineUsage;
}

export interface EngineTurn {
  /** Single consumer, owned by the service worker (spec §7.4). */
  events: AsyncIterable<EngineEvent>;
  /** Rejects on transport/provider failure; resolves `{stopReason:'cancelled'}` on cancel. */
  result: Promise<EngineTurnResult>;
  /**
   * Present only when capabilities.steer. `host`: a note from the extension, not the user, so compaction does not keep
   * it word for word.
   */
  steer?(text: string, opts?: { host?: boolean }): Promise<void>;
  cancel(): void;
}

export interface EngineConversation {
  startTurn(input: EnginePrompt, signal: AbortSignal): EngineTurn;
  /** Present only when capabilities.checkpoint. Idle only. */
  checkpoint?(): Promise<Uint8Array>;
  /**
   * Replaces the history with a model-written summary of it, now (spec §7.2). Idle only: this is the on-demand
   * `/compact`. Reports what happened, so the host can tell the user; a false `summarized` means there was nothing to
   * summarize and the history is untouched. `usage`: what the summary cost; a rejection carries it as `usage` too.
   */
  compact?(): Promise<{ summarized: boolean; replaced: number; usage?: EngineUsage }>;
  close(): Promise<void>;
}

export interface EngineDiagnostic {
  kind: string;
  data?: Record<string, unknown>;
}

/** Which provider API serves the session's model (lib/engine/providers.ts). */
export interface ModelRoute {
  provider: ProviderId;
  /** The provider's own model ID (no "openrouter:" / "opencode-go:" prefix). */
  model: string;
  /** OpenCode Go: the API family the model speaks. */
  api?: GoFamily;
  maxOutputTokens?: number;
}

export interface CreateConversationConfig {
  route: ModelRoute;
  apiKey: string;
  instructions: string;
  tools: HostToolSpec[];
  /** Whether the model reads images; tool screenshots are withheld otherwise (spec §7.2). */
  imageInput: boolean;
  /** Destination-restricted transport for the route's provider (lib/engine/gateway-fetch.ts). */
  fetch: typeof fetch;
  /** Names the provider in transport errors; default "AI Gateway". */
  providerLabel?: string;
  /**
   * Called once before every model request of a turn (spec §7.2). `contextTokens`: input + output tokens of the last
   * step, 0 when unknown. A returned note means: compact now and end with this note.
   */
  beforeStep?: (info: { contextTokens: number }) => string | undefined;
  onDiagnostic?(d: EngineDiagnostic): void;
}

/** One request without tools or history. */
export type CompletionConfig = Pick<CreateConversationConfig, 'route' | 'apiKey' | 'instructions' | 'fetch' | 'providerLabel'> & {
  input: string;
  signal: AbortSignal;
};

export interface AgentEngine {
  readonly id: 'ai-sdk';
  readonly version: string;
  readonly capabilities: EngineCapabilities;
  createConversation(config: CreateConversationConfig): Promise<EngineConversation>;
  /** The reply's text. Rejects on a failed request, and on a reply that is empty or not finished cleanly. */
  complete(config: CompletionConfig): Promise<string>;
}
