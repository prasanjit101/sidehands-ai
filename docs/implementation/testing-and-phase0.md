# Testing infrastructure and Phase 0 probes

## Purpose

This module is the end-to-end test harness, the deterministic fixture site, and the Phase 0 platform-compatibility probes. The probes call raw `chrome.debugger` from the extension service worker against a background tab. They test what Chrome allows, not what our modules do. Integration e2e tests for the product's own modules use the same harness later.

| File | Role |
| --- | --- |
| `playwright.config.ts` | Two projects (`default`, `webmcp-flag`), one worker, global fixture server, list + JSON reporters |
| `tests/e2e/harness.ts` | Launch Chromium with the unpacked build, find the SW, run `chrome.debugger` from the SW (`Cdp`), open the real side panel, record measurements |
| `tests/e2e/fixture-server.ts` | Loopback HTTP server: one port, two sites (`127.0.0.1`, `localhost`), `/api/*` probe endpoint |
| `tests/e2e/fixtures/*` | Deterministic pages (forms, controlled input, combobox, tables, infinite scroll, dialogs, popups, frames, focus-gated widget, capture target, SPA, WebMCP imperative/declarative/page 2) |
| `tests/e2e/phase0.spec.ts` | Phase 0 probes P3/P4, P5, P7–P12 (P1, the fx WASM and JSPI probe, was removed with fx on 2026-11-24) |
| `tests/e2e/dynamic-code.ts` | The string-to-code indicator that P12 uses |
| `tests/e2e/README.md` | How to run, fixture catalogue, the compatibility record on this machine, and the coverage gaps |
| `tests/unit/dynamic-code.test.ts` | Unit test for the indicator |

## Spec sections implemented

| Section | Where |
| --- | --- |
| §12.4 Playwright e2e with the unpacked build and deterministic fixture pages | `harness.ts`, `fixture-server.ts`, `fixtures/` |
| §16.1 Test matrix: forms, controlled inputs, custom dropdowns, same- and cross-origin frames, SPA and document navigation, long pages and nested scroll, background tabs, popups, dialogs of each type, focus-dependent widgets, hidden pages, script extraction/side effects/timeouts, action scripts in both worlds, WebMCP fixtures, flag on and off | fixtures + probes; `webmcp-flag` project |
| §16.1 Local test server is tooling only | `fixture-server.ts` binds `127.0.0.1` and is never part of the build |
| §17 Phase 0 items 3, 4 (measured, API close), 5, 7, 8, 9, 10, 11, 12 | `phase0.spec.ts`, see the probe table. Item 1 (the engine in the worker) is every journey: each runs the AI SDK engine in the service worker. |
| §2.1 Chrome 142 minimum | `environment` test asserts the major version; `CHROME_PATH` runs another binary |
| §9.4 No activation, focus, `bringToFront`, `captureVisibleTab` or clipboard | Probes assert that B stays active. Only the harness (standing in for the user) activates tabs. |
| §4.1 Hide vs close measurement | P3/P4 records `tabs.onActivated`, `sidePanel.onOpened/onClosed`, port connect/disconnect, `SIDE_PANEL` contexts |
| §12.2 No `unsafe-eval`; dependencies work without it | P12 |

## Public API

```ts
// tests/e2e/harness.ts
export const WEBMCP_FEATURES = 'WebMCP,WebMCPTesting';          // = chrome://flags/#enable-webmcp-testing
export function extensionPath(): string;                         // EXT_PATH, else .output/chrome-mv3-e2e, else .output/chrome-mv3
export function fixtureUrl(path: string, cross?: boolean): string; // cross: the other site (localhost)
export interface ExtensionBrowser {
  browser: Browser; context: BrowserContext; sw: Worker; extensionId: string; chromeVersion: string;
  headless: boolean; webmcp: boolean; extPath: string; close(): Promise<void>;
}
export async function launchExtension(opts?: { webmcp?: boolean; headless?: boolean }): Promise<ExtensionBrowser>;
export const test: TestType<…, { webmcp: boolean; ext: ExtensionBrowser }>;   // `ext` is worker-scoped
export { expect } from '@playwright/test';
export async function openTab(ext: ExtensionBrowser, url: string): Promise<{ page: Page; tabId: number }>;
export async function tabIdOf(ext: ExtensionBrowser, page: Page): Promise<number>;
export async function activeTabId(ext: ExtensionBrowser): Promise<number | undefined>;
export async function openSidebarPage(ext: ExtensionBrowser, tabId: number): Promise<Page>;   // sidepanel.html as a tab
export interface SidePanel {
  url: string;
  evaluate<T = any>(expression: string, timeoutMs?: number): Promise<T>;   // default 5 s; throws on exception/timeout
  detach(): Promise<void>;
}
export async function openSidePanel(ext: ExtensionBrowser, tab: { page: Page; tabId: number }): Promise<SidePanel>;
export function record(key: string, value: unknown): void;
export interface CdpEvent { seq: number; tabId?: number; sessionId?: string; method: string; params: any }
export class Cdp {
  readonly sw: Worker; readonly tabId: number;
  static attach(sw: Worker, tabId: number): Promise<Cdp>;                  // chrome.debugger.attach({tabId}, '1.3')
  send<T = any>(method: string, params?: Record<string, unknown>, opts?: { sessionId?: string; timeoutMs?: number }): Promise<T>;
  mark(): Promise<number>;
  events(since?: number): Promise<CdpEvent[]>;
  waitForEvent(method: string, opts?: { since?: number; predicate?: (e: CdpEvent) => boolean; timeoutMs?: number }): Promise<CdpEvent>;
  mainFrameId(): Promise<string>;
  isolatedWorld(worldName: string): Promise<number>;                        // Page.createIsolatedWorld, no universal access
  evaluate(params: Record<string, unknown>, timeoutMs?: number): Promise<{ value?: any; exception?: string }>;
  detach(): Promise<void>;
}

// tests/e2e/fixture-server.ts
export interface FixtureServer { base: string; crossBase: string; close(): Promise<void> }
export async function startFixtureServer(port?: number): Promise<FixtureServer>;
export default async function globalSetup(): Promise<() => Promise<void>>;  // sets E2E_BASE / E2E_CROSS_BASE

// tests/e2e/dynamic-code.ts
export const DYNAMIC_CODE: RegExp;
export const ZOD_JIT_PROBE: RegExp;                      // zod's guarded Function('') probe, skipped when jitless
export function dynamicCodeIn(dir: string, allowed?: RegExp): string[];   // .js/.mjs/.cjs files under dir (recursive) that match once `allowed` is removed
```

| Env | Default | Effect |
| --- | --- | --- |
| `EXT_PATH` | `.output/chrome-mv3-e2e`, else `.output/chrome-mv3` | Unpacked extension |
| `CHROME_PATH` | `chromium.executablePath()` | Browser binary, for example Chrome for Testing 142. Branded Chrome 137+ ignores `--load-extension`. |
| `HEADED` | unset | `1` shows the window. Default is headless. |
| `WEBMCP` | unset | `1` adds `--enable-features=WebMCP,WebMCPTesting` to the `default` project |
| `E2E_PORT` | ephemeral | Fixture server port |
| `E2E_BASE`, `E2E_CROSS_BASE` | set by `globalSetup` | Read by `fixtureUrl` in workers |

The architecture contract defines no test-infra exports, so nothing here deviates from it.

## How it works

### Launch

`launchExtension` spawns Chromium itself and does not use `chromium.launchPersistentContext`. That path enables `Emulation.setFocusEmulationEnabled` on every page and passes `--disable-renderer-backgrounding`, `--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows` and `--disable-popup-blocking`. Each of those makes a background tab behave like a foreground one, which hides what Phase 0 measures (§9.4).

The flags are a temporary `--user-data-dir`, `--remote-debugging-port=0`, `--load-extension` and `--disable-extensions-except`, startup-noise suppressors, optional `--headless`, and optional `--enable-features=WebMCP,WebMCPTesting`. After launch:

1. Read stderr until `DevTools listening on ws://…` (30 s), then `chromium.connectOverCDP(ws, { noDefaults: true, isLocal: true })`. `noDefaults` skips focus emulation.
2. Install a no-op `context.on('dialog')` so Playwright does not auto-dismiss dialogs. The probe or the extension owns them.
3. Find our service worker among `context.serviceWorkers()` by `chrome.runtime.getManifest().name` (15 s). Chrome's component extensions also run service workers.

### Process lifecycle

`close()` disconnects Playwright, then `cleanup()` runs: SIGTERM, wait up to 5 s, SIGKILL if Chromium is still running, wait up to 5 s more, then delete the profile. The harness spawns Chromium itself, so Playwright's process cleanup does not cover it. A synchronous `process.once('exit')` hook therefore SIGKILLs Chromium and removes the profile on a best-effort basis if the worker exits first, for example when the 60 s worker-fixture timeout fires during launch. `cleanup()` removes the hook.

### Fixture server

There is one HTTP server on `127.0.0.1:<port>`. `http://127.0.0.1:<port>` is the primary origin, and `http://localhost:<port>` is a different site, so tab B gets its own renderer and the cross frame becomes an OOPIF. `/api/*` returns `{ok, path, query}` JSON so tests can watch `Network.requestWillBeSent`. Every response sets `cache-control: no-store`. Paths are decoded, normalized and confined to `fixtures/`: traversal gets 403, and malformed `%` encoding or a missing file gets 404. `node tests/e2e/fixture-server.ts` serves on 4517 for manual checks.

### Raw CDP from the service worker (`Cdp`)

Every call is `sw.evaluate(...)` calling `chrome.debugger.*`, the product's transport (§6.4). On first attach, `onEvent` and `onDetach` listeners are installed once per SW lifetime on `globalThis.__e2eCdp`. Events get a monotonic `seq`, the buffer holds at most 5000 (when it overflows, the oldest 1000 are dropped), and Node polls every 50 ms. `mark()` followed by `waitForEvent(method, { since })` waits only for later events. `send` races `sendCommand` against an in-SW timer (default 10 s). A hidden tab may never ack `Input.dispatchMouseEvent`, so the timer is required.

### Background pair and user state

`backgroundPair(ext, path)` opens A (the fixture, primary origin) and B (`user-tab.html`, the other site). The harness brings B to the front and focuses `#notes`, then attaches the debugger to A and asserts that B is active. `userState(b)` captures what the user would notice: text, `activeElement`, `hasFocus()`, `scrollY` and `visibilityState`. Most probes assert that `userState(b)` is unchanged, apart from the user's own typing, and that B is still the active tab.

### Real side panel (`openSidePanel`)

1. Open a throwaway extension tab (on Edge, a window of its own: [edge-support.md](edge-support.md) E3). In it, `Runtime.evaluate` with `userGesture: true` calls `chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html?tabId=N', enabled: true })` and then `chrome.sidePanel.open({ tabId })`, not awaited in between. These are the calls `entrypoints/background.ts` makes on an action click. CDP cannot click the toolbar action, so the evaluated gesture stands in for it.
2. Close the launcher and bring `tab` to the front (harness only).
3. Find the panel target (`type: 'page'`, exact URL) with `Target.getTargets` on a browser CDP session, then `Target.attachToTarget({ flatten: false })`. `evaluate` sends `Runtime.evaluate` through `Target.sendMessageToTarget` and matches replies by id from `Target.receivedMessageFromTarget`. The panel is not a tab, so Playwright never exposes it as a `Page`.

### Probes

The recorded outcomes on Chromium 156 are in `tests/e2e/README.md`.

| Probe | Phase 0 item / acceptance | CDP / APIs exercised | Asserted (fails the run) | Recorded only |
| --- | --- | --- | --- | --- |
| environment | §2.1 | `runtime.getManifest` | Chrome ≥ 142, MV3, `debugger` permission | version, headless, flag, build path |
| P3/P4 | 3, 4 / A01, A03, A08, A26 | real panel; `runtime.connect`/`onConnect`; `Page.navigate`, `Page.frameNavigated`, `Runtime.evaluate`; `sidePanel.onOpened/onClosed/close`; `tabs.onActivated`; `runtime.getContexts` | While hidden: panel `hidden`; CDP commands and events on A work; 20 SW→panel and 1 panel→SW messages arrive; port stays connected; one `SIDE_PANEL` context; B's state intact. On return: same panel document, `visible`, still connected. After `sidePanel.close`: the panel context is gone. | signal sequences with ms offsets for hide, return and API close |
| P5 ×3 | 5 / A01, A02, A50; §9.4 | `Input.dispatchMouseEvent/KeyEvent/insertText`, `Emulation.setFocusEmulationEnabled`, `Page.setWebLifecycleState`, history navigation | A's form, combobox, controlled input and nested scroll end up correct; B is unchanged and active | lifecycle-state result, mouse without emulation |
| P7 | 7 / A13 | `Page.captureScreenshot` | if a capture returns, its centre pixel is A's red; B is unchanged | ok/latency, or the error |
| P8 dialogs | 8 / A17 | `Page.javascriptDialogOpening`, `Page.handleJavaScriptDialog` | each type opens and resolves as chosen; B stays active | B's response time |
| P8 beforeunload | 8 / A17 | `DOMDebugger.getEventListeners`, `Page.navigate` | main-world handle lists `beforeunload`; the dialog opens; dismissal keeps the URL; **the active tab during the dialog is A** | listener types per world; which tab was active |
| P8 popups | 8 / A17 | `Page.windowOpen`, `tabs.query` | no child without a gesture; each gesture case raises `Page.windowOpen` with the right URL and creates one child | opener id, activation, window |
| P9 extraction | 9 / A28–A30 | isolated world, `Runtime.evaluate` with `throwOnSideEffect`, `Runtime.compileScript` | 50 correct rows; required idioms pass; every mutation, network, timer, storage, navigation and global write is rejected with no effect; syntax errors are caught; an empty selector gives `[]` | the full side-effect matrix |
| P9 limits | 9 / A31 | `Runtime.evaluate` `timeout`, `Runtime.terminateExecution` | a loop ends within 3 s; B types within 1.5 s while A spins; the context survives | the `terminateExecution` outcome |
| P10 | 10 / A33, A44, A45 | both worlds, `awaitPromise`, `Network.enable`, `Page.navigatedWithinDocument`, `Page.frameNavigated` | worlds share the DOM but not globals; the fetch is detected; pushState and cross-document navigation are detected; the old context is invalid | whether a pending promise is bounded by `timeout` |
| P11 (`@webmcp`) | 11 / A37, A39 | `document.modelContext` / `navigator.modelContext*` in an isolated world, `WebMCP.enable` | detection never throws. Flag off: no API, and no main-world-only API. Flag on: the API exists (fails if missing), tools list and execute, runtime register/unregister/redefine, declarative tool, page 2 tool set | API shape, annotations, CDP domain events, frame visibility, missing-arg behaviour |
| P12 | 12 / A27, §12.2 | manifest CSP; `new Function` from a timer; `@cfworker/json-schema` under the CSP; indicator scan | no `'unsafe-eval'` and no `'wasm-unsafe-eval'`; EvalError in the SW and an extension page; the validator validates in both with an EvalError canary; no extension-page console errors; no indicator hits in the build or `@cfworker/json-schema/dist/esm`, apart from zod's guarded `Function('')` probe (`ZOD_JIT_PROBE`), which never runs because the engine sets zod `jitless` | CSP string, scanned dirs |

### Measurement format

`record(key, value)` pushes `{ type: 'phase0', description: '<key> = <JSON>' }` onto the test's annotations and prints `[phase0] <key> = <JSON>`. The annotations land in `.output/e2e-results/report.json`, and failure artifacts go to `.output/e2e-results/`.

### P12 validator-under-CSP technique

While nothing bundles `lib/webmcp/policy.ts`, `cfworkerUnderCsp()` builds one expression from the package's published CommonJS files. During the DevTools evaluation it only defines the modules, each wrapped in `function (exports, require, module) {…}` and keyed by `./<file>.js`. A `setTimeout` task then loads them through a small `require` and validates one instance that passes and one that fails. The schema uses `type`, `required`, `additionalProperties`, `pattern`, `format: email`, `minimum`, `enum`, `items` and `$ref`/`$defs`. The work runs in a timer task because V8 lets DevTools-initiated evaluation generate code while it runs, and that would mask a violation. A `Function('return 1')` canary in the same task must throw EvalError, which shows the CSP is enforced in that task.

## Edge cases handled

- **Hidden tab never acks pointer input** without focus emulation: every `Input.dispatchMouseEvent` call is bounded (`timeoutMs`).
- **An evaluation that opens a dialog blocks until the dialog closes**: dialogs are triggered from `setTimeout` inside the evaluation.
- **A terminated evaluation is a protocol error, not `exceptionDetails`**: P9 wraps these calls in `settle()`.
- **A side panel reports `hidden` briefly after opening**: P3 polls for `visible` before switching.
- **Panel destroyed mid-call**: `SidePanel.evaluate` rejects after `timeoutMs` and does not hang.
- **Playwright auto-dismisses dialogs**: a no-op listener disables that.
- **Component-extension service workers**: matched by manifest name, not by the first `chrome-extension://` worker.
- **Chromium missing or crashing at start**: spawn `error` or `exit` rejects with the last 4 KB of stderr, and cleanup runs.
- **Worker exits before teardown**: the exit hook kills Chromium (verified: without the hook, 3 Chromium processes and the profile survived `process.exit` in the worker; with it, neither does).
- **Chromium ignores SIGTERM**: SIGKILL after 5 s.
- **WebMCP flag on but no API** (feature renamed or removed): P11 fails instead of skipping.
- **`beforeunload` activates some other tab or window**: P8 asserts the active tab is exactly A and records `A`, `B` or the other id.
- **SW listeners survive across tests in one worker**: `__e2eCdp` and `__p3` are installed once and reset per use.
- **The product owns `runtime.onConnect`**: the wired `SessionController.onConnect` disconnects every port that is not a
  valid sidebar port (`panel:<tabId>` from `sidepanel.html?tabId=<tabId>`, spec §13). The listeners share the port, so
  P3's old probe name `sidehands-p3-probe` was closed on connect: the panel end saw `onDisconnect`, and the SW's next
  `postMessage` threw "Attempting to use a disconnected port object" (P3 failed on every run once the controller was
  wired). P3 now connects `panel:<A>` from A's own panel document, as the sidebar does, and marks its port with a
  first `{p3: 'hello'}` message, since the real sidebar holds a port with the same name. The controller also posts
  state and error replies on it, so the panel counts only `{seq}` messages. Measurements are unchanged (20 + 1
  messages while hidden; hide → `tabs.onActivated` only; API close → `onClosed` and the port disconnect together).
- **Malformed or traversal paths** on the fixture server: 404 or 403.

## Security and invariant notes

- Tab activation (`page.bringToFront`, launcher tabs) happens only from Node, standing in for the user. The probes check that A's control never activates a tab (`activeTabId === B`), except where Chrome itself does (`beforeunload`, gesture popups), which the probes record as findings.
- `Runtime.evaluate` code and the CommonJS loader run only in the test browser through DevTools. The extension bundle contains no dynamic code; P12 checks that.
- The fixture server listens on loopback only and is not part of the build (§16.1).
- Probes call raw CDP (`Emulation.setFocusEmulationEnabled`, `Page.handleJavaScriptDialog`, …) to measure the platform. Product code must reach these only through `lib/cdp/driver.ts` and the tools layer (§9.4: no general CDP proxy).
- `form.html` never echoes the password field, so test output never contains a secret value.

## Known limitations and ponytail ceilings

| Ceiling | Effect | Upgrade path |
| --- | --- | --- |
| Panel access uses deprecated non-flat `Target` sessions | Breaks if Chrome removes non-flat mode | Open a raw flat WebSocket session on the browser endpoint |
| A SIGKILLed worker runs no exit hook | Its Chromium and `sidehands-e2e-*` profile survive | Spawn under a process group and kill the group from `globalTeardown` |
| `@cfworker/json-schema` runs from its CommonJS files, not from our bundle | Only the package code is validated under the CSP, not our bundling of it | Call `validateArgs()` through the e2e test seam once `lib/webmcp/policy.ts` is bundled |
| `DYNAMIC_CODE` is a regex indicator | Obfuscated code evades it; the word `eval` in a comment is a false positive | Runtime CSP checks are the enforcement; on a hit, confirm by hand |
| P4 closes the panel with `sidePanel.close()` | The native close button may produce different signals | Manual check (below) |
| P3/P4 verified headless only | Headed hidden-tab behaviour was inconsistent in one ad-hoc check (README) | Run with `HEADED=1` on a desktop session |
| One worker, one browser per worker | Probes run sequentially and share SW globals | Fine for Phase 0; shard by project if suites grow |
| Probes test the platform, not our modules | Driver, script runner and bridge are not exercised end to end | Integration e2e through the test seam |

## What Phase 0 must still verify

| Item | Status | How |
| --- | --- | --- |
| 1 the engine in the module SW; 12 the engine's JS under the CSP | Covered: every journey runs the AI SDK engine in the worker under the production CSP | — |
| 2 stream, Gateway tool call, steering | Not covered | Integration e2e with a Gateway key or stub |
| 3 engine event consumption while hidden | Transport only (CDP + SW↔panel port) | Run a task, switch tabs, check that the stream keeps flowing (A26) |
| 4 native close button; reopen | API close measured: `onClosed(A)` and a port disconnect in the same millisecond, about 370 ms after the call in the recorded run. A hide produces neither. | Manual: press the panel's close button, then reopen it, on 142 and stable |
| 6 cancel during inference / tool | Not covered | Integration e2e with the controller |
| Chrome 142 and branded stable | Only Chromium 156 (Chrome for Testing) has run | `CHROME_PATH=<CfT 142>`; branded Chrome needs a manual unpacked load |
| §16.1 SW termination, debugger detach, separate windows, real sites, cross-site `fromOrigins` tools | Not probed | Integration e2e |

On Chromium 156, a tab switch kept the panel document and its port alive. The `session/lifecycle.ts` classifier should therefore expect no `panel_disconnected` for a hide on this version. Only an explicit close disconnects, together with `onClosed`. In an exploratory run (not asserted), `sidePanel.onOpened` fired once on the first show and not again when the user returned to A.

## Tests

```sh
pnpm test:e2e                                    # wxt build --mode e2e && playwright test (both projects)
pnpm exec playwright test                        # reuse the existing build
pnpm exec playwright test -g P3                  # one probe
HEADED=1 pnpm exec playwright test               # visible browser
WEBMCP=1 pnpm exec playwright test --project=default
CHROME_PATH=/path/to/chrome-for-testing-142 pnpm exec playwright test
pnpm exec vitest run tests/unit/dynamic-code.test.ts
```

First run on a machine: `pnpm exec playwright install chromium`.

- `phase0.spec.ts`: 14 tests in `default` (P1 was removed with fx on 2026-11-24), plus P11 again in `webmcp-flag`. The last run with P1 passed 16 of 16 in about 23 s (Chromium 156.0.8078.4, macOS arm64, headless). P3, the beforeunload probe and P12 also passed 12 of 12 with `--repeat-each=4`. After the P3 port fix (above), the full e2e suite (phase0 and journeys, both projects) passed twice in a row: 30 passed, 1 skipped by design. After the acceptance-audit fixes (journeys J11b–J25, see `tests/e2e/README.md` "Coverage"), the full suite passes: 49 passed, 4 skipped by design (`@webmcp` journeys in `default`) in 7 of 8 full runs after
the final fixes. J24 failed once (intermittent; see `acceptance-matrix.md` "Test status").
- `tests/unit/dynamic-code.test.ts`: 30 tests. Thirteen string-to-code forms are flagged, including the forms the old regex missed: bare `Function(…)`, `(0, eval)`, `globalThis.eval`, `window["eval"]`, `Reflect.construct(Function, …)`, `.constructor('…')` and string timers. Ten look-alikes are not flagged (`instanceof Function`, `isFunction`, `evaluate`, `'wasm-unsafe-eval'`, …). The file walk reports only matching `.js`/`.mjs`/`.cjs` files, recursively. With the old regex, 12 of these tests fail.
- `pnpm compile` reports no errors in `playwright.config.ts`, `tests/e2e/*` or `tests/unit/dynamic-code.test.ts`.
