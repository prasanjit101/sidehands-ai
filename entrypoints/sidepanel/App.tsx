// Tab-specific sidebar (spec §3, §6.1, §14). Renders the worker's PanelState and sends commands; it
// never owns the agent loop. The tab comes only from ?tabId= (main.tsx), never the active tab.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { CURATED_MODELS, isValidModelId, modelOption, PROVIDERS, providerOf } from '../../lib/agent/models';
import { acceptsMessage, canResume, isActive } from '../../lib/session/state';
import { LIMITS } from '../../lib/shared/limits';
import type { PanelState } from '../../lib/shared/protocol';
import { openSidebar } from '../../lib/shared/sidebar';
import type { Attachment, ModelOption, ProviderId, SessionRecord, SessionStatus } from '../../lib/shared/types';
import { useCommand, usePanel, type PanelClient, type Send } from './client';
import { completeCommand, filterCommands, parseSlash } from './commands';
import { ActivityLog, AttentionCard, Result } from './Conversation';
import { ATTACHMENT_ACCEPT, readAttachments, withThumbs } from './files';
import { KeySettings, KeySetup, LimitsNote, PrivacyNote, Unlock } from './Credentials';
import { useRecording, type Line } from './use-recording';
import { ConfirmButton, Datasets, Debug, ErrorText, Grants, HelperTabs, NotifySetting, PageTools, setDarkTheme, ThemeSetting } from './Panels';
import { FileCards, Icon, IconButton } from './ui';

/**
 * The panel's views. The conversation is the workspace for the task this sidebar is bound to; its output is
 * a look at what that task collected, and settings are the extension's own, not the task's. Nothing else is a
 * place: other tasks are reached through the session menu, because switching session is not a destination.
 */
type View = 'chat' | 'output' | 'settings';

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

/** Live title of the assigned tab (read-only; never activates it). */
function useTabInfo(tabId: number) {
  const [title, setTitle] = useState<string | undefined>(undefined);
  useEffect(() => {
    browser.tabs.get(tabId).then(
      (t) => setTitle(t.title),
      () => {},
    );
    const onUpdated = (id: number, _info: unknown, t: { title?: string }) => {
      if (id === tabId) setTitle(t.title);
    };
    browser.tabs.onUpdated.addListener(onUpdated);
    return () => browser.tabs.onUpdated.removeListener(onUpdated);
  }, [tabId]);
  return { title };
}

/**
 * The tab this sidebar is shown over when that is not its own tab, else null. Edge keeps one extension sidebar per
 * window: a toolbar click on another tab can show the sidebar already open in the window, which still controls its own
 * tab (Edge 155; docs/implementation/edge-support.md). Chrome shows a tab's sidebar only on that tab. A sidebar opened
 * as an ordinary page (tests) is never shown over another tab. The task's helper tabs (`helpers`) count as its own: on
 * them the sidebar shows the task, so the user can watch the agent work there (spec §3.7). `shownOn`: the helper tab it
 * was opened on (`&on=`), whose window it is in.
 */
function useShownOver(tabId: number, helpers: number[], shownOn: number | null) {
  const key = helpers.join(',');
  const [over, setOver] = useState<{ id: number; title?: string; ownTabGone: boolean } | null>(null);
  useEffect(() => {
    let latest = 0; // a check that finishes after a newer one is stale
    const check = async () => {
      const mine = ++latest;
      let next: typeof over = null;
      if (document.visibilityState === 'visible' && !(await browser.tabs.getCurrent())) {
        // The panel shows in the window of the tab it was opened on; if that tab is gone (Edge keeps such a panel), the
        // panel's own window.
        const own = await browser.tabs.get(tabId).catch(() => null);
        const on = shownOn === null ? own : await browser.tabs.get(shownOn).catch(() => null);
        const windowId = on?.windowId ?? (await browser.windows.getCurrent()).id;
        const [active] = await browser.tabs.query({ active: true, windowId });
        if (active?.id !== undefined && active.id !== tabId && !key.split(',').includes(String(active.id))) {
          next = { id: active.id, title: active.title, ownTabGone: !own };
        }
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
  }, [tabId, key, shownOn]);
  return over;
}

export function App({ client, tabId, shownOn = null }: { client: PanelClient; tabId: number; shownOn?: number | null }) {
  const { state } = usePanel(client);
  // Until the first snapshot, the helper tab it was opened on counts as the task's, so the notice doesn't flash there.
  const helpers = state ? (state.session?.helperTabs?.map((x) => x.tabId) ?? []) : shownOn ? [shownOn] : [];
  const over = useShownOver(tabId, helpers, shownOn);
  return (
    <>
      {over && <ShownOver over={over} tabId={tabId} />}
      {/* Stays mounted (hidden, inert) under the notice, so a draft, a typed key or a card's state survives it. */}
      <div hidden={!!over} inert={!!over} style={over ? undefined : { display: 'contents' }}>
        <Sidebar client={client} tabId={tabId} offscreen={!!over} helperView={shownOn !== null} />
      </div>
    </>
  );
}

/** Instead of the sidebar while it is shown over another tab: nothing that acts, since it would act on its own tab. */
function ShownOver({ over, tabId }: { over: { id: number; title?: string; ownTabGone: boolean }; tabId: number }) {
  const tab = useTabInfo(tabId);
  return (
    <div className="app">
      <TabIdentity title={tab.title} tabId={tabId} />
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

function Sidebar({ client, tabId, offscreen, helperView }: { client: PanelClient; tabId: number; offscreen: boolean; helperView: boolean }) {
  const { state, connected } = usePanel(client);
  const tab = useTabInfo(tabId);
  const send = client.send;
  const [choice, setChoice] = useState<string | null>(null);
  // Hooks must all run on every render: the first one has no state yet, so nothing may come after the early return.
  const [view, setView] = useState<View>('chat');
  // A request that needs an answer is answered in the conversation: show it even if the user was elsewhere.
  const attentionId = state?.session?.pendingAttention?.requestId ?? null;
  useEffect(() => {
    if (attentionId) setView('chat');
  }, [attentionId]);

  if (!state) {
    return (
      <div className="app">
        <TabIdentity title={tab.title} tabId={tabId} />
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
  // A session's provider is its model's, otherwise the preferred model's (spec §7.2).
  const provider = providerOf(sessionModel ?? preferred);
  const ofProvider = models.filter((m) => m.provider === provider);
  // A remembered pick is a choice, not a catalog entry: until this provider's list arrives it stands, and the list refines
  // its label and capabilities as soon as it does (spec §7.2). A list that has arrived still rules, so a remembered model
  // that is gone falls back to the first offered one.
  const pending = preferred !== '' && preferred === state.lastModelId && ofProvider.length === 0;
  // What is shown is what is sent: OpenRouter and OpenCode Go accept only an offered model (a remembered one may be gone);
  // the Gateway also takes a custom ID.
  const offered = provider === 'gateway' || pending || ofProvider.some((m) => m.id === preferred);
  const modelId = providerOf(preferred) === provider && offered ? preferred : (ofProvider[0]?.id ?? '');
  const credential = state.credentials[provider];
  const keyReady = credential.state === 'set';
  // Every provider whose key is set here; a remembered key is listed too, with how to unlock it.
  const keyProviders = (Object.keys(PROVIDERS) as ProviderId[]).filter((p) => state.credentials[p].state === 'set');
  const lockedProviders = (Object.keys(PROVIDERS) as ProviderId[]).filter((p) => state.credentials[p].state === 'locked');
  const fresh = !s?.task;
  const hasResult = state.activity.some((e) => e.kind === 'result');
  // The conversation is where the work happens, so it is what the panel opens on (spec §6.1, §14).
  const providerLocked = !!(s && isActive(s.status));
  const resumable = !!s && canResume(s.status, null);
  // Whether there is something a message could do: without the provider's key, only steer or resume.
  const usable = keyReady || (!!s && isActive(s.status)) || resumable;

  return (
    <div className="app">
      <Header state={state} tab={tab} send={send} view={view} onView={setView} />
      {/* The only scrolling region: header and composer stay put while this scrolls. */}
      <main className="body">
      <div className="panel" id="panel-chat" hidden={view !== 'chat'}>
      {!connected && (
        <p className="banner" role="status">
          Reconnecting to the extension…
        </p>
      )}
      {state.environmentError && (
        <div className="banner error" role="alert">
          <p className="text">{state.environmentError}</p>
          <p className="muted">Technical details are under Settings › Debug.</p>
        </div>
      )}
      {state.otherRunning && state.otherRunning.tabId !== tabId && <OtherRunning other={state.otherRunning} send={send} />}

      {/* Until this provider has a key, choosing one is part of starting: the picker stays in the chat flow; afterwards it
          moves to the composer, so the conversation is all that is left here. */}
      {!keyReady && !providerLocked && (
        <ModelPicker models={models} provider={provider} value={modelId} onChange={setChoice} session={s} tabId={tabId} send={send} idPrefix="setup-" />
      )}
      {credential.state === 'not_set' && <KeySetup key={provider} provider={provider} send={send} />}
      {credential.state === 'locked' && <Unlock key={provider} provider={provider} credential={credential} send={send} />}

      {s && <PageTools session={s} />}
      {s && <Grants session={s} send={send} />}
      {s && <HelperTabs session={s} />}

      {keyReady && fresh && !state.activity.length && !state.environmentError && <EmptyState />}

      <ActivityLog entries={state.activity} datasets={state.datasets} paused={!!s?.pendingAttention} />
      {s?.result && !hasResult && (
        <div className="entry kind-result">
          <Result text={s.result.text} evidence={s.result.evidence} />
        </div>
      )}
      {/* Last, where the conversation has got to and right above the composer: the card is the next thing to answer,
          not something to scroll back for. It brings itself into view when it arrives (Conversation.tsx). */}
      {s?.pendingAttention && (
        <AttentionCard key={s.pendingAttention.requestId} req={s.pendingAttention} sessionId={s.sessionId} send={send} />
      )}
      {keyReady && fresh && !state.infobarNoticeSeen && <InfobarNotice send={send} />}
      </div>

      <div className="panel" id="panel-output" hidden={view !== 'output'}>
        <ViewBar title="Collected data" onBack={() => setView('chat')} />
        {state.datasets.length > 0 ? (
          <section className="card">
            <Datasets datasets={state.datasets} send={send} />
          </section>
        ) : (
          <p className="muted">Ask the agent to extract something and it is kept here to preview or export.</p>
        )}
      </div>

      <div className="panel" id="panel-settings" hidden={view !== 'settings'}>
        <ViewBar title="Settings" onBack={() => setView('chat')} />
        <div className="label">Model provider keys</div>
        {keyProviders.length > 0 ? (
          keyProviders.map((p) => <KeySettings key={p} provider={p} credential={state.credentials[p]} send={send} />)
        ) : (
          <section className="card">
            <p className="muted">No key yet. Choose a provider in the conversation and add its key there.</p>
          </section>
        )}
        {/* A locked key is unlocked on its own card in the conversation, where the task that needs it starts. */}
        {lockedProviders.length > 0 && (
          <section className="card">
            <h2>Locked</h2>
            <p className="muted">
              {lockedProviders.map((p) => PROVIDERS[p].short).join(', ')}: the key is saved on this device but not unlocked.
              Pick this provider in the conversation to unlock it with your passkey.
            </p>
          </section>
        )}
        <div className="label">Appearance</div>
        <section className="card">
          <ThemeSetting />
        </section>
        <div className="label">Notifications</div>
        <section className="card">
          <NotifySetting />
        </section>
        <div className="label">Privacy</div>
        <section className="card">
          <PrivacyNote />
          {Object.values(state.credentials).some((c) => c.remembered) && <LimitsNote />}
        </section>
        {/* Deleting data is a setting, not a place in a list of tasks (spec §13). */}
        <div className="label">Delete</div>
        <section className="card">
          <ClearHistory state={state} send={send} />
        </section>
        <details className="section">
          <summary>Debug</summary>
          <Debug state={state} connected={connected} send={send} />
        </details>
        {/* AGPL-3.0 §13: the running program offers its source, and the store listing points at the same repo. */}
        <div className="label">About</div>
        <section className="card">
          <p className="muted">
            Sidehands AI{extVersion() ? ` ${extVersion()}` : ''} — free software under the GNU AGPL-3.0. No backend, no
            analytics.{' '}
            <a href="https://github.com/prasanjit101/sidehands-ai" target="_blank" rel="noreferrer">
              Source code
            </a>
            {' · '}
            <a
              href="https://github.com/prasanjit101/sidehands-ai/blob/main/PRIVACY.md"
              target="_blank"
              rel="noreferrer"
            >
              Privacy policy
            </a>
          </p>
        </section>
      </div>
      </main>

      {/* Steering stays usable for the whole run (spec §3.6, A47), even if the key is locked meanwhile; after a run ends
          the same box offers Resume. It belongs to the conversation: hidden (not unmounted) in the other views, so a
          half-typed message survives a look at the output or the settings. Likewise while the chosen provider has no key:
          it is out of sight, and a recording ends with its steps in it (record and repeat design, section 4). */}
      <footer className="composer" hidden={view !== 'chat' || !usable}>
        <Composer
          client={client}
          state={state}
          connected={connected}
          usable={usable}
          left={view !== 'chat' || !usable}
          offscreen={offscreen}
          helperView={helperView}
          modelId={modelId}
          imageCapable={modelOption(sessionModel ?? modelId, state.models).image}
        >
          {/* Where requests go is part of choosing a model, so it is one menu: the provider, then its models. Until then
              the picker is the one in the conversation. */}
          {usable && <ModelPicker models={models} provider={provider} value={modelId} onChange={setChoice} session={s} tabId={tabId} send={send} />}
        </Composer>
      </footer>
    </div>
  );
}

/**
 * The running version, from the manifest, for the About block (AGPL-3.0 §13). Undefined where there is no extension
 * runtime: the UI is also server-rendered in tests, where `chrome` does not exist.
 */
function extVersion(): string | undefined {
  try {
    return browser.runtime.getManifest().version;
  } catch {
    return undefined;
  }
}

function TabIdentity({ title, tabId }: { title?: string; tabId: number }) {
  return (
    <div className="tab-identity">
      <div className="tab-title" title={title}>
        {title || `Tab ${tabId}`}
      </div>
    </div>
  );
}

/**
 * Before the first task the conversation is empty, and a blank console answers nothing. Two lines say what the panel is
 * for; the composer under it is the only call to action, so none is repeated here.
 */
function EmptyState() {
  return (
    <section className="empty" aria-labelledby="empty-h">
      <h2 id="empty-h">Give this tab a task</h2>
      <p className="muted">
        The agent works on this tab while you use others: it reads the page, clicks, fills forms, scrolls, takes
        screenshots, and collects what it finds into a table you can export.
      </p>
      <p className="muted">You can stop it at any time, and it never brings this tab to the front.</p>
    </section>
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

function Header({ state, tab, send, view, onView }: { state: PanelState; tab: { title?: string }; send: Send; view: View; onView(v: View): void }) {
  const s = state.session;
  const status: SessionStatus = s?.status ?? 'idle';
  const attention = s?.pendingAttention?.reason;
  // What the agent is doing, in words, only while it is doing it (spec §14: a short activity description). The log
  // below carries the detail; this line is the one thing a user reads while waiting.
  const live = status === 'running' || status === 'stopping' ? describe(s, state) : null;
  const outputs = state.datasets.length;
  return (
    <header className="header">
      <div className="header-top">
        <SessionMenu state={state} tab={tab} send={send} />
        {/* The one live region: status changes and attention arrival, never streamed text (spec §14). */}
        <p className="status-line" aria-live="polite" title={live ? undefined : describe(s, state)}>
          <span className={`pill ${status}`}>{STATUS[status]}</span>
          {status === 'needs_attention' && attention && <span className="sr-only">: {attention}</span>}
        </p>
        <IconButton
          icon="settings"
          label="Settings"
          aria-pressed={view === 'settings'}
          onClick={() => onView(view === 'settings' ? 'chat' : 'settings')}
        />
      </div>
      {(outputs > 0 || live) && (
        <div className="header-meta">
          {/* The task's output is part of the task, so it is a chip on the task, not a destination of its own. */}
          {outputs > 0 && (
            <button
              type="button"
              className="artifact-chip"
              aria-pressed={view === 'output'}
              onClick={() => onView(view === 'output' ? 'chat' : 'output')}
            >
              <Icon name="data" /> {outputs === 1 ? '1 table' : `${outputs} tables`}
            </button>
          )}
          {live && <span className="live-line">{live}</span>}
        </div>
      )}
    </header>
  );
}

/**
 * The task's name, and the one place every session-level action lives: start another task, switch to an earlier
 * one (spec §4 "restore history", §8.1), or end this one. The name is the trigger because "which task am I in" is
 * the question the panel could not answer before; the tab is named inside, where it explains what "Open here" means.
 */
function SessionMenu({ state, tab, send }: { state: PanelState; tab: { title?: string }; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const s = state.session;
  const active = !!s && isActive(s.status);
  const earlier = state.earlier;
  const menu = useRef<HTMLDetailsElement>(null);
  const close = () => menu.current?.removeAttribute('open');
  // A <details> is dismissed by nothing but its own trigger, which is not how a menu behaves: Escape returns to the
  // trigger, and a press anywhere else closes it. Both run before the press lands, so a click on another control still
  // does what it looks like it does.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const el = menu.current;
      if (e.key !== 'Escape' || !el?.open) return;
      close();
      (el.querySelector('summary') as HTMLElement | null)?.focus();
    };
    const onPress = (e: Event) => {
      const el = menu.current;
      if (el?.open && !(e.target instanceof Node && el.contains(e.target))) close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPress, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPress, true);
    };
  }, []);
  // Each action that acts on the session closes the menu; the confirm step of a delete must keep it open.
  const pick = (fn: () => void) => () => {
    close();
    fn();
  };
  const label = s?.task || tab.title || `Tab ${state.tabId}`;
  return (
    <details className="session-menu" ref={menu}>
      <summary title={label}>
        <span className="session-title">{label}</span>
        <Icon name="down" size={12} />
      </summary>
      <div className="menu-items" role="group" aria-label="Sessions">
        {s?.task && (
          <p className="menu-scope muted text">
            This tab · {tab.title || s.tabTitle || `Tab ${state.tabId}`}
          </p>
        )}
        {!active && s?.task && (
          <button type="button" disabled={busy} onClick={pick(() => void run({ type: 'new_session', tabId: state.tabId }))}>
            New session
          </button>
        )}
        {earlier.length > 0 && (
          <>
            <div className="menu-label">Earlier tasks ({earlier.length})</div>
            <ul className="plain menu-sessions">
              {earlier.map((e) => (
                <li key={e.sessionId} className="menu-session">
                  <div className="earlier-task text">{e.task}</div>
                  <div className="earlier-meta muted text">
                    {STATUS[e.status]} · {e.title || e.url || 'Tab'} · {new Date(e.updatedAt).toLocaleString()}
                  </div>
                  <div className="actions">
                    <button
                      type="button"
                      disabled={busy || active}
                      onClick={pick(() => void run({ type: 'open_session', tabId: state.tabId, sessionId: e.sessionId }))}
                    >
                      Open here
                    </button>
                    <ConfirmButton
                      label="Delete"
                      className="danger"
                      prompt="Delete this task and its data?"
                      confirmLabel="Delete"
                      disabled={busy}
                      onConfirm={() => {
                        close();
                        void run({ type: 'delete_session', sessionId: e.sessionId });
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
            <p className="menu-note muted">
              {active
                ? 'Stop the running task to open another task here.'
                : 'Open one here to see its history and output, or to resume it from a fresh look at this tab.'}
            </p>
          </>
        )}
        {!s && earlier.length === 0 && (
          <p className="menu-note muted">
            No earlier tasks. One appears here when its tab is closed, when you start a new task, or after a browser
            restart.
          </p>
        )}
        {s && (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={pick(() => void run({ type: 'close', sessionId: s.sessionId, generation: s.generation }))}
          >
            {active ? 'Stop and close' : 'Close session'}
          </button>
        )}
        <ErrorText error={error} />
      </div>
    </details>
  );
}

/** The bar of a view that is not the conversation: how to get back, and what you are looking at. */
function ViewBar({ title, onBack }: { title: string; onBack(): void }) {
  return (
    <div className="view-bar">
      <IconButton icon="left" label="Back to conversation" onClick={onBack} />
      <h2>{title}</h2>
    </div>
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
        When the agent starts, or you record, the browser shows a bar saying “Sidehands AI started debugging this browser”.
        That is how the agent works on this tab while you use other tabs.
      </p>
      <p>
        Clicking <strong>Cancel</strong> on that bar stops the task, or ends a recording and keeps its steps.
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
      <div className="split">
        <div>
          <div className="text">This tab’s conversation</div>
          <p className="muted">{active ? 'Stop the task to clear its history.' : 'Its messages, actions and datasets.'}</p>
        </div>
        <ConfirmButton
          label="Clear history"
          className="danger"
          prompt="Delete this tab’s conversation and datasets?"
          confirmLabel="Clear"
          disabled={busy || active}
          onConfirm={() => void run({ type: 'clear_history', tabId: state.tabId })}
        />
      </div>
      {/* Spec §13: clear conversation history, checkpoints, and settings. A running task is kept. */}
      <div className="split">
        <div>
          <div className="text">Everything</div>
          <p className="muted">Every conversation and dataset in this browser, and the settings. A running task is kept.</p>
        </div>
        <ConfirmButton
          label="Clear everything"
          className="danger"
          prompt="Delete every conversation and dataset in this browser, and reset settings? A running task is kept."
          confirmLabel="Delete everything"
          disabled={busy}
          onConfirm={() =>
            void run({ type: 'clear_history', tabId: state.tabId, all: true }).then((done) => done.ok && setDarkTheme(false))
          }
        />
      </div>
      <ErrorText error={error} />
    </>
  );
}

/**
 * Where model requests go (spec §7.2), as one drill-down menu: the trigger names the provider and the model, and the
 * menu opens one level down on that provider's models, with Back to the others. A pick is remembered at once, so
 * closing the panel without starting a task loses nothing.
 */
function ModelPicker(props: {
  /** Every provider's models; the menu shows the ones for the provider in view. */
  models: ModelOption[];
  provider: ProviderId;
  value: string;
  onChange(id: string): void;
  session: SessionRecord | null;
  tabId: number;
  send: Send;
  idPrefix?: string;
}) {
  const { models, provider, value, onChange, session, send, idPrefix = '' } = props;
  const [customMode, setCustomMode] = useState(false);
  const [view, setView] = useState<ProviderId | null>(null);
  // The provider whose list has come back, and one whose request failed (so the menu offers Try again).
  const [listed, setListed] = useState<ProviderId | null>(null);
  const [listFailed, setListFailed] = useState<ProviderId | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const { run, busy, error } = useCommand(send);
  const list = useCommand(send);
  const locked = session?.task ? session.modelId : null;
  // A session's provider is its model's, so its models are the only ones there are to show while it has a task.
  const shown = locked !== null ? provider : view;
  // OpenRouter's and OpenCode Go's lists are fetched on demand: for the provider in use (a remembered model needs its
  // list to be shown, even with the menu closed), and for the one the menu looks at. A session's own model is only a
  // single entry in the snapshot until its provider's list has been fetched, so the catalog is not a proxy for it.
  const want = shown ?? provider;
  const listing = want === 'gateway' || listed === want ? null : want;
  const fetchList = (provider: ProviderId) => {
    setListFailed(null);
    void list.run({ type: 'list_models', provider }).then((r) => {
      const got = r.ok ? (r.data as { models?: { provider?: string }[] } | undefined)?.models : undefined;
      if (got?.some((m) => m.provider === provider)) setListed(provider);
      else setListFailed(provider);
    });
  };
  useEffect(() => {
    if (listing) fetchList(listing);
  }, [listing]);
  // Only the Gateway takes custom IDs; the others offer only the models their lists support (spec §7.2).
  // An empty or non-curated Gateway value is custom, so the trigger never names a curated model it isn't using
  // (customMode survives typing a curated ID; it is lost on remount, value isn't).
  const custom = provider === 'gateway' && (customMode || !models.some((m) => m.id === value));
  const label = value === '' ? 'Choose a model' : modelOption(value, models).label;
  const close = () => menu.current?.hidePopover();
  // The pick is the setting: told to the worker now, and shown next time in any tab (spec §7.2).
  const pick = (id: string) => {
    onChange(id);
    void send({ type: 'set_model', modelId: id }).catch(() => {});
    close();
    setCustomMode(false);
  };
  return (
    <div className="model">
      <button
        type="button"
        id={`${idPrefix}model`}
        className="model-trigger"
        popoverTarget={menuId}
        title={`${PROVIDERS[provider].label} · ${value || 'no model chosen'}`}
      >
        <span>
          {PROVIDERS[provider].short} · {label}
        </span>
        <Icon name="down" size={12} />
      </button>
      <div
        popover="auto"
        id={menuId}
        ref={menu}
        className="model-menu"
        // It opens where the pick is, not at the top of a list: the provider in use (spec §7.2).
        onBeforeToggle={(e) => {
          if (e.newState === 'open') setView(provider);
        }}
      >
        {shown === null ? (
          (Object.keys(PROVIDERS) as ProviderId[]).map((p) => (
            <button key={p} type="button" className="model-item model-provider" aria-current={p === provider} onClick={() => setView(p)}>
              <span>{PROVIDERS[p].label}</span>
              <span aria-hidden="true">›</span>
            </button>
          ))
        ) : (
          <>
            {locked !== null ? (
              <p className="muted">This session uses {PROVIDERS[provider].label}. Start a new session to use another provider.</p>
            ) : (
              <button type="button" className="model-item model-back" onClick={() => setView(null)}>
                ‹ Providers
              </button>
            )}
            {/* Go also offers text-only models, labeled as such (spec §7.2.1). */}
            {shown === 'openrouter' && <p className="muted">Only models that accept images and text and support tools are offered.</p>}
            {listing ? (
              <div className="model-status">
                <p className="muted" role="status">
                  {list.busy || listFailed !== listing ? `Loading ${PROVIDERS[listing].label} models…` : `${PROVIDERS[listing].label}’s model list isn’t available.`}
                </p>
                {!list.busy && listFailed === listing && (
                  <button
                    type="button"
                    className="model-item model-retry"
                    onClick={() => fetchList(listing)}
                  >
                    Try again
                  </button>
                )}
                <ErrorText error={list.error} />
              </div>
            ) : (
              <>
                {models
                  .filter((m) => m.provider === shown)
                  .map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={m.id === value ? 'model-item current' : 'model-item'}
                      aria-current={m.id === value}
                      onClick={() => pick(m.id)}
                    >
                      <span>
                        {m.label}
                        {m.tested ? '' : ' (untested)'}
                      </span>
                    </button>
                  ))}
                {shown === 'gateway' && (
                  <button
                    type="button"
                    className="model-item"
                    onClick={() => {
                      // The field under the trigger is where the ID is typed, so the menu gets out of the way.
                      setCustomMode(true);
                      onChange('');
                      close();
                    }}
                  >
                    <span>Custom model ID (untested)…</span>
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>
      {custom && (
        <div className="model-extra">
          <label htmlFor={`${idPrefix}custom-model`}>
            Custom model ID <span className="tag warn-text">untested</span>
          </label>
          <input
            id={`${idPrefix}custom-model`}
            placeholder="provider/model"
            spellCheck={false}
            value={value}
            aria-invalid={value !== '' && !isValidModelId(value)}
            onChange={(e) => onChange(e.target.value.trim())}
          />
        </div>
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

const STEER_NO_FILES = 'Files can be attached once the task stops or finishes.';

const REJECT_HINT: Partial<Record<SessionStatus, string>> = {
  needs_attention: 'Answer the pending request to continue.',
  stopping: 'Stopping…',
};

function Composer({
  client,
  state,
  connected,
  usable,
  left,
  offscreen,
  helperView,
  modelId,
  imageCapable,
  children,
}: {
  client: PanelClient;
  state: PanelState;
  connected: boolean;
  /** The provider's key allows a message from here; otherwise the box is kept, hidden. */
  usable: boolean;
  /** The box is out of sight: another view is shown, or it is not usable. */
  left: boolean;
  /** The sidebar is shown over another tab. */
  offscreen: boolean;
  /** Opened on one of the task's helper tabs (spec §3.7). */
  helperView: boolean;
  modelId: string;
  /** Whether the model in this box reads images (spec §7.2): an image cannot be attached to a text-only model. */
  imageCapable: boolean;
  children?: ReactNode;
}) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Attachment[]>([]);
  // The same list as `files`, readable by the async selection queue without a stale render closure.
  const filesRef = useRef<Attachment[]>([]);
  const picking = useRef<Promise<void>>(Promise.resolve());
  const setAttached = (next: Attachment[]) => {
    filesRef.current = next;
    setFiles(next);
  };
  const [fileError, setFileError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const send = client.send;
  const { run, busy, error, setError } = useCommand(send);
  const s = state.session;
  const fresh = !s?.task;
  const actions = useRef<HTMLDivElement>(null);
  const tidyModel = s?.task ? s.modelId : modelId;
  const recording = useRecording({
    client,
    tabId: state.tabId,
    modelId: tidyModel,
    sessionId: s?.sessionId ?? null,
    recording: state.recording,
    connected,
    left,
    offscreen,
    input,
    actions,
    setText,
    setError,
  });
  const mode = !s?.task ? 'start' : acceptsMessage(s.status);
  const running = !!s && isActive(s.status);
  // Stopped, failed or interrupted: Resume is the only way on, so this box drives it (spec §3.4). Not the paused states —
  // those are answered on the request's own card, and a resume there only reopens the gate (spec §4.1).
  const resumeMode = !!s && canResume(s.status, null);
  // A start, a follow-up and a Resume carry files; steering is text only (spec §7.7), so the paperclip stays visible but
  // disabled, saying why.
  const carryFiles = mode !== 'steer';
  // A file message (the steering refusal above all) speaks of the box as it was; it goes when that changes.
  useEffect(() => setFileError(null), [carryFiles]);

  const blocked =
    mode === 'reject' && !resumeMode
      ? (REJECT_HINT[s!.status] ?? 'Messages can’t be sent right now.')
      : mode !== 'steer' && state.otherRunning && state.otherRunning.tabId !== state.tabId
        ? 'Another task is running. Stop it to start one here.'
        : fresh && !state.infobarNoticeSeen
          ? 'Read the note about the browser’s debugging bar first.'
          : fresh && !isValidModelId(modelId)
            ? 'Choose a model or enter a valid model ID (provider/model).'
            : state.environmentError
              ? 'The agent can’t run in this browser right now.'
              : text.trim().length > LIMITS.messageMax
                ? 'This message is too long to send. Shorten it.'
                : null;

  // The panel is opened to type in it: the box takes the caret instead of asking for a click, each time it appears (a
  // view switch leaves it usable, so not then).
  useEffect(() => {
    if (usable) input.current?.focus();
  }, [usable]);

  // Why Record can't be used, in the order the user can act on it (record and repeat design, section 4). A missing key
  // needs no line here: the box is out of sight without one.
  const noRecording = helperView
    ? 'Open the sidebar on this task’s own tab to record.'
    : state.environmentError
      ? 'The agent can’t run in this browser right now.'
      : running
        ? 'Stop the task before recording.'
        : state.otherRunning && state.otherRunning.tabId !== state.tabId
          ? 'Another task is running. Stop it before recording.'
          : resumeMode
            ? 'Recording needs a fresh task, and this one can still be continued.'
            : !state.infobarNoticeSeen
              ? 'Read the note about the browser’s debugging bar first.'
              : !isValidModelId(tidyModel)
                ? 'Choose a model or enter a valid model ID (provider/model).'
                : state.recording && !recording.stopping
                  ? 'This tab is already being recorded.'
                  : null;

  // The new selection is added to the files already attached: what could be read is kept, what could not is said
  // per file. The input is emptied so choosing the same file again still fires a change.
  const pickFiles = (picked: File[]) => {
    if (!picked.length) return;
    // Selections run one after another, each reading the live list: overlapping reads then neither drop nor resurrect a
    // file, and a file removed while the next one is being read stays removed.
    picking.current = picking.current
      .then(async () => {
        const existing = filesRef.current;
        // The preview is drawn here, where there is a canvas: the worker keeps it instead of the image's bytes (spec §7.7).
        const { attachments, errors } = await readAttachments(picked, { imageCapable, existing });
        const added = attachments.slice(existing.length);
        setAttached(await withThumbs([...filesRef.current, ...added]));
        setFileError(errors.length > 0 ? errors.join(' ') : null);
      })
      .catch(() => {});
  };

  // Pasted and dropped files go the way picked ones do; while steering they are refused with the reason.
  const takeFiles = (picked: File[]) => {
    if (recording.active) return;
    if (carryFiles) void pickFiles(picked);
    else setFileError(STEER_NO_FILES);
  };

  const submit = async () => {
    if (recording.active) return;
    // A slash command is handled before `blocked`: /help and /stop must work in a box that would refuse a message.
    const slash = parseSlash(text, {
      tabId: state.tabId,
      session: s && { sessionId: s.sessionId, generation: s.generation, status: s.status },
      resume: resumeMode,
    });
    if (slash) {
      if (busy) return;
      setError(null);
      recording.sent(''); // the box is emptied, and what it recorded with it
      if (slash.kind === 'help') setText('/'); // the menu is the help; it has no state of its own
      else if (slash.kind === 'error') {
        setText('');
        setError(slash.message);
      } else {
        setText('');
        await run(slash.command); // failures show through the command error below
      }
      return;
    }
    const t = text.trim();
    // Resume needs no message; the others do.
    if (blocked || busy || (!t && !resumeMode)) return;
    setText('');
    const held = recording.sent(text);
    const mark = held.recorded && { recorded: true as const };
    const attached = carryFiles && files.length > 0 ? files : undefined;
    const r = await run(
      resumeMode
        ? { type: 'resume', sessionId: s!.sessionId, generation: s!.generation, ...(t && { text: t }), ...(attached && { attachments: attached }), ...mark }
        : fresh || !s
          ? { type: 'start', tabId: state.tabId, task: t, modelId, ...(attached && { attachments: attached }), ...mark }
          : { type: 'message', sessionId: s.sessionId, generation: s.generation, text: t, ...(attached && { attachments: attached }), ...mark },
    );
    // Keep the user's words and files only when the worker certainly didn't act on them. After a lost reply the
    // snapshot shows what happened; restoring would make Enter replay the task as steering (A03), and kept files would
    // ride along, unseen, with the next Resume or follow-up. A refused send leaves both in the box.
    if (r.ok || r.uncertain) {
      setAttached([]);
      setFileError(null);
    } else {
      if (!input.current?.value) held.putBack();
      setText((cur) => cur || t);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Escape leaves a half-typed command (the menu is exactly that), never a longer draft that happens to start with
    // "/", and never an in-flight IME composition.
    if (e.key === 'Escape' && menu.length > 0 && !e.nativeEvent.isComposing) {
      e.preventDefault();
      setText('');
      setError(null);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      // A held Enter that pressed Done arrives here next, and must not send.
      if (e.repeat || recording.active) return;
      const completion = completeCommand(text, menu);
      if (completion) setText(completion);
      else void submit();
    }
  };

  const label = resumeMode ? 'Resume' : mode === 'steer' ? 'Steer' : fresh ? 'Start' : 'Send';
  const placeholder = resumeMode
    ? 'Resume, with an optional line of guidance…'
    : mode === 'steer'
      ? 'Steer the running task…'
      : fresh
        ? 'Describe a task for this tab…'
        : 'Send a follow-up…';
  // What is worth saying about this message box, if anything: why it is blocked, what it will do (spec §3.4, §3.6).
  const hint = blocked ?? (resumeMode ? 'Resume continues from a fresh look at the page.' : null);
  // The menu shows while the box holds one word starting with "/"; never in Resume mode, whose box is a guidance line.
  const menu = resumeMode || recording.active ? [] : filterCommands(text);
  // The second click of a double click lands on the button that took the first one's place: Done on Send, above all.
  const second = (e: MouseEvent) => {
    if (e.detail < 2) return;
    e.preventDefault(); // on the press, this also leaves the focus where the first click put it
    e.stopPropagation();
  };
  const single = {
    onMouseDownCapture: second,
    onClickCapture: second,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
    },
  };
  // One live region: it is mounted before there is anything to say, or a screen reader misses it.
  const fileNote: Line | null = !recording.active && fileError ? { text: fileError } : null;
  const status = fileNote ?? recording.line;

  return (
    <form
      className={recording.active ? 'compose recording' : 'compose'}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      // Files dropped on the box attach; elsewhere in the panel main.tsx swallows them.
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        takeFiles([...e.dataTransfer.files]);
      }}
    >
      <label htmlFor="msg" className="sr-only">
        {recording.active ? 'Recorded steps' : resumeMode ? 'Guidance for the resumed task (optional)' : mode === 'steer' ? 'Steering message' : fresh ? 'Task' : 'Follow-up message'}
      </label>
      <input
        ref={fileInput}
        type="file"
        hidden
        multiple
        accept={ATTACHMENT_ACCEPT}
        onChange={(e) => {
          const picked = [...(e.target.files ?? [])];
          e.target.value = ''; // the same file can be chosen again
          void pickFiles(picked);
        }}
      />
      {menu.length > 0 && (
        <ul className="slash-menu" aria-label="Slash commands">
          {menu.map((c) => (
            <li key={c.name}>
              <button
                type="button"
                onClick={() => {
                  setText(`${c.usage} `);
                  setError(null);
                  input.current?.focus();
                }}
              >
                <span className="mono">{c.usage}</span> <span className="muted">{c.description}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {carryFiles && files.length > 0 && (
        <FileCards
          label="Attached files"
          files={files}
          onRemove={(at) => {
            setAttached(filesRef.current.filter((_, i) => i !== at));
            setFileError(null);
          }}
        />
      )}
      <textarea
        id="msg"
        ref={input}
        rows={1}
        value={text}
        readOnly={recording.active}
        placeholder={recording.active ? 'Use the page. Each step appears here.' : placeholder}
        aria-describedby={recording.active ? 'msg-status' : hint ? 'msg-hint' : undefined}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
          recording.edited(e.target.value);
        }}
        onKeyDown={onKeyDown}
        // A screenshot pastes as a file, and so does a file copied in Finder or Explorer (its text is only its name).
        // Copied spreadsheet cells carry an image of themselves too, so when the clipboard has other text, that pastes.
        onPaste={(e) => {
          if (recording.active) return e.preventDefault();
          const pasted = [...e.clipboardData.files];
          const text = e.clipboardData.getData('text/plain').trim();
          if (!pasted.length || (text && !pasted.every((f) => text.includes(f.name)))) return;
          e.preventDefault();
          takeFiles(pasted);
        }}
      />
      <div className="compose-meta">
        {children}
        <div className="compose-actions" ref={actions} {...single}>
          {/* Cancel and Done take the buttons' place; the keys keep React from reusing one button as another. */}
          {recording.active ? (
            <>
              <button key="cancel" type="button" className="cancel" onClick={recording.cancel}>
                Cancel
              </button>
              <button key="done" ref={recording.done} type="button" className="primary done" onClick={recording.finish}>
                Done
              </button>
            </>
          ) : (
            <>
              <IconButton
                icon="attach"
                label={carryFiles ? 'Attach files' : STEER_NO_FILES}
                disabled={!carryFiles || files.length >= LIMITS.attachmentFilesMax}
                onClick={() => fileInput.current?.click()}
              />
              <IconButton
                icon="record"
                label={noRecording ?? 'Record steps'}
                className="record"
                disabled={busy || !!noRecording}
                onClick={() => {
                  setFileError(null);
                  recording.start();
                }}
              />
              {running && s && (
                <IconButton
                  icon="stop"
                  label="Stop"
                  className="stop"
                  disabled={busy || s.status === 'stopping'}
                  onClick={() => void run({ type: 'stop', sessionId: s.sessionId, generation: s.generation })}
                />
              )}
              {/* Resume is a word, not an arrow: after Stop it is the only way on, and it may carry a line of guidance. */}
              {resumeMode ? (
                <button type="submit" className="primary resume" disabled={busy || !!blocked}>
                  Resume
                </button>
              ) : (
                <button
                  type="submit"
                  className="primary send"
                  aria-label={label}
                  title={label}
                  disabled={busy || !!blocked || !text.trim()}
                >
                  <Icon name="arrow-up" />
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {hint && !recording.active && (
        <p id="msg-hint" className="muted">
          {hint}
        </p>
      )}
      {/* Always mounted: a live region filled in the same commit it appears is often missed by screen readers. */}
      <p id="msg-status" className={status?.quiet ? 'sr-only' : status && status !== fileNote ? 'muted note' : 'muted'} role="status">
        {status?.text}
      </p>
      <ErrorText error={error} />
    </form>
  );
}
