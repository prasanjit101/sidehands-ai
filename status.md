# Project status

Updated 2026-11-22. `spec.md` §17 has the phase plan. `docs/implementation/acceptance-matrix.md` has the detailed test
evidence.

## Done

### Phase 0 and Phase 1 (v1 MVP)

- All Phase 0 compatibility probes have run. fx works in the MV3 service worker. Background-tab control works.
  Screenshots of the assigned tab pass, so `capture_page` is in v1.
- The full Phase 1 MVP is built:
  - tab-specific sidebar and session controller
  - browser tools, `run_script` (extract and action modes), datasets with JSON/CSV export
  - WebMCP bridge, approvals and task grants, action journal and recovery
- Microsoft Edge support.
- OpenRouter and OpenCode Console (pay-as-you-go and Go) providers, alongside Vercel AI Gateway.
- Acceptance criteria: 47 met, 2 partial (A14, A35), 2 need a manual check (A22, A51).
- Real API keys: tested by hand and working (Gateway, OpenRouter). OpenCode is not verified against the live API yet.

### Phase 2 so far

- **Phase 1 leftovers fixed** (commit `fc9b749`):
  - Clear history, Delete and Clear all no longer leave a dataset, checkpoint or result row behind when a turn that just
    ended is still saving.
  - The model-response stall timer no longer cuts off a healthy response that the engine is slow to read.
  - Phase 0 probe P3 runs in its own browser, so it no longer depends on test order on Chrome 142.
  - The intermittent WebMCP journey J24 now reports which check refused the call. It did not reproduce in 30 runs.
  - Unit tests: 641 of 641 pass; type check clean. The browser tests passed before the final two fixes and were not
    re-run after them.
- **Plans written, waiting for review** (not committed):
  - `docs/superpowers/plans/2026-10-21-checkpoint-resume-and-model-switch.md`: Resume restores the saved conversation;
    the model, and its provider, can be switched between turns. 5 tasks.
  - `docs/superpowers/plans/2026-10-21-notifications-and-diagnostics-export.md`: opt-in attention notifications;
    diagnostics that survive a worker restart and record why each run ended. 6 tasks.
- **Remember is now a passkey** (spec §13.1). The passphrase path and PBKDF2 are gone: saving with Remember creates a
  WebAuthn credential and stores the key encrypted under its PRF output, so a browser restart is one Touch ID / Windows
  Hello confirmation. Supported where the authenticator exposes PRF (macOS, Windows, and Linux authenticators that
  implement it); elsewhere the key is session-only and re-entered after a restart. WebAuthn runs in the sidebar; the
  worker only ever sees the 32-byte output, which is never stored. Losing the passkey costs Forget and a new key. Unit
  tests 655 of 655; type check clean; build clean. **Verified on real hardware (2026-11-08):** a key saved with Remember
  enrolled a passkey, survived a browser restart as `locked`, and unlocked with the passkey. The platform authenticator
  used and its PRF support were not recorded, and the Linux and no-PRF fallback paths are still unchecked.
- **Tools and navigation review (2026-11-10)**, commits `41c1610`…`e0f3371`:
  - Actions return the page after them (`data.observation`, a bounded delta), so the model needs no `inspect_page`
    request per step. A click or Enter that loads another page waits for it first. This also covers V3.
  - Snapshot links show their destination (`→ /path`, secrets redacted); `navigate` accepts a path on the current site.
  - Tool outcomes are capped host-side; `extract` text is cut on the host; back/forward are no longer journaled as safe
    to repeat.
  - V2: a guarded page nobody interacted with is left without a pause (Chrome shows no prompt there; probed).
  - F1: `wait_for` text and whole-page `extract` read same- and cross-origin iframes. F2: file choosers in cross-origin
    iframes are intercepted. F3: regions without a native scroll range get a mouse wheel.
  - Five e2e tests left behind by the sidebar redesign and the libfx 0.0.16 upgrade were fixed (J2, J4, J8, J24, P12).
  - Unit tests 786 of 786; type check clean; e2e 57 passed, 0 failed (new: J16b, J18b, J20b, J22b).

- **A1: fewer leave-page pauses (2026-11-22).** Navigation used to pause on any page with a `beforeunload` listener
  once anything had been clicked there, and the agent's own clicks counted. Now:
  - A page that had no user activation when the turn began is the agent's: its guard is removed before the agent
    leaves, so no prompt shows and nothing comes to the front (J20c, both an `onbeforeunload` handler and a capturing
    listener).
  - A page the user had worked on keeps its guard and pauses as before; the card adds **Allow once**, which removes the
    guard and sends the step in the background (J20d). Anything unsaved on that page is lost, as the card says.
  - The instructions tell the model to try another way (another control, the link's URL, site search, scroll,
    `wait_for`) before asking, and that a question pauses the whole task.
  - Review fixes: a guard removed for a step that stayed on the page (in-app link, failed submit) is put back (J20e);
    a page the user opened, a card answered "completed", or Resume marks the page as the user's, so its guard is kept; Allow once does nothing if the tab
    shows another page by then; refusals are per document, not per URL; a navigation during the attach-time read
    counts as touched. Known: Allow once re-asks a script's or page tool's approval (rare; tools.md).
  - Spec §3.2 records the rule. Unit tests 808 of 808; type check clean; e2e 61 passed, 0 failed (new: J20c, J20d, J20e,
    each seen failing first).

- **Helper tabs** (spec §3.7, plan `docs/superpowers/plans/2026-11-22-helper-tabs.md`):
  - `open_tab` opens a site in a background tab in a collapsed "Agent · <task>" group, `switch_tab` moves between
    the task's tabs, `close_tab` closes the agent's own. The user's tab never changes, and other tabs are refused.
  - A helper tab the user brings to the front is theirs: the agent leaves it. Closing discards the tab first, so a
    leave-page prompt can't bring it forward (J30b, seen failing first). The sidebar lists them with Show and Close all.
  - Security review: a taken helper tab could still be switched to; now refused (unit tests seen failing first).
  - Independent review: races while the user acts during a tab switch (a taken tab being switched to or closed, a lost
    update, a reattach after the turn ended, two attaches at once), a failed return to the main tab, epochs shared
    between tabs, and Close all closing taken tabs. All fixed, each with a test seen failing first.

## Waiting on you

1. **Review the two plans.** Choose how to run them: subagent-driven (recommended) or built directly in the session.
2. **Pick the iframe and verification items** (my picks marked ✅):

   | # | Item | Size | Pick |
   | --- | --- | --- | --- |
   | F1 | Waiting for text and whole-page reading also look inside iframes | M | done |
   | F2 | File pickers inside iframes are intercepted, so they don't take focus | S | done |
   | F3 | Wheel scrolling for lists and maps that ignore normal scrolling | S | done |
   | F4 | Clicking controls in a cross-origin iframe nested inside another | M | skip (rare) |
   | V1 | "Proceed here" button on the leave-page pause; the tab may come to the front | M | replaced by A1 (no focus change) |
   | V2 | Don't pause on the leave-page warning when Chrome wouldn't show it | S | done |
   | V3 | Report what a click changed on the page (menu opened, error shown) | M | done (`data.observation`) |
   | V4 | Record form submits sent in the background, so recovery knows if one went out | M | ✅ |

3. **Manual checks**: the 16 in `docs/implementation/acceptance-matrix.md`, deferred by you to later. You run them by
   hand.

## Pending work (Phase 2)

In order:

1. Resume from the saved conversation, and mid-session model switching (plan ready).
2. Notifications and diagnostics (plan ready).
3. Iframe and verification items you pick from the table above.
4. Chrome Web Store package, published unlisted first: listing text, permission justifications, privacy policy, and a
   real icon. You submit it from your account. A passkey is tied to the extension ID, so the store build has to be
   enrolled again.
5. Performance tuning: deferred until there are real measurements.

Each unit is planned, implemented, reviewed, tested, then committed.

## Phase 3: decisions needed before any work

- **Several tasks at once:** breaks the "one running task at a time" rule. It needs your approval and a cap.
- **Tasks across your own tabs:** reading or acting on tabs you opened breaks "each task belongs to one tab". It needs
  a way for you to approve each one. (The agent's own helper tabs are done, spec §3.7.)
- **Other browsers:** which ones? Brave, Opera and Vivaldi are mostly test passes. Firefox would mean rewriting the
  browser-control layer.
- **Direct providers:** which ones (Anthropic, OpenAI, Google)? Recommendation: skip the AI SDK engine, since fx
  passed Phase 0.
- **Skills, site workflows or external MCP:** pick one or none. External MCP adds network destinations, which spec §13
  forbids. Recommendation: user-loaded skills or none.
