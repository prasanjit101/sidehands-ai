// The image type a byte sequence is, by the same signatures libfx checks (node_modules/libfx/engine.js).
// Both the sidebar (before sending) and the worker (on the command) use this, so a mislabelled image is caught
// where it is cheap: a mismatch would otherwise make libfx refuse the whole prompt mid-turn.

import type { ImageMime } from './types';

export function imageTypeOf(bytes: Uint8Array): ImageMime | null {
  const starts = (at: number, signature: readonly number[]) => signature.every((b, i) => bytes[at + i] === b);
  if (starts(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts(0, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (starts(0, [0x52, 0x49, 0x46, 0x46]) && starts(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  return null;
}
