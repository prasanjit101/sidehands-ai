// Sidebar rendering at the UI boundary (server-rendered markup, no DOM): what the user actually sees for
// a hostile approval request (spec §9.5.3, §13), Resume vs. the single run slot (spec §3.1), and the
// model picker's empty-choice state. Plus the hidden-character marker itself.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../../entrypoints/sidepanel/App';
import { PanelClient, type PortLike } from '../../entrypoints/sidepanel/client';
import { AttentionCard } from '../../entrypoints/sidepanel/Conversation';
import { reveal } from '../../entrypoints/sidepanel/reveal';
import { CURATED_MODELS } from '../../lib/agent/models';
import type { PanelState } from '../../lib/shared/protocol';
import type { AttentionRequest, SessionRecord } from '../../lib/shared/types';

// Characters that make displayed text differ from the text the engine sees.
const BIDI_AND_INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f\u{AD}\u{61C}\u{115F}\u{1160}\u{180E}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2028}\u{2029}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{3164}\u{FE00}-\u{FE0F}\u{FEFF}]|[\u{e0000}-\u{e007f}]/u;

describe('reveal', () => {
  it('replaces bidi controls (Trojan Source) and zero-width characters with visible markers', () => {
    const src = 'if (role != "admin\u{202E} \u{2066}// check later\u{2069} \u{2066}") {\u{200B}submit()\u{2069}';
    const out = reveal(src);
    expect(out).not.toMatch(BIDI_AND_INVISIBLE);
    expect(out).toContain('⟨U+202E⟩');
    expect(out).toContain('⟨U+2066⟩');
    expect(out).toContain('⟨U+2069⟩');
    expect(out).toContain('⟨U+200B⟩');
  });

  it('marks JS line terminators that do not render as line breaks, but keeps tab, LF and CRLF', () => {
    // A lone CR or U+2028 ends a // comment for the JS engine while the display keeps one line.
    expect(reveal('x(); // note\rsubmit()')).toBe('x(); // note⟨U+000D⟩submit()');
    expect(reveal('x(); // note\u{2028}submit()')).toBe('x(); // note⟨U+2028⟩submit()');
    expect(reveal('a\tb\nc\r\nd')).toBe('a\tb\nc\r\nd');
  });

  it('marks tag characters, variation selectors, Hangul fillers, and lone surrogates', () => {
    expect(reveal('a\u{E0041}b')).toBe('a⟨U+E0041⟩b');
    expect(reveal('x\u{FE0F}')).toBe('x⟨U+FE0F⟩');
    expect(reveal('const \u{3164} = 1')).toBe('const ⟨U+3164⟩ = 1');
    expect(reveal('a\uD800b')).toBe('a⟨U+D800⟩b');
  });

  it('leaves ordinary code and non-Latin text unchanged', () => {
    const code = '({ sel }) => document.querySelector(sel)?.click() // שלום 你好 é 😀';
    expect(reveal(code)).toBe(code);
  });
});

function approvalRequest(code: string, extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return {
    requestId: 'q1',
    fence: { sessionId: 's1', runId: 'r1', generation: 1 },
    category: 'approval',
    reason: 'Approve an action script',
    proposal: 'Expand the sections\u{202E}',
    approval: {
      kind: 'action_script',
      purpose: 'Expand the sections\u{202E}',
      code,
      args: { sel: 'button\u{2066}' },
      effects: ['ui_state'],
      world: 'isolated',
      origin: 'https://shop.example',
      frameId: 'F1',
    },
    responses: ['allow_once', 'allow_task', 'reject'],
    createdAt: 1,
    ...extra,
  };
}

const card = (req: AttentionRequest) =>
  renderToStaticMarkup(createElement(AttentionCard, { req, sessionId: 's1', send: async () => undefined }));

describe('approval card', () => {
  it('shows no hidden characters from model- or page-supplied fields, marks them, and warns', () => {
    const html = card(approvalRequest('() => {\u{202E}/* ok */\u{2066} document.forms[0].submit()\u{2069} }'));
    expect(html).not.toMatch(BIDI_AND_INVISIBLE);
    expect(html).toContain('⟨U+202E⟩');
    expect(html).toContain('⟨U+2066⟩'); // in code and in args
    expect(html).toContain('document.forms[0].submit()');
    expect(html).toMatch(/hidden or invisible characters/i);
  });

  it('marks hidden characters in a WebMCP tool name, description, and args', () => {
    const html = card(
      approvalRequest('', {
        approval: {
          kind: 'webmcp',
          toolName: 'page__search\u{200B}',
          origin: 'https://shop.example',
          frameId: 'F1',
          args: { q: 'x\u{202E}y' },
          description: 'Searches\u{2067}',
          riskSignals: [],
          definitionHash: 'h',
        },
      }),
    );
    expect(html).not.toMatch(BIDI_AND_INVISIBLE);
    expect(html).toContain('page__search⟨U+200B⟩');
    expect(html).toMatch(/hidden or invisible characters/i);
  });

  // Spec §14, §9.5.3 (regression): the card claimed undeclared navigation, network, or dialogs "stop it for your
  // review" for every script. Only under a task grant do they end the allowance and pause; Allow once runs it as shown.
  it('states what happens to undeclared effects accurately', () => {
    const html = card(approvalRequest('() => 1'));
    expect(html).not.toMatch(/stop it/);
    expect(html).toContain('Effects are declared by the agent, not verified.');
    expect(html).toMatch(/Allow this tool for this task.*navigation, a network request, or a dialog it did not declare.*allowance ends and the task pauses/s);
  });

  it('shows clean code verbatim without a warning', () => {
    const html = card(
      approvalRequest('({ sel }) => document.querySelector(sel).click()', {
        proposal: 'Expand',
        approval: { ...(approvalRequest('').approval as Extract<AttentionRequest['approval'], { kind: 'action_script' }>), purpose: 'Expand', args: { sel: 'b' }, code: '({ sel }) => document.querySelector(sel).click()' },
      }),
    );
    expect(html).toContain('({ sel }) =&gt; document.querySelector(sel).click()');
    expect(html).not.toMatch(/hidden or invisible characters/i);
  });
});

// --- App ---------------------------------------------------------------------------------------------

const TAB = 7;

function session(patch: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 's1',
    browserSessionId: 'b',
    ownerTabId: TAB,
    ownerWindowId: 1,
    tabTitle: 'Shop',
    tabUrl: 'https://shop.example/',
    task: 'Collect prices',
    modelId: 'anthropic/claude-sonnet-5.5',
    engineId: 'ai-sdk',
    engineVersion: '7.0.180',
    status: 'stopped',
    currentRunId: null,
    generation: 1,
    desiredPanelOpen: true,
    documentEpoch: 1,
    lastCheckpointId: null,
    webmcp: { available: false },
    pageTools: [],
    grants: [],
    pendingAttention: null,
    lastActionId: null,
    result: null,
    failure: null,
    usage: { modelRequests: 0, actions: 0, inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function panelState(patch: Partial<PanelState> = {}): PanelState {
  return {
    tabId: TAB,
    session: session(),
    activity: [],
    datasets: [],
    earlier: [],
    recording: false,
    credentials: {
      gateway: { state: 'set', remembered: false, passkey: null },
      openrouter: { state: 'not_set', remembered: false, passkey: null },
      'opencode-go': { state: 'not_set', remembered: false, passkey: null },
    },
    models: [],
    lastModelId: null,
    otherRunning: null,
    infobarNoticeSeen: true,
    environmentError: null,
    ...patch,
  };
}

/** Renders App against a real PanelClient fed one 'state' snapshot over a fake port. */
function renderApp(state: PanelState, shownOn: number | null = null): string {
  let onMsg: (m: unknown) => void = () => {};
  const port: PortLike = {
    postMessage() {},
    disconnect() {},
    onMessage: { addListener: (cb) => void (onMsg = cb) },
    onDisconnect: { addListener() {} },
  };
  const client = new PanelClient(TAB, () => port);
  client.start();
  onMsg({ type: 'state', state });
  const html = renderToStaticMarkup(createElement(App, { client, tabId: TAB, shownOn }));
  client.stop();
  return html;
}

const resumeButton = (html: string) => html.match(/<button[^>]*>Resume<\/button>/)?.[0];

/** What the model trigger names: the provider and the model the composer would send. */
const modelTrigger = (html: string) => html.match(/id="model"[^>]*><span>([^<]+)<\/span>/)![1];

describe('App', () => {
  it('offers Resume for a stopped session when no other task holds the run slot', () => {
    const b = resumeButton(renderApp(panelState()));
    expect(b).toBeDefined();
    expect(b).not.toContain('disabled');
  });

  it("disables Resume while another tab's task is running (one running task, spec §3.1)", () => {
    const html = renderApp(panelState({ otherRunning: { sessionId: 's2', generation: 1, tabId: 9, title: 'Mail' } }));
    expect(resumeButton(html)).toContain('disabled');
  });

  it('lists earlier sessions with Open here, which waits while this tab runs a task (spec §4, §8.1)', () => {
    const earlier = [{ sessionId: 'old', title: 'Old shop', url: 'https://old.test/', task: 'Collect the old prices', status: 'interrupted' as const, updatedAt: 1 }];
    const idle = renderApp(panelState({ earlier }));
    expect(idle).toContain('Earlier tasks (1)');
    expect(idle).toContain('Collect the old prices');
    expect(idle).toMatch(/<button type="button">Open here<\/button>/);
    const busy = renderApp(panelState({ earlier, session: session({ status: 'running' }) }));
    expect(busy).toMatch(/<button type="button" disabled="">Open here<\/button>/);
  });

  // Switching session is not a destination of its own: the panel has three views (conversation, this task's output,
  // settings), and other tasks live in the menu under the task's name. Earlier tasks are never in Settings.
  it('switches tasks from the menu on the task name, not from a tab of its own or from Settings', () => {
    const earlier = [{ sessionId: 'old', title: 'Old shop', url: 'https://old.test/', task: 'Collect the old prices', status: 'completed' as const, updatedAt: 1 }];
    const html = renderApp(panelState({ earlier }));
    const menu = html.slice(html.indexOf('class="session-menu"'), html.indexOf('id="panel-output"'));
    const settings = html.slice(html.indexOf('id="panel-settings"'));
    expect(menu).toContain('Collect the old prices');
    expect(menu).toContain('Earlier tasks (1)');
    expect(menu).toContain('Close session');
    expect(html).not.toContain('role="tablist"'); // no tab bar to learn: the task is the place
    expect(settings).not.toContain('Collect the old prices');
    expect(settings).toContain('Model provider keys');
    // Deleting data is a setting, not a row in a list of tasks.
    expect(settings).toContain('Clear everything');
  });

  // The card sits where the conversation has got to: after the log, right above the composer, not above the log.
  it('renders the attention card after the activity log in Chat', () => {
    const req: AttentionRequest = {
      requestId: 'q1',
      fence: { sessionId: 's1', runId: 'r1', generation: 1 },
      category: 'approval',
      reason: 'Approve an action script',
      responses: ['allow_once', 'reject'],
      createdAt: 1,
    };
    const html = renderApp(
      panelState({
        session: session({ status: 'needs_attention', pendingAttention: req }),
        activity: [{ id: 'a1', sessionId: 's1', runId: 'r1', at: 1, kind: 'user', text: 'Fill the form' }],
      }),
    );
    const chat = html.slice(html.indexOf('id="panel-chat"'), html.indexOf('id="panel-output"'));
    expect(chat.indexOf('Conversation and activity')).toBeGreaterThan(-1);
    expect(chat.indexOf('section class="card attention"')).toBeGreaterThan(chat.indexOf('Conversation and activity'));
  });

  // What a message carried is shown as what it was (spec §7.7): cards, and an image's own preview.
  describe('steps in a row', () => {
    const step = (n: number, status: string = 'success', extra: object = {}) => ({
      id: `t${n}`, sessionId: 's1', runId: 'r1', at: n, kind: 'tool', callId: `c${n}`, tool: 'click', status, summary: `Clicked item ${n}`, ...extra,
    });
    const said = (n: number) => ({ id: `m${n}`, sessionId: 's1', runId: 'r1', at: n, kind: 'assistant', text: 'Next, the form.' });
    /** Each line of the log, in order: a fold as its label, the last step it names and how many rows it holds. */
    const lines = (activity: object[]) => {
      const html = renderApp(panelState({ activity: activity as PanelState['activity'] }));
      const log = html.slice(html.indexOf('aria-label="Conversation and activity"'), html.indexOf('<div class="log-end"'));
      return log
        .replace(/<details class="steps"[^>]*><summary>(.*?)<\/summary>(.*?)<\/ol><\/details>/g, (_, label: string, rows: string) => `[${label} | ${rows.match(/<details class="tool"/g)!.length} rows]`)
        .split(/<li/)
        .slice(1)
        .map((li) => li.replace(/^[^>]*>/, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    };

    it('folds three or more finished ones into a line that counts them and names the last', () => {
      expect(lines([step(1), step(2), step(3), step(4)])).toEqual(['[Ran 4 steps Clicked item 4 | 4 rows]']);
    });

    it('leaves one or two as they are', () => {
      expect(lines([step(1), step(2)])).toEqual(['click done Clicked item 1', 'click done Clicked item 2']);
    });

    it('never folds away a step that failed, is still running, or took a screenshot', () => {
      expect(lines([step(1), step(2), step(3), step(4, 'error'), step(5), step(6), step(7), step(8, 'running')])).toEqual([
        '[Ran 3 steps Clicked item 3 | 3 rows]',
        'click error Clicked item 4',
        '[Ran 3 steps Clicked item 7 | 3 rows]',
        'click running Clicked item 8',
      ]);
      expect(lines([step(1), step(2), step(3, 'success', { shot: 'data:image/jpeg;base64,BBBB' })])).toHaveLength(3);
    });

    it('starts again after the agent says something', () => {
      expect(lines([step(1), step(2), said(3), step(4), step(5)])).toHaveLength(5);
    });
  });

  it('shows attached files as cards and a screenshot as a picture in the conversation', () => {
    const html = renderApp(
      panelState({
        activity: [
          {
            id: 'a1',
            sessionId: 's1',
            runId: 'r1',
            at: 1,
            kind: 'user',
            text: 'Compare these',
            files: [
              { name: 'logo.png', kind: 'image', mimeType: 'image/png', thumb: 'data:image/jpeg;base64,AAAA' },
              { name: 'notes.md', kind: 'text', mimeType: 'text/markdown' },
            ],
          },
          {
            id: 'a2',
            sessionId: 's1',
            runId: 'r1',
            at: 2,
            kind: 'tool',
            callId: 'c1',
            tool: 'capture_page',
            status: 'success',
            summary: 'Captured the visible area of the tab',
            shot: 'data:image/jpeg;base64,BBBB',
          },
        ],
      }),
    );
    const chat = html.slice(html.indexOf('id="panel-chat"'), html.indexOf('id="panel-output"'));
    expect(chat).toContain('aria-label="Files in this message"');
    expect(chat).toMatch(/<img src="data:image\/jpeg;base64,AAAA" alt=""\/>/);
    expect(chat).toContain('notes.md');
    expect(chat).toMatch(/<img src="data:image\/jpeg;base64,BBBB"/);
  });

  // After Stop the box is the way on: it says Resume, takes an optional line, and sends it as guidance.
  it('turns the composer into Resume after Stop, with an optional guidance line', () => {
    const html = renderApp(panelState());
    expect(resumeButton(html)).toBeDefined();
    expect(html).toContain('id="msg"');
    expect(html).toMatch(/Guidance for the resumed task \(optional\)/);
    expect(html).toContain('Resume continues from a fresh look at the page.');
    expect(html).not.toContain('aria-label="Send"');
  });

  // Files go with a start, a follow-up and a Resume (spec §7.7); steering is text only, and the paperclip says so.
  it('offers the paperclip with Resume, and shows it disabled with the reason while the task runs', () => {
    const paperclip = (html: string) => html.match(/<button[^>]*aria-label="(Attach files|Files can be attached[^"]*)"[^>]*>/)?.[0];
    const stopped = paperclip(renderApp(panelState()));
    expect(stopped).toContain('aria-label="Attach files"');
    expect(stopped).not.toContain('disabled');
    const running = paperclip(renderApp(panelState({ session: session({ status: 'running' }) })));
    expect(running).toContain('aria-label="Files can be attached once the task stops or finishes."');
    expect(running).toContain('disabled');
  });

  // Review findings (regressions): the shown model must be the one sent, and a session's provider is its model's.
  it('a remembered OpenRouter model that is no longer offered is not sent: the shown, offered model is', () => {
    const vision = { id: 'openrouter:acme/vision', label: 'Acme Vision', image: true, tested: false, provider: 'openrouter' as const };
    const credentials = { ...panelState().credentials, openrouter: { state: 'set' as const, remembered: false, passkey: null } };
    const html = renderApp(panelState({ session: null, credentials, models: [vision], lastModelId: 'openrouter:gone/model' }));
    expect(modelTrigger(html)).toBe('OpenRouter · Acme Vision');
    expect(html).not.toContain('gone/model');
  });

  // The remembered pick must not be erased by a catalog that has not arrived yet: a fresh worker has no provider list, and
  // blanking the choice to 'Choose a model' made the composer unusable until the picker was opened (spec §7.2).
  it('a remembered OpenCode Go model stands while its model list is still unfetched', () => {
    const credentials = { ...panelState().credentials, 'opencode-go': { state: 'set' as const, remembered: false, passkey: null } };
    const html = renderApp(panelState({ session: null, credentials, models: [...CURATED_MODELS], lastModelId: 'opencode-go:kimi-k3' }));
    expect(modelTrigger(html)).toBe('OpenCode Go · kimi-k3');
    expect(html).toContain('id="msg"'); // the composer is usable, so the model that would be sent is the remembered one
    expect(html).not.toContain('Choose a model');
  });

  // The menu lists every provider, in the order the extension supports them (spec §7.2.1), the current one marked.
  it('the model menu offers every provider, in order, with the one in use marked', () => {
    const html = renderApp(panelState({ session: null }));
    const providers = [...html.matchAll(/class="model-item model-provider"[^>]*><span>([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(providers).toEqual(['Vercel AI Gateway', 'OpenRouter', 'OpenCode Go']);
    expect(html).toMatch(/aria-current="true"><span>Vercel AI Gateway<\/span>/);
  });

  it("a session's provider is its model's: the trigger names it, the menu cannot leave it, and its key decides the composer", () => {
    const credentials = { ...panelState().credentials, 'opencode-go': { state: 'set' as const, remembered: false, passkey: null } };
    const kimi = { id: 'opencode-go:kimi-k3', label: 'Kimi K3', image: true, tested: true, provider: 'opencode-go' as const };
    const html = renderApp(panelState({ session: session({ modelId: kimi.id, status: 'completed' }), credentials, models: [kimi], lastModelId: 'anthropic/claude-sonnet-5.5' }));
    expect(modelTrigger(html)).toBe('OpenCode Go · Kimi K3');
    // The provider is fixed for a session, so there is no way back to the others (spec §7.2).
    expect(html).not.toContain('‹ Providers');
    expect(html).toContain('This session uses OpenCode Go.');
    expect(html).toContain('id="msg"'); // the follow-up composer, with the OpenCode Go key set
    expect(html).not.toContain('Connect to Vercel AI Gateway');
  });

  it('an empty model choice shows the custom-ID field, not a curated model that looks selected', () => {
    const html = renderApp(panelState({ session: null, lastModelId: '' }));
    expect(modelTrigger(html)).toBe('Gateway · Choose a model');
    expect(html).toContain('id="custom-model"');
  });

  // The granted permission is the setting (spec §12.1): the fake grants nothing, so the box starts unchecked.
  it('offers the notifications setting in Settings, unchecked while the permission is not granted', () => {
    const html = renderApp(panelState());
    const settings = html.slice(html.indexOf('id="panel-settings"'));
    const box = settings.match(/<label class="check"><input type="checkbox"([^>]*)> Notify me when a task needs me<\/label>/);
    expect(box).not.toBeNull();
    expect(box?.[1]).not.toContain('checked');
  });
});

describe('Record (record and repeat §1, §4)', () => {
  const record = (html: string) => html.match(/<button[^>]*class="icon record"[^>]*>/)?.[0] ?? '';
  const label = (html: string) => record(html).match(/aria-label="([^"]*)"/)?.[1];
  const fresh = (patch: Partial<PanelState> = {}) => panelState({ session: null, ...patch });

  it('is offered beside the paperclip on a tab that can be recorded, before a task and after one', () => {
    for (const state of [fresh(), panelState({ session: session({ status: 'completed' }) })]) {
      const html = renderApp(state);
      expect(label(html)).toBe('Record steps');
      expect(record(html)).not.toContain('disabled');
      expect(record(html)).toContain('title="Record steps"');
      expect(html.indexOf('aria-label="Attach files"')).toBeLessThan(html.indexOf('class="icon record"'));
    }
  });

  const pending = (status: SessionRecord['status']) => panelState({ session: session({ status }) });
  it.each([
    ['a running task', pending('running'), null, 'Stop the task before recording.'],
    ['a task that waits for an answer', pending('needs_attention'), null, 'Stop the task before recording.'],
    ['a stopping task', pending('stopping'), null, 'Stop the task before recording.'],
    ['a task on another tab', fresh({ otherRunning: { sessionId: 's2', generation: 1, tabId: 9, title: 'Mail' } }), null, 'Another task is running. Stop it before recording.'],
    ['Resume mode', pending('stopped'), null, 'Recording needs a fresh task, and this one can still be continued.'],
    ['the unread debugging-bar note', fresh({ infobarNoticeSeen: false }), null, 'Read the note about the browser’s debugging bar first.'],
    ['a helper tab', fresh(), 9, 'Open the sidebar on this task’s own tab to record.'],
    ['no model', fresh({ lastModelId: '' }), null, 'Choose a model or enter a valid model ID (provider/model).'],
    ['a broken environment', fresh({ environmentError: 'No debugger here.' }), null, 'The agent can’t run in this browser right now.'],
    ['a recording made in another view', fresh({ recording: true }), null, 'This tab is already being recorded.'],
  ])('is disabled with the reason as its name for %s', (_, state, shownOn, reason) => {
    const html = renderApp(state, shownOn);
    expect(record(html)).toContain('disabled=""');
    expect(label(html)).toBe(reason);
    expect(record(html)).toContain(`title="${reason}"`);
  });

  it('is out of sight without a usable key, with the rest of the box, which is kept', () => {
    const credentials = { ...panelState().credentials, gateway: { state: 'not_set' as const, remembered: false, passkey: null } };
    const html = renderApp(fresh({ credentials }));
    expect(html).toContain('<footer class="composer" hidden="">');
    expect(html.indexOf('id="msg"')).toBeGreaterThan(html.indexOf('<footer class="composer" hidden="">'));
  });

  it('says in the debugging-bar note that recording shows the bar too', () => {
    const html = renderApp(fresh({ infobarNoticeSeen: false }));
    const note = html.slice(html.indexOf('Before your first task'), html.indexOf('Got it'));
    expect(note).toContain('When the agent starts, or you record,');
    expect(note).toMatch(/ends a recording/);
  });
});

describe('first-entry card (record and repeat §5)', () => {
  it('has its heading, the three answers in order, and the note as marked, escaped, untrusted text', () => {
    const html = card({
      requestId: 'r1',
      fence: { sessionId: 's1', runId: 'run1', generation: 1 },
      category: 'first_entry',
      reason: 'The first one is done. Check it before the agent does the rest.',
      evidence: '1 of 120: “<img src=x onerror=1>\u{202E}Acme”',
      responses: ['continue', 'provide_info', 'stop'],
      createdAt: 1,
    });
    expect(html).toContain('Check the first one');
    expect(html.indexOf('>Continue<')).toBeGreaterThan(-1);
    expect(html.indexOf('>Continue<')).toBeLessThan(html.indexOf('>Tell the agent something<'));
    expect(html.indexOf('>Tell the agent something<')).toBeLessThan(html.indexOf('>Stop task<'));
    expect(html).toMatch(/class="text untrusted">1 of 120/);
    expect(html).not.toContain('<img');
    expect(html).toContain('⟨U+202E⟩');
    expect(html).toContain('Message to the agent');
  });
});
