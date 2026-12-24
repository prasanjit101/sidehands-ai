import { describe, expect, test, vi } from 'vitest';
import { capturePage, click, fill, leaveGuard, navigate, navigateHistory, pressKey, readConsole, restoreLeaveGuard, selectOption, waitFor } from '../../lib/cdp/actions';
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
    if (fn.includes('elementFromPoint')) return page.hits?.[objectId] ?? page.hit ?? { ok: true };
    if (fn.includes('not an editable field')) return { ok: true };
    if (fn.includes('deleteContentBackward')) return page.prep ?? { plan: 'type', kind: 'input', secret: false, beforeLen: 0 };
    if (fn.includes('fireChange')) return page.verify ?? { ok: true, length: 5, shown: 'hello', invalid: false, message: '' };
    if (fn.includes('onbeforeunload')) return page.onbeforeunload === true;
    return undefined;
  };
  // An ordinary page: the main-world window handle resolves and has no listeners.
  const defaults: Record<string, Handler> = {
    'DOM.resolveNode': (p) => ({ object: { objectId: `obj-${p.backendNodeId}` } }),
    'Runtime.callFunctionOn': (p) => {
      // Removing the leave-page guard: the page drops its beforeunload listeners and onbeforeunload (status.md A1).
      if (p.functionDeclaration.includes('removeEventListener')) {
        page.removed = p.arguments;
        const gone = new Set(p.arguments.map((a: { objectId?: string }) => a.objectId).filter(Boolean));
        const before = { listeners: page.listeners ?? [], onbeforeunload: page.onbeforeunload };
        page.listeners = before.listeners.filter((l: { type: string; handler?: { objectId: string } }) => !(l.type === 'beforeunload' && gone.has(l.handler?.objectId)));
        page.onbeforeunload = false;
        page.putBack = () => Object.assign(page, before);
        return { result: { type: 'function', objectId: 'put-back-1' } }; // the function that adds them back
      }
      if (p.objectId === 'put-back-1') return (page.putBack(), { result: {} });
      return { result: { value: pageFn(p.functionDeclaration, p.objectId, (p.arguments ?? []).map((a: { value: unknown }) => a.value)) } };
    },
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
    setGlow: () => {},
    handleDialog: async () => {},
    expectNavigation: vi.fn(),
    inFront: async () => page.inFront === true,
    userTouched: page.userTouched !== false,
    userActed: () => {},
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

  // On Linux, clicks sent through the tab's main session often never reached a cross-origin frame in a background tab,
  // yet were reported as delivered (J22b, J16b).
  describe('in a cross-origin iframe', () => {
    const inIframe = (page: Record<string, any> = {}) => {
      const f = fakeTab(
        {
          'DOM.getFrameOwner': () => ({ backendNodeId: 90 }),
          'DOM.getBoxModel': () => ({ model: { content: [300, 200, 700, 200, 700, 600, 300, 600] } }),
        },
        page,
      );
      const ref = f.refs.assign({ backendNodeId: 70, frameId: 'F1', sessionId: 'S1', epoch: 1, snapshotId: 's1', role: 'button', name: 'Pay' });
      return { f, ref, mouse: () => f.sent.filter((s) => s.method === 'Input.dispatchMouseEvent') };
    };

    test('a click goes to the frame itself, at the point as the frame measures it', async () => {
      const { f, ref, mouse } = inIframe();
      expect(await click(f.t, f.refs, { ref }, live())).toMatchObject({ status: 'success', summary: 'Clicked button "Pay" (e1)' });
      expect(mouse().map((m) => m.params.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
      expect(mouse().every((m) => m.sessionId === 'S1' && m.params.x === 150 && m.params.y === 120)).toBe(true);
    });

    test('a frame covered by something on the page around it is not clicked through', async () => {
      const { f, ref, mouse } = inIframe({ hits: { 'obj-90': { ok: false, covered: true, reason: 'it is covered by another element (div#consent)' } } });
      expect(await click(f.t, f.refs, { ref }, live())).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('div#consent') });
      expect(mouse()).toEqual([]);
    });
  });

  test('stale and invented refs dispatch nothing (A11, A12)', async () => {
    const f = fakeTab();
    const btn = f.ref('button', 'Buy');
    (f.t as { documentEpoch: number }).documentEpoch = 2;
    expect(await click(f.t, f.refs, { ref: btn }, live())).toMatchObject({ status: 'stale_reference' });
    expect(await click(f.t, f.refs, { ref: 'button.buy' }, live())).toMatchObject({ status: 'not_found' });
    expect(f.methods()).not.toContain('Input.dispatchMouseEvent');
  });

  // A12, spec §9.3: a ref inside a frame whose document changed (iframe navigation), or whose OOPIF child session went
  // away (process swap, frame removed), is stale: re-observe, never a guessed click.
  test('a ref in a frame that navigated or whose child session is gone is stale, and nothing is dispatched (A12)', async () => {
    const gone = fakeTab({
      'DOM.resolveNode': (_p, sid) => {
        if (sid === 'S1') throw new Error('Unknown CDP session for this tab');
        return { object: { objectId: 'obj-x' } };
      },
    });
    const inOopif = gone.refs.assign({ backendNodeId: 70, frameId: 'F1', sessionId: 'S1', epoch: 1, snapshotId: 's1', role: 'button', name: 'Pay' });
    expect(await click(gone.t, gone.refs, { ref: inOopif }, live())).toMatchObject({ status: 'stale_reference' });

    const navigated = fakeTab({
      'DOM.resolveNode': () => {
        throw new Error('No node with given id found');
      },
    });
    const inFrame = navigated.refs.assign({ backendNodeId: 71, frameId: 'F2', epoch: 1, snapshotId: 's1', role: 'button', name: 'Pay' });
    expect(await click(navigated.t, navigated.refs, { ref: inFrame }, live())).toMatchObject({ status: 'stale_reference' });
    for (const f of [gone, navigated]) expect(f.methods().filter((m) => m.startsWith('Input.'))).toEqual([]);
  });

  test.each([
    ['empty', ''],
    ['only spaces', ' \u00a0\n '],
    ['too long', 'x'.repeat(201)],
    ['not a string', 7],
  ])('click text that is %s is refused and nothing is sent', async (_, text) => {
    const f = fakeTab();
    const out = await click(f.t, f.refs, { ref: f.ref('table', 'Orders'), text: text as string }, live());
    expect(out).toMatchObject({ status: 'invalid_input' });
    expect(f.sent).toEqual([]);
  });

  test('click by text on a stale region searches and clicks nothing', async () => {
    const f = fakeTab();
    const table = f.ref('table', 'Orders');
    (f.t as { documentEpoch: number }).documentEpoch = 2;
    expect(await click(f.t, f.refs, { ref: table, text: 'Acme' }, live())).toMatchObject({ status: 'stale_reference' });
    expect(f.sent).toEqual([]);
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

  // Spec §9.2 "observe the relevant resulting state" (regression): a click that loads another page returned 250 ms after
  // the press, so the next inspect_page could read the page being left and hand out refs that go stale on commit.
  test('a click that loads another page returns once the new page has loaded', async () => {
    const f = fakeTab({
      'Input.dispatchMouseEvent': (p) => {
        if (p.type !== 'mouseReleased') return {};
        f.emit('Page.frameRequestedNavigation', { frameId: 'MAIN', url: 'https://shop.test/next', disposition: 'currentTab' });
        setTimeout(() => {
          (f.t as { url: string }).url = 'https://shop.test/next';
          f.emit('Page.frameNavigated', { frame: { id: 'MAIN', loaderId: 'L2' } });
        }, 400);
        setTimeout(() => f.emit('Page.lifecycleEvent', { frameId: 'MAIN', loaderId: 'L2', name: 'load' }), 700);
        return {};
      },
    });
    const out = await click(f.t, f.refs, { ref: f.ref('link', 'Next') }, live());
    expect(out).toMatchObject({ status: 'success', evidence: 'the page navigated to https://shop.test/next; load event fired' });
  });

  test('a requested page that never arrives ends the wait after the commit window and says so', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeTab({
        'Input.dispatchMouseEvent': (p) => (p.type === 'mouseReleased' && f.emit('Page.frameRequestedNavigation', { frameId: 'MAIN', url: 'https://shop.test/report.pdf', disposition: 'currentTab' }), {}),
      });
      const pending = click(f.t, f.refs, { ref: f.ref('link', 'Report') }, live());
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await pending).toMatchObject({
        status: 'success',
        evidence: 'navigation requested to https://shop.test/report.pdf; the new page had not arrived after 5 s',
      });
    } finally {
      vi.useRealTimers();
    }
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
  test('Enter that submits a form returns once the resulting page has loaded (regression)', async () => {
    const f = fakeTab({
      'Input.dispatchKeyEvent': (p) => {
        if (p.type !== 'keyDown') return {};
        f.emit('Page.frameRequestedNavigation', { frameId: 'MAIN', url: 'https://shop.test/search?q=tea', disposition: 'currentTab' });
        setTimeout(() => {
          (f.t as { url: string }).url = 'https://shop.test/search?q=tea';
          f.emit('Page.frameNavigated', { frame: { id: 'MAIN', loaderId: 'L3' } });
          f.emit('Page.lifecycleEvent', { frameId: 'MAIN', loaderId: 'L3', name: 'load' });
        }, 400);
        return {};
      },
    });
    const out = await pressKey(f.t, f.refs, { key: 'Enter' }, live());
    expect(out).toMatchObject({ status: 'success', evidence: expect.stringMatching(/^the page navigated to https:\/\/shop\.test\/search\?q=tea; load event fired/) });
  });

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

  // A link's destination in the snapshot is a path on the page's own origin (spec §9.1); navigate opens it in place.
  test('a path is opened relative to the current page, and other schemes are still refused', async () => {
    const f = fakeTab({ 'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }) });
    await navigate(f.t, { url: '/search?page=2' }, live());
    expect(f.sent.find((s) => s.method === 'Page.navigate')?.params.url).toBe('https://shop.test/search?page=2');
    for (const url of ['javascript:alert(1)', '//', 'data:text/html,x']) expect(await navigate(f.t, { url }, live())).toMatchObject({ status: 'invalid_input' });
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

  // Chrome shows a beforeunload prompt only on a page with sticky user activation (probed on Chromium 158: no gesture,
  // or script without one, never prompts; a CDP click, key, or insertText does). A navigation from a guarded page that
  // nobody interacted with therefore cannot bring the tab forward, and is sent (status.md V2).
  const isolated = (active: unknown) => ({
    'Page.createIsolatedWorld': () => ({ executionContextId: 77 }),
    'Runtime.evaluate': (p: any) =>
      p.contextId === 77 ? { result: { value: active } } : p.expression === 'window' ? { result: { type: 'object', objectId: 'window-1' } } : {},
    'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }),
    'Page.navigateToHistoryEntry': () => Promise.reject(new Error('net::ERR_ABORTED')), // sent, then ends at once
    'Page.getNavigationHistory': () => history,
  });

  test('navigate and history leave a guarded page that was never interacted with: Chrome shows no prompt there', async () => {
    const f = fakeTab(isolated(false), guarded);
    expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).not.toMatchObject({ status: 'needs_attention' });
    await navigateHistory(f.t, { action: 'back' }, live());
    expect(dispatched(f)).toEqual(['Page.navigate', 'Page.navigateToHistoryEntry']);
    const read = f.sent.find((s) => s.params?.contextId === 77);
    expect(read?.params).toMatchObject({ expression: 'navigator.userActivation.hasBeenActive', returnByValue: true });
    expect(read?.params.userGesture).not.toBe(true); // reading it must not grant it
  });

  test('activation is read only where the page cannot fake it; unknown or true still pauses', async () => {
    for (const handlers of [isolated(true), isolated('yes'), { ...isolated(false), 'Page.createIsolatedWorld': () => ({}) }]) {
      const f = fakeTab(handlers, guarded);
      expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
      expect(dispatched(f)).toEqual([]);
      // Never the page's own world, where navigator.userActivation can be redefined.
      expect(f.sent.filter((s) => s.method === 'Runtime.evaluate' && /userActivation/.test(s.params.expression) && s.params.contextId !== 77)).toEqual([]);
    }
  });

  test("a leaving click on such a page still pauses: the click's own gesture lets the prompt show", async () => {
    const f = fakeTab(isolated(false), { ...guarded, hit: { ok: true, navigates: true } });
    expect(await click(f.t, f.refs, { ref: f.ref('link', 'Next page') }, live())).toMatchObject(paused);
    expect(dispatched(f)).toEqual([]);
  });

  // status.md A1: a page nobody but the agent touched since the attach holds none of the user's input. Its guard is
  // removed and the page is left in the background: no prompt, so no pause and no focus change.
  describe('a page only the agent touched', () => {
    const agentOnly = () => {
      const page: Record<string, any> = {
        userTouched: false,
        hit: { ok: true, navigates: true },
        onbeforeunload: true,
        listeners: [
          { type: 'beforeunload', useCapture: true, handler: { objectId: 'h-1' } },
          { type: 'click', useCapture: false, handler: { objectId: 'h-2' } },
        ],
      };
      return { f: fakeTab({ 'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }) }, page), page };
    };

    test('navigate and a leaving click remove its beforeunload guard, then leave without a pause', async () => {
      const nav = agentOnly();
      expect(await navigate(nav.f.t, { url: 'https://shop.test/next' }, live())).not.toMatchObject({ status: 'needs_attention' });
      expect(dispatched(nav.f)).toEqual(['Page.navigate']);
      expect(nav.page.removed).toEqual([{ objectId: 'h-1' }, { value: true }]); // only the beforeunload listener, as registered
      const tap = agentOnly();
      expect(await click(tap.f.t, tap.f.refs, { ref: tap.f.ref('link', 'Next page') }, live())).not.toMatchObject({ status: 'needs_attention' });
      expect(dispatched(tap.f)).toContain('Input.dispatchMouseEvent');
    });

    // Review finding: a step that stays on the page (an in-app link, a failed submit, a 204) must not leave it unguarded
    // for the rest of its life; the user may keep working there.
    test('the guard is put back after a step that stayed on the page, and not after one that left it', async () => {
      const stay = agentOnly();
      await navigate(stay.f.t, { url: 'https://shop.test/next' }, live()); // the navigation fails: same document
      await restoreLeaveGuard(stay.f.t);
      expect(stay.page.listeners.map((l: { type: string }) => l.type)).toEqual(['beforeunload', 'click']);
      expect(stay.page.onbeforeunload).toBe(true);
      expect(stay.f.methods()).toContain('Runtime.releaseObjectGroup');

      const left = agentOnly();
      await navigate(left.f.t, { url: 'https://shop.test/next' }, live());
      (left.f.t as { documentEpoch: number }).documentEpoch = 2; // a new document: the old one's guard went with it
      await restoreLeaveGuard(left.f.t);
      expect(left.page.listeners.map((l: { type: string }) => l.type)).toEqual(['click']);
      expect(left.f.methods()).toContain('Runtime.releaseObjectGroup');
    });

    test('a guard that cannot be removed still pauses, and nothing is sent', async () => {
      const f = fakeTab({}, { ...guarded, userTouched: false }); // no handler object to remove
      expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
      expect(dispatched(f)).toEqual([]);
    });
  });

  test('a page touched before the attach keeps its guard: nothing is removed and the run pauses', async () => {
    const f = fakeTab({}, { userTouched: true, listeners: [{ type: 'beforeunload', useCapture: false, handler: { objectId: 'h-1' } }] });
    expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
    expect(dispatched(f)).toEqual([]);
    expect(f.sent.filter((s) => /removeEventListener/.test(s.params?.functionDeclaration ?? ''))).toEqual([]);
  });

  test('a window.onbeforeunload property alone also counts as a guard', async () => {
    const f = fakeTab({}, { onbeforeunload: true });
    expect(await navigate(f.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
    expect(dispatched(f)).toEqual([]);
  });

  // Spec §3.2, Phase 0 P8: the guard exists because showing the prompt ACTIVATES a background tab. A tab the user is
  // already looking at has nothing to bring forward, so it is left; a real prompt is answered on the dialog card.
  test('a guarded page is left when its tab is already in front, and only then', async () => {
    const front = fakeTab({ 'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }) }, { ...guarded, inFront: true });
    expect(await navigate(front.t, { url: 'https://shop.test/next' }, live())).toMatchObject({ status: 'error' });
    expect(dispatched(front)).toContain('Page.navigate');
    const behind = fakeTab({}, guarded);
    expect(await navigate(behind.t, { url: 'https://shop.test/next' }, live())).toMatchObject(paused);
    expect(dispatched(behind)).toEqual([]);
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

  // Regression (security review): a page that makes the check fail (a busy main thread times it out) must not get a
  // leaving click or Enter dispatched past its own leave-page guard; the prompt would activate A (spec §3.2, A14).
  test('a leaving click or Enter is not dispatched when the guard check itself fails', async () => {
    const broken = { 'DOMDebugger.getEventListeners': () => Promise.reject(new Error('boom')) };
    const unchecked = { status: 'needs_attention', data: { reason: 'beforeunload', checked: false } };
    const f = fakeTab(broken, { hit: { ok: true, navigates: true } });
    expect(await click(f.t, f.refs, { ref: f.ref('link', 'Next page') }, live())).toMatchObject(unchecked);
    expect(dispatched(f)).toEqual([]);

    const doc = new Doc();
    const link = doc.el('A', { href: '/list?page=2' });
    const k = fakeTab(broken, { nodes: { 50: link }, doc });
    expect(await pressKey(k.t, k.refs, { key: 'Enter', ref: k.ref('link', 'x', 50) }, live())).toMatchObject(unchecked);
    expect(dispatched(k)).toEqual([]);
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
    expect(await leaveGuard(fakeTab({}, guarded).t, live(), false, 'Page tool')).toMatchObject(paused);
    expect(await leaveGuard(fakeTab().t, live(), true, 'Action script')).toBeUndefined();
    const broken = { 'DOMDebugger.getEventListeners': () => Promise.reject(new Error('boom')) };
    expect(await leaveGuard(fakeTab(broken).t, live(), false, 'Page tool')).toBeUndefined();
    expect(await leaveGuard(fakeTab(broken).t, live(), true, 'Page tool')).toMatchObject({ status: 'needs_attention', data: { checked: false } });
  });
});

// Spec §11.1, A18: an outcome reached after input or navigation was sent says so, so the journal records "may have
// happened" instead of a clean failure that recovery could repeat.
describe('dispatched flag on failures after sending (regression, spec §11.1)', () => {
  const gone = () => Promise.reject(new Error('No node with given id found'));

  test('a click or key press that fails after its input was sent is marked dispatched; one that fails before is not', async () => {
    const pressed = fakeTab({ 'Input.dispatchMouseEvent': (p) => (p.type === 'mouseReleased' ? gone() : {}) });
    expect(await click(pressed.t, pressed.refs, { ref: pressed.ref('button', 'Pay') }, live())).toMatchObject({ status: 'stale_reference', data: { dispatched: true } });

    const moved = fakeTab({ 'Input.dispatchMouseEvent': (p) => (p.type === 'mouseMoved' ? gone() : {}) });
    const out = await click(moved.t, moved.refs, { ref: moved.ref('button', 'Pay') }, live());
    expect(out.status).toBe('stale_reference');
    expect(out.data).toBeUndefined(); // only the pointer moved: nothing was pressed
    expect(mouseTypes(moved)).toEqual(['mouseMoved']);

    const key = fakeTab({ 'Input.dispatchKeyEvent': (p) => (p.type === 'keyUp' ? Promise.reject(new Error('Target closed')) : {}) });
    expect(await pressKey(key.t, key.refs, { key: 'Enter' }, live())).toMatchObject({ status: 'error', data: { dispatched: true } });

    // The select function ran but reports it changed nothing (not a native select): not marked.
    const sel = fakeTab();
    const none = await selectOption(sel.t, sel.refs, { ref: sel.ref('combobox', 'Size'), value: 'M' }, live());
    expect(none.status).toBe('not_interactable');
    expect(none.data).toBeUndefined();
  });

  test('a navigation or reload that was sent and then failed is marked dispatched', async () => {
    const reset = fakeTab({ 'Page.navigate': () => ({ errorText: 'net::ERR_CONNECTION_RESET' }) });
    expect(await navigate(reset.t, { url: 'https://shop.test/pay' }, live())).toMatchObject({ status: 'error', data: { dispatched: true } });

    const entry = { currentIndex: 0, entries: [{ id: 1, url: 'https://shop.test/', transitionType: 'link' }] };
    const reload = fakeTab({
      'Page.getNavigationHistory': () => entry,
      'Page.reload': () => {
        (reload.t as { url: string }).url = 'chrome-error://chromewebdata/';
        reload.emit('Page.frameNavigated', { frame: { loaderId: 'L2' } });
        reload.emit('Page.lifecycleEvent', { frameId: 'MAIN', loaderId: 'L2', name: 'load' });
        return {};
      },
    });
    expect(await navigateHistory(reload.t, { action: 'reload' }, live())).toMatchObject({ status: 'error', data: { dispatched: true } });

    // Refused before sending: not marked.
    const refused = await navigateHistory(fakeTab({ 'Page.getNavigationHistory': () => entry }).t, { action: 'back' }, live());
    expect(refused.status).toBe('invalid_input');
    expect(refused.data).toBeUndefined();
  });
});

// Spec §4.1, §10: the run stops dispatching while it waits for the user. The tools layer checks the gate before calling
// an action, but a pause can begin during the action's own awaits (ref resolution, the leave-page guard, the pointer
// move); the action must then stop before it sends input or navigates.
describe('a pause that begins during the pre-dispatch checks sends nothing (regression, spec §10)', () => {
  const EFFECTS = /^(Input\.|Page\.(navigate|reload|navigateToHistoryEntry)$|DOM\.(focus|scrollIntoViewIfNeeded)$)/;
  const history = { currentIndex: 1, entries: ['a', 'b', 'c'].map((p, i) => ({ id: i + 1, url: `https://shop.test/${p}`, transitionType: 'link' })) };
  const resolve: Handler = (p) => ({ object: { objectId: `obj-${p.backendNodeId}` } });
  const noGuard: Handler = () => ({ listeners: [] });
  const moved: Handler = () => ({});

  /** The run pauses (target.dispatchOpen() turns false) while `method` is answered; effects() is what was sent after. */
  function pausingTab(method: string, answer: Handler, page: Record<string, any> = {}) {
    let open = true;
    let from = Infinity;
    const f = fakeTab(
      {
        'Page.getNavigationHistory': () => history,
        [method]: (p, sid) => {
          if (open) [open, from] = [false, f.sent.length];
          return answer(p, sid);
        },
      },
      page,
    );
    Object.assign(f.t, { dispatchOpen: () => open });
    const after = () => f.sent.slice(from);
    return {
      ...f,
      effects: () => after().map((s) => s.method).filter((m) => EFFECTS.test(m)),
      /** Page functions run after the pause, other than resolveRef's own connection check. */
      pageFns: () => after().filter((s) => s.method === 'Runtime.callFunctionOn' && !s.params.functionDeclaration.includes('isConnected')),
    };
  }

  test('ref tools stop when the pause begins while the ref is resolved', async () => {
    const tools = {
      click: (f: ReturnType<typeof pausingTab>) => click(f.t, f.refs, { ref: f.ref('button', 'Pay') }, live()),
      fill: (f: ReturnType<typeof pausingTab>) => fill(f.t, f.refs, { ref: f.ref('textbox', 'Name'), value: 'Ada' }, live()),
      select: (f: ReturnType<typeof pausingTab>) => selectOption(f.t, f.refs, { ref: f.ref('combobox', 'Size'), value: 'M' }, live()),
      key: (f: ReturnType<typeof pausingTab>) => pressKey(f.t, f.refs, { key: 'a', ref: f.ref('textbox', 'Name') }, live()),
    };
    for (const [name, run] of Object.entries(tools)) {
      const f = pausingTab('DOM.resolveNode', resolve);
      expect(await run(f), name).toMatchObject({ status: 'cancelled' });
      expect(f.effects(), name).toEqual([]);
      expect(f.pageFns(), `${name}: no page function after the pause`).toEqual([]);
    }
  });

  test('a leaving click, Enter on a link, navigate, and history stop when the pause begins during the leave-page check', async () => {
    const link = () => {
      const doc = new Doc();
      const a = doc.el('A', { href: '/page2' });
      doc.hit = a;
      return { nodes: { 50: a }, doc };
    };
    const leavingClick = pausingTab('DOMDebugger.getEventListeners', noGuard, { ...link(), hit: { ok: true, navigates: true } });
    expect(await click(leavingClick.t, leavingClick.refs, { ref: leavingClick.ref('link', 'Next', 50) }, live())).toMatchObject({ status: 'cancelled' });
    expect(leavingClick.effects()).toEqual([]);

    const enter = pausingTab('DOMDebugger.getEventListeners', noGuard, link());
    expect(await pressKey(enter.t, enter.refs, { key: 'Enter', ref: enter.ref('link', 'Next', 50) }, live())).toMatchObject({ status: 'cancelled' });
    expect(enter.effects()).toEqual([]);

    const nav = pausingTab('DOMDebugger.getEventListeners', noGuard);
    expect(await navigate(nav.t, { url: 'https://shop.test/next' }, live())).toMatchObject({ status: 'cancelled' });
    expect(nav.effects()).toEqual([]);

    for (const action of ['back', 'forward', 'reload'] as const) {
      const h = pausingTab('DOMDebugger.getEventListeners', noGuard);
      expect(await navigateHistory(h.t, { action }, live()), action).toMatchObject({ status: 'cancelled' });
      expect(h.effects(), action).toEqual([]);
    }
  });

  test('a click stops after the pointer move when the pause begins during it (like Stop, A05)', async () => {
    const f = pausingTab('Input.dispatchMouseEvent', moved);
    expect(await click(f.t, f.refs, { ref: f.ref('button', 'Pay') }, live())).toMatchObject({ status: 'cancelled' });
    expect(mouseTypes(f)).toEqual(['mouseMoved']);
  });

  test('without a pause the same calls dispatch as usual', async () => {
    const f = fakeTab();
    Object.assign(f.t, { dispatchOpen: () => true });
    expect(await click(f.t, f.refs, { ref: f.ref('button', 'Pay') }, live())).toMatchObject({ status: 'success' });
    expect(mouseTypes(f)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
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
