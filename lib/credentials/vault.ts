// Model-provider credential vault (spec §13.1, §6.5): one key per provider (AI Gateway, OpenRouter, OpenCode Console,
// OpenCode Go), each with its own session copy, ciphertext, and unlock backoff. Service worker only.
//
// - Session copy: worker memory + chrome.storage.session (trusted contexts only). Gone after a
//   browser restart; survives a worker restart.
// - "Remember on this device": AES-GCM-256 under a PBKDF2-SHA-256 key derived from the user's
//   passphrase. chrome.storage.local holds only {v, ciphertext, salt, iv, iterations} plus an
//   unlock-failure counter — never the key or the passphrase (spec A48).
// - The key, the passphrase, and decryption details are never logged, diag'd, or put in an error
//   message (spec §13, A25). The sidebar only ever sees CredentialState.

import { LIMITS } from '../shared/limits';
import type { CredentialState, PasskeyInput, ProviderId } from '../shared/types';

export interface EncryptedSecret {
  v: 1;
  ciphertext: string;
  salt: string;
  iv: string;
  iterations: number;
} // base64 fields

/**
 * The optional passkey unlock for the same key (spec §13.1). No salt or iteration count: the WebAuthn PRF output is
 * already 32 bytes of uniform randomness, so it is the AES-GCM-256 key as it stands (no passphrase to stretch).
 */
export interface PasskeySecret {
  v: 1;
  credentialId: string;
  ciphertext: string;
  iv: string;
} // base64 fields

/** Storage names per provider; the Gateway's predate the other providers and keep their names. */
const names = (p: ProviderId) => ({
  session: `${p}Key`, // storage.session
  cipher: `${p}KeyEncrypted`, // storage.local
  passkey: `${p}KeyPasskey`, // storage.local: PasskeySecret
  failures: `${p}KeyUnlockFailures`, // storage.local: { count, lastAt }
});

const KEY_MAX = 4096;
const PASSPHRASE_MIN = 8;
const PASSPHRASE_MAX = 1024;
/** WebAuthn PRF output: exactly 32 bytes (SHA-256). */
const PRF_BYTES = 32;
const CREDENTIAL_ID_MAX = 2048;
/** Rejects stored blobs that would pin the CPU for minutes (storage.local is plain profile data). */
const ITERATIONS_MAX = 10_000_000;
const UNLOCK_FAILED = 'Could not unlock the saved key.';

const toB64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  // NFC: the same passphrase typed through a different input method must derive the same key.
  const secret = new TextEncoder().encode(passphrase.normalize('NFC'));
  const base = await crypto.subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false, // non-extractable
    ['encrypt', 'decrypt'],
  );
}

/** `iterations` is overridable for tests only; production callers use the default (≥ 600,000). */
export async function encryptSecret(
  secret: string,
  passphrase: string,
  iterations: number = LIMITS.pbkdf2Iterations,
): Promise<EncryptedSecret> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, iterations);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(secret));
  return { v: 1, ciphertext: toB64(ciphertext), salt: toB64(salt), iv: toB64(iv), iterations };
}

const GCM_TAG_BYTES = 16;

/**
 * The decoded blob, or null when no passphrase could ever open it: wrong shape, bad base64, or
 * lengths encryptSecret never writes (a 16-byte salt, a 12-byte IV, and the tag plus a non-empty
 * key). Telling "corrupt" from "wrong passphrase" lets the vault treat a broken blob as absent
 * instead of counting every unlock against it (§13.1 backoff).
 */
function parseSecret(x: unknown) {
  const b = x as Partial<Record<keyof EncryptedSecret, unknown>> | null | undefined;
  if (!b || b.v !== 1 || typeof b.ciphertext !== 'string' || typeof b.salt !== 'string' || typeof b.iv !== 'string') return null;
  const iterations = b.iterations;
  if (typeof iterations !== 'number' || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > ITERATIONS_MAX) return null;
  try {
    const salt = fromB64(b.salt);
    const iv = fromB64(b.iv);
    const ciphertext = fromB64(b.ciphertext);
    if (salt.length < 16 || iv.length !== 12 || ciphertext.length <= GCM_TAG_BYTES) return null;
    return { salt, iv, ciphertext, iterations };
  } catch {
    return null; // atob: not base64
  }
}

/** Throws one generic Error for a wrong passphrase, a tampered blob, or a malformed blob (spec §13.1). */
export async function decryptSecret(blob: EncryptedSecret, passphrase: string): Promise<string> {
  try {
    const b = parseSecret(blob);
    if (!b) throw new Error();
    const key = await deriveKey(passphrase, b.salt, b.iterations);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.iv }, key, b.ciphertext);
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    throw new Error(UNLOCK_FAILED);
  }
}

/** The 32-byte PRF output, base64, as an AES-GCM key. Any other shape is refused (spec §13.1). */
async function prfKey(b64: string): Promise<CryptoKey> {
  const bytes = fromB64(b64);
  if (bytes.length !== PRF_BYTES) throw new Error(UNLOCK_FAILED);
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** The stored passkey blob, or null when no authenticator could open it (same rule as parseSecret). */
export function parsePasskey(x: unknown): PasskeySecret | null {
  const b = x as Partial<Record<keyof PasskeySecret, unknown>> | null | undefined;
  if (!b || b.v !== 1) return null;
  if (typeof b.credentialId !== 'string' || !b.credentialId || b.credentialId.length > CREDENTIAL_ID_MAX) return null;
  if (typeof b.ciphertext !== 'string' || typeof b.iv !== 'string') return null;
  try {
    if (fromB64(b.iv).length !== 12 || fromB64(b.ciphertext).length <= GCM_TAG_BYTES) return null;
  } catch {
    return null; // atob: not base64
  }
  return { v: 1, credentialId: b.credentialId, ciphertext: b.ciphertext, iv: b.iv };
}

/** Encrypts the key under a passkey's PRF output: the same AES-GCM-256 as the passphrase blob, without the stretching. */
export async function encryptWithPasskey(secret: string, enrollment: PasskeyInput): Promise<PasskeySecret> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await prfKey(enrollment.prf);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(secret));
  return { v: 1, credentialId: enrollment.credentialId, ciphertext: toB64(ciphertext), iv: toB64(iv) };
}

/** Throws one generic Error when the PRF output does not belong to the enrolled passkey (spec §13.1). */
export async function decryptWithPasskey(blob: PasskeySecret, prf: string): Promise<string> {
  try {
    const b = parsePasskey(blob);
    if (!b) throw new Error();
    const key = await prfKey(prf);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(b.iv) }, key, fromB64(b.ciphertext));
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    throw new Error(UNLOCK_FAILED);
  }
}

/** Unlock backoff: the first 3 failures are free, then 1s, 2s, 4s … capped at 5 minutes. */
function backoffMs(failures: number): number {
  return failures <= 3 ? 0 : Math.min(1_000 * 2 ** (failures - 4), 5 * 60_000);
}

// undefined = not loaded in this worker yet; null = known absent. Writers set it before touching
// storage, so a read that raced a lock/set never resurrects a stale value.
const sessionKeys = new Map<ProviderId, string | null>();

/**
 * Hide the area from content scripts before writing a secret to it (spec §6.5). Already the default
 * for storage.session; storage.local defaults to exposed. Defense in depth: the extension ships no
 * content scripts.
 */
async function trustedOnly(area: 'local' | 'session'): Promise<void> {
  try {
    await browser.storage[area].setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // Unsupported here (e.g. test fakes); nothing else to fall back to.
  }
}

// Mutations run one at a time: parallel unlocks cannot slip past the backoff gate, and a Lock or
// Forget issued during an unlock applies after it instead of being undone by it.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn);
  queue = next.catch(() => {});
  return next;
}

/** The vault for one provider's key. */
export function keyVault(provider: ProviderId) {
  const n = names(provider);

  async function readFailures(): Promise<{ count: number; lastAt: number }> {
    const f = (await browser.storage.local.get(n.failures))[n.failures] as { count?: unknown; lastAt?: unknown } | undefined;
    return Number.isSafeInteger(f?.count) && Number.isFinite(f?.lastAt)
      ? { count: f!.count as number, lastAt: f!.lastAt as number }
      : { count: 0, lastAt: 0 };
  }

  async function readCipher(): Promise<EncryptedSecret | null> {
    const b = (await browser.storage.local.get(n.cipher))[n.cipher];
    return parseSecret(b) ? (b as EncryptedSecret) : null; // a corrupt blob can never unlock: treat it as absent
  }

  async function readPasskey(): Promise<PasskeySecret | null> {
    const b = (await browser.storage.local.get(n.passkey))[n.passkey];
    return parsePasskey(b);
  }

  async function readSessionKey(): Promise<string | null> {
    const known = sessionKeys.get(provider);
    if (known !== undefined) return known;
    const stored = (await browser.storage.session.get(n.session))[n.session];
    if (!sessionKeys.has(provider)) sessionKeys.set(provider, typeof stored === 'string' ? stored : null);
    return sessionKeys.get(provider)!;
  }

  async function writeSessionKey(key: string | null): Promise<void> {
    sessionKeys.set(provider, key);
    if (key === null) return browser.storage.session.remove(n.session);
    await trustedOnly('session');
    await browser.storage.session.set({ [n.session]: key });
  }

  return {
    async state(): Promise<CredentialState> {
      if (await readSessionKey()) return 'set';
      return (await readCipher()) || (await readPasskey()) ? 'locked' : 'not_set';
    },

    /** True when the passphrase blob exists: a passkey is only ever an extra unlock for a remembered key. */
    async remembered(): Promise<boolean> {
      return (await readCipher()) !== null;
    },

    /** The public credential ID an assertion needs, or null when no passkey is enrolled (spec §13.1). */
    async passkey(): Promise<string | null> {
      return (await readPasskey())?.credentialId ?? null;
    },

    /**
     * Trims and sanity-checks the key (printable ASCII, no whitespace, ≤ 4096 chars), then makes it the
     * session copy. With `remember`, also stores it encrypted (passphrase 8–1024 chars), and under the
     * passkey's PRF output when one is enrolled (spec §13.1). Without it, any remembered key and its
     * passkey are deleted: the new key is session-only, as the user chose.
     */
    setKey(key: string, remember?: { passphrase: string; passkey?: PasskeyInput }): Promise<void> {
      return serial(async () => {
        const k = typeof key === 'string' ? key.trim() : '';
        if (!/^[\x21-\x7e]+$/.test(k) || k.length > KEY_MAX) throw new Error('Enter a valid API key.');
        if (remember) {
          const p = remember.passphrase;
          if (typeof p !== 'string' || p.length < PASSPHRASE_MIN || p.length > PASSPHRASE_MAX) {
            throw new Error(`The passphrase must be ${PASSPHRASE_MIN}–${PASSPHRASE_MAX} characters.`);
          }
          const blob = await encryptSecret(k, p);
          await trustedOnly('local');
          await browser.storage.local.set({ [n.cipher]: blob });
          // A passkey blob encrypts the key that was current when it was made: a new key always replaces it.
          if (remember.passkey) await browser.storage.local.set({ [n.passkey]: await encryptWithPasskey(k, remember.passkey) });
          else await browser.storage.local.remove(n.passkey);
        } else {
          await browser.storage.local.remove([n.cipher, n.passkey]);
        }
        await browser.storage.local.remove(n.failures);
        await writeSessionKey(k);
      });
    },

    /**
     * Adds a passkey unlock to a key that is remembered and unlocked. The sidebar creates the credential and
     * returns its PRF output; the worker never touches WebAuthn (a service worker has no gesture to offer).
     */
    enrollPasskey(enrollment: PasskeyInput): Promise<void> {
      return serial(async () => {
        if (!(await readCipher())) throw new Error('Remember the key on this device first.');
        const key = await readSessionKey();
        if (!key) throw new Error('Unlock the key first.');
        await trustedOnly('local');
        await browser.storage.local.set({ [n.passkey]: await encryptWithPasskey(key, enrollment) });
      });
    },

    /**
     * Decrypts the remembered key into the session copy. A wrong passphrase gets a generic failure;
     * after repeated failures, attempts inside the backoff window are refused without decrypting.
     * The counter lives in storage.local so a worker restart does not reset it.
     */
    unlock(passphrase: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }> {
      return serial(async () => {
        const blob = await readCipher();
        if (!blob) return { ok: false, retryAfterMs: 0 };
        const f = await readFailures();
        const now = Date.now();
        if (f.lastAt > now) {
          // The clock went backwards: restart the window now instead of locking out until it catches up.
          f.lastAt = now;
          await browser.storage.local.set({ [n.failures]: f });
        }
        const remaining = f.lastAt + backoffMs(f.count) - now;
        if (remaining > 0) return { ok: false, retryAfterMs: remaining };

        let key: string;
        try {
          key = await decryptSecret(blob, passphrase);
        } catch {
          const count = f.count + 1;
          await browser.storage.local.set({ [n.failures]: { count, lastAt: Date.now() } });
          return { ok: false, retryAfterMs: backoffMs(count) };
        }
        await browser.storage.local.remove(n.failures);
        await writeSessionKey(key);
        return { ok: true };
      });
    },

    /**
     * Decrypts the remembered key with a passkey's PRF output into the session copy. The backoff counter is the
     * same one a wrong passphrase increments: both are guesses at the same key (spec §13.1).
     */
    unlockWithPasskey(prf: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }> {
      return serial(async () => {
        const blob = await readPasskey();
        if (!blob) return { ok: false, retryAfterMs: 0 };
        const f = await readFailures();
        const now = Date.now();
        if (f.lastAt > now) {
          f.lastAt = now;
          await browser.storage.local.set({ [n.failures]: f });
        }
        const remaining = f.lastAt + backoffMs(f.count) - now;
        if (remaining > 0) return { ok: false, retryAfterMs: remaining };

        let key: string;
        try {
          key = await decryptWithPasskey(blob, prf);
        } catch {
          const count = f.count + 1;
          await browser.storage.local.set({ [n.failures]: { count, lastAt: Date.now() } });
          return { ok: false, retryAfterMs: backoffMs(count) };
        }
        await browser.storage.local.remove(n.failures);
        await writeSessionKey(key);
        return { ok: true };
      });
    },

    /** Clears the session copy only; a remembered key becomes 'locked'. */
    lock(): Promise<void> {
      return serial(() => writeSessionKey(null));
    },

    /** Removes the passkey unlock, keeping the passphrase one: the recovery path when the authenticator is gone. */
    forgetPasskey(): Promise<void> {
      return serial(() => browser.storage.local.remove(n.passkey));
    },

    /** Clears the session copy, both ciphertexts, and the failure counter. */
    forget(): Promise<void> {
      return serial(async () => {
        await writeSessionKey(null);
        await browser.storage.local.remove([n.cipher, n.passkey, n.failures]);
      });
    },

    /** The session copy, for this provider's transport only. Never send it to the sidebar. */
    getKey(): Promise<string | null> {
      return readSessionKey();
    },
  };
}

/** The AI Gateway key's vault. */
export const vault = keyVault('gateway');
