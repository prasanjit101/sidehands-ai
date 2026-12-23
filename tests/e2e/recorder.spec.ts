// The recorder's page script on real pages (record and repeat design, section 3), installed over a real debugger session
// with the calls the extension makes. Plain Chromium: no extension, so no build is needed.

import { fileURLToPath } from 'node:url';
import { expect, test, type CDPSession, type Frame, type Page } from '@playwright/test';
import { armRecorder, RECORDER_ACK, RECORDER_BINDING, RECORDER_STOP, RECORDER_WORLD } from '../../lib/cdp/recorder-page';
import { parseRecorded, RecordedSteps } from '../../lib/session/recorded-steps';
import { fixtureUrl } from './harness';

test.use({
  channel: 'chromium',
  // Playwright turns the back/forward cache off; one test needs it.
  launchOptions: { args: ['--site-per-process'], ignoreDefaultArgs: ['--disable-back-forward-cache'] },
});

async function record(target: Page | Frame, { acknowledge = true } = {}) {
  const page = 'context' in target ? target : target.page();
  const cdp: CDPSession = await page.context().newCDPSession(target);
  const steps = new RecordedSteps(target.url());
  const messages: string[] = [];
  const worlds: number[] = [];
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.name === RECORDER_WORLD) worlds.push(context.id);
  });
  cdp.on('Runtime.bindingCalled', (p) => {
    if (p.name !== RECORDER_BINDING) return;
    messages.push(p.payload);
    if (acknowledge) cdp.send('Runtime.evaluate', { expression: RECORDER_ACK, contextId: p.executionContextId }).catch(() => {});
    const e = parseRecorded(p.payload);
    if (e) steps.add(e);
  });
  await armRecorder((method, params) => cdp.send(method as any, params as any));
  return {
    cdp,
    messages,
    steps: () => steps.text().split('\n').slice(1).map((l) => l.replace(/^\d+\. /, '')),
    /** Every message has arrived once a later one has. */
    async settled() {
      await target.locator('body').press('Escape');
      await expect.poll(() => steps.text()).toMatch(/Press Escape( \(.*\))?$/);
      return this.steps().slice(0, -1);
    },
    stop: () => Promise.all(worlds.map((contextId) => cdp.send('Runtime.evaluate', { expression: RECORDER_STOP, contextId }).catch(() => {}))),
  };
}

const open = async (page: Page) => {
  await page.goto(fixtureUrl('recorder.html'));
  return record(page);
};

test('clicks: buttons, icons, links, plain text, and things with no name', async ({ page }) => {
  const r = await open(page);
  await page.click('#save');
  await page.click('#icon');
  await page.click('text=Details');
  await page.click('#plain span');
  await page.click('#canvas');
  await page.click('h1', { button: 'right' });
  await page.dblclick('#plain span');
  expect(await r.settled()).toEqual([
    'Click button "Save"',
    'Click button "Close panel"',
    'Click link "Details"',
    'Click "Quarterly report"',
    '(Not recorded: click on something with no name)',
    '(Not recorded: right click)',
    '(Not recorded: double-click on "Quarterly report")',
  ]);
});

test('typing: the final value once, a click into the field is not a step, multi-line Enter is typing', async ({ page }) => {
  const r = await open(page);
  await page.click('#company');
  await page.keyboard.type('Acme');
  await page.fill('#notes', '');
  await page.locator('#notes').pressSequentially('one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  await page.click('#rich');
  await page.keyboard.type('hi "there"');
  await page.keyboard.press('Control+a');
  await page.locator('#save').press('Control+k');
  await page.fill('#company', '');
  expect(await r.settled()).toEqual([
    'Type "Acme" in "Company"',
    'Type "one two" in "Notes"',
    `Type "hi 'there'" in "Message"`,
    '(Not recorded: Ctrl+K)',
    'Type "" in "Company"',
  ]);
});

test('an autocomplete pick and a menu that closes on pointer down are both recorded, in order', async ({ page }) => {
  const r = await open(page);
  await page.click('#city');
  await page.keyboard.type('Lon');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.click('text=London, UK');
  await page.click('#more');
  await page.click('text=Archive');
  expect(await r.settled()).toEqual([
    'Type "Lon" in "City"',
    'Press ArrowDown 2 times',
    'Click option "London, UK" (item 1, "London, UK", list "Cities")',
    'Click button "Actions"',
    'Click menuitem "Archive"',
  ]);
});

test('select, checkbox through its label, radios in a group, and a file', async ({ page }) => {
  const r = await open(page);
  await page.locator('#status').pressSequentially('Q'); // selectOption's events are not trusted ones
  await page.click('text=Active');
  await page.click('text=Active');
  await page.click('text=Yearly');
  // Nor are setInputFiles': this is what a file chooser does.
  const { root } = await r.cdp.send('DOM.getDocument');
  const { nodeId } = await r.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' });
  await r.cdp.send('DOM.setFileInputFiles', { nodeId, files: [fileURLToPath(import.meta.url)] });
  expect(await r.settled()).toEqual([
    'Choose "Qualified" in "Status"',
    'Check "Active"',
    'Uncheck "Active"',
    'Choose "Yearly" in "Billing"',
    '(Not recorded: file upload)',
  ]);
});

test('Enter in a form is one step; Enter and Space on a control are a click on it', async ({ page }) => {
  const r = await open(page);
  await page.fill('[name=q]', 'acme');
  await page.keyboard.press('Enter');
  await page.locator('#save').press('Enter');
  await page.locator('#save').press('Space');
  await page.locator('#active').press('Space');
  await page.locator('text=Details').press('Enter');
  expect(await r.settled()).toEqual([
    'Type "acme" in "Search"',
    'Press Enter',
    'Click button "Save"',
    'Click button "Save"',
    'Check "Active"',
    'Click link "Details"',
  ]);
  await expect(page.locator('#log')).toHaveText('submitted;');
});

test('the row, list item or card around the target', async ({ page }) => {
  const r = await open(page);
  await page.locator('tr', { hasText: 'Acme Ltd' }).getByRole('button').click();
  await page.click('text=Remove');
  await page.click('text=Pay');
  expect(await r.settled()).toEqual([
    'Click button "Edit" (row 3, "Acme Ltd", table "Contacts")',
    'Click button "Remove" (item 2, "Milk", list "Groceries")',
    'Click button "Pay" (card 1, "Invoice 7")',
  ]);
});

test('drags are named, scripted events add nothing, and the page cannot see or use the binding', async ({ page }) => {
  const r = await open(page);
  await page.click('#scripted');
  await page.click('#forged');
  await page.locator('h1').dragTo(page.locator('#log'), { force: true, targetPosition: { x: 100, y: 1 } });
  expect(await r.settled()).toEqual(['Click button "Run script"', 'Click button "Forge"', '(Not recorded: drag)']);
  expect(await page.evaluate((name) => (window as any)[name].toString(), RECORDER_BINDING)).toBe('() => {}');
});

test('a form with fields named like DOM properties is still recorded', async ({ page }) => {
  const r = await open(page);
  // Playwright's own lookups break on such names too: find the controls first, then use the mouse and keyboard.
  const centre = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  await page.locator('#shadowing').scrollIntoViewIfNeeded();
  const [children, parentNode, button] = [await centre('[name=children]'), await centre('[name=parentNode]'), await centre('#shadowing button')];
  await page.evaluate(() => {
    for (const name of ['getAttribute', 'nodeType', 'nodeName', 'labels', 'querySelector', 'getRootNode', 'classList']) {
      const input = document.createElement('input');
      input.name = name;
      input.hidden = true;
      document.getElementById('shadowing')!.append(input);
    }
  });
  await page.mouse.click(...children);
  await page.keyboard.type('2');
  await page.mouse.click(...parentNode);
  await page.keyboard.type('Ann');
  await page.mouse.click(...button);
  expect(await r.settled()).toEqual(['Type "2" in "Children"', 'Type "Ann" in "Parent"', 'Click button "Add family"']);
});

test('no kind of secret field ever yields its value, shown or not', async ({ page }) => {
  const r = await open(page);
  const secret = (n: number) => `zq${n}x9`;
  await page.locator('#pw').pressSequentially(secret(1));
  await page.click('#show');
  await page.locator('#pw').pressSequentially(secret(2));
  await page.getByLabel('One-time').fill(secret(3));
  await page.getByLabel('Card', { exact: true }).fill(secret(4));
  await page.getByLabel('Card expiry year').pressSequentially('2031');
  await page.getByLabel('PIN').fill(secret(5));
  await page.getByLabel('Security code').fill(secret(6));
  // As a password manager fills: a value set with no click or key.
  await page.getByLabel('API token').fill(secret(7));
  await page.getByLabel('Field A').fill(secret(8));
  await page.getByLabel('Field B').fill(secret(9));
  // A show-password control that swaps in a new field, never focused while it was a password.
  await page.click('#replace');
  await page.locator('#swapped').fill(secret(10));
  // Inside a shadow root, shown after it was focused.
  await page.locator('#host input').focus();
  await page.click('text=Reveal');
  await page.locator('#host input').fill(secret(11));
  await page.locator('#pw').press('Control+k');
  const steps = await r.settled();
  expect(r.messages.join('\n')).not.toMatch(/zq\d+x9|2031/);
  expect(steps.filter((s) => s.startsWith('Type') || s.startsWith('Choose'))).toEqual(
    [
      'Password', 'Password', 'One-time', 'Card', 'Card expiry year', 'PIN', 'Security code', 'API token', 'Field A', 'Field B', 'Swapped', 'Vault key',
      'Password', // the chord deleted to the end of the line
    ].map((name) => (name === 'Card expiry year' ? `Choose a hidden value in "${name}" (ask me)` : `Type a hidden value in "${name}" (ask me)`)),
  );
});

test('a cross-origin frame records too', async ({ page }) => {
  await page.goto(fixtureUrl('recorder.html'));
  const frame = page.frames().find((f) => f.url().includes('frame-child'))!;
  await frame.waitForLoadState();
  const r = await record(frame);
  await frame.locator('button').first().click();
  await expect.poll(() => r.steps()).toEqual([expect.stringMatching(/^Click button "/)]);
});

test('later documents are recorded too, and a press that leaves the page is still sent', async ({ page }) => {
  const r = await open(page);
  await page.evaluate(() => document.getElementById('save')!.addEventListener('pointerdown', () => location.assign('table.html')));
  await page.hover('#save');
  await page.mouse.down();
  await page.waitForURL('**/table.html');
  await page.mouse.up();
  await page.goto(fixtureUrl('recorder.html'));
  await page.click('#icon');
  expect(await r.settled()).toEqual(['Click button "Save"', 'Click button "Close panel"']);
});

test('stopping removes the listeners; a second recording of the same document records once', async ({ page }) => {
  const first = await open(page);
  await first.stop();
  await page.click('#save');
  await page.waitForTimeout(200);
  expect(first.messages).toEqual([]);
  // Armed again without a stop, as after a recording that could not remove its listener: the old one is replaced.
  await record(page);
  const third = await record(page);
  await page.click('#icon');
  expect(await third.settled()).toEqual(['Click button "Close panel"']);
});

/** Whether the recorder's listener is still in the page, asked through its own world. */
async function listening(page: Page): Promise<boolean> {
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: RECORDER_WORLD });
  const { result } = await cdp.send('Runtime.evaluate', { expression: '!!globalThis.__shRecorder', contextId: executionContextId, returnByValue: true });
  await cdp.detach();
  return result.value;
}

test('without an acknowledgement the listener removes itself', async ({ page }) => {
  await page.goto(fixtureUrl('recorder.html'));
  const r = await record(page, { acknowledge: false });
  await page.click('#save');
  await expect.poll(() => r.messages.length).toBe(1);
  await page.waitForTimeout(11_000);
  await page.click('#save');
  await page.waitForTimeout(200);
  expect(r.messages).toHaveLength(1);
});

test('a page restored from the back/forward cache after the recording ended removes its listener', async ({ page }) => {
  await page.goto(fixtureUrl('recorder.html'));
  await page.evaluate(() => addEventListener('pageshow', (e) => (document.title = e.persisted ? 'restored' : 'loaded')));
  const r = await record(page);
  await page.goto(fixtureUrl('table.html'));
  await r.cdp.detach();
  await page.evaluate(() => history.back()); // no load event for a restored page
  await expect(page).toHaveTitle('restored');
  await expect.poll(() => listening(page), { timeout: 15_000 }).toBe(false);
});
