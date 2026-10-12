// Make hidden characters visible in model- or page-supplied text (spec §9.5.3, §13). The approval
// card's visible source is the control, so what the user reads must be what runs: bidi controls
// (Trojan Source), zero-width and other default-ignorable characters, control characters, and JS line
// terminators that don't render as a line break (lone CR, U+2028/U+2029) become ⟨U+XXXX⟩ markers.
// Tab, LF, and CRLF stay as they are.

// ponytail: homoglyphs (Cyrillic "а" vs Latin "a") are visible characters and are not marked.
const HIDDEN = /\r(?!\n)|(?![\t\n\r])[\p{C}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}]/gu;

const marker = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

export function reveal(s: string): string {
  return s.replace(HIDDEN, marker);
}

/** Whether reveal() would change any of these strings. */
export function hasHidden(...parts: (string | undefined)[]): boolean {
  return parts.some((p) => p !== undefined && reveal(p) !== p);
}
