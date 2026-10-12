import { describe, expect, test, vi } from 'vitest';
import { capturePage, click, fill, leaveGuard, navigate, navigateHistory, pressKey, readConsole, waitFor } from '../../lib/cdp/actions';
import { RefRegistry } from '../../lib/cdp/snapshot';
import type { CdpListener, TabTarget } from '../../lib/cdp/target';

// DOM stand-ins for the page functions that decide where a click or key press leads (new tab, this tab's top-level
// document, or only a subframe). Those functions really run against them; tests may compile code, extensions never do.
class Doc {
  nodeType = 9;
  nodes: El[] = [];
  activeElement: El | null = null;
  hit: El | null = null;
  defaultView: { top?: unknown; parent?: unknown } = {};
  /** `framed`: this document is inside an iframe (window.top is another window). */
  constructor(
    public URL = 'https://shop.test/list#top',
    framed = false,
  ) {
    this.defaultView.top = this.defaultView.parent = framed ? {} : this.defaultView;
  }
  el(nodeName: string, attrs: Record<string, string> = {}, parent: El | null = null): El {
    const e = new El(this, nodeName, attrs, parent);
    this.nodes.push(e);
    return e;
  }
  querySelector(sel: string) {
    return this.nodes.find((e) => e.matches(sel)) ?? null;
  }
  getElementsByName(n: string) {
    return this.nodes.filter((e) => e.getAttribute('name') === n);
  }
  elementFromPoint() {
    return this.hit;
  }
}
class El {
  nodeType = 1;
  isConnected = true;
  constructor(
    public ownerDocument: Doc,
    public nodeName: string,
    public attrs: Record<string, string>,
    public parentElement: El | null,
  ) {}
  get parentNode() {
    return this.parentElement;
  }
  get type() {
    const t = (this.attrs.type ?? '').toLowerCase();
    return this.nodeName === 'BUTTON' ? t || 'submit' : this.nodeName === 'INPUT' ? t || 'text' : t;
  }
  get href() {
    return this.attrs.href === undefined ? '' : new URL(this.attrs.href, this.ownerDocument.URL).href;
  }
  get form(): El | null {
    let p = this.parentElement;
    while (p && p.nodeName !== 'FORM') p = p.parentElement;
    return p;
  }
  get elements() {
    return this.ownerDocument.nodes.filter((e) => e.form === this);
  }
  hasAttribute(n: string) {
    return n in this.attrs;
  }
  getAttribute(n: string) {
    return this.attrs[n] ?? null;
  }
  matches(sel: string): boolean {
    if (sel === ':disabled') return 'disabled' in this.attrs;
    return sel.split(',').some((s) => {
      const [, tag, attr] = /^(\w+)(?:\[(\w+)\])?$/.exec(s.trim()) ?? [];
      if (!tag) throw new Error(`stand-in does not support selector ${s}`);
      return this.nodeName === tag.toUpperCase() && (!attr || attr in this.attrs);
    });
  }
  closest(sel: string) {
    for (let e: El | null = this; e; e = e.parentElement) if (e.matches(sel)) return e;
    return null;
  }
  checkVisibility() {
    return true;
  }
}

// Recording fake of one tab's debugger target. Page functions are answered by what they contain, except that with
// `page.nodes` (and `page.doc`) the hit test and the key-press check really run against the stand-ins above.
type Handler = (params: any, sessionId?: string) => any;
function fakeTab(handlers: Record<string, Handler> = {}, page: Record<string, any> = {}) {
  const sent: { method: string; params: any; sessionId?: string }[] = [];
  const pageFn = (fn: string, objectId: string, args: unknown[]) => {
    if (page.nodes && /activeElement|elementFromPoint/.test(fn)) return new Function(`return (${fn});`)().apply(page.nodes[objectId.slice(4)], args);
    if (fn.includes('return this.isConnected')) return true;
    if (fn.includes('elementFromPoint')) return page.hit ?? { ok: true };
    if (fn.includes('not an editable field')) return { ok: true };
    if (fn.includes('deleteContentBackward')) return page.prep ?? { plan: 'type', kind: 'input', secret: false, beforeLen: 0 };
    if (fn.includes('fireChange')) return page.verify ?? { ok: true, length: 5, shown: 'hello', invalid: false, message: '' };
    if (fn.includes('onbeforeunload')) return page.onbeforeunload === true;
    return undefined;
  };
  // An ordinary page: the main-world window handle resolves and has no listeners.
  const defaults: Record<string, Handler> = {
    'DOM.resolveNode': (p) => ({ object: { objectId: `obj-${p.backendNodeId}` } }),
    'Runtime.callFunctionOn': (p) => ({ result: { value: pageFn(p.functionDeclaration, p.objectId, (p.arguments ?? []).map((a: { value: unknown }) => a.value)) } }),
    'Runtime.evaluate': (p) =>
      p.expression === 'window'
        ? { result: { type: 'object', objectId: 'window-1' } }
        : page.doc
          ? { result: { value: new Function('document', `return (${p.expression});`)(page.doc) } }
          : {},
    'DOMDebugger.getEventListeners': () => ({ listeners: page.listeners ?? [] }),
    'DOM.getContentQuads': () => ({ quads: [[100, 100, 200, 100, 200, 140, 100, 140]] }),
    'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } }),
  };
  const listeners = new Set<CdpListener>();
  const emit = (method: string, params: object) => [...listeners].forEach((l) => l(method, params));
  const t: TabTarget = {
    tabId: 3,
    attached: true,
    documentEpoch: 1,
    mainFrameId: 'MAIN',
    url: 'https://shop.test/',
    async send(method: string, params: any = {}, sessionId?: string) {
      sent.push({ method, params, sessionId });
      const h = handlers[method] ?? defaults[method];
      return h ? h(params, sessionId) : {};
    },
    on: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    detach: async () => {},
    handleDialog: async () => {},
    expectNavigation: vi.fn(),
    consoleEntries: () => [],
  };
  const refs = new RefRegistry();
  refs.sync(1);
  const ref = (role: string, name: string, backendNodeId = 50) =>
    refs.assign({ backendNodeId, frameId: 'MAIN', epoch: 1, snapshotId: 's1', role, name });
  return { t, sent, refs, ref, emit, methods: () => sent.map((s) => s.method) };
}
const live = () => new AbortController().signal;
const mouseTypes = (f: ReturnType<typeof fakeTab>) => f.sent.filter((s) => s.method === 'Input.dispatchMouseEvent').map((s) => s.params.type);
const never = () => new Promise<never>(() => {});

describe('click', () => {
  test('dispatches a left click at the element center to this tab only', async () => {
    const f = fakeTab();
    const out = await click(f.t, f.refs, { ref: f.ref('button', 'Buy') }, live());
    expect(out).toMatchObject({ status: 'success', summary: 'Clicked button "Buy" (e1)', evidence: 'no navigation or dialog observed' });
    const mouse = f.sent.filter((s) => s.method === 'Input.dispatchMouseEvent');
    expect(mouse.map((m) => m.params.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(mouse.every((m) => m.params.x === 150 && m.params.y === 120 && m.sessionId === undefined)).toBe(true);
    expect(f.methods()).not.toContain('Page.bringToFront');
  });

  test('stale and invented refs dispatch nothing (A11, A12)', async () => {
    const f = fakeTab();
    const btn = f.ref('button', 'Buy');
    (f.t as { documentEpoch: number }).documentEpoch = 2;
    expect(await click(f.t, f.refs, { ref: btn }, live())).toMatchObject({ status: 'stale_reference' });
    expect(await click(f.t, f.refs, { ref: 'button.buy' }, live())).toMatchObject({ status: 'not_found' });
    expect(f.methods()).not.toContain('Input.dispatchMouseEvent');
  });

  test('a covered element is not_interactable and nothing is clicked', async () => {
    const f = fakeTab({}, { hit: { ok: false, covered: true, reason: 'it is covered by another element (div.modal)' } });
    const out = await click(f.t, f.refs, { ref: f.ref('button', 'Buy') }, live());
    expect(out).toMatchObject({ status: 'not_interactable', hint: expect.stringContaining('overlay') });
    expect(f.methods()).not.toContain('Input.dispatchMouseEvent');
  });

  test('a new-tab link is refused with a same-tab navigate hint', async () => {
    const f = fakeTab({}, { hit: { ok: false, reason: 'the link opens a new tab, which is not supported', href: 'https://docs.test/x' } });
    const out = await click(f.t, f.refs, { ref: f.ref('link', 'Docs') }, live());
    expect(out).toMatchObject({ status: 'not_interactable', hint: 'Open it in this tab with navigate {"url": "https://docs.test/x"}.' });
    expect(f.methods()).not.toContain('Input.dispatchMouseEvent');
  });

  test('Stop during the pointer move presses nothing (regression, A05)', async () => {
    const ac = new AbortController();
    const f = fakeTab({ 'Input.dispatchMouseEvent': (p) => (p.type === 'mouseMoved' && ac.abort(), {}) });
    expect(await click(f.t, f.refs, { ref: f.ref('button', 'Buy') }, ac.signal)).toMatchObject({ status: 'cancelled' });
    expect(mouseTypes(f)).toEqual(['mouseMoved']);
  });

  test('a confirm dialog or a new tab opened by the click pauses for the user (A17)', async () => {
    const dialog = fakeTab({ 'Input.dispatchMouseEvent': (p) => (p.type === 'mouseReleased' && dialog.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' }), {}) });
    expect(await click(dialog.t, dialog.refs, { ref: dialog.ref('button', 'Delete') }, live())).toMatchObject({ status: 'needs_attention', summary: expect.stringContaining('confirm dialog') });

    const popup = fakeTab({ 'Input.dispatchMouseEvent': (p) => (p.type === 'mouseReleased' && popup.emit('Page.windowOpen', { url: 'https://ads.test/' }), {}) });
    expect(await click(popup.t, popup.refs, { ref: popup.ref('button', 'Offer') }, live())).toMatchObject({ status: 'needs_attention', data: { popupUrl: 'https://ads.test/' } });
  });

  test('Stop ends a click whose page never answers, and nothing is dispatched (regression, A21)', async () => {
    const f = fakeTab({ 'DOM.resolveNode': never });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const started = Date.now();
    expect(await click(f.t, f.refs, { ref: f.ref('button', 'Buy') }, ac.signal)).toMatchObject({ status: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(mouseTypes(f)).toEqual([]);
  });

  test('an aborted signal cancels before anything is sent', async () => {
    const f = fakeTab();
    const ac = new AbortController();
    ac.abort();
    expect(await click(f.t, f.refs, { ref: f.ref('button', 'Buy') }, ac.signal)).toMatchObject({ status: 'cancelled' });
    expect(f.sent).toEqual([]);
  });
});

describe('fill', () => {
  test('types with Input.insertText (never the clipboard) and verifies the value', async () => {
    const f = fakeTab();
    const out = await fill(f.t, f.refs, { ref: f.ref('textbox', 'Name'), value: 'hello' }, live());
    expect(out).toMatchObject({ status: 'success', evidence: expect.stringContaining('verified') });
    expect(f.sent.find((s) => s.method === 'Input.insertText')?.params).toEqual({ text: 'hello' });
    expect(f.methods().some((m) => /clipboard/i.test(m))).toBe(false);
  });

  test('never echoes a password value, even when verification fails', async () => {
    const f = fakeTab({}, {
      prep: { plan: 'type', kind: 'input', secret: true, beforeLen: 0 },
      verify: { ok: false, length: 3, shown: null, invalid: false, message: '' },
    });
    const out = await fill(f.t, f.refs, { ref: f.ref('textbox', 'Password'), value: 's3cret-pass' }, live());
    expect(out.status).toBe('uncertain');
    expect(JSON.stringify(out)).not.toContain('s3cret-pass');
  });
});

describe('press_key', () => {
  test('clipboard shortcuts are rejected before any key event', async () => {
    const f = fakeTab();
    expect(await pressKey(f.t, f.refs, { key: 'v', modifiers: ['Control'] }, live())).toMatchObject({ status: 'rejected' });
    expect(f.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  test('Enter sends keyDown with text and keyUp to this tab', async () => {
    const f = fakeTab();
    expect(await pressKey(f.t, f.refs, { key: 'Enter' }, live())).toMatchObject({ status: 'success', summary: 'Pressed Enter' });
    const keys = f.sent.filter((s) => s.method === 'Input.dispatchKeyEvent').map((s) => [s.params.type, s.params.key, s.params.text]);
    expect(keys).toEqual([['keyDown', 'Enter', '\r'], ['keyUp', 'Enter', undefined]]);
  });
});

describe('navigation', () => {
  test('non-http(s) destinations are refused without touching the tab', async () => {
    const f = fakeTab();
    for (const url of ['javascript:alert(document.cookie)', 'file:///etc/passwd', 'chrome://settings']) {
      expect(await navigate(f.t, { url }, live())).toMatchObject({ status: 'invalid_input' });
    }
    expect(f.sent).toEqual([]);
  });

  test('reload never re-submits a page produced by a form submission (regression, spec §11.2)', async () => {
    const f = fakeTab({ 'Page.getNavigationHistory': () => ({ currentIndex: 0, entries: [{ id: 1, url: 'https://shop.test/order', transitionType: 'form_submit' }] }) });
    expect(await navigateHistory(f.t, { action: 'reload' }, live())).toMatchObject({ status: 'rejected', hint: expect.stringContaining('navigate') });
    expect(f.methods()).not.toContain('Page.reload');
  });

  test('reload of an ordinary page is sent to this tab', async () => {
    const f = fakeTab({ 'Page.getNavigationHistory': () => ({ currentIndex: 0, entries: [{ id: 1, url: 'https://shop.test/', transitionType: 'link' }] }) });
    const ac = new AbortController();
    const pending = navigateHistory(f.t, { action: 'reload' }, ac.signal);
    await vi.waitFor(() => expect(f.methods()).toContain('Page.reload'));
    ac.abort();
    expect(await pending).toMatchObject({ status: 'uncertain' });
  });

  test('history navigation never lands on a non-web entry and reports bounds', async () => {
    const history = { currentIndex: 1, entries: [{ id: 1, url: 'chrome://newtab/' }, { id: 2, url: 'https://shop.test/' }] };
    const f = fakeTab({ 'Page.getNavigationHistory': () => history });
    expect(await navigateHistory(f.t, { action: 'back' }, live())).toMatchObject({ status: 'rejected' });
    expect(await navigateHistory(f.t, { action: 'forward' }, live())).toMatchObject({ status: 'invalid_input' });
    expect(f.methods()).not.toContain('Page.navigateToHistoryEntry');
  });
});

// Phase 0 P8: Chrome ACTIVATES a background tab to show a beforeunload prompt, whatever starts the navigation.
// So nothing that would leave a guarded page is dispatched; the user does that step (spec §3.2, §4, A14, A17).
describe('leave-page guard (regression, Phase 0 P8)', () => {
  const guarded = { listeners: [{ type: 'beforeunload' }] };
  const leavingMethods = ['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent'];
  const dispatched = (f: ReturnType<typeof fakeTab>) => f.methods().filter((m) => leavingMethods.includes(m));
  // The tools layer raises the manual_step card itself, so the outcome never tells the model to ask again (spec §10).
  const paused = { status: 'needs_attention', data: { reason: 'beforeunload', checked: true }, hint: expect.not.stringContaining('request_user_input') };
  const history = { currentIndex: 1, entries: [{ id: 1, url: 'https://shop.test/a', transitionType: 'link' }, { id: 2, url: 'https://shop.test/b', transitionType: 'link' }, { id: 3, url: 'https://shop.test/c', transitionType: 'link' }] };

  test('navigate and every history action stop before dispatch on a guarded page', async () => {
    const f = fakeTab({ 'Page.getNavigationHistory': () => history }, guarded);
    expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
    for (const action of ['back', 'forward', 'reload'] as const) {
      expect(await navigateHistory(f.t, { action }, live())).toMatchObject(paused);
    }
    expect(dispatched(f)).toEqual([]);
    expect(f.t.expectNavigation).not.toHaveBeenCalled();
  });

  test('the check reads the main-world window (an isolated-world handle lists nothing) and releases it', async () => {
    const f = fakeTab({}, guarded);
    await navigate(f.t, { url: 'https://shop.test/next' }, live());
    const evaluate = f.sent.find((s) => s.method === 'Runtime.evaluate');
    expect(evaluate?.params).toMatchObject({ expression: 'window', returnByValue: false });
    expect(evaluate?.params).not.toHaveProperty('contextId');
    expect(f.sent.find((s) => s.method === 'DOMDebugger.getEventListeners')?.params).toEqual({ objectId: 'window-1' });
    expect(f.sent.find((s) => s.method === 'Runtime.releaseObject')?.params).toEqual({ objectId: 'window-1' });
  });

  test('a window.onbeforeunload property alone also counts as a guard', async () => {
    const f = fakeTab({}, { onbeforeunload: true });
    expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
    expect(dispatched(f)).toEqual([]);
  });

  test('navigation fails closed when the guard cannot be checked, and Stop ends a hanging check', async () => {
    const broken = fakeTab({ 'DOMDebugger.getEventListeners': () => Promise.reject(new Error('Could not find object')) });
    const out = await navigate(broken.t, { url: 'https://shop.test/next' }, live());
    // Distinguishable from a found guard, so the card does not claim the page has one (spec §3.5).
    expect(out).toMatchObject({ status: 'needs_attention', data: { reason: 'beforeunload', checked: false }, summary: expect.stringMatching(/^Could not check/) });
    expect(dispatched(broken)).toEqual([]);

    const hung = fakeTab({ 'Runtime.evaluate': never });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const started = Date.now();
    expect(await navigate(hung.t, { url: 'https://shop.test/next' }, ac.signal)).toMatchObject({ status: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(dispatched(hung)).toEqual([]);
  });

  test('a link or submit click on a guarded page is not dispatched', async () => {
    const f = fakeTab({}, { ...guarded, hit: { ok: true, navigates: true } });
    expect(await click(f.t, f.refs, { ref: f.ref('link', 'Next page') }, live())).toMatchObject(paused);
    expect(dispatched(f)).toEqual([]);
  });

  test('clicks that do not leave the page are not held back by a guard', async () => {
    const f = fakeTab({}, guarded);
    expect(await click(f.t, f.refs, { ref: f.ref('button', 'Add to cart') }, live())).toMatchObject({ status: 'success' });
    expect(mouseTypes(f)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  test('a leaving click proceeds when the guard check itself fails (clicks fail open)', async () => {
    const f = fakeTab({ 'DOMDebugger.getEventListeners': () => Promise.reject(new Error('boom')) }, { hit: { ok: true, navigates: true } });
    expect(await click(f.t, f.refs, { ref: f.ref('link', 'Next page') }, live())).toMatchObject({ status: 'success' });
    expect(mouseTypes(f)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  test('Enter that would submit a form or follow a link is held back; Enter elsewhere is pressed', async () => {
    const doc = new Doc();
    const form = doc.el('FORM');
    const cases: [El, 'paused' | 'pressed'][] = [
      [doc.el('INPUT', { type: 'search' }, form), 'paused'],
      [doc.el('A', { href: '/list?page=2' }), 'paused'],
      [doc.el('A', { href: '#reviews' }), 'pressed'],
      [doc.el('TEXTAREA', {}, form), 'pressed'],
      [doc.el('INPUT', { type: 'text' }), 'pressed'],
    ];
    for (const [target, expected] of cases) {
      const { out, keys } = await press(target, 'Enter', { guard: true });
      expect(out).toMatchObject(expected === 'paused' ? paused : { status: 'success', summary: 'Pressed Enter' });
      expect(keys).toBe(expected === 'paused' ? 0 : 2);
    }
  });

  test('Space on a submit button is held back like Enter; Space in a text field is typed', async () => {
    const doc = new Doc();
    const form = doc.el('FORM');
    const save = await press(doc.el('BUTTON', {}, form), ' ', { guard: true });
    expect(save.out).toMatchObject(paused);
    expect(save.keys).toBe(0);
    const typed = await press(doc.el('INPUT', { type: 'text' }, form), ' ', { guard: true });
    expect(typed.out).toMatchObject({ status: 'success', summary: 'Pressed Space' });
    expect(typed.keys).toBe(2);
  });

  test('a navigation that stays inside an iframe is not held back by the top page guard (it never fires there)', async () => {
    const inner = new Doc('https://help.shop.test/a', true);
    const pane = inner.el('A', { href: '/b' });
    expect(await press(pane, 'Enter', { guard: true })).toMatchObject({ out: { status: 'success' }, keys: 2 });
    const clicked = await clickOn(pane, { guard: true });
    expect(clicked.out).toMatchObject({ status: 'success' });
    expect(clicked.mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);

    // A link that loads the top-level document from inside the frame still leaves it.
    const out = inner.el('A', { href: '/b', target: '_top' });
    expect(await press(out, 'Enter', { guard: true })).toMatchObject({ out: paused, keys: 0 });
    expect(await clickOn(out, { guard: true })).toMatchObject({ out: paused, mouse: [] });

    // A link the top document targets at one of its iframes only navigates that iframe.
    const top = new Doc();
    top.el('IFRAME', { name: 'preview' });
    expect(await clickOn(top.el('A', { href: '/page2', target: 'preview' }), { guard: true })).toMatchObject({ out: { status: 'success' } });
  });

  test('other dispatchers can run the same check (action scripts, WebMCP calls)', async () => {
    expect(await leaveGuard(fakeTab({}, guarded).t, live(), false, 'Action script')).toMatchObject(paused);
    expect(await leaveGuard(fakeTab().t, live(), true, 'Action script')).toBeUndefined();
    const broken = { 'DOMDebugger.getEventListeners': () => Promise.reject(new Error('boom')) };
    expect(await leaveGuard(fakeTab(broken).t, live(), false, 'Page tool')).toBeUndefined();
    expect(await leaveGuard(fakeTab(broken).t, live(), true, 'Page tool')).toMatchObject({ status: 'needs_attention', data: { checked: false } });
  });
});

// The click tool refuses new-tab links up front; a key press must not be a way around that: Chrome makes every child
// tab or popup the active tab (Phase 0 P8), which takes the user's focus (spec §3.2, §9.4, A17).
describe('press_key never opens a new tab (regression, Phase 0 P8)', () => {
  const refused = (hint: string | RegExp) => ({ status: 'not_interactable', summary: expect.stringContaining('new tab'), hint: typeof hint === 'string' ? hint : expect.stringMatching(hint) });

  test('Enter on a link that opens a new tab is refused with a same-tab navigate hint', async () => {
    const doc = new Doc();
    const report = doc.el('A', { href: '/report', target: '_blank' });
    expect(await press(report, 'Enter')).toMatchObject({ out: refused('Open it in this tab with navigate {"url": "https://shop.test/report"}.'), keys: 0 });
    // Also when the link only has focus (no ref): the check reads document.activeElement.
    expect(await press(report, 'Enter', { focusOnly: true })).toMatchObject({ out: refused(/navigate/), keys: 0 });

    const based = new Doc();
    based.el('BASE', { target: '_blank' });
    expect(await press(based.el('A', { href: '/docs' }), 'Enter')).toMatchObject({ out: { status: 'not_interactable' }, keys: 0 });
  });

  test('Enter or Space that submits a form into a new tab is refused', async () => {
    const doc = new Doc();
    const blank = doc.el('FORM', { target: '_blank' });
    expect(await press(doc.el('INPUT', { type: 'search' }, blank), 'Enter')).toMatchObject({ out: refused(/request_user_input/), keys: 0 });
    expect(await press(doc.el('BUTTON', {}, blank), ' ')).toMatchObject({ out: { status: 'not_interactable' }, keys: 0 });

    // Implicit submission presses the form's default button, so its formtarget counts.
    const plain = doc.el('FORM');
    const q = doc.el('INPUT', { name: 'q' }, plain);
    doc.el('BUTTON', { formtarget: '_blank' }, plain);
    expect(await press(q, 'Enter')).toMatchObject({ out: { status: 'not_interactable' }, keys: 0 });
  });

  test('Shift, Control, or Meta with Enter on a link or submit opens a new tab or window, so it is refused', async () => {
    const doc = new Doc();
    const next = doc.el('A', { href: '/list?page=2' });
    const fragment = doc.el('A', { href: '#reviews' });
    const field = doc.el('INPUT', { type: 'text' }, doc.el('FORM'));
    for (const modifier of ['Shift', 'Control', 'Meta'] as const) {
      expect(await press(next, 'Enter', { modifiers: [modifier] })).toMatchObject({ out: refused(/navigate/), keys: 0 });
      expect(await press(fragment, 'Enter', { modifiers: [modifier] })).toMatchObject({ out: { status: 'not_interactable' }, keys: 0 });
    }
    expect(await press(field, 'Enter', { modifiers: ['Shift'] })).toMatchObject({ out: refused(/without Shift/), keys: 0 });
    // Not a link or a submission: modifiers are fine.
    expect(await press(doc.el('TEXTAREA', {}, doc.el('FORM')), 'Enter', { modifiers: ['Shift'] })).toMatchObject({ out: { status: 'success' } });
  });
});

/** Presses `key` on `target` (by ref, or only focused when `focusOnly`) and counts the key events sent. */
async function press(target: El, key: string, o: { guard?: boolean; focusOnly?: boolean; modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[] } = {}) {
  const doc = target.ownerDocument;
  doc.activeElement = o.focusOnly ? target : null;
  const f = fakeTab({}, { ...(o.guard && { listeners: [{ type: 'beforeunload' }] }), nodes: { 50: target }, doc });
  const out = await pressKey(f.t, f.refs, { key, modifiers: o.modifiers, ...(!o.focusOnly && { ref: f.ref('link', 'x', 50) }) }, live());
  return { out, keys: f.methods().filter((m) => m === 'Input.dispatchKeyEvent').length };
}

/** Clicks `target` with the real hit test and returns the mouse events sent. */
async function clickOn(target: El, o: { guard?: boolean } = {}) {
  target.ownerDocument.hit = target;
  const f = fakeTab({}, { ...(o.guard && { listeners: [{ type: 'beforeunload' }] }), nodes: { 50: target } });
  const out = await click(f.t, f.refs, { ref: f.ref('link', 'x', 50) }, live());
  return { out, mouse: mouseTypes(f) };
}

describe('observation tools', () => {
  test('wait_for needs a condition and honors cancellation', async () => {
    const f = fakeTab({ 'Runtime.evaluate': () => ({ result: { value: { has: false, gone: true } } }) });
    expect(await waitFor(f.t, f.refs, {}, live())).toMatchObject({ status: 'invalid_input' });
    const ac = new AbortController();
    const pending = waitFor(f.t, f.refs, { text: 'Order confirmed', timeoutMs: 10_000 }, ac.signal);
    ac.abort();
    expect(await pending).toMatchObject({ status: 'cancelled' });
    expect(await waitFor(f.t, f.refs, { text: 'Order confirmed', timeoutMs: 0 }, live())).toMatchObject({ status: 'timeout' });
  });

  test('wait_for stays bounded when the page never answers (regression, A21)', async () => {
    const f = fakeTab({ 'Runtime.callFunctionOn': never, 'Runtime.evaluate': never });
    const ref = f.ref('button', 'Buy');
    let started = Date.now();
    expect(await waitFor(f.t, f.refs, { ref, timeoutMs: 200 }, live())).toMatchObject({ status: 'needs_attention' });
    expect(await waitFor(f.t, f.refs, { text: 'Order confirmed', timeoutMs: 200 }, live())).toMatchObject({ status: 'needs_attention' });
    expect(Date.now() - started).toBeLessThan(1_500);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    started = Date.now();
    expect(await waitFor(f.t, f.refs, { ref, timeoutMs: 10_000 }, ac.signal)).toMatchObject({ status: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('capture_page reports unsupported when this tab cannot be captured (A13)', async () => {
    const f = fakeTab({ 'Page.captureScreenshot': () => Promise.reject(new Error('Unable to capture screenshot')) });
    expect(await capturePage(f.t)).toMatchObject({ status: 'unsupported' });
    expect(f.methods()).toEqual(['Page.captureScreenshot']);
  });

  test('read_console redacts secrets and strips URL queries', () => {
    const f = fakeTab();
    f.t.consoleEntries = () => [{ level: 'error', text: 'auth failed token=abc123secret', url: 'https://api.test/v1?key=zzz', at: 1 }];
    const out = readConsole(f.t);
    expect(JSON.stringify(out)).not.toMatch(/abc123secret|zzz/);
    expect(out.data).toMatchObject({ entries: [{ level: 'error', url: 'https://api.test/v1' }] });
  });
});
