// The Phase 0 item 12 string-to-code indicator (tests/e2e/dynamic-code.ts, spec §12.2). Regression for
// the review finding that it missed bare Function(...) and indirect/member/computed eval.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { DYNAMIC_CODE, dynamicCodeIn, ZOD_JIT_PROBE } from '../e2e/dynamic-code';

test.each([
  'new Function("a", "return a")',
  'Function("return this")()',
  'globalThis.Function("x")',
  'Reflect.construct(Function, ["return 1"])',
  '(function(){}).constructor("return this")()',
  'eval(x)',
  '(0, eval)("this")',
  '(0,eval)(src)',
  'globalThis.eval(x)',
  'window["eval"](x)',
  "self['eval'](x)",
  'setTimeout("alert(1)", 0)',
  'setInterval(`tick()`, 10)',
])('flags %s', (code) => {
  expect(DYNAMIC_CODE.test(code)).toBe(true);
});

test.each([
  'isFunction(x)',
  'x instanceof Function',
  'typeof f === "function"',
  'AsyncFunction.prototype',
  'el.evaluate(x)',
  'retrieval(x)',
  "script-src 'self' 'wasm-unsafe-eval'",
  'new this.constructor(x)',
  'setTimeout(() => {}, 0)',
  'setTimeout(fn, 0)',
  // WebAuthn's PRF option is an object key named eval, not a call (a false positive that failed P12).
  'extensions:{prf:{eval:{first:salt}}}',
  'prf: { eval: { first } }',
  // A string "eval" followed by ":" is a case label or a key, never a call. @ungap/structured-clone (via react-markdown)
  // refuses to deserialize these names; flagging its guard failed P12 (regression).
  'switch(e){case`Function`:case`eval`:case`setTimeout`:throw TypeError(`unable to deserialize ${e}`)}',
  "case 'eval': return null",
  '{ "eval": 1 }',
])('does not flag %s', (code) => {
  expect(DYNAMIC_CODE.test(code)).toBe(false);
});

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

test('dynamicCodeIn reports only JavaScript files that match, recursively', () => {
  dir = mkdtempSync(join(tmpdir(), 'sidehands-dyncode-'));
  mkdirSync(join(dir, 'chunks'));
  writeFileSync(join(dir, 'clean.js'), 'export const f = (x) => x instanceof Function;');
  writeFileSync(join(dir, 'chunks', 'dep.mjs'), 'export const g = () => (0, eval)("this");');
  writeFileSync(join(dir, 'legacy.cjs'), 'module.exports = Function("return this")();');
  writeFileSync(join(dir, 'notes.txt'), 'eval(x)');
  expect(dynamicCodeIn(dir).sort()).toEqual([join(dir, 'chunks', 'dep.mjs'), join(dir, 'legacy.cjs')]);
});

test("only zod's jitless-guarded probe is allowed; any other Function call in the same file is still reported", () => {
  dir = mkdtempSync(join(tmpdir(), 'sidehands-dyncode-'));
  const probe = 'const a=v(()=>{if(Ii.jitless||typeof navigator<`u`&&navigator?.userAgent?.includes(`Cloudflare`))return!1;try{return Function(``),!0}catch{return!1}});';
  writeFileSync(join(dir, 'zod.js'), probe);
  writeFileSync(join(dir, 'zod-and-more.js'), `${probe} export const x = Function("return this")();`);
  writeFileSync(join(dir, 'unguarded.js'), 'try{return Function(``),!0}catch{return!1}');
  expect(dynamicCodeIn(dir, ZOD_JIT_PROBE).sort()).toEqual([join(dir, 'unguarded.js'), join(dir, 'zod-and-more.js')]);
  expect(dynamicCodeIn(dir).sort()).toHaveLength(3);
});
