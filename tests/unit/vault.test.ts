import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

type VaultModule = typeof import('../../lib/credentials/vault');

// PBKDF2 at the production count costs ~120 ms per derivation; tests run cheap unless they opt in.
const pbkdf2 = vi.hoisted(() => ({ iterations: 1_000, production: 0 }));
vi.mock('../../lib/shared/limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/limits')>();
  pbkdf2.production = actual.LIMITS.pbkdf2Iterations;
  return { ...actual, LIMITS: { ...actual.LIMITS, get pbkdf2Iterations() { return pbkdf2.iterations; } } };
});

const KEY = 'vck_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const PASS = 'correct horse battery';

/** Fresh module instance = a restarted service worker (memory gone, storage kept). */
async function restartWorker(): Promise<VaultModule> {
  vi.resetModules();
  return import('../../lib/credentials/vault');
}

/** Browser restart: storage.session is wiped and the worker starts fresh. */
async function restartBrowser(): Promise<VaultModule> {
  await fakeBrowser.storage.session.clear();
  return restartWorker();
}

const everythingIn = async (area: 'local' | 'session') => JSON.stringify(await fakeBrowser.storage[area].get(null));

let mod: VaultModule;
beforeEach(async () => {
  fakeBrowser.reset();
  pbkdf2.iterations = 1_000;
  mod = await restartWorker();
});
afterEach(() => vi.restoreAllMocks());

describe('encryptSecret / decryptSecret', () => {
  test('round-trips with a fresh salt and IV every time', async () => {
    const a = await mod.encryptSecret(KEY, PASS, 1_000);
    const b = await mod.encryptSecret(KEY, PASS, 1_000);
    expect(await mod.decryptSecret(a, PASS)).toBe(KEY);
    // Same passphrase, different Unicode normalization (as another input method may produce it).
    const accented = await mod.encryptSecret(KEY, 'caf\u00e9 latte', 1_000);
    expect(await mod.decryptSecret(accented, 'cafe\u0301 latte')).toBe(KEY);
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(atob(a.salt)).toHaveLength(16);
    expect(atob(a.iv)).toHaveLength(12);
  });

  test('wrong passphrase, tampering, and malformed blobs all fail with the same generic error', async () => {
    const blob = await mod.encryptSecret(KEY, PASS, 1_000);
    const flipped = atob(blob.ciphertext);
    const tampered = { ...blob, ciphertext: btoa(String.fromCharCode(flipped.charCodeAt(0) ^ 1) + flipped.slice(1)) };
    const attempts = [
      () => mod.decryptSecret(blob, 'wrong passphrase'),
      () => mod.decryptSecret(tampered, PASS),
      () => mod.decryptSecret({ ...blob, iv: '***' }, PASS),
      () => mod.decryptSecret({ ...blob, iterations: 0 }, PASS),
      () => mod.decryptSecret({ ...blob, iterations: 1e12 }, PASS), // would pin the CPU
      () => mod.decryptSecret(null as never, PASS),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow(/^Could not unlock the saved key\.$/);
  });
});

test('remembered key: storage.local holds only ciphertext, salt, IV, iteration count (A48, A19)', async () => {
  pbkdf2.iterations = pbkdf2.production;
  await mod.vault.setKey(`  ${KEY}\n`, { passphrase: PASS });
  expect(await mod.vault.getKey()).toBe(KEY); // trimmed
  expect(await mod.vault.state()).toBe('set');
  expect(await mod.vault.remembered()).toBe(true);

  const local = await fakeBrowser.storage.local.get(null);
  const blobs = Object.values(local);
  expect(blobs).toHaveLength(1);
  expect(Object.keys(blobs[0] as object).sort()).toEqual(['ciphertext', 'iterations', 'iv', 'salt', 'v']);
  expect((blobs[0] as { iterations: number }).iterations).toBeGreaterThanOrEqual(600_000);
  const serialized = await everythingIn('local');
  expect(serialized).not.toContain(KEY);
  expect(serialized).not.toContain(KEY.slice(4, 20));
  expect(serialized).not.toContain(PASS);

  // After a browser restart the key stays locked until the passphrase is entered.
  const after = await restartBrowser();
  expect(await after.vault.state()).toBe('locked');
  expect(await after.vault.getKey()).toBeNull();
  expect(await after.vault.unlock('not the passphrase')).toEqual({ ok: false, retryAfterMs: 0 });
  expect(await after.vault.getKey()).toBeNull();
  expect(await everythingIn('local')).not.toContain(KEY);
  expect(await after.vault.unlock(PASS)).toEqual({ ok: true });
  expect(await after.vault.getKey()).toBe(KEY);
  expect(await after.vault.state()).toBe('set');
});

test('session-only key survives a worker restart but not a browser restart, and never touches storage.local', async () => {
  await mod.vault.setKey(KEY);
  expect(await everythingIn('local')).not.toContain(KEY);
  expect(await (await restartWorker()).vault.getKey()).toBe(KEY);
  const after = await restartBrowser();
  expect(await after.vault.state()).toBe('not_set');
  expect(await after.vault.getKey()).toBeNull();
});

describe('unlock backoff', () => {
  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  test('free retries, then growing delays enforced without decrypting, surviving worker restarts', async () => {
    await mod.vault.setKey(KEY, { passphrase: PASS });
    let v = (await restartBrowser()).vault;

    for (let i = 0; i < 3; i++) expect(await v.unlock(`wrong ${i}`)).toEqual({ ok: false, retryAfterMs: 0 });
    expect(await v.unlock('wrong 3')).toEqual({ ok: false, retryAfterMs: 1_000 });

    // Inside the window even the right passphrase is refused, and no key derivation is attempted.
    const derive = vi.spyOn(crypto.subtle, 'deriveKey');
    now += 400;
    expect(await v.unlock(PASS)).toEqual({ ok: false, retryAfterMs: 600 });
    v = (await restartWorker()).vault; // a worker restart does not reset the counter
    expect(await v.unlock(PASS)).toEqual({ ok: false, retryAfterMs: 600 });
    expect(derive).not.toHaveBeenCalled();

    // Parallel attempts cannot all slip through the gate: only the first one decrypts.
    now += 600;
    const parallel = await Promise.all([v.unlock('wrong 4'), v.unlock('wrong 5'), v.unlock(PASS)]);
    expect(parallel).toEqual([
      { ok: false, retryAfterMs: 2_000 },
      { ok: false, retryAfterMs: 2_000 },
      { ok: false, retryAfterMs: 2_000 },
    ]);
    expect(derive).toHaveBeenCalledTimes(1);
    expect(await v.state()).toBe('locked');

    now += 2_000;
    expect(await v.unlock(PASS)).toEqual({ ok: true });
    expect(await v.state()).toBe('set');

    // Success resets the counter: the next failure is free again.
    await v.lock();
    expect(await v.unlock('wrong again')).toEqual({ ok: false, retryAfterMs: 0 });
  });

  test('a clock set backwards cannot extend the lockout beyond one window', async () => {
    await mod.vault.setKey(KEY, { passphrase: PASS });
    const v = (await restartBrowser()).vault;
    for (let i = 0; i < 4; i++) await v.unlock('wrong');
    now -= 86_400_000;
    expect(await v.unlock(PASS)).toEqual({ ok: false, retryAfterMs: 1_000 });
    now += 1_000;
    expect(await v.unlock(PASS)).toEqual({ ok: true });
  });
});

test('lock and forget transitions', async () => {
  const { vault } = mod;
  expect(await vault.state()).toBe('not_set');
  await vault.setKey(KEY, { passphrase: PASS });
  await vault.lock();
  expect(await vault.state()).toBe('locked');
  expect(await vault.getKey()).toBeNull();
  expect(await everythingIn('session')).not.toContain(KEY);
  expect(await vault.unlock(PASS)).toEqual({ ok: true });

  await vault.unlock('wrong'); // leaves a failure counter behind
  await vault.forget();
  expect(await vault.state()).toBe('not_set');
  expect(await vault.remembered()).toBe(false);
  expect(await vault.getKey()).toBeNull();
  expect(await fakeBrowser.storage.local.get(null)).toEqual({});
  expect(await vault.unlock(PASS)).toEqual({ ok: false, retryAfterMs: 0 }); // nothing to unlock

  // Lock with a session-only key leaves nothing to unlock.
  await vault.setKey(KEY);
  await vault.lock();
  expect(await vault.state()).toBe('not_set');
});

test('a new session-only key replaces a remembered one', async () => {
  await mod.vault.setKey(KEY, { passphrase: PASS });
  await mod.vault.setKey('vck_other_key');
  expect(await mod.vault.remembered()).toBe(false);
  const after = await restartBrowser();
  expect(await after.vault.state()).toBe('not_set');
});

test('a remembered blob no passphrase could open reads as absent and never escalates the backoff', async () => {
  const good = await mod.encryptSecret(KEY, PASS, 1_000);
  const b64 = (n: number) => btoa('\0'.repeat(n));
  const corrupt = [
    { ...good, ciphertext: '!!!' }, // not base64 (e.g. a partially written profile)
    { ...good, ciphertext: b64(16) }, // the GCM tag alone: no room for a key
    { ...good, iv: b64(8) },
    { ...good, salt: b64(4) },
    { ...good, salt: 42 },
  ];
  for (const blob of corrupt) {
    await fakeBrowser.storage.local.set({ gatewayKeyEncrypted: blob });
    const { vault } = await restartWorker();
    expect(await vault.state()).toBe('not_set');
    expect(await vault.remembered()).toBe(false);
    for (let i = 0; i < 5; i++) expect(await vault.unlock(PASS)).toEqual({ ok: false, retryAfterMs: 0 });
    expect(await fakeBrowser.storage.local.get('gatewayKeyUnlockFailures')).toEqual({});
    await expect(mod.decryptSecret(blob as never, PASS)).rejects.toThrow(/^Could not unlock the saved key\.$/);
  }
  // The real blob is still recognized.
  await fakeBrowser.storage.local.set({ gatewayKeyEncrypted: good });
  expect(await (await restartWorker()).vault.state()).toBe('locked');
});

test('invalid keys and weak passphrases are rejected without storing anything', async () => {
  const { vault } = mod;
  for (const bad of ['', '   ', 'vck abc', 'vck_\u0000abc', 'vck_ключ', 'x'.repeat(4097), 42 as never]) {
    await expect(vault.setKey(bad)).rejects.toThrow('Enter a valid API key.');
  }
  await expect(vault.setKey(KEY, { passphrase: 'short' })).rejects.toThrow(/passphrase/);
  expect(await vault.state()).toBe('not_set');
  expect(await fakeBrowser.storage.local.get(null)).toEqual({});
  expect(await fakeBrowser.storage.session.get(null)).toEqual({});
});

test('each provider has its own key, ciphertext, and lock state; the Gateway keeps its original storage names', async () => {
  const OR_KEY = 'sk-or-v1-0123456789abcdef';
  const CONSOLE_KEY = 'oc_sk_0123456789abcdef';
  await mod.vault.setKey(KEY);
  await mod.keyVault('openrouter').setKey(OR_KEY, { passphrase: PASS });
  await mod.keyVault('opencode-go').setKey(CONSOLE_KEY);
  expect(await mod.keyVault('gateway').getKey()).toBe(KEY);
  expect(await mod.keyVault('openrouter').getKey()).toBe(OR_KEY);
  expect(await mod.keyVault('opencode-go').getKey()).toBe(CONSOLE_KEY);
  // Existing installs keep their Gateway key: same storage names as before providers existed.
  expect(await fakeBrowser.storage.session.get('gatewayKey')).toEqual({ gatewayKey: KEY });

  // A browser restart: session copies gone; only OpenRouter's was remembered, and it unlocks on its own.
  mod = await restartBrowser();
  expect([await mod.vault.state(), await mod.keyVault('openrouter').state(), await mod.keyVault('opencode-go').state()]).toEqual(['not_set', 'locked', 'not_set']);
  expect(await mod.keyVault('openrouter').unlock(PASS)).toEqual({ ok: true });
  expect(await mod.keyVault('openrouter').getKey()).toBe(OR_KEY);
  expect(await mod.vault.getKey()).toBeNull();

  // Forgetting one provider's key leaves the others.
  await mod.keyVault('opencode-go').setKey(CONSOLE_KEY);
  await mod.keyVault('openrouter').forget();
  expect(await mod.keyVault('openrouter').state()).toBe('not_set');
  expect(await mod.keyVault('opencode-go').getKey()).toBe(CONSOLE_KEY);
  expect(await everythingIn('local')).not.toContain('openrouterKeyEncrypted');
});

test('a wrong passphrase for one provider does not count against another', async () => {
  await mod.keyVault('openrouter').setKey('sk-or-v1-abc', { passphrase: PASS });
  await mod.keyVault('opencode-go').setKey('oc_sk_abc', { passphrase: PASS });
  mod = await restartBrowser();
  for (let i = 0; i < 5; i++) await mod.keyVault('openrouter').unlock('wrong passphrase');
  expect(await mod.keyVault('opencode-go').unlock(PASS)).toEqual({ ok: true });
});

describe('passkey unlock (spec §13.1)', () => {
  // A WebAuthn PRF output is 32 uniform bytes; the vault uses them as the AES-GCM-256 key directly.
  const prf = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
  const SELF = { credentialId: btoa('self'), prf: prf(1) };

  test('unlocks a remembered key with its own passkey, and a different credential never does', async () => {
    await mod.vault.setKey(KEY, { passphrase: PASS, passkey: SELF });
    mod = await restartBrowser();
    expect(await mod.vault.state()).toBe('locked');
    expect(await mod.vault.passkey()).toBe(SELF.credentialId);
    // Neither blob carries the key, the passphrase, or the PRF output (spec A48).
    const local = await everythingIn('local');
    expect(local).toContain('gatewayKeyPasskey');
    for (const secret of [KEY, PASS, SELF.prf]) expect(local).not.toContain(secret);

    expect(await mod.vault.unlockWithPasskey(prf(2))).toMatchObject({ ok: false });
    expect(await mod.vault.unlockWithPasskey(SELF.prf)).toEqual({ ok: true });
    expect(await mod.vault.getKey()).toBe(KEY);
  });

  test('a passkey is only ever added to a remembered, unlocked key', async () => {
    await mod.vault.setKey(KEY); // session only: nothing to protect with a passkey
    await expect(mod.vault.enrollPasskey(SELF)).rejects.toThrow(/Remember/);
    await mod.vault.setKey(KEY, { passphrase: PASS });
    await mod.vault.lock();
    await expect(mod.vault.enrollPasskey(SELF)).rejects.toThrow(/Unlock/);
    // The sidebar shows this button only for an unlocked key; the worker refuses anything else.
    expect(await mod.vault.passkey()).toBeNull();
  });

  test('the passphrase stays the way back in when the passkey is removed or lost', async () => {
    await mod.vault.setKey(KEY, { passphrase: PASS, passkey: SELF });
    await mod.vault.forgetPasskey();
    mod = await restartBrowser();
    expect(await mod.vault.passkey()).toBeNull();
    expect(await mod.vault.unlock(SELF.prf)).toMatchObject({ ok: false }); // a PRF is not a passphrase
    expect(await mod.vault.unlock(PASS)).toEqual({ ok: true });

    // A new key replaces the old passkey blob: it encrypted the key that just went away.
    await mod.vault.unlockWithPasskey(SELF.prf);
    expect(await mod.vault.getKey()).toBe(KEY);
    await mod.vault.setKey(KEY, { passphrase: PASS });
    expect(await mod.vault.passkey()).toBeNull();
    await mod.vault.forget();
    expect(await everythingIn('local')).not.toContain('gatewayKeyPasskey');
  });

  test('failed passkeys feed the same backoff counter as failed passphrases', async () => {
    await mod.vault.setKey(KEY, { passphrase: PASS, passkey: SELF });
    mod = await restartBrowser();
    for (let i = 0; i < 3; i++) expect(await mod.vault.unlockWithPasskey(prf(9))).toEqual({ ok: false, retryAfterMs: 0 });
    // The fourth failure starts the window: the next attempt is refused without trying the authenticator.
    expect(await mod.vault.unlockWithPasskey(prf(9))).toMatchObject({ ok: false, retryAfterMs: 1_000 });
    expect(await mod.vault.unlockWithPasskey(SELF.prf)).toMatchObject({ ok: false });
    expect(await mod.vault.getKey()).toBeNull();
  });

  test('a wrong-shaped passkey blob or PRF output is treated as absent', async () => {
    await mod.vault.setKey(KEY, { passphrase: PASS, passkey: SELF });
    await fakeBrowser.storage.local.set({ gatewayKeyPasskey: { v: 1, credentialId: 'x', ciphertext: 'AAAA', iv: 'AAAA' } });
    mod = await restartBrowser();
    expect(await mod.vault.passkey()).toBeNull();
    expect(await mod.vault.state()).toBe('locked'); // the passphrase blob is still there
    expect(await mod.vault.unlock(PASS)).toEqual({ ok: true });
  });
});
