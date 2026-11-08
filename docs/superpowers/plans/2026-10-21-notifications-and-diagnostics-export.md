# Attention Notifications and Failure Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Implementation note (2026-11-08):** every task's implementation and verification steps are done (`pnpm test` 685 passing, `pnpm compile` and `pnpm build` clean). The per-task **Commit** steps were skipped on purpose: the working tree already carried unrelated uncommitted work from earlier plans, so a per-task commit would have swept it in. The manual checks in Task 6 still need a real Chrome and Edge run.

**Goal:** Opt-in browser notifications when the active task needs the user, and diagnostics that survive a worker restart and say why each run ended.

**Architecture:** A notification mirrors the existing global `!` badge: when `SessionController.badge()` switches to `!`, a small module (`lib/shared/attention-notice.ts`) shows one fixed-text notification if the user granted the optional `notifications` permission and isn't looking at the task tab, and clears it when the badge leaves `!`. A click on it activates the task tab and opens its own sidebar synchronously inside the click's user gesture. The diagnostics export already exists (`diagnostics_export`, Debug → Export diagnostics); this plan persists its ring buffer in `storage.session`, tags every run end with a cause class, and adds a per-session summary.

**Tech Stack:** WXT 0.21 MV3, TypeScript, React 19, Vitest 5 with `wxt/testing/fake-browser` and `fake-indexeddb`.

**Spec:** `spec.md` §10, §12.1, §15 (also §3.5, §13, §14, A15)

## Global Constraints

- Chrome and Edge 142+, MV3; extension-page CSP unchanged (`script-src 'self' 'wasm-unsafe-eval'`), no `unsafe-eval`, no new dependencies, no new network destinations (spec §12.2, §13).
- `sidePanel.open()` runs synchronously inside the user gesture; nothing is awaited before it (CLAUDE.md invariant).
- Never activate the task tab except in direct response to the user's click on the notification (spec §3.2, §3.5, §10: "Routine progress never activates it").
- Notifications only for pending attention, never for routine progress or token output; no sound, focus change, or rapid badge change from progress (spec §14).
- Notification content omits page details: no tab title, URL, reason, dialog text, or task text (spec §10 "omit sensitive page details by default"; §13 no credentials in notifications).
- `notifications` is an optional permission, requested from a user click when the user turns the feature on (spec §12.1).
- Diagnostics stay local; the export must carry no key, typed field value, task text, page text, or page URL (spec §13, §15, A25).
- Diagnostics must distinguish provider/network failure, browser action failure, cancellation, and uncertain external outcome (spec §15).
- The user runs real-browser checks by hand: no headed/automated stand-ins for them; list them in Task 6.

## Review Focus

1. The user answers the card (or Stop) while the notice's permission and tab checks are still pending: no notification may remain on screen. Test in Task 2.
2. A notification is clicked after its tab was closed: no other tab is activated, nothing throws, no unhandled rejection. Test in Task 1.
3. The user turns notifications on while the worker is running (no restart), then clicks a notice: the click is handled. Test in Task 1.
4. Permission not granted or revoked from the extensions page: the attention path never throws, the badge still shows `!`, no notification. Test in Task 2.
5. A provider error whose text echoes the key, plus a task, a filled value, and a page URL with a query token: none of them appear in the export. Test in Task 5.

---

### Task 1: Notification module, click handling, and permission

**Files:**
- Create: `lib/shared/attention-notice.ts`
- Create: `public/icon/128.png` (placeholder; WXT adds it to manifest `icons`)
- Modify: `entrypoints/background.ts`
- Modify: `wxt.config.ts` (manifest `optional_permissions: ['notifications']`)
- Test: `tests/unit/attention-notice.test.ts`

**Interfaces:**
- Produces:
  - `export const NOTICE_PREFIX = 'attention:'` (notification id is `attention:<tabId>`)
  - `export async function showAttentionNotice(tabId: number, wanted: () => boolean): Promise<'shown' | 'no_permission' | 'in_view' | 'unwanted' | 'failed'>`
  - `export function clearAttentionNotice(tabId: number): void`
  - `export function clearAttentionNotices(): void`: clears every `attention:*` notification (a leftover from the previous worker).
  - `export function onAttentionNoticeClicked(notificationId: string): void`
  - `export function listenForNoticeClicks(): void` (idempotent; no-op when `browser.notifications` is undefined)

Behavior to implement:
- `showAttentionNotice`: returns `'no_permission'` unless `browser.permissions.contains({ permissions: ['notifications'] })` is true; `'in_view'` when the tab is active and its window is focused (`tabs.get` then `windows.get(tab.windowId).focused`); `'unwanted'` when `wanted()` is false after those awaits. Then, in the same synchronous tick as the `wanted()` check, `browser.notifications.create('attention:<tabId>', { type: 'basic', iconUrl: browser.runtime.getURL('/icon/128.png'), title: 'Gentic Browser AI', message: 'A task needs your attention. Click to open it.' })`. Once `create` resolves, check `wanted()` again: if it is false by then, the card was answered while the call was in flight, so clear the notice and return `'unwanted'` (Review Focus 1; `clear` may already have run and no-op'd). Any thrown or rejected call (including a closed tab) gives `'failed'`. The body is `async`, so a fake that throws synchronously still becomes `'failed'`.
- `clearAttentionNotice`: `browser.notifications?.clear(id)`, errors swallowed.
- `clearAttentionNotices`: `browser.notifications?.getAll()` then clear every id that starts with `NOTICE_PREFIX`, errors swallowed. A worker restart leaves the old notification on screen (a new worker's `badgeText` is `null`, so it neither raises nor clears one), and `main()` sweeps them before the first `badge()`.
- `onAttentionNoticeClicked`: ignore ids that don't match `/^attention:(\d+)$/`. Otherwise, with no `await` before the open: clear the notice, call `browser.tabs.update(tabId, { active: true })` (then focus its window with `windows.update(windowId, { focused: true })` once that resolves), and call `openSidebar(tabId)` from `lib/shared/sidebar.ts`. Tab activation comes first because Edge opens a panel only for its window's active tab (edge-support.md E3). Chromium dispatches `notifications.onClicked` with a user gesture (`extension_notification_handler.cc`: `UserGestureState::kEnabled`), and `sidePanel.open` requires one (`side_panel_api.cc`), so open must stay synchronous. Activation is asynchronous, so on Edge the `open()` may still see the old active tab; the click has at least activated the tab by the time it fails, and the user can click the toolbar (manual check 3). Errors are swallowed.
- `background.ts`: call `listenForNoticeClicks()` and `clearAttentionNotices()` synchronously in `main()` (spec §6.2), and register `browser.permissions.onAdded.addListener(listenForNoticeClicks)`. `listenForNoticeClicks` adds the listener only when `!browser.notifications.onClicked.hasListener(onAttentionNoticeClicked)`.
- Icon: a 128×128 solid-colour PNG, generated once with a throwaway Node script using `zlib` (no dependency). It is a placeholder until the Chrome Web Store unit brings a real logo.

- [x] **Step 1: Write the failing tests** in `tests/unit/attention-notice.test.ts` (fakeBrowser; `fakeBrowser.reset()` in `beforeEach`; spy `fakeBrowser.permissions.contains`, `fakeBrowser.sidePanel.open`/`setOptions` with `vi.spyOn(...).mockImplementation(async () => {})`):
  - `'a click opens the task tab's own sidebar inside the gesture'`: create tab 7 (inactive). Call `onAttentionNoticeClicked('attention:7')`, then assert **synchronously, with no await before the assertions**: `sidePanel.open` was called with `{ tabId: 7 }`, `setOptions` with `{ tabId: 7, path: 'sidepanel.html?tabId=7', enabled: true }`, and `tabs.update` with `(7, { active: true })`, in a call order where `tabs.update` precedes `sidePanel.open`. After awaiting, `notifications.getAll()` has no `attention:7`.
  - `'foreign or malformed ids do nothing'`: `'other:7'`, `'attention:'`, `'attention:7x'` → no `open`, no `tabs.update`.
  - `'a click for a closed tab activates nothing else and does not throw'`: tab 99 doesn't exist. Call `onAttentionNoticeClicked('attention:99')`, flush, and assert no unhandled rejection (`process.on('unhandledRejection')` spy unchanged) and no other tab's `active` changed.
  - `'notifications turned on while running: a later click is handled'`: `listenForNoticeClicks()` called twice (as startup and `onAdded` would). Trigger `fakeBrowser.notifications.onClicked.trigger('attention:7')` and assert `sidePanel.open` was called exactly once.
  - `'shows one fixed-text notice only with permission and when the tab is out of view'`: permission false → `'no_permission'`, nothing created. Permission true, tab active in the **focused** window → `'in_view'`. Tab in background → `'shown'`, and `getAllCreateOptions()['attention:7']` has exactly the title and message above.
  - `'a notice no longer wanted after the checks is not shown'`: `wanted` returns false → `'unwanted'`, nothing created.
  - `'answered while create() was in flight: the notice is cleared'`: spy `notifications.create` so it awaits a deferred promise and then calls the real fake (`mockImplementation(async (id, opts) => { await gate; return realCreate(id, opts); })`); create the notice, make `wanted()` false, resolve the gate, flush → `getAll()` is empty (the post-create re-check cleared it). Without the re-check the notice would survive, so the test fails if that step is missing.
  - `'a leftover notice from the previous worker is cleared at startup'`: create `attention:7` by hand, call `clearAttentionNotices()`, then `getAll()` is empty and an unrelated id survives.
- [x] **Step 2: Run:** `pnpm exec vitest run tests/unit/attention-notice.test.ts`. Expected: FAIL (module missing).
- [x] **Step 3: Implement** the module, the icon, the background wiring, and `optional_permissions`.
- [x] **Step 4: Run** the test file, then `pnpm compile` and `pnpm build`. Expected: PASS, and `.output/chrome-mv3/manifest.json` has `"optional_permissions": ["notifications"]` and an `icons` entry for 128.
- [ ] **Step 5: Commit** `feat: attention notice module and click handling (spec §10)`.

### Task 2: Controller shows and clears the notice with the `!` badge

**Files:**
- Modify: `lib/session/controller.ts` (`badge()`, around lines 2094–2102)
- Test: `tests/unit/controller-attention.test.ts` (new `describe('attention notifications (spec §3.5, §10, A15)')`)

**Test note:** the fake browser never marks a window focused unless one is created or updated with `focused: true` (`windows.get(...).focused` is `false` by default). The "user is on the task tab" test must therefore run `await fakeBrowser.windows.update(p.windowId, { focused: true })` first; the "background tab" test leaves it unfocused. `sidebar()` already returns `windowId`.

**Interfaces:**
- Consumes: `showAttentionNotice`, `clearAttentionNotice` from Task 1.
- Produces: diag kind `attention.notice` with `{ result }` (the value `showAttentionNotice` returned).

Behavior: in `badge()`, when the text changes to `'!'`, set a field `noticeTab = a.ownerTabId` and call `showAttentionNotice(tabId, () => this.noticeTab === tabId)`, logging its result with `diag`. When the text changes away from `'!'`, clear the notice for `noticeTab` and set it to `null`. A queued second card doesn't change the badge, so it shows no second notice. At startup `badgeText` is `null`, so a new worker never raises one; `init()` turns active sessions into `interrupted`, and Task 1's `clearAttentionNotices()` sweeps any notice the previous worker left on screen.

- [x] **Step 1: Write the failing tests.** Use `sidebar({ active: false })` for a background task tab and raise attention the way the existing dialog tests do: `h.signal!(dialog('Delete account MARKER-DIALOG?'))`. Spy `fakeBrowser.permissions.contains`.
  - `'a card on a background task tab shows one notice without page details, and answering it clears it'`: with permission true, raise a dialog. Assert `getAllCreateOptions()['attention:<tabId>']` exists, and `JSON.stringify` of it contains neither `MARKER-DIALOG` nor the tab URL. Respond `'dialog_accept'` and assert the notice is gone. The task tab is still inactive (`tabs.get(tabId).active === false`).
  - `'no notice while the user is on the task tab'`: the fake only focuses a window it creates focused (`fakeBrowser.windows.update(..., { focused: true })` is ignored by @webext-core/fake-browser 2.0.1; `windows.create({ focused: true })` and putting the tab in it is the equivalent), then `sidebar({ active: true })` → none created; diag has `attention.notice` `{ result: 'in_view' }`.
  - `'without the permission: the badge still shows and nothing throws'`: permission false → none created. The badge path still sets `!`: spy `fakeBrowser.action.setBadgeText` and expect a call with `{ text: '!' }`.
  - `'routine progress never notifies'`: permission true. Run a turn with tool calls (`inspect_page` through `h.tools`) and assistant text, end it with `h.end(...)`. `notifications.getAll()` is empty and `sidePanel.open` was never called.
  - `'answered before the checks finish: no notice remains'`: `permissions.contains` returns a deferred promise. Raise the dialog, answer it, then resolve the promise → `getAll()` is empty.
- [x] **Step 2: Run:** `pnpm exec vitest run tests/unit/controller-attention.test.ts -t "attention notifications"`. Expected: FAIL.
- [x] **Step 3: Implement** the `badge()` change and the `noticeTab` field.
- [x] **Step 4: Run** the full `pnpm test` and `pnpm compile`. Expected: all pass. Existing tests run with `permissions.contains` unmocked; Task 1's async body turns that into `'failed'`.
- [ ] **Step 5: Commit** `feat: notify when the active task needs the user (spec §3.5, A15)`.

### Task 3: Settings toggle

**Files:**
- Modify: `entrypoints/sidepanel/Panels.tsx` (new `export function NotifySetting()`)
- Modify: `entrypoints/sidepanel/App.tsx` (render `<NotifySetting />` in the Settings `<details>`, before `<PrivacyNote />`)

**Interfaces:**
- Consumes: nothing new from the worker. The granted permission *is* the setting, so there's no pref and no protocol change.

Behavior: a checkbox labelled "Notify me when a task needs me", checked iff `browser.permissions.contains({ permissions: ['notifications'] })`, read on mount. Checking it calls `browser.permissions.request({ permissions: ['notifications'] })` directly in the `onChange` handler (no await before it; the request needs the click's gesture) and sets the box to the result. Unchecking calls `browser.permissions.remove(...)`. Help text below it, `muted`: "Shown only while you're on another tab or app. It never includes page details. If nothing appears, allow notifications for your browser in your system settings."

- [x] **Step 1: Implement** the component and render it. Add one static-render assertion to `tests/unit/sidepanel-ui.test.ts`: the Settings section contains the label "Notify me when a task needs me" and its checkbox is unchecked (the fake has no permission), so a broken render is caught without a permission prompt.
- [x] **Step 2: Run** `pnpm test` (the static-render tests in `sidepanel-ui.test.ts` must still pass), `pnpm compile`, and `pnpm build`. Expected: PASS. The permission flow itself is covered by manual checks 1 and 6 (Task 6); a static render can't show a prompt.
- [ ] **Step 3: Commit** `feat: settings toggle for attention notifications`.

### Task 4: Diagnostics survive a worker restart

**Files:**
- Modify: `lib/shared/diag.ts` (and its header comment: persistence now lives here, not "the controller persists/exports it")
- Modify: `lib/session/controller.ts` (`init()` at line 492: `await diagRestore()` before the first `diag('runtime', …)`)
- Test: `tests/unit/diag.test.ts` (new)

**Interfaces:**
- Produces: `export async function diagRestore(): Promise<void>`. It loads `storage.session['diagnostics']` (an array of `DiagEntry`), puts those entries before the ones logged since start, keeps the newest 2,000, and turns on persistence. After that, each `diag()` schedules one debounced (1,000 ms) write of the whole ring to `storage.session['diagnostics']`. A malformed stored value is ignored. `diag()` and `diagSnapshot()` keep their signatures. Without `diagRestore()` (tests, other contexts) nothing is written.
- A worker that dies inside the debounce window loses its last second of entries; that is the accepted ceiling, not a bug to fix.

- [x] **Step 1: Write the failing tests** (fakeBrowser, fake timers):
  - `'entries logged before a worker restart are still there after it'`: `diagRestore()`, then `diag('a')`, `diag('b')`, then advance 1,000 ms. `vi.resetModules()`, re-import `lib/shared/diag`, `diag('c')`, `await diagRestore()` → `diagSnapshot().map(e => e.kind)` equals `['a', 'b', 'c']`.
  - `'the restored ring keeps the newest 2,000'`: store 2,000 entries, log 1 more after restore → length 2,000, last kind is the new one.
  - `'nothing is written until the worker opts in'`: `diag('x')`, advance timers → `storage.session.get('diagnostics')` is empty.
  - `'a corrupt stored value is ignored'`: store `'garbage'` → restore → snapshot has only new entries.
- [x] **Step 2: Run:** `pnpm exec vitest run tests/unit/diag.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement**, and call `diagRestore()` at the start of `init()`.
- [x] **Step 4: Run** `pnpm test`, `pnpm compile`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: keep diagnostics across service-worker restarts (spec §15)`.

### Task 5: Why each run ended, and a session summary in the export

**Files:**
- Modify: `lib/session/controller.ts`. Touch `Failure` (line 316), `failureFor` (line 340), `endRun` (line 1400), `stop` (line 1451), every `endRun` call site (lines 451, 1115, 1130, 1195, 1248, 1286, 1288, 1318, 1453, 1663, 1931, 1935, 1936), both `new Failure(...)` call sites (lines 1083, 1149), the `init()` interrupt loop (line 492), and `execute` → `case 'diagnostics_export'` (line 642).
- Test: `tests/unit/controller-attention.test.ts` (new `describe('diagnostics export (spec §15)')`)

**Interfaces:**
- Produces:
  - `type RunEndCause = 'cancelled' | 'provider_or_network' | 'browser' | 'limit' | 'setup' | 'engine' | 'restart'` (local to `controller.ts`).
  - `endRun(s, run, kind, why: { text: string; action?: string; cause: RunEndCause })`: `why` is now required, so the compiler finds every call site.
  - `failureFor(...)` returns `{ text; action?; cause }`.
  - `Failure` gets a third constructor parameter, `readonly endCause: RunEndCause`. Don't name it `cause`; that shadows `Error.cause`. Both construction sites (lines 1083, 1149) pass it, so the compiler finds them too.
  - The `run.end` diag gains a `cause` field.
  - The export JSON gains `session` for the exporting panel's tab: `{ status, failure, modelId, provider, engineId, engineVersion, generation, usage, createdAt, updatedAt, journal: Partial<Record<ActionStatus, number>> }`, or `null` when there is none. It never includes `task`, `tabTitle`, `tabUrl`, `result`, `pendingAttention`, activity, or `argsSummary`/`evidence`/`target.url`.

Cause by call site:

| Source | cause |
| --- | --- |
| `stop()` and every `kind: 'stop'` (user, tab or window closed, sidebar closed, the debugging bar's Cancel) | `cancelled` |
| `failureFor` with `GatewayHttpError` and its fallback | `provider_or_network` |
| `Failure` for a locked or missing key | `setup` |
| `Failure` for "This page can't be controlled" | `browser` |
| Tab replaced; lost debugger connection | `browser` |
| Model-request limit, time limit, failure loop, fatal budget | `limit` |
| "The agent turn was cancelled unexpectedly" | `engine` |
| `init()` interrupting a session after a worker loss | `restart`, logged as `diag('run.end', { sessionId, kind: 'interrupt', cause: 'restart' })` |

Uncertain external outcomes show up as `tool.outcome` `{ status: 'uncertain' }` entries (already logged) and in `session.journal.uncertain`.

- [x] **Step 1: Write the failing tests.** Extend the fake engine in the hoisted `h` with `fail(e: unknown)`, which rejects the current turn's `result`. Helper: `exportJson(p)` → `JSON.parse((await p.send({ type: 'diagnostics_export' })).data.json)`.
  - `'the export names why each run ended'`, in four runs:
    - Stop → `run.end` with `cause: 'cancelled'`.
    - `h.fail(Object.assign(new Error('nope'), { name: 'GatewayHttpError', status: 401 }))` → `'provider_or_network'`.
    - `h.signal!({ type: 'detached', reason: 'target_closed' })` with the tab still open (as the existing `detachMidRun` does) → `'browser'`.
    - A new `SessionController()` over the same store, with the first run left active → `'restart'`.
  - `'the session summary counts uncertain actions'`: a journaled action settled `uncertain` (use the existing pattern from the A18 resume tests) → `session.journal.uncertain === 1`, and `session.status`/`failure` match the panel state.
  - `'the export carries no task, typed value, page URL, or key'`: start with task `'Find TASK-MARKER'`. The target URL is `https://shop.test/?token=URL-MARKER`. Run the `fill` tool through `h.tools` with value `'TYPED-MARKER'`. Fail the turn with an error whose message contains the test's provider key. The export string matches none of `TASK-MARKER`, `URL-MARKER`, `TYPED-MARKER`, or the key. This is a guard, not proof: today no `diag()` call carries those values, so it passes before the change too. Its job is to fail the day one starts to (the `run.end` reason and `run.setup_failed` message are the two closest).
- [x] **Step 2: Run:** `pnpm exec vitest run tests/unit/controller-attention.test.ts -t "diagnostics export"`. Expected: FAIL.
- [x] **Step 3: Implement** the changes above. `pnpm compile` lists any call site still missing a cause.
- [x] **Step 4: Run** `pnpm test`, `pnpm compile`, `pnpm build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: run-end causes and a session summary in the diagnostics export (spec §15)`.

### Task 6: Spec, docs, and manual checks

**Files:**
- Modify: `spec.md`:
  - header revision line;
  - §10 (around line 802): opt-in from Settings; fixed text with no page details; shown only when the task tab isn't the active tab of a focused window; cleared when the attention ends; a click activates the tab and opens its own sidebar in that gesture; one notice per transition into `!`, so a queued second card shows no second notice; a leftover notice is cleared when the worker starts.
  - §12.1: `optional_permissions: ["notifications"]`, requested from the Settings toggle;
  - §15: the ring persists in `storage.session` until the browser closes; the run-end cause classes; the export's session summary;
  - §17 Phase 2: mark "Optional browser notifications" and "Failure diagnostics, local export" delivered on the commit date.
- Modify: `docs/implementation/controller-and-background.md` ("Attention" and "Persistence and UI": the notice mirrors `!`; `run.end` causes; diag persistence; Tests list).
- Modify: `docs/implementation/sidepanel-ui.md` (Settings toggle; Debug export contents).
- Modify: `docs/implementation/00-architecture.md` (module map: `lib/shared/attention-notice.ts`).
- Modify: `docs/implementation/acceptance-matrix.md`. A15 note: notifications implemented, with the tests from Task 2. Add the manual checks below to "Manual checks before release".
- Modify: `docs/usage.md`. "When the agent needs you": turning notifications on, what they show, clicking one, the macOS/Windows system-permission caveat. "Troubleshooting": Export diagnostics and what it contains.

Manual checks (the user runs them by hand on Chrome, then Edge):
1. Settings → turn on "Notify me when a task needs me". The browser's permission prompt appears; accepting it keeps the box checked.
2. Start a task on A that needs an approval or a dialog, then switch to tab B. One notification appears with no page details, and the badge shows `!`. Repeat with the browser window unfocused (another app in front).
3. Click the notification. The browser comes to the front, A is activated, and A's own sidebar opens with the card. On Edge, also try it while B's sidebar is open in that window, and record what shows (E2). **Do this first, before the rest of Task 1 is built on it:** the click-is-a-user-gesture claim comes from Chromium's source, not a doc, and on Edge the tab activation is asynchronous, so `open()` may run before the tab is active (E3). If it does not open, the tab is still activated and the toolbar click works; record that and adjust §10's wording rather than adding retries.
4. Answer the card in the sidebar instead. The notification disappears from the notification centre.
5. Stay on A when the card appears: no notification.
6. Turn the setting off: the next card raises no notification. Turn it on again without reloading the extension, and a click still opens the sidebar.
7. Stop the service worker mid-task (`chrome://serviceworker-internals` → Stop), then Export diagnostics. It includes entries from before the stop and a `run.end` with `cause: 'restart'`. While a notice is on screen, also restart the worker and confirm the notice is cleared.

- [x] **Step 1: Make the edits**; keep the existing doc structure and voice.
- [x] **Step 2: Run** `pnpm test`, `pnpm compile`, `pnpm build`. Expected: PASS.
- [ ] **Step 3: Commit** `docs: notifications and diagnostics export (spec §10, §12.1, §15)`.

## Known ceilings (document in Task 6; don't build)

- A notice is shown only when the badge *enters* `!`. A card that becomes pending while the badge is already `!` (a queued second card) shows none, and a card that arrives while the user is on the task tab is never re-offered when they switch away. One task at a time makes this rare.
- If the browser replaces the task tab (prerender/instant), the session follows the new tab id but a notice already on screen keeps the old one: clicking it activates nothing. The badge and the sidebar still name the right tab.
- The diagnostics debounce can lose the last second of entries when the worker dies mid-window.
- On Edge, the notification click may not open the sidebar because tab activation is asynchronous (manual check 3). The tab is still activated.
- The placeholder `public/icon/128.png` becomes the toolbar icon as well as the notification icon until a real logo exists.
