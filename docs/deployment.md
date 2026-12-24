# Deployment and releases

Two things go out, and neither waits for the other:

| What | Where | How |
| --- | --- | --- |
| The landing page, `site/` | <https://sidehands.wizsbuild.com>, on Cloudflare Pages | By hand, [below](#landing-page). A push to GitHub does not deploy it. |
| The extension | [GitHub releases](https://github.com/prasanjit101/sidehands-ai/releases) | Push a version tag; [CI builds and publishes](#extension-release). |

There is no backend to deploy. Submitting to the Chrome Web Store and Edge Add-ons is in [PUBLISHING.md](PUBLISHING.md).

## Landing page

`site/` is static, with no build step. The Pages project is `sidehands`, its production branch is `main`, and it takes
direct uploads. Log in once with `npx wrangler@latest login`.

From the repository root, with the change committed:

```sh
out=$(mktemp -d) && mkdir "$out/public"
git archive HEAD:site | tar -x -C "$out/public" && rm "$out/public/README.md"
(cd "$out" && npx wrangler@latest pages deploy public --project-name sidehands --branch main)
```

Upload from `git archive`, not from `site/` itself: the folder also holds ignored files that must not be published.

Check it. No output means the live page is the committed one:

```sh
curl -s https://sidehands.wizsbuild.com/ | diff - <(git show HEAD:site/index.html)
```

To preview first, use another branch name, for example `--branch preview`: Cloudflare prints an address of its own and
the live page stays as it is. To go back, deploy an older commit: `git archive <commit>:site`.

## Extension release

`package.json` holds the version, and WXT copies it into the manifest. Use a minor version for a new feature and a patch
version for a fix. Never reuse a version: the stores refuse it.

1. **Prepare**, on a branch:
   - Set the version in `package.json`.
   - In `CHANGELOG.md`, move the `Unreleased` entries under the new version with today's date, and add its link at the
     bottom. Say what has not been tested.
   - Update the version in `README.md` (the badge and two mentions; the unit test count is there too) and
     `store/listing.md`.
   - Run `pnpm compile && pnpm test && pnpm build && pnpm test:e2e`, then commit.
2. **Run CI on the branch.** A push does not start it; only a pull request or this command does. It runs the unit tests,
   the build and the browser tests on Linux, where a test that passes on a Mac can still fail:

   ```sh
   git push -u origin <branch>
   gh workflow run ci.yml --ref <branch>
   gh run watch
   ```

3. **Merge into `main` and push.** The landing page and the store listing link to the guide and the privacy policy on
   `main`, so they change at this point.

   ```sh
   git switch main && git merge --ff-only <branch> && git push origin main
   ```

4. **Tag it,** only if CI passed on this exact commit: the release workflow does not run the browser tests. If `main`
   has moved on since step 2, run CI again with `--ref main`. The tag must match `package.json`, or the workflow stops.

   ```sh
   git tag -a v<version> -m "Sidehands AI <version>" && git push origin v<version>
   ```

   [release.yml](../.github/workflows/release.yml) runs the type check and unit tests, then creates the release with three
   files: the Chrome zip, the Edge zip and the source (AGPL-3.0 asks for the source next to the binary).
5. **Check it.** Download the Chrome zip from the release page, load it unpacked, and run a task.

If the workflow fails for a reason outside the code, run it again on the same tag:
`gh workflow run release.yml -f tag=v<version>`.

### When a release is bad

Fix it and release a patch version. Don't send people back to an older one: when a version changes the stored database,
as 0.2.0 did, older versions can't open the sessions any more. Until the fix is out, take the bad version off the top of
the page with `gh release edit v<version> --prerelease`.
