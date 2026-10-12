// Pure session status transitions (spec §8.2). No I/O; the controller persists the result.
// See docs/implementation/session-state-lifecycle-grants.md for the table and the decisions behind it.

import type { AttentionCategory, SessionStatus } from '../shared/types';

export type SessionEvent =
  | 'start'
  | 'pause'
  | 'respond'
  | 'stop'
  | 'stopped'
  | 'complete'
  | 'fail'
  | 'interrupt'
  | 'resume'
  | 'settle';

// Anything not listed is illegal. There are no self-loops: a repeated pause or stop returns null and
// the caller treats it as a no-op (already paused / already stopping).
const TABLE: Record<SessionStatus, Partial<Record<SessionEvent, SessionStatus>>> = {
  idle: { start: 'running' },
  running: {
    pause: 'needs_attention',
    stop: 'stopping',
    complete: 'completed',
    fail: 'failed',
    interrupt: 'interrupted',
    // Turn ended without a verified finish; awaiting a follow-up.
    settle: 'idle',
  },
  needs_attention: {
    respond: 'running',
    // Only for the sidebar-closed pause (spec §4.1); transition() checks the category.
    resume: 'running',
    stop: 'stopping',
    fail: 'failed',
    interrupt: 'interrupted',
    // The engine turn ended while paused (an external pause such as sidebar_closed during a model
    // request, A04). A turn cannot end while a host tool awaits the user, so nothing is waiting on
    // the request any more; the controller clears it. Otherwise a later Resume would mark a session
    // with no live turn as running.
    complete: 'completed',
    settle: 'idle',
  },
  // An accepted Stop always ends as stopped (spec §3.4): a late completion or failure of the cancelled
  // run is ignored (spec §8.3), and losing the worker mid-cleanup leaves nothing running to reconcile.
  stopping: { stopped: 'stopped', interrupt: 'stopped' },
  // Resume = fresh run from a new observation (spec §3.4, §11.2). Never via respond (A16).
  stopped: { resume: 'running' },
  failed: { resume: 'running' },
  interrupted: { resume: 'running' },
  // Follow-up task in the same session.
  completed: { start: 'running' },
};

/**
 * Next status, or null when `ev` is illegal in `from` (the caller ignores the event). `attention` is
 * the pending request's category; it matters only for `resume` from needs_attention, which is legal
 * only for the sidebar-closed pause (spec §4.1). Every other pause is answered through `respond`, so
 * Resume can never skip an approval (spec §9.5.3, §10.1, A43). Omitting it fails closed.
 */
export function transition(
  from: SessionStatus,
  ev: SessionEvent,
  attention?: AttentionCategory | null,
): SessionStatus | null {
  if (from === 'needs_attention' && ev === 'resume' && attention !== 'sidebar_closed') return null;
  const next = TABLE[from]?.[ev];
  // typeof guard: an unknown persisted status or event must not resolve to an Object.prototype member.
  return typeof next === 'string' ? next : null;
}

/** Holds the one-running-task slot (spec §2.1). */
export function isActive(s: SessionStatus): boolean {
  return s === 'running' || s === 'needs_attention' || s === 'stopping';
}

/** Whether the Resume control applies; same rule as transition(s, 'resume', attention). */
export function canResume(s: SessionStatus, attention?: AttentionCategory | null): boolean {
  return transition(s, 'resume', attention) !== null;
}

/**
 * How a user message is handled (spec §3.6). running → steer the live turn; idle/completed → a
 * follow-up turn. Everything else rejects: while paused, the answer goes through the attention
 * request's `respond` (fenced by requestId + generation, spec §10), and stopped/failed/interrupted
 * need an explicit Resume with a fresh observation (spec §3.4), not a silent new turn.
 */
export function acceptsMessage(s: SessionStatus): 'steer' | 'follow_up' | 'reject' {
  if (s === 'running') return 'steer';
  return transition(s, 'start') !== null ? 'follow_up' : 'reject';
}
