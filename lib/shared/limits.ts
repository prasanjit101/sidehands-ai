// Host-owned limits (spec §9.5.4, §9.6, §11.3). Initial targets; tune from prototype measurements.

export const LIMITS = {
  // Run budgets (spec §11.3)
  runDurationMs: 30 * 60_000,
  modelRequestsPerRun: 150,
  actionsPerRun: 300,
  identicalActionRepeats: 4,
  consecutiveFailures: 6,
  // Compaction between steps and automatic continues (spec §7.2, §11.3).
  /** Compact once a request holds this share of the model's window, and never more tokens than the cap. */
  compactContextShare: 0.4,
  compactContextMaxTokens: 400_000,
  /** The window assumed for a model that states none. */
  unknownContextWindow: 200_000,
  /** With progress, the limits above restart once this share of any of them is used. */
  limitContinueShare: 0.8,
  continuesPerMessage: 10,
  progressNoteChars: 400,
  waitForMaxMs: 30_000,
  /** `click` with `text`: the longest text, and the most elements of a region that are searched. */
  clickTextMaxChars: 200,
  clickTextMaxElements: 20_000,
  navigationTimeoutMs: 30_000,
  /** Helper tabs open at once (spec §3.7). */
  helperTabs: 5,

  // Observation bounds (spec §9.1)
  snapshotMaxChars: 24_000,
  extractMaxChars: 16_000,
  consoleEntries: 100,
  screenshotMaxBytes: 3_500_000,
  /** Backstop for one tool outcome as the model reads it (JSON text, images aside). Above every bound in this file. */
  toolResultMaxChars: 160_000,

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
  /** Batches (pages) per dataset: a scraping job stops here (spec §9.5.5 "configured page limits"). */
  datasetBatchesMax: 200,
  /** Datasets one run may create (spec §11.3 storage growth). */
  datasetsPerRun: 20,
  datasetPageMax: 200,

  // WebMCP (spec §9.6)
  pageToolsFirstClass: 20,
  pageToolDescriptionBytes: 1024,
  pageToolSchemaBytes: 8 * 1024,
  webmcpCallDeadlineMs: 30_000,
  webmcpResultMaxBytes: 64 * 1024,

  /** A task, follow-up, steering or guidance message. */
  messageMax: 20_000,
  // Record and repeat. The steps and the instruction with them fit the task text the agent always keeps (section 3).
  recordedStepsMax: 4_500,
  recordedNameMax: 80,
  recordedValueMax: 200,
  /** One message from the page listener; a longer one is dropped. */
  recordedMessageMax: 10_000,
  /** How long the model has to tidy the steps before the recorded ones stay (section 2). */
  tidyTimeoutMs: 20_000,
  /** A recorded message as each new conversation of its session gets it in full (section 5, Resume). */
  routineMax: 6_000,
  /** The first-entry check pauses a report with more than this many entries left (section 5). */
  firstCheckMinLeft: 3,
  /** Its backstop: browser actions without a report before the next one waits on the same card. */
  firstCheckActions: 30,

  // Attachments: bounded so a prompt's images stay under providers' per-image and request size limits, with room for the
  // prompt text itself.
  attachmentFilesMax: 8,
  attachmentImageBytes: 3_500_000,
  attachmentImagesBytes: 4_500_000,
  attachmentTextChars: 40_000,
  attachmentTextTotalChars: 80_000,
  attachmentNameMax: 120,
  /** A card preview of an attached image, kept in the activity log for display (never sent to a model). */
  attachmentThumbChars: 64_000,
  /** A screenshot kept for its card in the conversation, as a card-sized JPEG; larger than this, the row has no picture. */
  activityShotChars: 200_000,

  // Retention (spec §9.5.5, §11.3 storage growth, §13): sessions that are not running and untouched this long are
  // deleted at startup, unless they are the current session of an open tab in this browser lifetime.
  historyRetentionMs: 30 * 24 * 60 * 60_000,

  // UI/persistence batching (spec §7.4)
  activityFlushMs: 250,
  activityInState: 200,

  // Gateway transport
  gatewayRequestTimeoutMs: 120_000,
  /** Longest silence in a streamed Gateway response before it is treated as stalled (spec §11.3, A21). */
  gatewayIdleTimeoutMs: 60_000,
} as const;

/** The recovery summary a new conversation gets (spec §11.2). */
export const RECOVERY_MAX_CHARS = 5_000;

/** The only network destination the extension contacts (spec §13). */
export const GATEWAY_ORIGIN = 'https://ai-gateway.vercel.sh';

/**
 * Native sidebar close that cannot be classified (spec §4.1). 'pause' is the decided fallback;
 * flip to 'stop' only after Phase 0 shows close vs. tab-switch is reliably distinguishable.
 */
export const UNCLASSIFIED_PANEL_CLOSE: 'pause' | 'stop' = 'pause';
