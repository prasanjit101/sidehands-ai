// E2E harness: Chromium with the unpacked extension, its service worker, and a raw chrome.debugger
// channel driven from that service worker (spec §12.4, §16).
//
// Why not chromium.launchPersistentContext: it enables Emulation.setFocusEmulationEnabled on every
// page and launches with --disable-renderer-backgrounding, --disable-background-timer-throttling,
// --disable-backgrounding-occluded-windows and --disable-popup-blocking. Each of those makes a
// background tab behave like a foreground one, which is exactly what Phase 0 must not assume
// (spec §9.4, §17 Phase 0 items 5, 7, 8). So we spawn Playwright's Chromium ourselves with only
// neutral flags and attach with connectOverCDP({ noDefaults: true }), which skips focus emulation.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, test as base, type Browser, type BrowserContext, type Page, type Worker, type CDPSession } from '@playwright/test';

/** Service-worker global inside sw.evaluate() bodies (those functions run in the extension, not Node). */
declare const chrome: typeof import('wxt/browser').browser;

/** Chrome features behind chrome://flags/#enable-webmcp-testing (verified in Chromium 156 strings). */
export const WEBMCP_FEATURES = 'WebMCP,WebMCPTesting';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** EXT_PATH, else the e2e build, else the production build. */
export function extensionPath(): string {
  if (process.env.EXT_PATH) return process.env.EXT_PATH;
  const e2e = join(ROOT, '.output/chrome-mv3-e2e');
  return existsSync(join(e2e, 'manifest.json')) ? e2e : join(ROOT, '.output/chrome-mv3');
}

/** Fixture URL on the primary origin (127.0.0.1) or, with `cross`, on the other site (localhost). */
export function fixtureUrl(path: string, cross = false): string {
  const base = cross ? process.env.E2E_CROSS_BASE : process.env.E2E_BASE;
  if (!base) throw new Error('fixture server not running (playwright globalSetup sets E2E_BASE)');
  return `${base}/${path.replace(/^\//, '')}`;
}

export interface ExtensionBrowser {
  browser: Browser;
  context: BrowserContext;
  sw: Worker;
  extensionId: string;
  chromeVersion: string;
  /** Microsoft Edge (UA token Edg/); its side panel differs from Chrome's (docs/implementation/edge-support.md). */
  edge: boolean;
  headless: boolean;
  webmcp: boolean;
  extPath: string;
  close(): Promise<void>;
}

export async function launchExtension(opts: { webmcp?: boolean; headless?: boolean } = {}): Promise<ExtensionBrowser> {
  const extPath = extensionPath();
  if (!existsSync(join(extPath, 'manifest.json'))) {
    throw new Error(`no extension build at ${extPath}; run \`pnpm exec wxt build --mode e2e\``);
  }
  const headless = opts.headless ?? process.env.HEADED !== '1';
  const webmcp = opts.webmcp ?? false;
  const userDataDir = mkdtempSync(join(tmpdir(), 'sidehands-e2e-'));
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`,
    // Neutral startup noise only; nothing that changes background-tab behavior (see header).
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    '--disable-component-update',
    '--use-mock-keychain',
    '--password-store=basic',
    ...(headless ? ['--headless'] : []),
    ...(webmcp ? [`--enable-features=${WEBMCP_FEATURES}`] : []),
    'about:blank',
  ];
  // CHROME_PATH: e.g. Chrome for Testing 142 for the minimum-version run (spec §16.1).
  const proc = spawn(process.env.CHROME_PATH || chromium.executablePath(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  const running = () => proc.exitCode === null && proc.signalCode === null;
  const exitWithin = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(r, ms, false))]);
  // We spawned Chromium, so Playwright's own process cleanup does not cover it. If the worker exits
  // before cleanup() runs (fixture timeout, teardown timeout), kill it synchronously on the way out.
  // ponytail: a SIGKILLed worker runs no exit hook; Chromium and the sidehands-e2e-* profile then survive.
  const onExit = () => {
    if (running()) proc.kill('SIGKILL');
    try {
      rmSync(userDataDir, { recursive: true, force: true }); // best effort: Chromium may still be dying
    } catch {}
  };
  process.once('exit', onExit);
  // Wait for exit before deleting the profile: Chromium writes to it until it is gone.
  const cleanup = async () => {
    if (running()) {
      proc.kill();
      if (!(await exitWithin(5_000))) {
        proc.kill('SIGKILL');
        await exitWithin(5_000);
      }
    }
    process.off('exit', onExit);
    // On Linux, Chromium's helper processes outlive it and write for a moment longer. rmSync's own maxRetries only retries
    // removing the folder, never the files that appeared in it since, so the whole delete is repeated.
    for (let left = 20; ; left--) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch (e) {
        if (!left) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  };
  try {
    const wsEndpoint = await new Promise<string>((resolve, reject) => {
      let log = '';
      proc.once('error', reject); // e.g. Chromium not installed: `pnpm exec playwright install chromium`
      const timer = setTimeout(() => reject(new Error(`Chromium did not start:\n${log}`)), 30_000);
      proc.stderr!.on('data', (chunk: Buffer) => {
        log = (log + chunk.toString()).slice(-4000);
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited (${code}):\n${log}`));
      });
    });
    const browser = await chromium.connectOverCDP(wsEndpoint, { noDefaults: true, isLocal: true });
    const context = browser.contexts()[0]!;
    // The extension owns dialog policy (spec §4, A17). Any listener stops Playwright auto-dismissing.
    context.on('dialog', () => {});
    const sw = await findExtensionWorker(context, extPath);
    return {
      browser,
      context,
      sw,
      extensionId: new URL(sw.url()).host,
      chromeVersion: browser.version(),
      edge: await sw.evaluate(() => navigator.userAgent.includes('Edg/')),
      headless,
      webmcp,
      extPath,
      async close() {
        await browser.close().catch(() => {}); // disconnects; Chromium itself is ours to stop
        await cleanup();
      },
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

/** Our service worker, told apart from Chrome's component extensions by its manifest name. */
async function findExtensionWorker(context: BrowserContext, extPath: string): Promise<Worker> {
  const { name } = JSON.parse(readFileSync(join(extPath, 'manifest.json'), 'utf8')) as { name: string };
  const deadline = Date.now() + 15_000;
  for (;;) {
    for (const w of context.serviceWorkers()) {
      if (!w.url().startsWith('chrome-extension://')) continue;
      if ((await w.evaluate(() => chrome.runtime.getManifest().name).catch(() => null)) === name) return w;
    }
    if (Date.now() > deadline) throw new Error(`service worker of "${name}" did not start`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Playwright test with a worker-scoped extension browser. Do not use the built-in `page`/`context` fixtures. */
export const test = base.extend<object, { webmcp: boolean; ext: ExtensionBrowser }>({
  webmcp: [process.env.WEBMCP === '1', { option: true, scope: 'worker' }],
  ext: [
    async ({ webmcp }, use) => {
      const ext = await launchExtension({ webmcp });
      await use(ext);
      await ext.close();
    },
    { scope: 'worker', timeout: 60_000 },
  ],
});
export { expect } from '@playwright/test';

/** Open a new tab (it becomes the active tab) and return it with its chrome tab id. */
export async function openTab(ext: ExtensionBrowser, url: string): Promise<{ page: Page; tabId: number }> {
  const page = await ext.context.newPage();
  await page.goto(url);
  return { page, tabId: await tabIdOf(ext, page) };
}

/** Chrome tab id of a Playwright page, matched by DevTools target id. */
export async function tabIdOf(ext: ExtensionBrowser, page: Page): Promise<number> {
  const session = await ext.context.newCDPSession(page);
  const { targetInfo } = await session.send('Target.getTargetInfo');
  await session.detach();
  const tabId = await ext.sw.evaluate(
    async (id) => (await chrome.debugger.getTargets()).find((t) => t.id === id)?.tabId,
    targetInfo.targetId,
  );
  if (tabId === undefined) throw new Error(`no tab for target ${targetInfo.targetId}`);
  return tabId;
}

export async function activeTabId(ext: ExtensionBrowser): Promise<number | undefined> {
  return ext.sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
}

/** The sidebar page as an ordinary tab, bound to `tabId` (CLAUDE.md invariant: never the active tab). */
export async function openSidebarPage(ext: ExtensionBrowser, tabId: number): Promise<Page> {
  const page = await ext.context.newPage();
  await page.goto(`chrome-extension://${ext.extensionId}/sidepanel.html?tabId=${tabId}`);
  return page;
}

/** The real tab-specific side panel document, reached through a harness-side CDP session. */
export interface SidePanel {
  url: string;
  /** Runtime.evaluate in the panel (promises awaited, value returned); throws on exception or after `timeoutMs`. */
  evaluate<T = any>(expression: string, timeoutMs?: number, userGesture?: boolean): Promise<T>;
  detach(): Promise<void>;
}

/**
 * The toolbar click on `tab`: setOptions + open, not awaited in between, inside a user gesture (spec §12.3;
 * lib/shared/sidebar.ts). The gesture comes from a throwaway extension page evaluated with userGesture: true,
 * because CDP cannot click the toolbar action. `tab` is brought to the front first (harness only). On Edge the launcher
 * gets its own window, so `tab` stays the active tab of its window as on a real click: Edge opens a tab's panel only
 * then. Chrome also opens one for a background tab, so there the launcher is a tab (it takes the front until it
 * closes): on Chrome for Testing 142 headless, closing a second window leaves the first one's panel and page `hidden`.
 */
export async function clickToolbarButton(ext: ExtensionBrowser, tab: { page: Page; tabId: number }): Promise<void> {
  await tab.page.bringToFront();
  const launcherUrl = `chrome-extension://${ext.extensionId}/sidepanel.html?tabId=0`;
  let launcher: Page;
  if (ext.edge) {
    const opened = ext.context.waitForEvent('page');
    await ext.sw.evaluate((url) => chrome.windows.create({ url, focused: false }), launcherUrl);
    launcher = await opened;
  } else launcher = await ext.context.newPage();
  try {
    if (ext.edge) await launcher.waitForLoadState();
    else await launcher.goto(launcherUrl);
    const { result } = await (await ext.context.newCDPSession(launcher)).send('Runtime.evaluate', {
      expression: `(() => { const tabId = ${tab.tabId};
        chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html?tabId=' + tabId, enabled: true });
        return chrome.sidePanel.open({ tabId }).then(() => null, (e) => String(e?.message ?? e)); })()`,
      userGesture: true,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.value) throw new Error(`sidePanel.open: ${result.value}`);
  } finally {
    await launcher.close();
  }
  await tab.page.bringToFront();
}

/**
 * Open the real side panel for `tab` with a toolbar click. On Edge, while another tab's panel is live, the first click
 * keeps showing that one, so the user clicks again (docs/implementation/edge-support.md E2). Only then: any other
 * failure to open still fails the test.
 */
export async function openSidePanel(ext: ExtensionBrowser, tab: { page: Page; tabId: number }): Promise<SidePanel> {
  await clickToolbarButton(ext, tab);
  if (ext.edge && !(await sidePanelLoaded(ext, tab.tabId, 2_000)) && (await sidePanelUrls(ext)).length > 0) {
    await clickToolbarButton(ext, tab);
  }
  return attachSidePanel(ext, tab.tabId);
}

const sidePanelUrl = (ext: ExtensionBrowser, tabId: number) => `chrome-extension://${ext.extensionId}/sidepanel.html?tabId=${tabId}`;

/** URLs of the extension's live side panel documents. */
export const sidePanelUrls = (ext: ExtensionBrowser) =>
  ext.sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).map((c) => c.documentUrl));

/** Whether `tabId`'s side panel document exists within `ms`. */
export async function sidePanelLoaded(ext: ExtensionBrowser, tabId: number, ms: number): Promise<boolean> {
  const url = sidePanelUrl(ext, tabId);
  const deadline = Date.now() + ms;
  for (;;) {
    if ((await sidePanelUrls(ext)).includes(url)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Attach to `tabId`'s existing side panel document. The panel is not a tab, so Playwright never exposes it as a Page.
 * ponytail: non-flat Target session, since Playwright's CDPSession cannot address a flat child session;
 * if Chrome drops non-flat sessions, open a raw flat WebSocket session on the browser endpoint instead.
 */
export async function attachSidePanel(ext: ExtensionBrowser, tabId: number): Promise<SidePanel> {
  const url = sidePanelUrl(ext, tabId);
  const session = await ext.browser.newBrowserCDPSession();
  try {
    const deadline = Date.now() + 5_000;
    let targetId: string | undefined;
    while (!(targetId = (await session.send('Target.getTargets')).targetInfos.find((t) => t.type === 'page' && t.url === url)?.targetId)) {
      if (Date.now() > deadline) throw new Error(`side panel ${url} did not load`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const { sessionId } = await session.send('Target.attachToTarget', { targetId, flatten: false });
    const replies = new Map<number, (reply: any) => void>();
    session.on('Target.receivedMessageFromTarget', (e) => {
      if (e.sessionId !== sessionId) return;
      const reply = JSON.parse(e.message) as { id?: number };
      if (reply.id !== undefined) replies.get(reply.id)?.(reply);
    });
    let nextId = 0;
    return {
      url,
      async evaluate(expression, timeoutMs = 5_000, userGesture = false) {
        const id = ++nextId;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const reply = new Promise<any>((resolve, reject) => {
          replies.set(id, resolve);
          timer = setTimeout(() => reject(new Error(`side panel evaluate: no reply within ${timeoutMs}ms`)), timeoutMs);
        });
        try {
          const params = { expression, awaitPromise: true, returnByValue: true, userGesture };
          await session.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method: 'Runtime.evaluate', params }) });
          const r = await reply;
          if (r.error) throw new Error(`side panel evaluate: ${r.error.message}`);
          const ex = r.result.exceptionDetails;
          if (ex) throw new Error(`side panel evaluate: ${ex.exception?.description ?? ex.text}`);
          return r.result.result.value;
        } finally {
          clearTimeout(timer);
          replies.delete(id);
        }
      },
      detach: () => session.detach().catch(() => {}),
    };
  } catch (e) {
    await session.detach().catch(() => {});
    throw e;
  }
}

/** Record a Phase 0 measurement: shown in the list reporter and kept in the JSON report. */
export function record(key: string, value: unknown): void {
  const description = `${key} = ${JSON.stringify(value)}`;
  base.info().annotations.push({ type: 'phase0', description });
  console.log(`[phase0] ${description}`);
}

export interface CdpEvent {
  seq: number;
  tabId?: number;
  sessionId?: string;
  method: string;
  params: any;
}

interface SwCdpState {
  seq: number;
  events: CdpEvent[];
}

/**
 * Raw chrome.debugger session on one tab, executed inside the extension service worker — the same
 * transport the product uses (spec §6.4). Events are buffered in the worker and polled from Node.
 */
export class Cdp {
  private constructor(
    readonly sw: Worker,
    readonly tabId: number,
  ) {}

  static async attach(sw: Worker, tabId: number): Promise<Cdp> {
    await sw.evaluate(() => {
      const g = globalThis as unknown as { __e2eCdp?: SwCdpState };
      if (g.__e2eCdp) return;
      const state: SwCdpState = { seq: 0, events: [] };
      chrome.debugger.onEvent.addListener((source, method, params) => {
        state.events.push({ seq: ++state.seq, tabId: source.tabId, sessionId: source.sessionId, method, params });
        if (state.events.length > 5000) state.events.splice(0, 1000);
      });
      chrome.debugger.onDetach.addListener((source, reason) => {
        state.events.push({ seq: ++state.seq, tabId: source.tabId, method: 'debugger.detached', params: { reason } });
      });
      g.__e2eCdp = state;
    });
    const error = await sw.evaluate(async (tabId) => {
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
        return null;
      } catch (e) {
        return String((e as Error)?.message ?? e);
      }
    }, tabId);
    if (error) throw new Error(`debugger.attach(${tabId}): ${error}`);
    return new Cdp(sw, tabId);
  }

  async send<T = any>(method: string, params: Record<string, unknown> = {}, opts: { sessionId?: string; timeoutMs?: number } = {}): Promise<T> {
    const r = await this.sw.evaluate(
      async ([tabId, method, params, sessionId, timeoutMs]) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
        });
        try {
          const target = sessionId ? { tabId, sessionId } : { tabId };
          return { ok: true as const, result: (await Promise.race([chrome.debugger.sendCommand(target, method, params), timeout])) as unknown };
        } catch (e) {
          return { ok: false as const, error: String((e as Error)?.message ?? e) };
        } finally {
          clearTimeout(timer);
        }
      },
      [this.tabId, method, params, opts.sessionId ?? '', opts.timeoutMs ?? 10_000] as const,
    );
    if (!r.ok) throw new Error(`${method}: ${r.error}`);
    return r.result as T;
  }

  /** Current event sequence number; pass it as `since` to wait only for later events. */
  async mark(): Promise<number> {
    return this.sw.evaluate(() => (globalThis as unknown as { __e2eCdp: SwCdpState }).__e2eCdp.seq);
  }

  async events(since = 0): Promise<CdpEvent[]> {
    return this.sw.evaluate(
      ([tabId, since]) => (globalThis as unknown as { __e2eCdp: SwCdpState }).__e2eCdp.events.filter((e) => e.tabId === tabId && e.seq > since),
      [this.tabId, since] as const,
    );
  }

  async waitForEvent(method: string, opts: { since?: number; predicate?: (e: CdpEvent) => boolean; timeoutMs?: number } = {}): Promise<CdpEvent> {
    const deadline = Date.now() + (opts.timeoutMs ?? 5_000);
    for (;;) {
      const hit = (await this.events(opts.since)).find((e) => e.method === method && (opts.predicate?.(e) ?? true));
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`no ${method} event within ${opts.timeoutMs ?? 5_000}ms`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Main frame id via Page.getFrameTree. */
  async mainFrameId(): Promise<string> {
    const { frameTree } = await this.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    return frameTree.frame.id;
  }

  /** A fresh debugger-created isolated world in the main frame (spec §9.5.2, §9.6.2). */
  async isolatedWorld(worldName: string): Promise<number> {
    const { executionContextId } = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId: await this.mainFrameId(),
      worldName,
      grantUniveralAccess: false,
    });
    return executionContextId;
  }

  /** Runtime.evaluate returning the value or the exception text. Omit contextId for the page's main world. */
  async evaluate(params: Record<string, unknown>, timeoutMs?: number): Promise<{ value?: any; exception?: string }> {
    const r = await this.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { returnByValue: true, ...params },
      { timeoutMs },
    );
    if (r.exceptionDetails) return { exception: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text };
    return { value: r.result.value };
  }

  async detach(): Promise<void> {
    await this.sw.evaluate(async (tabId) => {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }, this.tabId);
  }
}

/**
 * Viewport and DPR through a CDP session that stays attached for the page's lifetime (detaching drops the override):
 * Playwright's connectOverCDP pages have no viewport of their own (noDefaults), and its screenshots come out at DPR 1
 * there, so screenshots go through this session too. Reduced motion stops the Running pill's pulse (the sidebar's own
 * prefers-reduced-motion rule), so a frame does not depend on when it was taken.
 */
export async function emulate(ext: ExtensionBrowser, page: Page, m: { width: number; height: number; deviceScaleFactor: number }): Promise<CDPSession> {
  const cdp = await ext.context.newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { ...m, mobile: false });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  return cdp;
}

/**
 * A device-pixel screenshot, with the text caret hidden for the moment of capture (as Playwright's own screenshots do).
 * Taken until two frames in a row are identical: headless compositing can hand back a frame with a tile not yet drawn.
 */
export async function shot(cdp: CDPSession): Promise<Buffer> {
  const css = '*, *::before, *::after { caret-color: transparent !important; }';
  await cdp.send('Runtime.evaluate', {
    expression: `(() => { const s = document.createElement('style'); s.id = '__shot'; s.textContent = ${JSON.stringify(css)}; document.documentElement.append(s); })()`,
  });
  const frame = async () => {
    // A background tab runs no animation frames: the timeout stands in.
    await cdp.send('Runtime.evaluate', { expression: 'new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 150); })', awaitPromise: true });
    const { cssVisualViewport: v } = await cdp.send('Page.getLayoutMetrics');
    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 }, // clip is in document px
      captureBeyondViewport: true,
    });
    return Buffer.from(data, 'base64');
  };
  let last = await frame();
  for (let i = 0; i < 4; i++) {
    const next = await frame();
    if (next.equals(last)) break;
    last = next;
  }
  await cdp.send('Runtime.evaluate', { expression: "document.getElementById('__shot')?.remove()" });
  return last;
}
