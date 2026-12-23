// Slash commands for the composer. Pure text in, an existing `PanelCommandBody` out: a command is a shortcut for a
// panel command — usually one a control already sends (spec §6.1) — never a new protocol message, and never text the
// agent sees.

import { canResume, isActive } from '../../lib/session/state';
import type { PanelCommandBody } from '../../lib/shared/protocol';
import type { SessionStatus } from '../../lib/shared/types';

export interface SlashContext {
  tabId: number;
  /** This tab's session as the snapshot shows it; null before the first task. */
  session: { sessionId: string; generation: number; status: SessionStatus } | null;
  /** The box is Resume guidance: its text is sent to the agent, so nothing typed there is a command. */
  resume?: boolean;
}

export type SlashResult =
  | { kind: 'help' }
  | { kind: 'run'; command: PanelCommandBody }
  | { kind: 'error'; message: string };

export interface SlashCommand {
  name: string;
  /** What the menu inserts, and what the user types. */
  usage: string;
  description: string;
  /** What running it does, given the snapshot the user is looking at. */
  resolve(ctx: SlashContext): SlashResult;
}

const command = (name: string, description: string, resolve: (ctx: SlashContext) => SlashResult): SlashCommand => ({
  name,
  usage: `/${name}`,
  description,
  resolve,
});

/** One table for the menu and the parser, so an entry can never be listed without also being runnable. */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  command('help', 'Show the slash commands.', () => ({ kind: 'help' })),
  command('new', 'Start a new session on this tab.', (ctx) => ({ kind: 'run', command: { type: 'new_session', tabId: ctx.tabId } })),
  command('stop', 'Stop the task running on this tab.', (ctx) => {
    if (!ctx.session || !isActive(ctx.session.status)) return { kind: 'error', message: 'No task is running on this tab.' };
    // The Stop control is disabled while stopping; the command says so instead of clearing the box for a no-op.
    if (ctx.session.status === 'stopping') return { kind: 'error', message: 'The task is already stopping.' };
    return { kind: 'run', command: { type: 'stop', sessionId: ctx.session.sessionId, generation: ctx.session.generation } };
  }),
  command('resume', 'Resume a stopped, failed or interrupted task.', (ctx) => {
    // Same rule as the Resume control: a paused session is answered on its own card, so this can't skip an approval.
    if (!ctx.session || !canResume(ctx.session.status, null)) {
      return { kind: 'error', message: 'There is no stopped or failed task to resume.' };
    }
    return { kind: 'run', command: { type: 'resume', sessionId: ctx.session.sessionId, generation: ctx.session.generation } };
  }),
  command('compact', 'Summarize the older steps of the conversation, so the next message costs less.', (ctx) => {
    // Compaction needs a live conversation: with no task on this tab there is nothing the engine could shrink.
    if (!ctx.session) return { kind: 'error', message: 'There is no conversation to compact. Start a task first.' };
    return { kind: 'run', command: { type: 'compact', sessionId: ctx.session.sessionId, generation: ctx.session.generation } };
  }),
];

/**
 * The result of a message that is a slash command, or null when the text is an ordinary message. Arguments are
 * ignored: every command takes none, so `/stop now` is `/stop`.
 */
export function parseSlash(text: string, ctx: SlashContext): SlashResult | null {
  if (ctx.resume) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const [word = ''] = trimmed.slice(1).split(/\s+/); // only the name; commands take no arguments
  const name = word.toLowerCase();
  if (name === '') return { kind: 'help' };
  const found = SLASH_COMMANDS.find((c) => c.name === name);
  return found ? found.resolve(ctx) : { kind: 'error', message: `Unknown command /${name}. Type /help.` };
}

/** The menu's entries for what is typed so far: a bare "/" lists them all, a space ends the command word. */
export function filterCommands(text: string): readonly SlashCommand[] {
  if (!text.startsWith('/') || text.includes(' ')) return [];
  const typed = text.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(typed));
}

/** What Enter should complete to, or null when the word is already a command (so Enter runs it). */
export function completeCommand(text: string, menu: readonly SlashCommand[] = filterCommands(text)): string | null {
  const typed = text.slice(1).toLowerCase();
  return menu.length === 1 && menu[0]!.name !== typed ? `${menu[0]!.usage} ` : null;
}
