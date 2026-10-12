// Opt-in live provider checks: `pnpm test:live` (tests/live; docs/implementation/providers.md). Never part of `pnpm test`.
import { defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';

export default defineConfig({
  plugins: [WxtVitest()],
  test: { include: ['tests/live/**/*.live.test.ts'] },
});
