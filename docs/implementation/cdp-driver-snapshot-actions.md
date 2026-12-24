# CDP module: debugger driver, semantic snapshot, interaction actions

The `cdp` module group from [00-architecture.md](00-architecture.md). It is the only code that drives the assigned tab
through `chrome.debugger`: it attaches to that one tab, turns its accessibility tree into a compact snapshot with
element refs, and runs verified interactions (click, fill, keys, select, scroll, waits, navigation, console, capture).

This document supersedes `cdp.md`, which describes the module before the review fixes listed at the end.

| File | Role |
| --- | --- |
| `lib/cdp/driver.ts` | `attachTabTarget()` returns the `TabTarget` for one tab: transport, dialogs, document epochs, console ring, OOPIF child sessions, detach. |
| `lib/cdp/snapshot.ts` | `inspectPage()`, `RefRegistry`, `resolveRef()`, `extractContent()`, plus the shared timeout helpers and `defang()`. |
| `lib/cdp/actions.ts` | `click`, `hover`, `fill`, `pressKey`, `selectOption`, `setChecked`, `scroll`, `waitFor`, `navigate`, `navigateHistory`, `readConsole`, `capturePage`. |

## Spec coverage

| Spec | Where |
| --- | --- |
| §3.2 no tab/window activation, no OS input, no clipboard, scroll only the assigned document | all actions; shortcut policy; new-tab refusal in the click hit test; leave-page guard before anything that would leave a page with a `beforeunload` handler (Phase 0 P8) |
| §4, A14, A17 dialog policy (alert auto-accepted, others need the user); foreground-only steps pause | driver dialog handling; `needs_attention` from click/press_key/navigation; leave-page guard |
| §6.4 `chrome.debugger` transport, explicit target, never the active tab | driver |
| §8.1 document epoch invalidates refs | driver epoch, `RefRegistry.sync()` |
| §8.3, A05, A21 nothing dispatched after Stop; Stop stays effective | signal checks before every dispatch point; bounded renderer calls |
| §4.1, §10 no dispatch while the run waits for the user | `held(t, signal)` (Stop or `t.dispatchOpen()` false) as the last check before every dispatch point |
| §9 tool contracts, argument validation independent of the model | every exported action |
| §9.1 bounded snapshot, refs, interactive filter, delta, no secrets | `inspectPage`, `renderTree`, `defang`, secret checks |
| §9.2 resolve, revalidate, dispatch, observe, verified outcome | `withRef` and each action |
| §9.3 OOPIFs, finite waits, no network-idle waits | driver auto-attach, `frameSession`, `waitFor` |
| §9.4 focus emulation, lifecycle state, `Input.insertText`, target-specific capture, popups | driver attach; `fill`; `capturePage`; popup detection |
| §11.2, A18 never blindly replay a form submission | `navigateHistory` reload guard |
| A11/A12 stale refs rejected, never guessed | `resolveRef` |
| A13 capture only this tab, else `unsupported` | `capturePage` |
| A20/A49 detach and infobar cancel | driver `onDetach` |
| A24/A40 page text can't widen scope | `defang` on every page string shown to the model |

## Public API

```ts
// driver.ts
// dispatchOpen: the run's dispatch fence, exposed as TabTarget.dispatchOpen (set by the session controller)
export function attachTabTarget(tabId: number, onSignal: (s: TargetSignal) => void, dispatchOpen?: () => boolean): Promise<TabTarget>;
// target.ts
export function held(t: CdpTarget, signal: AbortSignal): boolean;   // signal.aborted || t.dispatchOpen?.() === false
export function frameSession(t: object, frameId: string): string | undefined;   // OOPIF child session for a frame

// snapshot.ts
export interface ElementRef { ref: string; backendNodeId: number; frameId: string; sessionId?: string; epoch: number; snapshotId: string; role: string; name: string }
export class RefRegistry { clear(): void; get(ref: string): ElementRef | undefined;
  sync(epoch: number): void; nextSnapshotId(): string; assign(el: Omit<ElementRef, 'ref'>): string; wasIssued(ref: string): boolean;
  epoch: number; last: LastSnapshot | undefined }
export interface PageSnapshot { snapshotId: string; url: string; title: string; tabId: number; documentEpoch: number; text: string; truncated: boolean; refCount: number }
export type Resolved = { ok: true; el: ElementRef; objectId: string } | { ok: false; status: 'stale_reference' | 'not_found'; hint: string };
export async function inspectPage(t: CdpTarget, refs: RefRegistry, opts: { mode?: 'full' | 'interactive' | 'delta'; regionRef?: string; maxChars?: number }): Promise<PageSnapshot>;
export async function resolveRef(t: CdpTarget, refs: RefRegistry, ref: string): Promise<Resolved>;
export async function extractContent(t: CdpTarget, refs: RefRegistry, opts: { ref?: string; maxChars?: number }): Promise<ToolOutcome>;
// helpers (exported for tests and other cdp modules)
export const defang: (s: string) => string;
export class PageTimeout extends Error {}      // the renderer did not answer in time
export class Aborted extends Error {}          // the caller's signal aborted a wait
export const PAGE_CALL_TIMEOUT_MS = 5_000;
export function timed<T>(p: Promise<T>, ms: number, signal?: AbortSignal, timeoutError?: () => Error): Promise<T>;
export function renderTree(doc: FrameDoc, start: AXNode, o: RenderOptions): string[];
export function diffLines(prev: string[], next: string[]): { added: string[]; removed: number; removedRefs: string[] };
export function fitText(head: string[], body: string[], maxChars: number): { text: string; truncated: boolean };
export function isSecretField(nodeName: string, attrs: Record<string, string>): boolean;
export const SECRET_AUTOCOMPLETE: RegExp, SECRET_NAME: RegExp, PAGE_IS_SECRET: string;

// actions.ts: every action returns a verified ToolOutcome and never throws
export function click(t: TabTarget, refs: RefRegistry, i: { ref: string; text?: string }, signal: AbortSignal): Promise<ToolOutcome>;
export function hover(t: TabTarget, refs: RefRegistry, i: { ref: string }, signal: AbortSignal): Promise<ToolOutcome>;
export function fill(t: TabTarget, refs: RefRegistry, i: { ref: string; value: string; mode?: 'replace' | 'append' }, signal: AbortSignal): Promise<ToolOutcome>;
export function pressKey(t: TabTarget, refs: RefRegistry, i: { key: string; modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[]; ref?: string }, signal: AbortSignal): Promise<ToolOutcome>;
export function selectOption(t: TabTarget, refs: RefRegistry, i: { ref: string; value?: string; label?: string }, signal: AbortSignal): Promise<ToolOutcome>;
export function setChecked(t: TabTarget, refs: RefRegistry, i: { ref: string; checked: boolean }, signal: AbortSignal): Promise<ToolOutcome>;
export function scroll(t: TabTarget, refs: RefRegistry, i: { ref?: string; direction: 'up' | 'down' | 'left' | 'right'; amount?: number }, signal: AbortSignal): Promise<ToolOutcome>;
export function waitFor(t: TabTarget, refs: RefRegistry, i: { text?: string; textGone?: string; urlIncludes?: string; ref?: string; refGone?: string; timeoutMs?: number }, signal: AbortSignal): Promise<ToolOutcome>;
export function navigate(t: TabTarget, i: { url: string }, signal: AbortSignal): Promise<ToolOutcome>;
export function navigateHistory(t: TabTarget, i: { action: 'back' | 'forward' | 'reload' }, signal: AbortSignal): Promise<ToolOutcome>;
export function readConsole(t: TabTarget): ToolOutcome;
export function capturePage(t: TabTarget): Promise<ToolOutcome>;
// leave-page guard for other dispatchers (action scripts, WebMCP calls); see "Leave-page guard"
export function leaveGuard(t: CdpTarget, signal: AbortSignal, failClosed: boolean, what: string): Promise<ToolOutcome | undefined>;
// pure helpers
export function validateNavigationUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string };
export function keyDefinition(input: string): KeyDef | undefined;
export function parseKeyCombo(input: string, modifiers?: Modifier[]): { def: KeyDef; modifiers: Modifier[] } | { error: string; blocked?: true };
export function redactSecrets(s: string): string;
export function visibleCenter(quads: number[][], dx: number, dy: number, vw: number, vh: number): { x: number; y: number } | null;
```

`inspectPage` throws on transport failure, including `PageTimeout` when the renderer doesn't answer. Map a
`PageTimeout` to `needs_attention`, and any other throw to `error`. All other exports return outcomes.

## Wiring for the session controller and tools layer

```ts
const target = await attachTabTarget(session.ownerTabId, (s) => controller.onTargetSignal(s));
//   'navigated' → bump session.documentEpoch; if s.userInitiated, pause and re-observe (spec §4)
//   'dialog'    → alert: record only (autoHandled); others: needs_attention, then target.handleDialog(accept, text)
//   'detached'  → 'canceled_by_user' = Stop (A49); anything else = interrupted (A20). No more actions.
const refs = new RefRegistry();                                       // one per session; clears itself on epoch change
const snap = await inspectPage(target, refs, { mode: 'interactive' }); // snap.text goes to the model
const out = await click(target, refs, { ref: 'e12' }, run.signal);     // journal it (spec §11.1)
await target.detach();                                                 // idempotent; no 'detached' signal for our own detach
```

The tools layer owns the run fence (spec §8.3): it checks the generation before calling an action and journals
`prepared` and `dispatched` around it. The actions guarantee the following:

- An aborted signal dispatches nothing.
- An abort during a pre-dispatch wait returns `cancelled` at once.
- Once input was dispatched, the action finishes observing and reports what happened.
- **`data.dispatched: true`** is on every non-success outcome reached after something that may change the page was
  sent (spec §11.1, A18): the mouse press of a click (also for `select_option` on an ARIA option and `set_checked`),
  the `fill` prep step (it clears the field in replace mode), the native `select_option` change (cleared again when the
  page function reports nothing changed), any key event of `press_key`, `Page.navigate`, and the `navigate_history`
  send. The tools layer then journals `uncertain`, never `failed`, which recovery could take as safe to repeat. Hover
  and scroll never set it (safe to repeat), and a pointer move alone does not count.

When an outcome is `needs_attention`, pause the run. If `data.popupUrl` is present, use the attention category `popup`.
If the summary names a dialog, use `dialog`. Otherwise use `foreground`.

`data.reason === 'beforeunload'` is the leave-page guard. Nothing was dispatched. The tools layer must:

- raise `manual_step` itself, so the user navigates or removes the guard. The outcome's hint tells the model not to ask
  again.
- word the card by `data.checked`. With `true`, the page has a guard. With `false`, the check failed (error or 2 s
  timeout), so whether a prompt would show is unknown, and the card must not claim one.
- settle the journal entry as `cancelled` ("cancelled before it was sent"), not `uncertain`.
- run `leaveGuard(t, signal, failClosed, what)` before any other dispatch that can leave the page: an action script
  whose effects include `navigate` or `submit` (fail closed), and a WebMCP call with any risk signal (fail open). Then
  map its outcome the same way. Done in `lib/tools/index.ts` (tools.md).

Journal retry classes (spec §11.1):

- `navigate_history` reload: `unsafe` (it reloads whatever produced the page).
- click, press_key, fill, select_option on a native select, set_checked: `reconcile`.
- inspect, extract, wait_for, scroll, read_console, capture: `safe`.

## Driver (`driver.ts`)

### Attach

Attaches to one tab are **queued per tab**. Each attach waits for the previous one to settle, then runs these steps:

1. Detach the driver this worker already holds for the tab (`live` map). There is only ever one driver per tab.
2. Register `chrome.debugger.onEvent` and `onDetach`. Both filter on `source.tabId === tabId`.
3. `debugger.attach({tabId}, '1.3')`. If Chrome reports "already attached", the driver detaches once and retries. That
   can only be a stale attachment of this extension, for example from before a worker restart, because the queue rules
   out a live or pending driver of this worker. Another extension's attachment can't be detached, so the retry fails
   with that extension's error.
4. `Page.enable`, `Runtime.enable`, `DOM.enable`, `Log.enable`, then `Page.setLifecycleEventsEnabled`, a best-effort
   `Page.setInterceptFileChooserDialog({enabled:true})` (below), `Emulation.setFocusEmulationEnabled({enabled:true})`,
   and a best-effort `Page.setWebLifecycleState({state:'active'})`.
5. `Page.getFrameTree` gives the initial `mainFrameId` and `url`. The URL includes the fragment.
6. Best effort: `Target.setAutoAttach({autoAttach:true, waitForDebuggerOnStart:false, flatten:true, filter:[{type:'iframe'}]})`.

If a required step fails, the driver removes its listeners, detaches (only if the attach succeeded), and rethrows
Chrome's own error. The Network domain is not enabled here; the script runner enables it on demand.

`attachPassiveTarget` shares the queue but runs none of the handling: it answers no dialog, intercepts no file chooser,
fakes no focus and leaves the lifecycle state alone, because the user is working in the page (spec §3.8).

### Recorder (`recorder.ts`, `recorder-page.ts`, spec §3.8)

`startRecorder(tabId, { event, navigated, ended })` attaches passively and installs the page listener in the tab and
each out-of-process frame (`Page.addScriptToEvaluateOnNewDocument` with `runImmediately`, in the isolated world
`sidehands-recorder`, with `Runtime.addBinding` limited to that world).

- The page script turns trusted input into small messages: it names the target, notes its row, item or card, and decides
  what is secret before a value leaves the page. `parseRecorded` checks each message's shape and size.
- The host acknowledges every message. A listener that hears nothing for 10 s removes itself: that covers a detach
  nobody asked for. `stop()` removes the listeners (waiting at most 1 s for a page that does not answer) and detaches.
- Starting gives up after 5 s on a page that does not answer (usually one showing a dialog).
- A new address within 2 s of a page event is that event's result; later ones that the user started are `Go to` steps.
- `RecordedSteps` (`lib/session/recorded-steps.ts`) merges, cleans, redacts and limits; its unit tests and
  `tests/e2e/recorder.spec.ts`, which runs the shipped page script on real pages, cover both halves.

### `send()` routing

- `send()` rejects once the target is detached.
- A `sessionId` must be a child session that this tab's auto-attach reported. Any other session id is rejected.
- Commands go to `{tabId}` or `{tabId, sessionId}`, never to another tab.

### OOPIF child sessions

On `Target.attachedToTarget` for an `iframe`, the driver records `sessionId ↔ frameId`. It then enables Page, Runtime,
DOM, focus emulation, and nested auto-attach on that session, and runs `runIfWaitingForDebugger` when needed. On
`Target.detachedFromTarget` it drops the session. `frameSession(t, frameId)` returns the session for an OOPIF. An
OOPIF's root frame id equals its target id.

### Epochs and navigation signals

| CDP event (tab session) | Effect |
| --- | --- |
| `Page.frameNavigated` without `parentId` (incl. bfcache restore) | `documentEpoch++`, `url` updated, signal `navigated {sameDocument:false}` |
| `Page.navigatedWithinDocument` for the main frame | `url` updated, epoch unchanged, signal `navigated {sameDocument:true}` |
| subframes, child sessions, other tabs | nothing |

Epochs are one sequence for the whole worker, across attachments and tabs: every attach and every new document takes
the next number (`lastEpoch`). The controller detaches while idle and re-attaches for the next turn, and navigations in
between are never observed, so an epoch from an earlier attachment must never match again: a start-snapshot page tool
or a ref bound to it would otherwise pass its epoch check on another document (spec §8.1, §9.6.3). A run also moves
between its tabs (spec §3.7), so a ref or a leave-page card from one tab must never match another tab's document.

### Popups and file choosers (spec §3.2, §9.4, A17)

- **`Page.windowOpen`** (any session of the tab, OOPIFs included) with `userGesture: true` signals
  `{ type: 'popup', url }`, whenever it happens: a `setTimeout` or `fetch` callback after the agent's click is outside
  the click's own watch window (J13). Phase 0 P8: a child tab's `tabs.openerTabId` is whichever tab was active, so this
  is the only reliable signal. Without a gesture Chrome blocks the popup, but the event still fires (probed:
  `userGesture: false`, no tab opens), so those are not signalled. A site allowed to open popups without a gesture is
  the ceiling.
- **File choosers** are intercepted (`Page.setInterceptFileChooserDialog`), so a script calling `input.click()` from
  a handler shows nothing and takes no foreground. `Page.fileChooserOpened` signals `{ type: 'file_chooser' }` once and
  turns interception off for the rest of the attachment, on the main session and every OOPIF session, so the user's
  own upload on the tab works; the next turn's re-attach turns it on again. Each OOPIF session gets interception at
  its setup while it is still on (status.md F2, J16b): a chooser opened in a cross-origin frame belongs to that frame's
  own session, out of the main session's reach.

`userInitiated` is a heuristic (`ponytail:`). A navigation counts as agent- or page-caused in either case:

- it follows `Page.frameRequestedNavigation` (main frame, `currentTab`) within 30 s, or
- it lands inside an `expectNavigation(windowMs)` window.

Either marker is consumed by the next main-frame navigation. A same-document navigation can count as the user only
for `navigationType: 'other'` (history traversal).

### Dialogs, detach, console

- **Dialogs:** one pending dialog at a time, because the tab and a child session can both report it.
  - `alert`: the driver sends `Page.handleJavaScriptDialog({accept:true})`, then signals `autoHandled:true`. If the
    accept fails it signals `autoHandled:false` and the user decides.
  - `confirm`, `prompt`, `beforeunload`: the driver signals `autoHandled:false`. `handleDialog()` answers once, and is
    a no-op when nothing is open.
  - The message is capped at 2,000 characters.
- **Detach:** `onDetach` for this tab (`canceled_by_user`, `target_closed`, …) releases everything, sets
  `attached=false`, and emits `detached` once. Later events are ignored. `detach()` is idempotent and emits nothing.
- **Console ring:** errors and warnings from `Log.entryAdded`, `Runtime.consoleAPICalled` (`error`, `assert`,
  `warning`), and `Runtime.exceptionThrown`. Text is capped at 1,000 characters and the ring at
  `LIMITS.consoleEntries`. Entries are stored raw; `readConsole` redacts them on the way out.

## Snapshot (`snapshot.ts`)

### Format (spec §9.1)

A `<form>` with a declarative WebMCP tool (`toolname`, `tooldescription`) shows it on its own line, e.g.
`- form [ref=e1] (webmcp tool "subscribe_newsletter": Subscribe an email address to the store newsletter.)`, defanged
and bounded (64/200 characters), from `DOM.describeNode` of each form node (at most 50). With WebMCP unavailable this
is the only place the agent sees them (spec §9.6.1); it fills the form with the DOM tools.

```
[page] url: https://shop.test/login | title: "Shop – Sign in" | tab: 7 | epoch: 1 | snapshot: s1 | mode: full
- heading "Sign in" [level=1]
- form [ref=e1]
  - textbox "Email" [ref=e2]: "a@b.co"
  - textbox "Password" [ref=e3]: [value hidden]
  - checkbox "Remember me" [ref=e4] [unchecked]
  - button "Sign in" [ref=e5]
- text: Forgot your password?
- link "Reset it" [ref=e9] → /reset?step=1
- combobox "Country" [ref=e6]: "India"
  - option "India" [selected]
  - option "Japan"
- iframe "Payment" [ref=e7] [frame=CHILD]
  - button "Pay now" [ref=e8]
```

The tree comes from `Accessibility.getFullAXTree`, one call per frame document, with these rules:

- **Dropped or flattened:** ignored nodes are flattened, keeping their children. `InlineTextBox`, `LineBreak`, and
  `ListMarker` are dropped. Nameless wrappers (`generic`, `none`, `presentation`, `LabelText`, `group`),
  `RootWebArea`, and `MenuListPopup` are flattened.
- **Text folding:** text children that only repeat the name are dropped. A nameless node with only text children
  shows that text inline.
- **States:** `disabled`, `checked`/`unchecked`/`mixed`, `expanded`/`collapsed`, `selected`, `pressed`, `required`,
  `readonly`, `invalid`, `focused`, `level=N`.
- **Values:** only for value controls, and only when proven non-secret.
- **Link destinations:** from the AX `url` property, `→ /path?query` when the link is on the top page's origin
  (`navigate` resolves a path against the tab's URL), the full URL otherwise. No secrets by default (security review):
  only http(s) URLs without credentials; only benign query parameters keep their values (`page`, `q`, `sort`,
  `offset`, `limit`, `category`, `tab`, `lang`, …), every other value and any opaque path segment (20+ characters of
  letters and digits that is not a hyphenated slug, e.g. a reset or magic-link token) reads `redacted`, so such a
  link is clicked rather than navigated to; no `#fragment`. The text is defanged and cut at 150 characters.
- **Native select:** the first 25 options, then `… N more options`.

**Refs** go to interactive nodes and to region containers:

- Interactive nodes: button, link, textbox, checkbox, radio, combobox, listbox, option, menuitem*, slider, spinbutton,
  switch, tab, treeitem, summary, date/color inputs, a contenteditable root, focusable generics.
- Region containers: main, navigation, form, search, dialog, list, table, grid, article, tabpanel, menu, tree,
  toolbar, feed, …, and iframes.

**Forged refs are neutralized.** Every page-provided string goes through `defang()`, which turns `[ref=` (any case,
any spacing) into `(ref=`. That covers names, text, values, the title, the URL, and the regionRef note. So only refs
this snapshot issued match `[ref=eN]`. `refCount` and the delta's `removedRefs` count only real refs.

### Frames

- **Same-process iframes:** `DOM.describeNode(owner).frameId`, then `getFullAXTree({frameId})` on the same session.
- **OOPIFs:** the same calls on the frame's child session.
- If Chrome inlines the child document under the `Iframe` node, that subtree is used.
- Bounds: 3 levels deep, 20 frames per snapshot, and only frames reachable from the start node.
- An unreadable frame shows `[not inspectable]`.

### Modes and bounds

- **`full`** (default) shows the whole tree. **`interactive`** keeps only refs and the regions that contain them.
- **`delta`** diffs against the last snapshot of the same epoch and the same `regionRef`, using that snapshot's filter.
  It returns `+ ` lines and `[delta vs sN: A added or changed, R removed (gone: …)]`, or `[no changes since sN]`.
  Without a comparable snapshot it returns a full snapshot with a `[delta unavailable …]` note.
- **`regionRef`** renders that subtree. A stale or unknown region falls back to the whole page with a note.
- **`maxChars`:** a non-finite or non-numeric value means the default. It is clamped to [1,000,
  `LIMITS.snapshotMaxChars`] and cut at line boundaries with a `[truncated: showing X of Y lines …]` footer.
- Internal rendering stops after 20,000 lines.

### Element refs and `resolveRef`

Refs are opaque `eN` ids bound to `{backendNodeId, frameId, sessionId, epoch, snapshotId, role, name}`:

- A node keeps its ref within an epoch.
- The counter is monotonic for the registry's lifetime, so an old `e5` is never reissued.
- An epoch change clears the registry.

| Situation | `resolveRef` result |
| --- | --- |
| never issued (`e999`, CSS selectors) | `not_found` ("selectors are not accepted") |
| issued, then cleared by an epoch change, or `el.epoch !== t.documentEpoch` | `stale_reference` |
| `DOM.resolveNode` fails or `isConnected !== true` | `stale_reference` (the object is released) |
| renderer doesn't answer within 5 s | throws `PageTimeout`, which is not reported as stale |
| detached | throws |
| otherwise | `{ok:true, el, objectId}`; the caller releases `objectId` |

### Secrets (spec §9.1, §13)

- A value is shown only when `DOM.describeNode` proves the field is not secret. Secret means any of:
  - `input[type=password|hidden]`
  - autocomplete `cc-*`, `one-time-code`, `current-password`, or `new-password`
  - a name or id matching `password|passwd|passcode|pwd|secret|token|otp|cvv|cvc|csc|ssn|api key|card num`
- **Fail closed:** fields that can't be checked, or more than 300 value fields, show `[value hidden]`. A secret
  control renders no children.
- `PAGE_IS_SECRET` is the page-side twin used inside `fill` and `extract`, built from the same regex sources.

### `extractContent`

- **Whole page:** `Runtime.evaluate` on the main frame reads `body.innerText` of the document and of its same-origin
  frames (`DOCUMENT_TEXT_FN`, 3 levels; status.md F1). Each out-of-process frame (at most 10) is read through its own
  session and appended as `[embedded frame from <origin>]` text, so the model can tell embedded content (ads, widgets)
  from the page's own. The host cuts the joined text at `maxChars`. A cross-origin frame of the same site shares the
  page's process and has no session, so its text is missed (`ponytail:`).
- **Ref:** `Runtime.callFunctionOn` reads `innerText`. A ref to an input, textarea, or select returns its value, or
  `[value hidden]` for a secret field.
- The text is whitespace-normalized, sliced in the page to `maxChars` (non-finite means the default; floor 100,
  ceiling `LIMITS.extractMaxChars`), and defanged.
- Returns `data: {text, truncated, totalChars, documentEpoch}`. When the renderer doesn't answer, the result is
  `needs_attention`.

## Actions (`actions.ts`)

Every action follows spec §9.2:

1. Validate the arguments and check the signal.
2. Resolve the ref fresh. The wait is bounded and abortable.
3. Revalidate the element in the page.
4. Dispatch on this tab's target only.
5. Observe the result.
6. Return a `ToolOutcome` with `evidence`.

Page functions are string constants sent with `Runtime.callFunctionOn` or `Runtime.evaluate`. Nothing is evaluated in
an extension context. Model strings reach the page only as call arguments or `JSON.stringify`'d literals. Page strings
echoed back (URLs, covering-element ids, option labels, field values, the focused element) are defanged.

### Timeouts (spec §9.3, A21)

Renderer-side commands never answer while a `confirm`/`prompt` is open, or while a background tab is frozen or busy.
Every await on the page is bounded:

| Call | Bound | On expiry |
| --- | --- | --- |
| `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText` | 5 s | `needs_attention` ("did not process input; it may still be delivered"), unless a dialog opened |
| other renderer calls in actions (`resolveNode`, `callFunctionOn`, `getContentQuads`, `focus`, …) | 5 s | `needs_attention` ("the page did not respond") |
| `Accessibility.getFullAXTree` | 10 s | `inspectPage` throws `PageTimeout` |
| other snapshot calls | 5 s | values stay hidden, a frame becomes `[not inspectable]`, or the call throws `PageTimeout` |
| each `wait_for` check | min(2 s, max(time left, 250 ms)), raced with the signal | the check counts as "page did not respond" |
| leave-page guard: `inFront()`, then `Runtime.evaluate` + `DOMDebugger.getEventListeners` + `onbeforeunload`, raced with the signal | 2 s | navigate/history: `needs_attention` with `data.checked: false` (fail closed); a leaving click/Enter/Space: the same |
| `press_key` focused-element check (no ref), raced with the signal | 2 s | proceed (a popup is still detected afterwards) |
| `Page.navigate` / reload / history, then load | 30 s | `timeout` |
| `Page.captureScreenshot` | 5 s | `unsupported` |

### Status mapping

| Status | When |
| --- | --- |
| `success` | Dispatched and verified, or the state already matched (`set_checked`). Also `scroll` that did not move. |
| `not_found` | Unknown ref, or no option matches `value`/`label`. |
| `stale_reference` | Old epoch, removed node, or the node vanished mid-action. |
| `not_interactable` | Disabled, invisible, no visible area, covered (names the cover), native select clicked, file/picker input clicked, a link or submit that opens a new tab (click, or Enter/Space/modified Enter in `press_key`), can't focus, not editable, nested OOPIF. |
| `needs_attention` | Input not acknowledged; renderer unresponsive; after a click or key press: a confirm/prompt/beforeunload opened or a new tab/window opened (`data.popupUrl`); a blocking dialog during navigation; `wait_for` with an unresponsive page; **before** dispatch: a leave-page guard on navigate/history or on a click/Enter/Space that leaves the top-level document (`data.reason: 'beforeunload'`, `data.checked`). |
| `cancelled` | Signal aborted before dispatch, during ref resolution, during the leave-page guard check, between the pointer move and the press, after modifier keys went down (they are released), or during `wait_for`. |
| `uncertain` | Dispatched, but verification disagrees (field reformatted or truncated, checkbox didn't flip, select reverted), or navigation cancelled after it started. |
| `timeout` | `wait_for` condition not met in time, or no DOMContentLoaded within 30 s. |
| `invalid_input` | Bad arguments. |
| `rejected` | Shortcut policy, a history entry that isn't http(s), or a reload of a form-submission page. |
| `unsupported` | No capture of this tab, or the URL starts a download. |
| `error` | Detached debugger, page exception, or another CDP failure. The summary is "<Action> failed unexpectedly"; the browser's text is in `evidence` (defanged) for the model, never in the activity log (spec §14). |

Any non-`success` status above can carry `data.dispatched: true` when it was reached after input or navigation was
sent (see "Wiring" above).

### `click` and `hover` (A01, A02, A50)

**`click` with `text`** (record and repeat §5): rows, list items and cards get no ref, and snapshots do not grow for
them. `text` (1 to `LIMITS.clickTextMaxChars`, not only spaces) is checked before anything is sent. `BY_TEXT_FN` runs on
the ref's element and returns the one element inside it (itself and open shadow roots included) that is visible, has a
size, and whose `innerText`, whitespace collapsed, equals the text; case matters, and of nested matches only the
innermost counts. The steps below then apply to that element, not to the ref's. Otherwise nothing is clicked: none is
`not_found`, several is `invalid_input` with the count, and a region of more than `LIMITS.clickTextMaxElements` elements
is `invalid_input`. Those outcomes name the region by role and ref only, so they carry no page text. The text is
journaled with the ref. Scrolling to the element can make a list reuse its rows, so after the pointer arrives and before
the press the element must still hold the text and pass the hit test at that point; otherwise nothing is pressed and
the outcome is `stale_reference`. Hover rules apply by then, so added text is accepted: the element's `textContent` is
as it was when found (CSS revealed something), or the wanted words still appear in its `innerText`, whole and in order (a
script added something). Text a script replaces on hover, or adds run together with a wanted word, is refused; a
reused element with the same words in the same order, or showing another part of unchanged content, is accepted. The
text is checked again in the call that reads that baseline. Hover must not have put under the point a control inside the
element (button, link, form field, label, summary or interactive role) or a link or submit that leaves the page: that is
`not_interactable`, "a control appeared". A control already there before the hover is pressed as before.

A form's fields hide its DOM properties of the same name (`<input name="children">`), so `HIT_FN` and `BY_TEXT_FN` read
element properties through the prototypes (`PROP`). Not compared or searched: CSS `::before`/`::after` text, text in a nested shadow root,
and text inside a frame.

1. `DOM.scrollIntoViewIfNeeded` scrolls this document only.
2. `DOM.getContentQuads` and `Page.getLayoutMetrics`. `visibleCenter()` clips the quads to the viewport and takes the
   center of the first visible one.
3. OOPIF quads are frame-local, so the driver adds the owner iframe's content-box origin (`DOM.getFrameOwner` and
   `DOM.getBoxModel`) to clip them. The input itself goes to the OOPIF's own session, in the frame's coordinates: sent
   through the main session, Chrome can miss the frame in a background tab and acknowledge input that never arrived
   (J22b on Linux). That session does not see the page around the frame, so the owner iframe is hit-tested there first
   (`FRAME_HIT_FN`): a frame under an overlay is `not_interactable`.
4. The hit test (`HIT_FN`) runs in the element's own document. The element must be connected, not disabled, and
   visible, and `elementFromPoint` must land on it, a descendant (shadow DOM included), or its `<label>`.
5. Click-only refusals, so nothing escapes the tab or opens native UI that takes focus (spec §3.2, §9.4). They are
   checked from the element and, after the hit test, from the element under the point, which gets the events (the centre
   of a row may be a link or a button), walking up through slots and shadow hosts:
   - disabled: the element itself (`:disabled`) or the one under the point, a disabled `<button>` above either, or
     `aria-disabled="true"` on the nearest element that has the attribute. A disabled fieldset above leaves its links and
     text clickable.
   - a native `<select>`: use `select_option`
   - a file, color, date, or time input: file uploads need the user; the rest use `fill`
   - a `<label>` (or anything inside one) whose control is a file input: it opens the chooser too
   - a **link** whose effective target opens a new tab. The effective target is the link's own `target`, or else the
     first `<base target>`. It must be `_self`, `_top`, `_parent`, empty, or the name of an iframe in this document.
     The hint is `navigate {"url": …}`. A link in an editable area (`isContentEditable`) is ignored: clicking it does not
     navigate.
   - a **submit button** (button `type=submit`, `input[type=submit|image]` with a form) whose effective target opens a
     new tab. That target is `formtarget`, else the form's `target`, else `<base target>`. The hint is to ask the user.
   - Both use the shared `PAGE_NAV_SCOPE`, which maps the effective target to `new`, `top` (this tab's top-level
     document), or `frame` (a subframe only: `_self` inside an iframe, a named iframe, or `_parent` below the second
     level).
6. **Leave-page guard** (Phase 0 P8). The hit test also reports `navigates`: a link to another document (not a
   `#fragment` of this one, not `javascript:`) or a submit button/input of a form, **whose scope is `top`**. Only then
   does the guard check run (see [Leave-page guard](#leave-page-guard-phase-0-p8)). A guard returns `needs_attention`
   with nothing dispatched. A `frame`-scoped navigation skips the check, because the top document's `beforeunload` does
   not fire for it. If the check itself fails, nothing is sent either (`checked: false`): a page could make the check
   fail on purpose (security review).
7. `Input.dispatchMouseEvent`: `mouseMoved`, `mousePressed`, `mouseReleased` (left button, clickCount 1) on the tab
   session, which routes to OOPIFs by position. `hover` sends only `mouseMoved`.
   - **Abort check after `mouseMoved`:** a Stop during the (up to 5 s) move ack returns `cancelled` with nothing
     pressed, and clears the navigation expectation.
   - If the press went out and the release failed, a matching release is queued.
8. Wait 250 ms. If the click asked the main frame to load another page (`frameRequestedNavigation`, or a commit
   already seen), `followNavigation` waits for it: up to 5 s for the new page to commit, then its `load` (3 s grace
   after `DOMContentLoaded`) within the 30 s navigation timeout. A dialog, a popup, or Stop ends the wait; a
   same-document or back/forward-cache change needs none. The evidence adds `load event fired`, `DOMContentLoaded
   fired`, `the new page was still loading`, or `the new page had not arrived after 5 s` (a download or a 204). So the
   next observation reads the new page, not the one being left (spec §9.2 step 5). Then observe:
   - a blocking dialog → `needs_attention`
   - a new tab or window (`Page.windowOpen`, or `frameRequestedNavigation` with disposition `newTab`/`newWindow`, from
     any frame) → `needs_attention` with `data.popupUrl`
   - otherwise `success`, with evidence of navigation, URL change, or an acknowledged alert, and the reminder that a
     delivered click isn't proof of its effect

### `fill`

1. `FILL_CHECK` (no side effects): the target must be a contenteditable, a `<textarea>`, or a text-like `<input>`, not
   disabled and not read-only.
2. `DOM.focus`. Focus emulation keeps the window untouched.
3. `FILL_PREP`:
   - Replace mode clears through the native value setter and dispatches `input`.
   - Append mode puts the caret at the end.
   - Contenteditable: select all, or collapse to the end.
   - Date, time, range, and color inputs, and append mode where `setSelectionRange` throws, use the setter path.
4. `Input.insertText` types the text, never through the clipboard. It goes to the element's session, falling back to
   the tab session when an OOPIF session lacks `Input`.
5. `VERIFY` compares inside the page, so secret values never travel back. Replace requires an exact match. Append
   requires the length to grow by the input's length and the value to end with it. On success a `change` event fires.
6. **Setter fallback only when typing left the field empty** (replace mode, non-empty value). A non-empty different
   value means the page applied `maxlength`, a mask, or formatting. That result is reported as `uncertain` with the
   field's current value (secret fields: length only). It is not overwritten past the page's constraints.
7. The outcome never contains the requested value. Validity (`validity.valid`, `aria-invalid`, `validationMessage`)
   is appended to the evidence.

### `press_key` (A50)

- **`keyDefinition()`** covers:
  - Enter, Tab, Escape, Backspace, Delete, the arrows, Home/End, PageUp/PageDown, Space
  - the modifiers, with aliases (`esc`, `ctrl`, `cmd`, `up`, …)
  - letters, digits, and US punctuation; any other single character is sent as text
- **Shortcut policy** (`parseKeyCombo`, spec §3.2). Blocked shortcuts return `rejected` before any key event:
  - With Control/Meta, only `a z b i Enter Backspace Delete Arrow* Home End`.
  - Extra Shift with Control/Meta only for `z` (redo) and `Arrow*`/`Home`/`End` (extend selection).
  - Never Alt together with Control/Meta.
  - Alt alone only with `Enter Backspace Delete Arrow*`.
  - `Shift+Delete` (cut) is blocked.
  - This blocks copy, cut, paste, tab switching, close, print, `Ctrl+U` view-source, `Cmd+Y` history,
    `Ctrl+Shift+I/Delete/A/B`, and `Cmd+Alt+I/U/J`.
- **Dispatch:**
  1. **Enter or Space** (`KEY_NAV_FN`, Phase 0 P8). It runs on the ref before focusing, or with no ref on the main
     frame's `document.activeElement` through open shadow roots, and works out what the key would load:
     - Enter on a link with an `href`
     - Enter or Space on a submit button or `input[type=submit|image]` of a form
     - Enter in another `<input>` of a form, except `button`/`reset`. That is implicit submission, through the form's
       default button, so that button's `formtarget` counts.

     The scope comes from the same `PAGE_NAV_SCOPE` as click. With Shift, Control, or Meta the result is `new`,
     because Blink takes the disposition from the key's modifiers. That covers even a `#fragment` link.
     - `new`: `not_interactable`, and nothing is focused or sent. The hint is `navigate {"url": …}` for a link, to
       press without modifiers when only the modifiers made it `new`, or else to ask the user.
     - `top` (and not a same-document `#fragment` link): the leave-page guard check runs. A guard returns
       `needs_attention` with no key sent. So does a failed check (`checked: false`).
     - `frame` or nothing: pressed normally.
  2. Optionally `DOM.focus(ref)`.
  3. A `rawKeyDown` for each modifier.
  4. An abort check. If Stop arrived, the modifiers are released, nothing else is sent, and the result is `cancelled`.
  5. The key: `keyDown` with text when it types and no Ctrl/Meta/Alt is held, otherwise `rawKeyDown`. Ctrl/Meta+A/Z
     carry `commands: selectAll/undo/redo`.
  6. `keyUp`, then the modifiers' `keyUp` in reverse order.
- **Observe:** after a 250 ms settle and the same wait for a page the key loads (`followNavigation`), the same dialog
  and popup check as click applies. Otherwise the evidence names the effects and the focused element, without its
  value.

### `select_option` and `set_checked`

- **`select_option`** on a native select:
  - Matches `value` exactly, then `label` exactly, then `label` case-insensitively. A `value` with no `label` also
    falls back to matching it as a label.
  - Sets `selectedIndex` (adds to the selection for `multiple`) and dispatches `input` and `change`.
  - Re-checks 100 ms later and reports `uncertain` if the page reverted it.
  - If nothing matches: `not_found`, with up to 30 option labels as evidence.
- **`select_option`** on an ARIA option, menuitem, treeitem, or gridcell: a real click, verified by `aria-selected` /
  `aria-checked` or by the list closing. A custom combobox is `not_interactable`, with a click-to-open hint.
- **`set_checked`:**
  1. Read the state. If it already matches, return `success` with no click.
  2. Unchecking a radio is `invalid_input`.
  3. Otherwise click, using the visible `<label>` when a styled checkbox hides its native input. It is never a
     programmatic `el.click()`.
  4. Verify at 0, 150, and 350 ms. If the state didn't change, the result is `uncertain`.

### `scroll`

- **What scrolls:** `scrollBy({behavior:'instant'})` in the page, on the nearest scrollable ancestor of the ref
  (shadow hosts included) or the document's `scrollingElement`.
- **Inner-region fallback:** without a ref, if the document has no scroll range on that axis, the scroller under the
  viewport center is used instead. This is the common SPA layout, with html and body fixed and the content in a
  scrolling `<main>`.
- **Amount:** the default is 80 % of the container's viewport. `amount` must be greater than 0 and is capped at
  20,000 px.
- **Result:** `data: {before, after, max, container, scrollable, size, moved, atStart, atEnd}`.
  - Not moving while `scrollable` is "already at the end/start" (`success`).
  - **Wheel fallback** (status.md F3, J18b). When the target has no native scroll range, one
    `Input.dispatchMouseEvent` `mouseWheel` goes over it (the ref's visible center from the click geometry, or the
    viewport center), with the same distance, then a 250 ms settle. That covers grids, maps, and canvases that move in
    their own wheel handler. A ref that clips overflowing content (`overflow: hidden|clip` on that axis) counts as such
    a region even when the page around it scrolls: a user could only move it with the wheel. The result is `success`
    with `data.wheel: true`, `scrollable:false`, no `moved`/`atEnd`/`atStart` (a wheel handler may scroll, zoom, or
    ignore it), and a hint to check with `inspect_page`. A ref whose geometry can't be read gets the old "Nothing
    scrolled" result with a hint to pass the scrolling region's ref. It never claims the end of the content.

### `wait_for` (spec §9.3)

- **Conditions** are ANDed:
  - `text` / `textGone`: case-insensitive, whitespace-normalized substring of the page's text: the document and its
    same-origin frames, plus each out-of-process frame (at most 10) checked in its own session. `text` holds when any
    of them has it, `textGone` when none does; a frame that doesn't answer counts for neither (status.md F1, J22b).
  - `urlIncludes`: checked against the driver-tracked URL
  - `ref`: the element is visible
  - `refGone`: the element is stale, removed, or hidden
- **Polling:** backoff from 100 ms up to 1 s. `timeoutMs` defaults to 5 s, with a ceiling of `LIMITS.waitForMaxMs`.
  Network idle is never awaited.
- **Bounded checks:** each check is bounded and raced with the signal, so Stop ends the wait at once. If the page never
  answered by the deadline, the result is `needs_attention` instead of `timeout`.
- **Stale `ref`:** a stale `ref` ends the wait at once with `stale_reference`.

### `navigate` and `navigate_history` (A11, A50)

- **`validateNavigationUrl`:** absolute `http:`/`https:` only, with no embedded credentials. It rejects `javascript:`
  (any case or padding), `data:`, `file:`, `chrome:`, `chrome-extension:`, `about:`, `view-source:`, `blob:`, and
  relative or bare-domain input.
- **Leave-page guard first:** `navigate` and every `navigate_history` action (after the reload and entry checks)
  run the guard check before `expectNavigation` and dispatch. A guard, or a check that fails, returns `needs_attention`
  (`data.reason: 'beforeunload'`) and nothing is sent.
- **`navigate`:** `expectNavigation(30 s)`, then `Page.navigate`, raced against a blocking dialog (`needs_attention`),
  Stop (`uncertain`, since the navigation started), and the deadline.
  - `errorText` gives `error`; `isDownload` gives `unsupported`.
  - With a `loaderId`, it waits for that loader's `load`, allowing 3 s of grace after `DOMContentLoaded`.
  - A redirect is reported in `data.redirected`. A `chrome-error:` page is an `error`.
- **`navigate_history`** reads `Page.getNavigationHistory` first.
  - **Reload:** refused (`rejected`) when the current entry's `transitionType` is `form_submit`, or when the entry can't
    be read. CDP's `Page.reload` skips Chrome's "Confirm form resubmission" check and would re-POST silently (spec
    §11.2). The hint is to `navigate` to the current URL, which is a plain GET, or to ask the user.
  - **Back/forward:** a missing entry is `invalid_input`; a non-http(s) entry is `rejected` and nothing is sent.
    Otherwise `Page.navigateToHistoryEntry`. A POST entry that isn't cached loads Chrome's cache-miss error page, which
    is reported as `error` rather than re-posted.
  - Both wait for the commit (or a same-document change), then the load. A back/forward cache restore completes at
    commit.

### Leave-page guard (Phase 0 P8)

Chrome **activates** a background tab to show its `beforeunload` prompt, whatever starts the navigation
(`Page.navigate`, `Page.reload`, history traversal, `location.href`, a link, a form submit). That is a focus steal
(spec §3.2), so nothing the agent does may leave a guarded page. A tab the user is already looking at
(`TabTarget.inFront()`: the active tab of a focused window) is not guarded: nothing would be brought forward, so the
navigation is dispatched and a real prompt is answered on the `dialog` card the driver raises. Not from the page:
`Emulation.setFocusEmulationEnabled` makes even a hidden tab report `visible` and `hasFocus()`.

On a page only the agent has used (`TabTarget.userTouched === false`, spec §3.2), `dropLeaveGuard` first removes the
guard: `Runtime.evaluate('window')` in the object group `sidehands-leave` (handler objects come back only in a named
group), `DOMDebugger.getEventListeners`, then one `Runtime.callFunctionOn` that sets `onbeforeunload = null` and calls
`removeEventListener('beforeunload', handler, useCapture)` for each listener with a handler object;
the page function returns a function that puts them back, kept in the group. After every tool call the tools layer
calls `restoreLeaveGuard`: when the tab still shows that document (the step stayed on the page: an in-app link, a
failed submit, a download), the guard goes back (J20e); the group is released either way. The driver sets
`userTouched` at attach (once per turn) from the page's sticky activation, read as in step 3 below with a 1 s bound;
unknown, or a document that replaced the page during the read, counts as touched. So does a document the user opened
(a navigation the driver classes as user-initiated), and the current one after `userActed()`, which the controller
calls when a card is answered "completed" or the task is resumed (the sidebar reopens only on the task tab). Every
other later document (the agent's navigation, or one the page started) is the agent's. The check below then runs as usual, so a guard that could not be removed (no handler object, a listener from
another world, one the page adds back) still pauses (J20c). The card's **Allow once** response does the same removal
for a page the user touched, then sends the step again, once (J20d). The check (`hasLeaveGuard`):

1. `Runtime.evaluate({expression: 'window', returnByValue: false})` with no `contextId`: the main world's default
   context of the main frame. An isolated-world `window` handle lists none of the page's listeners (P8).
2. In parallel: `DOMDebugger.getEventListeners({objectId})`, looking for type `beforeunload`, and
   `this.onbeforeunload != null` on the same handle.
3. Only when a guard is found and the dispatch brings no gesture of its own (navigate, history, action scripts, page
   tools; not a click or key press, `leaveGuard(…, activates = true)`): the page's sticky user activation,
   `navigator.userActivation.hasBeenActive`, read in an isolated world (`Page.createIsolatedWorld` + `Runtime.evaluate`
   with its `contextId`, no user gesture), where the page cannot redefine it. Chrome shows the prompt only on an
   activated page (Chromium 158 probe: never without a gesture or from script; always after a CDP click, key press, or
   `insertText`), so a definite `false` lets the dispatch through (J20b). Unknown counts as activated.
4. `Runtime.releaseObject` on the handle, always.

The whole check is bounded by `timed()` (2 s) and the signal (Stop gives `cancelled`). A guard gives:

```ts
{ status: 'needs_attention',
  summary: 'Leaving this page would show a leave-page prompt that brings the tab to the foreground; nothing was sent',
  data: { reason: 'beforeunload', checked: true },
  hint: 'The run pauses for the user to do this step on the tab. When it resumes, call inspect_page and continue; do not ask again.' }
```

A failed check, where the caller fails closed, gives the same shape with `checked: false` and the summary "Could not
check whether leaving this page would show a leave-page prompt…".

| Caller | When it checks | Check fails (error, timeout) |
| --- | --- | --- |
| `navigate`, `navigate_history` back/forward/reload | always, before dispatch | fail closed: `checked: false` |
| `click`, `select_option` (ARIA option), `set_checked` | the hit test says the click leaves the top-level document | fail closed: `needs_attention`, `checked: false`, no input |
| `press_key` Enter/Space | `KEY_NAV_FN` says the key leaves the top-level document | fail closed: `needs_attention`, `checked: false`, no key |
| other dispatchers via exported `leaveGuard` (tools layer) | caller's choice: action scripts declaring `navigate`/`submit`, WebMCP calls | caller's choice of `failClosed` |

### `read_console` and `capture_page`

- **`read_console`:** the last 50 entries, oldest first.
  - Text is capped at 300 characters after `redactSecrets()`. That removes JWTs, `Bearer`/`Basic` credentials,
    `password|token|secret|api_key|auth|session|cookie|otp = value` pairs, and opaque tokens of 32+ characters.
  - URL queries and fragments are stripped.
- **`capture_page`:** `Page.captureScreenshot({format:'jpeg', quality:80, fromSurface:true,
  captureBeyondViewport:false})` on this target, retried at quality 50 if over `LIMITS.screenshotMaxBytes`.
  - An error, timeout, or empty result is `unsupported`. It never falls back to `captureVisibleTab` (A13).
  - Phase 0 P7: a hidden tab returns its own pixels in about 50 ms, so `capture_page` ships in v1 for image-capable
    models.
  - The driver takes the glow off for the picture, whoever asks for one (see below).

### Glow (`glow.ts`, spec §14)

- `TabTarget.setGlow('working' | 'attention' | null)`; the controller calls it on attach and from `changed()`. A passive
  attach (recording) never does.
- Only while the tab is the selected one of its window (`tabs.get().active`, so also in a window beside the focused one):
  asked before every draw, and again on `tabs.onActivated`. A background tab is sent nothing at all.
- One `<aside>`, drawn from the isolated world `sidehands-glow` with inline `!important` rules, which a page's CSP
  does not block and its styles cannot override. A later debugger session gets the same world back, and so finds the
  element an earlier one left (J53).
- Colour and visibility live in its closed shadow root, so the page sees one element that never changes. Removing it for a
  screenshot in plain sight told the page when the model looks (J54). A page that takes the element out gets it back only
  on the 2 s beat, which no screenshot or change of colour shifts (J55). Not a custom element: a page can define one and be
  handed its shadow root.
- It is the last node of the body, never a child of `<html>`: React 18 hydrating a whole document replaces it, typed text
  included, over an extra node there, and ignores one at the end of the body (checked with React 17.0.2 and 18.3.1). It
  waits for the end of the HTML (`Page.domContentEventFired`), at most 5 s, so that it stays last.
- It is a manual popover, so a page that transforms its body does not move it.
- The worker repeats it every 2 s; the page drops it after 5 s without. That covers a lost worker, Cancel on the debugging
  bar, and a page back from the cache. A repeat writes nothing to the document.
- While a dialog is open nothing is drawn: the page would hold it until the dialog closes. So the glow cannot turn red for
  a dialog card.
- `detach()` sends the removal right before it lets go, without waiting: commands reach the page in order.
- Known limits: a dialog or full-screen element the page opens later covers it; a bare SVG file shows none.

## Security and invariant notes

- **One tab only:**
  - Every command goes to `{tabId}` or a child session that this tab's auto-attach reported.
  - Events from other tabs are ignored.
  - Nothing calls `Page.bringToFront`, `tabs.update`, `windows.update`, `captureVisibleTab`, or the clipboard.
- **No dynamic code in the extension:** page functions are constants evaluated by the page through CDP. Model strings
  are only ever arguments or JSON literals.
- **No secret values leave the page:**
  - Fill verification compares inside the page.
  - Snapshot values need positive proof that the field isn't secret.
  - Extract returns `[value hidden]` for secret fields.
  - Outcomes never echo the requested fill value.
- **Refs can't be forged:** page strings are defanged, refs are bound to the epoch and never reissued, and selectors
  are rejected.
- **Stop is honored:**
  - every pre-dispatch wait is abortable
  - between the pointer move and the press
  - between modifier keys and the key
  - during `wait_for`
- **One driver per tab per worker:** attaches are queued, so overlapping start/resume calls cannot hijack each other's
  session or double-handle dialogs.

## Known limitations and `ponytail:` ceilings

| Ceiling | Upgrade path |
| --- | --- |
| `userInitiated` heuristic: page-script `history.back()` reads as the user; a user navigation inside an agent's expect window reads as the agent | Use the navigation initiator if Chrome exposes it to extensions |
| `Page.setWebLifecycleState('active')` runs once at attach | Re-assert before each action if Phase 0 shows tabs freezing mid-run |
| Pointer actions reach one cross-process level only; nested OOPIFs are `not_interactable` | Chain `DOM.getFrameOwner` offsets through each parent session |
| An overlay over an OOPIF whose iframe sits in a same-origin frame, not the top document, is not noticed | Convert the point to that frame's coordinates before `FRAME_HIT_FN` |
| Page functions run in the page's main world; a hostile page can lie about hit tests or `innerText` | Run them in a dedicated isolated world like the script runner |
| `wait_for` text and whole-page `extract` miss a cross-origin frame of the same site (same process, no session of its own, unreadable from the page) | Read it through `Page.createIsolatedWorld` on its frame id |
| New-tab check: frames named in other documents of the tab count as new tabs; `window.open` from a click handler is only detected afterwards (`needs_attention`, and the driver's `popup` signal for one that comes later), by which time Chrome has made the new tab active. The run pauses, but the foreground is already lost (spec §3.2 residual) | Search the whole frame tree for named targets; nothing can stop a page's own `window.open` without blocking popups for the user |
| Reload refuses every `form_submit` entry, including GET forms (`NavigationEntry` has no method field) | `navigate` to the current URL instead |
| Scroll's inner-region fallback only finds the scroller under the viewport center | The model passes the region's ref |
| `select_option` on `<select multiple>` adds to the selection without clearing | Add a `clear` flag if needed |
| `inspectPage` has no `AbortSignal` (contract); Stop waits at most for its bounded calls (AX tree 10 s) | Add an optional signal to the contract |
| A `resolveNode` that answers after its timeout inside `resolveRef` leaves one unreleased remote object until navigation | Use object groups and `Runtime.releaseObjectGroup` |
| Frame bounds and the WebMCP summary are not in the snapshot | The tools layer appends the WebMCP summary from `listPageTools()` |
| Leave-page guard checks listener presence, not "will prompt": it still pauses for a handler that never calls `preventDefault`. (A page without sticky activation, where Chrome shows no prompt, is left by navigate, history, scripts, and page tools: `navigator.userActivation.hasBeenActive`, read in an isolated world; a click or key grants activation itself, so it always checks) | None planned |
| On a page the user touched, the leave-page guard pauses every top-level submit or link click when the page has a dirty-form guard, even when the page clears the guard in its submit handler, saves through `fetch` with `preventDefault`, or routes the link with pushState. Chrome would show no prompt there. (A page only the agent used has its guard removed instead; on the user's page, **Allow once** does that) | None planned |
| `userTouched` sees the user's work on the tab only through the attach-time activation, navigations classed as user-initiated, and cards answered "completed" or Resume. Input the user gives the tab outside those (switching to it mid-turn and typing, or following a link there, which looks page-caused) is not seen, so that page's guard can be removed | A driver signal for user input on the tab |
| A navigation the page starts after `restoreLeaveGuard` put a guard back (from a timer) meets it, and the prompt brings the tab forward, as for any navigation the agent can't predict | None planned |
| Leave-page guard checks the top-level `window` only. An iframe's own guard is missed, including for `frame`-scoped navigations, which skip the check | Check the navigating frame's main world |
| Navigation from arbitrary click/key handlers (`javascript:` links, router code, `select` change handlers) is not predicted, so it can still raise the prompt. So can Enter with focus inside an iframe when no ref is given (`activeElement` is the frame) | Check the guard before every click/key on a guarded page, at the cost of more pauses |
| A `_top` link inside an iframe is compared for `#fragment` sameness against the iframe's URL, not the top's | Read the top URL from the target |
| A fragment-only `navigate` or a same-document (pushState) history entry fires no `beforeunload` but is still checked and paused on a guarded page | Skip the check when only the fragment changes |
| `run_script` action mode and WebMCP calls are guarded only if the tools layer calls the exported `leaveGuard` before dispatch | Wire it in `lib/tools/index.ts` (see the integration obligations) |
| The dispatch fence (`held`) is checked once, just before a dispatch starts. A pause that begins during the dispatch itself (between a mouse press and its release, between key events, during `Page.navigate`) does not cut it short, and a held action returns `cancelled` instead of waiting for the pause to end | None needed: cutting an input sequence would leave a button or key down; the model re-observes after a `cancelled` |

## Phase 0: what real Chrome must confirm

Results from `tests/e2e/README.md` ("Phase 0 results", Chromium 156) are noted inline; see
[phase0-adjustments.md](phase0-adjustments.md) for the changes they caused.

1. **Background input:** do `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText` get acknowledged on a hidden
   tab with focus emulation on? How often does the 5 s input timeout fire? **P5:** mouse events never ack on a hidden
   tab *without* focus emulation; with it (the driver's default) click, hover, wheel, `insertText` and Enter work.
2. **Accelerators:** do CDP key events reach browser accelerators at all (`Ctrl+U`, `Ctrl+Shift+I`, `Cmd+Y`)? The
   shortcut policy assumes they might.
3. **Popups:** do `Page.windowOpen` and `frameRequestedNavigation{newTab}` fire for `target=_blank`, `<base target>`,
   form `target`, and `window.open` from a background tab? Does a CDP click open a foreground tab that takes focus?
   **P8:** yes, every child tab or popup becomes the active tab; `Page.windowOpen` on A's own session is the reliable
   signal (already used).
4. **Dialogs:** a confirm opened from a click handler. Confirm that renderer-side commands stall until it is answered,
   which the timeouts assume, and that `Page.handleJavaScriptDialog` works on a hidden tab. **P8:** alert/confirm/prompt
   work on a hidden tab, but **`beforeunload` activates the tab**: now guarded before dispatch.
5. **Reload:** confirm that `Page.reload` on a POST result re-posts without a prompt. Confirm that
   `navigateToHistoryEntry` to an uncached POST entry shows the cache-miss page instead of re-posting.
6. **Capture:** does `Page.captureScreenshot` return the hidden tab's real pixels, a stale frame, or an error? **P7:** its
   real pixels.
7. **Freezing:** do hidden tabs freeze mid-run despite `setWebLifecycleState('active')`?
8. **OOPIFs:** confirm that OOPIF child sessions accept `Input.insertText`, or that the tab-session fallback routes to
   the focused frame.

## Tests

```
pnpm exec vitest run tests/unit/driver.test.ts tests/unit/snapshot.test.ts tests/unit/cdp-actions.test.ts \
  tests/unit/cdp-helpers.test.ts tests/unit/cdp-page-functions.test.ts
```

- **`driver.test.ts`:** against a fake `chrome.debugger`.
  - The attach sequence targets only this tab, and `Page.bringToFront` is never sent.
  - A failed attach cleans up.
  - Epochs and the `userInitiated` cases.
  - Alert auto-accept versus confirm waiting, and a single answer.
  - Infobar cancel gives `detached`; sends reject afterwards and later events are ignored.
  - Idempotent detach and same-tab replacement.
  - **A re-attach never reuses an epoch** (regression, spec §8.1, §9.6.3).
  - **`Page.windowOpen` with a gesture, from any session of the tab, signals `popup`; a blocked one does not**
    (regression, A17).
  - **File choosers are intercepted from attach on, signalled once, and interception ends for the user** (spec §3.2).
  - **Overlapping attaches leave one driver** (regression).
  - OOPIF routing, and unknown sessions refused.
  - Console ring bounds.
- **`snapshot.test.ts`:** against canned AX trees.
  - Format, folding, and states.
  - Password values never appear, and values stay hidden when attributes can't be checked.
  - Interactive mode, stable refs, delta, delta after navigation, `regionRef` and the stale fallback.
  - Truncation, `not_found` versus `stale_reference` (A11, A12), and extraction.
  - **Forged `[ref=…]` in names, text, values, and the URL** (regression).
  - **Non-numeric `maxChars`** (regression).
  - **An AX tree that never answers rejects with `PageTimeout`** (regression).
  - **A declarative WebMCP form shows `(webmcp tool "name": description)` on its line, defanged** (regression, spec
    §9.6.1).
  - `renderTree` line cap, owned listbox, `diffLines`, `isSecretField`.
- **`cdp-actions.test.ts`:** against a recording fake target.
  - The click lands at the center, on the tab session.
  - Nothing is dispatched for stale, invented, covered, or new-tab targets, or when already aborted.
  - **Stop during the pointer move presses nothing** (regression).
  - **A confirm or a new tab after a click gives `needs_attention` with `popupUrl`** (regression).
  - **Stop during a hanging resolve gives `cancelled` with no input** (regression).
  - A ref in a frame that navigated, or whose OOPIF child session is gone, is `stale_reference` with no input (A12).
  - `fill` uses `insertText`.
  - Clipboard shortcuts send nothing.
  - Non-http(s) navigation and history entries send nothing.
  - **A reload of a `form_submit` entry is refused, and an ordinary reload is sent** (regression).
  - `wait_for` validation, cancellation, and timeout.
  - **`wait_for` with a page that never answers is bounded and abortable** (regression).
  - Capture gives `unsupported`; console redaction.
  - **Leave-page guard (Phase 0 P8)** (regression): navigate and back/forward/reload on a guarded page send nothing and
    return `needs_attention` with `data.reason: 'beforeunload'`; the check uses a main-world `window` handle and
    releases it; `onbeforeunload` alone counts; a failing check fails closed for navigation and a hanging one ends on
    Stop; a leaving click sends no input, a non-leaving click is still sent, and a leaving click or Enter sends nothing
    when the check fails; Enter in a form field or on a link to another page is held back, while Enter on a `#fragment` link,
    in a textarea, or in a field without a form is pressed. Space on a submit button is held back, and Space in a text
    field is typed. A link inside an iframe is pressed and clicked despite the top page's guard, while a `_top` link
    there is held back. A failed check reports `checked: false`. The hint never says to call `request_user_input`.
    The exported `leaveGuard` works for other dispatchers. The real hit test and key check run against DOM stand-ins.
  - **`press_key` never opens a new tab (Phase 0 P8)** (regression): Enter on a `target=_blank` link (by ref, or
    focused only), or under `<base target=_blank>`, is refused with a navigate hint. So are Enter or Space submitting
    into a `target=_blank` form and Enter through a default button with `formtarget=_blank`. Shift/Control/Meta+Enter
    on any link (even `#fragment`) or form field is refused too. Shift+Enter in a textarea is pressed.
  - **A pause that begins during the pre-dispatch checks sends nothing** (regression, spec §10): with
    `dispatchOpen()` turning false while the ref resolves, click, fill, select, and press_key return `cancelled` with
    no input, focus, scroll, or page function after it; while the leave-page check runs, a leaving click, Enter on a
    link, navigate, and back/forward/reload send nothing; during the pointer move, the click is not pressed. Without a
    pause the click is sent as usual.
  - **`data.dispatched` after sending** (regression, spec §11.1): a click whose release fails after the press, and a
    key press whose keyUp fails, are marked; a click that fails on the pointer move, and a select whose page function
    reports no change, are not. A navigation that returns
    `errorText` and a reload that lands on a browser error page are marked; a history action refused before sending
    is not.
- **`cdp-page-functions.test.ts`:** runs the real page-side function strings against small DOM stand-ins, through the
  public API.
  - **Secret detection for password, cc-number, api_key, and token-id fields in `fill` and `extract`.** It catches a
    broken `nodeName` comparison or regex escaping in `PAGE_IS_SECRET`.
  - **`maxlength` isn't bypassed by the setter fallback**, and the fallback still fixes swallowed typing.
  - **`<base target=_blank>` links and new-tab form submits are refused**, while same-tab and named-iframe targets
    are clicked.
  - **A label for a file input (by `for` or by wrapping) is refused** like the input (regression, spec §3.2).
  - **Inner-region scroll**, and no "end of content" claim when nothing scrolls.
- **`cdp-helpers.test.ts`:** key definitions; the shortcut policy, including the **Shift/Alt holes** (regression);
  URL validation; redaction; visible-center geometry.

Every regression test above was checked to fail with its fix reverted.

End-to-end coverage on real Chrome (background tabs, OOPIFs, dialogs, infobar, popups) belongs to `tests/e2e`. It is
not part of this module.

## Review findings (this revision)

| Finding | Result |
| --- | --- |
| Reload re-POSTs a form result page | Fixed: refuses `form_submit` entries before `Page.reload` |
| Page text forges `[ref=eN]` | Fixed: `defang()` on every page string; refCount counts real refs only |
| Untimed CDP calls hang `wait_for` and other tools; Stop ineffective | Fixed: bounded renderer calls everywhere; abortable pre-dispatch waits; `needs_attention` after a dialog or popup from click/press_key |
| Fill fallback bypasses maxlength and masks | Fixed: setter only when typing left the field empty |
| `<base target>` and form targets bypass the new-tab guard | Fixed: effective-target check in the hit test; `Page.windowOpen` detection plus `data.popupUrl` |
| NaN `maxChars` disables bounds | Fixed in `inspectPage` and `extractContent` |
| Shortcut allowlist ignores extra Shift/Alt | Fixed: Shift only for redo and selection, never Alt with Ctrl/Meta, `u`/`y` removed |
| Scroll says "already at the end" on inner-scroller pages | Fixed: center-scroller fallback, plus `scrollable:false` reporting |
| Click presses after Stop during the move | Fixed: abort check after the move ack (and before the key after modifiers) |
| Concurrent attaches hijack each other | Fixed: per-tab attach queue |
| Secret tests never ran page code | Fixed: `cdp-page-functions.test.ts` runs the real page functions |
| Failures after input or navigation was sent (a stale node after the press, a timed-out or error-page reload) were journaled `failed`, which recovery could repeat (spec §11.1, A18) | Fixed: `data.dispatched: true` on those outcomes (`afterSend`); the tools layer settles them `uncertain` |
| Phase 0 P8: a `beforeunload` prompt activates the background tab (focus steal, spec §3.2) on any navigation | Fixed: leave-page guard check before navigate/history (fail closed) and before leaving clicks and Enter/Space (fail closed too, since a page can make the check fail on purpose; security review); `needs_attention` with `data.reason: 'beforeunload'` |
| `press_key` Enter on a new-tab link or form, or Shift/Ctrl/Meta+Enter, gets past click's new-tab refusal and takes focus | Fixed: `KEY_NAV_FN` resolves the effective target (shared `PAGE_NAV_SCOPE`), treats modifiers as a new tab, and refuses before any input; Space on a submit button is covered too |
| Frame-local navigations were checked against the top page's guard (false pause) | Fixed: `top`/`frame` scope; only `top` is checked |
| The fail-closed check was indistinguishable from a found guard | Fixed: `data.checked: false` and its own summary; the card wording is the tools layer's |
| The guard hint told the model to call `request_user_input`, which the tools layer already does | Fixed: the hint says the run pauses and not to ask again |
| Action scripts and WebMCP calls skip the guard | `leaveGuard` exported; the call sites are in `lib/tools/index.ts` (done there) |
| A pause (dialog, popup, user navigation, sidebar close) that began during an action's own awaits (ref resolution, leave-page check, pointer move) did not stop the dispatch; the tools layer's gate runs only before the action starts (spec §10) | Fixed: the controller passes its gate condition to `attachTabTarget` as `dispatchOpen`; every action checks `held(t, signal)` as its last step before dispatch and returns `cancelled` |
