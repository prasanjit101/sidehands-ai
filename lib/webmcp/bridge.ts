// WebMCP bridge (spec §9.6.1, §9.6.2): detect, list, and call page tools through a debugger-created
// isolated world. Every WebMCP API name lives in this file so Chrome's API churn stays local.
//
// Consumer API shapes, probed in this order (see docs/implementation/webmcp.md):
//   'document.modelContext'          getTools() → RegisteredTool[] (incl. `window`), executeTool(tool, inputObject, {signal})
//   'navigator.modelContext'         same methods, earlier 2026 builds
//   'navigator.modelContextTesting'  listTools() → {name, description, inputSchema: JSON string}[], executeTool(name, inputJson)
//
// Never runs in the page's main world (spec §9.6.2): every call targets the context returned by
// Page.createIsolatedWorld for 'sidehands-webmcp', where page scripts can't patch globals or
// prototypes. Host values reach page code only as Runtime.callFunctionOn arguments, never spliced
// into source.

import { held, type CdpTarget } from '../cdp/target';
import { diag } from '../shared/diag';
import { LIMITS } from '../shared/limits';
import type { PageToolAnnotations, PageToolRecord, ToolOutcome } from '../shared/types';
import { definitionHash, sha256Hex, truncateUtf8, utf8Length } from './policy';

export interface WebMcpDetection {
  available: boolean;
  apiShape?: string;
  reason?: string;
}

/** A listed tool. `oversized`: description or schema exceeds the first-class exposure limits (spec §9.6.3). */
export interface ListedPageTool extends PageToolRecord {
  oversized?: true;
}

const WORLD = 'sidehands-webmcp'; // the script runner uses 'sidehands-script'
const DETECT_TIMEOUT_MS = 2_000;
const LIST_TIMEOUT_MS = 5_000;
// ponytail: hard ceilings so a hostile page can't flood the service worker. They are enforced in
// the page, before transfer. Tools past them are not listed (counted as `skipped` in diagnostics);
// OOPIF same-origin frames are not reached. Field ceilings are 4× the first-class exposure limits
// (spec §9.6.3), so tools between the two are listed as `oversized` and stay reachable by meta-tools.
const MAX_FRAMES = 32;
const MAX_TOOLS_PER_FRAME = 128;
const LIST_LIMITS = {
  maxTools: MAX_TOOLS_PER_FRAME,
  maxName: 256,
  maxDescription: 4 * LIMITS.pageToolDescriptionBytes,
  maxSchema: 4 * LIMITS.pageToolSchemaBytes,
  maxAnnotations: 4 * 1024,
};
const MAX_LISTING_CHARS = 1024 * 1024; // all frames of one listing together
const MAX_ANNOTATIONS = 32;

// ---------------------------------------------------------------------------------------------
// In-page functions (static source; run in the isolated world)

/** Picks the API shape and defines `ownTools()`: tools registered by this frame's own document. */
const PICK_API = `
  const has = (o, a, b) => !!o && typeof o[a] === 'function' && typeof o[b] === 'function';
  // Read the IDL attribute from the prototype: Document's named properties (<form name=modelContext>) shadow it.
  const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
  const dmc = desc && desc.get ? desc.get.call(document) : undefined;
  const nmc = navigator.modelContext, tmc = navigator.modelContextTesting;
  const shape = has(dmc, 'getTools', 'executeTool') ? 'document.modelContext'
    : has(nmc, 'getTools', 'executeTool') ? 'navigator.modelContext'
    : has(tmc, 'listTools', 'executeTool') ? 'navigator.modelContextTesting' : '';
  const api = shape === 'document.modelContext' ? dmc : shape === 'navigator.modelContext' ? nmc : tmc;
  // getTools() also returns same-origin descendants' tools; keep this document's (they carry its window). A build
  // without the window field lists descendants from the top frame already, so only the top frame returns them.
  const ownTools = async () => {
    if (shape === 'navigator.modelContextTesting') return Array.from(await api.listTools());
    const all = Array.from(await api.getTools());
    return all.some((t) => t.window !== undefined) ? all.filter((t) => t.window === window) : window === window.top ? all : [];
  };
`;

const DETECT_FN = `function () {${PICK_API} return shape; }`;

/**
 * `lim`: LIST_LIMITS. `budget`: characters left for this listing. `onlyName`: list just that tool (pre-call
 * re-check); any non-string means all tools, since a null argument arrives as undefined (see inWorld).
 */
const LIST_FN = `async function (lim, budget, onlyName) {${PICK_API}
  if (!shape) return { shape, tools: [], skipped: 0 };
  const tools = [];
  let skipped = 0;
  for (const t of await ownTools()) {
    try {
      const name = typeof t.name === 'string' ? t.name : '';
      if (typeof onlyName === 'string' && name !== onlyName) continue;
      const description = typeof t.description === 'string' ? t.description : '';
      const s = t.inputSchema;
      const schemaJson = s === undefined || s === null || s === '' ? null : typeof s === 'string' ? s : (JSON.stringify(s) ?? null);
      const annotationsJson = t.annotations && typeof t.annotations === 'object' ? JSON.stringify(t.annotations) : null;
      const size = name.length + description.length + (schemaJson === null ? 0 : schemaJson.length) + (annotationsJson === null ? 0 : annotationsJson.length);
      if (tools.length >= lim.maxTools || !name || name.length > lim.maxName || description.length > lim.maxDescription
        || (schemaJson !== null && schemaJson.length > lim.maxSchema)
        || (annotationsJson !== null && annotationsJson.length > lim.maxAnnotations) || size > budget) { skipped++; continue; }
      budget -= size;
      tools.push({ name, description, schemaJson, annotations: annotationsJson === null ? null : JSON.parse(annotationsJson) });
    } catch (e) { skipped++; }
  }
  return { shape, tools, skipped };
}`;

const CALL_FN = `async function (name, argsJson, callId, maxChars) {${PICK_API}
  if (!shape) return { ok: false, name: 'NotSupportedError', message: 'WebMCP API not available' };
  const calls = globalThis.__sidehandsWebmcpCalls || (globalThis.__sidehandsWebmcpCalls = new Map());
  const ac = new AbortController();
  calls.set(callId, ac);
  try {
    let result;
    if (shape === 'navigator.modelContextTesting') {
      result = await api.executeTool(name, argsJson);
    } else {
      const tool = (await ownTools()).find((t) => t.name === name);
      if (!tool) return { ok: false, name: 'NotFoundError', message: 'tool is not registered' };
      try {
        result = await api.executeTool(tool, JSON.parse(argsJson), { signal: ac.signal });
      } catch (e) {
        // Builds before the object form rejected parsed input with a TypeError, so the tool did not run. A tool
        // that ran and then threw its own "Failed to parse input…" error must never be dispatched a second time.
        if (!(e instanceof TypeError) || !/^Failed to parse input\b/.test(String(e.message))) throw e;
        result = await api.executeTool(tool, argsJson, { signal: ac.signal });
      }
    }
    if (result === null || result === undefined) return { ok: true, text: null, length: 0 };
    let text;
    try { text = typeof result === 'string' ? result : JSON.stringify(result); } catch (e) { text = undefined; }
    if (typeof text !== 'string') text = String(result);
    return { ok: true, text: text.length > maxChars ? text.slice(0, maxChars) : text, length: text.length };
  } catch (e) {
    return { ok: false, name: String((e && e.name) || 'Error').slice(0, 64), message: String((e && e.message) || e).slice(0, 2048) };
  } finally {
    calls.delete(callId);
  }
}`;

const ABORT_FN = `function (callId) {
  const calls = globalThis.__sidehandsWebmcpCalls;
  const ac = calls && calls.get(callId);
  if (ac) ac.abort();
}`;

interface RawTool {
  name: string;
  description: string;
  schemaJson: string | null;
  annotations: unknown;
}
interface Inventory {
  shape: string;
  tools: RawTool[];
  skipped: number;
}
type CallResult =
  | { ok: true; text: string | null; length: number }
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------------------------
// Isolated worlds, cached per (target, document epoch, frame)

const worlds = new WeakMap<CdpTarget, { epoch: number; ids: Map<string, number> }>();

async function worldFor(t: CdpTarget, frameId: string): Promise<number> {
  let w = worlds.get(t);
  if (!w || w.epoch !== t.documentEpoch) {
    w = { epoch: t.documentEpoch, ids: new Map() };
    worlds.set(t, w);
  }
  const hit = w.ids.get(frameId);
  if (hit !== undefined) return hit;
  const { executionContextId } = await t.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
    frameId,
    worldName: WORLD,
  });
  w.ids.set(frameId, executionContextId);
  return executionContextId;
}

function isMissingContext(e: unknown): boolean {
  return /Cannot find (default )?(execution )?context/i.test(errorText(e));
}

/**
 * Run a static in-page function in the frame's isolated world. `retry` re-creates a world whose
 * context vanished (subframe navigated within the same main-frame epoch). Calls pass `false`: a
 * fresh world could be a different document than the one whose registration was verified.
 */
async function inWorld<T>(t: CdpTarget, frameId: string, fn: string, args: unknown[], retry = true): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const executionContextId = await worldFor(t, frameId);
    try {
      const res = await t.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
        'Runtime.callFunctionOn',
        {
          functionDeclaration: fn,
          executionContextId,
          // chrome.debugger delivers { value: null } as undefined (probed, Chromium 156): in-page code must not test `=== null`.
          arguments: args.map((value) => ({ value })),
          returnByValue: true,
          awaitPromise: true,
          userGesture: false, // no popups or activation-gated APIs on the agent's behalf (spec §9.4)
          silent: true,
        },
      );
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'in-page exception');
      }
      return res.result?.value as T;
    } catch (e) {
      if (!isMissingContext(e)) throw e;
      worlds.get(t)?.ids.delete(frameId);
      if (!retry || attempt > 0) throw e;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Detection and listing

/** Detection is a document-level fact: cache the answer per target and epoch (inspect_page asks on every call). */
const detections = new WeakMap<CdpTarget, { epoch: number; detection: WebMcpDetection }>();

/** Whether the assigned document exposes a usable consumer API (spec §9.6.1). Never throws. */
export async function detectWebMcp(t: CdpTarget): Promise<WebMcpDetection> {
  const cached = detections.get(t);
  if (cached?.epoch === t.documentEpoch) return cached.detection;
  const epoch = t.documentEpoch;
  let det: WebMcpDetection;
  try {
    const [main] = await sameOriginFrames(t);
    const shape = await withTimeout(inWorld<string>(t, main!.id, DETECT_FN, []), DETECT_TIMEOUT_MS, 'WebMCP detection');
    det = shape
      ? { available: true, apiShape: shape }
      : {
          available: false,
          reason: 'No WebMCP API on this page (needs a secure page and WebMCP enabled at chrome://flags/#enable-webmcp-testing, or edge://flags/#enable-webmcp-testing in Edge).',
        };
    if (t.documentEpoch === epoch) detections.set(t, { epoch, detection: det });
  } catch (e) {
    // Not cached: a transient timeout should not hide the API for the rest of the document.
    det = { available: false, reason: `WebMCP detection failed: ${errorText(e)}` };
  }
  diag('webmcp.detect', { available: det.available, apiShape: det.apiShape, chrome: chromeMajor() });
  return det;
}

/**
 * Tools on the main frame and same-origin frames (spec §9.6.6), each bound to its origin, frame,
 * document epoch, and definition hash. Throws only when the main frame can't be listed; a failing
 * subframe, or a tool that can't be recorded, is skipped. An unavailable API yields an empty list.
 * One listing carries at most MAX_LISTING_CHARS of page text, all frames together.
 */
export async function listPageTools(t: CdpTarget): Promise<{ tools: ListedPageTool[]; toolSetHash: string }> {
  for (let attempt = 0; ; attempt++) {
    const epoch = t.documentEpoch;
    const frames = await sameOriginFrames(t);
    const tools: ListedPageTool[] = [];
    let skipped = 0;
    let apiShape = '';
    let budget = MAX_LISTING_CHARS;
    for (const [i, frame] of frames.entries()) {
      let inv: Inventory;
      try {
        inv = await listFrame(t, frame.id, budget);
      } catch (e) {
        if (i === 0) throw e;
        diag('webmcp.frame_list_failed', { error: errorText(e) });
        continue;
      }
      apiShape ||= inv.shape;
      skipped += inv.skipped;
      for (const raw of inv.tools) {
        // One malformed tool must not cost the page its other tools.
        try {
          budget -= rawSize(raw);
          tools.push(await toRecord(raw, frame, epoch));
        } catch {
          skipped++;
        }
      }
    }
    // The main document changed mid-listing: list the new one once rather than mixing documents.
    if (t.documentEpoch !== epoch && attempt === 0) continue;
    const toolSetHash = await sha256Hex(tools.map((x) => x.definitionHash).sort().join('\n'));
    diag('webmcp.tools', { count: tools.length, toolSetHash, apiShape, skipped, frames: frames.length });
    return { tools, toolSetHash };
  }
}

interface FrameInfo {
  id: string;
  origin: string;
}
interface FrameTreeNode {
  frame: { id: string; securityOrigin?: string };
  childFrames?: FrameTreeNode[];
}

/** Main frame first, then frames whose security origin equals the main frame's. */
async function sameOriginFrames(t: CdpTarget): Promise<FrameInfo[]> {
  const { frameTree } = await t.send<{ frameTree: FrameTreeNode }>('Page.getFrameTree');
  const origin = frameTree.frame.securityOrigin ?? '';
  const out: FrameInfo[] = [{ id: frameTree.frame.id, origin }];
  // Opaque origins ('null', '://') are never same-origin with anything, including each other.
  if (!/^https?:\/\/./.test(origin)) return out;
  const walk = (node: FrameTreeNode): void => {
    for (const child of node.childFrames ?? []) {
      if (out.length >= MAX_FRAMES) return;
      if (child.frame.securityOrigin === origin) out.push({ id: child.frame.id, origin });
      walk(child);
    }
  };
  walk(frameTree);
  return out;
}

async function listFrame(t: CdpTarget, frameId: string, budget: number, retry = true, onlyName: string | null = null): Promise<Inventory> {
  const inv = await withTimeout(
    inWorld<Inventory>(t, frameId, LIST_FN, [LIST_LIMITS, Math.max(0, budget), onlyName], retry),
    LIST_TIMEOUT_MS,
    'WebMCP tool listing',
  );
  return {
    shape: typeof inv?.shape === 'string' ? inv.shape : '',
    tools: Array.isArray(inv?.tools) ? inv.tools : [],
    skipped: typeof inv?.skipped === 'number' ? inv.skipped : 0,
  };
}

/** Characters a listed tool costs against MAX_LISTING_CHARS; same measure as LIST_FN's. */
function rawSize(raw: RawTool): number {
  const annotations = raw.annotations === null || raw.annotations === undefined ? 0 : (JSON.stringify(raw.annotations) ?? '').length;
  return raw.name.length + raw.description.length + (raw.schemaJson?.length ?? 0) + annotations;
}

async function toRecord(raw: RawTool, frame: FrameInfo, epoch: number): Promise<ListedPageTool> {
  const inputSchema = parseSchema(raw.schemaJson);
  const rec: ListedPageTool = {
    name: raw.name,
    description: raw.description,
    inputSchema,
    origin: frame.origin,
    frameId: frame.id,
    documentEpoch: epoch,
    definitionHash: await definitionHash(raw.name, raw.description, inputSchema),
  };
  const annotations = cleanAnnotations(raw.annotations);
  if (annotations) rec.annotations = annotations;
  if (
    utf8Length(raw.description) > LIMITS.pageToolDescriptionBytes ||
    (raw.schemaJson !== null && utf8Length(raw.schemaJson) > LIMITS.pageToolSchemaBytes)
  ) {
    rec.oversized = true;
  }
  return rec;
}

/** No schema → undefined (no declared input). Unparseable text stays a string, which validateArgs rejects. */
function parseSchema(json: string | null): unknown {
  if (json === null) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/** Page annotations as small JSON scalars only, kept verbatim for display and risk checks. */
function cleanAnnotations(a: unknown): PageToolAnnotations | undefined {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a).slice(0, MAX_ANNOTATIONS)) {
    if (k.length > 64) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 256)) {
      out[k] = v;
    }
  }
  return out as PageToolAnnotations;
}

// ---------------------------------------------------------------------------------------------
// Calling

/**
 * Call a listed page tool (spec §9.6.4). The run fence and argument validation are the caller's
 * job. Re-confirms that the tool is still registered in the same frame, origin, and document with
 * the same definition hash; otherwise returns `unavailable` without dispatching. Never throws.
 *
 * Outcomes after dispatch: a missing result at the deadline, a cancel mid-call, or a lost context
 * are `uncertain` (the page may have acted; late results are discarded). A non-alert dialog during
 * the call, or an error asking for user interaction, is `needs_attention` + needsUserInteraction.
 * `raw` carries the full parsed result when it is at most LIMITS.batchMaxBytes; `outcome.data`
 * carries at most LIMITS.webmcpResultMaxBytes of it.
 */
export async function callPageTool(
  t: CdpTarget,
  tool: PageToolRecord,
  args: unknown,
  signal: AbortSignal,
): Promise<{ outcome: ToolOutcome; raw?: unknown; needsUserInteraction?: boolean }> {
  const started = Date.now();
  const label = truncateUtf8(tool.name.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' '), 64); // one-line, bounded
  const done = (r: { outcome: ToolOutcome; raw?: unknown; needsUserInteraction?: boolean }) => {
    diag('webmcp.call', {
      status: r.outcome.status,
      ms: Date.now() - started,
      tool: tool.definitionHash.slice(0, 12),
      needsUserInteraction: r.needsUserInteraction === true,
    });
    return r;
  };
  const gone = (why: string) =>
    done({
      outcome: {
        status: 'unavailable',
        summary: `Page tool "${label}" is not available: ${why}.`,
        hint: 'Call webmcp_list to see the current page tools.',
      },
    });
  const cancelled = () => done({ outcome: { status: 'cancelled', summary: 'Cancelled before the page tool was called.' } });

  if (signal.aborted) return cancelled();
  if (t.documentEpoch !== tool.documentEpoch) return gone('the page changed since it was listed');

  // WebMCP input is always an object; JSON.stringify fails on cycles/BigInt.
  const input = args ?? {};
  let argsJson: string | undefined;
  if (typeof input === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    try {
      argsJson = JSON.stringify(input);
    } catch {
      argsJson = undefined;
    }
  }
  if (argsJson === undefined) {
    return done({ outcome: { status: 'invalid_input', summary: 'Page tool arguments must be a JSON object.' } });
  }

  // Spec §9.6.3/§9.6.4: same name, definition hash, document epoch, frame, and origin — or unavailable.
  try {
    const frame = (await sameOriginFrames(t)).find((f) => f.id === tool.frameId);
    if (!frame || frame.origin !== tool.origin) return gone('its frame navigated or was removed');
    // No context retry: a vanished world means the frame's document changed since listing.
    // Only this tool crosses CDP, not the frame's whole inventory.
    const raw = (await listFrame(t, frame.id, MAX_LISTING_CHARS, false, tool.name)).tools.find((x) => x.name === tool.name);
    if (!raw) return gone('it is no longer registered');
    const current = await toRecord(raw, frame, tool.documentEpoch);
    if (current.definitionHash !== tool.definitionHash) return gone('its definition changed');
  } catch (e) {
    return gone(`its registration could not be confirmed (${errorText(e)})`);
  }
  if (t.documentEpoch !== tool.documentEpoch) return gone('the page changed since it was listed');
  if (held(t, signal)) return cancelled(); // Stop, or a pause that began during the re-check (spec §10)

  // Dispatch, racing the host deadline, cancellation, and dialogs.
  const callId = crypto.randomUUID();
  type Race =
    | { kind: 'done'; value: CallResult }
    | { kind: 'failed'; error: unknown }
    | { kind: 'deadline' }
    | { kind: 'aborted' }
    | { kind: 'dialog'; dialogType: string };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => {};
  let offDialog = (): void => {};
  const race = await new Promise<Race>((resolve) => {
    inWorld<CallResult>(t, tool.frameId, CALL_FN, [tool.name, argsJson, callId, LIMITS.batchMaxBytes], false).then(
      (value) => resolve({ kind: 'done', value }),
      (error) => resolve({ kind: 'failed', error }),
    );
    timer = setTimeout(() => resolve({ kind: 'deadline' }), LIMITS.webmcpCallDeadlineMs);
    onAbort = () => resolve({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    // A confirm/prompt/leave-page dialog during the call is the tool asking the user (spec §9.6.5).
    // Alerts are auto-accepted by the driver and don't block.
    offDialog = t.on((method, params) => {
      if (method === 'Page.javascriptDialogOpening' && params?.type !== 'alert') {
        resolve({ kind: 'dialog', dialogType: String(params?.type ?? 'dialog') });
      }
    });
  });
  clearTimeout(timer);
  signal.removeEventListener('abort', onAbort);
  offDialog();

  const uncertain = (summary: string) =>
    done({
      outcome: {
        status: 'uncertain',
        summary,
        hint: 'Call inspect_page to check what the tool did before trying again.',
      },
    });
  switch (race.kind) {
    case 'deadline':
      abortInPage(t, tool.frameId, callId);
      return uncertain(
        `Page tool "${label}" gave no result within ${LIMITS.webmcpCallDeadlineMs / 1000} s; it may still have acted.`,
      );
    case 'aborted':
      abortInPage(t, tool.frameId, callId);
      return uncertain(`Page tool "${label}" was cancelled while running; it may have acted.`);
    case 'dialog':
      return done({
        outcome: {
          status: 'needs_attention',
          summary: `Page tool "${label}" opened a ${race.dialogType} dialog and is waiting for the user.`,
        },
        needsUserInteraction: true,
      });
    case 'failed':
      // The context was gone before the call started: nothing ran.
      if (isMissingContext(race.error)) return gone('its frame navigated');
      return uncertain(`Page tool "${label}" was interrupted (${errorText(race.error)}); it may have acted.`);
    case 'done':
      return done(mapResult(race.value, label));
  }
}

function mapResult(v: CallResult, label: string): { outcome: ToolOutcome; raw?: unknown; needsUserInteraction?: boolean } {
  if (!v || typeof v !== 'object') {
    return { outcome: { status: 'error', summary: `Page tool "${label}" returned no readable result.` } };
  }
  if (!v.ok) {
    const error = { name: String(v.name), message: truncateUtf8(String(v.message), 1024) };
    if (/requestUserInteraction|user[\s_-]*(interaction|activation|confirmation|gesture)/i.test(`${error.name} ${error.message}`)) {
      return {
        outcome: { status: 'needs_attention', summary: `Page tool "${label}" needs the user to act on the page.`, data: { error } },
        needsUserInteraction: true,
      };
    }
    const hint = 'Call webmcp_list to see the current page tools.';
    switch (error.name) {
      // The draft spec rejects with these before the tool's own code runs.
      case 'NotFoundError':
        return { outcome: { status: 'unavailable', summary: `Page tool "${label}" is no longer registered.`, hint } };
      case 'NotAllowedError':
      case 'NotSupportedError':
      case 'InvalidStateError':
        return { outcome: { status: 'unavailable', summary: `The page refused to run tool "${label}".`, hint, data: { error } } };
      case 'DataError':
        return { outcome: { status: 'invalid_input', summary: `The page could not read the arguments for "${label}".`, data: { error } } };
      case 'AbortError': // target document unloaded mid-call
        return {
          outcome: {
            status: 'uncertain',
            summary: `Page tool "${label}" was interrupted by a page change; it may have acted.`,
            hint: 'Call inspect_page to check what the tool did before trying again.',
            data: { error },
          },
        };
      default:
        return { outcome: { status: 'error', summary: `Page tool "${label}" failed.`, data: { error } } };
    }
  }

  // WebMCP returns null when the tool started a navigation; the result lives on the next page.
  if (v.text === null) {
    return {
      outcome: {
        status: 'success',
        summary: `Page tool "${label}" ran and started a navigation.`,
        hint: 'Call inspect_page to observe the new page.',
        data: { result: null, truncated: false, bytes: 0 },
      },
    };
  }

  const cut = v.length > v.text.length; // already cut in the page at LIMITS.batchMaxBytes chars
  const bytes = utf8Length(v.text);
  // The draft spec resolves with the JSON serialization of the tool's return value; some builds
  // hand back a bare string. Parse when it is JSON, otherwise keep the text.
  let value: unknown = v.text;
  if (!cut) {
    try {
      value = JSON.parse(v.text);
    } catch {
      value = v.text;
    }
  }
  const fits = !cut && bytes <= LIMITS.webmcpResultMaxBytes;
  const raw = !cut && bytes <= LIMITS.batchMaxBytes ? value : undefined;
  const size = cut ? `more than ${LIMITS.batchMaxBytes} characters` : `${bytes} bytes`;
  const note = fits ? '' : raw !== undefined ? ' (truncated for the model; full result kept)' : ' (truncated; too large to keep)';
  return {
    outcome: {
      status: 'success',
      summary: `Page tool "${label}" returned ${size}${note}.`,
      data: { result: fits ? value : truncateUtf8(v.text, LIMITS.webmcpResultMaxBytes), truncated: !fits, ...(cut ? {} : { bytes }) },
    },
    raw,
  };
}

/** Best effort: signal the in-page AbortController so a well-behaved tool stops after we give up. */
function abortInPage(t: CdpTarget, frameId: string, callId: string): void {
  inWorld(t, frameId, ABORT_FN, [callId], false).catch(() => {});
}

// ---------------------------------------------------------------------------------------------

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

function errorText(e: unknown): string {
  return String((e as Error)?.message ?? e).slice(0, 200);
}

function chromeMajor(): string | undefined {
  return /Chrome\/(\d+)/.exec(globalThis.navigator?.userAgent ?? '')?.[1];
}
