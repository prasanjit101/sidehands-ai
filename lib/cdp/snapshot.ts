// Semantic page snapshot, element refs, and bounded extraction (spec §9.1, §9.3).
// Format follows agent-browser: a compact indented accessibility tree where interactive elements carry
// `[ref=eN]`. Refs are opaque, driver-owned, and bound to node, frame, session, and document epoch.

import { LIMITS } from '../shared/limits';
import type { ToolOutcome } from '../shared/types';
import { frameSession, frameSessionIds } from './driver';
import type { CdpTarget } from './target';

export interface ElementRef {
  ref: string;
  backendNodeId: number;
  frameId: string;
  sessionId?: string;
  epoch: number;
  snapshotId: string;
  role: string;
  name: string;
}

interface LastSnapshot {
  epoch: number;
  region: string;
  interactive: boolean;
  snapshotId: string;
  lines: string[];
}

export class RefRegistry {
  private byRef = new Map<string, ElementRef>();
  private byNode = new Map<string, string>();
  /** Monotonic for the registry's lifetime, so refs from an older document are never reissued. */
  private issued = 0;
  private snapshots = 0;
  /** Document epoch the current refs belong to. */
  epoch = -1;
  /** Last rendered tree, for delta mode. */
  last: LastSnapshot | undefined;

  clear(): void {
    this.byRef.clear();
    this.byNode.clear();
    this.last = undefined;
  }

  get(ref: string): ElementRef | undefined {
    return this.byRef.get(ref);
  }

  /** Drop every ref when the document changed (spec §8.1). */
  sync(epoch: number): void {
    if (epoch === this.epoch) return;
    this.clear();
    this.epoch = epoch;
  }

  nextSnapshotId(): string {
    return `s${++this.snapshots}`;
  }

  /** Same node keeps the same ref within an epoch, so delta lines stay comparable. */
  assign(el: Omit<ElementRef, 'ref'>): string {
    const key = `${el.sessionId ?? ''}:${el.backendNodeId}`;
    let ref = this.byNode.get(key);
    if (!ref) {
      ref = `e${++this.issued}`;
      this.byNode.set(key, ref);
    }
    this.byRef.set(ref, { ref, ...el });
    return ref;
  }

  /** True for a ref this registry issued and later dropped (an older document). */
  wasIssued(ref: string): boolean {
    const m = /^e(\d+)$/.exec(ref);
    return !!m && Number(m[1]) >= 1 && Number(m[1]) <= this.issued;
  }
}

export interface PageSnapshot {
  snapshotId: string;
  url: string;
  title: string;
  tabId: number;
  documentEpoch: number;
  text: string;
  truncated: boolean;
  refCount: number;
}

export type Resolved =
  | { ok: true; el: ElementRef; objectId: string }
  | { ok: false; status: 'stale_reference' | 'not_found'; hint: string };

// ---------------------------------------------------------------------------------------------------
// AX tree model and pure rendering (unit-tested with canned trees)

interface AXValue {
  type?: string;
  value?: unknown;
}
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
}

/** One frame document's AX tree. `frames` maps an iframe owner's backendNodeId to its document (null: not inspectable). */
export interface FrameDoc {
  frameId: string;
  sessionId?: string;
  nodes: Map<string, AXNode>;
  root: AXNode | undefined;
  frames: Map<number, FrameDoc | null>;
}

export interface RenderOptions {
  interactive: boolean;
  /** Fail closed: true unless the node's value was verified safe to show. */
  isSecret(doc: FrameDoc, backendNodeId: number | undefined): boolean;
  refFor(doc: FrameDoc, node: AXNode, frameId: string, role: string, name: string): string | undefined;
  /** Extra text for a form's line: its declarative WebMCP tool (spec §9.6.1). */
  formNote?(doc: FrameDoc, backendNodeId: number | undefined): string | undefined;
  /** The top-level page's origin: links there are shown as a path, which navigate resolves against the page. */
  origin?: string;
  maxLines: number;
}

export const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem', 'DisclosureTriangle',
  'ColorWell', 'Date', 'DateTime', 'InputTime',
]);
/** Containers worth a ref so the model can scope inspect_page/extract/scroll to them. */
const REGIONS = new Set([
  'main', 'navigation', 'form', 'search', 'dialog', 'alertdialog', 'region', 'list', 'table', 'grid', 'treegrid',
  'article', 'tabpanel', 'menu', 'menubar', 'tree', 'toolbar', 'complementary', 'banner', 'contentinfo', 'feed',
]);
/** Roles whose children are the control's own rendering of its value (never shown separately). */
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'ColorWell', 'Date', 'DateTime', 'InputTime']);
const FLATTEN = new Set(['generic', 'none', 'presentation', 'GenericContainer', 'LabelText', 'MenuListPopup', 'RootWebArea', 'Section']);
const SKIP = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
const DISPLAY: Record<string, string> = { MenuListOption: 'option', DisclosureTriangle: 'summary', ColorWell: 'colorpicker' };
const SELECT_OPTIONS_SHOWN = 25;

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
/**
 * Page-controlled text can't forge a driver ref: `[ref=` becomes `(ref=` (spec §9.1 refs are driver-owned; A24/A40).
 * Applied to every page string that reaches the model (names, text, values, title, URL, extracted text), so only
 * real refs match `[ref=eN]`.
 */
export const defang = (s: string) => s.replace(/\[(?=\s*ref\s*=)/gi, '(');
const norm = (s: string) => defang(s.replace(/\s+/g, ' ').trim());
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A model-supplied number, or the default when it is missing or not finite (spec §9: validate independently of the model). */
const finite = (v: unknown, dflt: number) => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);
const isIframe = (role: string) => role === 'Iframe' || role === 'IframePresentational';
const TEXT_LINE = /^\s*- text: /;

// A link's destination carries no secrets by default (spec §9.1, §13): only these query parameters keep their values,
// and an opaque path segment (a reset or magic-link token: long, letters and digits, not a hyphenated slug) is hidden.
const SHOWN_PARAM = /^(p|pg|page|q|query|search|s|sort|order|dir|offset|start|limit|per_?page|size|category|cat|tab|view|lang|hl|filter|type|year|month)$/i;
const opaque = (seg: string) => seg.length >= 20 && /\d/.test(seg) && /[a-z]/i.test(seg) && !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(seg);

/**
 * A link's destination for the snapshot: http(s) only, a path on the page's own origin, bounded. Hidden parts read
 * "redacted", so a link that needs them is clicked rather than navigated to. No fragment (it can hold a token).
 */
export function linkTarget(raw: string, origin: string | undefined): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
  for (const k of new Set(u.searchParams.keys())) if (!SHOWN_PARAM.test(k)) u.searchParams.set(k, 'redacted');
  u.pathname = u.pathname.split('/').map((seg) => (opaque(seg) ? 'redacted' : seg)).join('/');
  u.hash = '';
  return clip(norm(u.origin === origin ? `${u.pathname}${u.search}` : u.href), 150);
}

function props(n: AXNode): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of n.properties ?? []) out[p.name] = p.value?.value;
  return out;
}

function states(role: string, p: Record<string, unknown>): string[] {
  const s: string[] = [];
  const on = (k: string) => p[k] === true || p[k] === 'true';
  if (on('disabled')) s.push('disabled');
  const checked = str(p.checked);
  if (checked === 'true') s.push('checked');
  else if (checked === 'mixed') s.push('mixed');
  else if (checked === 'false' || /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(role)) s.push('unchecked');
  if (p.expanded !== undefined) s.push(on('expanded') ? 'expanded' : 'collapsed');
  if (on('selected')) s.push('selected');
  const pressed = str(p.pressed);
  if (pressed === 'true') s.push('pressed');
  else if (pressed === 'mixed') s.push('pressed=mixed');
  if (on('required')) s.push('required');
  if (on('readonly')) s.push('readonly');
  if (p.invalid !== undefined && str(p.invalid) !== 'false') s.push('invalid');
  if (on('focused')) s.push('focused');
  if (p.level !== undefined) s.push(`level=${str(p.level)}`);
  return s;
}

/** Render the subtree at `start` as agent-browser style lines (no header, no truncation). */
export function renderTree(doc: FrameDoc, start: AXNode, o: RenderOptions): string[] {
  const out: string[] = [];
  const budget = { left: o.maxLines };
  render(doc, start, 0, start.frameId ?? doc.frameId, o, out, budget);
  if (budget.left <= 0) out.push('- … (rendering stopped: the page is very large; use regionRef)');
  return out;
}

/** `budget` is shared by the whole walk: nested calls render into their own arrays. */
function render(doc: FrameDoc, n: AXNode, depth: number, frameId: string, o: RenderOptions, out: string[], budget: { left: number }): void {
  if (budget.left <= 0) return;
  if (depth > MAX_RENDER_DEPTH) {
    const last = out[out.length - 1];
    if (!last || !last.includes('rendering stopped')) {
      budget.left--;
      out.push(`${'  '.repeat(depth)}- … (rendering stopped: nesting deeper than ${MAX_RENDER_DEPTH})`);
    }
    return;
  }
  const role = str(n.role?.value);
  const fid = role === 'RootWebArea' && n.frameId ? n.frameId : frameId;
  const children = (d: number, into: string[]) => {
    for (const id of n.childIds ?? []) {
      const c = doc.nodes.get(id);
      if (c) render(doc, c, d, fid, o, into, budget);
    }
  };
  const emit = (into: string[], line: string) => {
    if (budget.left <= 0) return;
    budget.left--;
    into.push(line);
  };
  // A declarative WebMCP form is shown even where Chrome exposes it as a nameless generic node (Chrome 142).
  const note = o.formNote?.(doc, n.backendDOMNodeId);
  if (n.ignored && !note) return children(depth, out);
  if (SKIP.has(role)) return;
  const name = norm(str(n.name?.value));
  const indent = '  '.repeat(depth);

  if (role === 'StaticText') {
    if (!o.interactive && name) emit(out, `${indent}- text: ${clip(name, 300)}`);
    return;
  }

  const p = props(n);
  if (isIframe(role)) {
    const child = n.backendDOMNodeId !== undefined ? doc.frames.get(n.backendDOMNodeId) : undefined;
    const sub: string[] = [];
    if (child?.root) render(child, child.root, depth + 1, child.frameId, o, sub, budget);
    else children(depth + 1, sub); // some Chrome versions inline the child document
    if (o.interactive && !sub.length) return;
    const ref = n.backendDOMNodeId !== undefined ? o.refFor(doc, n, fid, 'iframe', name) : undefined;
    const frameNote = child ? ` [frame=${child.frameId}]` : child === null ? ' [not inspectable]' : '';
    emit(out, `${indent}- iframe${name ? ` ${JSON.stringify(clip(name, 100))}` : ''}${ref ? ` [ref=${ref}]` : ''}${frameNote}`);
    for (const l of sub) out.push(l);
    return;
  }

  // Descendants of a contenteditable also report `editable`; only its root is the control.
  const parent = n.parentId ? doc.nodes.get(n.parentId) : undefined;
  const editableRoot = p.editable !== undefined && !(parent && props(parent).editable !== undefined) && role !== 'RootWebArea';
  const interactive = INTERACTIVE.has(role) || editableRoot || (p.focusable === true && FLATTEN.has(role) && role !== 'RootWebArea');
  const region = REGIONS.has(role);
  const flatten = FLATTEN.has(role) || (role === 'group' && !name) || role === '';
  const keep = note !== undefined || (o.interactive ? interactive || region : interactive || region || !flatten);
  if (!keep) return children(depth, out);

  const nativeSelect = role === 'combobox' && p.editable === undefined;
  const ownValue = VALUE_ROLES.has(role) && !nativeSelect;
  const raw = VALUE_ROLES.has(role) ? defang(str(n.value?.value) || str(p.valuetext)) : '';
  const secret = raw !== '' && o.isSecret(doc, n.backendDOMNodeId);
  let sub: string[] = [];
  // A text control's own text children are its value: never render them (a secret control: no children at all).
  // Other children stay, e.g. a listbox a combobox owns via aria-owns.
  if (!secret) children(depth + 1, sub);
  if (ownValue) sub = sub.filter((l) => !TEXT_LINE.test(l));
  if (o.interactive && !interactive && !sub.length) return; // empty region in interactive mode
  if (nativeSelect && sub.length > SELECT_OPTIONS_SHOWN) {
    const more = sub.length - SELECT_OPTIONS_SHOWN;
    sub.length = SELECT_OPTIONS_SHOWN;
    sub.push(`${'  '.repeat(depth + 1)}- … ${more} more options (use select_option with a value or label)`);
  }

  // Fold text children: drop when they only repeat the name, inline when the node has no name.
  let inline = '';
  if (sub.length && sub.every((l) => TEXT_LINE.test(l))) {
    const joined = norm(sub.map((l) => l.replace(TEXT_LINE, '')).join(' '));
    if (joined === name || joined.replace(/\s/g, '') === name.replace(/\s/g, '')) sub.length = 0;
    else if (!name) {
      inline = joined;
      sub.length = 0;
    }
  }

  const display = note ? 'form' : editableRoot && FLATTEN.has(role) ? 'textbox' : (DISPLAY[role] ?? (role || 'generic'));
  const ref = (interactive || region) && n.backendDOMNodeId !== undefined ? o.refFor(doc, n, fid, display, name) : undefined;
  const value = raw ? (secret ? '[value hidden]' : JSON.stringify(clip(raw, 200))) : '';
  const href = role === 'link' ? linkTarget(str(p.url), o.origin) : '';
  const head =
    `${indent}- ${display}` +
    (name ? ` ${JSON.stringify(clip(name, 150))}` : '') +
    (ref ? ` [ref=${ref}]` : '') +
    states(role, p).map((s) => ` [${s}]`).join('') +
    (value ? `: ${value}` : inline ? `: ${clip(inline, 300)}` : '') +
    (href ? ` → ${href}` : '');
  emit(out, note ? `${head} ${note}` : head);
  for (const l of sub) out.push(l);
}

/** Lines in `next` not present in `prev` (multiset), and how many of `prev` disappeared. */
export function diffLines(prev: string[], next: string[]): { added: string[]; removed: number; removedRefs: string[] } {
  const pool = new Map<string, number>();
  for (const l of prev) pool.set(l, (pool.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of next) {
    const c = pool.get(l) ?? 0;
    if (c > 0) pool.set(l, c - 1);
    else added.push(l);
  }
  const refsIn = (l: string) => [...l.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]!);
  const live = new Set(next.flatMap(refsIn));
  let removed = 0;
  const removedRefs: string[] = [];
  for (const [l, c] of pool) {
    if (c <= 0) continue;
    removed += c;
    for (const r of refsIn(l)) if (!live.has(r)) removedRefs.push(r);
  }
  return { added, removed, removedRefs };
}

/** Header + body bounded by maxChars, cutting at line boundaries with explicit truncation info. */
export function fitText(head: string[], body: string[], maxChars: number): { text: string; truncated: boolean } {
  const footerReserve = 260;
  // One page node's line can be huge (a long name or value): clip it, or a single line defeats maxChars.
  const lineMax = Math.max(200, maxChars - footerReserve - 200);
  const fitted = body.map((l) => (l.length > lineMax ? clip(l, lineMax) : l));
  const clipped = fitted.some((l, i) => l !== body[i]);
  let used = head.join('\n').length;
  let shown = 0;
  for (const l of fitted) {
    if (used + l.length + 1 > maxChars - footerReserve) break;
    used += l.length + 1;
    shown++;
  }
  if (shown === body.length) return { text: [...head, ...fitted].join('\n'), truncated: clipped };
  const footer =
    `[truncated: showing ${shown} of ${body.length} lines. Narrow it with inspect_page regionRef=<ref of a ` +
    `main/list/form/table/dialog region above> or mode "interactive".]`;
  return { text: [...head, ...fitted.slice(0, shown), footer].join('\n'), truncated: true };
}

// ---------------------------------------------------------------------------------------------------
// Secret detection (spec §9.1: never include password fields or secret-looking values)

export const SECRET_AUTOCOMPLETE = /\b(cc-[a-z-]+|one-time-code|current-password|new-password)\b/i;
export const SECRET_NAME = /pass(word|wd|code)|pwd|secret|token|otp|cvv|cvc|csc|ssn|api[-_]?key|card.?num/i;

export function isSecretField(nodeName: string, attrs: Record<string, string>): boolean {
  const type = (attrs.type ?? '').toLowerCase();
  if (nodeName.toUpperCase() === 'INPUT' && (type === 'password' || type === 'hidden')) return true;
  if (SECRET_AUTOCOMPLETE.test(attrs.autocomplete ?? '')) return true;
  return SECRET_NAME.test(`${attrs.name ?? ''} ${attrs.id ?? ''}`);
}

/** Page-side twin of isSecretField for Runtime.callFunctionOn bodies (no closures cross the wire). */
export const PAGE_IS_SECRET = `function (e) {
  if (!e || e.nodeType !== 1) return false;
  var t = String(e.getAttribute('type') || '').toLowerCase();
  if (e.nodeName === 'INPUT' && (t === 'password' || t === 'hidden')) return true;
  if (new RegExp(${JSON.stringify(SECRET_AUTOCOMPLETE.source)}, 'i').test(e.getAttribute('autocomplete') || '')) return true;
  return new RegExp(${JSON.stringify(SECRET_NAME.source)}, 'i').test((e.getAttribute('name') || '') + ' ' + (e.id || ''));
}`;

// ---------------------------------------------------------------------------------------------------
// CDP-backed snapshot

const MAX_FRAME_DEPTH = 3;
const MAX_FRAMES = 20;
const MAX_VALUE_CHECKS = 300;
const MAX_INTERNAL_LINES = 20_000;
/** Renderer-side commands never answer while a confirm/prompt is open or the page's main thread is stuck (spec §9.3). */
const AX_TIMEOUT_MS = 10_000;
export const PAGE_CALL_TIMEOUT_MS = 5_000;

/** The renderer did not answer a CDP command in time: a blocking dialog, a frozen background tab, or a busy page. */
export class PageTimeout extends Error {
  constructor(message = 'The page did not respond in time (a dialog may be open, or the tab is busy or frozen in the background)') {
    super(message);
  }
}
/** The caller's signal aborted while waiting on the page. */
export class Aborted extends Error {}

/** Settles like `p`, or rejects after `ms` (`timeoutError`) or when `signal` aborts (`Aborted`). `p` is left to settle unobserved. */
export function timed<T>(p: Promise<T>, ms: number, signal?: AbortSignal, timeoutError: () => Error = () => new PageTimeout()): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), Math.max(0, ms));
    onAbort = () => reject(new Aborted('aborted'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([p, guard]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  });
}

const ask = <T = any>(t: CdpTarget, method: string, params: Record<string, unknown>, sessionId?: string, ms = PAGE_CALL_TIMEOUT_MS) =>
  timed(t.send<T>(method, params, sessionId), ms);

async function loadDoc(t: CdpTarget, frameId: string, sessionId: string | undefined, depth: number, budget: { frames: number }, start?: (d: FrameDoc) => AXNode | undefined): Promise<FrameDoc> {
  const { nodes } = await ask<{ nodes: AXNode[] }>(t, 'Accessibility.getFullAXTree', frameId ? { frameId } : {}, sessionId, AX_TIMEOUT_MS);
  const doc: FrameDoc = {
    frameId,
    sessionId,
    nodes: new Map(nodes.map((n) => [n.nodeId, n])),
    root: nodes.find((n) => !n.parentId) ?? nodes[0],
    frames: new Map(),
  };
  if (depth >= MAX_FRAME_DEPTH) return doc;
  // Only iframes reachable from the rendered start node, and only when the child document isn't inline.
  const owners: number[] = [];
  const stack = [(start ? start(doc) : doc.root)?.nodeId];
  while (stack.length) {
    const n = doc.nodes.get(stack.pop() ?? '');
    if (!n) continue;
    if (isIframe(str(n.role?.value)) && n.backendDOMNodeId !== undefined && !n.childIds?.length) owners.push(n.backendDOMNodeId);
    else for (const c of n.childIds ?? []) stack.push(c);
  }
  await Promise.all(
    owners.map(async (backendNodeId) => {
      if (budget.frames-- <= 0) return;
      try {
        const { node } = await ask(t, 'DOM.describeNode', { backendNodeId }, sessionId);
        const childFrame: string | undefined = node?.frameId;
        if (!childFrame) return void doc.frames.set(backendNodeId, null);
        const childSession = frameSession(t, childFrame) ?? sessionId;
        doc.frames.set(backendNodeId, await loadDoc(t, childFrame, childSession, depth + 1, budget));
      } catch {
        doc.frames.set(backendNodeId, null);
      }
    }),
  );
  return doc;
}

const nodeKey = (sessionId: string | undefined, backendNodeId: number) => `${sessionId ?? ''}:${backendNodeId}`;

/** Value nodes whose DOM attributes prove they are not secret. Anything unchecked stays hidden. */
async function safeValueNodes(t: CdpTarget, doc: FrameDoc): Promise<Set<string>> {
  const todo: { sid?: string; id: number }[] = [];
  const walk = (d: FrameDoc) => {
    for (const n of d.nodes.values()) {
      if (todo.length >= MAX_VALUE_CHECKS) return;
      if (VALUE_ROLES.has(str(n.role?.value)) && n.backendDOMNodeId !== undefined && str(n.value?.value)) todo.push({ sid: d.sessionId, id: n.backendDOMNodeId });
    }
    for (const c of d.frames.values()) if (c) walk(c);
  };
  walk(doc);
  const safe = new Set<string>();
  await Promise.all(
    todo.map(async ({ sid, id }) => {
      try {
        const { node } = await ask(t, 'DOM.describeNode', { backendNodeId: id }, sid);
        const a: string[] = node?.attributes ?? [];
        const attrs: Record<string, string> = {};
        for (let i = 0; i + 1 < a.length; i += 2) attrs[a[i]!.toLowerCase()] = a[i + 1]!;
        if (!isSecretField(String(node?.nodeName ?? ''), attrs)) safe.add(nodeKey(sid, id));
      } catch {
        // unverifiable: stays hidden
      }
    }),
  );
  return safe;
}

const MAX_TOOL_FORMS = 50;
/** Deeply nested DOMs (script-built) can yield a deeper AX tree than the JS stack survives; stop and say so. */
const MAX_RENDER_DEPTH = 400;

/**
 * Declarative WebMCP forms (`form[toolname]`, spec §9.6.1): the note for each form's line, by node. Found through the DOM,
 * not the AX role: Chrome 142 exposes a nameless <form> as a generic node. Page text, so defanged and bounded.
 * ponytail: the document the snapshot starts in only; a declarative form inside an iframe is not annotated.
 */
async function toolForms(t: CdpTarget, doc: FrameDoc): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  const sid = doc.sessionId;
  try {
    const { root } = await ask(t, 'DOM.getDocument', { depth: 0 }, sid);
    const { nodeIds } = await ask(t, 'DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'form[toolname]' }, sid);
    await Promise.all(
      (nodeIds as number[]).slice(0, MAX_TOOL_FORMS).map(async (nodeId) => {
        const { node } = await ask(t, 'DOM.describeNode', { nodeId }, sid);
        const a: string[] = node?.attributes ?? [];
        const attrs: Record<string, string> = {};
        for (let i = 0; i + 1 < a.length; i += 2) attrs[a[i]!.toLowerCase()] = a[i + 1]!;
        const name = norm(attrs.toolname ?? '');
        if (!name || typeof node?.backendNodeId !== 'number') return;
        const description = norm(attrs.tooldescription ?? '');
        notes.set(nodeKey(sid, node.backendNodeId), `(webmcp tool ${JSON.stringify(clip(name, 64))}${description ? `: ${clip(description, 200)}` : ''})`);
      }),
    );
  } catch {
    // not annotated: the snapshot itself never fails over it
  }
  return notes;
}

const staleHint = (ref: string) => `Element reference ${ref} is stale (the page changed). Call inspect_page and use a fresh ref.`;

export async function resolveRef(t: CdpTarget, refs: RefRegistry, ref: string): Promise<Resolved> {
  const el = refs.get(ref);
  if (!el) {
    if (refs.wasIssued(ref)) return { ok: false, status: 'stale_reference', hint: staleHint(ref) };
    return { ok: false, status: 'not_found', hint: `Unknown ref "${ref}". Use a ref returned by inspect_page; selectors are not accepted.` };
  }
  if (el.epoch !== t.documentEpoch) return { ok: false, status: 'stale_reference', hint: staleHint(ref) };
  try {
    // ponytail: a resolveNode that answers after its timeout leaves one unreleased remote object until navigation.
    const { object } = await ask(t, 'DOM.resolveNode', { backendNodeId: el.backendNodeId }, el.sessionId);
    const objectId: string | undefined = object?.objectId;
    if (!objectId) return { ok: false, status: 'stale_reference', hint: staleHint(ref) };
    const { result } = await ask(t, 'Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this.isConnected; }', returnByValue: true }, el.sessionId);
    if (result?.value !== true) {
      t.send('Runtime.releaseObject', { objectId }, el.sessionId).catch(() => {});
      return { ok: false, status: 'stale_reference', hint: staleHint(ref) };
    }
    return { ok: true, el, objectId };
  } catch (e) {
    // An unresponsive page is not proof the node is gone: let the caller report it.
    if (!t.attached || e instanceof PageTimeout) throw e;
    return { ok: false, status: 'stale_reference', hint: staleHint(ref) };
  }
}

// ponytail: no AbortSignal in the contract; Stop waits at most for the bounded renderer calls (AX 10 s, others 5 s).
export async function inspectPage(
  t: CdpTarget,
  refs: RefRegistry,
  opts: { mode?: 'full' | 'interactive' | 'delta'; regionRef?: string; maxChars?: number },
): Promise<PageSnapshot> {
  refs.sync(t.documentEpoch);
  const epoch = t.documentEpoch;
  const url = t.url;
  const mode = opts.mode ?? 'full';
  const maxChars = Math.min(Math.max(finite(opts.maxChars, LIMITS.snapshotMaxChars), 1_000), LIMITS.snapshotMaxChars);
  const notes: string[] = [];

  let region: ElementRef | undefined;
  if (opts.regionRef) {
    const r = await resolveRef(t, refs, opts.regionRef);
    if (r.ok) {
      region = r.el;
      t.send('Runtime.releaseObject', { objectId: r.objectId }, r.el.sessionId).catch(() => {});
    } else notes.push(`[regionRef ${defang(clip(String(opts.regionRef), 40))} not usable (${r.status}); showing the whole page]`);
  }
  const regionKey = region?.ref ?? '';
  const prev = refs.last;
  const comparable = mode === 'delta' && prev !== undefined && prev.epoch === epoch && prev.region === regionKey;
  if (mode === 'delta' && !comparable) notes.push('[delta unavailable: no earlier snapshot of this document and region; full snapshot follows]');
  const interactive = mode === 'interactive' || (comparable && prev.interactive);

  const startOf = (d: FrameDoc) => (region ? [...d.nodes.values()].find((n) => n.backendDOMNodeId === region.backendNodeId) : d.root);
  const doc = await loadDoc(t, region?.frameId ?? t.mainFrameId ?? '', region?.sessionId, 0, { frames: MAX_FRAMES }, startOf);
  const start = startOf(doc);
  if (region && !start) notes.push(`[region ${region.ref} has no rendered accessible content]`);
  const [safe, forms] = await Promise.all([safeValueNodes(t, doc), toolForms(t, doc)]);
  const snapshotId = refs.nextSnapshotId();
  const lines = start
    ? renderTree(doc, start, {
        interactive,
        maxLines: MAX_INTERNAL_LINES,
        isSecret: (d, id) => id === undefined || !safe.has(nodeKey(d.sessionId, id)),
        formNote: (d, id) => (id === undefined ? undefined : forms.get(nodeKey(d.sessionId, id))),
        origin: URL.canParse(url) ? new URL(url).origin : undefined,
        refFor: (d, n, frameId, role, name) =>
          refs.assign({ backendNodeId: n.backendDOMNodeId!, frameId, sessionId: d.sessionId, epoch, snapshotId, role, name: clip(name, 100) }),
      })
    : [];
  refs.last = { epoch, region: regionKey, interactive, snapshotId, lines };

  // A navigation during the walk leaves refs bound to the old epoch, so they fail closed as stale.
  if (t.documentEpoch !== epoch) notes.push('[the page navigated while this snapshot was taken; call inspect_page again]');
  const history = await ask(t, 'Page.getNavigationHistory', {}).catch(() => undefined);
  const title = defang(String(history?.entries?.[history.currentIndex]?.title ?? ''));
  // Page-supplied strings are clipped here too: a very long URL must not push the header past maxChars.
  const head = [
    `[page] url: ${clip(defang(url), Math.min(2_000, Math.max(200, maxChars - 600)))} | title: ${JSON.stringify(clip(title, 200))} | tab: ${t.tabId} | epoch: ${epoch} | snapshot: ${snapshotId} | mode: ${interactive ? 'interactive' : 'full'}${comparable ? ' delta' : ''}${region ? ` | region: ${region.ref}` : ''}`,
    ...notes.map((n) => clip(n, 500)),
  ];
  let body = lines.length ? lines : ['(no accessible content)'];
  if (comparable) {
    const d = diffLines(prev.lines, lines);
    head.push(
      d.added.length || d.removed
        ? `[delta vs ${prev.snapshotId}: ${d.added.length} added or changed, ${d.removed} removed${d.removedRefs.length ? ` (gone: ${d.removedRefs.slice(0, 30).join(', ')})` : ''}]`
        : `[no changes since ${prev.snapshotId}]`,
    );
    body = d.added.map((l) => `+ ${l}`);
  }
  const fitted = fitText(head, body, maxChars);
  return {
    snapshotId,
    url,
    title,
    tabId: t.tabId,
    documentEpoch: epoch,
    text: fitted.text,
    truncated: fitted.truncated,
    // Every page-provided string is defanged, so only refs this snapshot issued can match.
    refCount: (fitted.text.match(/\[ref=e\d+\]/g) ?? []).length,
  };
}

// ---------------------------------------------------------------------------------------------------
// Extraction

/**
 * innerText of a window's document and of the same-origin frames inside it (status.md F1), 3 levels deep. A cross-origin
 * frame throws on access and is skipped: one in another process (OOPIF) is read through its own session.
 * ponytail: a cross-origin frame of the same site shares this process and has no session, so its text is missed.
 */
export const DOCUMENT_TEXT_FN = `function docText(w, depth) {
  var d;
  try { d = w.document; } catch (e) { return ''; }
  var t = d && d.body ? String(d.body.innerText || '') : '';
  if (depth < 3) for (var i = 0; i < w.frames.length; i++) { var c = docText(w.frames[i], depth + 1); if (c) t += '\\n\\n' + c; }
  return t;
}`;

const EXTRACT_FN = `function (max) {
  var isSecret = ${PAGE_IS_SECRET};
  var root = this && this.nodeType === 9 ? (this.body || this.documentElement) : this;
  if (root && root.nodeType !== 1) root = root.parentElement;
  if (!root) return { text: '', total: 0 };
  var tag = root.nodeName, text, win = this && this.nodeType === 9 ? this.defaultView : null;
  if (win && win.document === this) {
    text = (${DOCUMENT_TEXT_FN})(win, 0);
  } else if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    text = isSecret(root) ? '[value hidden]' : tag === 'SELECT'
      ? Array.prototype.map.call(root.selectedOptions, function (o) { return o.label; }).join(', ')
      : String(root.value);
  } else {
    text = typeof root.innerText === 'string' ? root.innerText : String(root.textContent || '');
  }
  text = text.replace(/[ \\t\\u00a0]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { text: text.slice(0, max), total: text.length };
}`;

const OOPIFS_READ = 10;

/** The text of each out-of-process frame of the tab (at most OOPIFS_READ, in parallel); a frame that doesn't answer is left out. */
async function oopifTexts(t: CdpTarget, max: number): Promise<{ origin: string; text: string; total: number }[]> {
  const expression = `({ origin: location.origin, r: (${EXTRACT_FN}).call(document, ${max}) })`;
  const read = await Promise.all(
    frameSessionIds(t)
      .slice(0, OOPIFS_READ)
      .map((sid) => ask(t, 'Runtime.evaluate', { expression, returnByValue: true }, sid).catch(() => undefined)),
  );
  return read.flatMap((res) => {
    const v = res?.result?.value;
    const text = String(v?.r?.text ?? '').slice(0, max);
    return text.trim() ? [{ origin: clip(String(v?.origin ?? 'another site'), 100), text, total: Number(v?.r?.total) || text.length }] : [];
  });
}

export async function extractContent(t: CdpTarget, refs: RefRegistry, opts: { ref?: string; maxChars?: number }): Promise<ToolOutcome> {
  const max = Math.min(Math.max(Math.floor(finite(opts.maxChars, LIMITS.extractMaxChars)), 100), LIMITS.extractMaxChars);
  try {
    let res: any;
    if (opts.ref) {
      const r = await resolveRef(t, refs, opts.ref);
      if (!r.ok) return { status: r.status, summary: `Cannot extract from ${opts.ref}`, hint: r.hint };
      try {
        res = await ask(t, 'Runtime.callFunctionOn', { objectId: r.objectId, functionDeclaration: EXTRACT_FN, arguments: [{ value: max }], returnByValue: true }, r.el.sessionId);
      } finally {
        t.send('Runtime.releaseObject', { objectId: r.objectId }, r.el.sessionId).catch(() => {});
      }
    } else {
      res = await ask(t, 'Runtime.evaluate', { expression: `(${EXTRACT_FN}).call(document, ${max})`, returnByValue: true });
    }
    if (res?.exceptionDetails) return { status: 'error', summary: 'The page threw while reading its text' };
    let all = String(res?.result?.value?.text ?? '');
    let total = Number(res?.result?.value?.total) || 0;
    // The whole page includes frames in other processes, each read through its own session (status.md F1).
    if (!opts.ref) {
      for (const f of await oopifTexts(t, max)) {
        all += `\n\n[embedded frame from ${f.origin}]\n${f.text}`;
        total += f.total;
      }
    }
    // Cut here too: the page function runs in the page's own world, where its slice() can be redefined (spec §9.1).
    all = defang(all);
    const text = all.slice(0, max);
    total = Math.max(total, all.length);
    const truncated = total > text.length;
    return {
      status: 'success',
      summary: `Extracted ${text.length} characters from ${opts.ref ?? 'the page'}${truncated ? ` (truncated from ${total})` : ''}`,
      data: { text, truncated, totalChars: total, documentEpoch: t.documentEpoch },
      hint: truncated ? 'Pass the ref of the relevant region to extract less.' : undefined,
    };
  } catch (e) {
    if (!t.attached) return { status: 'error', summary: 'The debugger is no longer attached to the tab' };
    if (e instanceof PageTimeout) return { status: 'needs_attention', summary: `Extraction: ${e.message}`, hint: 'Ask the user for help with request_user_input; the tab may need to be shown.' };
    return { status: 'error', summary: 'Extraction failed unexpectedly', evidence: defang(String((e as Error)?.message ?? e).slice(0, 200)) };
  }
}
