// String-to-code indicator for the Phase 0 item 12 scan (spec §12.2, §17). Kept out of phase0.spec.ts
// so tests/unit/dynamic-code.test.ts can pin what it catches.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Code generated from strings: Function(...) with or without `new`, Reflect.construct(Function, ...),
 * fn.constructor('...'), direct/indirect/member/computed eval, and string timers. An indicator only
 * (obfuscated code can evade it); the runtime CSP checks in P12 are the enforcement.
 *
 * `eval` followed by `:`, bare or quoted, is an object key or a case label, not a call: WebAuthn's PRF extension option
 * is literally `{ prf: { eval: { first: salt } } }`, and @ungap/structured-clone refuses ``case `eval`:`` when it
 * deserializes. Flagging either would make the scan cry wolf on correct code.
 */
export const DYNAMIC_CODE =
  /(?<![\w$])Function\s*\(|\bReflect\.construct\s*\(\s*Function\b|\.constructor\s*\(\s*["'`]|(?<![\w$'"`-])eval(?![\w$'"`-])(?!\s*:)|["'`]eval["'`](?!\s*:)|\bset(?:Timeout|Interval)\s*\(\s*["'`]/;

/** zod's minified eval probe, skipped when `jitless` is set (lib/engine/ai-sdk.ts sets it before any use). */
export const ZOD_JIT_PROBE = /if\(\w+\.jitless\|\|[^;{}]{0,120}\)return!1;try\{return Function\(``\),!0\}catch\{return!1\}/g;

/** JavaScript files (.js, .mjs, .cjs) under `dir`, recursively, whose source matches DYNAMIC_CODE once `allowed` is removed. */
export function dynamicCodeIn(dir: string, allowed?: RegExp): string[] {
  const hits: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?js$/.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    const source = readFileSync(file, 'utf8');
    if (DYNAMIC_CODE.test(allowed ? source.replace(allowed, '') : source)) hits.push(file);
  }
  return hits;
}
