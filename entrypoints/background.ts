export default defineBackground({
  type: 'module',
  main() {
    // No global panel: it would carry one conversation across tabs (spec §12.3).
    browser.sidePanel.setOptions({ enabled: false });

    browser.action.onClicked.addListener((tab) => {
      if (tab.id === undefined) return;
      // Not awaited: open() must run inside the click's user gesture.
      browser.sidePanel.setOptions({ tabId: tab.id, path: `sidepanel.html?tabId=${tab.id}`, enabled: true });
      browser.sidePanel.open({ tabId: tab.id });
    });
  },
});
