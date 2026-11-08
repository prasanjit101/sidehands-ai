// Files the user attaches in the sidebar (entrypoints/sidepanel/files.ts, spec §7.7): which files become
// attachments, which are refused with which message, and how the limits behave. Real `File` objects, read the
// way the panel reads them.
import { describe, expect, test } from 'vitest';
import { ATTACHMENT_ACCEPT, readAttachments } from '../../entrypoints/sidepanel/files';
import { LIMITS } from '../../lib/shared/limits';
import type { Attachment } from '../../lib/shared/types';

const opts = { imageCapable: true };

/** A PNG header plus a few bytes: enough to prove the bytes round-trip through base64. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('readAttachments', () => {
  test('a markdown file becomes a text attachment with its text', async () => {
    const file = new File(['# Plan\n- one\n- two'], 'plan.md', { type: 'text/markdown' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(errors).toEqual([]);
    expect(attachments).toEqual([{ kind: 'text', name: 'plan.md', mimeType: 'text/markdown', data: '# Plan\n- one\n- two' }]);
  });

  test('an extension-less MIME type still reads as text when the extension is known', async () => {
    // Browsers report nothing for some files, and JSON is not text/* even when they do.
    const blank = new File(['{"a":1}'], 'data.json', { type: '' });
    const json = new File(['{"a":1}'], 'data.json', { type: 'application/json' });
    const { attachments, errors } = await readAttachments([blank, json], opts);
    expect(errors).toEqual([]);
    expect(attachments).toEqual([
      { kind: 'text', name: 'data.json', mimeType: 'text/plain', data: '{"a":1}' },
      { kind: 'text', name: 'data.json', mimeType: 'application/json', data: '{"a":1}' },
    ]);
  });

  test('a PNG becomes an image attachment with canonical base64 and no data: prefix', async () => {
    const file = new File([PNG_BYTES], 'shot.png', { type: 'image/png' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(errors).toEqual([]);
    const image = attachments[0] as Extract<Attachment, { kind: 'image' }>;
    expect(image.kind).toBe('image');
    expect(image.mimeType).toBe('image/png');
    expect(image.data).toBe('iVBORw0KGgo=');
    expect(image.data).not.toContain('data:');
    expect([...atob(image.data)].map((c) => c.charCodeAt(0))).toEqual([...PNG_BYTES]);
  });

  test('a JPEG reported as image/jpg is stored as image/jpeg', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const file = new File([jpeg], 'photo.jpg', { type: 'image/jpg' });
    const { attachments } = await readAttachments([file], opts);
    expect(attachments[0]).toMatchObject({ kind: 'image', mimeType: 'image/jpeg' });
  });

  test('the bytes decide the image type, not the extension', async () => {
    // A PNG saved as .jpg: libfx refuses bytes that are not their declared type, so the panel corrects it.
    const file = new File([PNG_BYTES], 'shot.jpg', { type: 'image/jpeg' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(errors).toEqual([]);
    expect(attachments[0]).toMatchObject({ kind: 'image', mimeType: 'image/png' });
  });

  test('GIF and WebP are recognised by their bytes, and a RIFF file without WEBP is not an image', async () => {
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const riff = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
    const { attachments, errors } = await readAttachments(
      [new File([gif], 'a.gif', { type: 'image/gif' }), new File([webp], 'b.webp', { type: 'image/webp' })],
      opts,
    );
    expect(errors).toEqual([]);
    expect(attachments.map((a) => a.mimeType)).toEqual(['image/gif', 'image/webp']);

    const refused = await readAttachments([new File([riff], 'c.webp', { type: 'image/webp' })], opts);
    expect(refused.attachments).toEqual([]);
    expect(refused.errors).toEqual(["c.webp: That isn't a PNG, JPEG, GIF or WebP image."]);
  });

  test('a file that is not an image is refused even when it is named .png', async () => {
    const file = new File(['<html>not an image</html>'], 'shot.png', { type: 'image/png' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(["shot.png: That isn't a PNG, JPEG, GIF or WebP image."]);
  });

  test('an empty file is refused before it can make the command invalid', async () => {
    const text = new File([], 'empty.md', { type: 'text/markdown' });
    const image = new File([], 'empty.png', { type: 'image/png' });
    const { attachments, errors } = await readAttachments([text, image], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(['empty.md: This file is empty.', 'empty.png: This file is empty.']);
  });

  test('a file of only a byte-order mark decodes to nothing and is refused', async () => {
    // Some editors write a BOM; the browser strips it, leaving empty text the worker would refuse.
    const file = new File(['\uFEFF'], 'bom.md', { type: 'text/markdown' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(['bom.md: This file is empty.']);
  });

  test('a file that cannot be read is a message, not a thrown error', async () => {
    const gone = { name: 'gone.png', type: 'image/png', size: 8, arrayBuffer: async () => Promise.reject(new Error('moved')) };
    const { attachments, errors } = await readAttachments([gone as unknown as File], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(["gone.png: This file couldn't be read."]);
  });

  test('a PDF is refused, with nothing added', async () => {
    const file = new File(['%PDF-1.7'], 'invoice.pdf', { type: 'application/pdf' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(['invoice.pdf: Only images and text files can be attached.']);
  });

  test('an unsupported extension is refused', async () => {
    const file = new File(['PK\u0003\u0004'], 'archive.zip', { type: 'application/zip' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(['archive.zip: Only images and text files can be attached.']);
  });

  test('an image is refused when the model cannot read images', async () => {
    const file = new File([PNG_BYTES], 'shot.png', { type: 'image/png' });
    const { attachments, errors } = await readAttachments([file], { imageCapable: false });
    expect(attachments).toEqual([]);
    expect(errors).toEqual([
      'shot.png: This model cannot read images; attach text files or choose an image-capable model.',
    ]);
  });

  test('a text-only model still takes a text file', async () => {
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const { attachments, errors } = await readAttachments([file], { imageCapable: false });
    expect(errors).toEqual([]);
    expect(attachments).toHaveLength(1);
  });

  test('an image over the per-image limit is refused', async () => {
    const file = new File([new Uint8Array(LIMITS.attachmentImageBytes + 1)], 'huge.png', { type: 'image/png' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(['huge.png: An image can be up to 3.5 MB.']);
  });

  test('a text file over the per-file limit is refused', async () => {
    const file = new File(['x'.repeat(LIMITS.attachmentTextChars + 1)], 'long.txt', { type: 'text/plain' });
    const { attachments, errors } = await readAttachments([file], opts);
    expect(attachments).toEqual([]);
    expect(errors).toEqual(['long.txt: A text file can be up to 40,000 characters.']);
  });

  test('more files than the count limit stops at the limit, with one message', async () => {
    const files = Array.from({ length: LIMITS.attachmentFilesMax + 1 }, (_, i) =>
      new File([`file ${i}`], `note-${i}.txt`, { type: 'text/plain' }),
    );
    const { attachments, errors } = await readAttachments(files, opts);
    expect(attachments).toHaveLength(LIMITS.attachmentFilesMax);
    expect(errors).toEqual([`Attach up to ${LIMITS.attachmentFilesMax} files at a time.`]);
  });

  test('files already attached count toward the count limit', async () => {
    const existing: Attachment[] = Array.from({ length: LIMITS.attachmentFilesMax }, (_, i) => ({
      kind: 'text',
      name: `note-${i}.txt`,
      mimeType: 'text/plain',
      data: 'x',
    }));
    const { attachments, errors } = await readAttachments([new File(['y'], 'extra.txt', { type: 'text/plain' })], {
      ...opts,
      existing,
    });
    expect(attachments).toHaveLength(LIMITS.attachmentFilesMax);
    expect(errors).toEqual([`Attach up to ${LIMITS.attachmentFilesMax} files at a time.`]);
  });

  test('files already attached count toward the text total', async () => {
    const existing: Attachment[] = [
      { kind: 'text', name: 'big.txt', mimeType: 'text/plain', data: 'x'.repeat(LIMITS.attachmentTextTotalChars) },
    ];
    const { attachments, errors } = await readAttachments([new File(['y'], 'extra.txt', { type: 'text/plain' })], {
      ...opts,
      existing,
    });
    expect(attachments).toEqual(existing);
    expect(errors).toEqual(['Text files can total 80,000 characters per message.']);
  });

  test('an already-attached image counts toward the images total', async () => {
    // 6 MB of base64 is 4.5 MB of image data: one more image cannot fit.
    const existing: Attachment[] = [
      { kind: 'image', name: 'wide.png', mimeType: 'image/png', data: 'A'.repeat(6_000_000) },
    ];
    const { attachments, errors } = await readAttachments([new File([PNG_BYTES], 'shot.png', { type: 'image/png' })], {
      ...opts,
      existing,
    });
    expect(attachments).toEqual(existing);
    expect(errors).toEqual(['Images can total 4.5 MB per message.']);
  });

  test('an accepted file and a refused one are reported together, in file order', async () => {
    const files = [
      new File(['hi'], 'a.txt', { type: 'text/plain' }),
      new File(['%PDF'], 'b.pdf', { type: 'application/pdf' }),
      new File(['yo'], 'c.md', { type: 'text/markdown' }),
    ];
    const { attachments, errors } = await readAttachments(files, opts);
    expect(attachments.map((f) => f.name)).toEqual(['a.txt', 'c.md']);
    expect(errors).toEqual(['b.pdf: Only images and text files can be attached.']);
  });

  test('the accept attribute lists exactly the types the reader knows', () => {
    const accepted = ATTACHMENT_ACCEPT.split(',');
    expect(accepted).toEqual(expect.arrayContaining(['image/png', 'image/jpeg', 'image/gif', 'image/webp']));
    expect(accepted).toEqual(expect.arrayContaining(['.md', '.txt', '.csv', '.json', '.yaml', '.tsx']));
    expect(accepted).not.toContain('.pdf');
    expect(accepted).not.toContain('application/pdf');
  });
});
