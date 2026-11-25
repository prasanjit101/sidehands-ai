# Landing page

The marketing page for Sidehands AI: a static, self-contained site — one `index.html`, a little CSS and JavaScript, and
real captures of the extension. No build step, no framework, no network calls except Google Fonts.

```sh
python3 -m http.server 8765 --directory site   # then open http://127.0.0.1:8765/
```

Publish it by pointing GitHub Pages at `/site` (Settings → Pages → Deploy from a branch → `main` / `/site`), or by
copying the folder to any static host. It has no canonical URL yet; when the domain exists, uncomment the
`<link rel="canonical">` line in `index.html`.

## What is here

| Path | What it is |
| --- | --- |
| `index.html` | The page: hero, the app frame, four feature cards, a split, a dark band, the statement, the FAQ, the close and footer |
| `assets/shots/` | Two real captures of the running extension (the task running, and the approval card), shown at the size they were taken; the rest of the set is in `store/screenshots/` |
| `share.jpg` | The link-preview tile (`og:image`) |
| `assets/` (the rest) | The layout kit the page is built on: `system.css`/`system.js` (tokens, nav, footer, forms), `layout/layout.css` (the hero), `ui/cards.css` (cards and panels), `motion/` (hover and entrance), `backgrounds/` (grounds), `icons/`, and the two dealt scroll moments in `moments/` |

## Editing it

The page is written against the kit's tokens, not against one-off CSS: change `:root --p-*` in `index.html` for colour,
and the `--s-*` / `--t-*` scales in `assets/system.css` for spacing and type. Page-specific CSS sits in the one
`<style>` block at the top and only ever sizes a visual (the screenshot crops) or fixes an edge.

**Keeping the screenshots current.** They are generated from the extension itself:

```sh
STORE_SHOTS=1 pnpm exec playwright test tests/e2e/store-shots.spec.ts   # from the repo root
node scripts/store-artwork.mjs
cp store/screenshots/0*.png site/assets/shots/
```

**The checks.** The page was built and verified with the `design-taste-frontend` skill in
`.agents/skills/` (not committed): its `copy-lint`, `consistency`, `check`, `shoot`, `perf` and `gate` scripts. Re-run
them after a change; `node .agents/skills/design-taste-frontend/scripts/gate.mjs --start site/index.html --kind software`
begins a new gate, and `… gate.mjs site/index.html` runs it.

## Provenance and licensing

The page's own words, markup and screenshots are part of Sidehands AI and carry its AGPL-3.0 license. The kit under
`assets/` comes from the `design-taste-frontend` skill (`.agents/skills/`, not committed) and is included so the
page renders exactly as designed; it is **not** covered by this project's license, and it is not needed to build or run
the extension. If you fork the project, the safe move is to delete `site/assets/` and restyle the page with your own
system.
