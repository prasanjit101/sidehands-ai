// Model-provider key setup, passkey unlock, Lock and Forget, one key per provider (spec §13, §13.1). The sidebar never
// shows or keeps a key: it sends it once and clears the field; afterwards it sees only not_set / locked / set.

import { useRef, useState, type FormEvent } from 'react';
import { PROVIDERS } from '../../lib/agent/models';
import type { PasskeyInput, ProviderCredential, ProviderId } from '../../lib/shared/types';
import { useCommand, type Send } from './client';
import { ConfirmButton, ErrorText } from './Panels';

// Passkey unlock (spec §13.1). WebAuthn needs a document and a user gesture, so it runs here rather than in the
// worker; the worker only ever sees the 32-byte PRF output, which it uses as the AES-GCM key as it stands.
const PRF_SALT = new TextEncoder().encode('sidehands-ai/prf-v1');
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** False where there is no WebAuthn, or no authenticator that can hold a passkey. */
export const passkeySupported = () =>
  typeof window !== 'undefined' && 'PublicKeyCredential' in window && typeof navigator?.credentials?.create === 'function';

interface PrfOutput {
  prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
}
const firstPrf = (c: PublicKeyCredential | null) => (c?.getClientExtensionResults() as PrfOutput | undefined)?.prf?.results?.first ?? null;

/** The PRF output for one credential assertion: some authenticators only return it on get(), not on create(). */
async function assertionPrf(credentialId: BufferSource): Promise<ArrayBuffer | null> {
  const a = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: credentialId }],
      userVerification: 'preferred',
      timeout: 60_000,
      extensions: { prf: { eval: { first: PRF_SALT } } },
    },
  })) as PublicKeyCredential | null;
  return firstPrf(a);
}

/** null when the user cancelled or no PRF output can be obtained: the key is then not remembered at all. */
export async function createPasskey(label: string): Promise<PasskeyInput | null> {
  if (!passkeySupported()) return null;
  try {
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'Sidehands AI' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
        // Both default algorithms, or some authenticators refuse to register (Chromium's pub_key_cred_params).
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 }, // ES256
          { type: 'public-key', alg: -257 }, // RS256
        ],
        authenticatorSelection: { userVerification: 'preferred', residentKey: 'preferred' },
        timeout: 60_000,
        extensions: { prf: { eval: { first: PRF_SALT } } },
      },
    })) as PublicKeyCredential | null;
    if (!cred) return null;
    // The credential exists already, so an authenticator that only evaluates PRF on assertion still gets one chance.
    const prf = firstPrf(cred) ?? (await assertionPrf(cred.rawId).catch(() => null));
    return prf ? { credentialId: b64(cred.rawId), prf: b64(prf) } : null;
  } catch {
    return null; // NotAllowedError (cancelled), InvalidStateError, no authenticator
  }
}

/** The PRF output for an enrolled credential, or null when the user cancelled or the authenticator refused. */
export async function passkeyPrf(credentialId: string): Promise<string | null> {
  try {
    const prf = await assertionPrf(unb64(credentialId));
    return prf ? b64(prf) : null;
  } catch {
    return null;
  }
}

export function PrivacyNote() {
  return (
    <p className="muted">
      What the agent sees on this tab and the task details you give are sent to the model provider you choose (Vercel AI
      Gateway, OpenRouter, or OpenCode Go) and, through it, to the model's maker.
    </p>
  );
}

/** OpenCode Go's plans are for interactive coding-agent traffic, which its docs say is monitored for abuse. */
function OpenCodeGoNote() {
  return (
    <p className="muted">
      Go is meant for coding agents and its traffic is monitored for abuse. Keep tasks interactive, and use a Go key only
      with the Go endpoint; requests count against your plan, not your credits.
    </p>
  );
}

function LimitsNote() {
  return (
    <p className="muted">
      Your device's passkey unlocks the key; this extension never sees it until you unlock. That protects a copied
      browser profile or disk, not malware running as you while the key is unlocked. Use a dedicated key you can revoke,
      with a spending limit if your account supports one.
    </p>
  );
}

export function KeySetup({ provider, send }: { provider: ProviderId; send: Send }) {
  const p = PROVIDERS[provider];
  const [key, setKey] = useState('');
  const [remember, setRemember] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const saving = useRef(false);
  const { run, busy, error, setError } = useCommand(send);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const k = key.trim();
    if (busy || saving.current || !k) return;
    // Refuse a key the worker would refuse before enrolling a passkey for it (and a second submit while the OS sheet
    // is open would otherwise register a second credential for the same label).
    if (!/^[\x21-\x7e]+$/.test(k) || k.length > 4096) {
      setError('Enter a valid API key.');
      return;
    }
    saving.current = true;
    try {
      // Made now, because creating the credential needs the click that submits this form.
      const passkey = remember ? await createPasskey(`${p.label} key`) : undefined;
      if (remember && !passkey) {
        // Say so rather than quietly saving a key the user expected to survive a restart.
        setPasskeyError('This passkey couldn’t unlock a key on this device, so the key wasn’t saved. Untick “Remember” to keep it only for this session.');
        return;
      }
      setPasskeyError(null);
      // The key never stays in the sidebar after submit (spec §13.1).
      setKey('');
      await run({ type: 'credential_set' as const, provider, key: k, ...(passkey && { passkey }) });
    } finally {
      saving.current = false;
    }
  };

  return (
    <form className="card" onSubmit={submit} aria-labelledby="key-h">
      <h2 id="key-h">Connect to {p.label}</h2>
      <label htmlFor="gw-key">{p.keyLabel}</label>
      <input
        id="gw-key"
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={key}
        onChange={(e) => setKey(e.target.value)}
      />
      <p className="muted">{p.keyHint} Without “Remember”, the key is kept only until you close the browser.</p>
      {provider === 'opencode-go' && <OpenCodeGoNote />}
      {passkeySupported() ? (
        <>
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember on this
            device
          </label>
          {remember && (
            <>
              <p className="muted">
                Unlocked by a passkey: Touch ID, Windows Hello, or a security key. Your device asks for it once when you
                save, and once after each browser restart.
              </p>
              <LimitsNote />
            </>
          )}
        </>
      ) : (
        <p className="muted">This browser can’t hold a passkey here, so the key lasts until you close the browser.</p>
      )}
      <PrivacyNote />
      <ErrorText error={error} />
      {passkeyError && (
        <p className="error" role="alert">
          {passkeyError}
        </p>
      )}
      <button type="submit" className="primary" disabled={busy || !key.trim()}>
        {busy ? 'Saving…' : 'Save key'}
      </button>
    </form>
  );
}

export function Unlock({ provider, credential, send }: { provider: ProviderId; credential: ProviderCredential; send: Send }) {
  const [failed, setFailed] = useState(false);
  const { run, busy, error } = useCommand(send);
  const forget = useCommand(send);
  const unlocking = useRef(false);
  const usable = !!credential.passkey && passkeySupported();

  const unlock = async () => {
    if (busy || unlocking.current || !credential.passkey) return;
    unlocking.current = true;
    try {
      setFailed(false);
      const prf = await passkeyPrf(credential.passkey);
      if (!prf) return setFailed(true); // cancelled, or an authenticator that has no PRF
      const r = await run({ type: 'credential_unlock', provider, prf });
      const d = r.ok ? (r.data as { unlocked?: unknown } | undefined) : undefined;
      if (d?.unlocked === false) setFailed(true);
    } finally {
      unlocking.current = false;
    }
  };

  return (
    <div className="card">
      <h2>Unlock your {PROVIDERS[provider].short} key</h2>
      <p className="muted">Your key is remembered on this device. Unlock it to use it until the browser closes.</p>
      {usable ? (
        <p className="muted">Your device asks for the passkey you saved this key with.</p>
      ) : (
        <p className="muted">
          This browser can’t use that passkey here. Forget the key and add it again in a browser that can.
        </p>
      )}
      {failed && (
        <p className="error" role="alert">
          The passkey didn’t unlock this key. If it is gone for good, Forget the key and add it again.
        </p>
      )}
      <ErrorText error={error} />
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !usable} onClick={() => void unlock()}>
          {busy ? 'Unlocking…' : 'Unlock with passkey'}
        </button>
        <ConfirmButton
          label="Forget key"
          prompt="Delete the remembered key from this device?"
          confirmLabel="Forget"
          disabled={forget.busy}
          onConfirm={() => void forget.run({ type: 'credential_forget', provider })}
        />
      </div>
      <ErrorText error={forget.error} />
    </div>
  );
}

/** Settings: one provider's set key, without the key itself, plus Lock and Forget (spec §13.1, §14). */
export function KeySettings({ provider, credential, send }: { provider: ProviderId; credential: ProviderCredential; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const { remembered } = credential;
  return (
    <section className="card" aria-labelledby={`key-${provider}-h`}>
      <h2 id={`key-${provider}-h`}>{PROVIDERS[provider].short} key</h2>
      <p className="muted">
        Set · {remembered ? 'remembered on this device, unlocked with your passkey' : 'this browser session only'}
      </p>
      <div className="actions">
        {remembered && (
          <button
            type="button"
            disabled={busy}
            title="Forget the key from memory now, keeping the saved copy on this device"
            onClick={() => void run({ type: 'credential_lock', provider })}
          >
            Lock
          </button>
        )}
        <ConfirmButton
          label="Forget key"
          prompt="Remove the key from this browser?"
          confirmLabel="Forget"
          disabled={busy}
          onConfirm={() => void run({ type: 'credential_forget', provider })}
        />
      </div>
      {remembered && (
        <p className="muted">
          Lock clears the key from memory until your passkey unlocks it again. The encrypted copy stays on this device; Forget
          deletes that too. Closing the browser locks it the same way.
        </p>
      )}
      <ErrorText error={error} />
    </section>
  );
}

export { LimitsNote };
