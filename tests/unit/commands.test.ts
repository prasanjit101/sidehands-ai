// Slash commands at the composer's boundary: which existing panel command a typed command turns into, and what the
// user is told when it can't run. Plain functions, no DOM.

import { describe, expect, it } from 'vitest';
import { completeCommand, filterCommands, parseSlash, SLASH_COMMANDS, type SlashContext } from '../../entrypoints/sidepanel/commands';
import type { SessionStatus } from '../../lib/shared/types';

const TAB_ID = 7;

const tab = (status?: SessionStatus): SlashContext => ({
  tabId: TAB_ID,
  session: status ? { sessionId: 's1', generation: 4, status } : null,
});

describe('parseSlash', () => {
  it('leaves ordinary messages alone', () => {
    expect(parseSlash('open the docs', tab('running'))).toBeNull();
    expect(parseSlash('', tab())).toBeNull();
    expect(parseSlash('a / inside a sentence', tab())).toBeNull();
  });

  it('opens the help menu for a bare slash, /help, and /help with stray whitespace', () => {
    expect(parseSlash('/', tab())).toEqual({ kind: 'help' });
    expect(parseSlash('/help', tab('running'))).toEqual({ kind: 'help' });
    expect(parseSlash('  /help  ', tab())).toEqual({ kind: 'help' });
  });

  it('lists help, new, stop, resume, compact in that order', () => {
    expect(SLASH_COMMANDS.map((c) => c.name)).toEqual(['help', 'new', 'stop', 'resume', 'compact']);
  });

  it('/new starts a session for this tab, whether or not there is one', () => {
    const expected = { kind: 'run', command: { type: 'new_session', tabId: TAB_ID } };
    expect(parseSlash('/new', tab())).toEqual(expected);
    expect(parseSlash('/new', tab('completed'))).toEqual(expected);
  });

  it('/stop stops the active session with the generation the view rendered', () => {
    for (const status of ['running', 'needs_attention'] as SessionStatus[]) {
      expect(parseSlash('/stop', tab(status))).toEqual({ kind: 'run', command: { type: 'stop', sessionId: 's1', generation: 4 } });
    }
  });

  it('/stop says when the task is already stopping', () => {
    expect(parseSlash('/stop', tab('stopping'))).toEqual({ kind: 'error', message: 'The task is already stopping.' });
  });

  it('/stop explains when nothing is running', () => {
    const idle = { kind: 'error', message: 'No task is running on this tab.' };
    expect(parseSlash('/stop', tab('idle'))).toEqual(idle);
    expect(parseSlash('/stop', tab())).toEqual(idle);
  });

  it('/resume resumes a stopped, failed or interrupted task', () => {
    for (const status of ['stopped', 'failed', 'interrupted'] as SessionStatus[]) {
      expect(parseSlash('/resume', tab(status))).toEqual({ kind: 'run', command: { type: 'resume', sessionId: 's1', generation: 4 } });
    }
  });

  it('/resume never skips a pending approval, and says when there is nothing to resume', () => {
    const nothing = { kind: 'error', message: 'There is no stopped or failed task to resume.' };
    // A paused session is answered on its own card; Resume there would reopen the gate (spec §4.1).
    expect(parseSlash('/resume', tab('needs_attention'))).toEqual(nothing);
    expect(parseSlash('/resume', tab('running'))).toEqual(nothing);
    expect(parseSlash('/resume', tab('completed'))).toEqual(nothing);
    expect(parseSlash('/resume', tab())).toEqual(nothing);
  });

  it('/compact asks the worker to compact the conversation the view is looking at', () => {
    expect(parseSlash('/compact', tab('completed'))).toEqual({ kind: 'run', command: { type: 'compact', sessionId: 's1', generation: 4 } });
    // Matched case-insensitively, like every other command.
    expect(parseSlash('/Compact', tab('idle'))).toEqual(parseSlash('/compact', tab('idle')));
  });

  it('/compact says when there is no conversation to shrink', () => {
    expect(parseSlash('/compact', tab())).toEqual({ kind: 'error', message: 'There is no conversation to compact. Start a task first.' });
  });

  it('names an unknown command and points at /help', () => {
    const r = parseSlash('/frobnicate', tab());
    expect(r?.kind).toBe('error');
    expect(r && 'message' in r && r.message).toContain('Unknown command /frobnicate');
    expect(r && 'message' in r && r.message).toContain('/help');
  });

  it('matches the name case-insensitively and ignores arguments', () => {
    expect(parseSlash('/STOP', tab('running'))).toEqual(parseSlash('/stop', tab('running')));
    expect(parseSlash('/Stop now', tab('running'))).toEqual(parseSlash('/stop', tab('running')));
    expect(parseSlash('/Resume', tab('stopped'))).toEqual(parseSlash('/resume', tab('stopped')));
  });

  // The Resume box is a guidance line sent to the agent: text that looks like a command must stay text.
  it('treats nothing as a command while the box is Resume guidance', () => {
    for (const text of ['/stop', '/new', '/help', '/resume', '/compact', '/frobnicate']) {
      expect(parseSlash(text, { ...tab('stopped'), resume: true })).toBeNull();
    }
  });
});

describe('filterCommands', () => {
  it('lists every command for a bare slash and filters by the typed prefix', () => {
    expect(filterCommands('/').map((c) => c.name)).toEqual(['help', 'new', 'stop', 'resume', 'compact']);
    expect(filterCommands('/S').map((c) => c.name)).toEqual(['stop']);
    expect(filterCommands('/c').map((c) => c.name)).toEqual(['compact']);
    expect(filterCommands('/re').map((c) => c.name)).toEqual(['resume']);
  });

  it('shows nothing once the word is finished, or for ordinary text', () => {
    expect(filterCommands('/stop ')).toEqual([]);
    expect(filterCommands('open the docs')).toEqual([]);
    expect(filterCommands('/x')).toEqual([]);
  });
});

describe('completeCommand', () => {
  it('completes a unique prefix, and leaves a finished command to run', () => {
    expect(completeCommand('/st')).toBe('/stop ');
    expect(completeCommand('/RE')).toBe('/resume ');
    expect(completeCommand('/stop')).toBeNull();
    expect(completeCommand('/')).toBeNull(); // several matches: Enter opens the help menu instead
    expect(completeCommand('/x')).toBeNull();
  });
});
