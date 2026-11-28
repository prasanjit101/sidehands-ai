// Store artwork: real screenshots of the extension, captured with the same harness the journeys use, then composed
// into 1280×800 store images with a Chrome frame (docs/PUBLISHING.md §3.2).
//
// Skipped unless STORE_SHOTS=1, because it writes files and is not an assertion about behaviour:
//   STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts
//
// The page shown is the public issue list of github.com/anomalyco/opencode, signed out: a real site an order of
// magnitude too big to fake, and the repo behind a provider this extension supports. The sidebar is the real UI,
// driven by the real controller and the real extension tools; only the model is scripted (gateway-stub.ts).
//
// Two consequences of a live page:
//   * Network. GitHub's markup can change; the selectors below are the ones its issue list uses today.
//   * The answer text is built from the rows actually on screen, so no issue number in an image can contradict the
//     page behind it. The list reorders between runs; a re-capture gives new numbers, which is expected.

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { callTool, done, GatewayStub } from './gateway-stub';
import { expect, openSidebarPage, openTab, test } from './harness';

const OUT = join(process.cwd(), 'store/screenshots');
const DUMMY_KEY = 'vck_store_shots_dummy_key_0123456789';

const REPO = 'anomalyco/opencode';
const LIST_URL = `https://github.com/${REPO}/issues`;
const CHROME = { tabs: 38, toolbar: 38 }; // the frame drawn around the captures
const SIDEBAR = { width: 400, height: 724 };
const PAGE = { width: 880, height: 724 };
const STORE = { width: 1280, height: 800 };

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

/**
 * A 1280×800 image: Chrome's own frame — a tab strip and a toolbar with the real URL — around the page on the left
 * and the sidebar docked on the right, which is where Chrome puts it.
 */
async function compose(name: string, title: string, url: string, pagePng: Buffer, sidebarPng: Buffer): Promise<void> {
  const browser = await chromium.launch();
  try {
    const view = await browser.newPage({ viewport: STORE, deviceScaleFactor: 1 });
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; width: ${STORE.width}px; height: ${STORE.height}px; overflow: hidden;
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
      .stage { display: flex; width: ${STORE.width}px; height: ${STORE.height - CHROME.tabs - CHROME.toolbar}px; }
      .stage img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top left; }
      .page { width: ${PAGE.width}px; height: ${PAGE.height}px; overflow: hidden; background: #fff; }
      .panel { width: ${SIDEBAR.width}px; height: ${SIDEBAR.height}px; overflow: hidden; background: #0a0d0b;
        box-shadow: -1px 0 0 rgba(0,0,0,0.14); }
    </style></head><body>
      <div class="tabs">
        <div class="tab"><span class="favicon">${GITHUB_MARK}</span><span class="title">${title}</span><span class="x">✕</span></div>
        <div class="newtab">+</div>
      </div>
      <div class="toolbar">
        <div class="nav dim">←</div><div class="nav dim">→</div><div class="nav">⟳</div>
        <div class="addr"><span class="lock">${LOCK}</span><span class="url"><b>${url.replace(/\/[^/]*$/, '/')}</b>${url.split('/').pop()}</span></div>
        <div class="ico">☆</div><div class="ico on">▤</div><div class="ico">⋮</div>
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

/** Chrome's padlock, drawn rather than the emoji a system font would pick. */
const LOCK = `<svg viewBox="0 0 16 16" width="11" height="11" fill="#5f6368"><path d="M8 1a3 3 0 0 0-3 3v2H4.5A1.5 1.5 0 0 0 3 7.5v6A1.5 1.5 0 0 0 4.5 15h7a1.5 1.5 0 0 0 1.5-1.5v-6A1.5 1.5 0 0 0 11.5 6H11V4a3 3 0 0 0-3-3Zm1.5 5h-3V4a1.5 1.5 0 1 1 3 0v2Z"/></svg>`;

/** GitHub's mark, the favicon the real tab shows. */
const GITHUB_MARK = `<svg viewBox="0 0 16 16" width="14" height="14" fill="#1f2328"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>`;

test('store screenshots', async ({ ext }) => {
  await mkdir(OUT, { recursive: true });

  const tab = await openTab(ext, 'about:blank');
  const page = tab.page;
  // GitHub follows the OS theme, and headless Chromium reports dark: a dark page under the light Chrome frame reads as
  // a mockup. Light is also what makes the sidebar the one dark thing in the image (and the mark below visible).
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(PAGE);
  await page.goto(LIST_URL);
  await page.waitForSelector('a[data-testid="issue-listitem-title-link"]', { timeout: 30_000 });
  await page.waitForTimeout(1_000); // let the avatars and timestamps settle
  const title = (await page.title()).replace(/ · GitHub$/, '');
  const url = LIST_URL.replace(/^https?:\/\//, '');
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
  await sb.getByRole('button', { name: 'Start', exact: true }).click();

  // 01: a task running, with its first step done and the dataset already collected.
  await expect(sb.locator('li.dataset', { hasText: 'issue-triage' })).toContainText(`${rows.length} rows`, { timeout: 30_000 });
  await expect.poll(() => stub.requests.length).toBeGreaterThanOrEqual(2);
  await sb.waitForTimeout(600); // let the activity row settle and the spinner paint
  await compose('01-task-running.png', title, url, await page.screenshot(), await sb.screenshot());

  // 02: the approval card for an action script, with its declared effects.
  release();
  const card = sb.locator('section.attention');
  await expect(card).toBeVisible({ timeout: 20_000 });
  // The card is ~950 px against a 520 px body (the composer holds the rest), so its Allow/Deny buttons sit below the
  // fold exactly as they do for a user. It is already pinned to the top of the scroll body, which is the most of it
  // any 724 px frame can show; the header's "Needs attention" and the composer's "Answer the pending request" carry
  // the fact that the run is waiting on the user.
  await sb.waitForTimeout(400);
  await compose('02-approval.png', title, url, await page.screenshot(), await sb.screenshot());

  // 03: the finished answer, markdown rendered, evidence collapsed under it, and the page visibly marked.
  await sb.getByRole('button', { name: 'Allow once' }).click();
  await expect(sb.getByText('are Windows-specific', { exact: false })).toBeVisible({ timeout: 30_000 });
  await sb.waitForTimeout(600);
  await compose('03-result.png', title, url, await page.screenshot(), await sb.screenshot());

  await stub.dispose();
});
