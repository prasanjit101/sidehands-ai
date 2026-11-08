// Engine-neutral adapter (spec §6.3). Nothing outside lib/engine/ may import an engine package.

import type { ToolOutcome } from '../shared/types';

export type JsonSchema = Record<string, unknown>;

/** A turn's prompt: a string, or text and image blocks (spec §6.3). Image data is canonical base64. */
export type EnginePromptBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type EnginePrompt = string | EnginePromptBlock[];

export interface EngineCapabilities {
  /** fx: yes. AI SDK: host must persist messages instead. */
  checkpoint: boolean;
  /** fx: turn.steer(). AI SDK: queue until the turn settles. */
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
  | { type: 'steering_applied'; text: string };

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
  /** Present only when capabilities.steer. */
  steer?(text: string): Promise<void>;
  cancel(): void;
}

export interface EngineConversation {
  startTurn(input: EnginePrompt, signal: AbortSignal): EngineTurn;
  /** Present only when capabilities.checkpoint. Idle only. */
  checkpoint?(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface EngineDiagnostic {
  kind: string;
  data?: Record<string, unknown>;
}

export interface CreateConversationConfig {
  modelId: string;
  apiKey: string;
  instructions: string;
  tools: HostToolSpec[];
  checkpoint?: Uint8Array;
  /** Destination-restricted transport (lib/engine/gateway-fetch.ts), routed for non-Gateway providers (route-fetch.ts). */
  fetch: typeof fetch;
  /** Names the provider in transport errors; default "AI Gateway". */
  providerLabel?: string;
  onDiagnostic?(d: EngineDiagnostic): void;
}

export interface AgentEngine {
  readonly id: 'fx' | 'ai-sdk';
  readonly version: string;
  readonly capabilities: EngineCapabilities;
  /** Throws a user-presentable Error when the runtime is unsupported (e.g. no JSPI). */
  checkSupport(): Promise<void>;
  createConversation(config: CreateConversationConfig): Promise<EngineConversation>;
  /** Gateway model IDs for suggestions (no capability data). */
  listModels(apiKey: string, fetchFn: typeof fetch): Promise<string[]>;
}
