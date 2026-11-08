// The attention notice (spec §10, §12.1, A15): one fixed-text notification mirrors the `!` badge, and a click opens
// the task tab's own sidebar inside the click's gesture. Only the outside world is faked (the browser); the module and
// openSidebar() run for real.

import { beforeEach, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  NOTICE_PREFIX,
  clearAttentionNotices,
  listenForNoticeClicks,
  onAttentionNoticeClicked,
  showAttentionNotice,
} from '../../lib/shared/attention-notice';

const TITLE = 'Gentic Browser AI';
const MESSAGE = 'A task needs your attention. Click to open it.';
const ICON = 'chrome-extension://test-extension-id/icon/128.png';
const noticeId = (tabId: number) => `${NOTICE_PREFIX}${tabId}`;
const options = () => ({ type: 'basic' as const, iconUrl: ICON, title: TITLE, message: MESSAGE });

/** The optional permission, as the Settings toggle grants or revokes it. */
function notificationsGranted(granted: boolean) {
  return vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(granted as never);
}

/** The fake focuses a window only when it is created focused, and `tabs.create` joins the focused window. */
async function backgroundTaskTab(): Promise<{ tabId: number; windowId: number }> {
  const window = (await fakeBrowser.windows.create({ focused: true }))!;
  const tab = (await fakeBrowser.tabs.create({ windowId: window.id!, url: 'https://shop.test/' }))!;
  return { tabId: tab.id!, windowId: window.id! };
}

beforeEach(() => {
  vi.restoreAllMocks();
  fakeBrowser.reset();
});

test("a click opens the task tab's own sidebar inside the gesture", async () => {
  const { tabId } = await backgroundTaskTab();
  const setOptions = vi.spyOn(fakeBrowser.sidePanel, 'setOptions').mockImplementation((async () => {}) as never);
  const open = vi.spyOn(fakeBrowser.sidePanel, 'open').mockImplementation((async () => {}) as never);
  const update = vi.spyOn(fakeBrowser.tabs, 'update');
  await fakeBrowser.notifications.create(noticeId(tabId), options());

  onAttentionNoticeClicked(noticeId(tabId)); // no await: the panel must open inside the gesture

  expect(open).toHaveBeenCalledWith({ tabId });
  expect(setOptions).toHaveBeenCalledWith({ tabId, path: `sidepanel.html?tabId=${tabId}`, enabled: true });
  expect(update).toHaveBeenCalledWith(tabId, { active: true });
  // Edge only opens a panel for its window's active tab, so activation comes first (E3).
  expect(update.mock.invocationCallOrder[0]!).toBeLessThan(open.mock.invocationCallOrder[0]!);
  await vi.waitFor(async () => expect(await fakeBrowser.notifications.getAll()).toEqual({}));
});

test('foreign or malformed ids do nothing', () => {
  const open = vi.spyOn(fakeBrowser.sidePanel, 'open').mockImplementation((async () => {}) as never);
  const update = vi.spyOn(fakeBrowser.tabs, 'update');

  for (const id of ['other:7', 'attention:', 'attention:7x']) onAttentionNoticeClicked(id);

  expect(open).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test('a click for a closed tab activates nothing else and does not throw', async () => {
  vi.spyOn(fakeBrowser.sidePanel, 'setOptions').mockImplementation((async () => {}) as never);
  vi.spyOn(fakeBrowser.sidePanel, 'open').mockImplementation((async () => {}) as never);
  const { windowId } = await backgroundTaskTab();
  const userTab = (await fakeBrowser.tabs.create({ windowId, url: 'https://shop.test/other', active: true }))!;

  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  try {
    onAttentionNoticeClicked(noticeId(99)); // the tab was closed after its notice appeared
    await new Promise((resolve) => setTimeout(resolve, 0)); // let a rejection surface
  } finally {
    process.off('unhandledRejection', onRejection);
  }

  expect(rejections).toEqual([]);
  expect((await fakeBrowser.tabs.get(userTab.id!))?.active).toBe(true);
});

test('notifications turned on while running: a later click is handled', async () => {
  const { tabId } = await backgroundTaskTab();
  vi.spyOn(fakeBrowser.sidePanel, 'setOptions').mockImplementation((async () => {}) as never);
  const open = vi.spyOn(fakeBrowser.sidePanel, 'open').mockImplementation((async () => {}) as never);

  listenForNoticeClicks(); // startup, before the permission is granted
  listenForNoticeClicks(); // permissions.onAdded, when the user turns notifications on
  await fakeBrowser.notifications.onClicked.trigger(noticeId(tabId));

  expect(open).toHaveBeenCalledTimes(1);
});

test('shows one fixed-text notice only with permission and when the tab is out of view', async () => {
  const window = (await fakeBrowser.windows.create({ focused: true }))!;
  const inFront = (await fakeBrowser.tabs.create({ windowId: window.id!, url: 'https://shop.test/', active: true }))!;

  const permission = notificationsGranted(false);
  expect(await showAttentionNotice(inFront.id!, () => true)).toBe('no_permission');
  expect(fakeBrowser.notifications.getAllCreateOptions()).toEqual({});

  permission.mockResolvedValue(true as never);
  expect(await showAttentionNotice(inFront.id!, () => true)).toBe('in_view');
  expect(fakeBrowser.notifications.getAllCreateOptions()).toEqual({});

  const background = (await fakeBrowser.tabs.create({ windowId: window.id!, url: 'https://shop.test/other' }))!;
  expect(await showAttentionNotice(background.id!, () => true)).toBe('shown');
  expect(fakeBrowser.notifications.getAllCreateOptions()).toEqual({ [noticeId(background.id!)]: options() });
});

test('a notice no longer wanted after the checks is not shown', async () => {
  notificationsGranted(true);
  const { tabId } = await backgroundTaskTab();

  expect(await showAttentionNotice(tabId, () => false)).toBe('unwanted');

  expect(fakeBrowser.notifications.getAllCreateOptions()).toEqual({});
});

test('a revoked permission or a failed check never throws at the badge path', async () => {
  const { tabId } = await backgroundTaskTab();
  vi.spyOn(fakeBrowser.permissions, 'contains').mockRejectedValue(new Error('revoked') as never);

  await expect(showAttentionNotice(tabId, () => true)).resolves.toBe('failed');
  await expect(showAttentionNotice(999, () => true)).resolves.toBe('failed'); // the tab closed before the check

  expect(fakeBrowser.notifications.getAllCreateOptions()).toEqual({});
});

test('answered while create() was in flight: the notice is cleared', async () => {
  notificationsGranted(true);
  const { tabId } = await backgroundTaskTab();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const create = fakeBrowser.notifications.create.bind(fakeBrowser.notifications); // before the spy wraps it
  vi.spyOn(fakeBrowser.notifications, 'create').mockImplementation((async (id: string, opts: object) => {
    await gate; // the call stays in flight while the user answers the card
    return create(id as never, opts as never);
  }) as never);

  let wanted = true;
  const showing = showAttentionNotice(tabId, () => wanted);
  await vi.waitFor(() => expect(fakeBrowser.notifications.create).toHaveBeenCalled());
  wanted = false;
  release();

  await expect(showing).resolves.toBe('unwanted');
  expect(await fakeBrowser.notifications.getAll()).toEqual({});
});

test('a leftover notice from the previous worker is cleared at startup', async () => {
  await fakeBrowser.notifications.create(noticeId(7), options());
  await fakeBrowser.notifications.create('other:7', options());

  clearAttentionNotices();

  await vi.waitFor(async () => expect(await fakeBrowser.notifications.getAll()).toEqual({ 'other:7': true }));
});
