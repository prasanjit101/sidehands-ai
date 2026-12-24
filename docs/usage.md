# Using Sidehands AI

A guide for the person using the extension. For how it is built, see [implementation/README.md](implementation/README.md);
for the full reference on install, privacy and limits, see the [README](../README.md).

## What it does

You open a sidebar on a tab and describe a task. The agent works on **that tab only**: it reads the page, clicks, types,
scrolls, navigates, runs small scripts to extract data, and calls tools the page offers (WebMCP). You keep using your
other tabs while it works. It never switches tabs, focuses windows, takes over your mouse, or uses your clipboard.

There is no account and no server. You bring an API key for a model provider, and the extension talks to that provider
directly.

## Before you start

| You need | Notes |
| --- | --- |
| Chrome or Edge **142 or later**, on desktop | The same build runs in both. |
| An API key | Vercel AI Gateway, OpenRouter, or OpenCode Go. See [Choosing a provider](#choosing-a-provider-and-model). |
| The extension loaded | A zip you load in developer mode, or a build from source. See [Install](#install). |

### Install

1. Download `sidehands-ai-<version>-chrome.zip` (Edge: `-edge.zip`) from
   [Releases](https://github.com/prasanjit101/sidehands-ai/releases) and unpack it into a folder you will keep. The browser
   loads the extension from there each time it starts.
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the unpacked folder.
5. Pin **Sidehands AI** from the puzzle-piece menu so its button is always visible.

To build it yourself instead, run `pnpm install` and `pnpm build`, then choose `.output/chrome-mv3` in step 4.

After you rebuild, or replace the folder's contents with a newer version, click the reload icon on the extension's card.
Reloading counts as a browser restart: unfinished tasks become *interrupted* and a session-only key is cleared (see
[Closing things](#closing-the-sidebar-the-tab-or-the-browser)).

## Your first task

1. **Open a normal web page** (`https://…`) in the tab you want worked on. Browser-internal pages such as `chrome://`
   or `edge://` and extension stores are protected by the browser; extensions generally can't debug them.
2. **Click the toolbar button.** The sidebar opens for this tab. Each tab has its own sidebar, so it never follows you to
   a different tab.
3. **Add a key.** Pick the **Model provider**, paste its key into **Connect to …**, and click **Save key**. The field
   clears immediately and the sidebar never shows the key again. Tick **Remember on this device** only if you want the
   key to survive browser restarts; it is then locked with a passkey (Touch ID, Windows Hello, or a security key).
4. **Read "Before your first task"** and click **Got it**. It explains the browser's "started debugging this browser"
   bar (see [below](#the-started-debugging-this-browser-bar)).
5. **Choose a model** (see the next section).
6. **Describe the task** and press **Enter** (**Shift+Enter** for a new line). The button reads **Start**.

The activity log shows each step as the agent works. When it finishes, the sidebar says *Task completed*.

### Reading the answer

The result is a short summary, not an essay: the outcome first, then only what you need (key values, the final URL, a
dataset ID and row count). Anything longer — confirmation text, quoted values, what was checked — sits in the
**Evidence** section under the result; click it to expand. Agent messages and the result render markdown, so lists,
tables and code blocks read normally. Markdown images are shown as their alt text and never fetched.

### Writing good tasks

Say what you want, where, and what "done" looks like. The agent sees the page through an accessibility snapshot, so
use the words that appear on the page.

- *"Find the cheapest plan on this pricing page and tell me what it includes."*
- *"Fill in the contact form with name 'Sam Lee' and email 'sam@example.com', but don't submit it."*
- *"Collect the title, price and rating of every product on this page into a dataset."*
- *"Go to the Billing tab, then summarise the last three invoices."*

Tips:

- Give the values for forms in the task.
- Say **"don't submit"** or **"stop before paying"** when you want to review first. Ordinary clicks and typing run
  without asking; approval cards cover only the cases under [When the agent needs you](#when-the-agent-needs-you).
- For long lists, ask for a **dataset** (see [Collected data](#collected-data-datasets)) rather than a summary.
- If it goes the wrong way, send a message to **steer** it rather than starting over.

### Attach a file

Click the **paperclip** in the message box to attach files to a task, or to a follow-up message in the same session. Each
file shows as a small card above the box — the picture itself for an image, its file icon otherwise — and clicking its
**×** removes it. Sent files stay in the conversation as the same cards, and a screenshot the agent takes appears there
too, small enough to read inline; click it to see it larger, and click again (or press Escape) to close it.

- **Images** (PNG, JPEG, GIF, WebP) are read by the model as images, so the model must be image-capable (see
  [below](#choosing-a-provider-and-model)). A text-only model refuses them.
- **Text files** (`.md`, `.txt`, `.csv`, `.json`, `.yaml`, `.log`, code files and other plain text) are inlined into the
  message for any model.
- **PDFs and other binary files are not supported.** Paste what you need from them, or extract the text first.
- Up to 8 files per message: an image up to 3.5 MB, all images together up to 4.5 MB, a text file up to 40,000
  characters, all text together up to 80,000. Anything refused is explained in the sidebar, and the files stay in the box
  if the message is refused, so nothing has to be picked again.
- Files are sent only with the message they are attached to. They are not shown while **Steering** or **Resuming**, where
  the box takes words only.

### Slash commands

Type `/` in the message box to see the commands:

| Command | What it does |
| --- | --- |
| `/help` | Show the command list. |
| `/new` | Start a new session on this tab (needs no running task). |
| `/stop` | Stop the task running on this tab. |
| `/resume` | Resume a stopped, failed, or interrupted task. |
| `/compact` | Summarize the older steps of the conversation, so the next message costs less. |

A command is never sent to the agent. `/stop` and `/resume` use the session you are looking at, and `/resume` never skips a
pending approval card. **Enter** runs a complete command and completes a unique prefix first (`/st` → `/stop`), and
**Escape** clears a half-typed command while the menu is showing. The send button still follows the message rules, so in a
blocked box a command runs with Enter.

The agent also compacts on its own. Older screenshots lose their images before each step, and a request that would
overflow the model's context cuts older page observations. When the conversation reaches 40% of the model's context (at
most 400,000 tokens; 80,000 for a model whose size is unknown), or a long task carries on past a limit
([below](#limits-worth-knowing)), the older steps are replaced with a summary between two steps, and the log says so.
Your messages stay word for word, as do the last six steps.

`/compact` does the same between turns. It costs one model call, says in the log how many earlier messages it replaced,
and leaves the conversation alone if there is nothing older than the last six steps or the summary fails. `/new` is still
the way to shed context completely.

## Record steps and repeat them

Some routines are easier to show than to describe. Record the routine once, then tell the agent which entries to do it
for. For example, on a list of contacts where each row has an edit form:

1. Open the sidebar on that tab and click **Record steps**, beside the paperclip.
2. Do the routine once: open a contact, change its status, save. The steps appear in the message box as you go. Keep the
   sidebar in view: what you do while it is hidden is not recorded.
3. Click **Done** (or **Cancel** to throw the steps away). The model tidies the steps into something like this:

   ```
   Goal: update a contact's status.
   For each contact:
   1. Click "Edit" in its row
   2. Type "Active" in "Status"
   3. Click button "Save"
   Changes each time: the contact. Might change: the status.
   ```

4. **Read the steps.** Fix anything wrong: they are ordinary text. Cmd/Ctrl+Z brings back the steps as recorded.
5. Type what you want above them, such as *"Do this for every contact marked Waiting."*, and press **Enter**. Nothing runs
   until you send.

The agent takes the steps as an example. It works out the entries from your words, finds each one by its text, checks
that it is not already done, and reports how far it is.

**It pauses after the first one.** When more than 3 entries are left, or it doesn't know how many, the task stops at
**Check the first one**. Look at the page, then **Continue**, **Tell the agent something** (for example what it got
wrong), or **Stop task**. If the agent never reports progress, the same card appears after 30 actions. It appears again
if you **Resume** the task.

**What is recorded:** your clicks, typing, choices in lists, checkboxes and radio buttons, the Enter, Escape and arrow
keys, the addresses you go to, and the name of the row, item or card you clicked in. Text the page shows is part of a
step, a key or code shown beside or on what you click included. If a step does not say which entry it was, add it by
hand.

**What it leaves out**

- The value of a password, one-time code or card field, and of a field whose label looks secret. A row of one-character
  boxes is taken for a code, and a number that looks like a card number is hidden once it is complete. The step says a
  hidden value was typed, and the agent asks you for it. Recognition can miss: a secret it does not recognise is recorded
  as it is, so read the steps.
- Drag, hover, scroll, right-click, double-click, shortcuts, file uploads and what you do in a new tab. Some of these
  leave a *(Not recorded: …)* line, so you can describe the step yourself.
- Other tabs. A recording covers one tab.
- Pages that draw their content as a picture, such as many spreadsheet editors, have no names to record.

**Limits**

- A recording holds up to 4,500 characters. Longer ones say that later steps were left out.
- Names are cut at 80 characters and typed values at 200.
- You can't record while a task runs or while a stopped task can still be resumed (start a **New session**).
- If the tidy-up fails or takes more than 20 seconds, the steps stay as recorded.
- Leaving the conversation view (for example to open **Settings**), picking a provider that has no key, or **Forget key**
  ends the recording and keeps the steps. Closing the
  sidebar or the tab loses them.
- One model request per step, so long lists cost time and money. Each entry is done once if the page shows what is done;
  check the result.

## Choosing a provider and model

Pick the **Model provider** at the top of the sidebar. Each provider has its own key, stored and locked separately. A
session keeps its model, so its provider is locked while a session has a task; start a **New session** to switch.

| Provider | Get a key | Models |
| --- | --- | --- |
| **Vercel AI Gateway** | AI Gateway section of your Vercel dashboard | Five curated models, or **Custom model ID (untested)…** (`provider/model`) |
| **OpenRouter** | openrouter.ai → Settings → Keys (`sk-or-…`) | Every OpenRouter model that accepts **images and text** and supports **tools** (loaded when you choose OpenRouter) |
| **OpenCode Go** | opencode.ai/console → Account → Personal API keys (`oc_sk_…`), in a workspace subscribed to Go | Every Go model that supports **tools**, keeps **no data**, and doesn't **train** on your inputs (text-only ones labeled "(text only)"), charged to your Go allowance; a model your plan doesn't include fails with *refused this request* |

- **Image-capable models** can take screenshots when the agent needs to see the page. **Text-only models** (GLM 5.3,
  OpenCode Go models labeled "(text only)", and any custom Gateway ID) never get screenshots and work from the page
  snapshot alone, which suits most forms and articles but not charts, canvases or visual layouts.
- **"Untested"** means the model hasn't yet passed a run against the real API. OpenRouter models are untested until
  you've tried them, and any custom Gateway ID is; every OpenCode Go model has passed a live run.
- OpenCode Go is meant for coding agents, and its traffic is monitored for abuse. Keep tasks interactive.

**Keys and safety**

- Use a **dedicated key** you can revoke, with a spending limit where the provider offers one.
- Without "Remember", the key lasts until the browser restarts or the extension is reloaded.
- With "Remember", you confirm your passkey (**Unlock with passkey**) after each browser restart. Nothing is typed.
- Saving with Remember creates a passkey for this extension. A lost or deleted passkey cannot be recovered: **Forget key**,
  then paste a fresh key. Replacing or forgetting the key removes the old passkey.
- "Remember" needs an authenticator that supports the WebAuthn PRF extension: Touch ID and Windows Hello on macOS and
  Windows, and Linux authenticators that implement it. Where it is missing, the checkbox is not offered and the key lasts
  until you close the browser.
- A passkey belongs to this extension's ID, so a fresh install, including from the Web Store, enrolls again.
- **Settings → Lock** clears the unlocked copy; **Forget key** deletes the key entirely.
- Never paste a key into the task box or anywhere in a chat: the task text is sent to the model.

## While the task runs

### The sidebar

- **Header:** the tab's title, the status, and **Stop**, **Resume**, **New session**, and **Stop and close** (**Close**
  when idle).
- **Activity log:** every step. Three or more finished steps in a row fold into one line, such as *Ran 6 steps*; click it to
  see them. Script rows expand to show their mode, purpose and full source.
- **Composer:** while the agent works it reads **Steer**, and what you type adjusts the current turn. After the task
  finishes it reads **Send** and starts a follow-up in the same session.
- **Toolbar badge:** `•` while a task runs, `!` when it needs you.
- **Glow around the page:** blue while the agent works in the tab you are looking at, red when it needs you. A tab in the
  background has none. It never takes a click, isn't in the agent's screenshots, and goes away when the task ends or stops.
  While the page shows its own pop-up question it can't turn red; the badge does. A site's own scripts can tell the glow
  is there, but not its colour.

### Using other tabs

Switch away freely. The sidebar hides with the task's tab and the task keeps running. Coming back shows the same session.
Only one task runs across the whole extension at a time; another tab's sidebar shows it and offers **Stop that task**.

### Helper tabs

When a task needs another site, like a lookup or your email, the agent opens it in a new tab in the background, works
there, and comes back. It never switches the tab you're looking at. Its tabs go in a collapsed group named
"Agent · <your task>", at most 5 at a time, and stay open for your follow-up messages.

- The sidebar lists them under **N tabs the agent opened**. **Show** brings one up with the task's sidebar beside it,
  so you can watch each step and **Stop** or redirect the agent from there. **Close all** closes them.
- Looking at a helper tab doesn't interrupt the agent; it keeps working there. It won't close a tab you've looked at,
  in case it holds something of yours. If you navigate it while the agent works there, the task pauses as it would on
  its own tab; if you take it to another page while the agent is elsewhere, it's yours and the agent won't go back.
- The agent never reads or controls your other tabs.

### When the agent needs you

The task pauses and an **attention card** appears (the badge shows `!`) for:

| Card | What it's for |
| --- | --- |
| **Action script** | Shows the purpose, full source, arguments, declared effects and world. Page-world scripts, which run in the page's own JavaScript, are highlighted. |
| **Page tool** | A consequential tool a page offers (WebMCP), with why it needs approval. |
| **Check the first one** | After a recording, the first entry is done. See [Record steps and repeat them](#record-steps-and-repeat-them). |
| **Page dialog** | A `confirm`, `prompt` or leave-page dialog. An `alert` is accepted automatically and recorded. |
| **Popup / new tab** | The page opened one. The browser shows it in front. |
| **File upload** | You choose the file; the agent can't. |
| **Uncertain outcome / manual step** | The agent couldn't confirm an action; check the page, then continue. |
| **Leaving a page you worked on** | The page warns before it is left, and you had used it, so it may hold unsaved input. **Allow once** lets the agent leave it in the background (anything unsaved there is lost); or leave it yourself and confirm. On pages only the agent has used, the warning is removed and the agent leaves without asking. |
| **You navigated** | You moved the task tab yourself, so the task paused. |

Buttons: **Allow once**, **Allow this tool for this task**, **Reject**, **Accept** / **Dismiss**, **I've completed this
step**, **Stop task**.

- **Allow this tool for this task** is offered only for low-risk cases: scripts that run in the isolated world and only
  change UI state or form values, and page tools with no purchase, payment, send, delete or transfer signals.
- Grants appear under **Allowed for this task**, each with **Revoke**. They end when the turn ends, the site changes, or
  the task stops.
- Read the **full source** of any script before allowing it. The model wrote it and the page is untrusted.

**Notifications while you're on another tab.** Turn them on in **Settings → Notify me when a task needs me** and accept
the browser's prompt; untick it to turn them off again. The granted permission is the setting, so there is nothing else
to save.

- The notification says only that a task needs you (*A task needs your attention. Click to open it.*). It never shows
  the page, the card, or your task.
- It appears only while the task's tab is not the active tab of the focused window, and it goes when you answer the card
  or the task stops, whichever comes first.
- **Click it** to bring the browser forward, switch to the task's tab, and open that tab's own sidebar with the card
  waiting. On Edge the sidebar may not open from the notification, because the tab switch finishes slightly later; the
  tab is still activated, and its toolbar button opens the sidebar.
- If nothing appears, check that the browser itself may notify you: macOS **System Settings → Notifications →** your
  browser, or Windows **Settings → System → Notifications**, and that Do Not Disturb or Focus assist is off. The card is
  in the sidebar either way.
- You get one notification each time the task starts needing you (the badge turns `!`). A second card that queues while
  the badge already shows `!`, and a card that appears while you are looking at the task tab, do not notify you later.

### Stop, Resume, New session

- **Stop** ends the task. Nothing more is sent, but anything already sent to the page may have taken effect.
- **Resume** (after a stop, a failure, an interruption, or a pause) starts a **fresh run** from a fresh look at the page,
  with a summary of earlier work. If earlier actions were never confirmed and aren't safe to repeat, a **Recovery
  needed** card lists them first so you can check the page.
- **New session** starts over on this tab, and is also how you change the model.

### Closing the sidebar, the tab, or the browser

| You… | Result |
| --- | --- |
| switch tabs or windows | Task continues. |
| reload the sidebar | Task continues. |
| click **Stop and close** | Task stops and the sidebar closes. |
| close the sidebar with the browser's own close button | The task is held for about a second, then stops or pauses (**Paused: the sidebar was closed**). Reopen to Resume or Stop. |
| close the task's tab or window | Task stops. |
| close any other tab | No effect. |
| navigate the task tab yourself | Task pauses; continuing makes the agent re-read the page. |
| click **Cancel** on the debugging bar | Task stops, or a recording ends and keeps its steps. |
| restart the browser, or reload/update the extension | Unfinished work is marked *interrupted* and never resumes by itself. |

Nothing ever resumes on its own. After a restart the session is under **Earlier sessions**: **Open here**, then **Resume**.

## The "started debugging this browser" bar

While a task is running or you are recording, Chrome and Edge show **"Sidehands AI" started debugging this browser**
with a **Cancel** button. That is how the extension controls the tab (the browser's debugging interface). It attaches only
to the task's tabs while a turn is running, and to a tab you record while you record it, so the bar comes and goes.
**Cancel** stops the task, or ends the recording and keeps its steps.

## Collected data (datasets)

When the agent extracts information, rows go into a named **dataset** stored locally in the extension's own database.
Open **Datasets** in the sidebar to:

- see each dataset's row count, batch count, and **partial** if a limit was hit or the job was interrupted;
- **Preview** it, 25 rows per page;
- **Export JSON** or **Export CSV** (CSV is refused above 500 columns; use JSON);
- **Delete** it.

Columns come out in alphabetical order. Limits: 20,000 rows and 200 batches per dataset, 20 datasets per run. The model
sees only a short preview, never the whole dataset.

## Earlier sessions, settings, and history

- **Earlier sessions** (newest 20) lists sessions no open tab is showing: after a restart, from a closed tab, or replaced
  by New session. **Open here** attaches one to the current tab without resuming it; **Delete** removes it. They are
  deleted automatically after 30 days untouched.
- **Settings** holds the key state, **Lock**, **Forget key**, the **Dark theme** switch (light is the default; it changes
  every open sidebar and is remembered), the privacy note, **Clear history** (this tab's sessions)
  and **Clear all history and settings** (everything not running).
- **Debug** shows the tab, session, run, engine, model, usage and WebMCP status. **Export diagnostics** saves a redacted
  JSON file with no key, field values, task text, page text or URL. Attach it to bug reports.

## Page tools (WebMCP)

Some pages offer their own tools to agents. This is experimental and off by default.

1. Enable `chrome://flags/#enable-webmcp-testing` (Edge: `edge://flags/#enable-webmcp-testing`) and relaunch.
2. Open a secure (`https://` or localhost) page that offers tools.
3. The sidebar then says **This page offers N tools**. Otherwise it says WebMCP isn't available and the agent uses the
   page's regular controls.

Chrome 142 doesn't have WebMCP; it has been verified on Chromium 156. Only tools from the top page and its same-origin
frames are listed.

## Microsoft Edge differences

Everything above applies. Edge's sidebar behaves differently:

- **One sidebar per window.** The first toolbar click on a second tab may show the first tab's sidebar with **This sidebar
  belongs to another tab**. Click **Open the sidebar for this tab**, or the toolbar button again.
- **After switching tabs**, the task tab's sidebar can stay hidden. Click the toolbar button to show it; the task keeps
  running either way.
- **Closing the sidebar pauses** the task rather than stopping it, because Edge doesn't report closes. Reopen it to
  **Resume** or **Stop**, or use **Stop and close**.

## What gets sent where

- **To your chosen provider** (and from it to the model's maker): your task and messages, the tab's URL and title, what
  the agent sees on the page (text and labels, with password and secret-looking field values left out), script source and
  short result previews, page-tool names and results, screenshots (image-capable models only), and any files you attach
  (images, and the text of text files).
- **A recording:** its steps go to your provider when you press **Done**, and again when you send the message that holds
  them. The latest message with a recording is kept with the session and sent with each new conversation in it.
- **Never sent:** other tabs, full datasets, diagnostics, or your key beyond the provider's own authorization header.
- **Stored on your device:** sessions, the activity log, an action journal (fill values are not recorded), and datasets.
  Clear them under **Settings**.

Each task's requests go only to its own provider. The extension has no backend and no analytics.

## Troubleshooting

| You see | Do this |
| --- | --- |
| **Start** is disabled; hint says *Read the note about the browser's debugging bar first* | Click **Got it** on the first-task note. |
| *Choose a model or enter a valid model ID* | Pick a model; for a custom Gateway ID use `provider/model`. |
| *Another task is running. Stop it to start one here.* | Use **Stop that task** (or stop it in its own tab). |
| *The agent can't run in this browser right now* | Open **Debug** for the reason. If the worker failed to start, reload the extension. |
| *… rejected your key* | Check you chose the matching provider and pasted the right key. |
| *… is out of credits or quota* | Top up or switch provider/key. |
| *… refused this request* | The model may not be in your plan, or the content was flagged. Pick another model. |
| *Couldn't load …'s model list* | Check your connection and choose the provider again. |
| *That … model isn't available here* | Its provider no longer offers it in a form the extension supports (OpenRouter: images and tools; OpenCode Go: tools, no data retention, no training). A session from the removed OpenCode Console provider shows this too. Choose another or start a new session. |
| Rate limit (429) or server errors | The turn fails after about a minute of retries. Wait and Resume. |
| Sidebar says *Reconnecting to the extension…* | The service worker restarted. It reconnects by itself. |
| Task is **Interrupted** | Click **Resume**. If a **Recovery needed** card appears, check the page first. |
| The agent can't click or fill something | Pages with cross-site iframes nested more than one level, or unusual widgets, may not work. Do that step yourself and click **I've completed this step**. |
| A file upload | You must choose the file yourself when the card appears. |
| You need to report a problem, or a task ended unexpectedly | Open **Debug → Export diagnostics**. It saves `sidehands-diagnostics-<time>.json` with the extension version, the browser, the engine, a summary of this tab's task (status, failure, model, provider, engine, usage, times, and counted actions) and the diagnostic entries — including `run.end`, which says why the run ended (`cancelled`, `provider_or_network`, `browser`, `limit`, `setup`, `engine`, or `restart`), and the entries saved before a worker restart. It holds no key, typed values, task text, page text or URL. |
| Something else | **Debug → Export diagnostics**, and share the file. |

## Limits worth knowing

- One running task at a time, on its tab plus up to 5 helper tabs it opens itself. It never uses your other tabs.
- Helper tabs stay open if you close the task's tab or restart the browser; close their group yourself.
- Per-turn budget: 30 minutes, 150 model requests, 300 actions. Time spent waiting for you doesn't count.
- A long task that keeps reporting progress carries on past the budget: at 80% of a limit the budget starts over and the
  conversation is summarized, at most 10 times for each message you send. A task that makes no progress stops at the
  limit, and you can Resume.
- A page's own `window.open`, or a leave-page prompt the extension didn't predict, can still bring the tab to the front.
  The task then pauses with a card.
- Resume starts a fresh conversation with a summary; it does not restore the earlier model context.
- OpenRouter and OpenCode Go support is tested against scripted providers, not yet against the live APIs. Run `pnpm test:live`
  with your own keys to check a provider, or try a small task first.
- The native sidebar close button, the debugging bar's **Cancel**, and branded Chrome still need manual verification
  ([acceptance-matrix.md](implementation/acceptance-matrix.md#manual-checks-before-release)).

More detail: [README](../README.md) · [spec.md](../spec.md) · [implementation docs](implementation/README.md).
