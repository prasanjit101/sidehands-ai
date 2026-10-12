// Dataset helpers (spec §9.5.5): record normalization, field inference, dedupe, and the JSON/CSV
// export the user triggers from the sidebar. Pure functions with no dynamic code (spec §12.2).

type Row = Record<string, unknown>;

const MAX_DEPTH = 64;
// ponytail: fixed column cap that protects the data view and export; make it a LIMITS entry if real
// datasets need wider tables.
export const FIELDS_MAX = 500;

/**
 * Deep copy of JSON data, with JSON's own rules: an `undefined` property is dropped (missing stays
 * missing), an `undefined` array slot becomes null, and NaN/±Infinity become null. Functions,
 * symbols, bigints, cycles, and non-plain objects (Date, Map, DOM wrappers, class instances) throw
 * an Error whose message starts with the path. Keys are copied as own data properties, so a
 * `__proto__` key stays plain data and never changes a prototype.
 */
export function jsonCopy(v: unknown, path = '$', ancestors: object[] = []): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'object') throw new Error(`${path}: a ${typeof v} is not JSON data`);
  if (ancestors.includes(v)) throw new Error(`${path}: circular reference`);
  if (ancestors.length >= MAX_DEPTH) throw new Error(`${path}: nested more than ${MAX_DEPTH} levels deep`);
  const inner = [...ancestors, v];
  if (Array.isArray(v)) {
    return Array.from(v, (x, i) => (x === undefined ? null : jsonCopy(x, `${path}[${i}]`, inner)));
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new Error(`${path}: not a plain object`);
  return Object.fromEntries(
    Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => [k, jsonCopy(x, `${path}.${k}`, inner)]),
  );
}

/**
 * Turns a script result into dataset rows. Plain objects become rows. Any other JSON value
 * (string, number, boolean, null, array) is wrapped as `{ value }`, and an `undefined` slot becomes
 * an empty row. No field is ever invented.
 */
export function normalizeRecords(value: unknown): { rows: Row[] } | { error: string } {
  if (!Array.isArray(value)) return { error: 'Expected an array of records.' };
  try {
    const rows = Array.from(value, (item, i): Row => {
      if (item === undefined) return {};
      const v = jsonCopy(item, `[${i}]`);
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : { value: v };
    });
    return { rows };
  } catch (e) {
    return { error: (e as Error).message.slice(0, 300) };
  }
}

/** Union of row keys in first-seen order, capped at `max`. */
export function inferFields(rows: Row[], max = FIELDS_MAX): string[] {
  const seen = new Set<string>();
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      if (seen.size >= max) return [...seen];
      seen.add(k);
    }
  }
  return [...seen];
}

// Spreadsheet apps run cells that start with these characters as formulas (OWASP CSV injection).
const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(v: unknown): string {
  if (v === undefined || v === null) return '';
  let s = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Only strings are guarded: a real number such as -5 is not a formula and must stay numeric.
  if (typeof v === 'string' && FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/**
 * RFC 4180 CSV: CRLF line endings, a header row, and quoting when a cell has a quote, comma, CR, or
 * LF. Nested values are JSON text, and missing or null values are empty cells. Only own properties
 * are read, so a field named `constructor` never picks up an inherited value.
 */
export function toCsv(rows: Row[], fields: string[]): string {
  if (fields.length === 0) return '';
  const line = (cells: unknown[]) => `${cells.map(csvCell).join(',')}\r\n`;
  return line(fields) + rows.map((r) => line(fields.map((f) => (Object.hasOwn(r, f) ? r[f] : undefined)))).join('');
}

/** Pretty JSON that keeps each row's key order as extracted. */
export function toJson(rows: Row[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/**
 * Appends `incoming` to `existing`. With a dedupe `key`, a row whose key value was already seen is
 * dropped as a duplicate; type matters, so 1 and "1" are different. A row without the key (missing
 * or null) can't be compared, so it is kept and counted in `missingKey`. Inputs are not mutated.
 */
export function mergeRows(
  existing: Row[],
  incoming: Row[],
  key?: string,
): { rows: Row[]; added: number; duplicates: number; missingKey: number } {
  if (!key) return { rows: [...existing, ...incoming], added: incoming.length, duplicates: 0, missingKey: 0 };
  const id = (r: Row) => {
    const v = Object.hasOwn(r, key) ? r[key] : undefined;
    return v === undefined || v === null ? undefined : JSON.stringify([typeof v, v]);
  };
  const seen = new Set(existing.map(id));
  const rows = [...existing];
  let duplicates = 0;
  let missingKey = 0;
  for (const r of incoming) {
    const k = id(r);
    if (k === undefined) missingKey++;
    else if (seen.has(k)) {
      duplicates++;
      continue;
    } else seen.add(k);
    rows.push(r);
  }
  return { rows, added: rows.length - existing.length, duplicates, missingKey };
}
