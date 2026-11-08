// The sidebar half of passkey unlock (spec §13.1): WebAuthn runs in the document, never in the worker. These tests
// stub `navigator.credentials`, so they assert the request we hand the browser and what we do with its answer.

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createPasskey, passkeyPrf, passkeySupported } from '../../entrypoints/sidepanel/Credentials';

const PRF = new Uint8Array(32).fill(7);
const prfB64 = btoa(String.fromCharCode(...PRF));
const CRED_ID = new Uint8Array([1, 2, 3]);
const credIdB64 = btoa(String.fromCharCode(...CRED_ID));

function credential(prf: ArrayBuffer | null) {
  return {
    rawId: CRED_ID.buffer,
    getClientExtensionResults: () => ({ prf: { enabled: prf !== null, ...(prf && { results: { first: prf } }) } }),
  };
}

function stubWebAuthn(impl: { create?: unknown; get?: unknown }) {
  vi.stubGlobal('window', { PublicKeyCredential: class {} });
  vi.stubGlobal('navigator', { credentials: impl });
}

afterEach(() => vi.unstubAllGlobals());

describe('passkey unlock in the sidebar', () => {
  test('enrollment asks for a PRF evaluation and returns the credential with that output', async () => {
    const create = vi.fn(async () => credential(PRF.buffer));
    stubWebAuthn({ create });
    expect(passkeySupported()).toBe(true);

    expect(await createPasskey('Gateway key')).toEqual({ credentialId: credIdB64, prf: prfB64 });

    const opts = (create.mock.calls[0] as unknown as [{ publicKey: Record<string, any> }])[0].publicKey;
    expect(opts.extensions.prf.eval.first).toBeInstanceOf(Uint8Array);
    expect(opts.challenge.length).toBe(32);
    // Chromium warns when ES256 and RS256 are not both offered, and incompatible authenticators then fail registration.
    expect(opts.pubKeyCredParams).toEqual([
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ]);
  });

  test('an authenticator without PRF, or a prompt the user cancels, enrolls nothing', async () => {
    stubWebAuthn({ create: vi.fn(async () => credential(null)) });
    expect(await createPasskey('Gateway key')).toBeNull();

    stubWebAuthn({ create: vi.fn(async () => Promise.reject(new DOMException('cancelled', 'NotAllowedError'))) });
    expect(await createPasskey('Gateway key')).toBeNull();
  });

  test('an assertion names the enrolled credential, asks for the same PRF, and returns its output', async () => {
    const get = vi.fn(async () => credential(PRF.buffer));
    stubWebAuthn({ get });

    expect(await passkeyPrf(credIdB64)).toBe(prfB64);
    const opts = (get.mock.calls[0] as unknown as [{ publicKey: Record<string, any> }])[0].publicKey;
    expect(opts.allowCredentials).toEqual([{ type: 'public-key', id: CRED_ID }]);
    expect(opts.extensions.prf.eval.first).toBeInstanceOf(Uint8Array);
  });

  test('a cancelled assertion returns null, so nothing is unlocked', async () => {
    stubWebAuthn({ get: vi.fn(async () => Promise.reject(new DOMException('cancelled', 'NotAllowedError'))) });
    expect(await passkeyPrf(credIdB64)).toBeNull();
  });

  test('without WebAuthn the key can only be session-only', async () => {
    vi.stubGlobal('window', {});
    expect(passkeySupported()).toBe(false);
    expect(await createPasskey('Gateway key')).toBeNull();
  });
});
