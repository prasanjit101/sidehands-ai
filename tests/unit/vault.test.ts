import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

type VaultModule = typeof import('../../lib/credentials/vault');

const KEY = 'vck_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const OR_KEY = 'sk-or-v1-0123456789abcdef';
// A WebAuthn PRF output is 32 uniform bytes; the vault imports them as the AES-GCM-256 key directly.
const prf = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
const ENROLL = { credentialId: btoa('device-1'), prf: prf(1) };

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
  mod = await restartWorker();
});

describe('the key itself', () => {
  test('a key is session-only unless a passkey enrollment comes with it', async () => {
    await mod.vault.setKey(KEY);
    expect(await mod.vault.state()).toBe('set');
    expect(await mod.vault.remembered()).toBe(false);
    expect(await fakeBrowser.storage.local.get(null)).toEqual({});

    // Nothing to unlock after a restart, so the user pastes the key again.
    mod = await restartBrowser();
    expect(await mod.vault.state()).toBe('not_set');

    await mod.vault.setKey(KEY, ENROLL);
    expect(await mod.vault.remembered()).toBe(true);
    expect(await mod.vault.passkey()).toBe(ENROLL.credentialId);
  });

  test('rejects a key that is not printable ASCII, or is too long', async () => {
    for (const bad of ['has space', 'tab\there', 'émoji-😀', 'x'.repeat(4097), '']) {
      await expect(mod.vault.setKey(bad, ENROLL)).rejects.toThrow(/valid API key/);
    }
    expect(await mod.vault.state()).toBe('not_set');
    await expect(mod.vault.setKey(` ${KEY} `)).resolves.toBeUndefined(); // trimmed, not rejected
    expect(await mod.vault.getKey()).toBe(KEY);
  });

  test('a malformed passkey enrollment fails at save time, before anything is stored', async () => {
    for (const bad of [
      { credentialId: ENROLL.credentialId, prf: btoa('short') },
      { credentialId: '!!not-base64!!', prf: ENROLL.prf },
    ]) {
      await expect(mod.vault.setKey(KEY, bad)).rejects.toThrow(/passkey could not be used/);
    }
    expect(await mod.vault.state()).toBe('not_set');
    expect(await mod.vault.getKey()).toBeNull();
  });

  test('each provider has its own key and passkey; only the remembered one survives a restart', async () => {
    await mod.vault.setKey(KEY);
    await mod.keyVault('openrouter').setKey(OR_KEY, ENROLL);
    await mod.keyVault('opencode-go').setKey('oc_sk_0123456789abcdef');
    expect(await mod.vault.getKey()).toBe(KEY);
    expect(await mod.keyVault('openrouter').getKey()).toBe(OR_KEY);
    // Existing installs keep their Gateway key: same storage names as before providers existed.
    expect(await fakeBrowser.storage.session.get('gatewayKey')).toEqual({ gatewayKey: KEY });

    mod = await restartBrowser();
    expect([await mod.vault.state(), await mod.keyVault('openrouter').state(), await mod.keyVault('opencode-go').state()]).toEqual([
      'not_set',
      'locked',
      'not_set',
    ]);
    expect(await mod.keyVault('openrouter').unlockWithPasskey(ENROLL.prf)).toBe(true);
    expect(await mod.keyVault('openrouter').getKey()).toBe(OR_KEY);
    expect(await mod.vault.getKey()).toBeNull();

    // Forgetting one provider's key leaves the others alone.
    await mod.keyVault('openrouter').forget();
    expect(await mod.keyVault('openrouter').state()).toBe('not_set');
    expect(await mod.vault.getKey()).toBeNull();
    expect(await mod.keyVault('openrouter').passkey()).toBeNull();
  });
});

describe('passkey remember (spec §13.1)', () => {
  test('a remembered key stays locked across a browser restart until its own passkey unlocks it', async () => {
    await mod.vault.setKey(KEY, ENROLL);
    mod = await restartBrowser();
    expect(await mod.vault.state()).toBe('locked');
    expect(await mod.vault.getKey()).toBeNull();

    expect(await mod.vault.unlockWithPasskey(prf(2))).toBe(false);
    expect(await mod.vault.getKey()).toBeNull();
    expect(await mod.vault.unlockWithPasskey(ENROLL.prf)).toBe(true);
    expect(await mod.vault.getKey()).toBe(KEY);
  });

  test('storage holds neither the key nor the PRF output', async () => {
    await mod.vault.setKey(KEY, ENROLL);
    const local = await everythingIn('local');
    expect(local).toContain('gatewayKeyPasskey');
    for (const secret of [KEY, ENROLL.prf]) expect(local).not.toContain(secret);
    expect(Object.keys(await fakeBrowser.storage.local.get('gatewayKeyPasskey'))).toEqual(['gatewayKeyPasskey']);
    expect((await fakeBrowser.storage.local.get('gatewayKeyPasskey')).gatewayKeyPasskey).toEqual({
      v: 1,
      credentialId: ENROLL.credentialId,
      ciphertext: expect.any(String),
      iv: expect.any(String),
    });
  });

  test('a malformed passkey blob reads as absent, and so does a malformed PRF output', async () => {
    await mod.vault.setKey(KEY, ENROLL);
    expect(await mod.vault.unlockWithPasskey('short')).toBe(false); // not 32 bytes
    await fakeBrowser.storage.local.set({ gatewayKeyPasskey: { v: 1, credentialId: 'x', ciphertext: 'AAAA', iv: 'AAAA' } });
    mod = await restartBrowser();
    expect(await mod.vault.passkey()).toBeNull();
    expect(await mod.vault.state()).toBe('not_set');
    expect(await mod.vault.unlockWithPasskey(ENROLL.prf)).toBe(false);
  });

  test('lock keeps the remembered copy; forget removes it; a new key without an enrollment clears it', async () => {
    await mod.vault.setKey(KEY, ENROLL);
    await mod.vault.lock();
    expect(await mod.vault.state()).toBe('locked');

    await mod.vault.setKey(KEY); // session only, as the user chose
    expect(await mod.vault.state()).toBe('set');
    expect(await mod.vault.remembered()).toBe(false);
    expect(await everythingIn('local')).not.toContain('gatewayKeyPasskey');

    await mod.vault.setKey(KEY, ENROLL);
    await mod.vault.forget();
    expect(await mod.vault.state()).toBe('not_set');
    expect(await fakeBrowser.storage.local.get(null)).toEqual({});
    expect(await fakeBrowser.storage.session.get(null)).toEqual({});
  });
});
