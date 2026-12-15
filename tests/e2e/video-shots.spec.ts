// Launch-video captures: the real sidebar in the states the Sidehands launch video shows, each saved as a screenshot
// and as a static, self-contained HTML snapshot that a video tool can render and animate.
//
// Skipped unless VIDEO_SHOTS=1, because it writes files and is not an assertion about behaviour:
//   VIDEO_SHOTS=1 pnpm exec playwright test tests/e2e/video-shots.spec.ts
//
// One session on one tab, three tasks (toggles, a form with an approval, six vendor pages), then a second session that
// extracts a 20,000-row table. The sidebar is the real UI driven by the real controller and tools; only the model is
// scripted (gateway-stub.ts), on OpenCode Go with Go's live catalog.
//
// Story domains: Chromium is started through a wrapper that maps *.example to a local HTTPS server in this file
// (--host-resolver-rules, --ignore-certificate-errors with a throwaway self-signed certificate), so the sidebar shows
// acme.example, forms.halcyon.example, … in the live UI, the screenshots and the snapshots alike.
//
// Env: VIDEO_SHOTS_OUT (capture dir), VIDEO_SHOTS_DATA (catalog JSON dir), VIDEO_SHOTS_PORT (story server, 4519).

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type CDPSession, type Page } from '@playwright/test';
import { callTool, done, gate, GatewayStub, lastOutcome, refIn, toolResults, userTexts, type ModelRequest, type Step } from './gateway-stub';
import { expect, openSidebarPage, openTab, test, type ExtensionBrowser } from './harness';

/** Service-worker global inside sw.evaluate() bodies. */
declare const chrome: typeof import('wxt/browser').browser;

const ON = !!process.env.VIDEO_SHOTS;
test.skip(!ON, 'set VIDEO_SHOTS=1 to capture the launch-video states');

const VIDEO = join(process.cwd(), '../video-edit/sidehands-launch');
const OUT = process.env.VIDEO_SHOTS_OUT ?? join(VIDEO, 'capture');
const DATA = process.env.VIDEO_SHOTS_DATA ?? join(VIDEO, 'data');
const FIXTURES = join(process.cwd(), 'tests/e2e/fixtures/video');
const STORY_PORT = Number(process.env.VIDEO_SHOTS_PORT ?? 4519);

const SIDEBAR = { width: 400, height: 900, deviceScaleFactor: 3 };
const PAGE = { width: 1200, height: 900, deviceScaleFactor: 2 };
const GO_KEY = 'oc_sk_video_shots_dummy_0123456789';
const GATEWAY_KEY = 'vck_video_shots_dummy_key_0123456789';

const VENDORS = ['brightline', 'kestrel', 'lumen', 'parcel', 'quarry', 'tidewater'] as const;
/** Story URL (host + path) → fixture file. */
const ROUTES: Record<string, string> = {
  'acme.example/settings/notifications': 'settings.html',
  'forms.halcyon.example/vendors/new': 'form.html',
  'halcyon.example/orders': 'orders.html',
  ...Object.fromEntries(VENDORS.map((v) => [`${v}.example/pricing`, `vendor-${v}.html`])),
};
const url = (route: string) => `https://${route}`;

// The harness spawns CHROME_PATH with its own flags; this wrapper adds the story-domain mapping in front of them.
if (ON) {
  const dir = mkdtempSync(join(tmpdir(), 'sidehands-video-'));
  const wrapper = join(dir, 'chromium.sh');
  const real = process.env.CHROME_PATH || chromium.executablePath();
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${real}" --host-resolver-rules="MAP *.example 127.0.0.1:${STORY_PORT}" --ignore-certificate-errors "$@"\n`,
    { mode: 0o755 },
  );
  process.env.CHROME_PATH = wrapper;
}

/** HTTPS on loopback for the story domains, with a self-signed certificate made for this run. */
async function storyServer(): Promise<{ close(): Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'sidehands-video-tls-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=example'], { stdio: 'ignore' });
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    const file = ROUTES[`${host}${(req.url ?? '/').split('?')[0]}`];
    if (!file) return void res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(readFileSync(join(FIXTURES, file)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(STORY_PORT, '127.0.0.1', resolve);
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // Chromium keeps its connections alive; close() alone waits for them
      }),
  };
}

// --- Scripted model helpers ----------------------------------------------------------------------------------------

/** Every tool outcome the model has received, parsed, newest first. */
function outcomes(req: ModelRequest): any[] {
  return toolResults(req)
    .reverse()
    .flatMap((r) => {
      const v = r.output.value;
      try {
        return [JSON.parse(typeof v === 'string' ? v : String((v as { text?: string }[])[0]?.text ?? ''))];
      } catch {
        return [];
      }
    });
}

/** Every page text the model has seen, newest first: inspect_page results, action observations, the first look. */
function seen(req: ModelRequest): string[] {
  const out: string[] = [];
  for (const o of outcomes(req)) {
    if (typeof o?.data?.text === 'string') out.push(o.data.text);
    if (typeof o?.data?.observation === 'string') out.push(o.data.observation);
  }
  for (const u of userTexts(req).reverse()) {
    const m = /<page_observation>([\s\S]*?)<\/page_observation>/.exec(u);
    if (m) out.push(m[1]!);
  }
  return out;
}

/** A helper tab's id, from the newest task-tab list the model was given (open_tab, switch_tab, close_tab results). */
function tabFor(req: ModelRequest, vendor: string): number {
  for (const o of outcomes(req)) {
    const tabs = o?.data?.tabs as { tab: number; url: string; title: string }[] | undefined;
    const hit = tabs?.find((t) => `${t.url} ${t.title}`.toLowerCase().includes(vendor));
    if (hit) return hit.tab;
  }
  throw new Error(`no tab for ${vendor} in the task-tab lists`);
}

/** The ref of the newest snapshot line matching `line`. */
function ref(req: ModelRequest, line: RegExp): string {
  for (const text of seen(req)) {
    try {
      return refIn(text, line);
    } catch {}
  }
  throw new Error(`no ref for ${line}; newest page text:\n${(seen(req)[0] ?? '').slice(0, 4000)}`);
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const named = (role: string, name: string) => new RegExp(`${role} "${esc(name)}`);

/** Every object with a `vendor` field in the tool results: the rows the extract scripts returned. */
function vendorRows(req: ModelRequest): Record<string, string>[] {
  const rows = new Map<string, Record<string, string>>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.vendor === 'string' && typeof o.price === 'string') rows.set(o.vendor, o as Record<string, string>);
      else Object.values(o).forEach(walk);
    }
  };
  outcomes(req).forEach(walk);
  return [...rows.values()];
}

// --- Static snapshot ---------------------------------------------------------------------------------------------

/**
 * Runs in the sidebar: the document as static HTML. Stylesheets inlined, images as data: URIs, scripts removed, form
 * state copied into attributes, scroll positions as data-scroll-top/left, open popovers and focus marked; a tiny
 * script at the end re-applies those three.
 */
async function snapshotHtml(): Promise<string> {
  const live = [document.documentElement, ...document.documentElement.querySelectorAll('*')];
  const root = document.documentElement.cloneNode(true) as HTMLElement;
  const copy = [root, ...root.querySelectorAll('*')];
  live.forEach((el, i) => {
    const c = copy[i]!;
    if (el.scrollTop) c.setAttribute('data-scroll-top', String(el.scrollTop));
    if (el.scrollLeft) c.setAttribute('data-scroll-left', String(el.scrollLeft));
    if (el instanceof HTMLTextAreaElement) c.textContent = el.value;
    else if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') c.toggleAttribute('checked', el.checked);
      else if (el.type !== 'file') c.setAttribute('value', el.value);
    } else if (el instanceof HTMLOptionElement) c.toggleAttribute('selected', el.selected);
    if (el.matches(':popover-open')) c.setAttribute('data-popover-open', '');
    if (el === document.activeElement && el !== document.body) c.setAttribute('data-focused', '');
  });
  const dataUrl = async (src: string) => {
    const blob = await (await fetch(src)).blob();
    return new Promise<string>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.readAsDataURL(blob);
    });
  };
  const inlineUrls = async (css: string, base: string) => {
    let out = css;
    for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
      if (m[2]!.startsWith('data:') || m[2]!.startsWith('#')) continue;
      out = out.replace(m[0], `url("${await dataUrl(new URL(m[2]!, base).href)}")`);
    }
    return out;
  };
  for (const link of root.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const href = new URL(link.getAttribute('href')!, location.href).href;
    const style = document.createElement('style');
    style.textContent = await inlineUrls(await (await fetch(href)).text(), href);
    link.replaceWith(style);
  }
  for (const style of root.querySelectorAll('style')) style.textContent = await inlineUrls(style.textContent ?? '', location.href);
  for (const img of root.querySelectorAll<HTMLImageElement>('img[src]')) {
    const src = img.getAttribute('src')!;
    if (!src.startsWith('data:')) img.setAttribute('src', await dataUrl(new URL(src, location.href).href));
  }
  for (const el of root.querySelectorAll('[style*="url("]')) el.setAttribute('style', await inlineUrls(el.getAttribute('style')!, location.href));
  root.querySelectorAll('script, link[rel="modulepreload"], link[rel="preload"]').forEach((e) => e.remove());
  const bake = document.createElement('script');
  bake.textContent = `(() => {
  const apply = () => {
    for (const e of document.querySelectorAll('[data-popover-open]')) try { if (!e.matches(':popover-open')) e.showPopover(); } catch {}
    for (const e of document.querySelectorAll('[data-scroll-top],[data-scroll-left]')) {
      e.scrollTop = +(e.getAttribute('data-scroll-top') || 0);
      e.scrollLeft = +(e.getAttribute('data-scroll-left') || 0);
    }
    const f = document.querySelector('[data-focused]');
    if (f) f.focus({ preventScroll: true });
  };
  apply();
  addEventListener('load', apply);
})();`;
  root.querySelector('body')!.append(bake);
  return `<!doctype html>\n${root.outerHTML}\n`;
}

// --- The run -----------------------------------------------------------------------------------------------------

interface State {
  name: string;
  what: string;
  page?: string;
}

test('launch video states', async ({ ext }) => {
  test.setTimeout(20 * 60_000);
  mkdirSync(OUT, { recursive: true });
  const story = await storyServer();
  const states: State[] = [];
  const notes: string[] = [];

  const goCatalog = (JSON.parse(readFileSync(join(DATA, 'data-opencode-go-models.json'), 'utf8')) as { data: unknown[] }).data;
  const openRouterCatalog = (JSON.parse(readFileSync(join(DATA, 'data-openrouter-models.json'), 'utf8')) as { data: unknown[] }).data;
  const stub = await GatewayStub.install(ext.sw);
  // Before any sidebar asks: the worker fetches each provider's list once and keeps it.
  await ext.sw.evaluate(
    ([go, or]) => {
      const g = (globalThis as any).__gw;
      g.goCatalog = go;
      g.openRouterCatalog = or;
    },
    [goCatalog, openRouterCatalog] as const,
  );

  const a = await openTab(ext, url('acme.example/settings/notifications'));
  const views = new Map<Page, CDPSession>([[a.page, await emulate(ext, a.page, PAGE)]]);
  const sb = await openSidebarPage(ext, a.tabId);
  views.set(sb, await emulate(ext, sb, SIDEBAR));
  await sb.bringToFront();
  await expect(sb.getByText('Connecting to the extension…')).toHaveCount(0, { timeout: 15_000 });

  /** Sidebar screenshot, static snapshot, and (optionally) the task page. */
  const shoot = async (side: Page, name: string, what: string, page?: Page, pageNote = 'tab A') => {
    await side.waitForTimeout(700); // the activity flush (250 ms) and a paint
    writeFileSync(join(OUT, `${name}.png`), await shot(views.get(side)!));
    writeFileSync(join(OUT, `${name}.html`), await side.evaluate(snapshotHtml));
    if (page) writeFileSync(join(OUT, `${name}.page.png`), await shot(views.get(page)!));
    states.push({ name, what, page: page ? pageNote : undefined });
  };
  const capture = (name: string, what: string, page?: Page) => shoot(sb, name, what, page);
  /** A DOM click (no pointer, so no hover state in the frame), failing in 15 s rather than at the test timeout. */
  const click = async (sel: string | ReturnType<Page['locator']>) => {
    const l = typeof sel === 'string' ? sb.locator(sel) : sel;
    await l.waitFor({ state: 'attached', timeout: 15_000 });
    await l.evaluate((el) => (el as HTMLElement).click());
  };
  const status = sb.locator('.status-line .pill');
  const body = sb.locator('main.body');
  const toBottom = () => body.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const doneRows = (tool: string) => sb.locator('li.kind-tool').filter({ has: sb.locator('.mono', { hasText: new RegExp(`^${tool}$`) }) }).filter({ has: sb.locator('.chip.success') }).count();
  const trigger = sb.locator('footer.composer #model');
  const menuButton = (text: string | RegExp) => sb.locator('.model-menu button').filter({ hasText: text });
  /** A turn that ends with an answer leaves the session Idle ("Ready for a follow-up"), not Completed. */
  const answered = async (side: Page, text: string | RegExp, timeout = 60_000) => {
    await expect(side.locator('li.kind-assistant').last()).toContainText(text, { timeout });
    await expect(side.locator('.status-line .pill')).toHaveText('Idle');
  };
  const send = async (text: string) => {
    await sb.locator('#msg').fill(text);
    await sb.locator('#msg').press('Enter');
  };

  // --- Keys: the Gateway (default provider, for the custom-ID field), then OpenCode Go with Kimi K3 ------------------
  await sb.getByLabel('Gateway API key').fill(GATEWAY_KEY);
  await click(sb.getByRole('button', { name: 'Save key' }));
  await expect(sb.locator('#msg')).toBeVisible();
  const gotIt = sb.getByRole('button', { name: 'Got it' });
  await expect(gotIt).toBeVisible();
  await click(gotIt);
  await expect(gotIt).toHaveCount(0);

  await click(trigger);
  await click(sb.locator('.model-menu button.model-back'));
  await click(menuButton('OpenCode Go'));
  await expect(menuButton(/^Kimi K3$/)).toBeVisible({ timeout: 10_000 });
  await click(menuButton(/^Kimi K3$/));
  await sb.getByLabel('OpenCode Go API key').fill(GO_KEY);
  await click(sb.getByRole('button', { name: 'Save key' }));
  // The picker moves from the chat flow to the composer once the key is set: only that one is the trigger from here on.
  await expect(sb.getByLabel('OpenCode Go API key')).toHaveCount(0);
  await expect(trigger).toHaveText('OpenCode Go · Kimi K3');

  // --- 09: the model menu, before the session has a task (afterwards it is locked to Go) ---------------------------
  await click(trigger);
  await expect(sb.locator('.model-menu')).toBeVisible();
  await expect(menuButton(/^Kimi K3$/)).toBeVisible();
  const goRows = await sb.locator('.model-menu button:not(.model-back):not(.model-retry)').allTextContents();
  notes.push(`OpenCode Go menu (${goRows.length} models): ${goRows.join(' · ')}`);
  await capture('09-menu-go', 'Model menu open on OpenCode Go (Kimi K3 selected), fresh session');
  await sb.locator('.model-menu').evaluate((menu) => {
    const row = [...menu.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'LongCat-2.5')!;
    menu.scrollTop = row.offsetTop - (menu.clientHeight - row.offsetHeight) / 2;
  });
  await capture('09-menu-go-longcat', 'OpenCode Go list scrolled so LongCat-2.5 is in the middle');

  await click(sb.locator('.model-menu button.model-back'));
  await click(menuButton('OpenRouter'));
  await expect(sb.locator('.model-menu button:not(.model-back):not(.model-retry)').first()).toBeVisible({ timeout: 15_000 });
  const orRows = await sb.locator('.model-menu button:not(.model-back):not(.model-retry)').count();
  notes.push(`OpenRouter menu: ${orRows} models listed (the UI shows no count; the extension's filter on the saved catalog)`);
  await capture('09-menu-openrouter', `Model menu on OpenRouter: ${orRows} models, no count shown in the UI`);

  await click(sb.locator('.model-menu button.model-back'));
  await click(menuButton('Vercel AI Gateway'));
  await click(menuButton('Custom model ID'));
  await sb.locator('#custom-model').fill('anthropic/claude-sonnet-5.5');
  await expect(sb.locator('.model-menu')).toBeHidden();
  await capture('09-menu-gateway-custom', 'Gateway custom model ID field with anthropic/claude-sonnet-5.5 typed');

  // --- 11: the credentials card for a provider without a key: OpenRouter, a fake key typed (masked), never saved ----
  await click(trigger);
  await click(sb.locator('.model-menu button.model-back'));
  await click(menuButton('OpenRouter'));
  await click(menuButton(/^Anthropic: Claude Sonnet 5\.5 \(untested\)$/));
  const orKey = sb.getByLabel('OpenRouter API key');
  await expect(orKey).toBeVisible();
  await orKey.fill(`sk-or-v1-${'0'.repeat(64)}`);
  await capture('11-credentials', 'Credentials card "Connect to OpenRouter" (picked: Anthropic: Claude Sonnet 5.5) with a fake sk-or-v1-000… key typed, masked, not saved');

  // Back to Go · Kimi K3 for the story. Without an OpenRouter key the picker sits in the chat flow, not the composer.
  await click(sb.locator('#model'));
  await click(sb.locator('.model-menu button.model-back'));
  await click(menuButton('OpenCode Go'));
  await click(menuButton(/^Kimi K3$/));
  await expect(trigger).toHaveText('OpenCode Go · Kimi K3');

  // --- 12: Settings, scrolled to the About card --------------------------------------------------------------------
  await click(sb.getByRole('button', { name: 'Settings' }));
  const about = sb.locator('#panel-settings section.card').last();
  await expect(about).toContainText('free software under the GNU AGPL-3.0');
  await about.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await capture('12-about', 'Settings view scrolled to the About card (version, AGPL-3.0, Source code · Privacy policy)');
  await click(sb.getByRole('button', { name: 'Back to conversation' }));
  await sb.locator('#msg').focus();

  // --- Task 1: 39 switches ------------------------------------------------------------------------------------------
  const switches = [...readFileSync(join(FIXTURES, 'settings.html'), 'utf8').matchAll(/<input class="sw"[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]!);
  const targets = switches.filter((n) => n !== 'Product news and offers');
  expect(switches).toHaveLength(40);
  const TASK1 = 'Turn on every alert except marketing.';
  await sb.locator('#msg').fill(TASK1);
  await capture('01-hero-typed', 'Task 1 typed into the composer, not sent', a.page);

  const holds = new Map([3, 10, 39].map((n) => [n, gate()]));
  let base = stub.requests.length;
  stub.script(
    ...targets.map<Step>((name, k) => async (req) => {
      await holds.get(k)?.wait;
      if (k === 0 && process.env.VIDEO_SHOTS_DEBUG) console.log(`[first look]\n${seen(req)[0]}`);
      return callTool('set_checked', { ref: ref(req, named('switch', name)), checked: true });
    }),
    async () => {
      await holds.get(39)!.wait;
      return done(`Turned on ${targets.length} alerts. Left **Product news and offers** off, as you asked.`);
    },
  );
  await sb.locator('#msg').press('Enter');
  for (const n of [3, 10, 39]) {
    await expect.poll(() => doneRows('set_checked'), { timeout: 60_000 }).toBe(n);
    await stub.waitForRequests(base + n + 1);
    stub.rethrow();
    await capture(`02-toggles-rows-${String(n).padStart(2, '0')}`, `Task 1 running: ${n} set_checked rows done, model held`, a.page);
    holds.get(n)!.release();
  }
  await answered(sb, 'Turned on 39 alerts');
  stub.rethrow();
  expect(await a.page.locator('input.sw:checked').count()).toBe(39);
  await capture('03-toggles-answer', "Task 1's answer", a.page);

  // --- Task 2: the vendor form, an approval, Allow once -------------------------------------------------------------
  const fills: [string, string][] = [
    ['Company name', 'Lumen Labs'],
    ['Contact name', 'Mara Visser'],
    ['Work email', 'mara@lumen.example'],
    ['Phone', '+31 20 794 5521'],
    ['Website', 'https://lumen.example'],
    ['Tax ID', 'NL859302114B01'],
    ['What will they supply?', 'Design-system audits and usability research for the Halcyon web apps.'],
  ];
  const SUBMIT = "() => {\n  document.querySelector('#vendor').requestSubmit();\n  return document.querySelector('#status').textContent;\n}";
  const submitHold = gate();
  base = stub.requests.length;
  stub.script(
    callTool('navigate', { url: url('forms.halcyon.example/vendors/new') }),
    callTool('inspect_page', { mode: 'interactive' }),
    ...fills.map<Step>(([label, value]) => (req) => {
      if (label === 'Company name' && process.env.VIDEO_SHOTS_DEBUG) console.log(`[form]\n${seen(req)[0]}`);
      return callTool('fill', { ref: ref(req, named('textbox', label)), value });
    }),
    (req) => callTool('select_option', { ref: ref(req, named('combobox', 'Country')), label: 'Netherlands' }),
    (req) => callTool('select_option', { ref: ref(req, named('combobox', 'Company size')), label: '11–50' }),
    (req) => callTool('fill', { ref: ref(req, /"Contract start"/), value: '2027-01-04' }),
    (req) => callTool('set_checked', { ref: ref(req, named('radio', 'Annual')), checked: true }),
    (req) => callTool('set_checked', { ref: ref(req, named('checkbox', 'I agree')), checked: true }),
    async () => {
      await submitHold.wait;
      return callTool('run_script', { mode: 'action', purpose: 'Submit the vendor form', code: SUBMIT, effects: ['submit'] });
    },
    (req) => {
      const out = lastOutcome(req);
      return done(/HV-\d+/.test(JSON.stringify(out)) ? 'Submitted. Reference HV-20417.' : `The form did not confirm: ${out?.summary ?? 'no result'}`);
    },
  );
  await send('Now add Lumen as a vendor at forms.halcyon.example and submit it.');
  await expect.poll(() => stub.requests.length, { timeout: 60_000 }).toBe(base + 15);
  stub.rethrow();
  await expect(status).toHaveText('Running');
  await capture('04-form-rows', 'Task 2 running: every fill, select, date, radio and checkbox done, before the submit script', a.page);
  submitHold.release();

  const card = sb.locator('section.attention');
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(status).toHaveText('Needs attention');
  await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await capture('05-approval-top', 'Approval card for the submit script, pinned at its top', a.page);
  await card.locator('.actions').evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await capture('05-approval-buttons', 'Approval card scrolled to Allow once / Reject', a.page);
  await click(card.getByRole('button', { name: 'Allow once' }));
  await answered(sb, /Submitted|did not confirm/);
  stub.rethrow();
  await expect(a.page.locator('#status')).toHaveText('Submitted. Reference HV-20417.');
  await capture('06-form-answer', "Task 2's answer; the page shows the submitted status", a.page);

  // --- Task 3: six vendor pages in helper tabs (five open at once: the extension's limit) -------------------------
  const EXTRACT = `() => {
  const cell = (label) => {
    for (const row of document.querySelectorAll('table tr'))
      if (row.querySelector('th')?.textContent.trim() === label) return row.querySelector('td')?.textContent.trim() ?? '';
    return '';
  };
  return [{
    vendor: document.querySelector('header b').textContent.trim(),
    price: cell('Price per seat / month'),
    sso: cell('Single sign-on'),
    support: cell('Support response'),
    trial: cell('Free trial'),
  }];
}`;
  const open = (v: string) => callTool('open_tab', { url: url(`${v}.example/pricing`) });
  const extract = callTool('run_script', { mode: 'extract', purpose: 'Read the Team plan on this pricing page', code: EXTRACT, dataset: { label: 'vendors', dedupeKey: 'vendor' } });
  const switchTo = (v: string, hold?: Promise<void>): Step => async (req) => {
    await hold;
    return callTool('switch_tab', { tab: tabFor(req, v) });
  };
  const tabsHold = gate();
  const midHold = gate();
  base = stub.requests.length;
  // At most five helper tabs are open at once (LIMITS.helperTabs): the sixth page opens after the first is closed.
  stub.script(
    ...VENDORS.slice(0, 5).map((v) => open(v)),
    switchTo('brightline', tabsHold.wait),
    extract,
    switchTo('kestrel'),
    extract,
    switchTo('lumen'),
    extract,
    switchTo('parcel', midHold.wait),
    extract,
    switchTo('quarry'),
    extract,
    (req) => callTool('close_tab', { tab: tabFor(req, 'brightline') }),
    open('tidewater'),
    extract,
    (req) => {
      const rows = vendorRows(req);
      if (rows.length !== 6) throw new Error(`extracts returned ${rows.length} vendor rows: ${JSON.stringify(outcomes(req)[0]).slice(0, 2000)}`);
      return done(comparison(rows));
    },
  );
  await send('Compare the Team plans of these six vendors in a table.');
  await expect.poll(() => doneRows('open_tab'), { timeout: 60_000 }).toBe(5);
  await stub.waitForRequests(base + 6);
  stub.rethrow();
  const helpers = sb.locator('details.helper-tabs');
  await click(helpers.locator('summary'));
  await expect(helpers.getByRole('button', { name: 'Close all' })).toBeVisible();
  await expect(helpers.getByRole('button', { name: 'Show' })).toHaveCount(5);
  await helpers.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await capture('07-tabs-opened', 'Task 3 running: five open_tab calls done (the limit), helper-tab list open with Show / Close all', a.page);
  await click(helpers.locator('summary'));
  await toBottom();
  tabsHold.release();

  await expect.poll(() => stub.requests.length, { timeout: 60_000 }).toBe(base + 12);
  stub.rethrow();
  await expect(sb.locator('.artifact-chip')).toHaveText(/1 table/);
  const lastExtract = sb.locator('li.kind-tool').filter({ hasText: 'Read the Team plan' }).last();
  await click(lastExtract.locator('summary'));
  await expect(lastExtract.locator('dd', { hasText: 'vendors (3 rows)' })).toBeVisible();
  await toBottom();
  await capture('07-tabs-mid', 'Task 3 running: 3 of 6 extracts done, the third extract row open showing "vendors (3 rows)"', a.page);
  await click(lastExtract.locator('summary'));
  await click('.artifact-chip');
  const vendorsItem = sb.locator('li.dataset', { hasText: 'vendors' });
  await click(vendorsItem.getByRole('button', { name: 'Preview' }));
  await expect(sb.locator('.table-wrap tbody tr')).toHaveCount(3);
  await capture('07-tabs-mid-data', 'Task 3 running: Collected data view, vendors at 3 rows with the preview open', a.page);
  await click(sb.getByRole('button', { name: 'Back to conversation' }));
  await toBottom();
  midHold.release();

  await answered(sb, 'Quarry');
  stub.rethrow();
  await toBottom();
  await capture('08-tabs-answer', "Task 3's comparison answer (the vendors dataset holds 6 rows)", a.page);

  await click('.artifact-chip');
  await expect(vendorsItem).toContainText('6 rows');
  await expect(sb.locator('.table-wrap tbody tr')).toHaveCount(6);
  await capture('10-dataset-vendors', 'Collected data view: vendors, 6 rows, preview open, Preview/JSON/CSV/Delete buttons');
  await click(sb.getByRole('button', { name: 'Back to conversation' }));
  await toBottom();

  const rowsA = await sb.locator('li.kind-tool summary').evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));
  const groups = await ext.sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => ({ title: g.title, collapsed: g.collapsed })));
  notes.push(`Helper tab group: ${JSON.stringify(groups)}`);
  // Free the helper tabs (8 GB machine) through the sidebar's own Close all.
  await click(helpers.locator('button', { hasText: 'Close all' })); // inside the closed <details>: not a visible role

  // --- Second session: 20,000 orders on tab B ------------------------------------------------------------------------
  const b = await openTab(ext, url('halcyon.example/orders'));
  views.set(b.page, await emulate(ext, b.page, PAGE));
  const sbB = await openSidebarPage(ext, b.tabId);
  views.set(sbB, await emulate(ext, sbB, SIDEBAR));
  await sbB.bringToFront();
  await expect(sbB.locator('footer.composer #model')).toHaveText('OpenCode Go · Kimi K3', { timeout: 15_000 });
  const ORDERS = `({ offset, count }) => {
  const rows = document.querySelector('#orders').tBodies[0].rows;
  const out = [];
  for (let i = offset; i < Math.min(rows.length, offset + count); i++) {
    const c = rows[i].cells;
    out.push({ order: c[0].textContent, date: c[1].textContent, customer: c[2].textContent, total: c[3].textContent });
  }
  return out;
}`;
  const BATCH = 2_000;
  let ordersTotal = 0;
  let offset = 0;
  let retries = 0;
  // One batch per request, as an agent pages through a table. A batch that misses the 250 ms extract deadline (it
  // happens, most often on the first, cold one) is asked for again, as a model would after a timeout outcome.
  const page: Step = (req) => {
    const last = lastOutcome(req);
    if (last?.data?.dataset) {
      ordersTotal = Number(last.data.dataset.rowCount);
      offset = ordersTotal;
    } else if (last) retries++;
    if (offset >= 20_000 || retries > 5) {
      return done(
        ordersTotal === 20_000
          ? 'Collected all **20,000** orders into the **orders** dataset.'
          : `Collected **${ordersTotal.toLocaleString('en-US')}** orders into **orders**: ${last?.summary ?? 'no result'}`,
      );
    }
    return callTool('run_script', { mode: 'extract', purpose: `Read orders ${offset + 1}–${offset + BATCH}`, code: ORDERS, args: { offset, count: BATCH }, limit: BATCH, dataset: { label: 'orders', dedupeKey: 'order' } });
  };
  stub.script(...Array.from({ length: 17 }, () => page));
  await sbB.locator('#msg').fill('Extract all 20,000 orders on this page into a dataset.');
  await sbB.locator('#msg').press('Enter');
  await answered(sbB, 'orders', 180_000);
  stub.rethrow();
  notes.push(`orders dataset: ${ordersTotal} rows${retries ? ` (${retries} batch${retries > 1 ? 'es' : ''} timed out at the 250 ms extract deadline and ${retries > 1 ? 'were' : 'was'} asked for again)` : ''}`);
  await sbB.locator('.artifact-chip').evaluate((el) => (el as HTMLElement).click());
  const ordersItem = sbB.locator('li.dataset', { hasText: 'orders' });
  await expect(ordersItem).toBeVisible();
  await ordersItem.getByRole('button', { name: 'Preview' }).evaluate((el) => (el as HTMLElement).click());
  await expect(sbB.locator('.table-wrap tbody tr')).toHaveCount(25, { timeout: 15_000 });
  await shoot(sbB, '10-dataset-orders', `Second session (tab B, orders): Collected data view, orders at ${ordersTotal} rows, preview open`, b.page, 'tab B (orders)');
  const rowsB = await sbB.locator('li.kind-tool summary').evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));
  const fonts = await sb.evaluate(() => [...new Set([...document.querySelectorAll('*')].map((e) => getComputedStyle(e).fontFamily))]);
  await stub.dispose();

  // --- Checks: each static snapshot rendered fresh at the same viewport and DPR, compared with the live screenshot ----
  const check = await ext.context.newPage();
  const checkView = await emulate(ext, check, SIDEBAR);
  const results: { name: string; result: string }[] = [];
  for (const s of states) {
    await check.goto(pathToFileURL(join(OUT, `${s.name}.html`)).href);
    await check.waitForTimeout(500);
    const png = await shot(checkView);
    writeFileSync(join(OUT, `${s.name}.check.png`), png);
    const live = readFileSync(join(OUT, `${s.name}.png`));
    results.push({ name: s.name, result: await compare(check, live, png) });
  }
  const leaks = states.filter((s) => /127\.0\.0\.1|localhost:\d/.test(readFileSync(join(OUT, `${s.name}.html`), 'utf8'))).map((s) => s.name);

  writeFileSync(join(OUT, 'README.md'), readme(states, results, notes, fonts, rowsA, rowsB, leaks));
  console.log(JSON.stringify({ results, notes, fonts, leaks, rowsA, rowsB }, null, 2));
  await story.close();
});

/**
 * Viewport and DPR through a CDP session that stays attached for the page's lifetime (detaching drops the override):
 * Playwright's connectOverCDP pages have no viewport of their own (noDefaults), and its screenshots come out at DPR 1
 * there, so screenshots go through this session too. Reduced motion stops the Running pill's pulse (the sidebar's own
 * prefers-reduced-motion rule), so a frame does not depend on when it was taken.
 */
async function emulate(ext: ExtensionBrowser, page: Page, m: { width: number; height: number; deviceScaleFactor: number }): Promise<CDPSession> {
  const cdp = await ext.context.newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { ...m, mobile: false });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  return cdp;
}

/**
 * A device-pixel screenshot, with the text caret hidden for the moment of capture (as Playwright's own screenshots do).
 * Taken until two frames in a row are identical: headless compositing can hand back a frame with a tile not yet drawn.
 */
async function shot(cdp: CDPSession): Promise<Buffer> {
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
      clip: { x: 0, y: 0, width: v.clientWidth, height: v.clientHeight, scale: 1 },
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

/** Pixel comparison in the browser (no image dependency): differing pixels and their bounding box in CSS px. */
async function compare(page: Page, a: Buffer, b: Buffer): Promise<string> {
  const r = await page.evaluate(
    async ([a, b]) => {
      const load = async (s: string) => createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob());
      const [ia, ib] = await Promise.all([load(a), load(b)]);
      if (ia.width !== ib.width || ia.height !== ib.height) return { size: `${ia.width}×${ia.height} vs ${ib.width}×${ib.height}` };
      const px = (img: ImageBitmap) => {
        const c = new OffscreenCanvas(img.width, img.height).getContext('2d')!;
        c.drawImage(img, 0, 0);
        return c.getImageData(0, 0, img.width, img.height).data;
      };
      const [da, db] = [px(ia), px(ib)];
      let n = 0;
      let max = 0;
      let [x0, y0, x1, y1] = [Infinity, Infinity, -1, -1];
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.max(Math.abs(da[i]! - db[i]!), Math.abs(da[i + 1]! - db[i + 1]!), Math.abs(da[i + 2]! - db[i + 2]!));
        max = Math.max(max, d);
        if (Math.abs(da[i]! - db[i]!) + Math.abs(da[i + 1]! - db[i + 1]!) + Math.abs(da[i + 2]! - db[i + 2]!) <= 24) continue;
        n++;
        const p = i / 4;
        const x = p % ia.width;
        const y = Math.floor(p / ia.width);
        [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
      }
      return { n, max, total: ia.width * ia.height, box: [x0, y0, x1, y1] };
    },
    [a.toString('base64'), b.toString('base64')] as const,
  );
  if ('size' in r) return `size differs (${r.size})`;
  if (!r.n) return `match (0 differing pixels; largest channel difference ${r.max}/255)`;
  const [x0, y0, x1, y1] = r.box!.map((v) => Math.round(v / 3));
  return `${r.n} of ${r.total} device pixels differ (${((r.n / r.total!) * 100).toFixed(3)}%, largest channel difference ${r.max}/255), within CSS box x ${x0}–${x1}, y ${y0}–${y1}`;
}

/** The comparison answer, built from the rows the extract scripts returned. */
function comparison(rows: Record<string, string>[]): string {
  const price = (r: Record<string, string>) => Number(r.price?.replace(/[^\d.]/g, '') || 0);
  const sorted = [...rows].sort((x, y) => price(x) - price(y));
  const hours = (r: Record<string, string>) => Number(r.support?.replace(/[^\d.]/g, '') || 99);
  const fastest = [...rows].sort((x, y) => hours(x) - hours(y))[0];
  const cheapest = sorted[0];
  const noSso = sorted.find((r) => r.sso === 'No');
  return [
    `| Vendor | Per seat | SSO | Support | Trial |`,
    `|---|---|---|---|---|`,
    ...sorted.map((r) => `| ${r.vendor} | ${r.price} | ${r.sso} | ${r.support} | ${r.trial} |`),
    '',
    `Cheapest: **${cheapest?.vendor}** at ${cheapest?.price}, but SSO is ${cheapest?.sso === 'Add-on' ? 'an add-on' : cheapest?.sso}.${noSso ? ` **${noSso.vendor}** (${noSso.price}) has no SSO.` : ''} Best support: **${fastest?.vendor}**, ${fastest?.support}.`,
  ].join('\n');
}

function readme(
  states: State[],
  results: { name: string; result: string }[],
  notes: string[],
  fonts: string[],
  rowsA: string[],
  rowsB: string[],
  leaks: string[],
): string {
  const result = (n: string) => results.find((r) => r.name === n)?.result ?? 'not checked';
  return `# Sidehands sidebar captures

Captured ${new Date().toISOString()} from the real extension by \`tests/e2e/video-shots.spec.ts\` in the sidehands-ai repo
(\`VIDEO_SHOTS=1 pnpm exec playwright test tests/e2e/video-shots.spec.ts\`). Only the model is scripted; provider OpenCode Go,
model Kimi K3, with Go's live catalog (\`data/data-opencode-go-models.json\`) and the saved OpenRouter catalog.

Per state: \`<name>.png\` sidebar 400×900 CSS px at DPR 3 (1200×2700); \`<name>.page.png\` the task tab at 1200×900, DPR 2;
\`<name>.html\` static snapshot (CSS inlined, no external files, form values / scroll / open popover / focus baked in and
re-applied by a tiny script at the end); \`<name>.check.png\` that HTML rendered fresh at the same viewport and DPR.

## URL mapping

The browser ran with \`--host-resolver-rules="MAP *.example 127.0.0.1:<port>"\` and a local HTTPS server, so the story URLs are
the real URLs the extension saw: no text was replaced in the snapshots or the PNGs.${leaks.length ? ` Loopback hosts still found in: ${leaks.join(', ')}.` : ' No loopback host appears in any snapshot.'}

| Story URL | Fixture page |
|---|---|
${Object.entries(ROUTES)
  .map(([route, file]) => `| https://${route} | tests/e2e/fixtures/video/${file} (copy of fixtures/${file}) |`)
  .join('\n')}

## States

| Name | What | Page PNG | check.png vs png |
|---|---|---|---|
${states.map((s) => `| ${s.name} | ${s.what} | ${s.page ?? '—'} | ${result(s.name)} |`).join('\n')}

## Notes

${notes.map((n) => `- ${n}`).join('\n')}
- Five helper tabs at once is the extension's limit (\`LIMITS.helperTabs\` = 5): task 3 opens five vendor pages, extracts
  them one by one, closes the first (Brightline) and only then opens the sixth (Tidewater). \`07-tabs-opened\` therefore shows
  five tabs, and the tab group never holds six.
- The helper tab group's title is \`Agent · \` plus the session's first task, cut to 30 characters (see above), not a title
  for the vendor task. The headless browser has no tab strip, so the group itself is not captured.
- A turn that ends with an answer leaves the session \`Idle\` ("Send a follow-up…"), not \`Completed\`.
- While a run is adding to it, a dataset reads "· partial" (\`07-tabs-mid-data\`); it drops the mark when the turn ends.
- Dataset columns follow the records' key order, which arrives alphabetical: \`price, sso, support, trial, vendor\`. The
  \`residency\` field was left out of the extract so the \`vendor\` column fits in the 400 px preview.
- The dataset buttons read **Preview**, **JSON**, **CSV** and **Delete** (download icons on JSON and CSV), not "Export JSON / CSV".
- The OpenRouter list holds 283 models: 303 in the saved catalog take images and text and call tools, and the extension also
  drops the 20 \`~…-latest\` alias IDs, which its model-ID check rejects.
- \`11-credentials\` is the not-yet-saved key card ("Connect to OpenRouter") with a fake \`sk-or-v1-000…\` key typed and masked.
  The locked state ("Your key is remembered on this device…") was not attempted: it needs a key saved with a passkey that
  supports the WebAuthn PRF extension, and the headless browser has no authenticator (a CDP virtual one could stand in).
- \`11-credentials\` and \`12-about\` are at DPR 3 like every other sidebar PNG (the request said DPR 2); scale them by 2/3 if
  DPR 2 is needed. The About link reads "Privacy policy", not "Privacy".
- Snapshot scripts: each \`.html\` has one inline script that re-opens the model popover (\`data-popover-open\`), restores
  \`data-scroll-top\`/\`data-scroll-left\` and refocuses \`data-focused\` (the composer's focus ring). Without it the HTML still
  renders, but scrolled to the top and with the menu closed.
- Computed font families in the sidebar: ${fonts.map((f) => `\`${f}\``).join(', ')}. All are system fonts; the snapshots load no font file.

## Activity-log rows (tool, status, summary), session 1

${rowsA.map((r) => `- ${r}`).join('\n')}

## Activity-log rows, session 2 (orders)

${rowsB.map((r) => `- ${r}`).join('\n')}
`;
}
