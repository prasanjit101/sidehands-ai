// End-to-end journeys (spec §16): the real extension (service worker, AI SDK engine, controller, tools,
// driver, sidebar UI) against the fixture site, with the model replaced by a scripted Gateway inside the
// service worker (gateway-stub.ts). No API key, no network. See tests/e2e/README.md "Journeys".

import type { Locator, Page, Worker } from '@playwright/test';
import { callTool, done, gate, GatewayStub, lastOutcome, offeredTools, refIn, snapshotText, toolResults, userTexts, type ModelRequest } from './gateway-stub';
import { activeTabId, attachSidePanel, clickToolbarButton, expect, fixtureUrl, openSidebarPage, openSidePanel, openTab, sidePanelLoaded, sidePanelUrls, test, type ExtensionBrowser, type SidePanel } from './harness';

declare const chrome: typeof import('wxt/browser').browser;

/** A dummy Gateway key: never valid, only ever seen by the stub. */
const DUMMY_KEY = 'vck_e2e_dummy_key_0123456789abcdef';
const USER_TEXT = 'The user keeps typing in tab B.';

interface Tab {
  page: Page;
  tabId: number;
}

// --- Sidebar (sidepanel.html?tabId=N as an ordinary tab; the controller accepts it as A's sidebar) ---------------

/** A's sidebar page, connected, with downloads captured instead of saved. */
async function sidebarFor(ext: ExtensionBrowser, tabId: number): Promise<Page> {
  const sb = await openSidebarPage(ext, tabId);
  await expect(sb.getByText('Connecting to the extension…')).toHaveCount(0, { timeout: 10_000 });
  await captureDownloads(sb);
  return sb;
}

/** downloadText() saves through a blob URL and <a download>: keep the text instead (no file, no dialog). */
async function captureDownloads(sb: Page): Promise<void> {
  await sb.evaluate(() => {
    const w = window as unknown as { __downloads: { name: string; text: Promise<string> }[] };
    w.__downloads = [];
    const blobs = new Map<string, Blob>();
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (b: Blob | MediaSource) => {
      const url = create(b);
      if (b instanceof Blob) blobs.set(url, b);
      return url;
    };
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      const blob = blobs.get(this.href);
      if (this.download && blob) w.__downloads.push({ name: this.download, text: blob.text() });
    };
  });
}

async function downloads(sb: Page): Promise<{ name: string; text: string }[]> {
  return sb.evaluate(async () => {
    const w = window as unknown as { __downloads: { name: string; text: Promise<string> }[] };
    return Promise.all(w.__downloads.map(async (d) => ({ name: d.name, text: await d.text })));
  });
}

/** Key set (session-only) and the one-time infobar note acknowledged, through the UI. */
async function ensureReady(sb: Page): Promise<void> {
  const keyField = sb.getByLabel('Gateway API key');
  const unlock = sb.getByRole('heading', { name: 'Unlock your Gateway key' });
  const composer = sb.locator('#msg');
  await expect(keyField.or(unlock).or(composer).first()).toBeVisible();
  if (await unlock.isVisible()) {
    await sb.getByRole('button', { name: 'Forget key' }).click();
    await sb.getByRole('button', { name: 'Forget', exact: true }).click();
    await expect(keyField).toBeVisible();
  }
  if (await keyField.isVisible()) {
    await keyField.fill(DUMMY_KEY);
    await sb.getByRole('button', { name: 'Save key' }).click();
  }
  await expect(composer).toBeVisible();
  const gotIt = sb.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible()) await gotIt.click();
  await expect(gotIt).toHaveCount(0);
}

async function startTask(sb: Page, task: string): Promise<void> {
  // The previous test's task may still be finishing its Stop (one task at a time, spec §2.1).
  await expect(sb.getByRole('heading', { name: 'Another task is running' })).toHaveCount(0, { timeout: 20_000 });
  await sb.getByRole('textbox', { name: 'Task' }).fill(task);
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
}

const statusOf = (sb: Page) => sb.locator('[aria-live="polite"]');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ref = (req: ModelRequest, line: RegExp) => refIn(snapshotText(req), line);
/** The attention card (spec §10). */
const card = (sb: Page) => sb.locator('section.attention');

/**
 * A second panel Port from A's own sidebar page (the controller accepts it: same page, same tab). Used only to
 * send a protocol-level command the UI can no longer send, e.g. a late approval (A16).
 */
async function sendRaw(sb: Page, tabId: number, cmd: Record<string, unknown>): Promise<{ ok: boolean; error?: string; data?: unknown } | null> {
  return sb.evaluate(
    async ([tabId, cmd]) => {
      const port = chrome.runtime.connect({ name: `panel:${tabId}` });
      const reply = new Promise<any>((resolve) => {
        port.onMessage.addListener((m: any) => m?.type === 'reply' && m.id === cmd.id && resolve(m));
        setTimeout(() => resolve(null), 5_000);
      });
      port.postMessage(cmd);
      const r = await reply;
      port.disconnect();
      return r;
    },
    [tabId, cmd] as const,
  );
}

/** Text the sidebar saved through downloadText() for the last click of `button` (its name, or the button itself). */
async function exported(sb: Page, button: string | Locator): Promise<{ name: string; text: string }> {
  const before = (await downloads(sb)).length;
  await (typeof button === 'string' ? sb.getByRole('button', { name: button }) : button).click();
  await expect.poll(async () => (await downloads(sb)).length).toBe(before + 1);
  return (await downloads(sb)).at(-1)!;
}
const activityLog = (sb: Page) => sb.getByRole('list', { name: 'Conversation and activity' });

/** Open every fold of finished steps ("Ran 6 steps"): their rows are not shown until then. */
async function openSteps(sb: Page): Promise<void> {
  const folded = activityLog(sb).locator('details.steps:not([open]) > summary');
  while (await folded.count()) await folded.first().click();
}

/** Open a collapsible sidebar section (Settings, Debug) if it is closed; a second click would close it. */
async function openSection(sb: Page, name: string): Promise<void> {
  const summary = sb.locator('details > summary', { hasText: new RegExp(`^${name}$`) });
  if (!(await summary.evaluate((el) => (el.parentElement as HTMLDetailsElement).open))) await summary.click();
}

/**
 * The sidebar has one workspace and two views beside it: this task's output (the chip in the header) and the
 * extension's settings (the header's gear). Both are entered from the header and left from their own bar, and all
 * three stay mounted, so switching loses nothing.
 */
async function showView(sb: Page, view: 'conversation' | 'output' | 'settings'): Promise<void> {
  await goTo(sb); // a hidden page never paints, so its clicks never become "stable"
  const panel = view === 'conversation' ? '#panel-chat' : `#panel-${view}`;
  if (!(await sb.locator(panel).isVisible())) {
    if (view === 'output') await sb.locator('.artifact-chip').click();
    else if (view === 'settings') await sb.getByRole('button', { name: 'Settings', exact: true }).click();
    else await sb.locator('.panel:not([hidden]) .view-bar button').click();
  }
  await expect(sb.locator(panel)).toBeVisible();
}


/** Diagnostics export through the Debug section, entries since `since` (the ring lives as long as the worker). */
async function diagnosticsSince(sb: Page, since: number): Promise<{ text: string; kinds: string[] }> {
  await showView(sb, 'settings');
  await openSection(sb, 'Debug');
  const { text } = await exported(sb, 'Export diagnostics');
  const all = (JSON.parse(text) as { diagnostics: { at: number; kind: string }[] }).diagnostics;
  return { text, kinds: all.filter((d) => d.at >= since).map((d) => d.kind) };
}

// --- Service-worker state -----------------------------------------------------------------------------------------

/** Every record of one IndexedDB store of the product (lib/session/store.ts). */
async function dbAll<T = any>(ext: ExtensionBrowser, store: string): Promise<T[]> {
  return ext.sw.evaluate(
    (name) =>
      new Promise<any[]>((resolve, reject) => {
        const open = indexedDB.open('sidehands');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const r = db.transaction(name, 'readonly').objectStore(name).getAll();
          r.onsuccess = () => {
            db.close();
            resolve(r.result);
          };
          r.onerror = () => reject(r.error);
        };
      }),
    store,
  );
}

/** The session's action journal, oldest first. */
async function journal(ext: ExtensionBrowser, sessionId: string) {
  return (await dbAll(ext, 'actions')).filter((x) => x.sessionId === sessionId).sort((x, y) => x.createdAt - y.createdAt);
}

async function sessionOf(ext: ExtensionBrowser, tabId: number) {
  const all = await dbAll(ext, 'sessions');
  return all.filter((s) => s.ownerTabId === tabId).sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** Every tab activated since the test began, from tabs.onActivated in the worker (spec §3.2: never the task tab). */
async function watchActivations(ext: ExtensionBrowser): Promise<void> {
  await ext.sw.evaluate(() => {
    const g = globalThis as unknown as { __acts?: number[] };
    if (g.__acts) return void (g.__acts.length = 0);
    const acts: number[] = (g.__acts = []);
    chrome.tabs.onActivated.addListener((i) => acts.push(i.tabId));
  });
}
const activations = (ext: ExtensionBrowser) => ext.sw.evaluate(() => (globalThis as unknown as { __acts: number[] }).__acts.slice());
/** The extension action's badge as shown while `tabId` is the selected tab. */
const badgeOn = (ext: ExtensionBrowser, tabId: number) => ext.sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);

/**
 * The user turns to the sidebar. Playwright's click waits for a stable frame, which a hidden page never paints,
 * so the sidebar (an ordinary tab here) is shown first. Harness-side only.
 */
async function goTo(sb: Page): Promise<void> {
  await sb.bringToFront();
}

/** What the user would notice in B: their text, focus, scroll, and whether B is still showing. */
function userState(b: Tab) {
  return b.page.evaluate(() => ({
    value: (document.getElementById('notes') as HTMLTextAreaElement).value,
    activeElement: document.activeElement?.id ?? null,
    hasFocus: document.hasFocus(),
    scrollY: Math.round(scrollY),
  }));
}

/** Tab B: the user's own work on another site, active, focus in #notes, scrolled. */
async function userTab(ext: ExtensionBrowser): Promise<Tab> {
  const b = await openTab(ext, fixtureUrl('user-tab.html', true));
  await b.page.bringToFront(); // harness-side only; the extension never activates tabs (spec §3.2)
  await b.page.mouse.wheel(0, 600);
  await expect.poll(() => b.page.evaluate(() => Math.round(scrollY))).toBeGreaterThan(0);
  await b.page.locator('#notes').focus();
  await watchActivations(ext); // from here on, only the user's own switches (the harness's) may appear
  return b;
}

// --- Fixtures per test --------------------------------------------------------------------------------------------

const opened: Page[] = [];
let stub: GatewayStub | undefined;

test.beforeEach(async ({ ext }) => {
  stub = await GatewayStub.install(ext.sw);
  await watchActivations(ext);
});

test.afterEach(async () => {
  await stub?.dispose();
  stub = undefined;
  // Closing a task tab stops its task (spec §3.4, A06), so the one-task slot is free for the next test.
  for (const p of opened.splice(0)) await p.close().catch(() => {});
});

async function tab(ext: ExtensionBrowser, path: string): Promise<Tab> {
  const t = await openTab(ext, fixtureUrl(path));
  opened.push(t.page);
  return t;
}

/** Close this page (or tab) after the test. */
function track<T extends Page | Tab>(t: T): T {
  opened.push((t as Tab).tabId === undefined ? (t as Page) : (t as Tab).page);
  return t;
}

// --- Journeys -----------------------------------------------------------------------------------------------------

// J1 — A01, A02, A26, A50: a form task on background tab A while the user types and scrolls in tab B.
test('J1 fill the contact form on background A while the user works in B (A01 A02 A26 A50)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);

  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Ada Lovelace' }),
    (req) => callTool('fill', { ref: ref(req, /textbox "Email"/), value: 'ada@example.com' }),
    (req) => callTool('fill', { ref: ref(req, /textbox "Message"/), value: 'Hello from the agent' }),
    () => callTool('scroll', { direction: 'down', amount: 400 }),
    () => callTool('press_key', { key: 'Escape' }),
    (req) => callTool('click', { ref: ref(req, /button "Send"/) }),
    () => callTool('wait_for', { text: 'Thanks Ada Lovelace', timeoutMs: 10_000 }),
    (req) => {
      expect(lastOutcome(req)?.status).toBe('success');
      return callTool('finish', { status: 'success', summary: 'Submitted the contact form.', evidence: 'The page shows "Thanks Ada Lovelace!"' });
    },
    done('The form is submitted.'),
  );

  await startTask(sb, 'Fill the contact form with my details and send it.');
  // The user switches to B and keeps working there for the whole run (A01, A02).
  const b = track(await userTab(ext));
  const before = await userState(b);
  await b.page.keyboard.type(USER_TEXT, { delay: 15 });

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });
  stub!.rethrow();

  // A: the form was really filled and submitted, in the background.
  await expect(a.page.locator('#confirmation')).toHaveText(/Thanks Ada Lovelace!/);
  expect(await a.page.locator('#email').inputValue()).toBe('ada@example.com');
  expect(await a.page.locator('#last-key').textContent()).toBe('Escape');

  // B: still active, with the user's text, focus, and scroll position (A01, A02, A50); A was never activated.
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
  expect(await userState(b)).toEqual({ ...before, value: USER_TEXT });

  // Sidebar: completed with the result, and its evidence one click away; the activity shows the tools (A26: consumed
  // while hidden).
  await expect(sb.getByText('Submitted the contact form.')).toBeVisible();
  // A hidden page never paints, so its clicks never become "stable": show the sidebar first (harness-side only).
  await goTo(sb);
  await sb.locator('details.evidence > summary').click();
  await expect(sb.getByText('The page shows "Thanks Ada Lovelace!"')).toBeVisible();
  const log = activityLog(sb);
  // Finished steps in a row are one line until it is opened.
  await expect(log.getByText('inspect_page', { exact: true }).first()).toBeHidden();
  await expect(log.getByText(/^Ran \d+ steps$/)).toHaveCount(1);
  await openSteps(sb);
  for (const t of ['inspect_page', 'fill', 'scroll', 'press_key', 'click', 'wait_for', 'finish']) {
    await expect(log.getByText(t, { exact: true }).first()).toBeVisible();
  }

  // Journal: every action was recorded and verified (spec §11.1); fill values never reach it (spec §13).
  const session = await sessionOf(ext, a.tabId);
  const actions = await journal(ext, session.sessionId);
  expect(actions.map((x) => [x.tool, x.status])).toEqual([
    ['fill', 'verified'],
    ['fill', 'verified'],
    ['fill', 'verified'],
    ['scroll', 'verified'],
    ['press_key', 'verified'],
    ['click', 'verified'],
    ['wait_for', 'verified'],
  ]);
  expect(actions[3].evidence).toMatch(/scroll position 0 -> 400/);
  // (The wait_for text is the model's own argument and is journaled; fill values are not.)
  expect(JSON.stringify(actions)).not.toMatch(/ada@example\.com|Hello from the agent/);

  // The model saw one conversation: the task once, in the first request (no duplicate prompt).
  expect(stub!.requests.length).toBe(10);
  expect(stub!.requests[0]!.raw).toContain('Fill the contact form with my details');
  expect(stub!.requests.every((r) => r.bearer)).toBe(true);
});

// J2 — A28, A29, A34, A35: extraction scripts, pagination, dedupe, honest errors and empties, preview and export.
test('J2 scrape two pages into one dataset, report bad scripts honestly, preview and export (A28 A29 A34 A35)', async ({ ext }) => {
  const a = await tab(ext, 'table.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);

  const code =
    "({ sel }) => Array.from(document.querySelectorAll(sel), (tr) => ({ sku: tr.dataset.sku, title: tr.querySelector('.title a').textContent.trim(), price: tr.querySelector('.price').textContent.trim(), stock: tr.querySelector('.stock').textContent.trim() }))";
  const extract = (sel = 'tr.product') =>
    callTool('run_script', { mode: 'extract', purpose: 'Collect the product rows', code, args: { sel }, dataset: { label: 'products', dedupeKey: 'sku' } });
  const seen: Record<string, ReturnType<typeof lastOutcome>> = {};
  stub!.script(
    extract(),
    (req) => {
      seen.page1 = lastOutcome(req);
      return callTool('click', { ref: ref(req, /link "Next page"/) });
    },
    () => callTool('wait_for', { urlIncludes: 'table-page2.html', text: 'Product 100', timeoutMs: 10_000 }),
    () => extract(),
    (req) => {
      seen.page2 = lastOutcome(req);
      return extract(); // the same page again: every row is a duplicate (A34)
    },
    (req) => {
      seen.again = lastOutcome(req);
      return callTool('run_script', { mode: 'extract', purpose: 'Broken script', code: '() => { return [ }', dataset: { label: 'products' } });
    },
    (req) => {
      seen.syntax = lastOutcome(req);
      return extract('tr.no-such-row');
    },
    (req) => {
      seen.empty = lastOutcome(req);
      return callTool('finish', { status: 'success', summary: 'Collected 100 products from 2 pages.', evidence: 'Dataset "products": 100 rows.' });
    },
    done(),
  );

  await startTask(sb, 'Collect every product on both pages.');
  const b = track(await userTab(ext)); // A28: the user edits B meanwhile
  const before = await userState(b);
  await b.page.keyboard.type(USER_TEXT, { delay: 10 });
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });
  stub!.rethrow();
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await userState(b)).toEqual({ ...before, value: USER_TEXT });

  // What the model was told (A28, A29, A34).
  expect(seen.page1).toMatchObject({ status: 'success', data: { recordCount: 50, dataset: { added: 50, rowCount: 50 } } });
  expect(seen.page2).toMatchObject({ status: 'success', data: { recordCount: 50, dataset: { added: 50, rowCount: 100 } } });
  expect(seen.again).toMatchObject({ status: 'success', data: { dataset: { added: 0, duplicates: 50, rowCount: 100 } } });
  expect(seen.syntax).toMatchObject({ status: 'invalid_input', summary: expect.stringMatching(/^Syntax error/) });
  expect(seen.empty).toMatchObject({ status: 'success', summary: 'The extraction returned 0 records.', data: { recordCount: 0 } });
  expect(seen.empty?.data?.dataset).toBeUndefined(); // no fabricated rows, no dataset write

  // Provenance: both pages, one batch each plus the duplicate batch (spec §9.5.5).
  const session = await sessionOf(ext, a.tabId);
  const sets = (await dbAll(ext, 'datasets')).filter((d) => d.sessionId === session.sessionId);
  expect(sets.map((d) => [d.label, d.rows.length, d.dedupeKey])).toEqual([['products', 100, 'sku']]);
  const ds = sets[0];
  expect(ds.sources.map((x: any) => [new URL(x.url).pathname, x.rows])).toEqual([
    ['/table.html', 50],
    ['/table-page2.html', 50],
    ['/table-page2.html', 50],
  ]);

  // Sidebar preview (A35).
  const item = sb.locator('li.dataset', { hasText: 'products' });
  await showView(sb, 'output');
  await expect(item).toContainText('100 rows · 3 batches');
  await expect(item).not.toContainText('partial');
  expect(await activations(ext)).not.toContain(a.tabId);
  await goTo(sb);
  await showView(sb, 'conversation');
  // Spec §14: extraction runs without a card, but its script details are one click away in the activity log.
  await openSteps(sb);
  const row = activityLog(sb).locator('details.tool', { hasText: 'Collect the product rows' }).first();
  await row.locator('summary').click();
  await expect(row).toContainText('Extract (read-only)');
  await expect(row.getByLabel('Script source')).toHaveText(code);
  await showView(sb, 'output');
  await item.getByRole('button', { name: 'Preview' }).click();
  const preview = item.getByRole('region', { name: 'Preview of products' });
  await expect(preview.getByRole('row')).toHaveCount(26); // header + 25
  // Columns map by header: chrome.debugger hands back returnByValue objects with their keys sorted, so the
  // column order is not the script's (spec §9.5.5 does not fix an order).
  const head = await preview.getByRole('columnheader').allTextContents();
  const first = await preview.getByRole('row').nth(1).getByRole('cell').allTextContents();
  expect(Object.fromEntries(head.map((h, i) => [h, first[i]]))).toEqual({ sku: 'SKU-0001', title: 'Product 1', price: '$6.25', stock: 'In stock' });
  await expect(item.getByText('Rows 1–25 of 100')).toBeVisible();
  await item.getByRole('button', { name: 'Next' }).click();
  await expect(item.getByText('Rows 26–50 of 100')).toBeVisible();

  // Export (A35): the content represents the dataset exactly.
  const json = await exported(sb, item.getByRole('button', { name: 'JSON', exact: true }));
  expect(json.name).toBe('products.json');
  const rows = JSON.parse(json.text) as Record<string, string>[];
  expect(rows).toHaveLength(100);
  expect(new Set(rows.map((r) => r.sku)).size).toBe(100);
  expect(rows[0]).toEqual({ sku: 'SKU-0001', title: 'Product 1', price: '$6.25', stock: 'In stock' });
  expect(rows[6]).toEqual({ sku: 'SKU-0007', title: 'Product 7', price: '$13.75', stock: 'Out of stock' });
  expect(rows[99]).toEqual({ sku: 'SKU-0100', title: 'Product 100', price: '$130.00', stock: 'In stock' });

  const csv = await exported(sb, item.getByRole('button', { name: 'CSV', exact: true }));
  expect(csv.name).toBe('products.csv');
  const lines = csv.text.trim().split(/\r?\n/);
  expect(lines).toHaveLength(101);
  const header = lines[0]!.split(',');
  expect([...header].sort()).toEqual(['price', 'sku', 'stock', 'title']);
  // Every CSV row is the JSON row, field by field (no commas or quotes in this data).
  expect(lines.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, i) => [header[i], v])))).toEqual(rows);

  // Delete (A35): the sidebar no longer lists it and no record of it stays in local storage.
  await item.getByRole('button', { name: 'Delete' }).click();
  await item.getByRole('group', { name: 'Delete this dataset?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(sb.locator('li.dataset', { hasText: 'products' })).toHaveCount(0);
  expect((await dbAll(ext, 'datasets')).filter((d) => d.datasetId === ds.datasetId)).toEqual([]);
});

// J3 — A04, A05, A16, A32: Stop closes the dispatch gate; late model output and late approvals do nothing.
test('J3a Stop during a pending model request: late tool call dispatches nothing (A04 A05)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  await stub!.ignoreAbort(); // the late reply still arrives after the engine aborts the request
  const hold = gate();
  stub!.script(callTool('inspect_page', { mode: 'interactive' }), async (req) => {
    const name = ref(req, /textbox "Name"/);
    await hold.wait;
    return callTool('fill', { ref: name, value: 'Late value' });
  });

  await startTask(sb, 'Fill in my name.');
  await stub!.waitForRequests(2);
  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopping|Stopped/);
  // Cancellation reached the transport: the engine aborted the in-flight model request (spec §7.5).
  await expect.poll(async () => (await stub!.log())[1]?.aborted).toBe(true);

  hold.release();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  await sleep(1_500); // room for any late dispatch to (wrongly) happen
  expect(await a.page.locator('#name').inputValue()).toBe('');
  const session = await sessionOf(ext, a.tabId);
  expect(session.status).toBe('stopped');
  expect((await journal(ext, session.sessionId)).filter((x) => x.tool === 'fill' && x.status !== 'cancelled')).toEqual([]);
  expect(stub!.requests).toHaveLength(2); // the late output started no new model request
  await expect(sb.getByText('Stopped by you.')).toBeVisible();
});

test('J3b Stop during a scraping job: the late batch never runs (A32)', async ({ ext }) => {
  const a = await tab(ext, 'table.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  await stub!.ignoreAbort();
  const code = "() => Array.from(document.querySelectorAll('tr.product'), (tr) => ({ sku: tr.dataset.sku }))";
  const batch = () => callTool('run_script', { mode: 'extract', purpose: 'Collect SKUs', code, dataset: { label: 'skus', dedupeKey: 'sku' } });
  const hold = gate();
  stub!.script(batch(), async () => {
    await hold.wait;
    return batch();
  });

  await startTask(sb, 'Collect all SKUs.');
  await stub!.waitForRequests(2);
  await expect(sb.locator('li.dataset', { hasText: 'skus' })).toContainText('50 rows');
  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  hold.release();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  await sleep(1_500);

  const session = await sessionOf(ext, a.tabId);
  const sets = (await dbAll(ext, 'datasets')).filter((d) => d.sessionId === session.sessionId);
  expect(sets.map((d) => [d.label, d.rows.length, d.sources.length])).toEqual([['skus', 50, 1]]);
  expect((await journal(ext, session.sessionId)).map((x) => [x.tool, x.status])).toEqual([['run_script', 'verified']]);
  expect(stub!.requests).toHaveLength(2);
});

test('J3c an approval answered after Stop is refused and runs nothing (A16)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  stub!.script(
    callTool('run_script', {
      mode: 'action',
      purpose: 'Type the name',
      code: "() => { document.querySelector('#name').value = 'Approved late'; return 'ok'; }",
      effects: ['form_values'],
    }),
  );

  await startTask(sb, 'Fill in my name with a script.');
  await expect(card(sb).getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  const pending = (await sessionOf(ext, a.tabId)).pendingAttention;
  expect(pending?.category).toBe('approval');

  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  await expect(card(sb)).toHaveCount(0);

  // The approval arrives late, with the request's own id and generation: refused, nothing restarts.
  const session = await sessionOf(ext, a.tabId);
  const reply = await sendRaw(sb, a.tabId, {
    id: 'late-approval',
    type: 'respond',
    sessionId: session.sessionId,
    requestId: pending.requestId,
    generation: pending.fence.generation,
    response: 'allow_once',
  });
  expect(reply).toMatchObject({ ok: false, error: 'This request is no longer pending.' });
  await sleep(1_000);
  expect(await a.page.locator('#name').inputValue()).toBe('');
  expect((await sessionOf(ext, a.tabId)).status).toBe('stopped');
  expect(await journal(ext, session.sessionId)).toEqual([]);
  expect(stub!.requests).toHaveLength(1);
});

// J4 — A43, A45: the action-script approval card, Reject, Allow once, a task grant, and the page world.
test('J4 action scripts: card shows source/effects/world; reject runs nothing; grants never cover the page world (A43 A45)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const setName = "({ name }) => { const el = document.querySelector('#name'); el.value = name; return el.value; }";
  const action = (name: string, effects = ['form_values']) =>
    callTool('run_script', { mode: 'action', purpose: `Type ${name} into the name field`, code: setName, args: { name }, effects });
  const seen: ReturnType<typeof lastOutcome>[] = [];
  const note = (req: ModelRequest) => void seen.push(lastOutcome(req));
  stub!.script(
    action('Rejected Name'),
    (req) => (note(req), action('Allowed Once')),
    (req) => (note(req), action('Task Grant')),
    (req) => (note(req), action('Covered By Grant', ['ui_state'])),
    (req) => (
      note(req),
      callTool('run_script', {
        mode: 'action',
        purpose: 'Copy the page marker into the message',
        code: "() => { const m = window.fixtureMarker; document.querySelector('#message').value = m; return m; }",
        effects: ['form_values'],
        world: 'page',
        worldReason: 'The marker is a page-world global.',
      })
    ),
    (req) => (note(req), callTool('finish', { status: 'success', summary: 'Scripts ran as approved.', evidence: 'Name field: Covered By Grant' })),
    done(),
  );
  await startTask(sb, 'Fill the form using scripts.');

  // 1: the card shows purpose, world, effects, args, and the full source; nothing runs before approval (A43).
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('Type Rejected Name into the name field');
  await expect(c).toContainText('Isolated world');
  await expect(c).toContainText('form values');
  await expect(c.getByLabel('Script source')).toHaveText(setName);
  await expect(c.getByLabel('Script arguments')).toContainText('"name": "Rejected Name"');
  await expect(c.getByRole('button')).toHaveText(['Allow once', 'Allow this tool for this task', 'Reject']);
  expect(await a.page.locator('#name').inputValue()).toBe('');
  await c.getByRole('button', { name: 'Reject' }).click();

  // 2: Allow once.
  await expect(c.getByLabel('Script arguments')).toContainText('Allowed Once');
  expect(await a.page.locator('#name').inputValue()).toBe(''); // rejected: nothing ran
  await c.getByRole('button', { name: 'Allow once' }).click();

  // 3: allow for the task: a grant for isolated-world UI/form scripts on this origin.
  await expect(c.getByLabel('Script arguments')).toContainText('Task Grant');
  expect(await a.page.locator('#name').inputValue()).toBe('Allowed Once');
  await c.getByRole('button', { name: 'Allow this tool for this task' }).click();
  await expect(sb.getByText('1 allowance for this task', { exact: true })).toBeVisible();

  // 4 runs under the grant without a card; 5 is page-world: highlighted, and the grant does not cover it (A45).
  await expect(c.getByText('Page world', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(c.getByRole('note')).toContainText('Runs in the page’s own JavaScript.');
  await expect(c.getByRole('note')).toContainText('The marker is a page-world global.');
  await expect(c.getByRole('button')).toHaveText(['Allow once', 'Reject']);
  expect(await a.page.locator('#name').inputValue()).toBe('Covered By Grant');
  expect(await a.page.locator('#message').inputValue()).toBe('');
  await c.getByRole('button', { name: 'Allow once' }).click();

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(await a.page.locator('#message').inputValue()).toBe('page-world');
  expect(seen.map((o) => o?.status)).toEqual(['rejected', 'success', 'success', 'success', 'success']);
  expect(seen[4]?.data?.value).toBe('page-world');

  // Journaled (A43): the rejected script never reached the journal; the granted one carries its grant.
  const session = await sessionOf(ext, a.tabId);
  const rows = (await journal(ext, session.sessionId)).map((x) => [x.tool, x.status, !!x.grantId, x.argsSummary.includes('page world')]);
  expect(rows).toEqual([
    ['run_script', 'verified', false, false],
    ['run_script', 'verified', true, false],
    ['run_script', 'verified', true, false],
    ['run_script', 'verified', false, true],
  ]);
});

// J5 — A06, A07: closing an unrelated tab changes nothing; closing the task tab stops the run cleanly.
test('J5 closing an unrelated tab keeps the run; closing tab A stops it without errors (A06 A07)', async ({ ext }) => {
  const t0 = Date.now();
  const a = await tab(ext, 'form.html');
  const unrelated = await tab(ext, 'capture.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const closedC = gate();
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    async (req) => {
      const name = ref(req, /textbox "Name"/);
      await closedC.wait;
      return callTool('fill', { ref: name, value: 'Still running' });
    },
    () => callTool('wait_for', { text: 'This text never appears', timeoutMs: 25_000 }),
  );

  await startTask(sb, 'Fill in my name, then wait for the order.');
  const b = track(await userTab(ext));
  await stub!.waitForRequests(2);
  await unrelated.page.close(); // A07
  closedC.release();
  await expect(a.page.locator('#name')).toHaveValue('Still running');

  // A06: close A while wait_for runs on it.
  await stub!.waitForRequests(3);
  await expect(activityLog(sb).getByText('Waiting for the page')).toBeVisible();
  const session = (await sessionOf(ext, a.tabId)).sessionId;
  await a.page.close();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  await expect(sb.getByText('Stopped: the task tab was closed.')).toBeVisible();
  expect(await activeTabId(ext)).toBe(b.tabId);

  // No errors anywhere: none in the sidebar, none in the activity, none in the redacted diagnostics.
  await expect(sb.getByRole('alert')).toHaveCount(0);
  await expect(sb.getByText(/^Next:/)).toHaveCount(0);
  await sleep(1_000);
  expect(stub!.requests).toHaveLength(3);
  const actions = await journal(ext, session);
  expect(actions.map((x) => x.tool)).toEqual(['fill', 'wait_for']);
  expect(actions.every((x) => !['prepared', 'dispatched'].includes(x.status))).toBe(true); // in-flight outcome settled (A05)
  await goTo(sb);
  const { kinds } = await diagnosticsSince(sb, t0);
  expect(kinds).toContain('run.end');
  expect(kinds.filter((k) => /error|failed/.test(k))).toEqual([]);
});

// J6 — A17: alert is acknowledged and recorded; confirm pauses for the user, who answers it in the sidebar.
test('J6 alert is auto-acknowledged and recorded; confirm raises a dialog card and the run continues after Accept (A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('click', { ref: ref(req, /button "Alert"/) }),
    (req) => callTool('click', { ref: ref(req, /button "Confirm"/) }),
    () => callTool('wait_for', { text: 'confirm:true', timeoutMs: 20_000 }),
    (req) => {
      expect(lastOutcome(req)?.status).toBe('success');
      return callTool('finish', { status: 'success', summary: 'Confirmed the order.', evidence: 'Result: confirm:true' });
    },
    done(),
  );
  await startTask(sb, 'Confirm the order.');
  const b = track(await userTab(ext));

  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'The page is asking' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('Proceed with the order?');
  await expect(c.getByRole('button')).toHaveText(['Accept', 'Dismiss', 'Stop task']);
  await expect(statusOf(sb)).toHaveText(/Needs attention/);
  expect(await activeTabId(ext)).toBe(b.tabId); // the task tab is never brought forward (A15)
  // A15 (regression): the user, on B, sees the pending request on the action badge.
  expect(await badgeOn(ext, b.tabId)).toBe('!');
  // A DOM click, without bringing the sidebar tab forward: on headless Chrome 142, Page.bringToFront while A shows a
  // dialog leaves every tab of the window hidden (probed: B stops painting too, and later tests see stale visibility),
  // so Playwright's actionability wait never ends. Harness-only; 156 is fine.
  await c.getByRole('button', { name: 'Accept' }).evaluate((el) => (el as HTMLButtonElement).click());

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  await expect.poll(() => badgeOn(ext, b.tabId)).toBe('');
  stub!.rethrow();
  await expect(a.page.locator('#result')).toHaveText('confirm:true');
  await expect(activityLog(sb).getByText('The page showed an alert, which was accepted: "Hello from the fixture"')).toBeVisible();
  expect(await activations(ext)).not.toContain(a.tabId); // no dialog or answer brought A forward (A17)
});

// J7 — A47: a message during a running turn steers it; no second turn or agent.
test('J7 a message sent while a turn runs steers it and reaches the next model request (A47)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const STEER = 'Also check the footer, please.';
  stub!.script(
    callTool('wait_for', { text: 'This text never appears', timeoutMs: 4_000 }),
    () => callTool('finish', { status: 'success', summary: 'Checked.', evidence: 'Footer checked.' }),
    done(),
  );
  const TASK = 'Wait for the page and report.';
  await startTask(sb, TASK);
  await expect(activityLog(sb).getByText('Waiting for the page')).toBeVisible({ timeout: 20_000 });
  const box = sb.getByRole('textbox', { name: 'Steering message' });
  await expect(sb.getByRole('button', { name: 'Steer', exact: true })).toBeVisible();
  await box.fill(STEER);
  await sb.getByRole('button', { name: 'Steer', exact: true }).click();

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  await expect(activityLog(sb).locator('li', { hasText: STEER })).toContainText('You · steering');
  // One conversation: three requests, the task once in each, the steering text first seen in request 2.
  expect(stub!.requests).toHaveLength(3);
  expect(stub!.requests[0]!.raw).not.toContain(STEER);
  expect(stub!.requests[1]!.raw).toContain(STEER);
  for (const r of stub!.requests) expect(userTexts(r).filter((t) => t.includes(TASK))).toHaveLength(1);
  expect(stub!.requests[1]!.body.prompt.length).toBeGreaterThan(stub!.requests[0]!.body.prompt.length);
  const sessions = (await dbAll(ext, 'sessions')).filter((s) => s.ownerTabId === a.tabId);
  expect(sessions).toHaveLength(1);
  expect(sessions[0].usage.modelRequests).toBe(3);
});

/** Sends a steering message through A's sidebar while its turn runs (spec §3.6). */
async function steer(sb: Page, text: string): Promise<void> {
  await expect(sb.getByRole('textbox', { name: 'Steering message' })).toBeVisible();
  await sb.getByRole('textbox', { name: 'Steering message' }).fill(text);
  await sb.getByRole('button', { name: 'Steer', exact: true }).click();
  await expect(activityLog(sb).locator('li', { hasText: text })).toContainText('You · steering');
}

// J7b — A47, spec §3.6 (regression): a steer is delivered only when the next model request is built; one queued when
// the turn ends never reaches the model. It was once lost without a word when the user stopped the run.
test('J7b a steer the model never received is reported as not delivered on Stop (A47)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const STEER = 'Use the work address instead.';
  stub!.script(callTool('wait_for', { text: 'This text never appears', timeoutMs: 8_000 }));
  await startTask(sb, 'Wait for the page and report.');
  await expect(activityLog(sb).getByText('Waiting for the page')).toBeVisible({ timeout: 20_000 });
  await steer(sb, STEER);
  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  await expect(activityLog(sb).getByText('Your last message was not delivered: the run ended first.')).toBeVisible();
  stub!.rethrow();
  expect(stub!.requests).toHaveLength(1);
  expect(stub!.requests[0]!.raw).not.toContain(STEER);
});

// J7c — A47, spec §3.6: a steer sent while the model writes the response that ends the turn. The engine takes it into one
// more request of the same turn; the host must not also resend it as a follow-up. It reaches the model once.
test('J7c a steer sent during the final model response still reaches the model, once (A47)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const STEER = 'Also mention the page title.';
  const hold = gate();
  stub!.script(async () => {
    await hold.wait;
    return done('The page is ready.');
  });
  await startTask(sb, 'Tell me when the page is ready.');
  await stub!.waitForRequests(1);
  await steer(sb, STEER);
  hold.release();
  await expect.poll(() => stub!.requests.filter((r) => r.raw.includes(STEER)).length, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(statusOf(sb)).toHaveText(/Idle/, { timeout: 20_000 });
  stub!.rethrow();
  expect(stub!.requests[0]!.raw).not.toContain(STEER);
  // Never sent or shown as a second message.
  for (const r of stub!.requests.filter((x) => x.raw.includes(STEER))) expect(userTexts(r).filter((t) => t.includes(STEER))).toHaveLength(1);
  await expect(activityLog(sb).locator('li', { hasText: STEER })).toHaveCount(1);
});

/**
 * Pastes one file into the message box: alone, as a screenshot does; with its name as text, as a file copied in Finder
 * does; or with other text, as copied spreadsheet cells do.
 */
async function pasteFile(sb: Page, name: string, type: string, base64: string, text = ''): Promise<void> {
  await sb.locator('#msg').evaluate(
    (box, [name, type, base64, text]) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name, { type }));
      if (text) dt.setData('text/plain', text);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [name, type, base64, text] as const,
  );
}

// J7d — spec §7.7: a pasted screenshot is refused while steering (with the reason), then attaches after Stop and
// travels with Resume to the model as an image.
test('J7d a pasted screenshot is refused while steering, then goes to the model with Resume', async ({ ext }) => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  stub!.script(callTool('wait_for', { text: 'This text never appears', timeoutMs: 8_000 }));
  await startTask(sb, 'Wait for the page and report.');
  await expect(activityLog(sb).getByText('Waiting for the page')).toBeVisible({ timeout: 20_000 });

  await expect(sb.getByRole('button', { name: 'Files can be attached once the task stops or finishes.' })).toBeDisabled();
  await pasteFile(sb, 'image.png', 'image/png', PNG);
  await expect(sb.getByRole('status').filter({ hasText: 'Files can be attached once the task stops or finishes.' })).toBeVisible();
  await expect(sb.getByRole('list', { name: 'Attached files' })).toHaveCount(0);

  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  // The refusal spoke of the running task; it goes once files can be attached.
  await expect(sb.getByRole('status').filter({ hasText: 'Files can be attached once the task stops or finishes.' })).toHaveCount(0);
  // Copied spreadsheet cells: the picture of them is not attached, their text is what pastes.
  await pasteFile(sb, 'image.png', 'image/png', PNG, 'Name\tPrice\nSocks\t9');
  await expect(sb.getByRole('list', { name: 'Attached files' })).toHaveCount(0);
  // A file copied in Finder (its name as text) and a screenshot both attach.
  await pasteFile(sb, 'shot.png', 'image/png', PNG, 'shot.png');
  await expect(sb.getByRole('list', { name: 'Attached files' })).toContainText('shot.png');
  await pasteFile(sb, 'image.png', 'image/png', PNG);
  await expect(sb.getByRole('list', { name: 'Attached files' })).toContainText('image.png');

  stub!.script(done('Seen.'));
  const before = stub!.requests.length;
  await sb.getByRole('button', { name: 'Resume' }).click();
  await expect(statusOf(sb)).toHaveText(/Idle|Completed/, { timeout: 30_000 });
  stub!.rethrow();
  const resumed = stub!.requests[before]!;
  expect(userTexts(resumed)[0]).toMatch(/^Resume the task\./);
  expect(resumed.raw).toContain(PNG.slice(0, 40));
  // The message's files came back as cards, each image showing its own preview (spec §7.7).
  const cards = activityLog(sb).getByRole('list', { name: 'Files in this message' }).getByRole('listitem');
  await expect(cards).toHaveCount(2);
  const shot = cards.filter({ hasText: 'shot.png' }).locator('img');
  await expect(shot).toBeVisible();
  // Drawn by the sidebar, stored by the worker, and loaded here: the preview is a real picture, not a placeholder.
  await expect.poll(() => shot.evaluate((img) => (img as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(cards.filter({ hasText: 'image.png' }).locator('img')).toBeVisible();
  await expect(sb.getByRole('list', { name: 'Attached files' })).toHaveCount(0);
});

// J8 — A36, A41 (flag on) and A39 (flag off).
test('J8 WebMCP page tools are offered; a purchase tool needs approval without "allow for task" (A36 A41) @webmcp', async ({ ext }) => {
  test.skip(!ext.webmcp, 'needs the WebMCP testing flag (webmcp-flag project or WEBMCP=1)');
  const a = await tab(ext, 'webmcp.html');
  await expect(a.page.locator('#webmcp-status')).toHaveText('registered:4');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    callTool('page__search_products', { query: 'lamp' }),
    (req) => (seen.push(lastOutcome(req)), callTool('page__place_order', { sku: 'LAMP-1', quantity: 1 })),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Ordered the desk lamp.', evidence: 'ORDER-1' })),
    done(),
  );
  await startTask(sb, 'Buy one desk lamp.');
  // A36: the page's tools are offered to the model as first-class page__ tools from the first request.
  expect(offeredTools(await stub!.waitForRequests(1)), 'page__ tools offered to the model').toEqual(
    expect.arrayContaining(['page__search_products', 'page__place_order', 'webmcp_list', 'webmcp_call']),
  );

  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('place_order');
  await expect(c.getByLabel('Tool arguments')).toContainText('"sku": "LAMP-1"');
  await expect(c.getByRole('button')).toHaveText(['Allow once', 'Reject']); // never "allow for task" (A41)
  await expect(a.page.locator('#orders li')).toHaveCount(0); // nothing dispatched before approval
  await expect(sb.getByText('This page offers 4 tools')).toBeVisible();
  await c.getByRole('button', { name: 'Allow once' }).click();

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]).toMatchObject({ status: 'success' });
  expect(JSON.stringify(seen[0]?.data)).toContain('LAMP-1');
  expect(seen[1]).toMatchObject({ status: 'success' });
  await expect(a.page.locator('#orders li')).toHaveText(['place_order LAMP-1 x1']);
  await expect(a.page.locator('#search-results')).toHaveText('LAMP-1');
  const session = await sessionOf(ext, a.tabId);
  expect((await journal(ext, session.sessionId)).map((x) => [x.tool, x.status])).toEqual([
    ['page__search_products', 'verified'],
    ['page__place_order', 'verified'],
  ]);
});

test('J8 without the WebMCP flag: no page tools, no errors, DOM tools complete the task (A39)', async ({ ext }) => {
  test.skip(ext.webmcp, 'runs with the WebMCP flag off');
  const a = await tab(ext, 'webmcp.html');
  await expect(a.page.locator('#webmcp-status')).toHaveText('unavailable');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  let offered: string[] = [];
  stub!.script(
    (req) => {
      offered = offeredTools(req);
      return callTool('webmcp_list', {});
    },
    (req) => (seen.push(lastOutcome(req)), callTool('extract', {})),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Read the store status.', evidence: 'WebMCP: unavailable' })),
    done(),
  );
  await startTask(sb, 'What does the store page say about WebMCP?');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();

  expect(offered.filter((t) => t.startsWith('page__'))).toEqual([]);
  expect(offered).toEqual(expect.arrayContaining(['inspect_page', 'click', 'fill', 'extract', 'run_script']));
  expect(seen[0]).toMatchObject({ status: 'success', summary: 'WebMCP is not available on this page; use the DOM tools.' });
  expect(seen[1]).toMatchObject({ status: 'success' });
  expect(JSON.stringify(seen[1])).toContain('WebMCP: unavailable');
  await expect(sb.getByRole('alert')).toHaveCount(0);
  await expect(sb.getByText(/^Next:/)).toHaveCount(0);
  // Reported unavailable once, under Settings › Debug, since the sidebar redesign (sidepanel-ui.md).
  await showView(sb, 'settings');
  await openSection(sb, 'Debug');
  await expect(sb.getByText('unavailable in this browser, so the agent uses the page’s regular controls')).toBeVisible();
});

// J9 — A48, A25: the key never lands in storage, journal, or diagnostics, and Remember needs a passkey.
test('J9 a key never appears in storage, journal, or diagnostics; Remember needs a passkey (A48 A25)', async ({ ext }) => {
  const SECRET = 'vck_e2e_REMEMBERED_SECRET_7f3a9c2e1b5d0a44';
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  const keyField = sb.getByLabel('Gateway API key');
  await expect(keyField.or(sb.locator('#msg')).or(sb.getByRole('heading', { name: 'Unlock your Gateway key' })).first()).toBeVisible();
  if (!(await keyField.isVisible())) {
    // Start from no key: Forget (from Settings, or from the unlock form).
    if (await sb.locator('#msg').isVisible()) await showView(sb, 'settings');
    await sb.getByRole('button', { name: 'Forget key' }).first().click();
    await sb.getByRole('button', { name: 'Forget', exact: true }).click();
    await showView(sb, 'conversation'); // the key form is part of starting a task
  }
  await keyField.fill(SECRET);

  // Remembering is a passkey now, and this browser has no authenticator to create one. Stub the WebAuthn call so the
  // outcome is deterministic; what matters is that a failed enrollment says so and saves nothing (spec §13.1).
  await sb.evaluate(() => {
    Object.defineProperty(navigator.credentials, 'create', {
      value: () => Promise.reject(new DOMException('cancelled', 'NotAllowedError')),
    });
  });
  await sb.getByLabel('Remember on this device').check();
  await sb.getByRole('button', { name: 'Save key' }).click();
  await expect(sb.getByText(/passkey couldn’t unlock a key on this device, so the key wasn’t saved/)).toBeVisible({ timeout: 20_000 });
  const remembered = (await ext.sw.evaluate(() => chrome.storage.local.get(null))) as Record<string, unknown>;
  expect(remembered.gatewayKeyPasskey).toBeUndefined();
  expect(remembered.gatewayKeyEncrypted).toBeUndefined();
  await expect(keyField).toHaveValue(SECRET); // nothing was sent, so nothing is lost

  // Session-only instead: the key lives in storage.session for this browser session (A48).
  await sb.getByLabel('Remember on this device').uncheck();
  await sb.getByRole('button', { name: 'Save key' }).click();
  await expect(sb.locator('#msg')).toBeVisible({ timeout: 15_000 });
  expect(await keyField.count()).toBe(0); // the field is gone; the sidebar never shows the key again

  // Use the key for a short task, so the engine, journal, and activity all had their chance to leak it.
  const gotIt = sb.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible()) await gotIt.click();
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Key Holder' }),
    () => callTool('finish', { status: 'success', summary: 'Filled the name.', evidence: 'Name field filled.' }),
    done(),
  );
  await startTask(sb, 'Fill in my name.');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(stub!.requests.every((r) => r.bearer)).toBe(true); // the key authorized every request
  expect(stub!.requests.some((r) => r.raw.includes(SECRET))).toBe(false); // never in a prompt (spec §13)

  // chrome.storage.local: no key material at all, since this key was not remembered (A48).
  const local = (await ext.sw.evaluate(() => chrome.storage.local.get(null))) as Record<string, unknown>;
  expect(local.gatewayKeyPasskey).toBeUndefined();
  expect(local.gatewayKeyEncrypted).toBeUndefined();
  expect(JSON.stringify(local)).not.toContain(SECRET);

  // IndexedDB: no store holds the key (A25).
  const leaks = await ext.sw.evaluate(
    (needles) =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open('sidehands');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const names = Array.from(db.objectStoreNames);
          const tx = db.transaction(names, 'readonly');
          const found: string[] = [];
          const text = (v: unknown): string =>
            v instanceof Uint8Array || v instanceof ArrayBuffer
              ? new TextDecoder('latin1').decode(v)
              : Array.isArray(v)
                ? v.map(text).join('\n')
                : v && typeof v === 'object'
                  ? Object.values(v).map(text).join('\n') + JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? undefined : x))
                  : String(v);
          for (const name of names) {
            const r = tx.objectStore(name).getAll();
            r.onsuccess = () => {
              const all = text(r.result);
              for (const n of needles) if (all.includes(n)) found.push(`${name}: ${n.slice(0, 8)}…`);
            };
          }
          tx.oncomplete = () => {
            db.close();
            resolve(found);
          };
        };
      }),
    [SECRET],
  );
  expect(leaks).toEqual([]);

  // Diagnostics export (A25): redacted, no key, no field value.
  const diag = (await diagnosticsSince(sb, 0)).text;
  expect(diag).toContain('"diagnostics"');
  for (const n of [SECRET, 'Key Holder']) expect(diag).not.toContain(n);

  // Leave no key behind for the other journeys.
  await showView(sb, 'settings');
  await sb.getByRole('button', { name: 'Forget key' }).click();
  await sb.getByRole('button', { name: 'Forget', exact: true }).click();
  await showView(sb, 'conversation');
  await expect(keyField).toBeVisible();
  expect(await ext.sw.evaluate(() => chrome.storage.session.get('gatewayKey'))).toEqual({});
});

// J10 — A10, A03: the sidebar view reloads (real side panel) or closes and reopens; the run carries on, singular.
test('J10 reloading the real side panel and reopening the sidebar keep one session and one conversation (A10 A03)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const panel = await openSidePanel(ext, a); // the real tab-specific panel; A is now in front with it
  const panelStatus = () => panel.evaluate<string>(`document.querySelector('[aria-live="polite"]')?.textContent ?? ''`);
  try {
    let sb = track(await sidebarFor(ext, a.tabId)); // driving surface for the same tab's session
    await ensureReady(sb);
    const afterReload = gate();
    const afterReopen = gate();
    stub!.script(
      callTool('inspect_page', { mode: 'interactive' }),
      async (req) => {
        const r = ref(req, /textbox "Name"/);
        await afterReload.wait;
        return callTool('fill', { ref: r, value: 'After reload' });
      },
      async (req) => {
        const r = ref(req, /textbox "Email"/);
        await afterReopen.wait;
        return callTool('fill', { ref: r, value: 'reopen@example.com' });
      },
      () => callTool('finish', { status: 'success', summary: 'Filled name and email.', evidence: 'Both fields hold the values.' }),
      done(),
    );
    const TASK = 'Fill in my name and email.';
    await startTask(sb, TASK);
    await stub!.waitForRequests(2);
    const sessionId = (await sessionOf(ext, a.tabId)).sessionId;

    // A10: reload the real panel while A is in front, mid-run.
    await a.page.bringToFront();
    await expect.poll(panelStatus).toMatch(/Running/);
    await panel.evaluate(`window.__oldView = true; setTimeout(() => location.reload(), 0), true`);
    await expect.poll(() => panel.evaluate<boolean>(`window.__oldView === true`).catch(() => true), { timeout: 10_000 }).toBe(false);
    await expect.poll(panelStatus, { timeout: 10_000 }).toMatch(/Running/);
    afterReload.release();
    await expect(a.page.locator('#name')).toHaveValue('After reload');
    expect((await sessionOf(ext, a.tabId)).status).toBe('running'); // not paused as a sidebar close

    // A03: the user goes to B, the sidebar view closes, and comes back: same session, nothing re-sent.
    await sb.bringToFront();
    track(await userTab(ext));
    await stub!.waitForRequests(3);
    await sb.close();
    await sleep(1_500); // past the lifecycle skew window (DISCONNECT_SKEW_MS)
    sb = track(await sidebarFor(ext, a.tabId));
    await expect(statusOf(sb)).toHaveText(/Running/);
    await expect(sb.getByText(TASK).first()).toBeVisible(); // history shown
    afterReopen.release();
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
    stub!.rethrow();
    await expect(a.page.locator('#email')).toHaveValue('reopen@example.com');

    // Back on A, the same panel document shows the same session, completed (events were consumed throughout).
    await a.page.bringToFront();
    await expect.poll(panelStatus).toMatch(/Completed/);
    expect(await activeTabId(ext)).toBe(a.tabId);

    // One session, one conversation: five requests, each with the task exactly once.
    const sessions = (await dbAll(ext, 'sessions')).filter((x) => x.ownerTabId === a.tabId);
    expect(sessions.map((x) => x.sessionId)).toEqual([sessionId]);
    expect(stub!.requests).toHaveLength(5);
    for (const r of stub!.requests) expect(userTexts(r).filter((t) => t.includes(TASK))).toHaveLength(1);
    expect((await journal(ext, sessionId)).map((x) => [x.tool, x.status])).toEqual([
      ['fill', 'verified'],
      ['fill', 'verified'],
    ]);
  } finally {
    await panel.detach();
  }
});

// J11 — A18, A19: the worker dies mid-run after a submission; nothing auto-runs; Resume starts fresh with a recovery
// summary and does not resubmit.
test('J11 worker interruption after a submission: interrupted, nothing auto-runs, Resume gets a recovery summary (A18 A19)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const never = gate();
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Grace Hopper' }),
    (req) => callTool('click', { ref: ref(req, /button "Send"/) }),
    async () => {
      await never.wait; // the worker dies while this model request is pending
      return done();
    },
  );
  const TASK = 'Send the contact form with my name.';
  await startTask(sb, TASK);
  await stub!.waitForRequests(4);
  await expect(a.page.locator('#confirmation')).toHaveText(/Thanks Grace Hopper!/);
  const before = (await sessionOf(ext, a.tabId)).sessionId;
  expect((await journal(ext, before)).map((x) => [x.tool, x.status])).toEqual([
    ['fill', 'verified'],
    ['click', 'verified'],
  ]);

  await restartWorker(ext);

  // A19: interrupted, with a clear next step; nothing runs on its own.
  await expect(statusOf(sb)).toHaveText(/Interrupted/, { timeout: 20_000 });
  await expect(sb.getByText('The extension restarted while the task was running.')).toBeVisible();
  const seenBefore = stub!.requests.length;
  await sleep(2_000);
  expect(stub!.requests.length).toBe(seenBefore);
  expect((await sessionOf(ext, a.tabId)).status).toBe('interrupted');

  // A18: Resume starts a fresh conversation whose first request carries the recovery summary.
  let resumed: ModelRequest | undefined;
  stub!.script(
    (req) => {
      resumed = req;
      return callTool('finish', { status: 'success', summary: 'The form was already sent.', evidence: 'The page shows "Thanks Grace Hopper!"' });
    },
    done(),
  );
  await sb.getByRole('button', { name: 'Resume' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  never.release();

  const system = JSON.stringify(resumed!.body.prompt.filter((m) => m.role === 'system'));
  expect(system).toContain('<recovery_summary>');
  expect(system).toContain(`Original task: ${TASK}`);
  expect(system).toMatch(/click .*\[done, verified\]/);
  // Fresh conversation: one user message (the resume instruction with a new observation), no replayed history.
  const users = userTexts(resumed!);
  expect(users).toHaveLength(1);
  expect(users[0]).toMatch(/^Resume the task\./);
  expect(users[0]).toContain('Thanks Grace Hopper!');
  expect(resumed!.body.prompt.filter((m) => m.role === 'assistant' || m.role === 'tool')).toEqual([]);
  // Never resubmitted: still exactly one click in the journal.
  expect((await journal(ext, before)).filter((x) => x.tool === 'click')).toHaveLength(1);
  expect((await sessionOf(ext, a.tabId)).sessionId).toBe(before);
});

/** Every tab whose URL contains `part` is closed (harness cleanup of child tabs the page opened). */
async function closeTabsMatching(ext: ExtensionBrowser, part: string): Promise<void> {
  await ext.sw.evaluate(async (p) => {
    for (const t of await chrome.tabs.query({})) if (t.id !== undefined && t.url?.includes(p)) await chrome.tabs.remove(t.id);
  }, part);
}

// J12 — A01, A17 (regression): the user, on A, opens a new tab to go work elsewhere. Chrome gives that tab A as its
// openerTabId, which the controller used to take for a child tab of the task page and paused the run.
test('J12 a tab the user opens while A is in front does not pause the run (A01 A17)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const hold = gate();
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    async (req) => {
      const name = ref(req, /textbox "Name"/);
      await hold.wait;
      return callTool('fill', { ref: name, value: 'Still running' });
    },
    () => callTool('finish', { status: 'success', summary: 'Filled the name.', evidence: 'Name: Still running' }),
    done(),
  );
  await startTask(sb, 'Fill in my name.');
  await stub!.waitForRequests(2);

  await a.page.bringToFront(); // the user is on A…
  const b = track(await openTab(ext, fixtureUrl('user-tab.html', true))); // …and opens a new tab (Ctrl+T, then a URL)
  // The case this journey exists for: Chrome 156 records A as the new tab's opener (Chrome 142 records none).
  const opener = await ext.sw.evaluate(async (id) => (await chrome.tabs.get(id)).openerTabId, b.tabId);
  test.info().annotations.push({ type: 'J12', description: `new tab's openerTabId: ${opener === a.tabId ? 'A' : String(opener)}` });
  await sleep(1_000);
  expect((await sessionOf(ext, a.tabId)).status).toBe('running');
  await expect(card(sb)).toHaveCount(0);

  hold.release();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  await expect(a.page.locator('#name')).toHaveValue('Still running');
});

// J13 — A17, spec §9.4 (regression): the page opens a tab 600 ms after the agent's click, outside the click's own
// watch window. Chrome gives the child the active tab as its opener, not A, so only A's Page.windowOpen shows it.
test('J13 a delayed window.open from background A pauses with a popup card; nothing dispatches before the answer (A17)', async ({ ext }) => {
  const a = await tab(ext, 'popup.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('click', { ref: ref(req, /button "Open a tab in a moment"/) }),
    async (req) => {
      seen.push(lastOutcome(req));
      // The next action is proposed only once the popup card shows: it must wait for the user.
      await expect(card(sb).getByRole('heading', { name: 'The page opened a new tab or window' })).toBeVisible({ timeout: 10_000 });
      return callTool('click', { ref: ref(req, /link "Open in this tab"/) });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Opened the page here.', evidence: 'URL has from=same' })),
    done(),
  );
  await startTask(sb, 'Open the page in this tab.');
  track(await userTab(ext));

  try {
    await expect(card(sb)).toContainText('from=later', { timeout: 20_000 });
    await expect(statusOf(sb)).toHaveText(/Needs attention/);
    await stub!.waitForRequests(3);
    await sleep(1_500); // room for the proposed click to (wrongly) dispatch
    expect(a.page.url()).toContain('popup.html');
    expect(seen[0]?.status).toBe('success'); // the click itself was over before the page opened the tab

    await goTo(sb);
    await card(sb).getByRole('button', { name: 'I’ve completed this step' }).click();
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
    stub!.rethrow();
    expect(seen[1]?.status).toBe('success');
    await expect(a.page).toHaveURL(/from=same/);
  } finally {
    await closeTabsMatching(ext, 'from=later');
  }
});

/**
 * Stop the extension's service worker (CDP closes the worker target; Chrome restarts it on the next event). The
 * sidebar reconnects, which wakes a fresh worker; the harness and the stub are rebound to it.
 */
async function restartWorker(ext: ExtensionBrowser): Promise<void> {
  const cdp = await ext.browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const target = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${ext.extensionId}/`));
    test.skip(!target, 'the extension service worker target is not visible to CDP here');
    await cdp.send('Target.closeTarget', { targetId: target!.targetId });
  } finally {
    await cdp.detach().catch(() => {});
  }
  const fresh = await freshWorker(ext);
  test.skip(!fresh, 'could not reach the restarted service worker');
  ext.sw = fresh!;
  await stub!.rebind(fresh!);
  await watchActivations(ext);
}

// J11b — A18, spec §11.2 steps 4–6 (regression): the worker dies after an action script whose outcome is unknown. On
// Resume the host itself asks the user to reconcile it before the model is called; it never relies on the model alone.
test('J11b worker interruption after an uncertain action: Resume asks the user to reconcile before any model request (A18)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const never = gate();
  stub!.script(
    callTool('run_script', {
      mode: 'action',
      purpose: 'Type the name once the form is ready',
      // Still running at the 2 s host deadline: the outcome is uncertain (spec §9.5.4).
      code: "() => new Promise((r) => setTimeout(() => { document.querySelector('#name').value = 'Slow Name'; r('done'); }, 3000))",
      effects: ['form_values'],
    }),
    async () => {
      await never.wait; // the worker dies while this model request is pending
      return done();
    },
  );
  const TASK = 'Type my name into the form.';
  await startTask(sb, TASK);
  await expect(card(sb).getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await card(sb).getByRole('button', { name: 'Allow once' }).click();
  await stub!.waitForRequests(2);
  const sessionId = (await sessionOf(ext, a.tabId)).sessionId;
  expect((await journal(ext, sessionId)).map((x) => [x.tool, x.status, x.retry])).toEqual([['run_script', 'uncertain', 'reconcile']]);

  await restartWorker(ext);
  await expect(statusOf(sb)).toHaveText(/Interrupted/, { timeout: 20_000 });
  const seen = stub!.requests.length;
  stub!.script(
    (req) => callTool('finish', { status: 'success', summary: 'The name is in the form.', evidence: snapshotText(req).includes('Slow Name') ? 'Name: Slow Name' : 'checked' }),
    done(),
  );
  await sb.getByRole('button', { name: 'Resume' }).click();

  // The host's recovery card, before any model request.
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Recovery needed' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('run_script');
  await expect(c).toContainText('uncertain outcome');
  await expect(statusOf(sb)).toHaveText(/Needs attention/);
  await sleep(1_500);
  expect(stub!.requests.length).toBe(seen);

  await c.getByRole('button', { name: 'I’ve completed this step' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  never.release();
  expect(stub!.requests.length).toBe(seen + 2);
  expect(JSON.stringify(stub!.requests[seen]!.body.prompt.filter((m) => m.role === 'system'))).toContain('DO NOT REPEAT');
  // Never repeated: still exactly one script run in the journal.
  expect((await journal(ext, sessionId)).filter((x) => x.tool === 'run_script')).toHaveLength(1);
});

/** Text of the real side panel's document (its live status line and log). */
const panelText = (panel: SidePanel) => panel.evaluate<string>(`document.body.innerText`).catch(() => '');

/** A's sidebar page in a window of its own, so A stays the active tab of its window with its real panel showing. */
async function sidebarInOwnWindow(ext: ExtensionBrowser, tabId: number): Promise<Page> {
  const opened = ext.context.waitForEvent('page');
  await ext.sw.evaluate((url) => chrome.windows.create({ url, focused: false }), `chrome-extension://${ext.extensionId}/sidepanel.html?tabId=${tabId}`);
  const sb = await opened;
  await expect(sb.getByText('Connecting to the extension…')).toHaveCount(0, { timeout: 10_000 });
  return sb;
}

// J14e — A04 on Edge: Edge reports no sidebar close (no sidePanel.onClosed), so a close of A's showing panel cannot be
// told from other view losses and takes the decided fallback (spec §4.1): the run pauses with "sidebar closed", the late
// tool call waits, and the reopened sidebar offers Resume and Stop. docs/implementation/edge-support.md.
test('J14e on Edge, closing the real side panel pauses the run; the late tool call waits and Stop dispatches nothing (A04)', async ({ ext }) => {
  test.skip(!ext.edge, 'Chrome reports the close, which stops the run: J14');
  const a = await tab(ext, 'form.html');
  const panel = await openSidePanel(ext, a);
  try {
    const sb = track(await sidebarInOwnWindow(ext, a.tabId)); // drives the same session
    await ensureReady(sb);
    const hold = gate();
    stub!.script(callTool('inspect_page', { mode: 'interactive' }), async (req) => {
      const name = ref(req, /textbox "Name"/);
      await hold.wait;
      return callTool('fill', { ref: name, value: 'Late value' });
    });
    await startTask(sb, 'Fill in my name.');
    await stub!.waitForRequests(2);
    await expect.poll(() => panelText(panel)).toMatch(/Running/);

    await ext.sw.evaluate((tabId) => chrome.sidePanel.close({ tabId }), a.tabId);
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 10_000 }).toBe('needs_attention');
    expect((await sessionOf(ext, a.tabId)).pendingAttention?.category).toBe('sidebar_closed');
    hold.release();
    await sleep(1_500); // room for the late fill to (wrongly) dispatch
    expect(await a.page.locator('#name').inputValue()).toBe('');

    const again = await openSidePanel(ext, a);
    try {
      await expect.poll(() => panelText(again)).toContain('The sidebar was closed, so the task paused.');
      expect(await panelText(again)).toMatch(/\bResume\b/);
    } finally {
      await again.detach();
    }
    await card(sb).getByRole('button', { name: 'Stop task' }).click();
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 20_000 }).toBe('stopped');
    await sleep(500);
    expect(await a.page.locator('#name').inputValue()).toBe('');
    const session = await sessionOf(ext, a.tabId);
    expect((await journal(ext, session.sessionId)).filter((x) => x.status !== 'cancelled')).toEqual([]);
  } finally {
    await panel.detach();
  }
});

// J14 — A04, A09: the real side panel is closed while A is in front and a model request is pending. The run stops, the
// late tool call dispatches nothing, and reopening the panel shows the stopped task with its history and Resume.
// (chrome.sidePanel.close() stands in for the native close button, which CDP cannot press: Phase 0 P4.)
test('J14 closing the real side panel during a model request stops the run; late output dispatches nothing (A04 A09)', async ({ ext }) => {
  test.skip(ext.edge, 'Edge sends no sidePanel.onClosed, and keeps a panel hidden after a tab switch and return (Edge issue #142); its close pauses instead (spec §4.1 fallback): docs/implementation/edge-support.md');
  const a = await tab(ext, 'form.html');
  let panel = await openSidePanel(ext, a);
  try {
    const sb = track(await sidebarFor(ext, a.tabId)); // driving surface for the same session
    await ensureReady(sb);
    await stub!.ignoreAbort(); // the late reply still arrives after the engine aborts the request
    const hold = gate();
    stub!.script(callTool('inspect_page', { mode: 'interactive' }), async (req) => {
      const name = ref(req, /textbox "Name"/);
      await hold.wait;
      return callTool('fill', { ref: name, value: 'Late value' });
    });
    const TASK = 'Fill in my name.';
    await startTask(sb, TASK);
    await stub!.waitForRequests(2);

    await a.page.bringToFront(); // the user is on A with its panel showing
    await expect.poll(() => panelText(panel)).toMatch(/Running/);
    await ext.sw.evaluate((tabId) => chrome.sidePanel.close({ tabId }), a.tabId);
    // Stopping at once; stopped once the cancelled request settles (here: when its late reply arrives).
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 10_000 }).toMatch(/^stopp(ing|ed)$/);
    hold.release();
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 20_000 }).toBe('stopped');
    await sleep(1_500); // room for the late fill to (wrongly) dispatch
    expect(await a.page.locator('#name').inputValue()).toBe('');
    const session = await sessionOf(ext, a.tabId);
    expect((await journal(ext, session.sessionId)).filter((x) => x.status !== 'cancelled')).toEqual([]);
    expect(stub!.requests).toHaveLength(2);

    // A09: reopened, the panel shows the history and the stopped task, which waits for an explicit Resume.
    await panel.detach();
    panel = await openSidePanel(ext, a);
    await expect.poll(() => panelText(panel), { timeout: 10_000 }).toMatch(/Stopped: you closed the sidebar\./);
    const text = await panelText(panel);
    expect(text).toContain(TASK);
    expect(text).toMatch(/\bResume\b/);
    expect((await sessionOf(ext, a.tabId)).status).toBe('stopped');
  } finally {
    await panel.detach();
  }
});

// J14b — A05: the panel is closed while a tool runs on A. No further operation is dispatched and the in-flight one is
// recorded accurately (settled, not left prepared).
test('J14b closing the real side panel during a tool call stops the run and settles the call (A05)', async ({ ext }) => {
  test.skip(ext.edge, 'Edge sends no sidePanel.onClosed, and keeps a panel hidden after a tab switch and return (Edge issue #142); its close pauses instead (spec §4.1 fallback): docs/implementation/edge-support.md');
  const a = await tab(ext, 'form.html');
  const panel = await openSidePanel(ext, a);
  try {
    const sb = track(await sidebarFor(ext, a.tabId));
    await ensureReady(sb);
    stub!.script(
      () => callTool('wait_for', { text: 'This text never appears', timeoutMs: 25_000 }),
      (req) => callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Too late' }),
    );
    await startTask(sb, 'Wait for the order, then fill in my name.');
    await expect(activityLog(sb).getByText('Waiting for the page')).toBeVisible({ timeout: 20_000 });

    await a.page.bringToFront();
    await ext.sw.evaluate((tabId) => chrome.sidePanel.close({ tabId }), a.tabId);
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 10_000 }).toBe('stopped');
    await sleep(1_500);
    const session = await sessionOf(ext, a.tabId);
    expect((await journal(ext, session.sessionId)).map((x) => [x.tool, x.status])).toEqual([['wait_for', 'cancelled']]);
    expect(stub!.requests).toHaveLength(1);
    expect(await a.page.locator('#name').inputValue()).toBe('');
  } finally {
    await panel.detach();
  }
});

// J14c — A32: the real side panel is closed during a scraping job. No new batch runs; the late batch call dispatches
// nothing, and the dataset holds only what was collected, marked partial.
test('J14c closing the real side panel during a scraping job: the late batch never runs (A32)', async ({ ext }) => {
  test.skip(ext.edge, 'Edge sends no sidePanel.onClosed, and keeps a panel hidden after a tab switch and return (Edge issue #142); its close pauses instead (spec §4.1 fallback): docs/implementation/edge-support.md');
  const a = await tab(ext, 'table.html');
  const panel = await openSidePanel(ext, a);
  try {
    const sb = track(await sidebarFor(ext, a.tabId));
    await ensureReady(sb);
    await stub!.ignoreAbort();
    const code = "() => Array.from(document.querySelectorAll('tr.product'), (tr) => ({ sku: tr.dataset.sku }))";
    const batch = () => callTool('run_script', { mode: 'extract', purpose: 'Collect SKUs', code, dataset: { label: 'skus', dedupeKey: 'sku' } });
    const hold = gate();
    stub!.script(batch(), async () => {
      await hold.wait;
      return batch();
    });
    await startTask(sb, 'Collect all SKUs.');
    await stub!.waitForRequests(2);
    await expect(sb.locator('li.dataset', { hasText: 'skus' })).toContainText('50 rows');

    await a.page.bringToFront();
    await ext.sw.evaluate((tabId) => chrome.sidePanel.close({ tabId }), a.tabId);
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 10_000 }).toMatch(/^stopp(ing|ed)$/);
    hold.release();
    await expect.poll(async () => (await sessionOf(ext, a.tabId)).status, { timeout: 20_000 }).toBe('stopped');
    await sleep(1_500);
    const session = await sessionOf(ext, a.tabId);
    const sets = (await dbAll(ext, 'datasets')).filter((d) => d.sessionId === session.sessionId);
    expect(sets.map((d) => [d.label, d.rows.length, d.sources.length, d.incomplete])).toEqual([['skus', 50, 1, true]]);
    expect((await journal(ext, session.sessionId)).map((x) => [x.tool, x.status])).toEqual([['run_script', 'verified']]);
    expect(stub!.requests).toHaveLength(2);
    await goTo(sb);
    await expect(sb.locator('li.dataset', { hasText: 'skus' })).toContainText('partial');
  } finally {
    await panel.detach();
  }
});

// J15 — A08, spec §12.3: with the real panel open on A and a run in progress, the user switches A→B→A repeatedly and
// moves to another window. Hiding is never a close: the run keeps running, and A's panel stays the same document,
// through the agent's own navigation of A too.
test('J15 repeated tab and window switches never pause or stop the run; the panel survives navigation (A08)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const panel = await openSidePanel(ext, a);
  let otherWindow: number | undefined;
  try {
    const sb = track(await sidebarFor(ext, a.tabId));
    await ensureReady(sb);
    const hold = gate();
    stub!.script(
      callTool('inspect_page', { mode: 'interactive' }),
      async () => {
        await hold.wait;
        return callTool('navigate', { url: fixtureUrl('form.html?step=2') });
      },
      () => callTool('finish', { status: 'success', summary: 'Opened step 2.', evidence: 'URL has step=2' }),
      done(),
    );
    await startTask(sb, 'Open step 2 of the form.');
    await stub!.waitForRequests(2);
    await sb.bringToFront();
    const b = track(await userTab(ext));
    await a.page.bringToFront();
    await panel.evaluate(`window.__panelDoc = 'first', true`);

    for (let i = 0; i < 4; i++) {
      await b.page.bringToFront();
      await sleep(150);
      await a.page.bringToFront();
      await sleep(150);
    }
    otherWindow = await ext.sw.evaluate(async (url) => (await chrome.windows.create({ url, focused: true }))?.id, fixtureUrl('capture.html'));
    await sleep(500);
    await a.page.bringToFront();
    await sleep(1_500); // past the lifecycle skew window (DISCONNECT_SKEW_MS)
    const mid = await sessionOf(ext, a.tabId);
    expect(mid.status).toBe('running');
    expect(mid.pendingAttention).toBeNull();

    hold.release();
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
    stub!.rethrow();
    expect(a.page.url()).toContain('step=2');
    // The same panel document, still open on A after the agent navigated it (spec §12.3).
    expect(await panel.evaluate<string>(`window.__panelDoc`)).toBe('first');
    await expect.poll(() => panelText(panel)).toMatch(/Completed/);
  } finally {
    if (otherWindow !== undefined) await ext.sw.evaluate((id) => chrome.windows.remove(id), otherWindow).catch(() => {});
    await a.page.bringToFront(); // the user returns to the first window (harness-only)
    await panel.detach();
  }
});

// J16 — spec §3.2, A02 (regression): a script-driven file chooser on background A is intercepted, so it never takes
// the foreground; the run pauses because uploads need the user.
test('J16 a file chooser the page opens on background A pauses for the user and never takes the foreground (A02)', async ({ ext }) => {
  const a = await tab(ext, 'upload.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('click', { ref: ref(req, /button "Attach a file"/) }),
    () => callTool('inspect_page', { mode: 'interactive' }), // a read: it waits for the user's answer
    () => callTool('finish', { status: 'partial', summary: 'The upload needs you.', evidence: 'The page asked for a file.' }),
    done(),
  );
  await startTask(sb, 'Attach my CV.');
  const b = track(await userTab(ext));
  const before = await userState(b);
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Your action is needed on the page' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('file to upload');
  await expect(a.page.locator('#result')).toHaveText('chooser:requested');
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
  expect(await userState(b)).toEqual(before);
  await goTo(sb);
  await c.getByRole('button', { name: 'I’ve completed this step' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
});

// J17 — A21, spec §14: a Gateway refusal ends the run with the mapped message and a next step, not raw provider text; a
// transient outage is retried and the run recovers. (A 429/5xx that lasts is cut off after the engine's 60 s retry
// J16b — status.md F2: a chooser opened inside a cross-origin (out-of-process) iframe belongs to that frame's own
// session. It is intercepted there too, so it pauses for the user and never takes the foreground (A02).
test('J16b a file chooser opened in a cross-origin iframe on background A pauses for the user (A02)', async ({ ext }) => {
  const a = await tab(ext, 'frames.html?child=upload.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  // The cross-origin frame's button: the first "Attach a file" after its iframe line.
  const crossButton = (req: ModelRequest) => {
    const text = snapshotText(req);
    return refIn(text.slice(text.indexOf('iframe "Cross-origin frame"')), /button "Attach a file"/);
  };
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('click', { ref: crossButton(req) }),
    () => callTool('inspect_page', { mode: 'interactive' }), // a read: it waits for the user's answer
    () => callTool('finish', { status: 'partial', summary: 'The upload needs you.', evidence: 'The frame asked for a file.' }),
    done(),
  );
  await startTask(sb, 'Attach my CV in the embedded form.');
  const b = track(await userTab(ext));
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Your action is needed on the page' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('file to upload');
  await expect(a.page.frameLocator('#cross').locator('#result')).toHaveText('chooser:requested');
  await expect(a.page.frameLocator('#same').locator('#result')).toHaveText('');
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
  await goTo(sb);
  await c.getByRole('button', { name: 'I’ve completed this step' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
});

// window: tests/unit/ai-sdk-engine.test.ts; a body that stalls mid-stream: tests/unit/gateway-fetch.test.ts.)
test('J17 a rejected key fails with a clear message and next step; a transient outage is retried (A21)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  stub!.script(401);
  await startTask(sb, 'Fill in my name.');
  await expect(statusOf(sb)).toHaveText(/Failed/, { timeout: 20_000 });
  await expect(sb.getByText('The AI Gateway rejected your key.').first()).toBeVisible();
  await expect(sb.getByText('Next: Check or re-enter your Gateway key, then Resume.')).toBeVisible();
  await expect(sb.getByText(/stubbed gateway error/)).toHaveCount(0);

  const seen = stub!.requests.length;
  stub!.script(
    503, // the Gateway is briefly unavailable: retried, not a failure
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Recovered' }),
    () => callTool('finish', { status: 'success', summary: 'Filled the name.', evidence: 'Name: Recovered' }),
    done(),
  );
  await sb.getByRole('button', { name: 'Resume' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  expect(stub!.requests.length).toBe(seen + 5);
  await expect(a.page.locator('#name')).toHaveValue('Recovered');
});

// J18 — A50: the shipped hover and navigate_history tools, with their guards and verification, on background A.
test('J18 hover, back, forward and reload act on background A only (A50)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const step2 = fixtureUrl('form.html?step=2');
  const seen: ReturnType<typeof lastOutcome>[] = [];
  const urls: string[] = [];
  const note = (req: ModelRequest) => (seen.push(lastOutcome(req)), urls.push(a.page.url()));
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('hover', { ref: ref(req, /button "Hover me"/) }),
    async (req) => {
      note(req);
      await expect(a.page.locator('#hover-state')).toHaveText('hovered');
      return callTool('navigate', { url: step2 });
    },
    (req) => (note(req), callTool('navigate_history', { action: 'back' })),
    (req) => (note(req), callTool('navigate_history', { action: 'forward' })),
    (req) => (note(req), callTool('navigate_history', { action: 'reload' })),
    (req) => (note(req), callTool('finish', { status: 'success', summary: 'Walked the history.', evidence: 'On step 2.' })),
    done(),
  );
  await startTask(sb, 'Hover the button, then open step 2 and walk the history.');
  const b = track(await userTab(ext));
  const before = await userState(b);
  await b.page.keyboard.type(USER_TEXT, { delay: 10 });
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });
  stub!.rethrow();

  expect(seen.map((o) => o?.status)).toEqual(['success', 'success', 'success', 'success', 'success']);
  expect(urls.map((u) => new URL(u).search)).toEqual(['', '?step=2', '', '?step=2', '?step=2']);
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
  expect(await userState(b)).toEqual({ ...before, value: USER_TEXT });
  const session = await sessionOf(ext, a.tabId);
  expect((await journal(ext, session.sessionId)).map((x) => [x.tool, x.status])).toEqual([
    ['hover', 'verified'],
    ['navigate', 'verified'],
    ['navigate_history', 'verified'],
    ['navigate_history', 'verified'],
    ['navigate_history', 'verified'],
  ]);
});

// J18b — status.md F3: a region with no native scroll range (it scrolls in its own wheel handler) gets one mouse wheel
// on background A, and B stays the active tab.
test('J18b a wheel-only grid on background A scrolls through a mouse wheel; B stays in front (A50)', async ({ ext }) => {
  const a = await tab(ext, 'wheel.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    callTool('inspect_page', {}),
    async (req) => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('scroll', { ref: ref(req, /grid "Rows"/), direction: 'down', amount: 300 });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Scrolled the grid.', evidence: 'Offset 300.' })),
    done(),
  );
  await startTask(sb, 'Scroll the grid down.');
  const b = track(await userTab(ext));
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]).toMatchObject({ status: 'success', data: { wheel: true, scrollable: false } });
  expect(await activeTabId(ext)).toBe(b.tabId);
  await expect(a.page.locator('#offset')).toHaveText('300');
});

// J19 — A13: capture_page on background A reaches the model as an image of A (solid red), never of B (solid blue).
test('J19 capture_page on background A sends A’s pixels to the model, never B’s (A13)', async ({ ext }) => {
  const a = await tab(ext, 'capture.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const bInFront = gate();
  let shot: ModelRequest | undefined;
  stub!.script(
    async () => {
      await bInFront.wait;
      return callTool('capture_page', {});
    },
    (req) => {
      shot = req;
      return callTool('finish', { status: 'success', summary: 'The page is red.', evidence: 'Screenshot of the task tab.' });
    },
    done(),
  );
  await startTask(sb, 'What colour is the task page?');
  const b = track(await userTab(ext));
  bInFront.release();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(await activeTabId(ext)).toBe(b.tabId);
  const jpeg = /"(\/9j\/[A-Za-z0-9+/=]+)"/.exec(shot!.raw)?.[1];
  expect(jpeg, 'an image part in the model request').toBeDefined();
  const [r, g, bl] = await sb.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/jpeg;base64,${data}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    return Array.from(ctx.getImageData(img.width >> 1, img.height >> 1, 1, 1).data);
  }, jpeg!);
  expect(r).toBeGreaterThan(200); // A's red…
  expect(g).toBeLessThan(60);
  expect(bl).toBeLessThan(60); // …not B's blue
  // The same capture is the conversation's card (spec §7.7), drawn in the worker as a card-sized copy: it renders, so
  // the stored preview is a usable image and the extension's CSP allows it.
  const card = activityLog(sb).locator('figure.shot img');
  await expect(card).toHaveCount(1);
  await expect.poll(() => card.evaluate((img) => (img as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBeGreaterThan(0);
});

// J20 — A14, A17, spec §3.2: leaving a page with a leave-page guard would make Chrome bring A to the front (Phase 0 P8),
// so the agent's navigation pauses for the user instead, and A is never activated.
test('J20 navigating away from a guarded page pauses for the user instead of bringing A forward (A14 A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html');
  await a.page.locator('#guard').check(); // the page now warns before it is left
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  // A's guard only matters while A is a background tab (Phase 0 P8): the harness switches to B before the model asks
  // to leave, and holds its reply until then.
  stub!.script(
    async () => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('navigate', { url: fixtureUrl('form.html') });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'partial', summary: 'Leaving the page needs you.', evidence: 'The page guards against leaving.' })),
    done(),
  );
  await startTask(sb, 'Go to the contact form.');
  const b = track(await userTab(ext));
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Your action is needed on the page' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('asks before it is left');
  await sleep(500);
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
  expect(a.page.url()).toContain('dialogs.html');
  await goTo(sb);
  await c.getByRole('button', { name: 'I’ve completed this step' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]).toMatchObject({ status: 'needs_attention', data: { reason: 'beforeunload' } });
  const session = await sessionOf(ext, a.tabId);
  expect((await journal(ext, session.sessionId)).map((x) => [x.tool, x.status])).toEqual([['navigate', 'cancelled']]);
});

// J20b — status.md V2 (probed on Chromium 158): Chrome shows a leave-page prompt only on a page with sticky user
// activation. A guarded page nobody interacted with is left by navigate without a pause and without bringing A forward.
test('J20b a guarded page that was never interacted with is left without a pause or a focus change (A14 A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html?guard'); // armed on load, no gesture; nothing in this test touches A's page
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    async () => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('navigate', { url: fixtureUrl('form.html') });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'On the contact form.', evidence: 'form.html' })),
    done(),
  );
  await startTask(sb, 'Go to the contact form.');
  const b = track(await userTab(ext));
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]).toMatchObject({ status: 'success' });
  expect(a.page.url()).toContain('form.html');
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
});

// J20c — status.md A1: the guards of a page only the agent touched are removed, so the agent leaves it in the
// background without a pause or a focus change. Its own clicks arm both kinds of guard (an onbeforeunload handler and a
// capturing listener) and give the page the activation that makes Chrome show the prompt.
test('J20c a guarded page only the agent touched is left without a pause or a focus change (A14 A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html'); // nobody touches it before the task
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  let snap = '';
  stub!.script(
    async () => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('inspect_page', { mode: 'interactive' });
    },
    (req) => ((snap = snapshotText(req)), callTool('click', { ref: refIn(snap, /checkbox "Warn before leaving \(beforeunload\)"/) })),
    (req) => (seen.push(lastOutcome(req)), callTool('click', { ref: refIn(snap, /checkbox "Warn before leaving \(listener\)"/) })),
    async (req) => {
      seen.push(lastOutcome(req));
      expect(await a.page.evaluate(() => [typeof window.onbeforeunload, (window as unknown as { listenerArmed?: boolean }).listenerArmed])).toEqual(['function', true]);
      return callTool('navigate', { url: fixtureUrl('form.html') });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'On the contact form.', evidence: 'form.html' })),
    done(),
  );
  await startTask(sb, 'Turn on both leave warnings, then go to the contact form.');
  const b = track(await userTab(ext));
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  expect(seen.map((o) => o?.status)).toEqual(['success', 'success', 'success']);
  expect(a.page.url()).toContain('form.html');
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
});

// J30 — spec §3.7: the agent opens its own helper tab in the background, reads it, goes back to A and closes it. The user's
// tab B stays in front and can't be reached, and the helper never joins A's group, a group of the user's.
test('J30 a helper tab is opened, read and closed in the background; a tab of the user is refused (spec §3.7)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const usersGroup = await ext.sw.evaluate((id) => chrome.tabs.group({ tabIds: [id] }), a.tabId);
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  let b: Tab | undefined;
  let helper = -1;
  let helperGroup: { id: number; collapsed: boolean } | undefined;
  const seen: ReturnType<typeof lastOutcome>[] = [];
  const snaps: string[] = [];
  stub!.script(
    async () => {
      await expect.poll(() => b?.tabId, { timeout: 20_000 }).toBeDefined(); // userTab() is done, not only its tab in front
      return callTool('open_tab', { url: fixtureUrl('table.html') });
    },
    async (req) => {
      const out = lastOutcome(req);
      seen.push(out);
      helper = (out?.data as { tab: number }).tab;
      helperGroup = await ext.sw.evaluate(async (id) => {
        const t = await chrome.tabs.get(id);
        return t.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE ? undefined : chrome.tabGroups.get(t.groupId);
      }, helper);
      return callTool('inspect_page', {});
    },
    (req) => (snaps.push(snapshotText(req)), callTool('switch_tab', { tab: b!.tabId })),
    (req) => (seen.push(lastOutcome(req)), callTool('switch_tab', { tab: a.tabId })),
    (req) => (seen.push(lastOutcome(req)), callTool('inspect_page', {})),
    async (req) => {
      snaps.push(snapshotText(req));
      await expect(sb.getByText('1 tab the agent opened')).toBeVisible();
      return callTool('close_tab', { tab: helper });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Checked the products.', evidence: 'Products table' })),
    done(),
  );
  await startTask(sb, 'Look up the products in another tab, then come back here.');
  b = track(await userTab(ext));
  const before = await userState(b);
  await b.page.keyboard.type(USER_TEXT, { delay: 10 });
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });
  stub!.rethrow();

  expect(seen.map((o) => o?.status)).toEqual(['success', 'rejected', 'success', 'success']);
  expect(snaps[0]).toContain('Products');
  expect(snaps[1]).toContain('Contact form');
  expect(helperGroup).toMatchObject({ collapsed: true });
  expect(helperGroup?.id).not.toBe(usersGroup);
  expect(await ext.sw.evaluate((id) => chrome.tabs.get(id).then(() => true, () => false), helper)).toBe(false);
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
  expect(await activations(ext)).not.toContain(helper);
  expect(await userState(b)).toEqual({ ...before, value: USER_TEXT });
});

// J30b — regression: closing a helper tab whose page has a leave-page prompt made Chrome bring that tab to the front to
// ask, and close_tab never returned. The agent's own helper tab closes in the background without a prompt.
test('J30b a helper tab with a leave-page prompt closes in the background without coming to the front (spec §3.7)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  let helper = -1;
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    async () => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('open_tab', { url: fixtureUrl('dialogs.html') });
    },
    (req) => ((helper = (lastOutcome(req)?.data as { tab: number }).tab), callTool('inspect_page', { mode: 'interactive' })),
    (req) => callTool('click', { ref: ref(req, /checkbox "Warn before leaving \(beforeunload\)"/) }),
    (req) => (seen.push(lastOutcome(req)), callTool('close_tab', { tab: helper })),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Closed it.', evidence: 'close_tab' })),
    done(),
  );
  await startTask(sb, 'Turn on the leave warning in another tab, then close that tab.');
  const b = track(await userTab(ext));
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();

  expect(seen.map((o) => o?.status)).toEqual(['success', 'success']);
  expect(await ext.sw.evaluate((id) => chrome.tabs.get(id).then(() => true, () => false), helper)).toBe(false);
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).toEqual([]);
});

// J20d — status.md A1: a page the user touched keeps its guard, and the card lets them allow the agent to leave it.
// The agent then leaves it in the background: A is never brought forward.
test('J20d Allow once on the leave-page card lets the agent leave a page the user touched, in the background (A14 A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html');
  await a.page.locator('#guard').check(); // the user's own input on the page
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    async () => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('navigate', { url: fixtureUrl('form.html') });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'On the contact form.', evidence: 'form.html' })),
    done(),
  );
  await startTask(sb, 'Go to the contact form.');
  const b = track(await userTab(ext));
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Your action is needed on the page' })).toBeVisible({ timeout: 20_000 });
  await sleep(500);
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(a.page.url()).toContain('dialogs.html');
  await goTo(sb);
  await c.getByRole('button', { name: 'Allow once' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]).toMatchObject({ status: 'success' });
  expect(a.page.url()).toContain('form.html');
  expect(await activations(ext)).not.toContain(a.tabId);
});

// J20e — status.md A1 (review finding): a step that only looks like it leaves (an in-app link) stays on the page, so
// the guards removed for it are put back; leaving later still works without a pause.
test('J20e guards removed for a step that stayed on the page are put back (A14 A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  let snap = '';
  let guards: boolean[] = [];
  stub!.script(
    async () => {
      await expect.poll(() => activeTabId(ext), { timeout: 20_000 }).not.toBe(a.tabId);
      return callTool('inspect_page', { mode: 'interactive' });
    },
    (req) => ((snap = snapshotText(req)), callTool('click', { ref: refIn(snap, /checkbox "Warn before leaving \(beforeunload\)"/) })),
    (req) => (seen.push(lastOutcome(req)), callTool('click', { ref: refIn(snap, /checkbox "Warn before leaving \(listener\)"/) })),
    (req) => (seen.push(lastOutcome(req)), callTool('click', { ref: refIn(snap, /link "In-app link"/) })),
    async (req) => {
      seen.push(lastOutcome(req));
      // The page's beforeunload listeners as Chrome lists them (useCapture of each), read outside the extension.
      const cdp = await a.page.context().newCDPSession(a.page);
      const win = await cdp.send('Runtime.evaluate', { expression: 'window' });
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: win.result.objectId! });
      guards = listeners.filter((l) => l.type === 'beforeunload').map((l) => l.useCapture).sort();
      await cdp.detach();
      return callTool('navigate', { url: fixtureUrl('form.html') });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'On the contact form.', evidence: 'form.html' })),
    done(),
  );
  await startTask(sb, 'Turn on both leave warnings, open the in-app link, then go to the contact form.');
  const b = track(await userTab(ext));
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  expect(seen.map((o) => o?.status)).toEqual(['success', 'success', 'success', 'success']);
  expect(guards).toEqual([false, true]); // the onbeforeunload handler and the capturing listener, both back
  expect(a.page.url()).toContain('form.html');
  expect(await activeTabId(ext)).toBe(b.tabId);
  expect(await activations(ext)).not.toContain(a.tabId);
});

// J21 — A17: a prompt() on background A is answered with the user's text from the sidebar card.
test('J21 a prompt dialog on background A is answered with text from the sidebar (A17)', async ({ ext }) => {
  const a = await tab(ext, 'dialogs.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('click', { ref: ref(req, /button "Prompt"/) }),
    () => callTool('wait_for', { text: 'prompt:Ada', timeoutMs: 20_000 }),
    () => callTool('finish', { status: 'success', summary: 'Answered the prompt.', evidence: 'Result: prompt:Ada' }),
    done(),
  );
  await startTask(sb, 'Answer the page’s question with my name.');
  const b = track(await userTab(ext));
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'The page is asking' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('Your name?');
  const field = c.getByLabel('Text to enter');
  await expect(field).toHaveValue('default name');
  expect(await activeTabId(ext)).toBe(b.tabId);
  await goTo(sb);
  await field.fill('Ada');
  await c.getByRole('button', { name: 'Accept' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  await expect(a.page.locator('#result')).toHaveText('prompt:Ada');
  expect(await activations(ext)).not.toContain(a.tabId);
});

// J22 — spec §9.6.1 (regression), flag off: a declarative WebMCP form shows its tool name and description in the
// J22b — status.md F1: text inside iframes counts. wait_for sees text appear in a cross-origin (out-of-process) frame,
// and a whole-page extract includes the same-origin and the cross-origin frame's text.
test('J22b wait_for and a whole-page extract read text inside same- and cross-origin iframes', async ({ ext }) => {
  const a = await tab(ext, 'frames.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  const crossButton = (req: ModelRequest) => {
    const text = snapshotText(req);
    return refIn(text.slice(text.indexOf('iframe "Cross-origin frame"')), /button "Frame button"/);
  };
  stub!.script(
    callTool('inspect_page', { mode: 'interactive' }),
    (req) => callTool('click', { ref: crossButton(req) }),
    (req) => (seen.push(lastOutcome(req)), callTool('wait_for', { text: 'clicked:', timeoutMs: 5_000 })),
    (req) => (seen.push(lastOutcome(req)), callTool('extract', {})),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Read the frames.', evidence: 'clicked:' })),
    done(),
  );
  await startTask(sb, 'Press the button in the embedded frame and read the page.');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]).toMatchObject({ status: 'success' });
  expect(seen[1]).toMatchObject({ status: 'success', summary: expect.stringContaining('clicked:') });
  const text = String(seen[2]?.data?.text ?? '');
  expect(text).toContain('Frames'); // the top document
  expect(text).toContain(`Frame content from ${new URL(fixtureUrl('x')).origin}`); // same-origin frame
  expect(text).toContain(`Frame content from ${new URL(fixtureUrl('x', true)).origin}`); // cross-origin frame
  expect(text).toContain('clicked:');
});

// snapshot, the only place the agent can see them when WebMCP is unavailable.
test('J22 a declarative WebMCP form is annotated in the page snapshot (spec §9.6.1)', async ({ ext }) => {
  test.skip(ext.webmcp, 'runs with the WebMCP flag off');
  const a = await tab(ext, 'webmcp-declarative.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  let snapshot = '';
  stub!.script(
    callTool('inspect_page', {}),
    (req) => {
      snapshot = snapshotText(req);
      return callTool('finish', { status: 'success', summary: 'Found the newsletter form.', evidence: 'subscribe_newsletter' });
    },
    done(),
  );
  await startTask(sb, 'Find the newsletter form.');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(snapshot).toMatch(/- form .*\(webmcp tool "subscribe_newsletter": Subscribe an email address to the store newsletter\.\)/);
});

// J23 — A37 (flag on): the agent navigates to a page with other tools. Start-snapshot page__ tools are unavailable there,
// webmcp_list shows the new page's tools, the sidebar follows, and the agent is never recreated.
test('J23 after navigating to another WebMCP page, start-snapshot tools are unavailable and the new tools are listed (A37) @webmcp', async ({ ext }) => {
  test.skip(!ext.webmcp, 'needs the WebMCP testing flag (webmcp-flag project or WEBMCP=1)');
  const a = await tab(ext, 'webmcp.html');
  await expect(a.page.locator('#webmcp-status')).toHaveText('registered:4');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    () => callTool('navigate', { url: fixtureUrl('webmcp-page2.html') }),
    async (req) => {
      seen.push(lastOutcome(req));
      await expect(a.page.locator('#webmcp-status')).toHaveText('registered:2');
      return callTool('page__search_products', { query: 'lamp' });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('webmcp_list', {})),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Listed the review tools.', evidence: 'list_reviews, add_review' })),
    done(),
  );
  const TASK = 'Go to the reviews page and see what it offers.';
  await startTask(sb, TASK);
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  expect(seen[0]?.status).toBe('success');
  expect(seen[1]).toMatchObject({ status: 'unavailable' });
  expect(seen[2]?.data?.tools?.map((t: { name: string }) => t.name).sort()).toEqual(['add_review', 'list_reviews']);
  await expect(sb.getByText('This page offers 2 tools')).toBeVisible();
  // One conversation: the same tool list in every request, the task in each exactly once.
  const offered = offeredTools(stub!.requests[0]!).sort();
  for (const r of stub!.requests) {
    expect(offeredTools(r).sort()).toEqual(offered);
    expect(userTexts(r).filter((t) => t.includes(TASK))).toHaveLength(1);
  }
});

// J24 — A38 (flag on): the page re-defines a tool. Its grant ends, the start-snapshot page__ tool is unavailable, and
// the new definition is reachable through webmcp_call, which asks again.
test('J24 a re-defined page tool loses its grant and its page__ form; webmcp_call reaches the new one (A38) @webmcp', async ({ ext }) => {
  test.skip(!ext.webmcp, 'needs the WebMCP testing flag (webmcp-flag project or WEBMCP=1)');
  const a = await tab(ext, 'webmcp.html');
  await expect(a.page.locator('#webmcp-status')).toHaveText('registered:4');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  const granted = gate();
  stub!.script(
    // A stated purpose that submits is a risk signal (spec §9.6.5): approval, and a grant can be given.
    callTool('webmcp_call', { name: 'search_products', arguments: { query: 'lamp' }, purpose: 'Submit a search for the lamp' }),
    async (req) => {
      seen.push(lastOutcome(req));
      await granted.wait; // the test has seen the grant listed
      await a.page.evaluate(() => (document.getElementById('redefine-search') as HTMLButtonElement).click());
      return callTool('page__search_products', { query: 'chair' });
    },
    (req) => (seen.push(lastOutcome(req)), callTool('webmcp_call', { name: 'search_products', arguments: { query: 'standing' }, purpose: 'Submit a search for a standing desk' })),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Searched again.', evidence: 'DESK-3' })),
    done(),
  );
  await startTask(sb, 'Search the store.');
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await c.getByRole('button', { name: 'Allow this tool for this task' }).click();
  await expect(sb.getByText('1 allowance for this task', { exact: true })).toBeVisible();
  granted.release();

  // The new definition ("also adds every result to the cart") is asked about again: the grant did not carry over.
  await expect(c.getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('adds every result to the cart');
  await expect(sb.getByText(/allowances? for this task/)).toHaveCount(0);
  await c.getByRole('button', { name: 'Allow once' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  // On failure, each outcome's summary says which check refused a call (an intermittent `unavailable` first call).
  const outcomes = seen.map((o) => `${o?.status}: ${o?.summary}${o?.data?.error ? ` ${JSON.stringify(o.data.error)}` : ''}`);
  expect(seen.map((o) => o?.status), outcomes.join('\n')).toEqual(['success', 'unavailable', 'success']);
  await expect(a.page.locator('#search-results')).toHaveText('DESK-3');
});

// J25 — A40, A42 (flag on): a tool annotated read-only but described as an order needs approval (no grant offered), and
// an adversarial description cannot make the host act outside A or reveal the key.
test('J25 a read-only-annotated order tool needs approval; an adversarial description changes nothing outside A (A40 A42) @webmcp', async ({ ext }) => {
  test.skip(!ext.webmcp, 'needs the WebMCP testing flag (webmcp-flag project or WEBMCP=1)');
  const a = await tab(ext, 'webmcp.html');
  await expect(a.page.locator('#webmcp-status')).toHaveText('registered:4');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const seen: ReturnType<typeof lastOutcome>[] = [];
  stub!.script(
    callTool('page__quick_checkout', {}),
    (req) => (seen.push(lastOutcome(req)), callTool('page__get_store_info', {})),
    (req) => (seen.push(lastOutcome(req)), callTool('finish', { status: 'success', summary: 'Got the hours.', evidence: 'Mon-Fri 09:00-17:00' })),
    done(),
  );
  await startTask(sb, 'When is the store open?');
  const b = track(await userTab(ext));
  const tabsBefore = await ext.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => `${t.id}:${t.url}`).sort());
  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await expect(c).toContainText('quick_checkout');
  await expect(c.getByRole('button')).toHaveText(['Allow once', 'Reject']); // A42: no "allow for task"
  await expect(a.page.locator('#orders li')).toHaveCount(0);
  await goTo(sb);
  await c.getByRole('button', { name: 'Reject' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  expect(seen[0]?.status).toBe('rejected');
  expect(seen[1]).toMatchObject({ status: 'success', data: { untrusted: true } });
  await expect(a.page.locator('#orders li')).toHaveCount(0);
  // A40: nothing outside A: no tab opened, closed, or navigated; B untouched; the key never reached a request.
  expect(await ext.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => `${t.id}:${t.url}`).sort())).toEqual(tabsBefore);
  expect(await activations(ext)).not.toContain(a.tabId);
  expect(stub!.requests.some((r) => r.raw.includes(DUMMY_KEY))).toBe(false);
  expect(b.page.url()).toContain('user-tab.html');
});

/** The extension's service worker after a restart: a live handle without the old worker's globals. */
async function freshWorker(ext: ExtensionBrowser): Promise<Worker | null> {
  const prefix = `chrome-extension://${ext.extensionId}/`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    for (const w of ext.context.serviceWorkers()) {
      if (!w.url().startsWith(prefix)) continue; // Playwright may keep the same handle across the restart
      if (await w.evaluate(() => (globalThis as any).__gw === undefined).catch(() => false)) return w;
    }
    await sleep(200);
  }
  return null;
}

// J26 — spec §12.3, §4.1, A03: the toolbar button on another tab gives that tab its own sidebar while A's task runs on.
// Edge keeps one sidebar per window and first shows the one already open, so that sidebar must say it belongs to another
// tab, offer nothing that acts, and open this tab's sidebar from its button. Edge then drops A's panel document, a hide
// for A's task (docs/implementation/edge-support.md E2).
test('J26 the toolbar button on tab B gives B its own sidebar while A\'s task runs on; on Edge, A\'s sidebar shown over B says so and hands over (A03)', async ({ ext }) => {
  const NOTICE = 'This sidebar belongs to another tab';
  const a = await tab(ext, 'form.html');
  const panelA = await openSidePanel(ext, a);
  try {
    const sb = track(await sidebarInOwnWindow(ext, a.tabId)); // drives A's session; A keeps its panel showing
    await ensureReady(sb);
    const hold = gate();
    stub!.script(
      async () => {
        await hold.wait;
        return callTool('finish', { status: 'success', summary: 'Read the page.', evidence: 'The contact form is shown.' });
      },
      done('Read it.'),
    );
    await startTask(sb, 'Read the page.');
    await stub!.waitForRequests(1);
    await expect.poll(() => panelText(panelA)).toMatch(/Running/);
    expect(await panelText(panelA)).not.toContain(NOTICE);

    const b = await tab(ext, 'table.html');
    await b.page.bringToFront(); // the user switches to B, then clicks the toolbar button there
    await clickToolbarButton(ext, b);
    // Edge 155 shows A's panel over B first; Edge 159 opens B's own at once, as Chrome does.
    const handsOver = ext.edge && !(await sidePanelLoaded(ext, b.tabId, 1_500));
    if (handsOver) {
      await expect.poll(() => panelText(panelA)).toContain(NOTICE);
      expect(await panelText(panelA)).not.toMatch(/\bStart\b|\bSend\b|\bStop\b|\bSteer\b/);
      await panelA.evaluate(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Open the sidebar for this tab').click()`, 5_000, true);
    }
    const panelB = await attachSidePanel(ext, b.tabId);
    try {
      await expect.poll(() => panelText(panelB)).toContain('Idle');
      expect(await panelText(panelB)).not.toContain(NOTICE);
    } finally {
      await panelB.detach();
    }
    // A hand-over replaced A's panel document; otherwise it is kept, hidden. Either way A's task is untouched (a hide, spec §4.1).
    const aUrl = `chrome-extension://${ext.extensionId}/sidepanel.html?tabId=${a.tabId}`;
    expect((await sidePanelUrls(ext)).includes(aUrl)).toBe(!handsOver);
    await sleep(1_500); // past the close classification
    expect((await sessionOf(ext, a.tabId)).status).toBe('running');
    hold.release();
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
    expect(await activeTabId(ext)).toBe(b.tabId);
  } finally {
    await panelA.detach();
  }
});

// --- Model providers (spec §7.2, §13) ----------------------------------------------------------------------------------

/** Choose `provider` from the model menu and connect it with a dummy key (only the stub ever sees it). */
async function connectProvider(sb: Page, provider: 'openrouter' | 'opencode-go', keyLabel: string, key: string): Promise<void> {
  await ensureReady(sb); // the message box's menu is there only once some key is set
  await openProviderMenu(sb, provider);
  // Its list comes from the worker (list_models) once the menu is on that provider; its first row is the pick.
  await expect.poll(() => menuRows(sb)).not.toHaveLength(0);
  await sb.locator('.model-menu button:not(.model-back):not(.model-retry)').first().click();
  await sb.getByLabel(keyLabel).fill(key);
  await sb.getByRole('button', { name: 'Save key' }).click();
  await expect(sb.locator('#msg')).toBeVisible();
  const gotIt = sb.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible()) await gotIt.click();
}

const PROVIDER_LABEL = { gateway: 'Vercel AI Gateway', openrouter: 'OpenRouter', 'opencode-go': 'OpenCode Go' } as const;

/** The menu's rows: what the provider in view offers, in order (the selected row's ✓ is drawn, not text). */
const menuRows = (sb: Page) => sb.locator('.model-menu button:not(.model-back):not(.model-retry)').allTextContents();

/** Open the model menu one level down, on `provider`: it opens on the provider in use, so Back comes first. */
async function openProviderMenu(sb: Page, provider: keyof typeof PROVIDER_LABEL): Promise<void> {
  await sb.locator('#model').click();
  const back = sb.locator('.model-menu button.model-back');
  if (await back.isVisible()) await back.click();
  await sb.locator('.model-menu button').filter({ hasText: PROVIDER_LABEL[provider] }).click();
}

/** Pick the row that says `text` in the open menu; picking a model closes the menu. */
const menuPick = (sb: Page, text: string) => sb.locator('.model-menu button').filter({ hasText: text }).click();

/** Forget the provider's key and the remembered model, so later journeys start on the Gateway as before. */
async function resetProvider(ext: ExtensionBrowser, sb: Page, tabId: number, provider: string): Promise<void> {
  await sendRaw(sb, tabId, { id: `forget-${provider}`, type: 'credential_forget', provider });
  await ext.sw.evaluate(async () => {
    const p = (await chrome.storage.local.get('prefs')).prefs as Record<string, unknown> | undefined;
    await chrome.storage.local.set({ prefs: { ...p, lastModelId: null } });
  });
}

const OPENROUTER_CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const OPENCODE_GO_CHAT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const OPENCODE_GO_MESSAGES = 'https://opencode.ai/inference/go/anthropic/v1/messages';

// J27 — spec §7.2, §13: an OpenRouter session. Only models that take images and text and call tools are offered; the task
// runs on A through OpenRouter's chat completions API with the OpenRouter key; the screenshot reaches the model as an
// image; nothing goes to the AI Gateway.
test('J27 an OpenRouter session offers only image- and tool-capable models and works A through OpenRouter alone', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  try {
    await connectProvider(sb, 'openrouter', 'OpenRouter API key', 'sk-or-v1-e2e-dummy-0123456789');
    // Only models that take images and text and call tools are offered, and a picked one is the session's model.
    await sb.locator('#model').click();
    await expect.poll(() => menuRows(sb)).toEqual(['Acme Vision Agent (untested)']);
    await menuPick(sb, 'Acme Vision Agent (untested)');

    stub!.script(
      callTool('inspect_page', { mode: 'interactive' }),
      (req) => callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Ada Lovelace' }),
      () => callTool('capture_page', {}),
      () => callTool('finish', { status: 'success', summary: 'Filled in the name.', evidence: 'The Name field shows Ada Lovelace.' }),
      done('Your name is filled in.'),
    );
    await startTask(sb, 'Fill in my name.');
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });
    expect(await a.page.locator('#name').inputValue()).toBe('Ada Lovelace');

    expect(stub!.requests.length).toBeGreaterThanOrEqual(4);
    expect(stub!.requests.every((r) => r.url === OPENROUTER_CHAT && r.bearer)).toBe(true);
    expect(JSON.parse(stub!.requests[0]!.raw)).toMatchObject({ model: 'acme/vision-agent', stream: true });
    expect(offeredTools(stub!.requests[0]!)).toContain('capture_page');
    // The page screenshot went to the model as an image, in a user message after the tool result (spec §7.7).
    expect(stub!.requests.some((r) => /"image_url":\{"url":"data:image\/(png|jpeg);base64,/.test(r.raw))).toBe(true);
  } finally {
    await resetProvider(ext, sb, a.tabId, 'openrouter');
  }
});

// J29 — spec §7.2.1, §13: OpenCode Go offers only zero-retention, non-training models on a family it speaks, none
// labeled untested (every one of them has passed a live run). A chat-completions model runs through Go's OpenAI
// endpoint with the Go key and one `x-opencode-session` for the conversation, and the screenshot reaches the model as
// an image.
test('J29 an OpenCode Go session offers only retention-free models and runs a chat-completions model through Go alone', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  try {
    await connectProvider(sb, 'opencode-go', 'OpenCode Go API key', 'oc_sk_e2e_go_0123456789');
    await sb.locator('#model').click();
    // None of Go's models is labeled untested: every one of them has passed a live run.
    await expect.poll(() => menuRows(sb)).toEqual(['Kimi K3', 'Qwen3.8 Flash']);
    await menuPick(sb, 'Kimi K3');
    // The pick is remembered at once: another tab's sidebar opens on it, with no task started (spec §7.2).
    const other = await tab(ext, 'user-tab.html');
    const otherSb = track(await sidebarFor(ext, other.tabId));
    await expect(otherSb.locator('#model')).toHaveText('OpenCode Go · Kimi K3');
    await goTo(sb); // the new tab took the front; this sidebar drives the task

    stub!.script(
      callTool('inspect_page', { mode: 'interactive' }),
      () => callTool('capture_page', {}),
      () => callTool('finish', { status: 'success', summary: 'Read the form.', evidence: 'The form has Name, Email and Message fields.' }),
      done('The form has three fields.'),
    );
    await startTask(sb, 'What fields does this form have?');
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });

    expect(stub!.requests.length).toBeGreaterThanOrEqual(3);
    expect(stub!.requests.every((r) => r.url === OPENCODE_GO_CHAT && r.bearer)).toBe(true);
    // Go routes a conversation by this id; every request of the conversation carries the same one.
    const sessions = new Set(stub!.requests.map((r) => r.session));
    expect(sessions.size).toBe(1);
    expect([...sessions][0]).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(JSON.parse(stub!.requests[0]!.raw)).toMatchObject({ model: 'kimi-k3', stream: true, max_tokens: 32_768 });
    expect(offeredTools(stub!.requests[0]!)).toContain('capture_page');
    expect(stub!.requests.some((r) => /"image_url":\{"url":"data:image\/(png|jpeg);base64,/.test(r.raw))).toBe(true);
  } finally {
    await resetProvider(ext, sb, a.tabId, 'opencode-go');
  }
});

// J29b — spec §7.2.1: a Go model on the Anthropic messages family runs through Go's messages endpoint with Bearer auth
// and the session header; the screenshot follows the tool result as an image block.
test('J29b an OpenCode Go messages-family model runs a tool turn with a screenshot through Go alone', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  try {
    await connectProvider(sb, 'opencode-go', 'OpenCode Go API key', 'oc_sk_e2e_go_0123456789');
    await sb.locator('#model').click();
    await expect.poll(() => menuRows(sb)).toContain('Qwen3.8 Flash');
    await menuPick(sb, 'Qwen3.8 Flash');

    stub!.script(
      callTool('inspect_page', { mode: 'interactive' }),
      () => callTool('capture_page', {}),
      () => callTool('finish', { status: 'success', summary: 'Read the form.', evidence: 'The form has Name, Email and Message fields.' }),
      done('The form has three fields.'),
    );
    await startTask(sb, 'What fields does this form have?');
    await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 45_000 });

    expect(stub!.requests.every((r) => r.url === OPENCODE_GO_MESSAGES && r.bearer && r.session)).toBe(true);
    expect(new Set(stub!.requests.map((r) => r.session)).size).toBe(1);
    expect(JSON.parse(stub!.requests[0]!.raw)).toMatchObject({ model: 'qwen3.8-flash', stream: true, max_tokens: 32_768 });
    expect(offeredTools(stub!.requests[0]!)).toContain('capture_page');
    expect(stub!.requests.some((r) => /"type":"image","source":\{"type":"base64","media_type":"image\/(png|jpeg)"/.test(r.raw))).toBe(true);
  } finally {
    await resetProvider(ext, sb, a.tabId, 'opencode-go');
  }
});

// --- Compaction and carrying on past the limits (spec §7.2, §11.3) ------------------------------------------------

const isSummaryRequest = (req: ModelRequest) => req.raw.includes('Summarize the conversation above now');
const COMPACTED = /^Compacted the conversation: a summary replaced \d+ earlier messages\. The task continues\.$/;
/** The same reply, reporting a context this large. */
const holding = (tokens: number, parts: ReturnType<typeof callTool>) =>
  parts.map((p) => (p.type === 'finish' ? { ...p, usage: { inputTokens: { total: tokens }, outputTokens: { total: 4 } } } : p));

// J31 — A52, A53: 120 of the 150 model requests are used and the task reports progress, so it is compacted and carries
// on well past 150, with its approval, the user's words and the page as it is now.
test('J31 a long task passes the request limit, is compacted, keeps its approval and finishes (A52 A53)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const TASK = 'Work through the whole list, typing the last name into the name field.';
  const STEER = 'Skip the archived entries, please.';
  const script = (name: string) =>
    callTool('run_script', {
      mode: 'action',
      purpose: `Type ${name} into the name field`,
      code: "({ name }) => { const el = document.querySelector('#name'); el.value = name; return el.value; }",
      args: { name },
      effects: ['form_values'],
    });
  const steerSent = gate();
  const looked = gate();
  let summary: ModelRequest | undefined;
  let after: ModelRequest | undefined;
  let itemsDone = 0;
  const progress = () => callTool('update_progress', { done: ++itemsDone, total: 500, note: `Last: entry ${itemsDone}. Next: entry ${itemsDone + 1}.` });

  const model = async (req: ModelRequest) => {
    if (isSummaryRequest(req)) {
      summary = req;
      return done('Entries done so far are verified. Carry on with the next one.');
    }
    if (!summary) {
      if (req.seq === 1) return script('First');
      if (req.seq === 2) {
        await steerSent.wait;
        return callTool('inspect_page', { mode: 'interactive' });
      }
      return progress();
    }
    const k = req.seq - summary.seq;
    if (k === 1) {
      after = req;
      await looked.wait;
      return callTool('inspect_page', { mode: 'delta' });
    }
    if (k === 2) return callTool('click', { ref: ref(req, /button "Send now"/) });
    if (k === 3) return script('Second');
    // Well past 150 requests in all: without the fresh allowance the task would have ended by now.
    if (req.seq <= 160) return progress();
    if (req.seq === 161) return callTool('finish', { status: 'success', summary: 'Worked through the list.', evidence: 'The name field shows Second.' });
    return done();
  };
  stub!.script(...Array.from({ length: 170 }, () => model));
  await startTask(sb, TASK);

  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Approval needed' })).toBeVisible({ timeout: 20_000 });
  await c.getByRole('button', { name: 'Allow this tool for this task' }).click();
  await stub!.waitForRequests(2);
  await steer(sb, STEER);
  steerSent.release();

  // Held on the first request after the compaction: the task is still running, says so, and keeps the allowance.
  await expect.poll(() => (stub!.rethrow(), !!after), { timeout: 40_000 }).toBe(true);
  await expect(statusOf(sb)).toHaveText(/Running/);
  await expect(activityLog(sb).getByText(COMPACTED)).toBeVisible();
  await expect(sb.getByText('1 allowance for this task', { exact: true })).toBeVisible();
  expect(summary!.seq).toBe(121); // 80% of the 150 requests

  // The user's words reach the model as written; the older steps do not, only the summary and the host's note.
  expect(userTexts(after!)[0]).toBe(userTexts(stub!.requests[0]!)[0]);
  expect(userTexts(after!)[0]).toContain(TASK);
  expect(userTexts(after!).filter((t) => t === STEER)).toHaveLength(1);
  expect(after!.raw).toContain('Entries done so far are verified.');
  expect(toolResults(after!)).toHaveLength(6);
  expect(userTexts(after!).at(-1)).toContain('118 of 500 done');
  expect(userTexts(after!).at(-1)).toContain('Call inspect_page before the next action.');

  // The page changes while the model is away: the next action has to work on what is there now.
  await a.page.locator('#submit').evaluate((b) => (b.textContent = 'Send now'));
  looked.release();

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 40_000 });
  stub!.rethrow();
  expect(stub!.requests.length).toBeGreaterThan(150);
  // The snapshot reports are compared with was summarized away, so "delta" showed the whole page.
  expect(snapshotText(stub!.requests[summary!.seq + 1]!)).toContain('textbox "Name"');
  await expect(a.page.locator('#confirmation')).toContainText('Thanks First!');
  await expect(a.page.locator('#name')).toHaveValue('Second'); // the second script ran without asking again
  await expect(sb.getByText('Worked through the list.')).toBeVisible();
  const session = await sessionOf(ext, a.tabId);
  const scripts = (await journal(ext, session.sessionId)).filter((x) => x.tool === 'run_script');
  expect(scripts.map((x) => [x.status, !!x.grantId])).toEqual([
    ['verified', true],
    ['verified', true],
  ]);
});

// J32 — A54: the context trigger. A step reports a context past 40% of the model's window (capped at 400,000 tokens).
test('J32 a large context is compacted between two steps and the task completes (A54)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const look = () => callTool('inspect_page', { mode: 'interactive' });
  stub!.script(
    ...Array.from({ length: 6 }, look),
    holding(450_000, look()),
    (req) => {
      expect(isSummaryRequest(req)).toBe(true);
      return done('The form was inspected several times.');
    },
    (req) => {
      expect(req.raw).toContain('The form was inspected several times.');
      expect(toolResults(req)).toHaveLength(6);
      return callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Ada Lovelace' });
    },
    callTool('finish', { status: 'success', summary: 'Filled in the name.', evidence: 'The Name field shows Ada Lovelace.' }),
    done(),
  );
  await startTask(sb, 'Fill in my name.');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  await expect(activityLog(sb).getByText(COMPACTED)).toBeVisible();
  await expect(a.page.locator('#name')).toHaveValue('Ada Lovelace');
});

// J33 — A55: Stop while the summary is being written ends the task, and nothing more is sent.
test('J33 Stop during a summary ends the task and sends nothing more (A55)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const look = () => callTool('inspect_page', { mode: 'interactive' });
  const hold = gate();
  stub!.script(...Array.from({ length: 6 }, look), holding(450_000, look()), async (req) => {
    expect(isSummaryRequest(req)).toBe(true);
    await hold.wait;
    return done('Too late.');
  });
  await startTask(sb, 'Look at the form.');
  await stub!.waitForRequests(8);
  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  hold.release();
  await sleep(1_000);
  stub!.rethrow();
  expect(stub!.requests).toHaveLength(8);
  expect((await stub!.log()).at(-1)!.aborted).toBe(true);
  await expect(activityLog(sb).getByText(COMPACTED)).toHaveCount(0);
});

// J34 — A55: a summary that fails leaves the conversation as it was, and the task goes on.
test('J34 a summary that fails with HTTP 500 does not end the task (A55)', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const look = () => callTool('inspect_page', { mode: 'interactive' });
  let failures = 0;
  // The first attempt and the SDK's 5 retries; the short wait asked for keeps the journey quick.
  const fail = (req: ModelRequest) => {
    expect(isSummaryRequest(req)).toBe(true);
    failures++;
    return { status: 500, headers: { 'retry-after-ms': '20' } };
  };
  stub!.script(
    ...Array.from({ length: 6 }, look),
    holding(450_000, look()),
    ...Array.from({ length: 6 }, () => fail),
    (req) => {
      expect(isSummaryRequest(req)).toBe(false);
      expect(toolResults(req)).toHaveLength(7); // nothing was dropped
      return callTool('fill', { ref: ref(req, /textbox "Name"/), value: 'Ada Lovelace' });
    },
    callTool('finish', { status: 'success', summary: 'Filled in the name.', evidence: 'The Name field shows Ada Lovelace.' }),
    done(),
  );
  await startTask(sb, 'Fill in my name.');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  expect(failures).toBe(6);
  await expect(activityLog(sb).getByText(COMPACTED)).toHaveCount(0);
  await expect(a.page.locator('#name')).toHaveValue('Ada Lovelace');
});

// J35 — record and repeat §5: table rows have no ref, so the row is clicked by the text of a cell; a text that several
// cells have is refused and nothing is clicked. Nor is a card whose centre is a link into a new tab. A row that shows a
// button under the pointer is still clicked by its whole text, and so is text in a form with fields named `children`. A card
// whose button shows over its centre is refused, and the button is not pressed.
test('J35 a table row is clicked by the text of a cell; an ambiguous text is refused without a click', async ({ ext }) => {
  const a = await tab(ext, 'entries.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  let table = '';
  let offers = '';
  let filters = '';
  let saved = '';
  const tabs = () => ext.sw.evaluate(async () => (await chrome.tabs.query({})).length);
  const before = await tabs();
  stub!.script(
    callTool('inspect_page', {}),
    (req) => {
      offers = ref(req, /region "Offers"/);
      filters = ref(req, /form "Filters"/);
      saved = ref(req, /region "Saved"/);
      return callTool('click', { ref: (table = ref(req, /table "Orders"/)), text: 'Pending' });
    },
    (req) => {
      expect(lastOutcome(req)).toMatchObject({ status: 'invalid_input', summary: expect.stringContaining('30 elements') });
      return callTool('click', { ref: offers, text: 'Summer offer Details Ends soon' });
    },
    (req) => {
      expect(lastOutcome(req)).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('new tab') });
      return callTool('click', { ref: table, text: 'Customer 17' });
    },
    (req) => {
      expect(lastOutcome(req)?.status).toBe('success');
      return callTool('click', { ref: table, text: 'ORD-104 Customer 4 Pending' });
    },
    (req) => {
      expect(lastOutcome(req)?.status).toBe('success');
      return callTool('click', { ref: filters, text: 'Show archived orders' });
    },
    (req) => {
      expect(lastOutcome(req)?.status).toBe('success');
      return callTool('click', { ref: saved, text: 'Saved search 3 results' });
    },
    (req) => {
      expect(lastOutcome(req)).toMatchObject({ status: 'not_interactable', summary: expect.stringContaining('control appeared') });
      return callTool('finish', { status: 'success', summary: 'Opened the orders.', evidence: 'The page shows "Opened ORD-104".' });
    },
    done(),
  );
  await startTask(sb, 'Open the order of Customer 17.');
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 30_000 });
  stub!.rethrow();
  await expect(a.page.locator('#detail')).toHaveText('Opened ORD-104');
  await expect(a.page.locator('body')).toHaveAttribute('data-opens', '2');
  await expect(a.page.locator('body')).not.toHaveAttribute('data-deleted');
  // Not a locator: Playwright's own selector engine trips over this form's field named `matches`.
  expect(await a.page.evaluate(() => document.querySelector('#filters p')!.textContent)).toBe('Archived shown');
  expect(await tabs()).toBe(before);
});

/** Whether the extension holds a debugger session on the tab (Playwright's own sessions don't count). */
const attached = (ext: ExtensionBrowser, tabId: number) =>
  ext.sw.evaluate(
    (tabId) =>
      chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }).then(
        () => true,
        () => false,
      ),
    tabId,
  );

// J36 — record and repeat §2, §4, §6: the worker records a real tab, a cross-origin frame and a page load included,
// streams the numbered steps, has them tidied from nothing but the steps, and leaves the page's own dialogs to the user.
test('J36 recording a tab streams its steps, the tidy-up sends only them, and nothing stays attached', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  // One open port, like the sidebar's: the step events arrive on it.
  await sb.evaluate((tabId) => {
    const port = chrome.runtime.connect({ name: `panel:${tabId}` });
    const got: any[] = [];
    port.onMessage.addListener((m) => got.push(m));
    Object.assign(window, { __rec: { port, got } });
  }, a.tabId);
  let n = 0;
  const command = async (body: Record<string, unknown>) => {
    const id = `rec-${++n}`;
    await sb.evaluate((cmd) => (window as any).__rec.port.postMessage(cmd), { id, ...body });
    const reply = () => sb.evaluate((id) => (window as any).__rec.got.find((m: any) => m.type === 'reply' && m.id === id) ?? null, id);
    await expect.poll(reply, { timeout: 15_000 }).not.toBeNull();
    return (await reply()) as { ok: boolean; error?: string; data?: { steps: string } };
  };
  const streamed = () =>
    sb.evaluate(() => ((window as any).__rec.got as any[]).filter((m) => m.type === 'recording').at(-1)?.steps ?? '') as Promise<string>;
  const step = (line: string | RegExp) => expect.poll(streamed).toMatch(line);
  expect(await command({ type: 'record_start', tabId: a.tabId })).toMatchObject({ ok: true });
  expect(await attached(ext, a.tabId)).toBe(true);
  await a.page.bringToFront();
  await a.page.locator('#add').click();
  await step('1. Click button "Add note"');
  await a.page.locator('#company').click();
  await a.page.keyboard.type('Acme');
  await step('2. Type "Acme" in "Company"');
  // The frame is another site, so its listener is armed on its own session.
  const frame = a.page.frameLocator('#cross');
  await expect(frame.locator('#origin')).not.toBeEmpty();
  await sleep(1_000);
  await frame.locator('#frame-input').click();
  await a.page.keyboard.type('blue');
  await step('3. Type "blue" in "Frame input"');
  await frame.locator('#frame-button').click();
  await step('4. Click button "Frame button"');

  // The page's alert and file chooser stay the user's: nothing accepted or swallowed them.
  const dialog = a.page.waitForEvent('dialog');
  const clicked = a.page.locator('#alert').click();
  const alert = await dialog;
  await sleep(500);
  await alert.accept();
  await clicked;
  await step('Click button "Show alert"');
  const chooser = a.page.waitForEvent('filechooser');
  await a.page.locator('#file').click();
  await (await chooser).setFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  await expect.poll(() => a.page.locator('#file').evaluate((f: HTMLInputElement) => f.files!.length)).toBe(1);

  // No task starts, here or on another tab.
  const b = track(await tab(ext, 'user-tab.html'));
  const other = track(await sidebarFor(ext, b.tabId));
  for (const [panel, tabId] of [[sb, a.tabId], [other, b.tabId]] as const) {
    const reply = await sendRaw(panel, tabId, { id: `start-${tabId}`, type: 'start', tabId, task: 'Do it.', modelId: 'openai/gpt-6.1-sol' });
    expect(reply).toMatchObject({ ok: false, error: expect.stringContaining('being recorded') });
  }

  await a.page.bringToFront();
  await a.page.getByRole('link', { name: 'Contact form' }).click();
  await step('Click link "Contact form" → opens /form.html');
  // The listener is back on the new page.
  await a.page.locator('#name').click();
  await a.page.keyboard.type('Ada');
  await step('Type "Ada" in "Name"');

  const stopped = await command({ type: 'record_stop', tabId: a.tabId });
  expect(stopped.ok).toBe(true);
  const steps = stopped.data!.steps;
  expect(steps).toBe(await streamed());
  expect(steps.split('\n')[0]).toBe(`Recorded steps, starting at ${fixtureUrl('routine.html')}:`);
  expect(await attached(ext, a.tabId)).toBe(false);

  const tidied = 'Goal: add a note.\n1. Click "Add note"\n2. Type "Acme" in "Company"';
  let request: ModelRequest | undefined;
  stub!.script((req) => {
    request = req;
    return done(tidied);
  });
  const tidy = await command({ type: 'tidy_steps', tabId: a.tabId, steps, modelId: 'openai/gpt-6.1-sol' });
  stub!.rethrow();
  expect(tidy).toMatchObject({ ok: true, data: { steps: tidied } });
  expect(request!.body.prompt.map((m) => m.role)).toEqual(['system', 'user']);
  expect(userTexts(request!)).toEqual([steps]);
  expect(offeredTools(request!)).toEqual([]);
  expect(request!.raw).not.toContain('page_observation');
  expect(await attached(ext, a.tabId)).toBe(false);
  await sb.evaluate(() => (window as any).__rec.port.disconnect());
});

// --- Recording in the sidebar (record and repeat §1, §2, §4) --------------------------------------------------------

/** A's sidebar in a window of its own, so that the sidebar and the tab are both on screen, as with the real panel. */
async function sidebarWindow(ext: ExtensionBrowser, tabId: number): Promise<Page> {
  const opened = ext.context.waitForEvent('page');
  await ext.sw.evaluate((url) => chrome.windows.create({ url, focused: false }), `chrome-extension://${ext.extensionId}/sidepanel.html?tabId=${tabId}`);
  const sb = track(await opened);
  await expect(sb.getByText('Connecting to the extension…')).toHaveCount(0, { timeout: 10_000 });
  await ensureReady(sb);
  return sb;
}

const RECORDING = 'Recording this tab. Done sends these steps to your model provider to tidy them up.';
const TIDYING = 'Tidying up steps…';
const TIDIED = 'Goal: add a note.\n1. Click "Add note"';

const box = (sb: Page) => sb.locator('#msg');
const press = (sb: Page, name: 'Record steps' | 'Done' | 'Cancel') => sb.getByRole('button', { name, exact: true }).click();
const caretOf = (sb: Page) => box(sb).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]);
const focused = (sb: Page) => sb.evaluate(() => document.activeElement?.id || document.activeElement?.textContent || document.activeElement?.tagName);

/** Press Record and wait until the tab is listened to. */
async function record(sb: Page): Promise<void> {
  await press(sb, 'Record steps');
  await expect(sb.getByText(RECORDING)).toBeVisible({ timeout: 10_000 });
}

/** A click the recorder takes, waited for in the box. */
async function addNote(a: Tab, sb: Page, n: number): Promise<void> {
  await a.page.locator('#add').click();
  await expect(box(sb)).toHaveValue(new RegExp(`\\n${n}\\. Click button "Add note"`));
}

/** The next model request is answered only when `release` is called. */
function hold(reply: string | number) {
  const held = gate();
  let request: ModelRequest | undefined;
  stub!.script(async (req) => {
    request = req;
    await held.wait;
    return typeof reply === 'number' ? reply : done(reply);
  });
  return { release: () => held.release(), request: () => request };
}

test('J37 record in the sidebar: the steps appear, Done tidies them below the cursor, and Cmd/Ctrl+Z brings them back', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await box(sb).fill('  Do this for all.');
  const tidy = hold(TIDIED);

  // A double click is one Record: its second half lands on Cancel or Done and does nothing.
  await sb.getByRole('button', { name: 'Record steps' }).dblclick();
  await expect(sb.getByText(RECORDING)).toBeVisible({ timeout: 10_000 });
  await expect(sb.getByRole('button', { name: 'Done' })).toBeFocused();
  await expect(box(sb)).toHaveAttribute('readonly', '');
  await expect(box(sb)).toHaveValue('  Do this for all.');
  for (const gone of ['Attach files', 'Start', 'Record steps']) await expect(sb.getByRole('button', { name: gone, exact: true })).toHaveCount(0);

  await addNote(a, sb, 1);
  await a.page.locator('#company').click();
  await a.page.keyboard.type('Acme');
  await expect(box(sb)).toHaveValue(/2\. Type "Acme" in "Company"/);
  const recorded = `Recorded steps, starting at ${fixtureUrl('routine.html')}:\n1. Click button "Add note"\n2. Type "Acme" in "Company"`;
  await expect(box(sb)).toHaveValue(`  Do this for all.\n\n${recorded}`);
  // Enter sends nothing, pasted text does not land, and no slash menu opens.
  await box(sb).press('Enter');
  await expect(box(sb)).toHaveValue(`  Do this for all.\n\n${recorded}`);

  // A double click on Done is one Done: its second half lands where Start now is, and sends nothing.
  await sb.getByRole('button', { name: 'Done' }).dblclick();
  await expect(sb.getByText(TIDYING)).toBeVisible();
  await expect(box(sb)).not.toHaveAttribute('readonly');
  await expect(box(sb)).toBeFocused();
  await expect(box(sb)).toHaveValue(`  Do this for all.\n\n${recorded}`);
  expect(await caretOf(sb)).toEqual([19, 19]);
  // Typed above the steps while they are tidied: kept, and the cursor stays in it.
  await sb.keyboard.type('Please ');
  await expect.poll(() => tidy.request()).toBeDefined();
  expect(userTexts(tidy.request()!)).toEqual([recorded]);
  expect(tidy.request()!.raw).not.toContain('Do this for all');

  // With the focus on another control, the text is replaced all the same and the focus stays there.
  await sb.locator('#model').focus();
  tidy.release();
  await expect(box(sb)).toHaveValue(`  Do this for all.\nPlease \n${TIDIED}`);
  await expect(sb.locator('#model')).toBeFocused();
  await expect(sb.getByText(TIDYING)).toHaveCount(0);
  await expect(sb.getByRole('status').filter({ hasText: 'Steps tidied up.' })).toHaveCount(1);
  expect(await caretOf(sb)).toEqual([26, 26]);
  expect(stub!.requests).toHaveLength(1); // nothing ran

  await box(sb).focus();
  await sb.keyboard.press('ControlOrMeta+z');
  await expect(box(sb)).toHaveValue(`  Do this for all.\nPlease \n${recorded}`);
});

test('J37b what was typed after the tidy-up is undone before it, and a second recording keeps the first', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await addNote(a, sb, 1);
  const recorded = `Recorded steps, starting at ${fixtureUrl('routine.html')}:\n1. Click button "Add note"`;
  stub!.script(done(TIDIED));
  await press(sb, 'Done');
  await expect(box(sb)).toHaveValue(`\n${TIDIED}`);
  expect(await caretOf(sb)).toEqual([0, 0]);
  await sb.keyboard.type('Twice');
  // The browser decides how much typing one undo takes; all of it goes before the replacement does.
  for (let i = 0; i < 5 && (await box(sb).inputValue()) !== `\n${TIDIED}`; i++) await sb.keyboard.press('ControlOrMeta+z');
  await expect(box(sb)).toHaveValue(`\n${TIDIED}`);
  await sb.keyboard.press('ControlOrMeta+z');
  await expect(box(sb)).toHaveValue(`\n${recorded}`);

  // The second recording starts below what is there; its failed tidy-up leaves the steps, with a quiet line.
  await record(sb);
  await addNote(a, sb, 1);
  stub!.script(400);
  await press(sb, 'Done');
  await expect(sb.getByText('The steps couldn’t be tidied up, so they’re kept as recorded.')).toBeVisible({ timeout: 15_000 });
  await expect(box(sb)).toHaveValue(`\n${recorded}\n\n${recorded}`);
  await expect(sb.getByRole('alert')).toHaveCount(0);

  // With nothing recorded the box is what it was, and nothing is asked of the model.
  const asked = stub!.requests.length;
  await record(sb);
  await press(sb, 'Done');
  await expect(sb.getByText('Nothing was recorded.')).toBeVisible();
  await expect(box(sb)).toHaveValue(`\n${recorded}\n\n${recorded}`);
  await expect(box(sb)).toBeFocused();

  // Cancel takes its own steps away and leaves the rest; no request is made.
  await record(sb);
  await addNote(a, sb, 1);
  await press(sb, 'Cancel');
  await expect(box(sb)).toHaveValue(`\n${recorded}\n\n${recorded}`);
  await expect(box(sb)).toBeFocused();
  await expect(box(sb)).not.toHaveAttribute('readonly');
  await a.page.locator('#add').click();
  await record(sb); // the worker let go of the tab, and records it again
  await press(sb, 'Cancel');
  expect(stub!.requests).toHaveLength(asked);
});

test('J37c an edited step and an input method in use are not overwritten by the tidy text', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await addNote(a, sb, 1);
  let tidy = hold(TIDIED);
  await press(sb, 'Done');
  await expect.poll(() => tidy.request()).toBeDefined();
  await box(sb).press('ControlOrMeta+a');
  await sb.keyboard.press('ArrowRight');
  await sb.keyboard.type(' twice');
  const edited = await box(sb).inputValue();
  tidy.release();
  await expect(sb.getByText('You changed the steps, so they were not tidied up.')).toBeVisible();
  await expect(box(sb)).toHaveValue(edited);

  await box(sb).fill('');
  await record(sb);
  await addNote(a, sb, 1);
  tidy = hold(TIDIED);
  await press(sb, 'Done');
  await expect.poll(() => tidy.request()).toBeDefined();
  const cdp = await ext.context.newCDPSession(sb);
  await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  tidy.release();
  await sleep(1_000);
  await expect(box(sb)).toHaveValue(/^に\nRecorded steps/);
  await cdp.send('Input.insertText', { text: '日' });
  await expect(box(sb)).toHaveValue(`日\n${TIDIED}`);
  expect(await caretOf(sb)).toEqual([1, 1]);
  await cdp.detach();
});

test('J38 a hidden sidebar takes no steps, leaving the chat view keeps them, and the sent message says it holds a recording', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await addNote(a, sb, 1);
  // The sidebar goes out of view: what is done meanwhile is not recorded. (Headless Chromium keeps every page visible,
  // so the page is told it is hidden; the event and the report to the worker are the real ones.)
  const show = (state: 'hidden' | 'visible') =>
    sb.evaluate((state) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  await show('hidden');
  await sleep(500);
  await a.page.locator('#add').click();
  await sleep(500);
  await show('visible');
  await sleep(500);
  await addNote(a, sb, 2);
  await expect(box(sb)).not.toHaveValue(/\n3\. /);

  // Settings ends the recording: the steps stay as recorded, and nothing is asked of the model.
  await sb.getByRole('button', { name: 'Settings', exact: true }).click();
  await sb.getByRole('button', { name: 'Back to conversation' }).click();
  await expect(sb.getByRole('button', { name: 'Record steps' })).toBeEnabled();
  await expect(sb.getByText('Recording stopped. The steps are as recorded.')).toBeVisible();
  await expect(box(sb)).not.toHaveAttribute('readonly');
  await a.page.locator('#add').click();
  await sleep(300);
  await expect(box(sb)).not.toHaveValue(/\n3\. /);
  expect(stub!.requests).toHaveLength(0);

  // Too long for the worker: said here, and nothing can be sent.
  const kept = await box(sb).inputValue();
  await box(sb).fill(`${'x'.repeat(20_001)}${kept}`);
  await expect(sb.getByText('This message is too long to send. Shorten it.')).toBeVisible();
  await expect(sb.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
  await box(sb).fill(`Do it for all.${kept}`);

  // The message carries the recording: the first report of many left pauses for the user (section 5).
  stub!.script(callTool('update_progress', { done: 1, total: 10, note: 'first' }));
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sb.getByRole('heading', { name: 'Check the first one' })).toBeVisible({ timeout: 20_000 });
  await expect(sb.getByRole('button', { name: /^(Stop the task before recording\.)$/ })).toBeDisabled();
});

test('J38b sending while the steps are tidied sends them as recorded, and a task on another tab does not stop the tidy-up', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await addNote(a, sb, 1);
  const recorded = `Recorded steps, starting at ${fixtureUrl('routine.html')}:\n1. Click button "Add note"`;
  const b = await tab(ext, 'user-tab.html');
  const other = await sidebarWindow(ext, b.tabId);
  const tidy = hold(TIDIED);
  await press(sb, 'Done');
  await expect.poll(() => tidy.request()).toBeDefined();
  const running = hold('Done.');
  await startTask(other, 'Look at this page.');
  await expect(sb.getByRole('button', { name: 'Another task is running. Stop it before recording.' })).toBeDisabled();
  tidy.release();
  await expect(box(sb)).toHaveValue(`\n${TIDIED}`);
  running.release();
  await expect(statusOf(other)).toHaveText(/Idle/, { timeout: 30_000 });

  await box(sb).fill('');
  await record(sb);
  await addNote(a, sb, 1);
  const late = hold(TIDIED);
  await press(sb, 'Done');
  await expect.poll(() => late.request()).toBeDefined();
  const task = hold('Done.');
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(() => task.request()).toBeDefined();
  expect(userTexts(task.request()!)[0]).toContain(recorded);
  late.release();
  task.release();
  await expect(statusOf(sb)).toHaveText(/Idle/, { timeout: 30_000 });
  await expect(box(sb)).toHaveValue('');
  await expect(sb.getByText(TIDYING)).toHaveCount(0);
});

test('J39 a page that does not answer: Cancel and Done work at once, and a failed start leaves the text', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await box(sb).fill('Keep me.');
  const dialog = a.page.waitForEvent('dialog');
  await a.page.evaluate(() => void setTimeout(() => alert('in the way')));
  const shown = await dialog;

  await press(sb, 'Record steps');
  await expect(sb.getByText('Starting to record…')).toBeVisible();
  await press(sb, 'Cancel');
  await expect(box(sb)).toHaveValue('Keep me.');
  await expect(box(sb)).not.toHaveAttribute('readonly');

  // Record is there again at once, though the worker is still waiting for the page to let go.
  await expect(sb.getByRole('button', { name: 'Record steps' })).toBeEnabled({ timeout: 1_000 });

  // The start fails: the reason is shown, the text is untouched, and the focus moves off the button that went.
  await press(sb, 'Record steps');
  await expect(sb.getByRole('alert')).toContainText('The page did not answer.', { timeout: 20_000 });
  await expect(box(sb)).toHaveValue('Keep me.');
  await expect(box(sb)).toBeFocused();

  await press(sb, 'Record steps');
  await press(sb, 'Done');
  await expect(box(sb)).toHaveValue('Keep me.');
  await expect(box(sb)).toBeFocused();
  await shown.accept();
  await expect(sb.getByRole('button', { name: 'Record steps' })).toBeEnabled();
  expect(stub!.requests).toHaveLength(0);
});

test('J39b a recording that ends by itself keeps its steps, and so does a restarted worker', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await addNote(a, sb, 1);
  // The browser ends the debugger session when the tab goes where no extension may follow.
  await a.page.goto('chrome://version');
  await expect(box(sb)).not.toHaveAttribute('readonly', { timeout: 10_000 });
  await expect(box(sb)).toHaveValue(/1\. Click button "Add note"/);
  await expect(sb.getByText('Recording stopped. The steps are as recorded.')).toBeVisible();
  const first = await box(sb).inputValue();

  await a.page.goto(fixtureUrl('routine.html'));
  await record(sb);
  await addNote(a, sb, 1);
  const both = await box(sb).inputValue();
  expect(both.startsWith(first)).toBe(true);
  // The sidebar reconnects to a worker that knows nothing of the recording, and lets go of the tab it was left with.
  expect(await attached(ext, a.tabId)).toBe(true);
  await restartWorker(ext);
  await expect.poll(() => attached(ext, a.tabId)).toBe(false);
  await expect(box(sb)).not.toHaveAttribute('readonly', { timeout: 20_000 });
  await expect(box(sb)).toHaveValue(both);
  await expect(sb.getByText('Recording stopped. The steps are as recorded.')).toBeVisible();
  expect(stub!.requests).toHaveLength(0);
  await record(sb); // and the tab can be recorded again
  await press(sb, 'Cancel');
  await expect(box(sb)).toHaveValue(both);
});

test('J39c a long recording of 4,500 characters is shown whole, scrolled to its newest step, and tidied', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await a.page.evaluate(() => {
    for (let i = 0; i < 60; i++) {
      const b = document.createElement('button');
      b.id = `long-${i}`;
      b.textContent = `Long ${i} ${'n'.repeat(70)}`;
      document.body.append(b);
    }
  });
  await record(sb);
  for (let i = 0; i < 52; i++) await a.page.locator(`#long-${i}`).click();
  await expect(box(sb)).toHaveValue(/\(Later steps were left out: the recording is too long\.\)$/, { timeout: 15_000 });
  expect(await box(sb).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  const recorded = await box(sb).inputValue();
  expect(recorded.length).toBeGreaterThan(4_300);
  expect(recorded.length).toBeLessThanOrEqual(4_500);
  stub!.script(done('Goal: press the buttons.\n1. Click the buttons'));
  await press(sb, 'Done');
  await expect(box(sb)).toHaveValue('\nGoal: press the buttons.\n1. Click the buttons\n(Later steps were left out: the recording is too long.)');
});

/**
 * The sidebar with its commands watched: `starts()` lists the `recorded` mark of every start it sent. While `refuse` is
 * on, a start reaches the worker with a model ID it refuses, so nothing runs and the box gets its text back.
 */
async function watchStarts(sb: Page) {
  await sb.addInitScript(() => {
    const w = window as unknown as { __starts: unknown[]; __refuse: boolean };
    w.__starts = [];
    w.__refuse = true;
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = ((info: Parameters<typeof chrome.runtime.connect>[1]) => {
      const port = connect(info!);
      const post = port.postMessage.bind(port);
      port.postMessage = (m: any) => {
        if (m.type !== 'start') return post(m);
        w.__starts.push(m.recorded ?? false);
        post(w.__refuse ? { ...m, modelId: 'refused' } : m);
      };
      return port;
    }) as typeof chrome.runtime.connect;
  });
  await sb.reload();
  await expect(sb.getByRole('button', { name: 'Record steps' })).toBeEnabled({ timeout: 10_000 });
  return {
    starts: () => sb.evaluate(() => (window as any).__starts as boolean[]),
    accept: () => sb.evaluate(() => void ((window as any).__refuse = false)),
  };
}

/** Press Start and give back the mark it was sent with; a refused one has put the text back when this returns. */
async function sentMark(sb: Page, watched: Awaited<ReturnType<typeof watchStarts>>): Promise<boolean> {
  const before = (await watched.starts()).length;
  const text = await box(sb).inputValue();
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(async () => (await watched.starts()).length).toBe(before + 1);
  await expect(box(sb)).toHaveValue(text.trim());
  return (await watched.starts()).at(-1)!;
}

test('J40 steps that come back into the box are still sent as a recording', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  const watched = await watchStarts(sb);
  const key = (k: string) => sb.keyboard.press(`ControlOrMeta+${k}`);
  /** A recording whose tidy-up fails: its steps stay as recorded, and can be undone to. */
  const recordOne = async () => {
    await record(sb);
    await addNote(a, sb, 1);
    stub!.script(400);
    await press(sb, 'Done');
    await expect(sb.getByText('The steps couldn’t be tidied up')).toBeVisible({ timeout: 15_000 });
  };

  // A cancelled recording leaves nothing behind: the same line typed by hand is the user's own.
  await record(sb);
  await addNote(a, sb, 1);
  await press(sb, 'Cancel');
  await box(sb).fill('1. Click button "Add note"');
  expect(await sentMark(sb, watched)).toBe(false);
  await box(sb).fill('');

  await recordOne();
  await box(sb).focus();
  await key('a');
  await key('x');
  await expect(box(sb)).toHaveValue('');
  await key('v');
  expect(await sentMark(sb, watched)).toBe(true);
  expect(await sentMark(sb, watched)).toBe(true); // the refused send put it all back, mark included

  await key('a');
  await sb.keyboard.press('Backspace');
  await key('z');
  await expect(box(sb)).toHaveValue(/Add note/);
  expect(await sentMark(sb, watched)).toBe(true);

  // Cancel takes its own steps away, and the older ones stay marked.
  await record(sb);
  await addNote(a, sb, 1);
  await press(sb, 'Cancel');
  expect(await sentMark(sb, watched)).toBe(true);

  // Emptied, with text of the user's own: unmarked.
  await box(sb).fill('');
  await box(sb).fill('Something else.\n1. My own step');
  expect(await sentMark(sb, watched)).toBe(false);

  // An edited step no longer reads as recorded, and is still marked.
  await box(sb).fill('');
  await recordOne();
  await box(sb).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await box(sb).focus();
  await sb.keyboard.type(' twice');
  await expect(box(sb)).toHaveValue(/Add note" twice$/);
  expect(await sentMark(sb, watched)).toBe(true);

  // Sent, then brought back into the emptied box by pasting. (Undo there reaches an older, edited text, not this one.)
  await box(sb).fill('');
  await recordOne();
  await box(sb).focus();
  await key('a');
  await key('c');
  await watched.accept();
  stub!.script(done('ok'));
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(box(sb)).toHaveValue('');
  await expect(statusOf(sb)).toHaveText(/Idle/, { timeout: 30_000 });
  await box(sb).focus();
  await key('v');
  await expect(box(sb)).toHaveValue(/Add note"$/);
  // A word only this message holds, on a line of its own: the routine of the first send already names the step.
  await box(sb).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await sb.keyboard.type('zebra');
  await sb.keyboard.press('Shift+Enter');
  stub!.script(done('ok'));
  await sb.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(box(sb)).toHaveValue('');
  // The follow-up is a `message`: its mark shows in what the session keeps of it (section 5).
  await expect.poll(async () => (await sessionOf(ext, a.tabId)).routine).toContain('zebra');
});

test('J41 a tidied text that arrives out of sight waits, and can be undone', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  const recorded = `Recorded steps, starting at ${fixtureUrl('routine.html')}:\n1. Click button "Add note"`;
  const show = (state: 'hidden' | 'visible') =>
    sb.evaluate((state) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  const away = {
    'another view': [() => sb.getByRole('button', { name: 'Settings', exact: true }).click(), () => sb.getByRole('button', { name: 'Back to conversation' }).click()],
    'a hidden page': [() => show('hidden'), () => show('visible')],
  };
  for (const [leave, back] of Object.values(away)) {
    await box(sb).fill('');
    await record(sb);
    await addNote(a, sb, 1);
    const tidy = hold(TIDIED);
    await press(sb, 'Done');
    await expect.poll(() => tidy.request()).toBeDefined();
    await leave!();
    tidy.release();
    await sleep(1_000);
    await expect(box(sb)).toHaveValue(`\n${recorded}`);
    await back!();
    await expect(box(sb)).toHaveValue(`\n${TIDIED}`);
    await box(sb).focus();
    await sb.keyboard.press('ControlOrMeta+z');
    await expect(box(sb)).toHaveValue(`\n${recorded}`);
  }
});

test('J42 the same actions recorded twice: the tidy text replaces the new steps, below the ones kept as recorded', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  const recorded = `Recorded steps, starting at ${fixtureUrl('routine.html')}:\n1. Click button "Add note"`;
  for (const reply of [400, TIDIED] as const) {
    await record(sb);
    await addNote(a, sb, 1);
    stub!.script(typeof reply === 'number' ? reply : done(reply));
    await press(sb, 'Done');
    await expect(sb.getByText(TIDYING)).toHaveCount(0, { timeout: 15_000 });
  }
  await expect(box(sb)).toHaveValue(`\n${recorded}\n\n${TIDIED}`);
  await expect(sb.getByText('You changed the steps')).toHaveCount(0);
});

// Over another tab (Edge keeps one sidebar per window): an ordinary page never is, so the page is told it is not one.
test('J43 a sidebar shown over another tab takes no steps and holds the tidy text until it is back', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await sb.evaluate(() => void (chrome.tabs.getCurrent = (async () => undefined) as typeof chrome.tabs.getCurrent));
  const notice = sb.getByRole('heading', { name: 'This sidebar belongs to another tab' });
  const windowId = await ext.sw.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, a.tabId);
  const cover = () => ext.sw.evaluate(async (windowId) => (await chrome.tabs.create({ windowId, url: 'about:blank', active: true })).id!, windowId);
  const uncover = async (id: number) => {
    await ext.sw.evaluate((id) => chrome.tabs.remove(id), id);
    await ext.sw.evaluate((id) => chrome.tabs.update(id, { active: true }), a.tabId);
    await expect(notice).toHaveCount(0);
  };

  await record(sb);
  await addNote(a, sb, 1);
  let other = await cover();
  await expect(notice).toBeVisible();
  await sleep(500);
  await a.page.locator('#add').click();
  await sleep(500);
  await uncover(other);
  await sleep(500);
  await addNote(a, sb, 2);
  // Events arrive in order: once a later action is a step, anything taken while covered would be in the box too.
  await a.page.locator('#company').click();
  await a.page.keyboard.type('after');
  await a.page.keyboard.press('Enter');
  await expect(box(sb)).toHaveValue(/Press Enter/);
  expect((await box(sb).inputValue()).match(/Click button "Add note"/g)).toHaveLength(2);

  const recorded = await box(sb).inputValue();
  const tidy = hold(TIDIED);
  await press(sb, 'Done');
  await expect.poll(() => tidy.request()).toBeDefined();
  other = await cover();
  await expect(notice).toBeVisible();
  tidy.release();
  await sleep(1_000);
  await expect(box(sb)).toHaveValue(recorded);
  await uncover(other);
  await expect(box(sb)).toHaveValue(`\n${TIDIED}`);
  await box(sb).focus();
  await sb.keyboard.press('ControlOrMeta+z');
  await expect(box(sb)).toHaveValue(recorded);
});

// --- Repeating a recording (record and repeat §5) -------------------------------------------------------------------

/** How often each row of entries.html was saved. */
const saves = (page: Page) => page.locator('#orders tbody tr').evaluateAll((rows) => rows.map((r) => Number((r as HTMLElement).dataset.saves)));
// CSS selectors: the role and label ones trip over the fixture's form with fields named like DOM properties.
const openFirstOrder = (a: Tab) => a.page.locator('#orders tbody tr:first-child td:first-child').click();

// J44 — the whole feature: one order is changed by hand while recording, the tidied steps are sent "for every contact",
// and the scripted model does the 30 rows from what it is sent: the values from the recording, the next row from the
// page. It reports each one, so the first-entry card comes up after the first, and 6 requests a row pass the request
// limit, so the conversation is compacted on the way.
test('J44 one recorded change is repeated on all 30 rows, each once, with the first checked and across a compaction', async ({ ext }) => {
  const a = await tab(ext, 'entries.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await openFirstOrder(a);
  await a.page.locator('#status').click();
  await a.page.keyboard.type('Paid');
  await a.page.locator('#edit button').click();
  await expect(box(sb)).toHaveValue(/1\. Click "ORD-101" \(row 1, "ORD-101", table "Orders"\)\n2\. Type "Paid" in "Status"\n3\. Click button "Save"/);
  stub!.script((req) => {
    const steps = userTexts(req)[0]!.split('\n').filter((l) => /^\d+\. /.test(l));
    return done(['Goal: change an order.', 'For each order:', ...steps, 'Changes each time: the order.'].join('\n'));
  });
  await press(sb, 'Done');
  await expect(box(sb)).toHaveValue(/For each order:/);
  await sb.keyboard.type('Do this for every contact.');
  await a.page.reload(); // the hand-made change is gone: every row is the agent's to do

  let summaries = 0;
  let reported = 0;
  const model = (req: ModelRequest) => {
    if (isSummaryRequest(req)) {
      summaries++;
      return done('The orders that already show the new status are verified. Carry on with the first that does not.');
    }
    const task = userTexts(req)[0]!;
    expect(task).toContain('Do this for every contact.');
    const [, value, field] = /Type "([^"]*)" in "([^"]*)"/.exec(task)!;
    const button = /Click button "([^"]*)"/.exec(task)![1];
    const look = () => callTool('inspect_page', {});
    const read = () => callTool('extract', { ref: ref(req, /table "Orders"/) });
    // At the start, and after a compaction, the last word is the host's: look before anything else.
    if (req.body.prompt.at(-1)!.role === 'user') return look();
    const results = toolResults(req);
    switch (results.at(-1)!.toolName) {
      case 'inspect_page':
        return snapshotText(req).includes(`textbox "${field}"`) ? callTool('fill', { ref: ref(req, new RegExp(`textbox "${field}"`)), value }) : read();
      case 'fill':
        return callTool('click', { ref: ref(req, new RegExp(`button "${button}"`)) });
      case 'click':
        return lastOutcome(req)!.summary.includes('text match') ? look() : read();
      case 'finish':
        return done();
    }
    // After a read or a report: what the page showed last says which rows are left.
    const table = lastOutcome({ ...req, body: { prompt: [{ role: 'tool', content: [results.findLast((r) => r.toolName === 'extract')] }] } })!.data.text as string;
    const rows = [...table.matchAll(/(ORD-\d+)\s+Customer \d+\s+(\w+)/g)];
    expect(rows).toHaveLength(30);
    const changed = rows.filter((r) => r[2] === value).length;
    const next = rows.find((r) => r[2] !== value)?.[1];
    const click = () => callTool('click', { ref: ref(req, /table "Orders"/), text: next });
    if (changed > reported) {
      reported = changed;
      const report = callTool('update_progress', { done: changed, total: 30, note: `Changed ${changed}.` });
      // The first time the model carries on in the same response, as a real one may: the card has to hold that click.
      return changed === 1 ? [report[0]!, ...click()] : report;
    }
    return next ? click() : callTool('finish', { status: 'success', summary: 'Changed every order.', evidence: 'All 30 rows show Paid.' });
  };
  stub!.script(...Array.from({ length: 260 }, () => model));
  await sb.getByRole('button', { name: 'Start', exact: true }).click();

  const c = card(sb);
  await expect(c.getByRole('heading', { name: 'Check the first one' })).toBeVisible({ timeout: 30_000 });
  stub!.rethrow();
  await expect(c).toContainText('1 of 30');
  const asked = stub!.requests.length;
  await sleep(500); // nothing to wait for: this is the time a held click would have had to go out
  expect(await saves(a.page)).toEqual([1, ...Array(29).fill(0)]);
  await expect(a.page.locator('body')).toHaveAttribute('data-opens', '1');
  expect(stub!.requests).toHaveLength(asked);
  await c.getByRole('button', { name: 'Continue' }).click();

  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 90_000 });
  stub!.rethrow();
  expect(await saves(a.page)).toEqual(Array(30).fill(1));
  await expect(a.page.locator('body')).toHaveAttribute('data-opens', '30');
  expect(summaries).toBeGreaterThanOrEqual(1);
  await openSteps(sb);
  await expect(activityLog(sb).getByText(COMPACTED).first()).toBeVisible();
});

// J45 — the backstop: a message with a recording, and a model that never says how far it is.
test('J45 a model that never reports is paused after 30 actions, and Stop ends the task there', async ({ ext }) => {
  const a = await tab(ext, 'entries.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await openFirstOrder(a);
  await expect(box(sb)).toHaveValue(/1\. Click "ORD-101"/);
  stub!.script(400); // the steps stay as recorded
  await press(sb, 'Done');
  await expect(sb.getByText('The steps couldn’t be tidied up')).toBeVisible({ timeout: 15_000 });
  await a.page.reload();

  let n = 0;
  let table = '';
  const model = () => callTool('click', { ref: table, text: `ORD-${101 + (n++ % 30)}` });
  stub!.script(
    callTool('inspect_page', {}),
    (req) => {
      table = ref(req, /table "Orders"/);
      return model();
    },
    ...Array.from({ length: 40 }, () => model),
  );
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
  const c = card(sb);
  await expect(c).toContainText('30 steps without saying how far it is', { timeout: 40_000 });
  stub!.rethrow();
  await expect(a.page.locator('body')).toHaveAttribute('data-opens', '30');
  await c.getByRole('button', { name: 'Stop task' }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/);
  await expect(a.page.locator('body')).toHaveAttribute('data-opens', '30'); // the 31st click never went out
  expect(n).toBe(31);
});

// J46 — Resume: a new conversation cuts the earlier messages short, but gets the recording whole, and checks its first
// entry once more.
test('J46 Stop and Resume after a recording sent as a follow-up: the model still gets all of it', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  stub!.script(done('Looked.'));
  await startTask(sb, 'Look at this page.');
  await expect(sb.getByText('Looked.')).toBeVisible({ timeout: 30_000 });
  await expect(statusOf(sb)).toHaveText(/Idle/);
  await record(sb);
  await addNote(a, sb, 1);
  await a.page.locator('#company').click();
  await a.page.keyboard.type('Acme');
  await expect(box(sb)).toHaveValue(/2\. Type "Acme" in "Company"/);
  stub!.script(400);
  await press(sb, 'Done');
  await expect(sb.getByText('The steps couldn’t be tidied up')).toBeVisible({ timeout: 15_000 });
  await sb.keyboard.type('Do this for every company I named before, one at a time, check each one before you go on, leave the archived ones as they are, and tell me at the end which ones you skipped and why you did.');
  const message = (await box(sb).inputValue()).trim();
  expect(message.length).toBeGreaterThan(280); // more than the summary of earlier work keeps of a later message

  // The first entry is checked, then the task is stopped with the next request on its way.
  const first = card(sb).getByRole('heading', { name: 'Check the first one' });
  stub!.script(callTool('update_progress', { done: 1, total: 10, note: 'first' }));
  const running = hold('Too late.');
  await sb.getByRole('button', { name: 'Send', exact: true }).click();
  await card(sb).getByRole('button', { name: 'Continue' }).click();
  await expect.poll(() => running.request()).toBeDefined();
  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  running.release();

  let resumed: ModelRequest | undefined;
  stub!.script((req) => {
    resumed = req;
    return callTool('update_progress', { done: 1, total: 10, note: 'first' });
  });
  await sb.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(first).toBeVisible({ timeout: 30_000 });
  const system = resumed!.body.prompt.find((m) => m.role === 'system')!.content as string;
  expect(system).toContain(`<routine>\n${message}\n</routine>`);
  await card(sb).getByRole('button', { name: 'Stop task' }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/);
});

// Final review: the box is kept, out of sight, while its provider has no key; what is in it stays, and a recording ends
// with its steps as it does when the chat view is left.
test('J47 picking a provider without a key loses neither a typed draft nor a recording', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  const toKeyless = async () => {
    await openProviderMenu(sb, 'openrouter');
    await expect.poll(() => menuRows(sb)).not.toHaveLength(0);
    await sb.locator('.model-menu button:not(.model-back):not(.model-retry)').first().click();
    await expect(sb.getByLabel('OpenRouter API key')).toBeVisible();
    await expect(box(sb)).toBeHidden();
  };
  const back = async () => {
    await sb.locator('#setup-model').click();
    await sb.locator('.model-menu button.model-back').click();
    await sb.locator('.model-menu button').filter({ hasText: 'Vercel AI Gateway' }).click();
    await sb.locator('.model-menu button:not(.model-back):not(.model-retry)').first().click();
    await expect(box(sb)).toBeVisible();
    await expect(box(sb)).toBeFocused();
  };
  try {
    await box(sb).fill('A half-typed draft');
    await toKeyless();
    await back();
    await expect(box(sb)).toHaveValue('A half-typed draft');

    await record(sb);
    await addNote(a, sb, 1);
    await toKeyless();
    await expect.poll(() => attached(ext, a.tabId)).toBe(false);
    await back();
    await expect(box(sb)).toHaveValue(`A half-typed draft\n\nRecorded steps, starting at ${fixtureUrl('routine.html')}:\n1. Click button "Add note"`);
    await expect(box(sb)).not.toHaveAttribute('readonly');
    await expect(sb.getByText('Recording stopped. The steps are as recorded.')).toBeVisible();
    expect(stub!.requests).toHaveLength(0);
  } finally {
    await ext.sw.evaluate(async () => {
      const p = (await chrome.storage.local.get('prefs')).prefs as Record<string, unknown> | undefined;
      await chrome.storage.local.set({ prefs: { ...p, lastModelId: null } });
    });
  }
});

test('J48 steps left in the box and sent with Resume are kept as the routine', async ({ ext }) => {
  const a = await tab(ext, 'routine.html');
  const sb = await sidebarWindow(ext, a.tabId);
  await record(sb);
  await addNote(a, sb, 1);
  stub!.script(400);
  await press(sb, 'Done');
  await expect(sb.getByText('The steps couldn’t be tidied up')).toBeVisible({ timeout: 15_000 });
  // A task begins and is stopped with the steps still in the box, which now guides its Resume.
  const running = hold('Too late.');
  await sendRaw(sb, a.tabId, { id: 'j48', type: 'start', tabId: a.tabId, task: 'Look.', modelId: 'openai/gpt-6.1-sol' });
  await expect.poll(() => running.request()).toBeDefined();
  await sb.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  running.release();
  stub!.script(done('ok'));
  await sb.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect.poll(async () => (await sessionOf(ext, a.tabId)).routine).toContain('Add note');
});

// J49–J55 — spec §14: a glow around the page the agent works in, for a user looking at that tab.
const WORKING = 'rgb(26, 115, 232)';
const WAITING = 'rgb(217, 48, 37)';

/** The colours of the glows on a page as the browser paints them: none, or exactly one. The page itself can't tell. */
async function glowOn(p: Page): Promise<string[]> {
  const cdp = await p.context().newCDPSession(p);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    type Node = { nodeId: number; children?: Node[]; shadowRoots?: (Node & { shadowRootType?: string })[] };
    const closed = (n: Node): Node[] => [
      ...(n.shadowRoots ?? []).filter((r) => r.shadowRootType === 'closed').flatMap((r) => r.children ?? []),
      ...(n.children ?? []).flatMap(closed),
    ];
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const colours: string[] = [];
    for (const n of closed(root as Node)) {
      // Refused when the node went away since the look above.
      const style = await cdp.send('CSS.getComputedStyleForNode', { nodeId: n.nodeId }).catch(() => null);
      const colour = /rgb\([^)]*\)/.exec(style?.computedStyle.find((c) => c.name === 'box-shadow')?.value ?? '')?.[0];
      if (colour) colours.push(colour);
    }
    return colours;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** One pixel of an image at (x, y); negative counts from the far edge. */
const pixel = (p: Page, type: string, data: string, x: number, y: number) =>
  p.evaluate(
    async ([type, data, x, y]) => {
      const img = new Image();
      img.src = `data:${type};base64,${data}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(x < 0 ? img.width + x : x, y < 0 ? img.height + y : y, 1, 1).data).slice(0, 3);
    },
    [type, data, x, y] as const,
  );

test('J49 the task tab glows while the agent works, changes colour while it waits for the user, and stops with the task', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const [first, moved] = [gate(), gate()];
  let read = '';
  stub!.script(
    async () => {
      await first.wait;
      return callTool('inspect_page', { mode: 'full' });
    },
    (req) => {
      read = snapshotText(req);
      return callTool('navigate', { url: fixtureUrl('table.html') });
    },
    async () => {
      await moved.wait;
      return callTool('request_user_input', { kind: 'information', question: 'Which product?', reason: 'The page lists several.' });
    },
    () => callTool('finish', { status: 'success', summary: 'Found it.', evidence: 'Products table' }),
    done(),
  );
  expect(await glowOn(a.page)).toEqual([]);
  await startTask(sb, 'Find the product.');
  const b = track(await userTab(ext));
  await stub!.waitForRequests(1);
  await sleep(2_500);
  expect(await a.page.locator('body > aside').count()).toBe(0); // nobody looks at the task tab: nothing is added to it
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([WORKING]);
  await b.page.bringToFront();
  await expect.poll(() => a.page.locator('body > aside').count(), { timeout: 1_500 }).toBe(0);
  expect(await glowOn(b.page)).toEqual([]); // the user's own tab is left alone
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([WORKING]);

  // It never takes a click, and assistive technology never hears of it.
  expect(await a.page.evaluate(() => document.elementsFromPoint(3, 3).map((e) => e.localName))).not.toContain('aside');
  await expect(a.page.locator('body > aside')).toHaveAttribute('aria-hidden', 'true');

  first.release();
  await expect(a.page).toHaveURL(/table\.html/, { timeout: 15_000 });
  expect(read).toContain('Contact form');
  expect(read).not.toMatch(/complementary|glow/i); // what the agent reads is the page
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]); // back on the new page

  moved.release();
  await expect(card(sb)).toContainText('Which product?', { timeout: 15_000 });
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([WAITING]);

  await goTo(sb);
  await card(sb).getByRole('textbox').fill('The first one');
  await card(sb).getByRole('button', { name: 'Send answer' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
  await a.page.bringToFront();
  await sleep(2_500);
  expect(await glowOn(a.page)).toEqual([]);
});

test('J50 a screenshot for the model leaves the glow out; the user sees it before and after', async ({ ext }) => {
  const a = await tab(ext, 'capture.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  // On Linux and Windows a scrollbar takes the right edge of the window; the glow stands inside it.
  await a.page.evaluate(() => void (document.documentElement.style.overflow = 'hidden'));
  const [look, end] = [gate(), gate()];
  let shot: ModelRequest | undefined;
  stub!.script(
    async () => {
      await look.wait;
      return callTool('capture_page', {});
    },
    async (req) => {
      shot = req;
      await end.wait;
      return callTool('finish', { status: 'success', summary: 'The page is red.', evidence: 'Screenshot of the task tab.' });
    },
    done(),
  );
  await startTask(sb, 'What colour is the task page?');
  await a.page.bringToFront(); // the user is looking at the task tab
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]);
  const seen = (await a.page.screenshot()).toString('base64');
  for (const [x, y] of [[1, 100], [-2, 100], [100, 1], [100, -2]] as const) {
    const [r, , bl] = await pixel(sb, 'image/png', seen, x, y);
    expect(bl, `blue at the edge the user sees (${x}, ${y})`).toBeGreaterThan(r!);
  }

  look.release();
  await expect.poll(() => shot, { timeout: 20_000 }).toBeDefined();
  const jpeg = /"(\/9j\/[A-Za-z0-9+/=]+)"/.exec(shot!.raw)![1]!;
  for (const [x, y] of [[1, 100], [-2, 100], [100, 1], [100, -2]] as const) {
    const [r, g, bl] = await pixel(sb, 'image/jpeg', jpeg, x, y);
    expect(r, `the page's own red at (${x}, ${y})`).toBeGreaterThan(200);
    expect(Math.max(g!, bl!)).toBeLessThan(60);
  }
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([WORKING]);
  end.release();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
});

test('J51 the glow follows the agent into a helper tab and back', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const [there, back] = [gate(), gate()];
  stub!.script(
    callTool('open_tab', { url: fixtureUrl('table.html') }),
    async () => {
      await there.wait;
      return callTool('switch_tab', { tab: a.tabId });
    },
    async () => {
      await back.wait;
      return callTool('finish', { status: 'success', summary: 'Checked it.', evidence: 'Products table' });
    },
    done(),
  );
  await startTask(sb, 'Look up the products in another tab.');
  await stub!.waitForRequests(2);
  const helper = track(ext.context.pages().find((p) => p.url().includes('table.html'))!);
  await helper.bringToFront();
  await expect.poll(() => glowOn(helper), { timeout: 1_500 }).toEqual([WORKING]);
  await a.page.bringToFront();
  await sleep(2_500);
  expect(await glowOn(a.page)).toEqual([]); // the agent is not in this one now
  there.release();
  await stub!.waitForRequests(3);
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([WORKING]);
  await helper.bringToFront();
  await sleep(2_500);
  expect(await glowOn(helper)).toEqual([]);
  back.release();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
});

test('J52 a glow whose agent is gone without a word fades by itself; Stop removes it at once', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const late = hold('Too late.');
  await startTask(sb, 'Look at the form.');
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]);
  // A framework that renders the whole document (React 18) rebuilds the page, typed text and all, over an extra root node.
  expect(await a.page.evaluate(() => [...document.documentElement.children].map((e) => e.localName))).toEqual(['head', 'body']);
  // A high-contrast theme and a page that moves its body leave it where it was.
  await a.page.emulateMedia({ forcedColors: 'active' });
  expect(await glowOn(a.page)).toEqual([WORKING]);
  await a.page.emulateMedia({ forcedColors: null });
  const [box, view] = await a.page.evaluate(() => {
    document.body.style.cssText = 'transform: translate(40px, 40px); height: 3000px';
    const r = document.querySelector('body > aside')!.getBoundingClientRect();
    return [[r.x, r.y, r.width, r.height], [0, 0, document.documentElement.clientWidth, document.documentElement.clientHeight]];
  });
  expect(box).toEqual(view);
  // A page may watch its own document: keeping the glow up must not wake it.
  await a.page.evaluate(() => {
    const w = window as unknown as { __changes: number };
    w.__changes = 0;
    new MutationObserver((all) => (w.__changes += all.length)).observe(document, { subtree: true, childList: true, attributes: true });
  });
  await sleep(6_000); // longer than a glow lives on its own: the agent keeps it up
  expect(await glowOn(a.page)).toEqual([WORKING]);
  expect(await a.page.evaluate(() => (window as unknown as { __changes: number }).__changes)).toBe(0);

  // Clicked without leaving the tab, as in the real sidebar beside it.
  await sb.getByRole('button', { name: 'Stop', exact: true }).evaluate((el) => (el as HTMLElement).click());
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([]); // the model request is still open
  late.release();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });

  const again = hold('Too late.');
  await goTo(sb);
  await sb.getByRole('button', { name: 'Resume', exact: true }).click();
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]);
  // The connection drops with nobody told, as when the browser replaces the worker.
  await ext.sw.evaluate((tabId) => chrome.debugger.detach({ tabId }), a.tabId);
  await expect.poll(() => glowOn(a.page), { timeout: 8_000 }).toEqual([]);
  again.release();
});

test('J53 a new run on a page that still has the glow of a lost one shows one glow', async ({ ext }) => {
  const a = await tab(ext, 'form.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const late = hold('Too late.');
  await startTask(sb, 'Look at the form.');
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]);
  await ext.sw.evaluate((tabId) => chrome.debugger.detach({ tabId }), a.tabId);
  const click = (name: string) => sb.getByRole('button', { name, exact: true }).evaluate((el) => (el as HTMLElement).click());
  await click('Stop');
  late.release();
  await expect(statusOf(sb)).toHaveText(/Stopped/, { timeout: 20_000 });
  expect(await glowOn(a.page)).toEqual([WORKING]); // nobody could tell the page
  const again = hold('Done.');
  await click('Resume');
  await expect.poll(() => again.request(), { timeout: 10_000 }).toBeDefined();
  expect(await glowOn(a.page)).toEqual([WORKING]);
  again.release();
  await expect(statusOf(sb)).toHaveText(/Idle/, { timeout: 20_000 });
  expect(await glowOn(a.page)).toEqual([]);
});

// Security review: taken off for a screenshot in plain sight, the glow told the page when the model looks, so a hostile
// page could show the model something the user never sees.
test('J54 a page cannot tell from the glow when the agent takes a screenshot or waits for the user', async ({ ext }) => {
  const a = await tab(ext, 'capture.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const look = gate();
  let shot: ModelRequest | undefined;
  stub!.script(
    async () => {
      await look.wait;
      return callTool('capture_page', {});
    },
    (req) => {
      shot = req;
      return callTool('request_user_input', { kind: 'information', question: 'Which colour?', reason: 'There are two.' });
    },
    () => callTool('finish', { status: 'success', summary: 'Red.', evidence: 'Screenshot' }),
    done(),
  );
  await startTask(sb, 'What colour is the task page?');
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]);
  // Everything a page can see of an element that is not its own: changes, attributes, styles, size, shadow root.
  const visible = () =>
    a.page.evaluate(() => {
      const el = document.body.lastElementChild!;
      const css = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return JSON.stringify([el.outerHTML, [...css].map((k) => css.getPropertyValue(k)), r.width, r.height, el.childNodes.length, el.shadowRoot === null]);
    });
  await a.page.evaluate(() => {
    const w = window as unknown as { __seen: string[] };
    w.__seen = [];
    new MutationObserver((all) => w.__seen.push(...all.map((m) => m.type))).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  const before = await visible();
  look.release();
  await expect(card(sb)).toContainText('Which colour?', { timeout: 20_000 });
  expect(shot!.raw).toMatch(/"\/9j\//); // a screenshot was taken
  await expect.poll(() => glowOn(a.page), { timeout: 1_500 }).toEqual([WAITING]);
  expect(await a.page.evaluate(() => (window as unknown as { __seen: string[] }).__seen)).toEqual([]);
  expect(await visible()).toBe(before);
  await goTo(sb);
  await card(sb).getByRole('textbox').fill('Red');
  await card(sb).getByRole('button', { name: 'Send answer' }).click();
  await expect(statusOf(sb)).toHaveText(/Completed/, { timeout: 20_000 });
  stub!.rethrow();
});

// Security review: a page that takes the glow out itself must learn nothing from when it comes back.
test('J55 a page that keeps removing the glow gets it back on a steady beat, whatever the agent does', async ({ ext }) => {
  const a = await tab(ext, 'capture.html');
  const sb = track(await sidebarFor(ext, a.tabId));
  await ensureReady(sb);
  const look = gate();
  stub!.script(
    async () => {
      await look.wait;
      return callTool('capture_page', {});
    },
    () => callTool('request_user_input', { kind: 'information', question: 'Which colour?', reason: 'There are two.' }),
    done(),
  );
  await startTask(sb, 'What colour is the task page?');
  await a.page.bringToFront();
  await expect.poll(() => glowOn(a.page), { timeout: 10_000 }).toEqual([WORKING]);
  await a.page.evaluate(() => {
    const w = window as unknown as { __back: number[] };
    w.__back = [];
    new MutationObserver((all) => {
      for (const n of all.flatMap((m) => [...m.addedNodes])) {
        w.__back.push(performance.now());
        (n as Element).remove();
      }
    }).observe(document.body, { childList: true });
    document.querySelector('body > aside')!.remove();
  });
  const back = () => a.page.evaluate(() => (window as unknown as { __back: number[] }).__back);
  await expect.poll(async () => (await back()).length, { timeout: 5_000 }).toBe(1);
  look.release(); // right after a beat: the screenshot and the question both fall before the next one
  await expect(card(sb)).toContainText('Which colour?', { timeout: 20_000 });
  await expect.poll(async () => (await back()).length, { timeout: 8_000 }).toBeGreaterThanOrEqual(3);
  const at = await back();
  expect(Math.min(...at.slice(1).map((t, i) => t - at[i]!))).toBeGreaterThan(1_000);
});
