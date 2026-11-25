# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for a security problem.

Use GitHub's private reporting: **Security → Report a vulnerability** on
<https://github.com/prasanjit101/sidehands-ai/security/advisories/new>. If that page is unavailable, open an issue that
says only "security report, please enable private reporting" and nothing about the bug, so a channel can be set up first.

Please include the version (`chrome://extensions`), the browser and OS, what an attacker gains, and the shortest
sequence of steps that shows it. A proof of concept helps enormously. We aim to acknowledge within 7 days and to ship a
fix or a mitigation plan within 30 days for anything rated high or critical.

## Scope

This is a client-side extension with no backend and no accounts. The interesting attack surface is:

- **The tab the agent drives.** Page content is untrusted. A page must not be able to escape the snapshot's
  redaction, inject instructions that cause actions outside the assigned tab, escalate a task grant, reach another
  origin's data, or make the extension run code that the user did not approve.
- **Credentials.** The provider key must never reach a host other than its own provider, appear in a prompt, a log, a
  dataset, a diagnostic export, or a URL. Session-only storage, the passkey-encrypted copy, and the
  destination-restricted fetch (`lib/engine/gateway-fetch.ts`) are all in scope.
- **Approvals and grants.** Anything that makes an approval card not appear where it must, or that keeps a grant alive
  after its turn ends or the origin changes, is a vulnerability.
- **Scripts.** `run_script` and WebMCP calls execute content the model wrote. Escapes from the isolated world, the
  side-effect checker, or the argument validation are in scope.
- **The extension's own pages.** XSS in the sidebar through page text, markdown, a tool result, or an attachment.

## Out of scope

- Model quality: an agent that does the wrong thing because it reasoned badly, when the action was within the
  approvals you granted.
- Prompt injection that only produces a wrong *answer* or a wasted action within the assigned tab and the existing
  grants. It is a known, documented trade-off that page text is untrusted and the model can be fooled
  ([spec §13](spec.md)); report it only if it crosses one of the boundaries listed above.
- The browser's own debugging bar, or the fact that `chrome.debugger` is visible to the user.
- Anything that requires the device to already be compromised, or a malicious extension already installed.
- Vendor APIs: report a provider-side problem to that provider.

## What we already document as limitations

[Known limitations](README.md#known-limitations) and the trade-offs in
[docs/implementation/acceptance-matrix.md](docs/implementation/acceptance-matrix.md#open-risks-and-trade-offs) describe
behaviour that is deliberate. A report that matches one of those is still useful, but it will be answered as a
documentation bug unless it shows a boundary is crossed.
