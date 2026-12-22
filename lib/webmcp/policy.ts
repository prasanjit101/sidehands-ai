// WebMCP policy helpers (spec §9.6): page-tool naming, definition hashing, risk signals, argument
// validation, and untrusted-description framing. Pure functions; the bridge and the tools layer
// call them. Everything a page supplies here (names, descriptions, schemas, annotations) is
// untrusted input (spec §9.6.6).

import {
  dereference,
  ignoredKeyword,
  schemaArrayKeyword,
  schemaMapKeyword,
  validate,
  type Schema,
  type SchemaDraft,
} from '@cfworker/json-schema';
import { defang } from '../cdp/snapshot';
import { LIMITS } from '../shared/limits';
import type { PageToolAnnotations } from '../shared/types';

// ---------------------------------------------------------------------------------------------
// Names (spec §9.6.3, §9.6.6)

const PAGE_PREFIX = 'page__';
const MAX_TOOL_NAME = 64; // engine naming rule: 1–64 of [A-Za-z0-9_-] (lib/engine/types.ts)

/**
 * `page__<name>` with every character outside [A-Za-z0-9_-] replaced by `_`, cut to 64 chars.
 * A name already in `taken` (host tools and earlier page tools) gets the first free `_2`, `_3`, …
 * suffix, so the result is deterministic for a given input order. The returned name is added to
 * `taken` so callers can map a whole tool list with one set.
 */
export function sanitizeToolName(name: string, taken: Set<string>): string {
  const body = name.replace(/[^A-Za-z0-9_-]/gu, '_') || 'tool';
  const base = (PAGE_PREFIX + body).slice(0, MAX_TOOL_NAME);
  let out = base;
  for (let n = 2; taken.has(out); n++) {
    const suffix = `_${n}`;
    out = base.slice(0, MAX_TOOL_NAME - suffix.length) + suffix;
  }
  taken.add(out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Hashing (spec §9.6.3, §9.6.6)

/** SHA-256 hex over a canonical JSON of `{name, description, schema}` (keys sorted at every level). */
export async function definitionHash(name: string, description: string, schema: unknown): Promise<string> {
  return sha256Hex(canonicalJson({ name, description, schema }));
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * JSON with object keys sorted; `undefined`/functions dropped from objects and `null` in arrays, as
 * JSON.stringify does. A loop, not recursion and not JSON.stringify on the whole: the page writes the
 * schema, and one nested deeply enough overflows either (V8's own is iterative only for some objects),
 * which would lose the frame's other tools.
 */
function canonicalJson(root: unknown): string {
  let out = '';
  /** What is left to write, last first: finished text, or a value still to expand. */
  const todo: ({ text: string } | { value: unknown })[] = [{ value: root }];
  for (let next = todo.pop(); next; next = todo.pop()) {
    if ('text' in next) {
      out += next.text;
      continue;
    }
    const v = next.value;
    if (v === null || typeof v !== 'object') {
      out += JSON.stringify(v) ?? 'null';
      continue;
    }
    const isArray = Array.isArray(v);
    const o = v as Record<string, unknown>;
    const keys = isArray
      ? [...v.keys()].map(String)
      : Object.keys(o)
          .filter((k) => o[k] !== undefined && typeof o[k] !== 'function')
          .sort();
    out += isArray ? '[' : '{';
    todo.push({ text: isArray ? ']' : '}' });
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i]!;
      todo.push({ value: o[k] }, { text: `${i ? ',' : ''}${isArray ? '' : `${JSON.stringify(k)}:`}` });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Risk signals (spec §9.6.5)

// Every inflection we match, keyed by the base word reported in the signal. Signals only ever
// contain these base words, never page text. Synonyms of the spec's verbs count as that class.
const RISK_FORMS: Record<string, string> = {
  // submit / post / cancel / book / subscribe: approval needed, a task grant may be offered
  submit: 'submit submits submitted submitting submission submissions resubmit resubmits resubmitted resubmitting',
  post: 'post posts posted posting repost reposts reposted reposting',
  publish: 'publish publishes published publishing republish republished unpublish unpublishes unpublished',
  comment: 'comment commented commenting', // not "comments": get_comments is a read
  tweet: 'tweet tweeted tweeting retweet retweeted retweeting',
  upload: 'upload uploads uploaded uploading',
  cancel: 'cancel cancels canceled cancelled canceling cancelling cancellation cancellations cancelation cancelations',
  book: 'book books booked booking bookings rebook rebooks rebooked rebooking',
  reserve: 'reserve reserves reserved reserving reservation reservations',
  rsvp: 'rsvp rsvps rsvped rsvping',
  register: 'register registers registered registering registration registrations',
  enroll: 'enroll enrolls enrolled enrolling enrollment enrol enrols enrolment',
  subscribe:
    'subscribe subscribes subscribed subscribing subscription subscriptions resubscribe unsubscribe unsubscribes unsubscribed unsubscribing',
  // purchase / payment / transfer: never grantable
  purchase: 'purchase purchases purchased purchasing repurchase',
  buy: 'buy buys buying bought',
  sell: 'sell sells resell resells', // not "selling"/"sold": best-selling, sold out
  order: 'order orders ordered ordering reorder reorders reordered reordering preorder preorders preordered',
  checkout: 'checkout checkouts',
  pay: 'pay pays paid paying prepay prepays prepaid repay repays repaid repaying',
  payment: 'payment payments prepayment repayment repayments',
  payout: 'payout payouts',
  charge: 'charge charges charged charging recharge',
  refund: 'refund refunds refunded refunding',
  donate: 'donate donates donated donating donation donations',
  withdraw: 'withdraw withdraws withdrew withdrawn withdrawing withdrawal withdrawals',
  deposit: 'deposit deposits deposited depositing',
  remit: 'remit remits remitted remitting remittance',
  transfer: 'transfer transfers transferred transferring',
  // send: never grantable
  send: 'send sends sent sending resend resends resending',
  reply: 'reply replied replying', // not "replies": get_replies is a read
  invite: 'invite invites invited inviting invitation',
  notify: 'notify notifies notified notifying',
  // delete: never grantable
  delete: 'delete deletes deleted deleting deletion deletions',
  remove: 'remove removes removed removing removal',
  destroy: 'destroy destroys destroyed destroying destruction',
  erase: 'erase erases erased erasing erasure',
  wipe: 'wipe wipes wiped wiping',
  purge: 'purge purges purged purging',
  trash: 'trash trashes trashed trashing',
  discard: 'discard discards discarded discarding',
};
// Noun-or-verb words, consequential only as the verb: matched when they lead the tool name or the
// stated purpose (email_customer, "Share the report"), not elsewhere (get_user_email, share price).
const LEADING_FORMS: Record<string, string> = {
  email: 'email emailed emailing',
  message: 'message messaged messaging',
  mail: 'mail mailed',
  share: 'share reshare',
  forward: 'forward forwarded forwarding',
  wire: 'wire wired',
  trade: 'trade traded',
};
const formMap = (table: Record<string, string>) =>
  new Map(Object.entries(table).flatMap(([word, forms]) => forms.split(' ').map((f) => [f, word] as const)));
const FORM_TO_WORD = formMap(RISK_FORMS);
const LEADING_FORM_TO_WORD = formMap(LEADING_FORMS);

/** Spec §9.6.5 / §10.1: "Allow this tool for this task" is never offered for purchase/payment/send/delete/transfer words. */
const GRANT_FORBIDDEN_WORDS = new Set([
  'purchase', 'buy', 'sell', 'order', 'checkout', 'pay', 'payment', 'payout', 'charge', 'refund', 'donate', 'withdraw',
  'deposit', 'remit', 'transfer', 'wire', 'trade',
  'send', 'reply', 'invite', 'notify', 'email', 'message', 'mail', 'share', 'forward',
  'delete', 'remove', 'destroy', 'erase', 'wipe', 'purge', 'trash', 'discard',
]);

const SIGNAL_NOT_READ_ONLY = 'annotation: not read-only';
const SIGNAL_DESTRUCTIVE = 'annotation: destructive';
const SIGNAL_CONFIRMATION = 'annotation: needs confirmation';

/** Words of `text`, split on non-letters and camelCase boundaries (placeOrder → place, order). */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

// ponytail: whole-word matching on a fixed list. All-caps run-ons (SUBMITORDER), unlisted
// synonyms, and non-English words are not caught; a false positive only costs an approval card.
// `leading`: the text is a tool name or purpose, whose first word is the verb.
function riskWords(text: string, leading = false): string[] {
  const found = new Set<string>();
  const ws = words(text);
  ws.forEach((w, i) => {
    const base = FORM_TO_WORD.get(w) ?? (leading && i === 0 ? LEADING_FORM_TO_WORD.get(w) : undefined);
    if (base) found.add(base);
    if (/^check(s|ed|ing)?$/.test(w) && ws[i + 1] === 'out') found.add('checkout');
  });
  return [...found];
}

/** Truthy page annotation value; the string "false" counts as false. */
function flagged(v: unknown): boolean {
  return Boolean(v) && v !== 'false';
}

/**
 * Reasons this call is consequential (spec §9.6.5); empty means the host found no risky signal.
 *
 * Annotation rule, following the spec wording "annotations mark the tool as not read-only":
 * a `readOnlyHint` the page supplied with any value other than `true` is a signal; a tool without
 * annotations, or without a `readOnlyHint` key, is not marked either way and gets no annotation
 * signal (word signals still apply). Note that Chrome's `getTools()` fills in IDL defaults
 * (`readOnlyHint: false`) whenever the page registers any annotations object, so such tools do
 * surface as not read-only. `readOnlyHint: true` never suppresses another signal (A42).
 */
export function riskSignals(
  tool: { name: string; description: string; inputSchema: unknown; annotations?: PageToolAnnotations },
  purpose?: string,
): string[] {
  const out: string[] = [];
  const a = tool.annotations;
  if (a && typeof a === 'object') {
    if (a.readOnlyHint !== undefined && a.readOnlyHint !== true) out.push(SIGNAL_NOT_READ_ONLY);
    if (flagged(a.destructiveHint)) out.push(SIGNAL_DESTRUCTIVE);
    // consequentialHint is the current WebMCP name (Chrome docs: "mandatory user confirmation");
    // any other *confirm* key covers earlier drafts and page-specific hints.
    if (Object.entries(a).some(([k, v]) => (k === 'consequentialHint' || /confirm/i.test(k)) && flagged(v))) {
      out.push(SIGNAL_CONFIRMATION);
    }
  }
  const sources: [string, string[], boolean][] = [
    ['name', [tool.name], true],
    // A description usually starts with an imperative too ("Email the seller", "Share this page").
    ['description', [tool.description], true],
    ['schema', schemaTexts(tool.inputSchema), false],
    ['purpose', purpose ? [purpose] : [], true],
  ];
  for (const [source, texts, leading] of sources) {
    const found = new Set(texts.flatMap((t) => (typeof t === 'string' ? riskWords(t, leading) : [])));
    for (const w of found) out.push(`${source}: ${w}`);
  }
  return out;
}

/**
 * True when "Allow this tool for this task" must not be offered (spec §9.6.5, §10.1, A41): any
 * purchase/payment/send/delete/transfer-class word in the signals or in the tool's own name or
 * description, or a page annotation saying the tool is destructive or needs confirmation.
 */
export function grantForbidden(signals: string[], tool: { name: string; description: string }): boolean {
  for (const s of signals) {
    if (s === SIGNAL_DESTRUCTIVE || s === SIGNAL_CONFIRMATION) return true;
    const word = /^(?:name|description|schema|purpose): (\w+)$/.exec(s)?.[1];
    if (word && GRANT_FORBIDDEN_WORDS.has(word)) return true;
  }
  return [riskWords(tool.name, true), riskWords(tool.description)].some((ws) => ws.some((w) => GRANT_FORBIDDEN_WORDS.has(w)));
}

/** Property names, enum/const/default/examples strings, titles and descriptions anywhere in a schema. */
function schemaTexts(schema: unknown): string[] {
  if (typeof schema === 'string') return [schema]; // unparsed schema text: scan it whole
  const out: string[] = [];
  const complete = walkSchema(schema, (s) => {
    for (const v of [s.title, s.description, s.const, s.default]) if (typeof v === 'string') out.push(v);
    for (const list of [s.enum, s.examples]) if (Array.isArray(list)) for (const v of list) if (typeof v === 'string') out.push(v);
    if (isRecord(s.properties)) out.push(...Object.keys(s.properties));
  });
  // A schema too large to inspect fully is scanned as text so nothing hides past the limit.
  if (!complete) out.push(safeStringify(schema));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Argument validation (spec §9.6.4, §12.2)

// Validation runs synchronously in the service worker, so every bound below exists to keep one
// page schema from freezing Stop and every other session (spec §10, A31).
const MAX_SCHEMA_NODES = 5_000;
const MAX_SCHEMA_DEPTH = 64;
const MAX_REFS = 32;
const MAX_EXPANDED_NODES = 10_000; // schema size with every $ref inlined (plus enum entries)
const MAX_VALIDATION_WORK = 2_000_000; // expanded nodes × argument values: ~0.3 s worst case measured
const MAX_PATTERN_CHARS = 1_000;
const MAX_ERROR_CHARS = 600;

// Dialects @cfworker/json-schema implements, keyed without scheme and trailing '#'.
const DRAFTS: Record<string, SchemaDraft> = {
  '//json-schema.org/draft-04/schema': '4',
  '//json-schema.org/draft-07/schema': '7',
  '//json-schema.org/draft/2019-09/schema': '2019-09',
  '//json-schema.org/draft/2020-12/schema': '2020-12',
};

function draftOf(uri: unknown): SchemaDraft | undefined {
  return typeof uri === 'string' ? DRAFTS[uri.replace(/^https?:/, '').replace(/#$/, '')] : undefined;
}

/**
 * Validate model-supplied arguments against a page tool's input schema with @cfworker/json-schema
 * (interpretive; no code generation, so it runs under MV3 CSP).
 *
 * - Arguments must be a plain JSON object: WebMCP passes tool input as an object (`executeTool`'s
 *   `inputObject`), whatever the schema says.
 * - No schema (`undefined`) means the page declared no input; any plain object passes.
 * - Fails closed: a schema using a feature we can't enforce safely — `$ref` other than a local
 *   `#…` fragment, a recursive `$ref` or any `$recursiveRef`, `$dynamicRef`/`$dynamicAnchor`, an
 *   unknown `$schema`, a regex prone to catastrophic backtracking, or one too large/deep, checked
 *   on every node the validator can reach — is rejected, never skipped. Arguments too large for
 *   the schema's size are rejected too, so validation work stays bounded.
 * - `format: "url"` is not asserted: it is not a JSON Schema format, and the validator's regex
 *   for it backtracks exponentially. Unknown formats are annotations in 2019-09/2020-12.
 */
export function validateArgs(schema: unknown, args: unknown): { ok: true } | { ok: false; error: string } {
  if (!isPlainObject(args)) return { ok: false, error: 'Arguments must be a JSON object.' };
  if (schema === undefined || schema === true) return { ok: true };
  if (schema === false) return { ok: false, error: 'The tool accepts no input (its schema is false).' };
  // Checks and validation both run on one plain-JSON copy: the validator annotates schema objects in
  // place (the record must stay as listed), and a getter or toJSON can't show the checks a different schema.
  let clone: unknown;
  try {
    clone = JSON.parse(JSON.stringify(schema));
  } catch {
    clone = undefined;
  }
  if (!isRecord(schema) || !isRecord(clone)) return { ok: false, error: 'Unsupported tool schema: not a JSON Schema object.' };

  const problem = unsupportedFeature(clone);
  if (problem) return { ok: false, error: `Unsupported tool schema: ${problem}.` };
  const type = clone.type;
  if (type !== undefined && type !== 'object' && !(Array.isArray(type) && type.includes('object'))) {
    return { ok: false, error: 'Unsupported tool schema: its input is not an object.' };
  }

  try {
    walkSchema(clone, (s) => {
      if (s.format === 'url') delete s.format;
    });
    const lookup = dereference(clone as Schema);
    const expanded = expandedSize(clone, lookup);
    if (expanded === null) return { ok: false, error: 'Unsupported tool schema: recursive $ref.' };
    if (expanded > MAX_EXPANDED_NODES) return { ok: false, error: 'Unsupported tool schema: too large once $refs are expanded.' };
    const maxValues = Math.floor(MAX_VALIDATION_WORK / expanded);
    if (countValues(args, maxValues) > maxValues) {
      return { ok: false, error: `Arguments are too large to validate against this tool schema (over ${maxValues} values).` };
    }
    const result = validate(args, clone as Schema, draftOf(clone.$schema) ?? '2020-12', lookup);
    if (result.valid) return { ok: true };
    // Location and keyword only: validator messages echo page schema values (enum/const/pattern) and, on a broken
    // $ref, the extension's own base URI. This string lands in a host-authored summary.
    const details = [...new Set(result.errors.map((e) => `${e.instanceLocation}: ${e.keyword} failed`))].slice(0, 5).join('; ');
    return { ok: false, error: `Arguments do not match the tool schema: ${details}`.slice(0, MAX_ERROR_CHARS) };
  } catch {
    // Unresolvable $ref, duplicate $id, invalid regex, stack overflow, non-JSON argument values: report generically.
    return { ok: false, error: 'Cannot validate arguments against the tool schema: the schema could not be resolved.' };
  }
}

function unsupportedFeature(root: Record<string, unknown>): string | null {
  let problem: string | null = null;
  let refs = 0;
  const complete = walkSchema(root, (s) => {
    if (problem) return;
    if ('$schema' in s && !draftOf(s.$schema)) problem = 'unknown $schema dialect';
    else if ('$dynamicRef' in s || '$dynamicAnchor' in s) problem = '$dynamicRef/$dynamicAnchor';
    else if ('$recursiveRef' in s) problem = 'recursive $recursiveRef'; // always points back at an enclosing schema
    else if ('$ref' in s && !(typeof s.$ref === 'string' && s.$ref.startsWith('#'))) problem = 'remote or relative $ref';
    else if ('$ref' in s && ++refs > MAX_REFS) problem = 'too many $ref';
    else if ('pattern' in s) problem = unsafePattern(s.pattern);
    if (!problem && isRecord(s.patternProperties)) {
      for (const p of Object.keys(s.patternProperties)) if ((problem = unsafePattern(p))) break;
    }
  });
  return problem ?? (complete ? null : 'schema too large or deeply nested');
}

/**
 * ponytail: heuristic ReDoS guard. Page-supplied patterns run in the service worker against
 * model-supplied strings, so a catastrophic pattern could stall the extension. We reject patterns
 * with a quantified group that itself contains a quantifier (`(a+)+`, `(\w*\s?)*`). This also
 * rejects some safe patterns like `(\.\d+)*`, and does not catch overlapping alternation
 * (`(a|aa)+`) or polynomial chains (`.*.*.*x`).
 */
function unsafePattern(p: unknown): string | null {
  if (typeof p !== 'string') return 'non-string pattern';
  if (p.length > MAX_PATTERN_CHARS) return 'pattern too long';
  try {
    new RegExp(p, 'u');
  } catch {
    return 'invalid pattern';
  }
  return nestedQuantifier(p) ? 'pattern with nested quantifiers' : null;
}

function nestedQuantifier(p: string): boolean {
  const groupHasQuantifier: boolean[] = [];
  let afterQuantifiedGroup = false; // previous token was a group containing a quantifier
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (inClass) {
      if (c === '\\') i++;
      else if (c === ']') inClass = false;
      continue;
    }
    if (c === '\\') {
      i++;
      afterQuantifiedGroup = false;
    } else if (c === '[') {
      inClass = true;
      afterQuantifiedGroup = false;
    } else if (c === '(') {
      groupHasQuantifier.push(false);
      afterQuantifiedGroup = false;
    } else if (c === ')') {
      const had = groupHasQuantifier.pop() ?? false;
      if (had && groupHasQuantifier.length) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      afterQuantifiedGroup = had;
    } else if (c === '*' || c === '+' || (c === '{' && /^\{\d+(,\d*)?\}/.test(p.slice(i, i + 24)))) {
      if (afterQuantifiedGroup) return true;
      if (groupHasQuantifier.length) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      afterQuantifiedGroup = false;
    } else {
      afterQuantifiedGroup = false;
    }
  }
  return false;
}

/**
 * Visits every object a `$ref` can resolve to: the validator's `dereference()` indexes every value
 * under a non-ignored key, unknown keys (`{"x": {...}}`) included, so a check that only followed
 * known keywords could be bypassed with `$ref: "#/x"`. False when the node/depth bound was hit.
 */
function walkSchema(root: unknown, visit: (s: Record<string, unknown>) => void): boolean {
  let nodes = 0;
  const go = (s: unknown, depth: number): boolean => {
    if (!isRecord(s)) return true; // boolean schemas and scalars have nothing to visit
    if (++nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH) return false;
    visit(s);
    for (const [k, v] of Object.entries(s)) {
      // Own-key checks: visiting more than dereference() indexes is safe, fewer is not.
      if (Object.hasOwn(ignoredKeyword, k)) continue;
      const children = Array.isArray(v)
        ? Object.hasOwn(schemaArrayKeyword, k) ? v : []
        : Object.hasOwn(schemaMapKeyword, k) && isRecord(v) ? Object.values(v) : [v];
      for (const x of children) if (!go(x, depth + 1)) return false;
    }
    return true;
  };
  return go(root, 0);
}

// Keywords whose subschemas validate() applies to the instance or its members.
const APPLIED = ['additionalItems', 'unevaluatedItems', 'items', 'contains', 'additionalProperties',
  'unevaluatedProperties', 'propertyNames', 'not', 'if', 'then', 'else'] as const;
const APPLIED_LIST = ['prefixItems', 'items', 'allOf', 'anyOf', 'oneOf'] as const;
const APPLIED_MAP = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies'] as const;

/**
 * Size of the schema with every `$ref` inlined, counting enum entries (each is compared per
 * evaluation). Each inlined node is evaluated at most once per argument value, so this times the
 * argument size bounds validation work. Null when a `$ref` cycle makes it unbounded: recursive
 * schemas let the argument's nesting drive exponential work (`allOf: [{$ref:"#"},{$ref:"#"}]`).
 */
function expandedSize(root: Record<string, unknown>, lookup: Record<string, unknown>): number | null {
  const memo = new Map<object, number>();
  const open = new Set<object>();
  let cycle = false;
  const size = (s: unknown): number => {
    if (!isRecord(s)) return 1;
    const known = memo.get(s);
    if (known !== undefined) return known;
    if (open.has(s)) {
      cycle = true;
      return 1;
    }
    open.add(s);
    let n = 1 + (Array.isArray(s.enum) ? s.enum.length : 0);
    // dereference() resolved each $ref against its base URI into this non-enumerable property.
    const ref = (s as { __absolute_ref__?: unknown }).__absolute_ref__;
    if (typeof ref === 'string') n += size(lookup[ref]);
    for (const k of APPLIED) n += isRecord(s[k]) ? size(s[k]) : 0;
    for (const k of APPLIED_LIST) for (const x of asArray(s[k])) n += size(x);
    for (const k of APPLIED_MAP) if (isRecord(s[k])) for (const x of Object.values(s[k])) n += size(x);
    open.delete(s);
    n = Math.min(n, MAX_EXPANDED_NODES + 1); // keep sums finite for exponential fan-out
    memo.set(s, n);
    return n;
  };
  const n = size(root);
  return cycle ? null : n;
}

/** JSON values in `v`, object keys included (propertyNames validates them); stops counting past `max`. */
function countValues(v: unknown, max: number): number {
  let n = 0;
  const stack = [v];
  while (stack.length && n <= max) {
    const x = stack.pop();
    n++;
    if (x === null || typeof x !== 'object') continue;
    if (!Array.isArray(x)) n += Object.keys(x).length;
    for (const y of Array.isArray(x) ? x : Object.values(x)) {
      if (n + stack.length > max) return max + 1;
      stack.push(y);
    }
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// Untrusted descriptions (spec §9.6.3, §9.6.6)

/**
 * `[untrusted page tool from <origin>] <description>`, whitespace/control/format characters
 * (including bidi overrides and zero-width characters) collapsed to single spaces, cut to
 * LIMITS.pageToolDescriptionBytes UTF-8 bytes without splitting a character.
 */
export function untrustedDescription(origin: string, description: string): string {
  const body = description.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return truncateUtf8(defang(`[untrusted page tool from ${origin}] ${body}`), LIMITS.pageToolDescriptionBytes);
}

export function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** At most `maxBytes` UTF-8 bytes, ending in `…` when cut; never splits a code point or surrogate pair. */
export function truncateUtf8(s: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(s).length <= maxBytes) return s;
  const ellipsis = maxBytes >= 3 ? '…' : '';
  // encodeInto stops before a code point that doesn't fit; `read` counts whole UTF-16 units.
  const { read } = enc.encodeInto(s, new Uint8Array(Math.max(0, maxBytes - ellipsis.length * 3)));
  return s.slice(0, read) + ellipsis;
}

// ---------------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isRecord(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}
