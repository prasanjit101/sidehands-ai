# Landing page

One static `index.html` with no build step. Open it through a server, because the scripts are modules:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory site
```

- `assets/shots/` are real captures of the extension, written by the store capture run
  ([store/README.md](../store/README.md)). The hero shows `wide-*` from 1024px up and the closer `window-*` below that.
- `share.jpg` is a 1200×630 layout of its own, the hero's words beside the whole flowchart window: the page's first
  screen cuts the picture short at that size. Redo it when the hero's words change.
- `assets/system.*`, `layout/`, `motion/` and `moments/` are kit files, kept as they came: page styles go in the
  `<style>` block of `index.html`. They are MIT licensed; `assets/LICENSE-taste-skill.txt` has to stay with them.
- `assets/fonts/` is Reddit Sans (SIL OFL 1.1), the same file the extension ships in `public/fonts/`.
- The page's colours and type are the sidebar's (`entrypoints/sidepanel/styles.css`). Change them together.

## Deploying

It is live on Cloudflare Pages; [docs/deployment.md](../docs/deployment.md#landing-page) has the steps. What it depends on:

1. **DNS and hosting.** The page is written for `https://sidehands.wizsbuild.com/`: point that name at the host. To use
   another domain, change `canonical`, `og:url` and `og:image` in `<head>`.
2. **Glance.** The domain set for this site in Glance must be `sidehands.wizsbuild.com` (or `wizsbuild.com`), or its
   events are dropped.
3. **Links.** The download and source links point at the GitHub repository, so it has to be public, with a release.

## Analytics

Glance is self-hosted and cookieless; what it receives is in [PRIVACY.md](../PRIVACY.md#the-website). Beside page views:

| Event | When | Property |
| --- | --- | --- |
| `install` | A click on "Download for Chrome" | `from`: `nav`, `hero` or `close` |
| `outbound` | A click on any link to another site | `url`: the host |

Hits from localhost are never stored, and automated browsers are ignored. To leave your own visits out, open the page
once with `?glance_ignore=1`.
