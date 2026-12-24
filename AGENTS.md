# Project overview

Sidehands AI is a Chrome and Microsoft Edge (MV3, 142+) extension: a tab-specific sidebar agent that inspects and operates its assigned tab — navigate, click, fill, scroll, run scraping/action scripts, and call WebMCP page tools — while the user keeps working in other tabs. There is no backend; all logic runs in the extension and models are reached with a user-supplied key through Vercel AI Gateway, OpenRouter, or OpenCode Go, each through its own AI SDK provider package with no translation layer (see `docs/implementation/providers.md`).

`spec.md` is the source of truth for behavior, architecture, and the phased delivery plan. Read the relevant section before changing behavior, and cite it (`spec §x.y`) in comments where a rule is non-obvious.

## Stack

- WXT (Vite-based MV3 framework), React 19, TypeScript, pnpm
- Agent engine: Vercel AI SDK (`ai`) behind an engine-neutral adapter (spec §6.3)
- Browser control: `chrome.debugger` / Chrome DevTools Protocol

## Layout

- `entrypoints/background.ts` — service worker; owns sessions, the agent loop, and browser control
- `entrypoints/sidepanel/` — React sidebar UI; renders state and sends commands, never owns the agent loop (spec §6.1)
- `wxt.config.ts` — manifest (permissions, host permissions, CSP)
- `tests/unit/`, `tests/e2e/`, `tests/live/` — Vitest, Playwright against the real extension, opt-in live provider checks
- `store/` — Chrome Web Store listing copy, screenshots, promo tiles; `scripts/store-artwork.mjs` renders the artwork
- `.github/workflows/` — CI (compile, tests, build, e2e) and the tagged release (zips + source archive)
- `.wxt/`, `.output/` — generated; don't edit

Deploying the landing page and releasing the extension: `docs/deployment.md`. Store submission: `docs/PUBLISHING.md`. Privacy policy and the store's data-disclosure answers: `PRIVACY.md`.

## Invariants

- A sidebar is bound to the tab it was opened on (`sidepanel.html?tabId=…`), never the currently active tab. There is no global panel.
- `sidePanel.open()` must run synchronously inside the user gesture; don't `await` before it.
- Extension-page CSP forbids `unsafe-eval`; every dependency must work without it.
- One running task across the extension at a time; each task belongs to exactly one tab.

## Notes

- Respect SOLID, YAGNI principles always
- Use Ponytail skill for design and implementations
- Anything that adds a permission, a network destination, or a stored field also touches `PRIVACY.md` and the store's
  privacy answers in `store/listing.md#privacy-practices-tab`. Update them in the same change.
- The manifest `description` is capped at 132 characters by Chrome; the store's long description lives in
  `store/listing.md`.
- CI does not run on pushes to `main`, only on pull requests or by hand: `gh workflow run ci.yml --ref <branch>`. Before a
  release, run it and tag only a commit it passed on; the release workflow skips the browser tests (`docs/deployment.md`).

## Testing rules

Test observable behavior at system boundaries, not the implementation's own assumptions.

- Do write integration tests with real inputs and meaningful outputs (API request → database state, UI action → visible result). Don't assert on private helpers, internal state, or incidental code structure.
- Do cover a few critical end-to-end journeys. Don't test every small variation or assert on CSS classes and other implementation details.
- Do unit-test tricky deterministic logic (calculations, parsers, validation, permissions, state transitions). Don't chase coverage targets or ban unit tests outright.
- Do add negative and security tests: cross-user data access is denied, clients cannot grant themselves premium, secrets are not served, invalid input fails safely. Don't test only the happy path for auth, money, deletion, or external actions.
- Do write regression tests from reported bugs, and see them fail before the fix. Don't generate tests that just mirror freshly written code, and never edit a failing test to make it pass without confirming the test itself was wrong.

## Official documentations indexes you can fetch and discover

You can fetch these documentation index and read their latest documentation whenever required:

- Shadcn UI : https://ui.shadcn.com/llms.txt
- Vercel AI SDK : https://ai-sdk.dev/llms.txt
- Vercel AI elements for building UI for AI applications : https://elements.ai-sdk.dev/llms.txt
- WXT extension framework docs: https://wxt.dev/llms.txt
- Opencode go : https://opencode.ai/docs/console/go.md

## Available Project Scripts

Run these from the project root with `pnpm run <script>`:

- `dev` — start WXT in dev mode; launches Chrome with the extension loaded and hot reload
- `build` — production build to `.output/chrome-mv3/` (load it via chrome://extensions → Load unpacked)
- `zip` — build and package a distributable zip
- `compile` — type-check with `tsc --noEmit`; run before declaring work done
- `postinstall` — runs `wxt prepare` automatically after `pnpm install` to regenerate `.wxt/` types
