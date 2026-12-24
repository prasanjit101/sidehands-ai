# Microsoft Edge support

Edge is Chromium-based, and the same build runs in it unchanged. What differs is Edge's sidebar, which implements
`chrome.sidePanel` differently from Chrome. This doc records what was measured, what the product does about it, and
what still needs a person to check.

Measured on 2026-10-12 with Microsoft Edge 155.0.4283.45 on macOS, headless and headed, through the e2e harness
(`CHROME_PATH` pointing at Edge). Chromium 156.0.8078.4 was the comparison.

Edge 159.0.4402.72 (macOS, headless) was run through the full suite on 2026-12-24. There E2 is gone: the first toolbar
click on tab B opens B's own panel, and A's stays, hidden, as in Chrome. The product still handles E2 for older versions.

## What is the same

- **One build.** `.output/chrome-mv3` loads in Edge as is. `wxt build -b edge` produces a byte-identical manifest, so
  there is no separate Edge build. `minimum_chrome_version: 142` means Edge 142, because Edge's major version follows
  Chromium's.
- **Browser control.** `chrome.debugger` and CDP work on background tabs as in Chrome. This covers:
  - snapshots, clicks, fills, keys, scrolling, and history;
  - dialogs, popups, and file choosers;
  - the side-effect checker for extraction scripts (same accept/reject matrix as Chromium 156);
  - action scripts.
- **WebMCP.** Edge 155 contains the `enable-webmcp-testing` flag (`edge://flags/#enable-webmcp-testing`). With
  `--enable-features=WebMCP,WebMCPTesting`, every `@webmcp` test passes.
- **Engine and network.** The agent engine, the destination-restricted fetch, `chrome.storage`, and IndexedDB behave
  the same, with the AI SDK engine too (Edge 159, 2026-12-24).
- **Extension URLs.** Edge displays extension pages as `extension://…`, but the scheme the APIs see is still
  `chrome-extension://`. Port-sender checks (`panelPortTabId`) work unchanged.
- **The debugging bar.** Edge shows the same "started debugging this browser" bar, and its Cancel detaches with
  `canceled_by_user`.

## Sidebar differences and how the product handles them

| # | Behaviour | Chrome | Edge 155 | Product |
| --- | --- | --- | --- | --- |
| E1 | `sidePanel.onOpened` / `onClosed` | Fired | Never fired (listeners register without error) | Edge cannot classify a close. Closing A's showing sidebar during a run takes the spec §4.1 fallback: the run pauses with "The sidebar was closed, so the task paused." and dispatches nothing. Reopening offers Resume and Stop (J14e). Stop, closing the tab, and the bar's Cancel still stop. |
| E2 | Panels per window | One per tab; hidden panels coexist | At most one per window. While one is live, `open()` for another tab resolves without opening it. The first toolbar click on tab B reloads the panel already in the window (A's) and shows it over B. A second click replaces it with B's. | A sidebar shown over a tab that is not its own shows **This sidebar belongs to another tab** and an **Open the sidebar for this tab** button instead of its UI (`useShownOver` in `App.tsx`; J26). The check runs when the panel becomes visible and on every tab activation; once it completes, nothing in the sidebar can act, so a task typed there can't land on the wrong tab. The button runs the second open inside its own click gesture. The UI underneath stays mounted (hidden, inert), so a short-lived wrong result can't lose a draft or card state. Edge's reload loses A's unsent text anyway. |
| E3 | `open({tabId})` for a background tab | Opens it (shown when the tab is activated) | Does nothing unless the tab is the active tab of its window | None needed: the toolbar click is always on the active tab. The harness's launcher page gets its own window on Edge (`clickToolbarButton`); on Chrome it stays a tab. |
| E4 | Returning to a tab whose panel was hidden | The same document is shown again | The document stays hidden ([Edge issue #142](https://github.com/microsoft/MicrosoftEdge-Extensions/issues/142)) in the headless and headed J14 flows. In one headed sequence, a panel whose document had been replaced was recreated on return. | The task is unaffected. Click the toolbar button again to show the sidebar. |
| E5 | `sidePanel.close({tabId})` | Closes that tab's panel | Resolves but does nothing for a background tab, and for a panel left hidden by E4. Works on a showing panel. | The product only calls it for **Stop and close**, which runs from the showing sidebar. |
| E6 | Closing a tab whose panel is hidden | The panel goes with the tab | The panel document outlives its tab. `close`, `setOptions`, global enable/disable, and `window.close()` don't remove it. In that window, `open()` for another tab then resolves without opening anything. | See "Leftover sidebar" below. |
| E7 | Moving the task tab to another window while its panel shows | The panel moves with the tab | The panel stays behind in the old window, hidden (probe, 2026-10-12) | None needed: a hidden panel can't act. |

E1 and E2 are covered by tests (J14e, J26); the harness avoids E3 rather than asserting it. E4 to E7 come from probes
kept out of the suite, because they record Edge bugs rather than product behaviour.

### Leftover sidebar (E6)

A leftover sidebar belongs to a closed tab. When the toolbar is clicked on another tab in that window, Edge shows the
leftover over that tab. The leftover then shows the E2 notice: its own tab is gone, so it reads "Its tab was closed."
and takes the active tab from the panel's own window (`windows.getCurrent()`). The notice's button replaced the
leftover with the new tab's own sidebar in a probe run headless and headed on 2026-10-12, and so did a second toolbar
click.

Until then the leftover keeps its port, so the worker still counts it as a view of the old session. That is harmless:
the old tab's task stopped when its tab closed (spec §3.4).

### Closing a sidebar that shows the notice

The sidebar's own tab is in the background then, so the close classifies as a hide (spec §4.1): its task keeps running,
and the toolbar badge shows it. Only a close of a sidebar showing its own tab takes the E1 pause.

### Rejected approaches

- **Closing other panels from the worker on a tab switch or toolbar click.** Edge ignores `sidePanel.close` for a
  background tab's panel (E5), so neither fixes E2 or E6.
- **Calling `open()` twice in one click.** The second call in the same gesture changes nothing. Only a second gesture
  replaces the panel.
- **A window-wide (global) panel on Edge.** It would break the "no global panel, bound to its tab" rule (spec §12.3,
  CLAUDE.md invariants).

## Messages

`openSidebar` (`lib/shared/sidebar.ts`) logs a failed `setOptions` or `open` with `console.warn`. It shows up in the
service worker's console for a toolbar click, and in the sidebar's console for the notice's button.

User-facing text no longer names Chrome where Edge users would read it:

- the debugging-bar notice and its stop status ("Stopped: you cancelled the browser's debugging bar.");
- the popup pause card;
- the replaced-tab status;
- the unsupported-engine banner ("Update Chrome or Edge to version 142 or newer").

The extensions-page hint now reads `chrome://extensions or edge://extensions`, and the WebMCP-unavailable reason
gives both flag URLs.

## Tests on Edge

Run the e2e suite against Edge (Edge 155 still accepts `--load-extension`, which branded Chrome 137+ ignores):

```sh
pnpm exec wxt build --mode e2e
CHROME_PATH="/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" pnpm exec playwright test
```

On Windows the path is usually `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`.

| Test | Edge | Chrome |
| --- | --- | --- |
| J14, J14b, J14c (closing the panel stops the run) | Skipped: E1 and E4 | Run |
| P3 (Phase 0: a hidden panel comes back on return; hide vs close signals) | Skipped: E1 and E4 | Run |
| J14e (closing the panel pauses the run; the late tool call waits; Stop dispatches nothing) | Run | Skipped: Chrome reports the close (J14) |
| J26 (the toolbar on tab B gives B its own sidebar; on Edge, through the notice) | Run | Run |

Last full runs, 2026-10-12, both projects:

- **Edge 155.0.4283.45, headless:** 47 passed, 8 skipped. The skips are the four `@webmcp` journeys in `default`
  (by design, as on Chrome) plus J14, J14b, J14c and P3.
- **Chromium 156.0.8078.4, headless:** 50 passed, 5 skipped (the four `@webmcp` journeys in `default`, plus J14e).

`harness.ts` marks Edge as `ext.edge`, from the `Edg/` user-agent token. On Edge, `openSidePanel` clicks again only
when the first click opened nothing while another panel is live (E2), as a user would; any other failure to open still
fails the test. J26 also checks that A's task keeps running through the switch, and that A's panel document
is dropped by a hand-over (E2) and kept otherwise.

## Manual checks on Edge

1. **Edge's sidebar close button during a run.** Expect the pause card ("The sidebar was closed, so the task
   paused.") when you reopen the sidebar, and no further actions until you choose.
2. **Toolbar button on a second tab.** Expect the "This sidebar belongs to another tab" notice. Its button, or a
   second toolbar click, should show that tab's own sidebar.
3. **Close a task tab while its sidebar is hidden, then click the toolbar on another tab in that window.** Expect the
   notice saying its tab was closed. Its button gives the new tab its own sidebar (verified through automation; check
   it by hand once).
4. **Cancel on the debugging bar.** The task stops.
5. **Sleeping tabs.** Edge can put background tabs to sleep after a set time (Settings → System and performance). It
   is not known whether a tab with the debugger attached is exempt. If a long task stalls in the background, add the
   site under "Never put these sites to sleep".
6. **Enhanced security mode (Strict).** Edge runs WebAssembly through an interpreter where JIT is disabled, which may
   slow the engine. Its effect on extension pages is unverified.

## Limitations

- Edge shows at most one of our sidebars per window. Using the toolbar on a second tab costs one extra click (E2).
- After switching away from the task tab and back, the sidebar may stay hidden until you click the toolbar button
  again (E4). The task keeps running throughout.
- On Edge, closing the sidebar pauses the task instead of stopping it (E1). Use Stop or **Stop and close** to stop.
