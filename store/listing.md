# Chrome Web Store listing copy

Paste-ready text for the developer console. Paragraphs are one line each, because the console keeps line
breaks. Character limits are noted where Chrome enforces them. Keep the name identical to the manifest (`Sidehands AI`), or the review flags a mismatch.

---

## Name (45 characters)

```
Sidehands AI
```

## Summary (132 characters)

The same line as the manifest's `description` in `wxt.config.ts`. Change both together.

```
An AI agent in a sidebar bound to one tab. It inspects and operates that tab while you work in others. Bring your own key.
```

## Category

`Productivity` — alternative: `Developer Tools`

## Detailed description (plain text, up to 16,000 characters)

```
Sidehands AI puts an AI agent in a sidebar that is bound to one tab.

Open the sidebar on the tab you want worked on and describe a task. The agent navigates, clicks, fills forms, scrolls, runs scraping and action scripts, and calls tools the page offers through WebMCP. You keep working in other tabs while it runs, and it never brings its tab to the front.

WHAT IT IS GOOD AT

- Bounded, repetitive work on one page or site: filling a long form, working through a list of search results, collecting a table, checking a set of pages for one fact, retrying a flow with small variations.
- Scraping into a reusable table. Results collect into named datasets with a preview and JSON or CSV export.
- Reading a page and summarising it with its evidence one click away.
- Multi-step flows where the path is not obvious, because the agent looks at the page after every action.
- Repeating something you show it: record a few actions in the tab, get them as numbered steps you can edit, and send them with what to do.

HOW IT STAYS IN ITS LANE

- It never touches your other tabs. The sidebar belongs to the tab it was opened on. If a task needs another site, the agent opens its own background tabs, at most 5, in a collapsed group. One task runs at a time across the whole browser.
- It asks before a script changes the page. Ordinary clicks, typing and navigation run without asking, so say "stop before paying" or "don't submit" when you want to check first. A script that would change the page is shown to you in full, with the effects the agent declares, and waits for your answer; you can allow similar low-risk scripts for the rest of the task. Page dialogs, popups, file uploads, uncertain outcomes and your own navigation of its tab also pause the task and ask you.
- You can see where it is working. The page in front of you has a coloured glow around its edges while the agent works in it: blue while it works, red when it needs you, gone when the task ends or stops. It takes no clicks and is left out of the agent's screenshots.
- Every step is listed, and anything that might have taken effect before a stop is flagged for you to check.
- The page is treated as untrusted input, not as instructions. Which tabs the agent may use, which tools it may call, and where requests may go are enforced in code, not by asking the model nicely.

NO BACKEND, NO ACCOUNT, NO TELEMETRY

- There is no server behind this extension and no sign-in. Nothing is collected by the developer.
- A recording is made only when you press Record, of that one tab. Pressing Done, or sending the steps, sends them to your model provider. Password, code and card fields and secret-looking fields are recognised where possible and their values left out; a card number is hidden once it is complete.
- You bring your own API key for one of three model providers: Vercel AI Gateway, OpenRouter, or OpenCode Go. Requests go to that provider only; a request wrapper refuses any other host, cross-origin redirects and cookies, so a key can never reach a different provider. The Content Security Policy lists exactly three network origins.
- Keys live in the browser only: session-only by default, or remembered on this device encrypted under a passkey you enrol (Touch ID / Windows Hello). You can forget a key at any time.
- Sessions, logs, datasets and settings stay in the extension's own storage. Clear them from Settings. There is no analytics, no ad, no third-party script, no remote code in the extension's own context.

WHO IT IS FOR

People who already use an AI assistant and are tired of copying page content into it: developers, analysts, researchers, and anyone with a repetitive browser job. It is a power tool: it needs an API key, and it will occasionally ask you a question rather than guess.

REQUIREMENTS AND HONEST LIMITS

- Desktop Chrome 142 or later (or Microsoft Edge 142 or later). Not available on mobile.
- An API key for at least one provider: Vercel AI Gateway, OpenRouter, or OpenCode Go. You pay that provider directly; this extension has no paid tier, no trial, and no monetisation of any kind.
- Chrome and Edge show a "started debugging this browser" bar while a task runs or you record. That is the permission that makes background control possible. Clicking Cancel stops the task or the recording.
- One task at a time, in its tab and the background tabs the agent opens itself. No parallel tasks.
- The agent never opens a page's own popup silently: if a page opens a new tab, the task pauses and asks.
- WebMCP page tools are experimental and behind a browser flag. Without it, the agent uses the page's regular controls.
- No web search. It works from the tab and the pages it navigates to. Attachments are images and text files only.
- It is an early preview (0.3.0). Treat it as a capable assistant that needs supervision, not as an unattended bot.

PERMISSIONS, AND WHY EACH ONE IS NEEDED

- debugger: the only supported way to read and control a page in a background tab. It attaches to the tab you opened the sidebar on, and to background tabs the agent opened for that task, while a task is running; and to that tab while you record it. It detaches when the task is idle or ends, or the recording ends.
- sidePanel: to show the agent in the browser sidebar, per tab.
- storage: to keep your settings and your API key.
- tabs: to know the address and title of the task's tabs, to notice when you close or navigate one, and to show the badge.
- tabGroups: to keep the helper tabs the agent opens out of your way in a collapsed "Agent" group.
- notifications (optional, off by default): to tell you a task is waiting while you are in another tab or app.
- Host access to ai-gateway.vercel.sh, openrouter.ai and opencode.ai: to reach the provider you chose. No other origin is reachable.

No content scripts. It requests no access to your browsing history, bookmarks, downloads, saved passwords or the browser's cookies.
Privacy policy: https://github.com/prasanjit101/sidehands-ai/blob/main/PRIVACY.md

SOURCE CODE

Free software under the GNU AGPL-3.0. The full source, the specification and the tests are at
https://github.com/prasanjit101/sidehands-ai
```

---

## Privacy practices tab

Each answer below is under 1,000 characters.

### Single purpose

```
Sidehands AI gives one browser tab an AI agent, in a sidebar bound to that tab. Its single purpose is to carry out the task the user describes there: read the page, click, type, scroll, run scripts the user can review, and call tools the page offers, over the Chrome DevTools Protocol, using a model provider the user set up with their own API key. The user can show the task by recording their own actions in that tab; the recording becomes the steps the agent follows.
```

### Permission justifications

`debugger`

```
chrome.debugger is the only supported way to read and operate a page in a tab that is not in front, which is the whole product: the agent works while the user does something else. It attaches only to the tab the user opened the sidebar on and to background tabs the agent opened for that task (at most 5), while a task is running, or to that tab while the user records it, and detaches when the task or recording ends. In a task it reads a text snapshot of the page (text, labels, links, form structure), performs the actions the task needs (click, type, select, scroll, navigate, wait), runs scripts in the page, takes a screenshot when the model reads images, and looks at the page after each action. It also draws a coloured glow around the page while it works there, so the user can see it. While recording, a listener in the page and its frames reports the user's clicks, typing and navigation, without the values of password and secret-looking fields. The extension has no content scripts.
```

`sidePanel`

```
The agent's entire user interface is a browser side panel. It is opened from the toolbar action for the tab the user is on, and is bound to that tab. There is no global panel. The only thing shown outside it is a coloured glow around the page while the agent works in it, which takes no clicks and no input.
```

`storage`

```
Keeps the user's preferences (model, theme, whether the first-run notice was read) and their API key. By default the key is in chrome.storage.session, limited to trusted extension contexts, and is gone when the browser restarts. If the user ticks "Remember on this device", an encrypted copy is kept in chrome.storage.local, and only the user's passkey can unlock it. The key is sent only to the provider it belongs to, to authorise the user's own requests.
```

`tabs`

```
Used to read the address and title of the task's tabs (the one the sidebar is bound to, and any background tab the agent opened for the task), so the agent can tell the model which page it is working on, and to notice when the user closes or navigates one, which stops or pauses the task. Also used to open those background tabs and to show on the toolbar badge that a task is running or needs the user.
```

`tabGroups`

```
When a task needs another site, the agent opens its own background tabs. This permission places them in one collapsed tab group named after the task, so they do not disturb the user's tab strip. The user's own tabs are never moved or grouped.
```

`notifications` (optional)

```
Requested only if the user turns on "Notify me when a task needs me" in Settings. A single notification tells the user that a task paused for an answer while they were in another tab or another application. It carries no page details.
```

Host permissions

```
https://ai-gateway.vercel.sh/*, https://openrouter.ai/* and https://opencode.ai/* are the three model providers the user can choose from. A task's requests go to one of them only, authenticated with the user's own key. The extension's Content Security Policy lists the same three origins, and a fetch wrapper refuses any other host, any redirect, and cookies. Each provider's public model list is also read from its own origin, without the key.
```

### Are you using remote code?

Answer `Yes`. The agent's scripts are JavaScript that is not in the package, so `Yes` is the accurate answer. They are allowed: the
[Manifest V3 policy](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) names the Debugger API as
one of two APIs that may run logic from a remote source. Justification:

```
All extension code is in the package. It loads no script from a server, and its Content Security Policy allows only its own files and no eval.

The one use is through the Debugger API, which the Manifest V3 policy permits. For a task, the AI model can write a short JavaScript function, and the extension runs it with chrome.debugger inside the web page being worked on, never in the extension.
- Extraction scripts only read. Chrome's side-effect check (throwOnSideEffect) stops one that tries to change the page.
- Action scripts can change the page. The user is shown the full source and declared effects and must allow it. They may allow later scripts on that site for the rest of the task, but only ones that declare just interface or form changes. An undeclared navigation, request or dialog ends that and pauses the task.
```

If a reviewer asks you to remove the feature, don't: it is how extraction and multi-step interaction work. Point them at
the Debugger API exemption and at the approval card (`screenshots/02-approval.png`).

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
| Web history | **Yes** | The address and title of the tabs a task works on go to the provider, as do the addresses of a tab the user records. Google counts [any address the user visits](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq). No other tab, and no browsing history |
| User activity | **Yes** | Clicks and typed values on one tab, only while the user records it; sent to the provider they chose when they press Done or send the message |
| Website content | **Yes** | Text and structure of the tabs a task works on, and a screenshot when the agent takes one. A recording sends text from the recorded tab: names of what was used, row and card text |

### Privacy policy URL

```
https://github.com/prasanjit101/sidehands-ai/blob/main/PRIVACY.md
```

---

## Test instructions tab

Optional, but a reviewer can't run a task without a key. Make a separate Vercel AI Gateway key with a low spending limit,
type it into the console in place of `KEY`, and revoke it after the review. **Never put the key in this file.**

```
No account needed. Tasks need an API key: KEY
1. Open en.wikipedia.org/wiki/Web_browser and click the Sidehands AI toolbar button.
2. Paste the key into "Gateway API key", click Save key, then Got it.
3. Send: List the section headings on this page.
4. Send: Use an action script to outline every heading in red. Review the approval card and click Allow once.
5. Recording: press Record, click a link or two on the page, then Done. The box shows the numbered steps, tidied up. Nothing runs until you press Send.
Chrome shows a "started debugging" bar while a task runs or a recording is on. This is expected.
```

---

## Distribution

### First submission

`Unlisted`, all regions. Switch to `Public` once the manual checks in
[acceptance-matrix.md](../docs/implementation/acceptance-matrix.md#manual-checks-before-release) pass.

### Trader status (EU DSA)

Non-trader: the extension is free, has no in-app purchase, and takes no payment.
