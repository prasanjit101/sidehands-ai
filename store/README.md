# Store artwork

Everything the Chrome Web Store listing needs, generated from the real UI. Copy-paste text lives in
[listing.md](listing.md); the process lives in [docs/PUBLISHING.md](../docs/PUBLISHING.md).

| File | Size | Where it goes |
| --- | --- | --- |
| `screenshots/01-whiteboard.png` … `04-sketch.png` | 1280×800 | Store listing → Screenshots (1–5) |
| `promo/small-440x280.png` | 440×280 | Store listing → Small promo tile |
| `promo/large-920x680.png` | 920×680 | Not one of Google's current sizes; for posts and directories |
| `promo/marquee-1400x560.png` | 1400×560 | Only used if the item is featured ("Marquee") |
| `icon-128.png` | 128×128 | Store listing → Store icon (same file as `public/icon/128.png`) |

## Regenerating

The screenshots are real captures of the extension running: the controller, the driver, the AI SDK engine and the
React sidebar, with only the model scripted. The pages shown are `excalidraw.com` and the public issue list of
`github.com/anomalyco/opencode`, signed out: real sites, captured over the network, with the real URL in the address
bar of the Chrome frame the spec draws around them.

The two drawings are the agent's own work, made by DeepSeek V4.1 Flash on 2026-12-22. `signup-flow.json` in
`tests/e2e/fixtures/` is the flowchart's own board data; `chicken-sketch.json` was traced, stroke for stroke, from a
screenshot of the run that drew it. The capture puts each back on a board and replays the end of its run with the agent's
real answer, so a re-capture needs no key.

```sh
pnpm exec playwright install chromium      # first time
STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts
node scripts/store-artwork.mjs
```

The same run writes the landing page's captures to `site/assets/shots/` as WebP, so it needs `cwebp` on the path
(`brew install webp`). The artwork script crops its sidebar out of `03-result.png`: run it second.

`store-shots.spec.ts` builds nothing itself, so run `pnpm exec wxt build --mode e2e` first if the source changed. It is
skipped in a normal `pnpm test:e2e` run, and it needs network access to GitHub and Excalidraw. The issue list reorders
constantly, so the answer text is built from the rows actually on screen: a re-capture gives new issue numbers, which is
expected.

What each shot is meant to prove:

1. **01 — the whiteboard.** What the agent can make on a page, readable at thumbnail size: a finished flowchart, beside
   the task that asked for it and the answer.
2. **02 — the approval card.** An action script shown with its purpose, world, declared effects, origin and full source
   before it may run. This is the safety story, and the one reviewers look for. The card is taller than the panel, so
   its Allow/Deny buttons sit below the fold here as they do for a user; the "Needs attention" pill and the composer's
   "Answer the pending request to continue" say that the run is waiting.
3. **03 — the result.** Markdown rendered, evidence one click away, and the page visibly changed by the agent (the
   Windows-bug rows marked in place).
4. **04 — the sketch.** The same board from a four-word request, with the picture the agent took to check its work.

Keep the four captions in the README's screenshot table in step with these.

## Rules of thumb

- Real UI only. Never mock a screen; a reviewer comparing the listing to the product is a rejection.
- No invented testimonials, ratings, user counts, or prices.
- **Third-party pages: public, signed out, never "ours".** The shots show a real site (GitHub's issue list) because a
  fake one reads as a fake product. Only pages anyone can load without an account, no personal data on screen, and no
  partnership implied: the sidebar is the product, the page is just the tab it works on.
- Keep the version-specific claims out of the artwork: the description carries them, and the artwork outlives a release.
