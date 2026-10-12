import { describe, expect, test } from 'vitest';
import { acceptsMessage, canResume, isActive, transition, type SessionEvent } from '../../lib/session/state';
import type { AttentionCategory, SessionStatus } from '../../lib/shared/types';

const STATUSES: SessionStatus[] = [
  'idle',
  'running',
  'needs_attention',
  'stopping',
  'stopped',
  'completed',
  'failed',
  'interrupted',
];
const EVENTS: SessionEvent[] = ['start', 'pause', 'respond', 'stop', 'stopped', 'complete', 'fail', 'interrupt', 'resume', 'settle'];

// Spec §8.2 plus the decisions in docs/implementation/session-state-lifecycle-grants.md. Every other pair
// is illegal. needs_attention --resume--> depends on the attention category (tested below).
const LEGAL: Record<string, SessionStatus> = {
  'idle start': 'running',
  'running pause': 'needs_attention',
  'running stop': 'stopping',
  'running complete': 'completed',
  'running fail': 'failed',
  'running interrupt': 'interrupted',
  'running settle': 'idle',
  'needs_attention respond': 'running',
  'needs_attention stop': 'stopping',
  'needs_attention complete': 'completed',
  'needs_attention settle': 'idle',
  'needs_attention fail': 'failed',
  'needs_attention interrupt': 'interrupted',
  'stopping stopped': 'stopped',
  'stopping interrupt': 'stopped',
  'stopped resume': 'running',
  'failed resume': 'running',
  'interrupted resume': 'running',
  'completed start': 'running',
};

function run(from: SessionStatus, ...events: SessionEvent[]): SessionStatus | null {
  let s: SessionStatus | null = from;
  for (const ev of events) s = s && transition(s, ev);
  return s;
}

test('transition table: only the specified transitions are legal', () => {
  for (const s of STATUSES)
    for (const ev of EVENTS) expect(transition(s, ev), `${s} --${ev}-->`).toBe(LEGAL[`${s} ${ev}`] ?? null);
});

describe('journeys', () => {
  test('task with an approval pause, completion, then a follow-up in the same session', () => {
    expect(run('idle', 'start', 'pause', 'respond', 'complete')).toBe('completed');
    expect(run('completed', 'start', 'settle', 'start')).toBe('running');
  });

  test('A16: an approval response after Stop cannot restart the run', () => {
    expect(run('needs_attention', 'stop')).toBe('stopping');
    expect(transition('stopping', 'respond')).toBeNull();
    expect(run('needs_attention', 'stop', 'stopped', 'respond')).toBeNull();
    expect(transition('stopped', 'respond')).toBeNull();
    expect(transition('interrupted', 'respond')).toBeNull();
  });

  test('late results of a cancelled run do not change a Stop', () => {
    for (const ev of ['complete', 'fail', 'settle', 'pause', 'respond', 'resume', 'start'] as const)
      expect(transition('stopping', ev), ev).toBeNull();
    // The worker dying mid-cleanup still ends as the stop the user asked for.
    expect(transition('stopping', 'interrupt')).toBe('stopped');
  });

  test('A09: a deliberately stopped task stays stopped until an explicit resume', () => {
    for (const ev of EVENTS.filter((e) => e !== 'resume')) expect(transition('stopped', ev), ev).toBeNull();
    expect(transition('stopped', 'resume')).toBe('running');
  });

  test('A04 fallback: sidebar-closed pause offers Resume; Resume cannot bypass an approval', () => {
    expect(transition('running', 'pause')).toBe('needs_attention');
    expect(canResume('needs_attention', 'sidebar_closed')).toBe(true);
    expect(transition('needs_attention', 'resume', 'sidebar_closed')).toBe('running');
    const others: AttentionCategory[] = ['approval', 'information', 'dialog', 'manual_step', 'uncertain_outcome'];
    for (const c of others) {
      expect(canResume('needs_attention', c), c).toBe(false);
      // The transition itself refuses, so a caller that skips canResume still cannot skip the approval.
      expect(transition('needs_attention', 'resume', c), c).toBeNull();
    }
    expect(canResume('needs_attention')).toBe(false);
    expect(canResume('needs_attention', null)).toBe(false);
    expect(transition('needs_attention', 'resume')).toBeNull();
    expect(transition('needs_attention', 'resume', null)).toBeNull();
  });

  test('A04: a turn that ends during an external pause leaves needs_attention; a late Resume is ignored', () => {
    // Sidebar closed mid model request → pause; the model then answers without a tool call.
    expect(run('running', 'pause', 'settle')).toBe('idle');
    expect(transition('idle', 'resume', 'sidebar_closed')).toBeNull();
    expect(isActive('idle')).toBe(false);
    // Same for a verified finish recorded while paused.
    expect(run('running', 'pause', 'complete')).toBe('completed');
    expect(transition('completed', 'resume', 'sidebar_closed')).toBeNull();
    // Resume first, then the turn ends: also settles.
    expect(transition('needs_attention', 'resume', 'sidebar_closed')).toBe('running');
    expect(transition('running', 'settle')).toBe('idle');
  });

  test('browser restart marks unfinished work interrupted; finished or idle work has nothing to mark', () => {
    expect(transition('running', 'interrupt')).toBe('interrupted');
    expect(transition('needs_attention', 'interrupt')).toBe('interrupted');
    for (const s of ['idle', 'completed', 'stopped', 'failed', 'interrupted'] as const)
      expect(transition(s, 'interrupt'), s).toBeNull();
  });

  test('a second pause while paused is a no-op', () => {
    expect(transition('needs_attention', 'pause')).toBeNull();
  });
});

describe('messages (spec §3.6)', () => {
  test('A47: a message while running steers; it can never start a second turn', () => {
    expect(acceptsMessage('running')).toBe('steer');
    expect(transition('running', 'start')).toBeNull();
  });

  test('idle and completed take a follow-up; every other state rejects', () => {
    const expected: Record<SessionStatus, string> = {
      idle: 'follow_up',
      completed: 'follow_up',
      running: 'steer',
      needs_attention: 'reject',
      stopping: 'reject',
      stopped: 'reject',
      failed: 'reject',
      interrupted: 'reject',
    };
    for (const s of STATUSES) expect(acceptsMessage(s), s).toBe(expected[s]);
  });
});

test('the run slot is held exactly while running, paused, or stopping', () => {
  expect(STATUSES.filter(isActive)).toEqual(['running', 'needs_attention', 'stopping']);
});

test('Resume is offered for stopped/failed/interrupted and the sidebar-closed pause, and always leads to running', () => {
  expect(STATUSES.filter((s) => canResume(s))).toEqual(['stopped', 'failed', 'interrupted']);
  for (const s of STATUSES) if (canResume(s, 'sidebar_closed')) expect(transition(s, 'resume', 'sidebar_closed'), s).toBe('running');
  for (const s of ['idle', 'running', 'stopping', 'completed'] as const) expect(canResume(s, 'sidebar_closed'), s).toBe(false);
});

test('unknown persisted status or event fails safely', () => {
  expect(transition('bogus' as SessionStatus, 'start')).toBeNull();
  expect(transition('constructor' as SessionStatus, 'start')).toBeNull();
  expect(transition('idle', 'constructor' as SessionEvent)).toBeNull();
  expect(transition('idle', '__proto__' as SessionEvent)).toBeNull();
  expect(acceptsMessage('bogus' as SessionStatus)).toBe('reject');
  expect(canResume('bogus' as SessionStatus)).toBe(false);
});
