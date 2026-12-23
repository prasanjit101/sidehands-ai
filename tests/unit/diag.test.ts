// Diagnostics survive a service-worker restart (spec §15): the ring is restored from storage.session and written
// back on a debounce, but only after the worker opts in with diagRestore(). Only the browser is faked.

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

type DiagModule = typeof import('../../lib/shared/diag');

/** Fresh module instance = a restarted service worker (memory gone, storage kept). */
async function restartWorker(): Promise<DiagModule> {
  vi.resetModules();
  return import('../../lib/shared/diag');
}

const stored = async (): Promise<Array<{ kind: string }> | undefined> => {
  const value: unknown = (await fakeBrowser.storage.session.get('diagnostics')).diagnostics;
  return Array.isArray(value) ? (value as Array<{ kind: string }>) : undefined;
};
const kindsOf = (entries: Array<{ kind: string }>) => entries.map((e) => e.kind);

let diagModule: DiagModule;
beforeEach(async () => {
  vi.useFakeTimers();
  fakeBrowser.reset();
  diagModule = await restartWorker();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('entries logged before a worker restart are still there after it', async () => {
  await diagModule.diagRestore();
  diagModule.diag('a');
  diagModule.diag('b');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(kindsOf((await stored())!)).toEqual(['a', 'b']);

  diagModule = await restartWorker();
  diagModule.diag('c');
  await diagModule.diagRestore();

  // Restored entries come first; what was logged since the restart follows.
  expect(kindsOf(diagModule.diagSnapshot())).toEqual(['a', 'b', 'c']);
});

test('the restored ring keeps the newest 2,000', async () => {
  const before = Array.from({ length: 2_000 }, (_, i) => ({ at: i, kind: `old-${i}` }));
  await fakeBrowser.storage.session.set({ diagnostics: before });

  await diagModule.diagRestore();
  diagModule.diag('new');

  const ring = diagModule.diagSnapshot();
  expect(ring).toHaveLength(2_000);
  expect(ring[0]!.kind).toBe('old-1'); // the oldest of the restored entries fell off
  expect(ring.at(-1)!.kind).toBe('new');
});

test('nothing is written until the worker opts in', async () => {
  diagModule.diag('x');
  await vi.advanceTimersByTimeAsync(60_000);

  expect(await stored()).toBeUndefined();
  // And the ring is still readable in memory, as the export expects.
  expect(kindsOf(diagModule.diagSnapshot())).toEqual(['x']);
});

test('a corrupt stored value is ignored', async () => {
  await fakeBrowser.storage.session.set({ diagnostics: 'garbage' });
  await diagModule.diagRestore();
  diagModule.diag('new');

  expect(kindsOf(diagModule.diagSnapshot())).toEqual(['new']);
});

test('a malformed entry is dropped, the intact ones around it are kept', async () => {
  await fakeBrowser.storage.session.set({
    diagnostics: [{ at: 1, kind: 'kept' }, { at: 'soon', kind: 'dropped' }, 'junk', { at: 2, kind: 'kept-too' }],
  });

  await diagModule.diagRestore();

  expect(kindsOf(diagModule.diagSnapshot())).toEqual(['kept', 'kept-too']);
});

test('a page address is taken out of an error whole, its apostrophes too; its scheme stays', () => {
  const message = `Cannot access contents of url "https://crm.example/o'brien/invoices?id=7". Then file:///Users/me/a%20b.html, and 'chrome-extension://abc/x.html'.`;
  const out = diagModule.withoutAddresses(message);
  expect(out).not.toMatch(/brien|invoices|crm|Users|abc/);
  expect(out).toContain('"https://[address]');
  expect(out).toContain('file://[address]');
  expect(out).toContain('chrome-extension://[address]');
});

test('a burst of entries costs one write', async () => {
  await diagModule.diagRestore();
  const write = vi.spyOn(fakeBrowser.storage.session, 'set');

  diagModule.diag('a');
  diagModule.diag('b');
  diagModule.diag('c');
  await vi.advanceTimersByTimeAsync(1_000);

  expect(write).toHaveBeenCalledTimes(1);
  expect(kindsOf((await stored())!)).toEqual(['a', 'b', 'c']);
});
