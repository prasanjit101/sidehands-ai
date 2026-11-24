// Spec §12.2: extension pages forbid eval. zod (inside the AI SDK and its providers) probes `Function('')` once unless it
// is set jitless first; under the extension CSP that probe is reported as a violation even though it is caught. Loading
// the engine must never construct a Function. Own file: zod caches the probe's answer per module instance.
import { expect, test } from 'vitest';

test('loading the engine and its providers never constructs a Function (zod is jitless before any schema is built)', async () => {
  const original = globalThis.Function;
  const calls: string[] = [];
  const record = (args: unknown[]) => calls.push(`Function(${args.map(String).join(', ')}) from ${new Error().stack?.split('\n').slice(3, 6).join(' | ')}`);
  globalThis.Function = new Proxy(original, {
    construct: (target, args) => (record(args), Reflect.construct(target, args)),
    apply: (target, self, args) => (record(args), Reflect.apply(target, self, args)),
  });
  try {
    const { aiSdkEngine } = await import('../../lib/engine/ai-sdk');
    expect(aiSdkEngine.id).toBe('ai-sdk');
  } finally {
    globalThis.Function = original;
  }
  expect(calls).toEqual([]);
}, 30_000);
