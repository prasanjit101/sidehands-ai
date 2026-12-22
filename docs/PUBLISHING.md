# Publishing Sidehands AI

Two things to publish, in this order: the **source repository**, then the **Chrome Web Store listing**. Edge Add-ons
takes the same zip and is optional.

Everything below is a checklist you run from your own accounts. CI does the building
([.github/workflows/release.yml](../.github/workflows/release.yml)); the store upload needs your credentials.

---

## 1. First-time repository setup

The repo is ready to push. What is left is what only the owner can do.

```sh
# 1. Create github.com/prasanjit101/sidehands-ai (empty: no README, no license, no .gitignore).
git remote add origin git@github.com:prasanjit101/sidehands-ai.git
git branch -M main
git push -u origin main

# 2. Tag the release; CI builds, packages, and creates the GitHub release.
git tag -a v0.1.0 -m "Sidehands AI 0.1.0 — first public preview"
git push origin v0.1.0
```

Then, in **Settings** on GitHub:

- **General → Description:** `An AI agent in a sidebar bound to one tab: drives it over the DevTools Protocol, uses your own model provider key, no backend.`
- **General → Website:** the store listing URL once it exists.
- **General → Topics:** `chrome-extension`, `browser-agent`, `ai`, `manifest-v3`, `chrome-devtools-protocol`, `webmcp`, `typescript`, `wxt`.
- **General → Releases → Features:** enable Discussions if you want questions to land somewhere other than issues.
- **Security → Private vulnerability reporting:** turn it on (SECURITY.md points at it).
- **Branches:** protect `main`; require the `Typecheck, unit tests, build` and `End-to-end` checks before merging.
  The CI badge in the README starts working after the first run.
- **Secrets:** see §3 for the store credentials; nothing else is needed.

**Housekeeping after the push:** the old working notes (`.env`, `.pi/`, scratch plans) are not in the repo and were
never committed. The `.env` file that used to sit in the working tree held a real `QWEN_TOKEN` and has been deleted;
nobody needs to rotate anything unless that file was ever copied elsewhere.

### 1b. The landing page

`site/` is a static page with no build step, so any static host can serve the folder. On GitHub Pages, use a GitHub
Actions workflow that uploads `site` (the "Static HTML" starter with `path: site`): a branch deploy offers only `/` and
`/docs`.

- It is written for `sidehands.wizsbuild.com`; [site/README.md](../site/README.md) lists what is left before it goes live.
- Its captures come from the same run as the store's (`store/README.md`), so regenerate them together.

---

## 2. Versioning and a release

`package.json` is the version of record — WXT copies it into `manifest.json`.

1. Bump `package.json` (`pnpm version minor` inside a clean tree works).
2. Move the `Unreleased` entries in `CHANGELOG.md` under the new version with today's date.
3. Update the version badge in `README.md`.
4. `pnpm compile && pnpm test && pnpm build`.
5. Commit, then tag and push the tag. CI asserts that the tag matches `package.json`, builds the Chrome and Edge zips,
   zips the source (AGPL-3.0 §13: ship the corresponding source next to the binary), and creates the release.
6. Download the zips from the release page.

Chrome Web Store **rejects a package whose version is not greater than the published one**, so never reuse a version.

---

## 3. Chrome Web Store: first submission

You need a one-time **$5 developer registration** at <https://chrome.google.com/webstore/devconsole> and 2-step
verification on the account. Reviews for an extension that requests `debugger` typically take from a few days to a few
weeks; expect questions.

### 3.1 Upload

**New item → Upload** `sidehands-ai-<version>-chrome.zip` from the release.

### 3.2 Store listing

Copy is ready to paste from [`store/listing.md`](../store/listing.md). Fields:

| Field | Value |
| --- | --- |
| Name | `Sidehands AI` (must match the manifest name) |
| Summary | the 132-character line in `store/listing.md`, the same as the manifest's description |
| Detailed description | the long block in `store/listing.md` |
| Category | **Productivity** (alternative: Developer Tools) |
| Language | English (United States) |
| Store icon | `public/icon/128.png` is already in the zip; the listing uses the same file |
| Screenshots | 1–5 PNGs, **1280×800**, from `store/screenshots/` |
| Small promo tile | 440×280, `store/promo/small-440x280.png` |
| Marquee promo tile | 1400×560, `store/promo/marquee-1400x560.png` (only used if the item is featured) |
| Homepage URL | `https://sidehands.wizsbuild.com` |
| Official URL | optional; it shows a verified link, once the domain is verified in Google Search Console |
| Support URL | `https://github.com/prasanjit101/sidehands-ai/issues` |

Regenerate the images any time the UI changes:

```sh
STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts
node scripts/store-artwork.mjs
```

### 3.3 Privacy practices

This tab is where `debugger` extensions are scrutinised. The answers, ready to paste, are in
[`store/listing.md`](../store/listing.md#privacy-practices-tab).

- **Single purpose statement** — paste from the listing file.
- **Permission justifications** — one per permission; the text is in the listing file and matches
  [PRIVACY.md](../PRIVACY.md#permissions). Do not leave a field empty or write "not needed".
- **Are you using remote code?** — `Yes`, with the justification in the listing file. The model writes JavaScript that the
  extension runs **inside the page being worked on**, through `chrome.debugger`, never in its own context. The Manifest V3
  policy names the Debugger API as allowed for this.
- **Data usage** — three checkboxes must stay checked (no sale, no unrelated use, no creditworthiness). The
  data-type answers are in [PRIVACY.md](../PRIVACY.md#chrome-web-store-data-disclosure).
- **Privacy policy URL** — must be a public page. The repository file works:
  `https://github.com/prasanjit101/sidehands-ai/blob/main/PRIVACY.md`. A GitHub Pages copy is nicer; either is accepted.

### 3.4 Test instructions

A reviewer can't run a task without an API key. The steps are in
[`store/listing.md`](../store/listing.md#test-instructions-tab). Type a separate, low-limit key straight into the console,
never into the repository, and revoke it after the review.

### 3.5 Distribution

For 0.1.0, publish **Unlisted** first: the listing is reachable only by direct link, so a broken install does not reach
search results. Move it to Public once the manual checks in
[acceptance-matrix.md](implementation/acceptance-matrix.md#manual-checks-before-release) are done.

If you want the listing to be visible but flagged, mention the preview status in the description (it already does) and
keep the version at `0.x`.

### 3.6 Review

- **Payments:** none in the extension; the user pays their own model provider. Say so if asked.
- **Trader status (EU DSA):** non-trader unless you take money for the extension.
- If a reviewer asks for a demo, the fastest answer is a screen recording of a task on a public site (no key in view)
  plus a note that they can use any provider key they own. Keep it to the description box.
- A rejection cites a policy. Fix the copy or the code, bump the patch version, and resubmit; the review queue carries
  over.

### 3.7 Bumping the listing after the first submission

Upload the new zip to the same item, re-check the privacy answers, and submit. **Store listing text is versioned
separately**: editing it does not require a new package, and a package does not require new text.

---

## 4. Publishing automatically (optional)

`wxt` ships a `wxt-publish-extension` binary (a wrapper over `publish-browser-extension`) that can upload and submit
using a Google OAuth client. If you want a tag push to reach the store:

1. In Google Cloud Console, create an OAuth client (type: Desktop), and enable the **Chrome Web Store API**.
2. Get a refresh token once, locally: `pnpm exec wxt-publish-extension --chrome-refresh-token`-style flow, or follow
   <https://github.com/extension-js/publish-browser-extension>.
3. Add repository secrets: `CHROME_EXTENSION_ID`, `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, `CHROME_REFRESH_TOKEN`.
4. Add a step to `release.yml`:

   ```yaml
   - run: pnpm exec wxt-publish-extension --chrome-zip .output/*-chrome.zip --chrome-skip-submit-review
     env:
       CHROME_EXTENSION_ID: ${{ secrets.CHROME_EXTENSION_ID }}
       CHROME_CLIENT_ID: ${{ secrets.CHROME_CLIENT_ID }}
       CHROME_CLIENT_SECRET: ${{ secrets.CHROME_CLIENT_SECRET }}
       CHROME_REFRESH_TOKEN: ${{ secrets.CHROME_REFRESH_TOKEN }}
   ```

   `--chrome-skip-submit-review` uploads without publishing, so you can check the listing first. Drop it to submit.

The extension ID is fixed after the first upload. **A remembered key is bound to the passkey and to the extension ID**, so
the store build's credential enrolment has to be redone by each user after switching from a load-unpacked build; say so
in the release notes the first time.

---

## 5. Microsoft Edge Add-ons (optional)

<https://partner.microsoft.com/dashboard/microsoftedge> — free, no registration fee, and the same `-edge.zip` or
`-chrome.zip` uploads unchanged. Requirements differ slightly: the store asks for a 300×300 store icon and at most 10
screenshots of 1280×800 or 640×480, and the description limit is 10,000 characters.

---

## 6. After publishing

- Add the store badge and link to the top of `README.md` (there is a commented placeholder in the Install section).
- Add the listing URL to `PRIVACY.md` and the GitHub repository website field.
- Announce with the limitations, not in spite of them: this is a preview that controls a real tab through the debugger.
  Say what it will not do (one tab, one task, no web search, WebMCP behind a flag) in the same post.
- Watch the issue tracker for the two things a reviewer or a user will always hit first: the **"started debugging this
  browser"** bar, and the leave-page pause on dirty forms. Both are documented; link the docs instead of explaining
  twice.
