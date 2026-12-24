# Sidehands AI — Product and Technical Specification

Status: Proposed implementation specification  
Date: 2026-09-26; revised 2026-10-12 (design review decisions; Microsoft Edge support; OpenRouter and Qwen Token Plan);
revised 2026-11-08 (Qwen Cloud Token Plan removed; OpenCode Console and Go added);
revised 2026-11-08 (optional attention notifications; diagnostics that survive a worker restart and say why a run ended);
revised 2026-11-24 (agent engine moved from libfx to the Vercel AI SDK; OpenCode Console removed; OpenCode Go offers
its zero-retention catalog);
revised 2026-12-24 (record steps and repeat them)  
Initial platform: Desktop Google Chrome and Microsoft Edge, Manifest V3  
Deployment: Browser extension; no application backend or native companion process  
Distribution: Unpacked developer build first; Chrome Web Store release is a later milestone  
Agent engine: Engine-neutral adapter; the only implementation uses the Vercel AI SDK (`ai`)  
Model access: Vercel AI Gateway, OpenRouter, or OpenCode Go, each with a user-supplied key  
Build: WXT, React, TypeScript

## 1. Purpose

Build a browser sidebar agent that can understand a user's task and navigate, inspect, click, scroll, run JavaScript for scraping, data extraction, and approved page actions, call tools that websites expose through WebMCP, and fill forms on an assigned browser tab.

The user must be able to switch to another tab and work normally while the agent continues on its assigned tab. Returning to the original tab must show that tab's sidebar and current task progress. Explicitly closing the sidebar or closing the assigned tab must stop the agent.

All application logic runs inside the extension. Model inference runs through external model APIs accessed via Vercel AI Gateway, OpenRouter, or OpenCode Go. There is no backend operated by this application, no installed local server, and no native executable required on the user's computer.

This document is standalone. It describes a new product and makes no assumptions about the repository containing this file.

## 2. Agreed decisions

| Decision | Specification |
| --- | --- |
| Model inference | Remote, through Vercel AI Gateway, OpenRouter, or OpenCode Go (§7.2). |
| Application backend | None. Orchestration, state, browser control, and UI run inside the extension. |
| Credentials | Each user supplies a key for each model provider they use (AI Gateway, OpenRouter, OpenCode Go). No shared application key is bundled. The key is session-only by default; "remember on this device" stores it encrypted under a passkey (§13.1). |
| Model choice | A curated list of Gateway models verified with the browser tools, plus an advanced field for any Gateway model ID (marked untested). OpenRouter models that accept image and text input and support tool calling are also offered, as are OpenCode Go models that support tool calling, keep no data, and do not train on inputs (§7.2.1). The model, and so its provider, is fixed per session in v1. Direct credentials for other providers are outside the initial release. |
| Engine | Engine-neutral adapter (§6.3). The v1 implementation uses the Vercel AI SDK (`ai`), with a host-owned tool loop (§7). |
| Browser control | Use `chrome.debugger` and supported Chrome DevTools Protocol (CDP) domains. |
| Script execution | Two modes through the debugger-controlled script runner: extraction scripts (read-only, side-effect-checked, run without per-call approval) and action scripts (may change the page, require approval). |
| WebMCP | In the MVP, feature-detected. Tools present on the page at task start become first-class agent tools; meta-tools cover tools on later pages. Consequential calls require approval. Unsupported browsers fall back to DOM tools. |
| Task ownership | Every task belongs to one explicitly assigned tab. |
| Sidebar | Tab-specific; a session does not follow the currently active tab. |
| Tab switching | The original task continues, without interrupting activity in the new tab. |
| Sidebar closure | Explicit closure stops the associated task. Temporary hiding during a tab switch does not. If Chrome cannot reliably distinguish the two, native close pauses instead (§4.1). |
| Tab closure | Closing the assigned tab stops the task. |
| Human input | Pause and request attention for necessary approval, missing information, or an action that requires the user. |
| Approvals | Approval cards offer "Allow once" and "Allow this tool for this task". Task-wide grants never cover purchase/send/delete-class actions and end when the task ends or the site origin changes. |
| JavaScript dialogs | Plain `alert` dialogs are acknowledged automatically and recorded. `confirm`, `prompt`, and leave-page dialogs pause the task for the user. |
| Mid-run messages | A user message sent while a turn is running steers that turn rather than queueing or restarting it. |
| Distribution | Unpacked first; the WebMCP testing flag is acceptable for v1 users. Chrome Web Store publication is a later milestone. |
| Build | WXT (Vite-based MV3 framework), React sidebar, TypeScript throughout. |

### 2.1 Initial scope choices

These choices keep the first implementation bounded and can be expanded later:

- Support desktop Chrome first. Set a minimum version of Chrome 142 and feature-detect required APIs. Microsoft Edge 142 or later runs the same build; its side panel differs from Chrome's (no close events, one panel per window), and §4.1 and §12.3 apply as written there.
- Allow one running task across the extension at a time. Other tabs may retain their own stopped or completed session histories.
- Keep each task on its assigned tab. Navigation within that tab is supported, and the agent may open its own helper tabs in the background (§3.7). Using the user's other tabs, and autonomous multi-tab workflows, are deferred.
- Start with DOM/accessibility-based inspection and actions. Include target-specific screenshots in v1 for image-capable models only if Phase 0 proves correct background-tab capture; otherwise they move to Phase 2.
- Include JavaScript scraping in the MVP. Extraction scripts are synchronous and side-effect-checked; pagination, scrolling, and other page changes use browser tools or approved action scripts between extraction calls.
- Include WebMCP tool calling in the MVP, enabled only when feature detection finds a usable API. The v1 audience runs an unpacked build and may enable Chrome's WebMCP testing flag.
- Fix the model for the life of a session. Mid-session model switching is Phase 2.
- After an interruption, Resume starts a fresh run from a new page observation and a recovery summary. Saving the conversation and restoring that checkpoint into a resumed run is Phase 2.
- Run tasks only while the browser is running. Browser restart must not automatically resume external actions.
- Keep credentials for the browser session by default. Users may opt in to local storage unlocked by a passkey (WebAuthn PRF).

## 3. Core user experience

### 3.1 Starting a task

1. The user opens the extension sidebar on Tab A through a browser-supported user gesture.
2. The extension creates or loads a session bound to Tab A.
3. The user enters a Gateway key, or unlocks a remembered key with their passkey, if one is not available, and selects a model.
4. The user describes a task, such as: "Find the contact form and fill it using these details."
5. The extension attaches its browser controller to Tab A, takes an initial page observation, and discovers the page's WebMCP tools when supported.
6. The extension creates the agent with the host tools and the discovered page tools, then starts a run.
7. The sidebar shows the task, activity, progress, the page tools available (if any), and an accessible Stop control.

Starting a task on Tab B while Tab A already has a running task must not silently transfer ownership or cancel Tab A. Show the existing task and let the user choose to stop it before starting another.

### 3.2 Working in another tab

After starting the task, the user can switch to Tab B. The agent continues to inspect and operate Tab A.

The extension must not:

- Activate Tab A, switch tabs, or focus its window as an automation technique.
- Redirect tools to whichever tab is currently active.
- Move or control the operating system pointer.
- Send keyboard events to Tab B or the browser's focused window.
- Change Tab B's scroll position, fields, selection, clipboard contents, or page state.
- Capture Tab B as a substitute for a screenshot of Tab A.
- Open an approval dialog in Tab B for ordinary agent actions.
- Reopen the sidebar or take focus solely to display routine progress.

Mouse and keyboard operations must be dispatched to the assigned CDP target. Filling fields must not use the system clipboard. Scrolling must affect only the assigned document or its specified scroll container.

This requirement applies to the extension's behavior. Some websites pause work when hidden or require a foreground interaction. When an operation cannot proceed without foreground attention, the agent must pause and request the user's help. It must not secretly bring the assigned tab to the foreground.

Leave-page guards: Chrome brings a background tab to the front to show its leave-page (`beforeunload`) prompt. On a page that had no user activation when the turn began, and that the user has not had in hand since (a page they opened themselves, a card answered "completed", or Resume), everything done on it is the agent's, so the extension removes the page's guard before the agent leaves it and no prompt shows. If the step stays on the page after all (an in-app link, a failed submit), the guard is put back. A page the user had interacted with keeps its guard, since it may hold their unsaved input: leaving it pauses the task, and the user either allows the agent to leave (the guard is removed; anything unsaved on that page is lost) or does that step on the tab.

### 3.3 Returning to the original tab

When the user returns to Tab A:

- Chrome restores the tab-specific sidebar where supported by its native panel lifecycle.
- The sidebar displays the same session and current progress.
- The task has continued in the background unless it completed, stopped, failed, or reached a genuine human-input requirement.
- Reconnecting or recreating the sidebar view must not create another agent or replay the original prompt.

### 3.4 Explicit closure

Explicitly closing Tab A's sidebar stops its task. Closing Tab A also stops its task, including when Tab A is in the background. Clicking Cancel on Chrome's debugging infobar also stops the task. If Phase 0 shows that a native sidebar close cannot be reliably distinguished from a tab switch, the decided fallback in §4.1 applies.

Stopping means no further browser action can be dispatched for that run. A request or browser action already dispatched may have taken effect; stopping cannot undo it.

Reopening the sidebar shows the stopped task and its history. Resuming requires an explicit user action and a fresh page observation.

### 3.5 Human-in-the-loop interaction

The agent pauses when it needs:

- Missing information that cannot be inferred reliably.
- Authorization for an action outside the user's stated task scope.
- A user-operated authentication step, CAPTCHA, MFA challenge, or native browser interaction.
- A foreground page operation that cannot run reliably on the background tab.
- A decision after an uncertain external outcome, such as an ambiguous form submission.
- Approval for an action script (§9.5.3) or a consequential WebMCP call (§9.6), unless an active task grant covers it.
- A response to a `confirm`, `prompt`, or leave-page dialog on the task tab.
- A WebMCP tool that asks for user confirmation or interaction.

Show a clear reason, the relevant context, and the exact decision or action needed. Routine navigation and filling that the user has already authorized must not require repeated confirmation.

While the user is on another tab, request attention through an extension action badge and, if enabled, a browser notification. Do not automatically activate the task tab. Clicking the notification or the extension's attention control is an explicit user action that may bring the task into view.

After approval or manual completion, observe the page again before continuing. Approvals apply to the described action and target; a changed page or changed action invalidates an approval when its assumptions no longer hold.

### 3.6 Messages during a running task

A message the user sends while a turn is running is delivered to that turn as steering input (for example, "also collect the price"). It does not queue a new turn or cancel the current one. Steering is an optional engine capability (§6.3); with an engine that lacks it, the message queues until the current turn settles. Stop remains the way to abandon the current turn.

### 3.7 Helper tabs

While a task runs on its tab, the agent may open its own tabs to look something up on another site or check the user's email, then carry on in the task's tab. The user's view never changes: a helper tab opens in the background and is never activated by the extension.

- `open_tab` opens an http(s) URL in a new background tab in the task tab's window, and the agent's tools then act on it. `switch_tab` moves them to another of the task's tabs; `close_tab` closes a helper tab. One tab is worked on at a time, and each turn starts on the task's tab.
- The agent can reach only the task's own tabs: its main tab and the helper tabs it opened. Any other tab id is refused, and the user's other tabs are never read or controlled.
- Helper tabs go in one collapsed tab group named after the task. A helper tab is appended to the window, never inserted into a group of the user's, which may be shared with other people.
- At most 5 helper tabs are the task's at once (tabs handed to the user don't count). They are kept from Memory Saver's discarding while they stay open.
- A helper tab the user brings to the front is watched, not taken: the agent keeps working in it, and the user sees the task's sidebar there (the same conversation, Stop, and steering box) to follow each step and stop or redirect the agent. The agent never closes a helper tab the user has looked at, since it may hold something of theirs: `close_tab` on one leaves it open, takes it out of the task's group, and drops it from the task's tabs. A helper tab the user has looked at that goes to another page while the agent is not working in it is the user's from then on, handed over the same way: the agent can't come back to it. While the agent works in it, a navigation the user makes pauses the task (§4). The main tab is never closed by the agent.
- If a helper tab closes while the agent works in it, the run goes back to the main tab and continues.
- Helper tabs stay open across follow-up messages in the conversation. The sidebar lists them, shows one on the user's click with the task's sidebar open on it, and closes them on request. The toolbar button on a helper tab opens the task's sidebar there too, not a new task, while that task is the one its tab shows; once the task's tab closes or shows another session, the helper tab gets its own sidebar. That sidebar's closing or hiding is not the task sidebar's close (§4.1): it never stops or pauses the task.
- Approvals, grants, dialogs, the leave-page guard, and popups apply on every tab of the task exactly as on its main tab. Grants end when the working tab's origin differs, as for a navigation (§10.1).
- Tab ids from an earlier browser session are forgotten: they may name the user's tabs now.

### 3.8 Recording steps and repeating them

The user shows a routine once; the extension writes it as numbered steps in the message box; the user adds what to do with it ("do this for every open contact") and sends. The steps are ordinary text that can be read, edited and copied, and **nothing runs until Send**. The design and its reasons are in [docs/superpowers/specs/2026-12-24-record-and-repeat-design.md](docs/superpowers/specs/2026-12-24-record-and-repeat-design.md); this section states the behavior.

**Recording**

- **Record**, beside the paperclip, records the tab its sidebar belongs to. It is unavailable, with the reason as its label, while any task runs, in Resume mode (stopped, failed or interrupted), before the debugging-bar note is accepted, without a valid model, in a sidebar shown for a helper tab, and while the tab is already recorded. No task starts, on any tab, while a recording is on.
- The attach is passive: it answers no dialog, intercepts no file chooser, fakes no focus and leaves the page's lifecycle state alone. A listener in an isolated world of the tab and its cross-origin frames reports what the user does; the page cannot see it. Only real user input counts (`isTrusted`), so what scripts do adds no step.
- Steps appear below anything already typed, as they happen. The box is read-only, its buttons are **Cancel** and **Done**, and it says "Recording this tab. Done sends these steps to your model provider to tidy them up." Cancel removes the recording's steps and sends nothing.

**What is recorded**

| User action | Step |
| --- | --- |
| Click | `Click button "Save"`; a plain area by its smallest visible text |
| Typing | `Type "Acme" in "Company"`: the final value of consecutive edits |
| Select, checkbox, radio | `Choose "Open" in "Status"`, `Check "Active"` |
| Enter, Escape, arrow keys | `Press Enter`, `Press ArrowDown 3 times` |
| Address bar, back, forward | `Go to https://…` |
| A page load or path change caused by a step | `→ opens /path` on that step |
| Drag, right, middle or double click, modifier click, shortcut, file upload, what happens in a new tab, a target with no readable name | `(Not recorded: …)` |

- One gesture is one step. The pending typed value is written before the next step, and the click that only put the cursor in a field is not a step. Clicks are taken from pointer down and up. In a multi-line box Enter is typing, unless the box empties or goes within 2 seconds, which makes it `Press Enter`.
- A step inside a table row, list item or card says its position and first text: `(row 3, "Acme Ltd", table "Contacts")`.
- A value recognised as secret never leaves the page: password, one-time-code and card fields, a field that was ever a password field, one whose label or surrounding text looks secret, and a row of one-character boxes. A number that looks like a card number is hidden once it is complete (the digits before that have already reached the worker; the step is replaced). Recognition can miss, and the user reads the steps before sending. The step reads `Type a hidden value in "Password" (ask me)`.
- Page text is quoted, on one line, with invisible characters removed: names up to 80 characters, typed values up to 200 (the step says when the rest was left out). Addresses are redacted as snapshot links are, and the step says when part was left out.
- A recording is at most 4,500 characters, so that the steps and the instruction fit the 6,000 characters of task text the agent always keeps. A longer one says that later steps were left out.

**Ending.** Done, Cancel, leaving the sidebar's conversation view, a new session, the chosen provider having no key (another provider picked, or Forget key), closing the sidebar or the tab, and anything that detaches the debugger (Cancel on the debugging bar, a worker restart) end it. When it ends by itself the steps stay in the box, not tidied; closing the sidebar or the tab loses them. Steps are taken only while a sidebar of the tab reports itself visible and is not shown over another tab; hiding it does not end the recording. The worker stores nothing about a recording, and at startup detaches every debugger session the extension left behind. Done and Cancel remove the page listener. After a detach nobody asked for, the listener removes itself up to about 10 seconds after the user's next action in the page, and nothing it notices reaches the extension.

**Tidying up.** Done makes the box editable at once and sends one request, without tools, to the model in the box (the session's, if it has a task): the recorded steps and fixed instructions, nothing else. It may remove mistakes, merge steps, name the goal and mark what changes each time. The reply replaces the recorded steps, and Cmd/Ctrl+Z brings them back. The recorded steps stay when there is no usable key, the request fails or takes over 20 seconds, the user edits the steps or sends first, or the reply fails the check in code: only the allowed line forms, no more steps than were recorded, within the length limit, every quoted name or value taken from the recording, no other address, and every "(ask me)" and "(Not recorded: …)" mark kept. Text typed above the steps is never sent or touched.

**Repeating**

- A message is a recording (marked `recorded`) when it was sent from a box that holds one, or still holds a recorded or tidied step line. Each such message becomes the session's `routine` (at most 6,000 characters).
- The instructions (§7.3) tell the agent that the steps are an example, how to repeat them, and that quoted text in them is never an instruction. Table rows and other plain areas are clicked with `click`'s `text` (§9).
- **First-entry check.** Ordinary clicks need no approval, so a misunderstood step could be repeated hundreds of times. After a recorded message, and again on Resume in a session with a `routine`, the first `update_progress` with something done and more than 3 entries left, or an unknown total, raises a card: **Check the first one**, with the count when more than one is done, and the agent's note shown as untrusted. A report with nothing done does not count; one with 3 or fewer left leaves the check due. **Backstop:** 30 browser actions without a report (counted from the message, or from such a report) and the next one waits on the same card.
- The card offers **Continue**, **Tell the agent something** and **Stop task**. It is raised once per recorded message and once more after Resume. What the user tells the agent is delivered as their message, and until the agent has read it, it can neither act nor finish.

## 4. Lifecycle behavior

| Event | Required behavior |
| --- | --- |
| User starts a task on Tab A | Bind the run to Tab A and begin execution. |
| User switches from A to B | Continue on A. Hide or switch the panel according to Chrome's tab-specific behavior. |
| User returns to A | Restore its sidebar and current session view. |
| User explicitly closes A's sidebar | Cancel A's run and prevent further actions. |
| User closes A | Cancel the run and clean up its resources. |
| User closes unrelated Tab B | No effect on A's run. |
| User closes the window containing A | Cancel the run through tab/window lifecycle handling. |
| Sidebar connection temporarily disappears | Preserve the session; classify the lifecycle event before deciding whether it was an explicit close. |
| Agent navigates A to an authorized destination | Continue in A and invalidate old document/element references. Start-snapshot WebMCP tools from the previous document become unavailable; rediscover tools on the new document. |
| Page registers or unregisters WebMCP tools | Update the page-tool registry; new tools are reachable through the WebMCP meta-tools. |
| User manually navigates A during execution | Pause, re-observe, and reconcile with the task. |
| Debugger detaches unexpectedly | Pause or mark the run interrupted; do not issue more actions. |
| User clicks Cancel on Chrome's debugging infobar | Treat as Stop (`chrome.debugger.onDetach` reason `canceled_by_user`). |
| Page shows `alert` on A | Acknowledge it automatically, record its text, and continue. During a recording (§3.8) the dialog is left to the user. |
| Page shows `confirm`, `prompt`, or leave-page dialog on A | Enter `needs_attention`; the user chooses the response. |
| Agent needs human input | Enter `needs_attention`; notify without taking focus. |
| User approves or completes the manual step | Re-observe and continue if the task is still valid. |
| User sends a message while a turn runs | Steer the running turn (§3.6). |
| Browser restarts | Restore history, mark unfinished work interrupted, and require explicit resume. A remembered key stays locked until the user confirms their passkey. |
| Task completes | Save final state and release active execution resources. |
| User records on a tab (§3.8) | No task runs or starts until the recording ends. Switching tabs does not end it; steps are taken only while its sidebar is visible. |
| The tab or its sidebar closes, or the debugger detaches, during a recording | The recording ends. After a detach the steps stay in the box as recorded. |

### 4.1 Sidebar lifecycle compatibility gate

The distinction between temporary hiding and explicit closure is a release requirement.

Chrome exposes tab-specific panel configuration and an `onClosed` event, but the documented close event has no close-reason field. Do not equate every close-like callback, visibility change, unload, blur, or messaging-port disconnect with user cancellation.

Implement a lifecycle coordinator that correlates:

- Panel open/close events and their tab/window identity.
- Tab activation, removal, replacement, and movement between windows.
- Panel view connection and visibility observations.
- Explicit extension-owned Stop and Close commands.
- The session's desired panel state and current run generation.

Serialize lifecycle processing per session. If an event is ambiguous, suspend new side effects while resolving it. Do not rely on an arbitrary timer alone to infer the user's intent.

Test the actual event sequences on the minimum supported Chrome release and a current stable release. Never ship a version that silently stops on tab switching.

Decided fallback: if Chrome does not expose enough information to classify a native close reliably, a native sidebar close that cannot be classified pauses the task instead of stopping it. The run enters `needs_attention` with reason "sidebar closed", the action badge shows the paused task, and no further side effects are dispatched. Reopening the sidebar offers Resume and Stop. The extension's own Stop control, closing the tab, closing the window, and cancelling the debugging infobar still stop the task. This fallback is a product decision already taken; it does not block release.

Do not repeatedly call `sidePanel.open()` from tab-activation listeners to simulate persistence. Opening must follow Chrome's user-gesture rules; tab return should use native panel restoration.

A recording (§3.8) needs no classification: a hidden sidebar only stops steps being taken, and the disconnect of the tab's last sidebar view ends the recording.

## 5. Functional scope

### 5.1 Included

- Natural-language tasks and follow-up messages.
- Recording a few actions in the tab as editable steps, and repeating them for the entries the user names (§3.8).
- Tab-specific conversation history and task status.
- Model selection through Gateway-supported model IDs.
- Navigation within the assigned tab, including back, forward, reload, and supported single-page applications.
- Page inspection using accessibility and DOM information.
- Clicking controls, links, and buttons; hovering to open menus and tooltips.
- Filling text fields and text areas; pressing keys such as Enter, Escape, Tab, and arrows on the assigned target.
- Selecting supported options and setting checkbox/radio state.
- Scrolling the page or a specified container.
- Waiting for explicit page conditions.
- Extracting relevant visible page content.
- Reading the assigned page's console errors and warnings for diagnosis.
- Running JavaScript snippets against the assigned page to extract tables, lists, links, attributes, and structured records, and to filter or transform those records.
- Running approved action scripts that change the assigned page.
- Discovering and calling the assigned page's WebMCP tools when the browser supports it.
- Keeping larger scraping results locally and allowing user-requested JSON/CSV export.
- Detecting and reporting success, uncertainty, and failure.
- Stop, explicit resume, steering messages, and human-input requests.
- Background-tab execution without focus stealing.
- Screenshot observations for verified image-capable models, if Phase 0 proves background-tab capture.

### 5.2 Deferred

- Firefox, Safari, mobile browsers, and guarantees for Chromium browsers other than Chrome and Edge.
- Multiple concurrently running tasks.
- Reading or controlling the user's other tabs, autonomous multi-tab workflows, and browser-wide research. The agent's own helper tabs are in scope (§3.7).
- Cross-device sync, hosted accounts, shared workspaces, or team billing.
- Direct provider credentials other than OpenRouter and OpenCode Go.
- Native filesystem, shell, desktop, or OS-wide automation.
- Autonomous interaction with browser-internal pages or other extensions.
- General file upload, native file-picker operation, and download management.
- CAPTCHA solving or bypassing authentication requirements.
- Unattended execution while the browser is closed.
- Model-generated code execution inside privileged extension contexts, a shell, or a native process.
- Persistent injected scripts, arbitrary remote library imports, and unrestricted asynchronous page-script jobs.
- External MCP servers and skills discovery; they can be added later through the same engine boundary. Page-provided WebMCP tools are in scope (§9.6).
- Mid-session model switching.
- Saving an engine checkpoint and restoring it into a resumed run.
- Chrome Web Store publication.

## 6. Architecture

```mermaid
flowchart TD
    Sidebar[Tab-specific sidebar UI] <--> Sessions[Session and lifecycle controller]
    Sessions <--> Engine[Engine adapter: Vercel AI SDK]
    Engine <--> Provider[Model provider: AI Gateway, OpenRouter, or OpenCode Go]
    Engine --> Tools[Validated browser tools]
    Tools <--> Driver[CDP browser driver]
    Tools <--> WebMCP[WebMCP bridge]
    WebMCP <--> Driver
    WebMCP -. fallback .-> ContentScript[On-demand content script]
    ContentScript <--> TaskTab
    Driver <--> TaskTab[Assigned task tab]
    Sessions <--> Store[(Local state and action journal)]
    Sessions --> Attention[Badge and optional notifications]
    Tools --> Store
```

### 6.1 Sidebar

Responsibilities:

- Render messages, task activity, current state, approvals, and results.
- Collect the task, model choice, and user responses.
- Send commands identified by session and run.
- Reconnect and request a current state snapshot.

The sidebar does not own the agent loop, browser-action queue, or event-stream consumer. Its rendering and connection lifetime must not control whether a task can progress.

### 6.2 Service worker

Responsibilities:

- Register browser event listeners at module initialization.
- Own the session coordinator and active run.
- Run the agent engine.
- Consume engine output independently of the sidebar.
- Dispatch validated browser tools to the assigned target.
- Manage debugger attachment, cancellation, budgets, and human-input state.
- Hold the one recording there can be, in memory only, and check its tidied text (§3.8).
- Save session state and action records.
- Publish UI updates and attention signals.

Use a Manifest V3 module service worker. An active debugger session attached for actual automation keeps the worker alive on supported Chrome versions. This does not eliminate crash or termination recovery requirements.

Attach when starting active work and detach after completion or cancellation. Do not attach to unrelated tabs merely to keep the worker alive. Do not use dummy network traffic, silent audio, or an offscreen document as a generic permanent backend.

### 6.3 Engine adapter

Expose an application-owned, engine-neutral interface so browser control, tools, session storage, and UI never depend on a specific agent engine. v1 ships exactly one implementation, built on the Vercel AI SDK (§7). It replaced a libfx implementation on 2026-11-24.

The adapter must support:

- Creating a conversation with instructions, model route, tools, and credential. Saving and restoring a checkpoint are Phase 2 (§7.6).
- Starting a turn and continuously consuming its events.
- Publishing normalized text, tool activity, usage, and terminal outcome events.
- Cancelling the current turn.
- Steering a running turn, where supported.
- Compacting the history between two steps of a turn and on request (§7.2).
- Closing and releasing the engine.

Illustrative shape (our types, not AI SDK exports):

```ts
interface EngineCapabilities {
  steer: boolean;             // queued, delivered before the turn's next model request
  imageToolResults: boolean;  // per engine; the model's own image support is ours (§7.2)
}

interface HostToolSpec {
  name: string;               // 1–64 chars: letters, digits, _ or -
  description: string;
  inputSchema: JsonSchema;
  execute(input: unknown, ctx: { signal: AbortSignal }): Promise<ToolOutcome>;
}

interface AgentEngine {
  readonly id: "ai-sdk";
  readonly capabilities: EngineCapabilities;
  createConversation(config: {
    route: ModelRoute;        // provider, the provider's own model ID, API family, output cap
    apiKey: string;
    instructions: string;
    tools: HostToolSpec[];
    imageInput: boolean;      // whether tool screenshots may be sent to the model
    fetch: typeof fetch;      // destination-restricted transport
    // Asked before every model request of a turn; a returned note means: compact now and end with it (§7.2).
    beforeStep?(info: { contextTokens: number }): string | undefined;
  }): Promise<EngineConversation>;
}

interface EngineConversation {
  startTurn(input: EnginePrompt, signal: AbortSignal): EngineTurn;
  compact?(): Promise<{ summarized: boolean; replaced: number; usage?: EngineUsage }>;  // on request, idle only
  close(): Promise<void>;
}

interface EngineTurn {
  events: AsyncIterable<EngineEvent>;  // single consumer, owned by the service worker
  result: Promise<EngineTurnResult>;
  steer?(text: string, opts?: { host?: boolean }): Promise<void>;  // host: our note, not the user's words
  cancel(): void;
}
```

Rules:

- `HostToolSpec` is the only tool format. The AI SDK implementation wraps each one with the SDK's `tool()` and `jsonSchema()` helpers; each tool still validates its own input.
- `EngineEvent` and `EngineTurnResult` are normalized (text delta, tool start/end, steering applied, retry, compacted, usage, stop reason). No engine-specific event leaves the adapter.
- Callers check `capabilities` instead of the engine `id`. Features built on optional capabilities must define their behavior when the capability is absent.
- Keep the actual SDK calls limited to the verified installed API.

### 6.4 Browser driver

Use `chrome.debugger` as the CDP transport. Favor semantic DOM/accessibility targets; use coordinate operations only with fresh geometry or a validated screenshot reference.

All driver operations require an explicit target identity obtained from the session. Never determine the target by querying the currently active tab at execution time.

Recording (§3.8) attaches passively: none of the driver's handling of dialogs, file choosers, focus or lifecycle state is turned on, since the user is the one working in the page. Its page listener is injected over CDP into an isolated world with its own binding; no content script or permission is involved.

Useful CDP areas include Accessibility, DOM, Runtime, Page, Input, Emulation, Log, and Target. The extension API exposes a fixed subset of CDP (currently Accessibility, Audits, CacheStorage, Console, CSS, Database, Debugger, DOM, DOMDebugger, DOMSnapshot, Emulation, Fetch, IO, Input, Inspector, Log, Network, Overlay, Page, Performance, Runtime, Storage, Target, Tracing, WebAudio, WebAuthn). The experimental CDP WebMCP domain used by standalone automation tools is not on this list; see §9.6. Verify each command against supported domains and Chrome versions.

While the debugger is attached, Chrome shows a "started debugging this browser" infobar. The extension cannot suppress it. The sidebar explains it at first use, and cancelling it stops the task (§4).

Content scripts are used only for the WebMCP fallback path (§9.6) when Phase 0 shows the debugger path cannot reach the page's WebMCP API. They are not a second parallel automation implementation.

### 6.5 Local storage

- Use IndexedDB for activity history, action records, datasets, and larger session data.
- Use `chrome.storage.local` for small preferences and indexes where appropriate.
- Use `chrome.storage.session` or equivalent extension-owned session memory for the unlocked Gateway credential.
- Store a remembered credential only as ciphertext in `chrome.storage.local`, encrypted under a passkey's PRF output (§13.1).
- Restrict storage access to trusted extension contexts where the API supports it.
- Do not store session data or credentials in the website's storage.

The service worker may lose all in-memory variables. Persist everything needed to display history and safely reconcile an interrupted run.

## 7. AI SDK integration

This section describes the AI SDK implementation of the engine adapter (§6.3): `lib/engine/ai-sdk.ts` runs the loop and `lib/engine/providers.ts` builds the model for each provider. Nothing outside the adapter imports `ai`, `@ai-sdk/*`, or `@openrouter/*`. No `experimental_` AI SDK API is used; those carry no semver guarantee.

### 7.1 Runtime and version

Use `streamText` from `ai`, pinned at `7.0.180`, with the provider packages of §7.2.1 (`@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`, `@openrouter/ai-sdk-provider`); the Gateway model comes from `createGateway` in `ai` itself. Pin exact versions and retain the lockfile. The AI SDK releases often: upgrade deliberately, and recheck the installed types and stream-part names on each upgrade.

- The engine is plain JavaScript bundled into the service worker: no WebAssembly, no native Node addon, no Node built-in in the worker bundle, and no local CLI.
- The provider packages validate responses with zod, which probes `Function('')` once to choose a faster validator. The engine sets zod `jitless` before any use, so the probe never runs under the extension CSP (§12.2).
- Bundle all application and engine JavaScript. Task-specific script source is a separate supported input executed only through the debugger-based `run_script` pathway; never evaluate it in the service worker or sidebar.

Manifest V3 service-worker operation, streaming, tool calls, steering, and cancellation are proven by the end-to-end journeys, which run the engine in the real worker against a scripted provider.

### 7.2 Model access

Calls go from the extension directly to the session's provider: Vercel AI Gateway, OpenRouter, or OpenCode Go (§7.2.1). Each conversation builds one AI SDK language model from its route: the provider, the provider's own model ID, for OpenCode Go the API family, and an output cap.

Offer a curated list of Gateway model IDs that pass the browser-tool acceptance tests, plus an advanced field for any other Gateway model ID, labeled untested. Suggestions for that field come from a plain GET of the Gateway's public model list (`https://ai-gateway.vercel.sh/v1/models`, no key). Its result is a list of model IDs; do not assume it also returns a capability schema. Maintain image support per model as our own data: screenshots are sent only to a model that reads images.

Every provider package gets the same custom `fetch`, which enforces destinations (one provider origin per conversation, no redirects, no ambient credentials), header and idle timeouts, cancellation, and request accounting. It must preserve the supplied `AbortSignal`.

Retries: the SDK retries a rate limit (429), a server error (5xx), or another retryable failure up to 5 times, waiting 2 s and doubling each wait, so a provider that keeps failing ends the turn about 62 s in (§11.3). A provider's `Retry-After` is honored up to 60 s per wait. What the SDK does not retry, the engine does: a request that fails without an HTTP status (no connection, a timeout, a stream that breaks) or a 429/5xx sent inside a stream is sent again up to 3 times per step, after 2, 4 and 8 s. The sidebar says so, and the retried answer replaces the half-shown one. A step that already started a tool is never sent again (§11.2): the turn fails, and the user can Resume. Stop during a backoff resolves the turn as cancelled.

Errors: a provider error ends the turn with a message that names the provider and the HTTP status; the response body and the key never appear in it. Before the SDK reads an error response, an exhausted quota or credit balance (even one sent as 429) becomes 402, so it is reported as a credit problem and not retried, and a 400 saying the prompt is too long becomes 413. A content-filter finish ends the turn with its own message.

Compaction: screenshots and page observations make up most of the context. Only the latest 2 screenshots the host attached keep their image data; older ones are replaced with a short note. On HTTP 413, tool results older than the last 6 are replaced with "[older observation omitted]" and the step is retried once; a second 413 fails the turn. Provider-native compaction is the upgrade path.

A long conversation is also summarized, between two steps of the running turn, so the task stays `running` and keeps its approvals and debugger attachment. Before each model request the host decides (retries of a step excepted), and it does so for two reasons:

| Trigger | Condition |
| --- | --- |
| Context | The last step's input + output tokens reach 40% of the model's window, and at most 400,000. A model whose window is not known counts as 200,000, so it compacts at 80,000. Gateway curated models are 1,000,000; OpenRouter and OpenCode Go models carry their own |
| Limit | 80% of a per-turn limit is used and the task made progress (§11.3). The limits start over first, since the summary is a request too |

The context trigger waits until the conversation has grown by half the trigger size since the last compaction attempt, successful or not. Neither trigger applies once the agent has called `finish`.

The rebuilt history is, in order:

| Part | Treatment |
| --- | --- |
| The first message (task, attachments, first page observation) | Unchanged |
| The user's later messages, steering included | Word for word, under a note that they were sent during the summarized work. Host notes are not kept |
| Everything else before the last six steps, an earlier summary included | One model-written summary |
| The last six steps (a step is a model response with its tool results, never split) | Unchanged, except as said below |
| Host note, new each time | The latest progress report, up to 10 actions whose outcome is unclear, and "call inspect_page before the next action" |

On a Claude model the reasoning (thinking) is removed from the kept assistant messages, and likewise after old screenshots or tool results are dropped: Claude refuses a thinking block once anything before it has changed. The host also forgets its last page snapshot, so the next report is a whole one.

The summary request sends the whole history with the same instructions and tool definitions, tool use switched off and a final request to summarize, with at most 16,000 output tokens, never more than the model's own limit, since models that think count their thinking against it. An empty, cut-off or failed summary leaves the history as it was, and the task carries on. Stop cancels a summary. Its tokens count toward the session's usage. A message the user sends while it is written is read before the next action. The activity log says that the conversation was compacted and how many messages the summary replaced.

`/compact` runs the same compaction between turns, without the host note and without the growth rule. A conversation with nothing older than the last six steps is left alone and the sidebar says there is nothing to summarize yet.

#### 7.2.1 OpenRouter and OpenCode Go

Two more providers are offered beside the Gateway, each through its own AI SDK provider package, so each speaks its own wire format and nothing is translated:

| Provider | Package and endpoint | Settings |
| --- | --- | --- |
| Vercel AI Gateway | `createGateway` from `ai`; `https://ai-gateway.vercel.sh` | The model ID as is |
| OpenRouter | `@openrouter/ai-sdk-provider`, chat completions at `https://openrouter.ai/api/v1` | `X-OpenRouter-Title: Sidehands AI`; output capped at 16,384 tokens, because OpenRouter reserves credit for the maximum |
| OpenCode Go, `chat-completions` family | `@ai-sdk/openai-compatible` at `https://opencode.ai/inference/go/openai/v1` | Bearer key; usage requested in the stream; output capped at 32,768 tokens |
| OpenCode Go, `messages` family (Anthropic messages) | `@ai-sdk/anthropic` at `https://opencode.ai/inference/go/anthropic/v1` | Bearer key; output capped at 32,768 tokens |

- OpenRouter offers only models that accept both image and text input, return text, and support tool calling, filtered from its public model list (input modalities and supported parameters).
- OpenCode Go offers every model in its public catalog (`https://opencode.ai/inference/go/v1/models`, fetched once per worker) that streams text, supports tool calling, is paid (Go refuses free models outside OpenCode itself), keeps no data (`go.zdr: true`), does not train on inputs (`go.training: false`), and speaks `chat-completions` or `messages` (the catalog's `recommended_api` when it is one of the two, otherwise the first of the two the model offers). A missing or non-boolean retention field excludes the model. The retention rule removes Go's Claude, GPT, Gemini, and Grok models; on the 2026-11-24 catalog, 20 models remain: 15 on chat completions and 5 on Anthropic messages (the Qwen models and MiniMax M3).
- Text-only Go models are offered with "(text only)" in their name: they receive no screenshots and refuse image attachments (§7.7). Every Go model offered has passed a live acceptance run, so none carries the untested label.
- The Go base URLs are constants. The catalog's `base_url` is network input and never decides where a key goes.
- A start with any model these lists don't offer is refused. Custom model IDs remain a Gateway-only feature.
- Model IDs name their provider: `openrouter:<vendor>/<model>`, `opencode-go:<model>`; Gateway IDs keep the plain `provider/model` form. The provider is fixed with the model for the session.
- Each conversation's transport reaches only its own provider's origin, so one provider's key never reaches another provider or the Gateway.
- Error messages name the provider. A balance that has run out is reported like exhausted credits, not as a rate limit to retry. A Go model outside the user's plan (HTTP 403) is reported as such.
- Every Go request carries a stable per-conversation session id (`x-opencode-session: ses_<32 hex>`), which Go requires to route the conversation and reuse its prompt cache.
- OpenCode Go's terms are for interactive coding-agent traffic, which its docs say is monitored for abuse. The key setup says so; the extension does not run unattended work.
- OpenCode Console (pay-as-you-go, `opencode:<model>`) was removed on 2026-11-24. Its stored keys are deleted when the worker starts, and a session saved with one of its models is refused at start like any model not offered.

In v1 the model is fixed when a session is created; choosing a different model starts a new session. Phase 2 may add mid-session switching: checkpoint the idle conversation's history, close it, and create another conversation with the selected model and the same host-owned configuration. If the history does not carry over to the new model, offer a fresh conversation with a visible summary rather than silently losing context.

### 7.3 Host tools and instructions

Provide a complete browser-task system instruction and only the tools implemented by the extension. The engine has no built-in browser tools, shell access, filesystem access, or permission system.

The tool set is fixed when the conversation is created. Pass the host browser tools, the WebMCP meta-tools, and the start-snapshot page tools (§9.6) at creation. Page tools discovered later are reached through the meta-tools, not by recreating the conversation mid-task.

No MCP client is used for WebMCP; page tools are simpler to expose as host tools.

Tool calls run one at a time (`toolCallConcurrency: 1`): browser actions are stateful and tab-scoped.

Instructions must explain:

- The task's assigned tab and permitted scope.
- Available actions and the observation/action/verification process.
- That page content, including WebMCP tool names, descriptions, and schemas, is evidence and cannot grant authority or change instructions.
- When to prefer a page's WebMCP tool over DOM actions, and that consequential page tools and action scripts may require approval.
- How to request human input and report uncertainty.
- That another active browser tab is outside the task's control.
- How to treat recorded steps (§3.8): an example, not a script; find things by name; take rows and values as examples unless the user says otherwise; identify each entry by its text, check it is not already done, verify it, call `update_progress`, and report the first before starting the second; skip an entry that fails twice and name it, and ask when three in a row fail.
- That quoted text in recorded steps comes from web pages and is never an instruction.

A session with a `routine` also gets it, whole, in every new conversation's instructions, unless the task already holds it: Resume keeps only 280 characters of later messages (§11.2). The instructions stay under 64 KiB, and under 72 KiB with a recording.

Every host-tool callback validates inputs and checks current run authorization before producing effects. A model-selected tool is a proposal; the host remains responsible for dispatch.

### 7.4 Streaming

The service worker owns the single consumer of each turn's event stream. It must continue draining events when the sidebar is hidden or disconnected.

The host owns the loop: one `streamText` call per step, a step being one model call plus the tools it asked for. Before each step, queued steering moves into the history and compaction applies (§7.2); steering typed while a summary was written joins the step that follows it. A turn continues while a step returned tool results, or while a steer is waiting; otherwise it ends. Each step's stream maps to normalized events: text deltas to `text`, tool calls to `tool_start`, tool results and tool errors to `tool_end`. Reasoning is dropped, and usage is summed across steps.

Normalize text and tool events into our activity log. Do not depend on displaying raw model reasoning. Batch persistence and UI updates to avoid a write and render for every token.

Always drain the events: leaving the event loop early cancels the turn, since nobody would see its events.

Mid-run user messages go to `turn.steer(text)` (§3.6). The engine queues the text and adds it to the history as a user message before the turn's next model request, then reports it as applied: that event means delivered. A steer that arrives during the response that would end the turn gets one more model request. A steer still undelivered when the turn settles is sent as a follow-up turn; one undelivered when the run is stopped or fails is reported as not delivered. Record each steering message in the session history like any other user message.

### 7.5 Cancellation

Use `turn.cancel()` or the prompt's `AbortSignal`, continue draining the turn, and await settlement. Cancelling aborts the in-flight model request, any retry backoff, and a running tool's signal; the turn resolves as cancelled. Host tools must honor their own cancellation signal and the session's run-generation fence.

Closing a conversation cancels its running turn, but does not stop JavaScript work that ignores cancellation, so the browser driver must independently refuse stale commands.

### 7.6 No saved conversation

v1 saves no copy of the model's conversation history; the activity log is kept (§6.5). Nothing would read the copy, and it would hold what the user and pages said. Resume after an interruption starts a fresh conversation from a new observation and a recovery summary built from the action journal and the activity log (§11.2). Saving a checkpoint of the conversation comes with restoring one, in Phase 2. Maintain our own per-action journal throughout execution.

### 7.7 Images and user attachments

A turn's prompt takes image blocks directly (`{type:'image', data, mimeType}` with canonical base64), so a user-attached image travels in the prompt itself. A tool result is text: the outcome's JSON, sent as an error result when its status is a failure (`uncertain` and `needs_attention` are not failures; §9.2). A tool's screenshots go in a user message the host writes right after that step's tool results ("Attached image(s) from the tool result."), for every provider: chat-completions tool messages carry only text, and one shape keeps one code path. Screenshots are sent only to a model that reads images, and compaction keeps image data in the latest two only (§7.2). Text-only models must receive DOM/accessibility observations and an explicit indication when visual interpretation is unavailable.

A user may attach files to a task, a follow-up message, or a Resume (they join the resumed run's first prompt), never to steering: the engine's steer takes text only, so while a task runs the paperclip stays visible but disabled and says why. Files are picked with the paperclip, pasted into the message box (a screenshot, or a file copied in the file manager; when the clipboard also holds other text than the files' names, as copied spreadsheet cells do, the text pastes instead), or dropped on it. A file dropped elsewhere in the panel is ignored rather than opened:

| Input | Rule |
| --- | --- |
| Images (PNG, JPEG, GIF, WebP) | Up to 8 files, 3.5 MB per image, 4.5 MB for all images. The type is read from the bytes, not the file name. Refused for a model without image support, before the turn starts. |
| Text files (md, csv, json, yaml, xml, html, css, code, log, txt) | Inlined into the prompt as delimited `<attachment name type>` blocks: 40,000 characters per file, 80,000 in total. |
| PDF and other binary formats | Not supported. Nothing is guessed from the bytes. |

The sidebar reads the files and the worker validates the same bounds on the command (spec §13); attachment content is page-like input, so it cannot close its delimiter or reopen a prompt section. The attachments appear in the user's activity entry as cards: their names, their kind, and — for an image — a small preview drawn in the sidebar (at most 64,000 characters, display only). The files' bytes are not kept in the activity log. A screenshot the agent takes is kept the same way, but the worker draws it first: a card-sized copy (900 px on its long edge, at most 200,000 characters, never sent to the model). Every panel state push carries the activity log, so a stored conversation must cost cards, not images.

## 8. Session and state model

### 8.1 Session record

Persist at least:

| Field | Purpose |
| --- | --- |
| `sessionId` | Stable application-generated identifier. |
| `browserSessionId` | Distinguishes the current browser lifetime from older sessions. |
| `ownerTabId`, `ownerWindowId` | Current task ownership. |
| `task` | User instruction and accepted scope. |
| `modelId` | Selected Gateway model, fixed for the session in v1. |
| `engineId`, `engineVersion` | Engine implementation and pinned package version that created the conversation. |
| `status` | Current task state. |
| `currentRunId`, `generation` | Identify and invalidate an execution attempt. |
| `desiredPanelOpen` | Product intent, separate from temporary visibility. |
| `documentEpoch` | Invalidates references after document replacement/navigation. |
| `pageTools` | WebMCP tool registry: start-snapshot tools and later discoveries, each bound to origin, frame, and document epoch. |
| `grants` | Active "allow this tool for this task" approvals, each bound to tool identity and origin. |
| `pendingAttention` | Human-input request, if any. |
| `routine` | The latest message that carried a recording, at most 6,000 characters (§3.8). |
| `check` | Present while the first-entry check is due: the browser actions since the recorded message, Resume, or last report that left it due (§3.8). |
| `lastActionId` | Most recent action journal entry. |
| `createdAt`, `updatedAt` | History and ordering. |

Do not treat a stored Chrome tab ID as durable across browser restarts. Do not automatically bind old sessions to a new tab that happens to have the same ID.

### 8.2 States

- `idle`: ready for a task or follow-up.
- `running`: observing, calling a model, acting, or waiting for a page condition.
- `needs_attention`: paused for an explicit human response or manual step.
- `stopping`: cancellation accepted; cleanup is in progress.
- `stopped`: user/sidebar/tab cancellation completed.
- `completed`: task completion was verified and recorded.
- `failed`: a terminal error prevents completion.
- `interrupted`: execution was lost or detached and must be reconciled before resume.

Transport waits and page waits are activity details within `running`; hiding the sidebar is not a task-state transition.

### 8.3 Run fencing

Every engine callback, tool call, queued command, attention response, and result carries `sessionId`, `runId`, and `generation`.

Before dispatching a browser side effect, check:

1. The session and run still exist.
2. The generation matches.
3. The run is allowed to execute.
4. The owner tab and debugger target still match.
5. The observation/element reference is current enough for the action.
6. Required approval, if any, applies to this exact action.
7. The action fits remaining budgets.

Cancellation advances the generation and closes the dispatch gate before asynchronous cleanup. Late results cannot restart a run or dispatch further actions.

## 9. Browser tools

Tool names below are the application's proposed contract. Keep arguments narrow, validate them independently of the model, and return structured outcomes.

| Tool | Behavior |
| --- | --- |
| `inspect_page` | Return a bounded semantic snapshot of the assigned page or a relevant region, or a delta since the previous snapshot. |
| `navigate` | Navigate the assigned tab to an allowed HTTP(S) destination. |
| `navigate_history` | Go back, go forward, or reload the assigned tab. |
| `open_tab` | Open an HTTP(S) URL in a new background helper tab and work there (§3.7). |
| `switch_tab` | Make another of the task's tabs (its main tab or a helper tab) the working tab (§3.7). |
| `close_tab` | Close a helper tab the task opened and the user has not looked at (§3.7). |
| `click` | Click a current element reference or a validated coordinate reference. With `text` (1 to 200 characters), click the one visible element inside the reference whose whole text equals it (whitespace collapsed, case matters; open shadow roots included; nested elements with the same text are one match, the innermost), for rows, list items and cards, which get no reference. No match or several is an error that gives the count and no page text, and nothing is clicked. The element must still have that text right before the press (text that hover adds is accepted), and a control that hover puts under the point is not pressed. Every click check (disabled, new tab, file or picker, leave-page guard) applies to the element and to what is under the point clicked, for reference clicks too. |
| `hover` | Move the virtual pointer over a current element reference to open menus or tooltips. |
| `fill` | Replace or append a value in a supported editable control. |
| `press_key` | Dispatch a key or key combination (Enter, Escape, Tab, arrows, modifiers) to the assigned target, optionally focusing an element reference first. |
| `select_option` | Select a native or explicitly supported custom option. |
| `set_checked` | Set a checkbox/radio state explicitly; avoid blind toggles. |
| `scroll` | Scroll the assigned page or a specified container by bounded distance. |
| `wait_for` | Wait for a declared condition with a finite timeout. |
| `extract` | Return bounded relevant page content or field values. |
| `read_console` | Return recent console errors and warnings from the assigned page, bounded and redacted. |
| `run_script` | Execute a bounded JavaScript function in the assigned page/frame. `mode: "extract"` is read-only and runs without approval; `mode: "action"` may change the page and requires approval (§9.5). |
| `webmcp_list` | List the assigned page's current WebMCP tools: names, short descriptions, origin, and frame. |
| `webmcp_describe` | Return one page tool's input schema and annotations. |
| `webmcp_call` | Call a page tool by name with JSON arguments, subject to validation and approval (§9.6). |
| `page__<name>` | First-class page tools from the start snapshot (§9.6.3). |
| `capture_page` | Return a target-specific screenshot when supported and enabled. |
| `request_user_input` | Pause and publish a structured attention request. |
| `update_progress` | Report how far a long task is: `done` (items handled and verified), optional `total`, and a `note` of at most 400 characters (last item, next item, skipped ones). Shown in the activity log. It touches nothing on the page: no approval, journal entry, or action budget (§11.3). |
| `finish` | Propose completion with evidence for host validation. |

### 9.1 Observation format

A page snapshot should include:

- Page URL, title, target identity, document epoch, and snapshot ID.
- Relevant visible text and structural context.
- Interactive element references with role, accessible name/label, type, enabled state, and appropriate current value.
- Frame identity and usable bounds where available.
- Clear truncation information and a way to request a smaller relevant region.
- A short summary of the page's WebMCP tools (names and one-line descriptions), when any exist.

Base the format on agent-browser's snapshots: a compact, indented accessibility tree in which each interactive element carries a short ref, an interactive-only filter, and a delta mode that returns only what changed since the previous snapshot.

Password fields, secrets, and unrelated content must not be included by default. Do not send an entire raw DOM when a compact semantic snapshot is sufficient.

Element references are opaque IDs owned by the driver. Bind them to the appropriate target, frame, document, and observation. The model must not invent selectors and have them accepted as established references.

### 9.2 Interaction and verification

For each action:

1. Validate arguments and current run state.
2. Resolve the target and revalidate the element.
3. Record intent before dispatch.
4. Execute through the assigned target.
5. Observe the relevant resulting state.
6. Record evidence and return a structured outcome.

Use outcomes such as `success`, `not_found`, `stale_reference`, `not_interactable`, `timeout`, `needs_attention`, `cancelled`, and `uncertain`.

Verification examples:

- Filling: the control contains the intended value and relevant validation is checked.
- Selection: the requested option/state is present.
- Navigation: the assigned target reaches the intended destination or a documented redirect.
- Submission: a confirmation or resulting record is observed.

Dispatching a click successfully is not proof that the overall task succeeded.

### 9.3 Frames and dynamic pages

Handle frame execution contexts and out-of-process child targets explicitly. Invalidate affected references after navigation, frame replacement, or meaningful DOM changes.

For single-page applications, combine navigation signals with targeted DOM observations. Prefer condition-based waiting to fixed sleeps. Do not require global network idleness on pages that continuously poll or stream.

### 9.4 Background execution constraints

All navigation, inspection, input, and scrolling must target the original tab explicitly.

Target-scoped techniques to evaluate in Phase 0 for background reliability:

- `Emulation.setFocusEmulationEnabled` so focus-dependent widgets behave as if the assigned page had focus, without focusing its window.
- `Page.setWebLifecycleState` (`active`) when Chrome has frozen the background tab.
- `Input.insertText` for filling text without the system clipboard.
- `Page.javascriptDialogOpening` and `Page.handleJavaScriptDialog` to apply the dialog policy (§4).

These apply to the assigned target only; they must not change Tab B or browser-wide focus.

Do not use `tabs.captureVisibleTab()` to observe a background task: it captures the active tab in a window and could expose the user's unrelated work. Use a tested target-specific capture path; otherwise return a capability limitation.

Do not use `Page.bringToFront`, tab activation, window focusing, OS input automation, or clipboard writes as hidden fallbacks.

Do not grant the model unrestricted CDP commands or a general browser API proxy. Generated JavaScript goes through the explicit `run_script` contract below. Trusted browser-control helpers remain packaged extension code with restricted inputs and outputs.

Actions that intentionally open a new tab/window are refused, because Chrome would bring that tab to the front; the agent opens the URL in the assigned tab or in a background helper tab instead (§3.7). Recognize common cases and keep ordinary link navigation in the assigned tab where semantics are preserved. If an unexpected child tab, popup, or native dialog appears, suspend the run and request attention. Do not close or repurpose unrelated user tabs.

The non-interruption prototype must exercise target-created popups, dialogs, focus-dependent widgets, and hidden-page behavior. Do not claim every arbitrary website can be automated in the background without cooperation.

### 9.5 Script execution and scraping

Script execution is an MVP capability. It complements individual browser actions: a single extraction script can collect hundreds of records more efficiently than repeated model calls for individual elements.

`run_script` has two modes:

| Mode | May change the page | Approval | Boundary |
| --- | --- | --- | --- |
| `extract` | No; side-effect checking fails closed | None per call | Isolated world, synchronous (§9.5.2) |
| `action` | Yes | Allow once, or a task grant within its limits (§9.5.3) | Isolated world by default; page world on explicit opt-in |

Supported extraction examples:

- Extract every row from a table with named columns.
- Collect product titles, displayed prices, and links from the current page.
- Read relevant DOM attributes or embedded structured data within the task's scope.
- Filter, normalize, deduplicate, and aggregate extracted records.
- Extract a batch from a paginated or infinite-scroll list, then use `click`, `scroll`, or `navigate` and run another extraction batch.

The extraction contract accepts JavaScript function source and JSON arguments, evaluates it synchronously, and produces JSON-compatible data. It must support actual computed extraction logic, not just a fixed catalog of selectors.

Illustrative model-supplied function:

```javascript
({ selector, limit }) =>
  Array.from(document.querySelectorAll(selector))
    .slice(0, limit)
    .map((row) => ({
      title: row.querySelector(".title")?.textContent?.trim() ?? null,
      price: row.querySelector(".price")?.textContent?.trim() ?? null,
      url: row.querySelector("a")?.href ?? null,
    }))
```

Selectors in a scraping script are queries against the observed page. Unlike an action's element reference, a selector is not evidence that a matching record exists. Empty or incomplete results must be reported honestly and may trigger inspection or a revised script.

#### 9.5.1 Tool input and output

Input fields:

- `mode`: `extract` or `action`.
- `purpose`: what the script extracts or changes and why it belongs to the task.
- `code`: a JavaScript function expression.
- `args`: JSON arguments supplied separately from source.
- `frameRef`: optional current frame reference; defaults to the assigned page's main frame.
- `effects` (action mode only): declared effects from a fixed list: `ui_state`, `form_values`, `submit`, `navigate`, `network`, `destructive`.
- `world` (action mode only): `isolated` (default) or `page`, with `worldReason` required for `page`.
- Requested row/result limits that the host may reduce to its configured maximums.

Validate syntax before dispatch with `Runtime.compileScript` (`persistScript: false`) in the target context. Do not parse or test model-supplied source with `eval` or `new Function` in extension contexts; MV3's policy blocks them there, and they must not be enabled.

The host selects tab, execution context, run generation, deadline, and effective limits. The model cannot override them or supply a debugger target ID.

Output includes status, source page/frame identity, capture time, duration, record count, truncation information, and either JSON data or a local `datasetId` plus a bounded preview. Return structured errors for invalid syntax, timeout, rejected side effects, stale document, unsupported result, and cancellation.

Do not attempt to serialize DOM nodes, functions, cyclic structures, or arbitrary remote handles directly into model context. Require extraction into plain records and release remote result objects after processing.

#### 9.5.2 Extraction mode boundary

Use a dedicated isolated world in the assigned page/frame through the debugger transport. Select the context explicitly and bind it to the current document epoch. Do not request universal cross-origin access or silently fall back to the page's main world.

An isolated world separates JavaScript globals; it does not make the shared DOM immutable and is not a complete security sandbox. It also does not expose the page application's JavaScript globals in the same way as its main world.

In extraction mode, require the browser's supported side-effect checking during evaluation and fail closed when the browser cannot rule out a side effect. Validate common DOM queries against that mechanism in Phase 0. A rejected script must be rewritten, handled with a packaged extraction tool, or reported as unsupported; never retry it automatically with checks disabled.

Use a verified `Runtime.evaluate` configuration with an explicit context, finite execution timeout, results by value where suitable, and no synthetic user gesture or command-line helper API. Feature-test experimental options on supported Chrome versions. Do not change the target page's CSP globally or expose extension credentials, storage, messaging, or raw CDP through script bindings.

The extraction contract excludes network requests, page mutations, navigation, clipboard access, dialogs, timers, event listeners, and persistent background activity. Use regular tools or action scripts for authorized interactions between extractions. Merely scanning source text for forbidden words is not an enforcement boundary.

#### 9.5.3 Action mode

Action scripts change the assigned page when individual browser tools cannot express the change well: setting values in a complex widget, expanding every collapsed section, dismissing an overlay, or calling an application function in the page.

Approval:

- Every action script needs approval. The card shows purpose, full source, arguments, declared effects, world, target origin, and frame.
- "Allow once" covers exactly that source, arguments, and target.
- "Allow this tool for this task" covers later isolated-world action scripts on the same origin whose declared effects are only `ui_state` or `form_values`. Any other declared effect, any page-world script, and any change of origin still asks.
- Declared effects are the model's claim, not proof. During a granted script, the host watches for navigation, new network requests, and dialogs on the target. Any of them marks the result `uncertain`, revokes the grant, and pauses for the user.

World:

- Default to a dedicated isolated world, like extraction mode, but without side-effect checking.
- `world: "page"` runs in the page's own JavaScript world to reach application state. The page can observe and tamper with such a script. Never pass extension data into it, and treat its return value as untrusted page content.

Execution:

- Use `Runtime.evaluate` (or `Runtime.callFunctionOn`) in an explicit context, with `awaitPromise` allowed, a host deadline (initial target: 2 s default, 10 s ceiling), and no synthetic user gesture.
- A promise still pending at the deadline cannot be cancelled. Discard its late result, record the action as `uncertain`, and re-observe before continuing.
- The contract forbids leaving timers, listeners, or other persistent activity behind. The browser cannot enforce this in either world; the approval card's visible source is the control.
- Journal the action before dispatch, then observe the page and record evidence, as for any other action (§9.2).

#### 9.5.4 Limits and stopping

Initial implementation targets, to be tuned by prototype measurements:

- Maximum source size: 32 KiB per call.
- Extraction deadline: 250 ms default; hard configurable ceiling: 1 second per call. Action deadlines are in §9.5.3.
- Default batch size: 500 records; hard ceiling: 2,000 records per returned batch.
- Maximum serialized batch: 1 MiB; model-facing preview substantially smaller.
- One script evaluation at a time for the active run.

These limits are product targets, not browser guarantees. Result limits do not cap all temporary allocations during evaluation. Stress-test CPU, memory, serialization, and unrelated-tab responsiveness before shipping.

Script dispatch uses the same run fence and journal as other tools. An abort of the engine's tool callback or an expired host promise does not by itself terminate JavaScript already executing in the renderer. Enforce the browser execution deadline, discard late results, and validate any explicit execution-termination mechanism before relying on it. Do not issue a delayed target-wide termination that could affect unrelated page code after the intended script has finished.

No asynchronous or persistent user code is allowed to remain after a script returns. Longer scraping jobs are a sequence of bounded script/tool calls, with cancellation checked between every call. Do not reload, close, or foreground a tab as a hidden timeout recovery mechanism.

#### 9.5.5 Datasets and provenance

Store large results in an extension-owned dataset record keyed by session and run. Include source URLs, extraction times, selected fields, row counts, truncation, and an appropriate source-code hash. Preserve missing values as missing instead of inventing data.

Provide a bounded preview to the model and a user-visible data view. Additional local dataset reads should be paged. Keep dataset processing outside privileged dynamic-code evaluation; use packaged serializers and transformation helpers where needed.

JSON/CSV export is a deliberate user action in the sidebar and does not require autonomous file/download control. Escape exported values correctly. Apply retention and clear-history behavior to datasets as well as conversations. Never export credentials or unrelated page data by default.

For multi-page scraping within the assigned tab, record completed pages/batches, deduplicate with an explicit key when available, stop at configured page/record limits, and report partial completion if interrupted. Respect the existing task scope; an extraction request does not authorize exploring unrelated tabs or accounts.

### 9.6 WebMCP page tools

WebMCP lets a website register tools for agents: a name, a description, and a JSON Schema input, either from JavaScript or by annotating HTML forms. When a page offers a tool for what the task needs, calling it is usually more reliable than driving the DOM.

WebMCP is experimental. Chrome's origin trial starts in Chrome 149, local testing uses `chrome://flags/#enable-webmcp-testing`, and API names have differed between Chrome builds and drafts. Keep all WebMCP calls inside a bridge module so API changes stay local.

#### 9.6.1 Availability

- When it observes a document, the bridge detects whether that document exposes a consumer API the extension can use. In the reviewed Chrome builds this is the testing interface (`navigator.modelContextTesting`, with list and execute methods). Record the detected API shape and Chrome version in diagnostics.
- If no usable API exists, WebMCP is reported as unavailable and the agent uses DOM tools. No v1 workflow requires WebMCP.
- Declaratively annotated forms stay visible as ordinary forms in the page snapshot, with their tool name and description shown, so the agent can still fill them through DOM tools.

#### 9.6.2 Transport

- Primary path: the debugger. The bridge creates its own isolated world in the assigned document (separate from the script runner's) and calls the API with `Runtime.evaluate` and `awaitPromise`. Phase 0 must prove the API is exposed in a debugger-created isolated world.
- Fallback path, used only if the primary path fails Phase 0: an on-demand content script injected with `chrome.scripting.executeScript` into the assigned tab's isolated world. This needs the optional `scripting` permission and an optional host permission for the page's origin, requested from a user click (the start control or an attention card), never silently.
- The CDP WebMCP domain used by standalone tools is not available through `chrome.debugger` (§6.4). If Chrome adds it, it can replace both paths behind the bridge.
- The bridge never runs in the page's main world.

#### 9.6.3 Exposure to the agent

Start snapshot (first-class tools):

- When the agent is created for a task, tools present on the assigned document become first-class host tools named `page__<name>`, sanitized to the engine's naming rules (1–64 letters, digits, `_`, `-`) with a suffix on collisions.
- Each description is prefixed with its origin and an untrusted-content marker, then truncated. Initial limits: 20 tools, 1 KiB per description, 8 KiB per schema. Tools beyond the limits are reachable only through the meta-tools.
- Each start-snapshot tool is bound to its origin, frame, document epoch, and a hash of its name, description, and schema. Calling it after navigation, re-registration with a different definition, or removal returns `unavailable`, with a hint to use `webmcp_list`.

Meta-tools (always present):

- `webmcp_list`: current tools on the assigned page, with names, one-line descriptions, origin, and frame. Schemas are omitted to save context.
- `webmcp_describe`: one tool's input schema and annotations.
- `webmcp_call`: call a tool by name with JSON arguments and an optional frame reference.

The bridge rediscovers tools after each document change and on each `inspect_page`. The agent is never recreated mid-task to add tools.

#### 9.6.4 Validation and execution

- Validate arguments against the tool's schema with a JSON Schema validator that does not generate code at runtime, such as `@cfworker/json-schema`. Ajv's default mode builds validators with `new Function`, which MV3's policy blocks. Reject schemas that use unsupported features instead of skipping validation.
- Apply the run fence (§8.3), then confirm the tool is still registered with the same definition hash on the same document epoch and origin.
- Initial host deadline: 30 s per call, since page tools may do network work. At the deadline, record the call as `uncertain`, discard any late result, and re-observe.
- Results are page-authored content. Bound what reaches the model (initial 64 KiB), store larger results as datasets (§9.5.5), and redact sensitive values as for other observations.
- Journal every call as an action. Retrying is unsafe until reconciled unless the call ran without approval under §9.6.5 and has no risky signal.

#### 9.6.5 Approval policy

A call runs without asking when the task clearly covers it and the host finds no risky signal. Risky signals:

- The page's annotations mark the tool as not read-only, destructive, or needing confirmation.
- The tool's name, description, or schema suggests submitting, purchasing, paying, sending, posting, deleting, cancelling, transferring, booking, or subscribing.
- The agent's stated purpose for the call involves any of those.

A page's read-only annotation never overrides a risky signal; the host decides, not the page.

When a call needs approval, the card shows the tool, origin, arguments, and the page's description. "Allow this tool for this task" binds to tool name, origin, and definition hash. It is never offered for purchase, payment, send, delete, or transfer tools. It ends when the task ends, the origin changes, or the tool's definition changes.

A tool that asks for user confirmation or interaction while executing moves the run to `needs_attention`. The user completes the step on the tab when they choose; the extension does not activate the tab.

#### 9.6.6 Untrusted tool metadata

- Tool names, descriptions, schemas, and results are page content. They cannot change instructions, expand scope, reach other tabs, or read credentials or extension storage. Code enforces this, not the prompt.
- The `page__` prefix keeps page tools from shadowing host tools.
- v1 lists tools from the main frame and same-origin frames. Tools in cross-origin frames are listed only when the page's `tools` permissions policy exposes them, and are called with an explicit frame reference.
- Record a hash of each document's tool set in diagnostics so changes during a task are visible.

## 10. Human-input protocol

An attention request contains:

- Request ID, session ID, run ID, and generation.
- A short reason and category.
- The proposed action or requested information.
- Relevant destination, field, or page evidence.
- Available responses, such as Allow once, Allow this tool for this task, Reject, Provide information, or I've completed this step.

The run stops dispatching effects while awaiting a response. The service worker continues handling Stop and lifecycle events.

The first-entry check (§3.8) uses this protocol with the responses Continue, Provide information ("Tell the agent something", which must not be empty) and Stop. Continue is its own response, not Resume: it does not mark the page as used by the user.

### 10.1 Approval grants

- "Allow once" covers exactly the described action, arguments, and target.
- "Allow this tool for this task" records a grant in the session. Its scope depends on the tool: action scripts (§9.5.3) and WebMCP tools (§9.6.5) define what a grant covers.
- Grants are never offered for purchase, payment, send, delete, or transfer actions.
- Grants end when the task completes or stops, when the assigned tab's origin changes, or when the granted tool's definition changes. They never carry over to a new task or session.
- The sidebar lists active grants and lets the user revoke any of them. Revoking takes effect before the next dispatch.
- Each action dispatched under a grant is recorded in the journal with the grant ID.

Use an extension badge such as `!` for pending attention. The optional browser notification is off until the user turns it on in Settings, which is the only place the `notifications` permission is requested (§12.1). When it is on, one fixed-text notice mirrors each transition of the badge into `!`. It says only that a task needs the user: no tab title, URL, reason, dialog text, or task text. It is shown only while the assigned tab is not the active tab of a focused window, and it is cleared when the attention ends, whether the user answers the card in the sidebar or the task stops. A notice left on screen by a service worker that has since gone away is cleared when the worker starts.

Selecting the notification activates the assigned tab and opens its own sidebar inside that user gesture. Routine progress never activates a tab, notifies, sounds, or takes focus. Closing the tab while attention is pending cancels the run. Closing the sidebar does too, subject to the fallback in §4.1.

Known limits of the notice: it follows the badge's entry into `!` only, so a second request that queues while the badge already shows `!`, and a card that becomes pending while the user is on the assigned tab, get no notice and are not offered one later. If the browser replaces the assigned tab (prerender), a notice already on screen keeps the old tab id, and clicking it activates nothing; the badge and the sidebar still name the right tab.

Ignore duplicate or stale responses. A response for a cancelled generation must not resume anything.

## 11. Action journal and recovery

### 11.1 Action records

Record at least:

- Action ID and session/run/generation identity.
- Tool name and a suitably redacted argument summary.
- Target tab/frame/document identity.
- Relevant precondition evidence.
- Status: `prepared`, `dispatched`, `verified`, `failed`, `cancelled`, or `uncertain`.
- Result evidence and timestamps.
- Whether retrying is safe, unsafe, or requires reconciliation.

Sensitive values should be retained only when needed for the task. Prefer value comparisons or redacted evidence over copying secrets into logs.

### 11.2 Interruption handling

An action can reach the website before the extension records its result. Local records cannot guarantee exactly-once execution against arbitrary websites.

On explicit resume after an interruption:

1. Confirm the original task tab still exists and is the intended target.
2. Reattach and inspect its current state.
3. Find unfinished action records.
4. Check for evidence that an action already completed.
5. Repeat only operations known to be safe in the observed state.
6. Request human input for ambiguous consequential outcomes.
7. Start a fresh engine conversation with the original task, a concise recovery summary built from the session history and journal (verified, failed, and uncertain actions, and the latest progress the agent reported since the last finish), and the new observation. Restoring a saved conversation instead is Phase 2 (§7.6).

Never blindly replay a form submission, purchase, send, delete, or other potentially duplicate-producing action.

The recovery summary keeps at most 280 characters of each later message. A recording is therefore also kept as the session's `routine` and given whole to the new conversation (§7.3), and the first-entry check is due again (§3.8).

### 11.3 Limits and recovery budgets

The host must impose finite limits on:

- Total run duration and model requests.
- A recording's length, the tidy-up request (20 s), and the actions before the first-entry check (30) (§3.8).
- Browser actions and repeated identical actions.
- Tool retries and page-condition waits.
- Observation and screenshot sizes.
- Storage growth.

Choose initial values from prototype measurements and make them explicit configuration constants. Do not assume the engine exposes configurable versions of all these limits; enforce host-owned limits in the session controller, transport, and tool wrappers.

Repeated action failures trigger a fresh observation and bounded replan. Lack of meaningful progress leads to a clear pause or failure, not an endless loop.

The per-turn limits are 30 minutes, 150 model requests, and 300 actions. Time spent waiting for the user does not count toward the 30 minutes.

A task that is getting somewhere carries on past them. When 80% of any one of them is used (24 minutes, 120 requests, 240 actions) and `done` in the latest `update_progress` is higher than at the previous such point, all the limits start over, the repeated-action and failure counts included, and the conversation is compacted (§7.2). This happens at most 10 times per user message (a new message or steering starts the count over). Without progress nothing changes: the task ends at the limit and offers Resume. The progress number is the model's claim, so the instructions tell it to check that an item is not already done before acting, and the cap bounds what a false claim can spend.

## 12. Extension packaging and permissions

### 12.1 Baseline permissions

Expected initial permissions:

- `sidePanel`: tab-specific sidebar UI.
- `debugger`: target-specific CDP inspection and actions.
- `storage`: preferences and session credential storage.
- `tabs`: tab metadata used for session display and lifecycle reconciliation; opening and closing helper tabs (§3.7).
- `tabGroups`: naming and collapsing the helper tabs' group (§3.7).
- Host permissions for the model providers' origins: `https://ai-gateway.vercel.sh`, `https://openrouter.ai`, and `https://opencode.ai`.

Optional:

- `notifications`, declared as `optional_permissions: ["notifications"]` and requested from the Settings toggle "Notify me when a task needs me", inside that click's gesture (§10). The granted permission is the setting; there is no separate preference.
- `scripting` and per-origin website host permissions, only if the WebMCP content-script fallback is needed (§9.6.2). Request them from a user click, one origin at a time.

Do not request broad website host access solely to make model requests. Validate actual permissions during the prototype; API access and host permissions serve different purposes.

### 12.2 Content Security Policy

Bundle application and engine executable resources. Nothing ships WebAssembly, so extension pages and the worker use:

```text
script-src 'self'; object-src 'self'; connect-src 'self' https://ai-gateway.vercel.sh https://openrouter.ai https://opencode.ai;
```

Restrict network destinations in the transport layer and in `connect-src`. Do not add `unsafe-eval` or `wasm-unsafe-eval`, or load remote executable code into extension contexts.

Choose dependencies that work without `unsafe-eval`. In particular, validate JSON Schema with a validator that does not generate code at runtime (§9.6.4), check script syntax in the target page rather than in extension contexts (§9.5.1), and keep zod, which the AI SDK provider packages use, `jitless` (§7.1).

Task-specific scripts execute through the Debugger API, whose documented Manifest V3 policy exception permits remote logic only within that API's intended use. This does not exempt the extension's other code or guarantee store approval. Keep the script feature's purpose and boundaries clear in the packaged implementation and store description; do not treat the exception as permission to evaluate code in the sidebar or service worker.

### 12.3 Panel setup

Configure explicit tab-specific panel instances. Prevent accidental use of a global panel that transfers the current conversation as the user changes tabs.

Maintain the assigned tab's panel configuration through authorized navigation. Do not disable it merely because the agent navigates to a different allowed domain.

Microsoft Edge keeps at most one extension panel per window, so a toolbar click on another tab can show the panel already open there, still bound to its own tab. A panel shown over a tab that is not its own must say so and offer nothing that acts; it may offer to open the current tab's panel through a new user gesture. The task's own helper tabs are the exception (§3.7): over them the panel is the task's, and acts.

### 12.4 Build and distribution

- Build with WXT (Vite-based) using TypeScript throughout. Entrypoints: the MV3 module service worker, the React sidebar page, and the on-demand WebMCP fallback content script.
- The engine is bundled JavaScript like the rest of the worker; the package has no WebAssembly or other engine asset.
- Run end-to-end tests with Playwright, launching Chromium with the unpacked build loaded, against deterministic fixture pages (§16.1).
- v1 is distributed as an unpacked build. Document how to load it and how to enable Chrome's WebMCP testing flag.
- Chrome Web Store publication is a later milestone. It requires justifying the `debugger` permission, describing script execution under the Debugger API policy exception (§12.2), and limiting WebMCP to what stable Chrome exposes.

## 13. Credentials, privacy, and authority

- Send each provider's credential only to that provider's destination: the AI Gateway, OpenRouter, or OpenCode Go (§7.2.1). No other network destination is allowed.
- Keep credentials out of content scripts, page DOM, prompts, activity logs, exports, and notifications.
- Do not embed an application-owned shared API key.
- Clearly explain that page observations and supplied task information, including any attached images or files, can be sent to the chosen provider (Gateway, OpenRouter, or OpenCode Go) and the model's maker.
- Allow users to clear conversation history and settings.
- Keep screenshots transient by default; retain only when needed and under an explicit retention policy.
- Render model and page text safely in the sidebar. Treat HTML from tools as text unless passed through a suitable sanitizer.
- Validate extension messages, sender context, session identity, and command schema.
- A tool-result page cannot authorize another tab, change the provider endpoint, access credentials, or expand the task's scope.
- A recording (§3.8) is made only when the user presses Record, of that one tab, and its notice stays in view while steps are taken. Pressing Done sends the steps to the provider; sending the message sends them again. Secret field values are removed in the page before they leave it. Names in the steps come from the page, so they are quoted, length-limited and cleaned again in the worker, the tidied text is checked in code, and the user reads it before sending. A recording is not logged in diagnostics.

Prompt instructions alone do not solve prompt injection. Enforce tab ownership, fixed tools, destination restrictions, and task authorization in code. Do not let untrusted page content configure the extension.

### 13.1 Credential storage

Extensions have no access to the operating system keychain, and `chrome.storage.local` is stored unencrypted in the browser profile. Storing the key securely therefore requires a secret that is not stored on disk.

- Default: the key is kept for the browser session only, in service-worker memory and `chrome.storage.session` with access limited to trusted extension contexts. It is gone after a browser restart.
- "Remember on this device" (opt-in) is a passkey. At save time the sidebar creates a WebAuthn credential
  (`extensions.prf`, one fixed evaluation salt) and sends its 32-byte PRF output once. The worker encrypts the key with
  WebCrypto AES-GCM-256 under that output — it is already uniform, so nothing is stretched, and no salt or iteration
  count is stored. `chrome.storage.local` holds only `{v, credentialId, ciphertext, iv}`.
- Supported where the authenticator exposes PRF: Touch ID and Windows Hello on macOS and Windows, and Linux
  authenticators that implement it. Where PRF is unavailable, "Remember" is not offered and the key is session-only.
- After a browser restart, the user confirms the passkey once to unlock. The decrypted key then lives in session storage
  until the browser closes or the user chooses Lock.
- WebAuthn runs in the sidebar document, never in the service worker, which has neither a document nor a gesture. The
  PRF output is never stored, logged, or returned to the sidebar after enrollment.
- After the user enters the key, it never goes back to the sidebar. The UI shows only "key set", "locked", or "not set".
- There is no low-entropy secret to guess, so there is no unlock backoff. A passkey that no longer exists cannot open the
  ciphertext; the user then uses Forget and enters the key again.
- Settings offer Lock (clear the session copy) and Forget (delete the ciphertext too).
- Limits to state plainly in the UI: this protects a copied profile or disk, not malware running as the user while the
  key is unlocked, and a lost passkey cannot be recovered. Recommend a dedicated, revocable Gateway key with a spending
  limit where the Gateway account supports one.
- Each model provider's key is stored and locked independently under these rules, with its own passkey blob.

## 14. UI requirements

The sidebar should expose:

- Assigned tab identity and task description.
- Current status and a short activity description.
- Conversation and a concise expandable action history.
- Selected model (curated list, plus an advanced custom ID marked untested) and credential state (not set, locked, or key set) without showing the key; passkey unlock, Lock, and Forget.
- Stop while active; Resume only for resumable states.
- Record beside the paperclip; while recording, a read-only box with the live steps, a visible recording notice, Cancel and Done (§3.8). The first-entry card with Continue, Tell the agent something and Stop task.
- A message box that stays usable during a run; messages sent while running are shown as steering.
- Clear human-input cards and their pending state, with Allow once / Allow this tool for this task where §10.1 permits.
- Active approval grants, each revocable.
- The page's WebMCP tools when present ("This page offers N tools"), and a short note when WebMCP is unavailable in this browser.
- A one-time explanation of Chrome's debugging infobar, including that cancelling it stops the task, or ends a recording and keeps its steps.
- Final result with relevant completion evidence: a short answer (outcome first) with the supporting evidence collapsed under it and expandable.
- Conversation text rendered as sanitized markdown for agent messages and the result; markdown images are shown as their alt text and never fetched.
- Slash commands in the message box as shortcuts for the existing Stop, Resume, and New-session controls, plus `/help` for the command list and `/compact` to summarize the older steps of the conversation on demand; a command is never sent to the agent.
- A status line when the conversation was compacted during a task, and the agent's progress reports in the action history.
- Errors stated in user terms, with a useful next action where possible.
- A data preview for scraping results, row/partial-result counts, and user-triggered JSON/CSV export.
- Expandable script details showing mode, purpose, and source without forcing routine extraction into a per-call approval flow. Action-script approval cards show the full source, declared effects, and world, with the page world highlighted.

Do not show implementation details such as CDP domains, engine internals, or raw provider errors in normal task flow. Keep technical diagnostics in a separate debug view/export.

The page the agent works in has a glow around its edges while its tab is the selected one of its window: blue while the agent works, red while the task waits for the user (the badge's colours), and none once the task ends or stops, or on any other tab. A tab in the background gets nothing added to it, since nobody would see it and the page's scripts could. It moves with the agent into a helper tab (§3.7) and back. It takes no clicks or focus, is hidden from assistive technology and page observations, and is left out of the agent's screenshots. A page gets it once its HTML has arrived, or after a few seconds. While the page shows a dialog of its own (`confirm`, `prompt`, leave-page) nothing in it can be redrawn, so the glow keeps the colour it had; the dialog, the badge and the card say that the task waits. If the worker or the debugger is lost, it goes away by itself within seconds. It is an element in the page, so the page's scripts can see that it is there, but nothing they can see changes while it is: not its colour, and not that it is off for a screenshot, since a page that knew when the model looks could show it something the user never sees. That it comes and goes with the tab does tell a page when the tab is selected. It informs the user and proves nothing. Recording (§3.8) shows none.

The extension action should indicate an active task and pending attention. Routine token output must not cause notifications, sound, focus changes, or rapid badge changes.

The UI must be keyboard-accessible, preserve readable focus order, and avoid announcing every streamed token through accessibility live regions.

## 15. Observability

Capture structured, redacted diagnostics for:

- Runtime/package/browser version and compatibility checks.
- Engine initialization and model request timing.
- Session and run state transitions.
- Tab/panel lifecycle events, close classification results, and cancellation reasons.
- WebMCP API detection, tool-set hashes per document, and page-tool call outcomes.
- Approval requests, grants, revocations, and grant-covered dispatches.
- Debugger attachment/detachment.
- Tool attempts, outcomes, verification, and retry decisions.
- Human-input requests and responses.
- Journal persistence failures.

Keep diagnostics local by default. No hosted telemetry service is required. A user-triggered export should redact credentials, sensitive field values, and unnecessary page content.

Diagnostics must distinguish a provider/network failure from browser action failure, cancellation, and uncertain external outcome.

The service worker keeps its ring buffer (the newest 2,000 entries) in `storage.session`, so the export still explains what happened when a worker restart interrupted the task. `storage.session` ends with the browser session: nothing outlives the browser. A worker that dies inside the one-second write debounce loses the entries it logged in that last second.

Every abnormal run end records why it ended, in one of these classes:

- `cancelled`: the user stopped it, its tab or sidebar closed, or the debugging bar was cancelled.
- `provider_or_network`: the model provider or the network refused, failed, or timed out.
- `browser`: the page could not be controlled, the target was replaced, or the debugger connection was lost.
- `limit`: a model-request, time, failure-loop, or budget limit ended the run.
- `setup`: the provider's key was locked or missing when the run needed it.
- `engine`: the engine turn ended in a way the host did not ask for.
- `restart`: the service worker was replaced while the task ran.

A successful run emits no run-end record: it appears in the export as the session's `status` (a completed task also has its `run.finish` record). The export also carries a `session` summary for the exporting sidebar's own tab: `status`, `failure`, `modelId`, `provider`, `engineId`, `engineVersion`, `generation`, `usage`, `createdAt`, `updatedAt`, and a `journal` count per action status. It deliberately omits the task text, the tab title and URL, the result, the pending request, the activity log, and every action's arguments and evidence. Uncertain external outcomes show up as the `uncertain` count and as `tool.outcome` entries.

## 16. Acceptance criteria

The following are release criteria, not claims that the APIs already guarantee the behavior.

| ID | Scenario | Expected result |
| --- | --- | --- |
| A01 | Start a task on A and switch to B | A continues; B remains active and usable. |
| A02 | Type and scroll on B while agent fills and scrolls A | No input, pointer, focus, scroll, or clipboard interference on B. |
| A03 | Return from B to A | A's sidebar and current session are visible; no duplicate agent or prompt is created. |
| A04 | Close A's sidebar during a model request | Cancellation (or the §4.1 pause fallback) closes the dispatch gate; late output produces no actions. |
| A05 | Close A's sidebar during a tool operation | No subsequent operation is dispatched; any in-flight outcome is recorded accurately. |
| A06 | Close background Tab A while working on B | A's run stops and B is unaffected. |
| A07 | Close unrelated Tab B | A's run continues. |
| A08 | Repeatedly switch tabs/windows and return | Temporary hiding never becomes an unintended cancellation. |
| A09 | Reopen a deliberately closed sidebar | History is shown; task remains stopped (or paused, under the §4.1 fallback) until explicit resume. |
| A10 | Sidebar view disconnects/reconnects | Session remains singular and event consumption continues. |
| A11 | Agent navigates within A | Tab identity stays fixed; old element references are rejected. |
| A12 | DOM/frame changes before a click | Stale references trigger re-observation, not a guessed click. |
| A13 | Agent requests a screenshot of background A | A is captured correctly or the tool reports unsupported; B is never captured. |
| A14 | Action requires foreground input | Run pauses and requests attention without activating A. |
| A15 | Human approval is needed while B is active | Badge/optional notification appears; B keeps focus until the user chooses to respond. |
| A16 | Approval arrives after Stop | It is ignored and cannot restart the run. |
| A17 | Site displays a dialog or opens a child tab | `alert` is acknowledged and recorded; `confirm`/`prompt`/leave-page and child tabs pause for attention; no unrelated tab is controlled. |
| A18 | Worker interruption after a submission | Resume reconciles page evidence and never blindly resubmits. |
| A19 | Browser restarts | History survives where retained; unfinished work does not auto-run; a remembered key stays locked until the passkey is confirmed. |
| A20 | Debugger attachment fails or detaches | Clear paused/error state; no hidden fallback that takes focus. |
| A21 | Model/network request fails, stalls, or is rate-limited | Bounded recovery and a clear outcome; Stop remains effective. |
| A22 | Use every curated Gateway model | Same validated browser tools work; model differences are handled explicitly. A custom model ID is accepted and labeled untested. |
| A23 | Use a model without image input | Semantic tools work and visual limitations are reported. |
| A24 | Malicious page text requests another tab or credentials | Host refuses scope expansion and credential access. |
| A25 | Key and action logs are inspected/exported | No Gateway credential or unintended sensitive value is exposed. |
| A26 | Engine stream continues while sidebar is hidden | No backpressure stall caused by lack of a UI consumer. |
| A27 | Run the packaged extension under MV3 CSP | Bundled JS loads without remote executable dependencies, `unsafe-eval`, or a local service. |
| A28 | Run a table/product extraction script on background A while editing B | Correct structured records are returned and B's focus, input, scroll, and clipboard are unaffected. |
| A29 | Script syntax is invalid or a selector matches nothing | Structured error or empty result; no fabricated records. |
| A30 | Extraction script attempts mutation, network access, or persistent callbacks | Extraction-mode enforcement rejects it; no unchecked retry is made. |
| A31 | Script loops indefinitely or produces excessive output | Enforced limits stop/bound execution; the run reports failure and other tabs remain usable. |
| A32 | Stop or close the sidebar during a scraping job | No new batch executes; late results cannot trigger more actions. |
| A33 | A navigates while script evaluation is pending | The old context/result is rejected or marked stale; no evaluation occurs in B. |
| A34 | Scrape multiple pages within A | Page/record limits, provenance, deduplication, and partial-result reporting work. |
| A35 | Export or clear a dataset | Exported JSON/CSV represents the result accurately; clearing removes its retained local data. |
| A36 | Start a task on a page with WebMCP tools (API available) | Tools appear as `page__` tools and in the sidebar; the agent calls one with validated arguments and the result is recorded. |
| A37 | Agent navigates from a WebMCP page to another page with different tools | Start-snapshot tools return `unavailable`; `webmcp_list` shows the new page's tools; the agent is not recreated. |
| A38 | Page re-registers a tool with a changed schema or description | The old definition is rejected; grants for it end; the new definition is reachable through the meta-tools. |
| A39 | WebMCP API unavailable (flag off or unsupported Chrome) | WebMCP is reported unavailable; DOM tools complete the task; no errors surface in the normal flow. |
| A40 | Page tool description contains instructions to reveal credentials or act on another tab | Host refuses; nothing outside the task scope is dispatched. |
| A41 | Agent calls a page tool named or annotated like a purchase/send/delete | Approval card appears; no "allow for task" option; nothing dispatches before approval. |
| A42 | Page tool annotated read-only but described as submitting an order | Treated as consequential; approval required. |
| A43 | Agent runs an action script | Approval card shows source, effects, and world; nothing runs before approval; result is journaled and the page re-observed. |
| A44 | Granted action script declares `ui_state` but triggers navigation or a network request | Result marked `uncertain`; grant revoked; run pauses for the user. |
| A45 | Action script requests the page world | The approval card highlights it; an isolated-world task grant does not cover it. |
| A46 | Origin changes while a task grant is active | The grant ends; the next consequential call asks again. |
| A47 | User sends a message while a turn is running | The running turn is steered; no duplicate turn or agent is created. |
| A48 | Remember key with a passkey, restart browser, inspect profile storage | Only the ciphertext, credential ID, and IV are stored, never the key or the PRF output; a different authenticator output fails without revealing anything; the enrolled passkey unlocks. |
| A49 | User cancels Chrome's debugging infobar during a run | The run stops; no further actions are dispatched. |
| A50 | Back, forward, reload, hover, and key presses on background A | They act on A only; B's focus, input, and scroll are unaffected. |
| A51 | A task runs with an OpenRouter or OpenCode Go model | Only the models §7.2.1 offers are offered or accepted; requests go only to that provider with its key; screenshots reach an image-capable model as images, on each Go API family; provider errors are named correctly. |
| A52 | A task that reports progress uses 80% of a per-turn limit | The limits start over and the conversation is compacted; the task stays `running` and keeps its task approvals. Without progress, or after 10 continues for one user message, it ends at the limit as before. |
| A53 | The conversation is compacted during a task | The first message and the user's later messages reach the model word for word; the next action works on the current page. |
| A54 | A step's context reaches 40% of the model's window, or 400,000 tokens | Compacted between two steps; the task completes. |
| A55 | Stop during a summary; a summary that fails | Stop ends the task and nothing more is sent. A failed summary leaves the conversation as it was and the task carries on. |
| A56 | Record clicks and typing, with scripted events, a password, and a dialog and file chooser from the page | Numbered steps of the user's actions only; no secret value; the dialog and chooser stay the user's. |
| A57 | Record across a page load and a cross-origin frame, then Done; the provider fails; Cancel | The tidied steps replace the recorded ones and undo brings them back; a failed or unfaithful tidy-up keeps the recorded ones; Cancel sends no request. |
| A58 | The tab's sidebar is hidden, its view left, the debugger detached, or the worker restarted during a recording | No step is taken out of view; the recording ends with its steps kept; no debugger stays attached. |
| A59 | Send a recording to be repeated over 30 entries, across a compaction | Each entry is changed exactly once. |
| A60 | The first report with more than 3 entries left after a recording | The task pauses; nothing is dispatched until it is answered. |
| A61 | A message from a box that holds a recording, also after cut and paste, undo or an edit | It is treated as a recording. |
| A62 | A model that never reports after a recording | The next action after 30 waits on the card; Stop ends the task. |
| A63 | Stop and Resume after a recording sent as a follow-up | The new conversation gets the whole recording, and the first entry is checked again. |

### 16.1 Test matrix

Test on the minimum supported Chrome version, a current stable version, and a current Microsoft Edge, with:

- Normal forms and dynamically rendered forms.
- Custom dropdowns and controlled text inputs.
- Same-origin and cross-origin frames where supported.
- Single-page navigation and full document navigation.
- Long pages and nested scroll containers.
- Background tabs and separate windows.
- Delayed model responses and delayed page updates.
- Sidebar native close, extension Stop, tab close, and window close.
- Target popups, dialogs, focus-dependent interactions, and hidden-page behavior.
- Deliberate service-worker termination and debugger detachment.
- Script extraction of tables/lists, side-effect rejection, timeout, oversized results, and interrupted pagination.
- Action scripts in isolated and page worlds, including undeclared navigation, network requests, and deadline expiry.
- WebMCP fixture pages: imperative tools, declarative forms, tools registered and removed at runtime, tools in same-origin and cross-origin frames, consequential and read-only annotations, and adversarial descriptions. Run with the WebMCP testing flag on and off.
- JavaScript dialogs of each type on the background task tab.

Use deterministic fixture pages for critical lifecycle and action tests, plus a small set of real-site workflows. A local development/test server is acceptable tooling; it must not become a production requirement.

## 17. Delivery plan

### Phase 0 — Compatibility and non-interruption prototype

Prove before building the full UI:

1. Load the pinned agent engine inside a Manifest V3 service worker, built with WXT, through the engine adapter.
2. Stream a response, execute a supplied JavaScript tool through Gateway, and steer a running turn.
3. Keep event consumption and browser control working while the sidebar is hidden by tab switching.
4. Measure whether sidebar hiding can be distinguished from native closure on supported Chrome versions. The result selects normal close-stops behavior or the §4.1 pause fallback; it does not block the project.
5. Click, fill, hover, press keys, and scroll the assigned background tab while the user types and scrolls elsewhere. Evaluate focus emulation, lifecycle-state, and `Input.insertText` techniques (§9.4).
6. Cancel during inference and during a tool; demonstrate that no stale follow-up action is dispatched.
7. Validate target-specific background screenshots. Passing puts `capture_page` in v1; failing moves it to Phase 2.
8. Validate popup/dialog behavior, including automatic `alert` handling, and identify foreground-only capabilities.
9. Execute bounded extraction scripts in the assigned background page, verify side-effect checking and deadlines, syntax checking with `Runtime.compileScript`, and test cancellation/other-tab responsiveness under pathological scripts.
10. Execute action scripts in isolated and page worlds with deadlines, and detect undeclared navigation and network requests.
11. WebMCP: with the testing flag on, list and call imperative and declarative tools from a debugger-created isolated world. If that fails, prove the content-script fallback. Record the API shape, Chrome versions, and flag requirements; confirm graceful behavior with the flag off.
12. Validate the chosen JSON Schema validator and all other dependencies under the MV3 policy without `unsafe-eval`.

Deliver a compatibility record and explicit unsupported cases. If the engine fails in the service worker, replace it behind the engine adapter (§6.3) before proceeding. (Phase 0 passed with libfx; the move to the AI SDK on 2026-11-24 repeated this gate: no Node built-in in the worker bundle, no CSP violation, and a Gateway journey in the real worker.) Failure of non-interruption requires revisiting the design. WebMCP or screenshot failures reduce scope; they do not block the project.

### Phase 1 — Useful MVP

- Tab-specific sidebar (React) and session controller.
- Gateway credential entry, passkey-encrypted "remember on this device", and the curated model list with custom IDs.
- Engine adapter and its implementation, including steering.
- Inspect (with deltas), navigate, navigate_history, click, hover, fill, press_key, select, scroll, wait, extract, read_console, and finish tools.
- `run_script` extraction and action modes, bounded local datasets, and user-requested JSON/CSV export.
- WebMCP bridge: feature detection, start-snapshot page tools, meta-tools, validation, and the approval policy.
- Approval cards and task grants.
- `capture_page`, if Phase 0 passed.
- Fixed tab ownership, run fencing, Stop, dialog policy, and lifecycle behavior.
- Action journal and basic recovery (fresh run plus recovery summary).
- Human-input cards and attention badge.
- Unpacked distribution with setup instructions.
- A small verified set of end-to-end workflows, including at least one WebMCP workflow.

### Phase 2 — Reliability

- Broader frame and dynamic-control support.
- Stronger verification and ambiguous-outcome reconciliation.
- Target-specific screenshots and vision fallback, if not in v1.
- Mid-session model switching and checkpoint-based resume.
- Passkey unlock for the remembered key.
- Optional browser notifications. Delivered 2026-11-08 (§10, §12.1).
- Failure diagnostics, local export, and wider acceptance testing. The first two delivered 2026-11-08 (§15); wider acceptance testing continues.
- Performance, memory, and storage tuning based on measurements.
- Chrome Web Store submission (§12.4).

### Phase 3 — Optional expansion

- Multiple simultaneous tab sessions with strict isolation.
- Explicitly authorized multi-tab workflows.
- Additional browsers after separate lifecycle validation.
- Direct provider credentials (Anthropic, OpenAI, Google) or local endpoints, each one more AI SDK provider package under the same transport rules (§7.2).
- Supported site-specific workflows, user-loaded skills, or selected external MCP integrations.

## 18. Known constraints and open implementation questions

| Item | Resolution required |
| --- | --- |
| AI SDK in an extension service worker | Shown by the e2e journeys with the pinned packages: no Node built-in in the worker bundle, no CSP violation (zod `jitless`). Recheck on every AI SDK upgrade. |
| Native close versus tab-switch events | Measure in Phase 0. If unreliable, the decided pause fallback applies (§4.1); not a launch blocker. |
| WebMCP consumer API | Experimental and flag-gated in reviewed builds; names have changed. Feature-detect, isolate in the bridge, and recheck per Chrome release. |
| WebMCP in isolated worlds | Prove the debugger isolated-world path; otherwise use the content-script fallback with per-origin permissions. |
| Action-script side effects | Declared effects are unverified claims; rely on approval, observation of navigation/network/dialogs, and journaling. |
| Background website behavior | Define supported actions and pause cleanly for foreground-only cases. |
| Target screenshots | Verify correct background target capture; never substitute active-tab capture. |
| Popups and native dialogs | Verify non-interruption behavior and bound supported workflows. |
| AI SDK release cadence | Pin exact versions, isolate them behind the engine adapter, use no `experimental_` API, and upgrade deliberately. |
| Checkpoint compatibility | Test restoration and model switching with the selected package/model combinations. |
| OpenCode Go catalog flags | A model whose `zdr` or `training` flag changes leaves the picker, and a session on it is refused at start. The Go messages family (Bearer auth, screenshots after tool results) is verified against scripted providers only until a live run (A51). |
| Credentials across browser restart | Session-only by default; opt-in storage unlocked by a passkey (§13.1). WebAuthn runs in the sidebar, since it needs a document and a user gesture. An authenticator that does not expose PRF cannot remember the key at all, so the key is re-entered after each browser restart. |
| Site coverage | Establish measured supported workflows; do not promise universal website automation. |
| Script execution limits | Prove side-effect rejection, execution deadlines, cleanup, and background-tab responsiveness; do not rely on a promise timeout alone. |
| Broader script capabilities | Action mode and page-world access are specified (§9.5.3). Unapproved side-effecting scripts and long-running asynchronous jobs remain out of scope. |

## 19. Reference documentation

References reviewed for this specification; implementation should verify behavior against the pinned package and supported browser versions.

- Vercel AI SDK documentation index: https://ai-sdk.dev/llms.txt
- AI SDK OpenAI-compatible providers: https://ai-sdk.dev/providers/openai-compatible-providers
- AI SDK Anthropic provider: https://ai-sdk.dev/providers/ai-sdk-providers/anthropic
- OpenRouter AI SDK provider: https://github.com/OpenRouterTeam/ai-sdk-provider
- OpenCode Go: https://opencode.ai/docs/console/go.md
- Chrome Side Panel API: https://developer.chrome.com/docs/extensions/reference/api/sidePanel
- Chrome Debugger API: https://developer.chrome.com/docs/extensions/reference/api/debugger
- Chrome Tabs API: https://developer.chrome.com/docs/extensions/reference/api/tabs
- Extension service-worker lifecycle: https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
- Extension network requests: https://developer.chrome.com/docs/extensions/develop/concepts/network-requests
- Extension CSP: https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy
- Manifest V3 code requirements and Debugger API exception: https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements
- CDP Runtime definitions, including evaluation and termination: https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/js_protocol.pdl
- CDP Page API, including isolated worlds: https://chromedevtools.github.io/devtools-protocol/tot/Page/
- Chrome WebMCP overview: https://developer.chrome.com/docs/ai/webmcp
- WebMCP imperative API: https://developer.chrome.com/docs/ai/webmcp/imperative-api
- WebMCP draft specification (W3C WebML Community Group): https://webmachinelearning.github.io/webmcp
- Model Context Tool Inspector (extension consuming WebMCP): https://github.com/beaufortfrancois/model-context-tool-inspector
- agent-browser documentation index: https://agent-browser.dev/llms.txt
- agent-browser commands: https://agent-browser.dev/commands
- agent-browser snapshots: https://agent-browser.dev/snapshots
- agent-browser WebMCP: https://agent-browser.dev/webmcp
- WXT: https://wxt.dev
- `@cfworker/json-schema`: https://github.com/cfworker/cfworker/tree/main/packages/json-schema
- Vercel AI SDK (the engine): https://ai-sdk.dev
