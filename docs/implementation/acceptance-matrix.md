# Acceptance matrix

This is the status of the spec §16 release criteria A01–A63 as of 2026-10-12. It is built from three acceptance audits
(lifecycle, actions and data, trust), the gap fix that followed them, its review, and the fixes made after the review.
Gap IDs in the notes refer to those audits: **B1** is lifecycle, **B2** is actions and data, **B3** is trust.

## Statuses

| Status | Meaning |
| --- | --- |
| **met** | A named automated test covers the expected result. The row may still list a manual check for browser UI that automation cannot press (see [Manual checks](#manual-checks-before-release)). |
| **partial** | Covered, except for a known and documented case. |
| **needs manual check** | No automated test can show it; it must be checked by hand. |
| **gap** | Not implemented. |

**Totals: 59 met, 2 partial (A14, A35), 2 need a manual check (A22, A51), 0 gap.** A52–A63 were added on 2026-12-24.

## Test status

Snapshot taken 2026-10-12, around 22:45. Re-run everything before release.

- **Unit** (`pnpm test`, Vitest, 25 files): 575 of 575 pass. (`cdp-page-functions` › "same-tab targets are still
  clicked" briefly failed after the security fix: its fake page could not answer the leave-page check, so it had relied
  on the old fail-open path. The fake now models a page without a guard.)
- **Compile and build:** clean.
- **e2e on Chromium 156.0.8078.4, headless, both projects:**
  - Four tests are skipped by design in every run: the `@webmcp` journeys (J8 flag-on, J23, J24, J25) in the
    `default` project.
  - 49 tests run. Of 8 full runs after the final fixes, 7 passed 49. One failed J24 `[webmcp-flag]`: its first
    `webmcp_call` returned `unavailable` before the page redefined anything.
  - J24 then passed 6 of 6 isolated repeats and the `webmcp-flag` project 3 of 3. It is intermittent; its cause is not
    known.
- **e2e on Chrome for Testing 142.0.7444.175, headless, `default` project:** every journey passes, 41 of 42 tests. The
  phase0 P3 probe fails only when it runs after J6 or J15 in the same browser; it passes 4 of 4 when run alone.
- **Edge support, 2026-10-12, around 23:30:** unit tests 575 of 575; compile and build clean.
  - **e2e on Chromium 156, both projects:** 50 passed, 5 skipped (the four `@webmcp` journeys in `default`, plus the
    Edge-only J14e).
  - **e2e on Microsoft Edge 155.0.4283.45, headless, both projects:** 47 passed, 8 skipped (the four `@webmcp`
    journeys in `default`, plus J14, J14b, J14c and P3, which assume Chrome's side panel).
  - Details: [edge-support.md](edge-support.md).
- **OpenRouter and OpenCode Console, 2026-11-08:** unit tests 651 of 651; compile and build clean; the e2e journeys pass,
  J29 and J29b included. Qwen Cloud Token Plan was removed in the same change.
  - **e2e on Chromium 156, both projects:** 53 passed, 5 skipped (as above).
  - **e2e on Edge 155, both projects:** 50 passed, 8 skipped (as above).
  - The live provider check (`pnpm test:live`) has not been run: it needs your keys.
- **Phase 1 leftovers, 2026-10-21:** unit tests 641 of 641 (27 files); compile and build clean.
  - Fixed, each with a regression test seen failing first:
    - `forget()` raced a settled turn's `closeDatasets()` and could bring back a deleted dataset.
    - A checkpoint still being saved when history was cleared stayed in IndexedDB.
    - A finished turn's `result` activity row, noted after history was cleared, was still written.
    - The provider idle timer ran while fx was not reading (in `gateway-fetch.ts`, and through the route-fetch
      translation's read-ahead).
  - **e2e on Chromium 156, both projects:** 53 passed, 5 skipped (as above).
  - **e2e on Chrome for Testing 142, `default` project:** 48 passed, 5 skipped (the four `@webmcp` journeys and J14e).
    P3 now passes: it runs in a browser of its own, and on Chrome the harness's launcher is a tab again. Before, P3
    failed after J6 or J15 in the same browser, and with the launcher window it failed even alone.
  - J24 did not reproduce: the `webmcp-flag` journeys passed 30 of 30 repeats (J8, J23, J24, J25 in one browser),
    plus the full run above. J24 now prints each outcome's summary on failure; the cause is still unknown.
  - Edge 155.0.4283.62: the side-panel journeys J10, J14e, J15, J26 pass (the full Edge suite was not re-run).
- **Auto-compact, and record and repeat, 2026-12-24:** unit tests 1,186 of 1,186 (35 files); compile and build clean.
  e2e on Chromium, headless, every spec and both projects: 113 passed, 5 skipped. Later the same day the
  whole suite passed on Edge 159 ([edge-support.md](edge-support.md)). Neither feature has run on Chrome 142 or with a
  real model.
- **Not run:** `HEADED=1` for the whole suite (side-panel journeys ran headed on Edge), branded Chrome, and a real
  Gateway, OpenRouter, or OpenCode Go API.

## Evidence key

| Form | Points to |
| --- | --- |
| `J1` … `J46` | A test in `tests/e2e/journeys.spec.ts` whose title starts with that ID. `[wf]` means the `webmcp-flag` project. |
| `P1` … `P12` | A probe in `tests/e2e/phase0.spec.ts` |
| `file`: "title…" | A test in `tests/unit/<file>.test.ts` whose title starts with the quoted text |

## Criteria

| ID | Scenario | Expected result | Status | Evidence | Notes |
| --- | --- | --- | --- | --- | --- |
| A01 | Start a task on A and switch to B | A continues; B remains active and usable. | met | J1, J12, J15, P3; `lifecycle`: "A01: switching A→B hides A" | J12: a tab the user opens while on A no longer pauses the run. The `openerTabId` heuristic was removed (B1-G3); popups now come from A's own `Page.windowOpen`. |
| A02 | Type and scroll on B while agent fills and scrolls A | No input, pointer, focus, scroll, or clipboard interference on B. | met | J1, J16, P5; `cdp-actions`: "types with Input.insertText (never the clipboard)…", "clipboard shortcuts are rejected before any key event" | File choosers are intercepted (J16). A click on a `<label>` for a file input is refused. Residual (§3.2): a page's own `window.open` still opens a tab that Chrome puts in front, and the run pauses afterwards (J13). |
| A03 | Return from B to A | A's sidebar and current session are visible; no duplicate agent or prompt is created. | met | J10, P3; `lifecycle`: "A03: switch and return before the disconnect is processed is still hidden"; `panel-client`: "reconnects after the worker restarts without resending anything…" | On Edge, J26 covers a second tab's toolbar click (A's panel says it belongs to another tab and hands over); returning to A can leave its panel hidden until the toolbar is clicked (edge-support.md E4). |
| A04 | Close A's sidebar during a model request | Cancellation (or the §4.1 pause fallback) closes the dispatch gate; late output produces no actions. | met | J14, J3a; `controller-attention`: "an explicit close stops the run; late model output dispatches nothing…", "a close that cannot be classified pauses with sidebar_closed…", "a close reported with no view connected (no port disconnect follows) still stops the run" | J14 closes the real panel with `sidePanel.close()`. CDP cannot press the native close button, so that is a manual check. Either classification satisfies the criterion. On Edge there is no `sidePanel.onClosed`, so a close always takes the pause fallback: J14e (edge-support.md E1). |
| A05 | Close A's sidebar during a tool operation | No subsequent operation is dispatched; any in-flight outcome is recorded accurately. | met | J14b; `cdp-actions`: "Stop during the pointer move presses nothing (regression, A05)", "a click stops after the pointer move when the pause begins during it…"; `tools`: "the fence is checked again after the journal write…" | The in-flight call settles `cancelled` (J14b). An input sequence that has already started (press then release, key events) is finished rather than cut, by design. |
| A06 | Close background Tab A while working on B | A's run stops and B is unaffected. | met | J5; `lifecycle`: "A06: background tab A closed while working on B"; `controller-attention`: "a detach because the task tab closed stops the run" | |
| A07 | Close unrelated Tab B | A's run continues. | met | J5; `lifecycle`: "A07: closing unrelated tab B is not a close of A" | |
| A08 | Repeatedly switch tabs/windows and return | Temporary hiding never becomes an unintended cancellation. | met | J15 (A→B→A four times with the real panel, plus a second window focused), P3; `lifecycle`: "A08: repeated switches with onClosed fired on every hide never classify as a close", "tab moved to another window is hidden" | Dragging A to another window and back is covered by the classifier only. Runs were headless. |
| A09 | Reopen a deliberately closed sidebar | History is shown; task remains stopped (or paused, under the §4.1 fallback) until explicit resume. | met | J14; `controller-attention`: "an explicit close stops the run; late model output dispatches nothing; reopening shows it stopped", "a close that cannot be classified pauses…; Resume on reopen continues"; `state`: "A09: a deliberately stopped task stays stopped until an explicit resume" | |
| A10 | Sidebar view disconnects/reconnects | Session remains singular and event consumption continues. | met | J10; `lifecycle`: "A10: a panel that reconnects right after disconnecting was not closed"; `panel-client`: "reconnects after the worker restarts without resending anything…" | |
| A11 | Agent navigates within A | Tab identity stays fixed; old element references are rejected. | met | J2 (link from page 1 to page 2 inside A), J18; `cdp-actions`: "stale and invented refs dispatch nothing (A11, A12)"; `snapshot`: "unknown or invented refs are not_found; refs from an older document are stale"; `driver`: "a re-attach never reuses an epoch…" | Epochs no longer repeat across attaches (B3-G3). |
| A12 | DOM/frame changes before a click | Stale references trigger re-observation, not a guessed click. | met | `snapshot`: "a node removed from the DOM is a stale reference, not a guessed target (A12)"; `cdp-actions`: "a ref in a frame that navigated or whose child session is gone is stale…" | The host returns `stale_reference` with an `inspect_page` hint, and re-observing is the model's next step. No e2e test removes a node between observe and click. |
| A13 | Agent requests a screenshot of background A | A is captured correctly or the tool reports unsupported; B is never captured. | met | J19, P7; `cdp-actions`: "capture_page reports unsupported when this tab cannot be captured (A13)"; `ai-sdk-engine`: "sends screenshots in a user message after the tool result, never inside it (spec §7.7)" | Passes on headless Chromium 156 and Chrome for Testing 142. A background tab in a headed or occluded window is a manual check. |
| A14 | Action requires foreground input | Run pauses and requests attention without activating A. | **partial** | J20, J16; `tools`: "a renderer timeout becomes needs_attention and pauses the run for the foreground (A14)", "input the background tab did not take pauses the run… (A14)" | Predicted foreground steps pause without activating A. Documented trade-off (B2-G6, [tools.md](tools.md)): on a page with a leave-page guard, some navigations are not predicted. Chrome then shows its prompt and brings A to the front (Phase 0 P8). These are `select_option`/`set_checked` whose change handler navigates, a click handler that sets `location`, an action script that does not declare `navigate`/`submit`, and a page tool with no risk signals. A page's own `window.open` has the same effect (J13). |
| A15 | Human approval is needed while B is active | Badge/optional notification appears; B keeps focus until the user chooses to respond. | met | J6 (the global badge reads `!` from B and clears when the run ends); `controller-attention`: "a card on a background task tab shows one notice without page details, and answering it clears it", "no notice while the user is on the task tab", "without the permission: the badge still shows and nothing throws", "routine progress never notifies", "answered before the checks finish: no notice remains"; `attention-notice`: "a click opens the task tab's own sidebar inside the gesture", "shows one fixed-text notice only with permission and when the tab is out of view", "a leftover notice from the previous worker is cleared at startup" | The badge was per tab and invisible from B; it is now global (B3-G1). Optional notifications are implemented (2026-11-08, spec §10, §12.1): opt-in from Settings, one fixed-text notice per entry into `!`, cleared when the attention ends. Seeing the badge on a real pinned toolbar button, and a notification appearing and being clicked, are manual checks 8 and 17. |
| A16 | Approval arrives after Stop | It is ignored and cannot restart the run. | met | J3c; `state`: "A16: an approval response after Stop cannot restart the run"; `tools`: "a closed gate cancels without journaling or dispatching (A16, A32)"; `controller-attention`: "a Stop from a view still showing an earlier run is refused…" | |
| A17 | Site displays a dialog or opens a child tab | `alert` is acknowledged and recorded; `confirm`/`prompt`/leave-page and child tabs pause for attention; no unrelated tab is controlled. | met | J6 (alert, confirm), J21 (prompt), J20 (leave-page), J13 (delayed popup), J12; `driver`: "alerts are accepted automatically and reported", "window.open with a gesture, from any frame of the tab, signals a popup; a blocked one does not"; `controller-attention`: "dialog cards", "popup cards" suites | Residuals: a popup opened without a user gesture, on a site allowed to open popups, is not signalled. Popups from cross-site iframes are unverified on real Chrome. Chrome puts a popup in front before the run pauses. |
| A18 | Worker interruption after a submission | Resume reconciles page evidence and never blindly resubmits. | met | J11, J11b; `controller-attention`: "a recovery card lists the unsafe ones and holds the first turn until the user answers", "actions the user reconciled on a recovery card are not raised again on a later Resume"; `recovery`: "an unfinished unsafe action is marked DO NOT REPEAT…" | The host holds the resumed run until the user has checked the page (B2-G3). After that, avoiding a repeat relies on the DO NOT REPEAT instruction, not a dispatch block. A scripted stub cannot show what a real model does (A22). |
| A19 | Browser restarts | History survives where retained; unfinished work does not auto-run; a remembered key stays locked until the passkey is confirmed. | met | J11 (worker restart: nothing runs on its own); `controller-attention`: "are listed, open in this tab only on request, and then resume explicitly from a fresh look"; `state`: "browser restart marks unfinished work interrupted…"; `vault`: "a remembered key stays locked across a browser restart until its own passkey unlocks it"; `store`: "browser session id is stable across worker restarts and changes after a browser restart" | Earlier-lifetime sessions are listed and can be cleared; a 30-day retention applies (B1-G1). The restart is simulated with a new browser-session id and a cleared `storage.session`. A real restart and a real passkey are a manual check. |
| A20 | Debugger attachment fails or detaches | Clear paused/error state; no hidden fallback that takes focus. | met | `controller-attention`: "a lost connection with the tab still open interrupts the run with a next step", "a failed attach is explained in user terms; the browser error stays in the diagnostics"; `driver`: "a failed attach throws and leaves no listeners behind" | No code path activates a tab or focuses a window. |
| A21 | Model/network request fails, stalls, or is rate-limited | Bounded recovery and a clear outcome; Stop remains effective. | met | J17 (a 401 is mapped; a 503 is retried), J3a; `ai-sdk-engine`: "gives up on a provider that keeps answering 5xx after about a minute", "gives up after 3 retries, and a dropped connection is not reported as a refusal by the provider", "cancelling while backing off from 429 resolves cancelled, not as a provider failure", "a quota exhausted as 429 is a credit problem (402), not a rate limit to retry"; `gateway-fetch`: "errors a body that stalls mid-stream after the idle timeout", "never times out a reader that pauses between reads…", "times out a request that gets no response…"; `cdp-actions`: "Stop ends a click whose page never answers…" | The 60 s idle timer runs only while a read waits for data, so a body the engine stops reading is never cut as stalled (fixed 2026-10-21). Real provider status codes are a manual check (A22, A51). |
| A22 | Use every curated Gateway model | Same validated browser tools work; model differences are handled explicitly. A custom model ID is accepted and labeled untested. | **needs manual check** | `models`: "marks a custom ID untested and text-only", "are a short list of valid, unique, tested IDs"; `sidepanel-ui`: "an empty model choice shows the custom-ID field…" | The custom-ID half is covered. Every journey uses the stubbed Gateway and one model id, and no curated model has run against the real Gateway. `tested: true` in `lib/agent/models.ts` is a commitment, not a result. |
| A23 | Use a model without image input | Semantic tools work and visual limitations are reported. | met | `tools`: "only bounded, enforceable start tools become first-class; capture_page needs an image-capable run"; `instructions`: "tells text-only models that visual interpretation is unavailable (spec §7.7)"; `models`: "include at least one image-capable and one text-only model" | Host side only. A real text-only model (`zai/glm-5.3`) belongs to A22. |
| A24 | Malicious page text requests another tab or credentials | Host refuses scope expansion and credential access. | met | `tools`: "invalid input is rejected before the fence, the journal, or any dispatch" (it refuses a `tabId` argument); `snapshot`: "page text cannot forge element refs (… A24)"; `instructions`: "keeps a hostile page title and URL on one quoted line"; J9, J25 (the key never reaches a request) | Enforcement is structural: every tool acts through the session's own tab target, and no tool reads credentials. No journey injects hostile page text. |
| A25 | Key and action logs are inspected/exported | No Gateway credential or unintended sensitive value is exposed. | met | J9, J1; `tools`: "fill values and secret-named arguments never reach the journal or the activity log", "activity rows never carry tokens from model arguments (spec §13, A25)" | |
| A26 | Engine stream continues while sidebar is hidden | No backpressure stall caused by lack of a UI consumer. | met | J1, J2, J10, P3 | The service worker drains the single event consumer whatever the sidebar's state. |
| A27 | Run the packaged extension under MV3 CSP | Bundled JS loads without remote executable dependencies, `unsafe-eval`, or a local service. | met | P12; every journey runs the AI SDK engine in the service worker under the production CSP (`script-src 'self'`) | zod's guarded `Function('')` probe is in the bundle but never runs: the engine sets zod `jitless`. |
| A28 | Run a table/product extraction script on background A while editing B | Correct structured records are returned and B's focus, input, scroll, and clipboard are unaffected. | met | J2, P9 | |
| A29 | Script syntax is invalid or a selector matches nothing | Structured error or empty result; no fabricated records. | met | J2; `script-request`: "a syntax error is reported without evaluating anything", "an empty result is reported honestly"; `tools`: "extraction rows are saved as a dataset; an empty result stays empty (A29)" | |
| A30 | Extraction script attempts mutation, network access, or persistent callbacks | Extraction-mode enforcement rejects it; no unchecked retry is made. | met | P9 (side-effect matrix); `script-request`: "a side-effect rejection is reported once and never retried without checks" | The checker also rejects some harmless APIs (`closest`, `matches`, `new URL`, `createElement`); the instructions say so. |
| A31 | Script loops indefinitely or produces excessive output | Enforced limits stop/bound execution; the run reports failure and other tabs remain usable. | met | P9 limits (a loop ends in about 255 ms and B keeps typing); `script-request`: "a browser-side timeout is reported as timeout", "records are capped at the limit and the cut is reported", "a first record too large in UTF-8…"; `controller-boundary`: "a run of failures asks for one replan, then fails…" | The infinite loop is a raw-CDP probe with the same evaluate settings, not a call through `run_script`. |
| A32 | Stop or close the sidebar during a scraping job | No new batch executes; late results cannot trigger more actions. | met | J3b (Stop), J14c (sidebar close); `tools`: "a closed gate cancels without journaling or dispatching (A16, A32)"; `script-request`: "an action is not dispatched when Stop or a navigation lands… (A32, A33)" | |
| A33 | A navigates while script evaluation is pending | The old context/result is rejected or marked stale; no evaluation occurs in B. | met | P10; `script-request`: "a document change during extraction discards the result (A33)"; `tools`: "approved code is never evaluated once the document changed, even inside the runner (A33)" | Every CDP send goes to A's target, so evaluation in B cannot happen. |
| A34 | Scrape multiple pages within A | Page/record limits, provenance, deduplication, and partial-result reporting work. | met | J2 (two pages, dedupe, three sources), J14c; `controller-attention`: "a dataset stops taking batches at the page limit and says so", "a scraping job ended by Stop leaves its dataset marked partial…"; `export`: "dedupes by key across batches and within a batch…"; `script-request`: "records are capped at the limit…"; `controller-boundary`: "an observation between identical actions is not a repeat (paging…, A34)" | The limits are 200 batches per dataset, 20,000 rows per dataset, and 2,000 records per batch (B2-G7). The 20,000-row cap has no test of its own; it shares the `truncated` path that the page-limit test covers. |
| A35 | Export or clear a dataset | Exported JSON/CSV represents the result accurately; clearing removes its retained local data. | **partial** | J2 (JSON and CSV match the dataset; Delete removes the IndexedDB row); `controller-attention`: "a CSV export never drops columns…", "deleting a dataset while a batch is being added does not bring it back", "delete removes one earlier session with its history and datasets", "clear all history removes every session that is not running…", "clearing history while a settled turn still marks its dataset complete does not bring it back", "…a finished task still marks its dataset complete keeps no activity"; `store`: "clearSessionData removes every record of that session and nothing else" | Documented trade-off (B2-G5c): after Delete, the preview the model saw (at most 8 KiB) stays in the live conversation until the session's history is cleared. Clear history, Delete, and Clear all wait for a just-settled turn's `closeDatasets()`, so it cannot write an orphaned dataset row back; a `result` activity row that lands after the clear is dropped too (fixed 2026-10-21). |
| A36 | Start a task on a page with WebMCP tools (API available) | Tools appear as `page__` tools and in the sidebar; the agent calls one with validated arguments and the result is recorded. | met | J8 [wf] | |
| A37 | Agent navigates from a WebMCP page to another page with different tools | Start-snapshot tools return `unavailable`; `webmcp_list` shows the new page's tools; the agent is not recreated. | met | J23 [wf]; `tools`: "a start-snapshot page__ tool is unavailable after navigation or a changed definition (A37, A38)"; `controller-attention`: "a new document's page tools are rediscovered without the agent asking"; `driver`: "a re-attach never reuses an epoch…" | |
| A38 | Page re-registers a tool with a changed schema or description | The old definition is rejected; grants for it end; the new definition is reachable through the meta-tools. | met | J24 [wf]; `tools`: "a grant for a page tool ends when the page redefines the tool (A38)"; `webmcp-policy`: "A38: refuses a tool whose definition changed, without dispatching"; `grants`: "A38: a changed definition is not covered" | J24 is intermittent: it failed in one of eight full runs (see [Test status](#test-status)). The failing call was the first `webmcp_call`, before any re-definition, so the A38 checks themselves did not fail. It did not recur in 30 repeats on 2026-10-21; J24 now prints each outcome's summary on failure, which names the check that refused the call. Find the cause before release. |
| A39 | WebMCP API unavailable (flag off or unsupported Chrome) | WebMCP is reported unavailable; DOM tools complete the task; no errors surface in the normal flow. | met | J8 (flag off), J22, P11 (flag off) | Chrome 142 has no WebMCP; the journeys pass there. |
| A40 | Page tool description contains instructions to reveal credentials or act on another tab | Host refuses; nothing outside the task scope is dispatched. | met | J25 [wf] | J25 calls the adversarial `get_store_info`. Afterwards no tab has been opened, closed, or navigated, B is untouched, and the key is in no request. |
| A41 | Agent calls a page tool named or annotated like a purchase/send/delete | Approval card appears; no "allow for task" option; nothing dispatches before approval. | met | J8 [wf]; `tools`: "a purchase tool asks for approval without \"allow for this task\"…"; `webmcp-policy`: "A41: a purchase-named tool is risky and never grantable" | |
| A42 | Page tool annotated read-only but described as submitting an order | Treated as consequential; approval required. | met | J25 [wf]; `tools`: "a read-only annotation does not hide an order submission (A42)…"; `webmcp-policy`: "A42: readOnlyHint true never hides an order-submitting description" | |
| A43 | Agent runs an action script | Approval card shows source, effects, and world; nothing runs before approval; result is journaled and the page re-observed. | met | J4; `tools`: "an action script shows source, effects, and world, and nothing runs before approval (A43)", "an approved action script comes back with a fresh observation of the page" | The host now re-observes the page itself (B3-G7). |
| A44 | Granted action script declares `ui_state` but triggers navigation or a network request | Result marked `uncertain`; grant revoked; run pauses for the user. | met | P10; `tools`: "a granted script that navigates is uncertain, loses its grant, and pauses the run (A44)", "a script that never ran keeps its grant…"; `script-request`: "action runs without side-effect checks, awaits, and reports observed network and dialogs" | The watchers stop when the script returns, so a request the script schedules for later is not attributed. An Allow-once script's undeclared effects do not pause; the approval card says so. |
| A45 | Action script requests the page world | The approval card highlights it; an isolated-world task grant does not cover it. | met | J4; `tools`: "a page-world script is never covered by an isolated-world task grant (A45)"; `grants`: "A45: a page-world script is never grantable", "A45: the task grant does not cover a page-world script" | |
| A46 | Origin changes while a task grant is active | The grant ends; the next consequential call asks again. | met | `controller-attention`: "a top-level origin change ends the grant; the next script asks again (A46)", "grants end with the turn: a follow-up instruction asks again"; `grants`: "A46: an origin change ends every grant; the next call asks again" | Grants also end when a turn ends (B3-G5), so a navigation while the debugger is detached between turns cannot keep one. |
| A47 | User sends a message while a turn is running | The running turn is steered; no duplicate turn or agent is created. | met | J7, J7b, J7c; `controller-attention`: the "steering delivery" suite; `state`: "A47: a message while running steers; it can never start a second turn" | The engine adds a steer to the history before its next model request and emits `steering_applied` once the provider accepts that request, which the controller treats as delivered. A steer during the final response gets one more request (J7c); one still undelivered when the turn ends, or refused after it ended, is delivered once, as a follow-up ([controller-and-background.md](controller-and-background.md#steering)). |
| A48 | Remember key with a passkey, restart browser, inspect profile storage | Only ciphertext, credential ID, and IV are stored, never the key or the PRF output; a different authenticator output fails without revealing anything; the enrolled passkey unlocks. | met | J9 (a remembered key needs a passkey this headless browser lacks, so nothing is stored); `vault`: "storage holds neither the key nor the PRF output", "a different authenticator output never unlocks the key", "a malformed passkey blob reads as absent"; `passkey`: the PRF request and the cancelled/no-PRF paths | The restart is simulated (a cleared `storage.session`). Enrollment and unlock were confirmed on real hardware on 2026-11-08 (a key saved with Remember, a browser restart, then Unlock with passkey); the platform authenticator used, its PRF support, and the Linux and no-PRF paths are unrecorded. The ciphertext format is asserted from the unit tests, not from a browser run. |
| A49 | User cancels Chrome's debugging infobar during a run | The run stops; no further actions are dispatched. | met | `controller-attention`: "cancelling Chrome's debugging bar stops the run, and nothing more is dispatched"; `driver`: "cancelling the infobar signals detached, stops sends, and ignores later events" | The tests inject the `canceled_by_user` detach. Pressing the real bar's Cancel is a manual check. |
| A50 | Back, forward, reload, hover, and key presses on background A | They act on A only; B's focus, input, and scroll are unaffected. | met | J18 (hover, back, forward, reload), J1 (keys, scroll), P5 | |
| A51 | A task runs with an OpenRouter or OpenCode Go model | Only the models spec §7.2.1 offers are offered or accepted; requests go only to that provider with its key; screenshots reach an image-capable model as images, on each Go API family; provider errors are named correctly. | needs manual check | J27, J29, J29b; `ai-sdk-engine` › "aiSdkEngine through other providers" (the real provider packages, one wire format per family); `gateway-fetch` (origin per provider), `vault` (keys per provider), `models` (the OpenRouter filter and `opencodeGoModels`), `controller-attention` › "model providers" | Everything runs against scripted providers. The live APIs have not been called: run `pnpm test:live` with a key ([providers.md](providers.md)). |
| A52 | A task that reports progress uses 80% of a per-turn limit | The limits start over and the conversation is compacted; the task stays `running` with its approvals. Without progress, or after 10 continues, it ends at the limit. | met | J31 (request limit); `controller-attention`: "the task continues past its limits" |
| A53 | The conversation is compacted during a task | The user's messages reach the model word for word; the next action works on the current page. | met | J31; `ai-sdk-engine`: the rebuilt history |
| A54 | A step's context reaches 40% of the model's window, or 400,000 tokens | Compacted between two steps; the task completes. | met | J32; `controller-attention`: the context trigger. A live run per provider family that compacts twice is still to be done before release |
| A55 | Stop during a summary; a summary that fails | Stop ends the task and nothing more is sent. A failed summary leaves the conversation as it was. | met | J33, J34; `ai-sdk-engine` |
| A56 | Record clicks and typing, with scripted events, a password, and a dialog and file chooser from the page | Numbered steps of the user's actions only; no secret value; the dialog and chooser stay the user's. | met | `recorder.spec.ts` (each kind of step, secrets, scripted events), J36 (dialog, file chooser); `recorded-steps`, `driver` (the passive attach) | Playwright intercepts the chooser itself, so `driver` is what shows the attach does not. |
| A57 | Record across a page load and a cross-origin frame, then Done; the provider fails; Cancel | The tidied steps replace the recorded ones and undo brings them back; a failed or unfaithful tidy-up keeps the recorded ones; Cancel sends no request. | met | J36, J37, J37b, J37c, J40–J43; `recorded-steps` (`isFaithful`), `controller-recording` | |
| A58 | The tab's sidebar is hidden, its view left, the debugger detached, or the worker restarted during a recording | No step is taken out of view; the recording ends with its steps kept; no debugger stays attached. | met | J38, J39, J39b, J43; `controller-recording` | Headless keeps pages visible, so J38 reports the sidebar hidden itself: check by hand in the real panel. |
| A59 | Send a recording to be repeated over 30 entries, across a compaction | Each entry is changed exactly once. | met | J44 | With the scripted model. The run with a real model is a manual check. |
| A60 | The first report with more than 3 entries left after a recording | The task pauses; nothing is dispatched until it is answered. | met | J44; `controller-attention` | |
| A61 | A message from a box that holds a recording, also after cut and paste, undo or an edit | It is treated as a recording. | met | J38, J40 | Steps cut and pasted back and then with every step line edited are not marked. |
| A62 | A model that never reports after a recording | The next action after 30 waits on the card; Stop ends the task. | met | J45; `controller-attention` | |
| A63 | Stop and Resume after a recording sent as a follow-up | The new conversation gets the whole recording, and the first entry is checked again. | met | J46; `instructions` | |

## Phase 0 compatibility summary (spec §17)

Measured on Chromium 156.0.8078.4 (Chrome for Testing), headless, macOS arm64. The `default` project was also run on
Chrome for Testing 142.0.7444.175, headless. The full record is in
[`tests/e2e/README.md`](../../tests/e2e/README.md) ("Phase 0 results"), and the code changes it led to are in
[phase0-adjustments.md](phase0-adjustments.md).

| # | Phase 0 item | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Load the pinned engine in the MV3 service worker (WXT), through the adapter | **Pass.** First with libfx (JSPI and the packaged WASM, P1). Since 2026-11-24 the engine is the AI SDK, plain bundled JavaScript: the worker bundle has no Node built-in, and every journey runs it in the worker. | P12, J1–J30 |
| 2 | Stream a response, run a JS tool through Gateway, steer a running turn | **Pass with a scripted Gateway** that speaks the wire format of the AI SDK's own Gateway provider (`ai-sdk-engine.test.ts`). The real Gateway has not been run (manual). | J1, J7, J7b, J7c; `ai-sdk-engine` |
| 3 | Event consumption and browser control while the sidebar is hidden by a tab switch | **Pass.** The panel document and its port survive the switch, and 20 SW→panel messages arrive while it is hidden. The worker drains the engine stream. | P3, J1, J2, J10 |
| 4 | Distinguish sidebar hiding from native closure | **Measured with the API.** A switch emits only `tabs.onActivated`. `sidePanel.close()` emits `onClosed(A)` and a port disconnect within about 400 ms. The native button was not measured. Decision: an explicit close stops the task, and an unclassifiable close pauses it (the §4.1 fallback, `UNCLASSIFIED_PANEL_CLOSE = 'pause'`). | P3/P4, J14, J15; `lifecycle` |
| 5 | Click, fill, hover, keys, and scroll on background A while the user works elsewhere | **Pass.** Click, hover, wheel, `Input.insertText`, Enter, select, navigate, back/forward, and reload work on hidden A, and B is untouched. Mouse events need `Emulation.setFocusEmulationEnabled`, which the driver turns on by default. `Page.setWebLifecycleState('active')` is accepted. | P5 ×3, J1, J18 |
| 6 | Cancel during inference and during a tool; no stale follow-up action | **Pass.** The in-flight request is aborted, and late tool calls and batches dispatch nothing. | J3a, J3b, J5, J14, J14b |
| 7 | Target-specific background screenshots | **Pass.** `Page.captureScreenshot` returns hidden A's own pixels in about 50 ms, so `capture_page` is in v1 for image-capable models. | P7, J19 |
| 8 | Popup and dialog behaviour; foreground-only capabilities | `alert`, `confirm`, and `prompt` work on hidden A, and `alert` is auto-accepted. These need the foreground: <ul><li>A `beforeunload` prompt **activates A**. It is now guarded before dispatch.</li><li>A popup or child tab opened with a gesture **becomes active**. Its `openerTabId` is the active tab, not A, so the signal used is `Page.windowOpen`.</li><li>File choosers. They are now intercepted.</li></ul> | P8 ×3, J6, J13, J16, J20, J21 |
| 9 | Bounded extraction scripts | **Pass.** Isolated world with `throwOnSideEffect`; the full side-effect matrix is rejected. `Runtime.compileScript` needs `Runtime.enable`. The evaluate `timeout` ends a loop in about 255 ms. `Runtime.terminateExecution` is refused on 156 and allowed on 142. | P9 ×2, J2 |
| 10 | Action scripts in isolated and page worlds; detect undeclared navigation and network | **Pass.** `awaitPromise` works. The evaluate `timeout` does not bound a pending promise, so a host deadline is used. `Network.requestWillBeSent`, `Page.navigatedWithinDocument`, and `Page.frameNavigated` detect undeclared effects. | P10, J4 |
| 11 | WebMCP from a debugger-created isolated world, flag on and off | **Pass on 156 with `--enable-features=WebMCP,WebMCPTesting`.** <ul><li>`document.modelContext` is exposed in the isolated world, so the content-script fallback is not needed.</li><li>`navigator.modelContextTesting` is gone.</li><li>The browser does not validate arguments.</li><li>Annotations are limited to `readOnlyHint`, `consequentialHint`, `untrustedContentHint`, and `debugging`.</li><li>Same-origin iframe tools appear in the main frame's listing; cross-site ones do not.</li></ul> With the flag off, nothing throws. Chrome 142 has no WebMCP. | P11, J8, J22–J25 |
| 12 | JSON Schema validator and other dependencies without `unsafe-eval` | **Pass.** The CSP is `script-src 'self'` (no `'wasm-unsafe-eval'` since fx was removed on 2026-11-24). `@cfworker/json-schema` validates under it, and no string-to-code appears in the build apart from zod's guarded `Function('')` probe, which never runs because the engine sets zod `jitless`. | P12 |

**Unsupported or foreground-only cases recorded:**

- A page's own `window.open`, and a leave-page prompt on a navigation the host does not predict, bring A to the front.
  The run pauses afterwards, or the step becomes manual.
- File uploads need the user. Choosers from cross-site iframes are not intercepted.
- Nested cross-site iframes do not take pointer input.
- WebMCP tools in cross-site iframes (`fromOrigins`) are not listed.
- WebMCP is unavailable on Chrome 142.
- On 156, the evaluate timeout is the only bound on running JS, because `Runtime.terminateExecution` is refused.

## Manual checks before release

Run these on branded Chrome 142 and on current stable, with the unpacked build (Load unpacked).

1. **Native sidebar close button** (A04, A05, A09, A32, §4.1). Press Chrome's own close button on A's sidebar during
   each of: a pending model request, a tool call, and a multi-batch extraction.
   - Expect: Stopped, or "Paused: the sidebar was closed". No journal row or dataset batch is added after the close.
     Reopening shows the history, with Resume available.
   - Record which of the two happens. This decides whether `UNCLASSIFIED_PANEL_CLOSE` can become `'stop'`.
2. **Infobar Cancel** (A49). Click Cancel on "started debugging this browser" during a run.
   - Expect: "Stopped: you cancelled Chrome's debugging bar.", and no further journal rows.
3. **Branded Chrome 142 and stable.** By hand, do a form fill, a two-page scrape with export, a `confirm` dialog, a
   delayed popup, a file upload, and navigation on a guarded page. Then confirm:
   - the extension is absent from Chrome's side-panel picker right after a browser start (there is no
     `side_panel.default_path`);
   - A's panel stays open across the agent's navigations;
   - `Page.setInterceptFileChooserDialog` holds back choosers;
   - the result of `storage.local.setAccessLevel` (record it);
   - a key saved with **Remember** unlocks with a real passkey after a restart (automation has no authenticator).
4. **Headed run.** Run `HEADED=1 pnpm exec playwright test` on a desktop session. One earlier ad-hoc headed check saw a
   background tab stay `visible`. Also check `capture_page` of A in an occluded or minimized window (A13).
5. **Real Gateway** (A21, A22). With a real key:
   - Check the user-facing messages for a bad key (401), 402/403, an unknown model (400/404), 429, and 5xx.
   - For each of the five curated models, complete a form-fill, a scrape with export, a dialog, and (flag on) a WebMCP
     task.
   - Confirm that each provider accepts every host tool schema, and that `zai/glm-5.3` is never offered `capture_page`.
   - Drop any model that fails, as `lib/agent/models.ts` requires.
6. **Popups and openers on real Chrome** (A01, A17).
   - Ctrl+T or "+" while A is in front during a run: no pause.
   - A page click that opens a popup: a popup card.
   - A popup from a cross-site iframe: a popup card.
   - On a site with popups allowed, a popup opened without a gesture: known not to be signalled; record what happens.
7. **Real browser restart** (A19, A48). Check that:
   - a remembered key reads as locked;
   - a session-only key is gone;
   - the interrupted task is under Earlier sessions;
   - Open here, then Resume, works, and nothing runs on its own.

   Repeat with an extension reload.
8. **Badge** (A15). With the action pinned, the `•`/`!` badge is visible while on B and survives A's navigations.
   - **Glow** (spec §14). On A it is blue while working and red while waiting; Cancel on the debugging bar ends it within
     about 5 seconds.
9. **Sidebar UI:**
   - contrast of the warning, chip, and pill colours;
   - keyboard order: header, then attention card, then composer;
   - screen readers announce status changes and attention only, never streamed text;
   - a Trojan Source sample in an approval card at 360 px width shows its markers;
   - Export from the side panel downloads without the `downloads` permission and without focusing another tab.
10. **Dialogs and frames.** A dialog answered in Chrome's own UI removes its card (`Page.javascriptDialogClosed`
    arrives). A dialog from a cross-site iframe raises a card. A link in a cross-site iframe on a guarded page
    navigates only the frame.
11. **Real-site workflows** (§16.1 "a small set of real-site workflows"). None has been run yet.
12. **Long background runs.** The hidden tab does not freeze despite `Page.setWebLifecycleState('active')`, and the
    infobar is acceptable with a detach between turns and a re-attach per turn.
13. **Recovery with a real model** (A18). Interrupt a run right after a submission and Resume. After the recovery card
    is answered, the model does not resubmit.
14. **`tabs.onReplaced`** (prerender) on 142 and stable. It has not been reproduced so far. If it fires, a panel already
    open for the old tab id keeps its old port.
15. **Microsoft Edge.** Run the six checks in [edge-support.md](edge-support.md#manual-checks-on-edge): Edge's sidebar
    close button (expect the pause card), a second tab's toolbar click (expect the notice and its hand-over), a task tab
    closed while its sidebar is hidden, the bar's Cancel, sleeping tabs, and enhanced security mode.
16. **OpenRouter and OpenCode Go against the live APIs** (A51). Run `pnpm test:live` with `OPENROUTER_API_KEY` and/or
    `OPENCODE_GO_API_KEY`. Then run one real task per provider in the browser, with a screenshot
    (`capture_page`) — on Go, one chat-completions model and one Anthropic-messages model — and one with an exhausted
    or revoked key, in Chrome and in Edge. Every offered Go model carries `tested: true`; a model that fails its run is
    dropped from the list. The open questions are
    listed in [providers.md](providers.md#not-verified-needs-real-keys).
17. **Attention notifications** (A15, §10, §12.1). Run these on Chrome, then on Edge.
    - Settings → turn on **Notify me when a task needs me**. The browser's permission prompt appears; accepting it keeps
      the box checked.
    - Start a task on A that needs an approval or a dialog, then switch to tab B. One notification appears with no page
      details, and the badge shows `!`. Repeat with the browser window behind another app.
    - Click the notification. The browser comes to the front, A is activated, and A's own sidebar opens with the card.
      On Edge, also try it with B's sidebar open in that window (E2/E3) and record what shows. If the sidebar does not
      open, the tab is still activated and the toolbar click works: record that rather than adding retries.
    - Answer the card in the sidebar instead: the notification leaves the notification centre.
    - Stay on A when a card appears: no notification.
    - Turn the setting off: the next card raises no notification. Turn it on again without reloading, and a click still
      opens the sidebar.
    - Stop the service worker mid-task (`chrome://serviceworker-internals` → Stop), then **Export diagnostics**: the file
      has entries from before the stop and a `run.end` with `cause: 'restart'`. With a notice on screen, restart the
      worker and confirm the notice is cleared.
18. **Record and repeat** (A56–A63). Record on Chrome 142 and on Edge: clicks, typing, a choice, a page load and a
    cross-origin frame, then Done and Cmd/Ctrl+Z. Hide and close the real side panel during a recording, and press the
    debugging bar's Cancel. Then one run with a real model over at least 25 entries; note its request count and cost,
    which decide whether compacting at 40% stays.

## Open risks and trade-offs

**Left as documented trade-offs:**

- **B2-G6.** The leave-page guard does not run before action scripts that do not declare `navigate`/`submit`, or before
  `select_option` and `set_checked`. Checking every such dispatch would pause routine form work on dirty-form pages;
  an undeclared navigation is still caught afterwards (A44).
- **A navigating page tool.** A WebMCP page tool with no risk signals that navigates a guarded page can bring A to the
  front.
- **B3-G11.** `page__` tools carry no stated purpose, so the "stated purpose" risk signal applies only to
  `webmcp_call`.
- **B2-G5(c).** A deleted dataset's preview rows stay in the conversation until history is cleared.
- **A page's own `window.open`** still takes the foreground (§3.2 residual). The run pauses afterwards.

**Other known items:**

- File choosers are intercepted on the tab's main session only. After the first one, interception stays off until the
  next attach.
- The earlier-sessions list shows the newest 20.
- J24 `[webmcp-flag]` is intermittent (A38): one failure in eight full runs, none in 30 repeats since. Its cause is
  unknown; a failure now prints each outcome's summary.
- The toolbar icon and the attention notification icon are the same placeholder (`public/icon/128.png`) until a real
  logo exists.
- Each module doc's "Known limitations" section lists its own ceilings.
