// Contract between the host tools (lib/tools/index.ts) and the session controller that implements it.
// One ToolContext per run; every member is bound to that run's fence (spec §8.3).

import type { RefRegistry } from '../cdp/snapshot';
import type { TabTarget } from '../cdp/target';
import type {
  ActionRecord,
  AttentionRequest,
  AttentionResponseKind,
  Grant,
  PageToolRecord,
  RunFence,
  ToolOutcome,
  ToolStatus,
} from '../shared/types';

export interface ToolActivity {
  tool: string;
  status: 'running' | ToolStatus;
  summary: string;
  script?: { mode: 'extract' | 'action'; purpose: string; code: string; world?: 'isolated' | 'page' };
  datasetId?: string;
  /** `data:image/jpeg;base64,…` of a screenshot this call took, for its card in the conversation. */
  shot?: string;
}

/** What `update_progress` carries: items handled and verified so far, and where to go on from (spec §11.3). */
export interface ProgressReport {
  done: number;
  total?: number;
  note: string;
}

export interface ToolContext {
  readonly fence: RunFence;
  readonly target: TabTarget;
  readonly refs: RefRegistry;
  /** Engine supports image tool results AND the session's model accepts images (capture_page). */
  readonly imageResults: boolean;

  /**
   * Resolves true when the run may dispatch effects now. Blocks while the session is
   * needs_attention (dialog, sidebar-closed pause, approval pending elsewhere). Resolves false when
   * the fence no longer holds (stopped, new generation, tab gone, signal aborted) — the tool then
   * returns {status:'cancelled'} without any effect.
   */
  gate(signal: AbortSignal): Promise<boolean>;

  /** Host budgets (spec §11.3). Returns a rejecting outcome when exceeded, else null. Counts the action. */
  checkBudget(tool: string, args: unknown): ToolOutcome | null;

  /**
   * The refusal while a message the user sent from the first-entry card is unread, else null. Asked after gate(), by
   * whatever acts: the action may have waited on that very card (record and repeat design, section 5).
   */
  unread(): ToolOutcome | null;

  /** Action journal (spec §11.1). Record intent before dispatch, then settle. */
  journalPrepare(entry: {
    tool: string;
    argsSummary: string;
    frameId?: string;
    precondition?: string;
    retry: ActionRecord['retry'];
    grantId?: string;
  }): Promise<string>;
  journalSettle(actionId: string, patch: { status: ActionRecord['status']; evidence?: string }): Promise<void>;

  /** Tool activity rows in the sidebar. start() returns an id for update(). */
  activityStart(a: ToolActivity): string;
  activityUpdate(id: string, patch: Partial<ToolActivity>): void;

  /**
   * Pause for the user (spec §10). Sets needs_attention + badge while pending, resolves with the
   * response. Stale/duplicate responses never resolve it.
   * - One request shows at a time: while another is pending (an approval, a dialog card the controller
   *   raised from the driver signal), this one queues behind it and shows once that one is answered.
   *   A popup request joins a popup card that is still pending and resolves with its answer.
   * - Resolves 'cancelled', never with a response, when the run ends first (Stop, failure, interruption,
   *   a turn that ends while paused), when the run is already stale or not running, and for a dialog
   *   card whose dialog closed without an answer from the sidebar. Callers treat 'cancelled' as
   *   "dispatch nothing more".
   */
  requestAttention(
    req: Omit<AttentionRequest, 'requestId' | 'fence' | 'createdAt'>,
  ): Promise<{ response: AttentionResponseKind | 'cancelled'; text?: string }>;

  /** Active task grants (spec §10.1). */
  grants(): Grant[];
  addGrant(g: Omit<Grant, 'grantId' | 'createdAt'>): Grant;
  revokeGrant(grantId: string, reason: string): void;

  /** Current top-level origin of the assigned tab. */
  origin(): string;

  /** WebMCP registry (spec §9.6). refresh() re-lists via the bridge and updates the session. */
  webmcpAvailable(): boolean;
  pageTools(): PageToolRecord[];
  refreshPageTools(): Promise<PageToolRecord[]>;

  /** Append extracted rows to the run's dataset `label` (spec §9.5.5). */
  appendDataset(
    label: string,
    rows: Record<string, unknown>[],
    meta: { url: string; frameId: string; codeHash: string; truncated: boolean; dedupeKey?: string },
  ): Promise<{ datasetId: string; rowCount: number; added: number; duplicates: number; truncated: boolean }>;

  /**
   * Helper tabs (spec §3.7). openTab: a new background tab becomes the working tab (null), or the refusal. switchTab and
   * closeTab reach only the task's own tabs: the main tab and its helper tabs. tabs(): those tabs, main first.
   */
  openTab(signal: AbortSignal): Promise<ToolOutcome | null>;
  switchTab(tabId: number, signal: AbortSignal): Promise<ToolOutcome>;
  closeTab(tabId: number, signal: AbortSignal): Promise<ToolOutcome>;
  tabs(): Promise<{ tab: number; main: boolean; current: boolean; url: string; title: string }[]>;

  /**
   * update_progress tool: held for the compaction note and the limit restart. Touches nothing on the page. May wait for
   * the user: the first-entry check.
   */
  reportProgress(p: ProgressReport): Promise<ToolOutcome>;

  /** finish tool: proposes completion; the controller validates and records it (spec §9 finish). */
  finish(result: { status: 'success' | 'partial' | 'failed'; summary: string; evidence: string }): ToolOutcome;
}
