// Trust boundary of the service worker (spec §13): which ports may drive a session, which commands are
// accepted. Plus the per-turn host budgets (spec §11.3).
import { describe, expect, test } from 'vitest';
import { panelPortTabId, parseCommand, TurnBudget } from '../../lib/session/controller';
import { LIMITS } from '../../lib/shared/limits';

const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const PANEL = `chrome-extension://${EXT}/sidepanel.html`;
const port = (name: string, sender: { id?: string; url?: string } | undefined) => ({ name, sender });

describe('panelPortTabId', () => {
  test('accepts our sidebar page for the tab its URL names', () => {
    expect(panelPortTabId(port('panel:42', { id: EXT, url: `${PANEL}?tabId=42` }), EXT, PANEL)).toBe(42);
  });

  test.each([
    ['another tab than the page was opened for', port('panel:42', { id: EXT, url: `${PANEL}?tabId=43` })],
    ['a duplicated tabId parameter', port('panel:42', { id: EXT, url: `${PANEL}?tabId=42&tabId=43` })],
    ['no tabId in the URL', port('panel:42', { id: EXT, url: PANEL })],
    ['another extension', port('panel:42', { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', url: `${PANEL}?tabId=42` })],
    ["another extension's page with our id claimed", port('panel:42', { id: EXT, url: 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/sidepanel.html?tabId=42' })],
    ['another page of ours', port('panel:42', { id: EXT, url: `chrome-extension://${EXT}/other.html?tabId=42` })],
    ['a web page', port('panel:42', { id: EXT, url: 'https://evil.example/sidepanel.html?tabId=42' })],
    ['no sender', port('panel:42', undefined)],
    ['an unparsable sender URL', port('panel:42', { id: EXT, url: 'not a url' })],
    ['a foreign port name', port('other:42', { id: EXT, url: `${PANEL}?tabId=42` })],
    ['a non-canonical tab id', port('panel:042', { id: EXT, url: `${PANEL}?tabId=042` })],
    ['a negative tab id', port('panel:-1', { id: EXT, url: `${PANEL}?tabId=-1` })],
    ['an exponent tab id', port('panel:1e3', { id: EXT, url: `${PANEL}?tabId=1e3` })],
    ['an empty tab id', port('panel:', { id: EXT, url: `${PANEL}?tabId=` })],
  ])('rejects %s', (_, p) => {
    expect(panelPortTabId(p, EXT, PANEL)).toBeNull();
  });
});

describe('parseCommand', () => {
  test('builds a clean command from known fields only', () => {
    const r = parseCommand({ id: 'c1', type: 'start', tabId: 3, task: 'Fill the form', modelId: 'openai/gpt-6.1-sol', tabIdOverride: 9, extra: { x: 1 } });
    expect(r).toEqual({ ok: true, cmd: { id: 'c1', type: 'start', tabId: 3, task: 'Fill the form', modelId: 'openai/gpt-6.1-sol' } });
  });

  test('accepts every command type in its documented shape', () => {
    const ok = [
      { type: 'message', sessionId: 's', generation: 3, text: 'also the price' },
      { type: 'stop', sessionId: 's', generation: 3 },
      { type: 'resume', sessionId: 's', generation: 0 },
      { type: 'close', sessionId: 's', generation: 3 },
      { type: 'new_session', tabId: 1 },
      { type: 'respond', sessionId: 's', requestId: 'r', generation: 2, response: 'provide_info', text: 'blue' },
      { type: 'respond', sessionId: 's', requestId: 'r', generation: 0, response: 'allow_once' },
      { type: 'revoke_grant', sessionId: 's', grantId: 'g' },
      { type: 'credential_set', provider: 'gateway', key: 'vck_123' },
      { type: 'credential_set', provider: 'openrouter', key: 'sk-or-123', remember: { passphrase: 'correct horse' } },
      { type: 'credential_set', provider: 'gateway', key: 'vck_123', remember: { passphrase: 'correct horse', passkey: { credentialId: 'AQID', prf: 'BAUG' } } },
      { type: 'credential_unlock', provider: 'opencode-go', passphrase: 'correct horse' },
      { type: 'credential_passkey_set', provider: 'gateway', passkey: { credentialId: 'AQID', prf: 'BAUG' } },
      { type: 'credential_passkey_unlock', provider: 'gateway', prf: 'BAUG' },
      { type: 'credential_passkey_forget', provider: 'gateway' },
      { type: 'credential_lock', provider: 'gateway' },
      { type: 'credential_forget', provider: 'openrouter' },
      { type: 'list_models', provider: 'openrouter' },
      { type: 'dataset_page', datasetId: 'd', offset: 0, limit: 50 },
      { type: 'dataset_export', datasetId: 'd', format: 'csv' },
      { type: 'dataset_delete', datasetId: 'd' },
      { type: 'clear_history', tabId: 1 },
      { type: 'clear_history', tabId: 1, all: true },
      { type: 'open_session', tabId: 1, sessionId: 's' },
      { type: 'delete_session', sessionId: 's' },
      { type: 'ack_infobar_notice' },
      { type: 'diagnostics_export' },
    ];
    for (const c of ok) expect(parseCommand({ id: 'x', ...c }), c.type).toMatchObject({ ok: true, cmd: c });
  });

  test.each([
    ['null', null],
    ['an array', [{ id: 'x', type: 'stop', sessionId: 's' }]],
    ['a string', 'stop'],
    ['no id', { type: 'list_models' }],
    ['a non-string id', { id: 7, type: 'list_models' }],
    ['an oversized id', { id: 'x'.repeat(129), type: 'list_models' }],
  ])('rejects %s without echoing an id', (_, raw) => {
    expect(parseCommand(raw)).toEqual({ ok: false, id: '', error: 'Malformed command.' });
  });

  test.each([
    ['an unknown type', { type: 'eval', code: '1' }],
    ['a prototype key as type', { type: '__proto__' }],
    ['a start for a string tab id', { type: 'start', tabId: '3', task: 't', modelId: 'a/b' }],
    ['a start for a fractional tab id', { type: 'start', tabId: 1.5, task: 't', modelId: 'a/b' }],
    ['a blank task', { type: 'start', tabId: 3, task: '   ', modelId: 'a/b' }],
    ['an oversized task', { type: 'start', tabId: 3, task: 'x'.repeat(20_001), modelId: 'a/b' }],
    ['an oversized message', { type: 'message', sessionId: 's', text: 'x'.repeat(20_001) }],
    ['a passkey credential id that is not base64', { type: 'credential_passkey_set', provider: 'gateway', passkey: { credentialId: 'not a credential id!', prf: 'BAUG' } }],
    ['a passkey enrollment without a prf', { type: 'credential_passkey_set', provider: 'gateway', passkey: { credentialId: 'AQID' } }],
    ['a passkey unlock for an unknown provider', { type: 'credential_passkey_unlock', provider: 'qwen', prf: 'BAUG' }],
    ['a credential_set whose passkey is malformed', { type: 'credential_set', provider: 'gateway', key: 'k', remember: { passphrase: 'correct horse', passkey: { credentialId: 'AQID' } } }],
    ['a message without a session', { type: 'message', generation: 1, text: 'hi' }],
    ['a message without the rendered generation (spec §8.3)', { type: 'message', sessionId: 's', text: 'hi' }],
    ['a stop without the rendered generation', { type: 'stop', sessionId: 's' }],
    ['a resume with a fractional generation', { type: 'resume', sessionId: 's', generation: 1.5 }],
    ['an unknown response kind', { type: 'respond', sessionId: 's', requestId: 'r', generation: 1, response: 'approve_everything' }],
    ['a response without a generation', { type: 'respond', sessionId: 's', requestId: 'r', response: 'allow_once' }],
    ['a negative generation', { type: 'respond', sessionId: 's', requestId: 'r', generation: -1, response: 'allow_once' }],
    ['a non-string response text', { type: 'respond', sessionId: 's', requestId: 'r', generation: 1, response: 'provide_info', text: { a: 1 } }],
    ['an oversized key', { type: 'credential_set', provider: 'gateway', key: 'k'.repeat(8_193) }],
    ['remember without a passphrase', { type: 'credential_set', provider: 'gateway', key: 'k', remember: {} }],
    ['an oversized passphrase', { type: 'credential_unlock', provider: 'gateway', passphrase: 'p'.repeat(1_025) }],
    ['a key without a provider', { type: 'credential_set', key: 'k' }],
    ['a key for an unknown provider', { type: 'credential_set', provider: 'anthropic', key: 'k' }],
    ['a provider given as a prototype key', { type: 'credential_forget', provider: '__proto__' }],
    ['a model list for an unknown provider', { type: 'list_models', provider: 'openai' }],
    ['a negative dataset offset', { type: 'dataset_page', datasetId: 'd', offset: -1, limit: 10 }],
    ['a zero dataset page', { type: 'dataset_page', datasetId: 'd', offset: 0, limit: 0 }],
    ['an unknown export format', { type: 'dataset_export', datasetId: 'd', format: 'xlsx' }],
    ['a non-boolean clear-all flag', { type: 'clear_history', tabId: 1, all: 'yes' }],
    ['opening a session without a tab', { type: 'open_session', sessionId: 's' }],
    ['deleting without a session', { type: 'delete_session' }],
  ])('rejects %s and still replies to its id', (_, body) => {
    expect(parseCommand({ id: 'c9', ...body })).toEqual({ ok: false, id: 'c9', error: 'Invalid command.' });
  });

  test('a __proto__ field cannot smuggle properties into the command', () => {
    const raw = JSON.parse('{"id":"c","type":"stop","sessionId":"s","generation":2,"__proto__":{"type":"credential_forget","polluted":true}}');
    const r = parseCommand(raw);
    expect(r).toEqual({ ok: true, cmd: { id: 'c', type: 'stop', sessionId: 's', generation: 2 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('TurnBudget (spec §11.3)', () => {
  // As production drives it: every tool call starts (lib/tools wrap → activityStart), only actions are counted
  // (act → checkBudget); read tools such as inspect_page and extract never call checkBudget.
  const act = (b: TurnBudget, tool: string, args: unknown) => (b.started(tool), b.action(tool, args));

  test('the same call in a row is refused after the repeat limit; a different call resets the streak', () => {
    const b = new TurnBudget();
    for (let i = 0; i < LIMITS.identicalActionRepeats; i++) expect(act(b, 'click', { ref: 'e5' })).toBeNull();
    expect(act(b, 'click', { ref: 'e5' })).toMatchObject({ fatal: false });
    expect(act(b, 'click', { ref: 'e6' })).toBeNull();
    expect(act(b, 'click', { ref: 'e5' })).toBeNull();
  });

  test('an observation between identical actions is not a repeat (paging, scroll-until-found, A34)', () => {
    const b = new TurnBudget();
    for (let i = 0; i < LIMITS.identicalActionRepeats * 3; i++) {
      expect(act(b, 'click', { ref: 'e40' })).toBeNull(); // the same "Next" ref within an epoch
      b.started('extract');
      expect(act(b, 'scroll', { direction: 'down' })).toBeNull();
      b.started('inspect_page');
    }
  });

  test('the action budget ends the run', () => {
    const b = new TurnBudget();
    for (let i = 0; i < LIMITS.actionsPerRun; i++) expect(act(b, 'scroll', { direction: i % 2 ? 'up' : 'down' })).toBeNull();
    expect(act(b, 'scroll', { direction: 'left' })).toMatchObject({ fatal: true });
  });

  test('model requests are capped', () => {
    const b = new TurnBudget();
    for (let i = 0; i < LIMITS.modelRequestsPerRun; i++) expect(b.request()).toBe(false);
    expect(b.request()).toBe(true);
  });

  test('a run of failures asks for one replan, then fails; a success resets the count', () => {
    const b = new TurnBudget();
    const fails = (k: number) => Array.from({ length: k }, () => b.toolEnded(true)).at(-1);
    expect(fails(LIMITS.consecutiveFailures - 1)).toBeNull();
    expect(b.toolEnded(false)).toBeNull();
    expect(fails(LIMITS.consecutiveFailures - 1)).toBeNull();
    expect(b.toolEnded(true)).toBe('replan');
    expect(fails(LIMITS.consecutiveFailures - 1)).toBeNull();
    expect(b.toolEnded(true)).toBe('fail');
  });

  test('unserializable arguments still count without throwing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const b = new TurnBudget();
    expect(() => b.action('fill', cyclic)).not.toThrow();
  });
});
