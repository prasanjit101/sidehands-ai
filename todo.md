- **Agent-active glow — parked (not part of the checkpoint/model-switch or notifications plans).** Goal: make it obvious that the agent is using a tab right now. Platform limit: extensions cannot decorate the window edge or the tab strip; the only surfaces are the toolbar icon, the sidebar, and the page (content script). Partly covered today by the global badge (`•` working, `!` needs you) and Chrome's own debugger infobar while attached.
  - Cheapest honest version: glow on the sidebar frame + a distinct toolbar icon state while running. Zero new permissions. Not visible from another tab (Chrome's panel is per-tab).
  - Only version that reads as "this tab": an in-page inset glow from a content script. Needs `<all_urls>` + `scripting`, which conflicts with the minimal-permission stance and fails on `chrome://` pages.
  - **`tabs.update()` has no `title` property**, so a title change (or favicon) is only possible by a content script rewriting `document.title` — same broad permission, plus SPA title fights, history/bookmark leakage, and fragile restore. Not recommended.
  - Ranked by cost/benefit:
    1. Toolbar icon state + `action.setTitle` tooltip while running — no permission, visible from any tab, tooltip can name the tab/task.
    2. Sidebar glow/strip while running — no permission, precise, but only visible when that sidebar shows (Chrome hides A's panel on B; Edge keeps one per window).
    3. Make the existing "Other running" card in B's sidebar louder — no permission, precise, needs B's sidebar open.
    4. Tab group colour/name (`tabs.group` + `tabGroups.update`) — the only real tab-strip signal; needs the `tabGroups` permission and moves the user's tab into a group (reorder + restore conflicts).
    5. Content-script glow / `document.title` / favicon — needs `<all_urls>`; page mutation, title fights, breaks on `chrome://`.
  - Recommendation: 1 + 2 + 3 (zero permissions); skip 5; 4 only if the tab strip matters enough.
  - If built: its own small plan after the notifications plan, with spec §3.5/§14 wording (no attention-hijacking or rapid changes) and an acceptance row next to A15, plus manual checks on Chrome and Edge.
- Can we add JSON render support in the UI?
