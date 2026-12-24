import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { ActionRecord, ActivityEntry, DatasetRecord, SessionRecord } from '../../lib/shared/types';

type StoreModule = typeof import('../../lib/session/store');

/** Fresh module instance = a restarted service worker (in-memory state gone, storage kept). */
async function restartWorker(): Promise<StoreModule> {
  vi.resetModules();
  return import('../../lib/session/store');
}

function deleteDb(): Promise<void> {
  // Blocks forever unless open connections honour versionchange, so this also exercises that path.
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('sidehands');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

/** Every record anywhere in the database that still references `sessionId`. */
function recordsFor(sessionId: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('sidehands');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const names = [...db.objectStoreNames];
      const tx = db.transaction(names, 'readonly');
      const found: unknown[] = [];
      for (const name of names) {
        const r = tx.objectStore(name).getAll();
        r.onsuccess = () => found.push(...r.result.filter((v: { sessionId?: string }) => v.sessionId === sessionId));
      }
      tx.oncomplete = () => {
        db.close();
        resolve(found);
      };
    };
  });
}

const status = (sessionId: string, id: string, at: number): Extract<ActivityEntry, { kind: 'status' }> => ({
  id,
  sessionId,
  runId: 'r1',
  at,
  kind: 'status',
  text: id,
});

const session = (sessionId: string): SessionRecord => ({
  sessionId,
  browserSessionId: 'b1',
  ownerTabId: 1,
  ownerWindowId: 1,
  tabTitle: 't',
  tabUrl: 'https://example.com/',
  task: 'scrape',
  modelId: 'openai/gpt-5',
  engineId: 'ai-sdk',
  engineVersion: '7.0.180',
  status: 'completed',
  currentRunId: null,
  generation: 1,
  desiredPanelOpen: true,
  documentEpoch: 1,
  webmcp: { available: false },
  pageTools: [],
  grants: [],
  pendingAttention: null,
  lastActionId: null,
  result: null,
  failure: null,
  usage: { modelRequests: 0, actions: 0, inputTokens: 0, outputTokens: 0 },
  createdAt: 1,
  updatedAt: 1,
});

const action = (sessionId: string, actionId: string, createdAt: number): ActionRecord => ({
  actionId,
  sessionId,
  runId: 'r1',
  generation: 1,
  tool: 'click',
  argsSummary: 'ref=e1',
  target: { tabId: 1, documentEpoch: 1 },
  status: 'verified',
  retry: 'unsafe',
  createdAt,
  updatedAt: createdAt,
});

const dataset = (sessionId: string, datasetId: string, rows: number, batches: number): DatasetRecord => ({
  datasetId,
  sessionId,
  runId: 'r1',
  label: `products ${datasetId}`,
  createdAt: 10,
  updatedAt: 20,
  sources: Array.from({ length: batches }, (_, i) => ({ url: `https://shop.test/p${i}`, frameId: 'f', at: i, codeHash: 'h', rows: 1 })),
  fields: ['name', 'price'],
  rows: Array.from({ length: rows }, (_, i) => ({ name: `n${i}`, price: i })),
  truncated: false,
});

let mod: StoreModule;
beforeEach(async () => {
  fakeBrowser.reset();
  await deleteDb();
  mod = await restartWorker();
});

describe('activity', () => {
  test('returns the most recent N for the session, oldest first, upserting by id', async () => {
    const { store } = mod;
    const tool: ActivityEntry = { id: 't', sessionId: 's1', runId: 'r1', at: 300, kind: 'tool', callId: 'k', tool: 'click', status: 'running', summary: 'Clicking' };
    // Written out of time order; t, d, c share a millisecond and must keep write order (not id order).
    await store.appendActivity([tool, status('s1', 'a', 100), status('s1', 'd', 300)]);
    await store.appendActivity([status('s1', 'b', 200), status('s1', 'c', 300), status('s2', 'other', 250)]);
    await store.appendActivity([status('s1', 'e', 400)]);

    expect((await store.activity('s1', 10)).map((e) => e.id)).toEqual(['a', 'b', 't', 'd', 'c', 'e']);
    expect((await store.activity('s1', 3)).map((e) => e.id)).toEqual(['d', 'c', 'e']);
    expect(await store.activity('s1', 0)).toEqual([]);

    // running → success: one entry, same place, new content.
    const done: ActivityEntry = { ...tool, status: 'success', summary: 'Clicked' };
    await store.appendActivity([done]);
    const after = await store.activity('s1', 10);
    expect(after.map((e) => e.id)).toEqual(['a', 'b', 't', 'd', 'c', 'e']);
    expect(after[2]).toEqual(done); // no internal fields leak out
    expect((await store.activity('s2', 10)).map((e) => e.id)).toEqual(['other']);
  });

  test('an update stamped with a later time keeps its place, as the live sidebar shows it', async () => {
    const tool: ActivityEntry = { id: 't', sessionId: 's1', runId: 'r1', at: 100, kind: 'tool', callId: 'k', tool: 'click', status: 'running', summary: 'Clicking' };
    await mod.store.appendActivity([tool, status('s1', 'next', 200)]);
    const done: ActivityEntry = { ...tool, at: 300, status: 'success', summary: 'Clicked' };
    await mod.store.appendActivity([done]);
    const after = await (await restartWorker()).store.activity('s1', 10);
    expect(after.map((e) => e.id)).toEqual(['t', 'next']);
    expect(after[0]).toEqual(done); // the caller's latest `at` comes back unchanged
  });

  test('a repeated id in one batch keeps the last version', async () => {
    await mod.store.appendActivity([status('s1', 'x', 1), { ...status('s1', 'x', 1), text: 'final' }]);
    expect(await mod.store.activity('s1', 10)).toEqual([{ ...status('s1', 'x', 1), text: 'final' }]);
  });

  test('an entry without a usable timestamp is rejected, and nothing in its batch is written', async () => {
    await expect(mod.store.appendActivity([status('s1', 'ok', 1), status('s1', 'bad', Number.NaN)])).rejects.toThrow(TypeError);
    expect(await mod.store.activity('s1', 10)).toEqual([]);
  });
});

test('clearSessionData removes every record of that session and nothing else', async () => {
  const { store } = mod;
  for (const id of ['s1', 's2']) {
    await store.putSession(session(id));
    await store.appendActivity([status(id, `${id}-a`, 1), status(id, `${id}-b`, 2)]);
    await store.putAction(action(id, `${id}-act`, 1));
    await store.putDataset(dataset(id, `${id}-ds`, 2, 1));
  }
  expect((await recordsFor('s1')).length).toBe(5);

  await store.clearSessionData('s1');

  expect(await recordsFor('s1')).toEqual([]);
  expect(await store.getSession('s1')).toBeUndefined();
  expect(await store.getDataset('s1-ds')).toBeUndefined();
  expect((await recordsFor('s2')).length).toBe(5);
  expect((await store.activity('s2', 10)).length).toBe(2);
});

/** A database as version 1 wrote it: the four stores of today plus `checkpoints`, one record of `s1` in each. */
function version1(): Promise<void> {
  const rows = {
    sessions: { ...session('s1'), lastCheckpointId: 'cp' },
    activity: { ...status('s1', 'a', 1), sortAt: 1, seq: 1 },
    actions: action('s1', 'act', 1),
    datasets: dataset('s1', 'ds', 2, 1),
    checkpoints: { id: 'cp', sessionId: 's1', bytes: new Uint8Array([1, 2, 3]) },
  };
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('sidehands', 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('sessions', { keyPath: 'sessionId' });
      db.createObjectStore('activity', { keyPath: 'id' }).createIndex('bySessionAt', ['sessionId', 'sortAt', 'seq']);
      db.createObjectStore('actions', { keyPath: 'actionId' }).createIndex('bySession', 'sessionId');
      db.createObjectStore('datasets', { keyPath: 'datasetId' }).createIndex('bySession', 'sessionId');
      db.createObjectStore('checkpoints', { keyPath: 'id' }).createIndex('bySession', 'sessionId');
    };
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(Object.keys(rows), 'readwrite');
      for (const [name, row] of Object.entries(rows)) tx.objectStore(name).put(row);
      tx.oncomplete = () => resolve(db.close());
    };
  });
}

test('an upgrade from version 1 drops the saved conversations and keeps everything else', async () => {
  await version1();
  const { store } = await restartWorker();

  expect(await store.getSession('s1')).toEqual({ ...session('s1'), lastCheckpointId: 'cp' });
  expect(await store.activity('s1', 10)).toEqual([status('s1', 'a', 1)]);
  expect(await store.actions('s1')).toEqual([action('s1', 'act', 1)]);
  expect(await store.getDataset('ds')).toEqual(dataset('s1', 'ds', 2, 1));
  expect((await store.datasetsFor('s1')).length).toBe(1);
  const names = await new Promise<string[]>((resolve) => {
    const open = indexedDB.open('sidehands');
    open.onsuccess = () => (resolve([...open.result.objectStoreNames].sort()), open.result.close());
  });
  expect(names).toEqual(['actions', 'activity', 'datasets', 'sessions']);
});

test('datasetsFor summarizes datasets of one session', async () => {
  const { store } = mod;
  await store.putDataset(dataset('s1', 'd1', 3, 2));
  await store.putDataset(dataset('s2', 'd2', 5, 1));
  expect(await store.datasetsFor('s1')).toEqual([
    { datasetId: 'd1', label: 'products d1', rowCount: 3, fields: ['name', 'price'], truncated: false, incomplete: false, batches: 2, updatedAt: 20 },
  ]);
  await store.deleteDataset('d1');
  expect(await store.datasetsFor('s1')).toEqual([]);
});

test('actions come back oldest first, for that session only', async () => {
  const { store } = mod;
  await store.putAction(action('s1', 'late', 30));
  await store.putAction(action('s1', 'early', 10));
  await store.putAction(action('s2', 'other', 20));
  await store.putAction({ ...action('s1', 'early', 10), status: 'failed' }); // update in place
  expect((await store.actions('s1')).map((a) => [a.actionId, a.status])).toEqual([
    ['early', 'failed'],
    ['late', 'verified'],
  ]);
});

test('data survives a worker restart and a closed connection', async () => {
  await mod.store.putSession(session('s1'));
  const restarted = await restartWorker();
  expect((await restarted.store.getSession('s1'))?.sessionId).toBe('s1');

  // Wiping the DB closes our open connection (versionchange); the next call reopens lazily.
  await deleteDb();
  expect(await restarted.store.getSession('s1')).toBeUndefined();
  await restarted.store.putSession(session('s2'));
  expect((await restarted.store.allSessions()).map((s) => s.sessionId)).toEqual(['s2']);
});

describe('prefs', () => {
  test('defaults, patching, and concurrent patches', async () => {
    const { prefs } = mod;
    expect(await prefs.get()).toEqual({ infobarNoticeSeen: false, lastModelId: null });
    await Promise.all([prefs.set({ infobarNoticeSeen: true }), prefs.set({ lastModelId: 'anthropic/claude-sonnet-4.5' })]);
    expect(await prefs.get()).toEqual({ infobarNoticeSeen: true, lastModelId: 'anthropic/claude-sonnet-4.5' });
  });

  test('corrupt stored prefs fall back to defaults', async () => {
    await fakeBrowser.storage.local.set({ prefs: 'garbage' });
    expect(await mod.prefs.get()).toEqual({ infobarNoticeSeen: false, lastModelId: null });
  });
});

test('browser session id is stable across worker restarts and changes after a browser restart', async () => {
  const first = await mod.getBrowserSessionId();
  expect(await mod.getBrowserSessionId()).toBe(first);
  expect(await (await restartWorker()).getBrowserSessionId()).toBe(first);

  await fakeBrowser.storage.session.clear(); // browser restart: storage.session is wiped
  const afterRestart = await (await restartWorker()).getBrowserSessionId();
  expect(afterRestart).not.toBe(first);
  expect(afterRestart).toMatch(/^[0-9a-f-]{36}$/);
});
