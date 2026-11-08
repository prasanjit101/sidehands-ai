# Sidebar UI

## Purpose

The tab-specific sidebar renders the worker's `PanelState` for exactly one tab and sends `PanelCommand`s. It never owns the agent loop, the browser-action queue, or the engine event stream (spec §6.1). Closing or reloading the sidebar never decides whether a task can progress. The worker classifies the disconnect (spec §4.1).

| File | Role |
| --- | --- |
| `entrypoints/sidepanel/index.html`, `main.tsx` | Entry point. Reads `?tabId=` and refuses to render a session without a valid one. Creates the `PanelClient` and mounts `App`. |
| `entrypoints/sidepanel/client.ts` | `PanelClient` (Port, reply correlation, reconnect), `usePanel`, `useCommand`, `UncertainError`, `upsertActivity`, `downloadText`, `safeFilename`. |
| `entrypoints/sidepanel/App.tsx` | Layout: header (tab identity, status, the `⋮` session menu), the tab bar (Chat, Data, History, Settings), the four panels, the composer (message, Stop, Resume, model picker). |
| `entrypoints/sidepanel/Conversation.tsx` | Activity log, tool rows with script details, result, and the attention card (approvals, dialogs, information, manual steps). |
| `entrypoints/sidepanel/Panels.tsx` | Datasets (preview, export, delete), task grants, page tools, the notifications toggle, debug view, `ConfirmButton`, `ErrorText`. |
| `entrypoints/sidepanel/Credentials.tsx` | Key setup, unlock with countdown, Lock and Forget, privacy and limits notes. |
| `entrypoints/sidepanel/reveal.ts` | Turns hidden and bidi characters in model- or page-supplied text into visible `⟨U+XXXX⟩` markers. |
| `entrypoints/sidepanel/styles.css` | Light and dark tokens, plus the code-block rules that the approval card's safety depends on. |

## Spec sections implemented

| Section | Where |
| --- | --- |
| §6.1 Render state, send commands, reconnect, take a fresh snapshot | `PanelClient`, `App` |
| §6.4, §12.3 Bound to its own tab through `?tabId=`, never the active tab | `main.tsx`, `PanelClient.onEvent` drops other tabs' snapshots |
| §3.1, §2.1 One running task: blocks Start, follow-ups and Resume while another tab runs, and offers "Stop that task" | `OtherRunning`, `Composer` (`blocked`) |
| §3.4 Stop while active, Resume only for resumable states, Stop and close | `Composer` (`isActive`, `resumeMode` from `canResume`), `ActionsMenu` |
| §3.5, §10 Attention cards fenced by `requestId` and generation | `AttentionCard` |
| §3.6, A47 The message box stays usable during a run, and messages steer | `Composer` (`acceptsMessage`), with steering kept even while the key is locked |
| §9.5.3, A43, A45 The action-script card shows purpose, full source, args, effects, world, origin and frame, and highlights the page world | `ApprovalDetails` |
| §9.5.5 Data preview with paged reads, row and partial counts, export started by the user | `Datasets`, `Preview`, `downloadText` |
| §9.6, A39 "This page offers N tools", a note when WebMCP is unavailable, untrusted page descriptions | `PageTools`, `ApprovalDetails` (webmcp) |
| §10.1 Active grants, each revocable | `Grants` |
| §10, §12.1 Notifications off by default; the granted permission is the setting, requested from the toggle's click | `NotifySetting` |
| §13, §13.1 The key is never shown or kept (field cleared on submit), passkey unlock, Lock, Forget, privacy note | `Credentials.tsx` |
| §14 Tab identity, status, short activity description, expandable history, one-time infobar note, errors in user terms, debug kept separate, keyboard access, no token-by-token live region | throughout, `Debug` |
| §15 User-triggered export of redacted diagnostics, with the run-end causes and the session summary | `Debug` |

## Public API and protocol surface

The sidebar page is `sidepanel.html?tabId=<positive integer>`. The worker sets this path for each tab. Any other value renders an error banner and opens no Port.

```ts
// entrypoints/sidepanel/client.ts
export interface PortLike { postMessage(m: unknown): void; disconnect(): void;
  onMessage: { addListener(cb: (m: unknown) => void): void }; onDisconnect: { addListener(cb: () => void): void } }
export interface PanelView { state: PanelState | null; connected: boolean }
export type Send = (body: PanelCommandBody) => Promise<unknown>;
export const REPLY_TIMEOUT_MS = 30_000;
export const BACKOFF_MS = [200, 500, 1_000, 2_000, 5_000];
export class UncertainError extends Error {}   // the command may have reached the worker
export class PanelClient {
  constructor(tabId: number, connectPort: (name: string) => PortLike);
  start(): void; stop(): void;
  subscribe(fn: () => void): () => void; getSnapshot(): PanelView;
  send: Send;                                   // adds a fresh `id`, resolves with reply.data, rejects with reply.error
}
export function upsertActivity(list: ActivityEntry[], entries: ActivityEntry[], sessionId?: string): ActivityEntry[];
export function usePanel(client: PanelClient): PanelView;
export function useCommand(send: Send): { run(body): Promise<{ ok: true; data: unknown } | { ok: false; uncertain: boolean }>;
  busy: boolean; error: string | null; setError(e: string | null): void };
export function downloadText(text: string, filename: string, type: string): void;
export function safeFilename(label: string, ext: string): string;

// entrypoints/sidepanel/reveal.ts
export function reveal(s: string): string;                          // hidden chars -> ⟨U+XXXX⟩
export function hasHidden(...parts: (string | undefined)[]): boolean;
```

**Port.** There is one Port per sidebar view, named `panel:<tabId>`. Events consumed:

- `state` is the full snapshot. It is applied only when `state.tabId` matches.
- `activity` entries are upserted by `id` and kept to the current session, capped at `LIMITS.activityInState`.
- `reply` answers a command and is matched by `id`.

Malformed events and events from a superseded Port are ignored.

**Commands by control.** Every `PanelCommandBody` type is used:

| Control | Command |
| --- | --- |
| Start (fresh session) | `start` |
| Composer with a task (steer or follow-up) | `message` with the rendered `generation` |
| Composer after Stop, a failure or an interruption | `resume` with the rendered `generation`, and the typed line as `text` when there is one |
| Composer Stop button | `stop` with the rendered `generation` (spec §8.3: a lagging view's command is refused) |
| `⋮` session menu | `close`, `new_session` with the rendered `generation` |
| Stop that task (other tab) | `stop` with the other session's id and generation (`otherRunning.generation`) |
| Attention card | `respond` with `generation = req.fence.generation`, and `text` only for `provide_info` or prompt-dialog accept |
| Grants | `revoke_grant` |
| Credentials | `credential_set`, `credential_unlock`, `credential_lock`, `credential_forget` |
| Data | `dataset_page`, `dataset_export`, `dataset_delete` |
| Settings | `clear_history`; with `all: true`, "Clear all history and settings" |
| Earlier sessions | `open_session`, `delete_session` |
| Infobar notice | `ack_infobar_notice` |
| Debug | `diagnostics_export` |

`list_models` is not sent, because the snapshot carries `models`.

**Reply data relied on.** The protocol leaves reply data untyped. These shapes match `lib/session/controller.ts`:

- `dataset_page` returns `{ rows, offset, total, fields, truncated }`. A bare array is also accepted.
- `dataset_export` returns `{ filename, mimeType, text }`. A bare string is also accepted.
- `credential_unlock` returns `{ unlocked: boolean, retryAfterMs }`.
- `diagnostics_export` returns `{ json }`. Any other value is saved as pretty JSON.

## How it works

**Boot and connection.**

1. `main.tsx` validates `tabId`, constructs `PanelClient(tabId, name => browser.runtime.connect({ name }))`, calls `start()`, and renders.
2. The client connects and waits for a `state` event. Until one arrives, `App` shows "Connecting…" with the live tab title and URL from `browser.tabs.get` and `tabs.onUpdated`. These calls only read the tab and never activate it.
3. On disconnect, the client:
   - nulls the Port,
   - rejects every pending command with `UncertainError`,
   - sets `connected: false`, which shows the "Reconnecting…" banner,
   - reconnects with backoff of 200 ms, 500 ms, 1 s, 2 s, then 5 s.

   The backoff resets when a snapshot arrives. Nothing is resent on reconnect (A03, A10). The fresh snapshot shows what actually happened.

**Command results.** `send` has three failure kinds:

| Kind | Cause | Meaning |
| --- | --- | --- |
| Plain `Error` | "Not connected" before posting, or a `postMessage` throw | The command never left the sidebar. |
| Plain `Error` | A worker error reply | The worker refused the command. |
| `UncertainError` | Lost Port, the 30 s timeout, or `stop()` | The worker may have acted. |

`useCommand` reports `uncertain` so callers never resend uncertain commands as-is.

**Tabs.** Chat, Data (badge: datasets), History (badge: earlier sessions) and Settings. All four panels stay mounted, so a
draft, an open preview, or a card's local state survives a switch; the unselected ones are `hidden`. The bar follows the
ARIA tabs pattern: arrows, Home and End move selection, and Enter/Space activate. Switching to another tab because a
request arrived is the one automatic move (`pendingAttention.requestId` → Chat), so an answer is never left in a hidden
panel.

**Header.**
- Status pill. The single live region (`aria-live="polite"`) announces status changes and the reason for an attention request.
- `describe()` gives a short activity line.
- The `⋮` menu holds the session's secondary actions: New session (inactive sessions with a task) and Close / Stop and close. It closes when one is taken.

**Composer.** Stop lives here, next to the message it interrupts, and so does Resume once the run has ended: the same box
is the way on, so a line typed after a Stop is guidance for the resumed task instead of a silent dead end. `mode` is `start` when the session has no task. Otherwise it is `acceptsMessage(status)`: `steer`, `follow_up`, or `reject`. Sending is blocked, with the reason shown as the hint, in these cases, checked in this order:

1. The status rejects messages.
2. Another tab is running, unless this message steers this tab's own run.
3. The infobar note hasn't been acknowledged (fresh sessions only).
4. The model ID is invalid (fresh sessions only).
5. There is an environment error.

`resumeMode` (`canResume(status, null)`: stopped, failed, or interrupted — never the paused states, whose own card answers
them) replaces the send arrow with a Resume button and keeps the box usable with an empty message. The line, if any, goes
with the `resume` command as `text` and reaches the resumed task as the user's addition; the run is still one fresh run
with a fresh observation (spec §11.2), never a replay.

Enter sends and Shift+Enter adds a newline. IME composition is respected. The text is cleared on submit. It is restored only when the command certainly did not take effect. Restoring after an uncertain failure would turn a task that was in fact started into a duplicate steering message (A03).

The composer is rendered when the key is set, while the session is active, or while the session can be resumed. This keeps
steering available if the key is locked mid-run (A47), and keeps Resume reachable when a remembered key is still locked
(it then fails with "Set or unlock your … key first.").

**Model picker.** The options are the curated models from the snapshot, falling back to `CURATED_MODELS`, plus "Custom model ID (untested)…". The value comes from the first of these that is set:

1. The local choice.
2. The session's model, once it has a task.
3. `lastModelId`.
4. The first model.

A value that is empty or not curated shows the custom-ID field. A local `customMode` flag keeps that field open while the user types an ID that matches a curated one. If the chosen model differs from a session's fixed model (spec §7.2), the picker offers New session.

**Attention card** (keyed by `requestId`).
- It shows the category title and reason, plus the proposal, approval details, dialog message with its URL, and evidence when present.
- Buttons follow `req.responses` in a fixed order. `provide_info` and prompt dialogs get a text field.
- After one response, all buttons stay disabled until the snapshot replaces the request. They are re-enabled only if the command fails. The worker's fence rejects a duplicate anyway.
- Leave-page dialogs are labelled "Leave page" and "Stay on page".
- It is rendered at the end of the conversation, after the activity log and the result, right above the composer: it is the
next thing to answer rather than something to scroll back for. It brings itself into view when it arrives, and the chat
panel is selected automatically if the user was in another tab.

**Approval details.**
- Action script: purpose, world (page world shown as a warning with `worldReason`), effects (flagged as declared, not verified), origin, frame, args, and full source. The note says what the host does with undeclared effects: under "Allow this tool for this task", navigation, a network request, or a dialog the script did not declare end the allowance and pause the task; it no longer claims every script is stopped (spec §9.5.3, §14).
- WebMCP: tool name, origin, frame, args, the page's description (marked untrusted), and the risk signals in plain words.

**Data.**
- Each dataset shows its label, row count, partial flag, and batch count. "partial" means truncated (row or page limit) or `incomplete` (the job that filled it was interrupted, or is still running).
- Preview reads 25 rows per `dataset_page`. It reloads when `updatedAt` changes, so new batches appear. A failed read shows the error with a Retry button.
- Export JSON or CSV asks the worker for the text, then saves it through a temporary `<a download>` blob URL. This needs no downloads permission and the save is triggered by the user's click.
- Delete uses `ConfirmButton`.
- A tool row whose dataset was deleted shows "Deleted".

**Settings.** One card per provider whose key is set: its state (remembered or session-only), Lock and Forget, and what
Lock does — it clears the key from memory until the passkey unlocks it again, keeps the encrypted copy on this device,
and happens by itself when the browser closes. Then a card naming any provider whose remembered key is only locked (it is
unlocked on its own card in Chat, where the task that needs it starts), the **Notifications** card, the privacy note, and
the Debug section.

The notifications card holds one checkbox, **Notify me when a task needs me** (`NotifySetting`). The granted optional
`notifications` permission *is* the setting: the box reads `permissions.contains()` on mount, checking it calls
`permissions.request()` and unchecking it `permissions.remove()`, and the box then shows what the browser reports (a
refused prompt leaves it unchecked). Nothing is awaited before the request, because the permission prompt needs the
click's gesture. The help text says the notice shows only while the user is on another tab or app, never includes page
details, and points at the operating system's own notification settings when nothing appears (macOS and Windows can block
an app's notifications without telling the page).

**Clear** (History tab). Clear history deletes this tab's conversation and datasets (disabled while the task is active,
including at the confirm step); Clear everything deletes every session that is not running, in every browser lifetime,
plus prefs (spec §13).

**Earlier sessions** (History tab, with a badge counting them; shown when `state.earlier` is not empty). Sessions no open tab shows: from before a browser restart, of a closed tab, or replaced by New session (spec §4 "restore history"). Each lists the task, status, tab title, and time, with **Open here** (binds it to this tab at the user's request, spec §8.1; disabled while this tab's task is active; it does not resume) and **Delete**.

**Debug.** Shows the tab ID, connection, session, run and generation, engine, model, usage, WebMCP shape, and the environment error. It also offers the redacted diagnostics export: it sends `diagnostics_export`, saves the returned `json` as `gentic-diagnostics-<timestamp>.json` through `downloadText`, and falls back to pretty-printing whatever came back. The file holds `exportedAt`, `extensionVersion`, `userAgent`, the engine id and version, the environment error, the `session` summary for this tab (`status`, `failure`, model, provider, engine, generation, usage, timestamps, and a journal count per action status), and the diagnostics entries, each with a `kind` such as `run.end` (which carries its `cause`, plus a `reason` except for a worker restart), `attention.notice`, `tool.outcome`, or `grant.revoke`. It carries no key, typed field value, page text, task text, tab title, or URL.

## Edge cases handled

- A snapshot for another tab, malformed events, a late reply after a timeout, and events from a superseded Port are all ignored.
- Activity for another session is dropped. The next snapshot carries it if it belongs to this tab.
- Text from a lost `start` or `message` reply is not put back in the composer, so pressing Enter can't replay it.
- Resume can't be clicked while another tab holds the slot. The controller also rejects it (`assertNoActiveTask`).
- The confirm step of `ConfirmButton` follows `disabled`, so Clear history can't be sent once a run starts, and a dataset can't be deleted mid-export.
- The model picker keeps an empty choice in custom mode after a remount, for example after Lock and Unlock.
- A failed preview page can be retried without closing the preview.
- An unlock the passkey cannot complete says so and points at Forget; there is no retry counter.
- Dataset labels are sanitized for filenames: control characters, path separators and reserved characters are replaced, and the length is capped at 80.
- **Model provider** (spec §7.2.1). A provider select (Vercel AI Gateway, OpenRouter, OpenCode Console, OpenCode Go) sits above the key card while no run is active. It decides which provider's key card (setup, unlock) shows and which models the picker lists. The provider follows the chosen model (`providerOf`). A session's model fixes it: while the session has a task the picker is disabled and says so, and its key card and composer follow that provider. For OpenRouter and OpenCode only an offered model is ever selected or sent; a remembered model that is no longer listed falls back to the first offered one. Their lists are requested from the worker (`list_models`) the first time one is needed, with Loading and Try again states. Only the Gateway offers a custom ID. Settings list each provider whose key is set, with its own Lock and Forget. A locked key's Forget stays on its Unlock card, so a locked key is never listed twice. The OpenCode Go key card states that Go is meant for coding agents and its traffic is monitored for abuse.
- **A sidebar shown over another tab** (Microsoft Edge keeps one panel per window, so a toolbar click on tab B can first show A's sidebar). `useShownOver` checks, on every visibility change and tab activation, whether this document is a side panel (`tabs.getCurrent()` is undefined), is visible, and is not on its own tab. The active tab is taken from the bound tab's window, or from the panel's own window if that tab is gone. In that case the UI is hidden (kept mounted and `inert`, so a draft or card state survives a brief wrong result) under "This sidebar belongs to another tab" (with "Its tab was closed." for a leftover whose tab is gone) and **Open the sidebar for this tab**, which calls `openSidebar(activeTabId)` (`lib/shared/sidebar.ts`) inside its click gesture. Nothing that acts is rendered, so a task can't start on the wrong tab. A check that finishes after a newer one is discarded, visibility is re-read before applying a result, and a failed check is retried once. Chrome never shows a tab's panel over another tab, and the sidebar opened as an ordinary page (tests) is never a side panel. See [edge-support.md](edge-support.md) E2; J26.

## Security and invariant notes

- **Tab binding.** The tab comes only from `?tabId=`. The UI never reads the active tab, and never activates tabs, focuses windows, or uses the clipboard (spec §3.2).
- **Untrusted text.** Every model or page string is rendered as React text, never as HTML (spec §13). `.text` uses `unicode-bidi: plaintext` so RTL text doesn't leak into the surrounding UI.
- **What you see is what runs** (spec §9.5.3: "the approval card's visible source is the control").
  - `reveal()` replaces these characters with `⟨U+XXXX⟩`:
    - every `\p{C}` character (control, format, surrogate, private-use, unassigned) except tab, LF, and the CR of a CRLF,
    - every `Default_Ignorable_Code_Point` (zero-width characters, bidi controls, variation selectors, Hangul fillers, tag characters),
    - a lone CR, U+2028, and U+2029. JS treats these as line terminators, but the display doesn't break the line, so `// note⟨CR⟩submit()` would otherwise read as a comment.
  - The attention card applies `reveal()` to the reason, proposal, evidence, dialog message, purpose, `worldReason`, code, args JSON, tool name, and description. It shows a warning whenever any field had hidden characters. Tool rows reveal script purpose and code.
  - `pre.code` uses `white-space: pre-wrap; overflow-wrap: anywhere`, so long lines and padded statements wrap into view instead of sitting off to the side. It also uses `direction: ltr; unicode-bidi: bidi-override`, so code shows in strict logical order even with RTL letters in strings.
  - Defense in depth: the worker never raises an action-script card whose `purpose`, `code`, or `worldReason` carries
    a format character, U+2028/U+2029, or a lone CR. `validateScriptRequest` rejects it with an error the model can
    fix (script-runner-and-datasets.md §4.1). `reveal()` still covers args, WebMCP fields, and page text.
  - Approval code and args use `pre.code.full`, which has no max height. The whole source is part of the card, so blank-line padding can't push code out of an inner scroll box. On macOS, overlay scrollbars would hide that scroll box.
- **Key.** The key field is cleared on submit, and the sidebar only ever sees `CredentialState` (spec §13.1).
- **Untrusted page descriptions.** WebMCP descriptions are labelled "untrusted: written by the page".
- **No HTML from models or pages.** The page uses no `eval` or `new Function` and no `dangerouslySetInnerHTML`. The CSP forbids `unsafe-eval`, and `reveal` is a plain Unicode-property regex.

## Known limitations and ponytail ceilings

| Ceiling | Effect | Upgrade path |
| --- | --- | --- |
| Reply data is untyped in `lib/shared/protocol.ts` | The sidebar parses controller shapes defensively. A controller change surfaces as "export came back empty" or a silent failed unlock. | Add typed reply maps per command to the protocol (shared-contract change). |
| After an uncertain failure the composer is emptied | If the task really didn't start, the user retypes it | Keep a draft beside the composer and drop it when a snapshot shows a matching `session.task` or user entry. |
| Homoglyphs are not marked (`reveal.ts`) | Cyrillic "а" vs Latin "a" in code looks identical | Mark mixed-script identifiers, or reject non-ASCII outside string literals in `validateScriptRequest`. |
| The approval card shows the whole source inline | A 32 KiB script makes a long card | Collapse with an explicit "show all N lines" control, keeping the Allow buttons disabled until it is expanded. |
| Preview has only Previous/Next, 25 rows per page | There's no jumping to a row range | Add an offset input if users need it. |
| The activity log is not virtualized | It is bounded by `LIMITS.activityInState` (200) | Virtualize if the cap is raised. |
| UI tests are server-rendered markup only | Click flows (confirm step, retry, composer restore) are covered by review, not tests | Add jsdom plus Testing Library, or Playwright sidebar tests (`openSidebarPage`). |

## Needs verification on real Chrome

- Marker and bidi rendering: a Trojan-Source sample in an approval card shows logical order with `⟨U+202E⟩`, and nothing is hidden at a 360 px panel width.
- `<a download>` from the side panel saves the file without a downloads permission and without focusing another tab.
- Keyboard order and focus: header, then the attention card, then the composer. Also check that `autoFocus` on Cancel in confirm steps doesn't steal focus from the page.
- Screen readers announce only status changes and attention arrival, never streamed text.
- Tab switch and return: Phase 0 showed the Port stays alive. The view keeps its local state, such as drafts and open previews.
- Explicit close: `sidePanel.close` from Stop and close, and the native close button. The worker classifies both.
- Dark mode contrast of the warning, chip, and pill colours.

## Tests

```sh
pnpm exec vitest run tests/unit/panel-client.test.ts tests/unit/sidepanel-ui.test.ts
```

- `tests/unit/panel-client.test.ts` covers the client:
  - tab-bound snapshots,
  - malformed events,
  - reply correlation, timeout, and late replies,
  - activity upsert and session filtering,
  - reconnect without resending, and superseded Ports,
  - backoff and its reset,
  - send while disconnected, and `stop()`,
  - lost or timed-out replies reported as `UncertainError`, while worker refusals and unsent commands are not.
- `tests/unit/sidepanel-ui.test.ts` checks the server-rendered markup of the real components:
  - `reveal` handles Trojan Source, zero-width characters, lone CR and U+2028, tag characters, variation selectors, Hangul fillers, and lone surrogates, and leaves ordinary and non-Latin text unchanged.
  - The approval card shows no hidden characters, marks them, and warns, for both action-script and WebMCP fields. Clean code shows verbatim with no warning.
  - Resume is the composer's action when the slot is free and is disabled while another tab runs.
  - After Stop the composer reads "Resume" with an optional guidance line, and the box is not a dead end.
  - The attention card renders after the activity log, and earlier sessions live on the History tab rather than in Settings.
  - The Settings section contains the "Notify me when a task needs me" checkbox, unchecked while the fake browser has no permission, so a broken render is caught without a permission prompt.
  - An empty model choice shows the custom-ID field.
