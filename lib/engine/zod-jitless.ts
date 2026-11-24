// Imported first by lib/engine/ai-sdk.ts, so it runs before the AI SDK and its providers build any zod schema (ES modules
// evaluate imports in order). zod probes `Function('')` once to pick a faster validator; extension pages forbid eval
// (spec §12.2), so the probe would be caught but still reported as a CSP violation. Jitless, zod never probes.
import { config } from 'zod';

config({ jitless: true });
