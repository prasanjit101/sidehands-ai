# Privacy policy

**Sidehands AI** is a browser extension that runs an AI agent in a sidebar bound to one tab. It is published by
Prasanjit Dutta (<https://github.com/prasanjit101>). This policy describes exactly what the extension does with data.
It is written to match the code; the extension has no backend and no accounts.

_Last updated: see the repository's commit history for this file. Applies to Sidehands AI 0.1.0 and later._

## Summary

- **The extension talks to no server we operate.** It has no backend, no telemetry, no analytics, no crash reporting, no
  ads, and no third-party scripts.
- **Nothing is sent anywhere unless you start a task.** When you do, the data needed for that task goes to the model
  provider **you** chose with **your** API key. That provider, and the maker of the model you selected, handle it under
  their own terms.
- **We never see your data, and we cannot access it.** There is no account and nothing to log in to.
- **We do not sell or share data with anyone**, and we do not use it for advertising, profiling, or creditworthiness.
- **Everything the extension keeps is stored locally** in the extension's own storage inside your browser profile, and
  you can delete all of it from **Settings → Delete**.

## What the extension handles, and why

The extension needs the following to do the job you asked it to do.

| Data | When | Why |
| --- | --- | --- |
| The task you type, your follow-up messages, and any files you attach | When you send them | They are the instruction for the agent. Attachments are read in the sidebar and sent as image or text content. |
| The URL and title of the tab you opened the sidebar on | During a task | To tell the model what page it is working on. |
| A snapshot of that tab: its visible text, labels, links, form structure, and console messages | During a task | This is how the agent "sees" the page. Password and secret-looking field values are removed; console messages are redacted and URL query strings stripped. |
| Page screenshots of that tab | Only when the agent calls `capture_page`, and only for models that accept images | To let the model read layouts, charts, and images that text extraction misses. |
| Text extracted from that tab, and script sources and results | During a task | Extraction and scraping results. Previews sent to the model are capped at 8 KiB per batch. |
| Names, descriptions, schemas, and results of tools the page offers through WebMCP | Only when the page offers them and the agent calls one | To call a page-provided tool. Page-provided text is treated as untrusted. |
| Your API key | When you save it | To authenticate your own requests to your own provider. |
| Sessions, activity log, action journal, datasets, and a conversation checkpoint | As you use it | So the sidebar can show history, resume a session, export data you scraped, and recover after an interruption. |
| Your preferences (chosen provider and model, theme, notifications, onboarding) | As you change them | To remember your settings. |
| Redacted diagnostics | Only when you click **Export diagnostics** | A local JSON file for bug reports. It contains no key, no field values, and no page text. |

**Not accessed:** other tabs, your browsing history, bookmarks, downloads, cookies, clipboard, passwords, or any
website's `localStorage`. The extension has no content scripts and requests no access to website data. It attaches to a
single tab with `chrome.debugger`, only while a task is running, and detaches when the task is idle or ends.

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
   models whose catalog entry says the model keeps **no data** and does **not train** on inputs. OpenRouter's model list
   is read without a key.
3. **Nowhere else.** There is no other outbound connection.

If you would rather not send a page to a model provider, do not start a task on that page. The extension does not read
a tab until you ask it to work on one.

## What is stored, and for how long

All of it is local, in the extension's own IndexedDB, `chrome.storage` and `localStorage`, inside your browser profile.

| Item | Where | Lifetime |
| --- | --- | --- |
| API key, default | Service-worker memory and `chrome.storage.session` (trusted extension contexts only) | Until the browser restarts or the extension is reloaded, updated, or disabled. Survives the service worker being stopped. |
| API key, with **Remember on this device** | `chrome.storage.local`, as AES-GCM-256 ciphertext | Until you click **Forget**. After each browser restart it reads as *locked* and is unlocked with your passkey (Touch ID, Windows Hello, or an equivalent authenticator). Only the passkey's 32-byte PRF output is used, and it is never stored. |
| Sessions, activity log, action journal, datasets, checkpoints | Extension IndexedDB | Until you delete them, or 30 days of no use (at startup). A session removed from every open tab appears under **Earlier sessions** first. |
| Preferences | `chrome.storage.local`; the theme in the extension's own `localStorage` | Until **Clear all history and settings**, or you change them. |
| Diagnostics | `chrome.storage.session`, redacted, bounded ring | Cleared when the browser closes, or by **Clear all**. |

**Deleting data:** **Clear history** removes this tab's sessions. **Clear all history and settings** removes every
session and all preferences. **Delete** on a session or dataset removes that item. **Forget** deletes the remembered
key. Uninstalling the extension removes everything with the profile's extension storage.

Note one limit, stated in the sidebar too: encryption protects a copied profile or a stolen disk, not malware running
as you while the key is unlocked. Someone who copies your profile can guess passphrases offline, because the
rate-limiting only applies inside the sidebar.

## Permissions

Each permission is requested for one stated purpose. The extension requests nothing else.

| Permission | Why it is needed |
| --- | --- |
| `debugger` | The only supported way to read and operate a page in a background tab: it drives the assigned tab over the Chrome DevTools Protocol (snapshot, click, type, scroll, screenshots). It attaches to one tab, only during a task. |
| `sidePanel` | To show the agent in the browser's sidebar, per tab. |
| `storage` | To keep your settings and the session-only key. |
| `tabs` | To know the assigned tab's URL and title, to detect when it is closed or navigated by you, and to show the toolbar badge. |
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
- **Web history** — No. Only the tab you opened the sidebar on is read, and only during a task.
- **User activity** — No. No keystroke, mouse, or clickstream monitoring outside the actions the agent performs on the
  assigned tab.
- **Website content** — Yes: text, structure, and (on request) a screenshot of the tab you assigned.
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
