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
import { buildInstructions } from '../agent/instructions';
import { CURATED_MODELS, isValidModelId, modelOption } from '../agent/models';
import { attachTabTarget } from '../cdp/driver';
import { inspectPage, RefRegistry } from '../cdp/snapshot';
import type { TabTarget, TargetSignal } from '../cdp/target';
import { vault } from '../credentials/vault';
import { inferFields, mergeRows, toCsv, toJson } from '../data/export';
import { fxEngine } from '../engine/fx';
import { createGatewayFetch } from '../engine/gateway-fetch';
import type { AgentEngine, EngineConversation, EngineEvent, EngineTurn, EngineTurnResult } from '../engine/types';
import { diag, diagSnapshot } from '../shared/diag';
import { LIMITS } from '../shared/limits';
import { PANEL_PORT_PREFIX, type PanelCommand, type PanelEvent, type PanelState } from '../shared/protocol';
import type {
  ActionRecord,
  ActivityEntry,
  AttentionCategory,
  AttentionRequest,
  AttentionResponseKind,
  DatasetRecord,
  Grant,
  ModelOption,
  PageToolRecord,
  SessionRecord,
  ToolOutcome,
} from '../shared/types';
import type { ToolActivity, ToolContext } from '../tools/context';
import { buildHostTools } from '../tools/index';
import { detectWebMcp, listPageTools, type ListedPageTool } from '../webmcp/bridge';
import { grantsAfterOriginChange } from './grants';
import { classifyDisconnect, closeAction, DISCONNECT_SKEW_MS, type LifecycleInput } from './lifecycle';
import { buildRecoverySummary } from './recovery';
import { acceptsMessage, canResume, isActive, transition, type SessionEvent } from './state';
import { getBrowserSessionId, prefs, store } from './store';

const engine: AgentEngine = fxEngine;

// ---------------------------------------------------------------------------------------------------
// Trust boundary: panel ports and commands (spec §13 "validate extension messages, sender, session, schema")

const ID_MAX = 128;
const TEXT_MAX = 20_000;
const SECRET_MAX = 8_192;
const PASSPHRASE_MAX = 1_024;
const RESPONSES = new Set<unknown>([
  'allow_once', 'allow_task', 'reject', 'provide_info', 'completed', 'dialog_accept', 'dialog_dismiss', 'resume', 'stop',
] satisfies AttentionResponseKind[]);

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isText = (v: unknown): v is string => isStr(v, TEXT_MAX) && v.trim() !== '';
const isInt = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;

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
    case 'start':
      return isInt(m.tabId) && isText(m.task) && isStr(m.modelId, ID_MAX)
        ? { id, type: 'start', tabId: m.tabId, task: m.task, modelId: m.modelId }
        : null;
    case 'message':
      return sessionId && isText(m.text) ? { id, type: 'message', sessionId, text: m.text } : null;
    case 'stop':
    case 'resume':
    case 'close':
      return sessionId ? { id, type: m.type, sessionId } : null;
    case 'new_session':
    case 'clear_history':
      return isInt(m.tabId) ? { id, type: m.type, tabId: m.tabId } : null;
    case 'respond': {
      const text = m.text == null ? undefined : typeof m.text === 'string' && m.text.length <= TEXT_MAX ? m.text : null;
      if (!sessionId || !isStr(m.requestId, ID_MAX) || !isInt(m.generation) || !RESPONSES.has(m.response) || text === null) return null;
      const response = m.response as AttentionResponseKind;
      return { id, type: 'respond', sessionId, requestId: m.requestId, generation: m.generation, response, ...(text !== undefined && { text }) };
    }
    case 'revoke_grant':
      return sessionId && isStr(m.grantId, ID_MAX) ? { id, type: 'revoke_grant', sessionId, grantId: m.grantId } : null;
    case 'credential_set': {
      if (!isStr(m.key, SECRET_MAX)) return null;
      if (m.remember == null) return { id, type: 'credential_set', key: m.key };
      const r = m.remember as Record<string, unknown> | null;
      return r !== null && typeof r === 'object' && isStr(r.passphrase, PASSPHRASE_MAX)
        ? { id, type: 'credential_set', key: m.key, remember: { passphrase: r.passphrase } }
        : null;
    }
    case 'credential_unlock':
      return isStr(m.passphrase, PASSPHRASE_MAX) ? { id, type: 'credential_unlock', passphrase: m.passphrase } : null;
    case 'credential_lock':
    case 'credential_forget':
    case 'list_models':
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
  budget: TurnBudget;
  dead: boolean;
  finished: { status: 'success' | 'partial' | 'failed'; summary: string; evidence: string } | null;
  attention: Pending | null;
  queue: Pending[];
  waiters: Set<() => void>;
  /** Lifecycle classification in progress: new side effects wait (spec §4.1). */
  suspended: number;
  text: TextEntry | null;
  tools: Map<string, ToolEntry>;
  journal: Map<string, ActionRecord>;
  datasets: Map<string, string>;
  datasetChain: Promise<unknown>;
  /** User messages no turn could take as steering: folded into the next turn start, else a follow-up when it settles. */
  queued: string[];
  /** Host steering notes, so they aren't shown as user messages. */
  internal: Set<string>;
  /** Checkpoint + detach after a settled turn; the next turn waits for it. */
  idle: Promise<void>;
}

const HISTORY_MAX = 500;
/** Recent activity scanned for the latest finish when building a recovery summary (spec §11.2). */
const RECOVERY_SCAN = 1_000;
const STATE_DEBOUNCE_MS = 50;
const ASSISTANT_TEXT_MAX = 100_000;
const STOP_GRACE_MS = 15_000;
const REPLAN_NOTE =
  'Host note: several tool calls in a row failed. Call inspect_page, rethink the approach, and use request_user_input if you are stuck.';
const USER_NAV_NOTE =
  'Host note: the user navigated the tab themselves and then chose to continue. Call inspect_page and reconcile the page with the task before acting.';
const RESUME_INPUT = 'Resume the task. Compare the page with the recovery summary before acting.';
const DIALOG_REASON = {
  confirm: 'The page is asking you to confirm something.',
  prompt: 'The page is asking you for text.',
  beforeunload: 'The page is asking whether to leave it.',
} as const;

class Failure extends Error {
  constructor(
    message: string,
    readonly action?: string,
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
function failureFor(e: unknown): { text: string; action?: string } {
  if (e instanceof Failure) return { text: e.message, action: e.action };
  const err = e as { name?: unknown; status?: unknown } | null;
  if (err?.name === 'GatewayHttpError' && typeof err.status === 'number') {
    const s = err.status;
    if (s === 401 || s === 403) return { text: 'The AI Gateway rejected your key.', action: 'Check or re-enter your Gateway key, then Resume.' };
    if (s === 402) return { text: 'Your AI Gateway account is out of credits.', action: 'Add credits, then Resume.' };
    if (s === 413) return { text: 'The conversation became too large for this model.', action: 'Start a new session with a narrower task.' };
    if (s === 429 || s >= 500) return { text: 'The AI Gateway is busy or unavailable.', action: 'Try again later with Resume.' };
    return { text: `The AI Gateway refused the request (HTTP ${s}).`, action: 'Check the model ID, or start a new session with another model.' };
  }
  return { text: 'The agent engine or the network failed.', action: 'Resume to try again.' };
}

export class SessionController {
  /** Resolves once persisted sessions are reconciled; every handler waits for it. Never rejects. */
  readonly ready: Promise<void>;
  private bsid = '';
  private envError: string | null = null;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly runs = new Map<string, Run>();
  private readonly ports = new Map<number, Set<Browser.runtime.Port>>();
  private readonly history: LifecycleInput[] = [];
  private readonly chains = new Map<number, Promise<void>>();
  private readonly pendingActivity = new Map<string, ActivityEntry>();
  private readonly badges = new Map<number, string>();
  private activityTimer: ReturnType<typeof setTimeout> | undefined;
  private stateTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.ready = this.init().catch((e) => {
      diag('controller.init_failed', { error: errName(e) });
      this.envError ??= 'The extension failed to start. Reload it from chrome://extensions.';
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
    this.record({ kind: 'panel_connected', tabId, at: Date.now() });
    let set = this.ports.get(tabId);
    if (!set) this.ports.set(tabId, (set = new Set()));
    set.add(port);
    port.onMessage.addListener((msg) => void this.onCommand(port, tabId, msg));
    port.onDisconnect.addListener(() => this.onPanelDisconnected(port, tabId));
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
    this.later(() => {
      this.badges.delete(tabId);
      for (const s of this.sessions.values()) {
        if (s.ownerTabId !== tabId || s.browserSessionId !== this.bsid) continue;
        // Closing the task tab stops its task, even in the background (spec §3.4, A06); other tabs: nothing (A07).
        if (isActive(s.status)) this.stop(s, windowClosing ? 'Stopped: the window was closed.' : 'Stopped: the task tab was closed.');
        else this.dropRun(s);
      }
    });
  }

  onTabActivated(tabId: number, windowId: number): void {
    this.record({ kind: 'tab_activated', tabId, windowId, at: Date.now() });
  }

  onTabReplaced(addedTabId: number, removedTabId: number): void {
    this.record({ kind: 'tab_replaced', addedTabId, removedTabId, at: Date.now() });
    this.later(() => {
      for (const s of this.sessions.values()) {
        if (s.ownerTabId !== removedTabId || s.browserSessionId !== this.bsid) continue;
        // Same page under a new tab id (prerender/instant): the session follows it, the debugger target is lost.
        // ponytail: the new tab has no tab-specific panel options until the user clicks the action again.
        s.ownerTabId = addedTabId;
        const run = this.runs.get(s.sessionId);
        if (run && isActive(s.status)) {
          this.endRun(s, run, 'interrupt', { text: 'Chrome replaced the tab, so the agent lost its connection.', action: 'Resume to continue.' });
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
      const s = this.current(tabId);
      if (!s) return;
      if (tab.title !== undefined) s.tabTitle = clip(tab.title, 300);
      if (change.url !== undefined) {
        s.tabUrl = clip(change.url, 2_048);
        this.badges.delete(tabId); // ponytail: re-assert the per-tab badge after navigation in case Chrome reset it
      }
      this.changed(s);
    });
  }

  /** A child tab or popup of the task tab pauses the run; it is never closed or controlled (spec §4, A17). */
  onTabCreated(tab: Browser.tabs.Tab): void {
    const opener = tab.openerTabId;
    if (opener === undefined) return;
    this.later(() => {
      const s = this.current(opener);
      const run = s && this.runs.get(s.sessionId);
      if (!s || !run) return;
      const url = tab.pendingUrl || tab.url;
      void this.raise(s, run, {
        category: 'popup',
        reason: 'The task page opened a new tab or window. The agent does not control it.',
        proposal: 'Look at it yourself if needed, then continue.',
        evidence: url ? clip(url, 300) : undefined,
        responses: ['completed', 'stop'],
      });
    });
  }

  onPanelClosed(info: { tabId?: number; windowId: number }): void {
    this.record({ kind: 'panel_closed_event', tabId: info.tabId, windowId: info.windowId, at: Date.now() });
  }

  // -------------------------------------------------------------------------------------------------
  // Startup reconciliation (spec §4 browser restart / worker loss, §6.5)

  private async init(): Promise<void> {
    try {
      await engine.checkSupport();
    } catch (e) {
      this.envError = errMessage(e);
    }
    diag('runtime', { engine: engine.id, version: engine.version, supported: this.envError === null, ua: navigator.userAgent.slice(0, 200) });
    this.bsid = await getBrowserSessionId();
    const ours = new Set<number>();
    for (const s of await store.allSessions()) {
      this.sessions.set(s.sessionId, s);
      if (s.browserSessionId === this.bsid) ours.add(s.ownerTabId);
      // Nothing from the lost worker survives, and nothing resumes on its own (spec §4, A19).
      if (!isActive(s.status) || !this.move(s, 'interrupt')) continue;
      s.generation++;
      s.pendingAttention = null;
      s.grants = [];
      if (s.status === 'interrupted') {
        s.failure = 'The extension restarted while the task was running.';
        this.note(s, s.currentRunId, { kind: 'error', text: s.failure, action: 'Resume to continue from a fresh look at the page.' });
      }
      await this.save(s);
      this.badge(s);
    }
    // A debugger session left by the lost worker blocks the next attach and keeps the infobar up. detach()
    // only ever ends our own client's session; another client's attachment just makes it fail.
    const targets = await browser.debugger.getTargets().catch(() => []);
    await Promise.all(
      targets
        .filter((t) => t.attached && t.tabId !== undefined && ours.has(t.tabId))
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
      const data = await this.execute(tabId, cmd);
      this.post(port, { type: 'reply', id: cmd.id, ok: true, data });
    } catch (e) {
      diag('panel.command_failed', { type: cmd.type, error: errName(e) });
      this.post(port, { type: 'reply', id: cmd.id, ok: false, error: errMessage(e) });
    }
  }

  private async execute(tabId: number, cmd: PanelCommand): Promise<unknown> {
    switch (cmd.type) {
      case 'start':
        this.sameTab(tabId, cmd.tabId);
        return this.start(tabId, cmd.task, cmd.modelId);
      case 'message':
        return this.message(this.own(tabId, cmd.sessionId), cmd.text);
      case 'stop': {
        // Also allowed for the task running on another tab: the sidebar offers that instead of a transfer (spec §3.1).
        const s = this.sessions.get(cmd.sessionId);
        if (!s || s.browserSessionId !== this.bsid || (s !== this.current(tabId) && !isActive(s.status))) throw new Error('Unknown session.');
        return this.stop(s, 'Stopped by you.');
      }
      case 'resume':
        return this.resume(this.own(tabId, cmd.sessionId));
      case 'close': {
        const s = this.own(tabId, cmd.sessionId);
        this.stop(s, 'Stopped: you closed the sidebar.');
        s.desiredPanelOpen = false;
        this.changed(s);
        browser.sidePanel.close({ tabId }).catch((e) => diag('panel.close_failed', { error: errName(e) }));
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
        await vault.setKey(cmd.key, cmd.remember);
        return this.markAll();
      case 'credential_unlock': {
        const r = await vault.unlock(cmd.passphrase);
        this.markAll();
        return r.ok ? { unlocked: true, retryAfterMs: 0 } : { unlocked: false, retryAfterMs: r.retryAfterMs };
      }
      case 'credential_lock':
        await vault.lock();
        return this.markAll();
      case 'credential_forget':
        await vault.forget();
        return this.markAll();
      case 'list_models':
        return this.listModels();
      case 'dataset_page': {
        const d = await this.dataset(tabId, cmd.datasetId);
        const rows = d.rows.slice(cmd.offset, cmd.offset + Math.min(cmd.limit, LIMITS.datasetPageMax));
        return { rows, offset: cmd.offset, total: d.rows.length, fields: d.fields, truncated: d.truncated };
      }
      case 'dataset_export': {
        // The text goes back to the sidebar, which saves it from the user's click (spec §9.5.5).
        const d = await this.dataset(tabId, cmd.datasetId);
        const name = d.label.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'dataset';
        return cmd.format === 'csv'
          ? { filename: `${name}.csv`, mimeType: 'text/csv', text: toCsv(d.rows, d.fields) }
          : { filename: `${name}.json`, mimeType: 'application/json', text: toJson(d.rows) };
      }
      case 'dataset_delete': {
        await this.dataset(tabId, cmd.datasetId);
        await store.deleteDataset(cmd.datasetId);
        for (const run of this.runs.values()) for (const [label, id] of run.datasets) if (id === cmd.datasetId) run.datasets.delete(label);
        return this.markAll();
      }
      case 'clear_history':
        this.sameTab(tabId, cmd.tabId);
        return this.clearHistory(tabId);
      case 'ack_infobar_notice':
        await prefs.set({ infobarNoticeSeen: true });
        return this.markAll();
      case 'diagnostics_export':
        // Entries are redacted at the source (spec §15): no keys, values or page text.
        return {
          json: JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              extensionVersion: browser.runtime.getManifest().version,
              userAgent: navigator.userAgent,
              engine: { id: engine.id, version: engine.version },
              environmentError: this.envError,
              diagnostics: diagSnapshot(),
            },
            null,
            2,
          ),
        };
    }
  }

  private sameTab(portTab: number, cmdTab: number): void {
    if (portTab !== cmdTab) throw new Error('This sidebar belongs to another tab.');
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
    if (!(await vault.getKey())) throw new Error('Set or unlock your AI Gateway key first.');
  }

  /** One running task across the extension (spec §2.1); callers check and claim without an await between. */
  private assertNoActiveTask(): void {
    if (this.activeSession()) throw new Error('A task is already running. Stop it before starting another.');
  }

  private async start(tabId: number, task: string, modelId: string): Promise<{ sessionId: string }> {
    await this.preflight(modelId);
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('This tab is no longer open.');
    let s = this.current(tabId);
    if (s && s.task !== null && acceptsMessage(s.status) === 'follow_up') {
      // The model is fixed per session in v1 (spec §7.2).
      if (s.modelId !== modelId) throw new Error('The model is fixed for this session. Start a new session to use another model.');
      await this.followUp(s, task, true);
      return { sessionId: s.sessionId };
    }
    this.assertNoActiveTask();
    if (!s || s.task !== null || s.status !== 'idle') s = this.createSession(tabId, tab);
    s.task = task;
    s.modelId = modelId;
    prefs.set({ lastModelId: modelId }).catch(() => {});
    const run = this.claim(s, 'start');
    this.note(s, run.runId, { kind: 'user', text: task });
    void this.setupRun(s, run, task);
    return { sessionId: s.sessionId };
  }

  private async followUp(s: SessionRecord, text: string, record: boolean): Promise<void> {
    if (s.task === null) throw new Error('Start a task first.');
    await this.preflight(s.modelId);
    const live = this.runs.get(s.sessionId);
    const recovery = live?.conversation && !live.dead ? '' : await this.recoverySummary(s);
    if (acceptsMessage(s.status) !== 'follow_up') throw new Error('This task is not waiting for a follow-up.');
    this.assertNoActiveTask();
    const run = this.runs.get(s.sessionId);
    if (run?.conversation && !run.dead) {
      // Same conversation, same run and fence: a new turn (spec §3.6).
      this.move(s, 'start');
      s.result = null;
      s.failure = null;
      if (record) this.note(s, run.runId, { kind: 'user', text });
      this.changed(s);
      void this.continueRun(s, run, text);
      return;
    }
    // The conversation is gone (completed, or the worker restarted): a fresh one with a summary (spec §11.2).
    const fresh = this.claim(s, 'start');
    if (record) this.note(s, fresh.runId, { kind: 'user', text });
    void this.setupRun(s, fresh, text, recovery || undefined);
  }

  private async message(s: SessionRecord, text: string): Promise<void> {
    const mode = acceptsMessage(s.status);
    if (mode === 'follow_up') return this.followUp(s, text, true);
    const run = this.runs.get(s.sessionId);
    if (mode === 'reject' || !run) {
      throw new Error(s.status === 'needs_attention' ? 'Answer the pending request first.' : 'This task is not running. Resume it or start a new task.');
    }
    // Steering (spec §3.6, A47): recorded when the engine applies it (steering_applied).
    if (run.turn?.steer && engine.capabilities.steer) {
      try {
        return await run.turn.steer(text);
      } catch {
        // The turn just settled. If it already went idle, its queue was drained: a follow-up now.
        if (acceptsMessage(s.status) === 'follow_up') return this.followUp(s, text, true);
      }
    }
    // No turn to steer yet (setup, reattach) or it is ending: the next turn start or the settle delivers it.
    run.queued.push(text);
    this.note(s, run.runId, { kind: 'user', text });
  }

  private async resume(s: SessionRecord): Promise<void> {
    if (s.status === 'needs_attention') {
      // The sidebar-closed pause only reopens the gate of the live turn (spec §4.1); other pauses need their answer.
      const run = this.runs.get(s.sessionId);
      if (!run || run.attention?.req.category !== 'sidebar_closed') throw new Error('Answer the pending request first.');
      return this.answer(s, run, 'resume');
    }
    if (!canResume(s.status)) throw new Error('This task cannot be resumed.');
    if (s.browserSessionId !== this.bsid) throw new Error('This task belongs to an earlier browser session.');
    await this.preflight(s.modelId);
    // spec §11.2: the original tab must still exist; never rebind to another tab.
    if (!(await browser.tabs.get(s.ownerTabId).catch(() => null))) throw new Error('The task tab is no longer open.');
    const recovery = await this.recoverySummary(s);
    if (!canResume(s.status)) throw new Error('This task cannot be resumed.');
    this.assertNoActiveTask();
    const run = this.claim(s, 'resume');
    this.note(s, run.runId, { kind: 'status', text: 'Resuming from a fresh look at the page.' });
    // Fresh conversation, new observation, recovery summary; nothing is replayed (spec §11.2).
    void this.setupRun(s, run, RESUME_INPUT, recovery);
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
      if (s.ownerTabId !== tabId || s.browserSessionId !== this.bsid || isActive(s.status)) continue;
      this.dropRun(s);
      this.sessions.delete(s.sessionId);
      for (const [id, e] of this.pendingActivity) if (e.sessionId === s.sessionId) this.pendingActivity.delete(id);
      await store.clearSessionData(s.sessionId);
    }
    // ponytail: sessions from earlier browser lifetimes are never shown again and stay until the profile is cleared.
    this.markAll();
  }

  private async dataset(tabId: number, datasetId: string): Promise<DatasetRecord> {
    const d = await store.getDataset(datasetId);
    const s = d && this.sessions.get(d.sessionId);
    if (!d || !s || s.ownerTabId !== tabId || s.browserSessionId !== this.bsid) throw new Error('Dataset not found.');
    return d;
  }

  private async listModels(): Promise<{ models: ModelOption[]; lastModelId: string | null }> {
    const key = await vault.getKey();
    let suggested: ModelOption[] = [];
    if (key) {
      try {
        const curated = new Set(CURATED_MODELS.map((m) => m.id));
        const ids = await engine.listModels(key, createGatewayFetch());
        // Suggestions only: custom IDs are labeled untested (spec §7.2).
        suggested = ids.filter((id) => isValidModelId(id) && !curated.has(id)).slice(0, 500).map(modelOption);
      } catch (e) {
        diag('models.list_failed', { error: errName(e) });
      }
    }
    return { models: [...CURATED_MODELS, ...suggested], lastModelId: (await prefs.get()).lastModelId };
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
    s.grants = []; // never carried into a new run (spec §10.1)
    const run: Run = {
      runId: s.currentRunId,
      generation: s.generation,
      abort: new AbortController(),
      target: null,
      refs: new RefRegistry(),
      origin: '',
      conversation: null,
      turn: null,
      budget: new TurnBudget(),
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
      queued: [],
      internal: new Set(),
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
  private async setupRun(s: SessionRecord, run: Run, input: string, recovery?: string): Promise<void> {
    try {
      const target = await this.attach(s, run);
      if (!target) return;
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
      const apiKey = await vault.getKey();
      if (this.stale(s, run)) return void (await this.release(run));
      if (!apiKey) throw new Failure('The AI Gateway key is locked or missing.', 'Unlock or set your key, then Resume.');
      s.webmcp = { available: found.available, apiShape: found.apiShape, toolSetHash };
      s.pageTools = listed;
      // First-class page tools are the start snapshot within the exposure limits (spec §9.6.3); the rest stay
      // reachable through the meta-tools.
      const startTools = listed.filter((t) => !t.oversized).slice(0, LIMITS.pageToolsFirstClass);
      const { tools, pageToolNames } = buildHostTools(this.context(s, run), startTools);
      run.conversation = await engine.createConversation({
        modelId: s.modelId,
        apiKey,
        instructions: buildInstructions({
          tabId: s.ownerTabId,
          url: target.url,
          title: s.tabTitle,
          task: s.task ?? input,
          image: modelOption(s.modelId).image,
          webmcpAvailable: found.available,
          pageToolNames,
          recoverySummary: recovery,
        }),
        tools,
        fetch: this.gatewayFetch(s, run),
        onDiagnostic: (d) => diag(d.kind, d.data),
      });
      if (this.stale(s, run)) return void (await this.release(run));
      this.changed(s);
      this.startTurn(s, run, `${input}\n\n<page_observation>\n${observation}\n</page_observation>`);
    } catch (e) {
      // Engine errors arrive key-redacted (lib/engine/fx.ts); browser errors carry no page content.
      diag('run.setup_failed', { error: errName(e), message: errMessage(e).slice(0, 200) });
      this.endRun(s, run, 'fail', failureFor(e));
    }
  }

  /** Follow-up turn on the live conversation: reattach (released while idle) and go. */
  private async continueRun(s: SessionRecord, run: Run, text: string): Promise<void> {
    try {
      await run.idle;
      if (this.stale(s, run)) return;
      if (!run.target?.attached && !(await this.attach(s, run))) return;
      this.startTurn(s, run, text);
    } catch (e) {
      this.endRun(s, run, 'fail', failureFor(e));
    }
  }

  private async attach(s: SessionRecord, run: Run): Promise<TabTarget | null> {
    let target: TabTarget | null = null;
    try {
      // The explicit owner tab, never the active one (spec §6.4).
      target = await attachTabTarget(s.ownerTabId, (sig) => {
        if (target) this.onSignal(s, run, target, sig);
      });
    } catch (e) {
      throw new Failure(`Could not control this tab: ${errMessage(e)}`, 'Make sure it shows a normal web page, then Resume.');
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
    // A new attachment restarts the driver's epochs: refs from the previous one must not resolve (spec §8.1).
    run.refs.clear();
    run.refs.epoch = -1;
    const origin = originOf(target.url);
    if (origin !== run.origin) s.grants = grantsAfterOriginChange(s.grants, origin, run.origin);
    run.origin = origin;
    s.documentEpoch = target.documentEpoch;
    s.tabUrl = clip(target.url, 2_048);
    return target;
  }

  private gatewayFetch(s: SessionRecord, run: Run): typeof fetch {
    return createGatewayFetch({
      onRequest: (info) => {
        diag('gateway.request', { ...info });
        if (run.dead) return;
        s.usage.modelRequests++;
        if (run.budget.request()) {
          this.endRun(s, run, 'fail', { text: `The task reached its limit of ${LIMITS.modelRequestsPerRun} model requests.`, action: 'Resume to continue, or narrow the task.' });
        }
      },
    });
  }

  private startTurn(s: SessionRecord, run: Run, input: string): void {
    run.budget = new TurnBudget();
    run.finished = null;
    run.tools.clear();
    // Messages sent while the run was set up or reattached had no turn to steer: they belong to this one (spec §3.6, A47).
    const queued = run.queued.splice(0);
    if (queued.length) input = `${input}\n\nThe user added while you were starting:\n${queued.join('\n\n')}`;
    let turn: EngineTurn;
    try {
      turn = run.conversation!.startTurn(input, run.abort.signal);
    } catch (e) {
      diag('engine.start_turn_failed', { error: errName(e) });
      return void this.endRun(s, run, 'fail', failureFor(e));
    }
    run.turn = turn;
    // ponytail: wall-clock limit per turn; a pause for the user only defers it, re-checked each minute.
    const deadline = () => {
      if (s.status === 'needs_attention') run.timer = setTimeout(deadline, 60_000);
      else this.endRun(s, run, 'fail', { text: 'The task reached its time limit.', action: 'Resume to continue, or narrow the task.' });
    };
    run.timer = setTimeout(deadline, LIMITS.runDurationMs);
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
    clearTimeout(run.timer);
    run.turn = null;
    run.text = null;
    s.usage.inputTokens += result?.usage?.inputTokens ?? 0;
    s.usage.outputTokens += result?.usage?.outputTokens ?? 0;
    const status = (error as { status?: unknown } | null)?.status;
    diag('engine.turn_end', { sessionId: s.sessionId, stopReason: result?.stopReason, error: failed ? errName(error) : undefined, status });
    if (run.dead) return this.finalize(s, run);
    if (failed) return void this.endRun(s, run, 'fail', failureFor(error));
    if (result?.stopReason === 'cancelled') {
      return void this.endRun(s, run, 'interrupt', { text: 'The agent turn was cancelled unexpectedly.', action: 'Resume to continue.' });
    }
    if (run.finished) await this.complete(s, run);
    else await this.settle(s, run);
    if (run.queued.length) {
      const text = run.queued.splice(0).join('\n\n');
      await this.followUp(s, text, false).catch((e) => this.note(s, run.runId, { kind: 'error', text: errMessage(e) }));
    }
  }

  private onEngineEvent(s: SessionRecord, run: Run, ev: EngineEvent): void {
    if (ev.type === 'text') {
      // One assistant entry per contiguous text segment, flushed in batches (spec §7.4).
      run.text ??= { id: crypto.randomUUID(), sessionId: s.sessionId, runId: run.runId, at: Date.now(), kind: 'assistant', text: '' };
      if (run.text.text.length < ASSISTANT_TEXT_MAX) run.text.text += ev.delta;
      this.activity({ ...run.text });
      return;
    }
    run.text = null;
    if (ev.type === 'steering_applied') {
      if (!run.internal.delete(ev.text)) this.note(s, run.runId, { kind: 'user', text: ev.text, steering: true });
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
      this.endRun(s, run, 'fail', { text: 'The agent kept failing, so the task stopped to avoid a loop.', action: 'Resume with more guidance, or start a narrower task.' });
    }
  }

  private steerInternal(run: Run, text: string): void {
    const turn = run.turn;
    // ponytail: without steering the note is dropped; the tools still re-observe after every pause.
    if (!turn?.steer || !engine.capabilities.steer) return;
    run.internal.add(text);
    turn.steer(text).catch(() => run.internal.delete(text));
  }

  /** The turn ended after a validated finish (spec §8.2 completed): release everything (spec §4). */
  private async complete(s: SessionRecord, run: Run): Promise<void> {
    const f = run.finished!;
    this.clearAttention(s, run); // the turn ended while paused: nothing awaits the answer any more (A04)
    if (!this.move(s, 'complete')) return this.finalize(s, run);
    run.dead = true;
    const prefix = f.status === 'success' ? '' : f.status === 'partial' ? 'Partly done: ' : 'Not completed: ';
    s.result = { text: prefix + f.summary, evidence: f.evidence };
    s.grants = []; // grants end with the task (spec §10.1)
    this.note(s, run.runId, { kind: 'result', text: s.result.text, evidence: f.evidence });
    this.changed(s);
    await this.checkpoint(s, run);
    await this.finalize(s, run);
  }

  /** The turn ended without a finish: idle, awaiting a follow-up on the same conversation. */
  private async settle(s: SessionRecord, run: Run): Promise<void> {
    this.clearAttention(s, run);
    if (!this.move(s, 'settle')) return this.finalize(s, run);
    this.changed(s);
    run.idle = this.checkpoint(s, run).then(async () => {
      if (run.target?.attached) {
        await run.target.detach();
        diag('cdp.detach', { sessionId: s.sessionId, idle: true });
      }
    });
    await run.idle;
  }

  /** Optional idle checkpoint (spec §7.6); restoring it is Phase 2. */
  private async checkpoint(s: SessionRecord, run: Run): Promise<void> {
    const c = run.conversation;
    if (!engine.capabilities.checkpoint || !c?.checkpoint) return;
    try {
      const bytes = await c.checkpoint();
      const id = crypto.randomUUID();
      await store.putCheckpoint({ id, sessionId: s.sessionId, engineId: engine.id, engineVersion: engine.version, bytes, createdAt: Date.now() });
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
  private endRun(s: SessionRecord, run: Run, kind: 'stop' | 'fail' | 'interrupt', why?: { text: string; action?: string }): boolean {
    if (run.dead || !this.move(s, kind)) return false;
    s.generation++;
    run.dead = true;
    run.abort.abort();
    clearTimeout(run.timer);
    this.clearAttention(s, run); // pending requests resolve 'cancelled' (spec §10)
    run.turn?.cancel();
    s.grants = [];
    if (why && kind === 'stop') this.note(s, run.runId, { kind: 'status', text: why.text });
    else if (why) {
      s.failure = why.text;
      this.note(s, run.runId, { kind: 'error', text: why.text, action: why.action });
    }
    // They were shown as sent; say so instead of dropping them silently.
    const lost = run.queued.splice(0).length;
    if (lost) this.note(s, run.runId, { kind: 'status', text: `${lost === 1 ? 'Your last message was' : `Your last ${lost} messages were`} not delivered: the run ended first.` });
    diag('run.end', { sessionId: s.sessionId, kind });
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
    if (run) this.endRun(s, run, 'stop', { text: note }); // a no-op when already stopping or not active (idempotent)
  }

  private async recoverySummary(s: SessionRecord): Promise<string> {
    await this.flushActivity();
    // Enough history to find the latest finish, which settles every action before it (lib/session/recovery.ts).
    // ponytail: a finish further back than RECOVERY_SCAN entries is not seen, so older open actions stay listed as unfinished.
    const [activity, actions] = await Promise.all([store.activity(s.sessionId, RECOVERY_SCAN), store.actions(s.sessionId)]);
    return buildRecoverySummary({ task: s.task, activity, actions });
  }

  // -------------------------------------------------------------------------------------------------
  // Attention (spec §10): one request shown at a time, the rest queued; answers fenced by request,
  // generation and run.

  private raise(s: SessionRecord, run: Run, body: AttentionBody, onRespond?: Pending['onRespond']): Promise<AttentionAnswer> {
    if (this.stale(s, run) || (s.status !== 'running' && s.status !== 'needs_attention')) return Promise.resolve({ response: 'cancelled' });
    if (body.category === 'popup') {
      // A popup is reported by tabs.onCreated and again by the action's own outcome: one card while it is pending.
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
    this.changed(s); // badge '!' on the task tab; never activates it (spec §3.5, A15)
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
    if (cmd.response === 'stop') return this.stop(s, 'Stopped by you.');
    await this.answer(s, run, cmd.response, cmd.text);
  }

  private async answer(s: SessionRecord, run: Run, response: AttentionResponseKind, text?: string): Promise<void> {
    const p = run.attention;
    if (!p) return;
    run.attention = null; // a duplicate answer now finds nothing
    s.pendingAttention = null;
    diag('attention.response', { sessionId: s.sessionId, category: p.req.category, response });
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
      imageResults: engine.capabilities.imageToolResults && modelOption(s.modelId).image,
      gate: (signal) => this.gate(s, run, signal),
      checkBudget: (tool, args) => this.checkBudget(s, run, tool, args),
      journalPrepare: (e) => this.journalPrepare(s, run, e),
      journalSettle: (id, patch) => this.journalSettle(run, id, patch),
      activityStart: (a) => this.toolActivity(s, run, a),
      activityUpdate: (id, patch) => {
        const e = run.tools.get(id);
        if (!e) return;
        Object.assign(e, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), { at: Date.now() });
        e.summary = clip(e.summary, 500);
        this.activity({ ...e });
      },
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
      finish: (r) => this.finish(s, run, r),
    };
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
      return null;
    }
    diag('budget.exceeded', { sessionId: s.sessionId, tool, fatal: over.fatal });
    if (over.fatal) this.endRun(s, run, 'fail', { text: over.reason, action: 'Resume to continue, or start a narrower task.' });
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
      target: { tabId: s.ownerTabId, frameId: e.frameId, documentEpoch: run.target?.documentEpoch ?? s.documentEpoch, url: clip(run.target?.url ?? s.tabUrl, 2_048) },
      precondition: e.precondition === undefined ? undefined : clip(e.precondition, 500),
      status: 'prepared',
      retry: e.retry,
      grantId: e.grantId,
      createdAt: now,
      updatedAt: now,
    };
    // Intent is durable before dispatch (spec §11.1); a failed write rejects, so the tool dispatches nothing.
    await store.putAction(rec);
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
    if (patch.status !== 'prepared' && patch.status !== 'dispatched') run.journal.delete(actionId);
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

  private revoke(s: SessionRecord, grantId: string, reason: string): void {
    const kept = s.grants.filter((g) => g.grantId !== grantId);
    if (kept.length === s.grants.length) return;
    s.grants = kept; // takes effect before the next dispatch (spec §10.1)
    diag('grant.revoke', { sessionId: s.sessionId, grantId, reason: clip(reason, 60) });
    this.changed(s);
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

  /** Datasets are keyed by session, run and label (spec §9.5.5); capped at LIMITS.datasetRowsMax. */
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
    const merged = mergeRows(d.rows, rows, meta.dedupeKey ?? d.dedupeKey);
    const capped = merged.rows.length > LIMITS.datasetRowsMax;
    d.rows = capped ? merged.rows.slice(0, LIMITS.datasetRowsMax) : merged.rows;
    d.fields = inferFields(d.rows);
    d.truncated = d.truncated || meta.truncated || capped;
    d.dedupeKey ??= meta.dedupeKey;
    d.sources.push({ url: clip(meta.url, 2_048), frameId: meta.frameId, at: now, codeHash: meta.codeHash, rows: rows.length });
    d.updatedAt = now;
    await store.putDataset(d);
    this.markAll();
    return { datasetId: d.datasetId, rowCount: d.rows.length, added: d.rows.length - before, duplicates: merged.duplicates, truncated: d.truncated };
  }

  /** finish proposes completion; the host validates it and completes when the turn ends (spec §9). */
  private finish(s: SessionRecord, run: Run, r: { status: 'success' | 'partial' | 'failed'; summary: string; evidence: string }): ToolOutcome {
    if (this.stale(s, run)) return { status: 'cancelled', summary: 'The task is no longer running.' };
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
    else this.onDetached(s, run, sig.reason);
  }

  private onNavigated(s: SessionRecord, run: Run, sig: Extract<TargetSignal, { type: 'navigated' }>): void {
    s.tabUrl = clip(sig.url, 2_048);
    if (!sig.sameDocument) {
      s.documentEpoch = sig.epoch; // refs are cleared by the snapshot module on the epoch change
      // Grants end when the top-level origin changes (spec §10.1, A46).
      const origin = originOf(sig.url);
      const kept = grantsAfterOriginChange(s.grants, origin, run.origin);
      if (kept.length !== s.grants.length) diag('grant.origin_ended', { sessionId: s.sessionId, count: s.grants.length - kept.length });
      s.grants = kept;
      run.origin = origin;
      // Page tools belong to the old document; the next refresh rediscovers them (spec §4, §9.6.3).
      s.pageTools = [];
    }
    diag('session.navigated', { sessionId: s.sessionId, sameDocument: sig.sameDocument, userInitiated: sig.userInitiated });
    this.changed(s);
    // A manual navigation pauses the run; the agent re-observes before going on (spec §4).
    if (sig.userInitiated && s.status === 'running' && !run.attention) void this.userNavigated(s, run);
  }

  private async userNavigated(s: SessionRecord, run: Run): Promise<void> {
    const a = await this.raise(s, run, {
      category: 'user_navigation',
      reason: 'You navigated the task tab while the agent was working, so it paused.',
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
    if (reason === 'canceled_by_user') return void this.endRun(s, run, 'stop', { text: "Stopped: you cancelled Chrome's debugging bar." });
    // Anything else: the tab closed (Stop, A06) or the connection was lost (interrupted, no more actions, A20).
    void browser.tabs.get(s.ownerTabId).then(
      () => this.endRun(s, run, 'interrupt', { text: 'The agent lost its connection to the tab.', action: 'Resume to continue from a fresh look at the page.' }),
      () => this.endRun(s, run, 'stop', { text: 'Stopped: the task tab was closed.' }),
    );
  }

  // -------------------------------------------------------------------------------------------------
  // Sidebar lifecycle (spec §4.1; docs/implementation/session-state-lifecycle-grants.md "Controller flow")

  private onPanelDisconnected(port: Browser.runtime.Port, tabId: number): void {
    const set = this.ports.get(tabId);
    set?.delete(port);
    if (set?.size === 0) this.ports.delete(tabId);
    this.record({ kind: 'panel_disconnected', tabId, at: Date.now() });
    this.later(() => this.serial(tabId, () => this.classifyClose(tabId)));
  }

  private async classifyClose(tabId: number): Promise<void> {
    const s = this.current(tabId);
    if (!s || !isActive(s.status)) return;
    const run = this.runs.get(s.sessionId);
    let c = classifyDisconnect(tabId, this.history, await this.tabState(tabId));
    diag('lifecycle.classified', { tabId, classification: c, final: c === 'hidden' || c === 'tab_closed' });
    if (c === 'explicit_close' || c === 'unclassified') {
      // Correlated signals (onActivated, onClosed, a reconnect) can trail the disconnect: suspend new side
      // effects without a status change, then classify again (spec §4.1).
      if (run) run.suspended++;
      try {
        await sleep(DISCONNECT_SKEW_MS);
        c = classifyDisconnect(tabId, this.history, await this.tabState(tabId));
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

  /** The tab's session in this browser lifetime; an old lifetime's session is never rebound (spec §8.1). */
  private current(tabId: number): SessionRecord | null {
    let best: SessionRecord | null = null;
    for (const s of this.sessions.values()) {
      if (s.ownerTabId === tabId && s.browserSessionId === this.bsid && (!best || s.createdAt >= best.createdAt)) best = s;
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
    return true;
  }

  private changed(s: SessionRecord): void {
    void this.save(s);
    this.badge(s);
    this.markAll();
  }

  private async save(s: SessionRecord): Promise<void> {
    if (this.sessions.get(s.sessionId) !== s) return; // cleared from history
    s.updatedAt = Date.now();
    await store.putSession(s).catch((e) => diag('store.session_failed', { error: errName(e) }));
  }

  /** Per-tab action badge: '•' while active, '!' while waiting for the user (spec §10.1, §14). */
  private badge(s: SessionRecord): void {
    if (s.browserSessionId !== this.bsid || this.current(s.ownerTabId) !== s) return;
    const text = s.status === 'needs_attention' ? '!' : isActive(s.status) ? '•' : '';
    const tabId = s.ownerTabId;
    if (this.badges.get(tabId) === text) return; // no rapid repeats (spec §14)
    this.badges.set(tabId, text);
    browser.action.setBadgeText({ tabId, text }).catch(() => {});
    if (text) browser.action.setBadgeBackgroundColor({ tabId, color: text === '!' ? '#d93025' : '#1a73e8' }).catch(() => {});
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
    const entries = [...this.pendingActivity.values()];
    this.pendingActivity.clear();
    const byTab = new Map<number, ActivityEntry[]>();
    for (const e of entries) {
      const s = this.sessions.get(e.sessionId);
      if (!s || this.current(s.ownerTabId) !== s) continue;
      byTab.set(s.ownerTabId, [...(byTab.get(s.ownerTabId) ?? []), e]);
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
    for (const [tabId, set] of [...this.ports]) {
      const state = await this.buildState(tabId).catch((e) => {
        diag('panel.state_failed', { error: errName(e) });
        return null;
      });
      if (state) for (const p of set) this.post(p, { type: 'state', state });
    }
  }

  private async buildState(tabId: number): Promise<PanelState> {
    await this.flushActivity();
    const s = this.current(tabId);
    const [credential, remembered, p, activity, datasets] = await Promise.all([
      vault.state(),
      vault.remembered(),
      prefs.get(),
      s ? store.activity(s.sessionId, LIMITS.activityInState) : [],
      s ? store.datasetsFor(s.sessionId) : [],
    ]);
    const other = this.activeSession();
    const custom = s?.modelId && !CURATED_MODELS.some((m) => m.id === s.modelId) ? [modelOption(s.modelId)] : [];
    return {
      tabId,
      session: s, // never holds the key (spec §13.1)
      activity,
      datasets,
      credential,
      remembered,
      models: [...CURATED_MODELS, ...custom],
      lastModelId: p.lastModelId,
      otherRunning: other && other.ownerTabId !== tabId ? { sessionId: other.sessionId, tabId: other.ownerTabId, title: other.tabTitle } : null,
      infobarNoticeSeen: p.infobarNoticeSeen,
      environmentError: this.envError,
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
