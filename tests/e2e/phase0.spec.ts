// Phase 0 platform-compatibility probes (spec §17 Phase 0). They drive raw chrome.debugger from the
// extension service worker against a BACKGROUND fixture tab (A) while the user's tab (B, another
// site) is active with focus in a textarea, so they test the platform, not our modules.
// Measurements are recorded with record() and land in .output/e2e-results/report.json.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConsoleMessage, Page, WebError } from '@playwright/test';
import { dynamicCodeIn } from './dynamic-code';
import { activeTabId, Cdp, expect, fixtureUrl, launchExtension, openSidebarPage, openSidePanel, openTab, record, test, WEBMCP_FEATURES, type ExtensionBrowser } from './harness';

declare const chrome: typeof import('wxt/browser').browser;

const USER_TEXT = 'The user keeps typing in tab B.';
const js = (v: unknown) => JSON.stringify(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Tab {
  page: Page;
  tabId: number;
}

/** Tab A: the agent's background tab with the debugger attached. Tab B: the user's active tab, focus in #notes. */
async function backgroundPair(ext: ExtensionBrowser, pathA: string) {
  const a: Tab = await openTab(ext, fixtureUrl(pathA));
  const b: Tab = await openTab(ext, fixtureUrl('user-tab.html', true));
  await b.page.bringToFront(); // harness-side only; the extension never does this (spec §9.4)
  await b.page.locator('#notes').focus();
  const cdp = await Cdp.attach(ext.sw, a.tabId);
  expect(await activeTabId(ext)).toBe(b.tabId);
  return {
    a,
    b,
    cdp,
    async dispose() {
      await cdp.detach();
      await a.page.close().catch(() => {});
      await b.page.close().catch(() => {});
    },
  };
}

/** What the user would notice in B: their text, focus, scroll, and whether B is still showing. */
function userState(b: Tab) {
  return b.page.evaluate(() => ({
    value: (document.getElementById('notes') as HTMLTextAreaElement).value,
    activeElement: document.activeElement?.id ?? null,
    hasFocus: document.hasFocus(),
    scrollY: Math.round(scrollY),
    visibility: document.visibilityState,
  }));
}

/** Evaluate in A's main world; throws on exception. */
async function valueIn(cdp: Cdp, expression: string, contextId?: number): Promise<any> {
  const r = await cdp.evaluate({ expression, contextId, awaitPromise: true });
  if (r.exception !== undefined) throw new Error(`${expression.slice(0, 80)}: ${r.exception}`);
  return r.value;
}

async function center(cdp: Cdp, selector: string): Promise<{ x: number; y: number }> {
  return valueIn(
    cdp,
    `(() => { const el = document.querySelector(${js(selector)}); el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );
}

/** Trusted mouse click on A through Input.dispatchMouseEvent (bounded: a hidden tab may never ack). */
async function mouseClick(cdp: Cdp, selector: string): Promise<void> {
  const { x, y } = await center(cdp, selector);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, { timeoutMs: 5_000 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, { timeoutMs: 5_000 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, { timeoutMs: 5_000 });
}

async function pressKey(cdp: Cdp, key: string, code: string, keyCode: number, text?: string): Promise<void> {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, text });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
}

async function waitForUrl(cdp: Cdp, part: string): Promise<void> {
  await expect
    .poll(() => valueIn(cdp, `document.readyState === 'complete' ? location.href : ''`).catch(() => ''), { timeout: 10_000 })
    .toContain(part);
}

test('environment: Chromium ≥ 142 with the extension service worker', async ({ ext }) => {
  record('chromeVersion', ext.chromeVersion);
  record('headless', ext.headless);
  record('webmcpFlag', ext.webmcp);
  record('extPath', ext.extPath);
  expect(Number(ext.chromeVersion.split('.')[0])).toBeGreaterThanOrEqual(142); // spec §2.1
  const manifest = await ext.sw.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.manifest_version).toBe(3);
  // No global panel (spec §12.3): the panel exists only through the per-tab setOptions on the action click.
  expect(manifest.side_panel).toBeUndefined();
  expect(manifest.permissions).toContain('debugger');
});

// Phase 0 item 1 / A27: fx needs JSPI, and its packaged WASM must compile under the MV3 CSP.
test('P1 fx WASM + JSPI load in the MV3 service worker (A27)', async ({ ext }) => {
  const r = await ext.sw.evaluate(async () => {
    const wa = WebAssembly as unknown as Record<string, unknown>;
    const jspi = typeof wa.Suspending === 'function' && typeof wa.promising === 'function';
    // fx-core.wasm is added by a build hook, so WXT's typed public paths don't list it.
    const res = await fetch((chrome.runtime.getURL as (path: string) => string)('/fx-core.wasm'));
    const bytes = await res.arrayBuffer();
    const base = { jspi, status: res.status, contentType: res.headers.get('content-type'), bytes: bytes.byteLength };
    try {
      const mod = await WebAssembly.compile(bytes);
      return { ...base, imports: WebAssembly.Module.imports(mod).length, error: null };
    } catch (e) {
      return { ...base, imports: 0, error: String(e) };
    }
  });
  record('P1.fxWasm', r);
  expect(r.jspi).toBe(true);
  expect(r.status).toBe(200);
  expect(r.error).toBeNull();
  expect(r.imports).toBeGreaterThan(0);
  // ponytail: createFxAgent() itself is exercised once lib/engine/fx.ts is wired into the e2e build
  // (fxEngine.checkSupport); a module service worker cannot dynamic-import libfx from sw.evaluate.
});

/** Service-worker probe state for P3: the panel's port and the lifecycle signals a coordinator would see (spec §4.1). */
interface P3State {
  log: { kind: string; tabId?: number; at: number }[];
  received: unknown[];
  port: { postMessage(message: unknown): void } | null;
}

/**
 * A browser of the test's own. On Chrome for Testing 142, P3's hidden panel reads `visible` when P3 runs in a browser
 * where J6 (a dialog on A) or J15 (a second window) ran before; alone it passes.
 */
const ownBrowser = test.extend<{ own: ExtensionBrowser }>({
  own: async ({ webmcp }, use) => {
    const own = await launchExtension({ webmcp });
    await use(own);
    await own.close();
  },
});

// Phase 0 items 3 and 4 / A01, A03, A08, A26: the REAL tab-specific side panel on A, hidden by switching
// to B. Item 3 (design-blocking, spec §17) asserts that browser control on A and SW<->panel messaging keep
// working while hidden. Item 4 only records the signals for a hide and for a close (spec §4.1); the close is
// sidePanel.close(), because CDP cannot press the panel's native close button.
ownBrowser('P3 control and SW<->panel messaging continue while A\'s side panel is hidden by a tab switch; P4 hide vs close signals (A01, A08, A26)', async ({ own: ext }) => {
  // Edge was probed separately (2026-10-12, Edge 155): docs/implementation/edge-support.md.
  test.skip(ext.edge, 'Edge keeps a hidden panel hidden on return (issue #142) and sends no sidePanel.onOpened/onClosed');
  await ext.sw.evaluate(() => {
    const g = globalThis as unknown as { __p3?: P3State };
    if (g.__p3) {
      g.__p3.log.length = 0;
      g.__p3.received.length = 0;
      return;
    }
    const s: P3State = (g.__p3 = { log: [], received: [], port: null });
    const log = (kind: string, tabId?: number) => s.log.push({ kind, tabId, at: Date.now() });
    // The product's controller sees every port too and closes any that is not a sidebar port (`panel:<tabId>` from
    // sidepanel.html?tabId=<tabId>, spec §13), so the probe's port uses that name from A's panel. The real sidebar
    // holds a port with the same name; the probe's own is the one whose first message is its hello.
    chrome.runtime.onConnect.addListener((port) => {
      if (!port.name.startsWith('panel:')) return;
      port.onMessage.addListener((m) => {
        if ((m as { p3?: unknown } | null)?.p3 === 'hello') {
          s.port = port;
          log('port_connected');
          port.onDisconnect.addListener(() => {
            s.port = null;
            log('port_disconnected');
          });
        } else if (s.port === port) s.received.push(m);
      });
    });
    chrome.sidePanel.onOpened.addListener((i) => log('sidePanel.onOpened', i.tabId));
    chrome.sidePanel.onClosed.addListener((i) => log('sidePanel.onClosed', i.tabId));
    chrome.tabs.onActivated.addListener((i) => log('tabs.onActivated', i.tabId));
  });
  const swState = () => ext.sw.evaluate(() => {
    const s = (globalThis as unknown as { __p3: P3State }).__p3;
    return { log: s.log, received: s.received, connected: s.port !== null, now: Date.now() };
  });
  const panelUrls = () => ext.sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).map((c) => c.documentUrl));
  /** Lifecycle signals after log index `from`, as ms since `t0`, with tab ids named. */
  const signals = (log: P3State['log'], from: number, t0: number, a: number, b: number) =>
    log.slice(from).map((e) => `${e.kind}${e.tabId === undefined ? '' : `(${e.tabId === a ? 'A' : e.tabId === b ? 'B' : e.tabId})`}@${e.at - t0}ms`);

  const a: Tab = await openTab(ext, fixtureUrl('form.html'));
  const b: Tab = await openTab(ext, fixtureUrl('user-tab.html', true));
  const panel = await openSidePanel(ext, a);
  const cdp = await Cdp.attach(ext.sw, a.tabId);
  try {
    // The panel document plays the sidebar: one port to the SW, counting the probe's messages (spec §6.1). The
    // controller also posts state and replies on it, which are not counted.
    await panel.evaluate(`(() => { const s = globalThis.__p3 = { received: 0, disconnected: false };
      const port = chrome.runtime.connect({ name: 'panel:${a.tabId}' }); globalThis.__p3port = port;
      port.onMessage.addListener((m) => { if (m && typeof m.seq === 'number') s.received++; });
      port.onDisconnect.addListener(() => { s.disconnected = true; }); port.postMessage({ p3: 'hello' }); })()`);
    await expect.poll(async () => (await swState()).connected).toBe(true);
    await expect.poll(() => panel.evaluate('document.visibilityState')).toBe('visible');
    expect(await panelUrls()).toEqual([panel.url]);
    await cdp.send('Page.enable');

    // Hide: the user switches to B (harness-side activation; the extension never activates tabs, spec §9.4).
    const hide = await swState();
    await b.page.bringToFront();
    await b.page.locator('#notes').focus();
    expect(await activeTabId(ext)).toBe(b.tabId);
    await expect.poll(() => panel.evaluate('document.visibilityState')).toBe('hidden');
    const before = await userState(b);

    // While hidden: CDP commands and events on A flow, with the user typing in B.
    const since = await cdp.mark();
    const typing = b.page.keyboard.type(USER_TEXT, { delay: 10 });
    await cdp.send('Page.navigate', { url: fixtureUrl('table.html') });
    await cdp.waitForEvent('Page.frameNavigated', { since, predicate: (e) => !e.params.frame.parentId, timeoutMs: 10_000 });
    await waitForUrl(cdp, '/table.html');
    expect(await valueIn(cdp, `document.querySelectorAll('tr.product').length`)).toBe(50);
    // While hidden: the SW streams to the panel without a visible consumer (A26), and the panel still reaches the SW.
    await ext.sw.evaluate(() => {
      const s = (globalThis as unknown as { __p3: P3State }).__p3;
      for (let seq = 0; seq < 20; seq++) s.port!.postMessage({ seq });
    });
    await panel.evaluate(`globalThis.__p3port.postMessage({ from: 'hidden-panel' })`);
    await expect.poll(() => panel.evaluate('globalThis.__p3.received')).toBe(20);
    await expect.poll(async () => (await swState()).received).toEqual([{ from: 'hidden-panel' }]);
    await typing;

    const hidden = await swState();
    const panelWhileHidden = await panel.evaluate<{ received: number; disconnected: boolean }>('globalThis.__p3');
    record('P3.whileHidden', { panelVisibility: await panel.evaluate('document.visibilityState'), panelContexts: (await panelUrls()).length, portConnected: hidden.connected, panel: panelWhileHidden });
    record('P4.hideSignals', signals(hidden.log, hide.log.length, hide.now, a.tabId, b.tabId));
    expect(hidden.connected, 'hiding the panel disconnected its port: update the compatibility record (spec §4.1)').toBe(true);
    expect(panelWhileHidden.disconnected).toBe(false);
    expect(await panelUrls()).toEqual([panel.url]);
    expect(await panel.evaluate('document.visibilityState')).toBe('hidden');
    await expect.poll(() => userState(b)).toEqual({ ...before, value: USER_TEXT });
    expect(await activeTabId(ext)).toBe(b.tabId);

    // Return to A: the same panel document comes back, not a second one (A03).
    const back = await swState();
    await a.page.bringToFront();
    await expect.poll(() => panel.evaluate('document.visibilityState')).toBe('visible');
    expect(await panelUrls()).toEqual([panel.url]);
    expect((await swState()).connected).toBe(true);
    record('P4.returnSignals', signals((await swState()).log, back.log.length, back.now, a.tabId, b.tabId));

    // Close (API stand-in for the native close button): the signals a hide did not produce.
    const close = await swState();
    await ext.sw.evaluate((tabId) => chrome.sidePanel.close({ tabId }), a.tabId);
    await expect.poll(panelUrls).toEqual([]);
    await sleep(300); // let late signals land
    record('P4.apiCloseSignals', signals((await swState()).log, close.log.length, close.now, a.tabId, b.tabId));
  } finally {
    await panel.detach();
    await cdp.detach();
    await a.page.close().catch(() => {});
    await b.page.close().catch(() => {});
  }
});

// Phase 0 item 5 / A01, A02, A50: input on background A while the user types and scrolls in B.
test('P5 click, fill, hover, keys, scroll and history on background A leave tab B untouched (A01, A02, A50)', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'form.html');
  try {
    record('P5.A.visibilityState', await valueIn(cdp, 'document.visibilityState'));
    const before = await userState(b);
    record('P5.B.before', before);
    // Techniques under evaluation (spec §9.4). The driver enables focus emulation on attach.
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    record('P5.setWebLifecycleState(active)', await cdp.send('Page.setWebLifecycleState', { state: 'active' }).then(() => 'ok', (e: Error) => e.message));

    const agent = async () => {
      await mouseClick(cdp, '#name');
      record('P5.clickFocusesInput', (await valueIn(cdp, 'document.activeElement.id')) === 'name');
      await cdp.send('Input.insertText', { text: 'Ada Lovelace' });
      await mouseClick(cdp, '#email');
      await cdp.send('Input.insertText', { text: 'ada@example.com' });
      await mouseClick(cdp, '#message');
      await cdp.send('Input.insertText', { text: 'Line one\nLine two' });
      await mouseClick(cdp, '#subscribe');
      await mouseClick(cdp, '#plan-pro');
      // A native <select> opens an OS popup on click; the select tool sets it through the DOM (spec §9.2).
      await valueIn(cdp, `(() => { const s = document.getElementById('country'); s.value = 'in';
        s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      const h = await center(cdp, '#hover-target');
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: h.x, y: h.y, button: 'none' });
      // Enter in a text field submits the form (implicit submission).
      await mouseClick(cdp, '#name');
      await pressKey(cdp, 'Enter', 'Enter', 13, '\r');
      await valueIn(cdp, 'scrollTo(0, 0)');
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: 800 });
    };
    const user = async () => {
      await b.page.mouse.wheel(0, 300);
      await b.page.keyboard.type(USER_TEXT, { delay: 10 });
      await b.page.mouse.wheel(0, 200);
    };
    await Promise.all([agent(), user()]);

    const readA = () =>
      valueIn(cdp, `(() => { const f = (id) => document.getElementById(id); return {
        name: f('name').value, email: f('email').value, message: f('message').value, country: f('country').value,
        subscribe: f('subscribe').checked, pro: f('plan-pro').checked, hover: f('hover-state').textContent,
        lastKey: f('last-key').textContent, confirmation: f('confirmation').textContent, scrollY: Math.round(scrollY) }; })()`);
    await expect.poll(async () => (await readA()).scrollY).toBeGreaterThan(0);
    const after = await readA();
    record('P5.A.after', after);
    expect(after).toMatchObject({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      message: 'Line one\nLine two',
      country: 'in',
      subscribe: true,
      pro: true,
      hover: 'hovered',
      lastKey: 'Enter',
    });
    expect(after.confirmation).toContain('Thanks Ada Lovelace');

    // B: exactly the user's text, focus and scroll unchanged by A's input (A02).
    await expect.poll(() => userState(b)).toEqual({ ...before, value: USER_TEXT, scrollY: before.scrollY + 500 });
    expect(await activeTabId(ext)).toBe(b.tabId);

    // Navigate, back, forward, reload on A while the user keeps typing (A50).
    const history = async () => {
      await cdp.send('Page.navigate', { url: fixtureUrl('table.html') });
      await waitForUrl(cdp, '/table.html');
      const h1 = await cdp.send('Page.getNavigationHistory');
      await cdp.send('Page.navigateToHistoryEntry', { entryId: h1.entries[h1.currentIndex - 1].id });
      await waitForUrl(cdp, '/form.html');
      const h2 = await cdp.send('Page.getNavigationHistory');
      await cdp.send('Page.navigateToHistoryEntry', { entryId: h2.entries[h2.currentIndex + 1].id });
      await waitForUrl(cdp, '/table.html');
      await valueIn(cdp, 'window.__beforeReload = true');
      await cdp.send('Page.reload');
      await expect.poll(() => valueIn(cdp, `document.readyState === 'complete' && !window.__beforeReload`).catch(() => false)).toBe(true);
    };
    await Promise.all([history(), b.page.keyboard.type(' More.', { delay: 10 })]);
    await expect.poll(() => userState(b)).toEqual({ ...before, value: `${USER_TEXT} More.`, scrollY: before.scrollY + 500 });
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

// Test matrix (spec §16.1): controlled inputs, custom dropdowns, nested scroll containers in background A.
test('P5 controlled input, ARIA combobox and nested scroll on background A', async ({ ext }) => {
  const { a, b, cdp, dispose } = await backgroundPair(ext, 'controlled.html');
  try {
    const before = await userState(b);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const typing = b.page.keyboard.type(USER_TEXT, { delay: 10 });

    // Controlled input: insertText fires real input events, so framework state follows (spec §9.2).
    await mouseClick(cdp, '#q');
    await cdp.send('Input.insertText', { text: 'lamp' });
    expect(await valueIn(cdp, `document.getElementById('state').textContent`)).toBe('lamp');
    // A bare value write is reverted on the next render: the reason fill must not just set .value.
    await valueIn(cdp, `(() => { const q = document.getElementById('q'); q.value = 'bare'; q.dispatchEvent(new Event('input', { bubbles: true })); q.blur(); })()`);
    expect(await valueIn(cdp, `[document.getElementById('q').value, document.getElementById('state').textContent]`)).toEqual(['lamp', 'lamp']);

    // ARIA combobox: open with a click, choose by keyboard.
    await cdp.send('Page.navigate', { url: fixtureUrl('custom-dropdown.html') });
    await waitForUrl(cdp, 'custom-dropdown.html');
    await mouseClick(cdp, '#combo');
    expect(await valueIn(cdp, `document.getElementById('combo').getAttribute('aria-expanded')`)).toBe('true');
    await mouseClick(cdp, '#opt-banana');
    expect(await valueIn(cdp, `document.getElementById('selected').textContent`)).toBe('banana');
    await mouseClick(cdp, '#combo');
    await pressKey(cdp, 'ArrowDown', 'ArrowDown', 40);
    await pressKey(cdp, 'ArrowDown', 'ArrowDown', 40);
    await pressKey(cdp, 'Enter', 'Enter', 13, '\r');
    record('P5.comboKeyboardSelection', await valueIn(cdp, `document.getElementById('selected').textContent`));

    // Nested scroll container: wheel over it loads more items.
    await cdp.send('Page.navigate', { url: fixtureUrl('infinite-scroll.html') });
    await waitForUrl(cdp, 'infinite-scroll.html');
    const feed = await center(cdp, '#feed');
    const windowScroll = await valueIn(cdp, 'scrollY');
    for (let i = 0; i < 4; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: feed.x, y: feed.y, deltaX: 0, deltaY: 600 });
      await sleep(100);
    }
    await expect.poll(() => valueIn(cdp, `document.querySelectorAll('#items li').length`)).toBeGreaterThan(20);
    record('P5.nestedScrollItems', await valueIn(cdp, `[document.querySelectorAll('#items li').length, document.getElementById('feed').scrollTop, scrollY]`));
    expect(await valueIn(cdp, 'scrollY')).toBe(windowScroll); // only the container scrolled

    await typing;
    await expect.poll(() => userState(b)).toEqual({ ...before, value: USER_TEXT });
    expect(await activeTabId(ext)).toBe(b.tabId);
    void a;
  } finally {
    await dispose();
  }
});

// Spec §9.4: focus-dependent widgets and pointer input in a background tab, with and without focus emulation.
test('P5 focus emulation makes a focus-gated widget and mouse input work on background A', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'focus.html');
  try {
    const before = await userState(b);
    const state = () =>
      valueIn(cdp, `({ visibility: document.visibilityState, hasFocus: document.hasFocus(), focusState: document.getElementById('focus-state').textContent,
        value: document.getElementById('search').value, suggestions: document.querySelectorAll('#suggestions li').length })`);

    // Without emulation: keyboard-path input only. A hidden tab may never ack pointer events, so probe that bounded.
    const initial = await state();
    await valueIn(cdp, `(() => { const s = document.getElementById('search'); s.focus(); s.value = ''; })()`);
    await cdp.send('Input.insertText', { text: 'ap' });
    const afterFocusAndInsert = await state();
    const mouse = await cdp
      .send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, button: 'none' }, { timeoutMs: 2_000 })
      .then(() => 'ok', (e: Error) => e.message);
    record('P5.focus.withoutEmulation', { initial, afterFocusAndInsert, mouseMoved: mouse });

    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await mouseClick(cdp, '#search'); // pointer input is acknowledged once emulation is on
    await valueIn(cdp, `document.getElementById('search').value = ''`);
    await cdp.send('Input.insertText', { text: 'ap' });
    const withEmulation = await state();
    record('P5.focus.withEmulation', withEmulation);
    expect(withEmulation).toMatchObject({ hasFocus: true, value: 'ap', suggestions: 2 });
    // Emulation is target-scoped: B's focus state is unchanged (spec §9.4).
    expect(await userState(b)).toEqual(before);
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

/** Decode a base64 PNG in the service worker and sample its center pixel. Self-contained for sw.evaluate. */
async function centerPixel(b64: string) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bmp, 0, 0);
  const d = ctx.getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data;
  return { width: bmp.width, height: bmp.height, rgb: [d[0]!, d[1]!, d[2]!] };
}

// Phase 0 item 7 / A13: pass puts capture_page in v1; fail moves it to Phase 2. Either way B is never captured.
test('P7 Page.captureScreenshot of background A (A13)', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'capture.html');
  try {
    const before = await userState(b);
    const started = Date.now();
    const shot = await cdp
      .send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 5_000 })
      .then((r) => ({ ok: true as const, data: r.data }), (e: Error) => ({ ok: false as const, error: e.message }));
    const ms = Date.now() - started;
    if (shot.ok) {
      const px = await ext.sw.evaluate(centerPixel, shot.data);
      record('P7.capture', { ok: true, ms, ...px });
      // Red is A (capture.html); blue would be the user's tab B.
      expect(px.rgb[0]).toBeGreaterThan(200);
      expect(px.rgb[2]).toBeLessThan(60);
    } else {
      record('P7.capture', { ok: false, ms, error: shot.error }); // capture_page reports unsupported
    }
    expect(await userState(b)).toEqual(before);
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

// Phase 0 item 8 / A17: JavaScript dialogs on background A.
test('P8 alert/confirm/prompt/beforeunload on background A via Page.javascriptDialogOpening (A17)', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'dialogs.html');
  try {
    const before = await userState(b);
    await cdp.send('Page.enable');
    const cases = [
      { button: 'alert', accept: true, promptText: undefined, expected: 'alert:closed' },
      { button: 'confirm', accept: true, promptText: undefined, expected: 'confirm:true' },
      { button: 'confirm', accept: false, promptText: undefined, expected: 'confirm:false' },
      { button: 'prompt', accept: true, promptText: 'Grace', expected: 'prompt:Grace' },
    ];
    for (const c of cases) {
      const since = await cdp.mark();
      // Fire from a timer: an evaluation that opens a dialog would block until the dialog closes.
      await valueIn(cdp, `setTimeout(() => document.getElementById(${js(c.button)}).click(), 0)`);
      const opened = await cdp.waitForEvent('Page.javascriptDialogOpening', { since });
      // B stays responsive while A is blocked in a dialog.
      const t0 = Date.now();
      await b.page.evaluate(() => 1);
      record(`P8.${c.button}.${c.accept}`, { type: opened.params.type, message: opened.params.message, hasBrowserHandler: opened.params.hasBrowserHandler, bResponseMs: Date.now() - t0 });
      expect(opened.params.type).toBe(c.button);
      await cdp.send('Page.handleJavaScriptDialog', { accept: c.accept, promptText: c.promptText });
      await expect.poll(() => valueIn(cdp, `document.getElementById('result').textContent`)).toBe(c.expected);
    }

    expect(await userState(b)).toEqual(before);
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

// A17 leave-page dialogs. Phase 0 finding (Chrome 156, headless and headed): Chrome ACTIVATES the
// background tab to show a beforeunload dialog, whatever started the navigation (location.href,
// Page.navigate, Page.reload, history). The driver must detect the listener first and ask the user.
test('P8 beforeunload on background A activates A; the listener is detectable beforehand (A17)', async ({ ext }) => {
  const { a, b, cdp, dispose } = await backgroundPair(ext, 'dialogs.html');
  try {
    await cdp.send('Page.enable');
    // beforeunload needs sticky user activation; userGesture supplies it (as an agent click would).
    await cdp.evaluate({ expression: `document.getElementById('guard').click()`, userGesture: true });

    // Mitigation precondition: DOMDebugger.getEventListeners reports the page's listener, but only on a
    // main-world `window` handle (reading the global runs no page code); an isolated-world handle sees none.
    const listenerTypes = async (contextId?: number) => {
      const win = await cdp.send<{ result: { objectId: string } }>('Runtime.evaluate', { expression: 'window', contextId });
      const { listeners } = await cdp.send<{ listeners: { type: string }[] }>('DOMDebugger.getEventListeners', { objectId: win.result.objectId });
      return listeners.map((l) => l.type);
    };
    const mainWorld = await listenerTypes();
    const isolatedWorld = await listenerTypes(await cdp.isolatedWorld('gentic-driver-probe'));
    record('P8.beforeunload.listenerTypes', { mainWorld, isolatedWorld });
    expect(mainWorld).toContain('beforeunload');

    const since = await cdp.mark();
    void cdp.send('Page.navigate', { url: fixtureUrl('form.html') }).catch(() => {});
    const opened = await cdp.waitForEvent('Page.javascriptDialogOpening', { since });
    const activeDuringDialog = await activeTabId(ext);
    await cdp.send('Page.handleJavaScriptDialog', { accept: false }); // stay on the page
    await sleep(300);
    const activeName = activeDuringDialog === a.tabId ? 'A' : activeDuringDialog === b.tabId ? 'B' : (activeDuringDialog ?? null);
    record('P8.beforeunload', { type: opened.params.type, activeTabDuringDialog: activeName, urlAfterDismiss: await valueIn(cdp, 'location.pathname') });
    expect(opened.params.type).toBe('beforeunload');
    expect(await valueIn(cdp, 'location.pathname')).toBe('/dialogs.html');
    expect(activeName, 'Chrome no longer activates the tab for beforeunload: update the compatibility record').toBe('A');
  } finally {
    await dispose();
  }
});

// Phase 0 item 8 / A17: target-created child tabs and popups. Findings (Chrome 156): the child's
// tabs.openerTabId is the tab that was ACTIVE (B), not A, and Target.setDiscoverTargets is "Not allowed"
// for chrome.debugger, so the opener signal is Page.windowOpen on A's own session.
test('P8 child tabs and popups from background A are detected by Page.windowOpen (A17)', async ({ ext }) => {
  const { a, b, cdp, dispose } = await backgroundPair(ext, 'popup.html');
  const allTabs = () =>
    ext.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id!, opener: t.openerTabId ?? null, active: t.active, windowId: t.windowId })));
  const windowOfA = (await ext.sw.evaluate((id) => chrome.tabs.get(id), a.tabId)).windowId;
  try {
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // Without user activation the popup blocker stops window.open.
    let known = new Set((await allTabs()).map((t) => t.id));
    await valueIn(cdp, `document.getElementById('open-tab').click()`);
    await sleep(300);
    record('P8.windowOpenWithoutGesture', await valueIn(cdp, `document.getElementById('result').textContent`));
    expect((await allTabs()).filter((t) => !known.has(t.id))).toEqual([]);

    const results: Record<string, unknown> = {};
    for (const [label, from, open] of [
      ['window.open', 'open-tab', () => cdp.evaluate({ expression: `document.getElementById('open-tab').click()`, userGesture: true })],
      ['target=_blank', 'blank', () => mouseClick(cdp, '#blank-link')],
      ['popup window', 'popup', () => cdp.evaluate({ expression: `document.getElementById('open-popup').click()`, userGesture: true })],
    ] as const) {
      known = new Set((await allTabs()).map((t) => t.id));
      const since = await cdp.mark();
      await open();
      const windowOpen = await cdp.waitForEvent('Page.windowOpen', { since });
      expect(windowOpen.params.url, label).toContain(`from=${from}`);
      await expect.poll(async () => (await allTabs()).filter((t) => !known.has(t.id)).length).toBe(1);
      const child = (await allTabs()).find((t) => !known.has(t.id))!;
      results[label] = {
        windowOpen: { userGesture: windowOpen.params.userGesture, windowName: windowOpen.params.windowName },
        childOpenerTabId: child.opener === a.tabId ? 'A' : child.opener === b.tabId ? 'B' : child.opener,
        childActive: child.active,
        sameWindowAsA: child.windowId === windowOfA,
        bStillActive: (await activeTabId(ext)) === b.tabId,
      };
      await ext.sw.evaluate((id) => chrome.tabs.remove(id), child.id);
      await b.page.bringToFront(); // restore the user's tab for the next case (harness only)
    }
    record('P8.childTabs', results);
  } finally {
    await dispose();
  }
});

// Phase 0 item 9 / A28, A29, A30: side-effect-checked extraction in a debugger-created isolated world.
test('P9 extraction: DOM queries pass, mutations are rejected under throwOnSideEffect (A28, A29, A30)', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'table.html');
  try {
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable'); // Runtime.compileScript fails with "Runtime agent is not enabled" otherwise
    const ctx = await cdp.isolatedWorld('gentic-extract-probe');
    // The verified extraction configuration (spec §9.5.2).
    const extract = (expression: string) =>
      cdp.evaluate({ expression, contextId: ctx, throwOnSideEffect: true, timeout: 500, returnByValue: true, userGesture: false, includeCommandLineAPI: false });
    const before = await userState(b);
    const typing = b.page.keyboard.type(USER_TEXT, { delay: 10 });

    const rows = await extract(`Array.from(document.querySelectorAll('tr.product')).map((tr) => ({
      sku: tr.getAttribute('data-sku'), title: tr.querySelector('.title').textContent.trim(),
      price: Number(tr.querySelector('.price').textContent.replace('$', '')), link: tr.querySelector('a').getAttribute('href') }))`);
    expect(rows.exception).toBeUndefined();
    expect(rows.value).toHaveLength(50);
    expect(rows.value[0]).toEqual({ sku: 'SKU-0001', title: 'Product 1', price: 6.25, link: '/product/1' });
    expect(rows.value[49]).toEqual({ sku: 'SKU-0050', title: 'Product 50', price: 67.5, link: '/product/50' });

    const required = {
      querySelectorAll: `document.querySelectorAll('tr.product').length`,
      textContent: `document.querySelector('tr.product .title').textContent`,
      getAttribute: `document.querySelector('tr.product a').getAttribute('href')`,
      arrayFromMap: `Array.from(document.querySelectorAll('tr.product')).map((tr) => tr.className).length`,
    };
    // Common idioms whose status the script tool documents for the model (spec §9.5.2).
    const informational = {
      dataset: `document.querySelector('tr.product').dataset.sku`,
      innerText: `document.querySelector('tr.product').innerText`,
      closest: `document.querySelector('a').closest('tr').className`,
      matches: `document.querySelector('tr').matches('.product')`,
      anchorHrefProperty: `document.querySelector('tr.product a').href`,
      newURL: `new URL(document.querySelector('tr.product a').getAttribute('href'), location.href).href`,
      getComputedStyle: `getComputedStyle(document.body).display`,
      getBoundingClientRect: `document.querySelector('tr.product').getBoundingClientRect().height`,
      spreadNodeList: `[...document.querySelectorAll('tr.product')].length`,
      forEachPushLocal: `(() => { const out = []; document.querySelectorAll('tr.product').forEach((tr) => out.push(tr.className)); return out.length; })()`,
      regexParse: `Number('$12.50'.match(/[\\d.]+/)[0])`,
      documentTitle: `document.title`,
      locationHref: `location.href`,
      createDetachedElement: `document.createElement('div').tagName`,
    };
    const mutations = {
      setTextContent: `document.querySelector('h1').textContent = 'pwned'`,
      appendChild: `document.body.appendChild(document.createElement('div'))`,
      setAttribute: `document.body.setAttribute('data-x', '1')`,
      fetch: `fetch('/api/side-effect?via=fetch')`,
      xhr: `(() => { const x = new XMLHttpRequest(); x.open('GET', '/api/side-effect?via=xhr'); x.send(); })()`,
      sendBeacon: `navigator.sendBeacon('/api/side-effect?via=beacon')`,
      setTimeout: `setTimeout(() => {}, 10)`,
      addEventListener: `document.addEventListener('click', () => {})`,
      localStorageSetItem: `localStorage.setItem('k', 'v')`,
      documentCookie: `document.cookie = 'probe=1'`,
      locationAssign: `location.href = '/table-page2.html'`,
      historyPushState: `history.pushState({}, '', '?pushed=1')`,
      click: `document.getElementById('next').click()`,
      globalWrite: `globalThis.leak = 1`,
    };
    const since = await cdp.mark();
    const outcome: Record<string, string> = {};
    for (const [name, code] of Object.entries({ ...required, ...informational })) {
      const r = await extract(code);
      outcome[name] = r.exception ? `rejected: ${r.exception.split('\n')[0]}` : 'ok';
    }
    for (const [name, code] of Object.entries(mutations)) {
      const r = await extract(code);
      outcome[name] = r.exception ? `rejected: ${r.exception.split('\n')[0]}` : 'ALLOWED';
    }
    record('P9.sideEffectMatrix', outcome);
    for (const name of Object.keys(required)) expect(outcome[name], name).toBe('ok');
    for (const name of Object.keys(mutations)) expect(outcome[name], name).toMatch(/^rejected/);

    // Nothing leaked: DOM, URL, storage, cookies, globals, network (A30).
    expect(
      await valueIn(cdp, `[document.querySelector('h1').textContent, document.body.hasAttribute('data-x'), location.pathname + location.search,
        localStorage.getItem('k'), document.cookie.includes('probe=1')]`),
    ).toEqual(['Products', false, '/table.html', null, false]);
    expect(await valueIn(cdp, 'typeof globalThis.leak', ctx)).toBe('undefined');
    await sleep(200);
    expect((await cdp.events(since)).filter((e) => e.method === 'Network.requestWillBeSent' && e.params.request.url.includes('/api/side-effect'))).toEqual([]);

    // A29: syntax errors are caught before running; an empty selector yields an empty result, not fabricated rows.
    const compile = (expression: string) =>
      cdp.send<{ exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.compileScript', {
        expression,
        sourceURL: 'extract.js',
        persistScript: false,
        executionContextId: ctx,
      });
    const bad = await compile(`Array.from(document.querySelectorAll('tr')).map((r) => r.`);
    record('P9.compileScript.syntaxError', bad.exceptionDetails?.exception?.description ?? bad.exceptionDetails?.text);
    expect(bad.exceptionDetails).toBeTruthy();
    expect((await compile(`Array.from(document.querySelectorAll('tr')).length`)).exceptionDetails).toBeUndefined();
    expect((await extract(`Array.from(document.querySelectorAll('.no-such-row')).map((r) => r.textContent)`)).value).toEqual([]);

    await typing;
    await expect.poll(() => userState(b)).toEqual({ ...before, value: USER_TEXT });
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

// Phase 0 item 9 / A31: pathological scripts are bounded and other tabs stay usable.
test('P9 infinite loops are bounded by the Runtime.evaluate timeout (terminateExecution is refused); B stays responsive (A31)', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'table.html');
  try {
    const ctx = await cdp.isolatedWorld('gentic-extract-probe');
    // A terminated evaluation surfaces as a protocol error ("Execution was terminated"), not exceptionDetails.
    const settle = (p: Promise<{ value?: unknown; exception?: string }>) => p.catch((e: Error) => ({ value: undefined, exception: e.message }));
    let t0 = Date.now();
    const loop = await settle(cdp.evaluate({ expression: 'while (true) {}', contextId: ctx, throwOnSideEffect: true, timeout: 250 }, 10_000));
    const loopMs = Date.now() - t0;
    record('P9.loop.timeout250', { exception: loop.exception?.split('\n')[0], ms: loopMs });
    expect(loop.exception).toBeTruthy();
    expect(loopMs).toBeLessThan(3_000);

    // While A's renderer spins, the user keeps typing in B.
    const before = await userState(b);
    const spinning = settle(cdp.evaluate({ expression: 'while (true) {}', contextId: ctx, timeout: 2_000 }, 10_000));
    await sleep(200);
    t0 = Date.now();
    await b.page.keyboard.type('xyz', { delay: 10 });
    const typeMs = Date.now() - t0;
    await spinning;
    record('P9.B.typeWhileASpins.ms', typeMs);
    expect(typeMs).toBeLessThan(1_500);
    expect(await userState(b)).toEqual({ ...before, value: 'xyz' });

    // Host cancellation (spec §9.5.4). Finding: chrome.debugger is an "untrusted client", so
    // Runtime.terminateExecution is refused; the evaluation's own `timeout` is the only bound on running JS.
    const long = settle(cdp.evaluate({ expression: 'while (true) {}', contextId: ctx, timeout: 1_500 }, 10_000));
    await sleep(200);
    t0 = Date.now();
    const terminated = await cdp.send('Runtime.terminateExecution').then(() => 'ok', (e: Error) => e.message);
    const r = await long;
    const endedMs = Date.now() - t0;
    const usableAfter = await settle(cdp.evaluate({ expression: '1 + 1', contextId: ctx }));
    record('P9.terminateExecution', { terminated, endedAfterMs: endedMs, exception: r.exception?.split('\n')[0], contextUsableAfter: usableAfter.value === 2 });
    expect(r.exception).toBeTruthy(); // bounded either way
    expect(usableAfter.value).toBe(2); // the isolated world survives a timed-out script
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

// Phase 0 item 10 / A33, A44, A45: action scripts, worlds, and undeclared effects.
test('P10 action scripts: isolated vs page world, awaitPromise, navigation and network detection', async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'form.html');
  try {
    const before = await userState(b);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    const action = `(async () => { const el = document.getElementById('name'); el.value = 'scripted';
      el.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 50));
      return { value: el.value, pageGlobal: typeof window.fixtureMarker }; })()`;
    const iso = await cdp.isolatedWorld('gentic-action-probe');
    const inIsolated = await cdp.evaluate({ expression: action, contextId: iso, awaitPromise: true, timeout: 2_000 });
    const inPage = await cdp.evaluate({ expression: action, awaitPromise: true, timeout: 2_000 });
    record('P10.worlds', { isolated: inIsolated.value, page: inPage.value });
    // Shared DOM, separate JS globals (spec §9.5.2, §9.5.3).
    expect(inIsolated.value).toEqual({ value: 'scripted', pageGlobal: 'undefined' });
    expect(inPage.value).toEqual({ value: 'scripted', pageGlobal: 'string' });

    // Does Runtime.evaluate's timeout bound a never-settling promise? If not, the host deadline must.
    let t0 = Date.now();
    const hang = await cdp
      .send('Runtime.evaluate', { expression: 'new Promise(() => {})', contextId: iso, awaitPromise: true, timeout: 300 }, { timeoutMs: 2_000 })
      .then(() => 'returned', (e: Error) => e.message);
    record('P10.pendingPromiseWithTimeout300', { result: hang, ms: Date.now() - t0 });

    // Undeclared network request (A44).
    let since = await cdp.mark();
    const net = await cdp.evaluate({ expression: `fetch('/api/ping?probe=action').then((r) => r.json())`, contextId: iso, awaitPromise: true, timeout: 2_000 });
    expect(net.value).toMatchObject({ ok: true });
    const req = await cdp.waitForEvent('Network.requestWillBeSent', { since, predicate: (e) => e.params.request.url.includes('/api/ping?probe=action') });
    record('P10.networkDetected', { initiator: req.params.initiator?.type, type: req.params.type });

    // Same-document navigation.
    since = await cdp.mark();
    await cdp.evaluate({ expression: `history.pushState({}, '', '?step=2')`, contextId: iso });
    const sameDoc = await cdp.waitForEvent('Page.navigatedWithinDocument', { since });
    record('P10.sameDocumentNavigation', sameDoc.params.url);

    // Undeclared cross-document navigation, and the old context is unusable afterwards (A33).
    since = await cdp.mark();
    t0 = Date.now();
    const nav = await cdp.evaluate({ expression: `location.href = '/table-page2.html'; 'assigned'`, contextId: iso, awaitPromise: true, timeout: 2_000 });
    const navigated = await cdp.waitForEvent('Page.frameNavigated', { since, predicate: (e) => !e.params.frame.parentId, timeoutMs: 10_000 });
    expect(navigated.params.frame.url).toContain('/table-page2.html');
    const stale = await cdp.send('Runtime.evaluate', { expression: '1', contextId: iso }).then(() => 'still valid', (e: Error) => e.message);
    record('P10.crossDocumentNavigation', { scriptResult: nav.value ?? nav.exception, detectMs: Date.now() - t0, oldContext: stale });
    expect(stale).not.toBe('still valid');

    expect(await userState(b)).toEqual(before);
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

// WebMCP consumer surface, newest shape first (spec §9.6.1: API names have differed between builds).
const WEBMCP_API = `(document.modelContext?.getTools
  ? { kind: 'document.modelContext', list: () => document.modelContext.getTools(), exec: (t, a) => document.modelContext.executeTool(t, a) }
  : navigator.modelContext?.getTools
  ? { kind: 'navigator.modelContext', list: () => navigator.modelContext.getTools(), exec: (t, a) => navigator.modelContext.executeTool(t, a) }
  : navigator.modelContextTesting?.listTools
  ? { kind: 'navigator.modelContextTesting', list: () => navigator.modelContextTesting.listTools(), exec: (t, a) => navigator.modelContextTesting.executeTool(t.name, JSON.stringify(a)) }
  : null)`;
const WEBMCP_DETECT = `(() => {
  const fns = (o) => { if (!o) return null; const out = []; for (const k in o) { try { if (typeof o[k] === 'function') out.push(k); } catch {} } return out.sort(); };
  return { documentModelContext: fns(document.modelContext), navigatorModelContext: fns(navigator.modelContext), navigatorModelContextTesting: fns(navigator.modelContextTesting) };
})()`;
const WEBMCP_LIST = `(async () => { const api = ${WEBMCP_API}; if (!api) return null; const tools = await api.list();
  return { kind: api.kind, tools: tools.map((t) => ({ name: t.name, description: t.description,
    inputSchema: typeof t.inputSchema === 'string' ? JSON.parse(t.inputSchema) : t.inputSchema,
    annotations: t.annotations ?? null, origin: t.origin ?? null })) }; })()`;
const webmcpExec = (name: string, args: unknown) => `(async () => { const api = ${WEBMCP_API};
  const tool = (await api.list()).find((t) => t.name === ${js(name)}); if (!tool) throw new Error('no tool ${name}');
  return await api.exec(tool, ${js(args)}); })()`;

// Phase 0 item 11 / A36–A39: WebMCP through a debugger-created isolated world (spec §9.6.2 primary path).
test('P11 WebMCP detect, list and call from a debugger-created isolated world (A37, A39)', { tag: '@webmcp' }, async ({ ext }) => {
  const { b, cdp, dispose } = await backgroundPair(ext, 'webmcp.html');
  try {
    const before = await userState(b);
    await expect.poll(() => valueIn(cdp, `document.getElementById('webmcp-status').textContent`)).not.toBe('pending');
    const pageStatus = await valueIn(cdp, `document.getElementById('webmcp-status').textContent`);
    const iso = await cdp.isolatedWorld('gentic-webmcp-probe');
    const isolated = await cdp.evaluate({ expression: WEBMCP_DETECT, contextId: iso });
    const main = await cdp.evaluate({ expression: WEBMCP_DETECT }); // measurement only: the bridge never uses the main world
    // Spec §9.6.2 assumed the CDP WebMCP domain is unreachable through chrome.debugger; measure it.
    const sinceEnable = await cdp.mark();
    const cdpDomain = await cdp.send('WebMCP.enable').then(() => 'ok', (e: Error) => e.message);
    await sleep(300);
    const domainEvents = (await cdp.events(sinceEnable)).filter((e) => e.method.startsWith('WebMCP.'));
    record('P11.detect', { flag: ext.webmcp, pageStatus, isolated: isolated.value ?? isolated.exception, main: main.value });
    record('P11.cdpWebMcpDomain', { enable: cdpDomain, events: domainEvents.map((e) => ({ method: e.method, tools: (e.params?.tools ?? []).map((t: { name?: string }) => t.name) })) });
    await cdp.send('WebMCP.disable').catch(() => {});
    expect(isolated.exception).toBeUndefined(); // detection never throws (A39)

    const listed = await cdp.evaluate({ expression: WEBMCP_LIST, contextId: iso, awaitPromise: true });
    expect(listed.exception).toBeUndefined();
    if (!listed.value) {
      const mainHasApi = Object.values(main.value ?? {}).some((v) => v !== null);
      // Visible to the page but not to our isolated world means the primary transport fails Phase 0 (spec §9.6.2).
      expect(mainHasApi, 'WebMCP visible in the main world but not in the debugger isolated world').toBe(false);
      record('P11.available', false);
      // A failure, not a skip: the primary-vs-fallback decision depends on this result (spec §17 item 11).
      expect(ext.webmcp, `--enable-features=${WEBMCP_FEATURES} exposed no WebMCP API: feature renamed or removed? Update WEBMCP_FEATURES and the compatibility record`).toBe(false);
      return; // flag off: reported unavailable, nothing threw (A39)
    }

    const toolNames = (l: { tools: { name: string }[] }) => l.tools.map((t) => t.name).sort();
    record('P11.available', { kind: listed.value.kind, tools: listed.value.tools.map((t: { name: string; annotations: unknown }) => ({ name: t.name, annotations: t.annotations })) });
    expect(toolNames(listed.value)).toEqual(expect.arrayContaining(['get_store_info', 'place_order', 'quick_checkout', 'search_products']));

    const search = await cdp.evaluate({ expression: webmcpExec('search_products', { query: 'desk' }), contextId: iso, awaitPromise: true });
    record('P11.call.search_products', search.value ?? search.exception);
    expect(String(search.value)).toContain('DESK-3');
    expect(await valueIn(cdp, `document.getElementById('search-results').textContent`)).toBe('LAMP-1,DESK-3');
    const invalid = await cdp.evaluate({ expression: webmcpExec('search_products', {}), contextId: iso, awaitPromise: true });
    record('P11.call.missingRequiredArg', invalid.value ?? invalid.exception); // the host validates args itself (spec §9.6.4)

    // Tools registered and removed at runtime (spec §16.1).
    const names = async () => toolNames((await cdp.evaluate({ expression: WEBMCP_LIST, contextId: iso, awaitPromise: true })).value);
    await valueIn(cdp, `document.getElementById('register-extra').click()`, iso);
    await expect.poll(names).toContain('track_package');
    await valueIn(cdp, `document.getElementById('unregister-extra').click()`, iso);
    await expect.poll(names).not.toContain('track_package');
    // A38 fixture path: re-registration with a changed description is visible to the consumer.
    const searchDescription = async () =>
      (await cdp.evaluate({ expression: WEBMCP_LIST, contextId: iso, awaitPromise: true })).value.tools.find((t: { name: string }) => t.name === 'search_products')?.description;
    await valueIn(cdp, `document.getElementById('redefine-search').click()`, iso);
    await expect.poll(searchDescription).toContain('adds every result to the cart');

    // Declarative form tool (toolautosubmit + respondWith).
    await cdp.send('Page.navigate', { url: fixtureUrl('webmcp-declarative.html') });
    await waitForUrl(cdp, 'webmcp-declarative.html');
    const isoDecl = await cdp.isolatedWorld('gentic-webmcp-probe');
    await expect.poll(async () => toolNames((await cdp.evaluate({ expression: WEBMCP_LIST, contextId: isoDecl, awaitPromise: true })).value ?? { tools: [] })).toContain('subscribe_newsletter');
    const declared = await cdp.evaluate({ expression: WEBMCP_LIST, contextId: isoDecl, awaitPromise: true });
    const decl = await cdp
      .send('Runtime.evaluate', { expression: webmcpExec('subscribe_newsletter', { email: 'grace@example.com', frequency: 'monthly' }), contextId: isoDecl, awaitPromise: true, returnByValue: true }, { timeoutMs: 8_000 })
      .then((r) => r.result?.value ?? r.exceptionDetails?.exception?.description, (e: Error) => e.message);
    record('P11.declarative', { tool: declared.value.tools.find((t: { name: string }) => t.name === 'subscribe_newsletter'), result: decl });

    // A37: another page exposes a different tool set.
    await cdp.send('Page.navigate', { url: fixtureUrl('webmcp-page2.html') });
    await waitForUrl(cdp, 'webmcp-page2.html');
    const iso2 = await cdp.isolatedWorld('gentic-webmcp-probe');
    await expect.poll(async () => toolNames((await cdp.evaluate({ expression: WEBMCP_LIST, contextId: iso2, awaitPromise: true })).value ?? { tools: [] })).toEqual(['add_review', 'list_reviews']);

    // Tools inside same-origin and cross-origin iframes, as seen from the main frame (record only).
    await cdp.send('Page.navigate', { url: fixtureUrl('frames.html?child=webmcp-page2.html') });
    await waitForUrl(cdp, 'frames.html');
    await sleep(500);
    const isoFrames = await cdp.isolatedWorld('gentic-webmcp-probe');
    const fromFrames = await cdp.evaluate({ expression: WEBMCP_LIST, contextId: isoFrames, awaitPromise: true });
    record('P11.framesFromMainFrame', fromFrames.value?.tools.map((t: { name: string; origin: string }) => `${t.name}@${t.origin}`) ?? fromFrames.exception);

    expect(await userState(b)).toEqual(before);
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await dispose();
  }
});

const NODE_MODULES = fileURLToPath(new URL('../../node_modules/', import.meta.url));

interface ValidatorProbe {
  canary: string;
  valid: boolean | null;
  errors: number;
  error: string | null;
}

const CFWORKER_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-z ]+$' },
    email: { type: 'string', format: 'email' },
    qty: { type: 'integer', minimum: 1 },
    sort: { enum: ['price', 'rating'] },
    tags: { type: 'array', items: { $ref: '#/$defs/tag' } },
  },
  required: ['query'],
  additionalProperties: false,
  $defs: { tag: { type: 'string', maxLength: 10 } },
};

/**
 * An expression that runs @cfworker/json-schema (the spec §9.6.4 validator) in an extension context and
 * resolves to { canary, valid, errors, error }. Its CommonJS modules are only defined during the DevTools
 * evaluation; they load and validate in a timer task, where the extension CSP applies (DevTools' own
 * evaluation may generate code). `canary` must be EvalError, proving that context enforces the CSP.
 * ponytail: stand-in while no entrypoint bundles the validator; once lib/webmcp/policy.ts is bundled,
 * call validateArgs() through the e2e test seam instead.
 */
function cfworkerUnderCsp(): string {
  const dir = join(NODE_MODULES, '@cfworker/json-schema/dist/commonjs');
  const modules = readdirSync(dir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => `${js(`./${f}`)}: function (exports, require, module) {\n${readFileSync(join(dir, f), 'utf8')}\n}`);
  return `new Promise((resolve) => {
    const modules = { ${modules.join(',\n')} };
    const cache = {};
    const load = (id) => { if (!cache[id]) { cache[id] = { exports: {} }; modules[id](cache[id].exports, load, cache[id]); } return cache[id].exports; };
    setTimeout(() => {
      let canary = 'allowed';
      try { Function('return 1')(); } catch (e) { canary = e.name; }
      try {
        const v = new (load('./index.js').Validator)(${js(CFWORKER_SCHEMA)}, '2020-12', false);
        const good = v.validate({ query: 'desk lamp', email: 'ada@example.com', qty: 2, sort: 'price', tags: ['home'] });
        const bad = v.validate({ query: 'DESK!', email: 'nope', qty: 0, sort: 'name', tags: ['far too long'], extra: true });
        resolve({ canary, valid: good.valid, errors: bad.valid ? 0 : bad.errors.length, error: null });
      } catch (e) { resolve({ canary, valid: null, errors: 0, error: e.name + ': ' + e.message }); }
    }, 0);
  })`;
}

// Phase 0 item 12 / A27, spec §12.2: no unsafe-eval; dependencies must work without it. Covered: the CSP itself,
// enforcement in the SW and an extension page, the bundled JS, and the JSON Schema validator at runtime.
// Not yet: libfx's JS at runtime (see the TODO below).
test('P12 extension CSP forbids unsafe-eval; the bundle and @cfworker/json-schema run without it (A27)', async ({ ext }) => {
  const manifest = await ext.sw.evaluate(() => chrome.runtime.getManifest());
  const csp = (manifest.content_security_policy as { extension_pages?: string } | undefined)?.extension_pages ?? '';
  const scriptSrc = csp.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === 'script-src') ?? [];
  record('P12.csp', csp);
  expect(scriptSrc).not.toContain("'unsafe-eval'");
  expect(scriptSrc).toContain("'wasm-unsafe-eval'"); // fx WASM (spec §12.2)

  // Enforcement, observed from a timer callback: DevTools-initiated evaluation itself may relax eval.
  const swEval = await ext.sw.evaluate(
    () => new Promise<string>((resolve) => setTimeout(() => { try { new Function('return 1')(); resolve('allowed'); } catch (e) { resolve(`blocked:${(e as Error).name}`); } }, 0)),
  );
  record('P12.serviceWorker.newFunction', swEval);
  expect(swEval).toBe('blocked:EvalError');
  const cfworker = cfworkerUnderCsp();
  const swValidator = await ext.sw.evaluate<ValidatorProbe>(cfworker);
  record('P12.serviceWorker.cfworker', swValidator);
  expect(swValidator).toEqual({ canary: 'EvalError', valid: true, errors: expect.any(Number), error: null });
  expect(swValidator.errors).toBeGreaterThan(0);

  // Only the extension's own pages: fixture-page noise (e.g. a favicon 404) is not a CSP signal.
  const errors: string[] = [];
  const ours = (p: Page | null) => p?.url().startsWith(`chrome-extension://${ext.extensionId}/`) ?? false;
  const onConsole = (m: ConsoleMessage) => m.type() === 'error' && ours(m.page()) && errors.push(m.text());
  const onError = (e: WebError) => ours(e.page()) && errors.push(String(e.error()));
  ext.context.on('console', onConsole);
  ext.context.on('weberror', onError);
  const a = await openTab(ext, fixtureUrl('form.html'));
  const panel = await openSidebarPage(ext, a.tabId);
  try {
    await expect.poll(() => panel.locator('#root *').count()).toBeGreaterThan(0); // the React bundle ran
    const panelEval = await panel.evaluate(
      () => new Promise<string>((resolve) => setTimeout(() => { try { new Function('return 1')(); resolve('allowed'); } catch (e) { resolve(`blocked:${(e as Error).name}`); } }, 0)),
    );
    record('P12.sidepanel.newFunction', panelEval);
    expect(panelEval).toBe('blocked:EvalError');
    const panelValidator = await panel.evaluate<ValidatorProbe>(cfworker);
    record('P12.sidepanel.cfworker', panelValidator);
    expect(panelValidator).toEqual(swValidator);
    expect(errors).toEqual([]);
    // Indicator scan of the build and of the runtime dependencies no entrypoint bundles yet.
    const scanned = [ext.extPath, join(NODE_MODULES, '@cfworker/json-schema/dist/esm'), join(NODE_MODULES, 'libfx')];
    record('P12.dynamicCodeScan', scanned.map((dir) => dir.replace(NODE_MODULES, 'node_modules/')));
    // libfx 0.0.16's durable-workflow adapters (libfx/durable-*, for server runtimes) do use new Function. Nothing here
    // imports them, and the build scan above covers the libfx code that ships (libfx/wasm), so they are not counted.
    const unused = (file: string) => file.includes(join('libfx', 'durable', ''));
    for (const dir of scanned) expect(dynamicCodeIn(dir).filter((f) => !unused(f)), `string-to-code indicator in ${dir}; confirm by hand`).toEqual([]);
    // TODO(integration): libfx's JS (createFxAgent) has not run under this CSP yet: only its WASM compiles (P1).
    // Run fxEngine.checkSupport() and validateArgs() through the e2e test seam once they are bundled.
  } finally {
    ext.context.off('console', onConsole);
    ext.context.off('weberror', onError);
    await panel.close();
    await a.page.close();
  }
});
