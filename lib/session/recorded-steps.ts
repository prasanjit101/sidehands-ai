// Recorded actions to the numbered steps the user reads and sends, and the check of a tidied version of them
// (record and repeat design, sections 2 and 3). Pure: no browser APIs. Every string here comes from a page.

import { HIDDEN } from '../cdp/script';
import { defang, linkTarget } from '../cdp/snapshot';
import { LIMITS } from '../shared/limits';

/** Where the target sits: a table row, list item or card, by position and first text. */
export interface Place {
  kind: 'row' | 'item' | 'card';
  index: number;
  text: string;
  /** The name of the table or list. */
  in?: string;
}

const KEYS = ['Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const;
const UNRECORDED = ['drag', 'right click', 'middle click', 'file upload', 'shortcut', 'new tab'] as const;
const MODIFIERS = /^(Ctrl|Cmd|Shift)(\+(Ctrl|Cmd|Shift))*$/;
/** The role words of page snapshots, so the agent finds the same thing. */
const ROLES = new Set(
  'button link checkbox radio combobox textbox searchbox tab menuitem menuitemcheckbox menuitemradio option switch treeitem slider spinbutton gridcell'.split(' '),
);

/** `field` tells one control from another with the same name; `place` is where it sits. */
export type RecordedEvent = { place?: Place } & (
  | { kind: 'click'; role: string; name: string; field?: string }
  /** A double click on something that is not a control. */
  | { kind: 'double'; name: string }
  /** The field's value after an edit; `cut` when the page script sent only its start. A secret one has none. */
  | { kind: 'typed'; field: string; name: string; value: string; secret?: boolean; cut?: boolean }
  /** A select or a radio button; `name` is the select's or the radio group's. */
  | { kind: 'choose'; field: string; name: string; value: string; secret?: boolean; radio?: boolean; cut?: boolean }
  | { kind: 'check'; name: string; checked: boolean }
  | { kind: 'key'; key: (typeof KEYS)[number] }
  /** A click with Ctrl, Cmd or Shift held; `link` when it opens one elsewhere. */
  | { kind: 'modified'; keys: string; name: string; link?: boolean }
  | { kind: 'unrecorded'; what: (typeof UNRECORDED)[number]; name?: string }
);

/** Checks the shape and size of one message from the page script; null when it is not an event. */
export function parseRecorded(payload: string): RecordedEvent | null {
  if (payload.length > LIMITS.recordedMessageMax) return null;
  let m: any;
  try {
    m = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  const str = (...keys: string[]) => keys.every((k) => typeof m[k] === 'string');
  const p = m.place;
  const place =
    p && ['row', 'item', 'card'].includes(p.kind) && Number.isSafeInteger(p.index) && p.index > 0 && typeof p.text === 'string'
      ? { place: { kind: p.kind, index: p.index, text: p.text, ...(typeof p.in === 'string' && { in: p.in }) } as Place }
      : {};
  switch (m.kind) {
    case 'click':
      if (!str('role', 'name')) return null;
      return { kind: 'click', role: ROLES.has(m.role) ? m.role : '', name: m.name, ...(typeof m.field === 'string' && { field: m.field }), ...place };
    case 'double':
      return str('name') ? { kind: 'double', name: m.name, ...place } : null;
    case 'typed':
      if (!str('field', 'name', 'value')) return null;
      return {
        kind: 'typed', field: m.field, name: m.name, value: m.secret === true ? '' : m.value,
        ...(m.secret === true && { secret: true }), ...(m.cut === true && { cut: true }), ...place,
      };
    case 'choose':
      if (!str('field', 'name', 'value')) return null;
      return {
        kind: 'choose', field: m.field, name: m.name, value: m.secret === true ? '' : m.value,
        ...(m.secret === true && { secret: true }), ...(m.radio === true && { radio: true }), ...(m.cut === true && { cut: true }), ...place,
      };
    case 'check':
      return str('name') && typeof m.checked === 'boolean' ? { kind: 'check', name: m.name, checked: m.checked, ...place } : null;
    case 'key':
      return KEYS.includes(m.key) ? { kind: 'key', key: m.key, ...place } : null;
    case 'modified':
      if (!str('keys', 'name') || !MODIFIERS.test(m.keys)) return null;
      return { kind: 'modified', keys: m.keys, name: m.name, ...(m.link === true && { link: true }), ...place };
    case 'unrecorded':
      return UNRECORDED.includes(m.what) ? { kind: 'unrecorded', what: m.what, ...(typeof m.name === 'string' && { name: m.name }), ...place } : null;
    default:
      return null;
  }
}

/** Marks that can quote or set a text apart. None of them reaches a recorded name or value. */
const QUOTES = '"“”„‟«»‹›＂「」『』《》〈〉﹁﹂﹃﹄〝〞〟″`‚‛＇';
const ALL_QUOTES = new RegExp(`[${QUOTES}]`, 'g');
const INVISIBLE = new RegExp(`${HIDDEN.source}|\\p{Cc}`, 'gu');

/** One line, nothing invisible, no double quote that would end the quoting around it, bounded. */
function clean(s: string, max: number = LIMITS.recordedNameMax): string {
  const t = defang(s.replace(/\s+/g, ' ').replace(INVISIBLE, '').replace(/ {2,}/g, ' ').replace(ALL_QUOTES, "'").trim());
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Whether clean() would cut this value. */
const longer = (value: string) => clean(value, Infinity).length > LIMITS.recordedValueMax;

/** An address as snapshot links show it, and whether part of it was removed. Null for one that is not shown at all. */
function address(raw: string): { text: string; removed: boolean } | null {
  const text = linkTarget(raw, undefined);
  return text ? { text, removed: text !== new URL(raw).href } : null;
}

/** The path of an http(s) address, redacted like the rest of it; '' for any other. */
function path(raw: string): string {
  try {
    return linkTarget(raw, new URL(raw).origin).split('?')[0]!;
  } catch {
    return '';
  }
}

function placeText(p: Place | undefined): string {
  if (!p) return '';
  const text = clean(p.text);
  const within = clean(p.in ?? '');
  return ` (${p.kind} ${p.index}${text ? `, "${text}"` : ''}${within ? `, ${p.kind === 'row' ? 'table' : 'list'} "${within}"` : ''})`;
}

interface Step {
  action: string;
  place: string;
  /** Said after the place: something is missing from the action. */
  note?: string;
  opens?: string;
  /** What a later event may merge with. */
  clicked?: string;
  field?: string;
  key?: string;
  times?: number;
  goto?: boolean;
}

const NEW_TAB = '(Not recorded: what happens in the new tab)';
const NEW_TAB_LINK = '(Not recorded: open in a new tab)';
const REST = ' (the rest was left out: ask me)';
export const CUT = '(Later steps were left out: the recording is too long.)';

export class RecordedSteps {
  private steps: Step[] = [];
  private header: string;

  constructor(startUrl: string) {
    const a = address(startUrl);
    this.header = `${HEADER}${a?.text ?? 'this page'}${a?.removed ? ' (part of the address was left out)' : ''}:`;
  }

  get count(): number {
    return this.steps.length;
  }

  add(e: RecordedEvent): void {
    const place = placeText(e.place);
    const push = (action: string, extra: Partial<Step> = {}) => void this.steps.push({ action, place, ...extra });
    const last = () => this.steps.at(-1);
    const named = (name: string) => (clean(name) ? `"${clean(name)}"` : 'a field with no name');
    switch (e.kind) {
      case 'click': {
        const name = clean(e.name);
        const role = e.role ? `${e.role} ` : '';
        if (!name && !e.field) return push(`(Not recorded: click on ${e.role ? `a ${e.role}` : 'something'} with no name)`);
        return push(`Click ${role}${name ? `"${name}"` : 'with no name'}`, { clicked: e.field ?? '' });
      }
      case 'double': {
        const action = `Click "${clean(e.name)}"`;
        // The two clicks of the double click were recorded as they happened.
        for (let n = 0; n < 2 && last()?.action === action && last()?.place === place; n++) this.steps.pop();
        return push(`(Not recorded: double-click on "${clean(e.name)}")`);
      }
      case 'typed': {
        // The click that only put the cursor in this field is not a step.
        if (e.field && last()?.clicked === e.field) this.steps.pop();
        const action = e.secret
          ? `Type a hidden value in ${named(e.name)} (ask me)`
          : `Type "${clean(e.value, LIMITS.recordedValueMax)}" in ${named(e.name)}`;
        const note = !e.secret && (e.cut || longer(e.value)) ? REST : undefined;
        // Known to be secret only now (a card number complete at last): what it showed before goes too, also from before
        // the page emptied the box (the page then marks the id with a trailing ').
        const unmarked = (id?: string) => id?.replace(/'+$/, '');
        if (e.secret) for (const s of this.steps) if (unmarked(s.field) === unmarked(e.field)) Object.assign(s, { action, note });
        const previous = last();
        if (previous?.field === e.field) return void Object.assign(previous, { action, place, note });
        return push(action, { field: e.field, note });
      }
      case 'choose': {
        const value = clean(e.value, LIMITS.recordedValueMax);
        const name = clean(e.name);
        const what = e.secret ? 'a hidden value' : value ? `"${value}"` : 'an option with no name';
        const action = `Choose ${what}${name || !e.radio ? ` in ${named(e.name)}` : ''}${e.secret ? ' (ask me)' : ''}`;
        const note = !e.secret && (e.cut || longer(e.value)) ? REST : undefined;
        const previous = last();
        if (previous?.field === e.field) return void Object.assign(previous, { action, place, note });
        return push(action, { field: e.field, note });
      }
      case 'check':
        return push(`${e.checked ? 'Check' : 'Uncheck'} ${named(e.name)}`);
      case 'key': {
        const previous = last();
        if (e.key.startsWith('Arrow') && previous?.key === e.key && previous.place === place) {
          previous.times! += 1;
          previous.action = `Press ${e.key} ${previous.times} times`;
          return;
        }
        return push(`Press ${e.key}`, { key: e.key, times: 1 });
      }
      case 'modified': {
        if (e.link) return push(NEW_TAB_LINK);
        const name = clean(e.name);
        return push(`(Not recorded: ${e.keys}+click on ${name ? `"${name}"` : 'something with no name'})`);
      }
      case 'unrecorded': {
        if (e.what !== 'new tab') return push(`(Not recorded: ${clean((e.what === 'shortcut' && e.name) || e.what)})`);
        // A modified click on a link has said it already, and one new tab is named once.
        if (last()?.action !== NEW_TAB && last()?.action !== NEW_TAB_LINK) push(NEW_TAB);
        return;
      }
    }
  }

  /** A new address in the tab: the result of the last step when the page caused it, a step of its own when the user did. */
  navigated(url: string, byUser: boolean): void {
    if (byUser) {
      const a = address(url);
      const note = !a || a.removed ? ' (part of the address was left out: ask me)' : '';
      this.steps.push({ action: `Go to ${a?.text ?? 'another page'}${note}`, place: '', goto: true });
      return;
    }
    const last = this.steps.at(-1);
    if (last && !last.goto) last.opens = path(url) || last.opens;
  }

  text(): string {
    const lines = this.steps.map((s, i) => `${i + 1}. ${s.action}${s.place}${s.note ?? ''}${s.opens ? ` → opens ${s.opens}` : ''}`);
    const all = [this.header, ...lines].join('\n');
    if (all.length <= LIMITS.recordedStepsMax) return all;
    let out = this.header;
    for (const line of lines) {
      if (out.length + line.length + CUT.length + 2 > LIMITS.recordedStepsMax) break;
      out += `\n${line}`;
    }
    return `${out}\n${CUT}`;
  }
}

const STEP = /^\s*\d+\. \S/;
const HEADER = 'Recorded steps, starting at ';

/** Whether this is a recording as RecordedSteps writes one, with at least one step. */
export function isRecording(text: string): boolean {
  return text.startsWith(HEADER) && text.split('\n').some((l) => STEP.test(l));
}
const ALLOWED = [/^\s*$/, STEP, /^Goal: /, /^For each .*:\s*$/, /^(Changes each time|Might change): /];
/** Each heading is for the whole routine, so there is at most one of it. */
const ONCE = [/\bGoal:/g, /^For each /gm, /\bChanges each time:/g, /\bMight change:/g];
// What a browser or a model could follow: a scheme, `www.`, `//host`, localhost, an IPv4 or bracketed IPv6 host,
// `host:port`, and a domain name in any script. Reading too much as an address only keeps the recorded steps.
const ADDRESS = new RegExp(
  '(?:' +
    [
      '\\b[a-z][a-z0-9+.-]*:\\/\\/',
      '\\/\\/(?=\\[|[\\p{L}\\p{N}])',
      '\\bwww\\.',
      '\\b(?:mailto|javascript|data):(?=\\S)',
      '\\[[0-9a-f.]*:[0-9a-f:.]*\\]',
      '\\blocalhost\\b',
      '(?:\\d{1,3}\\.){3}\\d{1,3}',
      '(?=[\\p{N}-]*\\p{L})[\\p{L}\\p{N}-]+:\\d{2,5}', // a letter in the host: 10:30 is a time
      '(?:[\\p{L}\\p{M}\\p{N}-]+\\.)+\\p{L}[\\p{L}\\p{M}]+',
    ].join('|') +
    ')[^\\s"\'“”‘’<>()]*',
  'giu',
);

// Every other mark that could set a text apart, refused by class: opening, closing and quotation punctuation other than
// ordinary brackets and the quotes checked here, and those Unicode files elsewhere.
const OTHER_MARKS = /(?![()[\]{}（）“”‘’])[\p{Ps}\p{Pe}\p{Pi}\p{Pf}]|[`´ʼˮ˝″〃❛❜❝❞＂＇\u{1F676}-\u{1F678}]/u;
/** A single quote that is not an apostrophe: not between two letters or digits. */
const STRAY_QUOTE = /(?<![\p{L}\p{N}])['‘’]|['‘’](?![\p{L}\p{N}])/u;

/** The text outside quotes, and what was inside them. Single quotes count only where they are not apostrophes. */
function quoted(text: string): { rest: string; inside: string[] } {
  const inside: string[] = [];
  const take = (_: string, s: string) => (inside.push(s), ' ');
  const rest = text.replace(/["“]([^"“”\n]*)["”]/g, take).replace(/(?<![\p{L}\p{N}])['‘]([^'‘’\n]+)['’](?![\p{L}\p{N}])/gu, take);
  return { rest, inside };
}

// Ideographic and full-width full stops work as dots in a host name. The ideographic one does not count before Han or
// kana, or every Chinese or Japanese sentence would read as an address; so `例え。中国` passes, which cannot be told apart.
const addresses = (text: string) =>
  (text.replace(/[．｡]|。(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, '.').match(ADDRESS) ?? []).map((a) => a.replace(/[.,;:!?]+$/, ''));
/** What must survive tidying, each kind counted by itself so that one cannot stand in for the other. */
const MARKS = [/ask me\)/g, /\(Not recorded:/g];
const marked = (tidied: string, recorded: string) => MARKS.every((m) => (tidied.match(m)?.length ?? 0) >= (recorded.match(m)?.length ?? 0));

/** True when a tidied text may replace the recorded one (section 2, "The result is checked in code"). */
export function isFaithful(recorded: string, tidied: string): boolean {
  if (tidied.length > LIMITS.recordedStepsMax) return false;
  const text = tidied.replace(/\r\n/g, '\n');
  // Line breaks and tabs are the only control characters a tidied text needs.
  if (new RegExp(INVISIBLE.source, 'u').test(text.replace(/[\n\t]/g, ''))) return false;
  const lines = text.split('\n');
  if (!lines.every((l) => ALLOWED.some((r) => r.test(l)))) return false;
  const steps = lines.filter((l) => STEP.test(l)).length;
  if (!steps || steps > recorded.split('\n').filter((l) => STEP.test(l)).length) return false;

  // The recorded text quotes with straight double quotes only, and has none inside them.
  const known = new Set([...recorded.matchAll(/"([^"\n]*)"/g)].map((m) => m[1]));
  const said = quoted(text);
  if (/["“”]/.test(said.rest) || STRAY_QUOTE.test(said.rest) || OTHER_MARKS.test(said.rest)) return false;
  if (!said.inside.every((s) => known.has(s))) return false;

  if (ONCE.some((r) => (said.rest.match(r)?.length ?? 0) > 1)) return false;

  // Only what the recording says outside quotes: an address that was typed or shown is a value, not a place to go.
  const was = recorded.replace(/"[^"\n]*"/g, ' ');
  const seen = new Set(addresses(was));
  for (const a of [...seen]) {
    if (!URL.canParse(a)) continue;
    const u = new URL(a);
    seen.add(u.host).add(u.hostname);
  }
  return addresses(said.rest).every((a) => seen.has(a)) && marked(said.rest, was);
}
