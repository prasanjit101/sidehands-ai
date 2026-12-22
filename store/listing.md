# Chrome Web Store listing copy

Paste-ready text for the developer console. Character limits are noted where Chrome enforces them. Keep the name
identical to the manifest (`Sidehands AI`), or the review flags a mismatch.

---

## Name (45 characters)

```
Sidehands AI
```

## Summary (132 characters)

```
An AI agent in a sidebar bound to one tab. It drives that tab over the DevTools Protocol, using your own model provider key.
```

(the line above is 124 characters; the limit is 132 — recount if you edit it)

## Category

`Productivity` — alternative: `Developer Tools`

## Detailed description (plain text, up to 16,000 characters)

```
Sidehands AI puts an AI agent in a sidebar that is bound to one tab.

Open the sidebar on the tab you want worked on, describe a task, and the agent inspects and operates that tab: it
navigates, clicks, fills forms, scrolls, runs scraping and action scripts, and calls tools the page offers through
WebMCP. You keep working in other tabs while it runs, and it never brings its tab to the front.

WHAT IT IS GOOD AT

- Bounded, repetitive work on one page or site: filling a long form, working through a list of search results,
  collecting a table, checking a set of pages for one fact, retrying a flow with small variations.
- Scraping into a reusable table. Results collect into named datasets with a preview and JSON or CSV export.
- Reading a page and summarising it with its evidence one click away.
- Multi-step flows where the path is not obvious, because the agent looks at the page after every action.

HOW IT STAYS IN ITS LANE

- One tab, one task. The sidebar belongs to the tab it was opened on; there is no global panel. One task runs at a time
  across the whole browser.
- Nothing happens without a look. An action script is shown to you in full, with its declared effects, before it runs.
  Dialogs, popups, uploads, uncertain outcomes and your own navigation to that tab pause the task with a card that asks
  what to do. There is a recording of every step in the activity log, and a recovery list of anything that might have
  taken effect before a stop.
- The page is treated as untrusted input, not as instructions. What the agent may touch, which tool it may call, and
  where requests may go are enforced in code, not by asking the model nicely.

NO BACKEND, NO ACCOUNT, NO TELEMETRY

- There is no server behind this extension and no sign-in. Nothing is collected by the developer.
- You bring your own API key for one of three model providers: Vercel AI Gateway, OpenRouter, or OpenCode Go. Requests
  go to that provider only; a request wrapper refuses any other host, cross-origin redirects and cookies, so a key can
  never reach a different provider. The Content Security Policy lists exactly three network origins.
- Keys live in the browser only: session-only by default, or remembered on this device encrypted under a passkey you
  enrol (Touch ID / Windows Hello). You can forget a key at any time.
- Sessions, logs, datasets and settings stay in the extension's own storage. Clear them from Settings. There is no
  analytics, no ad, no third-party script, no remote code in the extension's own context.

WHO IT IS FOR

People who already use an AI assistant and are tired of copying page content into it: developers, analysts, researchers,
and anyone with a repetitive browser job. It is a power tool: it needs an API key, and it will occasionally ask you a
question rather than guess.

REQUIREMENTS AND HONEST LIMITS

- Desktop Chrome 142 or later (or Microsoft Edge 142 or later). Not available on mobile.
- An API key for at least one provider: Vercel AI Gateway, OpenRouter, or OpenCode Go. You pay that provider directly;
  this extension has no paid tier, no trial, and no monetisation of any kind.
- Chrome and Edge show a "started debugging this browser" bar while a task runs. That is the permission that makes
  background control possible. Clicking Cancel stops the task.
- One task at a time, on one tab. No multi-tab workflows, no parallel tasks.
- The agent never opens a page's own popup silently: if a page opens a new tab, the task pauses and asks.
- WebMCP page tools are experimental and behind a browser flag. Without it, the agent uses the page's regular controls.
- No web search. It works from the tab and the pages it navigates to. Attachments are images and text files only.
- It is an early preview (0.1.0). Treat it as a capable assistant that needs supervision, not as an unattended bot.

PERMISSIONS, AND WHY EACH ONE IS NEEDED

- debugger — the only supported way to read and control a page in a background tab. Attaches to the one tab you opened
  the sidebar on, only while a task is running, and detaches when the task is idle or ends.
- sidePanel — to show the agent in the browser sidebar, per tab.
- storage — to keep your settings and the session-only key.
- tabs — to know the assigned tab's URL and title, to notice when you close or navigate it, and to show the badge.
- tabGroups — to keep the helper tabs the agent opens out of your way in a collapsed "Agent" group.
- notifications (optional, off by default) — to tell you a task is waiting while you are in another tab or app.
- Host access to ai-gateway.vercel.sh, openrouter.ai and opencode.ai — to reach the provider you chose. No other origin is
  reachable.

No content scripts. No access to your browsing history, bookmarks, downloads, cookies, passwords, or any site's storage.
Privacy policy: https://github.com/prasanjit101/sidehands-ai/blob/main/PRIVACY.md

SOURCE CODE

Free software under the GNU AGPL-3.0. The full source, the specification, and the test suite (830 unit tests and a
Playwright suite that drives the real extension) are at
https://github.com/prasanjit101/sidehands-ai
```

---

## Privacy practices tab

### Single purpose

```
Sidehands AI gives one tab an AI agent, in a sidebar bound to that tab. Its single purpose is to inspect and operate the
tab the user opened the sidebar on — read the page, click, type, scroll, run user-approved scripts, and call tools the
page offers — by driving that tab over the Chrome DevTools Protocol, using a model provider the user configured with
their own API key.
```

### Permission justifications

`debugger`

```
chrome.debugger is the only supported way to read and operate a page in a tab that is not in front. The extension
attaches to exactly one tab — the one the user opened the sidebar on — only while a task is running, and detaches when
the task is idle or ends. It uses it to read a semantic snapshot of the page (text, labels, links, form structure),
to perform the actions the user asked for (click, type, select, scroll, navigate, wait), to take a screenshot of that
one tab when the selected model supports images, and to observe the page after each action so the agent can verify its
own result. Without it the product cannot exist: the extension has no content scripts and no access to any other tab.
```

`sidePanel`

```
The agent's entire user interface is a browser side panel. It is opened from the toolbar action for the tab the user is
on, and is bound to that tab id. There is no global panel and no injected UI.
```

`storage`

```
Used to keep the user's preferences (chosen provider and model, the notifications toggle, the theme, whether the
first-run notice was acknowledged) and the session-only API key in chrome.storage.session, which is limited to trusted extension
contexts. Nothing in storage is transmitted anywhere.
```

`tabs`

```
Used to read the URL and title of the single tab the sidebar is bound to, so the agent can tell the model what page it is
working on and so the extension notices when the user closes or navigates that tab (which stops or pauses the task). Also
used for the toolbar badge that shows a task is running or needs the user.
```

`tabGroups`

```
When a task needs more than one page, the agent can open its own helper tabs. This permission places them in a collapsed
tab group named after the task, so they do not disturb the user's tab strip. The user's own tabs are never moved or
grouped.
```

`notifications` (optional)

```
Requested only if the user turns on "Notify me when a task needs me" in Settings. A single notification tells the user
that a task paused for an answer while they were in another tab or another application. It carries no page details.
```

Host permissions

```
https://ai-gateway.vercel.sh/* , https://openrouter.ai/* , https://opencode.ai/* — the three model providers the user can
choose from. Exactly one of them is used per task, for that task's model requests, authenticated with the user's own key.
The extension's Content Security Policy connect-src lists the same three origins, and a fetch wrapper refuses any other
host, cross-origin redirect and cookie. openrouter.ai is also read, without a key, for its public model list.
```

### Are you using remote code?

Answer `No` — **and put this in the justification field**, because the extension does run model-authored JavaScript:

```
No remote code is loaded or executed in the extension's own context, and no script is fetched from a server. The
extension's Content Security Policy forbids unsafe-eval and object-src, and it ships no remote script tags.

Disclosure, so the answer is not misleading: the extension's "action script" feature lets the agent write a short
JavaScript snippet that is evaluated inside the inspected web page (not the extension) through
chrome.debugger's Runtime.evaluate. That code is model-authored, shown to the user in full with its declared effects,
and requires the user's explicit approval before it runs; a user can decline, or allow it once, or allow that narrow
class of script for that task. Chrome's own side-effect checker additionally refuses scripts that touch the network,
storage, or navigation without declaration. This is the same execution surface any debugger-based tool has, and it is
the reason the debugger permission is requested. Extension code itself is entirely bundled at build time.
```

If the reviewer prefers a stricter reading and asks you to remove the feature, the answer is "no": the feature is core
to the product (it is how extraction and multi-step interaction work). Point them at the approval card, which is the
control, and at the CSP.

### Data usage

- **Certify:** does not sell data to third parties ✓
- **Certify:** does not use or transfer data for purposes unrelated to the single purpose ✓
- **Certify:** does not use or transfer data to determine creditworthiness or for lending ✓

Data types (full reasoning in [PRIVACY.md](../PRIVACY.md#chrome-web-store-data-disclosure)):

| Type | Answer | Note |
| --- | --- | --- |
| Personally identifiable information | No | No account, no identifier sent anywhere |
| Health information | No | — |
| Financial and payment information | No | The user pays their provider directly, outside the extension |
| Authentication information | **Yes** | The user's own provider API key, stored locally, sent only to that provider |
| Personal communications | **Yes** | The messages the user types are sent to the provider they chose |
| Location | No | — |
| Web history | No | Only the assigned tab, only while a task runs |
| User activity | No | — |
| Website content | **Yes** | Text and structure of the assigned tab, and a screenshot on request |

### Privacy policy URL

```
https://github.com/prasanjit101/sidehands-ai/blob/main/PRIVACY.md
```

### Distribution for the first submission

`Unlisted`, all regions. Switch to `Public` once the manual checks in
[acceptance-matrix.md](../docs/implementation/acceptance-matrix.md#manual-checks-before-release) pass.

### Trader status (EU DSA)

Non-trader: the extension is free, has no in-app purchase, and takes no payment.
