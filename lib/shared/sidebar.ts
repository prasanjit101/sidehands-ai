/**
 * Open the sidebar on `tabId` for the task of `taskTabId` (spec §12.3): its own task by default, or the task one of whose
 * helper tabs it is (`&on=`, spec §3.7). Call it synchronously inside the user gesture: open() fails after an await.
 * Used by the toolbar button, the helper-tab list, and by a sidebar that Edge shows over another tab (App.tsx).
 */
export function openSidebar(tabId: number, taskTabId = tabId): void {
  const warn = (e: unknown) => console.warn('Opening the sidebar failed:', e); // e.g. the gesture was lost, the tab closed
  const path = `sidepanel.html?tabId=${taskTabId}${taskTabId === tabId ? '' : `&on=${tabId}`}`;
  browser.sidePanel.setOptions({ tabId, path, enabled: true }).catch(warn);
  browser.sidePanel.open({ tabId }).catch(warn);
}
