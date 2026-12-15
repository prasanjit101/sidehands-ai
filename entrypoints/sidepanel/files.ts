// Files the user attaches to a task or a message (spec §7.7). The sidebar reads them and hands the worker plain
// `Attachment`s; the worker owns the prompt (lib/agent/attachments.ts). Images must be one of the four types the
// engine reads, and text files are inlined, so a PDF or another binary format is refused here rather than sent.
// Pure and DOM-free apart from the browser's `File`, so it runs in a test as well as in the panel.

import { LIMITS } from '../../lib/shared/limits';
import { imagePreview } from '../../lib/shared/image-preview';
import { imageTypeOf } from '../../lib/shared/image-type';
import type { Attachment, ImageMime } from '../../lib/shared/types';

/** Image types the engine accepts, plus the `image/jpg` some systems report for a JPEG. */
const IMAGE_TYPES: Record<string, ImageMime> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
};

/**
 * The type the bytes themselves are (the four signatures the worker checks). The browser's `type` comes from the file
 * extension, so a JPEG named .png or an HTML error page saved as .png would otherwise reach the model as a mismatched
 * image and fail the whole turn; here it is corrected, or refused before the command is sent.
 */

/** Text files by extension: JSON, YAML and friends are not `text/*`, and a browser may leave `type` empty. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'markdown',
  'txt',
  'csv',
  'tsv',
  'json',
  'log',
  'yml',
  'yaml',
  'xml',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'ts',
  'tsx',
  'py',
  'sql',
  'sh',
]);

/** The file input's `accept`: exactly what [detect] reads, so the picker and the checks cannot drift apart. */
export const ATTACHMENT_ACCEPT = [...Object.keys(IMAGE_TYPES), ...[...TEXT_EXTENSIONS].map((ext) => `.${ext}`)].join(',');

type Detected = { kind: 'image'; mimeType: ImageMime } | { kind: 'text'; mimeType: string };

interface AttachmentOptions {
  /** False for a text-only model: an image cannot be read, so it is refused with a message saying so. */
  imageCapable: boolean;
  /** Files already attached to this message; they count toward the count and size limits. */
  existing?: readonly Attachment[];
}

/**
 * The attachments for one message: `existing` plus what could be read from `files`, and one message per file that was
 * refused. A file never throws; a limit stops the rest of the selection and says so once.
 */
export async function readAttachments(
  files: readonly File[],
  opts: AttachmentOptions,
): Promise<{ attachments: Attachment[]; errors: string[] }> {
  const attachments: Attachment[] = [...(opts.existing ?? [])];
  const errors: string[] = [];
  let imageBytes = attachments.reduce((sum, f) => (f.kind === 'image' ? sum + base64Bytes(f.data) : sum), 0);
  let textChars = attachments.reduce((sum, f) => (f.kind === 'text' ? sum + f.data.length : sum), 0);

  for (const file of files) {
    if (attachments.length >= LIMITS.attachmentFilesMax) {
      errors.push(`Attach up to ${LIMITS.attachmentFilesMax} files at a time.`);
      break;
    }
    // The worker refuses the whole command for a name it cannot store, so an over-long one is refused here instead.
    if (file.name.length > LIMITS.attachmentNameMax) {
      errors.push(`A file name can be up to ${LIMITS.attachmentNameMax} characters.`);
      continue;
    }
    const detected = detect(file);
    if (!detected) {
      errors.push(`${file.name}: Only images and text files can be attached.`);
      continue;
    }
    // An empty file cannot become a non-empty attachment, and the worker would refuse the whole command.
    if (file.size === 0) {
      errors.push(`${file.name}: This file is empty.`);
      continue;
    }
    if (detected.kind === 'image') {
      if (!opts.imageCapable) {
        errors.push(`${file.name}: This model cannot read images; attach text files or choose an image-capable model.`);
        continue;
      }
      if (file.size > LIMITS.attachmentImageBytes) {
        errors.push(`${file.name}: An image can be up to ${megabytes(LIMITS.attachmentImageBytes)}.`);
        continue;
      }
      const bytes = await read(file, 'arrayBuffer');
      if (!bytes) {
        errors.push(`${file.name}: This file couldn't be read.`);
        continue;
      }
      const view = new Uint8Array(bytes);
      const actual = imageTypeOf(view);
      if (!actual) {
        errors.push(`${file.name}: That isn't a PNG, JPEG, GIF or WebP image.`);
        continue;
      }
      if (imageBytes + view.byteLength > LIMITS.attachmentImagesBytes) {
        errors.push(`Images can total ${megabytes(LIMITS.attachmentImagesBytes)} per message.`);
        break;
      }
      imageBytes += view.byteLength;
      attachments.push({ kind: 'image', name: file.name, mimeType: actual, data: base64(view) });
      continue;
    }
    // UTF-8 never uses more than four bytes per character, so a larger file cannot fit the character limit.
    if (file.size > LIMITS.attachmentTextChars * 4) {
      errors.push(`${file.name}: A text file can be up to ${LIMITS.attachmentTextChars.toLocaleString('en-US')} characters.`);
      continue;
    }
    const text = await read(file, 'text');
    if (text === null) {
      errors.push(`${file.name}: This file couldn't be read.`);
      continue;
    }
    // A file of only a byte-order mark decodes to nothing: the worker requires non-empty text.
    if (text.length === 0) {
      errors.push(`${file.name}: This file is empty.`);
      continue;
    }
    if (text.length > LIMITS.attachmentTextChars) {
      errors.push(`${file.name}: A text file can be up to ${LIMITS.attachmentTextChars.toLocaleString('en-US')} characters.`);
      continue;
    }
    if (textChars + text.length > LIMITS.attachmentTextTotalChars) {
      errors.push(`Text files can total ${LIMITS.attachmentTextTotalChars.toLocaleString('en-US')} characters per message.`);
      break;
    }
    textChars += text.length;
    attachments.push({ kind: 'text', name: file.name, mimeType: detected.mimeType, data: text });
  }

  return { attachments, errors };
}

/** How wide a card's preview is drawn: enough for a 96 px card on a 2× screen. */
const THUMB_MAX_PX = 240;

/**
 * A small JPEG preview of an image attachment, for its card in the conversation (spec §7.7). The worker keeps this in the
 * activity entry instead of the image, so a stored conversation stays small. Undefined when the picture cannot be drawn;
 * the card then shows an icon. Needs a canvas, so it is not called by [readAttachments].
 */
export function thumbnailOf(data: string, mimeType: ImageMime): Promise<string | undefined> {
  return imagePreview(data, mimeType, { maxPx: THUMB_MAX_PX, quality: 0.7, maxChars: LIMITS.attachmentThumbChars });
}

/** The same attachments with a preview drawn for each image that does not have one yet, one at a time so a multi-image
 *  selection does not decode every bitmap at once. */
export async function withThumbs(files: readonly Attachment[]): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const f of files) out.push(f.kind === 'image' && !f.thumb ? { ...f, thumb: await thumbnailOf(f.data, f.mimeType) } : f);
  return out;
}

/** An image by its MIME type; a text file by `text/*` or one of the known extensions; anything else is refused. */
function detect(file: File): Detected | null {
  const type = file.type.toLowerCase();
  const image = IMAGE_TYPES[type];
  if (image) return { kind: 'image', mimeType: image };
  if (type.startsWith('text/')) return { kind: 'text', mimeType: type };
  const dot = file.name.lastIndexOf('.');
  const extension = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : '';
  if (!dot || !TEXT_EXTENSIONS.has(extension)) return null;
  return { kind: 'text', mimeType: type || 'text/plain' };
}

/** Canonical base64 (no `data:` prefix), built in chunks: spreading megabytes into `fromCharCode` overflows the stack. */
function base64(view: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) {
    binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/** A file read that can fail (moved, deleted, or locked since the picker closed) without throwing out of the panel. */
async function read(file: File, as: 'arrayBuffer'): Promise<ArrayBuffer | null>;
async function read(file: File, as: 'text'): Promise<string | null>;
async function read(file: File, as: 'arrayBuffer' | 'text'): Promise<ArrayBuffer | string | null> {
  try {
    return as === 'text' ? await file.text() : await file.arrayBuffer();
  } catch {
    return null;
  }
}

/** Raw bytes of canonical base64, from its length: an already-attached image is only held as encoded text. */
function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function megabytes(bytes: number): string {
  return `${Math.round((bytes / 1_000_000) * 10) / 10} MB`;
}
