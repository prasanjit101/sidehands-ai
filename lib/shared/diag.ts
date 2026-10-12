// Local, redacted diagnostics (spec §15). In-memory ring; the controller persists/exports it.
// Never pass credentials, field values, or page content here.

export interface DiagEntry {
  at: number;
  kind: string;
  data?: Record<string, unknown>;
}

const MAX = 2_000;
const ring: DiagEntry[] = [];

export function diag(kind: string, data?: Record<string, unknown>): void {
  ring.push({ at: Date.now(), kind, data });
  if (ring.length > MAX) ring.splice(0, ring.length - MAX);
}

export function diagSnapshot(): DiagEntry[] {
  return ring.slice();
}
