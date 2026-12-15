// Local persistence (spec §6.5): IndexedDB for sessions, activity, the action journal (§11.1),
// datasets (§9.5.5) and checkpoints; chrome.storage.local for prefs; chrome.storage.session for
// the browser-lifetime id (§8.1). The service worker can be torn down at any moment, so nothing
// here relies on in-memory state surviving: the DB is opened lazily and reopened after it closes.
// Credentials never pass through this module (§13.1 lives in lib/credentials/vault.ts).

import type { ActionRecord, ActivityEntry, DatasetRecord, DatasetSummary, SessionRecord } from '../shared/types';

type StoreName = 'sessions' | 'activity' | 'actions' | 'datasets' | 'checkpoints';
const STORE_NAMES: StoreName[] = ['sessions', 'activity', 'actions', 'datasets', 'checkpoints'];

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('sidehands', 1);
    const forget = () => {
      if (dbPromise === p) dbPromise = null;
    };
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('sessions', { keyPath: 'sessionId' });
      // Ordered by first-write time; `seq` breaks same-millisecond ties (see appendActivity).
      db.createObjectStore('activity', { keyPath: 'id' }).createIndex('bySessionAt', ['sessionId', 'sortAt', 'seq']);
      db.createObjectStore('actions', { keyPath: 'actionId' }).createIndex('bySession', 'sessionId');
      db.createObjectStore('datasets', { keyPath: 'datasetId' }).createIndex('bySession', 'sessionId');
      db.createObjectStore('checkpoints', { keyPath: 'id' }).createIndex('bySession', 'sessionId');
    };
    req.onsuccess = () => {
      const db = req.result;
      // Let a future upgrade or a data wipe proceed; the next call reopens lazily.
      db.onversionchange = () => {
        db.close();
        forget();
      };
      db.onclose = forget; // closed by the browser (e.g. site data cleared)
      resolve(db);
    };
    req.onerror = () => {
      forget();
      reject(req.error);
    };
  });
  return (dbPromise = p);
}

/**
 * One transaction. `body` issues requests synchronously and may return a reader that runs after
 * commit; the promise settles only once the transaction completes (or aborts), so a resolved
 * write has committed.
 */
async function run<T>(
  names: StoreName | StoreName[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => (() => T) | void,
): Promise<T> {
  let tx: IDBTransaction;
  try {
    tx = (await openDb()).transaction(names, mode);
  } catch (e) {
    // The connection can be closed before its close event is delivered: reopen once.
    if ((e as Error | null)?.name !== 'InvalidStateError') throw e;
    dbPromise = null;
    tx = (await openDb()).transaction(names, mode);
  }
  return new Promise<T>((resolve, reject) => {
    let read: (() => T) | void = undefined;
    tx.oncomplete = () => resolve(read ? read() : (undefined as T));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    try {
      read = body(tx);
    } catch (e) {
      tx.abort(); // nothing from a half-issued batch commits
      reject(e);
    }
  });
}

const put = (name: StoreName, value: unknown) => run<void>(name, 'readwrite', (tx) => void tx.objectStore(name).put(value));
const del = (name: StoreName, key: string) => run<void>(name, 'readwrite', (tx) => void tx.objectStore(name).delete(key));

// Summary cache: buildState renders datasets often, and counting rows needs the whole record. Any dataset write clears it.
let datasetVersion = 0;
const datasetSummaries = new Map<string, DatasetSummary[]>();
function datasetChanged(): void {
  datasetVersion++;
  datasetSummaries.clear();
}
const get = <T>(name: StoreName, key: string) =>
  run<T | undefined>(name, 'readonly', (tx) => {
    const r = tx.objectStore(name).get(key);
    return () => r.result as T | undefined;
  });
const all = <T>(name: StoreName, sessionId?: string) =>
  run<T[]>(name, 'readonly', (tx) => {
    const s = tx.objectStore(name);
    const r = sessionId === undefined ? s.getAll() : s.index('bySession').getAll(sessionId);
    return () => r.result as T[];
  });
const byCreated = <T extends { createdAt: number }>(rows: T[]) => rows.sort((a, b) => a.createdAt - b.createdAt);

/** Every [sessionId, sortAt, seq] key of one session: a prefix sorts first, and arrays sort after numbers. */
const activityRange = (sessionId: string) => IDBKeyRange.bound([sessionId], [sessionId, []]);

/** A stored activity row: the entry plus its position, fixed at the first write of its `id`. */
type Positioned = ActivityEntry & { sortAt: number; seq: number };

// ponytail: in-memory tie-breaker, reset by a worker restart; by then `at` has moved on, so new
// entries' `sortAt` alone orders them. Persist a counter if timestamps ever repeat across restarts.
let seq = 0;

export const store = {
  putSession: (s: SessionRecord) => put('sessions', s),
  getSession: (id: string) => get<SessionRecord>('sessions', id),
  /** Oldest first. */
  allSessions: async () => byCreated(await all<SessionRecord>('sessions')),
  /** The session record only; `clearSessionData` also removes its history. */
  deleteSession: (id: string) => del('sessions', id),

  /**
   * Upsert by `id` (a tool entry goes running → success). An update keeps its first-write place in
   * the order even if it carries a later `at`, matching the sidebar's in-place upsert (protocol.ts).
   */
  async appendActivity(entries: ActivityEntry[]): Promise<void> {
    // Last write wins for a repeated id; Map keeps the first position.
    const latest = new Map(entries.map((e) => [e.id, e]));
    if (!latest.size) return;
    for (const e of latest.values()) {
      // A non-numeric `at` would silently drop the entry from the index: unreadable and unclearable.
      if (!Number.isFinite(e.at)) throw new TypeError('activity entry has an invalid timestamp');
    }
    return run<void>('activity', 'readwrite', (tx) => {
      const s = tx.objectStore('activity');
      for (const e of latest.values()) {
        const r = s.get(e.id);
        r.onsuccess = () => {
          const prev = r.result as Positioned | undefined;
          s.put({ ...e, sortAt: prev?.sortAt ?? e.at, seq: prev?.seq ?? ++seq } satisfies Positioned);
        };
      }
    });
  },

  /** The most recent `limit` entries of a session, oldest first. */
  activity(sessionId: string, limit: number): Promise<ActivityEntry[]> {
    if (!(limit > 0)) return Promise.resolve([]);
    return run('activity', 'readonly', (tx) => {
      const out: ActivityEntry[] = [];
      const req = tx.objectStore('activity').index('bySessionAt').openCursor(activityRange(sessionId), 'prev');
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        const { sortAt: _, seq: __, ...entry } = c.value as Positioned;
        out.push(entry as ActivityEntry);
        if (out.length < limit) c.continue();
      };
      return () => out.reverse();
    });
  },

  putAction: (a: ActionRecord) => put('actions', a),
  /** Journal for one session, oldest first. */
  // ponytail: same-millisecond actions keep IndexedDB order (by random actionId); add a sequence if recovery needs strict order.
  actions: async (sessionId: string) => byCreated(await all<ActionRecord>('actions', sessionId)),

  putDataset: (d: DatasetRecord) => {
    datasetChanged();
    return put('datasets', d);
  },
  getDataset: (id: string) => get<DatasetRecord>('datasets', id),
  /** Summaries, oldest first. */
  async datasetsFor(sessionId: string): Promise<DatasetSummary[]> {
    const hit = datasetSummaries.get(sessionId);
    if (hit) return hit;
    const version = datasetVersion;
    const list = byCreated(await all<DatasetRecord>('datasets', sessionId)).map((d) => ({
      datasetId: d.datasetId,
      label: d.label,
      rowCount: d.rows.length,
      fields: d.fields,
      truncated: d.truncated,
      incomplete: d.incomplete === true,
      batches: d.sources.length,
      updatedAt: d.updatedAt,
    }));
    if (datasetVersion === version) datasetSummaries.set(sessionId, list);
    return list;
  },
  deleteDataset: (id: string) => {
    datasetChanged();
    return del('datasets', id);
  },

  /**
   * Keeps only the session's latest checkpoint: just the last idle one is ever restored (spec §8.1,
   * §7.6), and one is saved per settled turn, so keeping all of them is unbounded growth (§11.3).
   */
  putCheckpoint: (c: { id: string; sessionId: string; engineId: string; engineVersion: string; bytes: Uint8Array; createdAt: number }) =>
    run<void>('checkpoints', 'readwrite', (tx) => {
      const s = tx.objectStore('checkpoints');
      const older = s.index('bySession').getAllKeys(c.sessionId);
      older.onsuccess = () => older.result.forEach((k) => k !== c.id && s.delete(k));
      s.put(c);
    }),

  /** Clear history (spec §9.5.5, §13): session, activity, journal, datasets, checkpoints — atomically. */
  clearSessionData(sessionId: string): Promise<void> {
    datasetChanged();
    return run<void>(STORE_NAMES, 'readwrite', (tx) => {
      tx.objectStore('sessions').delete(sessionId);
      const related: [StoreName, string, IDBKeyRange][] = [
        ['activity', 'bySessionAt', activityRange(sessionId)],
        ['actions', 'bySession', IDBKeyRange.only(sessionId)],
        ['datasets', 'bySession', IDBKeyRange.only(sessionId)],
        ['checkpoints', 'bySession', IDBKeyRange.only(sessionId)],
      ];
      for (const [name, index, range] of related) {
        const s = tx.objectStore(name);
        const keys = s.index(index).getAllKeys(range);
        keys.onsuccess = () => keys.result.forEach((k) => s.delete(k));
      }
    });
  },
};

export interface Prefs {
  infobarNoticeSeen: boolean;
  lastModelId: string | null;
}

const PREFS_KEY = 'prefs';
const PREF_DEFAULTS: Prefs = { infobarNoticeSeen: false, lastModelId: null };
let prefsWrite: Promise<unknown> = Promise.resolve();

export const prefs = {
  async get(): Promise<Prefs> {
    const stored = (await browser.storage.local.get(PREFS_KEY))[PREFS_KEY];
    return { ...PREF_DEFAULTS, ...(stored && typeof stored === 'object' ? stored : {}) };
  },
  /** Read-modify-write of one key, serialized so concurrent patches don't drop each other. */
  set(patch: Partial<Prefs>): Promise<void> {
    const next = prefsWrite.then(async () => {
      await browser.storage.local.set({ [PREFS_KEY]: { ...(await prefs.get()), ...patch } });
    });
    prefsWrite = next.catch(() => {});
    return next;
  },
};

const BROWSER_SESSION_KEY = 'browserSessionId';
let browserSessionId: Promise<string> | null = null;

/**
 * Identifies this browser lifetime (spec §8.1). chrome.storage.session survives worker restarts but
 * is cleared when the browser (or the extension) restarts, so older sessions become recognizable.
 */
export async function getBrowserSessionId(): Promise<string> {
  browserSessionId ??= (async () => {
    const stored = (await browser.storage.session.get(BROWSER_SESSION_KEY))[BROWSER_SESSION_KEY];
    if (typeof stored === 'string') return stored;
    const id = crypto.randomUUID();
    await browser.storage.session.set({ [BROWSER_SESSION_KEY]: id });
    return id;
  })().catch((e: unknown) => {
    browserSessionId = null;
    throw e;
  });
  return browserSessionId;
}
