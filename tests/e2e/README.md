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
```

First time on a machine: `pnpm exec playwright install chromium` (the harness uses Playwright's Chromium,
"Chrome for Testing", which still honours `--load-extension`; branded Chrome 137+ does not).

| Env | Default | Meaning |
| --- | --- | --- |
| `EXT_PATH` | `.output/chrome-mv3-e2e`, else `.output/chrome-mv3` | Unpacked extension to load |
| `CHROME_PATH` | Playwright's Chromium | Browser binary, e.g. Chrome for Testing 142 for the minimum-version run (spec §16.1). Branded Chrome 137+ ignores `--load-extension`. |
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
  evaluated with `userGesture: true`, because CDP cannot click the toolbar action. The panel is not a tab, so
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
- **Process hygiene.** `close()` sends SIGTERM, escalates to SIGKILL after 5 s, then deletes the temporary
  profile. A synchronous `process.on('exit')` hook kills Chromium and removes the profile if the worker exits
  first, for example after a fixture timeout. A worker killed with SIGKILL runs no hook, so its Chromium and
  `gentic-e2e-*` profile survive.
- **`dynamic-code.ts`** holds the string-to-code indicator used by P12. `tests/unit/dynamic-code.test.ts`
  pins what it catches.

## Fixtures (`fixtures/`, served by `fixture-server.ts`)

`http://127.0.0.1:<port>` is the primary origin. `http://localhost:<port>` is a different site, so it gets
out-of-process iframes and a separate renderer for tab B. `/api/*` returns JSON so tests can observe
requests. Paths are confined to `fixtures/`. `node tests/e2e/fixture-server.ts` serves the fixtures on 4517
for manual checks.

| Page | Purpose |
| --- | --- |
| `user-tab.html` | Tab B, the user's own work: fixed textarea `#notes`, tall page, solid blue |
| `form.html` | text, email, password, textarea, select, checkbox, radio, submit → `#confirmation` (never echoes the password); hover target; last-key log; page-world global `fixtureMarker` |
| `controlled.html` | React-like controlled input: state changes only through `input` events, a value tracker swallows events after a bare `.value =`, and blur re-renders |
| `custom-dropdown.html` | ARIA combobox + listbox (click and keyboard) |
| `table.html`, `table-page2.html` (+ `table.js`) | 50 products per page (`tr.product[data-sku]`, `.title a`, `.price`, `.stock`) with rel=next/prev links |
| `infinite-scroll.html` | Nested scroll container that appends 20 items near its bottom, up to 100 |
| `dialogs.html` | alert/confirm/prompt buttons → `#result`; `#guard` arms `beforeunload` |
| `popup.html` | `window.open` tab, popup window, `target=_blank` link, same-tab link |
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
| P1 fx (A27) | JSPI present in the service worker; packaged `fx-core.wasm` fetches as `application/wasm` and compiles under the CSP. `createFxAgent()` waits for the integration test seam. |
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
| P12 CSP (A27) | `script-src 'self' 'wasm-unsafe-eval'` with no `'unsafe-eval'`. `new Function` throws EvalError in both the service worker and an extension page. `@cfworker/json-schema` 4.1.1 loads and validates in both contexts under the CSP (valid and invalid instances, with an EvalError canary in the same task). It runs from its published CommonJS files, because no entrypoint bundles it yet. The string-to-code indicator finds nothing in the build, in `@cfworker/json-schema/dist/esm` or in `libfx`. **libfx's JavaScript has not run under the CSP yet**: only its WASM compiles (P1). |

### Not yet covered (spec §17 Phase 0)

| Item | Why | Where it lands |
| --- | --- | --- |
| 1 `createFxAgent()` in the SW, 12 libfx JS under the CSP | No entrypoint imports `lib/engine/fx.ts` yet; a module SW cannot `import()` from `sw.evaluate` | e2e test seam: `fxEngine.checkSupport()` |
| 2 stream, Gateway tool call, steering | Needs the wired engine and a Gateway key | integration e2e with a stub or real Gateway |
| 3 *event consumption* by the engine while hidden | P3 covers the transport (CDP + SW↔panel port) only; no engine stream exists yet | integration e2e: run a task, switch tabs |
| 4 native panel close button | CDP cannot press browser UI; P4 uses `sidePanel.close()` | manual check on real Chrome |
| 6 cancel during inference / tool | Needs the session controller | integration e2e |
| Chrome 142 (minimum) | Only Playwright's Chromium 156 has run | `CHROME_PATH=<Chrome for Testing 142> pnpm exec playwright test` |
| Cross-site iframe tools via `fromOrigins` | Not probed | WebMCP bridge e2e |

