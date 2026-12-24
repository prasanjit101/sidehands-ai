# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions below 1.0 are a preview: behaviour can change between minor versions, and the limitations listed in
[README.md](README.md#known-limitations) are real.

## [Unreleased]

## [0.3.0] — 2026-12-24

See when the agent is at work in the tab you are looking at. Still a preview: tested in Chromium and Microsoft Edge 159
with a scripted model, not yet with a live one or in branded Chrome.

### Added

- **A glow around the page the agent works in,** while its tab is in front: blue while it works, red when it needs you, gone
  when the task ends or stops. It never takes a click and is left out of the agent's screenshots. It is an element in the
  page, so a site's own scripts can tell it is there. Tabs in the background have none.

## [0.2.0] — 2026-12-24

Record a routine once and have the agent repeat it. Still a preview: recording and longer tasks are tested in Chromium
and Microsoft Edge 159 with a scripted model, not yet with a live one, so check the first entries of a long repeat.

### Added

- **Record steps and repeat them.** Click **Record steps**, do a routine once in the tab, and click **Done**. Your model
  provider tidies the steps, which land in the message box for you to edit and send with what should change each time.
  When more than 3 entries are left, or it doesn't know how many, the agent stops once after the first so you can check
  it. What you type in a password, one-time code or card field it recognizes is left out
  ([details and limits](docs/usage.md#record-steps-and-repeat-them)).
- **Longer tasks.** A long conversation is summarized while the task runs, and a task that keeps reporting progress gets
  a fresh budget instead of ending at its limits, at most 10 times per message.
- The agent can click a row or entry by its text, and checks what is under the pointer before it clicks.

### Changed

- The privacy policy and store text now match the extension: the agent also works in background tabs it opens itself, a
  remembered key is locked with a passkey, the address of a task's tabs goes to your model provider, and the public model
  lists are read before a task starts.

### Removed

- The extension no longer saves a copy of the model's conversation on your device, and deletes the copies it already
  saved when it updates. Your sessions, activity log, action journal and datasets stay. An older version cannot open
  them after this update.

## [0.1.0] — 2026-12-23

The first public release. An early preview: everything below is implemented and tested, and the checks that need a real
branded Chrome, a real Edge, or a live provider key are still outstanding
([acceptance-matrix.md](docs/implementation/acceptance-matrix.md#manual-checks-before-release)).

### Added

- **A sidebar agent bound to one tab.** `sidePanel` opened from the toolbar for the tab it was opened on; there is no
  global panel. The agent keeps working while you use other tabs, and never brings its tab to the front.
- **Browser control over `chrome.debugger`.** A semantic accessibility snapshot with element refs, click, type, select,
  scroll, hover, key presses, navigation, waits, whole-page and region extraction, and screenshots of the assigned tab.
- **`run_script`, in two modes.** *Extract* mode for scraping, under Chrome's side-effect checker with a deadline;
  *action* mode for multi-step interactions, with the declared effects reviewed by you before it runs.
- **Datasets.** Extraction results collect into named datasets with row and batch counts, preview, and JSON or CSV
  export. 20,000 rows and 200 batches per dataset.
- **WebMCP page tools.** Detection, listing, and calls of tools a page offers, from an isolated world, with risk
  signals and argument validation. Flag-gated and experimental; see [webmcp.md](docs/implementation/webmcp.md).
- **Approvals and task grants.** Attention cards for scripts, consequential page tools, dialogs, popups, uploads,
  uncertain outcomes, and your own navigation. "Allow this tool for this task" for low-risk cases, revocable, and ending
  with the turn or the origin.
- **An action journal and recovery.** Ambiguous actions are listed as **Recovery needed** rather than repeated.
- **Three providers, your own key.** Vercel AI Gateway, OpenRouter, and OpenCode Go, each through its own AI SDK provider
  package with no translation layer. Per-task destination isolation, redirect and cookie refusal.
- **Credential storage.** Session-only by default; **Remember on this device** keeps it encrypted under a WebAuthn
  passkey's PRF output.
- **Helper tabs.** `open_tab`, `switch_tab`, and `close_tab` in a collapsed **Agent · task** tab group, without moving
  your tab. A helper tab you take over becomes yours.
- **Sessions.** Earlier sessions, resume after a stop or interruption, steering messages while the agent works, and
  `/help`, `/new`, `/stop`, `/resume`.
- **Microsoft Edge support**, with the sidebar differences documented and handled.
- **Markdown answers**, image and text-file attachments, a bounded activity log, and a redacted diagnostics export.
- Unit tests (Vitest), a Playwright e2e harness that drives the real extension with a scripted model provider, and an
  opt-in live provider check.
- **Dark theme**, under **Settings → Appearance**. Light stays the default.
- Three or more finished steps in a row fold into one line, which opens to show them. A failed or running step stays
  in view.

### Changed

- **The sidebar has the landing page's look.** Light instead of dark, Reddit Sans (bundled, no remote font), one deep
  green, no capitals, and tints only for a status that is live, waiting or wrong.
- An approval card for an action script states its purpose once.

### Fixed

- A lost connection, a timeout, or a response that broke off ended the task with "The agent engine or the network
  failed." The request is now sent again up to 3 times first, unless an action was already under way.
- A connection that dropped mid-response was reported as the provider refusing the request (HTTP 200).
- A click inside a cross-origin frame, such as an embedded payment form, could be reported as done without reaching it.
- One page tool with an extremely nested schema could hide that page's other WebMCP tools from the agent.
- The data preview's Previous and Next arrows were squeezed to dots.
- Links in Settings used the browser's default colours.

### Known limitations

See [README.md § Known limitations](README.md#known-limitations). The most relevant for a first user:

- One running task at a time, across one tab.
- WebMCP needs a Chromium with the experimental flag on; Chrome 142 does not have it.
- OpenRouter and OpenCode Go have been verified against scripted providers speaking each wire format, not yet against
  the live APIs.
- No web search; PDF and other binary attachments are refused.

[Unreleased]: https://github.com/prasanjit101/sidehands-ai/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/prasanjit101/sidehands-ai/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/prasanjit101/sidehands-ai/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/prasanjit101/sidehands-ai/releases/tag/v0.1.0
