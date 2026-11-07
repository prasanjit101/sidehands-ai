// Model-provider key setup, unlock, Lock and Forget, one key per provider (spec §13, §13.1). The sidebar never shows
// or keeps a key: it sends it once and clears the field; afterwards it sees only not_set / locked / set.

import { useEffect, useState, type FormEvent } from 'react';
import { PROVIDERS } from '../../lib/agent/models';
import type { PasskeyInput, ProviderCredential, ProviderId } from '../../lib/shared/types';
import { useCommand, type Send } from './client';
import { ConfirmButton, ErrorText } from './Panels';

// Vault rule: passphrase of 8–1024 characters, not trimmed (docs/implementation/persistence-and-credentials.md §4.8).
const PASS_MIN = 8;
const PASS_MAX = 1024;

// Passkey unlock (spec §13.1). WebAuthn needs a document and a user gesture, so it runs here rather than in the
// worker; the worker only ever sees the 32-byte PRF output, which it uses as the AES-GCM key as it stands.
const PRF_SALT = new TextEncoder().encode('gentic-browser-ai/prf-v1');
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** False where there is no WebAuthn: the passphrase stays the only way in. */
export const passkeySupported = () =>
  typeof window !== 'undefined' && 'PublicKeyCredential' in window && typeof navigator?.credentials?.create === 'function';

interface PrfOutput {
  prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
}
const firstPrf = (c: PublicKeyCredential | null) =>
  (c?.getClientExtensionResults() as PrfOutput | undefined)?.prf?.results?.first ?? null;

/** null when the user cancelled or the authenticator has no PRF: the caller keeps the passphrase only. */
export async function createPasskey(label: string): Promise<PasskeyInput | null> {
  if (!passkeySupported()) return null;
  try {
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'Gentic Browser AI' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { userVerification: 'preferred', residentKey: 'preferred' },
        extensions: { prf: { eval: { first: PRF_SALT } } },
      },
    })) as PublicKeyCredential | null;
    const prf = firstPrf(cred);
    return cred && prf ? { credentialId: b64(cred.rawId), prf: b64(prf) } : null;
  } catch {
    return null; // NotAllowedError (cancelled), InvalidStateError, no authenticator
  }
}

/** The PRF output for an enrolled credential, or null when the user cancelled or the authenticator refused. */
export async function passkeyPrf(credentialId: string): Promise<string | null> {
  try {
    const a = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: unb64(credentialId) }],
        userVerification: 'preferred',
        extensions: { prf: { eval: { first: PRF_SALT } } },
      },
    })) as PublicKeyCredential | null;
    const prf = firstPrf(a);
    return prf ? b64(prf) : null;
  } catch {
    return null;
  }
}

export function PrivacyNote() {
  return (
    <p className="muted">
      What the agent sees on this tab and the task details you give are sent to the model provider you choose (Vercel AI
      Gateway, OpenRouter, or OpenCode) and, through it, to the model's maker.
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
      Remembering encrypts the key with your passphrase. That protects a copied browser profile or disk, not malware
      running as you while the key is unlocked. Use a dedicated key you can revoke, with a spending limit if your
      account supports one.
    </p>
  );
}

export function KeySetup({ provider, send }: { provider: ProviderId; send: Send }) {
  const p = PROVIDERS[provider];
  const [key, setKey] = useState('');
  const [remember, setRemember] = useState(false);
  const [usePasskey, setUsePasskey] = useState(true);
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const { run, busy, error } = useCommand(send);

  const passError = !remember
    ? null
    : pass.length < PASS_MIN
      ? `Use at least ${PASS_MIN} characters.`
      : pass.length > PASS_MAX
        ? `Use at most ${PASS_MAX} characters.`
        : pass !== confirm
          ? 'The passphrases don’t match.'
          : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !key.trim() || passError) return;
    // Offered now, because making the credential needs the click that submits this form.
    const passkey = remember && usePasskey ? await createPasskey(`${p.label} key`) : null;
    const body = { type: 'credential_set' as const, provider, key, remember: remember ? { passphrase: pass, ...(passkey && { passkey }) } : undefined };
    // The key never stays in the sidebar after submit (spec §13.1).
    setKey('');
    setPass('');
    setConfirm('');
    void run(body);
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
      <label className="check">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember on this
        device
      </label>
      {remember && (
        <>
          <label htmlFor="gw-pass">Passphrase</label>
          <input
            id="gw-pass"
            type="password"
            autoComplete="new-password"
            value={pass}
            aria-describedby="gw-pass-help"
            onChange={(e) => setPass(e.target.value)}
          />
          <label htmlFor="gw-pass2">Confirm passphrase</label>
          <input
            id="gw-pass2"
            type="password"
            autoComplete="new-password"
            value={confirm}
            aria-describedby="gw-pass-help"
            onChange={(e) => setConfirm(e.target.value)}
          />
          <p id="gw-pass-help" className="muted">
            {pass || confirm ? passError ?? 'Passphrases match.' : `At least ${PASS_MIN} characters. You’ll enter it after each browser restart.`}
          </p>
          {passkeySupported() && (
            <>
              <label className="check">
                <input type="checkbox" checked={usePasskey} onChange={(e) => setUsePasskey(e.target.checked)} /> Also unlock
                with a passkey
              </label>
              <p className="muted">
                Touch ID, Windows Hello, or a security key, instead of typing the passphrase. The passphrase still works,
                so a lost passkey never strands the key.
              </p>
            </>
          )}
          <LimitsNote />
        </>
      )}
      <PrivacyNote />
      <ErrorText error={error} />
      <button type="submit" className="primary" disabled={busy || !key.trim() || !!passError}>
        {busy ? 'Saving…' : 'Save key'}
      </button>
    </form>
  );
}

/** Seconds left until `until` (ms epoch), re-rendering each second while counting. */
function useCountdown(until: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    if (until <= Date.now()) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) clearInterval(t);
    }, 500);
    return () => clearInterval(t);
  }, [until]);
  return Math.max(0, Math.ceil((until - now) / 1000));
}

export function Unlock({ provider, credential, send }: { provider: ProviderId; credential: ProviderCredential; send: Send }) {
  const [pass, setPass] = useState('');
  const [failed, setFailed] = useState<'passphrase' | 'passkey' | null>(null);
  const [until, setUntil] = useState(0);
  const wait = useCountdown(until);
  const { run, busy, error } = useCommand(send);
  const forget = useCommand(send);

  /** Both unlocks answer the same way: { unlocked, retryAfterMs } (spec §13.1 backoff). */
  const apply = (r: { ok: boolean; data?: unknown }, what: 'passphrase' | 'passkey') => {
    const d = r.ok ? (r.data as { unlocked?: unknown; retryAfterMs?: unknown } | undefined) : undefined;
    if (d?.unlocked === false) {
      setFailed(what);
      setUntil(Date.now() + (typeof d.retryAfterMs === 'number' ? d.retryAfterMs : 0));
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || wait > 0 || !pass) return;
    const passphrase = pass;
    setPass('');
    setFailed(null);
    apply(await run({ type: 'credential_unlock', provider, passphrase }), 'passphrase');
  };

  const unlockWithPasskey = async () => {
    if (busy || wait > 0 || !credential.passkey) return;
    setFailed(null);
    const prf = await passkeyPrf(credential.passkey);
    if (!prf) return setFailed('passkey'); // cancelled, or an authenticator that has no PRF
    apply(await run({ type: 'credential_passkey_unlock', provider, prf }), 'passkey');
  };

  return (
    <form className="card" onSubmit={submit} aria-labelledby="unlock-h">
      <h2 id="unlock-h">Unlock your {PROVIDERS[provider].short} key</h2>
      <p className="muted">Your key is remembered on this device. Unlock it to use it until the browser closes.</p>
      {credential.passkey && passkeySupported() && (
        <>
          <div className="actions">
            <button type="button" className="primary" disabled={busy || wait > 0} onClick={() => void unlockWithPasskey()}>
              {busy ? 'Unlocking…' : 'Unlock with passkey'}
            </button>
          </div>
          <p className="muted">Uses Touch ID, Windows Hello, or the security key you enrolled. Or type your passphrase:</p>
        </>
      )}
      <label htmlFor="unlock-pass">Passphrase</label>
      <input
        id="unlock-pass"
        type="password"
        autoComplete="off"
        value={pass}
        onChange={(e) => setPass(e.target.value)}
      />
      {failed && (
        <p className="error" role="alert">
          {failed === 'passphrase' ? 'That passphrase didn’t unlock the key.' : 'The passkey didn’t unlock the key. Try your passphrase.'}
          {wait > 0 ? ` Try again in ${wait} s.` : ''}
        </p>
      )}
      <ErrorText error={error} />
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || wait > 0 || !pass}>
          {busy ? 'Unlocking…' : 'Unlock'}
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
    </form>
  );
}

/** Settings: one provider's set key, without the key itself, plus Lock and Forget (spec §13.1, §14). */
export function KeySettings({ provider, credential, send }: { provider: ProviderId; credential: ProviderCredential; send: Send }) {
  const { run, busy, error } = useCommand(send);
  const { remembered } = credential;

  /** The key is unlocked wherever this row is shown, so the worker can encrypt it under a new passkey. */
  const addPasskey = async () => {
    const passkey = await createPasskey(`${PROVIDERS[provider].label} key`);
    if (passkey) void run({ type: 'credential_passkey_set', provider, passkey });
  };

  return (
    <div className="key-row">
      <p>
        {PROVIDERS[provider].short} key: <strong>set</strong>{' '}
        <span className="muted">
          {remembered ? `(remembered on this device, encrypted${credential.passkey ? ', passkey unlock on' : ''})` : '(this browser session only)'}
        </span>
      </p>
      <div className="actions">
        {remembered && !credential.passkey && passkeySupported() && (
          <button type="button" disabled={busy} onClick={() => void addPasskey()}>
            Add passkey unlock
          </button>
        )}
        {credential.passkey && (
          <ConfirmButton
            label="Remove passkey"
            prompt="Stop unlocking this key with a passkey? The passphrase keeps working."
            confirmLabel="Remove"
            disabled={busy}
            onConfirm={() => void run({ type: 'credential_passkey_forget', provider })}
          />
        )}
        {remembered && (
          <button type="button" disabled={busy} onClick={() => void run({ type: 'credential_lock', provider })}>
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
      <ErrorText error={error} />
    </div>
  );
}

export { LimitsNote };
