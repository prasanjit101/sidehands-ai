// Store artwork: real screenshots of the extension, captured with the same harness the journeys use, then composed
// into 1280×800 store images with a Chrome frame (docs/PUBLISHING.md §3.2). The same run writes the landing page's
// captures to site/assets/shots/ at twice the pixel density: three sidebar states, and the hero's three browser windows,
// each wide for a desktop and narrow for a tablet or a phone.
//
// Skipped unless STORE_SHOTS=1, because it writes files and is not an assertion about behaviour:
//   STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts
//
// Two pages are shown. The first is an Excalidraw board with a drawing the agent made: see BOARDS below.
// The second is the public issue list of github.com/anomalyco/opencode, signed out: a real site an order of
// magnitude too big to fake, and the repo behind a provider this extension supports. The sidebar is the real UI,
// driven by the real controller and the real extension tools; only the model is scripted (gateway-stub.ts).
//
// Two consequences of a live page:
//   * Network. GitHub's markup can change; the selectors below are the ones its issue list uses today.
//   * The answer text is built from the rows actually on screen, so no issue number in an image can contradict the
//     page behind it. The list reorders between runs; a re-capture gives new numbers, which is expected.

import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { callTool, done, GatewayStub, OPENCODE_GO_CATALOG, refIn, snapshotText, type ModelRequest } from './gateway-stub';
import { emulate, expect, openSidebarPage, openTab, shot, test, type ExtensionBrowser } from './harness';

/** Service-worker global inside sw.evaluate() bodies. */
declare const chrome: typeof import('wxt/browser').browser;

const OUT = join(process.cwd(), 'store/screenshots');
const SITE = join(process.cwd(), 'site/assets/shots');
const DUMMY_KEY = 'vck_store_shots_dummy_key_0123456789';

const REPO = 'anomalyco/opencode';
const LIST_URL = `https://github.com/${REPO}/issues`;
const CHROME = { tabs: 38, toolbar: 38 }; // the frame drawn around the captures
const SIDEBAR = { width: 400, height: 724 };
const PAGE = { width: 880, height: 724 };
const STORE = { width: 1280, height: 800 };
/** The landing page's captures: a sidebar in a shorter window, and a narrow window GitHub lays out in one column. */
const SITE_PANEL = { width: 376, height: 452, deviceScaleFactor: 2 };
const SITE_WIDE = { deviceScaleFactor: 2 }; // the store's own window, for the desktop hero
const SITE_WINDOW = { page: 360, height: 760, deviceScaleFactor: 2 };

test.skip(!process.env.STORE_SHOTS, 'set STORE_SHOTS=1 to capture store screenshots');

/** One row of GitHub's issue list, as the extraction script reads it. */
interface Row {
  issue: string;
  title: string;
  labels: string;
  comments: string;
}

/** Reads GitHub's issue list. Shared by the run's extract tool and by the test, so the answer matches the page. */
const EXTRACT = `() => Array.from(document.querySelectorAll('li'), (li) => {
  const a = li.querySelector('a[data-testid="issue-listitem-title-link"]');
  if (!a) return null;
  const n = (a.getAttribute('href') || '').match(/\\/issues\\/(\\d+)/);
  const comments = li.querySelector('svg[aria-label$="comments"]');
  return {
    issue: n ? '#' + n[1] : '',
    title: a.innerText.trim(),
    labels: Array.from(li.querySelectorAll('button[aria-label^="Filter by label "]'), (b) =>
      b.getAttribute('aria-label').replace('Filter by label ', '')).join(', '),
    comments: comments ? comments.getAttribute('aria-label').replace(' comments', '') : '0',
  };
}).filter(Boolean)`;

/** Marks the Windows bug rows and brings the first one into view, so the change is visible in the shot. Kept short: the
 * approval card prints the whole script, and the Allow/Deny buttons must stay inside a 724 px panel. */
const HIGHLIGHT = `() => {
  const hit = (li) => li.querySelector('a[data-testid="issue-listitem-title-link"]') &&
    ['type/bug', 'platform/windows'].every((l) => li.querySelector('button[aria-label="Filter by label ' + l + '"]'));
  const marks = Array.from(document.querySelectorAll('li')).filter(hit);
  for (const li of marks) { li.style.background = '#fff7ed'; li.style.boxShadow = 'inset 3px 0 0 #ea580c'; }
  marks[0].scrollIntoView({ block: 'center' });
  return 'Marked ' + marks.length + ' Windows bugs on the page.';
}`;

/** A title short enough for one line of the answer, cut on a word boundary. */
function brief(title: string, max = 64): string {
  const clean = title.replace(/^\[[^\]]+\]\s*/, '').trim(); // drop the [FEATURE]/[Windows] prefix
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(' ')) || cut}…`;
}

/** The scripted model's answer, built from the rows the page actually shows (so it can never contradict the shot). */
function answer(rows: Row[], windows: Row[]): string {
  const bugs = rows.filter((r) => r.labels.includes('type/bug'));
  const picks = (windows.length ? windows : bugs).slice(0, 2);
  const area = (r: Row) => r.labels.split(', ').find((l) => l.startsWith('area/') || l.startsWith('inference/')) ?? r.labels.split(', ')[0]!;
  const line = (r: Row, i: number) => `${i + 1}. **${r.issue} — ${brief(r.title)}** (${area(r)}, ${r.comments} comments)`;
  return [
    `**${windows.length} of the ${bugs.length} bugs among the newest ${rows.length} issues are Windows-specific** — here are the two to pick up first:`,
    '',
    ...picks.map(line),
    '',
    `I collected all ${rows.length} into the **issue-triage** dataset and marked the Windows bugs on the page, so they read at a glance instead of needing a scan by hand. Start with ${picks[0]!.issue}.`,
  ].join('\n');
}

/** Key set (session-only) and the first-run notice dismissed, through the UI. */
async function ensureReady(sb: Page, keyLabel = 'Gateway API key'): Promise<void> {
  const keyField = sb.getByLabel(keyLabel);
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

/** What the drawn frame says about the page in it. */
interface Shown {
  title: string;
  url: string;
  favicon: string;
}

/**
 * A browser window (1280×800 for the store): Chrome's own frame — a tab strip and a toolbar with the real URL — around the page on the left
 * and the sidebar docked on the right, which is where Chrome puts it.
 */
async function compose({ title, url, favicon }: Shown, pagePng: Buffer, sidebarPng: Buffer, page = PAGE, scale = 1): Promise<Buffer> {
  const leaf = url.lastIndexOf('/') + 1;
  const size = { width: page.width + SIDEBAR.width, height: page.height + CHROME.tabs + CHROME.toolbar };
  const browser = await chromium.launch();
  try {
    const view = await browser.newPage({ viewport: size, deviceScaleFactor: scale });
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; width: ${size.width}px; height: ${size.height}px; overflow: hidden;
        font: 12px/1.4 "Google Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        -webkit-font-smoothing: antialiased; color: #202124; }
      .tabs { height: ${CHROME.tabs}px; display: flex; align-items: flex-end; gap: 1px; padding: 6px 10px 0;
        background: #dee1e6; }
      .tab { display: flex; align-items: center; gap: 8px; width: 236px; height: 32px; padding: 0 10px; background: #fff;
        border-radius: 8px 8px 0 0; font-size: 12px; overflow: hidden; white-space: nowrap; }
      .tab .title { flex: 1; overflow: hidden; text-overflow: ellipsis; }
      .tab .x { color: #5f6368; font-size: 13px; line-height: 1; }
      .newtab { width: 26px; height: 26px; margin: 0 0 3px 6px; border-radius: 50%; display: grid; place-items: center;
        color: #5f6368; font-size: 15px; }
      .toolbar { height: ${CHROME.toolbar}px; display: flex; align-items: center; gap: 14px; padding: 0 12px;
        background: #fff; border-bottom: 1px solid #dadce0; }
      .nav { color: #5f6368; font-size: 15px; letter-spacing: -0.5px; }
      .nav.dim { color: #c2c7cc; }
      .addr { flex: 1; height: 28px; border-radius: 14px; background: #f1f3f4; display: flex; align-items: center;
        gap: 8px; padding: 0 12px; font-size: 12.5px; }
      .lock { display: block; color: #5f6368; }
      .url { color: #202124; }
      .url b { font-weight: 400; color: #5f6368; }
      .ico { color: #5f6368; font-size: 13px; }
      .ico.on { color: #1a73e8; }
      .stage { display: flex; width: ${size.width}px; height: ${page.height}px; }
      .stage img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top left; }
      .page { width: ${page.width}px; height: ${page.height}px; overflow: hidden; background: #fff; }
      .panel { width: ${SIDEBAR.width}px; height: ${page.height}px; overflow: hidden; background: #fff;
        box-shadow: -1px 0 0 rgba(0,0,0,0.14); }
    </style></head><body>
      <div class="tabs">
        <div class="tab"><span class="favicon">${favicon}</span><span class="title">${title}</span><span class="x">✕</span></div>
        <div class="newtab">+</div>
      </div>
      <div class="toolbar">
        <div class="nav dim">←</div><div class="nav dim">→</div><div class="nav">⟳</div>
        <div class="addr"><span class="lock">${LOCK}</span><span class="url"><b>${url.slice(0, leaf)}</b>${url.slice(leaf)}</span></div>
        <div class="ico">☆</div><div class="ico on">▤</div><div class="ico">⋮</div>
      </div>
      <div class="stage">
        <div class="page"><img src="data:image/png;base64,${pagePng.toString('base64')}"></div>
        <div class="panel"><img src="data:image/png;base64,${sidebarPng.toString('base64')}"></div>
      </div>
    </body></html>`;
    await view.setContent(html, { waitUntil: 'load' });
    return await view.screenshot();
  } finally {
    await browser.close();
  }
}

/** A page at the size and density asked for, then back at `rest`, the size the store shots use. */
async function dense(ext: ExtensionBrowser, page: Page, m: typeof SITE_PANEL, rest: { width: number; height: number }, ready?: () => Promise<unknown>): Promise<Buffer> {
  const cdp = await emulate(ext, page, m);
  await ready?.();
  await page.waitForTimeout(400);
  const png = await shot(cdp);
  await cdp.detach();
  await page.setViewportSize(rest);
  return png;
}

/** WebP through cwebp: a quarter of the PNG, which the landing page loads and the store does not. */
async function saveSite(name: string, png: Buffer): Promise<void> {
  const tmp = join(SITE, `${name}.png`);
  await writeFile(tmp, png);
  execFileSync('cwebp', ['-quiet', '-q', '88', '-m', '6', '-sharp_yuv', tmp, '-o', join(SITE, `${name}.webp`)]);
  await rm(tmp);
}

/** Chrome's padlock, drawn rather than the emoji a system font would pick. */
const LOCK = `<svg viewBox="0 0 16 16" width="11" height="11" fill="#5f6368"><path d="M8 1a3 3 0 0 0-3 3v2H4.5A1.5 1.5 0 0 0 3 7.5v6A1.5 1.5 0 0 0 4.5 15h7a1.5 1.5 0 0 0 1.5-1.5v-6A1.5 1.5 0 0 0 11.5 6H11V4a3 3 0 0 0-3-3Zm1.5 5h-3V4a1.5 1.5 0 1 1 3 0v2Z"/></svg>`;

/** GitHub's mark, the favicon the real tab shows. */
const GITHUB_MARK = `<svg viewBox="0 0 16 16" width="14" height="14" fill="#1f2328"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>`;

/**
 * The whiteboard runs. Each drawing is the agent's own (DeepSeek V4.1 Flash, 2026-12-22), and `answer` is what it said
 * about it. A capture puts the drawing back and replays the end of that run, so a re-capture needs no key and costs
 * nothing. The flowchart is the board's own data; the chicken's strokes were traced from a screenshot of its run.
 */
const BOARDS = [
  {
    name: 'whiteboard',
    store: '01-whiteboard.png',
    drawing: 'signup-flow.json',
    zoomOut: false,
    task: 'Draw our signup flow as a flowchart, top to bottom: Landing page, Sign up, Verify email, Onboarding, Dashboard. Use rounded boxes with a light fill, put the name inside each box, and join them with arrows.',
    steps: [(req: ModelRequest) => callTool('click', { ref: refIn(snapshotText(req), /"Arrow/) }), callTool('press_key', { key: 'Escape' })],
    answer: `Drawn the signup flow on the Excalidraw whiteboard, top to bottom.

- Five rounded light-blue boxes with centered labels: Landing page → Sign up → Verify email → Onboarding → Dashboard.
- Four downward arrows connect the boxes in sequence.
- The drawing is autosaved in browser storage; no file was exported.`,
    said: 'connect the boxes in sequence',
  },
  {
    name: 'sketch',
    store: '04-sketch.png',
    drawing: 'chicken-sketch.json',
    zoomOut: true,
    task: 'draw a chicken sketch',
    steps: [callTool('capture_page', {})],
    answer:
      'Drew a color-accented line-art chicken on the Excalidraw whiteboard — body, wing, tail plumes, eye, red comb and wattle, orange beak and legs, plus grass and a ground line. The sketch is still in place at https://excalidraw.com/.',
    said: 'plus grass and a ground line',
  },
];

for (const board of BOARDS) test(`${board.name} screenshots`, async ({ ext }) => {
  await mkdir(OUT, { recursive: true });
  await mkdir(SITE, { recursive: true });
  const drawing = await readFile(join(process.cwd(), 'tests/e2e/fixtures', board.drawing), 'utf8');

  const { page, tabId } = await openTab(ext, 'about:blank');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(PAGE);
  await page.addInitScript((d) => localStorage.setItem('excalidraw', d), drawing);
  await page.goto('https://excalidraw.com/');
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  const icon = await page.request.get('https://excalidraw.com/favicon-32x32.png');
  const shown: Shown = {
    title: await page.title(),
    url: 'excalidraw.com',
    favicon: `<img width="16" height="16" style="display:block" src="data:image/png;base64,${(await icon.body()).toString('base64')}">`,
  };
  /** The whole drawing in view, whatever the size of the window (Excalidraw's own shortcut). */
  const fit = async () => {
    await page.bringToFront();
    await page.waitForTimeout(400);
    await page.keyboard.press('Shift+Digit1');
    // The fit ignores the toolbar's hint, which a tall drawing runs into: one step smaller clears it.
    if (board.zoomOut) await page.keyboard.press('ControlOrMeta+Minus');
    await page.waitForTimeout(800);
  };

  const stub = await GatewayStub.install(ext.sw);
  // The sidebar names the model that made the drawing. Set before it asks: the worker keeps each provider's list.
  await ext.sw.evaluate((go) => void ((globalThis as any).__gw.goCatalog = go), [
    { ...OPENCODE_GO_CATALOG[0], id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
  ]);
  const sb = await openSidebarPage(ext, tabId);
  await sb.setViewportSize(SIDEBAR);
  await sb.locator('#setup-model, #model').first().click(); // the picker's first-run id, then the composer's
  const back = sb.locator('.model-menu button.model-back');
  if (await back.isVisible()) await back.click();
  await sb.locator('.model-menu button', { hasText: 'OpenCode Go' }).click();
  await sb.locator('.model-menu button', { hasText: 'DeepSeek V4.1 Flash' }).click();
  await ensureReady(sb, 'OpenCode Go API key');

  await fit(); // a step may take a picture of the page
  await sb.bringToFront();
  stub.script(...board.steps, done(board.answer));
  await sb.getByRole('textbox', { name: 'Task' }).fill(board.task);
  await sb.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sb.getByText(board.said, { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(sb.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  stub.rethrow();
  await sb.mouse.move(0, 0);

  // 01 and 04: what the agent made, beside the task that asked for it.
  await sb.waitForTimeout(600);
  const sidebarPng = await sb.screenshot();
  await fit();
  await writeFile(join(OUT, board.store), await compose(shown, await page.screenshot(), sidebarPng));

  // The landing page's hero picture: the same window at twice the density, then a narrow one.
  const widePage = await dense(ext, page, { ...PAGE, ...SITE_WIDE }, PAGE, fit);
  await sb.bringToFront();
  const widePanel = await dense(ext, sb, { ...SIDEBAR, ...SITE_WIDE }, SIDEBAR);
  await saveSite(`wide-${board.name}`, await compose(shown, widePage, widePanel, PAGE, SITE_WIDE.deviceScaleFactor));
  const win = { width: SITE_WINDOW.page, height: SITE_WINDOW.height, deviceScaleFactor: SITE_WINDOW.deviceScaleFactor };
  const pagePng = await dense(ext, page, win, PAGE, fit);
  await sb.bringToFront();
  const panelPng = await dense(ext, sb, { ...win, width: SIDEBAR.width }, SIDEBAR);
  await saveSite(`window-${board.name}`, await compose(shown, pagePng, panelPng, win, win.deviceScaleFactor));

  // The next test starts on the Gateway: forget this provider's key and the remembered model.
  await sb.close();
  await stub.dispose();
  await ext.sw.evaluate(async () => {
    const p = (await chrome.storage.local.get('prefs')).prefs as Record<string, unknown> | undefined;
    await chrome.storage.local.set({ prefs: { ...p, lastModelId: null } });
  });
});

test('store screenshots', async ({ ext }) => {
  await mkdir(OUT, { recursive: true });
  await mkdir(SITE, { recursive: true });
  const store = async (name: string) => {
    const sidebarPng = await sb.screenshot();
    // A page behind another tab stops painting: after the script scrolls it, its picture has a blank band.
    await page.bringToFront();
    await page.waitForTimeout(600);
    const pagePng = await page.screenshot();
    await sb.bringToFront();
    await writeFile(join(OUT, name), await compose(shown, pagePng, sidebarPng));
  };
  const site = async (name: string, ready?: () => Promise<unknown>) => saveSite(name, await dense(ext, sb, SITE_PANEL, SIDEBAR, ready));

  const tab = await openTab(ext, 'about:blank');
  const page = tab.page;
  // GitHub follows the OS theme, and headless Chromium reports dark: a dark page under the light Chrome frame and beside
  // the light sidebar reads as a mockup, and hides the mark below.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(PAGE);
  // The script scrolls the page, and headless Chromium leaves the scrollbar it showed in the picture.
  await (await ext.context.newCDPSession(page)).send('Emulation.setScrollbarsHidden', { hidden: true });
  await page.goto(LIST_URL);
  await page.waitForSelector('a[data-testid="issue-listitem-title-link"]', { timeout: 30_000 });
  await page.waitForTimeout(1_000); // let the avatars and timestamps settle
  const shown: Shown = { title: (await page.title()).replace(/ · GitHub$/, ''), url: LIST_URL.replace(/^https?:\/\//, ''), favicon: GITHUB_MARK };
  const rows = (await page.evaluate(`(${EXTRACT})()`)) as Row[];
  expect(rows.length, 'the issue list rendered no rows').toBeGreaterThan(2);
  const windows = rows.filter((r) => r.labels.includes('platform/windows') && r.labels.includes('type/bug'));
  // The whole story is "the Windows bugs in this list", and 03 must show the page changed: without two of them,
  // re-capture (the list reorders) or point LIST_URL at a filtered query rather than ship a misleading image.
  expect(windows.length, 'no Windows bugs on the first page of the list').toBeGreaterThan(1);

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
    callTool('run_script', { mode: 'extract', purpose: `Collect the ${rows.length} issues on this page`, code: EXTRACT, dataset: { label: 'issue-triage', dedupeKey: 'issue' } }),
    // Hold the turn open so the sidebar shows a task in progress, with the first step already logged.
    async () => {
      await held;
      return callTool('run_script', { mode: 'action', purpose: 'Mark the Windows bugs on the page', code: HIGHLIGHT, effects: ['ui_state'] });
    },
    done(answer(rows, windows)),
    done(),
  );

  await sb.getByRole('textbox', { name: 'Task' }).fill('Triage the newest issues in this repo: collect them into a dataset, mark the Windows bugs, and tell me which two to pick up first.');
  await site('task');
  await sb.getByRole('button', { name: 'Start', exact: true }).click();

  // The first step is done and the dataset collected before the script asks.
  await expect(sb.locator('li.dataset', { hasText: 'issue-triage' })).toContainText(`${rows.length} rows`, { timeout: 30_000 });
  await expect.poll(() => stub.requests.length).toBeGreaterThanOrEqual(2);

  // 02: the approval card for an action script, with its declared effects.
  release();
  const card = sb.locator('section.attention');
  await expect(card).toBeVisible({ timeout: 20_000 });
  // The card is ~950 px against a 520 px body (the composer holds the rest), so its Allow/Deny buttons sit below the
  // fold exactly as they do for a user. It is already pinned to the top of the scroll body, which is the most of it
  // any 724 px frame can show; the header's "Needs attention" and the composer's "Answer the pending request" carry
  // the fact that the run is waiting on the user.
  await sb.waitForTimeout(400);
  await store('02-approval.png');
  await site('approval', () => sb.getByRole('button', { name: 'Allow once' }).scrollIntoViewIfNeeded());

  // 03: the finished answer, markdown rendered, evidence collapsed under it, and the page visibly marked.
  await sb.getByRole('button', { name: 'Allow once' }).click();
  await expect(sb.getByText('are Windows-specific', { exact: false })).toBeVisible({ timeout: 30_000 });
  await sb.waitForTimeout(600);
  await store('03-result.png');
  await site('result', () => sb.getByText('Start with', { exact: false }).last().evaluate((el) => el.scrollIntoView({ block: 'end' })));

  // The collected rows with their preview open, then back to the answer.
  const output = sb.locator('.artifact-chip');
  await output.click();
  await sb.getByRole('button', { name: 'Preview' }).click();
  await expect(sb.locator('.table-wrap tbody tr').first()).toBeVisible();
  await site('data');
  await output.click();
  await sb.mouse.move(0, 0); // no hover state left in the next shots

  // The landing page's hero picture of this run: the finished run at twice the density, then in a narrow window.
  const widePanel = await dense(ext, sb, { ...SIDEBAR, ...SITE_WIDE }, SIDEBAR);
  const widePage = await dense(ext, page, { ...PAGE, ...SITE_WIDE }, PAGE, async () => {
    await page.bringToFront(); // see store()
    await page.waitForTimeout(600);
  });
  await saveSite('wide-issues', await compose(shown, widePage, widePanel, PAGE, SITE_WIDE.deviceScaleFactor));
  const win = { width: SITE_WINDOW.page, height: SITE_WINDOW.height, deviceScaleFactor: SITE_WINDOW.deviceScaleFactor };
  const pagePng = await dense(ext, page, win, PAGE, async () => {
    await page.waitForTimeout(600); // GitHub lays the list out again
    // Smooth or not, the marked rows are what this image is for: fail rather than ship it without them.
    const marked = await page.evaluate(() => {
      const li = Array.from(document.querySelectorAll('li')).find((l) => l.style.boxShadow.includes('inset'));
      li?.scrollIntoView({ block: 'center' });
      return !!li;
    });
    expect(marked, 'the marked rows did not survive the narrow layout').toBe(true);
    await page.waitForTimeout(1_200);
  });
  const panelPng = await dense(ext, sb, { ...win, width: SIDEBAR.width }, SIDEBAR);
  await saveSite('window-issues', await compose(shown, pagePng, panelPng, win, win.deviceScaleFactor));

  await stub.dispose();
});
