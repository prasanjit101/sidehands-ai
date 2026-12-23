// Local, redacted diagnostics (spec §15). In-memory ring, persisted to storage.session once diagRestore() opts in;
// the export reads diagSnapshot(). Never pass credentials, field values, or page content here.
// storage.session dies with the browser session, so nothing outlives it (spec §15).

export interface DiagEntry {
  at: number;
  kind: string;
  data?: Record<string, unknown>;
}

const MAX = 2_000;
const STORAGE_KEY = 'diagnostics';
const SAVE_DELAY_MS = 1_000;
const ring: DiagEntry[] = [];
let persist = false;
let restored = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

export function diag(kind: string, data?: Record<string, unknown>): void {
  ring.push({ at: Date.now(), kind, data });
  trim();
  scheduleSave();
}

/** A browser's error message with any page address taken out but for its scheme, before it is logged (spec §15). */
export function withoutAddresses(message: string): string {
  // Not ended by an apostrophe: an address may hold one.
  return message.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s"]+/gi, '$1[address]');
}

export function diagSnapshot(): DiagEntry[] {
  return ring.slice();
}

function trim(): void {
  if (ring.length > MAX) ring.splice(0, ring.length - MAX);
}

/**
 * Picks up the ring a previous worker left in storage.session and keeps it current. Opt-in: without it diag() only
 * fills memory, so tests and other contexts never touch storage. Entries restored here sit before newer ones.
 * A worker that dies inside the debounce window loses its last second of entries; that is the accepted ceiling.
 */
export async function diagRestore(): Promise<void> {
  if (restored) return; // a second controller must not duplicate what the first restored
  restored = true;
  let stored: unknown;
  try {
    stored = (await browser.storage.session.get(STORAGE_KEY))[STORAGE_KEY];
  } catch {
    stored = undefined; // a storage failure must never break the worker
  }
  if (Array.isArray(stored)) {
    // Bounded before the spread: a corrupt-but-huge array must not throw (and fail the whole worker's start).
    ring.unshift(...stored.filter(isDiagEntry).slice(-MAX));
    trim();
  }
  persist = true;
}

function isDiagEntry(value: unknown): value is DiagEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<DiagEntry>;
  if (typeof entry.kind !== 'string' || typeof entry.at !== 'number') return false;
  return entry.data === undefined || (typeof entry.data === 'object' && entry.data !== null);
}

function scheduleSave(): void {
  if (!persist || saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    save();
  }, SAVE_DELAY_MS);
}

function save(): void {
  try {
    void browser.storage.session.set({ [STORAGE_KEY]: ring.slice() }).catch(() => {});
  } catch {
    // Storage is best-effort: diagnostics never break the worker.
  }
}
