// Session coordinator (spec §6.2, §8): the service worker's single owner of sessions, runs, the engine
// turn consumer, the dispatch gate, attention requests, grants, the action journal, datasets, panel
// ports, and tab/panel lifecycle. The sidebar renders `state` and sends commands only (spec §6.1).
//
// Decisions:
// - A run is one engine conversation. Follow-up turns reuse it (same runId and generation, so the tools'
//   fence holds); Stop, failure, interruption and completion end it. Resume, and a follow-up after the
//   conversation was lost or closed, start a fresh run with a recovery summary (spec §11.2).
// - The debugger is detached whenever no turn runs (idle) and reattached for the next turn, so Chrome's
//   infobar doesn't linger while nothing happens (spec §6.2: attach for active work, detach after).
// - Budgets are per turn: each user instruction gets a fresh allowance (spec §11.3).

import type { Browser } from 'wxt/browser';
import { appendText, promptInput } from '../agent/attachments';
import { buildInstructions, TIDY_INSTRUCTIONS } from '../agent/instructions';
import { CURATED_MODELS, GATEWAY_MODELS_URL, gatewayModelIds, isValidModelId, modelOption, OPENCODE_GO_MODELS_URL, opencodeGoModels, OPENROUTER_MODELS_URL, openRouterModels, PROVIDERS, providerModelId, providerOf } from '../agent/models';
import { redactSecrets } from '../cdp/actions';
import { attachTabTarget } from '../cdp/driver';
import { defang, inspectPage, RefRegistry } from '../cdp/snapshot';
import type { TabTarget, TargetSignal } from '../cdp/target';
import { keyVault } from '../credentials/vault';
import { FIELDS_MAX, inferFields, mergeRows, toCsv, toJson } from '../data/export';
import { aiSdkEngine } from '../engine/ai-sdk';
import { createGatewayFetch } from '../engine/gateway-fetch';
import type { AgentEngine, CreateConversationConfig, EngineConversation, EngineEvent, EnginePrompt, EngineTurn, EngineUsage, EngineTurnResult } from '../engine/types';
import { clearAttentionNotice, showAttentionNotice } from '../shared/attention-notice';
import { diag, diagRestore, diagSnapshot, withoutAddresses } from '../shared/diag';
import { imageTypeOf } from '../shared/image-type';
import { LIMITS } from '../shared/limits';
import { PANEL_PORT_PREFIX, type PanelCommand, type PanelEvent, type PanelState } from '../shared/protocol';
import type {
  ActionRecord,
  ActionStatus,
  ActivityEntry,
  Attachment,
  AttachedFile,
  AttentionCategory,
  AttentionRequest,
  AttentionResponseKind,
  DatasetRecord,
  Grant,
  ImageMime,
  ModelOption,
  PageToolRecord,
  PasskeyInput,
  SessionRecord,
  ToolOutcome,
  ProviderId,
} from '../shared/types';
import type { ProgressReport, ToolActivity, ToolContext } from '../tools/context';
import { buildHostTools } from '../tools/index';
import { detectWebMcp, listPageTools, type ListedPageTool } from '../webmcp/bridge';
import { grantsAfterOriginChange } from './grants';
import { classifyDisconnect, closeAction, DISCONNECT_SKEW_MS, type LifecycleInput } from './lifecycle';
import { isRecording } from './recorded-steps';
import { Recording, tidySteps } from './recording';
import { actionLine, buildRecoverySummary, oneLine, unfinishedActions } from './recovery';
import { acceptsMessage, canResume, isActive, transition, type SessionEvent } from './state';
import { getBrowserSessionId, prefs, store } from './store';

const engine: AgentEngine = aiSdkEngine;

// ---------------------------------------------------------------------------------------------------
// Trust boundary: panel ports and commands (spec §13 "validate extension messages, sender, session, schema")

const ID_MAX = 128;
const SECRET_MAX = 8_192;
/** A WebAuthn credential ID and a 32-byte PRF output, base64: short, and refused in any other shape (spec §13.1). */
const CREDENTIAL_ID_MAX = 2_048;
const PRF_MAX = 128;
const isB64 = (v: unknown, max: number): v is string => isStr(v, max) && /^[A-Za-z0-9+/_-]+={0,2}$/.test(v);
const RESPONSES = new Set<unknown>([
  'allow_once', 'allow_task', 'reject', 'provide_info', 'completed', 'dialog_accept', 'dialog_dismiss', 'resume', 'stop', 'continue',
] satisfies AttentionResponseKind[]);

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isText = (v: unknown): v is string => isStr(v, LIMITS.messageMax) && v.trim() !== '';
const isInt = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;
const PROVIDER_IDS: readonly ProviderId[] = ['gateway', 'openrouter', 'opencode-go'];
const isProvider = (v: unknown): v is ProviderId => PROVIDER_IDS.includes(v as ProviderId);

/** The mark on a message that carries a recording, or null when it is not a boolean. */
function recordedInput(v: unknown): { recorded?: true } | null {
  return v === true ? { recorded: true } : v === undefined || v === false ? {} : null;
}

/** A passkey enrollment from the sidebar: a public handle and the one PRF output it produced. */
function passkeyInput(x: unknown): PasskeyInput | null {
  const r = x !== null && typeof x === 'object' ? (x as Record<string, unknown>) : null;
  return r && isB64(r.credentialId, CREDENTIAL_ID_MAX) && isB64(r.prf, PRF_MAX)
    ? { credentialId: r.credentialId, prf: r.prf }
    : null;
}

/** The image types the engine takes (PNG, JPEG, GIF, WebP). */
const IMAGE_MIMES: readonly ImageMime[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Decoded length of canonical base64, or -1 (anything else is refused, including non-zero pad bits). */
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function decodedBytes(data: string): number {
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return -1;
  const groups = data.length / 4;
  if (data.endsWith('==')) return (B64_ALPHABET.indexOf(data[data.length - 3]!) & 0x0f) === 0 ? groups * 3 - 2 : -1;
  if (data.endsWith('=')) return (B64_ALPHABET.indexOf(data[data.length - 2]!) & 0x03) === 0 ? groups * 3 - 1 : -1;
  return groups * 3;
}

/**
 * Files attached to a start or message command, or null when the list is malformed and the command must be
 * refused. The bounds are in lib/shared/limits.ts.
 */
function attachmentsInput(v: unknown): Attachment[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > LIMITS.attachmentFilesMax) return null;
  const files: Attachment[] = [];
  let imageBytes = 0;
  let textChars = 0;
  for (const raw of v) {
    const r = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!r || !isStr(r.name, LIMITS.attachmentNameMax) || !isStr(r.mimeType, 100)) return null;
    if (r.kind === 'image') {
      const size = typeof r.data === 'string' && IMAGE_MIMES.includes(r.mimeType as ImageMime) ? decodedBytes(r.data) : -1;
      if (size <= 0 || size > LIMITS.attachmentImageBytes) return null;
      // The bytes must be the declared type (a provider may refuse the prompt otherwise): the first 12 bytes decide it.
      const head = Uint8Array.from(atob((r.data as string).slice(0, 16)), (c) => c.charCodeAt(0));
      if (imageTypeOf(head) !== r.mimeType) return null;
      imageBytes += size;
      if (imageBytes > LIMITS.attachmentImagesBytes) return null;
      // The card's preview is display-only: a malformed one is dropped, never a reason to refuse the command.
      const thumb = typeof r.thumb === 'string' && r.thumb.length <= LIMITS.attachmentThumbChars && isImageUrl(r.thumb) ? r.thumb : undefined;
      files.push({ kind: 'image', name: r.name, mimeType: r.mimeType as ImageMime, data: r.data as string, ...(thumb && { thumb }) });
    } else if (r.kind === 'text') {
      if (!isStr(r.data, LIMITS.attachmentTextChars)) return null;
      textChars += r.data.length;
      if (textChars > LIMITS.attachmentTextTotalChars) return null;
      files.push({ kind: 'text', name: r.name, mimeType: r.mimeType, data: r.data });
    } else return null;
  }
  return files;
}

/** A `data:` URL of an image type the sidebar draws; anything else in that field is not a preview. */
function isImageUrl(s: string): boolean {
  return /^data:image\/(jpeg|png|webp|gif);base64,/.test(s);
}

/**
 * The files a message attached, as the conversation shows them: names and kinds, and a thumbnail for an image. The bytes
 * stay out of the activity log (spec §7.7, §13), so a stored conversation costs the cards, not the files.
 */
function fileRefs(files: readonly Attachment[]): AttachedFile[] {
  return files.map((f) => ({ name: f.name, kind: f.kind, mimeType: f.mimeType, ...(f.kind === 'image' && f.thumb ? { thumb: f.thumb } : {}) }));
}

/**
 * The tab a panel Port may act for, or null. Only our own sidebar page qualifies, and the tab in the
 * port name must be the one its URL was opened for (`sidepanel.html?tabId=N`, spec §12.3).
 */
export function panelPortTabId(
  port: { name: string; sender?: { id?: string; url?: string } },
  extensionId: string,
  panelUrl: string,
): number | null {
  if (!port.name.startsWith(PANEL_PORT_PREFIX)) return null;
  const raw = port.name.slice(PANEL_PORT_PREFIX.length);
  if (!/^(0|[1-9]\d{0,14})$/.test(raw) || !extensionId || port.sender?.id !== extensionId) return null;
  let url: URL;
  let expected: URL;
  try {
    url = new URL(port.sender?.url ?? '');
    expected = new URL(panelUrl);
  } catch {
    return null;
  }
  // Scheme + host, not `origin`: WHATWG gives chrome-extension: URLs the origin "null" outside Chrome.
  const ours = url.protocol === expected.protocol && url.host === expected.host && url.pathname === expected.pathname;
  const ids = url.searchParams.getAll('tabId');
  return ours && ids.length === 1 && ids[0] === raw ? Number(raw) : null;
}

/**
 * The tab a panel view is shown on: `on` in its URL (`sidepanel.html?tabId=<task tab>&on=<helper tab>`, spec §3.7), or
 * null for a view on the task tab itself. Only call it for a port panelPortTabId accepted.
 */
export function panelViewTab(port: { sender?: { url?: string } }): number | null {
  const on = URL.parse(port.sender?.url ?? '')?.searchParams.getAll('on') ?? [];
  return on.length === 1 && /^[1-9]\d{0,14}$/.test(on[0]!) ? Number(on[0]) : null;
}

/** A clean, bounded command built from known fields only, or why it was refused. */
export function parseCommand(raw: unknown): { ok: true; cmd: PanelCommand } | { ok: false; id: string; error: string } {
  const m = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const id = m && isStr(m.id, ID_MAX) ? m.id : '';
  const cmd = m && id ? buildCommand(m, id) : null;
  return cmd ? { ok: true, cmd } : { ok: false, id, error: id ? 'Invalid command.' : 'Malformed command.' };
}

function buildCommand(m: Record<string, unknown>, id: string): PanelCommand | null {
  const sessionId = isStr(m.sessionId, ID_MAX) ? m.sessionId : null;
  const datasetId = isStr(m.datasetId, ID_MAX) ? m.datasetId : null;
  switch (m.type) {
    case 'start': {
      const attachments = attachmentsInput(m.attachments);
      const recorded = recordedInput(m.recorded);
      return isInt(m.tabId) && isText(m.task) && isStr(m.modelId, ID_MAX) && attachments && recorded
        ? { id, type: 'start', tabId: m.tabId, task: m.task, modelId: m.modelId, ...(attachments.length > 0 && { attachments }), ...recorded }
        : null;
    }
    case 'message': {
      const attachments = attachmentsInput(m.attachments);
      const recorded = recordedInput(m.recorded);
      return sessionId && isInt(m.generation) && isText(m.text) && attachments && recorded
        ? { id, type: 'message', sessionId, generation: m.generation, text: m.text, ...(attachments.length > 0 && { attachments }), ...recorded }
        : null;
    }
    case 'stop':
    case 'compact':
    case 'close':
      return sessionId && isInt(m.generation) ? { id, type: m.type, sessionId, generation: m.generation } : null;
    case 'resume': {
      // Optional guidance the user typed before pressing Resume. Empty is the same as none.
      const text = m.text == null ? undefined : typeof m.text === 'string' && m.text.length <= LIMITS.messageMax ? m.text.trim() : null;
      const attachments = attachmentsInput(m.attachments);
      const recorded = recordedInput(m.recorded);
      return sessionId && isInt(m.generation) && text !== null && attachments && recorded
        ? { id, type: 'resume', sessionId, generation: m.generation, ...(text && { text }), ...(attachments.length > 0 && { attachments }), ...recorded }
        : null;
    }
    case 'new_session':
    case 'record_start':
    case 'record_stop':
      return isInt(m.tabId) ? { id, type: m.type, tabId: m.tabId } : null;
    case 'record_visible':
      return isInt(m.tabId) && typeof m.visible === 'boolean' ? { id, type: 'record_visible', tabId: m.tabId, visible: m.visible } : null;
    case 'tidy_steps':
      return isInt(m.tabId) && isStr(m.steps, LIMITS.recordedStepsMax) && isStr(m.modelId, ID_MAX)
        ? { id, type: 'tidy_steps', tabId: m.tabId, steps: m.steps, modelId: m.modelId }
        : null;
    case 'clear_history':
      return isInt(m.tabId) && (m.all === undefined || typeof m.all === 'boolean')
        ? { id, type: 'clear_history', tabId: m.tabId, ...(m.all === true && { all: true }) }
        : null;
    case 'open_session':
      return isInt(m.tabId) && sessionId ? { id, type: 'open_session', tabId: m.tabId, sessionId } : null;
    case 'delete_session':
      return sessionId ? { id, type: 'delete_session', sessionId } : null;
    case 'respond': {
      const text = m.text == null ? undefined : typeof m.text === 'string' && m.text.length <= LIMITS.messageMax ? m.text : null;
      if (!sessionId || !isStr(m.requestId, ID_MAX) || !isInt(m.generation) || !RESPONSES.has(m.response) || text === null) return null;
      const response = m.response as AttentionResponseKind;
      return { id, type: 'respond', sessionId, requestId: m.requestId, generation: m.generation, response, ...(text !== undefined && { text }) };
    }
    case 'revoke_grant':
      return sessionId && isStr(m.grantId, ID_MAX) ? { id, type: 'revoke_grant', sessionId, grantId: m.grantId } : null;
    case 'credential_set': {
      if (!isProvider(m.provider) || !isStr(m.key, SECRET_MAX)) return null;
      if (m.passkey == null) return { id, type: 'credential_set', provider: m.provider, key: m.key };
      const pk = passkeyInput(m.passkey);
      return pk ? { id, type: 'credential_set', provider: m.provider, key: m.key, passkey: pk } : null;
    }
    case 'credential_unlock':
      return isProvider(m.provider) && isB64(m.prf, PRF_MAX) ? { id, type: 'credential_unlock', provider: m.provider, prf: m.prf } : null;
    case 'credential_lock':
    case 'credential_forget':
    case 'list_models':
      return isProvider(m.provider) ? { id, type: m.type, provider: m.provider } : null;
    case 'set_model':
      return isStr(m.modelId, ID_MAX) && isValidModelId(m.modelId) ? { id, type: 'set_model', modelId: m.modelId } : null;
    case 'ack_infobar_notice':
    case 'diagnostics_export':
      return { id, type: m.type };
    case 'dataset_page':
      return datasetId && isInt(m.offset) && isInt(m.limit, 1) ? { id, type: 'dataset_page', datasetId, offset: m.offset, limit: m.limit } : null;
    case 'dataset_export':
      return datasetId && (m.format === 'json' || m.format === 'csv') ? { id, type: 'dataset_export', datasetId, format: m.format } : null;
    case 'dataset_delete':
      return datasetId ? { id, type: 'dataset_delete', datasetId } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------
// Per-turn host budgets (spec §11.3)

const argsKey = (v: unknown) => {
  try {
    return String(JSON.stringify(v)).slice(0, 4_000);
  } catch {
    return '?';
  }
};

export class TurnBudget {
  private actions = 0;
  private requests = 0;
  private last = '';
  private lastTool = '';
  private streak = 0;
  private failures = 0;
  private replanned = false;

  /**
   * Every tool call, reads included (they never reach action()): any other tool in between, such as
   * inspect_page or extract, ends an identical-call streak, so paging and scroll-until-found keep working (A34).
   */
  started(tool: string): void {
    if (tool !== this.lastTool) this.last = '';
    this.lastTool = tool;
  }

  /** Counts a browser action. null = allowed; otherwise why not, and whether the run must end. */
  action(tool: string, args: unknown): { reason: string; fatal: boolean } | null {
    if (++this.actions > LIMITS.actionsPerRun) {
      return { fatal: true, reason: `The task reached its limit of ${LIMITS.actionsPerRun} browser actions.` };
    }
    // The same call with nothing in between is a loop (spec §11.3).
    const key = `${tool}\u0000${argsKey(args)}`;
    this.streak = key === this.last ? this.streak + 1 : 1;
    this.last = key;
    return this.streak > LIMITS.identicalActionRepeats
      ? { fatal: false, reason: `The same ${tool} call was made ${this.streak} times in a row, so it was not run again.` }
      : null;
  }

  /** Actions or requests are close enough to their limit that a task making progress gets a fresh budget. */
  nearLimit(): boolean {
    return this.actions >= LIMITS.actionsPerRun * LIMITS.limitContinueShare || this.requests >= LIMITS.modelRequestsPerRun * LIMITS.limitContinueShare;
  }

  /** Counts a model request; true once the budget is exceeded. */
  request(): boolean {
    return ++this.requests > LIMITS.modelRequestsPerRun;
  }

  /** After each tool: a run of failures asks for a replan once, and fails the run the next time (spec §11.3). */
  toolEnded(isError: boolean): 'replan' | 'fail' | null {
    if (!isError) {
      this.failures = 0;
      return null;
    }
    if (++this.failures < LIMITS.consecutiveFailures) return null;
    this.failures = 0;
    if (this.replanned) return 'fail';
    this.replanned = true;
    return 'replan';
  }
}

// ---------------------------------------------------------------------------------------------------
// The note that ends a compacted history (spec §7.2)

const NOTE_ACTIONS = 10;

const progressLine = (p: ProgressReport) => `${p.done}${p.total === undefined ? '' : ` of ${p.total}`} done: ${oneLine(p.note, LIMITS.progressNoteChars)}`;

/** Page and model text in it is quoted, one line each, so none of it can pose as the host's words (spec §13). */
function compactionNote(run: Run): string {
  const unclear = [...run.journal.values()].slice(-NOTE_ACTIONS);
  return [
    'Host note: the conversation is compacted here and the task continues.',
    run.progress && `Latest progress you reported: ${JSON.stringify(progressLine(run.progress))}`,
    unclear.length > 0 && 'Actions whose outcome is unclear (check on the page before repeating any):',
    ...unclear.map((a) => `- ${JSON.stringify(actionLine(a))}`),
    'Call inspect_page before the next action.',
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------------------------------------------
// Controller

type AttentionAnswer = { response: AttentionResponseKind | 'cancelled'; text?: string };
type AttentionBody = Omit<AttentionRequest, 'requestId' | 'fence' | 'createdAt'>;
type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ActivityBody = DistOmit<ActivityEntry, 'id' | 'sessionId' | 'runId' | 'at'>;
type ToolEntry = Extract<ActivityEntry, { kind: 'tool' }>;
type TextEntry = Extract<ActivityEntry, { kind: 'assistant' }>;

interface Pending {
  req: AttentionRequest;
  resolvers: ((a: AttentionAnswer) => void)[];
  /** Runs before the run continues (e.g. answering the page's dialog), so nothing dispatches first. */
  onRespond?: (response: AttentionResponseKind, text?: string) => Promise<void>;
}

interface Run {
  runId: string;
  generation: number;
  abort: AbortController;
  /** The latest attachment; detached while idle. */
  target: TabTarget | null;
  refs: RefRegistry;
  /** Top-level origin before the next navigation (grant rule, spec §10.1). */
  origin: string;
  conversation: EngineConversation | null;
  turn: EngineTurn | null;
  timer?: ReturnType<typeof setTimeout>;
  /** The turn's time limit: what was used before the clock last stopped, and since when it runs (null: stopped). */
  activeMs: number;
  activeSince: number | null;
  budget: TurnBudget;
  /** Automatic continues since the user's last message, and `done` at the latest of them (spec §11.3). */
  continues: number;
  continuedAt: number;
  /** The turn's latest update_progress. */
  progress: ProgressReport | null;
  /** Context size after the latest compaction attempt; null until the next step reports one. */
  compactedSize: number | null;
  dead: boolean;
  finished: { status: 'success' | 'partial' | 'failed'; summary: string; evidence: string } | null;
  attention: Pending | null;
  queue: Pending[];
  waiters: Set<() => void>;
  /** Moves between the task's tabs, one at a time (spec §3.7). */
  tabChain: Promise<unknown>;
  /** Lifecycle classification in progress: new side effects wait (spec §4.1). */
  suspended: number;
  text: TextEntry | null;
  tools: Map<string, ToolEntry>;
  journal: Map<string, ActionRecord>;
  datasets: Map<string, string>;
  datasetChain: Promise<unknown>;
  /** Datasets this turn added to; marked incomplete until the turn ends cleanly (spec §9.5.5 partial completion). */
  turnDatasets: Set<string>;
  /** User messages no turn could take as steering: folded into the next turn start, else a follow-up when it settles. */
  queued: string[];
  /**
   * Steering the turn accepted that the engine has not delivered yet (spec §3.6): shown already; a follow-up if the turn
   * ends without it, "not delivered" if the run ends. Each leaves on its steering_applied (onEngineEvent()).
   */
  steered: string[];
  /**
   * A message sent from the first-entry card that the agent has not read: browser actions are refused until it has
   * (steering_applied), or until it reaches the agent as the input of a new turn.
   */
  unread: string | null;
  /** Checkpoint + detach after a settled turn; the next turn waits for it. */
  idle: Promise<void>;
  /** `/compact` in flight: a new turn waits for it, and a second compact is refused. */
  compaction?: Promise<void>;
  /** Pending page-tool rediscovery after a document change or a re-attach. */
  rediscover?: ReturnType<typeof setTimeout>;
}

const HISTORY_MAX = 500;
/** Earlier sessions listed in the sidebar, most recent first. */
const EARLIER_SHOWN = 20;
/** Recent activity scanned for the latest finish when building a recovery summary (spec §11.2). */
const RECOVERY_SCAN = 1_000;
/** Unconfirmed actions listed one per line on the recovery card; older ones are counted. */
const RECOVERY_CARD_ACTIONS = 5;
const STATE_DEBOUNCE_MS = 50;
const ASSISTANT_TEXT_MAX = 100_000;
const STOP_GRACE_MS = 15_000;
/** Pages register their tools as they load: rediscovery waits this long after the last document change. */
const REDISCOVER_MS = 500;
const REPLAN_NOTE =
  'Host note: several tool calls in a row failed. Call inspect_page, rethink the approach, and use request_user_input if you are stuck.';
const USER_NAV_NOTE =
  'Host note: the user navigated the tab themselves and then chose to continue. Call inspect_page and reconcile the page with the task before acting.';
const FIRST_DONE = 'The first one is done. Check it before the agent does the rest.';
const BACKSTOP_REASON = `The agent has done ${LIMITS.firstCheckActions} steps without saying how far it is. Check the page before it goes on.`;
const UNREAD = 'The user just sent a message. Read it before acting.';
const RESUME_INPUT = 'Resume the task. Compare the page with the recovery summary before acting.';
const DIALOG_REASON = {
  confirm: 'The page is asking you to confirm something.',
  prompt: 'The page is asking you for text.',
  beforeunload: 'The page is asking whether to leave it.',
} as const;

/** Why a run ended, for the diagnostics (spec §15): the classes the user and a bug report have to tell apart. */
type RunEndCause = 'cancelled' | 'provider_or_network' | 'browser' | 'limit' | 'setup' | 'engine' | 'restart';

/** User-facing failure text with the next step, and the cause class the export reports (spec §14, §15). */
type FailureNote = { text: string; action?: string; cause: RunEndCause };

class Failure extends Error {
  constructor(
    message: string,
    readonly action: string | undefined,
    /** Named apart from Error.cause, which would shadow it (spec §15). */
    readonly endCause: RunEndCause,
  ) {
    super(message);
  }
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const errName = (e: unknown) => String((e as Error | null)?.name ?? typeof e).slice(0, 60);
const errMessage = (e: unknown) => clip(String((e as Error | null)?.message ?? e), 300);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** User-facing failure with a next step; provider vs browser vs engine stay distinct (spec §14, §15). */
/** `provider` names the model provider in the message ("AI Gateway", "OpenRouter", "OpenCode Go"). */
function failureFor(e: unknown, provider: ProviderId = 'gateway'): FailureNote {
  if (e instanceof Failure) return { text: e.message, action: e.action, cause: e.endCause };
  // Everything below is the provider or the network talking; only a Failure knows another cause (spec §15).
  const note = (text: string, action: string): FailureNote => ({ text, action, cause: 'provider_or_network' });
  const err = e as { name?: unknown; status?: unknown } | null;
  // The engine's own message names the provider and says it was the content filter (lib/engine/ai-sdk.ts).
  if (err?.name === 'ContentFilterError') return note(errMessage(e), 'Change the task or choose another model, then Resume.');
  if (err?.name === 'GatewayHttpError' && typeof err.status === 'number') {
    const s = err.status;
    if (s === 413) return note('The conversation became too large for this model.', 'Start a new session with a narrower task.');
    if (provider === 'gateway') {
      if (s === 401 || s === 403) return note('The AI Gateway rejected your key.', 'Check or re-enter your Gateway key, then Resume.');
      if (s === 402) return note('Your AI Gateway account is out of credits.', 'Add credits, then Resume.');
      if (s === 429 || s >= 500) return note('The AI Gateway is busy or unavailable.', 'Try again later with Resume.');
      return note(`The AI Gateway refused the request (HTTP ${s}).`, 'Check the model ID, or start a new session with another model.');
    }
    // Other providers: 403 can also mean the model is not in the user's plan, or moderation (OpenRouter), and 402 a
    // spent balance (lib/engine/ai-sdk.ts).
    const name = PROVIDERS[provider].label;
    if (s === 401) return note(`${name} rejected your key.`, `Check or re-enter your ${PROVIDERS[provider].short} key, then Resume.`);
    if (s === 403) {
      return note(`${name} refused this request: the model may not be in your plan, or the content was flagged.`, 'Choose another model or change the task, then Resume.');
    }
    if (s === 402) return note(`Your ${name} account is out of credits or quota.`, 'Add credits or wait for the quota to renew, then Resume.');
    if (s === 429 || s >= 500) return note(`${name} is busy or unavailable.`, 'Try again later with Resume.');
    return note(`${name} refused the request (HTTP ${s}).`, 'Check the model, or start a new session with another model.');
  }
  return note('The agent engine or the network failed.', 'Resume to try again.');
}

export class SessionController {
  /** Resolves once persisted sessions are reconciled; every handler waits for it. Never rejects. */
  readonly ready: Promise<void>;
  private bsid = '';
  private envError: string | null = null;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly runs = new Map<string, Run>();
  private readonly ports = new Map<number, Set<Browser.runtime.Port>>();
  /** Ports of the task's sidebar shown on one of its helper tabs (spec §3.7). */
  private readonly helperViews = new WeakSet<Browser.runtime.Port>();
  /** OpenRouter models this extension supports (loadOpenRouterModels); empty until loaded. */
  private openRouter: ModelOption[] = [];
  private openRouterLoad: Promise<boolean> | null = null;
  /** OpenCode Go models this extension supports (loadGoModels); empty until loaded. */
  private goModels: ModelOption[] = [];
  private goLoaded = false;
  private goLoad: Promise<boolean> | null = null;
  private readonly history: LifecycleInput[] = [];
  private readonly chains = new Map<number, Promise<void>>();
  private readonly pendingActivity = new Map<string, ActivityEntry>();
  /** Last badge text set; null until the first, so a new worker clears whatever the lost one left. */
  private badgeText: string | null = null;
  /** Tab whose notice mirrors the `!` badge, or null when no notice is up (spec §10, A15). */
  private noticeTab: number | null = null;
  private activityTimer: ReturnType<typeof setTimeout> | undefined;
  private stateTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly recording = new Recording({
    steps: (tabId, ev) => {
      for (const p of this.ports.get(tabId) ?? []) if (!this.helperViews.has(p)) this.post(p, { type: 'recording', ...ev });
    },
    changed: () => this.markAll(),
  });

  constructor() {
    this.ready = this.init().catch((e) => {
      diag('controller.init_failed', { error: errName(e) });
      this.envError ??= 'The extension failed to start. Reload it from the browser’s extensions page (chrome://extensions or edge://extensions).';
    });
  }

  // -------------------------------------------------------------------------------------------------
  // Browser events (registered synchronously by entrypoints/background.ts, spec §6.2). Lifecycle inputs
  // are recorded at arrival, before any await, so the classifier sees them in order.

  onConnect(port: Browser.runtime.Port): void {
    const tabId = panelPortTabId(port, browser.runtime.id, browser.runtime.getURL('/sidepanel.html'));
    if (tabId === null) {
      diag('panel.rejected', { name: port.name.slice(0, 40) });
      port.disconnect();
      return;
    }
    // The task's sidebar shown on one of its helper tabs (`&on=<helper>`, spec §3.7): it shows and controls the task, but
    // its comings and goings say nothing about the task tab's own sidebar, so they stay out of close classification (§4.1).
    const view = panelViewTab(port);
    const helperView = view !== null && view !== tabId;
    if (helperView) this.helperViews.add(port);
    else this.record({ kind: 'panel_connected', tabId, at: Date.now() });
    let set = this.ports.get(tabId);
    if (!set) this.ports.set(tabId, (set = new Set()));
    set.add(port);
    port.onMessage.addListener((msg) => void this.onCommand(port, tabId, msg));
    port.onDisconnect.addListener(() => (helperView ? this.dropPort(port, tabId) : this.onPanelDisconnected(port, tabId)));
    this.later(async () => {
      const s = this.current(tabId);
      if (s && !s.desiredPanelOpen) {
        s.desiredPanelOpen = true;
        this.changed(s);
      }
      this.post(port, { type: 'state', state: await this.buildState(tabId) });
    });
  }

  onTabRemoved(tabId: number, windowClosing: boolean): void {
    this.record({ kind: 'tab_removed', tabId, windowClosing, at: Date.now() });
    this.recording.drop(tabId, 'tab_closed');
    this.later(async () => {
      for (const s of this.sessions.values()) {
        if (s.helperTabs?.some((x) => x.tabId === tabId)) this.dropHelper(s, tabId);
        if (s.ownerTabId !== tabId || s.browserSessionId !== this.bsid) continue;
        // Its helper tabs stay open, but belong to no task now: the toolbar on one opens that tab's own sidebar (§3.7).
        // Hand them back to the user (out of the task's group, discardable) as close_tab does.
        if (await this.releaseHelpers(s)) this.changed(s);
        // Closing the task tab stops its task, even in the background (spec §3.4, A06); other tabs: nothing (A07).
        if (isActive(s.status)) this.stop(s, windowClosing ? 'Stopped: the window was closed.' : 'Stopped: the task tab was closed.');
        else this.dropRun(s);
      }
    });
  }

  onTabActivated(tabId: number, windowId: number): void {
    this.record({ kind: 'tab_activated', tabId, windowId, at: Date.now() });
    // Looking at a helper tab is watching, not taking it: the agent keeps working there, but never closes it (spec §3.7).
    this.later(() => {
      for (const s of this.sessions.values()) {
        if (s.browserSessionId === this.bsid && s.helperTabs?.some((x) => x.tabId === tabId && !x.seen)) this.markSeen(s, tabId);
      }
    });
  }

  /**
   * A helper tab the user has looked at went to another page while the agent was not working in it: the user took it
   * somewhere of theirs (or the page moved on by itself), so it is theirs now and the agent can't come back to it (spec
   * §3.7). While the agent works in it, its driver tells the user's navigations from the agent's and pauses for them.
   */
  private helperMoved(tabId: number): void {
    for (const s of this.sessions.values()) {
      // An earlier browser lifetime's tab ids may name the user's tabs now (spec §3.7).
      if (s.browserSessionId !== this.bsid) continue;
      if (!s.helperTabs?.some((x) => x.tabId === tabId && x.seen)) continue;
      const target = this.runs.get(s.sessionId)?.target;
      if (!(target?.attached && target.tabId === tabId)) void this.handOver(s, tabId);
    }
  }

  /**
   * The task tab whose sidebar a toolbar click on `tabId` opens: the task's tab when `tabId` is a helper tab of the
   * session that tab shows, else `tabId` itself (spec §3.7). A tab with a session of its own always gets its own sidebar.
   * Synchronous, for the user gesture.
   */
  taskTabOf(tabId: number): number {
    if (this.current(tabId)) return tabId;
    for (const s of this.sessions.values()) {
      if (s.helperTabs?.some((x) => x.tabId === tabId) && this.current(s.ownerTabId) === s) return s.ownerTabId;
    }
    return tabId;
  }

  onTabReplaced(addedTabId: number, removedTabId: number): void {
    this.record({ kind: 'tab_replaced', addedTabId, removedTabId, at: Date.now() });
    this.recording.drop(removedTabId, 'tab_closed');
    this.later(() => {
      for (const s of this.sessions.values()) {
        if (s.ownerTabId !== removedTabId || s.browserSessionId !== this.bsid) continue;
        // Same page under a new tab id (prerender/instant): the session follows it, the debugger target is lost.
        s.ownerTabId = addedTabId;
        // Its tab-specific panel follows too (spec §12.3); the global panel is disabled. Opening it still needs the user.
        browser.sidePanel
          .setOptions({ tabId: addedTabId, path: `sidepanel.html?tabId=${addedTabId}`, enabled: true })
          .catch((e) => diag('panel.options_failed', { error: errName(e) }));
        const run = this.runs.get(s.sessionId);
        if (run && isActive(s.status)) {
          this.endRun(s, run, 'interrupt', { text: 'The browser replaced the tab, so the agent lost its connection.', action: 'Resume to continue.', cause: 'browser' });
        } else this.dropRun(s);
        this.changed(s);
      }
    });
  }

  onTabAttached(tabId: number, windowId: number): void {
    this.record({ kind: 'tab_moved_window', tabId, windowId, at: Date.now() });
    this.later(() => {
      const s = this.current(tabId);
      if (s) {
        s.ownerWindowId = windowId;
        this.changed(s);
      }
    });
  }

  onTabUpdated(tabId: number, change: Browser.tabs.OnUpdatedInfo, tab: Browser.tabs.Tab): void {
    if (change.title === undefined && change.url === undefined) return;
    this.later(() => {
      if (change.url !== undefined) this.helperMoved(tabId);
      const s = this.current(tabId);
      if (!s) return;
      if (tab.title !== undefined) s.tabTitle = clip(tab.title, 300);
      if (change.url !== undefined) s.tabUrl = clip(change.url, 2_048);
      this.changed(s);
    });
  }

  onPanelClosed(info: { tabId?: number; windowId: number }): void {
    this.record({ kind: 'panel_closed_event', tabId: info.tabId, windowId: info.windowId, at: Date.now() });
    const tabId = info.tabId;
    if (tabId === undefined) return;
    // Spec §4.1: a close is classified even when no port disconnect follows, because no view was connected (it closed
    // before its page connected, or between reconnects). With a view connected, its disconnect does the classifying.
    this.later(() => this.serial(tabId, () => (this.hasOwnView(tabId) ? Promise.resolve() : this.classifyClose(tabId, true))));
  }

  // -------------------------------------------------------------------------------------------------
  // Startup reconciliation (spec §4 browser restart / worker loss, §6.5)

  private async init(): Promise<void> {
    // Spec §15: start from the ring the lost worker left behind, so the export explains a restart too.
    await diagRestore();
    diag('runtime', { engine: engine.id, version: engine.version, ua: navigator.userAgent.slice(0, 200) });
    // OpenCode Console is no longer a provider: its key and passkey blob must not linger (lib/credentials/vault.ts names),
    // and a model remembered from it would preselect an ID nothing accepts.
    try {
      await Promise.all([browser.storage.session.remove('opencodeKey'), browser.storage.local.remove('opencodeKeyPasskey')]);
      const last = (await prefs.get()).lastModelId;
      if (last && !isValidModelId(last)) await prefs.set({ lastModelId: null });
    } catch {
      // Best-effort: nothing reads them any more.
    }
    this.bsid = await getBrowserSessionId();
    for (const s of await store.allSessions()) {
      this.sessions.set(s.sessionId, s);
      // Nothing from the lost worker survives, and nothing resumes on its own (spec §4, A19).
      if (!isActive(s.status) || !this.move(s, 'interrupt')) continue;
      // Spec §15: the export shows the run ended because the worker was replaced, not because anything failed.
      diag('run.end', { sessionId: s.sessionId, kind: 'interrupt', cause: 'restart' });
      s.generation++;
      s.pendingAttention = null;
      this.endGrants(s, 'restart');
      if (s.status === 'interrupted') {
        s.failure = 'The extension restarted while the task was running.';
        this.note(s, s.currentRunId, { kind: 'error', text: s.failure, action: 'Resume to continue from a fresh look at the page.' });
      }
      await this.save(s);
    }
    this.badge();
    // Retention (spec §9.5.5, §11.3 storage growth, §13): history nobody can reach from an open tab, untouched for
    // historyRetentionMs, is deleted with its datasets.
    const cutoff = Date.now() - LIMITS.historyRetentionMs;
    const stale = (await this.unreachable()).filter((s) => s.updatedAt < cutoff);
    for (const s of stale) await this.forget(s);
    if (stale.length) diag('history.pruned', { count: stale.length });
    // A debugger session left by the lost worker (a task's, or a recording's, which is stored nowhere) blocks the next
    // attach and keeps the infobar up. detach() only ever ends our own client's session; another client's attachment just
    // makes it fail.
    const targets = await browser.debugger.getTargets().catch(() => []);
    await Promise.all(
      targets
        .filter((t) => t.attached && t.tabId !== undefined)
        .map((t) => browser.debugger.detach({ tabId: t.tabId }).then(() => diag('cdp.stale_detached', {}), () => {})),
    );
  }

  // -------------------------------------------------------------------------------------------------
  // Panel commands

  private async onCommand(port: Browser.runtime.Port, tabId: number, raw: unknown): Promise<void> {
    const parsed = parseCommand(raw);
    if (!parsed.ok) {
      diag('panel.bad_command', { tabId });
      return this.post(port, { type: 'reply', id: parsed.id, ok: false, error: parsed.error });
    }
    const { cmd } = parsed;
    try {
      await this.ready;
      const data = await this.execute(port, tabId, cmd, panelViewTab(port) ?? tabId);
      this.post(port, { type: 'reply', id: cmd.id, ok: true, data });
    } catch (e) {
      diag('panel.command_failed', { type: cmd.type, error: errName(e) });
      this.post(port, { type: 'reply', id: cmd.id, ok: false, error: errMessage(e) });
    }
  }

  /** `viewTabId`: the tab the sidebar that sent it is shown on, `tabId` or one of its task's helper tabs (spec §3.7). */
  private async execute(port: Browser.runtime.Port, tabId: number, cmd: PanelCommand, viewTabId: number): Promise<unknown> {
    switch (cmd.type) {
      case 'start':
        this.sameTab(tabId, cmd.tabId);
        return this.start(tabId, cmd.task, cmd.modelId, cmd.attachments ?? [], cmd.recorded);
      case 'message':
        return this.message(this.fenced(this.own(tabId, cmd.sessionId), cmd.generation), cmd.text, cmd.attachments ?? [], cmd.recorded);
      case 'record_start':
        this.sameTab(tabId, cmd.tabId);
        return this.recordStart(port, tabId, viewTabId);
      case 'record_visible':
        this.sameTab(tabId, cmd.tabId);
        // A view on a helper tab shows the task, not the recorded tab.
        if (viewTabId === tabId) this.recording.setVisible(tabId, port, cmd.visible);
        return;
      case 'record_stop':
        this.sameTab(tabId, cmd.tabId);
        return { steps: await this.recording.stop(tabId) };
      case 'tidy_steps':
        this.sameTab(tabId, cmd.tabId);
        return { steps: await this.tidy(cmd.steps, cmd.modelId) };
      case 'stop': {
        // Also allowed for the task running on another tab: the sidebar offers that instead of a transfer (spec §3.1).
        const s = this.sessions.get(cmd.sessionId);
        if (!s || s.browserSessionId !== this.bsid || (s !== this.current(tabId) && !isActive(s.status))) throw new Error('Unknown session.');
        return this.stop(this.fenced(s, cmd.generation), 'Stopped by you.');
      }
      case 'resume':
        return this.resume(this.fenced(this.own(tabId, cmd.sessionId), cmd.generation), cmd.text, cmd.attachments ?? [], cmd.recorded);
      case 'compact':
        return this.compact(this.fenced(this.own(tabId, cmd.sessionId), cmd.generation));
      case 'close': {
        const s = this.fenced(this.own(tabId, cmd.sessionId), cmd.generation);
        this.stop(s, 'Stopped: you closed the sidebar.');
        s.desiredPanelOpen = false;
        this.changed(s);
        browser.sidePanel.close({ tabId: viewTabId }).catch((e) => diag('panel.close_failed', { error: errName(e) }));
        return;
      }
      case 'new_session':
        this.sameTab(tabId, cmd.tabId);
        return this.newSession(tabId);
      case 'respond':
        return this.respond(this.own(tabId, cmd.sessionId), cmd);
      case 'revoke_grant':
        return this.revoke(this.own(tabId, cmd.sessionId), cmd.grantId, 'user');
      case 'credential_set':
        await keyVault(cmd.provider).setKey(cmd.key, cmd.passkey);
        return this.markAll();
      case 'credential_unlock': {
        const unlocked = await keyVault(cmd.provider).unlockWithPasskey(cmd.prf);
        this.markAll();
        return { unlocked };
      }
      case 'credential_lock':
        await keyVault(cmd.provider).lock();
        return this.markAll();
      case 'credential_forget':
        await keyVault(cmd.provider).forget();
        return this.markAll();
      case 'list_models':
        return this.listModels(cmd.provider);
      case 'set_model':
        // The pick is the setting: remembered when it is made, not only when a task starts with it (spec §7.2).
        await prefs.set({ lastModelId: cmd.modelId });
        return this.markAll();
      case 'dataset_page': {
        const d = await this.dataset(tabId, cmd.datasetId);
        const rows = d.rows.slice(cmd.offset, cmd.offset + Math.min(cmd.limit, LIMITS.datasetPageMax));
        return { rows, offset: cmd.offset, total: d.rows.length, fields: d.fields, truncated: d.truncated };
      }
      case 'dataset_export': {
        // The text goes back to the sidebar, which saves it from the user's click (spec §9.5.5).
        const d = await this.dataset(tabId, cmd.datasetId);
        const name = d.label.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'dataset';
        if (cmd.format === 'json') return { filename: `${name}.json`, mimeType: 'application/json', text: toJson(d.rows) };
        // Every column or none: a CSV that silently dropped columns would misrepresent the data (spec §9.5.5, A35).
        const fields = inferFields(d.rows, FIELDS_MAX + 1);
        if (fields.length > FIELDS_MAX) throw new Error(`This dataset has more than ${FIELDS_MAX} columns, too many for a CSV file. Export it as JSON instead.`);
        return { filename: `${name}.csv`, mimeType: 'text/csv', text: toCsv(d.rows, fields) };
      }
      case 'dataset_delete': {
        const d = await this.dataset(tabId, cmd.datasetId);
        const del = async () => {
          await store.deleteDataset(d.datasetId);
          for (const run of this.runs.values()) for (const [label, id] of run.datasets) if (id === d.datasetId) run.datasets.delete(label);
        };
        // After a batch being added to it, which would otherwise write the deleted dataset back (spec §9.5.5, A35).
        const run = this.runs.get(d.sessionId);
        if (run) {
          const next = run.datasetChain.then(del);
          run.datasetChain = next.catch(() => {});
          await next;
        } else await del();
        return this.markAll();
      }
      case 'clear_history':
        this.sameTab(tabId, cmd.tabId);
        return cmd.all ? this.clearAll() : this.clearHistory(tabId);
      case 'open_session':
        this.sameTab(tabId, cmd.tabId);
        return this.openSession(tabId, cmd.sessionId);
      case 'delete_session':
        await this.forget(await this.earlierSession(cmd.sessionId));
        return this.markAll();
      case 'ack_infobar_notice':
        await prefs.set({ infobarNoticeSeen: true });
        return this.markAll();
      case 'diagnostics_export': {
        // Entries are redacted at the source (spec §15): no keys, values or page text.
        // The session summary is the exporting panel's own tab only, and its journal comes from the store: a session
        // that is not running has no in-memory run journal. No task, tab title or URL, result, action arguments or
        // evidence, or page content ever goes in (spec §13, §15).
        const s = this.current(tabId);
        const journal: Partial<Record<ActionStatus, number>> = {};
        if (s) for (const a of await store.actions(s.sessionId).catch(() => [])) journal[a.status] = (journal[a.status] ?? 0) + 1; // a degraded store must not fail the export
        return {
          json: JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              extensionVersion: browser.runtime.getManifest().version,
              userAgent: navigator.userAgent,
              engine: { id: engine.id, version: engine.version },
              environmentError: this.envError,
              session: s && {
                status: s.status,
                failure: s.failure,
                modelId: s.modelId,
                provider: providerOf(s.modelId),
                engineId: s.engineId,
                engineVersion: s.engineVersion,
                generation: s.generation,
                usage: s.usage,
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
                journal,
              },
              diagnostics: diagSnapshot(),
            },
            null,
            2,
          ),
        };
      }
    }
  }

  private sameTab(portTab: number, cmdTab: number): void {
    if (portTab !== cmdTab) throw new Error('This sidebar belongs to another tab.');
  }

  /** Spec §8.3: the command was made for the generation the sidebar rendered; a newer run is not its target. */
  private fenced(s: SessionRecord, generation: number): SessionRecord {
    if (s.generation !== generation) throw new Error('The task changed; check its status.');
    return s;
  }

  /** The tab's current session, by id: a panel only drives its own tab's session. */
  private own(tabId: number, sessionId: string): SessionRecord {
    const s = this.sessions.get(sessionId);
    if (!s || s !== this.current(tabId)) throw new Error('Unknown session for this tab.');
    return s;
  }

  private async preflight(modelId: string): Promise<void> {
    if (this.envError) throw new Error(this.envError);
    if (!isValidModelId(modelId)) throw new Error('Choose a valid model ID (provider/model).');
    const provider = providerOf(modelId);
    // Other providers: only the models their lists offer (spec §7.2, §7.2.1).
    if (provider === 'opencode-go') {
      const models = await this.goList();
      if (!models) throw new Error(`Couldn’t load ${PROVIDERS[provider].label}’s model list. Check your connection, then try again.`);
      if (!models.length) {
        throw new Error(
          'OpenCode Go offers no model this extension can use right now (zero data retention, no training on your data, tool support). Choose another provider.',
        );
      }
      if (!models.some((m) => m.id === modelId)) {
        throw new Error(
          'That OpenCode Go model isn’t available here: only models with zero data retention that don’t train on your data and support tools. Choose one in the picker, or start a new session with one.',
        );
      }
    }
    if (provider === 'openrouter' && !this.openRouter.some((m) => m.id === modelId)) {
      // Empty after a worker restart, or the model is new: reload before deciding.
      if (!(await this.loadOpenRouterModels())) throw new Error('Couldn’t load OpenRouter’s model list. Check your connection, then try again.');
      if (!this.openRouter.some((m) => m.id === modelId)) {
        throw new Error(
          'That OpenRouter model isn’t available here: only models that accept images and text and support tools. Choose another, or start a new session with one.',
        );
      }
    }
    if (!(await keyVault(provider).getKey())) throw new Error(`Set or unlock your ${PROVIDERS[provider].label} key first.`);
  }

  /** One running task across the extension (spec §2.1); callers check and claim without an await between. */
  private assertNoActiveTask(): void {
    if (this.activeSession()) throw new Error('A task is already running. Stop it before starting another.');
    // Its attach would take the recorder's debugger session over without a word.
    if (this.recording.busy) throw new Error('A tab is being recorded. Press Done or Cancel in its sidebar first.');
  }

  private recordStart(port: Browser.runtime.Port, tabId: number, viewTabId: number): Promise<void> {
    if (viewTabId !== tabId) throw new Error('Recording works only in the sidebar of the tab itself.');
    // Gone while this waited for the worker to start: nothing would ever end the recording.
    if (!this.ports.get(tabId)?.has(port)) throw new Error('The sidebar was closed.');
    if (this.activeSession()) throw new Error('A task is running. Stop it before recording.');
    return this.recording.start(tabId, port, async () => {
      await Promise.all([...this.runs.values()].filter((r) => r.target?.tabId === tabId).map((r) => r.idle));
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error('This tab is no longer open.');
      return tab.url ?? '';
    });
  }

  /** One request that tidies recorded steps. It belongs to no session: nothing is stored or counted (section 2). */
  private async tidy(steps: string, modelId: string): Promise<string> {
    if (!isRecording(steps)) throw new Error('There are no recorded steps to tidy up.');
    await this.preflight(modelId);
    const provider = providerOf(modelId);
    const apiKey = await keyVault(provider).getKey();
    if (!apiKey) throw new Error(`Set or unlock your ${PROVIDERS[provider].label} key first.`);
    const fetch = createGatewayFetch({ origin: PROVIDERS[provider].origin, onRequest: (info) => diag('gateway.request', { ...info }) });
    return tidySteps(steps, (signal) =>
      engine.complete({ ...this.route(modelId), apiKey, instructions: TIDY_INSTRUCTIONS, input: steps, signal, fetch }),
    );
  }

  private route(modelId: string): Pick<CreateConversationConfig, 'route' | 'providerLabel'> {
    const provider = providerOf(modelId);
    const m = this.model(modelId);
    return {
      route: { provider, model: providerModelId(modelId), api: m.api, maxOutputTokens: m.maxOutput },
      providerLabel: provider === 'gateway' ? 'AI Gateway' : PROVIDERS[provider].label,
    };
  }

  /** Kept whole for every new conversation of the session (section 5, Resume). A recording makes the check due. */
  private keepRoutine(s: SessionRecord, text: string): void {
    s.routine = text.slice(0, LIMITS.routineMax).replace(/[\uD800-\uDBFF]$/, '');
    s.check = 0;
  }

  private async start(tabId: number, task: string, modelId: string, files: readonly Attachment[], recorded?: boolean): Promise<{ sessionId: string }> {
    await this.preflight(modelId);
    this.imagesAllowed(modelId, files);
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('This tab is no longer open.');
    let s = this.current(tabId);
    if (s && s.task !== null && acceptsMessage(s.status) === 'follow_up') {
      // The model is fixed per session in v1 (spec §7.2).
      if (s.modelId !== modelId) throw new Error('The model is fixed for this session. Start a new session to use another model.');
      await this.followUp(s, task, true, files, recorded);
      return { sessionId: s.sessionId };
    }
    this.assertNoActiveTask();
    if (!s || s.task !== null || s.status !== 'idle') s = this.createSession(tabId, tab);
    s.task = task;
    s.modelId = modelId;
    if (recorded) this.keepRoutine(s, task);
    prefs.set({ lastModelId: modelId }).catch(() => {});
    const run = this.claim(s, 'start');
    this.note(s, run.runId, { kind: 'user', text: task, ...(files.length > 0 && { files: fileRefs(files) }) });
    void this.setupRun(s, run, task, files);
    return { sessionId: s.sessionId };
  }

  private async followUp(s: SessionRecord, text: string, record: boolean, files: readonly Attachment[] = [], recorded?: boolean): Promise<void> {
    if (s.task === null) throw new Error('Start a task first.');
    await this.preflight(s.modelId);
    this.imagesAllowed(s.modelId, files);
    // Only a run that still owns the session continues; continueRun() ignores any other, which would leave this
    // session running with no turn (spec §8.3).
    const reusable = (r: Run | undefined): r is Run => !!r?.conversation && !this.stale(s, r);
    const recovery = reusable(this.runs.get(s.sessionId)) ? '' : (await this.recoverySummary(s)).summary;
    if (acceptsMessage(s.status) !== 'follow_up') throw new Error('This task is not waiting for a follow-up.');
    this.assertNoActiveTask();
    if (recorded) this.keepRoutine(s, text); // saved by the changed() of either path below
    const run = this.runs.get(s.sessionId);
    if (reusable(run)) {
      // Same conversation, same run and fence: a new turn (spec §3.6).
      this.move(s, 'start');
      s.result = null;
      s.failure = null;
      if (record) this.note(s, run.runId, { kind: 'user', text, ...(files.length > 0 && { files: fileRefs(files) }) });
      this.changed(s);
      void this.continueRun(s, run, text, files);
      return;
    }
    // The conversation is gone (completed, or the worker restarted): a fresh one with a summary (spec §11.2), framed as
    // earlier work, not as an interrupted task.
    const fresh = this.claim(s, 'start');
    if (record) this.note(s, fresh.runId, { kind: 'user', text, ...(files.length > 0 && { files: fileRefs(files) }) });
    void this.setupRun(s, fresh, text, files, recovery ? { summary: recovery, kind: 'follow_up' } : undefined);
  }

  private async message(s: SessionRecord, text: string, files: readonly Attachment[] = [], recorded?: boolean): Promise<void> {
    const mode = acceptsMessage(s.status);
    if (mode === 'follow_up') return this.followUp(s, text, true, files, recorded);
    const run = this.runs.get(s.sessionId);
    if (mode === 'reject' || !run) {
      throw new Error(s.status === 'needs_attention' ? 'Answer the pending request first.' : 'This task is not running. Resume it or start a new task.');
    }
    // Steering is text only: it joins the running turn's next request (spec §3.6).
    if (files.length) throw new Error('Files can be added to a new message, not while the task is running.');
    if (recorded) {
      this.keepRoutine(s, text);
      this.changed(s);
    }
    await this.deliver(s, run, text);
  }

  /** A message of the user's to the run's live turn: typed while it works, or sent from the first-entry card. */
  private async deliver(s: SessionRecord, run: Run, text: string): Promise<void> {
    this.restartContinues(run);
    // Steering (spec §3.6, A47): shown once the turn accepts it, and undelivered until the engine moves it into the
    // conversation (steering_applied, onEngineEvent). Tracked from before the call, so that event always finds it.
    if (run.turn?.steer && engine.capabilities.steer) {
      run.steered.push(text);
      try {
        await run.turn.steer(text);
        this.note(s, run.runId, { kind: 'user', text, steering: true });
        return;
      } catch {
        const i = run.steered.indexOf(text);
        // Gone: the turn ended meanwhile and its end took the text along as a follow-up (consume()). Only the row is missing.
        if (i < 0) return void this.note(s, run.runId, { kind: 'user', text });
        run.steered.splice(i, 1);
        // The turn just settled. If it already went idle, its queue was drained: a follow-up now.
        if (acceptsMessage(s.status) === 'follow_up') return this.followUp(s, text, true);
      }
    }
    // No turn to steer yet (setup, reattach) or it is ending: the next turn start or the settle delivers it.
    run.queued.push(text);
    this.note(s, run.runId, { kind: 'user', text });
  }

  private async resume(s: SessionRecord, text?: string, files: readonly Attachment[] = [], recorded?: boolean): Promise<void> {
    if (s.status === 'needs_attention') {
      // The sidebar-closed pause only reopens the gate of the live turn (spec §4.1); other pauses need their answer.
      const run = this.runs.get(s.sessionId);
      if (!run || run.attention?.req.category !== 'sidebar_closed') throw new Error('Answer the pending request first.');
      // Reopening the gate starts no new prompt, so files would be dropped unseen (spec §7.7).
      if (files.length) throw new Error('Files can’t be added when continuing a paused task; send them with your next message.');
      return this.answer(s, run, 'resume');
    }
    if (!canResume(s.status)) throw new Error('This task cannot be resumed.');
    if (s.browserSessionId !== this.bsid) throw new Error('This task belongs to an earlier browser session.');
    await this.preflight(s.modelId);
    this.imagesAllowed(s.modelId, files);
    // spec §11.2: the original tab must still exist; never rebind to another tab.
    if (!(await browser.tabs.get(s.ownerTabId).catch(() => null))) throw new Error('The task tab is no longer open.');
    const { summary, unsafe } = await this.recoverySummary(s);
    if (!canResume(s.status)) throw new Error('This task cannot be resumed.');
    this.assertNoActiveTask();
    // A line the user typed with Resume guides the fresh run; it never stands in for one (spec §11.2).
    // A recording sent with Resume is kept like any other, and reaches the agent whole.
    const guidance = clip(text?.trim() ?? '', recorded ? LIMITS.routineMax : 4_000);
    const run = this.claim(s, 'resume');
    if (recorded && guidance) this.keepRoutine(s, guidance);
    else if (s.routine) s.check = 0; // once more after Resume (section 5)
    this.note(s, run.runId, { kind: 'status', text: 'Resuming from a fresh look at the page.' });
    if (guidance || files.length) this.note(s, run.runId, { kind: 'user', text: guidance, ...(files.length > 0 && { files: fileRefs(files) }) });
    // Fresh conversation, new observation, recovery summary; nothing is replayed (spec §11.2). Files alone still get a
    // line saying the user gave them, so they are not read as page content.
    const added = guidance || (files.length ? 'The attached files.' : '');
    void this.setupRun(s, run, added ? `${RESUME_INPUT}\n\nThe user added:\n${added}` : RESUME_INPUT, files, { summary, kind: 'resume', unsafe });
  }

  /**
   * `/compact`: a model-written summary replaces the conversation, so a long task costs fewer tokens from here on
   * (spec §7.2). Only the live conversation can be summarized, and only between turns; the user is told what happened.
   */
  private async compact(s: SessionRecord): Promise<{ summarized: boolean; replaced: number }> {
    const run = this.runs.get(s.sessionId);
    const c = run?.conversation;
    if (!run || !c?.compact) throw new Error('There is no conversation to compact. Start a task or Resume first.');
    if (isActive(s.status)) throw new Error('The task is running; compaction happens between steps.');
    if (run.compaction) throw new Error('The conversation is already being compacted.');
    // After an idle checkpoint/detach: the summary call must not overlap the previous turn's cleanup.
    await run.idle;
    if (this.stale(s, run) || run.conversation !== c) throw new Error('The conversation changed; try again.');
    if (isActive(s.status)) throw new Error('The task is running; compaction happens between steps.');
    const pending = c.compact();
    run.compaction = pending.then(() => {}, () => {});
    let result: Awaited<typeof pending>;
    try {
      result = await pending;
    } catch (error) {
      this.addUsage(s, (error as { usage?: EngineUsage }).usage);
      throw error;
    } finally {
      run.compaction = undefined;
    }
    this.addUsage(s, result.usage);
    // An attempt like the automatic ones: the next size reported is the new baseline (spec §7.2).
    if (result.summarized) run.compactedSize = null;
    this.note(s, run.runId, {
      kind: 'status',
      text: result.summarized
        ? `Compacted the conversation: a summary replaced ${result.replaced} earlier messages.`
        : 'The conversation is already compact: there is nothing to summarize yet.',
    });
    return result;
  }

  private addUsage(s: SessionRecord, usage: EngineUsage | undefined): void {
    s.usage.inputTokens += usage?.inputTokens ?? 0;
    s.usage.outputTokens += usage?.outputTokens ?? 0;
    this.changed(s);
  }

  private async newSession(tabId: number): Promise<{ sessionId: string }> {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('This tab is no longer open.');
    const cur = this.current(tabId);
    if (cur && isActive(cur.status)) throw new Error('Stop the running task first.');
    if (cur) this.dropRun(cur);
    const s = this.createSession(tabId, tab);
    this.changed(s);
    return { sessionId: s.sessionId };
  }

  private async clearHistory(tabId: number): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (s.ownerTabId === tabId && s.browserSessionId === this.bsid && !isActive(s.status)) await this.forget(s);
    }
    this.markAll();
  }

  /** Clear history and settings (spec §13): every session that is not running, in every browser lifetime, and prefs. */
  private async clearAll(): Promise<void> {
    for (const s of [...this.sessions.values()]) if (!isActive(s.status)) await this.forget(s);
    await prefs.set({ infobarNoticeSeen: false, lastModelId: null });
    diag('history.cleared', { all: true });
    this.markAll();
  }

  /** Deletes a session that is not running, with its activity, journal, datasets, and checkpoint (spec §9.5.5, §13). */
  private async forget(s: SessionRecord): Promise<void> {
    const run = this.runs.get(s.sessionId);
    this.dropRun(s);
    this.sessions.delete(s.sessionId);
    for (const [id, e] of this.pendingActivity) if (e.sessionId === s.sessionId) this.pendingActivity.delete(id);
    // A deleted task's helper tabs stay open for the user, out of the agent's group and discardable again.
    await this.releaseHelpers(s);
    // A settled turn may still be marking its datasets complete; clearing first would let it write one back.
    await run?.datasetChain;
    await store.clearSessionData(s.sessionId);
  }

  /**
   * Sessions no open tab's sidebar shows: from an earlier browser lifetime, of a closed tab, or replaced by New session
   * (spec §4 "restore history"). Tab ids are not durable across restarts, so these are listed, never rebound (§8.1).
   */
  private async unreachable(openTabs?: ReadonlySet<number | undefined>): Promise<SessionRecord[]> {
    const open = openTabs ?? new Set((await browser.tabs.query({}).catch(() => [])).map((t) => t.id));
    return [...this.sessions.values()].filter(
      (s) => !isActive(s.status) && !(s.browserSessionId === this.bsid && open.has(s.ownerTabId) && this.current(s.ownerTabId) === s),
    );
  }

  private async earlierSession(sessionId: string): Promise<SessionRecord> {
    const s = this.sessions.get(sessionId);
    if (!s || !(await this.unreachable()).includes(s)) throw new Error('Unknown session.');
    return s;
  }

  /**
   * Binds an earlier session to this tab at the user's explicit request (spec §8.1 forbids only automatic rebinding). It
   * does not resume: Resume then confirms this tab, observes it afresh, and reconciles the journal (spec §11.2).
   */
  private async openSession(tabId: number, sessionId: string): Promise<{ sessionId: string }> {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('This tab is no longer open.');
    const s = await this.earlierSession(sessionId);
    const cur = this.current(tabId);
    if (cur && isActive(cur.status)) throw new Error('Stop the running task first.');
    // Neither keeps a conversation: the displaced session is only listed now (as after New session), and the generation
    // bump below would leave a run of `s` fenced out, so a follow-up reusing it would never start a turn. A follow-up
    // takes a fresh conversation with a summary on this tab instead (spec §8.3, §11.2).
    if (cur) this.dropRun(cur);
    this.dropRun(s);
    // Tab ids from an earlier browser session may name the user's tabs now (spec §3.7).
    if (s.browserSessionId !== this.bsid) {
      s.helperTabs = [];
      s.helperGroupId = undefined;
    }
    s.ownerTabId = tabId;
    s.ownerWindowId = tab.windowId;
    s.browserSessionId = this.bsid;
    s.boundAt = Date.now();
    s.tabTitle = clip(tab.title ?? '', 300);
    s.tabUrl = clip(tab.url ?? '', 2_048);
    s.desiredPanelOpen = this.ports.has(tabId);
    s.generation++; // nothing from before can answer into it (spec §8.3)
    s.pendingAttention = null;
    this.endGrants(s, 'session_opened');
    diag('session.opened', { sessionId: s.sessionId });
    this.changed(s);
    // A blank session holds nothing worth listing.
    if (cur && cur.task === null) await this.forget(cur);
    return { sessionId: s.sessionId };
  }

  private async dataset(tabId: number, datasetId: string): Promise<DatasetRecord> {
    const d = await store.getDataset(datasetId);
    const s = d && this.sessions.get(d.sessionId);
    if (!d || !s || s.ownerTabId !== tabId || s.browserSessionId !== this.bsid) throw new Error('Dataset not found.');
    return d;
  }

  private async listModels(provider: ProviderId): Promise<{ models: ModelOption[]; lastModelId: string | null }> {
    const lastModelId = (await prefs.get()).lastModelId;
    if (provider === 'opencode-go') {
      const models = (await this.goList()) ?? [];
      this.markAll();
      return { models, lastModelId };
    }
    if (provider === 'openrouter') {
      await this.loadOpenRouterModels();
      this.markAll();
      return { models: this.openRouter, lastModelId };
    }
    const key = await keyVault('gateway').getKey();
    let suggested: ModelOption[] = [];
    if (key) {
      try {
        const curated = new Set(CURATED_MODELS.map((m) => m.id));
        const response = await createGatewayFetch()(GATEWAY_MODELS_URL, { method: 'GET' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const ids = gatewayModelIds(await response.json());
        // Suggestions only: custom IDs are labeled untested (spec §7.2).
        suggested = ids.filter((id) => isValidModelId(id) && providerOf(id) === 'gateway' && !curated.has(id)).slice(0, 500).map((id) => modelOption(id));
      } catch (e) {
        diag('models.list_failed', { error: errName(e) });
      }
    }
    return { models: [...CURATED_MODELS, ...suggested], lastModelId };
  }

  /** OpenCode Go's models (possibly none qualify), or null when its catalog could not be loaded (spec §7.2.1). */
  private async goList(): Promise<ModelOption[] | null> {
    if (!this.goLoaded) await this.loadGoModels();
    return this.goLoaded ? this.goModels : null;
  }

  /** Go's catalog is public (no key) and fetched once per worker; opencode.ai is the only destination. */
  private async loadGoModels(): Promise<boolean> {
    this.goLoad ??= (async () => {
      try {
        const send = createGatewayFetch({ origin: PROVIDERS['opencode-go'].origin });
        const response = await send(OPENCODE_GO_MODELS_URL, { method: 'GET' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const models = opencodeGoModels(await response.json());
        diag('models.opencode_go', { count: models.length });
        this.goModels = models;
        this.goLoaded = true;
        return true;
      } catch (e) {
        diag('models.list_failed', { provider: 'opencode-go', error: errName(e) });
        return false;
      } finally {
        this.goLoad = null; // a failure can be retried; a success (even an empty list) is kept
      }
    })();
    return this.goLoad;
  }

  /**
   * OpenRouter's models that take images and text, return text, and call tools (spec §7.2), kept for this worker's
   * lifetime. The list needs no key; OpenRouter is the only destination. Resolves whether a list was loaded.
   */
  private async loadOpenRouterModels(): Promise<boolean> {
    this.openRouterLoad ??= (async () => {
      try {
        const send = createGatewayFetch({ origin: PROVIDERS.openrouter.origin });
        const response = await send(`${OPENROUTER_MODELS_URL}?supported_parameters=tools&input_modalities=image`, { method: 'GET' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const models = openRouterModels(await response.json());
        diag('models.openrouter', { count: models.length });
        if (!models.length) return false;
        this.openRouter = models;
        return true;
      } catch (e) {
        diag('models.list_failed', { provider: 'openrouter', error: errName(e) });
        return false;
      } finally {
        this.openRouterLoad = null; // a failure can be retried; a success is kept in this.openRouter
      }
    })();
    return this.openRouterLoad;
  }

  // -------------------------------------------------------------------------------------------------
  // Runs

  private claim(s: SessionRecord, ev: 'start' | 'resume'): Run {
    this.dropRun(s);
    if (!this.move(s, ev)) throw new Error('This task cannot start now.');
    s.generation++;
    s.currentRunId = crypto.randomUUID();
    s.result = null;
    s.failure = null;
    s.pendingAttention = null;
    this.endGrants(s, 'new_run'); // never carried into a new run (spec §10.1)
    const run: Run = {
      runId: s.currentRunId,
      generation: s.generation,
      abort: new AbortController(),
      target: null,
      tabChain: Promise.resolve(),
      refs: new RefRegistry(),
      origin: '',
      conversation: null,
      turn: null,
      activeMs: 0,
      activeSince: null,
      budget: new TurnBudget(),
      continues: 0,
      continuedAt: 0,
      progress: null,
      compactedSize: -Infinity,
      dead: false,
      finished: null,
      attention: null,
      queue: [],
      waiters: new Set(),
      suspended: 0,
      text: null,
      tools: new Map(),
      journal: new Map(),
      datasets: new Map(),
      datasetChain: Promise.resolve(),
      turnDatasets: new Set(),
      queued: [],
      steered: [],
      unread: null,
      idle: Promise.resolve(),
    };
    this.runs.set(s.sessionId, run);
    this.changed(s);
    return run;
  }

  /** The run no longer owns the session (stopped, superseded, or the session was deleted). */
  private stale(s: SessionRecord, run: Run): boolean {
    return run.dead || this.sessions.get(s.sessionId) !== s || s.currentRunId !== run.runId || s.generation !== run.generation;
  }

  /** Attach, discover, observe, create the conversation, start the first turn (spec §3.1 steps 5–6). */
  private async setupRun(
    s: SessionRecord,
    run: Run,
    input: string,
    files: readonly Attachment[] = [],
    recovery?: { summary: string; kind: 'resume' | 'follow_up'; unsafe?: ActionRecord[] },
  ): Promise<void> {
    try {
      const target = await this.attach(s, run);
      if (!target) return;
      // Spec §11.2 steps 4–6, A18: an action that may have happened and is not safe to repeat is reconciled with the user
      // before the model sees anything; everything below observes the page as the user left it.
      const unsafe = recovery?.unsafe ?? [];
      if (unsafe.length) {
        const older = unsafe.length > RECOVERY_CARD_ACTIONS ? [`• …and ${unsafe.length - RECOVERY_CARD_ACTIONS} earlier ones`] : [];
        const a = await this.raise(s, run, {
          category: 'recovery',
          // Not only actions in flight at the stop: an 'uncertain' one may have finished long before without the page
          // confirming its effect.
          reason: 'The outcome of these actions was never confirmed: the task stopped while they ran, or the page did not show their effect. They may or may not have taken effect, and the agent will not repeat them.',
          proposal: 'Check the task tab and finish or undo them yourself if needed, then continue. The agent looks at the page again before acting.',
          evidence: clip([...older, ...unsafe.slice(-RECOVERY_CARD_ACTIONS).map((x) => `• ${actionLine(x)}`), `Page now: ${target.url}`].join('\n'), 2_000),
          responses: ['completed', 'stop'],
        });
        if (a.response !== 'completed' || this.stale(s, run)) return void (await this.release(run));
        // Recorded, so a later Resume does not ask about the same actions again (lib/session/recovery.ts).
        this.note(s, run.runId, { kind: 'status', text: 'You checked the unconfirmed actions on the task tab.', reconciled: true });
      }
      const found = await detectWebMcp(target);
      let listed: ListedPageTool[] = [];
      let toolSetHash: string | undefined;
      if (found.available) {
        try {
          ({ tools: listed, toolSetHash } = await listPageTools(target));
        } catch (e) {
          diag('webmcp.list_failed', { error: errName(e) });
        }
      }
      const observation = await inspectPage(target, run.refs, {}).then(
        (p) => p.text,
        (e) => {
          diag('session.first_inspect_failed', { error: errName(e) });
          return '(The first observation failed; call inspect_page.)';
        },
      );
      const provider = providerOf(s.modelId);
      const apiKey = await keyVault(provider).getKey();
      if (this.stale(s, run)) return void (await this.release(run));
      if (!apiKey) throw new Failure(`The ${PROVIDERS[provider].label} key is locked or missing.`, 'Unlock or set your key, then Resume.', 'setup');
      s.webmcp = { available: found.available, apiShape: found.apiShape, toolSetHash };
      s.pageTools = listed;
      // First-class page tools are the start snapshot within the exposure limits (spec §9.6.3); the rest stay
      // reachable through the meta-tools.
      const startTools = listed.filter((t) => !t.oversized).slice(0, LIMITS.pageToolsFirstClass);
      const { tools, pageToolNames } = buildHostTools(this.context(s, run), startTools);
      run.conversation = await engine.createConversation({
        ...this.route(s.modelId),
        apiKey,
        imageInput: this.model(s.modelId).image,
        instructions: buildInstructions({
          tabId: s.ownerTabId,
          url: target.url,
          title: s.tabTitle,
          task: s.task ?? input,
          // Not twice: a task that is the recording, or holds it, has it in full already.
          routine: s.routine && !(s.task ?? input).startsWith(s.routine) ? s.routine : undefined,
          image: this.model(s.modelId).image,
          webmcpAvailable: found.available,
          pageToolNames,
          recoverySummary: recovery?.summary,
          recoveryKind: recovery?.kind,
        }),
        tools,
        beforeStep: (info) => this.beforeStep(s, run, info.contextTokens),
        fetch: this.modelFetch(s, run),
        onDiagnostic: (d) => diag(d.kind, d.data),
      });
      if (this.stale(s, run)) return void (await this.release(run));
      this.changed(s);
      this.startTurn(s, run, promptInput(`${input}\n\n<page_observation>\n${observation}\n</page_observation>`, files));
    } catch (e) {
      // Engine errors arrive key-redacted (lib/engine/ai-sdk.ts); browser errors carry no page content.
      diag('run.setup_failed', { error: errName(e), message: errMessage(e).slice(0, 200) });
      this.endRun(s, run, 'fail', failureFor(e, providerOf(s.modelId)));
    }
  }

  /** Follow-up turn on the live conversation: reattach (released while idle) and go. */
  private async continueRun(s: SessionRecord, run: Run, text: string, files: readonly Attachment[]): Promise<void> {
    try {
      await run.idle;
      await run.compaction;
      if (this.stale(s, run)) return;
      // In the tab queue: a helper tab closing as the turn starts must not attach the main tab a second time.
      const how = await this.inTabChain(run, async () => (run.target?.attached ? 'kept' : (await this.attach(s, run)) ? 'new' : null));
      if (!how) return;
      if (how === 'new') this.rediscover(s, run); // the page may have changed while detached (spec §9.6.3)
      this.startTurn(s, run, promptInput(text, files));
    } catch (e) {
      this.endRun(s, run, 'fail', failureFor(e, providerOf(s.modelId)));
    }
  }

  /** `tabId`: the task's main tab, or one of its helper tabs (spec §3.7). Never the active tab (spec §6.4). */
  private async attach(s: SessionRecord, run: Run, tabId = s.ownerTabId): Promise<TabTarget | null> {
    // A stopped run takes the debugger from nobody: a recording may have started since (record and repeat design, §4).
    if (this.stale(s, run)) return null;
    let target: TabTarget | null = null;
    try {
      target = await attachTabTarget(
        tabId,
        (sig) => {
          if (target) this.onSignal(s, run, target, sig);
        },
        // The gate's condition, synchronously: actions re-check it right before they dispatch (spec §4.1, §10).
        () => !this.stale(s, run) && s.status === 'running' && run.suspended === 0,
      );
    } catch (e) {
      // Spec §14: user terms only; the browser's own message goes to the diagnostics.
      diag('cdp.attach_refused', { message: withoutAddresses(errMessage(e)).slice(0, 200) });
      throw new Failure("This page can't be controlled (a browser page, another debugger, or a closed tab).", 'Make sure the tab shows a normal web page, then Resume.', 'browser');
    }
    run.target = target;
    diag('cdp.attach', { sessionId: s.sessionId });
    if (this.stale(s, run)) {
      await this.release(run);
      return null;
    }
    // The driver forgets a dialog answered in Chrome's own UI without a signal (lib/cdp/driver.ts); the card
    // must go with it. Our own handleDialog also ends here, after answer() already took its card.
    // ponytail: a TargetSignal 'dialog_closed' from the driver would make this its own signal.
    const t = target;
    t.on((method) => {
      if (method === 'Page.javascriptDialogClosed' && run.target === t) this.dialogGone(s, run);
    });
    // A new attachment starts a new epoch (navigations while detached are unseen): earlier refs must not resolve (spec §8.1).
    run.refs.clear();
    run.refs.epoch = -1;
    const origin = originOf(target.url);
    if (origin !== run.origin) s.grants = grantsAfterOriginChange(s.grants, origin, run.origin);
    run.origin = origin;
    if (tabId === s.ownerTabId) {
      s.documentEpoch = target.documentEpoch;
      s.tabUrl = clip(target.url, 2_048);
    }
    return target;
  }

  /** The session's model, with OpenRouter's and OpenCode Go's capability data when known. */
  private model(id: string): ModelOption {
    const provider = providerOf(id);
    return modelOption(id, provider === 'openrouter' ? this.openRouter : provider === 'opencode-go' ? this.goModels : []);
  }

  /** Attached images need a model that reads them (spec §7.2); text files go to any model. */
  private imagesAllowed(modelId: string, files: readonly Attachment[]): void {
    if (files.some((f) => f.kind === 'image') && !this.model(modelId).image) {
      throw new Error('This model cannot read images. Choose an image-capable model, or attach text files only.');
    }
  }

  /** The engine's transport for this session's provider: only that provider's origin is reachable (spec §13). */
  private modelFetch(s: SessionRecord, run: Run): typeof fetch {
    return createGatewayFetch({
      origin: PROVIDERS[providerOf(s.modelId)].origin,
      onRequest: (info) => {
        diag('gateway.request', { ...info });
        if (run.dead) return;
        s.usage.modelRequests++;
        if (run.budget.request()) {
          this.endRun(s, run, 'fail', { text: `The task reached its limit of ${LIMITS.modelRequestsPerRun} model requests.`, action: 'Resume to continue, or narrow the task.', cause: 'limit' });
        }
      },
    });
  }

  private startTurn(s: SessionRecord, run: Run, input: EnginePrompt): void {
    run.budget = new TurnBudget();
    this.restartContinues(run);
    run.progress = null;
    run.finished = null;
    run.tools.clear();
    run.unread = null; // whatever was not delivered as steering is part of this turn's input
    if (s.check !== undefined) s.check = 0; // the backstop counts this turn's actions; the check stays due
    // Before the turn starts: the engine asks beforeStep() synchronously inside startTurn.
    this.restartClock(s, run);
    // Messages sent while the run was set up or reattached had no turn to steer: they belong to this one (spec §3.6, A47).
    const queued = run.queued.splice(0);
    if (queued.length) input = appendText(input, `The user added while you were starting:\n${queued.join('\n\n')}`);
    let turn: EngineTurn;
    try {
      turn = run.conversation!.startTurn(input, run.abort.signal);
    } catch (e) {
      diag('engine.start_turn_failed', { error: errName(e) });
      return void this.endRun(s, run, 'fail', failureFor(e, providerOf(s.modelId)));
    }
    run.turn = turn;
    void this.consume(s, run, turn);
  }

  /** The single consumer of the turn (spec §7.4): always drained, with or without a sidebar. */
  private async consume(s: SessionRecord, run: Run, turn: EngineTurn): Promise<void> {
    try {
      for await (const ev of turn.events) {
        try {
          this.onEngineEvent(s, run, ev);
        } catch (e) {
          diag('engine.event_handler_failed', { error: errName(e) });
        }
      }
    } catch (e) {
      diag('engine.events_failed', { error: errName(e) });
    }
    let result: EngineTurnResult | undefined;
    let error: unknown = null;
    let failed = false;
    try {
      result = await turn.result;
    } catch (e) {
      failed = true;
      error = e;
    }
    this.stopClock(run);
    run.turn = null;
    run.text = null;
    this.addUsage(s, result?.usage);
    const status = (error as { status?: unknown } | null)?.status;
    diag('engine.turn_end', { sessionId: s.sessionId, stopReason: result?.stopReason, error: failed ? errName(error) : undefined, status });
    if (run.dead) return this.finalize(s, run);
    // Steering the engine never delivered (the turn ended first) is delivered like a queued message: as a follow-up.
    run.queued.push(...run.steered.splice(0));
    if (failed) return void this.endRun(s, run, 'fail', failureFor(error, providerOf(s.modelId)));
    if (result?.stopReason === 'cancelled') {
      return void this.endRun(s, run, 'interrupt', { text: 'The agent turn was cancelled unexpectedly.', action: 'Resume to continue.', cause: 'engine' });
    }
    if (run.finished) await this.complete(s, run);
    else await this.settle(s, run);
    if (run.queued.length) {
      const text = run.queued.splice(0).join('\n\n');
      await this.followUp(s, text, false).catch((e) => this.note(s, run.runId, { kind: 'error', text: errMessage(e) }));
    }
  }

  // -------------------------------------------------------------------------------------------------
  // Carrying on past the limits (spec §7.2, §11.3)

  private restartContinues(run: Run): void {
    run.continues = 0;
    run.continuedAt = 0;
  }

  /** The turn's time limit starts over. It runs only while the task does not wait for the user (move()). */
  private restartClock(s: SessionRecord, run: Run): void {
    this.stopClock(run);
    run.activeMs = 0;
    if (s.status !== 'needs_attention') this.startClock(s, run);
  }

  private startClock(s: SessionRecord, run: Run): void {
    if (run.activeSince !== null) return;
    run.activeSince = Date.now();
    run.timer = setTimeout(
      () => this.endRun(s, run, 'fail', { text: 'The task reached its time limit.', action: 'Resume to continue, or narrow the task.', cause: 'limit' }),
      LIMITS.runDurationMs - run.activeMs,
    );
  }

  private stopClock(run: Run): void {
    clearTimeout(run.timer);
    if (run.activeSince !== null) run.activeMs += Date.now() - run.activeSince;
    run.activeSince = null;
  }

  /**
   * The engine asks before every model request; a returned note means compact now. A limit that is nearly used up is
   * reset first, because the summary is a request too; so is the context trigger's size (spec §7.2, §11.3).
   */
  private beforeStep(s: SessionRecord, run: Run, contextTokens: number): string | undefined {
    if (this.stale(s, run) || run.finished) return undefined;
    if (run.compactedSize === null && contextTokens > 0) run.compactedSize = contextTokens;
    const size = Math.min(LIMITS.compactContextShare * (this.model(s.modelId).contextWindow ?? LIMITS.unknownContextWindow), LIMITS.compactContextMaxTokens);
    const full = contextTokens >= size && contextTokens - (run.compactedSize ?? 0) >= size / 2;
    const activeMs = run.activeMs + (run.activeSince === null ? 0 : Date.now() - run.activeSince);
    const done = run.progress?.done ?? 0;
    const carryOn =
      (run.budget.nearLimit() || activeMs >= LIMITS.runDurationMs * LIMITS.limitContinueShare) &&
      done > run.continuedAt &&
      run.continues < LIMITS.continuesPerMessage;
    if (carryOn) {
      run.continues++;
      run.continuedAt = done;
      run.budget = new TurnBudget();
      this.restartClock(s, run);
      diag('budget.continued', { sessionId: s.sessionId, continues: run.continues });
    } else if (!full) return undefined;
    run.compactedSize = null;
    // The snapshot that reports are compared with may be summarized away: the next one is shown whole.
    run.refs.last = undefined;
    return compactionNote(run);
  }

  private async reportProgress(s: SessionRecord, run: Run, p: ProgressReport): Promise<ToolOutcome> {
    if (this.stale(s, run)) return { status: 'cancelled', summary: 'The task is no longer running.' };
    if (run.finished) return { status: 'rejected', summary: 'The task is already finished; no further actions run.', hint: 'End your turn.' };
    run.progress = p;
    const out: ToolOutcome = { status: 'success', summary: progressLine(p) };
    // The first-entry check (record and repeat design, section 5). Nothing handled yet is no report for it.
    if (s.check === undefined || p.done === 0) return out;
    if (p.total !== undefined && p.total - p.done <= LIMITS.firstCheckMinLeft) {
      s.check = 0; // still due; the backstop counts from this report
      return out;
    }
    const reason = p.done === 1 ? FIRST_DONE : `${p.done}${p.total === undefined ? '' : ` of ${p.total}`} are done. Check them before the agent does the rest.`;
    // Saved as done before the card: the task may end on it, and Resume reads this row (spec §11.2). Tools run one at a
    // time, so it is the running one; what settles the call later finds it gone and changes nothing.
    const row = [...run.tools.values()].find((e) => e.tool === 'update_progress' && e.status === 'running');
    if (row) this.updateRow(run, row.id, { status: 'success', summary: clip(redactSecrets(out.summary), 500) });
    // The note is the agent's, so it may quote the page: kept to one line, and shown as untrusted.
    const note = `“${p.note.replace(/[\t\n\r\u2028\u2029]+/g, ' ')}”`;
    const a = await this.firstCheck(s, run, reason, p.done === 1 && p.total !== undefined ? `1 of ${p.total}: ${note}` : note);
    if (a.response === 'cancelled') return { status: 'cancelled', summary: 'The task is no longer running.' };
    return a.response === 'provide_info' ? { ...out, hint: 'The user sent you a message. Read it before the next action.' } : out;
  }

  /** The card that lets the user look before the rest is done. Showing it uses the check up. */
  private firstCheck(s: SessionRecord, run: Run, reason: string, evidence?: string): Promise<AttentionAnswer> {
    delete s.check;
    return this.raise(
      s,
      run,
      { category: 'first_entry', reason, ...(evidence && { evidence }), responses: ['continue', 'provide_info', 'stop'] },
      // Runs before anything is woken, so the block stands before a held action can go on.
      async (response, text) => {
        if (response !== 'provide_info' || !text) return;
        run.unread = text;
        await this.deliver(s, run, text);
      },
    );
  }

  private unreadRefusal(run: Run): ToolOutcome | null {
    return run.unread === null ? null : { status: 'rejected', summary: UNREAD, hint: 'Nothing was run. Read the message, then decide again.' };
  }

  private onEngineEvent(s: SessionRecord, run: Run, ev: EngineEvent): void {
    if (ev.type === 'text') {
      // One assistant entry per contiguous text segment, flushed in batches (spec §7.4).
      run.text ??= { id: crypto.randomUUID(), sessionId: s.sessionId, runId: run.runId, at: Date.now(), kind: 'assistant', text: '' };
      if (run.text.text.length < ASSISTANT_TEXT_MAX) run.text.text += ev.delta;
      this.activity({ ...run.text });
      return;
    }
    if (ev.type === 'retry') {
      // Emptied, not ended: the retried answer replaces the half-shown one in its own entry.
      if (ev.discardText && run.text) run.text.text = '';
      this.note(s, run.runId, { kind: 'status', text: `The model request failed. Trying again (${ev.attempt} of ${ev.of}).` });
      return;
    }
    run.text = null;
    // Every steer comes from message() (shown there, tracked in run.steered) or steerInternal() (never shown, untracked).
    // The engine reports steering_applied when the steer enters the conversation, before the model call that reads it.
    if (ev.type === 'steering_applied') {
      const i = run.steered.indexOf(ev.text);
      if (i >= 0) run.steered.splice(i, 1);
      if (ev.text === run.unread) run.unread = null;
      return;
    }
    if (ev.type === 'compacted') {
      this.note(s, run.runId, { kind: 'status', text: `Compacted the conversation: a summary replaced ${ev.replaced} earlier messages. The task continues.` });
      return;
    }
    // Tools write their own activity rows; the engine's tool events are diagnostics only.
    diag(`engine.${ev.type}`, { tool: ev.name, isError: ev.type === 'tool_end' ? ev.isError : undefined });
    if (ev.type !== 'tool_end') return;
    const verdict = run.budget.toolEnded(ev.isError);
    if (verdict === 'replan') {
      this.note(s, run.runId, { kind: 'status', text: 'Several actions failed in a row; the agent was asked to look again and change approach.' });
      this.steerInternal(run, REPLAN_NOTE);
    } else if (verdict === 'fail') {
      this.endRun(s, run, 'fail', { text: 'The agent kept failing, so the task stopped to avoid a loop.', action: 'Resume with more guidance, or start a narrower task.', cause: 'limit' });
    }
  }

  private steerInternal(run: Run, text: string): void {
    const turn = run.turn;
    // ponytail: without steering the note is dropped; the tools still re-observe after every pause.
    if (!turn?.steer || !engine.capabilities.steer) return;
    turn.steer(text, { host: true }).catch(() => {});
  }

  /** The turn ended after a validated finish (spec §8.2 completed): release everything (spec §4). */
  private async complete(s: SessionRecord, run: Run): Promise<void> {
    const f = run.finished!;
    this.clearAttention(s, run); // the turn ended while paused: nothing awaits the answer any more (A04)
    if (!this.move(s, 'complete')) return this.finalize(s, run);
    // The run is over: a follow-up arriving during the dataset close must start fresh, not reuse this run.
    run.dead = true;
    await this.closeDatasets(run);
    // A follow-up may have claimed the session meanwhile; its new run owns the status and result now.
    if (this.sessions.get(s.sessionId) !== s || s.currentRunId !== run.runId || s.status !== 'completed') return this.finalize(s, run);
    const prefix = f.status === 'success' ? '' : f.status === 'partial' ? 'Partly done: ' : 'Not completed: ';
    s.result = { text: prefix + f.summary, evidence: f.evidence };
    this.endGrants(s, 'task_end'); // grants end with the task (spec §10.1)
    this.note(s, run.runId, { kind: 'result', text: s.result.text, evidence: f.evidence });
    this.changed(s);
    await this.checkpoint(s, run);
    await this.finalize(s, run);
  }

  /** The turn ended without a finish: idle, awaiting a follow-up on the same conversation. */
  private async settle(s: SessionRecord, run: Run): Promise<void> {
    this.clearAttention(s, run);
    if (!this.move(s, 'settle')) return this.finalize(s, run);
    // The turn handed control back to the user; the next instruction is approved afresh, and navigation while the
    // debugger is detached goes unseen (spec §10.1, A46).
    this.endGrants(s, 'turn_end');
    this.changed(s);
    run.idle = Promise.all([this.closeDatasets(run), this.checkpoint(s, run)]).then(async () => {
      if (run.target?.attached) {
        await run.target.detach();
        diag('cdp.detach', { sessionId: s.sessionId, idle: true });
      }
    });
    await run.idle;
  }

  /** The turn ended cleanly: its datasets are complete as far as this turn goes (spec §9.5.5 partial results). */
  private closeDatasets(run: Run): Promise<void> {
    const ids = [...run.turnDatasets];
    run.turnDatasets.clear();
    if (!ids.length) return Promise.resolve();
    const next = run.datasetChain.then(async () => {
      for (const id of ids) {
        const d = await store.getDataset(id);
        if (d?.incomplete) await store.putDataset({ ...d, incomplete: false });
      }
      this.markAll();
    });
    run.datasetChain = next.catch(() => {});
    return next.catch((e) => diag('store.dataset_failed', { error: errName(e) }));
  }

  /** Optional idle checkpoint (spec §7.6); restoring it is Phase 2. */
  private async checkpoint(s: SessionRecord, run: Run): Promise<void> {
    const c = run.conversation;
    if (!engine.capabilities.checkpoint || !c?.checkpoint) return;
    try {
      const bytes = await c.checkpoint();
      const id = crypto.randomUUID();
      await store.putCheckpoint({ id, sessionId: s.sessionId, engineId: engine.id, engineVersion: engine.version, bytes, createdAt: Date.now() });
      // History was cleared while this was saved: remove it again, as the user asked (spec §13).
      if (this.sessions.get(s.sessionId) !== s) return void (await store.clearSessionData(s.sessionId));
      s.lastCheckpointId = id;
      void this.save(s);
    } catch (e) {
      diag('checkpoint.failed', { error: errName(e) });
    }
  }

  /**
   * Ends a live run as stop (→ stopping → stopped), fail, or interrupt. The generation advances first, so the
   * dispatch gate is closed before any async cleanup; late results and answers cannot restart anything
   * (spec §3.4, §7.5, §8.3).
   */
  private endRun(s: SessionRecord, run: Run, kind: 'stop' | 'fail' | 'interrupt', why: FailureNote): boolean {
    if (run.dead || !this.move(s, kind)) return false;
    s.generation++;
    run.dead = true;
    run.abort.abort();
    this.stopClock(run);
    this.clearAttention(s, run); // pending requests resolve 'cancelled' (spec §10)
    run.turn?.cancel();
    this.endGrants(s, kind);
    if (kind === 'stop') this.note(s, run.runId, { kind: 'status', text: why.text });
    else {
      s.failure = why.text;
      this.note(s, run.runId, { kind: 'error', text: why.text, action: why.action });
    }
    // They were shown as sent; say so instead of dropping them silently.
    const lost = run.queued.splice(0).length + run.steered.splice(0).length;
    if (lost) this.note(s, run.runId, { kind: 'status', text: `${lost === 1 ? 'Your last message was' : `Your last ${lost} messages were`} not delivered: the run ended first.` });
    // Spec §15 cancellation reasons: host-authored text only (stop notes, failure messages), never page content.
    diag('run.end', { sessionId: s.sessionId, kind, cause: why.cause, reason: why.text.slice(0, 120) });
    this.changed(s);
    // With a live turn, the consumer keeps draining and finalizes once the result settles (spec §7.5).
    if (!run.turn) void this.finalize(s, run);
    // ponytail: fixed grace; an engine that never settles after cancel must not hold the one-task slot forever.
    else setTimeout(() => run.turn && void this.finalize(s, run), STOP_GRACE_MS);
    return true;
  }

  private async finalize(s: SessionRecord, run: Run): Promise<void> {
    run.dead = true;
    if (this.runs.get(s.sessionId) === run) this.runs.delete(s.sessionId);
    await this.release(run);
    if (s.status === 'stopping' && this.move(s, 'stopped')) this.changed(s);
  }

  /** Idempotent: detaches the debugger and closes the conversation, whatever this run holds right now. */
  private async release(run: Run): Promise<void> {
    const c = run.conversation;
    run.conversation = null;
    if (run.target?.attached) {
      await run.target.detach();
      diag('cdp.detach', {});
    }
    await c?.close().catch((e) => diag('engine.close_failed', { error: errName(e) }));
  }

  /** Releases an idle run's conversation (tab closed, new session, history cleared). Live runs end via endRun. */
  private dropRun(s: SessionRecord): void {
    const run = this.runs.get(s.sessionId);
    if (run && !isActive(s.status)) void this.finalize(s, run);
  }

  private stop(s: SessionRecord, note: string): void {
    const run = this.runs.get(s.sessionId);
    if (run) this.endRun(s, run, 'stop', { text: note, cause: 'cancelled' }); // a no-op when already stopping or not active (idempotent)
  }

  /** The summary, and the unfinished actions that are not safe to repeat (spec §11.2 steps 3–6). */
  private async recoverySummary(s: SessionRecord): Promise<{ summary: string; unsafe: ActionRecord[] }> {
    await this.flushActivity();
    // Enough history to find the latest finish, which settles every action before it (lib/session/recovery.ts).
    // ponytail: a finish further back than RECOVERY_SCAN entries is not seen, so older open actions stay listed as unfinished.
    const [activity, actions] = await Promise.all([store.activity(s.sessionId, RECOVERY_SCAN), store.actions(s.sessionId)]);
    return {
      summary: buildRecoverySummary({ task: s.task, activity, actions }),
      unsafe: unfinishedActions(activity, actions).filter((a) => a.retry !== 'safe'),
    };
  }

  // -------------------------------------------------------------------------------------------------
  // Attention (spec §10): one request shown at a time, the rest queued; answers fenced by request,
  // generation and run.

  private raise(s: SessionRecord, run: Run, body: AttentionBody, onRespond?: Pending['onRespond']): Promise<AttentionAnswer> {
    if (this.stale(s, run) || (s.status !== 'running' && s.status !== 'needs_attention')) return Promise.resolve({ response: 'cancelled' });
    if (body.category === 'popup') {
      // A popup is reported by the driver signal and again by the action's own outcome: one card while it is pending.
      // An answered card is never reused: a later popup is another tab and pauses again (A17).
      // ponytail: a second popup that opens while the first card is still pending joins it (only the first URL is
      // shown); both tabs are in front of the user, who answers once for both.
      const same = [run.attention, ...run.queue].find((p) => p?.req.category === 'popup');
      if (same) return new Promise((r) => same.resolvers.push(r));
    }
    const req: AttentionRequest = {
      ...body,
      requestId: crypto.randomUUID(),
      fence: { sessionId: s.sessionId, runId: run.runId, generation: s.generation },
      createdAt: Date.now(),
    };
    return new Promise((resolve) => {
      const p: Pending = { req, resolvers: [resolve], onRespond };
      if (run.attention) run.queue.push(p);
      else this.show(s, run, p);
    });
  }

  private show(s: SessionRecord, run: Run, p: Pending): void {
    run.attention = p;
    s.pendingAttention = p.req;
    if (s.status === 'running') this.move(s, 'pause', p.req.category);
    diag('attention.request', { sessionId: s.sessionId, category: p.req.category });
    this.changed(s); // badge '!'; never activates the task tab (spec §3.5, A15)
  }

  private async respond(s: SessionRecord, cmd: Extract<PanelCommand, { type: 'respond' }>): Promise<void> {
    const run = this.runs.get(s.sessionId);
    const req = run?.attention?.req;
    // Stale or duplicate answers resume nothing (spec §10, A16).
    if (
      !run ||
      run.dead ||
      !req ||
      req.requestId !== cmd.requestId ||
      cmd.generation !== s.generation ||
      req.fence.generation !== s.generation ||
      req.fence.runId !== run.runId ||
      !req.responses.includes(cmd.response)
    ) {
      diag('attention.stale_response', { sessionId: s.sessionId });
      throw new Error('This request is no longer pending.');
    }
    // Without words it would pass for Continue.
    if (req.category === 'first_entry' && cmd.response === 'provide_info' && !cmd.text?.trim()) throw new Error('Write the message first.');
    if (cmd.response === 'stop') return this.stop(s, 'Stopped by you.');
    await this.answer(s, run, cmd.response, cmd.text);
  }

  private async answer(s: SessionRecord, run: Run, response: AttentionResponseKind, text?: string): Promise<void> {
    const p = run.attention;
    if (!p) return;
    run.attention = null; // a duplicate answer now finds nothing
    s.pendingAttention = null;
    diag('attention.response', { sessionId: s.sessionId, category: p.req.category, response });
    // The user had the tab in hand (a step done there, or Resume from the sidebar reopened on it): the page may hold
    // their input now, so its leave-page guard is kept (status.md A1). Other answers are given in the sidebar.
    if (response === 'completed' || response === 'resume') run.target?.userActed();
    await p.onRespond?.(response, text).catch((e) => diag('attention.handler_failed', { error: errName(e) }));
    if (run.dead) return p.resolvers.forEach((r) => r({ response: 'cancelled' }));
    const answer: AttentionAnswer = { response, text };
    if (!run.attention) this.showNext(s, run, response === 'resume' && p.req.category === 'sidebar_closed' ? 'resume' : 'respond', p.req.category);
    p.resolvers.forEach((r) => r(answer));
    this.wake(run);
    this.changed(s);
  }

  /** The next queued request, or back to running when none is left. */
  private showNext(s: SessionRecord, run: Run, ev: 'respond' | 'resume', answered: AttentionCategory): void {
    const next = run.queue.shift();
    if (next) this.show(s, run, next);
    else this.move(s, ev, answered);
  }

  /**
   * The page's dialog is gone without our card's answer: answered in Chrome's own dialog on the task tab, or
   * replaced by a newer one. Its card goes too, so a stale card can neither block the run nor answer the next
   * dialog the user never saw (spec §10, A17).
   */
  private dialogGone(s: SessionRecord, run: Run): void {
    const shown = run.attention?.req.category === 'dialog' ? run.attention : null;
    const queued = run.queue.filter((p) => p.req.category === 'dialog');
    if (run.dead || (!shown && !queued.length)) return;
    run.queue = run.queue.filter((p) => p.req.category !== 'dialog');
    if (shown) {
      run.attention = null;
      s.pendingAttention = null;
      this.showNext(s, run, 'respond', 'dialog');
    }
    for (const p of [shown, ...queued]) p?.resolvers.forEach((r) => r({ response: 'cancelled' }));
    diag('attention.dialog_gone', { sessionId: s.sessionId });
    this.note(s, run.runId, { kind: 'status', text: "The page's dialog closed without an answer from the sidebar." });
    this.wake(run);
    this.changed(s);
  }

  private clearAttention(s: SessionRecord, run: Run): void {
    const all = [run.attention, ...run.queue];
    run.attention = null;
    run.queue = [];
    s.pendingAttention = null;
    for (const p of all) p?.resolvers.forEach((r) => r({ response: 'cancelled' }));
    this.wake(run);
  }

  private wake(run: Run): void {
    for (const w of [...run.waiters]) w();
  }

  // -------------------------------------------------------------------------------------------------
  // ToolContext (lib/tools/context.ts), fenced to one run (spec §8.3)

  private context(s: SessionRecord, run: Run): ToolContext {
    return {
      fence: { sessionId: s.sessionId, runId: run.runId, generation: run.generation },
      // Getters: the debugger is reattached for each turn after an idle period, so tools read these per call.
      get target() {
        return run.target as TabTarget;
      },
      get refs() {
        return run.refs;
      },
      imageResults: engine.capabilities.imageToolResults && this.model(s.modelId).image,
      gate: (signal) => this.gate(s, run, signal),
      checkBudget: (tool, args) => this.checkBudget(s, run, tool, args),
      unread: () => this.unreadRefusal(run),
      journalPrepare: (e) => this.journalPrepare(s, run, e),
      journalSettle: (id, patch) => this.journalSettle(run, id, patch),
      activityStart: (a) => this.toolActivity(s, run, a),
      activityUpdate: (id, patch) => this.updateRow(run, id, patch),
      requestAttention: (req) => this.raise(s, run, req),
      grants: () => s.grants.slice(),
      addGrant: (g) => {
        const grant: Grant = { ...g, grantId: crypto.randomUUID(), createdAt: Date.now() };
        if (this.stale(s, run)) return grant; // the run ended: not recorded, and nothing can dispatch under it
        s.grants = [...s.grants, grant];
        diag('grant.add', { sessionId: s.sessionId, kind: g.kind, grantId: grant.grantId });
        this.changed(s);
        return grant;
      },
      revokeGrant: (grantId, reason) => this.revoke(s, grantId, reason),
      origin: () => originOf(run.target?.url ?? ''),
      webmcpAvailable: () => s.webmcp.available,
      pageTools: () => s.pageTools.slice(),
      refreshPageTools: () => this.refreshPageTools(s, run),
      appendDataset: (label, rows, meta) => {
        // One append at a time per run, so concurrent batches can't drop each other's rows.
        const next = run.datasetChain.then(() => this.appendRows(s, run, label, rows, meta));
        run.datasetChain = next.catch(() => {});
        return next;
      },
      reportProgress: (p) => this.reportProgress(s, run, p),
      openTab: (signal) => this.openTab(s, run, signal),
      switchTab: (tabId) => this.switchTab(s, run, tabId),
      closeTab: (tabId) => this.closeTab(s, run, tabId),
      tabs: () => this.taskTabs(s, run),
      finish: (r) => this.finish(s, run, r),
    };
  }

  // -------------------------------------------------------------------------------------------------
  // Helper tabs (spec §3.7): the task's own background tabs. One attachment at a time; switching moves it, and only the
  // task's main tab and its helper tabs can be reached. The agent never activates a tab.

  private async openTab(s: SessionRecord, run: Run, signal: AbortSignal): Promise<ToolOutcome | null> {
    const own = s.helperTabs?.length ?? 0;
    if (own >= LIMITS.helperTabs) {
      return {
        status: 'rejected',
        summary: `This task already has ${own} helper tabs open; nothing was opened.`,
        hint: 'close_tab one you are done with, or switch_tab to one that is open.',
        data: { tabs: await this.taskTabs(s, run) },
      };
    }
    // No index: appended to the window, never inside a group of the user's, which may be shared with other people.
    const tab = await browser.tabs.create({ windowId: s.ownerWindowId, url: 'about:blank', active: false });
    const tabId = tab.id!;
    // Re-check after the await (another caller may have opened one meanwhile), and leave nothing behind if the
    // session was deleted in the gap.
    if ((s.helperTabs?.length ?? 0) >= LIMITS.helperTabs) {
      await browser.tabs.remove(tabId).catch((e) => diag('tabs.remove_failed', { error: errName(e) }));
      return {
        status: 'rejected',
        summary: `This task already has ${LIMITS.helperTabs} helper tabs open; nothing was opened.`,
        hint: 'close_tab one you are done with, or switch_tab to one that is open.',
        data: { tabs: await this.taskTabs(s, run) },
      };
    }
    if (this.sessions.get(s.sessionId) !== s) {
      await browser.tabs.remove(tabId).catch((e) => diag('tabs.remove_failed', { error: errName(e) }));
      return { status: 'cancelled', summary: 'The task is no longer running; no tab was opened.' };
    }
    s.helperTabs = [...(s.helperTabs ?? []), { tabId }]; // read again: the user may have looked at one meanwhile
    this.changed(s);
    // Memory Saver must not unload it while the task may come back to it.
    await browser.tabs.update(tabId, { autoDiscardable: false }).catch((e) => diag('tabs.update_failed', { error: errName(e) }));
    await this.groupHelper(s, tabId);
    if (signal.aborted || this.stale(s, run)) return { status: 'cancelled', summary: 'The task is no longer running; the tab was opened but not used.' };
    return this.useTab(s, run, tabId);
  }

  /** Into the task's collapsed group, made on first use, or again if the user ungrouped it. Cosmetic: failures are only logged. */
  private async groupHelper(s: SessionRecord, tabId: number): Promise<void> {
    try {
      // The task's group, if it still exists in the task's window (the task tab may have moved).
      const group = s.helperGroupId === undefined ? undefined : await browser.tabGroups.get(s.helperGroupId).catch(() => undefined);
      if (group?.windowId === s.ownerWindowId) {
        const joined = await browser.tabs.group({ tabIds: [tabId], groupId: group.id }).then(() => true, () => false);
        if (joined) return;
      }
      const groupId = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId: s.ownerWindowId } });
      s.helperGroupId = groupId;
      this.changed(s);
      await browser.tabGroups.update(groupId, { title: clip(`Agent · ${s.task ?? ''}`, 30), collapsed: true });
    } catch (e) {
      diag('tabs.group_failed', { error: errName(e) });
    }
  }

  private async switchTab(s: SessionRecord, run: Run, tabId: number): Promise<ToolOutcome> {
    const helper = s.helperTabs?.find((x) => x.tabId === tabId);
    if (tabId !== s.ownerTabId && !helper) return this.notTaskTab(s, run, tabId);
    const out = await this.useTab(s, run, tabId);
    if (out) return out;
    const where = tabId === s.ownerTabId ? "the task's main tab" : `helper tab ${tabId}`;
    return { status: 'success', summary: `Working in ${where} now. Call inspect_page to see it.`, data: { tabs: await this.taskTabs(s, run) } };
  }

  private async closeTab(s: SessionRecord, run: Run, tabId: number): Promise<ToolOutcome> {
    const helper = s.helperTabs?.find((x) => x.tabId === tabId);
    if (!helper) {
      if (tabId !== s.ownerTabId) return this.notTaskTab(s, run, tabId);
      return { status: 'rejected', summary: "The task's main tab is never closed; nothing changed.", data: { tabs: await this.taskTabs(s, run) } };
    }
    const working = run.target?.tabId === tabId;
    if (working) {
      const out = await this.useTab(s, run, s.ownerTabId);
      if (out) return out;
    }
    const back = working ? " Working in the task's main tab again; call inspect_page before acting." : '';
    // Read again after the awaits: the user may have brought it to the front meanwhile.
    const tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (s.helperTabs?.find((x) => x.tabId === tabId)?.seen || tab?.active) {
      // The user has looked at it, so it may hold something of theirs: left open for them.
      await this.handOver(s, tabId, tab);
      return {
        status: 'success',
        summary: `Tab ${tabId} stays open for the user, who has looked at it; it is no longer one of this task's tabs.${back}`,
        data: { tabs: await this.taskTabs(s, run) },
      };
    }
    this.dropHelper(s, tabId);
    // Discarded first: closing a page with a leave-page prompt would make Chrome bring the tab to the front to ask
    // (Phase 0 P8). Only the agent worked in it, so it holds nothing of the user's.
    await browser.tabs.discard(tabId).catch((e) => diag('tabs.discard_failed', { error: errName(e) }));
    await browser.tabs.remove(tabId).catch((e) => diag('tabs.remove_failed', { error: errName(e) }));
    return {
      status: 'success',
      summary: `Closed tab ${tabId}.${back}`,
      data: { tabs: await this.taskTabs(s, run) },
    };
  }

  /**
   * Hands a helper tab to the user, left open: out of the task's tabs, out of the task's group (never out of one of the
   * user's, which may be shared), and unloadable by Memory Saver again (spec §3.7).
   */
  private async handOver(s: SessionRecord, tabId: number, tab?: Browser.tabs.Tab): Promise<void> {
    const group = s.helperGroupId;
    this.dropHelper(s, tabId);
    const t = tab ?? (await browser.tabs.get(tabId).catch(() => undefined));
    if (t) await this.releaseHelperTab(tabId, t, group);
  }

  /** Hands every helper tab back to the user; true when there were any. Tab ids of an earlier browser lifetime are never touched. */
  private async releaseHelpers(s: SessionRecord): Promise<boolean> {
    if (!s.helperTabs?.length) return false;
    const helpers = s.helperTabs;
    const group = s.helperGroupId;
    s.helperTabs = [];
    s.helperGroupId = undefined;
    if (s.browserSessionId === this.bsid) {
      for (const { tabId } of helpers) {
        const t = await browser.tabs.get(tabId).catch(() => undefined);
        if (t) await this.releaseHelperTab(tabId, t, group);
      }
    }
    return true;
  }

  /** One helper tab: out of the task's own group (never the user's) and unloadable by Memory Saver again. */
  private async releaseHelperTab(tabId: number, t: Browser.tabs.Tab, group: number | undefined): Promise<void> {
    const fail = (e: unknown) => diag('tabs.release_failed', { error: errName(e) });
    if (t.groupId !== undefined && group !== undefined && t.groupId === group) await browser.tabs.ungroup(tabId).catch(fail);
    await browser.tabs.update(tabId, { autoDiscardable: true }).catch(fail);
  }

  /** The user brought a helper tab to the front: the agent may still work in it, but never closes it (spec §3.7). */
  private markSeen(s: SessionRecord, tabId: number): void {
    s.helperTabs = s.helperTabs?.map((x) => (x.tabId === tabId ? { ...x, seen: true } : x));
    this.changed(s);
  }

  private async notTaskTab(s: SessionRecord, run: Run, tabId: number): Promise<ToolOutcome> {
    return {
      status: 'rejected',
      summary: `Tab ${tabId} is not one of this task's tabs; nothing changed.`,
      hint: "Only the task's main tab and the helper tabs it opened can be used. The user's other tabs are never read or controlled.",
      data: { tabs: await this.taskTabs(s, run) },
    };
  }

  /** Moves the attachment to one of the task's tabs: null once there, else the outcome to report. One move at a time. */
  private useTab(s: SessionRecord, run: Run, tabId: number): Promise<ToolOutcome | null> {
    return this.inTabChain(run, () => this.moveTo(s, run, tabId));
  }

  /** Attachment changes, one at a time per run: two at once would leave one tab attached with nothing watching it. */
  private inTabChain<T>(run: Run, fn: () => Promise<T>): Promise<T> {
    const next = run.tabChain.then(fn);
    run.tabChain = next.catch((e) => diag('tabs.move_failed', { error: errName(e) }));
    return next;
  }

  /**
   * Lifecycle (a helper tab went away): if the run works in `tabId`, back to the main tab. A turn
   * that is over by then is only detached: nothing reattaches while idle.
   */
  private leaveTab(s: SessionRecord, run: Run, tabId: number, note: string): void {
    void this.inTabChain(run, async () => {
      if (run.target?.tabId !== tabId) return;
      if (this.stale(s, run) || (s.status !== 'running' && s.status !== 'needs_attention')) return void (await run.target.detach());
      if (!(await this.moveTo(s, run, s.ownerTabId))) this.note(s, run.runId, { kind: 'status', text: note });
    }).catch(() => {});
  }

  private async moveTo(s: SessionRecord, run: Run, tabId: number): Promise<ToolOutcome | null> {
    const gone: ToolOutcome = { status: 'cancelled', summary: 'The task is no longer running.' };
    if (run.target?.attached && run.target.tabId === tabId) return null;
    await run.target?.detach();
    try {
      if (!(await this.attach(s, run, tabId))) return gone;
    } catch {
      if (tabId === s.ownerTabId) {
        this.endRun(s, run, 'interrupt', { text: 'The agent lost its connection to the tab.', action: 'Resume to continue from a fresh look at the page.', cause: 'browser' });
        return gone;
      }
      // A helper tab the browser won't let the agent control (it navigated to a browser page): back to the main tab.
      return (
        (await this.moveTo(s, run, s.ownerTabId)) ?? {
          status: 'error',
          summary: `Tab ${tabId} can't be controlled now; working in the task's main tab again.`,
          data: { tabs: await this.taskTabs(s, run) },
        }
      );
    }
    // The turn ended while this attach ran: nothing stays attached while idle.
    if (s.status !== 'running' && s.status !== 'needs_attention') {
      await run.target?.detach();
      return gone;
    }
    // The user took this helper tab elsewhere while it was being attached (helperMoved): back to the main tab.
    if (tabId !== s.ownerTabId && !s.helperTabs?.some((x) => x.tabId === tabId)) {
      return (
        (await this.moveTo(s, run, s.ownerTabId)) ?? {
          status: 'rejected',
          summary: `The user took tab ${tabId} to another page, so it is theirs now; working in the task's main tab again.`,
          hint: 'If the task still needs that site, open_tab it.',
          data: { tabs: await this.taskTabs(s, run) },
        }
      );
    }
    // Page tools belong to the other tab's document (spec §9.6.3).
    s.pageTools = [];
    s.webmcp = { ...s.webmcp, toolSetHash: undefined };
    this.rediscover(s, run);
    this.changed(s);
    return null;
  }

  private dropHelper(s: SessionRecord, tabId: number): void {
    if (!s.helperTabs?.some((x) => x.tabId === tabId)) return;
    s.helperTabs = s.helperTabs.filter((x) => x.tabId !== tabId);
    this.changed(s);
  }

  /** The task's open tabs, main first, for the model. Titles and URLs are page content: one line, defanged. */
  private async taskTabs(s: SessionRecord, run: Run): Promise<{ tab: number; main: boolean; current: boolean; url: string; title: string }[]> {
    const ids = [s.ownerTabId, ...(s.helperTabs ?? []).map((x) => x.tabId)];
    const tabs = await Promise.all(ids.map((id) => browser.tabs.get(id).catch(() => undefined)));
    return ids.flatMap((id, i) => {
      const t = tabs[i];
      if (!t) return [];
      const line = (v: string | undefined, n: number) => defang(clip((v ?? '').replace(/\s+/g, ' ').trim(), n));
      return [{ tab: id, main: id === s.ownerTabId, current: run.target?.tabId === id, url: line(t.url, 300), title: line(t.title, 120) }];
    });
  }

  /**
   * True when effects may be dispatched now. Waits while paused for the user or while a lifecycle event is
   * classified (spec §4.1, §10); false once the fence breaks, the signal aborts, or the target is gone.
   */
  private async gate(s: SessionRecord, run: Run, signal: AbortSignal): Promise<boolean> {
    for (;;) {
      if (this.stale(s, run) || signal.aborted || !run.target?.attached) return false;
      const paused = s.status === 'needs_attention' || run.suspended > 0;
      if (s.status === 'running' && !paused) return true;
      if (!paused) return false;
      await new Promise<void>((resolve) => {
        const done = () => {
          run.waiters.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        run.waiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  private checkBudget(s: SessionRecord, run: Run, tool: string, args: unknown): ToolOutcome | null {
    if (this.stale(s, run)) return { status: 'cancelled', summary: 'The task is no longer running.' };
    if (run.finished) return { status: 'rejected', summary: 'The task is already finished; no further actions run.', hint: 'End your turn.' };
    const over = run.budget.action(tool, args);
    if (!over) {
      s.usage.actions++;
      // The backstop (section 5), for an agent that never reports. The card is up at once, so the gate holds this action.
      if (s.check !== undefined && s.check++ >= LIMITS.firstCheckActions) void this.firstCheck(s, run, BACKSTOP_REASON);
      return null;
    }
    diag('budget.exceeded', { sessionId: s.sessionId, tool, fatal: over.fatal });
    if (over.fatal) this.endRun(s, run, 'fail', { text: over.reason, action: 'Resume to continue, or start a narrower task.', cause: 'limit' });
    return { status: 'rejected', summary: over.reason, hint: 'Change approach, ask the user, or call finish.' };
  }

  private async journalPrepare(s: SessionRecord, run: Run, e: Parameters<ToolContext['journalPrepare']>[0]): Promise<string> {
    if (this.stale(s, run)) throw new Error('The task is no longer running.');
    const now = Date.now();
    const rec: ActionRecord = {
      actionId: crypto.randomUUID(),
      sessionId: s.sessionId,
      runId: run.runId,
      generation: run.generation,
      tool: clip(e.tool, 80),
      argsSummary: clip(e.argsSummary, 500),
      target: { tabId: run.target?.tabId ?? s.ownerTabId, frameId: e.frameId, documentEpoch: run.target?.documentEpoch ?? s.documentEpoch, url: clip(run.target?.url ?? s.tabUrl, 2_048) },
      precondition: e.precondition === undefined ? undefined : clip(e.precondition, 500),
      status: 'prepared',
      retry: e.retry,
      grantId: e.grantId,
      createdAt: now,
      updatedAt: now,
    };
    // Intent is durable before dispatch (spec §11.1); a failed write rejects, so the tool dispatches nothing.
    await store.putAction(rec).catch((e) => {
      diag('store.journal_failed', { error: errName(e), phase: 'prepare' });
      throw e;
    });
    run.journal.set(rec.actionId, rec);
    s.lastActionId = rec.actionId;
    if (e.grantId) diag('grant.dispatch', { sessionId: s.sessionId, grantId: e.grantId });
    return rec.actionId;
  }

  /** Settles even after Stop: an in-flight outcome is recorded accurately (A05). */
  private async journalSettle(run: Run, actionId: string, patch: { status: ActionRecord['status']; evidence?: string }): Promise<void> {
    const rec = run.journal.get(actionId);
    if (!rec) return;
    rec.status = patch.status;
    if (patch.evidence !== undefined) rec.evidence = clip(patch.evidence, 1_000);
    rec.updatedAt = Date.now();
    // Open and uncertain ones stay: the compaction note lists them.
    if (patch.status !== 'prepared' && patch.status !== 'dispatched' && patch.status !== 'uncertain') run.journal.delete(actionId);
    await store.putAction(rec).catch((e) => diag('store.journal_failed', { error: errName(e) }));
  }

  /** Called once per tool call before it runs (lib/tools wrap), reads included. */
  private toolActivity(s: SessionRecord, run: Run, a: ToolActivity): string {
    run.budget.started(a.tool);
    const id = crypto.randomUUID();
    const e: ToolEntry = {
      id,
      sessionId: s.sessionId,
      runId: run.runId,
      at: Date.now(),
      kind: 'tool',
      callId: id,
      tool: a.tool,
      status: a.status,
      summary: clip(a.summary, 500),
      script: a.script,
      datasetId: a.datasetId,
    };
    run.tools.set(id, e);
    this.activity({ ...e });
    return id;
  }

  private updateRow(run: Run, id: string, patch: Parameters<ToolContext['activityUpdate']>[1]): void {
    const e = run.tools.get(id);
    if (!e) return;
    Object.assign(e, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), { at: Date.now() });
    e.summary = clip(e.summary, 500);
    this.activity({ ...e });
    // Terminal rows are never patched again; drop them so screenshots (bounded per row) do not pile up in memory.
    if (e.status !== 'running') run.tools.delete(id);
  }

  /** Every grant ends (spec §10.1), logged like a revocation (spec §15). */
  private endGrants(s: SessionRecord, reason: string): void {
    if (!s.grants.length) return;
    diag('grant.revoke', { sessionId: s.sessionId, count: s.grants.length, reason });
    s.grants = [];
  }

  private revoke(s: SessionRecord, grantId: string, reason: string): void {
    const kept = s.grants.filter((g) => g.grantId !== grantId);
    if (kept.length === s.grants.length) return;
    s.grants = kept; // takes effect before the next dispatch (spec §10.1)
    diag('grant.revoke', { sessionId: s.sessionId, grantId, reason: clip(reason, 60) });
    this.changed(s);
  }

  /** Debounced page-tool rediscovery, so the registry and the sidebar follow the document (spec §4, §9.6.3, §14). */
  private rediscover(s: SessionRecord, run: Run): void {
    clearTimeout(run.rediscover);
    run.rediscover = setTimeout(() => void this.refreshPageTools(s, run).catch((e) => diag('webmcp.list_failed', { error: errName(e) })), REDISCOVER_MS);
  }

  private async refreshPageTools(s: SessionRecord, run: Run): Promise<PageToolRecord[]> {
    const t = run.target;
    if (!t?.attached || this.stale(s, run)) return s.pageTools.slice();
    const found = await detectWebMcp(t);
    const listing = found.available
      ? await listPageTools(t).catch((e) => {
          diag('webmcp.list_failed', { error: errName(e) });
          return { tools: [] as ListedPageTool[], toolSetHash: undefined };
        })
      : { tools: [] as ListedPageTool[], toolSetHash: undefined };
    if (this.stale(s, run) || t !== run.target) return listing.tools;
    const changed = found.available !== s.webmcp.available || listing.toolSetHash !== s.webmcp.toolSetHash;
    s.webmcp = { available: found.available, apiShape: found.apiShape, toolSetHash: listing.toolSetHash };
    s.pageTools = listing.tools;
    if (changed) this.changed(s);
    return listing.tools.slice();
  }

  /**
   * Datasets are keyed by session, run and label (spec §9.5.5); bounded by LIMITS.datasetRowsMax rows,
   * datasetBatchesMax batches (pages), and datasetsPerRun datasets.
   */
  private async appendRows(
    s: SessionRecord,
    run: Run,
    label: string,
    rows: Record<string, unknown>[],
    meta: { url: string; frameId: string; codeHash: string; truncated: boolean; dedupeKey?: string },
  ): Promise<{ datasetId: string; rowCount: number; added: number; duplicates: number; truncated: boolean }> {
    const now = Date.now();
    const known = run.datasets.get(label);
    let d = known ? await store.getDataset(known) : undefined;
    if (!d) {
      if (!known && run.datasets.size >= LIMITS.datasetsPerRun) {
        throw new Error(`This task already has ${LIMITS.datasetsPerRun} datasets; add rows to one of them instead.`);
      }
      d = {
        datasetId: crypto.randomUUID(),
        sessionId: s.sessionId,
        runId: run.runId,
        label: clip(label, 100),
        createdAt: now,
        updatedAt: now,
        sources: [],
        fields: [],
        rows: [],
        truncated: false,
        dedupeKey: meta.dedupeKey,
      };
      run.datasets.set(label, d.datasetId);
    }
    const before = d.rows.length;
    // Page limit (spec §9.5.5): the batch is not added, and the dataset is partial.
    const full = d.sources.length >= LIMITS.datasetBatchesMax;
    const merged = full ? { rows: d.rows, duplicates: 0 } : mergeRows(d.rows, rows, meta.dedupeKey ?? d.dedupeKey);
    const capped = merged.rows.length > LIMITS.datasetRowsMax;
    d.rows = capped ? merged.rows.slice(0, LIMITS.datasetRowsMax) : merged.rows;
    // Fields are a union in first-seen order: scan only the rows this batch added, not the whole dataset again.
    if (d.rows.length > before) {
      const known = new Set(d.fields);
      for (const f of inferFields(d.rows.slice(before))) {
        if (known.has(f)) continue;
        if (d.fields.length >= FIELDS_MAX) break;
        known.add(f);
        d.fields.push(f);
      }
    }
    d.truncated = d.truncated || meta.truncated || capped || full;
    d.dedupeKey ??= meta.dedupeKey;
    if (!full) d.sources.push({ url: clip(meta.url, 2_048), frameId: meta.frameId, at: now, codeHash: meta.codeHash, rows: rows.length });
    d.incomplete = true;
    d.updatedAt = now;
    await store.putDataset(d);
    run.turnDatasets.add(d.datasetId);
    this.markAll();
    return { datasetId: d.datasetId, rowCount: d.rows.length, added: d.rows.length - before, duplicates: merged.duplicates, truncated: d.truncated };
  }

  /** finish proposes completion; the host validates it and completes when the turn ends (spec §9). */
  private finish(s: SessionRecord, run: Run, r: { status: 'success' | 'partial' | 'failed'; summary: string; evidence: string }): ToolOutcome {
    if (this.stale(s, run)) return { status: 'cancelled', summary: 'The task is no longer running.' };
    // Ending the task would leave the message the user just sent without an answer.
    const held = this.unreadRefusal(run);
    if (held) return held;
    if (run.finished) return { status: 'rejected', summary: 'finish was already called.' };
    const summary = typeof r?.summary === 'string' ? r.summary.trim() : '';
    const evidence = typeof r?.evidence === 'string' ? r.evidence.trim() : '';
    if (!['success', 'partial', 'failed'].includes(r?.status) || !summary || !evidence) {
      return { status: 'invalid_input', summary: 'finish needs a status (success, partial, or failed), a summary, and the evidence you observed.' };
    }
    run.finished = { status: r.status, summary: clip(summary, 4_000), evidence: clip(evidence, 4_000) };
    diag('run.finish', { sessionId: s.sessionId, status: r.status });
    return { status: 'success', summary: 'Completion recorded. End your turn now; no further actions will run.' };
  }

  // -------------------------------------------------------------------------------------------------
  // Driver signals (lib/cdp/target.ts TargetSignal)

  private onSignal(s: SessionRecord, run: Run, target: TabTarget, sig: TargetSignal): void {
    if (run.dead || run.target !== target) return;
    if (sig.type === 'navigated') this.onNavigated(s, run, sig);
    else if (sig.type === 'dialog') this.onDialog(s, run, target, sig);
    else if (sig.type === 'popup') this.onPopup(s, run, sig.url);
    else if (sig.type === 'file_chooser') {
      // Spec §3.2, §3.5: uploads need the user; the driver kept the chooser from taking the foreground.
      void this.raise(s, run, {
        category: 'manual_step',
        reason: 'The page asked for a file to upload. File uploads need you, so the task paused.',
        proposal: 'On the task tab, choose the file yourself, then continue here. Or stop the task.',
        responses: ['completed', 'stop'],
      });
    }
    else this.onDetached(s, run, sig.reason);
  }

  /**
   * A child tab or popup of the task page pauses the run; it is never closed or controlled (spec §4, §9.4, A17). From
   * A's own Page.windowOpen, never tabs.onCreated: Chrome gives a child tab whichever tab was active as its opener, so a
   * tab the user opens while on A looks like A's child and a real popup from a background A does not (Phase 0 P8).
   */
  private onPopup(s: SessionRecord, run: Run, url: string): void {
    void this.raise(s, run, {
      category: 'popup',
      // Spec §3.2 residual: Chrome shows a page's new tab in front; the extension can neither prevent nor undo that.
      reason: 'The task page opened a new tab or window, and the browser may have brought it to the front. The agent does not control it.',
      proposal: 'Look at it yourself if needed, then continue.',
      evidence: url ? clip(url, 300) : undefined,
      responses: ['completed', 'stop'],
    });
  }

  private onNavigated(s: SessionRecord, run: Run, sig: Extract<TargetSignal, { type: 'navigated' }>): void {
    const main = run.target?.tabId === s.ownerTabId;
    if (main) s.tabUrl = clip(sig.url, 2_048);
    if (!sig.sameDocument) {
      if (main) s.documentEpoch = sig.epoch; // refs are cleared by the snapshot module on the epoch change
      // Grants end when the top-level origin changes (spec §10.1, A46).
      const origin = originOf(sig.url);
      const kept = grantsAfterOriginChange(s.grants, origin, run.origin);
      if (kept.length !== s.grants.length) diag('grant.origin_ended', { sessionId: s.sessionId, count: s.grants.length - kept.length });
      s.grants = kept;
      run.origin = origin;
      // Page tools belong to the old document; rediscover them on the new one (spec §4, §9.6.3).
      s.pageTools = [];
      s.webmcp = { ...s.webmcp, toolSetHash: undefined };
      this.rediscover(s, run);
    }
    diag('session.navigated', { sessionId: s.sessionId, sameDocument: sig.sameDocument, userInitiated: sig.userInitiated });
    this.changed(s);
    // A manual navigation pauses the run; the agent re-observes before going on (spec §4).
    if (sig.userInitiated && s.status === 'running' && !run.attention) void this.userNavigated(s, run);
  }

  private async userNavigated(s: SessionRecord, run: Run): Promise<void> {
    const a = await this.raise(s, run, {
      category: 'user_navigation',
      reason: 'You navigated the tab the agent was working in, so it paused.',
      proposal: 'Continue when the page is ready; the agent looks at it again before acting.',
      responses: ['completed', 'stop'],
    });
    if (a.response === 'completed') this.steerInternal(run, USER_NAV_NOTE);
  }

  private onDialog(s: SessionRecord, run: Run, target: TabTarget, sig: Extract<TargetSignal, { type: 'dialog' }>): void {
    diag('session.dialog', { sessionId: s.sessionId, dialogType: sig.dialogType, autoHandled: sig.autoHandled });
    if (sig.autoHandled) {
      // Alerts are acknowledged by the driver and recorded (spec §4).
      this.note(s, run.runId, { kind: 'status', text: `The page showed an alert, which was accepted: "${clip(sig.message, 300)}"` });
      return;
    }
    // confirm/prompt/leave-page (or an alert the driver could not accept) wait for the user (spec §4, A17).
    // The driver signals a dialog only once its previous one is gone, so any dialog card still pending is stale.
    this.dialogGone(s, run);
    const kind = sig.dialogType === 'alert' ? 'confirm' : sig.dialogType;
    void this.raise(
      s,
      run,
      {
        category: 'dialog',
        reason: DIALOG_REASON[kind],
        dialog: { dialogType: kind, message: sig.message, defaultPrompt: sig.defaultPrompt, url: clip(sig.url, 2_048) },
        responses: ['dialog_accept', 'dialog_dismiss', 'stop'],
      },
      async (response, text) => {
        if (target !== run.target || !target.attached || (response !== 'dialog_accept' && response !== 'dialog_dismiss')) return;
        const accept = response === 'dialog_accept';
        await target.handleDialog(accept, accept && kind === 'prompt' ? (text ?? sig.defaultPrompt ?? '') : undefined);
      },
    );
  }

  private onDetached(s: SessionRecord, run: Run, reason: string): void {
    diag('session.detached', { sessionId: s.sessionId, reason: clip(reason, 40) });
    // Cancelling Chrome's debugging infobar is Stop (spec §4, A49).
    if (reason === 'canceled_by_user') return void this.endRun(s, run, 'stop', { text: "Stopped: you cancelled the browser's debugging bar.", cause: 'cancelled' });
    // A helper tab went away (the user closed it, most likely): back to the main tab, and the run goes on (spec §3.7).
    const helper = run.target?.tabId;
    if (helper !== undefined && helper !== s.ownerTabId) {
      void this.tabState(helper).then((t) => t.exists || this.dropHelper(s, helper));
      this.leaveTab(s, run, helper, "A helper tab closed or stopped responding, so the agent went back to the task's tab.");
      return;
    }
    // Anything else: the tab closed (Stop, A06) or the connection was lost (interrupted, no more actions, A20).
    void this.tabState(s.ownerTabId).then((t) =>
      t.exists
        ? this.endRun(s, run, 'interrupt', { text: 'The agent lost its connection to the tab.', action: 'Resume to continue from a fresh look at the page.', cause: 'browser' })
        : this.endRun(s, run, 'stop', { text: 'Stopped: the task tab was closed.', cause: 'cancelled' }),
    );
  }

  // -------------------------------------------------------------------------------------------------
  // Sidebar lifecycle (spec §4.1; docs/implementation/session-state-lifecycle-grants.md "Controller flow")

  private dropPort(port: Browser.runtime.Port, tabId: number): void {
    const set = this.ports.get(tabId);
    set?.delete(port);
    if (set?.size === 0) this.ports.delete(tabId);
    this.recording.forget(port);
    // With no sidebar on the tab itself, a recording would run without its notice (section 4).
    if (!this.hasOwnView(tabId)) this.recording.drop(tabId, 'panel_closed');
  }

  /** A sidebar view on the task tab itself is connected (helper-tab views don't count, spec §3.7). */
  private hasOwnView(tabId: number): boolean {
    return [...(this.ports.get(tabId) ?? [])].some((p) => !this.helperViews.has(p));
  }

  private onPanelDisconnected(port: Browser.runtime.Port, tabId: number): void {
    this.dropPort(port, tabId);
    this.record({ kind: 'panel_disconnected', tabId, at: Date.now() });
    this.later(() => this.serial(tabId, () => this.classifyClose(tabId)));
  }

  /** `noView`: no panel view is connected, so the view is classified as gone now (onPanelClosed without a disconnect). */
  private async classifyClose(tabId: number, noView = false): Promise<void> {
    const s = this.current(tabId);
    if (!s || !isActive(s.status)) return;
    const run = this.runs.get(s.sessionId);
    const history = (): LifecycleInput[] => (noView ? [...this.history, { kind: 'panel_disconnected', tabId, at: Date.now() }] : this.history);
    let c = classifyDisconnect(tabId, history(), await this.tabState(tabId));
    diag('lifecycle.classified', { tabId, classification: c, final: c === 'hidden' || c === 'tab_closed' });
    if (c === 'explicit_close' || c === 'unclassified') {
      // Correlated signals (onActivated, onClosed, a reconnect) can trail the disconnect: suspend new side
      // effects without a status change, then classify again (spec §4.1).
      if (run) run.suspended++;
      try {
        await sleep(DISCONNECT_SKEW_MS);
        c = classifyDisconnect(tabId, history(), await this.tabState(tabId));
        diag('lifecycle.classified', { tabId, classification: c, final: true });
      } finally {
        if (run) {
          run.suspended--;
          this.wake(run);
        }
      }
    }
    if (c === 'explicit_close' || c === 'tab_closed') {
      s.desiredPanelOpen = false;
      this.changed(s);
    }
    const action = closeAction(c);
    if (action === 'stop') this.stop(s, c === 'tab_closed' ? 'Stopped: the task tab was closed.' : 'Stopped: you closed the sidebar.');
    else if (action === 'pause' && run && !run.attention && s.status === 'running') {
      // Decided fallback for an unclassifiable close (spec §4.1): pause, badge, Resume/Stop on reopen.
      void this.raise(s, run, {
        category: 'sidebar_closed',
        reason: 'The sidebar was closed, so the task paused.',
        proposal: 'Resume to continue, or Stop to end the task.',
        responses: ['resume', 'stop'],
      });
    }
  }

  private async tabState(tabId: number): Promise<{ exists: boolean; active: boolean; windowId?: number }> {
    const t = await browser.tabs.get(tabId).catch(() => null);
    return t ? { exists: true, active: !!t.active, windowId: t.windowId } : { exists: false, active: false };
  }

  private record(e: LifecycleInput): void {
    this.history.push(e);
    // ponytail: bounded by count; a very long-lived panel view can lose its own connect event (rules then see more history).
    if (this.history.length > HISTORY_MAX) this.history.splice(0, this.history.length - HISTORY_MAX);
    diag('lifecycle', { ...e });
  }

  /** Lifecycle processing runs one event at a time per tab (spec §4.1). */
  private serial(tabId: number, fn: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(tabId) ?? Promise.resolve()).then(fn).catch((e) => diag('lifecycle.error', { error: errName(e) }));
    this.chains.set(tabId, next);
    void next.then(() => {
      if (this.chains.get(tabId) === next) this.chains.delete(tabId);
    });
    return next;
  }

  // -------------------------------------------------------------------------------------------------
  // Sessions, persistence, UI updates

  /** The tab's latest session in this browser lifetime; an old lifetime's session is never rebound on its own (spec §8.1). */
  private current(tabId: number): SessionRecord | null {
    const at = (s: SessionRecord) => s.boundAt ?? s.createdAt;
    let best: SessionRecord | null = null;
    for (const s of this.sessions.values()) {
      if (s.ownerTabId === tabId && s.browserSessionId === this.bsid && (!best || at(s) >= at(best))) best = s;
    }
    return best;
  }

  private activeSession(): SessionRecord | null {
    for (const s of this.sessions.values()) if (isActive(s.status)) return s;
    return null;
  }

  private createSession(tabId: number, tab: Browser.tabs.Tab): SessionRecord {
    const now = Date.now();
    const s: SessionRecord = {
      sessionId: crypto.randomUUID(),
      browserSessionId: this.bsid,
      ownerTabId: tabId,
      ownerWindowId: tab.windowId,
      tabTitle: clip(tab.title ?? '', 300),
      tabUrl: clip(tab.url ?? '', 2_048),
      task: null,
      modelId: '',
      engineId: engine.id,
      engineVersion: engine.version,
      status: 'idle',
      currentRunId: null,
      generation: 0,
      desiredPanelOpen: this.ports.has(tabId),
      documentEpoch: 0,
      lastCheckpointId: null,
      webmcp: { available: false },
      pageTools: [],
      grants: [],
      pendingAttention: null,
      lastActionId: null,
      result: null,
      failure: null,
      usage: { modelRequests: 0, actions: 0, inputTokens: 0, outputTokens: 0 },
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(s.sessionId, s);
    return s;
  }

  /** Status changes only through state.ts; an illegal event is ignored (spec §8.2). */
  private move(s: SessionRecord, ev: SessionEvent, attention?: AttentionCategory | null): boolean {
    const next = transition(s.status, ev, attention);
    if (!next) {
      diag('session.illegal_transition', { sessionId: s.sessionId, from: s.status, ev });
      return false;
    }
    diag('session.transition', { sessionId: s.sessionId, from: s.status, ev, to: next });
    s.status = next;
    // Time spent waiting for the user does not count toward the turn's limit (spec §11.3).
    const run = this.runs.get(s.sessionId);
    if (run?.turn) {
      if (next === 'needs_attention') this.stopClock(run);
      else if (next === 'running') this.startClock(s, run);
    }
    return true;
  }

  private changed(s: SessionRecord): void {
    void this.save(s);
    this.badge();
    this.markAll();
  }

  private async save(s: SessionRecord): Promise<void> {
    if (this.sessions.get(s.sessionId) !== s) return; // cleared from history
    s.updatedAt = Date.now();
    await store.putSession(s).catch((e) => diag('store.session_failed', { error: errName(e) }));
  }

  /**
   * The action badge: '•' while a task is active, '!' while it waits for the user (spec §3.5, §10.1, §14). Global, not
   * per tab: a tab-specific badge shows only while that tab is selected, so the user working in B would never see that
   * the task on A needs them (A15). One task is active at a time (spec §2.1), so the global badge is its badge.
   */
  private badge(): void {
    const a = this.activeSession();
    const text = a?.status === 'needs_attention' ? '!' : a ? '•' : '';
    if (this.badgeText === text) return; // no rapid repeats (spec §14)
    this.badgeText = text;
    browser.action.setBadgeText({ text }).catch(() => {});
    if (text) browser.action.setBadgeBackgroundColor({ color: text === '!' ? '#d93025' : '#1a73e8' }).catch(() => {});
    // One notice per entry into '!', cleared when it leaves it: routine progress never notifies (spec §10, §14).
    if (text === '!' && a) {
      const tabId = a.ownerTabId;
      this.noticeTab = tabId;
      void showAttentionNotice(tabId, () => this.noticeTab === tabId).then((result) => diag('attention.notice', { result }));
    } else if (this.noticeTab !== null) {
      clearAttentionNotice(this.noticeTab);
      this.noticeTab = null;
    }
  }

  private note(s: SessionRecord, runId: string | null, body: ActivityBody): void {
    this.activity({ ...body, id: crypto.randomUUID(), sessionId: s.sessionId, runId, at: Date.now() } as ActivityEntry);
  }

  /** Activity is upserted by id and flushed in batches: no write or render per token (spec §7.4). */
  private activity(e: ActivityEntry): void {
    this.pendingActivity.set(e.id, e);
    this.activityTimer ??= setTimeout(() => void this.flushActivity(), LIMITS.activityFlushMs);
  }

  private async flushActivity(): Promise<void> {
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
    if (!this.pendingActivity.size) return;
    // A turn that ended while its history was cleared may still note its result: keep none of it (spec §13).
    const entries = [...this.pendingActivity.values()].filter((e) => this.sessions.has(e.sessionId));
    this.pendingActivity.clear();
    const byTab = new Map<number, ActivityEntry[]>();
    for (const e of entries) {
      const s = this.sessions.get(e.sessionId);
      if (!s || this.current(s.ownerTabId) !== s) continue;
      const list = byTab.get(s.ownerTabId);
      if (list) list.push(e);
      else byTab.set(s.ownerTabId, [e]);
    }
    for (const [tabId, list] of byTab) for (const p of this.ports.get(tabId) ?? []) this.post(p, { type: 'activity', entries: list });
    await store.appendActivity(entries).catch((e) => diag('store.activity_failed', { error: errName(e) }));
  }

  /** Coalesced state push to every open sidebar (otherRunning and credentials concern them all). */
  private markAll(): void {
    this.stateTimer ??= setTimeout(() => void this.flushState(), STATE_DEBOUNCE_MS);
  }

  private async flushState(): Promise<void> {
    this.stateTimer = undefined;
    const tabs = [...this.ports];
    if (!tabs.length) return;
    // One tab listing for every panel in this pass, and panels build in parallel.
    const openTabs = new Set((await browser.tabs.query({}).catch(() => [])).map((t) => t.id));
    await Promise.all(
      tabs.map(async ([tabId, set]) => {
        const state = await this.buildState(tabId, openTabs).catch((e) => {
          diag('panel.state_failed', { error: errName(e) });
          return null;
        });
        if (state) for (const p of set) this.post(p, { type: 'state', state });
      }),
    );
  }

  private async buildState(tabId: number, openTabs?: ReadonlySet<number | undefined>): Promise<PanelState> {
    await this.flushActivity();
    const s = this.current(tabId);
    const [credentialList, p, activity, datasets, unreachable] = await Promise.all([
      Promise.all(PROVIDER_IDS.map(async (id) => [id, await keyVault(id).info()] as const)),
      prefs.get(),
      s ? store.activity(s.sessionId, LIMITS.activityInState) : [],
      s ? store.datasetsFor(s.sessionId) : [],
      this.unreachable(openTabs),
    ]);
    const earlier = unreachable
      .filter((e) => e.task !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, EARLIER_SHOWN)
      .map((e) => ({ sessionId: e.sessionId, title: e.tabTitle, url: e.tabUrl, task: clip(e.task ?? '', 300), status: e.status, updatedAt: e.updatedAt }));
    const other = this.activeSession();
    const known = [...CURATED_MODELS, ...this.openRouter, ...this.goModels];
    const custom = s?.modelId && !known.some((m) => m.id === s.modelId) ? [this.model(s.modelId)] : [];
    // The sidebar only shows page tool names: ship no schemas (up to 8 KB each) on every state push.
    const panelSession = s && {
      ...s,
      pageTools: s.pageTools.map((t) => ({ ...t, description: '', inputSchema: undefined })),
    };
    return {
      tabId,
      session: panelSession, // never holds the key (spec §13.1)
      activity,
      datasets,
      earlier,
      credentials: Object.fromEntries(credentialList) as PanelState['credentials'],
      models: [...known, ...custom],
      lastModelId: p.lastModelId,
      otherRunning:
        other && other.ownerTabId !== tabId ? { sessionId: other.sessionId, generation: other.generation, tabId: other.ownerTabId, title: other.tabTitle } : null,
      infobarNoticeSeen: p.infobarNoticeSeen,
      environmentError: this.envError,
      recording: this.recording.isRecording(tabId),
    };
  }

  private post(port: Browser.runtime.Port, ev: PanelEvent): void {
    try {
      port.postMessage(ev);
    } catch {
      // Disconnected meanwhile; onDisconnect cleans up.
    }
  }

  private later(fn: () => unknown): void {
    void this.ready.then(fn).catch((e) => diag('controller.error', { error: errName(e) }));
  }
}
