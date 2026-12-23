# Sidebar UI

## Purpose

The tab-specific sidebar renders the worker's `PanelState` for exactly one tab and sends `PanelCommand`s. It never owns the agent loop, the browser-action queue, or the engine event stream (spec §6.1). Closing or reloading the sidebar never decides whether a task can progress. The worker classifies the disconnect (spec §4.1).

| File | Role |
| --- | --- |
| `entrypoints/sidepanel/index.html`, `main.tsx` | Entry point. Reads `?tabId=` and refuses to render a session without a valid one. Creates the `PanelClient` and mounts `App`. |
| `entrypoints/sidepanel/client.ts` | `PanelClient` (Port, reply correlation, reconnect), `usePanel`, `useCommand`, `UncertainError`, `upsertActivity`, `downloadText`, `safeFilename`. |
| `entrypoints/sidepanel/App.tsx` | Layout: header (the task's name and its session menu, status, settings), the conversation workspace with its output and settings views, the composer (message, attached files, Stop, Resume, slash commands, model picker). |
| `entrypoints/sidepanel/commands.ts` | `SLASH_COMMANDS`, `parseSlash`, `filterCommands` and `completeCommand`: the composer's `/help`, `/new`, `/stop`, `/resume` as existing panel commands. Pure, no React. |
| `entrypoints/sidepanel/files.ts` | `readAttachments` and `ATTACHMENT_ACCEPT`: turns picked `File`s into `Attachment`s (images as base64, text inlined), refusing unsupported types and enforcing the limits. Pure, no React. |
| `entrypoints/sidepanel/Conversation.tsx` | Activity log, tool rows with script details, result, and the attention card (approvals, dialogs, information, manual steps). |
| `entrypoints/sidepanel/Markdown.tsx` | Assistant and result text as sanitized markdown (`react-markdown` + `remark-gfm`), revealed and parsed to React elements. |
| `entrypoints/sidepanel/Panels.tsx` | Datasets (preview, export, delete), task grants, page tools, the notifications toggle, debug view, `ConfirmButton`, `ErrorText`. |
| `entrypoints/sidepanel/Credentials.tsx` | Key setup, passkey unlock, Lock and Forget, privacy and limits notes. |
| `entrypoints/sidepanel/reveal.ts` | Turns hidden and bidi characters in model- or page-supplied text into visible `⟨U+XXXX⟩` markers. |
| `entrypoints/sidepanel/styles.css` | The colour tokens and the bundled font face (including the one type scale and spacing rhythm every rule uses), plus the code-block rules that the approval card's safety depends on. |

## Spec sections implemented

| Section | Where |
| --- | --- |
| §6.1 Render state, send commands, reconnect, take a fresh snapshot | `PanelClient`, `App` |
| §6.4, §12.3 Bound to its own tab through `?tabId=`, never the active tab | `main.tsx`, `PanelClient.onEvent` drops other tabs' snapshots |
| §3.1, §2.1 One running task: blocks Start, follow-ups and Resume while another tab runs, and offers "Stop that task" | `OtherRunning`, `Composer` (`blocked`) |
| §3.4 Stop while active, Resume only for resumable states, Stop and close | `Composer` (`isActive`, `resumeMode` from `canResume`), `ActionsMenu` |
| §3.5, §10 Attention cards fenced by `requestId` and generation | `AttentionCard` |
| §3.6, A47 The message box stays usable during a run, and messages steer | `Composer` (`acceptsMessage`), with steering kept even while the key is locked |
| §7.7 User attachments: images as image blocks, text files inlined, refused for a text-only model, never in steering (Resume does carry files) | `files.ts`, `Composer` (`carryFiles`, `readAttachments`) |
| §14 Markdown for agent text only, a short result (the model is asked for four lines) with collapsed evidence, slash commands as existing controls | `Markdown.tsx`, `Result`, `commands.ts` |
| §9.5.3, A43, A45 The action-script card shows purpose, full source, args, effects, world, origin and frame, and highlights the page world | `ApprovalDetails` |
| §9.5.5 Data preview with paged reads, row and partial counts, export started by the user | `Datasets`, `Preview`, `downloadText`, the header's output chip |
| §9.6, A39 "This page offers N tools", untrusted page descriptions, and the WebMCP-unavailable note | `PageTools` (only what exists, in the conversation), `Debug` (the browser-capability note), `ApprovalDetails` (webmcp) |
| §10.1 Active grants, each revocable | `Grants` (one collapsed line, each grant revocable inside) |
| §10, §12.1 Notifications off by default; the granted permission is the setting, requested from the toggle's click | `NotifySetting` |
| §13, §13.1 The key is never shown or kept (field cleared on submit), passkey unlock, Lock, Forget, privacy note | `Credentials.tsx` |
| §14 Tab identity, status, short activity, expandable history, one-time infobar note, errors in user terms, debug kept separate, keyboard access, no token-by-token live region | throughout, `Debug` |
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
| Start (fresh session) | `start`, with `attachments` when the box holds files |
| Composer with a task (steer or follow-up) | `message` with the rendered `generation`, and `attachments` on a follow-up |
| Composer after Stop, a failure or an interruption | `resume` with the rendered `generation`, and the typed line as `text` when there is one |
| Composer Stop button | `stop` with the rendered `generation` (spec §8.3: a lagging view's command is refused) |
| Composer `/new`, `/stop`, `/resume` | The same `new_session`, `stop` and `resume` a control sends (`parseSlash`), never a `message` |
| `⋮` session menu | `close`, `new_session` with the rendered `generation` |
| Stop that task (other tab) | `stop` with the other session's id and generation (`otherRunning.generation`) |
| Attention card | `respond` with `generation = req.fence.generation`, and `text` only for `provide_info` or prompt-dialog accept |
| Grants | `revoke_grant` |
| Credentials | `credential_set`, `credential_unlock`, `credential_lock`, `credential_forget` |
| Data | `dataset_page`, `dataset_export`, `dataset_delete` |
| Settings | `clear_history`; with `all: true`, "Clear all history and settings" |
| Earlier sessions | `open_session`, `delete_session` |
| Model menu | `set_model`; `list_models` for a provider whose list the snapshot does not carry |
| Infobar notice | `ack_infobar_notice` |
| Debug | `diagnostics_export` |

**Reply data relied on.** The protocol leaves reply data untyped. These shapes match `lib/session/controller.ts`:

- `dataset_page` returns `{ rows, offset, total, fields, truncated }`. A bare array is also accepted.
- `dataset_export` returns `{ filename, mimeType, text }`. A bare string is also accepted.
- `credential_unlock` returns `{ unlocked: boolean }`.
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

**Look and feel.** The panel is light by default and shares the landing page's look (`site/index.html`): ink on white,
Reddit Sans, one deep green. **Settings → Appearance → Dark theme** swaps the colour tokens, and nothing else, for the
same roles on near-black with the icon's mint green (`:root[data-theme='dark']`). The font ships in the extension (`public/fonts`, SIL OFL 1.1, Latin subset), because an extension
page loads no remote font (spec §13); other scripts fall back to the system face. `styles.css` is the whole visual language — one token set for
ink, surface, border and the single accent, one type scale (`--fs-xs` to `--fs-xl`, so nothing picks its own size), one
space rhythm, four radii — and no rule invents a colour or a size. Accent is reserved for what is live (running, the
result) and for the action that moves a task on; everything else is a tint or a hairline. Contrast is budgeted, not
eyeballed: body, secondary and label text are all above 4.5:1 on every surface. Your messages are grey-tinted bubbles
on the right (their speaker label stays for screen readers only; steering is named), agent text is plain, a tool call is
one quiet row, and the result is a green-tinted card.

**Steps in a row.** Three or more finished tool calls with nothing between them fold into one line, "Ran 6 steps" and what
the last one did (`foldSteps`), which opens to the same rows. A failed, running or waiting step and a screenshot are never
inside a fold, and agent text ends one. The log itself is unchanged: folding is only how the sidebar draws it.

**Files as cards.** What a message carried is shown as what it was (spec §7.7): `FileCards` renders a pending or sent file
as a small card — an image shows its own preview, anything else its kind, with the name under it and a remove button
while it is still in the composer. The preview is drawn in the sidebar at attach time (`files.ts` → `imagePreview`) and
travels with the attachment so the worker can store it instead of the image. A screenshot the agent takes is the same
idea from the other side: the worker draws a 900 px copy of the capture (`imagePreview`, `OffscreenCanvas` in the service
worker) and records it on the tool entry, so the conversation shows the picture and clicking it opens the panel over
itself (Escape or a second click closes it). Both previews are display only: `promptInput` reads `kind`, `mimeType` and
`data` and nothing else, and the stored copies are what the activity log costs.

**Views, not tabs.** The panel is a workspace for the task it is bound to, so its name is the header and the conversation
is the page. Beside it there are exactly two views, and neither is a peer of the work: **this task's output** (the header
chip, only when the task collected something) and **settings** (the header gear). All three stay mounted, so a draft, an
open preview, or a card's local state survives a switch; the unselected ones are `hidden`, and the composer is hidden
rather than unmounted so a half-typed message survives a look at the output. Each non-conversation view opens with a
`ViewBar`: a back button named "Back to conversation" and the view's name.

There is no tab bar and no `role="tablist"`: a task's output is part of the task, and settings are the extension's, so
neither earns a permanent slot next to the conversation. Switching views because a request arrived is the one automatic
move (`pendingAttention.requestId` → conversation), so an answer is never left in a hidden view.

**The session menu** (the task's name in the header) is the one place session-level actions live: `New session` (an
inactive session with a task), the **earlier tasks** list, and `Close session` / `Stop and close`. It is closed by
picking an action (the confirm step of a delete keeps it open) and is a native `<details>`, so there is no click-outside
JS. Earlier tasks are sessions no open tab shows — from before a browser restart, of a closed tab, or replaced by New
session (spec §4 "restore history"). Each row shows the task, status, tab title and time, with **Open here** (binds it to
this tab at the user's request, spec §8.1; disabled while this tab's task is active; it does not resume) and **Delete**
(two-step, `ConfirmButton`). `Open here` is disabled while this tab's task runs, with a line saying why. The menu also
states the scope of "here": `This tab · <tab title>`.

**Look and hierarchy.** One type scale (`--fs-xs` 12 label/meta/pill, nothing smaller and nothing in capitals, `--fs-sm` 13 secondary, buttons and code, `--fs-md` 14 body, message and composer text, `--fs-lg` 15 task and card titles, `--fs-xl` 22 the empty panel's headline; markdown headings step up to 16–17 only) and one spacing rhythm (`--gap`, `--pad`). No rule picks its own size, so "somewhere too big, somewhere too small" cannot come back one rule at a time. The baseline is 14 px, not 13: a 380 px sidebar is read at arm's length beside 16 px page content, and 13 px made the conversation and the composer read as fine print. Weight and colour carry the hierarchy that size cannot: a card title is 15 px/500 in `--fg`, a field label is 12 px/600 above its input, and prose that explains the UI is `p.muted` at 12 px. Accent is reserved for the one action that moves a task on (send, Resume, Allow, Save key); `button.danger` has its own colour and border at rest, so a destructive control never hides as grey text beside a neutral one; every other control is a bordered surface button, legible on a card without hovering it. Cards are flat tinted surfaces without a border; the only shadow is a menu's. A status earns a tint only when it is live, waiting or wrong: idle, stopped and done are plain words.

**Conversation.** Assistant messages and the result render as markdown (`Markdown.tsx`: `react-markdown` with `remark-gfm`), after `reveal()` so hidden characters still show as `⟨U+…⟩`. Raw HTML in model output is never parsed — there is no `rehype-raw` and no `dangerouslySetInnerHTML` — so a `<script>` in the text stays text; links keep react-markdown's default URL sanitization and open in a new tab with `rel="noopener noreferrer"`. The result card shows the model's short summary (the prompt asks for at most four lines) as markdown, and its supporting evidence inside a collapsed `details.evidence` (summary "Evidence"). Everything else stays plain text in `.text`: user messages, status, errors, evidence, tool summaries, and the attention card's fields. A user entry that carried files shows them under the message as one muted line, `Attached: a.md, b.csv`, taken from the entry's `files` names.

**Header.** Two lines at most, and the first is the task.
- **The task's name**, which is also the session menu's trigger: it answers "which task am I in" — the one thing a
  tab-specific panel could not say before — and the tab's own title is stated inside the menu, where it explains what
  "Open here" means. Before there is a task it falls back to the tab's title. The URL is never shown.
- **The status pill**: the single live region (`aria-live="polite"`), announcing status changes and the reason for an
  attention request. Outside a run, `describe()` is its `title` ("Stopped. Resume continues…").
- **The gear** opens settings; **the output chip** (`1 output` / `N outputs`, only when datasets exist) opens the output.
  Both toggle back to the conversation and carry `aria-pressed`.
- **One live activity line**, only while a task is running or stopping: `describe()` in words ("Filling the shipping
  address…", the last tool summary). While waiting, it is the one line the eye returns to; when the run settles, it is
  gone. `describe()` is not shown as a paragraph, and the task is never repeated in the header.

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

**Slash commands.** Typing a message that starts with `/` can drive the box directly: `/help` (open the command menu), `/new` (new session on this tab), `/stop` (stop the running task), `/resume` (continue a stopped or failed one) and `/compact` (summarize the steps before the last six now). Each maps to a panel command — `new_session`, `stop`, `resume`, `compact` — so there is no separate protocol and no extra state: one table in `commands.ts` feeds both the menu and the parser, so a listed entry is always runnable. `parseSlash` is pure and returns null for every other message, so ordinary text is untouched. A command is handled before the `blocked` check, because `/help` and `/stop` must work in a box that would refuse a message; the send button still follows the message rules, so in a blocked box a command is run with Enter, and otherwise either the button or Enter works. `busy` still applies. `/stop` is fenced with the rendered `generation` and needs an active session (and says so when the task is already stopping), `/resume` follows `canResume(status, null)` so it can never skip a pending approval, and a command that can't run says why in the composer instead of sending anything. Command text is never sent as a message and never reaches the activity log. While the input is one word starting with `/`, the menu lists the commands whose name starts with what was typed — all of them for a bare `/` — above the textarea, inside the card; clicking an entry inserts its usage and returns focus to the box, Enter completes a unique prefix, and Escape clears it. The rows are left-aligned like every other menu row, not centered labels: the global `button` rule centers its content, so `.slash-menu button` sets `justify-content: flex-start` the way `.menu-items > button` does. In Resume mode the box is a guidance line sent to the agent, so the menu is hidden and nothing typed there is treated as a command. `/compact` is a command without a control: it needs a live conversation (with none on the tab it says so in the composer) and is fenced with the rendered `generation`; the worker refuses it while a turn runs, because the engine compacts between steps anyway. When it runs, the model summarizes the steps before the last six, and the summary replaces them; the first message, every message the user sent (with its files) and the last six steps stay as they are. The worker notes in the log how many earlier messages were replaced, or that there was nothing to summarize yet, and a failed summary changes nothing (engine.md "Compaction").

The composer is rendered when the key is set, while the session is active, or while the session can be resumed. This keeps
steering available if the key is locked mid-run (A47), and keeps Resume reachable when a remembered key is still locked
(it then fails with "Set or unlock your … key first.").

**Attaching files.** The paperclip in the action row opens the file picker (a hidden `input type="file"` with `multiple`
and `ATTACHMENT_ACCEPT`, clicked by the button). `readAttachments` reads what comes back, and the accepted files show as
chips above the message, each with its own remove button. Two kinds are supported: the four image types the engine reads
(PNG, JPEG, GIF, WebP), held as canonical base64 with no `data:` prefix, and text files, matched by `text/*` or by a known
extension — JSON and YAML are not `text/*`, and a browser may leave `type` empty. A file with no MIME type and no known extension is refused even if its bytes are an image: the picker's `accept` list is the same set, so it would not normally be offered. An image's type is read from its bytes
(by its file signature), so a JPEG saved as `.png` is corrected and a file that is not an image at all is
refused per file, instead of failing the whole turn later. Everything else, PDF included, is refused with "Only images
and text files can be attached": the model reads image blocks and inlined text, so a binary format has no reader and
nothing is guessed from the bytes. An empty file is refused too, because the worker requires non-empty attachment data
and would refuse the whole command. The limits are `LIMITS.attachmentFilesMax`,
`attachmentImageBytes`, `attachmentImagesBytes`, `attachmentTextChars`, `attachmentTextTotalChars` and
`attachmentNameMax`, the same numbers
the worker checks on the command, so an accepted file cannot make that command invalid; a count or total limit stops the
rest of the selection with one message, and a per-file refusal is one message per file. Sizes are checked before the file
is read, and a read that fails (the file moved or was deleted since it was picked) is one more per-file message, never a
thrown error. The messages appear in the
composer itself (muted, `role="status"`, never an alert) and clear on the next successful selection or when a chip is
removed. An image is refused with "This model cannot read images…" when `modelOption(sessionModel ?? modelId, state.models).image`
is false, which the sidebar knows before sending because a session's model is fixed (spec §7.2). The paperclip and the
chips are hidden while steering, which is text only; the files travel with `start`, `message` or `resume` and are
cleared only once the command has succeeded, so a refused send keeps them beside the text.

**Model picker.** One drill-down menu (the native Popover API, no library), wherever a model is chosen: in the composer, and in the chat flow while the current provider has no key. The trigger is a quiet `#model` button (in the chat-flow setup copy `#setup-model`) naming the provider and the model (`Gateway · Claude Sonnet 5.5`, or "Choose a model"), with the full provider label and model ID in its tooltip. The menu opens one level down, on the provider in use: its models, each with " (untested)" when it has not passed the acceptance suite, and the selected one marked. For the Gateway the last row is "Custom model ID (untested)…", which reveals the field under the trigger instead. "‹ Providers" goes up to the three providers (Vercel AI Gateway, OpenRouter, OpenCode Go), the current one marked. It is anchored to its trigger with CSS anchor positioning and opens upward, flipping when there is no room. The value comes from the first of these that is set:

1. The local choice.
2. The session's model, once it has a task.
3. `lastModelId`.
4. The first model.

A pick is sent to the worker at once (`set_model`, which writes `prefs.lastModelId`) and closes the menu, so choosing a provider and model and closing the panel without starting a task loses nothing. `lastModelId` is a choice, not a catalog entry: while the chosen provider's list has not arrived (a fresh worker fetches OpenRouter's and OpenCode Go's on demand), the remembered model stands, labeled with the provider's own ID (`OpenCode Go · kimi-k3`), and the list refines its label and capabilities when it does. Once the list is there, a remembered model it does not offer falls back to the first offered one, so a model that is gone is never sent. A value that is empty or not curated shows the custom-ID field under the trigger. A local `customMode` flag keeps that field open while the user types an ID that matches a curated one. If the chosen model differs from a session's fixed model (spec §7.2), the picker offers New session.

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

**Output of this task** (the header chip). It is the datasets of the current session and nothing else, which is why it is
not a destination of its own: it appears when the task collected something and disappears with the session. It opens
with a `ViewBar` (back to the conversation, "Output of this task").
- Each dataset shows its label, row count, partial flag, and batch count. "partial" means truncated (row or page limit) or `incomplete` (the job that filled it was interrupted, or is still running).
- Preview reads 25 rows per `dataset_page`. It reloads when `updatedAt` changes, so new batches appear. A failed read shows the error with a Retry button.
- Export JSON or CSV asks the worker for the text, then saves it through a temporary `<a download>` blob URL. This needs no downloads permission and the save is triggered by the user's click.
- Delete uses `ConfirmButton`.
- A tool row whose dataset was deleted shows "Deleted".

**Settings** (the header gear). One card per provider whose key is set: its state (remembered or session-only), Lock and
Forget, and what Lock does — it clears the key from memory until the passkey unlocks it again, keeps the encrypted copy on
this device, and happens by itself when the browser closes. Then a card naming any provider whose remembered key is only
locked (it is unlocked on its own card in the conversation, where the task that needs it starts), the **Appearance** and
**Notifications** cards, the privacy note, **Delete** (spec §13), and the Debug section. Deleting data is a setting: it used to sit inside
the list of earlier tasks, where a destructive action sat as one row among many.

The appearance card holds one checkbox, **Dark theme** (`ThemeSetting`). The choice is the panel's own and never reaches the
worker: it sits in the extension pages' `localStorage`, because that is the one store `public/theme.js` can read before
the first paint; from anywhere else a dark panel would open with a white flash. The `storage` event carries a change to
every open sidebar. Light stores nothing, and **Clear everything** goes back to it.

The notifications card holds one checkbox, **Notify me when a task needs me** (`NotifySetting`). The granted optional
`notifications` permission *is* the setting: the box reads `permissions.contains()` on mount, checking it calls
`permissions.request()` and unchecking it `permissions.remove()`, and the box then shows what the browser reports (a
refused prompt leaves it unchecked). Nothing is awaited before the request, because the permission prompt needs the
click's gesture. The help text says the notice shows only while the user is on another tab or app, never includes page
details, and points at the operating system's own notification settings when nothing appears (macOS and Windows can block
an app's notifications without telling the page).

**Delete** (Settings). Clear history deletes this tab's conversation and datasets (disabled while the task is active,
including at the confirm step); Clear everything deletes every session that is not running, in every browser lifetime,
plus prefs (spec §13). Both rows are `.split` rows, and a confirm step there takes the whole row and stands in place of
that row's description, since the question says the same thing.

**Debug.** Shows the tab ID, connection, session, run and generation, engine, model, usage, WebMCP shape, and the environment error. It also offers the redacted diagnostics export: it sends `diagnostics_export`, saves the returned `json` as `sidehands-diagnostics-<timestamp>.json` through `downloadText`, and falls back to pretty-printing whatever came back. The file holds `exportedAt`, `extensionVersion`, `userAgent`, the engine id and version, the environment error, the `session` summary for this tab (`status`, `failure`, model, provider, engine, generation, usage, timestamps, and a journal count per action status), and the diagnostics entries, each with a `kind` such as `run.end` (which carries its `cause`, plus a `reason` except for a worker restart), `attention.notice`, `tool.outcome`, or `grant.revoke`. It carries no key, typed field value, page text, task text, tab title, or URL.

### Helper tabs (spec §3.7)

`HelperTabs` (`Panels.tsx`), under the task grants: "N tabs the agent opened", from `session.helperTabs`. Titles and
hosts are read live with `tabs.get`, since the record keeps only ids. **Show** opens the task's sidebar on that tab
(`openSidebar(tab, ownerTabId)`, first, inside the click) and then activates it (the user's click; the agent never
does), so the user can watch the agent there and stop or steer it. **Close all** removes them one by one.
`useShownOver` counts the task's helper tabs as its own, so neither that sidebar nor Edge's one-per-window sidebar shows
the "belongs to another tab" notice over them.

### Recording (spec §3.8)

`use-recording.ts` is the message box while recording; the Composer in `App.tsx` draws the buttons and the line.

- **Record** is disabled with its reason as label and tooltip. While recording the box is read-only, the steps are laid
  out below what was typed, and the buttons are Cancel and Done. Send, slash commands, paste and drop do nothing.
- **Done** ends the take, puts the cursor in the empty line above the steps and asks for the tidy text. The reply
  replaces the steps with `execCommand('insertText')`, so Cmd/Ctrl+Z brings them back. It waits while the box is out of
  view, shown over another tab, or an input method is composing, and is dropped if the steps were edited or sent.
- The sidebar reports `record_visible`; leaving the conversation view, a session change or a lost recording on
  reconnect ends the take with the steps kept.
- A sent message carries `recorded: true` if the box holds a recording, or a line of it is a step line recorded or
  tidied earlier (cut and paste, undo).
- `Conversation.tsx` draws the first-entry card: Continue, Tell the agent something, Stop task, with the agent's note
  marked as untrusted.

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
- **Model provider** (spec §7.2.1). The model menu is also the provider menu: "‹ Providers" lists Vercel AI Gateway, OpenRouter and OpenCode Go, and picking one shows its models. It decides which provider's key card (setup, unlock) shows while no run is active — in the chat flow the same picker is shown before the key card, so a model of another provider switches that card with it. The provider follows the chosen model (`providerOf`). A session's model fixes it: while the session has a task the menu has no Back and says "This session uses …", and its key card and composer follow that provider. For OpenRouter and OpenCode Go only an offered model is ever selected or sent; a remembered model that is no longer listed falls back to the first offered one once that provider's list has loaded, and stands (labeled with its ID) until then. Their lists are requested from the worker (`list_models`) when the menu looks at that provider, with Loading and Try again states. Only the Gateway offers a custom ID. A pick is remembered at once (`set_model` → `prefs.lastModelId`), so it survives closing the panel without starting a task. Settings list each provider whose key is set, with its own Lock and Forget. A locked key's Forget stays on its Unlock card, so a locked key is never listed twice. The OpenCode Go key card states that Go is meant for coding agents and its traffic is monitored for abuse.
- **A sidebar shown over another tab** (Microsoft Edge keeps one panel per window, so a toolbar click on tab B can first show A's sidebar). `useShownOver` checks, on every visibility change and tab activation, whether this document is a side panel (`tabs.getCurrent()` is undefined), is visible, and is not on its own tab. The active tab is taken from the bound tab's window, or from the panel's own window if that tab is gone. In that case the UI is hidden (kept mounted and `inert`, so a draft or card state survives a brief wrong result) under "This sidebar belongs to another tab" (with "Its tab was closed." for a leftover whose tab is gone) and **Open the sidebar for this tab**, which calls `openSidebar(activeTabId)` (`lib/shared/sidebar.ts`) inside its click gesture. Nothing that acts is rendered, so a task can't start on the wrong tab. A check that finishes after a newer one is discarded, visibility is re-read before applying a result, and a failed check is retried once. Chrome never shows a tab's panel over another tab, and the sidebar opened as an ordinary page (tests) is never a side panel. See [edge-support.md](edge-support.md) E2; J26.

## Security and invariant notes

- **Tab binding.** The tab comes only from `?tabId=`. The UI never reads the active tab, and never activates tabs, focuses windows, or uses the clipboard (spec §3.2).
- **Untrusted text.** Every model or page string is rendered as React text, or as markdown parsed to React elements for assistant and result text, never as HTML (spec §13). `.text` uses `unicode-bidi: plaintext` so RTL text doesn't leak into the surrounding UI; `.md p` and `.md li` carry the same rule, and `.md pre` keeps logical code order. Markdown images are rendered as their alt text, never as an `<img>`: an image URL in model output would otherwise fetch any host, outside the Gateway-only destination rule (spec §13). A link is rendered as a real link (`https`, `mailto` and the other safe schemes only) and opens only when the user clicks it.
- **File and screenshot cards are not a way in.** The only `<img>` the panel renders for content is a card preview, and both come from the extension itself: an attachment preview must match `data:image/(jpeg|png|webp|gif);base64,` within `attachmentThumbChars` (the worker drops anything else without refusing the message), and a screenshot card is re-encoded as a JPEG by the worker's own canvas before it is stored, so its `src` is never page- or model-controlled. Preview bytes never reach a model, and markdown images are still alt text.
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
| Screenshot cards ride in every snapshot | Each kept screenshot adds up to `LIMITS.activityShotChars` (200k) to the snapshot the panel receives; a run with many screenshots makes larger pushes. The worker stores a 900 px JPEG preview, not the capture, so the cost is card-sized. | Strip `shot` from all but the newest few entries in `buildState`, or store previews in their own object store and reference them. |
| UI tests are server-rendered markup only | Click flows (confirm step, retry, composer restore) are covered by review, not tests | Add jsdom plus Testing Library, or Playwright sidebar tests (`openSidebarPage`). |

## Needs verification on real Chrome

- Marker and bidi rendering: a Trojan-Source sample in an approval card shows logical order with `⟨U+202E⟩`, and nothing is hidden at a 360 px panel width.
- Markdown in a 360 px panel: a wide GFM table scrolls sideways without clipped cells, and a long fenced block wraps instead of hiding a horizontal scroll box.
- `<a download>` from the side panel saves the file without a downloads permission and without focusing another tab.
- Keyboard order and focus: header, then the attention card, then the composer. Also check that `autoFocus` on Cancel in confirm steps doesn't steal focus from the page.
- Screen readers announce only status changes and attention arrival, never streamed text.
- Tab switch and return: Phase 0 showed the Port stays alive. The view keeps its local state, such as drafts and open previews.
- Explicit close: `sidePanel.close` from Stop and close, and the native close button. The worker classifies both.
- Contrast of the warning, chip, and pill colours.

## Tests

```sh
pnpm exec vitest run tests/unit/commands.test.ts tests/unit/panel-client.test.ts tests/unit/sidepanel-ui.test.ts tests/unit/sidepanel-files.test.ts tests/unit/markdown.test.ts
```

- `tests/unit/commands.test.ts` covers `parseSlash` and `filterCommands`, which turn a typed command into an existing panel command or a message for the user: non-slash text is not a command, a bare `/` and `/help` open the menu, `/new` carries this tab's ID, `/stop` is fenced with the rendered session and generation and refuses to run when nothing is active or the task is already stopping, `/resume` works for stopped, failed and interrupted but never for a running task or a pending approval, an unknown name points at `/help`, the name is case-insensitive, nothing is a command in Resume mode, and the menu filters by prefix and closes once the word is finished.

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
  - The attention card renders after the activity log; earlier tasks live in the menu under the task's name, and Settings holds no session list.
  - A message's attached files render as cards: an image's preview is an `<img>`, a text file shows its kind, and a
    screenshot tool entry renders as its picture rather than a row.
  - The Settings section contains the "Notify me when a task needs me" checkbox, unchecked while the fake browser has no permission, so a broken render is caught without a permission prompt.
  - An empty model choice shows the custom-ID field, and the trigger says "Choose a model".
  - The menu offers every provider in order, with the one in use marked; a session with a task has no "‹ Providers".
- `tests/unit/sidepanel-files.test.ts` covers what the sidebar makes of picked files, with real `File` objects: a markdown file becomes a text attachment with its text, an extension-only match still reads as text (empty type, `application/json`), a PNG becomes an image with canonical base64 and no `data:` prefix, `image/jpg` is stored as `image/jpeg`, the bytes decide the image type (PNG saved as `.jpg`, GIF, WebP, and a RIFF file that is not WebP), a non-image named `.png` and an empty or BOM-only file are refused, a PDF and an unsupported extension are refused with a message each, a file that cannot be read is a message rather than a thrown error, an image is refused for a text-only model while a text file is still accepted, the per-image and per-file text limits refuse cleanly, the count limit stops at `LIMITS.attachmentFilesMax` with one message, and already-attached files count toward the count, the text total and the images total.
- `tests/unit/markdown.test.ts` checks markdown at the UI boundary: emphasis, inline code, a fenced block and a GFM table become elements, raw HTML stays text, an image URL is never fetched, `javascript:` and `data:` link targets are dropped while autolinks stay links, links open in a new tab, hidden characters are still marked, user text stays literal while agent text is rendered, and the result's evidence stays literal inside a collapsed `Evidence` section.
