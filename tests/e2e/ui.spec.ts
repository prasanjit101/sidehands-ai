// The sidebar's type and target sizes at the browser boundary, where they can actually go wrong.
//
// Chrome injects `body { font-size: 75%; font-family: system-ui }` into every extension document. Declared only on
// :root, the panel's scale therefore never reached inherited text: body copy, messages and the composer rendered at
// 10.5 px — smaller than the 12–13 px meta around them — while every unit test passed. Nothing but a real extension
// page can catch it, so this test reads the computed sizes the user's eyes get.

import { expect, openSidebarPage, openTab, test, fixtureUrl } from './harness';

test('the panel renders its own type scale, not the browser’s 75% extension default (spec §14)', async ({ ext }) => {
  const a = await openTab(ext, fixtureUrl('form.html'));
  const sb = await openSidebarPage(ext, a.tabId);
  await sb.setViewportSize({ width: 380, height: 800 });
  await expect(sb.getByText('Connecting to the extension…')).toHaveCount(0, { timeout: 10_000 });

  const root = await sb.evaluate(() => getComputedStyle(document.documentElement).fontSize);
  expect(root).toBe('14px');

  // A key may already be set in this worker's browser (the credential is session-scoped), so the panel opens either on
  // the key card or on the composer. Both are body text, and both must be 14 px.
  const composer = sb.locator('#msg');
  const keyField = sb.getByLabel('Gateway API key');
  await expect(composer.or(keyField).first()).toBeVisible();
  const first = await sb.evaluate(() => {
    const body = document.querySelector('main.body');
    const input = document.querySelector('#msg, #gw-key') as HTMLElement | null;
    return {
      body: body ? getComputedStyle(body).fontSize : null,
      input: input ? getComputedStyle(input).fontSize : null,
      family: body ? getComputedStyle(body).fontFamily : null,
    };
  });
  expect(first.body).toBe('14px');
  expect(first.input).toBe('14px');
  // The face comes from the stylesheet, not from the injected default's bare `system-ui`, and its file ships in the
  // extension and loads under the page's CSP: a missing font would fall back without any error.
  expect(first.family).toContain('Reddit Sans');
  expect(await sb.evaluate(async () => (await document.fonts.load('14px "Reddit Sans"')).map((f) => f.status))).toEqual(['loaded']);

  // Meta is a step down from that body text, never below 12 px.
  const meta = await sb.evaluate(() => {
    const trigger = document.querySelector('#model') as HTMLElement | null;
    return trigger ? getComputedStyle(trigger).fontSize : null;
  });
  if (meta) expect(parseFloat(meta)).toBeGreaterThanOrEqual(12);

  // Icon-only controls keep a 24 px minimum target even in a flex row (the header's would otherwise shrink to 22 px).
  const small = await sb.evaluate(() =>
    Array.from(document.querySelectorAll('button.icon'))
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.getAttribute('aria-label'), w: Math.round(r.width), h: Math.round(r.height) };
      })
      .filter((x) => x.w > 0 && (x.w < 24 || x.h < 24)),
  );
  expect(small).toEqual([]);
});
