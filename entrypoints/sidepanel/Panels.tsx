// Secondary sidebar sections: datasets (spec §9.5.5), task grants (§10.1), helper tabs (§3.7), page tools (§9.6, A39),
// the debug view (§14: technical details live only here), and the theme and notifications settings (§10, §12.1).

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PanelState } from '../../lib/shared/protocol';
import { openSidebar } from '../../lib/shared/sidebar';
import type { DatasetSummary, SessionRecord } from '../../lib/shared/types';
import { downloadText, safeFilename, useCommand, type Send } from './client';
import { Icon, IconButton } from './ui';

/** Two-step destructive button: no native confirm() dialog, keyboard friendly. */
export function ConfirmButton(props: {
  label: string;
  prompt: string;
  confirmLabel: string;
  /** `danger` where the action destroys something; the confirm step is destructive either way. */
  className?: string;
  onConfirm(): void;
  disabled?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className={props.className} disabled={props.disabled} onClick={() => setAsking(true)}>
        {props.label}
      </button>
    );
  }
  return (
    <span className="confirm" role="group" aria-label={props.prompt}>
      <span>{props.prompt}</span>
      <button
        type="button"
        className="danger solid"
        disabled={props.disabled}
        onClick={() => {
          setAsking(false);
          props.onConfirm();
        }}
      >
        {props.confirmLabel}
      </button>
      <button type="button" autoFocus onClick={() => setAsking(false)}>
        Cancel
      </button>
    </span>
  );
}

export function ErrorText({ error }: { error: string | null }) {
  return error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : null;
}

// --- Datasets --------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
const PAGE = 25;

// Reply data isn't typed by the protocol; these match the controller: dataset_page {rows, offset, total,
// fields, truncated}, dataset_export {filename, mimeType, text}, diagnostics_export {json}.
function pageRows(data: unknown): Row[] {
  const rows = Array.isArray(data) ? data : (data as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? rows.filter((r): r is Row => !!r && typeof r === 'object') : [];
}

function replyText(data: unknown, field: 'text' | 'json'): string | null {
  if (typeof data === 'string') return data;
  const c = (data as Record<string, unknown> | null)?.[field];
  return typeof c === 'string' ? c : null;
}

function cell(v: unknown): string {
  if (v === undefined) return '';
  if (v === null || typeof v !== 'object') return String(v);
  return JSON.stringify(v);
}

export function Datasets({ datasets, send }: { datasets: DatasetSummary[]; send: Send }) {
  return (
    <ul className="plain datasets">
      {datasets.map((d) => (
        <DatasetItem key={d.datasetId} d={d} send={send} />
      ))}
    </ul>
  );
}

function DatasetItem({ d, send }: { d: DatasetSummary; send: Send }) {
  const [open, setOpen] = useState(false);
  const { run, busy, error, setError } = useCommand(send);

  const exportAs = async (format: 'json' | 'csv') => {
    const r = await run({ type: 'dataset_export', datasetId: d.datasetId, format });
    if (!r.ok) return;
    const text = replyText(r.data, 'text');
    if (text === null) return setError('The export came back empty. Try again.');
    downloadText(text, safeFilename(d.label, format), format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json');
  };

  return (
    <li className="dataset">
      <div className="dataset-head">
        <strong className="text">{d.label}</strong>{' '}
        <span className="muted">
          {d.rowCount} {d.rowCount === 1 ? 'row' : 'rows'}
          {d.truncated || d.incomplete ? ' · partial' : ''}
          {d.batches > 1 ? ` · ${d.batches} batches` : ''}
        </span>
      </div>
      <div className="actions">
        <button type="button" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}>
          <Icon name="eye" /> {open ? 'Hide' : 'Preview'}
        </button>
        <button type="button" disabled={busy} onClick={() => exportAs('json')}>
          <Icon name="download" /> JSON
        </button>
        <button type="button" disabled={busy} onClick={() => exportAs('csv')}>
          <Icon name="download" /> CSV
        </button>
        <ConfirmButton
          label="Delete"
          className="danger"
          prompt="Delete this dataset?"
          confirmLabel="Delete"
          disabled={busy}
          onConfirm={() => void run({ type: 'dataset_delete', datasetId: d.datasetId })}
        />
      </div>
      <ErrorText error={error} />
      {open && <Preview d={d} send={send} />}
    </li>
  );
}

function Preview({ d, send }: { d: DatasetSummary; send: Send }) {
  const [offset, setOffset] = useState(0);
  // The rows stay paired with the offset they were fetched for, so paging never labels the previous page's rows.
  const [page, setPage] = useState<{ offset: number; rows: Row[] } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { run, busy, error } = useCommand(send);

  useEffect(() => {
    let live = true;
    void run({ type: 'dataset_page', datasetId: d.datasetId, offset, limit: PAGE }).then((r) => {
      if (live && r.ok) setPage({ offset, rows: pageRows(r.data) });
    });
    return () => {
      live = false;
    };
    // Re-read when new batches land (updatedAt), the page changes, or the user retries.
  }, [d.datasetId, d.updatedAt, offset, attempt]);

  if (error) {
    return (
      <div>
        <ErrorText error={error} />
        <button type="button" disabled={busy} onClick={() => setAttempt(attempt + 1)}>
          Retry
        </button>
      </div>
    );
  }
  if (!page) return <p className="muted">Loading…</p>;
  const { rows } = page;
  const at = page.offset;
  const fields = d.fields.length ? d.fields : [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const end = at + rows.length;
  return (
    <div>
      <div className="table-wrap" tabIndex={0} role="region" aria-label={`Preview of ${d.label}`}>
        <table>
          <thead>
            <tr>
              {fields.map((f) => (
                <th key={f} scope="col">
                  {f}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={at + i}>
                {fields.map((f) => (
                  <td key={f} className={r[f] === undefined ? 'missing' : undefined}>
                    {cell(r[f])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions">
        <IconButton icon="left" label="Previous" disabled={busy || at === 0} onClick={() => setOffset(Math.max(0, at - PAGE))} />
        <span className="muted">
          {rows.length ? `Rows ${at + 1}–${end} of ${d.rowCount}` : 'No rows'}
        </span>
        <IconButton
          icon="right"
          label="Next"
          disabled={busy || end >= d.rowCount || rows.length < PAGE}
          onClick={() => setOffset(at + PAGE)}
        />
      </div>
    </div>
  );
}

// --- Grants (spec §10.1) ---------------------------------------------------------------------------

export function Grants({ session, send }: { session: SessionRecord; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const n = session.grants.length;
  if (!n) return null;
  // One line until the detail is wanted: a standing permission is a fact about the task, not the first thing to read
  // above the conversation (spec §10.1). Every grant stays individually revocable inside.
  return (
    <details className="section grants">
      <summary>
        {n} {n === 1 ? 'allowance' : 'allowances'} for this task
      </summary>
      <ul className="plain">
        {session.grants.map((g) => (
          <li key={g.grantId} className="grant">
            <div>
              <div className="text">
                {g.kind === 'webmcp' ? `Page tool “${g.toolName ?? ''}”` : 'Action scripts that only change UI state or form values'}
              </div>
              <div className="muted">{g.origin}</div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run({ type: 'revoke_grant', sessionId: session.sessionId, grantId: g.grantId })}
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
      <ErrorText error={error} />
    </details>
  );
}

// --- Helper tabs (spec §3.7) -----------------------------------------------------------------------------------

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * The tabs the agent opened for this task. Only the user's click shows one (the agent never does), with this task's
 * sidebar open on it so the user can watch the agent work there and stop or steer it (spec §3.7). Close all closes them.
 */
export function HelperTabs({ session }: { session: SessionRecord }) {
  const ids = (session.helperTabs ?? []).map((x) => x.tabId);
  const key = ids.join(',');
  const [tabs, setTabs] = useState<{ id: number; title: string; url: string }[]>([]);
  useEffect(() => {
    let live = true;
    // Live titles: the agent navigates these tabs, and the session record keeps only their ids.
    void Promise.all(ids.map((id) => browser.tabs.get(id).catch(() => undefined))).then((all) => {
      if (live) setTabs(all.flatMap((t) => (t?.id === undefined ? [] : [{ id: t.id, title: t.title || t.url || 'New tab', url: t.url ?? '' }])));
    });
    return () => void (live = false);
  }, [key, session.updatedAt]);
  if (!ids.length) return null;
  return (
    <details className="section helper-tabs">
      <summary>
        {ids.length} {ids.length === 1 ? 'tab' : 'tabs'} the agent opened
      </summary>
      <ul className="plain">
        {tabs.map((t) => (
          <li key={t.id} className="grant">
            <div>
              <div className="text">{t.title}</div>
              <div className="muted">{hostOf(t.url)}</div>
            </div>
            <button
              type="button"
              onClick={() => {
                openSidebar(t.id, session.ownerTabId); // first, inside the click: open() needs the gesture
                void browser.tabs.update(t.id, { active: true });
              }}
            >
              Show
            </button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => ids.forEach((id) => void browser.tabs.remove(id).catch(() => {}))}>
        Close all
      </button>
    </details>
  );
}

// --- Page tools (spec §9.6, §14, A39) --------------------------------------------------------------

export function PageTools({ session }: { session: SessionRecord }) {
  if (!session.task) return null; // nothing detected before the first observation
  const n = session.pageTools.length;
  if (!n) return null;
  // Only what exists earns a line in the conversation. WebMCP being unavailable is a fact about the browser, not about
  // this task, so it is stated once under Settings › Debug (spec §14) rather than at the top of every task.
  return (
    <details className="section page-tools">
      <summary>
        This page offers {n} {n === 1 ? 'tool' : 'tools'}
      </summary>
      <ul>
        {session.pageTools.map((t) => (
          <li key={`${t.frameId}:${t.name}`} className="text">
            {t.name}
          </li>
        ))}
      </ul>
    </details>
  );
}

// --- Debug (spec §14, §15) -------------------------------------------------------------------------

export function Debug({ state, connected, send }: { state: PanelState; connected: boolean; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const s = state.session;
  const exportDiagnostics = async () => {
    const r = await run({ type: 'diagnostics_export' });
    if (!r.ok) return;
    const text = replyText(r.data, 'json') ?? JSON.stringify(r.data ?? null, null, 2);
    downloadText(text, `sidehands-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, 'application/json');
  };
  return (
    <>
      <dl className="facts">
        <dt>Tab ID</dt>
        <dd>{state.tabId}</dd>
        <dt>Connection</dt>
        <dd>{connected ? 'Connected' : 'Reconnecting'}</dd>
        {s && (
          <>
            <dt>Session</dt>
            <dd className="mono">{s.sessionId}</dd>
            <dt>Run</dt>
            <dd className="mono">
              {s.currentRunId ?? '—'} (generation {s.generation})
            </dd>
            <dt>Engine</dt>
            <dd>
              {s.engineId} {s.engineVersion}
            </dd>
            <dt>Model</dt>
            <dd className="mono">{s.modelId}</dd>
            <dt>Usage</dt>
            <dd>
              {s.usage.modelRequests} model requests, {s.usage.actions} actions, {s.usage.inputTokens} in /{' '}
              {s.usage.outputTokens} out tokens
            </dd>
            <dt>WebMCP</dt>
            <dd>
              {s.webmcp.available
                ? `available (${s.webmcp.apiShape ?? 'unknown API'})`
                : 'unavailable in this browser, so the agent uses the page’s regular controls'}
            </dd>
          </>
        )}
        {state.environmentError && (
          <>
            <dt>Environment</dt>
            <dd className="text">{state.environmentError}</dd>
          </>
        )}
      </dl>
      <button type="button" disabled={busy} onClick={exportDiagnostics}>
        Export diagnostics
      </button>
      <p className="muted">Diagnostics are redacted: no key, field values, or page text.</p>
      <ErrorText error={error} />
    </>
  );
}

// --- Appearance --------------------------------------------------------------------------------------

/** Kept in the extension pages' own localStorage, where public/theme.js reads it before the first paint. Light keeps nothing. */
export function setDarkTheme(dark: boolean) {
  if (dark) localStorage.setItem('theme', 'dark');
  else localStorage.removeItem('theme');
  dispatchEvent(new Event('storage')); // the browser tells the other open sidebars, not the one that wrote it
}

const onThemeChange = (changed: () => void) => {
  addEventListener('storage', changed);
  return () => removeEventListener('storage', changed);
};

export function ThemeSetting() {
  const dark = useSyncExternalStore(
    onThemeChange,
    () => localStorage.getItem('theme') === 'dark',
    () => false, // rendered without a page (the unit tests): the default
  );
  return (
    <label className="check">
      <input type="checkbox" checked={dark} onChange={(e) => setDarkTheme(e.target.checked)} /> Dark theme
    </label>
  );
}

// --- Notifications (spec §10, §12.1) ---------------------------------------------------------------

/**
 * The granted optional permission is the setting: no pref, nothing sent to the worker. `request` and
 * `remove` run straight from the change event, because the permission prompt needs that click's gesture.
 */
export function NotifySetting() {
  const [on, setOn] = useState(false);

  useEffect(() => {
    let live = true;
    void browser.permissions.contains({ permissions: ['notifications'] }).then(
      (granted) => live && setOn(granted),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  const toggle = (want: boolean) => {
    setOn(want); // respond to the click now; the real state follows below
    // Nothing is awaited before this call: the permission prompt needs the click's gesture. The answer decides the
    // box, because remove() resolves true when it *removed* them and request() resolves false when it was refused.
    const asked = (want ? browser.permissions.request({ permissions: ['notifications'] }) : browser.permissions.remove({ permissions: ['notifications'] })).then(
      () => browser.permissions.contains({ permissions: ['notifications'] }),
    );
    void asked.then(setOn, () => setOn(!want));
  };

  return (
    <>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => toggle(e.target.checked)} /> Notify me when a task needs me
      </label>
      <p className="muted">
        Shown only while you're on another tab or app. It never includes page details. If nothing appears, allow
        notifications for your browser in your system settings.
      </p>
    </>
  );
}
