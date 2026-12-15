// A small copy of an image, drawn once for display (spec §7.7): the card preview of an attached image, and the
// screenshot card in the conversation. OffscreenCanvas works in the worker and in the panel alike, so one
// implementation serves both.
//
// Display only. The bytes of an attachment never leave the prompt, and the bytes stored in the activity log are
// this preview — never the screenshot itself — so a state push or a stored conversation costs what a card costs,
// not what an image costs.

/** A `data:image/jpeg;base64,…` copy no larger than `maxPx` on its long edge, or undefined when it cannot be drawn. */
export async function imagePreview(
  data: string,
  mimeType: string,
  opts: { maxPx: number; quality: number; maxChars: number },
): Promise<string | undefined> {
  try {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const bitmap = await boundedBitmap(new Blob([bytes], { type: mimeType }), opts.maxPx);
    let blob: Blob;
    try {
      const scale = Math.min(1, opts.maxPx / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)),
      );
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: opts.quality });
    } finally {
      bitmap.close();
    }
    const url = `data:image/jpeg;base64,${base64(new Uint8Array(await blob.arrayBuffer()))}`;
    return url.length <= opts.maxChars ? url : undefined;
  } catch {
    // No canvas, no decoder, or an image the decoder refuses: the card shows its kind instead of the picture.
    return undefined;
  }
}

/** Decode at the target size, not full resolution: a compressed bomb can otherwise decode to hundreds of MB. One edge
 *  is resized first, then the other if that pass was still too tall; createImageBitmap preserves the aspect ratio. */
async function boundedBitmap(blob: Blob, maxPx: number): Promise<ImageBitmap> {
  const first = await createImageBitmap(blob, { resizeWidth: maxPx, resizeQuality: 'high' });
  if (first.width <= maxPx && first.height <= maxPx) return first;
  first.close();
  const second = await createImageBitmap(blob, { resizeHeight: maxPx, resizeQuality: 'high' });
  if (second.width <= maxPx && second.height <= maxPx) return second;
  second.close();
  // Only reachable if a browser ignored the resize hint: draw one bounded square rather than keep a huge bitmap.
  return createImageBitmap(blob, { resizeWidth: maxPx, resizeHeight: maxPx, resizeQuality: 'high' });
}

/** Canonical base64, built in chunks: spreading megabytes into `fromCharCode` overflows the stack. */
function base64(view: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) {
    binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}
