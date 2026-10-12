/**
 * Open `tabId`'s own sidebar (spec §12.3). Call it synchronously inside the user gesture: open() fails after an
 * await. Used by the toolbar button and by a sidebar that Edge shows over another tab (App.tsx).
 */
export function openSidebar(tabId: number): void {
  const warn = (e: unknown) => console.warn('Opening the sidebar failed:', e); // e.g. the gesture was lost, the tab closed
  browser.sidePanel.setOptions({ tabId, path: `sidepanel.html?tabId=${tabId}`, enabled: true }).catch(warn);
  browser.sidePanel.open({ tabId }).catch(warn);
}
