// Domain types shared by the service worker and the sidebar (spec §8, §10, §11).
// Types only: no runtime code, so both contexts can import freely.

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'needs_attention'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'interrupted';

/** Identity carried by every callback, tool call, response, and result (spec §8.3). */
export interface RunFence {
  sessionId: string;
  runId: string;
  generation: number;
}

export type ToolStatus =
  | 'success'
  | 'not_found'
  | 'stale_reference'
  | 'not_interactable'
  | 'timeout'
  | 'needs_attention'
  | 'cancelled'
  | 'uncertain'
  | 'invalid_input'
  | 'unavailable'
  | 'unsupported'
  | 'rejected'
  | 'error';

/** Structured result every host tool returns (spec §9.2). Serialized to JSON for the model. */
export interface ToolOutcome {
  status: ToolStatus;
  /** One short sentence the model and the activity log can show. */
  summary: string;
  data?: unknown;
  /** Verification evidence observed after the action. */
  evidence?: string;
  /** Recovery hint for the model, e.g. "call inspect_page". */
  hint?: string;
  /** Images for image-capable engines/models (capture_page). Base64, no data: prefix. */
  images?: { mimeType: 'image/png' | 'image/jpeg'; data: string }[];
}

export type ScriptEffect = 'ui_state' | 'form_values' | 'submit' | 'navigate' | 'network' | 'destructive';

/** Image types the engine accepts (PNG, JPEG, GIF, WebP). */
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/**
 * A file the user attached to a task or message. Image data is canonical base64 (no `data:` prefix);
 * text data is the file's UTF-8 text.
 */
export type Attachment =
  | {
      kind: 'image';
      name: string;
      mimeType: ImageMime;
      data: string;
      /** Card preview drawn by the sidebar (`data:` URL). Display only: it never reaches the model. */
      thumb?: string;
    }
  | { kind: 'text'; name: string; mimeType: string; data: string };

/**
 * A file as the conversation shows it: the name and kind, plus a small preview for an image. The file's bytes are not
 * kept in the activity log (spec §7.7, §13); the preview is what the card needs.
 */
export interface AttachedFile {
  name: string;
  kind: 'image' | 'text';
  mimeType: string;
  /** `data:image/jpeg;base64,…` of a thumbnail, when the sidebar could draw one. */
  thumb?: string;
}

export interface PageToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  untrustedContentHint?: boolean;
  /** Any other annotation the page supplied, kept verbatim for display. */
  [key: string]: unknown;
}

/** A WebMCP tool on the assigned page (spec §9.6). */
export interface PageToolRecord {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations?: PageToolAnnotations;
  origin: string;
  frameId: string;
  documentEpoch: number;
  /** SHA-256 hex of name + description + schema (spec §9.6.3). */
  definitionHash: string;
  /** `page__<name>` when exposed as a first-class start-snapshot tool. */
  exposedAs?: string;
}

export interface Grant {
  grantId: string;
  kind: 'action_script' | 'webmcp';
  origin: string;
  /** WebMCP only. */
  toolName?: string;
  /** WebMCP only. */
  definitionHash?: string;
  createdAt: number;
}

export type ApprovalDetail =
  | {
      kind: 'action_script';
      purpose: string;
      code: string;
      args: unknown;
      effects: ScriptEffect[];
      world: 'isolated' | 'page';
      worldReason?: string;
      origin: string;
      frameId: string;
    }
  | {
      kind: 'webmcp';
      toolName: string;
      origin: string;
      frameId: string;
      args: unknown;
      description: string;
      riskSignals: string[];
      definitionHash: string;
    };

export type AttentionCategory =
  | 'approval'
  | 'information'
  | 'manual_step'
  | 'dialog'
  | 'foreground'
  | 'sidebar_closed'
  | 'user_navigation'
  | 'uncertain_outcome'
  | 'popup'
  | 'debugger'
  | 'recovery'
  | 'first_entry';

export type AttentionResponseKind =
  | 'allow_once'
  | 'allow_task'
  | 'reject'
  | 'provide_info'
  | 'completed'
  | 'dialog_accept'
  | 'dialog_dismiss'
  | 'resume'
  | 'stop'
  | 'continue';

/** Human-input request (spec §10). */
export interface AttentionRequest {
  requestId: string;
  fence: RunFence;
  category: AttentionCategory;
  reason: string;
  /** The exact action or information needed. */
  proposal?: string;
  approval?: ApprovalDetail;
  dialog?: { dialogType: 'confirm' | 'prompt' | 'beforeunload'; message: string; defaultPrompt?: string; url: string };
  evidence?: string;
  responses: AttentionResponseKind[];
  createdAt: number;
}

export type ActionStatus = 'prepared' | 'dispatched' | 'verified' | 'failed' | 'cancelled' | 'uncertain';

/** Action journal entry (spec §11.1). */
export interface ActionRecord {
  actionId: string;
  sessionId: string;
  runId: string;
  generation: number;
  tool: string;
  /** Redacted, bounded argument summary. Never a secret value. */
  argsSummary: string;
  target: { tabId: number; frameId?: string; documentEpoch: number; url?: string };
  precondition?: string;
  status: ActionStatus;
  evidence?: string;
  retry: 'safe' | 'unsafe' | 'reconcile';
  grantId?: string;
  createdAt: number;
  updatedAt: number;
}

interface ActivityBase {
  id: string;
  sessionId: string;
  runId: string | null;
  at: number;
}

export type ActivityEntry =
  | (ActivityBase & { kind: 'user'; text: string; steering?: boolean; files?: AttachedFile[] })
  | (ActivityBase & { kind: 'assistant'; text: string })
  | (ActivityBase & {
      kind: 'tool';
      callId: string;
      tool: string;
      status: 'running' | ToolStatus;
      summary: string;
      script?: { mode: 'extract' | 'action'; purpose: string; code: string; world?: 'isolated' | 'page' };
      datasetId?: string;
      /** A screenshot the tool took, as a `data:image/jpeg;base64,…` URL small enough to keep (capture_page). */
      shot?: string;
    })
  /** `reconciled`: the user answered a recovery card; recovery treats every action before it as settled (spec §11.2). */
  | (ActivityBase & { kind: 'status'; text: string; reconciled?: boolean })
  | (ActivityBase & { kind: 'error'; text: string; action?: string })
  | (ActivityBase & { kind: 'result'; text: string; evidence?: string });

/** Scraped data kept locally (spec §9.5.5). */
export interface DatasetRecord {
  datasetId: string;
  sessionId: string;
  runId: string;
  label: string;
  createdAt: number;
  updatedAt: number;
  sources: { url: string; frameId: string; at: number; codeHash: string; rows: number }[];
  fields: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
  dedupeKey?: string;
  /** Batches were added during a turn that has not ended cleanly yet; left set when Stop, a failure, or worker loss ended it. */
  incomplete?: boolean;
}

export interface DatasetSummary {
  datasetId: string;
  label: string;
  rowCount: number;
  fields: string[];
  truncated: boolean;
  /** The job that filled it was interrupted, or is still running (spec §9.5.5 partial completion). */
  incomplete: boolean;
  batches: number;
  updatedAt: number;
}

/** Persisted session record (spec §8.1). Contains no credential. */
export interface SessionRecord {
  sessionId: string;
  browserSessionId: string;
  ownerTabId: number;
  ownerWindowId: number;
  tabTitle: string;
  tabUrl: string;
  task: string | null;
  /** The latest message that carried a recording (record and repeat design, section 5). */
  routine?: string;
  /**
   * Set while the first-entry check is due: browser actions since it became due, or since the last progress report
   * (record and repeat design, section 5).
   */
  check?: number;
  modelId: string;
  /** 'fx': a session saved before the AI SDK engine replaced libfx. */
  engineId: 'fx' | 'ai-sdk';
  engineVersion: string;
  status: SessionStatus;
  currentRunId: string | null;
  generation: number;
  desiredPanelOpen: boolean;
  documentEpoch: number;
  lastCheckpointId: string | null;
  webmcp: { available: boolean; apiShape?: string; toolSetHash?: string };
  pageTools: PageToolRecord[];
  grants: Grant[];
  pendingAttention: AttentionRequest | null;
  lastActionId: string | null;
  /** User-facing terminal outcome text. */
  result: { text: string; evidence?: string } | null;
  failure: string | null;
  usage: { modelRequests: number; actions: number; inputTokens: number; outputTokens: number };
  createdAt: number;
  updatedAt: number;
  /** When an earlier session was opened in its current tab (open_session); the tab shows its latest bound session. */
  boundAt?: number;
  /**
   * Background tabs the agent opened for this task, oldest first (spec §3.7). `seen`: the user has brought it to the
   * front, so the agent keeps working in it but never closes it; if it goes to another page while the agent works
   * elsewhere, it is the user's and leaves this list.
   */
  helperTabs?: { tabId: number; seen?: boolean }[];
  /** The collapsed tab group the helper tabs go in, once made. */
  helperGroupId?: number;
}

export type CredentialState = 'not_set' | 'locked' | 'set';

/** Where model requests go (spec §7.2): the Vercel AI Gateway, OpenRouter, or OpenCode Go. */
export type ProviderId = 'gateway' | 'openrouter' | 'opencode-go';

/**
 * A passkey enrollment as the sidebar produced it (spec §13.1): the public credential handle and the PRF output for this
 * extension's fixed salt. Both are base64. The output is a one-time secret on its way to the vault; the credential ID is
 * a public handle the sidebar may show again.
 */
export interface PasskeyInput {
  credentialId: string;
  prf: string;
}

export interface ProviderCredential {
  state: CredentialState;
  remembered: boolean;
  /** The enrolled passkey's credential ID, or null: this is the only extra input an unlock assertion needs. */
  passkey: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  image: boolean;
  /** False for custom IDs that have not passed the browser-tool acceptance tests (spec §7.2). */
  tested: boolean;
  provider: ProviderId;
  /** Known limits (OpenRouter and OpenCode Go models); maxOutput caps each response. */
  contextWindow?: number;
  maxOutput?: number;
  /** OpenCode Go: the API family the model is served on (lib/engine/providers.ts). */
  api?: GoFamily;
}

/** OpenCode Go API families this extension speaks. */
export type GoFamily = 'chat-completions' | 'messages';
