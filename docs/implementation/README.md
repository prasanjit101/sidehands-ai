# Implementation docs

These documents describe how v1 (spec §17 Phase 0 and Phase 1) is built. [`spec.md`](../../spec.md) remains the source
of truth for behaviour. Where a module doc and [00-architecture.md](00-architecture.md) differ, the module doc wins.
The docs are listed in reading order: start with the module map, then go top-down from the service worker to the leaf
modules, the UI, and testing.

| # | Doc | What it covers |
| --- | --- | --- |
| 1 | [00-architecture.md](00-architecture.md) | Layout, conventions, and the exported contract of every module (start here) |
| 2 | [controller-and-background.md](controller-and-background.md) | Covers the service worker and `SessionController`: <ul><li>runs, fencing, and the dispatch gate</li><li>attention cards and attention notices</li><li>steering</li><li>sidebar/tab/debugger lifecycle</li><li>recovery</li><li>earlier sessions and retention</li><li>datasets</li><li>the badge</li><li>diagnostics persistence and run-end causes</li></ul> |
| 3 | [session-state-lifecycle-grants.md](session-state-lifecycle-grants.md) | Pure session logic: the status machine (§8.2), the sidebar hide-versus-close classifier (§4.1), and task-grant coverage rules (§10.1) |
| 4 | [engine.md](engine.md) | Engine layer: <ul><li>the AI SDK adapter behind `AgentEngine`: the host-owned loop, steering, screenshots, compaction, errors and retries</li><li>the destination-restricted fetch (one provider origin, timeouts, idle timer)</li><li>curated models and image support</li><li>the system instructions</li></ul> |
| 5 | [tools.md](tools.md) | The host tool layer: validation, run fence, approvals, journaling, `run_script` and WebMCP wiring, and how outcomes are settled |
| 6 | [cdp-driver-snapshot-actions.md](cdp-driver-snapshot-actions.md) | The `chrome.debugger` driver (epochs, dialogs, popups, file choosers, detach), semantic snapshot and element refs, and the verified actions |
| 7 | [phase0-adjustments.md](phase0-adjustments.md) | What the Phase 0 probes changed in the leaf modules: the leave-page guard, refusing new tabs from clicks and keys, and instruction updates |
| 8 | [script-runner-and-datasets.md](script-runner-and-datasets.md) | `run_script` extraction and action modes, side-effect checking, deadlines, and CSV/JSON export |
| 9 | [webmcp.md](webmcp.md) | WebMCP detection, listing, and calls from an isolated world; risk signals, argument validation, and untrusted metadata |
| 10 | [persistence-and-credentials.md](persistence-and-credentials.md) | IndexedDB store, prefs, the browser-lifetime id, the diagnostics ring in `storage.session`, and the Gateway key vault (session-only and passkey-encrypted) |
| 11 | [sidepanel-ui.md](sidepanel-ui.md) | The React sidebar: port client, composer (attachments and slash commands), markdown rendering, attention and approval cards, datasets, earlier sessions, settings (including the notifications toggle), and debug |
| 12 | [testing-and-phase0.md](testing-and-phase0.md) | Playwright harness, fixture site, and the Phase 0 platform probes (P1–P12) |
| 13 | [acceptance-matrix.md](acceptance-matrix.md) | Status of A01–A50 with test evidence, the Phase 0 compatibility summary, and the manual checks before release |
| 14 | [edge-support.md](edge-support.md) | Microsoft Edge: what runs unchanged, the measured sidebar differences (no close events, one panel per window), the "belongs to another tab" notice, Edge test runs, and manual checks |
| 15 | [providers.md](providers.md) | AI Gateway, OpenRouter and OpenCode Go: the AI SDK package and settings per provider, which models are offered and why (OpenRouter: image + text in, tools; Go: tools, zero data retention, no training, chat completions or Anthropic messages), keys and network isolation per provider, error mapping, tests, and what needs a real key |

Outside this folder:

- [`tests/e2e/README.md`](../../tests/e2e/README.md) has the measured Phase 0 results, the journey list (J1–J28b), and
  the latest e2e results.
- [`README.md`](../../README.md) covers setup and usage for people running the extension.

## Recent additions beyond the phase plan

The sidebar now renders agent text as sanitized markdown, asks the model for a short final answer with its evidence
collapsed, accepts user attachments, and offers `/help`, `/new`, `/stop`, `/resume` in the composer. The module docs cover
each: [sidepanel-ui.md](sidepanel-ui.md) (markdown, slash commands, attachments, the result card),
[engine.md](engine.md) (prompt blocks and images), [tools.md](tools.md) (the `finish` contract), and
[00-architecture.md](00-architecture.md) (`lib/agent/attachments.ts`). `spec.md` §7.7 records the attachment rules, and
§14 the markdown, compact-result and slash-command requirements.

Deliberately not included:

- **Web search.** Provider-run search tools are paid features, so the extension does not offer one. The agent works
  from the tab and the pages it navigates to.
- **PDF and other binary attachments.** The engine sends images and text; the extension does not guess at binary
  formats, so those files are refused in the sidebar with a message.
