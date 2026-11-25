## What this changes

<!-- The user-visible effect first, then how it works. -->

## Why

<!-- The bug, the limitation it closes, or the spec section it implements. Cite `spec §x.y` when the rule is non-obvious. -->

## Checks

- [ ] `pnpm compile`
- [ ] `pnpm test`
- [ ] `pnpm build`
- [ ] `pnpm test:e2e` — needed if this touches the service worker, sidebar, CDP driver, tools, or session controller

## Behaviour or spec changes

- [ ] User-visible behaviour changed, and `spec.md` was updated in this PR
- [ ] A module doc under `docs/implementation/` was updated
- [ ] `CHANGELOG.md` has an `Unreleased` entry
- [ ] No change to documented behaviour

## Not verified

<!-- Say what you could not test: another browser, Edge, a real provider key, branded Chrome, the native sidebar
close button. That is normal here; see the manual checks in docs/implementation/acceptance-matrix.md. -->

## Security and privacy

- [ ] No new permission, host permission, or network destination
- [ ] No key, page text, or field value added to a log, diagnostic export, or prompt
- [ ] Page-supplied data is still treated as untrusted
- [ ] Or: the change is explained above and `PRIVACY.md` was updated

## License

- [ ] I agree that this contribution is licensed under the project's AGPL-3.0 license.
