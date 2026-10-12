import { describe, expect, test } from 'vitest';
import { inferFields, mergeRows, normalizeRecords, toCsv, toJson } from '../../lib/data/export';

describe('toCsv', () => {
  test('writes RFC 4180 with CRLF, quoting quotes, commas, and line breaks', () => {
    const csv = toCsv(
      [
        { name: 'Plain', note: 'say "hi"' },
        { name: 'a,b', note: 'line1\nline2' },
        { name: 'cr\rhere', note: '' },
      ],
      ['name', 'note'],
    );
    expect(csv).toBe('name,note\r\nPlain,"say ""hi"""\r\n"a,b","line1\nline2"\r\n"cr\rhere",\r\n');
  });

  test('missing and null are empty cells; nested values are JSON; numbers and booleans are plain', () => {
    const csv = toCsv([{ a: null, n: -5, ok: false, tags: ['x', 'y'], o: { k: 1 } }, {}], ['a', 'n', 'ok', 'tags', 'o']);
    expect(csv).toBe('a,n,ok,tags,o\r\n,-5,false,"[""x"",""y""]","{""k"":1}"\r\n,,,,\r\n');
  });

  test('guards string cells and headers that a spreadsheet would run as formulas', () => {
    const rows = [{ v: '=HYPERLINK("http://evil")' }, { v: '+1' }, { v: '-2+3' }, { v: '@SUM(A1)' }, { v: '\tx' }, { v: '\rx' }, { v: 'safe=1' }];
    const lines = toCsv(rows, ['v']).split('\r\n');
    expect(lines.slice(1, -1)).toEqual([`"'=HYPERLINK(""http://evil"")"`, "'+1", "'-2+3", "'@SUM(A1)", "'\tx", `"'\rx"`, 'safe=1']);
    expect(toCsv([{ '=cmd': 1 }], ['=cmd'])).toBe("'=cmd\r\n1\r\n");
  });

  test('reads own properties only, never inherited ones', () => {
    expect(toCsv([{ a: 1 }], ['constructor', 'toString', 'a'])).toBe('constructor,toString,a\r\n,,1\r\n');
  });

  test('no fields gives an empty file', () => {
    expect(toCsv([{ a: 1 }], [])).toBe('');
  });
});

describe('toJson', () => {
  test('pretty-prints rows and keeps each row’s key order', () => {
    const rows = [{ b: 1, a: 'x' }];
    const json = toJson(rows);
    expect(json).toBe('[\n  {\n    "b": 1,\n    "a": "x"\n  }\n]\n');
    expect(JSON.parse(json)).toEqual(rows);
  });
});

describe('inferFields', () => {
  test('unions keys in first-seen order', () => {
    expect(inferFields([{ b: 1, a: 2 }, { c: 3, a: 4 }, {}])).toEqual(['b', 'a', 'c']);
  });

  test('is bounded', () => {
    const wide = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`f${i}`, i]));
    expect(inferFields([wide])).toHaveLength(500);
  });
});

describe('mergeRows', () => {
  test('without a key, appends everything', () => {
    expect(mergeRows([{ id: 1 }], [{ id: 1 }, { id: 2 }])).toEqual({ rows: [{ id: 1 }, { id: 1 }, { id: 2 }], added: 2, duplicates: 0, missingKey: 0 });
  });

  test('dedupes by key across batches and within a batch; keeps rows missing the key', () => {
    const existing = [{ id: 'a' }, { id: 'b' }];
    const incoming = [{ id: 'b' }, { id: 'c' }, { id: 'c' }, { title: 'no id' }, { id: null }];
    const r = mergeRows(existing, incoming, 'id');
    expect(r.rows).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { title: 'no id' }, { id: null }]);
    expect(r).toMatchObject({ added: 3, duplicates: 2, missingKey: 2 });
  });

  test('key comparison is type-sensitive and does not mutate inputs', () => {
    const existing = [{ id: 1 }];
    const incoming = [{ id: '1' }, { id: 1 }];
    const r = mergeRows(existing, incoming, 'id');
    expect(r.rows).toEqual([{ id: 1 }, { id: '1' }]);
    expect(r.duplicates).toBe(1);
    expect(existing).toEqual([{ id: 1 }]);
  });
});

describe('normalizeRecords', () => {
  test('keeps plain objects, wraps other JSON values, and invents no fields', () => {
    const r = normalizeRecords([{ title: 'A', price: undefined }, 'text', 3, null, [1, undefined], undefined]);
    expect(r).toEqual({ rows: [{ title: 'A' }, { value: 'text' }, { value: 3 }, { value: null }, { value: [1, null] }, {}] });
    expect('rows' in r && Object.hasOwn(r.rows[0]!, 'price')).toBe(false);
  });

  test('maps NaN and Infinity to null, as JSON does', () => {
    expect(normalizeRecords([{ n: Number.NaN, i: Infinity }])).toEqual({ rows: [{ n: null, i: null }] });
  });

  test('rejects non-arrays, functions, symbols, bigints, and non-plain objects', () => {
    expect(normalizeRecords({ a: 1 })).toHaveProperty('error');
    expect(normalizeRecords([{ f: () => 1 }])).toHaveProperty('error');
    expect(normalizeRecords([{ s: Symbol('x') }])).toHaveProperty('error');
    expect(normalizeRecords([{ b: 10n }])).toHaveProperty('error');
    expect(normalizeRecords([{ d: new Date(0) }])).toHaveProperty('error');
    expect(normalizeRecords([new Map()])).toHaveProperty('error');
  });

  test('rejects cycles quickly, even with fan-out', () => {
    const a: Record<string, unknown> = {};
    a.x = a;
    a.y = a;
    a.z = a;
    const started = Date.now();
    expect(normalizeRecords([a])).toEqual({ error: expect.stringContaining('circular') });
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('a "__proto__" key stays plain data and pollutes nothing', () => {
    const r = normalizeRecords(JSON.parse('[{"__proto__": {"polluted": true}, "ok": 1}]'));
    expect('rows' in r).toBe(true);
    const row = (r as { rows: Record<string, unknown>[] }).rows[0]!;
    expect(Object.hasOwn(row, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('returns copies, not the caller’s objects', () => {
    const input = [{ nested: { a: 1 } }];
    const r = normalizeRecords(input) as { rows: Record<string, unknown>[] };
    (input[0]!.nested as { a: number }).a = 2;
    expect(r.rows[0]).toEqual({ nested: { a: 1 } });
  });
});
