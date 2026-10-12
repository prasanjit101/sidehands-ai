// Minimal typing for the parts of libfx@0.0.13 (`libfx/wasm` = fx-sdk.js) that lib/engine/fx.ts uses.
// libfx ships no .d.ts. Shapes verified against node_modules/libfx/fx-sdk.js and its README.

declare module 'libfx/wasm' {
  export interface FxToolImage {
    type: 'image';
    mimeType: string;
    /** Canonical base64, no data: prefix. */
    data?: string;
    sourceRef?: string;
  }

  /** Rich host-tool result; ordinary objects are sent to the model as JSON text. */
  export interface FxTypedToolResult {
    type: 'libfx.tool-result';
    text: string;
    images: FxToolImage[];
    isError?: boolean;
  }

  export interface FxTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    execute(input: unknown, ctx: { signal: AbortSignal }): Promise<unknown>;
  }

  /** Runtime diagnostics (transport.*, runtime.*, acp.*, output.*). acp.* events carry full messages. */
  export interface FxDiagnosticEvent {
    type: string;
    timestamp: number;
    [key: string]: unknown;
  }

  export type FxTurnEvent =
    | { type: 'text_delta'; delta: string }
    | { type: 'reasoning_delta'; delta: string }
    | { type: 'tool_start'; id: string; name: string; input?: unknown; inputPreview?: string; inputTruncated?: boolean }
    | { type: 'tool_end'; id: string; name: string; content?: string; isError: boolean }
    | { type: 'user_message'; text: string };

  export interface FxUsage {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  }

  export interface FxTurnResult {
    stopReason: string;
    usage?: FxUsage;
  }

  /** One event consumer; leaving its iterator early cancels the turn. */
  export interface FxTurn extends AsyncIterable<FxTurnEvent> {
    readonly result: Promise<FxTurnResult>;
    steer(text: string): Promise<void>;
    cancel(): void;
  }

  export interface FxAgent {
    /** Throws synchronously when closed or when another prompt is running. */
    prompt(input: string, options?: { signal?: AbortSignal }): FxTurn;
    /** Idle only. */
    checkpoint(): Promise<Uint8Array>;
    close(): Promise<void>;
  }

  export interface CreateFxAgentOptions {
    apiKey: string;
    model?: string;
    instructions?: string;
    tools?: FxTool[];
    checkpoint?: Uint8Array;
    fetch?: typeof fetch;
    /** URL (fetched with the global fetch), Response, bytes, or compiled module. */
    wasm?: string;
    onEvent?(event: FxDiagnosticEvent): void;
  }

  export function createFxAgent(options: CreateFxAgentOptions): Promise<FxAgent>;
  export function listModels(options: { apiKey: string; fetch?: typeof fetch }): Promise<string[]>;
  export function supportsJspi(): boolean;
}
