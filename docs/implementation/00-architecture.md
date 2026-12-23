# Architecture and module contracts

This is the build contract for v1 (spec §17 Phase 0 + Phase 1). Each module below lists the exports other
modules depend on. Implement exactly these signatures; add private helpers freely. Shared contract files
(`lib/shared/*.ts`, `lib/engine/types.ts`, `lib/cdp/target.ts`) are fixed — don't change them without
updating every consumer.

## Layout

```
entrypoints/
  background.ts                 service worker: wires listeners at module init, owns the SessionController
  sidepanel/                    React sidebar (renders PanelState, sends PanelCommand; never owns the loop);
                                use-recording.ts is the message box while recording
lib/
  shared/types.ts protocol.ts limits.ts diag.ts image-type.ts   contracts (types/constants only, diag ring, image signatures)
  shared/attention-notice.ts    opt-in attention notice mirroring the `!` badge; a click opens the tab's own sidebar (spec §10, §12.1)
  engine/types.ts               AgentEngine contract (spec §6.3)
  engine/ai-sdk.ts              AI SDK engine: host-owned streamText loop (spec §7)
  engine/providers.ts           AI SDK model per provider route; with ai-sdk.ts, the only AI SDK importers (spec §7.2.1)
  engine/gateway-fetch.ts       destination-restricted fetch (spec §7.2, §13)
  agent/models.ts               curated model list + image support (spec §7.2)
  agent/instructions.ts         system instructions builder (spec §7.3)
  agent/attachments.ts          attached files → one engine prompt: text blocks + image blocks (spec §7.7)
  cdp/recorder.ts               recording: passive debugger session, listener in every frame (spec §3.8)
  cdp/recorder-page.ts          the page listener itself: events and names, secrets decided in the page
  cdp/target.ts                 CdpTarget/TabTarget contract
  cdp/driver.ts                 chrome.debugger transport, dialogs, epochs, console (spec §6.4, §9.4)
  cdp/snapshot.ts               semantic snapshot + element refs + extract (spec §9.1)
  cdp/actions.ts                click/hover/fill/press_key/select/set_checked/scroll/wait/navigate/history/console/capture (spec §9.2)
  cdp/script.ts                 run_script extract/action runner (spec §9.5)
  data/export.ts                CSV/JSON export, field inference, dedupe (spec §9.5.5)
  webmcp/policy.ts              name sanitizing, definition hash, risk signals, arg validation (spec §9.6)
  webmcp/bridge.ts              WebMCP detection/list/call via debugger isolated world (spec §9.6.2)
  session/store.ts              IndexedDB + chrome.storage persistence (spec §6.5)
  session/state.ts              pure status transitions (spec §8.2)
  session/lifecycle.ts          panel/tab lifecycle classifier (spec §4.1)
  session/grants.ts             grant coverage rules (spec §10.1, §9.5.3, §9.6.5)
  session/controller.ts         session coordinator: runs, fencing, attention, journal, recovery
  session/recording.ts          the one recording: slot, step stream, tidy-up check (spec §3.8)
  session/recorded-steps.ts     events → numbered steps, and isFaithful for the tidied text
  tools/index.ts                HostToolSpec definitions + validation + fence + journaling (spec §9)
  credentials/vault.ts          session key + passkey-encrypted remember (spec §13.1)
tests/
  unit/                         vitest (tricky deterministic logic only)
  e2e/                          Playwright, unpacked build + fixture pages (spec §16)
```

## Conventions

- TypeScript strict, no `any` in exported signatures except CDP payloads.
- No `eval`, `new Function`, or deps that need them (MV3 CSP, spec §12.2).
- Model-supplied JavaScript runs only through `lib/cdp/script.ts` via `chrome.debugger`.
- Every browser effect goes through a `CdpTarget` obtained from the session — never the active tab.
- IDs: `crypto.randomUUID()`.
- Diagnostics: `diag(kind, data)` from `lib/shared/diag.ts`, redacted (no values, no keys, no page text).
- Cite the spec section in comments where a rule is non-obvious.
- Ponytail: smallest correct implementation; mark known ceilings with `// ponytail:` comments.

## Module exports

Final, reviewed APIs (with behavior details and integration obligations) are in each module's own doc in this folder; where this section and a module doc differ, the module doc wins.

### lib/engine/ai-sdk.ts
```ts
export const aiSdkEngine: AgentEngine;   // id 'ai-sdk', version '7.0.180', capabilities {checkpoint:true, steer:true, imageToolResults:true}
export function redactError(error: unknown, secret: string): Error;
```
- One `streamText` call per step over a JSON history the conversation keeps; `toolCallConcurrency: 1`, so browser-control calls run one at a time.
- A tool result is the outcome's JSON (`error-text` for a failed status); screenshots follow the step's tool results in a host-written user message, only for a model that reads images.
- Maps stream parts: text-delta→text, tool-call→tool_start, tool-result/tool-error→tool_end; drops reasoning. Queued steering enters the history before the next step and emits steering_applied once the provider accepts that request, which means delivered.

### lib/engine/providers.ts
```ts
export function languageModel(route: ModelRoute, apiKey: string, fetch: typeof globalThis.fetch, sessionId?: string): LanguageModel;
```
Gateway, OpenRouter, or OpenCode Go (chat completions or Anthropic messages); see [providers.md](providers.md).

### lib/engine/gateway-fetch.ts
```ts
export function createGatewayFetch(opts?: { timeoutMs?: number; idleMs?: number; origin?: string; onRequest?(info: { url: string; status?: number; ms: number; error?: string }): void }): typeof fetch;
```
Allows only its one provider origin (https; the AI Gateway by default). Preserves the caller's AbortSignal, adds a header timeout and an idle timeout on the response body, never logs headers.

### lib/agent/models.ts
```ts
export const CURATED_MODELS: ModelOption[];
export function modelOption(id: string): ModelOption;      // curated entry or {id, label:id, image:false, tested:false}
export function isValidModelId(id: string): boolean;        // "provider/model", bounded, safe chars
```

### lib/agent/instructions.ts
```ts
export function buildInstructions(ctx: { tabId: number; url: string; title: string; task: string; image: boolean;
  webmcpAvailable: boolean; pageToolNames: string[]; recoverySummary?: string; recoveryKind?: 'resume' | 'follow_up' }): string;
```

### lib/agent/attachments.ts
```ts
export function promptInput(text: string, attachments?: readonly Attachment[]): EnginePrompt;  // the text alone when nothing is attached
export function appendText(prompt: EnginePrompt, text: string): EnginePrompt;                  // a queued note after the prompt's own text
```
Text files become delimited `<attachment name type>` blocks (content defanged against its own closing tag, clipped, capped
total); images become image blocks after the text, as the engine takes them.

### lib/shared/image-type.ts
```ts
export function imageTypeOf(bytes: Uint8Array): ImageMime | null;  // PNG, JPEG, GIF or WebP, by its signature
```
The four image types the engine accepts. The sidebar uses it to correct or refuse a mislabelled image before sending, and the
worker uses it on the command so a mismatched image is a refused command rather than a failed turn.

### lib/cdp/driver.ts
```ts
export async function attachTabTarget(tabId: number, onSignal: (s: TargetSignal) => void, dispatchOpen?: () => boolean): Promise<TabTarget>;
// target.ts: CdpTarget.dispatchOpen?(): the run's dispatch fence, set by the controller (spec §4.1, §10)
export function held(t: CdpTarget, signal: AbortSignal): boolean;   // Stop, or dispatchOpen() false: dispatch nothing
```
Attaches `chrome.debugger` 1.3 to `{tabId}`, enables Page/Runtime/DOM/Log/Network(on demand ok)/Target auto-attach (flatten) for OOPIFs, `Emulation.setFocusEmulationEnabled`, `Page.setLifecycleEventsEnabled`, file-chooser interception, handles `Page.javascriptDialogOpening` (alert → accept + signal autoHandled), tracks epochs (per tab, never reused across attaches)/main frame/url, console ring, detach (`chrome.debugger.onDetach`, incl. `canceled_by_user`). Signals: `navigated`, `dialog`, `popup` (user-gesture `Page.windowOpen`), `file_chooser`, `detached`. Never activates tabs/windows, never `Page.bringToFront`.

### lib/cdp/snapshot.ts
```ts
export interface ElementRef { ref: string; backendNodeId: number; frameId: string; sessionId?: string; epoch: number; snapshotId: string; role: string; name: string }
export class RefRegistry { clear(): void; get(ref: string): ElementRef | undefined; }
export interface PageSnapshot { snapshotId: string; url: string; title: string; tabId: number; documentEpoch: number; text: string; truncated: boolean; refCount: number }
export async function inspectPage(t: CdpTarget, refs: RefRegistry, opts: { mode?: 'full' | 'interactive' | 'delta'; regionRef?: string; maxChars?: number }): Promise<PageSnapshot>;
export type Resolved = { ok: true; el: ElementRef; objectId: string } | { ok: false; status: 'stale_reference' | 'not_found'; hint: string };
export async function resolveRef(t: CdpTarget, refs: RefRegistry, ref: string): Promise<Resolved>;
export async function extractContent(t: CdpTarget, refs: RefRegistry, opts: { ref?: string; maxChars?: number }): Promise<ToolOutcome>;
```
Format: agent-browser style indented AX tree, interactive elements get `[ref=eN]`; password/secret values never included; delta mode vs previous snapshot.

### lib/cdp/actions.ts
All return `Promise<ToolOutcome>` and verify the result (spec §9.2). `signal` aborts waits. Each checks `held(t, signal)` as its last step before dispatch, so a pause that began during its own awaits sends nothing (`cancelled`); `script.ts` (action mode) and `callPageTool` do the same.
```ts
export function click(t: TabTarget, refs: RefRegistry, i: { ref: string }, signal: AbortSignal): Promise<ToolOutcome>;
export function hover(t, refs, i: { ref: string }, signal): Promise<ToolOutcome>;
export function fill(t, refs, i: { ref: string; value: string; mode?: 'replace' | 'append' }, signal): Promise<ToolOutcome>;
export function pressKey(t, refs, i: { key: string; modifiers?: ('Alt'|'Control'|'Meta'|'Shift')[]; ref?: string }, signal): Promise<ToolOutcome>;
export function selectOption(t, refs, i: { ref: string; value?: string; label?: string }, signal): Promise<ToolOutcome>;
export function setChecked(t, refs, i: { ref: string; checked: boolean }, signal): Promise<ToolOutcome>;
export function scroll(t, refs, i: { ref?: string; direction: 'up'|'down'|'left'|'right'; amount?: number }, signal): Promise<ToolOutcome>;
export function waitFor(t, refs, i: { text?: string; textGone?: string; urlIncludes?: string; ref?: string; refGone?: string; timeoutMs?: number }, signal): Promise<ToolOutcome>;
export function navigate(t: TabTarget, i: { url: string }, signal): Promise<ToolOutcome>;          // http(s) only
export function navigateHistory(t: TabTarget, i: { action: 'back'|'forward'|'reload' }, signal): Promise<ToolOutcome>;
export function readConsole(t: TabTarget): ToolOutcome;
export function capturePage(t: TabTarget): Promise<ToolOutcome>;   // target-specific Page.captureScreenshot; never captureVisibleTab
```

### lib/cdp/script.ts
```ts
export interface ScriptRequest { mode: 'extract' | 'action'; purpose: string; code: string; args?: unknown; frameId?: string;
  effects?: ScriptEffect[]; world?: 'isolated' | 'page'; limit?: number; deadlineMs?: number }
export interface ScriptRun { outcome: ToolOutcome; records?: Record<string, unknown>[]; value?: unknown; truncated: boolean;
  frameId: string; url: string; codeHash: string; durationMs: number;
  observed: { navigated: boolean; network: boolean; dialog: boolean } }
export function validateScriptRequest(req: unknown): { ok: true; req: ScriptRequest } | { ok: false; error: string };
export async function runScript(t: CdpTarget, req: ScriptRequest, signal: AbortSignal): Promise<ScriptRun>;
```
Extract: dedicated isolated world, `Runtime.compileScript` syntax check, `Runtime.evaluate` with `throwOnSideEffect`, `timeout`, `returnByValue`, no user gesture, no command-line API, explicit `contextId`, epoch-bound, fail closed. Action: isolated (default) or page world, `awaitPromise`, host deadline, watches navigation/network/dialog during the run. One evaluation at a time.

### lib/data/export.ts
```ts
export function inferFields(rows: Record<string, unknown>[], max?: number): string[];   // capped at FIELDS_MAX (500) by default
export function toCsv(rows: Record<string, unknown>[], fields: string[]): string;   // RFC 4180 + formula-injection guard
export function toJson(rows: Record<string, unknown>[]): string;
export function mergeRows(existing: Record<string, unknown>[], incoming: Record<string, unknown>[], key?: string): { rows: Record<string, unknown>[]; added: number; duplicates: number };
export function normalizeRecords(value: unknown): { rows: Record<string, unknown>[] } | { error: string };
```

### lib/webmcp/policy.ts
```ts
export function sanitizeToolName(name: string, taken: Set<string>): string;          // 'page__' + [A-Za-z0-9_-], ≤64, suffix on collision
export async function definitionHash(name: string, description: string, schema: unknown): Promise<string>;
export function riskSignals(tool: { name: string; description: string; inputSchema: unknown; annotations?: PageToolAnnotations }, purpose?: string): string[];
export function grantForbidden(signals: string[], tool: { name: string; description: string }): boolean;   // purchase/payment/send/delete/transfer
export function validateArgs(schema: unknown, args: unknown): { ok: true } | { ok: false; error: string };   // @cfworker/json-schema; unsupported features rejected
export function untrustedDescription(origin: string, description: string): string;   // prefix + truncate (spec §9.6.3)
```

### lib/webmcp/bridge.ts
```ts
export interface WebMcpDetection { available: boolean; apiShape?: string; reason?: string }
export async function detectWebMcp(t: CdpTarget): Promise<WebMcpDetection>;
export async function listPageTools(t: CdpTarget): Promise<{ tools: PageToolRecord[]; toolSetHash: string }>;   // main + same-origin frames
export async function callPageTool(t: CdpTarget, tool: PageToolRecord, args: unknown, signal: AbortSignal): Promise<{ outcome: ToolOutcome; raw?: unknown; needsUserInteraction?: boolean }>;
```
Own isolated world (`sidehands-webmcp`), separate from the script runner's. Never the page main world. API shape probed: `navigator.modelContextTesting` (listTools/executeTool) and variants.

### lib/session/store.ts
```ts
export const store: {
  putSession(s: SessionRecord): Promise<void>; getSession(id: string): Promise<SessionRecord | undefined>;
  allSessions(): Promise<SessionRecord[]>; deleteSession(id: string): Promise<void>;
  appendActivity(entries: ActivityEntry[]): Promise<void>; activity(sessionId: string, limit: number): Promise<ActivityEntry[]>;
  putAction(a: ActionRecord): Promise<void>; actions(sessionId: string): Promise<ActionRecord[]>;
  putDataset(d: DatasetRecord): Promise<void>; getDataset(id: string): Promise<DatasetRecord | undefined>;
  datasetsFor(sessionId: string): Promise<DatasetSummary[]>; deleteDataset(id: string): Promise<void>;
  putCheckpoint(c: { id: string; sessionId: string; engineId: string; engineVersion: string; bytes: Uint8Array; createdAt: number }): Promise<void>;
  clearSessionData(sessionId: string): Promise<void>;   // activity, actions, datasets, checkpoints, session
};
export interface Prefs { infobarNoticeSeen: boolean; lastModelId: string | null }
export const prefs: { get(): Promise<Prefs>; set(patch: Partial<Prefs>): Promise<void> };
export async function getBrowserSessionId(): Promise<string>;   // stable for this browser lifetime (chrome.storage.session)
```

### lib/session/state.ts
```ts
export type SessionEvent = 'start' | 'pause' | 'respond' | 'stop' | 'stopped' | 'complete' | 'fail' | 'interrupt' | 'resume' | 'settle';
export function transition(from: SessionStatus, ev: SessionEvent, attention?: AttentionCategory | null): SessionStatus | null;   // null = illegal
export function isActive(s: SessionStatus): boolean;      // running | needs_attention | stopping
export function canResume(s: SessionStatus, attention?: AttentionCategory | null): boolean;     // interrupted | stopped | failed | needs_attention(sidebar_closed)
export function acceptsMessage(s: SessionStatus): 'steer' | 'follow_up' | 'reject';
```

### lib/session/lifecycle.ts
```ts
export type LifecycleInput =
  | { kind: 'panel_connected'; tabId: number; at: number }
  | { kind: 'panel_disconnected'; tabId: number; at: number }
  | { kind: 'panel_closed_event'; tabId?: number; windowId: number; at: number }   // chrome.sidePanel.onClosed
  | { kind: 'tab_activated'; tabId: number; windowId: number; at: number }
  | { kind: 'tab_removed'; tabId: number; windowClosing: boolean; at: number }
  | { kind: 'tab_replaced'; addedTabId: number; removedTabId: number; at: number }
  | { kind: 'tab_moved_window'; tabId: number; windowId: number; at: number };
export type CloseClassification = 'hidden' | 'explicit_close' | 'tab_closed' | 'unclassified';
export function classifyDisconnect(tabId: number, history: LifecycleInput[], tabState: { exists: boolean; active: boolean; windowId?: number }): CloseClassification;
export function closeAction(c: CloseClassification, policy?: 'pause' | 'stop'): 'none' | 'pause' | 'stop';
export const DISCONNECT_SKEW_MS: number;
```

### lib/session/grants.ts
```ts
export function actionGrantCovers(g: Grant, req: { origin: string; world: 'isolated'|'page'; effects: ScriptEffect[] }): boolean;
export function webmcpGrantCovers(g: Grant, req: { toolName: string; origin: string; definitionHash: string }): boolean;
export function actionScriptGrantable(req: { world: 'isolated'|'page'; effects: ScriptEffect[] }): boolean;
export function grantsAfterOriginChange(grants: Grant[], newOrigin: string, previousOrigin: string): Grant[];
```

### lib/credentials/vault.ts
```ts
export async function encryptWithPasskey(secret: string, e: PasskeyInput): Promise<PasskeySecret>;
export async function decryptWithPasskey(blob: PasskeySecret, prf: string): Promise<string>;   // throws generic Error on failure
export interface PasskeySecret { v: 1; credentialId: string; ciphertext: string; iv: string }   // base64 fields
export const vault: {
  state(): Promise<CredentialState>; remembered(): Promise<boolean>; passkey(): Promise<string | null>;
  setKey(key: string, passkey?: PasskeyInput): Promise<void>;
  unlockWithPasskey(prf: string): Promise<boolean>;
  lock(): Promise<void>; forget(): Promise<void>;
  getKey(): Promise<string | null>;   // service worker only
};
```

### lib/tools/index.ts, lib/session/controller.ts, entrypoints/*
Built in the integration phase against the modules above; see their own docs.
