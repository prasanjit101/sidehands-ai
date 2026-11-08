// Files the user attaches to a task or a message become one engine prompt (spec §7.7): text files are
// appended to the prompt text as delimited blocks, images follow it as image blocks. Attachment content is
// page-like input: it cannot close its delimiter or reopen the prompt's own sections (spec §13).

import type { EnginePrompt, EnginePromptBlock } from '../engine/types';
import { LIMITS } from '../shared/limits';
import type { Attachment } from '../shared/types';

/** The user's text plus its files, or the text alone (a string) when nothing is attached. */
export function promptInput(text: string, attachments?: readonly Attachment[]): EnginePrompt {
  if (!attachments?.length) return text;
  // The worker already refused a file over these bounds (lib/session/controller.ts); the clip and the omission note are
  // a second, defensive layer for a caller that did not validate, so a prompt can never exceed the frame by surprise.
  const images: EnginePromptBlock[] = [];
  let body = text;
  let budget = LIMITS.attachmentTextTotalChars;
  let omitted = false;
  for (const file of attachments) {
    if (file.kind === 'image') {
      images.push({ type: 'image', data: file.data, mimeType: file.mimeType });
      continue;
    }
    if (budget <= 0) {
      omitted = true;
      continue;
    }
    const content = clip(defang(file.data), Math.min(LIMITS.attachmentTextChars, budget));
    budget -= content.length;
    body += `\n\n<attachment name="${attribute(file.name)}" type="${attribute(file.mimeType)}">\n${content}\n</attachment>`;
  }
  if (omitted) body += '\n\n[more attachments omitted: size limit]';
  return [{ type: 'text', text: body }, ...images];
}

/** `text` after the prompt's own text, as the controller's string concatenation did before attachments existed. */
export function appendText(prompt: EnginePrompt, text: string): EnginePrompt {
  if (typeof prompt === 'string') return `${prompt}\n\n${text}`;
  const blocks = prompt.slice();
  const at = blocks.findIndex((b) => b.type === 'text');
  if (at < 0) return [...blocks, { type: 'text', text }];
  const first = blocks[at] as { type: 'text'; text: string };
  blocks[at] = { type: 'text', text: `${first.text}\n\n${text}` };
  return blocks;
}

/** File text cannot close its delimiter: the "<" is swapped for "‹" so no closing tag can be assembled. */
function defang(text: string): string {
  return text.replace(/<\/attachment/gi, '‹/attachment');
}

/** An attribute value: no control characters, and nothing that could end the attribute or start a tag. */
function attribute(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/["<]/g, (c) => (c === '"' ? '&quot;' : '&lt;'));
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1; // don't split a surrogate pair
  return `${text.slice(0, end)}… [truncated]`;
}
