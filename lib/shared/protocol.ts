// Sidebar <-> service worker protocol (spec §6.1). One long-lived Port per sidebar view,
// named `panel:<tabId>`. Every command carries `id`; the worker answers with a `reply`.
// The sidebar never owns the agent loop; it renders `state` and sends commands.

import type {
  ActivityEntry,
  AttentionResponseKind,
  CredentialState,
  DatasetSummary,
  ModelOption,
  SessionRecord,
} from './types';

export const PANEL_PORT_PREFIX = 'panel:';

export type PanelCommandBody =
  /** Start a new task (or a follow-up when the tab's session is idle/completed). */
  | { type: 'start'; tabId: number; task: string; modelId: string }
  /** Follow-up or, while a turn runs, steering (spec §3.6). */
  | { type: 'message'; sessionId: string; text: string }
  | { type: 'stop'; sessionId: string }
  | { type: 'resume'; sessionId: string }
  /** Stop and close this sidebar: an extension-owned explicit close (spec §4.1). */
  | { type: 'close'; sessionId: string }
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
  | { type: 'credential_set'; key: string; remember?: { passphrase: string } }
  | { type: 'credential_unlock'; passphrase: string }
  | { type: 'credential_lock' }
  | { type: 'credential_forget' }
  | { type: 'list_models' }
  | { type: 'dataset_page'; datasetId: string; offset: number; limit: number }
  | { type: 'dataset_export'; datasetId: string; format: 'json' | 'csv' }
  | { type: 'dataset_delete'; datasetId: string }
  | { type: 'clear_history'; tabId: number }
  | { type: 'ack_infobar_notice' }
  | { type: 'diagnostics_export' };

export type PanelCommand = PanelCommandBody & { id: string };

export interface PanelState {
  tabId: number;
  session: SessionRecord | null;
  /** Most recent activity for the session, oldest first (bounded). */
  activity: ActivityEntry[];
  datasets: DatasetSummary[];
  credential: CredentialState;
  remembered: boolean;
  models: ModelOption[];
  lastModelId: string | null;
  /** A running task on another tab blocks starting here (spec §3.1). */
  otherRunning: { sessionId: string; tabId: number; title: string } | null;
  infobarNoticeSeen: boolean;
  /** Fatal environment problem (no JSPI, engine failed to load). */
  environmentError: string | null;
}

export type PanelEvent =
  | { type: 'state'; state: PanelState }
  /** New or updated activity entries, batched (spec §7.4). Upsert by `id`. */
  | { type: 'activity'; entries: ActivityEntry[] }
  | { type: 'reply'; id: string; ok: true; data?: unknown }
  | { type: 'reply'; id: string; ok: false; error: string };
