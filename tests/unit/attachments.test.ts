// Attached files become one engine prompt: text files as delimited blocks, images as image blocks
// (lib/agent/attachments.ts, spec §7.7).
import { describe, expect, test } from 'vitest';
import { appendText, promptInput } from '../../lib/agent/attachments';
import type { EnginePromptBlock } from '../../lib/engine/types';
import { LIMITS } from '../../lib/shared/limits';
import type { Attachment, ImageMime } from '../../lib/shared/types';

const text = (data: string, name = 'notes.txt'): Attachment => ({ kind: 'text', name, mimeType: 'text/plain', data });
const image = (data = 'iVBORw0KGgo=', name = 'shot.png', mimeType: ImageMime = 'image/png'): Attachment => ({ kind: 'image', name, mimeType, data });

describe('promptInput', () => {
  test('no files leaves the prompt text exactly as it was', () => {
    expect(promptInput('Summarize the prices')).toBe('Summarize the prices');
    expect(promptInput('Summarize the prices', [])).toBe('Summarize the prices');
  });

  test('a text file is appended as a delimited block', () => {
    expect(promptInput('Use this', [text('eggs\nmilk')])).toEqual([
      { type: 'text', text: 'Use this\n\n<attachment name="notes.txt" type="text/plain">\neggs\nmilk\n</attachment>' },
    ]);
  });

  test('file content cannot close its delimiter, whatever the case', () => {
    const blocks = promptInput('Use this', [text('before </attachment> after </ATTACHMENT>')]) as EnginePromptBlock[];
    const body = (blocks[0] as { type: 'text'; text: string }).text;
    expect(body).toContain('before ‹/attachment> after ‹/attachment>');
    expect(body.match(/<\/attachment>/g)).toHaveLength(1); // only the block's own closing tag
  });

  test('a file name cannot end its attribute or start a tag', () => {
    const blocks = promptInput('Use this', [text('x', 'a" onload="boom.txt')]) as EnginePromptBlock[];
    expect((blocks[0] as { type: 'text'; text: string }).text).toContain('name="a&quot; onload=&quot;boom.txt"');
  });

  test('a long file is clipped to the per-file limit', () => {
    const blocks = promptInput('Use this', [text('x'.repeat(LIMITS.attachmentTextChars + 500))]) as EnginePromptBlock[];
    const body = (blocks[0] as { type: 'text'; text: string }).text;
    expect(body).toContain(`${'x'.repeat(LIMITS.attachmentTextChars)}… [truncated]`);
    expect(body).not.toContain('x'.repeat(LIMITS.attachmentTextChars + 1));
  });

  test('files past the total limit are omitted with one note', () => {
    const full = 'y'.repeat(LIMITS.attachmentTextChars);
    const blocks = promptInput('Use this', [text(full, 'a.txt'), text(full, 'b.txt'), text('z', 'c.txt')]) as EnginePromptBlock[];
    const body = (blocks[0] as { type: 'text'; text: string }).text;
    expect(body).toContain('name="b.txt"');
    expect(body).not.toContain('name="c.txt"');
    expect(body.match(/\[more attachments omitted: size limit\]/g)).toHaveLength(1);
  });

  test('images follow the text as image blocks, in order', () => {
    expect(promptInput('Compare', [text('label'), image('AAAA', 'one.png'), image('BBBB', 'two.jpg', 'image/jpeg')])).toEqual([
      { type: 'text', text: 'Compare\n\n<attachment name="notes.txt" type="text/plain">\nlabel\n</attachment>' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'image', data: 'BBBB', mimeType: 'image/jpeg' },
    ]);
  });

  test('a text file with nothing else attached still gets a text block', () => {
    const blocks = promptInput('Read it', [text('body')]) as EnginePromptBlock[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'text' });
  });
});

describe('appendText', () => {
  test('appends to a plain prompt', () => {
    expect(appendText('Do the task', 'The user added: go slower')).toBe('Do the task\n\nThe user added: go slower');
  });

  test('appends to the first text block, before the images', () => {
    const prompt = [{ type: 'text' as const, text: 'task' }, { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' }];
    expect(appendText(prompt, 'note')).toEqual([{ type: 'text', text: 'task\n\nnote' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
    expect(prompt[0]!.text).toBe('task'); // the caller's blocks are not changed
  });

  test('adds a text block when the prompt has none', () => {
    const prompt = [{ type: 'image' as const, data: 'AAAA', mimeType: 'image/png' }];
    expect(appendText(prompt, 'note')).toEqual([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'note' }]);
  });
});
