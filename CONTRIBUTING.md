# Contributing to Sidehands AI

Thanks for taking a look. This is a small, deliberately narrow project: one tab, one task, no backend. The most useful
contributions are bug reports with reproducible steps, fixes for the known limitations in
[status.md](status.md) and [docs/implementation/acceptance-matrix.md](docs/implementation/acceptance-matrix.md), and
tests.

## Before you start

- [`spec.md`](spec.md) is the source of truth for behaviour. If a change alters behaviour, change the spec in the same
  pull request and cite it (`spec §x.y`) where the rule is non-obvious.
- [`AGENTS.md`](AGENTS.md) lists the invariants that must not be broken. The two that get violated most often:
  - A sidebar is bound to the tab it was opened on (`sidepanel.html?tabId=…`), never the active tab. There is no global
    panel.
  - `sidePanel.open()` must run synchronously inside the user gesture; don't `await` before it.
- The project favours the smallest change that works ([YAGNI](https://en.wikipedia.org/wiki/You_aren%27t_gonna_need_it)).
  A dependency needs a reason; a new permission needs a very good one, because every permission is visible in the
  store listing and slows review.

## Setup

```sh
pnpm install                 # also runs `wxt prepare`
pnpm exec playwright install chromium   # first time only, for e2e
```

Node 22 or later (`.nvmrc` has one pinned); `pnpm@12.4.1` is pinned in `package.json`.

## Checks before opening a pull request

```sh
pnpm compile    # tsc --noEmit
pnpm test       # Vitest unit tests
pnpm build      # production build
```

Run `pnpm test:e2e` when you touched the service worker, the sidebar, the CDP driver, tools, or the session
controller. It builds the extension, launches Chromium with it loaded, and drives real fixture pages without a key. See
[tests/e2e/README.md](tests/e2e/README.md). It is slower; CI runs it on every pull request.

## Tests

Test observable behaviour at system boundaries, not the implementation's own assumptions.

- Do write integration tests with real inputs and meaningful outputs. Do unit-test tricky deterministic logic.
- Don't assert on private helpers, internal state, CSS classes, or incidental structure. Don't chase coverage targets.
- Security-relevant behaviour needs a negative test: a key that must not reach another provider, a tab the agent must
  not touch, a grant that must expire, a script that must be refused.
- **Regression tests come from reported bugs**, and they must be seen failing before the fix. Don't edit a failing test
  to make it pass unless you have confirmed the test itself was wrong.

## Code style

- TypeScript strict, no `any` at module boundaries. Everything the page supplies is untrusted; validate it.
- Comments explain *why*, usually citing a spec section. Don't narrate what the line does.
- The engine layer stays provider-neutral: `lib/engine/types.ts` is the boundary, and each provider is one AI SDK
  provider package with no translation layer ([providers.md](docs/implementation/providers.md)).
- Keep the extension CSP-safe: no `eval`, no `new Function`, no remote scripts. Every dependency has to work without
  `unsafe-eval`; that is why `lib/engine/zod-jitless.ts` exists.

## Documentation

- `README.md` covers install, build, and use for the people running the extension.
- `docs/usage.md` is the user guide.
- `docs/implementation/` describes how each module is built; start with
  [00-architecture.md](docs/implementation/00-architecture.md).
- New behaviour gets a line in the relevant module doc, and a `status.md` entry when it changes user-visible
  behaviour.

## Commits and pull requests

- One logical change per commit or PR. Describe the user-visible effect first, then the mechanism.
- Conventional Commits subject lines (`fix:`, `feat:`, `docs:`, `test:`, `chore:`) are welcome but not enforced.
- Say which checks you ran, and on which browser and platform.
- If you could not test something (no second browser, no provider key), say so. That is expected: several checks in this
  project need a real branded Chrome or a paid API key, and they are listed in
  [acceptance-matrix.md](docs/implementation/acceptance-matrix.md#manual-checks-before-release).
- Keep `CHANGELOG.md` updated under `Unreleased` for anything a user would notice.

## Reporting bugs

Open an issue with:

1. What you did, step by step.
2. What happened, and what you expected.
3. Chrome or Edge version, the extension version (**Settings → About**, or `chrome://extensions`), and the provider and
   model.
4. **Settings → Debug → Export diagnostics**, the redacted JSON. It carries no key, no field values, and no page text.
5. Screenshots or the activity log rows for the failed step, if the sidebar shows an error.

Please check [Known limitations](README.md#known-limitations) first: several surprising behaviours are deliberate
trade-offs with an explanation.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).

## License

Sidehands AI is licensed under the [GNU AGPL-3.0](LICENSE). By contributing you agree that your contribution is licensed
under the same terms, and you confirm you have the right to submit it.
