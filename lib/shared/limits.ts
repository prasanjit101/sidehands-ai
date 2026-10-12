// Host-owned limits (spec §9.5.4, §9.6, §11.3). Initial targets; tune from prototype measurements.

export const LIMITS = {
  // Run budgets (spec §11.3)
  runDurationMs: 30 * 60_000,
  modelRequestsPerRun: 150,
  actionsPerRun: 300,
  identicalActionRepeats: 4,
  consecutiveFailures: 6,
  waitForMaxMs: 30_000,
  navigationTimeoutMs: 30_000,

  // Observation bounds (spec §9.1)
  snapshotMaxChars: 24_000,
  extractMaxChars: 16_000,
  consoleEntries: 100,
  screenshotMaxBytes: 3_500_000,

  // Scripts (spec §9.5.4)
  scriptSourceMaxBytes: 32 * 1024,
  extractDeadlineMs: 250,
  extractDeadlineCeilingMs: 1_000,
  actionDeadlineMs: 2_000,
  actionDeadlineCeilingMs: 10_000,
  batchRecordsDefault: 500,
  batchRecordsCeiling: 2_000,
  batchMaxBytes: 1024 * 1024,
  modelPreviewMaxBytes: 8 * 1024,
  datasetRowsMax: 20_000,
  datasetPageMax: 200,

  // WebMCP (spec §9.6)
  pageToolsFirstClass: 20,
  pageToolDescriptionBytes: 1024,
  pageToolSchemaBytes: 8 * 1024,
  webmcpCallDeadlineMs: 30_000,
  webmcpResultMaxBytes: 64 * 1024,

  // Credentials (spec §13.1)
  pbkdf2Iterations: 600_000,

  // UI/persistence batching (spec §7.4)
  activityFlushMs: 250,
  activityInState: 200,

  // Gateway transport
  gatewayRequestTimeoutMs: 120_000,
} as const;

/** The only network destination the extension contacts (spec §13). */
export const GATEWAY_ORIGIN = 'https://ai-gateway.vercel.sh';

/**
 * Native sidebar close that cannot be classified (spec §4.1). 'pause' is the decided fallback;
 * flip to 'stop' only after Phase 0 shows close vs. tab-switch is reliably distinguishable.
 */
export const UNCLASSIFIED_PANEL_CLOSE: 'pause' | 'stop' = 'pause';
