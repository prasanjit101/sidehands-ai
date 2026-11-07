// Tab-specific sidebar (spec §3, §6.1, §14). Renders the worker's PanelState and sends commands; it
// never owns the agent loop. The tab comes only from ?tabId= (main.tsx), never the active tab.

import { useEffect, useState, type KeyboardEvent } from 'react';
import { CURATED_MODELS, isOpencode, isValidModelId, PROVIDERS, providerOf } from '../../lib/agent/models';
import { acceptsMessage, canResume, isActive } from '../../lib/session/state';
import type { PanelState } from '../../lib/shared/protocol';
import { openSidebar } from '../../lib/shared/sidebar';
import type { ModelOption, ProviderId, SessionRecord, SessionStatus } from '../../lib/shared/types';
import { useCommand, usePanel, type PanelClient, type Send } from './client';
import { ActivityLog, AttentionCard, Result } from './Conversation';
import { KeySettings, KeySetup, LimitsNote, PrivacyNote, Unlock } from './Credentials';
import { ConfirmButton, Datasets, Debug, ErrorText, Grants, PageTools } from './Panels';

const STATUS: Record<SessionStatus, string> = {
  idle: 'Idle',
  running: 'Running',
  needs_attention: 'Needs attention',
  stopping: 'Stopping',
  stopped: 'Stopped',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
};

/** Live title/URL of the assigned tab (read-only; never activates it). */
function useTabInfo(tabId: number) {
  const [tab, setTab] = useState<{ title?: string; url?: string }>({});
  useEffect(() => {
    browser.tabs.get(tabId).then(
      (t) => setTab({ title: t.title, url: t.url }),
      () => {},
    );
    const onUpdated = (id: number, _info: unknown, t: { title?: string; url?: string }) => {
      if (id === tabId) setTab({ title: t.title, url: t.url });
    };
    browser.tabs.onUpdated.addListener(onUpdated);
    return () => browser.tabs.onUpdated.removeListener(onUpdated);
  }, [tabId]);
  return tab;
}

/**
 * The tab this sidebar is shown over when that is not its own tab, else null. Edge keeps one extension sidebar per
 * window: a toolbar click on another tab can show the sidebar already open in the window, which still controls its own
 * tab (Edge 155; docs/implementation/edge-support.md). Chrome shows a tab's sidebar only on that tab. A sidebar opened
 * as an ordinary page (tests) is never shown over another tab.
 */
function useShownOver(tabId: number) {
  const [over, setOver] = useState<{ id: number; title?: string; ownTabGone: boolean } | null>(null);
  useEffect(() => {
    let latest = 0; // a check that finishes after a newer one is stale
    const check = async () => {
      const mine = ++latest;
      let next: typeof over = null;
      if (document.visibilityState === 'visible' && !(await browser.tabs.getCurrent())) {
        // The panel shows in its tab's window; if that tab is gone (Edge keeps such a panel), the panel's own window.
        const own = await browser.tabs.get(tabId).catch(() => null);
        const windowId = own?.windowId ?? (await browser.windows.getCurrent()).id;
        const [active] = await browser.tabs.query({ active: true, windowId });
        if (active?.id !== undefined && active.id !== tabId) next = { id: active.id, title: active.title, ownTabGone: !own };
      }
      // Visibility again: the panel may have been hidden while the check awaited.
      if (mine === latest) setOver(document.visibilityState === 'visible' ? next : null);
    };
    const recheck = () => void check().catch(() => check().catch(() => {}));
    recheck();
    document.addEventListener('visibilitychange', recheck);
    browser.tabs.onActivated.addListener(recheck);
    return () => {
      latest = -1;
      document.removeEventListener('visibilitychange', recheck);
      browser.tabs.onActivated.removeListener(recheck);
    };
  }, [tabId]);
  return over;
}

export function App({ client, tabId }: { client: PanelClient; tabId: number }) {
  const over = useShownOver(tabId);
  return (
    <>
      {over && <ShownOver over={over} tabId={tabId} />}
      {/* Stays mounted (hidden, inert) under the notice, so a draft, a typed key or a card's state survives it. */}
      <div hidden={!!over} inert={!!over} style={over ? undefined : { display: 'contents' }}>
        <Sidebar client={client} tabId={tabId} />
      </div>
    </>
  );
}

/** Instead of the sidebar while it is shown over another tab: nothing that acts, since it would act on its own tab. */
function ShownOver({ over, tabId }: { over: { id: number; title?: string; ownTabGone: boolean }; tabId: number }) {
  const tab = useTabInfo(tabId);
  return (
    <div className="app">
      <TabIdentity title={tab.title} url={tab.url} tabId={tabId} />
      <section className="card notice" aria-labelledby="over-h">
        <h2 id="over-h">This sidebar belongs to another tab</h2>
        <p>
          {over.ownTabGone ? (
            'Its tab was closed. '
          ) : (
            <>
              It works on “<span className="text">{tab.title || `tab ${tabId}`}</span>”, not on “
              <span className="text">{over.title || 'the tab you are on'}</span>”.{' '}
            </>
          )}
          The browser shows one sidebar per window, so it kept this one open here.
        </p>
        <button type="button" className="primary" onClick={() => openSidebar(over.id)}>
          Open the sidebar for this tab
        </button>
      </section>
    </div>
  );
}

function Sidebar({ client, tabId }: { client: PanelClient; tabId: number }) {
  const { state, connected } = usePanel(client);
  const tab = useTabInfo(tabId);
  const send = client.send;
  const [choice, setChoice] = useState<string | null>(null);
  const [providerChoice, setProviderChoice] = useState<ProviderId | null>(null);

  if (!state) {
    return (
      <div className="app">
        <TabIdentity title={tab.title} url={tab.url} tabId={tabId} />
        <p className="muted" role="status">
          Connecting to the extension…
        </p>
      </div>
    );
  }

  const s = state.session;
  const models = state.models.length ? state.models : CURATED_MODELS;
  // The model is fixed once a session has a task (spec §2, §7.2), and so is its provider.
  const sessionModel = s?.task ? s.modelId : null;
  const preferred = choice ?? sessionModel ?? state.lastModelId ?? models[0]?.id ?? '';
  // A session's provider is its model's; otherwise the user's pick, else the preferred model's.
  const provider = sessionModel ? providerOf(sessionModel) : (providerChoice ?? providerOf(preferred));
  const ofProvider = models.filter((m) => m.provider === provider);
  // What is shown is what is sent: OpenRouter and OpenCode accept only an offered model (a remembered one may be gone);
  // the Gateway also takes a custom ID.
  const offered = provider === 'gateway' || ofProvider.some((m) => m.id === preferred);
  const modelId = providerOf(preferred) === provider && offered ? preferred : (ofProvider[0]?.id ?? '');
  const credential = state.credentials[provider];
  const keyReady = credential.state === 'set';
  const fresh = !s?.task;
  const hasResult = state.activity.some((e) => e.kind === 'result');

  return (
    <div className="app">
      <Header state={state} tab={tab} send={send} />
      {!connected && (
        <p className="banner" role="status">
          Reconnecting to the extension…
        </p>
      )}
      {state.environmentError && (
        <div className="banner error" role="alert">
          <p className="text">{state.environmentError}</p>
          <p className="muted">Technical details are under Debug.</p>
        </div>
      )}
      {state.otherRunning && state.otherRunning.tabId !== tabId && <OtherRunning other={state.otherRunning} send={send} />}

      {!(s && isActive(s.status)) && (
        <ProviderPicker
          value={provider}
          locked={sessionModel !== null}
          onChange={(p) => {
            setProviderChoice(p);
            setChoice(null);
          }}
        />
      )}
      {credential.state === 'not_set' && <KeySetup key={provider} provider={provider} send={send} />}
      {credential.state === 'locked' && <Unlock key={provider} provider={provider} credential={credential} send={send} />}

      {s && <PageTools session={s} />}
      {s && <Grants session={s} send={send} />}

      <ActivityLog entries={state.activity} datasets={state.datasets} />
      {s?.result && !hasResult && (
        <div className="entry kind-result">
          <Result text={s.result.text} evidence={s.result.evidence} />
        </div>
      )}
      {s?.pendingAttention && (
        <AttentionCard key={s.pendingAttention.requestId} req={s.pendingAttention} sessionId={s.sessionId} send={send} />
      )}
      {keyReady && fresh && !state.infobarNoticeSeen && <InfobarNotice send={send} />}

      {state.datasets.length > 0 && (
        <details className="section" open>
          <summary>Data ({state.datasets.length})</summary>
          <Datasets datasets={state.datasets} send={send} />
        </details>
      )}
      {state.earlier.length > 0 && (
        <details className="section">
          <summary>Earlier sessions ({state.earlier.length})</summary>
          <EarlierSessions state={state} send={send} />
        </details>
      )}
      <details className="section">
        <summary>Settings</summary>
        {(Object.keys(PROVIDERS) as ProviderId[])
          .filter((p) => state.credentials[p].state === 'set') // a locked key's Forget is on its Unlock card
          .map((p) => (
            <KeySettings key={p} provider={p} credential={state.credentials[p]} send={send} />
          ))}
        {Object.values(state.credentials).some((c) => c.remembered) && <LimitsNote />}
        <PrivacyNote />
        <ClearHistory state={state} send={send} />
      </details>
      <details className="section">
        <summary>Debug</summary>
        <Debug state={state} connected={connected} send={send} />
      </details>

      {/* Steering stays usable for the whole run (spec §3.6, A47), even if the key is locked meanwhile. */}
      {(keyReady || (s && isActive(s.status))) && (
        <footer className="composer">
          <ModelPicker models={ofProvider} provider={provider} value={modelId} onChange={setChoice} session={s} tabId={tabId} send={send} />
          <Composer state={state} send={send} modelId={modelId} />
        </footer>
      )}
    </div>
  );
}

function TabIdentity({ title, url, tabId }: { title?: string; url?: string; tabId: number }) {
  return (
    <div className="tab-identity">
      <div className="tab-title" title={title}>
        {title || `Tab ${tabId}`}
      </div>
      {url && (
        <div className="tab-url muted" title={url}>
          {url}
        </div>
      )}
    </div>
  );
}

function describe(s: SessionRecord | null, state: PanelState): string {
  if (!s) return 'Ready for a task on this tab.';
  switch (s.status) {
    case 'running': {
      const last = state.activity[state.activity.length - 1];
      if (last?.kind === 'tool') return last.summary;
      if (last?.kind === 'status') return last.text;
      return 'Working…';
    }
    case 'needs_attention':
      return s.pendingAttention?.reason ?? 'Waiting for you.';
    case 'stopping':
      return 'Stopping. Anything already sent to the page may have taken effect.';
    case 'stopped':
      return 'Stopped. Resume continues from a fresh look at the page.';
    case 'completed':
      return 'Task completed. Send a follow-up or start a new session.';
    case 'failed':
      return s.failure ?? 'The task couldn’t be completed. Resume to try again or start a new session.';
    case 'interrupted':
      return 'Interrupted. Resume continues from a fresh look at the page.';
    case 'idle':
      return s.task ? 'Ready for a follow-up.' : 'Ready for a task on this tab.';
  }
}

function Header({ state, tab, send }: { state: PanelState; tab: { title?: string; url?: string }; send: Send }) {
  const s = state.session;
  const status: SessionStatus = s?.status ?? 'idle';
  const { run, busy, error } = useCommand(send);
  const attention = s?.pendingAttention?.reason;
  // Resume starts a run, so it needs the one run slot (spec §3.1); the OtherRunning card explains.
  const slotTaken = !!state.otherRunning && state.otherRunning.tabId !== state.tabId;
  return (
    <header className="header">
      <TabIdentity title={tab.title || s?.tabTitle} url={tab.url || s?.tabUrl} tabId={state.tabId} />
      {/* The one live region: status changes and attention arrival, never streamed text (spec §14). */}
      <p className="status-line" aria-live="polite">
        <span className={`pill ${status}`}>{STATUS[status]}</span>
        {status === 'needs_attention' && attention && <span className="sr-only">: {attention}</span>}
      </p>
      <p className="activity-desc text">{describe(s, state)}</p>
      {s?.task && (
        <p className="task text">
          <span className="label">Task </span>
          {s.task}
        </p>
      )}
      {s && (
        <div className="actions">
          {isActive(status) && (
            <button
              type="button"
              className="danger"
              disabled={busy || status === 'stopping'}
              onClick={() => void run({ type: 'stop', sessionId: s.sessionId, generation: s.generation })}
            >
              Stop
            </button>
          )}
          {canResume(status, s.pendingAttention?.category) && (
            <button
              type="button"
              className="primary"
              disabled={busy || slotTaken}
              onClick={() => void run({ type: 'resume', sessionId: s.sessionId, generation: s.generation })}
            >
              Resume
            </button>
          )}
          {!isActive(status) && s.task && (
            <button type="button" disabled={busy} onClick={() => void run({ type: 'new_session', tabId: state.tabId })}>
              New session
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void run({ type: 'close', sessionId: s.sessionId, generation: s.generation })}>
            {isActive(status) ? 'Stop and close' : 'Close'}
          </button>
        </div>
      )}
      <ErrorText error={error} />
    </header>
  );
}

function OtherRunning({ other, send }: { other: NonNullable<PanelState['otherRunning']>; send: Send }) {
  const { run, busy, error } = useCommand(send);
  return (
    <section className="card notice" aria-labelledby="other-h">
      <h2 id="other-h">Another task is running</h2>
      <p>
        A task is running in “<span className="text">{other.title || `tab ${other.tabId}`}</span>”. Only one task runs at a
        time, and it won’t move to this tab. Stop it to start or resume a task here.
      </p>
      <button
        type="button"
        className="danger"
        disabled={busy}
        onClick={() => void run({ type: 'stop', sessionId: other.sessionId, generation: other.generation })}
      >
        Stop that task
      </button>
      <ErrorText error={error} />
    </section>
  );
}

function InfobarNotice({ send }: { send: Send }) {
  const { run, busy, error } = useCommand(send);
  return (
    <section className="card notice" aria-labelledby="infobar-h">
      <h2 id="infobar-h">Before your first task</h2>
      <p>
        When the agent starts, the browser shows a bar saying “Gentic Browser AI started debugging this browser”. That is how
        the agent works on this tab while you use other tabs.
      </p>
      <p>
        Clicking <strong>Cancel</strong> on that bar stops the task.
      </p>
      <p>
        The agent never brings the task tab to the front. A page it works on can still open a new tab or window itself,
        which the browser shows in front; the task then pauses until you continue it.
      </p>
      <button type="button" className="primary" disabled={busy} onClick={() => void run({ type: 'ack_infobar_notice' })}>
        Got it
      </button>
      <ErrorText error={error} />
    </section>
  );
}

function ClearHistory({ state, send }: { state: PanelState; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const active = !!state.session && isActive(state.session.status);
  return (
    <>
      <ConfirmButton
        label="Clear history"
        prompt="Delete this tab’s conversation and datasets?"
        confirmLabel="Clear"
        disabled={busy || active}
        onConfirm={() => void run({ type: 'clear_history', tabId: state.tabId })}
      />
      {active && <p className="muted">Stop the task to clear its history.</p>}
      {/* Spec §13: clear conversation history, checkpoints, and settings. A running task is kept. */}
      <ConfirmButton
        label="Clear all history and settings"
        prompt="Delete every conversation and dataset in this browser, and reset settings? A running task is kept."
        confirmLabel="Clear all"
        disabled={busy}
        onConfirm={() => void run({ type: 'clear_history', tabId: state.tabId, all: true })}
      />
      <ErrorText error={error} />
    </>
  );
}

/**
 * Sessions no open tab shows: from before a browser restart, of a closed tab, or replaced by New session (spec §4
 * "restore history"). Opening one here is the user's explicit choice of tab (spec §8.1); it does not resume.
 */
function EarlierSessions({ state, send }: { state: PanelState; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const active = !!state.session && isActive(state.session.status);
  return (
    <>
      <p className="muted">Open one in this tab to see its history and data, or to resume it from a fresh look at this tab.</p>
      <ul className="plain">
        {state.earlier.map((e) => (
          <li key={e.sessionId} className="earlier">
            <div className="text">{e.task}</div>
            <div className="muted text">
              {STATUS[e.status]} · {e.title || e.url || 'Tab'} · {new Date(e.updatedAt).toLocaleString()}
            </div>
            <div className="actions">
              <button
                type="button"
                disabled={busy || active}
                onClick={() => void run({ type: 'open_session', tabId: state.tabId, sessionId: e.sessionId })}
              >
                Open here
              </button>
              <ConfirmButton
                label="Delete"
                prompt="Delete this session and its data?"
                confirmLabel="Delete"
                disabled={busy}
                onConfirm={() => void run({ type: 'delete_session', sessionId: e.sessionId })}
              />
            </div>
          </li>
        ))}
      </ul>
      {active && <p className="muted">Stop the running task to open another session here.</p>}
      <ErrorText error={error} />
    </>
  );
}

const CUSTOM = '__custom__';

/** Where model requests go (spec §7.2). Each provider has its own key; a session keeps its model's (`locked`). */
function ProviderPicker({ value, locked, onChange }: { value: ProviderId; locked: boolean; onChange(p: ProviderId): void }) {
  return (
    <div className="model provider">
      <label htmlFor="provider">Model provider</label>
      <select id="provider" disabled={locked} value={value} onChange={(e) => onChange(e.target.value as ProviderId)}>
        {(Object.keys(PROVIDERS) as ProviderId[]).map((p) => (
          <option key={p} value={p}>
            {PROVIDERS[p].label}
          </option>
        ))}
      </select>
      {locked && <p className="muted">This session uses {PROVIDERS[value].label}. Start a new session to use another provider.</p>}
      {!locked && value !== 'gateway' && <p className="muted">Only models that accept images and text and support tools are offered.</p>}
    </div>
  );
}

function ModelPicker(props: {
  /** This provider's models. */
  models: ModelOption[];
  provider: ProviderId;
  value: string;
  onChange(id: string): void;
  session: SessionRecord | null;
  tabId: number;
  send: Send;
}) {
  const { models, value, onChange, session, provider } = props;
  const [customMode, setCustomMode] = useState(false);
  const { run, busy, error } = useCommand(props.send);
  const list = useCommand(props.send);
  // OpenRouter's and OpenCode's lists are fetched on demand (by the worker, from that provider).
  const needList = (provider === 'openrouter' || isOpencode(provider)) && models.length === 0;
  useEffect(() => {
    if (needList) void list.run({ type: 'list_models', provider });
  }, [needList, provider]);
  // Only the Gateway takes custom IDs; the others offer only the supported (multimodal, tool-capable) models.
  // An empty or non-curated Gateway value is custom, so the select never shows a curated model it isn't using
  // (customMode survives typing a curated ID; it is lost on remount, value isn't).
  const custom = provider === 'gateway' && (customMode || !models.some((m) => m.id === value));
  const locked = session?.task ? session.modelId : null;
  if (needList) {
    return (
      <div className="model">
        <p className="muted" role="status">
          {list.busy ? `Loading ${PROVIDERS[provider].label} models…` : `${PROVIDERS[provider].label}’s model list isn’t available.`}
        </p>
        {!list.busy && (
          <button type="button" onClick={() => void list.run({ type: 'list_models', provider })}>
            Try again
          </button>
        )}
        <ErrorText error={list.error} />
      </div>
    );
  }
  return (
    <div className="model">
      <label htmlFor="model">Model</label>
      <select
        id="model"
        value={custom ? CUSTOM : value}
        onChange={(e) => {
          const v = e.target.value;
          setCustomMode(v === CUSTOM);
          onChange(v === CUSTOM ? '' : v);
        }}
      >
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
            {m.tested ? '' : ' (untested)'}
          </option>
        ))}
        {provider === 'gateway' && <option value={CUSTOM}>Custom model ID (untested)…</option>}
      </select>
      {custom && (
        <>
          <label htmlFor="custom-model">
            Custom model ID <span className="tag warn-text">untested</span>
          </label>
          <input
            id="custom-model"
            placeholder="provider/model"
            spellCheck={false}
            value={value}
            aria-invalid={value !== '' && !isValidModelId(value)}
            onChange={(e) => onChange(e.target.value.trim())}
          />
        </>
      )}
      {locked !== null && value !== locked && (
        <div className="notice-inline">
          <p>
            This session uses <span className="mono">{locked}</span>. The model is fixed for a session; start a new one to
            use another model.
          </p>
          <button
            type="button"
            disabled={busy || isActive(session!.status) || !isValidModelId(value)}
            onClick={() => void run({ type: 'new_session', tabId: props.tabId })}
          >
            New session
          </button>
          {isActive(session!.status) && <p className="muted">Stop the running task first.</p>}
          <ErrorText error={error} />
        </div>
      )}
    </div>
  );
}

const REJECT_HINT: Partial<Record<SessionStatus, string>> = {
  needs_attention: 'Answer the request above to continue.',
  stopping: 'Stopping…',
  stopped: 'Resume or start a new session to continue.',
  failed: 'Resume or start a new session to continue.',
  interrupted: 'Resume or start a new session to continue.',
};

function Composer({ state, send, modelId }: { state: PanelState; send: Send; modelId: string }) {
  const [text, setText] = useState('');
  const { run, busy, error } = useCommand(send);
  const s = state.session;
  const fresh = !s?.task;
  const mode = !s?.task ? 'start' : acceptsMessage(s.status);

  const blocked =
    mode === 'reject'
      ? (REJECT_HINT[s!.status] ?? 'Messages can’t be sent right now.')
      : mode !== 'steer' && state.otherRunning && state.otherRunning.tabId !== state.tabId
        ? 'Another task is running. Stop it to start one here.'
        : fresh && !state.infobarNoticeSeen
          ? 'Read the note about the browser’s debugging bar first.'
          : fresh && !isValidModelId(modelId)
            ? 'Choose a model or enter a valid model ID (provider/model).'
            : state.environmentError
              ? 'The agent can’t run in this browser right now.'
              : null;

  const submit = async () => {
    const t = text.trim();
    if (!t || blocked || busy) return;
    setText('');
    const r = await run(
      fresh || !s
        ? { type: 'start', tabId: state.tabId, task: t, modelId }
        : { type: 'message', sessionId: s.sessionId, generation: s.generation, text: t },
    );
    // Keep the user's words only when the worker certainly didn't act on them. After a lost reply the
    // snapshot shows what happened; restoring would make Enter replay the task as steering (A03).
    if (!r.ok && !r.uncertain) setText((cur) => cur || t);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const label = mode === 'steer' ? 'Steer' : fresh ? 'Start' : 'Send';
  const placeholder =
    mode === 'steer' ? 'Steer the running task…' : fresh ? 'Describe a task for this tab…' : 'Send a follow-up…';

  return (
    <form
      className="compose"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="msg" className="sr-only">
        {mode === 'steer' ? 'Steering message' : fresh ? 'Task' : 'Follow-up message'}
      </label>
      <div className="compose-row">
        <textarea
          id="msg"
          rows={2}
          value={text}
          placeholder={placeholder}
          aria-describedby="msg-hint"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="primary" disabled={busy || !!blocked || !text.trim()}>
          {label}
        </button>
      </div>
      <p id="msg-hint" className="muted">
        {blocked ??
          (mode === 'steer'
            ? 'Messages now steer the running task.'
            : 'Enter to send, Shift+Enter for a new line.')}
      </p>
      <ErrorText error={error} />
    </form>
  );
}
