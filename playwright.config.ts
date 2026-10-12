import { defineConfig } from '@playwright/test';

// E2E: unpacked extension + deterministic fixture pages (spec §12.4, §16.1). See tests/e2e/README.md.
// One worker: tests share one Chromium per project and the extension allows one running task (spec §2.1).
export default defineConfig<object, { webmcp: boolean }>({
  testDir: 'tests/e2e',
  outputDir: '.output/e2e-results',
  globalSetup: './tests/e2e/fixture-server.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 5_000 },
  reporter: [['list'], ['json', { outputFile: '.output/e2e-results/report.json' }]],
  projects: [
    // WebMCP testing flag off unless WEBMCP=1.
    { name: 'default' },
    // Same Chromium with chrome://flags/#enable-webmcp-testing on; runs only @webmcp tests (spec §16.1: flag on and off).
    { name: 'webmcp-flag', use: { webmcp: true }, grep: /@webmcp/ },
  ],
});
