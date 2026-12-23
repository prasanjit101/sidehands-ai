# Persistence and credentials

| | |
| --- | --- |
| Files | `lib/session/store.ts`, `lib/credentials/vault.ts` |
| Tests | `tests/unit/store.test.ts`, `tests/unit/vault.test.ts` |
| Runs in | Service worker only (the sidebar reads results through `PanelState`) |
| Spec | §4, §6.5, §7.4, §7.6, §8.1, §9.5.5, §11.1, §11.3, §13, §13.1; acceptance A19, A25, A35, A48 |

## 1. Purpose

- `store.ts` handles local persistence. Sessions, activity history, the action journal, datasets
  and checkpoints go in IndexedDB. Prefs go in `chrome.storage.local`. The browser-lifetime id goes
  in `chrome.storage.session`.
- `vault.ts` holds the Gateway key. By default it keeps a session-only copy. With the opt-in
  "remember on this device", it also stores the key encrypted under a passkey's WebAuthn PRF output.

Both modules assume the worker can be killed between any two awaits (§6.5). In-memory state is
only a cache, and storage is the source of truth. Neither module uses CDP.

## 2. Spec coverage

| Spec | Where |
| --- | --- |
| §6.5 Local storage | IndexedDB for history, journal, datasets and checkpoints; `storage.local` for prefs; `storage.session` for the unlocked key; `TRUSTED_CONTEXTS` before writing secrets |
| §7.4 Streaming (batched activity) | `appendActivity` upserts a whole flush batch in one transaction |
| §7.6, §11.3 Checkpoints, limits | `putCheckpoint` keeps only the latest checkpoint per session |
| §8.1 Session record, browser restart | `putSession`/`getSession`/`allSessions`; `getBrowserSessionId` |
| §9.5.5, §13, A35 Clear history | `clearSessionData` (atomic across all stores), `deleteDataset`; the controller uses them for Clear history, Delete in Earlier sessions, Clear all, and retention |
| §11.1 Action records | `putAction`, `actions` |
| §13.1, A48, A19 Credential storage | `vault` |
| §13, A25 No credential exposure | The vault never logs, diags, or puts the key in errors; the sidebar sees only `CredentialState` |

## 3. Public API

```ts
// lib/session/store.ts
export const store: {
  putSession(s: SessionRecord): Promise<void>;
  getSession(id: string): Promise<SessionRecord | undefined>;
  allSessions(): Promise<SessionRecord[]>;                        // oldest createdAt first
  deleteSession(id: string): Promise<void>;                       // the record only
  appendActivity(entries: ActivityEntry[]): Promise<void>;        // upsert by id
  activity(sessionId: string, limit: number): Promise<ActivityEntry[]>; // latest `limit`, oldest first
  putAction(a: ActionRecord): Promise<void>;
  actions(sessionId: string): Promise<ActionRecord[]>;            // oldest createdAt first
  putDataset(d: DatasetRecord): Promise<void>;
  getDataset(id: string): Promise<DatasetRecord | undefined>;
  datasetsFor(sessionId: string): Promise<DatasetSummary[]>;      // oldest createdAt first
  deleteDataset(id: string): Promise<void>;
  putCheckpoint(c: { id: string; sessionId: string; engineId: string; engineVersion: string; bytes: Uint8Array; createdAt: number }): Promise<void>;
  clearSessionData(sessionId: string): Promise<void>;
};
export interface Prefs { infobarNoticeSeen: boolean; lastModelId: string | null }
export const prefs: { get(): Promise<Prefs>; set(patch: Partial<Prefs>): Promise<void> };
export async function getBrowserSessionId(): Promise<string>;

// lib/credentials/vault.ts
export interface PasskeySecret { v: 1; credentialId: string; ciphertext: string; iv: string } // base64 fields
export async function encryptWithPasskey(secret: string, e: PasskeyInput): Promise<PasskeySecret>;
export async function decryptWithPasskey(blob: PasskeySecret, prf: string): Promise<string>;
export const vault: {
  state(): Promise<CredentialState>;              // 'set' | 'locked' | 'not_set'
  remembered(): Promise<boolean>;                 // a passkey blob exists
  passkey(): Promise<string | null>;              // the credential ID an assertion names
  setKey(key: string, passkey?: PasskeyInput): Promise<void>;
  unlockWithPasskey(prf: string): Promise<boolean>;
  lock(): Promise<void>;
  forget(): Promise<void>;
  getKey(): Promise<string | null>;               // worker only; never send to the sidebar
};
```

These signatures match `00-architecture.md` exactly.

## 4. How it works

### 4.1 IndexedDB schema: database `sidehands`, version 1

| Store | keyPath | Index | Holds |
| --- | --- | --- | --- |
| `sessions` | `sessionId` | none | `SessionRecord` (never a credential), including `routine` and `check` (spec §3.8) |
| `activity` | `id` | `bySessionAt` = `['sessionId', 'sortAt', 'seq']` | `ActivityEntry` + internal `sortAt`, `seq` |
| `actions` | `actionId` | `bySession` = `sessionId` | `ActionRecord` |
| `datasets` | `datasetId` | `bySession` = `sessionId` | `DatasetRecord` |
| `checkpoints` | `id` | `bySession` = `sessionId` | `{ id, sessionId, engineId, engineVersion, bytes, createdAt }` |

The database lives in the extension's own origin, not in any website's storage (§6.5). The schema
has not shipped. Any change from here on must bump the version and migrate in `onupgradeneeded`.

### 4.2 Connection and transactions

- The connection opens lazily and is memoized for the worker's lifetime. Three events clear the
  memo so that the next call reopens: `versionchange` (the handler also closes the connection, so
  an upgrade or a data wipe is never blocked), `close`, and a failed open.
- If `transaction()` throws `InvalidStateError` (the connection closed before its close event was
  delivered), the call reopens and retries once.
- Each call is one transaction (`run`). The promise resolves on `complete` and rejects on `abort`
  with `tx.error`, so a resolved write has committed and a quota failure surfaces as a rejection.
  If the body throws while it is still issuing requests, the call aborts the transaction, so
  nothing from that batch commits.

### 4.3 Activity ordering

- Each stored row has a position `[sortAt, seq]` that is set when its `id` is first written and
  never changes. `sortAt` is the first write's `at`. `seq` is a per-worker counter that breaks
  ties between entries written in the same millisecond, which is common within one 250 ms flush.
  Without it, ties would fall back to random-UUID order.
- An upsert of an existing `id` replaces the content, including a later `at`, but keeps the
  position. Reloaded history therefore matches the live sidebar, which upserts in place (protocol
  `activity` event). Readers get the caller's latest entry back with `sortAt` and `seq` removed.
- `activity(s, n)` walks the index backwards over `[s] … [s, []]` and stops after `n` rows. Then it
  reverses them, so the result is the newest `n` entries, oldest first.

### 4.4 Other store semantics

| Operation | Behavior |
| --- | --- |
| `put*` | Upsert by key |
| `deleteSession` | Deletes the session record only. History stays until `clearSessionData`. |
| `datasetsFor` | `rowCount = rows.length`, `batches = sources.length`, plus `label`, `fields`, `truncated`, `updatedAt` |
| `deleteDataset` | Deletes the dataset. Activity entries that reference it through `datasetId` remain, so the UI must handle a missing dataset. |
| `putCheckpoint` | Writes the checkpoint and, in the same transaction, deletes that session's other checkpoints. Only the last idle one is ever restored (§7.6, §8.1), and keeping all of them grows without bound (§11.3). Re-saving the same `id` keeps it. |
| `clearSessionData` | One readwrite transaction over all five stores: the session record plus every activity, action, dataset and checkpoint row of that session. It is all or nothing. |

### 4.5 Prefs and browser-session id

- **Prefs** are stored under `storage.local` key `prefs`. `get()` merges the stored object over
  `{ infobarNoticeSeen: false, lastModelId: null }`, and a stored value that isn't an object counts
  as absent. `set()` does a read-modify-write, serialized through a promise chain so that two
  concurrent patches can't drop each other. A failed write rejects that call without breaking the
  chain.
- **Browser-session id** (§8.1) is a `crypto.randomUUID()` in `storage.session` key
  `browserSessionId`, memoized per worker. It survives worker restarts. Chrome clears
  `storage.session` when the browser restarts and also when the extension is reloaded, updated or
  disabled. Both cases correctly count as a new lifetime, because debugger attachments and the
  worker are gone either way. A failed read or write clears the memo so the next call retries.
- **Diagnostics ring** (§15) is `storage.session` key `diagnostics`: the newest 2,000 redacted entries, restored by
  `diagRestore()` at worker start and rewritten 1,000 ms after the last `diag()`. Only a worker that called
  `diagRestore()` writes (tests and other contexts write nothing). It dies with the browser session, like the entries
  above; a worker that stops inside that window loses its last second of entries.

### 4.6 Vault storage layout

One vault per model provider, `keyVault(provider)` (spec §13.1, [providers.md](providers.md)); `vault` is
`keyVault('gateway')`. The names below are the Gateway's, kept from before other providers existed, so existing keys
keep working. The other providers' are the same with `openrouter`/`opencode-go` in place of `gateway`
(`openrouterKey`, `opencode-goKeyPasskey`, …). Each has its own session copy and passkey blob; the mutation queue is
shared. The removed OpenCode Console provider's entries (`opencodeKey`, `opencodeKeyPasskey`) are deleted when the
worker starts.

| Location | Key | Content |
| --- | --- | --- |
| Worker memory | none | Cache of the session copy. `undefined` = not loaded; `null` = known absent. |
| `storage.session` | `gatewayKey` | The session copy (plaintext). Trusted contexts only. Cleared by a browser restart. |
| `storage.local` | `gatewayKeyPasskey` | `{ v: 1, credentialId, ciphertext, iv }`, encrypted under the authenticator's PRF output (A48) |

Before writing a secret to an area, the vault calls `setAccessLevel({ accessLevel:
'TRUSTED_CONTEXTS' })` on that area. The call is wrapped in try/catch because the test fakes don't
implement it, and support for the `local` area on real Chrome is unconfirmed (§8 below). This is defense in depth: the extension ships
no content scripts.

### 4.7 Crypto

- The remembered key is encrypted with WebCrypto AES-GCM-256 under the authenticator's 32-byte
  WebAuthn PRF output. That output is already uniform, so it is imported directly as a
  non-extractable key: no salt, no iteration count, nothing to stretch. Each encryption uses a
  random 12-byte IV.
- The PRF salt is a fixed constant in the sidebar (`sidehands-ai/prf-v1`), so one enrolled
  credential yields one stable output per authenticator, and every provider's blob can share it
  safely because each has its own IV.
- WebAuthn runs in the sidebar, never in the worker: a service worker has no document and no user
  gesture to offer. The worker receives the PRF output for the one call that needs it and never
  stores it.
- `parsePasskey` is the single validity check (`v === 1`, a credential ID of 1–2048 characters, a
  12-byte IV, a ciphertext longer than the 16-byte GCM tag, both base64). A blob that fails it reads
  as absent instead of failing every unlock, so the user can set a new key.
- `prfKey` refuses anything that is not exactly 32 bytes.
- Every decryption failure throws the same `Error('Could not unlock the saved key.')`, with no
  cause. That covers a foreign passkey, a tampered or malformed blob, and plaintext that isn't
  UTF-8.

### 4.8 Vault operations

`state()` returns `'set'` if a session copy exists. Otherwise it returns `'locked'` if a stored
blob passes `parsePasskey`, and `'not_set'` if not.

| Operation | Effect |
| --- | --- |
| `setKey(key)` | Trims the key and requires printable ASCII `0x21–0x7E` (no whitespace or control characters), 1–4096 characters. It becomes the session copy and any remembered blob is deleted, because the user chose a session-only key. |
| `setKey(key, { credentialId, prf })` | Same key rules, plus a blob encrypted under the enrollment's PRF output. Validation runs before any write. Replacing the key replaces the blob: it encrypted the key that just went away. |
| `unlockWithPasskey(prf)` | No valid blob → `false`, nothing changes. A PRF output that does not decrypt the blob → `false`, nothing changes. Success → sets the session copy, returns `true`. |
| `lock()` | Clears the session copy (memory and `storage.session`) |
| `forget()` | Clears the session copy and the remembered blob |
| `getKey()` | The session copy, or `null` |

There is no backoff: the only secret is 32 bytes inside the authenticator, so there is nothing to
guess. A guard fails closed instead: an unopenable blob reads as absent, and losing the passkey
costs a Forget and a new key, not a lockout.

`setKey`, `unlockWithPasskey`, `lock` and `forget` run one at a time through a promise queue, so a
Lock or Forget issued during a slow unlock applies after it instead of being undone by it. `getKey`
and `state` skip the queue. Writers update the memory cache before they touch storage, so a cold
read that races a write can't bring back a stale key.

## 5. Edge cases handled

- Activity: an update with a later `at` keeps its position; same-millisecond entries keep write
  order; a repeated `id` within one batch keeps the last version at the first position; an empty
  batch is a no-op; a non-finite `at` throws `TypeError` before anything in the batch is written
  (such a row would fall out of the index, so it could be neither read nor cleared); `limit <= 0`
  or `NaN` returns `[]`.
- IndexedDB: the database can be deleted or upgraded underneath an open connection; a connection
  can close without notice; a failed open is retried on the next call instead of being cached.
- Prefs: corrupt stored value; concurrent patches.
- Vault:
  - A blob no authenticator could open (bad base64, wrong lengths, wrong types) is treated as
    absent. The state is `'not_set'` and the user can set a new key.
  - A PRF output that is not exactly 32 bytes, or a cancelled WebAuthn prompt, never unlocks
    anything and never writes a session copy.
  - A key surrounded by whitespace or newlines (common when pasted) is trimmed.
- Validation errors never echo the key or the PRF output.

## 6. Security and invariants

- Plaintext is never written to `storage.local`. The test serializes the whole area after a
  remember and checks that neither the key nor the PRF output appears (A48).
- `getKey()` is for the worker's Gateway transport only. Never put the key in `PanelState`,
  activity, diagnostics, exports or error text (§13, A25). The sidebar is technically a trusted
  context that could read `storage.session`. The "never back to the sidebar" rule (§13.1) is kept
  by the sidebar not reading that area and the worker not sending the key.
- The blob is not offline-guessable: its key is 32 bytes held by the authenticator. What it defends
  against is a copied profile or disk, not malware running as the user while the key is unlocked.
- `store.ts` never stores credentials. Records come from the controller and must already be
  redacted (no secrets in `argsSummary`, activity text, etc.).

## 7. Known limitations and ponytail ceilings

| Ceiling | Upgrade path |
| --- | --- |
| Activity `seq` is an in-memory counter, reset by a worker restart. Harmless in practice: by the time the worker restarts, new entries have a later `sortAt`. | Persist a counter if timestamps can repeat across restarts. |
| `actions()` sorts by `createdAt`. Same-millisecond actions fall back to random `actionId` order. | Add the activity `seq` approach if recovery needs strict order. |
| `datasetsFor` loads full dataset rows (up to `LIMITS.datasetRowsMax` = 20,000 each) just to count them, on every `PanelState`. | Keep a summary store, or cache in the controller. |
| Durability is Chrome's default (relaxed). A record survives a worker or browser crash but not an OS crash or power loss. | Pass `{ durability: 'strict' }` for journal writes. |
| No `unlimitedStorage` permission. IndexedDB is best-effort and counts against origin quota, and a quota failure rejects the write. | Add `unlimitedStorage` or call `navigator.storage.persist()` if datasets grow. |
| The store has no retention policy of its own. "Clear history" is `clearSessionData`; the controller prunes at startup (`LIMITS.historyRetentionMs`, controller doc "Earlier sessions, retention, clearing"). | — |
| A blob with valid structure whose bytes were altered still reads as `'locked'`. AES-GCM can't tell tampering apart from a foreign passkey. The user recovers with Forget and a new key. | Inherent to the design. |
| "Remember" needs an authenticator that exposes the WebAuthn PRF extension. Where it is missing, the key is session-only and re-entered after each browser restart. | A second factor (OS keychain via native messaging) would be a new permission and a new process. |
| `getBrowserSessionId` must be called from the worker only. Two contexts calling it for the first time at once could mint different ids. | Not needed while only the worker calls it. |

## 8. To verify on real Chrome (Phase 0 and integration)

- `storage.local.setAccessLevel` and `storage.session.setAccessLevel` in the target Chrome (142+).
  If `local` throws, the call is silently skipped. Record this in the compatibility record.
- Passkey enrollment and unlock from the real side panel: Touch ID (macOS), Windows Hello
  (Windows), and a Linux authenticator. Record which ones report `prf.enabled` at creation.
- `storage.session` is cleared on a browser restart (A19: a remembered key reads as `'locked'`).
  Also note that an extension reload or update clears it too.
- IndexedDB `close` and `versionchange` handling when site data is cleared from
  `chrome://settings`.

## 9. Tests

Run: `pnpm exec vitest run tests/unit/store.test.ts tests/unit/vault.test.ts`

The tests use fake-indexeddb and WXT's fake browser (set in `vitest.config.ts`). A "worker restart"
is `vi.resetModules()` followed by a re-import. A "browser restart" also clears `storage.session`.

`store.test.ts`:

- Activity: newest N, oldest first; write order kept within one millisecond; an upsert keeps its
  position.
- Regression: an update that carries a later `at` keeps its place across a worker restart, and
  the caller's `at` comes back unchanged.
- Activity: no internal fields in the output; sessions are isolated; a repeated id within a batch;
  a batch with a non-finite `at` is rejected whole.
- `clearSessionData`: the test scans the raw DB, finds no row of the cleared session in any store,
  and finds the other session intact.
- Only the latest checkpoint per session is kept. `datasetsFor` summaries and `deleteDataset`.
  `actions` order and update in place.
- Data survives a worker restart, and the store reopens after `deleteDatabase`.
- Prefs: defaults, concurrent patches, corrupt value.
- Browser-session id: stable across worker restarts, new after a browser restart.

`vault.test.ts`:

- A remembered key stays locked across a browser restart until its own passkey unlocks it; a
  different 32-byte output never does.
- A48/A19: `storage.local` holds exactly `{v, credentialId, ciphertext, iv}` and neither the key
  nor the PRF output.
- A malformed blob reads as `'not_set'`, and a PRF output that is not 32 bytes unlocks nothing.
- A session-only key survives a worker restart but not a browser restart, and never touches
  `storage.local`; each provider keeps its own; the Gateway keeps its original storage names.
- Lock keeps the remembered copy; Forget removes it; a new key without an enrollment clears it;
  invalid keys are rejected and nothing is stored.

`passkey.test.ts` stubs `navigator.credentials` and asserts what the sidebar asks the browser for
(PRF evaluation, the enrolled credential, a fresh challenge) and what it does with the answer
(enrollment, unlock, a cancelled prompt, an authenticator without PRF, no WebAuthn at all).

Both regression tests failed before their fixes: the store test returned `['next', 't']`, and the
vault test got `'locked'` where it expected `'not_set'`.
