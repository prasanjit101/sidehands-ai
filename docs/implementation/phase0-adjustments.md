# Phase 0 adjustments to the leaf modules

## Purpose

This doc covers what changed in `lib/cdp/actions.ts` and `lib/agent/instructions.ts` after the Phase 0 probes
(`tests/e2e/README.md`, "Phase 0 results", Chromium 156, macOS arm64), and after the adversarial review of those
changes. The module docs were updated in place: [cdp-driver-snapshot-actions.md](cdp-driver-snapshot-actions.md) and
[engine.md](engine.md).

| Phase 0 finding | Change |
| --- | --- |
| P8: a `beforeunload` prompt **activates** background tab A, whatever starts the navigation | Leave-page guard: nothing that would leave a guarded top-level page is dispatched |
| P8: `DOMDebugger.getEventListeners` on a **main-world** `window` handle lists the listener; an isolated-world handle lists nothing | The guard reads the main world's default context |
| P8: every child tab or popup becomes the **active** tab | Click refused new-tab targets already. `press_key` now refuses them too, before any input |
| P9: the extraction side-effect checker also rejects `closest`, `matches`, `new URL`, `document.createElement` | The instructions name the rejected and the working APIs |
| P7: `Page.captureScreenshot` of a hidden tab returns its own pixels | `capture_page` ships for image-capable models; the instructions say so |

## Spec sections

- §3.2: never bring the assigned tab to the front, never open tabs that take focus.
- §3.5: a pause gives a clear reason.
- §4: leave-page dialogs need the user.
- §9.2, §9.4: verified actions, popups, new tabs.
- §9.5.2 and A30: the extraction checker.
- §10: one attention card per pause.
- A14, A17: foreground-only steps pause.

## Public API and protocol surface

```ts
// lib/cdp/actions.ts (new export): the pre-dispatch check, for dispatchers outside this module.
export function leaveGuard(t: CdpTarget, signal: AbortSignal, failClosed: boolean, what: string): Promise<ToolOutcome | undefined>;
```

`leaveGuard` returns `undefined` when leaving is fine, or when the check failed and `failClosed` is false. Otherwise it
returns the outcome to send back without dispatching: `cancelled` on Stop, `error` on detach, or this:

```ts
{ status: 'needs_attention',
  summary: 'Leaving this page would show a leave-page prompt …; nothing was sent'      // checked: true
         | 'Could not check whether leaving this page would show a leave-page prompt …; nothing was sent', // checked: false
  data: { reason: 'beforeunload', checked: boolean },
  hint: 'The run pauses for the user to do this step on the tab. When it resumes, call inspect_page and continue; do not ask again.' }
```

`navigate`, `navigateHistory`, `click`, `selectOption` (ARIA option), `setChecked` and `pressKey` return the same
outcome. `pressKey` also returns this for a key that would open a new tab or window:

```ts
{ status: 'not_interactable', summary: 'Cannot press <combo> here: it would open a new tab or window, which is not supported',
  hint: 'Open it in this tab with navigate {"url": …}.'               // a link with a valid http(s) href
      | 'Press the key without Shift, Control, or Meta to stay in this tab.'   // only the modifiers made it a new tab
      | 'Ask the user with request_user_input; new tabs are outside this task.' }
```

**Obligations for the tools layer (`lib/tools/index.ts`).** For `data.reason === 'beforeunload'`:

- raise `manual_step`, as `act()` already does
- word the card by `data.checked`
- settle the journal as `cancelled`
- call `leaveGuard` before action scripts that declare `navigate`/`submit`, and before WebMCP calls

All four are done (see "Remaining work", now resolved).

## How it works

### Guard check (`hasLeaveGuard`, wrapped by `leaveGuard`)

0. `TabTarget.inFront()`: the active tab of a focused window. The user is looking at it, so nothing would be brought
   forward: `undefined` is returned and the navigation is dispatched. Not read from the page, because
   `Emulation.setFocusEmulationEnabled` makes even a hidden tab report `visible` and `hasFocus()`.
1. `Runtime.evaluate({expression: 'window', returnByValue: false})` with no `contextId`. That is the main frame's main
   world, the only one that lists the page's listeners (P8).
2. In parallel: `DOMDebugger.getEventListeners` (looking for type `beforeunload`) and `this.onbeforeunload != null`.
3. `Runtime.releaseObject`, always. The check is bounded by 2 s and by the run signal.

### Where an activation leads (`PAGE_NAV_SCOPE`, shared by click and key)

The effective target is resolved as HTML does it:

- a link: its `target`, else the first `<base target>`
- a submission: the submitter's `formtarget`, else the form's `target`, else `<base target>`

That target maps to one of three scopes:

| Effective target | Main-frame document | Document inside an iframe |
| --- | --- | --- |
| empty, `_self` | `top` | `frame` |
| `_top` | `top` | `top` |
| `_parent` | `top` | `top` if the parent is the top, else `frame` |
| name of an iframe in this document | `frame` | `frame` |
| anything else (`_blank`, unknown names) | `new` | `new` |

Each scope leads to one action:

- `new`: refused before dispatch.
- `top`: the guard check runs, if the link loads another document (not a `#fragment` of this one, not `javascript:`).
- `frame`: dispatched with no check. The top document's `beforeunload` does not fire for it.

### Per action

| Action | Decides with | `new` | `top` + guard | Check fails |
| --- | --- | --- | --- | --- |
| `navigate`, `navigate_history` (after the reload and entry checks) | always top | n/a | pause, nothing sent | fail closed: `checked: false` |
| `click`, `select_option` (ARIA option), `set_checked` | `HIT_FN` (closest link, submit control) | `not_interactable` (existing) | pause, no mouse input | fail closed: `checked: false` |
| `press_key` Enter/Space | `KEY_NAV_FN` on the ref **before** `DOM.focus`, or on `document.activeElement` through open shadow roots | `not_interactable`, nothing focused or sent | pause, no key sent | fail closed: `checked: false` |

`KEY_NAV_FN` covers these keys:

- **Enter on a link** with an `href`.
- **Enter or Space on a submit control**: a submit button, or `input[type=submit|image]` of a form.
- **Enter in another `<input>` of a form**, except `button`/`reset`. This is implicit submission, which presses the
  form's default button (the first submit control in `form.elements`), so that button's `formtarget` applies.
- **Shift, Control, or Meta with any of the above** makes it `new`, even for a `#fragment` link, because Blink takes
  the window disposition from the key event's modifiers. Alt doesn't count.

### Sequencing

The order is:

1. resolve the ref
2. scope check
3. `new` → return, nothing dispatched
4. focus (keys only)
5. Stop check
6. guard check, only for `top`
7. `expectNavigation`
8. dispatch
9. observe a dialog or popup

Stop during the guard check gives `cancelled` with nothing sent.

## Edge cases handled

- `<a target=_blank>`, `<base target=_blank>`, `<form target=_blank>`, and a default button with `formtarget=_blank`,
  by ref or focus only.
- Shift/Ctrl/Meta+Enter on a same-tab link or form field.
- Space on a submit button, both guarded and new-tab.
- Space in a text field is typed. Shift+Enter in a textarea is pressed.
- A link inside an iframe on a guarded page is clicked or pressed. A `_top` link in that iframe is held back.
- A link aimed at a named iframe of the top page is clicked.
- The check failing on navigate gives a distinguishable `checked: false` instead of a false "this page asks before it
  is left".

## Security and invariant notes

- **No focus steal.** Nothing in `actions.ts` dispatches input or navigation that P8 showed would activate the tab:
  - a guarded top-level exit
  - a new tab from a click or key

  A popup that is still opened by page script (`window.open` in a handler) is detected afterwards and returns
  `needs_attention` with `data.popupUrl`.
- **Read-only checks.** The page functions only read the DOM. The guard check reads listeners through CDP; no page
  code runs.
- **Fail modes.** Every check before a known top-level leave fails closed: explicit navigation, and a click or
  Enter/Space the page function classified as following a link or submitting to this tab. A page can make the check
  fail on purpose (a busy main thread times it out), so failing open there would let it steal focus through its own
  prompt (security review, spec §3.2). Only WebMCP calls with risk signals fail open, since they only might navigate.
- **No dynamic code.** The page functions are constants. Model input reaches them only as JSON arguments: `key`, and
  the parsed modifiers.

## Instructions (`lib/agent/instructions.ts`)

Guidance only; enforcement stays in code (spec §13). The prompt is about 7.2 KiB, well under the 64 KiB bound `instructions.ts` keeps.

- **Extraction (P9).** Names the rejected APIs (`closest`, `matches`, `new URL`, `document.createElement`; timers,
  network, storage, page changes) and the working ones. On `rejected`, rewrite; never resend unchanged or switch to
  action mode.
- **`rejected` status.** "The user or a host check declined it."
- **`capture_page` (P7).** Offered to image-capable models only.
- **New tabs and leave-page guards (P8).** Links, buttons, and keys that would open a new tab are refused; use
  `navigate` with the URL. Leaving a guarded page is not sent, and **the host** pauses and asks the user. When the run
  resumes, the model calls `inspect_page` and continues, and does not ask again. Before the fix, the prompt told it to
  call `request_user_input`, a second card for the same step.

## Known limitations and ponytail ceilings

| Ceiling | Upgrade path |
| --- | --- |
| The check finds listener presence, not "will prompt". A handler that never calls `preventDefault` still pauses. A page without sticky activation no longer does for dispatches without a gesture of their own (done: `hasBeenActive` in an isolated world, J20b) | — |
| A dirty-form guard pauses every top-level submit or link click, even when the page clears the guard in its submit handler, saves with `fetch` + `preventDefault`, or routes the link with pushState. On those sites the "fill and submit" journey ends in a `manual_step` | A "proceed here (the tab may come to the front)" response on the card (spec §3.5: explicit user action), plus a bypass flag on the actions that re-dispatches without the check |
| Only the top-level `window` is checked. An iframe's own guard is missed, also for `frame`-scoped navigations | Check the navigating frame's main world |
| Navigation from arbitrary handlers (`javascript:` links, router code, `select` change) isn't predicted, nor is Enter without a ref while focus is inside an iframe | Check before every click/key on a guarded page (more pauses) |
| Frames named in other documents of the tab count as `new` (refused) | Search the whole frame tree for the name |
| A `_top` link inside an iframe is compared for `#fragment` sameness against the iframe's URL | Use the top URL |
| A fragment-only `navigate` and pushState history entries are still checked | Skip the check when only the fragment changes |
| A failed check on a busy or frozen page pauses navigate/history, so the user does the step | Retry once, or the "proceed" response above |
| The default button for implicit submission is approximated by the first submit control in `form.elements`, which excludes `input[type=image]` and ignores disabled buttons | Walk the form's controls in tree order |

## Remaining work (other owners): resolved

All three items were in **`lib/tools/index.ts`** and are done:

1. **Guard action scripts and WebMCP calls.** Inside the `journaled` dispatch, before anything is sent:
   `runScriptTool` runs `leaveGuard(ctx.target, signal, true, 'Action script')` when the declared effects include
   `navigate` or `submit` (fail closed: `checked: false` pauses too). `callTool` runs
   `leaveGuard(ctx.target, signal, false, 'Page tool')` for any call with a risk signal (submit, order, book, …),
   failing open (a leaving click fails closed); read-only calls skip it. A hit returns the guard outcome, so `wrap()` raises the same
   `manual_step` card and the row settles `cancelled`. The guard outcome is host text, so it is not tagged as untrusted
   page output.
2. **Journal.** `settledAs()` settles `data.reason === 'beforeunload'` as `cancelled`.
3. **Card text.** With `data.checked === false`, the card reads "Could not check whether leaving this page would show
   a prompt that brings the tab to the front. Nothing was done."

Remaining ceilings of the new call sites: an action script in a frame is checked against the top page's guard, though
it may only navigate its frame (an extra pause, never a missed one); a page tool without risk signals that still
navigates is not checked (its popup or prompt is detected afterwards). A pause during the check used to let the
dispatch through; the modules' last check, `held(t, signal)`, now stops it (tools.md, "Edge cases handled").

## What real Chrome still has to confirm

- **e2e test.** In `dialogs.html`, arm `#guard`. Then call `navigate`, click a same-tab link, and press Enter in a
  form field. Expect `needs_attention`, no `Page.javascriptDialogOpening`, and tab B still active.
- **Keys on links.** Shift+Enter, Ctrl+Enter, and Enter on a `target=_blank` link, with CDP key events on a background
  tab. Do they open tabs that take focus? The code refuses all three either way.
- **Iframe navigation.** Confirm that a link inside a same-origin iframe and one inside an OOPIF navigate only the
  frame, with no top-level prompt. Check whether an iframe's own guard also activates the tab.
- **Sticky activation.** Answered (Chromium 158 probe): `Input.insertText`, CDP clicks, and CDP key presses all grant
  sticky activation, and Chrome showed the prompt exactly when `hasBeenActive` was true (also after a same-origin
  navigation from an activated page). So after a fill the guard still pauses, as it must.

## Tests

```sh
pnpm exec vitest run tests/unit/cdp-actions.test.ts tests/unit/instructions.test.ts
```

The `cdp-actions.test.ts` fake now runs the real `HIT_FN` and `KEY_NAV_FN` against small DOM stand-ins
(`Doc`/`El`: `closest`, `matches`, `form`, `form.elements`, `href`, `base[target]`, `getElementsByName`, and
`defaultView.top` for frames). Every regression test below failed before its fix. Each fix was also mutation-checked:
reverting it alone makes its test fail.

- **Leave-page guard.**
  - Navigate and back/forward/reload send nothing.
  - The check uses and releases a main-world handle.
  - `onbeforeunload` alone counts as a guard.
  - Navigate fails closed with `checked: false`, and Stop ends a hanging check.
  - A leaving click is held back. A non-leaving click is sent. A leaving click or Enter whose check fails is not sent.
  - Enter on a form field or a link to another page is held back. Enter on a `#fragment` link, in a textarea, or in a
    field without a form is pressed.
  - Space on a submit button is held back, and Space in a text field is typed.
  - A link in an iframe is pressed and clicked despite the top page's guard. A `_top` link there is held back. A
    named-iframe target is clicked.
  - The exported `leaveGuard` works, fail open and fail closed.
  - A leaving click or Enter is not dispatched when the check itself fails (regression from the security review).
  - The hint never says to call `request_user_input`.
- **press_key never opens a new tab.**
  - Enter on a `target=_blank` link, by ref or focused only, gets a navigate hint. So does Enter under
    `<base target=_blank>`.
  - Enter or Space into a `target=_blank` form is refused, and so is Enter through a default button with
    `formtarget=_blank`.
  - Shift/Control/Meta+Enter on a link (even `#fragment`) or a form field is refused.
  - Shift+Enter in a textarea is pressed.
- **`instructions.test.ts`.**
  - Extraction guidance.
  - `capture_page` is offered to image-capable models only.
  - The guard and new-tab pauses are described.
  - The guard line says the host pauses, does not mention `request_user_input`, and says not to ask again.

`tests/unit/cdp-page-functions.test.ts` (another owner) runs the real hit test as well and passes unchanged. Its
named-iframe case is now `frame`-scoped, so it no longer goes through the guard check.

## Review resolution

| Finding | Result |
| --- | --- |
| press_key Enter, or Shift/Ctrl/Meta+Enter, opens a new tab past click's refusal | Fixed in `actions.ts` (`KEY_NAV_FN` + shared `PAGE_NAV_SCOPE`); Space on a submit button covered |
| Action scripts and WebMCP calls skip the guard | Fixed: `leaveGuard` in `runScriptTool` (navigate/submit effects, fail closed) and `callTool` (risk signals, fail open) |
| The guard outcome is journaled `uncertain` | Fixed: `settledAs()` settles it `cancelled` |
| The instructions (and hint) make the model ask a second time | Fixed in `instructions.ts`, the `actions.ts` hint, and `engine.md` |
| A failed check shows a false "asks before it is left" card | Fixed: `data.checked: false`, a distinct summary, and "Could not check …" card text in `askFor()`. Retry/proceed deferred (ceiling) |
| Frame-local navigations are checked against the top page's guard | Fixed: `top`/`frame` scope |
| A dirty-form guard pauses every submit | Documented as a ceiling; a "proceed" response needs the tools layer and a bypass flag here |
