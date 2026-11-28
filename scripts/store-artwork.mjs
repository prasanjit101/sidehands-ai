// Chrome Web Store promo tiles and the store icon, rendered from HTML with Playwright so the type and layout are
// real layout rather than hand-placed pixels.
//
//   node scripts/store-artwork.mjs
//
// Writes store/promo/{small-440x280,large-920x680,marquee-1400x560}.png and store/icon-128.png.
// Inputs: assets/icon.svg (the mark) and store/screenshots/03-result.png (a real sidebar, cropped).
// docs/PUBLISHING.md §3.2 explains where each file goes.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const ROOT = process.cwd();
const OUT = join(ROOT, 'store/promo');

const mark = await readFile(join(ROOT, 'assets/icon.svg'), 'utf8');
const shot = (await readFile(join(ROOT, 'store/screenshots/03-result.png'))).toString('base64');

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
  body {
    background: #0a0d0b;
    color: #e7efe9;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .grain { position: absolute; inset: 0; background:
      radial-gradient(120% 90% at 88% 8%, rgba(61,220,132,.16), transparent 62%),
      radial-gradient(90% 70% at 4% 96%, rgba(61,220,132,.07), transparent 60%); }
  .rule { position: absolute; background: rgba(231,239,233,.07); }
  .mark { display: block; }
  .clip { overflow: hidden; border-radius: 10px; box-shadow: 0 22px 60px rgba(0,0,0,.55), 0 0 0 1px rgba(231,239,233,.12); }
  .full { transform-origin: top left; background-repeat: no-repeat; }
  .eyebrow { color: #3ddc84; font-weight: 650; letter-spacing: .12em; text-transform: uppercase; }
  .dim { color: #8c9a92; }
  .dot { width: 5px; height: 5px; border-radius: 50%; background: #3ddc84; flex: none; }
`;

const pages = [
  {
    file: 'small-440x280.png',
    width: 440,
    height: 280,
    html: `<div class="grain"></div>
      <div class="rule" style="left:0;right:0;top:0;height:1px"></div>
      <div style="position:absolute;inset:0;padding:26px 30px;display:flex;flex-direction:column">
        <div style="display:flex;align-items:center;gap:14px">
          <div style="width:52px;height:52px;filter:drop-shadow(0 6px 18px rgba(0,0,0,.5))">${mark}</div>
          <div style="font-size:23px;font-weight:650;letter-spacing:-.02em">Sidehands AI</div>
        </div>
        <div style="margin-top:auto;font-size:21px;line-height:1.28;font-weight:560;letter-spacing:-.02em;max-width:360px">
          An AI agent in the sidebar<br>of <span style="color:#3ddc84">one tab</span>.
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
    html: `<div class="grain"></div>
      <div style="position:absolute;inset:0;display:flex">
        <div style="flex:1;padding:52px 0 48px 56px;display:flex;flex-direction:column">
          <div style="display:flex;align-items:center;gap:16px">
            <div style="width:66px;height:66px;filter:drop-shadow(0 8px 24px rgba(0,0,0,.55))">${mark}</div>
            <div style="font-size:30px;font-weight:650;letter-spacing:-.025em">Sidehands AI</div>
          </div>
          <div style="margin-top:38px;font-size:40px;line-height:1.16;font-weight:600;letter-spacing:-.03em">
            An AI agent in the<br>sidebar of <span style="color:#3ddc84">one tab</span>.
          </div>
          <div class="dim" style="margin-top:18px;font-size:15.5px;line-height:1.6;max-width:420px">
            It reads the page, clicks, types, scrolls and scrapes — while you keep working in other tabs.
          </div>
          <div style="margin-top:auto;display:flex;flex-direction:column;gap:13px;font-size:14.5px;color:#c8d4cd">
            <div style="display:flex;align-items:center;gap:11px"><span class="dot"></span>Your own key, your own provider</div>
            <div style="display:flex;align-items:center;gap:11px"><span class="dot"></span>Approval before any script runs</div>
            <div style="display:flex;align-items:center;gap:11px"><span class="dot"></span>No backend, no account, no telemetry</div>
          </div>
        </div>
        <div style="width:360px;padding:64px 40px 0 0;display:flex;justify-content:flex-end;align-items:flex-start">
          ${panel(560)}
        </div>
      </div>
      <div style="position:absolute;left:0;right:0;bottom:0;height:1px;background:rgba(231,239,233,.07)"></div>`,
  },
  {
    file: 'marquee-1400x560.png',
    width: 1400,
    height: 560,
    html: `<div class="grain"></div>
      <div style="position:absolute;inset:0;display:flex;align-items:center">
        <div style="width:740px;padding:0 0 0 72px">
          <div style="display:flex;align-items:center;gap:15px">
            <div style="width:58px;height:58px;filter:drop-shadow(0 8px 24px rgba(0,0,0,.55))">${mark}</div>
            <div style="font-size:27px;font-weight:650;letter-spacing:-.025em">Sidehands AI</div>
          </div>
          <div style="margin-top:34px;font-size:46px;line-height:1.14;font-weight:600;letter-spacing:-.032em">
            An AI agent in the sidebar<br>of <span style="color:#3ddc84">one tab</span>.
          </div>
          <div class="dim" style="margin-top:20px;font-size:17px;line-height:1.55;max-width:560px">
            It works the tab over the Chrome DevTools Protocol — click, type, scroll, scrape — while you keep working
            in other tabs. Your key, your provider, no backend.
          </div>
        </div>
        <div style="flex:1;display:flex;justify-content:flex-start;padding-left:20px">
          ${panel(470)}
        </div>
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
