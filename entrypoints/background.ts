import { SessionController } from '../lib/session/controller';
import { clearAttentionNotices, listenForNoticeClicks } from '../lib/shared/attention-notice';
import { openSidebar } from '../lib/shared/sidebar';

export default defineBackground({
  type: 'module',
  main() {
    // No global panel: it would carry one conversation across tabs (spec §12.3).
    browser.sidePanel.setOptions({ enabled: false }).catch(() => {}); // best effort; the per-tab setOptions owns the panel

    // Attention notices (spec §10): register the click before anything awaits, and sweep a notice the previous
    // worker left on screen (a restarted worker's badge is `null`, so it neither raises nor clears one).
    listenForNoticeClicks();
    clearAttentionNotices();

    // Every listener is registered synchronously at startup so a restarted worker gets its waking event (spec §6.2).
    const controller = new SessionController();

    browser.action.onClicked.addListener((tab) => {
      // On a helper tab: the sidebar of the task it belongs to (spec §3.7).
      if (tab.id !== undefined) openSidebar(tab.id, controller.taskTabOf(tab.id));
    });

    browser.runtime.onConnect.addListener((port) => controller.onConnect(port));
    browser.sidePanel.onClosed.addListener((info) => controller.onPanelClosed(info));
    browser.tabs.onRemoved.addListener((tabId, info) => controller.onTabRemoved(tabId, info.isWindowClosing));
    browser.tabs.onActivated.addListener((info) => controller.onTabActivated(info.tabId, info.windowId));
    browser.tabs.onReplaced.addListener((added, removed) => controller.onTabReplaced(added, removed));
    browser.tabs.onAttached.addListener((tabId, info) => controller.onTabAttached(tabId, info.newWindowId));
    browser.tabs.onUpdated.addListener((tabId, change, tab) => controller.onTabUpdated(tabId, change, tab));
    // Notifications are opt-in and the permission can be granted while the worker runs (spec §12.1).
    browser.permissions.onAdded.addListener(listenForNoticeClicks);
  },
});
