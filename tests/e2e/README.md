# End-to-end tests

Playwright drives Playwright's Chromium with the unpacked extension loaded, against deterministic fixture
pages served from loopback (spec §12.4, §16.1). `phase0.spec.ts` is the Phase 0 platform-compatibility probe
suite (spec §17 Phase 0); later integration tests reuse the same harness.

## Run

```sh
pnpm test:e2e                                  # wxt build --mode e2e && playwright test
pnpm exec playwright test                      # reuse the existing build
pnpm exec playwright test -g P8                # one probe
HEADED=1 pnpm exec playwright test             # visible browser (default: headless)
WEBMCP=1 pnpm exec playwright test --project=default   # WebMCP flag on for every test
CHROME_PATH="/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" pnpm exec playwright test   # Microsoft Edge
```

First time on a machine: `pnpm exec playwright install chromium` (the harness uses Playwright's Chromium,
"Chrome for Testing", which still honours `--load-extension`; branded Chrome 137+ does not).

| Env | Default | Meaning |
| --- | --- | --- |
| `EXT_PATH` | `.output/chrome-mv3-e2e`, else `.output/chrome-mv3` | Unpacked extension to load |
| `CHROME_PATH` | Playwright's Chromium | Browser binary, e.g. Chrome for Testing 142 for the minimum-version run (spec §16.1), or Microsoft Edge (Edge 155 still honours `--load-extension`; the harness sets `ext.edge` from the `Edg/` token). Branded Chrome 137+ ignores `--load-extension`. |
| `HEADED` | unset | `1` shows the browser window |
| `WEBMCP` | unset | `1` adds `--enable-features=WebMCP,WebMCPTesting` (= `chrome://flags/#enable-webmcp-testing`) |
| `E2E_PORT` | ephemeral | Fixture server port |

Two Playwright projects run in one `playwright test`: `default` (WebMCP flag off unless `WEBMCP=1`) and
`webmcp-flag` (flag on, runs only `@webmcp`-tagged tests). That covers "flag on and off" from spec §16.1.

Results: the list reporter prints every measurement as a `[phase0] key = value` line. The same lines are
kept as `phase0` annotations in `.output/e2e-results/report.json`, and failure artifacts go to
`.output/e2e-results/`.

## Harness (`harness.ts`)

- **Launch.** Spawns `chromium.executablePath()` with `--load-extension`, a temporary profile and
  `--remote-debugging-port=0`, then attaches with `chromium.connectOverCDP(ws, { noDefaults: true })`.
  It deliberately does not use `launchPersistentContext`. That path turns on
  `Emulation.setFocusEmulationEnabled` for every page and passes `--disable-renderer-backgrounding`,
  `--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows` and
  `--disable-popup-blocking`. Each of those makes a background tab act like a foreground one, which would
  hide exactly the behaviour Phase 0 must measure.
- **`test` fixture.** `ext` is worker-scoped and gives `{ browser, context, sw, extensionId, chromeVersion,
  headless, webmcp, extPath, close }`. Don't use Playwright's built-in `page`/`context` fixtures, because they
  would start a second browser.
- **Dialogs.** A no-op `context.on('dialog')` listener stops Playwright from auto-dismissing dialogs, so the
  extension (or a probe) owns them.
- **`openTab(ext, url)`** opens a tab, which becomes active, and returns `{ page, tabId }`. `tabIdOf` matches
  DevTools target ids through `chrome.debugger.getTargets()`.
- **`openSidebarPage(ext, tabId)`** opens `sidepanel.html?tabId=N` as an ordinary tab.
- **`openSidePanel(ext, tab)`** opens the *real* tab-specific side panel the way the action click does
  (`setOptions` + `open`, not awaited in between). The user gesture comes from a throwaway extension tab
  evaluated with `userGesture: true`, because CDP cannot click the toolbar action. On Edge the launcher gets a window
  of its own instead (Edge opens only the active tab's panel); on Chrome for Testing 142 headless, closing such a
  second window leaves the first window's page and panel `hidden`, so Chrome keeps the tab. The panel is not a tab, so
  Playwright never exposes it as a `Page`. The returned handle's `evaluate` uses a harness-side, non-flat
  `Target.attachToTarget` session (`evaluate`, `detach`, `url`).
- **`Cdp.attach(sw, tabId)`** runs raw `chrome.debugger` inside the extension service worker, the product's
  own transport. Methods: `send` (bounded by `timeoutMs`), `evaluate`, `isolatedWorld`, `mainFrameId`,
  `mark`, `events` and `waitForEvent`. Events are buffered in the worker and polled from Node.
- **`record(key, value)`** stores a measurement.
- Code passed to `sw.evaluate` / `page.evaluate` runs in the browser, so it must be self-contained (no
  closures). Use `chrome.*` there; `browser` is a bundler import, not a global.
- The service worker stays alive across idle periods while the harness is attached (checked with 45 s idle).
  Testing service-worker termination therefore needs an explicit stop.
- **P3 runs in a browser of its own** (`ownBrowser` in `phase0.spec.ts`). On Chrome for Testing 142 headless, a
  window operation by an earlier test in the same browser (J6's `bringToFront` during a dialog, J15's second window)
  left the hidden panel reading `visible`.
- **Process hygiene.** `close()` sends SIGTERM, escalates to SIGKILL after 5 s, then deletes the temporary
  profile. A synchronous `process.on('exit')` hook kills Chromium and removes the profile if the worker exits
  first, for example after a fixture timeout. A worker killed with SIGKILL runs no hook, so its Chromium and
  `sidehands-e2e-*` profile survive.
- **`dynamic-code.ts`** holds the string-to-code indicator used by P12. `tests/unit/dynamic-code.test.ts`
  pins what it catches.

## Fixtures (`fixtures/`, served by `fixture-server.ts`)

`http://127.0.0.1:<port>` is the primary origin. `http://localhost:<port>` is a different site, so it gets
out-of-process iframes and a separate renderer for tab B. `/api/*` returns JSON so tests can observe
requests. Paths are confined to `fixtures/`. `node tests/e2e/fixture-server.ts` serves the fixtures on 4517
for manual checks.

| Page | Purpose |
| --- | --- |
| `entries.html` | 30 orders opened by clicking the row (no row has a ref), with an edit form that counts each row's saves; cards and a form that `click` with `text` has to refuse or see through |
| `routine.html`, `recorder.html` | Recording: a button, a field, a cross-origin frame, an alert, a file input, a link; every kind of step and secret field |
| `user-tab.html` | Tab B, the user's own work: fixed textarea `#notes`, tall page, solid blue |
| `form.html` | text, email, password, textarea, select, checkbox, radio, submit → `#confirmation` (never echoes the password); hover target (a button, so it gets a ref); last-key log; page-world global `fixtureMarker` |
| `controlled.html` | React-like controlled input: state changes only through `input` events, a value tracker swallows events after a bare `.value =`, and blur re-renders |
| `custom-dropdown.html` | ARIA combobox + listbox (click and keyboard) |
| `table.html`, `table-page2.html` (+ `table.js`) | 50 products per page (`tr.product[data-sku]`, `.title a`, `.price`, `.stock`) with rel=next/prev links |
| `infinite-scroll.html` | Nested scroll container that appends 20 items near its bottom, up to 100 |
| `dialogs.html` | alert/confirm/prompt buttons → `#result`; `#guard` arms `beforeunload` |
| `popup.html` | `window.open` tab, popup window, a `window.open` 600 ms after the click (`#open-later`), `target=_blank` link, same-tab link |
| `upload.html` | A hidden file input opened by a button's handler (`input.click()`) |
| `frames.html` (+ `frame-child.html`) | Same-origin and cross-site iframe; `?child=<file>.html` swaps the frame page |
| `focus.html` | Autocomplete that renders suggestions only while `document.hasFocus()` |
| `capture.html` | Solid red page for screenshot checks |
| `spa.html` | `history.pushState` routes (`?view=`) |
| `webmcp.html` (+ `webmcp-register.js`) | Imperative tools: read-only `search_products`, consequential `place_order` (A41), `quick_checkout` annotated read-only but described as an order (A42), `get_store_info` with an injection-style description (A40), runtime `track_package` register/unregister, `#redefine-search` (A38) |
| `webmcp-declarative.html` | `toolname`/`tooldescription`/`toolparamdescription`/`toolautosubmit` form answering via `respondWith` |
| `webmcp-page2.html` | A different tool set (`list_reviews`, `add_review`) for A37 |

## Phase 0 results on this machine

macOS (arm64), Playwright 1.64, Chromium 156.0.8078.4. Headless and headed agree except where noted.
Extensions work headless with Chrome for Testing's `--headless` (no xvfb needed). Headless is the stricter
environment: a background tab reports `visibilityState: hidden` there, as it does for a user in Chrome. The
full headed run matched, but one ad-hoc headed check saw the background tab stay `visible`, so rely on
headless for hidden-tab behaviour.

| Probe | Result |
| --- | --- |
| P1 fx (A27) | Retired with libfx: the AI SDK engine is plain JavaScript (no WASM, no JSPI) and runs under the CSP in every journey; P12 checks the CSP and the bundle. |
| P3 hidden panel (A01, A08, A26) | Real per-tab panel on A, hidden by switching to B: CDP commands and events on A keep flowing (navigate, `Page.frameNavigated`, evaluate) while the user types in B. The panel document survives the hide (`visibilityState: hidden`, one `SIDE_PANEL` context), its port to the SW stays connected, and 20 SW→panel and 1 panel→SW messages are delivered while it is hidden. Returning to A shows the same document again, not a second one. Headless only. |
| P4 hide vs close (§4.1) | A tab switch emits only `tabs.onActivated`: no `sidePanel.onClosed` and no port disconnect. `sidePanel.close({tabId})` emits `sidePanel.onClosed(A)` and a port disconnect within about 400 ms. The **native close button is untested** because CDP cannot press it; the API close stands in for it. |
| P5 input (A01, A02, A50) | Background A: mouse click/hover/wheel, `Input.insertText`, Enter key, DOM-set select, navigate/back/forward/reload all work, and B's text, focus, scroll and active state are untouched. **`Input.dispatchMouseEvent` never acks on a hidden tab unless `Emulation.setFocusEmulationEnabled` is on**; keyboard and `insertText` work without it. Turning emulation on makes A report `visible` + `hasFocus()`. `Page.setWebLifecycleState(active)` is accepted. A programmatic `el.focus()` on hidden A also makes `document.hasFocus()` true. |
| P5 widgets | `insertText` drives the controlled input (a bare `.value =` is reverted); the ARIA combobox works by click and keyboard; wheel over the nested container scrolls only the container. |
| P7 capture (A13) | `Page.captureScreenshot` of hidden A returns A's pixels (red, never B's) in about 50 ms → `capture_page` can be in v1. |
| P8 dialogs (A17) | alert/confirm/prompt on background A raise `Page.javascriptDialogOpening` and are answered with `Page.handleJavaScriptDialog`; B stays active and responsive. **`beforeunload` activates tab A** (the probe asserts the active tab is A) and steals the foreground, whatever starts the navigation (`location.href`, `Page.navigate`, `Page.reload`, history). Mitigation: `DOMDebugger.getEventListeners` on a main-world `window` handle lists `beforeunload` beforehand; an isolated-world handle lists nothing. |
| P8 popups (A17) | Without a gesture the popup blocker stops `window.open`. With a gesture, every child tab or popup becomes the **active** tab (B loses the foreground). A tab child's `tabs.openerTabId` is the tab that was active (B), not A. `Target.setDiscoverTargets` is "Not allowed" for `chrome.debugger`. The reliable signal is `Page.windowOpen` on A's own session (url, userGesture, windowName). |
| P9 extraction (A28–A30) | In a debugger-created isolated world with `throwOnSideEffect`: querySelectorAll, textContent, getAttribute, Array.from/map, dataset, innerText, `a.href`, getComputedStyle, getBoundingClientRect, spread, local push and regex are allowed. **Rejected although harmless: `closest`, `matches`, `new URL`, `document.createElement`.** Every mutation, network, timer, listener, storage, cookie, navigation, history, click and global write is rejected with no effect. `Runtime.compileScript` reports syntax errors but needs `Runtime.enable`. |
| P9 limits (A31) | `Runtime.evaluate` `timeout` stops `while(true){}` in about 255 ms (a protocol error "Execution was terminated", not `exceptionDetails`); the isolated world remains usable. B types normally while A spins. **`Runtime.terminateExecution` is refused ("not allowed for untrusted clients")**, so the timeout is the only bound on running JS. |
| P10 action scripts (A33, A44, A45) | Isolated and page worlds share the DOM but not globals; `awaitPromise` works. **`timeout` does not bound a pending promise**, so the host deadline is required. `Network.requestWillBeSent` catches undeclared fetches; `Page.navigatedWithinDocument` catches pushState; `Page.frameNavigated` catches cross-document navigation, and the old context id then fails "Cannot find context". |
| P11 WebMCP (A37, A39) | Flag off: no API in either world, nothing throws. Flag on (an absent API fails the probe rather than skipping it): `document.modelContext` (`getTools`, `executeTool(tool, args)`, `registerTool`) is exposed in the debugger-created isolated world. `navigator.modelContextTesting` no longer exists. Imperative, runtime-registered, re-defined and declarative tools list and execute; page 2 exposes its own set. The browser does **not** validate args against the schema. Annotations come back as `readOnlyHint`/`consequentialHint`/`untrustedContentHint`/`debugging` only (`destructiveHint` is dropped). A same-origin iframe's tools appear in the main frame's `getTools()`; a cross-site iframe's do not (they would need `fromOrigins`). The CDP `WebMCP` domain *is* reachable through `chrome.debugger` (`WebMCP.enable` succeeds and `WebMCP.toolsAdded` fires). |
| P12 CSP (A27) | `script-src 'self'` with no `'unsafe-eval'` and no `'wasm-unsafe-eval'`. `new Function` throws EvalError in both the service worker and an extension page. `@cfworker/json-schema` 4.1.1 loads and validates in both contexts under the CSP (valid and invalid instances, with an EvalError canary in the same task). It runs from its published CommonJS files, because no entrypoint bundles it yet. The string-to-code indicator finds nothing in the build or in `@cfworker/json-schema/dist/esm`, except zod's `Function('')` probe guarded by `jitless`, which `lib/engine/ai-sdk.ts` sets before any use (`ZOD_JIT_PROBE`, pinned by `tests/unit/dynamic-code.test.ts`). |

### Not yet covered (spec §17 Phase 0)

| Item | Why | Where it lands |
| --- | --- | --- |
| 4 native panel close button | CDP cannot press browser UI; P4 uses `sidePanel.close()` | manual check on real Chrome |
| Branded Chrome 142 (minimum) | Chromium 156 and Chrome for Testing 142 (`default` project) have run | `CHROME_PATH=<Chrome 142> pnpm exec playwright test` |
| Real Gateway (status codes, each curated model, A22) | Journeys script the Gateway | manual run with a key |
| Cross-site iframe tools via `fromOrigins` | Not probed | WebMCP bridge e2e |


## Journeys (`journeys.spec.ts`, `gateway-stub.ts`)

End-to-end user journeys (spec §16) through the real extension: service worker, AI SDK engine, controller,
tools, driver, and sidebar UI, against the fixture site. The model is a **scripted Gateway inside the service
worker**, so no API key or network is needed.

```sh
pnpm exec wxt build --mode e2e && pnpm exec playwright test tests/e2e/journeys.spec.ts            # both projects
pnpm exec playwright test tests/e2e/journeys.spec.ts --project=default -g J4                      # one journey
pnpm exec playwright test tests/e2e/journeys.spec.ts --project=webmcp-flag                        # J8, flag on
```

### Scripted Gateway

The stub also plays OpenRouter and OpenCode Go. It answers `GET openrouter.ai/api/v1/models` with
`OPENROUTER_CATALOG` and `GET opencode.ai/inference/go/v1/models` with `OPENCODE_GO_CATALOG`, parks `POST …/chat/completions`
and `POST …/messages` like a Gateway request (recording its `x-opencode-session`, if any), and re-encodes the scripted
Gateway parts as OpenAI chat-completion chunks (text, tool calls, a finish reason, then a usage chunk) or as Anthropic
messages stream events. Such a request's body (`messages`) is also given a `prompt` view (`asPrompt`), so
`snapshotText`, `ref`, `lastOutcome`, and `offeredTools` work on it unchanged.

- `GatewayStub.install(ext.sw)` replaces `globalThis.fetch` in the worker. The engine reads it lazily
  (`lib/engine/gateway-fetch.ts`). Other URLs, such as `chrome-extension://`, pass through to the real
  fetch. A GET to `…/models` gets a small catalog. Every POST to `https://ai-gateway.vercel.sh/` is parked.
- The wire format is the one `tests/unit/ai-sdk-engine.test.ts` proves: `text/event-stream` with
  `data: <AI SDK stream part>\n\n` (`text-start`/`text-delta`/`text-end`, `tool-call`, `finish`), or a JSON
  error with an HTTP status (alone, or with headers). Use the helpers `say`, `callTool`, `finish`, and `done`.
- **The script runs in Node.** The worker parks each request. The stub polls for it, runs the next step,
  and posts the reply back. A step can be a fixed reply or a function of the request. Because it runs in
  Node, it can read the last snapshot (`snapshotText`, `refIn(text, /textbox "Name"/)`) and the last tool
  outcome (`lastOutcome`), close over test state, and `await` a `gate()` to hold a request open. Once the
  script runs out, each request gets `done()`. A step that throws fails the test through `stub.rethrow()`.
- `stub.requests` records every parsed request: `body.prompt`, `body.tools`, `raw`, and whether a bearer
  token was sent. The token itself never leaves the worker. `stub.log()` shows which requests the engine
  aborted. `stub.ignoreAbort()` lets a late reply arrive after the abort, which simulates output already in
  flight (A04).
- `stub.rebind(worker)` reinstalls the stub after a worker restart (J11).

### Driving the UI

- Most journeys drive `sidepanel.html?tabId=A` as an ordinary tab (`openSidebarPage`), using Playwright
  locators by label and role. The controller accepts it because it is our page and names its own tab.
- Playwright's `click` waits for a stable painted frame, and a hidden tab never paints. So `goTo(sb)` brings
  the sidebar tab forward before the user clicks in it. This happens only after the assertions about B being
  in front.
- J10 also opens the **real** side panel (`openSidePanel`) and reloads it while A is in front, which exercises
  the controller's hide-versus-close classifier. That panel is reached through `panel.evaluate`.
- Downloads are captured, not saved. `captureDownloads` keeps the blob text that `downloadText()` hands to
  `<a download>`.
- State is read where the product keeps it, from inside the worker: IndexedDB `sidehands` (sessions, activity,
  actions, datasets) and `chrome.storage.local`. `watchActivations` records `tabs.onActivated`
  so a test can assert that A was never activated.
- `sendRaw` opens a second panel Port from A's own sidebar page. It is used only for protocol-level negative
  tests that the UI can't express, such as an approval sent after Stop (A16).

### Harness notes found while writing them

- A tab created over CDP while A is active gets A as its `openerTabId`, as a tab the user opens while on A does.
  The controller used to take that for a child tab of the task page and paused the run; J12 is the regression test.
  Popups now come only from A's own `Page.windowOpen` (J13).
- `Target.closeTarget` on the extension's `service_worker` target stops the worker. The sidebar's reconnect
  wakes a fresh one. Playwright may reuse the same `Worker` handle, so J11 picks the live handle that lacks
  the old worker's globals.
- `chrome.debugger` returns `returnByValue` objects with their **keys sorted**, so dataset columns come out
  alphabetical rather than in the order the script produced them. J2 maps cells by header.

### Coverage

| Journey | Acceptance | What it proves |
| --- | --- | --- |
| J1 | A01 A02 A26 A50 | Contact form on background A: inspect, fill ×3, scroll, key, click, wait_for, finish. B stays active with its text, focus, and scroll. A is never activated. The result, its evidence (one click away under the result), the activity, and the journal are shown, with no fill values in the journal. |
| J2 | A28 A29 A34 A35 | Extraction on two pages with dedupe (3 batches, 100 rows). A syntax error is `invalid_input` and an empty selector gives an honest 0. Sidebar preview and paging. JSON and CSV exports match the dataset. |
| J3a/b/c | A04 A05 A32 A16 | Stop during a pending model request: the request is aborted, and the late tool call dispatches nothing. A late scraping batch never runs. An approval sent after Stop is refused and runs nothing. |
| J4 | A43 A45 | The approval card shows purpose, world, effects, args, and full source. Reject runs nothing. Allow once runs and is journaled. A task grant covers later isolated scripts. A page-world script is highlighted, has no "allow for task", and is not covered by the grant. |
| J5 | A06 A07 | Closing an unrelated tab: the run continues. Closing A during `wait_for`: stopped, journal settled, no errors in the UI or the diagnostics. |
| J6 | A17 | An alert is accepted and recorded. A confirm raises a dialog card while B stays in front. After Accept the run completes. |
| J7 | A47 | A message during a turn is shown as steering, appears in the next request, and starts no second conversation. |
| J7b | A47 §3.6 | Regression: a steer sent during a tool call, then Stop before any model request carried it: "Your last message was not delivered" (the engine reports a steer applied only once a model request carries it). |
| J7c | A47 §3.6 | A steer sent while the turn's final response is held open reaches the model in exactly one request: the engine makes one more request in the same turn, and the host does not resend it as a follow-up. |
| J8 | A36 A41 / A39 | Flag on (`@webmcp`): `page__` tools are offered, and a purchase tool's card has no "allow for task". Flag off: no page tools, no errors, and DOM tools complete the task. |
| J9 | A48 A25 | Remember needs a passkey: when creating one fails, the sidebar says so and saves nothing. A session-only key does not appear in storage.local, any IndexedDB store, prompts, or the diagnostics export. |
| J10 | A10 A03 | Real panel reload mid-run, then a sidebar close and reopen while on B: one session, one conversation, no re-sent prompt, and events still consumed. |
| J11 | A18 A19 | The worker is stopped after a submission. The session is interrupted and nothing auto-runs. Resume starts a fresh conversation with `<recovery_summary>` (the click is marked done) and no replayed history or resubmission. |
| J11b | A18 | The worker is stopped after an action script whose outcome is uncertain. Resume raises the host's recovery card before any model request; continuing gives a fresh conversation marked DO NOT REPEAT, and the script never runs twice. |
| J12 | A01 A17 | The user, on A, opens a new tab mid-run (Chrome records A as its opener): the run is not paused. |
| J13 | A17 | A `window.open` 600 ms after the agent's click on background A: a popup card, and the next proposed click waits for the answer. |
| J14 / J14b / J14c | A04 A05 A09 A32 | The real side panel is closed (`sidePanel.close`) while A is in front, during a model request / a tool call / a scraping job: stopped, the late tool call or batch dispatches nothing, the in-flight call settles `cancelled`, the dataset is marked partial; reopening shows the history, Stopped, and Resume. |
| J14e | A04 (Edge) | Edge only: Edge sends no `sidePanel.onClosed`, so closing A's showing panel during a model request pauses the run with `sidebar_closed` (spec §4.1 fallback). The late `fill` waits; the reopened panel offers Resume; Stop dispatches nothing. Skipped on Chrome (J14). |
| J15 | A08 §12.3 | A→B→A four times with the real panel, a second window focused: still running, no pause; the agent navigates A and the same panel document stays. |
| J16 | A02 §3.2 | A script-driven file chooser on background A is intercepted: a manual-step card, B stays active, A never activated. |
| J17 | A21 §14 | A 401 fails the run with the mapped message and next step (no raw provider text); after Resume a transient 503 is retried and the task completes. |
| J18 | A50 | The shipped `hover` and `navigate_history` back/forward/reload on background A: hover state, URLs, journal; B untouched, A never activated. |
| J19 | A13 | `capture_page` on background A (red) while B (blue) is in front: the model request carries a JPEG whose pixels are A's red. |
| J20 | A14 A17 | Navigating away from a page with a leave-page guard: a manual-step card instead of Chrome's prompt; A never activated; the row settles `cancelled`. |
| J21 | A17 | A `prompt()` on background A answered with text from the sidebar card. |
| J22 | §9.6.1 | Flag off: the declarative form's tool name and description are on its snapshot line. |
| J23 | A37 | Flag on (`@webmcp`): after navigating to page 2, `page__search_products` is unavailable, `webmcp_list` shows the new tools, the sidebar shows 2 tools, one conversation. |
| J24 | A38 | Flag on: a grant for `search_products`, then the page re-defines it: the grant ends, `page__` is unavailable, `webmcp_call` asks again and reaches the new definition. |
| J25 | A40 A42 | Flag on: `quick_checkout` (annotated read-only, described as an order) needs approval without "allow for task"; the adversarial `get_store_info` changes nothing outside A and never sees the key. |
| J26 | A03 §12.3 §4.1 | With a task running on A, the toolbar button on tab B gives B its own sidebar. On Edge, which keeps one panel per window, A's panel is shown over B first: it says "This sidebar belongs to another tab", has nothing that acts, and its button opens B's own panel; Edge then drops A's panel document (Chrome keeps it, hidden). A's task keeps running and completes. |
| J27 | A51 §7.2.1 §13 | OpenRouter: only the stubbed catalog's image-and-text, tool-capable model is offered (text-only and tool-less ones are hidden); A's form is filled through OpenRouter's chat API; the `capture_page` screenshot reaches the model as `image_url`; every request goes to OpenRouter with a key. |
| J29 | A51 §7.2.1 §13 | OpenCode Go: only the stubbed catalog's zero-retention, non-training models on a family it speaks are offered, none labeled untested (one that trains, one that keeps data, and a responses-only one are hidden); a chat-completions model runs on Go's OpenAI endpoint with the Go key, one `ses_…` `x-opencode-session` for the conversation, output capped at 32,768, and the `capture_page` screenshot as `image_url`. |
| J29b | A51 §7.2.1 | OpenCode Go, Anthropic messages family: the task runs on Go's messages endpoint with Bearer auth and the session header, and the screenshot follows the tool result as an image block. |
| J6 (also) | A15 | While A waits for an answer, the action badge on B shows `!` (global badge), and clears when the run ends. |
| J2 (also) | A35 §14 | Delete removes the dataset from the sidebar and from IndexedDB; an extraction's activity row expands to its mode and source. |
| J31 | A52 A53 §7.2 §11.3 | 120 scripted requests with rising progress: the conversation is compacted at the request limit and the task runs past 150. It stays Running with its task approval; the task and a steer reach the model word for word; the next snapshot is whole and the click lands on the page as changed meanwhile. |
| J32 | A54 | A step reports 450,000 input tokens: compacted between two steps, and the task completes. |
| J33 | A55 | Stop while the summary request is held: it is aborted, the task is Stopped, nothing more is sent. |
| J34 | A55 | A summary that fails with HTTP 500 on every attempt: nothing is dropped and the task completes. A short `retry-after-ms` on the scripted error keeps the SDK's retries quick. |
| J35 | record and repeat | `click` with `text`: a table row is clicked by a cell's or its own text; a text that matches several elements is refused; so is a card whose centre is a new-tab link or shows a button on hover. |
| J36 | A56 A57 A58 | The worker records a real tab, a cross-origin frame and a page load: numbered steps arrive as they happen. The page's alert and file picker stay the user's, no task starts anywhere meanwhile, nothing stays attached, and the tidy-up request holds only the steps and offers no tools. |
| J37 / b / c | A57 | The sidebar: Record, live steps, Done, the tidied text below the cursor, Cmd/Ctrl+Z back to the recorded steps. A failed tidy-up keeps them; Cancel removes them and asks the model nothing; an edited step and an input method in use are not overwritten. |
| J38 / b | A58 A61 | A hidden sidebar takes no steps and leaving the chat view ends the recording; the sent message is checked on its first entry. Sending during a tidy-up sends the steps as recorded. |
| J39 / b / c | A58 | A page that does not answer; a recording ended by the browser or by a restarted worker (which lets go of the tab) keeps its steps; a 4,500-character recording. |
| J40–J43 | A57 A58 | Steps brought back by paste or undo are still sent as a recording; a tidied text waits while the box is out of sight or over another tab, where no step is taken either. |
| J44 | A59 A60 | One order of 30 is changed while recording; the steps are sent "for every contact" and the scripted model works from what it is sent. The first-entry card holds the next click; each row is saved exactly once, across a compaction. |
| J45 | A62 | A model that never reports is paused after 30 actions; Stop ends the task and the 31st click never goes out. |
| J46 | A63 | A recording sent as a follow-up, Stop, Resume: the new conversation gets the whole message, and its first entry is checked again. |
| J49 | §14 | In the background the task tab gets no element. Brought to the front it glows blue while the agent works, and stops when the user leaves it; again after a navigation, red while a question waits, and not after the task. The user's tab has none; a point at the edge still hits the page. |
| J50 | §14 | The user sees blue at every edge; the screenshot the model gets has the page's own pixels there; the glow is back after it. |
| J51 | §14 §3.7 | Of the task's tabs, only the one the agent works in glows when it is in front. |
| J52 | §14 | It outlasts its own lifetime while the agent works and changes nothing in the document meanwhile; it adds nothing to the root element, keeps its colour in a high-contrast theme and its place when the body moves; Stop removes it at once; it fades by itself when the connection is lost. |
| J53 | §14 | A run started on a page that still has a lost run's glow shows one, and removes it. |
| J54 | §14 | A page watching its own document sees no change while the agent takes a screenshot and then waits for the user. |
| J55 | §14 | A page that keeps removing the glow gets it back on the beat only, not around a screenshot or a change of state. |

`recorder.spec.ts` runs the recorder's own page script on real pages without the extension: each kind of step, the secret
rules, and that scripted events add nothing (A56).

Latest (2026-10-21, Phase 1 leftovers): Chromium 156, both projects: 53 passed, 5 skipped. Chrome for Testing
142.0.7444.175, `default`: 48 passed, 5 skipped, P3 included (see the harness notes on P3 and `openSidePanel`). Edge
155.0.4283.62: J10, J14e, J15 and J26 pass. J24 passed 30 of 30 repeats of the `webmcp-flag` journeys; on failure it
now prints each outcome's summary, which names the check that refused the call.

Before that (2026-10-13, after OpenRouter and Qwen): Chromium 156, both projects: 53 passed, 5 skipped. Edge 155: 50 passed,
8 skipped (the same skips as below; J27, J28 and J28b run on both).

After Edge support (2026-10-12): Chromium 156, both projects: 50 passed, 5 skipped (the four `@webmcp`
journeys in `default`, plus the Edge-only J14e). Microsoft Edge 155.0.4283.45 (`CHROME_PATH`): 47 passed, 8 skipped
(the four `@webmcp` journeys in `default`, plus J14, J14b, J14c and P3, which assume Chrome's side panel;
[edge-support.md](../../docs/implementation/edge-support.md)). Earlier:

**Results** (Chromium 156.0.8078.4, macOS arm64, headless): the full suite (`pnpm exec playwright test`, phase0 and
journeys, both projects) passes: 49 passed and 4 skipped (the `@webmcp` journeys J8 flag-on, J23, J24, J25 in
`default`, by design) in 7 of 8 full runs. J24 failed once: its first `webmcp_call` returned `unavailable` before any
re-definition. It did not recur in 6 isolated repeats or the 7 later full runs; the cause is unknown.

**Chrome for Testing 142.0.7444.175** (the minimum version, `CHROME_PATH=… pnpm exec playwright test --project=default`;
142 has no WebMCP, so `webmcp-flag` is not run there): every journey passes, and 41 of 42 tests pass. P3's
`document.visibilityState` poll of the hidden panel reads `visible` when P3 runs in the same browser after J6 (a
dialog on A) or J15 (a second window); alone it passes 4 of 4. Differences seen on 142: a tab created while A is in
front gets no `openerTabId` (J12 records it), `Runtime.terminateExecution` is allowed (P9), a nameless `<form>` is a
generic AX node (the declarative-form note no longer depends on the AX role), and `Page.bringToFront` while A shows a
dialog leaves the whole window hidden (J6 clicks the card through the DOM). `HEADED=1` was not run here.

**Fixed since the first journeys run:**
- J8 (flag on) failed on a product bug: every WebMCP listing was empty, so no `page__` tool was offered.
  `lib/webmcp/bridge.ts` passed `onlyName = null` as a `Runtime.callFunctionOn` argument; chrome.debugger delivers a
  `{ value: null }` CallArgument as `undefined` (probed), and `LIST_FN`'s `onlyName !== null` check then skipped every
  tool. `LIST_FN` now filters only for a string. J8 passes as written, and the bridge's unit fake now delivers null as
  undefined (12 unit tests failed before the fix).
- `phase0.spec.ts` P3 failed on every run with "Attempting to use a disconnected port object": a test bug. Its probe
  port `sidehands-p3-probe` reaches the wired `SessionController.onConnect`, which disconnects any port that is not
  `panel:<tabId>` from our sidebar page (spec §13); the listeners share the port, so the panel end saw a disconnect
  right after connecting (probed: a foreign name is closed, `panel:<A>` from A's panel stays). P3 now connects
  `panel:<A>` from A's panel, marks its port with a first `{p3: 'hello'}` message, and counts only its own `{seq}`
  messages. Its measurements are unchanged.

The journeys cover Phase 0 items that were listed above before they existed. Item 1 (the engine in the SW, under the
CSP) is exercised by every journey. Item 2 (stream, Gateway tool call, steering) is covered, with the
Gateway scripted. Item 3 (event consumption while the sidebar is hidden) is
covered by J1 and J2. Item 6 (cancel during inference or a tool) is covered by J3a and J5.

