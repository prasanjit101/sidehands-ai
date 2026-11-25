// Store artwork: real screenshots of the extension, captured with the same harness the journeys use, then composed
// into 1280×800 store images with a neutral browser frame (docs/PUBLISHING.md §3.2).
//
// Skipped unless STORE_SHOTS=1, because it writes files and is not an assertion about behaviour:
//   STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts
//
// The page shown is `fixtures/store-demo.html`, an invented support inbox: no real site, no real data, no key. The
// sidebar is the real UI, driven by the real controller; only the model is scripted (gateway-stub.ts).

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { callTool, done, GatewayStub } from './gateway-stub';
import { expect, fixtureUrl, openSidebarPage, openTab, test } from './harness';

const OUT = join(process.cwd(), 'store/screenshots');
const DUMMY_KEY = 'vck_store_shots_dummy_key_0123456789';
const SIDEBAR = { width: 400, height: 744 };
const PAGE = { width: 880, height: 744 };
const STORE = { width: 1280, height: 800 };

test.skip(!process.env.STORE_SHOTS, 'set STORE_SHOTS=1 to capture store screenshots');

/** Key set (session-only) and the first-run notice dismissed, through the UI. */
async function ensureReady(sb: Page): Promise<void> {
  const keyField = sb.getByLabel('Gateway API key');
  const composer = sb.locator('#msg');
  await expect(keyField.or(composer).first()).toBeVisible();
  if (await keyField.isVisible()) {
    await keyField.fill(DUMMY_KEY);
    await sb.getByRole('button', { name: 'Save key' }).click();
  }
  await expect(composer).toBeVisible();
  const gotIt = sb.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible()) await gotIt.click();
  await expect(gotIt).toHaveCount(0);
}

/** A 1280×800 image: a neutral browser frame with the page on the left and the sidebar docked on the right. */
async function compose(name: string, pagePng: Buffer, sidebarPng: Buffer): Promise<void> {
  const browser = await chromium.launch();
  try {
    const view = await browser.newPage({ viewport: STORE, deviceScaleFactor: 1 });
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; width: ${STORE.width}px; height: ${STORE.height}px; overflow: hidden;
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      body { background: #dfe3e8; }
      .bar { height: 56px; display: flex; align-items: center; gap: 10px; padding: 0 14px; background: #eef1f5;
        border-bottom: 1px solid #cfd6de; }
      .lights { display: flex; gap: 7px; margin-right: 6px; }
      .lights i { width: 11px; height: 11px; border-radius: 50%; background: #c6ccd4; display: block; }
      .lights i:nth-child(1) { background: #ff5f57; } .lights i:nth-child(2) { background: #febc2e; }
      .lights i:nth-child(3) { background: #28c840; }
      .tab { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 12px; background: #fff;
        border-radius: 8px 8px 0 0; font-size: 12px; color: #1f2933; font-weight: 500; }
      .tab .dot { width: 12px; height: 12px; border-radius: 3px; background: #1d4ed8; }
      .addr { flex: 1; height: 28px; border-radius: 14px; background: #fff; border: 1px solid #d9dee5;
        display: flex; align-items: center; padding: 0 12px; color: #6b7280; font-size: 12px; }
      .stage { display: flex; width: ${STORE.width}px; height: ${STORE.height - 56}px; }
      .stage img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top left; }
      .page { width: ${PAGE.width}px; height: ${PAGE.height}px; overflow: hidden; background: #f8fafc; }
      .panel { width: ${SIDEBAR.width}px; height: ${SIDEBAR.height}px; overflow: hidden; background: #0a0d0b;
        box-shadow: -1px 0 0 rgba(0,0,0,0.12); }
    </style></head><body>
      <div class="bar">
        <div class="lights"><i></i><i></i><i></i></div>
        <div class="tab"><span class="dot"></span>Northwind Support — Open tickets</div>
        <div class="addr"></div>
      </div>
      <div class="stage">
        <div class="page"><img src="data:image/png;base64,${pagePng.toString('base64')}"></div>
        <div class="panel"><img src="data:image/png;base64,${sidebarPng.toString('base64')}"></div>
      </div>
    </body></html>`;
    await view.setContent(html, { waitUntil: 'load' });
    await view.screenshot({ path: join(OUT, name), clip: { x: 0, y: 0, ...STORE } });
  } finally {
    await browser.close();
  }
}

const TICKETS = "() => Array.from(document.querySelectorAll('#tickets tbody tr'), (tr) => ({ id: tr.children[0].textContent.trim(), subject: tr.children[1].textContent.trim(), customer: tr.children[2].textContent.trim(), priority: tr.children[3].textContent.trim(), status: tr.children[4].textContent.trim(), age: tr.children[5].textContent.trim() }))";
const HIGHLIGHT =
  "() => { let n = 0; for (const tr of document.querySelectorAll('#tickets tbody tr')) { if (tr.children[3].textContent.includes('Urgent')) { tr.style.background = '#fff1f2'; tr.style.fontWeight = '600'; n++; } } return `Highlighted ${n} rows.`; }";

const ANSWER = [
  '**Two tickets are urgent**, and both are still open:',
  '',
  '1. **#4821 — Exports time out above 5k rows** (Meridian Labs, 2 h). The oldest urgent one, and the only urgent ticket with no reply from us yet.',
  '2. **#4820 — SSO login loop after password reset** (Kestrel Group, 4 h). Customers cannot get back in, and we are waiting on them for a screenshot.',
  '',
  'The next tier is **#4818** (billing address) and **#4815** (duplicate webhook events), both high and one day old.',
  '',
  'I collected all 10 open tickets into the **open-tickets** dataset and highlighted the urgent rows on the page, so the two that matter are visible without reading the table. Two suggested first moves: reply to #4821 with the export limit workaround, and treat #4820 as an outage until we know how many accounts are affected.',
].join('\n');

test('store screenshots', async ({ ext }) => {
  await mkdir(OUT, { recursive: true });

  const tab = await openTab(ext, fixtureUrl('store-demo.html'));
  const page = tab.page;
  await page.setViewportSize(PAGE);

  const sb = await openSidebarPage(ext, tab.tabId);
  await sb.setViewportSize(SIDEBAR);
  await sb.bringToFront();
  await expect(sb.getByText('Connecting to the extension…')).toHaveCount(0, { timeout: 10_000 });
  await ensureReady(sb);

  const stub = await GatewayStub.install(ext.sw);
  // The first look is free: the engine already attached and observed the page for the first request.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  stub.script(
    callTool('run_script', { mode: 'extract', purpose: 'Collect the open tickets', code: TICKETS, dataset: { label: 'open-tickets', dedupeKey: 'id' } }),
    // Hold the turn open so the sidebar shows a task in progress, with the first step already logged.
    async () => {
      await held;
      return callTool('run_script', { mode: 'action', purpose: 'Highlight the urgent rows', code: HIGHLIGHT, effects: ['ui_state'] });
    },
    done(ANSWER),
    done(),
  );

  await sb.getByRole('textbox', { name: 'Task' }).fill('Pull every open ticket into a dataset, highlight the urgent ones, and tell me which to handle first.');
  await sb.getByRole('button', { name: 'Start', exact: true }).click();

  // 01: a task running, with its first step done and the dataset already collected.
  await expect(sb.locator('li.dataset', { hasText: 'open-tickets' })).toContainText('10 rows', { timeout: 20_000 });
  await expect.poll(() => stub.requests.length).toBeGreaterThanOrEqual(2);
  await sb.waitForTimeout(600); // let the activity row settle and the spinner paint
  const shot01 = await sb.screenshot();
  await compose('01-task-running.png', await page.screenshot(), shot01);

  // 02: the approval card for an action script, with its declared effects.
  release();
  const card = sb.locator('section.attention');
  await expect(card).toBeVisible({ timeout: 20_000 });
  await sb.waitForTimeout(400);
  const shot02 = await sb.screenshot();
  await compose('02-approval.png', await page.screenshot(), shot02);

  // 03: the finished answer, markdown rendered, evidence collapsed under it.
  await sb.getByRole('button', { name: 'Allow once' }).click();
  await expect(sb.getByText('Two tickets are urgent', { exact: false })).toBeVisible({ timeout: 30_000 });
  await sb.waitForTimeout(600);
  const shot03 = await sb.screenshot();
  await compose('03-result.png', await page.screenshot(), shot03);

  // 04: the output view, with the dataset and a preview of its rows.
  await sb.locator('.artifact-chip').click();
  await sb.getByRole('button', { name: 'Preview' }).click();
  await expect(sb.getByRole('region', { name: /Preview of open-tickets/ })).toContainText('Meridian Labs', { timeout: 10_000 });
  await sb.waitForTimeout(500);
  const shot04 = await sb.screenshot();
  await compose('04-datasets.png', await page.screenshot(), shot04);

  await stub.dispose();
});
