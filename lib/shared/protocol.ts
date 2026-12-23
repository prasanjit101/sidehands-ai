// Sidebar <-> service worker protocol (spec §6.1). One long-lived Port per sidebar view,
// named `panel:<tabId>`. Every command carries `id`; the worker answers with a `reply`.
// The sidebar never owns the agent loop; it renders `state` and sends commands.

import type {
  ActivityEntry,
  Attachment,
  AttentionResponseKind,
  DatasetSummary,
  ModelOption,
  PasskeyInput,
  ProviderCredential,
  ProviderId,
  SessionRecord,
  SessionStatus,
} from './types';

export const PANEL_PORT_PREFIX = 'panel:';

// `generation` on message/stop/resume/close: the session generation the sidebar rendered (spec §6.1, §8.3). A command
// from a view that lags behind a newer run of the session is refused, never applied to that run.
export type PanelCommandBody =
  /** Start a new task (or a follow-up when the tab's session is idle/completed). */
  | { type: 'start'; tabId: number; task: string; modelId: string; attachments?: Attachment[]; recorded?: boolean }
  /** Follow-up or, while a turn runs, steering (spec §3.6). */
  | { type: 'message'; sessionId: string; generation: number; text: string; attachments?: Attachment[]; recorded?: boolean }
  /** Record what the user does in this tab, as numbered steps (record and repeat design). Not while a task runs. */
  | { type: 'record_start'; tabId: number }
  /** Whether this view is on screen: steps are taken only while one is, so recording never runs unseen (section 4). */
  | { type: 'record_visible'; tabId: number; visible: boolean }
  /** Done or Cancel. The reply's data is `{ steps }`, '' when there are none. */
  | { type: 'record_stop'; tabId: number }
  /** One request that tidies recorded steps (section 2). The reply's data is `{ steps }`; an error keeps the recorded ones. */
  | { type: 'tidy_steps'; tabId: number; steps: string; modelId: string }
  | { type: 'stop'; sessionId: string; generation: number }
  /** Drop older screenshots and page observations from this session's live conversation (spec §7.2). */
  | { type: 'compact'; sessionId: string; generation: number }
  /** Resume a stopped, failed or interrupted task: a fresh run from a fresh observation (spec §11.2). */
  | { type: 'resume'; sessionId: string; generation: number; text?: string; attachments?: Attachment[]; recorded?: true }
  /** Stop and close this sidebar: an extension-owned explicit close (spec §4.1). */
  | { type: 'close'; sessionId: string; generation: number }
  /** Begin a new session on this tab (e.g. a different model; spec §7.2). */
  | { type: 'new_session'; tabId: number }
  | {
      type: 'respond';
      sessionId: string;
      requestId: string;
      generation: number;
      response: AttentionResponseKind;
      text?: string;
    }
  | { type: 'revoke_grant'; sessionId: string; grantId: string }
  /**
   * Credentials are per model provider (spec §13.1). `passkey` is this device's passkey enrollment, when the user chose
   * "Remember": the key is then stored under its PRF output and unlocked with `credential_unlock`.
   */
  | { type: 'credential_set'; provider: ProviderId; key: string; passkey?: PasskeyInput }
  /** Unlock a remembered key: the sidebar ran the WebAuthn assertion and sends only its PRF output. */
  | { type: 'credential_unlock'; provider: ProviderId; prf: string }
  | { type: 'credential_lock'; provider: ProviderId }
  | { type: 'credential_forget'; provider: ProviderId }
  /** The provider's supported models; OpenRouter's are fetched and then included in `state.models`. */
  | { type: 'list_models'; provider: ProviderId }
  /** Remember the model the user picked, whether or not a task starts with it (spec §7.2). */
  | { type: 'set_model'; modelId: string }
  | { type: 'dataset_page'; datasetId: string; offset: number; limit: number }
  | { type: 'dataset_export'; datasetId: string; format: 'json' | 'csv' }
  | { type: 'dataset_delete'; datasetId: string }
  /** This tab's sessions, or with `all` every session that is not running, in every browser lifetime, and the settings (spec §13). */
  | { type: 'clear_history'; tabId: number; all?: boolean }
  /**
   * Bind an earlier session (another browser lifetime, a closed tab, or one replaced by New session) to this tab: an
   * explicit user action, never automatic (spec §8.1). It does not resume; Resume or a follow-up does that.
   */
  | { type: 'open_session'; tabId: number; sessionId: string }
  /** Delete one earlier session with its history, journal, datasets, and checkpoint (spec §9.5.5, §13). */
  | { type: 'delete_session'; sessionId: string }
  | { type: 'ack_infobar_notice' }
  | { type: 'diagnostics_export' };

export type PanelCommand = PanelCommandBody & { id: string };

/** A session no open tab's sidebar shows (spec §4 "restore history"): listed so it can be opened here or deleted. */
export interface EarlierSession {
  sessionId: string;
  title: string;
  url: string;
  task: string;
  status: SessionStatus;
  updatedAt: number;
}

export interface PanelState {
  tabId: number;
  session: SessionRecord | null;
  /** Most recent activity for the session, oldest first (bounded). */
  activity: ActivityEntry[];
  datasets: DatasetSummary[];
  /** Most recent first, bounded. */
  earlier: EarlierSession[];
  credentials: Record<ProviderId, ProviderCredential>;
  /** Every provider's supported models (OpenRouter's once listed), plus the session's own if it is none of them. */
  models: ModelOption[];
  lastModelId: string | null;
  /** A running task on another tab blocks starting here (spec §3.1). */
  otherRunning: { sessionId: string; generation: number; tabId: number; title: string } | null;
  infobarNoticeSeen: boolean;
  /** Fatal environment problem (e.g. the extension failed to start). */
  environmentError: string | null;
  /** This tab is being recorded. */
  recording: boolean;
}

export type PanelEvent =
  | { type: 'state'; state: PanelState }
  /** New or updated activity entries, batched (spec §7.4). Upsert by `id`. */
  | { type: 'activity'; entries: ActivityEntry[] }
  /** All the steps recorded so far. `ended`: the recording stopped without record_stop (the debugger went away). */
  | { type: 'recording'; steps: string; ended: boolean }
  | { type: 'reply'; id: string; ok: true; data?: unknown }
  | { type: 'reply'; id: string; ok: false; error: string };
