# Store artwork

Everything the Chrome Web Store listing needs, generated from the real UI. Copy-paste text lives in
[listing.md](listing.md); the process lives in [docs/PUBLISHING.md](../docs/PUBLISHING.md).

| File | Size | Where it goes |
| --- | --- | --- |
| `screenshots/01-task-running.png` … `03-result.png` | 1280×800 | Store listing → Screenshots (1–5) |
| `promo/small-440x280.png` | 440×280 | Store listing → Small promo tile |
| `promo/large-920x680.png` | 920×680 | Store listing → Additional promo tile |
| `promo/marquee-1400x560.png` | 1400×560 | Only used if the item is featured ("Marquee") |
| `icon-128.png` | 128×128 | Store listing → Store icon (same file as `public/icon/128.png`) |

## Regenerating

The screenshots are real captures of the extension running: the controller, the driver, the AI SDK engine and the
React sidebar, with only the model scripted. The page shown is the public issue list of
`github.com/anomalyco/opencode`, signed out: a real site, captured over the network, with the real URL in the address
bar of the Chrome frame the spec draws around it.

```sh
pnpm exec playwright install chromium      # first time
STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts
node scripts/store-artwork.mjs
```

`store-shots.spec.ts` builds nothing itself, so run `pnpm exec wxt build --mode e2e` first if the source changed. It is
skipped in a normal `pnpm test:e2e` run, and it needs network access to GitHub. The issue list reorders constantly, so
the answer text is built from the rows actually on screen: a re-capture gives new issue numbers, which is expected.

What each shot is meant to prove:

1. **01 — a task running.** A step in the activity log, a dataset collected, the composer offering to steer. The tab on
   the left is the tab the sidebar is bound to: a real GitHub issue list, mid-task.
2. **02 — the approval card.** An action script shown with its purpose, world, declared effects, origin and full source
   before it may run. This is the safety story, and the one reviewers look for. The card is taller than the panel, so
   its Allow/Deny buttons sit below the fold here as they do for a user; the "Needs attention" pill and the composer's
   "Answer the pending request to continue" say that the run is waiting.
3. **03 — the result.** Markdown rendered, evidence one click away, and the page visibly changed by the agent (the
   Windows-bug rows marked in place).

Keep the three captions in the README's screenshot table in step with these.

## Rules of thumb

- Real UI only. Never mock a screen; a reviewer comparing the listing to the product is a rejection.
- No invented testimonials, ratings, user counts, or prices.
- **Third-party pages: public, signed out, never "ours".** The shots show a real site (GitHub's issue list) because a
  fake one reads as a fake product. Only pages anyone can load without an account, no personal data on screen, and no
  partnership implied: the sidebar is the product, the page is just the tab it works on.
- Keep the version-specific claims out of the artwork: the description carries them, and the artwork outlives a release.
