import { describe, expect, test } from 'vitest';
import { click, fill, scroll } from '../../lib/cdp/actions';
import { extractContent, RefRegistry } from '../../lib/cdp/snapshot';
import type { TabTarget } from '../../lib/cdp/target';
import { LIMITS } from '../../lib/shared/limits';

// The security checks for secrets, new tabs, and fill verification live in page-side function strings that the
// driver sends with Runtime.callFunctionOn/evaluate. These tests run those real strings against small DOM stand-ins
// instead of canned answers. Tests may compile code; extension contexts never do (MV3 CSP).

class FakeEvent {
  constructor(
    public type: string,
    public init: Record<string, unknown> = {},
  ) {}
}

class El {
  nodeType = 1;
  isConnected = true;
  isContentEditable = false;
  readOnly = false;
  maxLength = -1;
  /** Simulates a framework that drops typed input. */
  swallow = false;
  parentElement: El | null = null;
  children: El[] = [];
  events: string[] = [];
  ownerDocument!: FakeDoc;
  style = { overflowX: 'visible', overflowY: 'visible' };
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 0;
  clientHeight = 0;
  scrollWidth = 0;
  clientWidth = 0;
  validationMessage = '';
  private stored = '';
  constructor(
    public nodeName: string,
    public attrs: Record<string, string> = {},
    ...kids: El[]
  ) {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
  }
  get id() {
    return this.attrs.id ?? '';
  }
  get type() {
    const t = (this.attrs.type ?? '').toLowerCase();
    return this.nodeName === 'BUTTON' ? t || 'submit' : this.nodeName === 'INPUT' ? t || 'text' : t;
  }
  get value() {
    return this.stored;
  }
  set value(v: string) {
    this.stored = String(v);
  }
  /** An open shadow root (`attach`). */
  shadowRoot: { children: El[]; host: El } | null = null;
  private shadowParent: { host: El } | null = null;
  attach(...kids: El[]): this {
    this.shadowRoot = { children: kids, host: this };
    for (const k of kids) k.shadowParent = this.shadowRoot;
    return this;
  }
  get parentNode(): El | { host: El } | null {
    return this.parentElement ?? this.shadowParent;
  }
  /** The slot that shows this element, in a shadow root. */
  assignedSlot: El | null = null;
  /** The attribute on the element or above it: `hidden` (display:none), `invisible` (visibility), `transparent` (opacity). */
  private under(attr: string): boolean {
    return attr in this.attrs || (this.parentElement?.under(attr) ?? false);
  }
  get textContent(): string {
    return this.attrs.text ?? this.children.map((c): string => c.textContent).join('');
  }
  get form(): El | null {
    let p = this.parentElement;
    while (p && p.nodeName !== 'FORM') p = p.parentElement;
    return p;
  }
  get href() {
    return this.attrs.href ? new URL(this.attrs.href, 'https://shop.test/').href : '';
  }
  /** HTMLLabelElement.control: the element named by `for`, else the first labelable descendant. */
  get control(): El | null {
    if (this.nodeName !== 'LABEL') return null;
    if (this.attrs.for) return this.ownerDocument.all().find((e) => e.id === this.attrs.for) ?? null;
    const first = (e: El): El | null => e.children.reduce<El | null>((hit, c) => hit ?? (c.nodeName === 'INPUT' ? c : first(c)), null);
    return first(this);
  }
  get validity() {
    return { valid: true };
  }
  get innerText(): string {
    // `shown`: what is rendered where it differs from the text content (inline elements run together).
    return this.attrs.shown ?? this.attrs.text ?? this.children.filter((c) => !('hidden' in c.attrs)).map((c): string => c.innerText).join('\n');
  }
  getAttribute(n: string) {
    return n in this.attrs ? this.attrs[n]! : null;
  }
  hasAttribute(n: string) {
    return n in this.attrs;
  }
  matches(sel: string): boolean {
    if (sel === ':disabled') return 'disabled' in this.attrs;
    return sel.split(',').some((s) => {
      const m = /^([a-z]+)(?:\[([a-z]+)\])?$/i.exec(s.trim());
      if (!m) throw new Error(`stand-in does not support selector ${s}`);
      return this.nodeName === m[1]!.toUpperCase() && (!m[2] || this.hasAttribute(m[2]));
    });
  }
  /** Only `img[alt]`-like selectors: the first element below that matches. */
  querySelector(sel: string): El | null {
    for (const c of this.children) {
      const hit = c.matches(sel) ? c : c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  get outerHTML(): string {
    const attrs = Object.entries(this.attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
    return `<${this.nodeName}${attrs}>${this.children.map((c): string => c.outerHTML).join('')}</${this.nodeName}>`;
  }
  closest(sel: string) {
    for (let e: El | null = this; e; e = e.parentElement) if (e.matches(sel)) return e;
    return null;
  }
  dispatchEvent(e: FakeEvent) {
    this.events.push(e.type);
    return true;
  }
  setSelectionRange() {}
  checkVisibility(o: { visibilityProperty?: boolean; opacityProperty?: boolean } = {}) {
    return !(this.under('hidden') || (o.visibilityProperty && this.under('invisible')) || (o.opacityProperty && this.under('transparent')));
  }
  getClientRects() {
    return this.under('hidden') ? [] : [this.attrs.zero === undefined ? { width: 100, height: 40 } : { width: 0, height: 0 }];
  }
  scrollBy(o: { top?: number; left?: number }) {
    this.scrollTop = Math.min(Math.max(this.scrollTop + (o.top ?? 0), 0), Math.max(0, this.scrollHeight - this.clientHeight));
  }
}

class FakeDoc {
  nodeType = 9;
  documentElement = new El('HTML');
  body = new El('BODY');
  /** What elementFromPoint returns. */
  hit: El | null = null;
  defaultView = { innerWidth: 1280, innerHeight: 800, getComputedStyle: (e: El) => e.style };
  constructor(...kids: El[]) {
    this.documentElement.children.push(this.body);
    this.body.parentElement = this.documentElement;
    for (const k of kids) {
      k.parentElement = this.body;
      this.body.children.push(k);
    }
    for (const e of this.all()) e.ownerDocument = this;
  }
  get scrollingElement() {
    return this.documentElement;
  }
  all(): El[] {
    const out: El[] = [];
    const walk = (e: El) => (out.push(e), e.children.forEach(walk));
    walk(this.documentElement);
    return out;
  }
  querySelector(sel: string) {
    return this.all().find((e) => e.matches(sel)) ?? null;
  }
  getElementsByName(n: string) {
    return this.all().filter((e) => e.getAttribute('name') === n);
  }
  elementFromPoint() {
    return this.hit;
  }
}

const compile = (src: string, doc: FakeDoc) =>
  new Function('HTMLInputElement', 'HTMLTextAreaElement', 'InputEvent', 'Event', 'document', `return (${src});`)(El, El, FakeEvent, FakeEvent, doc);
const byValue = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** A tab whose page functions really run against `doc`. `nodes` maps backendNodeId to elements. */
function pageTab(doc: FakeDoc, nodes: Record<number, El>) {
  const objects = new Map<string, unknown>();
  const mouse: string[] = [];
  /** The elements whose position was read, in order: what a pointer action aimed at. */
  const aimed: unknown[] = [];
  /** `onMouse` runs as each mouse event arrives; `guarded` gives the page a beforeunload listener. */
  const page: { onMouse?: (type: string) => void; onFound?: () => void; guarded?: boolean } = {};
  const wheels: { x: number; y: number; deltaX: number; deltaY: number }[] = [];
  let focused: El | null = null;
  const handle = (v: unknown) => {
    const id = `o${objects.size + 1}`;
    objects.set(id, v);
    return id;
  };
  const t: TabTarget = {
    tabId: 3,
    attached: true,
    documentEpoch: 1,
    mainFrameId: 'MAIN',
    url: 'https://shop.test/',
    userTouched: true,
    userActed: () => {},
    async send(method: string, p: any = {}): Promise<any> {
      switch (method) {
        case 'DOM.resolveNode':
          return { object: { objectId: handle(nodes[p.backendNodeId]) } };
        case 'Runtime.callFunctionOn':
          try {
            const v = compile(p.functionDeclaration, doc).apply(objects.get(p.objectId), (p.arguments ?? []).map((a: { value: unknown }) => a.value));
            // An element was handed back: what the page does before the next call.
            if (p.returnByValue === false) page.onFound?.();
            // Without returnByValue an object comes back as a handle and a number as itself, as over the real protocol.
            return { result: p.returnByValue === false ? (typeof v === 'object' ? (v ? { objectId: handle(v) } : {}) : { value: v }) : { value: byValue(v) } };
          } catch (e) {
            return { exceptionDetails: { text: String(e) } };
          }
        case 'Runtime.evaluate':
          // The leave-page guard check asks for the main-world window: this page has no beforeunload guard.
          if (p.returnByValue === false && p.expression === 'window') return { result: { objectId: handle({ onbeforeunload: null }) } };
          return { result: { value: byValue(compile(p.expression, doc)) } };
        case 'DOM.focus':
          focused = (p.objectId ? objects.get(p.objectId) : nodes[p.backendNodeId]) as El;
          return {};
        case 'Input.insertText':
          if (focused && !focused.swallow) {
            const v = focused.value + p.text;
            focused.value = focused.maxLength >= 0 ? v.slice(0, focused.maxLength) : v;
          }
          return {};
        case 'Input.dispatchMouseEvent':
          mouse.push(p.type);
          page.onMouse?.(p.type);
          if (p.type === 'mouseWheel') wheels.push({ x: p.x, y: p.y, deltaX: p.deltaX, deltaY: p.deltaY });
          return {};
        case 'DOM.getContentQuads':
          aimed.push(objects.get(p.objectId));
          return { quads: [[100, 100, 200, 100, 200, 140, 100, 140]] };
        case 'Page.getLayoutMetrics':
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } };
        case 'DOMDebugger.getEventListeners':
          return { listeners: page.guarded ? [{ type: 'beforeunload' }] : [] };
        default:
          return {};
      }
    },
    on: () => () => {},
    detach: async () => {},
    setGlow: () => {},
    handleDialog: async () => {},
    expectNavigation: () => {},
    inFront: async () => false,
    consoleEntries: () => [],
  };
  const refs = new RefRegistry();
  refs.sync(1);
  const ref = (backendNodeId: number, role: string, name: string) => refs.assign({ backendNodeId, frameId: 'MAIN', epoch: 1, snapshotId: 's1', role, name });
  return { t, refs, ref, mouse, wheels, aimed, page };
}
const live = () => new AbortController().signal;

describe('secret fields, decided by the page-side check', () => {
  test.each([
    ['a password', { type: 'password', name: 'pw' }],
    ['a card number', { autocomplete: 'cc-number', name: 'c1' }],
    ['an API key', { name: 'api_key' }],
    ['a token id', { id: 'session-token' }],
  ])('fill never echoes %s value, even when the page alters it', async (_, attrs) => {
    const field = new El('INPUT', attrs);
    field.maxLength = 4; // the page keeps "s3cr"
    const tab = pageTab(new FakeDoc(field), { 5: field });
    const out = await fill(tab.t, tab.refs, { ref: tab.ref(5, 'textbox', 'Secret'), value: 's3cret-pass' }, live());
    expect(out).toMatchObject({ status: 'uncertain', evidence: 'the field holds 4 chars' });
    expect(JSON.stringify(out)).not.toMatch(/s3cr/);
  });

  test('extract hides secret field values and shows ordinary ones', async () => {
    const pw = new El('INPUT', { type: 'password', name: 'pw' });
    const email = new El('INPUT', { type: 'email', name: 'email' });
    pw.value = 'hunter2';
    email.value = 'a@b.co';
    const tab = pageTab(new FakeDoc(pw, email), { 1: pw, 2: email });
    expect(await extractContent(tab.t, tab.refs, { ref: tab.ref(1, 'textbox', 'Password') })).toMatchObject({ data: { text: '[value hidden]' } });
    expect(await extractContent(tab.t, tab.refs, { ref: tab.ref(2, 'textbox', 'Email') })).toMatchObject({ data: { text: 'a@b.co' } });
  });
});

describe('fill verification', () => {
  test('a value the page constrained (maxlength, mask) is reported, not forced through the setter (regression)', async () => {
    const field = new El('INPUT', { type: 'text', name: 'nickname' });
    field.maxLength = 3;
    const tab = pageTab(new FakeDoc(field), { 5: field });
    const out = await fill(tab.t, tab.refs, { ref: tab.ref(5, 'textbox', 'Nickname'), value: 'abcdef' }, live());
    expect(out).toMatchObject({ status: 'uncertain', evidence: 'the field shows "abc"' });
    expect(field.value).toBe('abc');
  });

  test('typing that never arrived falls back to the value setter once and is verified', async () => {
    const field = new El('INPUT', { type: 'text', name: 'city' });
    field.swallow = true;
    const tab = pageTab(new FakeDoc(field), { 5: field });
    const out = await fill(tab.t, tab.refs, { ref: tab.ref(5, 'textbox', 'City'), value: 'Paris' }, live());
    expect(out).toMatchObject({ status: 'success', evidence: expect.stringContaining('value setter') });
    expect(field.value).toBe('Paris');
  });
});

describe('click: targets that would open a new tab (spec §3.2, §9.4)', () => {
  const clickIn = async (doc: FakeDoc, target: El) => {
    doc.hit = target;
    const tab = pageTab(doc, { 9: target });
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'button', 'Go') }, live());
    return { out, mouse: tab.mouse };
  };

  test('a plain link under <base target=_blank> is refused before any input (regression)', async () => {
    const link = new El('A', { href: '/docs' });
    const { out, mouse } = await clickIn(new FakeDoc(new El('BASE', { target: '_blank' }), link), link);
    expect(out).toMatchObject({ status: 'not_interactable', hint: 'Open it in this tab with navigate {"url": "https://shop.test/docs"}.' });
    expect(mouse).toEqual([]);
  });

  test('submit buttons that post into a new tab are refused (regression)', async () => {
    for (const [form, button] of [
      [new El('FORM', { target: '_blank' }), new El('BUTTON', { text: 'Pay' })],
      [new El('FORM', {}), new El('BUTTON', { formtarget: '_blank' })],
      [new El('FORM', {}), new El('INPUT', { type: 'submit', formtarget: 'receipt' })],
    ] as const) {
      form.children.push(button);
      button.parentElement = form;
      const { out, mouse } = await clickIn(new FakeDoc(form), button);
      expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('new tab') });
      expect(mouse).toEqual([]);
    }
  });

  // A file chooser takes the foreground from the user's tab (spec §3.2), and uploads need the user anyway.
  test('a label for a file input is refused before any input, like the input itself (regression)', async () => {
    const file = new El('INPUT', { type: 'file', id: 'cv' });
    const byFor = new El('LABEL', { for: 'cv', text: 'Upload your CV' });
    const span = new El('SPAN', { text: 'Attach' });
    const wrapping = new El('LABEL', {}, span, new El('INPUT', { type: 'file' }));
    for (const [doc, target] of [
      [new FakeDoc(byFor, file), byFor],
      [new FakeDoc(wrapping), span],
    ] as const) {
      const { out, mouse } = await clickIn(doc, target);
      expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('file uploads need the user') });
      expect(mouse).toEqual([]);
    }
  });

  test('same-tab targets are still clicked', async () => {
    const own = new El('A', { href: '/x', target: '_self' });
    expect((await clickIn(new FakeDoc(new El('BASE', { target: '_blank' }), own), own)).out.status).toBe('success');

    const framed = new El('A', { href: '/x', target: 'preview' });
    expect((await clickIn(new FakeDoc(framed, new El('IFRAME', { name: 'preview' })), framed)).out.status).toBe('success');

    const plain = new El('BUTTON', { type: 'button' });
    const form = new El('FORM', { target: '_blank' }, plain);
    const { out, mouse } = await clickIn(new FakeDoc(form), plain);
    expect(out.status).toBe('success');
    expect(mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});

describe('scroll without a ref', () => {
  const app = (overflowY: string) => {
    const item = new El('DIV');
    const feed = new El('MAIN', { id: 'feed' }, item);
    Object.assign(feed, { scrollHeight: 5_000, clientHeight: 700, style: { overflowX: 'hidden', overflowY } });
    const doc = new FakeDoc(feed);
    Object.assign(doc.documentElement, { scrollHeight: 800, clientHeight: 800 }); // html/body do not scroll
    doc.hit = item;
    return { doc, feed };
  };

  test('scrolls the inner region under the viewport center when the document cannot scroll (regression)', async () => {
    const { doc, feed } = app('auto');
    const tab = pageTab(doc, {});
    const out = await scroll(tab.t, tab.refs, { direction: 'down' }, live());
    expect(out).toMatchObject({ status: 'success', summary: 'Scrolled main#feed down by 560px', data: { moved: true, atEnd: false } });
    expect(feed.scrollTop).toBe(560);
    expect(tab.mouse).toEqual([]); // it scrolls natively: no wheel
  });

  // status.md F3: lists, grids, and canvases that scroll in their own wheel handler have no native scroll range, so
  // scrollBy does nothing there. The host then sends one mouse wheel over the target, and claims nothing it can't see.
  test('a page that cannot scroll natively gets one mouse wheel at the viewport center, and no claim about its end', async () => {
    const tab = pageTab(app('visible').doc, {});
    const out = await scroll(tab.t, tab.refs, { direction: 'down' }, live());
    expect(tab.wheels).toEqual([{ x: 640, y: 400, deltaX: 0, deltaY: 640 }]);
    expect(out).toMatchObject({ status: 'success', summary: expect.stringContaining('mouse wheel'), data: { scrollable: false, wheel: true } });
    expect(out.summary).not.toContain('already at the end');
    expect(out.data).not.toHaveProperty('atEnd');
    expect(out.data).not.toHaveProperty('moved'); // a wheel handler's effect is not measurable here
  });

  test('a region given by ref that cannot scroll natively gets the wheel over its own center', async () => {
    const grid = new El('DIV', { id: 'grid' });
    Object.assign(grid, { style: { overflowX: 'hidden', overflowY: 'hidden' } });
    const doc = new FakeDoc(grid);
    Object.assign(doc.documentElement, { scrollHeight: 800, clientHeight: 800 });
    doc.hit = grid;
    const tab = pageTab(doc, { 9: grid });
    const out = await scroll(tab.t, tab.refs, { ref: tab.ref(9, 'grid', 'Rows'), direction: 'up', amount: 300 }, live());
    expect(tab.wheels).toEqual([{ x: 150, y: 120, deltaX: 0, deltaY: -300 }]);
    expect(out).toMatchObject({ status: 'success', data: { wheel: true } });
  });

  // A region that clips overflowing content (overflow hidden) only moves for a user through its own wheel handler.
  // Scrolling the page around it instead would miss what the model asked for (regression, J18b).
  test('a ref that clips its content gets the wheel even when the page around it scrolls', async () => {
    const grid = new El('DIV', { id: 'grid' });
    Object.assign(grid, { scrollHeight: 3_000, clientHeight: 300, style: { overflowX: 'hidden', overflowY: 'hidden' } });
    const doc = new FakeDoc(grid);
    Object.assign(doc.documentElement, { scrollHeight: 2_000, clientHeight: 800 }); // the page itself scrolls
    doc.hit = grid;
    const tab = pageTab(doc, { 9: grid });
    const out = await scroll(tab.t, tab.refs, { ref: tab.ref(9, 'grid', 'Rows'), direction: 'down' }, live());
    expect(tab.wheels).toEqual([{ x: 150, y: 120, deltaX: 0, deltaY: 240 }]); // 80% of the grid's own height
    expect(out).toMatchObject({ status: 'success', data: { wheel: true, container: 'div#grid' } });
    expect(doc.documentElement.scrollTop).toBe(0);
    expect(grid.scrollTop).toBe(0);
  });
});

describe('click by text (record and repeat §5)', () => {
  const td = (text: string, attrs: Record<string, string> = {}) => new El('TD', { text, ...attrs });
  const tr = (...cells: El[]) => new El('TR', {}, ...cells);
  /** Clicks `text` inside `region`; the point under the pointer is `under`. */
  async function byText(region: El, text: string, under: El | null = null, doc = new FakeDoc(region)) {
    doc.hit = under;
    const tab = pageTab(doc, { 9: region });
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Secret Orders'), text }, live());
    return { out, aimed: tab.aimed, mouse: tab.mouse };
  }
  const clicked = ['mouseMoved', 'mousePressed', 'mouseReleased'];

  test.each([
    ['split over several children', () => new El('TD', {}, new El('B', { text: 'Acme' }), new El('SPAN', { text: 'Ltd' })), 'Acme Ltd'],
    ['with line breaks and non-breaking spaces', () => td('  Acme\u00a0\n\t Ltd '), 'Acme Ltd'],
    ['given with extra spaces', () => td('Acme Ltd'), ' Acme \u00a0 Ltd '],
  ])('text %s is found', async (_, make, text) => {
    const cell = make();
    const r = await byText(new El('TABLE', {}, tr(cell, td('Paid'))), text, cell);
    expect(r.out).toMatchObject({ status: 'success', summary: 'Clicked the text match in table "Secret Orders" (e1)' });
    expect(r.aimed).toEqual([cell]);
    expect(r.mouse).toEqual(clicked);
  });

  test('the same text in a cell and its only child is one match: the innermost', async () => {
    const inner = new El('SPAN', { text: 'Acme' });
    const r = await byText(new El('TABLE', {}, tr(new El('TD', {}, inner))), 'Acme', inner);
    expect(r.out.status).toBe('success');
    expect(r.aimed).toEqual([inner]);
  });

  test('a row with exactly that text, and a region that is itself the match', async () => {
    const row = tr(td('Acme'), td('Paid'));
    const inRow = await byText(new El('TABLE', {}, row, tr(td('Bolt'))), 'Acme Paid', row);
    expect(inRow.aimed).toEqual([row]);
    const self = new El('LI', { text: 'Acme' });
    expect((await byText(self, 'Acme', self)).aimed).toEqual([self]);
  });

  test('an open shadow root inside the region counts', async () => {
    const inner = new El('SPAN', { text: 'Acme' });
    const host = new El('DIV').attach(inner);
    const region = new El('SECTION', {}, host);
    const doc = new FakeDoc(region);
    inner.ownerDocument = doc;
    const r = await byText(region, 'Acme', inner, doc);
    expect(r.out.status).toBe('success');
    expect(r.aimed).toEqual([inner]);
  });

  test.each([
    ['two rows with the same text', () => [tr(td('Acme'), td('Pending')), tr(td('Bolt'), td('Pending'))], 'Pending', 'invalid_input', '2 elements'],
    ['no row with it', () => [tr(td('Acme'))], 'Bolt', 'not_found', 'no visible element'],
    ['a different case', () => [tr(td('Acme'))], 'acme', 'not_found', 'no visible element'],
    ['part of a longer text only', () => [tr(td('Acme Ltd'))], 'Acme', 'not_found', 'no visible element'],
    ['only hidden text', () => [tr(td('Acme', { hidden: '' }))], 'Acme', 'not_found', 'no visible element'],
    ['text hidden by an ancestor', () => [new El('TR', { hidden: '' }, td('Acme'))], 'Acme', 'not_found', 'no visible element'],
    ['text with visibility hidden', () => [new El('TR', { invisible: '' }, td('Acme')), tr(td('Bolt'))], 'Acme', 'not_found', 'no visible element'],
    ['fully transparent text', () => [new El('TR', { transparent: '' }, td('Acme')), tr(td('Bolt'))], 'Acme', 'not_found', 'no visible element'],
    ['text in zero-size elements only', () => [new El('TR', { zero: '' }, td('Acme', { zero: '' })), tr(td('Bolt'))], 'Acme', 'not_found', 'no visible element'],
  ] as const)('%s: an error that says so, with no page text, and no click', async (_, rows, text, status, says) => {
    const r = await byText(new El('TABLE', {}, ...rows()), text);
    expect(r.out).toMatchObject({ status, summary: expect.stringContaining(says) });
    expect(r.out.hint).toMatch(/region|ref/);
    if (status === 'not_found') expect(r.out.hint).toContain('a frame');
    expect(JSON.stringify(r.out)).not.toMatch(/Acme|Pending|Secret/);
    expect(r.mouse).toEqual([]);
  });

  test('a hidden copy does not make a visible one ambiguous', async () => {
    const cell = td('Acme');
    const r = await byText(new El('TABLE', {}, tr(td('Acme', { hidden: '' })), tr(cell)), 'Acme', cell);
    expect(r.aimed).toEqual([cell]);
  });

  test('a region too large to search is refused', async () => {
    const r = await byText(new El('TABLE', {}, ...Array.from({ length: LIMITS.clickTextMaxElements }, () => tr())), 'Acme');
    expect(r.out).toMatchObject({ status: 'invalid_input', summary: expect.stringContaining('too large'), hint: expect.stringContaining('narrower') });
    expect(r.mouse).toEqual([]);
  });

  test('the click checks apply to the element found: covered, disabled, a new tab', async () => {
    const overlay = new El('DIV', { id: 'consent' });
    const covered = await byText(new El('TABLE', {}, tr(td('Acme'))), 'Acme', overlay);
    expect(covered.out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('covered') });

    const off = await byText(new El('TABLE', {}, tr(td('Acme', { 'aria-disabled': 'true' }))), 'Acme');
    expect(off.out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('disabled') });

    const name = new El('SPAN', { text: 'Acme' });
    const link = new El('A', { href: '/acme', target: '_blank' }, name);
    const popup = await byText(new El('TABLE', {}, tr(new El('TD', {}, link))), 'Acme', name);
    expect(popup.out).toMatchObject({ status: 'not_interactable', hint: 'Open it in this tab with navigate {"url": "https://shop.test/acme"}.' });
    for (const r of [covered, off, popup]) expect(r.mouse).toEqual([]);
  });

  // Rows show buttons on hover, which applies by the time the pointer is there.
  test.each([
    ['CSS shows more at the end', 'Acme Ltd', (row: El) => void delete row.children[2]!.attrs.hidden],
    ['CSS shows more that runs into the text', 'Acme Ltd', (row: El) => void (row.attrs.shown = 'Acme LtdEdit')],
    ['a script adds text at the end', 'Acme Ltd', (row: El) => void row.children.push(td('Delete'))],
    ['a script adds text in the middle', 'Acme Ltd', (row: El) => void row.children.splice(1, 0, td('New'))],
  ])('a row where %s on hover is still pressed', async (_, text, hover) => {
    const row = tr(td('Acme'), td('Ltd'), td('Edit', { hidden: '' }));
    const doc = new FakeDoc(new El('TABLE', {}, row, tr(td('Bolt'))));
    doc.hit = row;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    // The stand-in's textContent is its cells' text, so `shown` leaves it as it was.
    tab.page.onMouse = (type) => void (type === 'mouseMoved' && hover(row));
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text }, live());
    expect(out.status).toBe('success');
    expect(tab.mouse).toEqual(clicked);
  });

  test('a reused row whose text only starts the same is not pressed', async () => {
    const cell = td('Customer 1');
    const doc = new FakeDoc(new El('TABLE', {}, tr(cell)));
    doc.hit = cell;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.onMouse = () => void (cell.attrs.text = 'Customer 17');
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: 'Customer 1' }, live());
    expect(out).toMatchObject({ status: 'stale_reference' });
    expect(out.summary).not.toContain('scrolling');
    expect(tab.mouse).toEqual(['mouseMoved']);
  });

  // Hovering can put a control under the point that was about to be pressed.
  /** Clicks the row "Acme Ltd", which holds `control`, hidden; on hover it shows, and `under` says where the point is. */
  async function hovering(control: El, o: { before?: boolean; under?: boolean } = {}) {
    control.attrs.hidden = '';
    const row = tr(td('Acme'), td('Ltd'), new El('TD', {}, control));
    const doc = new FakeDoc(new El('TABLE', {}, row));
    doc.hit = o.before ? control : row;
    if (o.before) delete control.attrs.hidden;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.guarded = true;
    tab.page.onMouse = () => {
      delete control.attrs.hidden;
      if (o.under !== false) doc.hit = control;
    };
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: o.before ? 'Acme Ltd Delete' : 'Acme Ltd' }, live());
    return { out, mouse: tab.mouse };
  }

  test.each([
    ['a button', () => new El('BUTTON', { text: 'Delete', type: 'button' })],
    ['an element with a button role', () => new El('DIV', { text: 'Delete', role: 'button' })],
    ['a same-tab link', () => new El('A', { text: 'Delete', href: '/delete' })],
    ['a new-tab link', () => new El('A', { text: 'Delete', href: '/delete', target: '_blank' })],
  ])('%s that hover puts under the pointer is not pressed', async (_, make) => {
    const { out, mouse } = await hovering(make());
    expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('a control appeared under the pointer'), hint: expect.stringContaining('name') });
    expect(mouse).toEqual(['mouseMoved']);
  });

  test('a slotted text that hover puts under the pointer, inside a button of a shadow root, is not pressed', async () => {
    const span = new El('SPAN', { text: 'Delete', hidden: '' });
    const slot = new El('SLOT');
    const button = new El('BUTTON', { type: 'button' }, slot);
    const host = new El('DIV', {}, span).attach(button);
    const row = tr(td('Acme'), td('Ltd'), new El('TD', {}, host));
    const doc = new FakeDoc(new El('TABLE', {}, row));
    button.ownerDocument = slot.ownerDocument = doc;
    span.assignedSlot = slot;
    doc.hit = row;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.onMouse = () => {
      delete span.attrs.hidden;
      doc.hit = span;
    };
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: 'Acme Ltd' }, live());
    expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('a control appeared') });
    expect(tab.mouse).toEqual(['mouseMoved']);
  });

  test('a control that hover swaps for another one under the point is not pressed', async () => {
    const link = new El('A', { text: 'Open', href: '/open' });
    const button = new El('BUTTON', { text: 'Delete', type: 'button', hidden: '' });
    const row = tr(td('Acme'), td('Ltd'), new El('TD', {}, link, button));
    const doc = new FakeDoc(new El('TABLE', {}, row));
    doc.hit = link;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.onMouse = () => {
      link.attrs.hidden = '';
      delete button.attrs.hidden;
      doc.hit = button;
    };
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: 'Acme Ltd Open' }, live());
    expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('a control appeared under the pointer') });
    expect(tab.mouse).toEqual(['mouseMoved']);
  });

  /** A row with `before` at its centre; hover puts `after` there in its place, as a page that renders again does. */
  async function swapped(before: El, after: El) {
    after.attrs.hidden = '';
    const row = tr(td('Acme'), td('Ltd'), new El('TD', {}, before, after));
    const doc = new FakeDoc(new El('TABLE', {}, row));
    doc.hit = before;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.onMouse = () => {
      before.attrs.hidden = '';
      delete after.attrs.hidden;
      doc.hit = after;
    };
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: 'Acme Ltd' }, live());
    return { out, mouse: tab.mouse };
  }
  /** An icon button: no text of its own. */
  const icon = (attrs: Record<string, string>, ...kids: El[]) => new El('BUTTON', { type: 'button', ...attrs }, ...(kids.length ? kids : [new El('SVG')]));

  test.each([
    ['aria-label', () => [icon({ 'aria-label': 'Open' }), icon({ 'aria-label': 'Delete' })]],
    ['title', () => [icon({ title: 'Open' }), icon({ title: 'Delete' })]],
    ['name', () => [icon({ name: 'open' }), icon({ name: 'delete' })]],
    ['value', () => [icon({ value: 'open' }), icon({ value: 'delete' })]],
    ['the alt of its image', () => [icon({}, new El('IMG', { alt: 'Open' })), icon({}, new El('IMG', { alt: 'Delete' }))]],
    ['markup alone', () => [icon({}, new El('SVG', { class: 'eye' })), icon({}, new El('SVG', { class: 'bin' }))]],
  ] as const)('an icon button swapped on hover for one that differs in %s is not pressed', async (_, make) => {
    const [before, after] = make();
    const { out, mouse } = await swapped(before!, after!);
    expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('a control appeared under the pointer') });
    expect(mouse).toEqual(['mouseMoved']);
  });

  test.each([
    ['with a name', { 'aria-label': 'Open' }],
    ['without one', {}],
  ])('the same icon button %s, rendered again on hover, is still pressed', async (_, attrs) => {
    const { out, mouse } = await swapped(icon({ ...attrs }), icon({ ...attrs }));
    expect(out.status).toBe('success');
    expect(mouse).toEqual(clicked);
  });

  test('a control that was under the point before the hover, or appears away from it, does not stop the click', async () => {
    const button = () => new El('BUTTON', { text: 'Delete', type: 'button' });
    for (const r of [await hovering(button(), { before: true }), await hovering(button(), { under: false })]) {
      expect(r.out.status).toBe('success');
      expect(r.mouse).toEqual(clicked);
    }
  });

  test('an entry swapped right after it was found is not clicked', async () => {
    const cell = td('Acme');
    const doc = new FakeDoc(new El('TABLE', {}, tr(cell)));
    doc.hit = cell;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.onFound = () => void (cell.attrs.text = 'Bolt');
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: 'Acme' }, live());
    expect(out).toMatchObject({ status: 'stale_reference', hint: 'Try again.' });
    expect(tab.mouse).toEqual([]);
  });

  // A virtualised list reuses its rows as it scrolls: the matched element may hold another entry by the time of the press.
  test.each([
    ['holds another text', (cell: El) => void (cell.attrs.text = 'Bolt')],
    ['is gone', (cell: El) => void (cell.isConnected = false)],
  ])('an element that %s after it was scrolled to is not pressed', async (_, change) => {
    const cell = td('Acme');
    const doc = new FakeDoc(new El('TABLE', {}, tr(cell)));
    doc.hit = cell;
    const tab = pageTab(doc, { 9: doc.body.children[0]! });
    tab.page.onMouse = () => change(cell);
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'table', 'Orders'), text: 'Acme' }, live());
    expect(out).toMatchObject({ status: 'stale_reference', summary: expect.stringContaining('changed'), hint: expect.stringContaining('again') });
    expect(tab.mouse).toEqual(['mouseMoved']);
  });
});

describe('click checks what is really under the pointer (spec §3.2, §9.2)', () => {
  /** Clicks `target` by ref; `under` is what the hit test finds at its centre. */
  async function at(target: El, under: El = target, o: { guard?: boolean; doc?: FakeDoc } = {}) {
    let top = target;
    while (top.parentElement) top = top.parentElement;
    const doc = o.doc ?? new FakeDoc(top);
    doc.hit = under;
    const tab = pageTab(doc, { 9: target });
    tab.page.guarded = o.guard;
    const out = await click(tab.t, tab.refs, { ref: tab.ref(9, 'row', 'Acme') }, live());
    return { out, mouse: tab.mouse };
  }
  const refused = async (r: ReturnType<typeof at>, reason: string) => {
    const { out, mouse } = await r;
    expect(out).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining(reason) });
    expect(mouse).toEqual([]);
    return out;
  };

  test('text inside a disabled button or an aria-disabled element is not clicked', async () => {
    for (const control of [new El('BUTTON', { disabled: '' }), new El('DIV', { 'aria-disabled': 'true' })]) {
      const label = new El('SPAN', { text: 'Save' });
      control.children.push(label);
      label.parentElement = control;
      await refused(at(label), 'it is disabled');
    }
  });

  test('the nearest element that has aria-disabled decides', async () => {
    const span = new El('SPAN', { text: 'Go' });
    new El('DIV', { 'aria-disabled': 'true' }, new El('DIV', { 'aria-disabled': 'false' }, span));
    expect((await at(span)).out.status).toBe('success');
  });

  test('links and text inside a disabled fieldset still click; its controls do not', async () => {
    const link = new El('A', { href: '/help' });
    const input = new El('INPUT', { disabled: '' });
    const set = new El('FIELDSET', { disabled: '' }, link, input);
    expect((await at(link)).out.status).toBe('success');
    await refused(at(input), 'it is disabled');
    // A card holding the fieldset, with the link at its centre.
    expect((await at(new El('DIV', {}, set), link)).out.status).toBe('success');
  });

  test('a match in a shadow root whose host sits in a link: the link decides', async () => {
    for (const [attrs, guard] of [[{ href: '/x', target: '_blank' }, false], [{ href: '/x' }, true]] as const) {
      const inner = new El('SPAN', { text: 'Acme' });
      const host = new El('DIV').attach(inner);
      const doc = new FakeDoc(new El('A', attrs, host));
      inner.ownerDocument = doc;
      const { out, mouse } = await at(inner, inner, { doc, guard });
      expect(out).toMatchObject(guard ? { status: 'needs_attention', data: { reason: 'beforeunload' } } : { status: 'not_interactable', summary: expect.stringContaining('new tab') });
      expect(mouse).toEqual([]);
    }
  });

  test('a slotted match inside a link in the shadow root: the link decides', async () => {
    const span = new El('SPAN', { text: 'Acme' });
    const slot = new El('SLOT');
    const link = new El('A', { href: '/x', target: '_blank' }, slot);
    const host = new El('DIV', {}, span).attach(link);
    const doc = new FakeDoc(host);
    link.ownerDocument = slot.ownerDocument = doc;
    span.assignedSlot = slot;
    await refused(at(span, span, { doc }), 'new tab');
  });

  /** A row whose centre is `middle` (the hit test finds it, or `deepest` inside it). */
  const row = (middle: El, deepest = middle) => at(new El('TR', {}, new El('TD', {}, middle)), deepest);

  test.each([
    ['a new-tab link', () => new El('A', { href: '/x', target: '_blank' }), 'opens a new tab'],
    ['a file input', () => new El('INPUT', { type: 'file' }), 'file uploads need the user'],
    ['a date picker', () => new El('INPUT', { type: 'date' }), 'native picker'],
    ['a native select', () => new El('SELECT'), 'native select'],
    ['a disabled button', () => new El('BUTTON', { disabled: '' }), 'it is disabled'],
  ])('a row with %s at its centre is refused', async (_, make, reason) => {
    const out = await refused(row(make()), reason);
    expect(out.summary).toContain('at its centre');
  });

  test('a row with a file label at its centre is refused', async () => {
    const file = new El('INPUT', { type: 'file', id: 'cv' });
    const label = new El('LABEL', { for: 'cv', text: 'Upload' });
    const target = new El('TR', {}, new El('TD', {}, label));
    const doc = new FakeDoc(target, file);
    await refused(at(target, label, { doc }), 'file uploads need the user');
  });

  test('a row with a new-tab link at its centre offers its address', async () => {
    const out = await refused(row(new El('A', { href: '/x', target: '_blank' })), 'new tab');
    expect(out.hint).toContain('https://shop.test/x');
  });

  test('a row with a same-tab link or a submit button at its centre meets the leave-page guard', async () => {
    const button = new El('BUTTON');
    const form = new El('FORM', {}, new El('TABLE', {}, new El('TR', {}, new El('TD', {}, button))));
    const link = new El('SPAN');
    for (const r of [at(form.children[0]!.children[0]!, button, { guard: true }), at(new El('TR', {}, new El('TD', {}, new El('A', { href: '/x' }, link))), link, { guard: true })]) {
      const { out, mouse } = await r;
      expect(out).toMatchObject({ status: 'needs_attention', data: { reason: 'beforeunload' } });
      expect(mouse).toEqual([]);
    }
  });

  test('a link inside an editor does not navigate, so clicking into it works', async () => {
    const link = new El('A', { href: '/x', target: '_blank' });
    link.isContentEditable = true;
    const editor = new El('DIV', {}, link);
    editor.isContentEditable = true;
    const { out, mouse } = await at(editor, link, { guard: true });
    expect(out.status).toBe('success');
    expect(mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});
