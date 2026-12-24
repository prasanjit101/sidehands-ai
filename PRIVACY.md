# Privacy policy

**Sidehands AI** is a browser extension that runs an AI agent in a sidebar bound to one tab. It is published by
Prasanjit Dutta (<https://github.com/prasanjit101>). This policy describes exactly what the extension does with data.
It is written to match the code; the extension has no backend and no accounts.

_Last updated: see the repository's commit history for this file. Applies to Sidehands AI 0.1.0 and later._

## Summary

- **The extension talks to no server we operate.** It has no backend, no telemetry, no analytics, no crash reporting, no
  ads, and no third-party scripts.
- **Nothing about you or your pages is sent anywhere unless you start a task or finish a recording.** When you do, the
  data needed for it goes to the model provider **you** chose with **your** API key. That provider, and the maker of the
  model you selected, handle it under their own terms.
- **We never see your data, and we cannot access it.** There is no account and nothing to log in to.
- **We do not sell or share data with anyone**, and we do not use it for advertising, profiling, or creditworthiness.
- **Everything the extension keeps is stored locally** in the extension's own storage inside your browser profile, and
  you can delete it from **Settings** (see [Deleting data](#what-is-stored-and-for-how-long)).

## What the extension handles, and why

The extension needs the following to do the job you asked it to do. "The task's tabs" are the tab you opened the sidebar
on, and any background tab the agent opens itself for that task (at most 5).

| Data | When | Why |
| --- | --- | --- |
| The task you type, your follow-up messages, and any files you attach | When you send them | They are the instruction for the agent. Attachments are read in the sidebar and sent as image or text content. |
| A recording of what you do in one tab (see [Recording](#recording-what-you-do)) | Only between pressing **Record** and pressing **Done** or **Cancel** | To turn what you show once into steps the agent can repeat. |
| The URL and title of the task's tabs | During a task | To tell the model what page it is working on. |
| A snapshot of the tab being worked on: its visible text, labels, links, form structure, and console messages | During a task | This is how the agent "sees" the page. Password and secret-looking field values are removed; console messages are redacted and URL query strings stripped. |
| Page screenshots of that tab | Only when the agent calls `capture_page`, and only for models that accept images | To let the model read layouts, charts, and images that text extraction misses. |
| Text extracted from that tab, and script sources and results | During a task | Extraction and scraping results. Previews sent to the model are capped at 8 KiB per batch. |
| Names, descriptions, schemas, and results of tools the page offers through WebMCP | Only when the page offers them and the agent calls one | To call a page-provided tool. Page-provided text is treated as untrusted. |
| Your API key | When you save it | To authenticate your own requests to your own provider. |
| Sessions, activity log, action journal, datasets, and a conversation checkpoint | As you use it | So the sidebar can show history, resume a session, export data you scraped, and recover after an interruption. The saved conversation leaves out what you typed when the agent asked you a question, and everything the agent typed or sent in its actions once you have answered one, but an answer of only one or two characters, or one the agent repeated in other words, can still appear in it. |
| Your preferences (chosen provider and model, theme, notifications, onboarding) | As you change them | To remember your settings. |
| Redacted diagnostics | Only when you click **Export diagnostics** | A local JSON file for bug reports. It contains no key, no field values, and no page text. |

**Not accessed:** your other tabs, browsing history, bookmarks, downloads, clipboard, or saved passwords. The extension
has no content scripts and requests no access to the browser's cookies. It attaches with `chrome.debugger` to the task's
tabs while a task is running, and to a tab you record while you record it, and detaches when the task is idle or ends, or
the recording ends. A script the agent runs in a page has that page's own access, so it can read what the page can; one
that would change the page needs your approval.

## Recording what you do

Recording happens only when you start it, on the one tab whose sidebar you started it from, and never while a task runs.

- **What is recorded:** your clicks, what you type, what you choose in lists, checkboxes and radio buttons, the Enter,
  Escape and arrow keys, which keyboard shortcut you pressed, and the addresses you go to, in that tab and the frames
  inside it. Each step also holds text from
  the page: the name of what you used and, in a table, list or card, its position and first text. That text can include
  information about other people, such as a contact's name. Text the page shows is part of a step, a key or code shown
  beside or on what you click included.
- **What is left out:** the value of a password, one-time code or card field, and of a field whose label looks secret.
  The step says a hidden value was typed. A secret is recognised by its field and its label; a row of one-character
  boxes is taken for a code, and a number that looks like a card number is hidden once it is complete. Recognition can
  miss: a secret it does not recognise is recorded like any other text, so read the steps before you send them. Parts of
  an address that look secret are removed. Long names and values are cut short.
- **When it runs:** steps are kept only while the sidebar is on screen. Hiding it does not end the recording: the
  debugger stays attached and the listener in the page keeps running until the recording is ended, and what happens
  meanwhile is dropped. It ends when you press **Done** or **Cancel**, when you leave the sidebar's conversation view or
  start a new session, when the chosen model provider has no key (you pick another provider, or **Forget key**), when the
  debugger is detached (for example with **Cancel** on the browser's debugging bar), and when you close the sidebar or
  the tab.
- **What stays in the page:** **Done** and **Cancel** remove the listener. When the debugger is cut off instead (**Cancel**
  on the browser's bar, or the extension's background worker restarting), or a page does not answer in time, the extension
  cannot reach the page to remove it. The listener then stays until you next do something in that page, and removes itself
  about 10 seconds after that. What it notices in between goes nowhere.
- **When it is sent:** pressing **Done** sends the recorded steps, and nothing else from the page, to your model provider
  once, to tidy them up. Sending the message that holds them sends them again, as part of your task. **Cancel** sends
  nothing.
- **What is stored:** the recording itself is kept in memory only. If you send it in a message, it is stored with the
  session like any message. The latest such message (up to 6,000 characters) is also kept with the session, and goes to
  your model provider with every new conversation of that session, for example when you resume a task or send a
  follow-up after one has finished.
- **What diagnostics hold:** that a recording started and ended, the browser's number for the tab, why it ended and how
  many steps it had; that the debugger was attached to a tab and detached, with the reason; when a page cannot be
  recorded, or part of it cannot be reached, the browser's own message with addresses removed; when stopping fails, the
  kind of error; and for the tidy-up request, the provider's address, the status code and the time it took. Never the
  steps.

## Where data goes

1. **To the model provider you choose.** The only network destinations in the extension's Content Security Policy are:
   - Vercel AI Gateway — `https://ai-gateway.vercel.sh`
   - OpenRouter — `https://openrouter.ai`
   - OpenCode Go — `https://opencode.ai`

   A task's requests go to **its own provider only**. A fetch wrapper in the extension refuses any other host, any
   cross-origin redirect, and cookies. Your key is sent only in that request's `Authorization` header, never inside a
   prompt, a log, a dataset, or a diagnostic export.
2. **From the provider to the model's maker.** Your provider routes the request to whichever model you selected, under
   that provider's terms. OpenRouter and OpenCode Go list their data policies; the extension offers only OpenCode Go
   models whose catalog entry says the model keeps **no data** and does **not train** on inputs.
3. **Model lists.** To show which models you can pick, the extension reads a provider's public model list from that
   provider. The request carries no key and nothing about you or your pages.
4. **Nowhere else.** There is no other outbound connection.

If you would rather not send a page to a model provider, do not start a task or a recording on that page. The extension
does not read a tab until you ask it to work on one or to record it.

## What is stored, and for how long

All of it is local, in the extension's own IndexedDB, `chrome.storage` and `localStorage`, inside your browser profile.

| Item | Where | Lifetime |
| --- | --- | --- |
| API key, default | Service-worker memory and `chrome.storage.session` (trusted extension contexts only) | Until the browser restarts or the extension is reloaded, updated, or disabled. Survives the service worker being stopped. |
| API key, with **Remember on this device** | `chrome.storage.local`, as AES-GCM-256 ciphertext | Until you click **Forget**. After each browser restart it reads as *locked* and is unlocked with your passkey (Touch ID, Windows Hello, or an equivalent authenticator). Only the passkey's 32-byte PRF output is used, and it is never stored. |
| Sessions (with the latest recorded message you sent, and whether the agent still has to pause for you after the first entry), activity log, action journal, datasets, checkpoints | Extension IndexedDB | Until you delete them, or 30 days of no use (at startup). A session removed from every open tab appears under **Earlier sessions** first. |
| Preferences | `chrome.storage.local`; the theme in the extension's own `localStorage` | Until **Clear everything**, or you change them. |
| Diagnostics | `chrome.storage.session`, redacted, bounded ring | Cleared when the browser closes. |

**Deleting data:** **Clear history** removes this tab's sessions. **Clear everything** removes every session except a
running one, and resets your model, theme and first-run notice; it keeps your keys. **Delete** on a session or dataset
removes that item. **Forget key** deletes a key and its remembered copy. Uninstalling the extension removes everything
with the profile's extension storage. A passkey you made for it stays in your device's passkey manager until you delete it
there; it holds no data.

Note one limit, stated in the sidebar too: encryption protects a copied profile or a stolen disk, not malware running
as you while the key is unlocked. Use a dedicated key you can revoke.

## Permissions

Each permission is requested for one stated purpose. The extension requests nothing else.

| Permission | Why it is needed |
| --- | --- |
| `debugger` | The only supported way to read and operate a page in a background tab: it drives the task's tabs over the Chrome DevTools Protocol (snapshot, click, type, scroll, scripts, screenshots). It attaches to those tabs during a task, and to a tab you record while you record it. |
| `sidePanel` | To show the agent in the browser's sidebar, per tab. |
| `storage` | To keep your settings and your API key. |
| `tabs` | To know the URL and title of the task's tabs, to open the agent's own background tabs, to detect when you close or navigate one, and to show the toolbar badge. |
| `tabGroups` | When the agent opens a helper tab for a multi-page task, it is placed in a collapsed **Agent · task** tab group so it stays out of your way. |
| `notifications` (optional, off by default) | To tell you that a task is waiting for an answer while you are in another tab or app. Requested only if you enable the setting. |
| Host access to the three provider origins | To reach the model provider you chose. No other host is reachable. |

## Chrome Web Store data disclosure

The store's "Privacy practices" form for this extension should be answered as follows.

- **Does the extension collect or use any of the listed types of data?** Data leaves the browser only to the model
  provider you configured, on your instruction. Relative to the developer: no data is collected.
- **Personally identifiable information** — No.
- **Health information** — No.
- **Financial and payment information** — No. (A page you ask it to work on may *display* such information; it is
  handled as ordinary page content and not stored by the developer.)
- **Authentication information** — Yes: your API key for your own provider. It is stored locally and sent only to that
  provider.
- **Personal communications** — Yes, in the sense that the messages you type are sent to the model provider. No email,
  chat, or contacts access.
- **Location** — No.
- **Web history** — Yes: the address and title of the task's tabs are sent to the model provider during a task, and the
  addresses of a recorded tab with its recording. The browser's history and your other tabs are never read.
- **User activity** — Yes: the clicks and typed values on one tab, only while you record it. They are sent to your own
  model provider when you press **Done** or send the message that holds them. Nothing is monitored at any other time.
- **Website content** — Yes: text, structure, and (when the agent takes one) a screenshot of the task's tabs; and with a
  recording, text from the recorded tab (the names of what you used, and row, list and card text).
- **Certification:** the data is not sold to third parties; it is not used or transferred for purposes unrelated to the
  extension's single purpose; it is not used to determine creditworthiness or for lending.

## The website

This section is about the extension's landing page only. The extension itself contains none of this.

The page counts visits with [Glance](https://glance.byjit.com), an analytics service we host ourselves. It sets no
cookies. For each page view, and each click on a download or outside link, it receives the page address, the referring
page, the screen width, the time zone, and the browser's user agent. From those it derives the browser, operating
system, device type, and approximate country and region. Your IP address is used to compute a visitor hash with a salt
that changes every day; the address itself is not stored, and a visitor cannot be followed from one day to the next.

## Children

The extension is a developer/power-user tool. It is not directed at children and does not knowingly handle data from
children.

## Changes

Material changes to this policy will appear in this file and in [CHANGELOG.md](CHANGELOG.md). The policy always
describes the version of the extension you are running.

## Contact

Open an issue at <https://github.com/prasanjit101/sidehands-ai/issues>. For a security report, use
[SECURITY.md](SECURITY.md) instead.
