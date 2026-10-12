// Model-provider key setup, unlock, Lock and Forget, one key per provider (spec §13, §13.1). The sidebar never shows
// or keeps a key: it sends it once and clears the field; afterwards it sees only not_set / locked / set.

import { useEffect, useState, type FormEvent } from 'react';
import { PROVIDERS } from '../../lib/agent/models';
import type { ProviderCredential, ProviderId } from '../../lib/shared/types';
import { useCommand, type Send } from './client';
import { ConfirmButton, ErrorText } from './Panels';

// Vault rule: passphrase of 8–1024 characters, not trimmed (docs/implementation/persistence-and-credentials.md §4.8).
const PASS_MIN = 8;
const PASS_MAX = 1024;

export function PrivacyNote() {
  return (
    <p className="muted">
      What the agent sees on this tab and the task details you give are sent to the model provider you choose (Vercel AI
      Gateway, OpenRouter, or Qwen Cloud) and, through it, to the model's maker.
    </p>
  );
}

/** Qwen's Personal Token Plan terms limit it to interactive use in agent and coding tools (docs.qwencloud.com). */
function QwenTermsNote() {
  return (
    <p className="muted">
      Qwen’s Token Plan is for interactive use in agent and coding tools. Qwen may suspend keys used for automation or
      batch jobs, so keep tasks interactive. The key works only with the Token Plan endpoint.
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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !key.trim() || passError) return;
    const body = { type: 'credential_set' as const, provider, key, remember: remember ? { passphrase: pass } : undefined };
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
      {provider === 'qwen' && <QwenTermsNote />}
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

export function Unlock({ provider, send }: { provider: ProviderId; send: Send }) {
  const [pass, setPass] = useState('');
  const [failed, setFailed] = useState(false);
  const [until, setUntil] = useState(0);
  const wait = useCountdown(until);
  const { run, busy, error } = useCommand(send);
  const forget = useCommand(send);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || wait > 0 || !pass) return;
    const passphrase = pass;
    setPass('');
    setFailed(false);
    const r = await run({ type: 'credential_unlock', provider, passphrase });
    // Controller reply: { unlocked, retryAfterMs }; success also arrives as a new state.
    const d = r.ok ? (r.data as { unlocked?: unknown; retryAfterMs?: unknown } | undefined) : undefined;
    if (d?.unlocked === false) {
      setFailed(true);
      setUntil(Date.now() + (typeof d.retryAfterMs === 'number' ? d.retryAfterMs : 0));
    }
  };

  return (
    <form className="card" onSubmit={submit} aria-labelledby="unlock-h">
      <h2 id="unlock-h">Unlock your {PROVIDERS[provider].short} key</h2>
      <p className="muted">Your key is remembered on this device. Enter your passphrase to use it until the browser closes.</p>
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
          That passphrase didn’t unlock the key.{wait > 0 ? ` Try again in ${wait} s.` : ''}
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
  return (
    <div className="key-row">
      <p>
        {PROVIDERS[provider].short} key: <strong>set</strong>{' '}
        <span className="muted">{remembered ? '(remembered on this device, encrypted)' : '(this browser session only)'}</span>
      </p>
      <div className="actions">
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
