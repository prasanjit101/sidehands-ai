// Conversation/activity log and the attention card (spec §3.5, §10, §14). Every model or page string is
// rendered as React text or, for assistant and result text, as markdown parsed to React elements (never as
// HTML): it is untrusted (spec §13).

import { useEffect, useRef, useState } from 'react';
import type {
  ActivityEntry,
  ApprovalDetail,
  AttentionCategory,
  AttentionRequest,
  AttentionResponseKind,
  DatasetSummary,
  ScriptEffect,
} from '../../lib/shared/types';
import { useCommand, type Send } from './client';
import { Markdown } from './Markdown';
import { ErrorText } from './Panels';
import { hasHidden, reveal } from './reveal';
import { FileCards, Icon } from './ui';

// --- Activity --------------------------------------------------------------------------------------

type ToolEntry = Extract<ActivityEntry, { kind: 'tool' }>;

/** Finished steps in a row fold into one line from this many up; fewer take no more room than the reader gains. */
const FOLD_FROM = 3;

/** The log in order, each long run of finished steps as one array. What the reader should see never folds: a step that
 *  failed, one still running or waiting for them, a screenshot. */
function foldSteps(entries: ActivityEntry[]): (ActivityEntry | ToolEntry[])[] {
  const out: (ActivityEntry | ToolEntry[])[] = [];
  let run: ToolEntry[] = [];
  const flush = () => {
    if (run.length < FOLD_FROM) out.push(...run);
    else out.push(run);
    run = [];
  };
  for (const e of entries) {
    if (e.kind === 'tool' && e.status === 'success' && !e.shot) run.push(e);
    else {
      flush();
      out.push(e);
    }
  }
  flush();
  return out;
}

export function ActivityLog({
  entries,
  datasets,
  paused = false,
}: {
  entries: ActivityEntry[];
  datasets: DatasetSummary[];
  /** The session is waiting for the user (spec §10): the tool that blocked is not still running. */
  paused?: boolean;
}) {
  // Follow new entries only while the reader is already at the bottom: the sentinel below the log is in view, so the
  // page (or whichever ancestor scrolls) is at the end. Container-agnostic, unlike a window scroll listener.
  const atBottom = useRef(true);
  const end = useRef<HTMLDivElement>(null);
  const hasLog = entries.length > 0;
  useEffect(() => {
    const el = end.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => (atBottom.current = !!e?.isIntersecting), {
      rootMargin: '0px 0px 64px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasLog]);
  const lastEntry = entries[entries.length - 1];
  useEffect(() => {
    if (atBottom.current) end.current?.scrollIntoView({ block: 'end' });
  }, [entries.length, lastEntry]);

  if (!hasLog) return null;
  const row = (e: ActivityEntry) => (
    <li key={e.id} className={`entry kind-${e.kind}`}>
      <Entry e={e} datasets={datasets} paused={paused} />
    </li>
  );
  // No live region here: streamed text must not be announced token by token (spec §14).
  return (
    <>
      <ol className="log" aria-label="Conversation and activity">
        {foldSteps(entries).map((e) =>
          Array.isArray(e) ? (
            // Keyed by its first step, so a fold the reader opened stays open while steps are added to it.
            <li key={`steps-${e[0]!.id}`} className="entry kind-steps">
              <details className="steps">
                <summary>
                  <span className="count">Ran {e.length} steps</span> <span className="text">{e[e.length - 1]!.summary}</span>
                </summary>
                <ol className="log">{e.map(row)}</ol>
              </details>
            </li>
          ) : (
            row(e)
          ),
        )}
      </ol>
      <div ref={end} className="log-end" aria-hidden="true" />
    </>
  );
}

function Entry({ e, datasets, paused }: { e: ActivityEntry; datasets: DatasetSummary[]; paused: boolean }) {
  switch (e.kind) {
    case 'user':
      return (
        <>
          {/* A plain message is your own words, and the bubble says so; steering is the one case worth naming. A
              screen reader still hears who is speaking. */}
          {e.steering ? <div className="who">You · steering</div> : <div className="who sr-only">You</div>}
          {e.text && <p className="text">{e.text}</p>}
          {/* The files the message carried, as the cards that were attached (spec §7.7). */}
          {e.files && e.files.length > 0 && <FileCards label="Files in this message" files={e.files} />}
        </>
      );
    case 'assistant':
      return (
        <>
          <div className="who">Agent</div>
          <Markdown text={e.text} />
        </>
      );
    case 'tool':
      return <ToolRow e={e} datasets={datasets} paused={paused} />;
    case 'status':
      return <p className="text muted">{e.text}</p>;
    case 'error':
      return (
        <>
          <p className="text">{e.text}</p>
          {e.action && <p className="text next">Next: {e.action}</p>}
        </>
      );
    case 'result':
      return <Result text={e.text} evidence={e.evidence} />;
  }
}

export function Result({ text, evidence }: { text: string; evidence?: string }) {
  return (
    <>
      <div className="who">Result</div>
      <Markdown text={text} />
      {evidence && (
        <details className="evidence">
          <summary>Evidence</summary>
          <p className="text">{reveal(evidence)}</p>
        </details>
      )}
    </>
  );
}

const TOOL_STATUS: Record<string, string> = { running: 'running', success: 'done' };

function ToolRow({ e, datasets, paused }: { e: ToolEntry; datasets: DatasetSummary[]; paused: boolean }) {
  // Waiting on the user is not running: the same row must not disagree with the header's status.
  const waiting = paused && e.status === 'running';
  const status = waiting ? 'waiting' : (TOOL_STATUS[e.status] ?? e.status.replace(/_/g, ' '));
  const tone = waiting ? 'needs_attention' : e.status;
  // A screenshot is the outcome itself: it is the card, not a row to open.
  if (e.shot) return <ShotCard e={e} status={status} tone={tone} />;
  const dataset = e.datasetId ? datasets.find((d) => d.datasetId === e.datasetId) : undefined;
  return (
    <details className="tool">
      <summary>
        <span className="mono">{e.tool}</span> <span className={`chip ${tone}`}>{status}</span>{' '}
        <span className="text">{e.summary}</span>
      </summary>
      <dl className="facts">
        {e.script && (
          <>
            <dt>Mode</dt>
            <dd>{e.script.mode === 'extract' ? 'Extract (read-only)' : 'Action (changes the page)'}</dd>
            <dt>Purpose</dt>
            <dd className="text">{reveal(e.script.purpose)}</dd>
            {e.script.world && (
              <>
                <dt>World</dt>
                <dd>{e.script.world === 'page' ? 'Page world' : 'Isolated world'}</dd>
              </>
            )}
          </>
        )}
        {e.datasetId && (
          <>
            <dt>Dataset</dt>
            <dd className="text">{dataset ? `${dataset.label} (${dataset.rowCount} rows)` : 'Deleted'}</dd>
          </>
        )}
      </dl>
      {e.script && (
        <pre className="code" tabIndex={0} aria-label="Script source">
          {reveal(e.script.code)}
        </pre>
      )}
    </details>
  );
}

/** A screenshot the agent took: a small card in the conversation, the whole tab when clicked (capture_page). */
function ShotCard({ e, status, tone }: { e: ToolEntry; status: string; tone: string }) {
  const [zoom, setZoom] = useState(false);
  // Escape, like a click, closes it: the overlay covers the panel, so it must not trap the reader there.
  useEffect(() => {
    if (!zoom) return;
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') setZoom(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [zoom]);
  return (
    <figure className={zoom ? 'shot zoom' : 'shot'}>
      <button
        type="button"
        className="shot-open"
        aria-expanded={zoom}
        aria-label={zoom ? 'Close the screenshot' : 'Show the screenshot at full size'}
        title={zoom ? 'Close' : 'Enlarge'}
        onClick={() => setZoom(!zoom)}
      >
        <img src={e.shot} alt="" />
      </button>
      <figcaption>
        <Icon name="image" />
        <span className="text">{e.summary}</span>
        <span className={`chip ${tone}`}>{status}</span>
      </figcaption>
    </figure>
  );
}

// --- Attention card (spec §10, §9.5.3, §9.6.5) -----------------------------------------------------

const CATEGORY: Record<AttentionCategory, string> = {
  approval: 'Approval needed',
  information: 'Information needed',
  manual_step: 'Your action is needed on the page',
  dialog: 'The page is asking',
  foreground: 'The page needs to be in front',
  sidebar_closed: 'Paused: the sidebar was closed',
  user_navigation: 'The tab was navigated',
  uncertain_outcome: 'The outcome is uncertain',
  popup: 'The page opened a new tab or window',
  debugger: 'The browser connection was lost',
  recovery: 'Recovery needed',
  first_entry: 'Check the first one',
};

const EFFECT: Record<ScriptEffect, string> = {
  ui_state: 'UI state',
  form_values: 'form values',
  submit: 'submits a form',
  navigate: 'navigates',
  network: 'network requests',
  destructive: 'destructive',
};

// Buttons in this order. provide_info sends the text field.
const BUTTONS: AttentionResponseKind[] = [
  'continue',
  'provide_info',
  'allow_once',
  'allow_task',
  'completed',
  'dialog_accept',
  'dialog_dismiss',
  'resume',
  'reject',
  'stop',
];

function buttonLabel(r: AttentionResponseKind, req: AttentionRequest): string {
  const leave = req.dialog?.dialogType === 'beforeunload';
  switch (r) {
    case 'allow_once':
      return 'Allow once';
    case 'allow_task':
      return 'Allow this tool for this task';
    case 'completed':
      return 'I’ve completed this step';
    case 'dialog_accept':
      return leave ? 'Leave page' : 'Accept';
    case 'dialog_dismiss':
      return leave ? 'Stay on page' : 'Dismiss';
    case 'resume':
      return 'Resume';
    case 'reject':
      // Declining a question is not rejecting a request: the button says what it does.
      return req.category === 'information' ? 'Don’t answer' : 'Reject';
    case 'stop':
      return 'Stop task';
    case 'provide_info':
      return req.category === 'first_entry' ? 'Tell the agent something' : 'Send answer';
    case 'continue':
      return 'Continue';
  }
}

function json(v: unknown): string {
  return v === undefined ? '(none)' : (JSON.stringify(v, null, 2) ?? String(v));
}

/** Risk signals are fixed-vocabulary strings ("annotation: …", "<source>: <word>", webmcp.md). */
function riskText(s: string): string {
  const [source, word] = s.split(': ');
  if (!word) return s;
  if (source === 'annotation') return `The page marks this tool as ${word}`;
  if (source === 'purpose') return `The agent’s purpose mentions “${word}”`;
  return `The tool’s ${source} mentions “${word}”`;
}

/** Keyed by requestId, so a new request resets the local state. */
export function AttentionCard({ req, sessionId, send }: { req: AttentionRequest; sessionId: string; send: Send }) {
  // Buttons stay disabled after a response until the state replaces this request (no duplicates).
  const [sent, setSent] = useState(false);
  const [text, setText] = useState(req.dialog?.defaultPrompt ?? '');
  const { run, error } = useCommand(send);
  // A long conversation scrolls this out of view; bringing it in on arrival is what the user needs to see.
  const card = useRef<HTMLElement>(null);
  useEffect(() => void card.current?.scrollIntoView({ block: 'nearest' }), []);
  const has = (r: AttentionResponseKind) => req.responses.includes(r);
  const isPrompt = req.dialog?.dialogType === 'prompt';
  const first = req.category === 'first_entry';
  const a = req.approval;
  const hidden = hasHidden(
    req.reason,
    req.proposal,
    req.evidence,
    req.dialog?.message,
    ...(a?.kind === 'action_script'
      ? [a.purpose, a.code, json(a.args), a.worldReason]
      : a
        ? [a.toolName, a.description, json(a.args)]
        : []),
  );

  const respond = async (response: AttentionResponseKind) => {
    if (sent) return;
    setSent(true);
    const withText = response === 'provide_info' || (response === 'dialog_accept' && isPrompt) ? text : undefined;
    const r = await run({
      type: 'respond',
      sessionId,
      requestId: req.requestId,
      generation: req.fence.generation,
      response,
      text: withText,
    });
    if (!r.ok) setSent(false);
  };

  return (
    <section className="card attention" aria-labelledby="att-h" ref={card}>
      <h2 id="att-h">{CATEGORY[req.category] ?? 'Needs your attention'}</h2>
      <p className="text">{reveal(req.reason)}</p>
      {hidden && (
        <div className="warn" role="note">
          <strong>This request contains hidden or invisible characters</strong>, shown as ⟨U+…⟩. They can make
          code or text look different from what actually runs. Reject it unless you expected them.
        </div>
      )}
      {/* An action script's proposal is its purpose, which its facts already give. */}
      {req.proposal && !(a?.kind === 'action_script' && a.purpose === req.proposal) && (
        <>
          {/* A question is not a proposal: the card names what the agent is asking for. */}
          <div className="label">{req.category === 'information' ? 'Question' : 'Proposed'}</div>
          <p className="text">{reveal(req.proposal)}</p>
        </>
      )}
      {a && <ApprovalDetails a={a} />}
      {req.dialog && (
        <>
          <div className="label">Message from {req.dialog.url}</div>
          <p className="text untrusted">{reveal(req.dialog.message)}</p>
        </>
      )}
      {req.evidence && (
        <>
          <div className="label">{first ? 'The agent’s note' : 'Evidence'}</div>
          {/* The note may quote the page. */}
          <p className={first ? 'text untrusted' : 'text'}>{reveal(req.evidence)}</p>
        </>
      )}
      {(has('provide_info') || (isPrompt && has('dialog_accept'))) && (
        <>
          <label htmlFor="att-text">{isPrompt ? 'Text to enter' : first ? 'Message to the agent' : 'Your answer'}</label>
          {isPrompt ? (
            <input id="att-text" autoFocus value={text} onChange={(e) => setText(e.target.value)} disabled={sent} />
          ) : (
            <textarea id="att-text" rows={3} autoFocus={!first} value={text} onChange={(e) => setText(e.target.value)} disabled={sent} />
          )}
        </>
      )}
      <div className="actions">
        {BUTTONS.filter(has).map((r) => (
          <button
            key={r}
            type="button"
            // Reject is a decline, not a destruction: on an approval card it is the safe answer, so it must not
            // out-shout the primary the way a red button does. Only Stop ends the task and reads as destructive.
            className={
              r === 'allow_once' || r === 'completed' || r === 'resume' || r === 'continue' || (r === 'provide_info' && !first)
                ? 'primary'
                : r === 'stop'
                  ? 'danger'
                  : undefined
            }
            disabled={sent || (r === 'provide_info' && !text.trim())}
            onClick={() => respond(r)}
          >
            {buttonLabel(r, req)}
          </button>
        ))}
      </div>
      <ErrorText error={error} />
    </section>
  );
}

function ApprovalDetails({ a }: { a: ApprovalDetail }) {
  if (a.kind === 'action_script') {
    return (
      <>
        <dl className="facts">
          <dt>Purpose</dt>
          <dd className="text">{reveal(a.purpose)}</dd>
          <dt>World</dt>
          <dd>{a.world === 'page' ? <strong className="warn-text">Page world</strong> : 'Isolated world'}</dd>
          <dt>Effects</dt>
          <dd>{a.effects.length ? a.effects.map((x) => EFFECT[x] ?? x).join(', ') : 'none declared'}</dd>
          <dt>Origin</dt>
          <dd className="text">{a.origin}</dd>
          <dt>Frame</dt>
          <dd className="mono">{a.frameId}</dd>
        </dl>
        {a.world === 'page' && (
          <div className="warn" role="note">
            <strong>Runs in the page’s own JavaScript.</strong> The page can see and tamper with this script, and its
            result can’t be trusted. A task-wide allowance never covers page-world scripts.
            {a.worldReason && (
              <>
                {' '}
                Reason given: <span className="text">{reveal(a.worldReason)}</span>
              </>
            )}
          </div>
        )}
        {/* Spec §9.5.3, A44: what the host actually does (lib/tools/index.ts runScriptTool). */}
        <p className="muted">
          Effects are declared by the agent, not verified. If a script running under “Allow this tool for this task”
          causes navigation, a network request, or a dialog it did not declare, the allowance ends and the task pauses
          for your review.
        </p>
        {/* Full height and wrapped: nothing that runs may sit outside the visible card (spec §9.5.3). */}
        <div className="label">Arguments</div>
        <pre className="code full" tabIndex={0} aria-label="Script arguments">
          {reveal(json(a.args))}
        </pre>
        <div className="label">Full source</div>
        <pre className="code full" tabIndex={0} aria-label="Script source">
          {reveal(a.code)}
        </pre>
      </>
    );
  }
  return (
    <>
      <dl className="facts">
        <dt>Page tool</dt>
        <dd className="text">{reveal(a.toolName)}</dd>
        <dt>Origin</dt>
        <dd className="text">{a.origin}</dd>
        <dt>Frame</dt>
        <dd className="mono">{a.frameId}</dd>
      </dl>
      <div className="label">Arguments</div>
      <pre className="code full" tabIndex={0} aria-label="Tool arguments">
        {reveal(json(a.args))}
      </pre>
      <div className="label">
        Page’s description <span className="tag warn-text">untrusted: written by the page</span>
      </div>
      <p className="text untrusted">{reveal(a.description)}</p>
      {a.riskSignals.length > 0 && (
        <>
          <div className="label">Why this needs approval</div>
          <ul>
            {a.riskSignals.map((s) => (
              <li key={s}>{riskText(s)}</li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
