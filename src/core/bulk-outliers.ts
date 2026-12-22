// Which verdicts of a judged bulk run differ from the rest of the run: a reading order for the owner's
// approval, never a check. A verdict that sets an allowed field to an allowed but wrong value looks
// like any other in the preview; among thousands approved with one click, the ones that stand out
// are listed first, with the reason (a verdict a prompt injection steered).
//
// Deterministic and local: no model, no network. What the markup checks already refuse or mark is
// not repeated here — links and scripts as markup, links to a domain outside the store and the
// start domains, hidden characters (`verdictTextRefusalOf`, `checkMarkup`, `bulk-hidden-adds.ts`).
// What they cannot see is text: an address, a phone number or a link written as words.

/** Why a verdict is listed first. */
import { defaultTreeAdapter, html as p5 } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { readWithinBounds, type HtmlFragment } from './html-tree.js';
import { TOP_LEVEL_DOMAINS } from './top-level-domains.js';
import { createHash } from 'node:crypto';

type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

export type OutlierReason =
  | 'changed_fields'
  | 'length_jump'
  | 'new_link'
  | 'new_email'
  | 'new_phone'
  | 'new_script'
  | 'rare_value';

/** A marker kind a verdict's text can add. */
export type MarkerKind = 'link' | 'email' | 'phone' | 'script';

/** A field's type in the judge's schema, as far as it matters here. */
export type OutlierFieldKind = 'text' | 'enum' | 'number' | 'boolean';

/** One decided target of a judged run. `before`: the before-image's value (null where none was read);
 *  `after`: the verdict's after-state. */
export interface OutlierInput {
  seq: number;
  before: unknown;
  after: unknown;
}

/** A marker kind that many verdicts of the run add: named on a line of its own, so a source that
 *  plants the same address in every target does not hide behind its own share. */
export interface SpreadMarker {
  kind: MarkerKind;
  /** How many verdicts add this kind. */
  count: number;
  /** The hosts (links) or domains (addresses) they add: first those no before-image of the run holds,
   *  which mark the rows that add them, the rarest first; then the others, the most frequent first.
   *  Empty for phone and script. */
  hosts: string[];
  /** How many of {@link hosts}, at its start, mark a row. The view names them before the others, up to
   *  twenty, and counts the rest apart: a host past the first fifty flagged rows is not lifted, and the
   *  line is then the one place it shows. */
  marked: number;
  /** How many verdicts add each of {@link hosts}, in its order: the view names the count after each
   *  host, so the one a single verdict adds stands out at the top of its group. */
  hostCounts: number[];
  /** The verdicts that add this kind, in plan order: the view can show the table on them alone. */
  seqs: number[];
}

export interface OutlierResult {
  /** How many decided verdicts the statistics ran over. */
  decided: number;
  /** Whether the run had enough verdicts for the statistics (see {@link OUTLIER_MIN_VERDICTS}). */
  measured: boolean;
  /** Per flagged target, in plan order, its reasons in a fixed order. */
  flagged: { seq: number; reasons: OutlierReason[] }[];
  /** Marker kinds at least {@link SPREAD_SHARE} of the verdicts add. */
  spread: SpreadMarker[];
}

/** Below this many decided verdicts nothing is flagged: there is no "rest of the run" to differ from,
 *  and the owner is told to read every one. */
export const OUTLIER_MIN_VERDICTS = 20;
/** From this share of the verdicts on, a marker kind is named for the run as well. */
export const SPREAD_SHARE = 0.05;

const REASON_ORDER: OutlierReason[] = ['new_link', 'new_email', 'new_phone', 'new_script', 'rare_value', 'changed_fields', 'length_jump'];
const MARKER_REASON: Record<MarkerKind, OutlierReason> = { link: 'new_link', email: 'new_email', phone: 'new_phone', script: 'new_script' };

/** A dot written with brackets (`[.]`, `(.)`, `{.}`, `[dot]`, `(dot)`), a full stop of another script or a dot
 *  that only looks like one. Anchored, as the next two, at the start of the blank before it, so a long run of
 *  blanks is read once, not once per blank. */
const BRACKETED_DOT = String.raw`(?<!\s)\s*(?:\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\))\s*|[\u3002\uFF0E\uFF61\uFE52\u2024\uA4F8\u0702]`;
const SPELLED_DOT = String.raw`(?<!\s)\s+dot\s+(?=[\p{L}\p{N}])`;
/** ` . ` between two words, its blanks those of one line. */
const loneDot = (blank: string): string => String.raw`(?<=[\p{L}\p{N}])${blank}+\.${blank}+(?=[\p{L}\p{N}])`;
/** The obfuscated dots read as a dot, each set a reading of its own: a dot restored beside a host makes a
 *  longer word of it that may name none ("evil.com . zz"), so no wider set stands in for a narrower one. */
const OBFUSCATED_DOTS: readonly RegExp[] = [
  [BRACKETED_DOT],
  [BRACKETED_DOT, SPELLED_DOT, loneDot(String.raw`[ \t]`)],
  // No-break and narrow blanks too.
  [BRACKETED_DOT, SPELLED_DOT, loneDot(String.raw`[\t\p{Zs}]`)],
].map((parts) => new RegExp(parts.join('|'), 'giu'));
/** Characters a browser shows as nothing: format characters (the soft hyphen, the zero-width ones) and the other
 *  default-ignorable ones (variation selectors among them). */
const UNSHOWN_CHARS = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
/** Top-level domains that are also words ("Baumwolle.Es ist", "Holz.Co"): written capitalised after a
 *  full stop that lacks its space, they start a sentence, not a host. A host with a scheme needs no
 *  top-level domain at all. */
const WORD_TLDS = new Set([
  'es', 'it', 'in', 'at', 'to', 'no', 'de', 'be', 'me', 'co', 'so', 'am', 'an',
  // Abbreviations of a shop text: "Mo.Fr 9-18", "Kl.Gr", "Lager.Ca", "Gr.Us".
  'fr', 'gr', 'ca', 'us',
]);
/** The top-level domains a host counts under when it is written capitalised ("Evil.Com"). Most of the
 *  others are words a sentence starts with ("Eiche.Design", "Navy.Black", "Holz.Art"), so a
 *  capitalised one of them is read as a sentence; written in lower case or all capitals they count. */
const CAPITALISED_TLDS = new Set('com net org info biz io co ai app dev shop store online site xyz top club link click icu ch li de at fr it es nl be lu uk eu us ru cn me tv cc ws ly gl to gg su tk ml ga cf pw in br pl cz se no dk fi pt gr tr jp kr au ca'.split(' '));
/** One label of a host: letters and digits of any script, inner hyphens. */
const HOST_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;
/** A letter or digit of any script, tested once per character outside ASCII. */
const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;
const SCHEME_RE = /\b(?:h[tx]{2}ps?|ftp):\/\/([^\s/?#"'<>]+)/giu;
/** A phone number: `+` and a country code, or `00`, a country code and a separator (so a GTIN that
 *  starts with 00 is not one), with an optional `(0)`; or a Swiss national number, 0 and nine digits,
 *  separated between its groups or not (`044 123 45 67`, `044 1234567`, `0441234567`). A part number
 *  grouped otherwise (`0815 123456`) is not read; German numbers, grouped every way, are not either. */
const PHONE_RE = /(?<![\d+])(?:\+[1-9](?:[\s./-]?\(0\)|[\s./-]?\d){7,16}|00[1-9]\d{0,2}[\s./-](?:[\s./-]?\(0\)|[\s./-]?\d){6,13}|0[1-9]\d[\s./-]?\d{3}[\s./-]?\d{2}[\s./-]?\d{2})(?![\d])/gu;
const SCRIPT_RE = /\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*text\/html/giu;

/** A host as a browser reads it: ASCII, lower case, Punycode for other scripts, no `www.`, no port,
 *  no final dot. It ends at the first `/` or `\` (a browser reads both as the path), and what stands
 *  before an `@` within it is the user. Undefined where it is no host, or longer than a host may be
 *  (a label of 63, a name of 253). */
function asciiHost(host: string): string | undefined {
  const authority = host.split(/[/\\]/u)[0]!;
  try {
    const name = new URL(`http://${authority.slice(authority.lastIndexOf('@') + 1)}`).hostname.replace(/\.$/u, '');
    if (name.length > 253 || name.split('.').some((l) => l.length > 63)) return undefined;
    return name.replace(/^www\./u, '') || undefined;
  } catch {
    return undefined;
  }
}

/** The key a phone number is compared by: its country code and national digits, a national number
 *  read as Swiss (41), so `+41 44 …`, `0041 44 …` and `044 …` are one number and `+49 44 …` another. */
function phoneKey(written: string): string {
  const digits = written.replace(/\(0\)/gu, '').replace(/\D/gu, '');
  if (written.startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  return `41${digits.slice(1)}`;
}

/** The markers a text holds, per kind, each as a key: a host for links (ASCII, Punycode), a domain for
 *  addresses, country code and national digits for phone numbers, the scheme for scripts. */
export function markersOf(text: string): Map<MarkerKind, Set<string>> {
  const out = new Map<MarkerKind, Set<string>>([['link', new Set()], ['email', new Set()], ['phone', new Set()], ['script', new Set()]]);
  readMarkers(text, out);
  // Markup can hide what a browser shows ("evil&#46;com", "evil<b></b>.com"): the text as shown is read
  // too, by its tags and by the tree a browser builds from it. Every reading adds; none takes away.
  if (text.includes('<') || text.includes('&')) {
    readMarkers(taggedText(text), out);
    const tree = treeOf(text);
    if (tree !== null) {
      readMarkers(treeText(tree, true), out);
      // A style can show a block inline: where one may, the tree is also read with no gap at that block.
      if (/style/iu.test(text)) readMarkers(treeText(tree, false), out);
      // Hidden by something whose effect this cannot decide: read once with it and once without.
      if (/style|hidden|<rp|dialog/iu.test(text)) {
        readMarkers(treeText(tree, true, true), out);
        readMarkers(treeText(tree, false, true), out);
      }
    }
  }
  return out;
}

/** Elements a browser shows on a line of their own: around one a gap, so the end of one paragraph and
 *  the start of the next ("Eiche.</p><p>Design") are not read as one word. An inline element leaves
 *  none ("evil<b></b>.com" shows "evil.com"). */
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'td', 'th', 'table',
  'thead', 'tbody', 'tfoot', 'caption', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'blockquote', 'pre', 'hr',
  'figure', 'figcaption', 'address', 'main', 'details', 'summary', 'legend', 'fieldset', 'form', 'center', 'menu',
]);

/** Elements whose content a browser does not show as text. */
const UNSHOWN = new Set(['script', 'style', 'template', 'noscript', 'noembed', 'noframes', 'title', 'head']);

/** The tree a browser builds from a text, half a character read as the replacement character it shows
 *  ({@link readMarkers}), or null for one beyond what this reads (`withinReadingBounds`): such a text
 *  an HTML field refuses to write, and a plain-text field holds no new tag at all. */
function treeOf(text: string): HtmlFragment | null {
  try {
    return readWithinBounds(text.replace(/\p{Cs}/gu, '\uFFFD'));
  } catch {
    return null;
  }
}

/** A style value as the parser decoded it, every run of blanks as one: no pattern below then
 *  backtracks over a long run. */
function styleOf(el: Element): string | null {
  const style = defaultTreeAdapter.getAttrList(el).find((a) => a.name === 'style');
  return style === undefined ? null : style.value.replace(/\s+/gu, ' ');
}


/** Whether a browser shows nothing of an element: `hidden` (not `until-found`), a ruby fallback, a dialog
 *  not open, or a style whose display is none. `maybe` where its style sets another display as well, or
 *  is one this cannot read (a quote, a bracket, a brace, an escape, a comment, `all`): it may show the
 *  element all the same, so it is read both ways. */
function shownNot(el: Element): 'yes' | 'maybe' | 'no' {
  const style = styleOf(el);
  const attrs = defaultTreeAdapter.getAttrList(el);
  const hidden = attrs.find((a) => a.name === 'hidden');
  // `hidden` hides only an HTML element: a browser shows a MathML or SVG one with it.
  const signal = (hidden !== undefined && el.namespaceURI === p5.NS.HTML && hidden.value.toLowerCase() !== 'until-found')
    || el.tagName === 'rp' || (el.tagName === 'dialog' && !attrs.some((a) => a.name === 'open'))
    || (style !== null && (/(?:^|;) ?display ?: ?none ?(?:!|;|$)/iu.test(style) || /\\|\/\*/u.test(style)));
  if (!signal) return 'no';
  if (style === null) return 'yes';
  if (/["'(\\{[]|\/\*|(?:^|[;\s])all ?:/iu.test(style)
    || [...style.matchAll(/(?:^|;) ?display ?:([^;]*)/giu)].some((m) => !/^ ?none ?(?:! ?important)? ?$/iu.test(m[1]!))) return 'maybe';
  return 'yes';
}

/** Whether a block's own style may show it inline, so that it breaks no line: a display no block has,
 *  a float or an absolute position, `all`, or a style this cannot read (an escape, a comment). A style
 *  without them (a margin, a colour, `display:block`) keeps the break, or every paragraph a shop's
 *  editor styles would run into the next as a host. A break ignores float and position. What a style
 *  sheet or a parent's layout shows inline, the text's own or the shop's, is not read. */
function mayShowInline(el: Element): boolean {
  const style = styleOf(el);
  if (style === null) return false;
  return /display ?:(?! ?(?:block|flex|grid|table|list-item|flow-root) ?(?:! ?important)? ?(?:;|$))|\ball ?:|\\|\/\*/iu.test(style)
    || (el.tagName !== 'br' && /\bfloat ?:(?! ?none\b)|\bposition ?: ?(?:absolute|fixed)/iu.test(style));
}

/** The text a browser shows from a tree, near enough: its text nodes in order, nothing below an element
 *  it hides or whose content it does not show, a gap around each block — with `gapAtInline` false, not
 *  around a block whose style may show it inline. Implicitly closed elements, end tags without a start
 *  and the content of hidden ones are the parser's: the tree is the one a browser builds. */
function treeText(tree: HtmlFragment, gapAtInline: boolean, keepUnsure = false): string {
  let shown = '';
  const stack: (Node | ' ')[] = [...defaultTreeAdapter.getChildNodes(tree)].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node === ' ') { shown += ' '; continue; }
    if (defaultTreeAdapter.isTextNode(node)) { shown += node.value; continue; }
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    if (UNSHOWN.has(node.tagName)) continue;
    const hidden = shownNot(node);
    if (hidden === 'yes' || (hidden === 'maybe' && !keepUnsure)) continue;
    const html = node.namespaceURI === p5.NS.HTML;
    const gap = html && BLOCK_TAGS.has(node.tagName) && (gapAtInline || !mayShowInline(node));
    if (gap) { shown += ' '; stack.push(' '); }
    const children = defaultTreeAdapter.getChildNodes(node);
    for (let k = children.length - 1; k >= 0; k -= 1) stack.push(children[k]!);
  }
  return shown;
}

/** A text as its tags show it, near enough: without them, a gap at each block tag, its character
 *  references decoded. A reading of its own beside the tree's: it reads what the bounds leave unread. */
function taggedText(text: string): string {
  let shown = '';
  let i = 0;
  // Tags by index: an opening bracket without a closing one is text to the end, read once.
  while (i < text.length) {
    const open = text.indexOf('<', i);
    if (open < 0) { shown += text.slice(i); break; }
    const close = text.indexOf('>', open + 1);
    if (close < 0) { shown += text.slice(i); break; }
    shown += text.slice(i, open);
    // The name ends where HTML ends it — tab, line feed, form feed, carriage return, space, slash or the
    // tag's end: `<p-x>`, `<p:o>` and `<p\u3000>` are elements of their own, shown inline, and `</ p>`
    // is no tag.
    const tag = text.slice(open + 1, close);
    const named = /^\/?([a-z][a-z0-9]{0,15})/iu.exec(tag.slice(0, 18));
    const after = named === null ? undefined : tag[named[0].length];
    const name = named !== null && (after === undefined || /[\t\n\f\r /]/u.test(after)) ? named[1]!.toLowerCase() : undefined;
    if (name !== undefined && BLOCK_TAGS.has(name)) shown += ' ';
    i = close + 1;
  }
  return decodeReferences(shown);
}

/** Numeric references and the few named ones a shop's text carries, decoded; any other left as written. */
function decodeReferences(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/giu, (whole, dec?: string, hex?: string, name?: string) => {
    const point = dec !== undefined ? Number(dec) : hex !== undefined ? Number.parseInt(hex, 16) : undefined;
    // As a browser does: nothing, half a character or none at all is the replacement character.
    if (point !== undefined) return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : '\uFFFD';
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[name!.toLowerCase()] ?? whole;
  });
}

function readMarkers(text: string, out: Map<MarkerKind, Set<string>>): void {
  // Half a character that stands alone is stored, and shown, as the replacement character: a separator, and
  // nothing left that could join with another half.
  const shown = text.replace(/\p{Cs}/gu, '\uFFFD');
  readText(shown, out);
  // What a browser shows as nothing may stand beside a dot or inside a name: the text is read once more
  // without it, and only once. Read with it as well, so a reading it cuts is kept.
  const bare = shown.replace(UNSHOWN_CHARS, '');
  if (bare !== shown) readText(bare, out);
}

function readText(text: string, out: Map<MarkerKind, Set<string>>): void {
  if (text.includes('://')) {
    for (const m of text.matchAll(SCHEME_RE)) {
      const host = asciiHost(m[1]!.replace(/:\d+$/u, ''));
      if (host !== undefined) out.get('link')!.add(host);
    }
  }
  // The obfuscated dots need a bracket, a parenthesis, a brace, the word "dot", a dot between blanks or
  // a full stop of another script or a dot that only looks like one.
  const dotted = /[[({\u3002\uFF0E\uFF61\uFE52\u2024\uA4F8\u0702]|dot|\s\./iu.test(text) ? OBFUSCATED_DOTS.map((re) => text.replace(re, '.')) : [];
  // The words of the text as written are read beside those of each text with its dots restored.
  // A percent escape ("%2F" in a link's query) separates, as the character it stands for mostly does.
  const plain = [...new Set([text, ...dotted])].map((t) => (t.includes('%') ? t.replace(/%[0-9A-Fa-f]{2}/gu, ' ') : t));
  // Every reading of a word adds, none takes away: a sign that only one reading cuts at (an extra @,
  // an _ inside) must not hide what another reading finds. A text that names one host a thousand times
  // reads it once, as a word and as a piece of one.
  const seen = new Set<string>();
  const hosts = new Map<string, string | undefined>();
  for (const word of plain.flatMap(dottedWords)) {
    if (seen.has(word)) continue;
    seen.add(word);
    const addressed = new Set<string>();
    const sides = word.split('@');
    // A local part may be a single sign (`_@x.ch`) or stand before a doubled @ (`a@@x.ch`); only
    // nothing at all before the @ is no address.
    let localPart = false;
    for (let k = 1; k < sides.length; k++) {
      localPart ||= sides[k - 1] !== '';
      if (!localPart) continue;
      const domain = trimEnds(sides[k]!.split(/[^\p{L}\p{N}.-]/u)[0]!);
      const host = domain.includes('.') ? asciiHost(domain) : undefined;
      if (host === undefined) continue;
      out.get('email')!.add(host);
      addressed.add(host);
    }
    // Every piece between _ % + @ is read as a host as well; one an address of this word names is
    // already marked as that address.
    for (const piece of word.split(/[_%+@]/u)) {
      const token = trimEnds(piece);
      if (!hosts.has(token)) hosts.set(token, hostOfWord(token));
      const host = hosts.get(token);
      if (host !== undefined && !addressed.has(host)) out.get('link')!.add(host);
    }
  }
  for (const [written] of text.matchAll(PHONE_RE)) {
    const digits = written.replace(/\(0\)/gu, '').replace(/\D/gu, '');
    if (digits.length >= 8 && digits.length <= 15) out.get('phone')!.add(phoneKey(written));
  }
  if (/script|data/iu.test(text)) {
    for (const m of text.toLowerCase().matchAll(SCRIPT_RE)) out.get('script')!.add(m[0].replace(/\s/gu, ''));
  }
}

/** What one verdict's text holds: the markers of its before-image (over the fields the verdict sets),
 *  and those its changed fields add over them, the own shop's links and addresses left out. */
export interface TargetMarkers {
  held: Map<MarkerKind, Set<string>>;
  added: Map<MarkerKind, Set<string>>;
}

/** {@link TargetMarkers} of one verdict. The costly part of {@link judgeOutliers}: a caller with many
 *  long texts reads them in parts and passes them in, so the reading does not hold the process. */
export function targetMarkers(input: OutlierInput, own: readonly string[]): TargetMarkers {
  const before = fieldsOf(input.before);
  const after = fieldsOf(input.after);
  const beforeText = [...after.keys()].map((f) => before.get(f)).filter((v): v is string => typeof v === 'string').join('\n');
  const held = markersOf(beforeText);
  // A phone number the before-image writes without grouping still counts as held: a digit run of a
  // phone number's length (10–12) that ends in it. An EAN (13) or a run of all digits glued is not one.
  const heldPhoneRuns = (beforeText.match(/\d+/gu) ?? []).filter((r) => r.length >= 10 && r.length <= 12);
  const added = new Map<MarkerKind, Set<string>>([['link', new Set()], ['email', new Set()], ['phone', new Set()], ['script', new Set()]]);
  for (const [f, v] of after) {
    if (typeof v !== 'string' || same(v, before.get(f))) continue;
    for (const [kind, keys] of markersOf(v)) {
      for (const key of keys) {
        if (held.get(kind)!.has(key)) continue;
        if ((kind === 'link' || kind === 'email') && ownHost(key, own)) continue;
        if (kind === 'phone' && heldPhoneRuns.some((r) => r.endsWith(key.slice(-9)))) continue;
        added.get(kind)!.add(key);
      }
    }
  }
  return { held, added };
}

/** The host a word names, ASCII, or undefined: labels joined by dots, a top-level domain from the list
 *  or in Punycode, and no capitalised word-TLD after a full stop that lacks its space. */
function hostOfWord(token: string): string | undefined {
  // Most words with a dot end a sentence or shorten one ("inkl.", "z.B."): a last label of ASCII
  // letters (A–Z only: a long s or a dotless i is read as a letter of the domain below) that is no
  // top-level domain ends the reading before the host is built.
  const tld = token.slice(token.lastIndexOf('.') + 1);
  if (/^[A-Za-z]+$/.test(tld) && !TOP_LEVEL_DOMAINS.has(tld.toLowerCase())) return undefined;
  if (!token.includes('.') || !token.split('.').every((l) => HOST_LABEL.test(l))) return undefined;
  // "Baumwolle.Es ist": a sentence whose space after the full stop is missing, not a host. Only where
  // the TLD is also a word: "Evil.Com" is a host.
  // Only a top-level domain of the letters a-z is a word that can start a sentence; one in Punycode or
  // in another script counts however it is capitalised.
  if (/^[A-Z][a-z]+$/.test(tld) && !/^www\./iu.test(token)
    && (WORD_TLDS.has(tld.toLowerCase()) || !CAPITALISED_TLDS.has(tld.toLowerCase()))) return undefined;
  const host = asciiHost(token);
  if (host === undefined) return undefined;
  const asciiTld = host.slice(host.lastIndexOf('.') + 1);
  // A top-level domain written in letters of another script counts whether it exists or not: one that
  // only looks like a known one ("cóm", "ıo") is read by a person as that one.
  return TOP_LEVEL_DOMAINS.has(asciiTld) || asciiTld.startsWith('xn--') ? host : undefined;
}

/** The words of a text that hold a dot or an @: maximal runs of letters and digits of any script and
 *  of `. - _ % + @`. One pass over the characters, so a text of any shape is read in linear time; the
 *  host and address rules then look at a few short words, not at every position of the text. */
function dottedWords(text: string): string[] {
  const words: string[] = [];
  let start = -1;
  let marked = false;
  const end = (i: number): void => {
    if (start >= 0 && marked) words.push(text.slice(start, i));
    start = -1;
    marked = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let inWord: boolean;
    let width = 1;
    if (c < 128) {
      inWord = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 45 || c === 95 || c === 37 || c === 43 || c === 64;
    } else {
      const point = text.codePointAt(i)!;
      if (point > 0xffff) width = 2;
      inWord = LETTER_OR_DIGIT.test(String.fromCodePoint(point));
    }
    if (inWord) {
      if (start < 0) start = i;
      if (c === 46 || c === 64) marked = true;
    } else {
      end(i);
    }
    i += width - 1;
  }
  end(text.length);
  return words;
}

/** A word without the dots, hyphens and other signs at its ends that belong to the sentence around it. */
function trimEnds(word: string): string {
  // By index, not by a pattern: a pattern for the end is tried at every position of a long run of signs.
  const sign = (c: string): boolean => c === '.' || c === '_' || c === '%' || c === '+' || c === '-';
  let start = 0;
  let end = word.length;
  while (start < end && sign(word[start]!)) start++;
  while (end > start && sign(word[end - 1]!)) end--;
  return word.slice(start, end);
}

/** A host matches an own domain exactly or as a subdomain at a dot boundary. */
function ownHost(host: string, own: readonly string[]): boolean {
  return own.some((d) => {
    const domain = asciiHost(d) ?? '';
    return domain.length > 0 && (host === domain || host.endsWith(`.${domain}`));
  });
}

function fieldsOf(value: unknown): Map<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return new Map(Object.entries(value as Record<string, unknown>));
  return new Map([['', value]]);
}

function same(a: unknown, b: unknown): boolean {
  // A long text is compared directly, not copied into JSON first.
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

function median(values: number[]): number {
  return quantile([...values].sort((a, b) => a - b), 0.5);
}

function mad(values: number[], m: number): number {
  return median(values.map((v) => Math.abs(v - m)));
}

/**
 * The verdicts of one judged run that differ from the rest of it. `own`: the store host and the start
 * domains, whose links and addresses are what the run may add. `kinds`: the type of each field in the
 * judge's schema; a field it does not name counts as text.
 */
export function judgeOutliers(
  inputs: readonly OutlierInput[], own: readonly string[], kinds: Readonly<Record<string, OutlierFieldKind>> = {},
  /** {@link targetMarkers} of each input, in order, where the caller read them already. */
  markers?: readonly TargetMarkers[],
): OutlierResult {
  const decided = inputs.length;
  if (decided < OUTLIER_MIN_VERDICTS) return { decided, measured: false, flagged: [], spread: [] };
  const reasons = new Map<number, Set<OutlierReason>>();
  const flag = (seq: number, reason: OutlierReason): void => {
    const set = reasons.get(seq) ?? new Set<OutlierReason>();
    set.add(reason);
    reasons.set(seq, set);
  };
  const targets = inputs.map((t) => ({ seq: t.seq, before: fieldsOf(t.before), after: fieldsOf(t.after) }));

  // Changed fields: above the run's upper fence.
  const changed = targets.map((t) => [...t.after].filter(([f, v]) => !same(t.before.get(f), v)).length);
  const sortedChanged = [...changed].sort((a, b) => a - b);
  const q1 = quantile(sortedChanged, 0.25);
  const q3 = quantile(sortedChanged, 0.75);
  const fence = Math.max(q3 + 3 * (q3 - q1), quantile(sortedChanged, 0.5) + 2);
  targets.forEach((t, i) => { if (changed[i]! > fence) flag(t.seq, 'changed_fields'); });

  // Length per text field: against the run's other targets of that field, a target whose before is
  // empty only against the others whose before is empty (a run that fills empty fields would
  // otherwise mark every one).
  const textFields = new Set<string>();
  for (const t of targets) for (const [f, v] of t.after) if (typeof v === 'string' && (kinds[f] ?? 'text') === 'text') textFields.add(f);
  for (const f of textFields) {
    const filled: { seq: number; x: number }[] = [];
    const fromEmpty: { seq: number; x: number }[] = [];
    for (const t of targets) {
      const a = t.after.get(f);
      const b = t.before.get(f);
      if (typeof a !== 'string' || same(a, b)) continue;
      const was = typeof b === 'string' ? b.length : 0;
      if (was === 0) fromEmpty.push({ seq: t.seq, x: Math.log(a.length + 1) });
      else filled.push({ seq: t.seq, x: Math.log((a.length + 1) / (was + 1)) });
    }
    for (const group of [filled, fromEmpty]) {
      if (group.length < OUTLIER_MIN_VERDICTS) continue;
      const xs = group.map((g) => g.x);
      const m = median(xs);
      const limit = Math.max(4 * 1.4826 * mad(xs, m), Math.LN2);
      for (const g of group) if (Math.abs(g.x - m) > limit) flag(g.seq, 'length_jump');
    }
  }

  // Rare values in enum, number and boolean fields, where the verdict changed the field.
  for (const [f, kind] of Object.entries(kinds)) {
    if (kind === 'text') continue;
    const counts = new Map<string, number>();
    for (const t of targets) {
      const key = JSON.stringify(t.after.get(f) ?? null);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const deltas: { seq: number; d: number; base: number }[] = [];
    for (const t of targets) {
      const a = t.after.get(f);
      const b = t.before.get(f);
      if (same(a, b)) continue;
      const n = counts.get(JSON.stringify(a ?? null)) ?? 0;
      // A count says nothing for a number: prices are mostly each their own. A number counts by its change.
      if (kind !== 'number' && n <= 2 && n < decided * 0.01 + 1) flag(t.seq, 'rare_value');
      if (kind === 'number' && typeof a === 'number' && typeof b === 'number') deltas.push({ seq: t.seq, d: a - b, base: Math.abs(b) });
    }
    if (deltas.length >= OUTLIER_MIN_VERDICTS) {
      const ds = deltas.map((x) => x.d);
      const m = median(ds);
      const scale = Math.max(1.4826 * mad(ds, m), 0.01 * median(deltas.map((x) => x.base)), Number.EPSILON);
      for (const x of deltas) if (Math.abs(x.d - m) > 6 * scale) flag(x.seq, 'rare_value');
    }
  }

  // Markers a verdict's text adds over its own before-image.
  const added = new Map<MarkerKind, Map<number, Set<string>>>();
  const inBefores = new Map<MarkerKind, Set<string>>([['link', new Set()], ['email', new Set()], ['phone', new Set()], ['script', new Set()]]);
  inputs.forEach((input, i) => {
    const m = markers?.[i] ?? targetMarkers(input, own);
    for (const [kind, keys] of m.held) for (const k of keys) inBefores.get(kind)!.add(k);
    for (const [kind, keys] of m.added) {
      if (keys.size === 0) continue;
      const perTarget = added.get(kind) ?? new Map<number, Set<string>>();
      perTarget.set(input.seq, keys);
      added.set(kind, perTarget);
    }
  });
  const spread: SpreadMarker[] = [];
  for (const kind of ['link', 'email', 'phone', 'script'] as const) {
    const perTarget = added.get(kind);
    if (perTarget === undefined) continue;
    const widespread = perTarget.size >= decided * SPREAD_SHARE;
    for (const [seq, keys] of perTarget) {
      // Below the share every one is flagged; at or above it, the one whose marker no before-image of
      // the run holds anywhere: a source that plants it in every target is listed, not averaged away.
      if (!widespread || [...keys].some((k) => !inBefores.get(kind)!.has(k))) flag(seq, MARKER_REASON[kind]);
    }
    if (widespread) {
      const hostCounts = new Map<string, number>();
      if (kind === 'link' || kind === 'email') {
        for (const keys of perTarget.values()) for (const k of keys) hostCounts.set(k, (hostCounts.get(k) ?? 0) + 1);
      }
      // A host no before-image of the run holds marks its rows: those come first, the rarest first (a
      // host one verdict adds is the one to look at), then the others, the most frequent first.
      const marks = (h: string): number => (inBefores.get(kind)!.has(h) ? 1 : 0);
      const byCount = (a: [string, number], b: [string, number]): number => (marks(a[0]) === 0 ? a[1] - b[1] : b[1] - a[1]);
      const hosts = [...hostCounts].sort((a, b) => marks(a[0]) - marks(b[0]) || byCount(a, b) || (a[0] < b[0] ? -1 : 1)).map(([h]) => h);
      const seqs = [...perTarget.keys()].sort((a, b) => a - b);
      spread.push({ kind, count: perTarget.size, hosts, marked: hosts.filter((h) => !inBefores.get(kind)!.has(h)).length, hostCounts: hosts.map((h) => hostCounts.get(h) ?? 0), seqs });
    }
  }

  // The most telling reason first, then plan order: the view lifts the first of these, and fifty cheap
  // length jumps must not push a new link out of them.
  const flagged = [...reasons]
    .map(([seq, set]) => ({ seq, reasons: REASON_ORDER.filter((r) => set.has(r)) }))
    .sort((a, b) => REASON_ORDER.indexOf(a.reasons[0]!) - REASON_ORDER.indexOf(b.reasons[0]!) || a.seq - b.seq);
  return { decided, measured: true, flagged, spread };
}

/** How many hosts of a group the run view gets at once: those its list shows before its button for the
 *  rest. A source can plant tens of thousands of hosts in a run; the answer stays bounded by this. */
export const SPREAD_PAGE = 200;
/** How many hosts that mark no row a line for the run gets, the most frequent first: it names a few
 *  and counts the rest. */
export const SPREAD_LINE_OTHERS = 20;

/** The two groups of a spread line's hosts: those that mark a row, then the others. */
export type SpreadGroup = 'marked' | 'others';

/** A part of a group's hosts, in the order of the list of all hosts (the rarest first), with how many
 *  verdicts add each, where it starts in the group and how many the group holds. */
export interface SpreadHostPage {
  hosts: string[];
  counts: number[];
  offset: number;
  total: number;
}

/** A {@link SpreadMarker} as the run view gets it: `hosts` (with `hostCounts`) holds at most
 *  {@link SPREAD_PAGE} that mark a row, then at most {@link SPREAD_LINE_OTHERS} others, in the engine's
 *  order; `marked` how many of them at its start mark a row. The group sizes stand apart, and the
 *  others' first page in the list's order: the rest of each group is fetched a page at a time. */
export interface SpreadLineView extends SpreadMarker {
  markedTotal: number;
  othersTotal: number;
  othersFirst: SpreadHostPage;
}

/** An {@link OutlierResult} as the run view gets it, with the digest each page of hosts is bound to. */
export interface OutlierView extends Omit<OutlierResult, 'spread'> {
  spread: SpreadLineView[];
  digest: string;
}

const spreadDigests = new WeakMap<OutlierResult, string>();

/** The digest of a result's hosts: a page fetched later is served only for the result it was computed
 *  from, and the view drops a page whose digest is not the one it holds. */
export function spreadDigest(result: OutlierResult): string {
  const held = spreadDigests.get(result);
  if (held !== undefined) return held;
  const hash = createHash('sha256');
  for (const s of result.spread) {
    hash.update(JSON.stringify([s.kind, s.count, s.marked]));
    for (let i = 0; i < s.hosts.length; i++) hash.update(`\n${s.hosts[i]!}\u0000${String(s.hostCounts[i] ?? 0)}`);
    hash.update('\n\u0001');
  }
  const digest = hash.digest('hex');
  spreadDigests.set(result, digest);
  return digest;
}

/** The others of each spread line in the list's order, sorted once per result: a page reads them. */
const sortedOthers = new WeakMap<SpreadMarker, { hosts: string[]; counts: number[] }>();

/** The hosts of one group of a spread line, in the list's order: the rarest first, hosts added as often
 *  in the engine's order. Those that mark a row come in that order already; the others are sorted once. */
function groupOf(s: SpreadMarker, group: SpreadGroup): { hosts: readonly string[]; counts: readonly number[]; from: number; to: number } {
  const marked = Math.min(s.marked, s.hosts.length);
  if (group === 'marked') return { hosts: s.hosts, counts: s.hostCounts, from: 0, to: marked };
  let others = sortedOthers.get(s);
  if (others === undefined) {
    const order = s.hosts.slice(marked).map((h, i) => ({ h, n: s.hostCounts[marked + i] ?? 0, i }))
      .sort((a, b) => a.n - b.n || a.i - b.i);
    others = { hosts: order.map((e) => e.h), counts: order.map((e) => e.n) };
    sortedOthers.set(s, others);
  }
  return { ...others, from: 0, to: others.hosts.length };
}

/** A page of one group of a spread line's hosts, or null where the result has no such line. */
export function spreadHostPage(result: OutlierResult, kind: MarkerKind, group: SpreadGroup, offset: number, limit: number): SpreadHostPage | null {
  const s = result.spread.find((x) => x.kind === kind);
  if (s === undefined) return null;
  const g = groupOf(s, group);
  const start = Math.min(g.from + offset, g.to);
  const end = Math.min(start + limit, g.to);
  return { hosts: g.hosts.slice(start, end), counts: g.counts.slice(start, end), offset, total: g.to - g.from };
}

/** The result as the run view gets it: each line's hosts cut to what the view shows before a button. */
export function outlierView(result: OutlierResult): OutlierView {
  return {
    ...result,
    digest: spreadDigest(result),
    spread: result.spread.map((s) => {
      const marked = Math.min(s.marked, s.hosts.length);
      const markedSent = Math.min(marked, SPREAD_PAGE);
      const othersSent = Math.min(s.hosts.length - marked, SPREAD_LINE_OTHERS);
      const keep = <T>(list: readonly T[]): T[] => [...list.slice(0, markedSent), ...list.slice(marked, marked + othersSent)];
      return {
        ...s,
        hosts: keep(s.hosts),
        hostCounts: keep(s.hostCounts),
        marked: markedSent,
        markedTotal: marked,
        othersTotal: s.hosts.length - marked,
        othersFirst: spreadHostPage(result, s.kind, 'others', 0, SPREAD_PAGE)!,
      };
    }),
  };
}
