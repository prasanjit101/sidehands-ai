// Model-provider credential vault (spec §13.1, §6.5): one key per provider (AI Gateway, OpenRouter, OpenCode Go), each
// with its own session copy and removable passkey blob. Service worker only.
//
// - Session copy: worker memory + chrome.storage.session (trusted contexts only). Gone after a
//   browser restart; survives a worker restart.
// - "Remember on this device": AES-GCM-256 under the authenticator's WebAuthn PRF output, which is 32 bytes of
//   uniform randomness and needs no stretching. chrome.storage.local holds only {v, credentialId, ciphertext, iv}
//   — never the key, and never the PRF output (spec A48).
// - WebAuthn runs in the sidebar: a service worker has neither a document nor a user gesture to offer. The worker
//   only ever receives the PRF output for the one call that needs it.
// - The key and the PRF output are never logged, diag'd, or put in an error message (spec §13, A25).

import type { CredentialState, PasskeyInput, ProviderCredential, ProviderId } from '../shared/types';

export interface PasskeySecret {
  v: 1;
  credentialId: string;
  ciphertext: string;
  iv: string;
} // base64 fields

/** Storage names per provider; the Gateway's predate the other providers and keep their names. */
const names = (p: ProviderId) => ({
  session: `${p}Key`, // storage.session
  passkey: `${p}KeyPasskey`, // storage.local: PasskeySecret
});

const KEY_MAX = 4096;
/** WebAuthn PRF output: exactly 32 bytes (SHA-256). */
const PRF_BYTES = 32;
const CREDENTIAL_ID_MAX = 2048;
const GCM_TAG_BYTES = 16;
const UNLOCK_FAILED = 'Could not unlock the saved key.';

function toB64(bytes: ArrayBuffer | Uint8Array): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
}
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The 32-byte PRF output, base64, as an AES-GCM key. Any other shape is refused (spec §13.1). */
async function prfKey(b64: string): Promise<CryptoKey> {
  const bytes = fromB64(b64);
  if (bytes.length !== PRF_BYTES) throw new Error(UNLOCK_FAILED);
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * The decoded blob, or null when no authenticator could ever open it: wrong shape, bad base64, or lengths
 * `encryptWithPasskey` never writes. A broken blob reads as absent instead of failing every unlock.
 */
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

/** Encrypts the key under a passkey's PRF output. A fresh IV every time: the key may be reused across providers. */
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

// Mutations run one at a time: a Lock or Forget issued during an unlock applies after it instead of being undone by it.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn);
  queue = next.catch(() => {});
  return next;
}

/** The vault for one provider's key. */
export function keyVault(provider: ProviderId) {
  const n = names(provider);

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
      return (await readPasskey()) ? 'locked' : 'not_set';
    },

    /** State, remembered flag, and passkey handle from one passkey read (the sidebar snapshot calls this). */
    async info(): Promise<ProviderCredential> {
      const [key, blob] = await Promise.all([readSessionKey(), readPasskey()]);
      return { state: key ? 'set' : blob ? 'locked' : 'not_set', remembered: blob !== null, passkey: blob?.credentialId ?? null };
    },

    /** True when the key is kept for a browser restart: that is exactly what a passkey blob means. */
    async remembered(): Promise<boolean> {
      return (await readPasskey()) !== null;
    },

    /** The public credential ID an unlock assertion needs, or null when nothing is remembered (§13.1). */
    async passkey(): Promise<string | null> {
      return (await readPasskey())?.credentialId ?? null;
    },

    /**
     * Trims and sanity-checks the key (printable ASCII, no whitespace, ≤ 4096 chars), then makes it the session copy.
     * With an enrollment, the key is also stored under that passkey's PRF output; without one it is session-only and
     * any remembered copy is deleted, as the user chose.
     */
    setKey(key: string, passkey?: PasskeyInput): Promise<void> {
      return serial(async () => {
        const k = typeof key === 'string' ? key.trim() : '';
        if (!/^[\x21-\x7e]+$/.test(k) || k.length > KEY_MAX) throw new Error('Enter a valid API key.');
        if (passkey) {
          // Validate the enrollment first, so a bad PRF never reads as an unlock failure (or a raw atob error) at save time.
          let prfBytes = 0;
          let idBytes = 0;
          try {
            prfBytes = fromB64(passkey.prf).length;
            idBytes = fromB64(passkey.credentialId).length;
          } catch {
            prfBytes = -1;
          }
          if (prfBytes !== PRF_BYTES || idBytes === 0 || passkey.credentialId.length > CREDENTIAL_ID_MAX) {
            throw new Error('That passkey could not be used to save the key. Re-enter the key without “Remember”.');
          }
          await trustedOnly('local');
          await browser.storage.local.set({ [n.passkey]: await encryptWithPasskey(k, passkey) });
        } else {
          await browser.storage.local.remove(n.passkey);
        }
        await writeSessionKey(k);
      });
    },

    /**
     * Decrypts the remembered key with a passkey's PRF output into the session copy. False means the authenticator
     * gave a different output, or nothing is remembered: the key is then not unlocked. There is no low-entropy
     * secret to guess, so no backoff is needed.
     */
    unlockWithPasskey(prf: string): Promise<boolean> {
      return serial(async () => {
        const blob = await readPasskey();
        if (!blob) return false;
        try {
          await writeSessionKey(await decryptWithPasskey(blob, prf));
          return true;
        } catch {
          return false;
        }
      });
    },

    /** Clears the session copy only; a remembered key becomes 'locked'. */
    lock(): Promise<void> {
      return serial(() => writeSessionKey(null));
    },

    /** Clears the session copy and the remembered copy: the key is gone from this device. */
    forget(): Promise<void> {
      return serial(async () => {
        await writeSessionKey(null);
        await browser.storage.local.remove(n.passkey);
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
