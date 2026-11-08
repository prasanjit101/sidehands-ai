// Opt-in attention notifications (spec §10, §12.1, A15). One fixed-text notice mirrors the `!` badge: shown only while
// the user granted the optional `notifications` permission and is not looking at the task tab, cleared when the
// attention ends. It never carries page details (no title, URL, reason, or task text).

import { openSidebar } from './sidebar';

export const NOTICE_PREFIX = 'attention:';

/** Best-effort: a revoked permission or a closed tab must never throw at the badge path. */
function clearNotice(notificationId: string): void {
  void browser.notifications?.clear(notificationId).catch(() => {});
}

/**
 * Show the tab's notice if the permission is granted and the user is not looking at the task tab, and the attention is
 * still wanted (`wanted()` is read after the checks and once more after `create`, spec §10).
 */
export async function showAttentionNotice(
  tabId: number,
  wanted: () => boolean,
): Promise<'shown' | 'no_permission' | 'in_view' | 'unwanted' | 'failed'> {
  try {
    if (!(await browser.permissions.contains({ permissions: ['notifications'] }))) return 'no_permission';
    const tab = await browser.tabs.get(tabId);
    // Only the active tab of a focused window counts as in view: the user is looking at it (spec §10).
    if (tab.active && (await browser.windows.get(tab.windowId))?.focused) return 'in_view';
    if (!wanted()) return 'unwanted';
    await browser.notifications.create(NOTICE_PREFIX + tabId, {
      type: 'basic',
      iconUrl: browser.runtime.getURL('/icon/128.png'),
      title: 'Gentic Browser AI',
      message: 'A task needs your attention. Click to open it.',
    });
    // The card may have been answered while create() was in flight: the notice is already on screen, so clear it.
    if (!wanted()) {
      clearAttentionNotice(tabId);
      return 'unwanted';
    }
    return 'shown';
  } catch {
    return 'failed'; // e.g. the tab closed, or the permission was revoked mid-check
  }
}

export function clearAttentionNotice(tabId: number): void {
  clearNotice(NOTICE_PREFIX + tabId);
}

/** A restarted worker inherits a notice left on screen (a new worker's badge is `null`): sweep them at startup. */
export function clearAttentionNotices(): void {
  void browser.notifications
    ?.getAll()
    .then((all) => {
      for (const id of Object.keys(all)) if (id.startsWith(NOTICE_PREFIX)) clearNotice(id);
    })
    .catch(() => {});
}

/**
 * Activate the task tab, then open its own sidebar, all inside the click's user gesture (spec §10). Chromium delivers
 * `notifications.onClicked` with a gesture, and `sidePanel.open()` needs it synchronously: nothing is awaited before it.
 * Activation comes first because Edge opens a panel only for its window's active tab (edge-support.md E3); it is
 * asynchronous, so on Edge `open()` may still see the old active tab and fail — the tab is activated regardless.
 */
export function onAttentionNoticeClicked(notificationId: string): void {
  const match = /^attention:(\d+)$/.exec(notificationId);
  if (!match) return;
  const tabId = Number(match[1]);
  clearNotice(notificationId);
  browser.tabs
    .update(tabId, { active: true })
    .then((tab) => {
      if (tab) return browser.windows.update(tab.windowId, { focused: true });
    })
    .catch(() => {}); // the tab was closed after its notice appeared: activate nothing else
  openSidebar(tabId);
}

/** Register the click listener once: at startup, and again when the user grants the permission (spec §6.2, §12.1). */
export function listenForNoticeClicks(): void {
  if (!browser.notifications || browser.notifications.onClicked.hasListener(onAttentionNoticeClicked)) return;
  browser.notifications.onClicked.addListener(onAttentionNoticeClicked);
}
