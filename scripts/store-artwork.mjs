// Chrome Web Store promo tiles and the store icon, rendered from HTML with Playwright so the type and layout are
// real layout rather than hand-placed pixels.
//
//   node scripts/store-artwork.mjs
//
// Writes store/promo/{small-440x280,large-920x680,marquee-1400x560}.png and store/icon-128.png.
// The look is the landing page's and the sidebar's: ink on white, Reddit Sans, one green.
// Inputs: assets/icon.svg (the mark), public/fonts/reddit-sans.woff2 and store/screenshots/{03-result,01-whiteboard}.png
// (a real sidebar, cropped, and a whole window for the marquee).
// docs/PUBLISHING.md §3.2 explains where each file goes.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const ROOT = process.cwd();
const OUT = join(ROOT, 'store/promo');

const mark = await readFile(join(ROOT, 'assets/icon.svg'), 'utf8');
const font = (await readFile(join(ROOT, 'public/fonts/reddit-sans.woff2'))).toString('base64');
const shot = (await readFile(join(ROOT, 'store/screenshots/03-result.png'))).toString('base64');
const board = (await readFile(join(ROOT, 'store/screenshots/01-whiteboard.png'))).toString('base64');

// The sidebar occupies the right 400 of a 1280×800 composite, below the 76 px Chrome frame (tab strip + toolbar).
const SIDEBAR = { x: 880, y: 76, w: 400, h: 724 };

/** A real sidebar crop, scaled to `height` with the top-left corner kept. */
const panel = (height) => {
  const k = height / SIDEBAR.h;
  return `<div class="clip" style="width:${Math.round(SIDEBAR.w * k)}px;height:${height}px">
    <div class="full" style="width:${SIDEBAR.w}px;height:${SIDEBAR.h}px;
      background-image:url(data:image/png;base64,${shot});
      background-position:-${SIDEBAR.x}px -${SIDEBAR.y}px;
      transform:scale(${k})"></div>
  </div>`;
};

const COMMON = `
  * { box-sizing: border-box; margin: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; }
  @font-face { font-family: "Reddit Sans"; font-weight: 200 900; src: url(data:font/woff2;base64,${font}) format("woff2"); }
  body { background: #fff; color: #0a0d0b; font-family: "Reddit Sans", sans-serif; -webkit-font-smoothing: antialiased; }
  .clip { overflow: hidden; border-radius: 12px; box-shadow: 0 32px 64px -40px rgba(10,13,11,.35), 0 0 0 1px #dfe5e2; }
  .full { transform-origin: top left; background-repeat: no-repeat; }
  .dim { color: #55605a; }
  .tab { color: #0b6b3a; }
  .dot { width: 5px; height: 5px; border-radius: 50%; background: #0b6b3a; flex: none; }
`;

const pages = [
  {
    file: 'small-440x280.png',
    width: 440,
    height: 280,
    html: `<div style="position:absolute;inset:0;padding:26px 30px;display:flex;flex-direction:column">
        <div style="display:flex;align-items:center;gap:14px">
          <div style="width:52px;height:52px">${mark}</div>
          <div style="font-size:23px;font-weight:500;letter-spacing:-.02em">Sidehands AI</div>
        </div>
        <div style="margin-top:auto;font-size:21px;line-height:1.28;font-weight:500;letter-spacing:-.02em;max-width:360px">
          An AI agent in the sidebar<br>of <span class="tab">one tab</span>.
        </div>
        <div class="dim" style="margin-top:9px;font-size:12.5px;letter-spacing:.01em">
          Drives that tab over the DevTools Protocol
        </div>
      </div>`,
  },
  {
    file: 'large-920x680.png',
    width: 920,
    height: 680,
    html: `<div style="position:absolute;inset:0;display:flex">
        <div style="flex:1;padding:52px 0 48px 56px;display:flex;flex-direction:column">
          <div style="display:flex;align-items:center;gap:16px">
            <div style="width:66px;height:66px">${mark}</div>
            <div style="font-size:30px;font-weight:500;letter-spacing:-.025em">Sidehands AI</div>
          </div>
          <div style="margin-top:38px;font-size:40px;line-height:1.16;font-weight:500;letter-spacing:-.03em">
            An AI agent in the<br>sidebar of <span class="tab">one tab</span>.
          </div>
          <div class="dim" style="margin-top:18px;font-size:15.5px;line-height:1.6;max-width:420px">
            It reads the page, clicks, types, scrolls and scrapes — while you keep working in other tabs.
          </div>
          <div style="margin-top:auto;display:flex;flex-direction:column;gap:13px;font-size:14.5px">
            <div style="display:flex;align-items:center;gap:11px"><span class="dot"></span>Your own key, your own provider</div>
            <div style="display:flex;align-items:center;gap:11px"><span class="dot"></span>Approval before a script changes the page</div>
            <div style="display:flex;align-items:center;gap:11px"><span class="dot"></span>No backend, no account, no telemetry</div>
          </div>
        </div>
        <div style="width:360px;padding:64px 40px 0 0;display:flex;justify-content:flex-end;align-items:flex-start">
          ${panel(560)}
        </div>
      </div>`,
  },
  {
    file: 'marquee-1400x560.png',
    width: 1400,
    height: 560,
    html: `<div style="position:absolute;inset:0;display:flex;align-items:center">
        <div style="width:640px;padding:0 0 0 72px">
          <div style="display:flex;align-items:center;gap:15px">
            <div style="width:58px;height:58px">${mark}</div>
            <div style="font-size:27px;font-weight:500;letter-spacing:-.025em">Sidehands AI</div>
          </div>
          <div style="margin-top:34px;font-size:46px;line-height:1.14;font-weight:500;letter-spacing:-.032em">
            An AI agent in the sidebar<br>of <span class="tab">one tab</span>.
          </div>
          <div class="dim" style="margin-top:20px;font-size:17px;line-height:1.55;max-width:480px">
            It works the tab over the Chrome DevTools Protocol — click, type, scroll, scrape — while you keep working
            in other tabs. Your key, your provider, no backend.
          </div>
        </div>
        <img class="clip" style="width:688px" src="data:image/png;base64,${board}">
      </div>`,
  },
];

await mkdir(OUT, { recursive: true });

const browser = await chromium.launch();
try {
  for (const p of pages) {
    const page = await browser.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>${COMMON}</style></head><body>${p.html}</body></html>`,
      { waitUntil: 'load' },
    );
    await page.waitForTimeout(120);
    await page.screenshot({ path: join(OUT, p.file), clip: { x: 0, y: 0, width: p.width, height: p.height } });
    console.log(`${p.file}  ${p.width}×${p.height}`);
    await page.close();
  }

  // The store icon is the same tile Chrome shows for the extension: 128×128, as public/icon/128.png already is.
  const icon = await browser.newPage({ viewport: { width: 128, height: 128 }, deviceScaleFactor: 1 });
  await icon.setContent(
    `<!doctype html><html><body style="margin:0;width:128px;height:128px;background:transparent">
       <div style="width:128px;height:128px;padding:16px">${mark.replace('<svg ', '<svg width="96" height="96" ')}</div>
     </body></html>`,
    { waitUntil: 'load' },
  );
  await icon.screenshot({ path: join(ROOT, 'store/icon-128.png'), omitBackground: true });
  console.log('icon-128.png  128×128');
} finally {
  await browser.close();
}
