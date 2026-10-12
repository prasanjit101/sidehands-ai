import { SessionController } from '../lib/session/controller';

export default defineBackground({
  type: 'module',
  main() {
    // No global panel: it would carry one conversation across tabs (spec §12.3).
    browser.sidePanel.setOptions({ enabled: false });

    // Every listener is registered synchronously at startup so a restarted worker gets its waking event (spec §6.2).
    const controller = new SessionController();

    browser.action.onClicked.addListener((tab) => {
      if (tab.id === undefined) return;
      // Not awaited: open() must run inside the click's user gesture.
      browser.sidePanel.setOptions({ tabId: tab.id, path: `sidepanel.html?tabId=${tab.id}`, enabled: true });
      browser.sidePanel.open({ tabId: tab.id });
    });

    browser.runtime.onConnect.addListener((port) => controller.onConnect(port));
    browser.sidePanel.onClosed.addListener((info) => controller.onPanelClosed(info));
    browser.tabs.onRemoved.addListener((tabId, info) => controller.onTabRemoved(tabId, info.isWindowClosing));
    browser.tabs.onActivated.addListener((info) => controller.onTabActivated(info.tabId, info.windowId));
    browser.tabs.onReplaced.addListener((added, removed) => controller.onTabReplaced(added, removed));
    browser.tabs.onAttached.addListener((tabId, info) => controller.onTabAttached(tabId, info.newWindowId));
    browser.tabs.onUpdated.addListener((tabId, change, tab) => controller.onTabUpdated(tabId, change, tab));
    browser.tabs.onCreated.addListener((tab) => controller.onTabCreated(tab));
  },
});
