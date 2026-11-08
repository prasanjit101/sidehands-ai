# Gentic Browser AI

A Chrome and Microsoft Edge extension (Manifest V3) that puts an AI agent in a sidebar bound to one tab. You describe a task, and the
agent inspects and operates that tab through `chrome.debugger` (the Chrome DevTools Protocol): it navigates, clicks,
fills forms, scrolls, runs scraping and action scripts, and calls tools the page offers through WebMCP. You can keep
working in other tabs in the meantime. There is no backend: everything runs in the extension, and models are reached
with your own key through Vercel AI Gateway, OpenRouter, or OpenCode Console. [`spec.md`](spec.md) is the specification;
[`docs/implementation/`](docs/implementation/README.md) documents how it is built.

## Requirements

- Desktop Chrome 142 or later, or Microsoft Edge 142 or later (the manifest sets `minimum_chrome_version: 142`, which
  Edge reads as its own version). Edge's sidebar works a little differently; see
  [Microsoft Edge](#microsoft-edge). The agent engine also needs
  JavaScript Promise Integration (JSPI) in the service worker; if it is missing, the sidebar shows a banner and won't
  start tasks.
- An API key for at least one model provider: Vercel AI Gateway, OpenRouter, or OpenCode Console.
- To build: Node.js and pnpm (the repo pins `pnpm@12.4.1` in `package.json`; development used Node 25).

## Build and load

```sh
pnpm install   # also runs `wxt prepare`
pnpm build     # writes .output/chrome-mv3/
```

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select `.output/chrome-mv3`.
4. Optionally pin **Gentic Browser AI** to the toolbar.

In Microsoft Edge, use the same `.output/chrome-mv3` folder: open `edge://extensions`, turn on **Developer mode**,
and click **Load unpacked**.

After a rebuild, click the reload icon on the extension's card. Reloading or updating the extension clears its
session storage, so the extension treats it like a browser restart (see
[below](#closing-the-sidebar-the-tab-or-the-browser)).

The extension asks for `sidePanel`, `debugger`, `storage`, and `tabs`, plus host access to the three model providers
only: `https://ai-gateway.vercel.sh/*`, `https://openrouter.ai/*`, and `https://opencode.ai/*`.
It has no content scripts and no access to other sites' storage.

## Enabling WebMCP (optional)

WebMCP lets a page offer its own tools to agents. It is experimental and behind a flag. Chrome 142 doesn't have it, and
it has been verified only on Chromium 156 (Chrome for Testing). To turn it on, use either of these:

- `chrome://flags/#enable-webmcp-testing` (in Edge, `edge://flags/#enable-webmcp-testing`) → **Enabled**, then
  relaunch.
- Start Chrome with `--enable-features=WebMCP,WebMCPTesting`. The e2e harness uses this; `tests/e2e/README.md` lists
  it as equivalent to the flag above.

The extension looks for `document.modelContext` (and the older `navigator.modelContext` and
`navigator.modelContextTesting` shapes) from its own isolated world. Pages must be secure contexts (https or
localhost). When page tools are found, the sidebar shows "This page offers N tools". Otherwise it says WebMCP isn't
available and the agent uses the page's regular controls. Only tools from the top page and its same-origin frames are
listed (spec §9.6, [webmcp.md](docs/implementation/webmcp.md)).

## Model providers

Choose the **Model provider** at the top of the sidebar. Each provider has its own key, stored and locked separately.
A session keeps its model, and so its provider.

| Provider | Key | Models offered |
| --- | --- | --- |
| **Vercel AI Gateway** | From the AI Gateway section of your Vercel dashboard | Five curated models, or any Gateway model ID (untested) |
| **OpenRouter** | openrouter.ai → Settings → Keys (`sk-or-…`) | Every OpenRouter model that takes **image and text** input and supports **tools**, loaded from OpenRouter's model list. Text-only and tool-less models are not offered. |
| **OpenCode Console** | A Console API key (`oc_sk-…`, from opencode.ai/console → Account) | Console models that take **image and text** input, support **tools**, and speak chat completions, minus free-tier ones (Console refuses those outside OpenCode). Billed to your workspace credits. |
| **OpenCode Go** | The same kind of key, from a workspace subscribed to Go | The same list; requests count against your Go allowance instead. A model your plan doesn't include fails with a "not in your plan" message. |

How OpenRouter and OpenCode work:

- The agent engine only speaks the AI Gateway's protocol. For these providers, the extension translates each request
  to the provider's OpenAI-compatible chat API, and the reply back
  ([providers.md](docs/implementation/providers.md)).
- Their models are marked "untested" until they have passed a run against the real API.
- OpenCode Go is meant for coding agents, and its traffic is monitored for abuse.

Use a dedicated key you can revoke, with a spending limit where the provider supports one. Paste it into **Connect to
…** and click **Save key**. The field clears straight away, and the sidebar never shows the key again: it only knows
whether a key is set, locked, or not set (spec §13.1).

**Checking a provider with your own key.** `pnpm test:live` runs the real engine against the real API:

- It needs `OPENROUTER_API_KEY` and/or `OPENCODE_API_KEY` exported in your shell. `OPENROUTER_MODEL`, `OPENCODE_MODEL`,
  and `OPENCODE_GO=1` are optional.
- It checks that a tool call round trip works and that the model can see an image a tool returned.
- It makes a few small, paid requests. The key is sent only to its own provider.

| Mode | Where the key lives | Lifetime |
| --- | --- | --- |
| Default (session only) | Service-worker memory and `chrome.storage.session`, limited to trusted extension contexts | Survives the service worker restarting. Gone when the browser restarts or the extension is reloaded, updated, or disabled. |
| **Remember on this device** | `chrome.storage.local` holds only `{v, ciphertext, salt, iv, iterations}`: AES-GCM-256 under a key derived from your passphrase with PBKDF2-SHA-256 at 600,000 iterations, with a random salt and IV | Until you click Forget. After each browser restart, the sidebar asks for the passphrase (**Unlock**). |

- The passphrase must be 8–1024 characters. A wrong one gives a generic error. The first three wrong tries are free;
  after that, each failure adds a growing wait (1 s, 2 s, … up to 5 minutes).
- Limits, as the sidebar also states: encryption protects a copied profile or disk, not malware running as you while
  the key is unlocked. Anyone who can copy the profile can guess passphrases offline, because the delay only applies
  in the sidebar. A tampered ciphertext looks like a wrong passphrase; use Forget and enter the key again.
- **Settings → Lock** clears the unlocked copy, and the remembered key stays encrypted. **Forget key** deletes both.

Details: [persistence-and-credentials.md](docs/implementation/persistence-and-credentials.md).

## Using it

1. **Open the sidebar on the tab you want worked on** (tab A) by clicking the toolbar button. Each tab has its own
   sidebar; there is no global panel (spec §12.3).
2. **First task only:** read **Before your first task** (about the browser's debugging bar, below) and click **Got it**.
3. **Pick a provider and a model** ([Model providers](#model-providers)). For the Gateway, **Custom model ID
   (untested)…** accepts any `provider/model` ID. A session keeps its model; to change it, start a **New session**.
   Text-only models (GLM 5.3, and any custom Gateway ID) never get screenshots.
4. **Describe the task** and press Enter. The agent attaches to tab A, looks at the page, and works step by step. The
   activity log shows each step; script rows expand to show their mode, purpose, and source. Use the **paperclip** to
   attach images (PNG, JPEG, GIF, WebP) or text files (md, csv, json, txt, code, …); PDF and other binary files are not
   supported ([details](docs/usage.md#attach-a-file)). The result is a short summary with its evidence collapsed under it,
   and agent messages render markdown ([how to read it](docs/usage.md#reading-the-answer)).
5. **Switch tabs freely.** A's sidebar hides with A and the task keeps running. The agent never brings A to the front,
   never uses the clipboard, and never sends input to other tabs. The toolbar badge shows `•` while a task runs and
   `!` when it needs you. Go back to A to answer.
6. **Messages.** A message sent while the agent works steers the current turn. After the task completes, a message is
   a follow-up in the same session. Type `/` for the command menu: `/help`, `/new`, `/stop`, `/resume`.
7. **Attention cards.** The task pauses, and A stays in the background, for:
   - an action script: purpose, full source, args, declared effects, and world (page-world scripts are highlighted);
   - a consequential page tool;
   - a `confirm`, `prompt`, or leave-page dialog (an `alert` is accepted automatically and recorded);
   - a popup or new tab the page opened;
   - a file upload;
   - an uncertain outcome;
   - your own navigation of tab A.

   The buttons are some of: **Allow once**, **Allow this tool for this task**, **Reject**, **Accept**/**Dismiss**,
   **I've completed this step**, **Stop task**. "Allow this tool for this task" is offered only for low-risk cases:
   isolated-world scripts that only change UI state or form values, and page tools without purchase, payment, send,
   delete, or transfer signals. Grants appear under **Allowed for this task**, each with Revoke. They end when the
   turn ends, the origin changes, or the task stops.
8. **Stop and Resume.** Stop ends the task: nothing more is dispatched, but anything already sent may have taken
   effect. Resume (for stopped, failed, or interrupted tasks, or a task paused because the sidebar closed) starts a
   fresh run from a fresh look at the page, with a summary of the earlier work. If some actions before the stop were
   never confirmed and aren't safe to repeat, a **Recovery needed** card lists them first, so you can check the page.
   **New session** starts over on this tab.
9. **One task at a time** across the extension. Another tab's sidebar shows the running task and offers
   **Stop that task**.
10. **Earlier sessions.** Sessions that no open tab shows are listed under **Earlier sessions** (newest 20): those from
    before a browser restart, from a closed tab, or replaced by New session. **Open here** attaches one to this tab
    without resuming it; use Resume afterwards. **Delete** removes it. Such sessions are deleted at startup once they
    have been untouched for 30 days.
11. **Datasets.** Extraction results go into named datasets kept locally in IndexedDB.
    - Each shows its row count, its batch count, and "partial" if it hit a limit or the job was interrupted.
    - **Preview** shows 25 rows per page. **Export JSON** and **Export CSV** download the dataset. A CSV wider than 500
      columns is refused; use JSON. **Delete** removes the dataset.
    - Columns come out in alphabetical order, because `chrome.debugger` sorts object keys.
    - Limits: 20,000 rows and 200 batches per dataset, 20 datasets per run. The model sees only a bounded preview.
12. **Settings.** These hold the key state, Lock, Forget, the privacy note, and two clearing options:
    - **Clear history**: this tab's sessions.
    - **Clear all history and settings**: every session that is not running, from every browser lifetime, plus
      preferences.
13. **Debug.** This section shows the tab, session, run, engine, model, usage, and WebMCP status. **Export diagnostics**
    saves a redacted JSON file, with no key, field values, or page text.

## Closing the sidebar, the tab, or the browser

This is the implemented behaviour ([controller-and-background.md](docs/implementation/controller-and-background.md),
spec §3.4, §4, §4.1):

| You… | What happens |
| --- | --- |
| switch to another tab or window | The task continues. Coming back shows the same session; nothing is created or resent. |
| reload the sidebar, or it reconnects | The task continues. |
| click **Stop and close** in the header | The task stops and the sidebar closes. |
| close A's sidebar with the browser's close button | New actions are held while the worker classifies the close (about 1 s). A close Chrome reports for A (`sidePanel.onClosed`) stops the task. A close it can't classify pauses the task with **Paused: the sidebar was closed**. Reopen the sidebar to choose Resume or Stop. |
| reopen a closed sidebar | The history is shown. A stopped task stays stopped until you click Resume. |
| close tab A (even in the background), or its window | The task stops. |
| close any other tab | No effect. |
| navigate tab A yourself during a task | The task pauses (**The tab was navigated**). Continuing makes the agent look at the page again. |
| click **Cancel** on the debugging bar | The task stops ("Stopped: you cancelled the browser's debugging bar."). |
| lose the debugger connection some other way | The task is marked interrupted; use Resume. |
| have the browser stop the extension's service worker mid-task | The task is marked interrupted and nothing runs on its own; use Resume. |
| restart the browser, or reload or update the extension | Unfinished work is marked interrupted and never resumes on its own. Tab ids don't survive a restart, so the session appears under **Earlier sessions**: Open here, then Resume. A session-only key is gone; a remembered key stays locked until you enter the passphrase. |

The native close button has been exercised only through `chrome.sidePanel.close()`, because automation can't press it.
Either outcome, stop or pause, holds back further actions. Edge never reports a sidebar close, so there closing the
sidebar while it shows its own tab pauses the task ([Microsoft Edge](#microsoft-edge)).

## The "started debugging this browser" bar

Chrome and Edge show **"Gentic Browser AI" started debugging this browser**, with a Cancel button, whenever an extension uses
`chrome.debugger`. The extension attaches only to the task tab, and only while a turn is running. It detaches when the
task is idle or ends, so the bar comes and goes. Clicking **Cancel** stops the task. The sidebar explains this once,
before your first task.

A page the agent works on can still open a new tab or window itself (`window.open` from a click handler). The browser
shows that tab in front, and the task pauses until you continue it.

## Microsoft Edge

The same build runs in Edge 142 or later: tools, scripts, datasets, WebMCP (with `edge://flags/#enable-webmcp-testing`)
and the debugging bar work as in Chrome. Edge's sidebar is the difference
([edge-support.md](docs/implementation/edge-support.md)):

- **One sidebar per window.** If another tab's sidebar is open in the window, the first toolbar click on a new tab can
  show that other sidebar. It then says **This sidebar belongs to another tab** and has no controls. Click **Open the
  sidebar for this tab**, or the toolbar button again.
- **Coming back to the task tab** may leave its sidebar hidden. Click the toolbar button to show it; the task keeps
  running either way.
- **Closing the sidebar pauses the task** instead of stopping it, because Edge doesn't report sidebar closes. Reopen
  it to Resume or Stop, or use **Stop and close** to stop in one step. Closing a sidebar that is showing the "belongs
  to another tab" notice leaves its task running.

## Privacy

- **No backend, no analytics.** The only network destinations are the model providers. Each task's requests go
  to its own provider only, so a key never reaches another provider. The extension's CSP (`connect-src`) and a fetch
  wrapper enforce this; the wrapper refuses other hosts, redirects, and cookies. OpenRouter's model list is fetched
  from openrouter.ai without a key.
- **What goes to the chosen provider** (Gateway, OpenRouter, or OpenCode), and from it to the model's maker:
  - your task and messages;
  - instructions that include tab A's URL and title;
  - observations of tab A: the accessibility snapshot with page text and labels (password and secret-looking field
    values are left out), extracted text, and console messages (redacted, URL queries stripped);
  - script source and bounded result previews (at most 8 KiB per batch);
  - WebMCP tool names, descriptions, and results;
  - screenshots of tab A (only for image-capable models, when the agent calls `capture_page`);
  - any files you attach: images, and the text of text files;
  - recovery summaries.

  The key is sent only as the request's authorization.
- **Not sent:** other tabs, full datasets (they stay local), diagnostics, and the key inside any prompt or log.
- **Stored locally,** in the extension's own IndexedDB rather than any website's storage: sessions, the activity log,
  the action journal (fill values and secret-named arguments are not recorded), datasets, and the latest conversation
  checkpoint per session. Preferences go in `chrome.storage.local`. Clear them with Clear history, Clear all, Delete,
  or the 30-day retention.
- Page text and page-tool descriptions are treated as untrusted. Tab ownership, the tool set, approvals, and network
  destinations are enforced in code, not by the prompt (spec §13).

## Known limitations

- One running task at a time, bound to one tab. There are no multi-tab workflows (spec §2.1).
- The browser can still bring tab A to the front in cases the extension can't prevent. One is a page's own `window.open`;
  the run then pauses with a popup card. The other is a leave-page (`beforeunload`) prompt the host didn't predict:
  - `select_option` or `set_checked` whose change handler navigates;
  - a click handler that sets `location`;
  - an action script that doesn't declare `navigate`/`submit`;
  - a page tool with no risk signals.

  These are deliberate trade-offs (`tools.md`).
- The leave-page guard is conservative. On pages with dirty-form guards, a submit or link click becomes a manual step
  for you.
- File uploads need you: the file chooser is intercepted on the main frame only. A popup opened without a user gesture,
  on a site you allowed to open popups, is not detected.
- Pointer actions reach one level of cross-site iframes; nested ones are not interactable.
- Extraction scripts run under Chrome's side-effect checker. It also rejects some harmless APIs (`closest`, `matches`,
  `new URL`, `document.createElement`), and the agent is told this.
- After you delete a dataset, the bounded preview the model already saw stays in that session's conversation and
  checkpoint until you clear the session's history.
- Resume starts a fresh conversation with a summary. There is no checkpoint-based resume yet (Phase 2).
- Budgets per turn: 30 minutes, 150 model requests, 300 actions. A Gateway that keeps returning 429 or 5xx fails the
  turn after about 60 s, and `Retry-After` is ignored.
- WebMCP is flag-gated and absent from Chrome 142. Cross-site iframe tools are not listed. Page tools (`page__…`)
  carry no stated purpose, so only their name, description, schema, and annotations decide whether they need approval.
- Edge's sidebar costs an extra click on a second tab, may stay hidden after a tab switch, and pauses rather than
  stops when closed ([Microsoft Edge](#microsoft-edge)).
- OpenRouter and OpenCode requests are translated from the AI Gateway protocol. The translation is tested against
  captured engine traffic and scripted providers, not yet against the live APIs (run `pnpm test:live` with a key). An
  error mid-stream, or one a provider streams after output began, makes the engine retry and then end the task.
- Attachments are images and text files only. PDF and other binary formats have no reader here, so they are refused
  rather than guessed at.
- There is no web search. fx's `web_search` runs through AI Gateway/Exa and is a paid feature; the agent works from the
  tab and the pages it navigates to.
- Nothing has run against the real Gateway yet: the curated models are untested with real providers (acceptance A22).
  Testing so far is headless Chromium 156, Chrome for Testing 142, and Edge 155. The native sidebar close button, the
  infobar's Cancel, and branded Chrome still need manual checks
  ([acceptance-matrix.md](docs/implementation/acceptance-matrix.md#manual-checks-before-release)).

Each module doc ends with its own list of limitations.

## Development

| Script | What it does |
| --- | --- |
| `pnpm dev` | WXT dev mode with hot reload; WXT opens a browser with the extension loaded |
| `pnpm build` | Production build to `.output/chrome-mv3/` |
| `pnpm zip` | Build and package a distributable zip |
| `pnpm compile` | Type-check (`tsc --noEmit`) |
| `pnpm test` | Unit tests (Vitest, `tests/unit/`). `fx-engine.test.ts` runs the real libfx WASM core and is skipped on a Node without JSPI. |
| `pnpm test:e2e` | `wxt build --mode e2e` (same code, output `.output/chrome-mv3-e2e/`), then Playwright (`tests/e2e/`) |
| `pnpm test:live` | Opt-in live provider checks (`tests/live/`); needs `OPENROUTER_API_KEY` and/or `OPENCODE_API_KEY` ([Model providers](#model-providers)) |

The first time on a machine, run `pnpm exec playwright install chromium`.

**How e2e works without a key.** Playwright launches Chrome for Testing with the unpacked build loaded; branded Chrome
137+ ignores `--load-extension`. It serves deterministic fixture pages from a loopback server and runs two projects:
`default`, and `webmcp-flag` for the `@webmcp` tests. The model is a scripted Gateway stub (`tests/e2e/gateway-stub.ts`):
- It replaces `fetch` inside the extension's service worker, so the extension's code is unchanged.
- A model-list request gets a small catalog.
- Each Gateway POST is held until the test script, running in Node, answers it with AI SDK stream parts or an HTTP
  error. The script can read the request (for example, to find an element ref in the last snapshot) and can hold a
  reply open to test Stop and steering.

No key or network is involved. Useful variables:

- `HEADED=1` shows the browser.
- `WEBMCP=1` turns the flag on in `default`.
- `CHROME_PATH` selects another binary, for example Chrome for Testing 142 or Microsoft Edge
  (`/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`; Edge still accepts `--load-extension`).

See [tests/e2e/README.md](tests/e2e/README.md) for the harness, the fixtures, the Phase 0 results, and journey
coverage.

## Documentation

- [docs/usage.md](docs/usage.md): how to use the extension, from install to troubleshooting.
- [spec.md](spec.md): product and technical specification (the source of truth).
- [docs/implementation/README.md](docs/implementation/README.md): index of the implementation docs, in reading order.
- [docs/implementation/acceptance-matrix.md](docs/implementation/acceptance-matrix.md): status of acceptance criteria
  A01–A50, the Phase 0 summary, and the manual checks before release.
- [tests/e2e/README.md](tests/e2e/README.md): e2e harness, fixtures, Phase 0 measurements, and journeys.
