# Helper Tabs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** While a task runs on its tab, the agent can open its own helper tabs in the background (Gmail, another site), work there, and come back, without ever switching the tab the user sees.

**Architecture:** One debugger attachment at a time, as today. `run.target` becomes "the working tab": `switch_tab` detaches it and attaches another of the task's tabs, so every existing tool acts on whichever tab is current with no change. Helper tabs are listed on the session record (persisted, pushed to the sidebar) and live in one collapsed tab group named after the task. Each turn starts on the main tab again.

**Tech Stack:** WXT MV3, `chrome.tabs` (`create`, `group`, `remove`, `update`), `chrome.tabGroups.update`, CDP via `chrome.debugger`, vitest, Playwright.

**Spec:** the design approved in conversation on 2026-11-22, written into `spec.md` §3.7 by Task 1.

## Global Constraints

- The agent never activates a tab: `tabs.create({ active: false })`; only the user's click in the sidebar may show one (spec §3.2).
- The agent may switch to or close only its own tabs: the session's main tab and its `helperTabs`. Any other tab id is refused and nothing attaches.
- At most `LIMITS.helperTabs = 5` helper tabs open at once.
- A helper tab the user brought to the front (`tabs.onActivated`) is theirs: the agent never closes it.
- The main tab is never closed by the agent.
- One running task across the extension; each task still belongs to one sidebar tab (CLAUDE.md invariants).
- New fields on `SessionRecord` are optional, so stored sessions load unchanged.

## Review Focus

- The user closes the helper tab the agent is working in: the run goes back to the main tab and keeps running (Task 1 unit test).
- The model passes another tab's id (the user's Gmail tab): refused, nothing attached (Task 1 unit + Task 2 e2e).
- The main tab sits inside a user's (possibly shared) group: helper tabs must not land in it (Task 2 e2e asserts the helper's group differs).
- Next turn after a helper-tab turn: it starts on the main tab, not the helper (Task 1 unit test).
- `open_tab` with a relative or non-http URL: refused before any tab is created (Task 1 unit test).

---

### Task 1: Helper tabs in the controller and tools

**Files:**
- Modify: `lib/shared/types.ts` (SessionRecord), `lib/shared/limits.ts`, `wxt.config.ts` (permission `tabGroups`)
- Modify: `lib/tools/context.ts`, `lib/tools/index.ts`, `lib/session/controller.ts`
- Modify: `spec.md` (§2.1 scope line, new §3.7, §5.2, §9 tool table, §12.1 permissions)
- Test: `tests/unit/controller-attention.test.ts` (new `describe('helper tabs (spec §3.7)')`)

**Interfaces:**
- Produces:
  - `SessionRecord.helperTabs?: { tabId: number; user?: boolean }[]`, `SessionRecord.helperGroupId?: number`
  - `LIMITS.helperTabs: 5`
  - `ToolContext.openTab(signal): Promise<ToolOutcome | null>` (null: a new background tab is now the working tab)
  - `ToolContext.switchTab(tabId: number, signal): Promise<ToolOutcome>`
  - `ToolContext.closeTab(tabId: number, signal): Promise<ToolOutcome>`
  - `ToolContext.tabs(): Promise<{ tab: number; main: boolean; current: boolean; url: string; title: string }[]>`
  - Host tools `open_tab { url }`, `switch_tab { tab: integer }`, `close_tab { tab: integer }`; each result's `data.tabs` is `ctx.tabs()`, and `open_tab`'s `data.tab` is the new id.

- [ ] **Step 1: Write the failing tests** (fake `tabs.group` / `tabGroups.update` with `vi.fn`; call tools from `h.tools`):
  - `open_tab opens a background tab in a collapsed group named after the task and makes it the working tab` — new tab `active: false`, `h.target.tabId` is the new tab, `tabGroups.update` called with `{ collapsed: true, title: expect.stringContaining('Find socks') }`, `state().session.helperTabs` has it.
  - `open_tab refuses a relative or non-http URL without opening a tab` — `{ url: '/x' }` and `{ url: 'file:///etc' }` → `rejected`, tab count unchanged.
  - `switch_tab refuses a tab that is not the task's and attaches nothing` — another `fakeBrowser.tabs.create` tab → `rejected`, `h.target.tabId` unchanged.
  - `close_tab closes an untouched helper and goes back to the main tab; never the main tab or one the user brought to the front` — after `controller.onTabActivated(helper2)`, closing helper2 → `rejected`, tab still exists.
  - `a sixth helper tab is refused`.
  - `when the user closes the working helper tab, the run goes back to the main tab and keeps running` — `h.signal({ type: 'detached', reason: 'target_closed' })` from the helper target → `h.target.tabId === main`, status `running`.
  - `the next turn starts on the main tab` — after a turn ends on a helper, a follow-up `message` attaches `main`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run tests/unit/controller-attention.test.ts -t "helper tabs"`
- [ ] **Step 3: Implement.**
  - `controller.attach(s, run, tabId = s.ownerTabId)`; `s.documentEpoch`/`s.tabUrl` only for the main tab (also in `onNavigated`).
  - `useTab(s, run, tabId)`: detach current, attach, clear page tools and rediscover (as `onNavigated` does for a new document).
  - `openTab`: refuse at the limit; `tabs.create({ windowId: s.ownerWindowId, url: 'about:blank', active: false })` (no index: never inside the main tab's group), `tabs.update({ autoDiscardable: false })`, `tabs.group` into `s.helperGroupId` (on failure a new group), `tabGroups.update({ title: clip('Agent · ' + task, 30), collapsed: true })`, record it, `useTab`.
  - `onDetached`: a helper target that detached (not `canceled_by_user`) → drop it, `useTab(main)`, note "The helper tab closed; the agent is back on the task tab."
  - `onTabRemoved`: drop the id from every session's `helperTabs`. `onTabActivated`: mark a helper `user: true`.
  - Journal `target.tabId` = the working tab's id.
  - Tools: `open_tab` validates `^https?://` first, then `ctx.openTab`, then the existing navigate `act()`; `switch_tab`/`close_tab` gate, then the context call.
  - `spec.md`: §3.7 "Helper tabs" with the rules from Global Constraints; §2.1 and §5.2 scope lines; the three tools in §9's table; `tabGroups` in §12.1.
- [ ] **Step 4: Run, expect PASS** — the same command, then `pnpm vitest run` and `pnpm run compile`.
- [ ] **Step 5: Commit** — "Let the agent work in background helper tabs".

### Task 2: Sidebar, agent instructions, real-browser journey, docs

**Files:**
- Modify: `entrypoints/sidepanel/Panels.tsx` (`HelperTabs`), `entrypoints/sidepanel/App.tsx` (render it next to `Grants`)
- Modify: `lib/agent/instructions.ts`, `lib/cdp/actions.ts` (new-tab hints at the two "new tabs are outside this task" lines), `lib/tools/index.ts` (click description)
- Modify: `docs/implementation/tools.md`, `docs/implementation/controller-and-background.md`, `docs/implementation/sidepanel-ui.md`, `docs/usage.md`, `status.md`
- Test: `tests/e2e/journeys.spec.ts` (J30), `tests/unit/instructions.test.ts`

**Interfaces:**
- Consumes: Task 1's tools and `SessionRecord.helperTabs`.
- Produces: `HelperTabs({ session })` — `<details>` "N tabs the agent opened", each live title (`tabs.get`) a button that shows it (`tabs.update(id, { active: true })`), and "Close all" (`tabs.remove(ids)`).

- [ ] **Step 1: Write the failing tests.**
  - `instructions.test.ts`: the instructions name `open_tab`, `switch_tab` and `close_tab` and still forbid acting on the user's other tabs.
  - `J30 helper tabs open, are read and closed in the background; another tab's id is refused (spec §3.7)`: A = `form.html`, user tab B in front. Script: `open_tab(table.html)` → `inspect_page` (sees the table) → `switch_tab(B's id)` is `rejected` → `switch_tab(A)` → `inspect_page` (sees the form) → `close_tab(helper)` → `finish`. Assert: B stayed active, A and the helper were never activated, the helper was in a collapsed group that is not A's, the helper is closed, B's typed text is intact.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run tests/unit/instructions.test.ts` and `pnpm test:e2e -g J30`
- [ ] **Step 3: Implement** the instruction lines, hints ("Use navigate with its URL, or open_tab to keep this page."), `HelperTabs`, docs and a `status.md` entry.
- [ ] **Step 4: Run, expect PASS** — the same, then `pnpm vitest run`, `pnpm run compile`, `pnpm test:e2e`.
- [ ] **Step 5: Commit** — "Show helper tabs in the sidebar and teach the agent to use them".
