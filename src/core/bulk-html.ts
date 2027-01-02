/**
 * The markup check of a bulk run's HTML fields (PRD shopify-preset §20.2 item 5, §21.2 item 4).
 *
 * A verdict or a planner's after-state may rewrite a product description; it may not add
 * markup the owner does not read. The rule works on the `parse5` tree, never on the text:
 * - elements and comments are counted as a multiset of occurrences; one outside a small
 *   allowlist passes only as often as the before-image of that field holds the same
 *   occurrence, its raw-text content and its `template` flag included;
 * - every (namespace, element, attribute, value) the after-state holds is held by the
 *   before-image, or is an `href` on an allowlisted `a` whose target passes the domain rule;
 * - hidden characters count per code point, no more often than in the before-image.
 *
 * The check runs on two trees of the bytes sent: the tree they parse to, and the tree of their
 * canonical round trip, each against the before-image's tree of the same kind. Serialising a
 * `parse5` tree and parsing it again need not give the same tree (foreign content, raw-text
 * parents, form re-nesting), so a value whose canonical form is not stable is refused outright.
 *
 * It never throws on an input: a refusal after the paid model call is a fixed reason (M8).
 */

import { createHash } from 'node:crypto';
import { serialize, defaultTreeAdapter, html as p5 } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { HIDDEN_ALLOWED_MAX, hiddenCharIndexes } from './hidden-chars.js';
import { MARKUP_MAX_BYTES, canonicalHtml, htmlEqual, parseHtmlFragment, parseHtmlFragmentWithLocations, readWithinBounds, withinReadingBounds } from './html-tree.js';
import type { BulkListSourceForm } from './bulk-list.js';

export type HtmlFragment = DefaultTreeAdapterTypes.DocumentFragment;
type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/**
 * The tags of a value that its fragment does not keep: every stretch of the source no node of the
 * tree was built from, whitespace left out. The fragment parse drops a start tag that only has a
 * place at document level, with its attributes, while the page applies those attributes to its own
 * element of that name; it drops an end tag that closes nothing in the fragment, while in the page
 * it closes the theme's element around the value. Neither the tree, the canonical form nor
 * `endsClosed` sees them, so they are read off the source.
 *
 * A text node does not vouch for its whole range: the parser appends the characters after a dropped
 * tag to the text before it and moves the node's end over the tag. Outside an element whose content
 * the tokenizer reads as raw text, a `<` that opens a tag, an end tag or a declaration cannot be a
 * character of the text, so such a text node's source from the first one to its last `>` is reported
 * as one stretch. Not a match cut at the first `>`: a before-image then holds only the same tags with
 * what lies between them, never a prefix cut at a `>` inside a quoted value, nor a CDATA section of
 * foreign content, which is inert text. The text around them stays out, so editing it is no change.
 */
/** Elements whose content the tokenizer reads as text, scripting on: a `<` there is a character. */
const RAW_TEXT_PARENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

export function droppedTagsOf(value: string): string[] {
  const tree = parseHtmlFragmentWithLocations(value);
  const kept = new Uint8Array(value.length);
  // A formatting element the parser rebuilds in a later block carries the span of the tag it was
  // copied from: each span is filled once, not once per copy.
  const filled = new Set<string>();
  const keep = (at: { startOffset: number; endOffset: number } | null | undefined): void => {
    if (!at) return;
    const span = `${at.startOffset}:${at.endOffset}`;
    if (filled.has(span)) return;
    filled.add(span);
    kept.fill(1, at.startOffset, at.endOffset);
  };
  const swallowed: string[] = [];
  const visit = (parent: { childNodes?: Node[] }, rawText: boolean): void => {
    for (const node of parent.childNodes ?? []) {
      if (isElement(node)) {
        keep(node.sourceCodeLocation?.startTag);
        keep(node.sourceCodeLocation?.endTag);
        const raw = node.namespaceURI === p5.NS.HTML && RAW_TEXT_PARENTS.has(node.tagName);
        // Only an HTML template has content: in SVG or MathML it is an ordinary element.
        if (node.tagName === 'template' && node.namespaceURI === p5.NS.HTML) visit(defaultTreeAdapter.getTemplateContent(node as DefaultTreeAdapterTypes.Template), false);
        visit(node, raw);
      } else {
        const at = node.sourceCodeLocation;
        keep(at);
        if (at && node.nodeName === '#text' && !rawText) {
          const source = value.slice(at.startOffset, at.endOffset);
          const first = source.search(/<[A-Za-z/!?]/);
          const last = source.lastIndexOf('>');
          if (first >= 0) swallowed.push(source.slice(first, last > first ? last + 1 : source.length));
        }
      }
    }
  };
  visit(tree, false);
  const dropped: string[] = [...swallowed];
  let from = -1;
  for (let i = 0; i <= value.length; i++) {
    if (i < value.length && kept[i] === 0) {
      if (from < 0) from = i;
    } else if (from >= 0) {
      const stretch = value.slice(from, i);
      if (stretch.trim() !== '') dropped.push(stretch);
      from = -1;
    }
  }
  return dropped;
}

// --- Which fields hold HTML. Only the form knows a field's content type; a key name is no
// evidence. A closed map from the list read, until forms declare it themselves.

const HTML_FIELDS: Readonly<Record<BulkListSourceForm, readonly string[]>> = Object.freeze({
  shopify: Object.freeze(['descriptionHtml']),
  // An image's `alt` is plain text.
  shopify_media: Object.freeze([]),
  // The same store's products, narrowed to a group: the same fields.
  shopify_filtered: Object.freeze(['descriptionHtml']),
  // A metafield of the scalar types a run writes holds no markup Shopify renders as HTML.
  shopify_metafields: Object.freeze([]),
  // A translation run's title and SEO texts are plain text; its description is HTML, checked
  // against the text it translates (`checkTranslatedMarkup`), never against the field's before-image.
  shopify_translation: Object.freeze(['tr_body_html']),
  woocommerce: Object.freeze(['description', 'short_description']),
});

/** The fields of a list form whose values are HTML. Empty for a run without a list form. */
export function htmlFieldsOfListForm(form: BulkListSourceForm | null): readonly string[] {
  return form === null ? [] : HTML_FIELDS[form] ?? [];
}

/** {@link htmlFieldsOfListForm} for a form as the planner or a stored source names it: none for a
 *  name that is no list form (`constructor` included — the map is a plain object). */
export function htmlFieldsOfFormName(form: unknown): readonly string[] {
  return typeof form === 'string' && Object.hasOwn(HTML_FIELDS, form) ? HTML_FIELDS[form as BulkListSourceForm] : [];
}

// --- The extraction.

export type MarkupNamespace = 'html' | 'svg' | 'mathml' | 'other';

/** One element or comment of a tree, as much as tells two apart. */
export interface Occurrence {
  kind: 'element' | 'comment';
  /** Empty for a comment. */
  namespace: MarkupNamespace | '';
  /** The element's name as the tree holds it; empty for a comment. */
  name: string;
  /** Name (with its prefix, `xlink:href`) and decoded value, sorted by name. */
  attributes: (readonly [name: string, value: string])[];
  /** The text below a script, style, raw-text or RCDATA element; a comment's text; else null. */
  text: string | null;
  /** Where that text sits, when elements stand below the element too (a foreign `script` may hold
   *  them): every node below in document order with its depth. Null when no element is below. */
  layout: string | null;
  /** Inside a `template`'s content: inert there, live once lifted out. */
  inTemplate: boolean;
}

/** An element, or one of its attributes with its value. `attribute` null is the element itself.
 *  One held inside a `template`'s content is inert there, so it holds nothing outside. */
export interface Triple {
  namespace: MarkupNamespace;
  element: string;
  attribute: string | null;
  value: string | null;
  inTemplate: boolean;
}

const NAMESPACES: Readonly<Record<string, MarkupNamespace>> = {
  [p5.NS.HTML]: 'html',
  [p5.NS.SVG]: 'svg',
  [p5.NS.MATHML]: 'mathml',
};

/** Elements whose content is code or text the parser does not read as markup. `script` and
 *  `style` in every namespace: in SVG and MathML their body hangs below them as text nodes,
 *  and an inline SVG `<script>` runs. Wider than the PRD's list where the parser has more
 *  raw-text elements (`iframe`, `noframes`, `plaintext`); wider only errs toward refusing. */
export const TEXT_CARRIERS: ReadonlySet<string> = new Set([
  'script', 'style', 'noscript', 'xmp', 'noembed', 'noframes', 'iframe', 'plaintext', 'textarea', 'title',
]);

function isElement(n: Node): n is Element {
  return 'tagName' in n;
}

function childrenOf(n: Node): Node[] {
  if (isElement(n) && n.tagName === 'template' && n.namespaceURI === p5.NS.HTML) {
    return defaultTreeAdapter.getChildNodes(defaultTreeAdapter.getTemplateContent(n as DefaultTreeAdapterTypes.Template));
  }
  return 'childNodes' in n ? n.childNodes : [];
}

/** Every node below `n` in document order, `template` contents included, each with whether it
 *  sits inside a `template`'s content. A loop, not recursion: a value nests as deep as its
 *  bytes allow, and the stack must not decide what a check answers. */
function* descendants(n: Node, inTemplate: boolean): Generator<[Node, boolean]> {
  const stack: [Node, boolean][] = [];
  const push = (p: Node, t: boolean): void => {
    const inner = t || (isElement(p) && p.tagName === 'template' && p.namespaceURI === p5.NS.HTML);
    const kids = childrenOf(p);
    for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i]!, inner]);
  };
  push(n, inTemplate);
  while (stack.length > 0) {
    const [c, t] = stack.pop()!;
    yield [c, t];
    push(c, t);
  }
}

function textBelow(n: Node): string {
  let out = '';
  for (const [c] of descendants(n, false)) if (c.nodeName === '#text') out += (c as DefaultTreeAdapterTypes.TextNode).value;
  return out;
}

/** Text below a foreign text carrier runs or styles by where it sits, not only by what it says:
 *  the same characters split differently between the carrier and elements below it are another
 *  body. Null when only text and comments are below, where the text alone tells. */
function layoutBelow(n: Node): string | null {
  const out: (readonly [number, string, string] | readonly [number, string])[] = [];
  let elementBelow = false;
  const stack: [Node, number][] = [];
  const push = (p: Node, depth: number): void => {
    const kids = childrenOf(p);
    for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i]!, depth]);
  };
  push(n, 1);
  while (stack.length > 0) {
    const [c, depth] = stack.pop()!;
    if (c.nodeName === '#text') out.push([depth, '#text', (c as DefaultTreeAdapterTypes.TextNode).value]);
    else if (c.nodeName === '#comment') out.push([depth, '#comment', (c as DefaultTreeAdapterTypes.CommentNode).data]);
    else if (isElement(c)) {
      elementBelow = true;
      out.push([depth, c.tagName]);
      push(c, depth + 1);
    }
  }
  return elementBelow ? JSON.stringify(out) : null;
}

function attributesOf(el: Element): (readonly [string, string])[] {
  return el.attrs
    .map((a) => [a.prefix ? `${a.prefix}:${a.name}` : a.name, a.value] as const)
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}

/** Every element and comment occurrence of a fragment, `template` contents and foreign
 *  content included, and every triple. An element without attributes is the triple
 *  (element, ∅, ∅), so a bare `<script>` is not invisible. */
export function markupOf(fragment: HtmlFragment): { occurrences: Occurrence[]; triples: Triple[] } {
  const occurrences: Occurrence[] = [];
  const triples: Triple[] = [];
  // A text carrier's content is in its occurrence; below a foreign `script` or `style` there
  // may still be elements, and they count as their own.
  for (const [c, inTemplate] of descendants(fragment, false)) {
    if (c.nodeName === '#comment') {
      occurrences.push({ kind: 'comment', namespace: '', name: '', attributes: [], text: (c as DefaultTreeAdapterTypes.CommentNode).data, layout: null, inTemplate });
      continue;
    }
    if (!isElement(c)) continue;
    const namespace = NAMESPACES[c.namespaceURI] ?? 'other';
    const attributes = attributesOf(c);
    const carrier = TEXT_CARRIERS.has(c.tagName);
    const text = carrier ? textBelow(c) : null;
    const layout = carrier ? layoutBelow(c) : null;
    occurrences.push({ kind: 'element', namespace, name: c.tagName, attributes, text, layout, inTemplate });
    triples.push({ namespace, element: c.tagName, attribute: null, value: null, inTemplate });
    for (const [attribute, value] of attributes) triples.push({ namespace, element: c.tagName, attribute, value, inTemplate });
  }
  return { occurrences, triples };
}

// --- The rule.

/** HTML namespace only: an SVG or MathML `a` is outside it. */
const ALLOWED_ELEMENTS = new Set(['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'a']);

function allowedElement(o: { namespace: string; name: string }): boolean {
  return o.namespace === 'html' && ALLOWED_ELEMENTS.has(o.name);
}

function isLinkTriple(t: Triple): boolean {
  return t.namespace === 'html' && t.element === 'a' && t.attribute === 'href';
}

export type MarkupRefusal =
  | 'element_not_allowed'
  | 'attribute_not_allowed'
  | 'content_changed'
  | 'comment_added'
  | 'new_img'
  | 'new_link_domain'
  | 'new_link_domain_unread'
  | 'url_scheme'
  | 'url_control_char'
  | 'hidden_char'
  | 'not_canonical'
  | 'markup_dropped'
  | 'markup_dropped_before'
  | 'shortcode_changed'
  | 'shortcode_added'
  | 'shortcode_unreadable';

export interface MarkupCheckInput {
  /** The field's before-image; null where the target has none. */
  before: string | null;
  /** The bytes sent: canonical where the form sends the canonical form, raw where it does not. */
  after: string;
  /** The store host the run knows; relative links resolve against it. */
  storeHost: string;
  /** The domains the owner gave at the start. */
  startDomains: readonly string[];
  /** Whether the shop runs shortcodes when it shows the field (a WooCommerce run): there a
   *  shortcode tag the before-image does not hold as often is refused. Which names run depends on
   *  the plugins of each shop, which no run can know, so every bracketed text counts. */
  runsShortcodes: boolean;
}

export type MarkupCheckResult = { ok: true } | {
  ok: false; reason: MarkupRefusal; detail: string;
  /** With `new_link_domain` or `new_link_domain_unread`: the host as the attribute value spells it, before `new URL` folds its
   *  case, decodes its escapes and maps it to Punycode; undefined where the value does not spell it
   *  in a form read here (`hostAsWritten`). */
  hostWritten?: string | undefined;
};

const DETAIL_MAX = 200;

/** Whether a refusal names the domain of a refused link, which the owner's page may show (1010). */
export function carriesLinkDomain(reason: string): boolean {
  return reason === 'new_link_domain' || reason === 'new_link_domain_unread';
}

function refused(reason: MarkupRefusal, detail: string): MarkupCheckResult {
  return { ok: false, reason, detail: detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX)}…` : detail };
}

/** A shortcode's own tag, opening or closing: `[name]`, `[name attr="…"]`, `[/name]`. Taken as any
 *  text from a `[` to the next `]`, not by WordPress's grammar for a name: a store registers names
 *  with digits, `_`, `:` or `.` first or inside (`[3d-gallery]`, `[ns:code]`), writes `=` right after
 *  the name (`[x="…"]`) and allows `[` in an attribute, and a narrower pattern let those pass
 *  unchecked. Bracketed prose that is no shortcode is read as one too, so it is refused rather than
 *  rewritten when it changes. The two brackets of a CDATA opener (`<![CDATA[`) are not a shortcode's:
 *  the shop would read one only under a shortcode named `CDATA`, and the tree checks below are what
 *  judge the section's text.
 *
 *  Both readings below are scans, not regular expressions: `/\[[^\]]*\]/g` reads from every `[` to
 *  the end of the value when no `]` follows, so a value of many `[` took quadratic time — seconds
 *  for a description of some 10'000 brackets, on every preview, verdict and approval. Each scan
 *  here reads every character a bounded number of times. */
function isCdataBracket(value: string, i: number): boolean {
  return (i >= 2 && value.slice(i - 2, i) === '<!') || (i >= 8 && value.slice(i - 8, i) === '<![CDATA');
}

/** Every shortcode tag, as `/(?<!<!|<!\[CDATA)\[[^\]]*\]/g` reads them: from a `[` to the first `]`. */
function shortcodeTagsOf(value: string): string[] {
  return shortcodeTagSpansOf(value).map((t) => t.tag);
}

/** {@link shortcodeTagsOf}, each tag with the offset of its `[`. */
function shortcodeTagSpansOf(value: string): { tag: string; at: number }[] {
  const out: { tag: string; at: number }[] = [];
  let from = 0;
  let close = -1;
  // run-group-starter: a scan of one string in memory; it starts no run, call or timer, and ends at the string's end.
  for (;;) {
    const i = value.indexOf('[', from);
    if (i < 0) break;
    if (close <= i) close = value.indexOf(']', i + 1);
    // No `]` after this `[`, so none after a later one either.
    if (close < 0) break;
    if (isCdataBracket(value, i)) { from = i + 1; continue; }
    out.push({ tag: value.slice(i, close + 1), at: i });
    from = close + 1;
  }
  return out;
}

/** A character WordPress allows in a shortcode's name: no whitespace and none of `[ ] / = < > & " '`. */
const SHORTCODE_NAME_CHAR = /[^\s[\]/=<>&"']/;

/** The length of the name run after the `[` at `i`, in code units, up to `close`. */
function nameRunAt(value: string, i: number, close: number): number {
  let k = i + 1;
  while (k < close && SHORTCODE_NAME_CHAR.test(value[k]!)) k++;
  return k - i - 1;
}

/**
 * The text each paired shortcode encloses, as
 * `/(?<!<!|<!\[CDATA)\[([^\s[\]/=<>&"']+)[^\]]*\]([\s\S]*?)\[\/\1\]/g` reads it: from a `[` whose
 * name runs on to the first `]`, then to the first `[/name]` after it, where `name` is that name or
 * any start of it (the pattern backtracks into the name), the longest that has one. A pair is read
 * on after its closing tag. The closing tags are indexed once, by a trie of their names, so each
 * opening tag reads its own name once. The trie keeps its edges in one map of numbers, and holds
 * no name longer than the longest opening one, which no opening tag could match: a value of one
 * closing tag with a name of a million characters costs no memory for it.
 */
function shortcodeEnclosedOf(value: string): string[] {
  return shortcodePairsOf(value).map((p) => value.slice(p.shut + 1, p.end));
}

/** A pair as {@link shortcodePairsOf} reads it: the `[` of its opening tag, that tag's `]`, the `[`
 *  of its closing tag, the name the two share, and whether `[[…]]` escapes it. `primary` is the
 *  reading the pattern takes (the longest start of the name with a closing tag after it). */
interface ShortcodePair {
  openAt: number;
  shut: number;
  end: number;
  name: string;
  escaped: boolean;
  primary: boolean;
}

/** What the readings beyond the pattern's own may still cost, in characters; `over` is set once a
 *  reading was left out for it. */
interface ReadingBudget { left: number; over: boolean }

/** A character WordPress's pattern lets a name go on with (`(?![\w-])` after it, `\w` without `/u`). */
const SHORTCODE_NAME_GOES_ON = /[A-Za-z0-9_-]/;

/**
 * The pairs {@link shortcodeEnclosedOf} reads, as the pattern there reads them. With `links`, read
 * as WordPress runs them, for the places a link may be printed at: a tag that closes itself
 * (`[x /]`, a `/` right before its `]`) opens no pair, as in WordPress's pattern, so it neither
 * takes a closing tag nor hides a later opening tag of its name.
 *
 * With a budget, a pair is also read where WordPress may run it by a registration the pattern
 * does not assume. An opening tag inside a pair already read is read where its own pair closes
 * after that pair: where the outer name is not registered, or is read by a shorter start that ends
 * before the opening tag, WordPress runs it up to its own closing tag. One that closes inside is
 * read with the text of the pair around it, a level further down. And an opening tag is read as
 * each shorter start of its name that has a closing tag after it and that WordPress ends a name
 * at: it matches a registered name and stops it at any character but a letter, a digit, `_` or
 * `-`, so where `a` is registered it may read `[a.b]` as `a` with an attribute `.b`, enclosing up
 * to `[/a]`. Which names a store registers is not known here, so each such reading is a place of
 * its own. Each of these readings counts its opening tag and text against the budget; once it is
 * spent, no further one is read and `over` is set.
 */
function shortcodePairsOf(value: string, links?: { budget: ReadingBudget | undefined }): ShortcodePair[] {
  const budget = links?.budget;
  // Every `[` the pairs below may open at, with the run of its name.
  const openAt: number[] = [];
  const openClose: number[] = [];
  const openRun: number[] = [];
  let longest = 0;
  let from = 0;
  let close = -1;
  // run-group-starter: a scan of one string in memory; it starts no run, call or timer, and ends at the string's end.
  for (;;) {
    const i = value.indexOf('[', from);
    if (i < 0) break;
    if (close <= i) close = value.indexOf(']', i + 1);
    if (close < 0) break;
    from = i + 1;
    if (isCdataBracket(value, i)) continue;
    const run = nameRunAt(value, i, close);
    if (run === 0) continue;
    if (links !== undefined && value[close - 1] === '/') continue;
    openAt.push(i);
    openClose.push(close);
    openRun.push(run);
    if (run > longest) longest = run;
  }
  if (openAt.length === 0) return [];

  const closers = new Map<string, number[]>();
  // An edge from node n by code unit c is `n * 0x10000 + c`; a node that ends a name maps to it.
  const edges = new Map<number, number>();
  const ends = new Map<number, string>();
  let nodes = 1;
  from = 0;
  close = -1;
  // run-group-starter: a scan of one string in memory; it starts no run, call or timer, and ends at the string's end.
  for (;;) {
    const i = value.indexOf('[/', from);
    if (i < 0) break;
    if (close <= i + 1) close = value.indexOf(']', i + 2);
    if (close < 0) break;
    from = i + 2;
    const length = close - i - 2;
    // No opening name is this long, and a name holds no `[` — one before the `]` ends it.
    if (length === 0 || length > longest) continue;
    if (nameRunAt(value, i + 1, close) !== length) continue;
    const name = value.slice(i + 2, close);
    let at = closers.get(name);
    if (at === undefined) {
      at = [];
      closers.set(name, at);
      let node = 0;
      for (let x = 0; x < name.length; x++) {
        const key = node * 0x10000 + name.charCodeAt(x);
        let child = edges.get(key);
        if (child === undefined) { child = nodes++; edges.set(key, child); }
        node = child;
      }
      ends.set(node, name);
    }
    at.push(i);
  }
  if (closers.size === 0) return [];
  const firstAtOrAfter = (list: number[], x: number): number | undefined => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]! < x) lo = mid + 1; else hi = mid;
    }
    return list[lo];
  };
  const out: ShortcodePair[] = [];
  // A reading beyond the pattern's own, if the budget still holds its cost.
  const afford = (i: number, end: number): boolean => {
    if (budget === undefined) return false;
    if (end - i > budget.left) { budget.over = true; return false; }
    budget.left -= end - i;
    return true;
  };
  let next = 0;
  for (let o = 0; o < openAt.length; o++) {
    const i = openAt[o]!;
    const shut = openClose[o]!;
    const run = openRun[o]!;
    // The starts of the name that are a closing tag's name, shortest first.
    const names: string[] = [];
    let node = 0;
    for (let k = i + 1; k <= i + run; k++) {
      const child = edges.get(node * 0x10000 + value.charCodeAt(k));
      if (child === undefined) break;
      node = child;
      const name = ends.get(node);
      if (name !== undefined) names.push(name);
    }
    // An opening `[` inside a pair already read is read on after it, as the pattern does. For the
    // links, each reading of it whose pair closes after that pair is read as well.
    if (i < next) {
      if (budget === undefined) continue;
      for (let k = names.length - 1; k >= 0; k--) {
        const name = names[k]!;
        if (k < names.length - 1 && SHORTCODE_NAME_GOES_ON.test(value[i + 1 + name.length] ?? '')) continue;
        const end = firstAtOrAfter(closers.get(name)!, shut + 1);
        if (end === undefined || end + name.length + 3 <= next || !afford(i, end)) continue;
        const escaped = value[i - 1] === '[' && value[end + name.length + 3] === ']';
        out.push({ openAt: i, shut, end, name, escaped, primary: false });
      }
      continue;
    }
    let n = names.length - 1;
    for (; n >= 0; n--) {
      const name = names[n]!;
      const end = firstAtOrAfter(closers.get(name)!, shut + 1);
      if (end === undefined) continue;
      // Whether `[[…]]` escapes the pair, which WordPress then prints as it stands.
      const escaped = value[i - 1] === '[' && value[end + name.length + 3] === ']';
      out.push({ openAt: i, shut, end, name, escaped, primary: true });
      next = end + name.length + 3;
      break;
    }
    if (budget === undefined) continue;
    for (let k = n - 1; k >= 0; k--) {
      const name = names[k]!;
      if (SHORTCODE_NAME_GOES_ON.test(value[i + 1 + name.length] ?? '')) continue;
      const end = firstAtOrAfter(closers.get(name)!, shut + 1);
      if (end === undefined || !afford(i, end)) continue;
      const escaped = value[i - 1] === '[' && value[end + name.length + 3] === ']';
      out.push({ openAt: i, shut, end, name, escaped, primary: false });
    }
  }
  return out;
}

/** The text of every shortcode in a value: its tags, and the text it encloses without HTML tags
 *  (a `<img/>` that becomes `<img>` reads the same; an `&` that becomes `&amp;` does not). */
export function shortcodeTextOf(value: string): string[] {
  const enclosed = shortcodeEnclosedOf(value).map((e) => e.replace(/<[^<>]*>/g, ''));
  return [...shortcodeTagsOf(value), ...enclosed];
}

/** The first shortcode text the canonical form does not keep byte for byte, or null. */
export function shortcodeChangedBy(value: string, canonical: string): string | null {
  if (value === canonical) return null;
  const was = shortcodeTextOf(value);
  const now = shortcodeTextOf(canonical);
  for (let i = 0; i < Math.max(was.length, now.length); i++) {
    if (was[i] !== now[i]) return was[i] ?? now[i] ?? null;
  }
  return null;
}

/** A character reference: `&amp;`, `&#38;`, `&#x26;`, `&nbsp;`. */
const CHAR_REFERENCE = /&(?:[A-Za-z][A-Za-z0-9]*|#[0-9]+|#[xX][0-9A-Fa-f]+);/;

/**
 * The first shortcode text of a value that spells a character as a reference and that the
 * before-image does not hold as often, or null. The shop's server reads `&amp;` in a shortcode as
 * the five characters, not as `&`: writing the reference by hand changes the shortcode as the
 * canonical form would. A shortcode the field already holds, references and all, is the owner's own.
 */
export function shortcodeReferenceNotHeld(value: string, before: string): string | null {
  const held = counts(shortcodeTextOf(before));
  for (const text of shortcodeTextOf(value)) {
    if (!CHAR_REFERENCE.test(text)) continue;
    const n = held.get(text) ?? 0;
    if (n === 0) return text;
    held.set(text, n - 1);
  }
  return null;
}

/**
 * The first shortcode tag of a value that its before-image does not hold as often, or null: a
 * multiset, byte for byte, like a comment. Opening, closing and self-closing tags count alike.
 */
export function shortcodeAddedBy(value: string, before: string): string | null {
  const held = counts(shortcodeTagsOf(before));
  for (const tag of shortcodeTagsOf(value)) {
    const n = held.get(tag) ?? 0;
    if (n === 0) return tag;
    held.set(tag, n - 1);
  }
  return null;
}

/**
 * Why writing this value of one HTML field would change a shortcode in it, or null: the
 * `shortcode_changed` refusal of `checkMarkup`, for one field against that field's before-image.
 * The preview asks it per field, so the value it shows the owner is the one refused (1130).
 */
export function shortcodeRefusalOf(after: string, before: string | null): string | null {
  const changed = shortcodeChangedBy(after, canonicalHtml(after));
  if (changed !== null) return `Writing would change the shortcode text: ${changed}`;
  const spelled = shortcodeReferenceNotHeld(after, before ?? '');
  return spelled === null ? null : `The shortcode spells a character as a reference the shop reads literally: ${spelled}`;
}

/**
 * The version of {@link checkMarkup}'s rule. A bulk run keeps the version it was previewed under
 * (`bulk_runs.markup_rule_version`, set by the ledger, never from input). The check before a write
 * is minted always runs the current rule: an older rule is not kept, because every change so far
 * tightened it, and a run approved under the older one would get past exactly what the change
 * closed. What the version buys is the cause: a value the current rule refuses in a run previewed
 * under an older one halts the run as `markupRuleChanged`, not as `contract`.
 * That check before a write runs for a Shopify run only: a WooCommerce run's values are checked
 * when they are previewed or judged, so one previewed under an older rule is written as approved,
 * unless it was read with an older parser ({@link MARKUP_PARSER_RULE_VERSION}).
 * Raise it with every change to what the rule refuses.
 */
export const MARKUP_RULE_VERSION = 8;

/**
 * The first rule version whose values were read with the HTML parser this engine holds (parse5
 * 8.1.1). A run previewed under an earlier one was checked against the trees of another parser:
 * where no check runs again before a write, its values halt the run (`heldUnderOlderParser`,
 * bulk-ledger.ts).
 */
export const MARKUP_PARSER_RULE_VERSION = 5;

/**
 * The serialised form of a value, or `null` where it lies beyond the reading bounds
 * ({@link withinReadingBounds}): the bounds every later reader of a stored value reads it within
 * (the grant's markup check, the send). Serialising writes each element the parser closed or
 * copied with its own end tag and escapes its text, so a value within the bounds can have a form
 * beyond them; it is refused where it is checked, not stored to halt the run where it is sent.
 */
export function canonicalWithinBounds(value: string): string | null {
  const canonical = canonicalHtml(value);
  return withinReadingBounds(canonical) ? canonical : null;
}

/**
 * The bytes a serialised before-image may have where {@link canonicalBeforeWithinBounds} parses it
 * again. A value within the reading bounds serialises to at most about 16 times their bytes: text
 * at most 5 times its bytes (`&` as `&amp;`), attribute text, copies counted in it, at most 7
 * times (`"` as `&quot;`, with the syntax around each attribute), and the tags at most about 3 MB
 * (up to 5,000 written ones with names of up to 192 bytes, and up to 50,000 elements the parser
 * made, with short names). The bound above that is a stop, not a size a value reaches.
 */
export const CANONICAL_MAX_BYTES = 32 * MARKUP_MAX_BYTES;

/**
 * The serialised form of a before-image within the reading bounds, or `null` where parsing it again
 * would leave them. A before-image is the shop's own value, stored and read later as it is: only
 * its form is parsed again, here. The tree, the attribute text and the parse work are bounded as
 * for the value; the tag count and the bytes are not, since they grow by serialising
 * ({@link CANONICAL_MAX_BYTES}): a shop's text of many paragraphs does not lock its field.
 */
export function canonicalBeforeWithinBounds(value: string): string | null {
  const canonical = canonicalHtml(value);
  return withinReadingBounds(canonical, { bytes: CANONICAL_MAX_BYTES, tags: Number.POSITIVE_INFINITY }) ? canonical : null;
}

/**
 * Whether a before-image may hold for markup the value adds. One whose bytes hold a `select` holds
 * for nothing: browsers now keep the elements written inside a `select`, raw-text ones included,
 * where the parser here closes it, so what follows may be text on the page where the tree here
 * holds an element. Read on the bytes, which also see a `select` the tree leaves out.
 */
function holdsForAdded(before: string): boolean {
  return !/<select/i.test(before);
}

/** Whether a verdict's or a plan's value for an HTML field adds markup the owner does not read. */
export function checkMarkup(input: MarkupCheckInput): MarkupCheckResult {
  try {
    if (!withinReadingBounds(input.after) || (input.before !== null && !withinReadingBounds(input.before))) {
      return refused('not_canonical', 'The value or its before-image is larger or nested deeper than this check reads, or cannot be read as HTML.');
    }
    // The serialised forms are parsed again below: the value's within the bounds it is stored and
    // sent within, the before-image's within those of its tree (`canonicalBeforeWithinBounds`).
    const canonical = canonicalWithinBounds(input.after);
    const canonicalBefore = canonicalBeforeWithinBounds(input.before ?? '');
    if (canonical === null || canonicalBefore === null) {
      return refused('not_canonical', 'The value or its before-image is larger or nested deeper than this check reads once serialised.');
    }
    if (canonicalHtml(canonical) !== canonical) {
      return refused('not_canonical', 'The value parses to another tree once serialised.');
    }
    if (!endsClosed(input.after)) {
      return refused('not_canonical', 'The value leaves a tag, a comment, raw text or an element open at its end.');
    }
    const before = input.before ?? '';
    // What the fragment drops, a multiset against the before-image's own, byte for byte. A stretch
    // the before-image does not hold as often is refused: it is the value's own, and the owner
    // never reads it. One it holds is passed, attributed or not, because it never reaches the shop:
    // the run stores and sends the canonical form (1130, `canonicalAfterOf`, the send's
    // `rawHtmlField`), and serialising drops every such stretch. So the shop's own stray tag is
    // cleaned by the write instead of refusing the value; `markup_dropped_before` is no longer
    // returned (U-103: cleaned, not refused).
    const held = counts(droppedTagsOf(before));
    for (const tag of droppedTagsOf(input.after)) {
      const n = held.get(tag) ?? 0;
      const detail = `The value carries a tag the page reads but this check cannot place: ${tag}`;
      if (n === 0) return refused('markup_dropped', detail);
      held.set(tag, n - 1);
    }
    // Each tree of the after-state against the before-image's tree of the same kind, or against
    // none where the before-image holds for nothing ({@link holdsForAdded}).
    const holds = holdsForAdded(before);
    const raw = checkTrees(parseHtmlFragment(holds ? before : ''), parseHtmlFragment(input.after), input);
    if (!raw.ok) return raw;
    const tree = checkTrees(parseHtmlFragment(holds ? canonicalBefore : ''), parseHtmlFragment(canonical), input);
    if (!tree.ok) return tree;
    // A link inside a shortcode is text to the trees above, but the shop's server turns it into an
    // embed, a button or a frame: held to the same domains as an HTML link. Before
    // `shortcode_changed`, so a value offered to copy never carries one.
    const shortcodeLinks = checkShortcodeLinks(input);
    if (!shortcodeLinks.ok) return shortcodeLinks;
    // A shop that runs shortcodes shows a new one as whatever its plugins make of it: an embed,
    // a gallery, another product. Refused, and before `shortcode_changed`, so a value carrying one
    // is never offered to paste by hand.
    if (input.runsShortcodes) {
      // The raw value, and the canonical form the run sends, whose references may spell a bracket.
      const added = shortcodeAddedBy(input.after, before) ?? shortcodeAddedBy(canonical, canonicalBefore);
      if (added !== null) return refused('shortcode_added', `The value adds a shortcode the shop would run: ${added}`);
    }
    // A shortcode (`[name attr="…"]…[/name]`) is read by the shop's server from the stored string,
    // not by an HTML parser: the canonical form the run sends turns its `&`, `<` and `>` into
    // entities or cuts it at a `<`, so the shop would read another shortcode. Refused, not
    // rewritten (U-103). Asked LAST: the preview offers a value refused for this reason to the
    // owner to paste into the shop by hand, so it must have passed every other check — an HTML
    // link to another domain, a script or a hidden character is refused for its own reason first.
    const shortcode = shortcodeRefusalOf(input.after, input.before);
    return shortcode === null ? tree : refused('shortcode_changed', shortcode);
  } catch {
    // A value the parser gives up on is refused above; this is the fixed reason for anything else.
    return refused('not_canonical', 'The value could not be read as HTML.');
  }
}

/**
 * Whether a field the host read back holds markup the run never sent (PRD shopify-preset §21.2
 * item 6): an occurrence or a triple outside the allowlist and outside the value sent, or a link
 * to a domain the rule does not take. Checked against the value SENT, not the before-image: an
 * undo's before-image may already hold the shop's markup, and against it that would pass unmarked.
 * Only the tree the host serialised is read, the one a shopper's browser parses, and its end must
 * be as closed as the value sent was (`endsClosed`). Formatting,
 * allowlisted additions and removals are not refused here; hidden characters are not either.
 * Like {@link checkMarkup}, it never throws: a value that cannot be read counts as added markup.
 */
export function markupAddedByHost(input: { sent: string; back: string; storeHost: string; startDomains: readonly string[] }): MarkupCheckResult {
  try {
    // The bytes sent read back unchanged add nothing, whatever their size.
    if (input.back === input.sent) return { ok: true };
    if (!withinReadingBounds(input.sent) || !withinReadingBounds(input.back)) {
      return refused('not_canonical', 'The value read back or the value sent is larger or nested deeper than this check reads, or cannot be read as HTML.');
    }
    // A tag, comment or attribute value left open at the end falls away from the fragment's tree,
    // so no tree check sees it, nor what the host writes into it; the theme's next `>` closes it,
    // live. A value read back open counts as added unless it is the bytes sent: a before-image an
    // undo restores, or an unchanged field a verdict carries, may itself end open.
    if (!endsClosed(input.back) && input.back !== input.sent) {
      return refused('not_canonical', 'The value read back leaves a tag, a comment, raw text or an element open at its end.');
    }
    // Bytes sent that hold a `select` hold for nothing ({@link holdsForAdded}): an undo sends the
    // store's own before-image, and no tree tells whether the page reads a read-back of other bytes
    // as it read them, not even one that differs in whitespace alone (a space after a `select`
    // may copy a formatting element the page keeps inside it). Only the bytes sent read back
    // unchanged pass, above.
    const sentTree = parseHtmlFragment(holdsForAdded(input.sent) ? input.sent : '');
    const got = checkTrees(sentTree, parseHtmlFragment(input.back), {
      // Read back from a Shopify product only, whose shop runs no shortcodes.
      before: input.sent, after: input.back, storeHost: input.storeHost, startDomains: input.startDomains, runsShortcodes: false,
    });
    return !got.ok && got.reason === 'hidden_char' ? { ok: true } : got;
  } catch {
    return refused('not_canonical', 'The value could not be read as HTML.');
  }
}

const END_MARK = 'lynox-end-of-value';

/** Elements a value may leave open at its end: the theme's next closing tag ends them, and they
 *  carry nothing onto what follows. A formatting element (`a`, `strong`) is not among them — the
 *  parser opens it again after the closing tag, around the theme's own markup. */
const OPEN_AT_END = new Set(['p', 'ul', 'ol', 'li', 'h2', 'h3', 'h4']);

/**
 * Whether a value ends so that the theme's markup after it stays the theme's. The page parses the
 * value and what follows it as one text; a fragment parse alone does not see what is left open:
 * - a tag, comment, attribute value or raw-text element open at the end is dropped from the
 *   fragment, while in the page the theme's next `>` closes it, live (`<img src=x onerror=… `);
 * - an element left open takes what follows inside it: a `template` hides the theme's footer, an
 *   `a` or `strong` is opened again around it, a `table` re-parents it, and a `form` — even one
 *   closed by another element's end tag — takes the theme's own form fields.
 * So a mark is appended and must come out as the last node of the tree, below allowed blocks
 * only; and a form appended must come out as a form, which it does not while one is still open.
 */
/** Elements below which a store shows whitespace as it is: there a line break or a second space is
 *  part of what the page shows. `pre`, `textarea`, `listing`, `plaintext` and `xmp`. */
const WHITESPACE_SHOWN = new Set(['pre', 'textarea', 'listing', 'plaintext', 'xmp']);

/**
 * Whether a value holds an element that shows its whitespace: one of {@link WHITESPACE_SHOWN}, or
 * any element whose `style` names `white-space` or `display` (an inline `li` shows its
 * line break as a space), or holds a backslash (a CSS escape the name test does not read), or a
 * `style` element in the value itself, whose rules no name test reads.
 */
export function showsWhitespace(value: string): boolean {
  for (const [c] of descendants(parseHtmlFragment(value), false)) {
    if (!isElement(c)) continue;
    if (c.tagName === 'style') return true;
    if (c.namespaceURI === p5.NS.HTML && WHITESPACE_SHOWN.has(c.tagName)) return true;
    if (c.attrs.some((a) => a.name === 'style' && (/white-space|display/i.test(a.value) || a.value.includes('\\')))) return true;
  }
  return false;
}

/**
 * Whether two values of an HTML field are the same: under `htmlEqual`, except where either side ends open (`endsClosed`), holds a stretch the parser drops
 * (`droppedTagsOf`), or shows its whitespace ({@link showsWhitespace}). Those compare byte for
 * byte: the tree does not see what the page does with them. `sameHtmlField` parses neither side
 * beyond the reading bounds ({@link withinReadingBounds}): such a value compares byte for byte too.
 * It never throws: a value within them can still stop the parser where a mark is appended or places
 * are asked for, and then the two are not known to be the same.
 */
export function sameHtmlField(a: string, b: string): boolean {
  if (!withinReadingBounds(a) || !withinReadingBounds(b)) return a === b;
  if (a === b) return true;
  try {
    if (!endsClosed(a) || !endsClosed(b) || droppedTagsOf(a).length > 0 || droppedTagsOf(b).length > 0) return false;
    if (showsWhitespace(a) || showsWhitespace(b)) return false;
    return htmlEqual(a, b);
  } catch {
    return false;
  }
}

/** `tree` is the value's own tree where the caller has parsed it already, so it is not parsed again. */
export function endsClosed(value: string, tree: HtmlFragment = parseHtmlFragment(value)): boolean {
  const count = (tree: HtmlFragment, name: string): number => {
    let n = 0;
    for (const [c] of descendants(tree, false)) if (isElement(c) && c.tagName === name && c.attrs.length === 0) n++;
    return n;
  };
  if (count(parseHtmlFragment(`${value}<form></form>`), 'form') !== count(tree, 'form') + 1) return false;
  // Whatever swallows the appended mark swallows the form before it, so the form's count also
  // stands for the mark's; the value's own bare mark at its end is caught there too.
  const marked = parseHtmlFragment(`${value}<${END_MARK}></${END_MARK}>`);
  let last: Node | null = null;
  for (const [c] of descendants(marked, false)) last = c;
  if (last === null || !isElement(last) || last.tagName !== END_MARK || last.attrs.length > 0) return false;
  for (let p = last.parentNode; p !== null && p !== marked; p = (p as Element).parentNode) {
    if (!isElement(p) || p.namespaceURI !== p5.NS.HTML || !OPEN_AT_END.has(p.tagName)) return false;
  }
  return true;
}

function occurrenceKey(o: Occurrence): string {
  return JSON.stringify([o.kind, o.namespace, o.name, o.attributes, o.text, o.layout, o.inTemplate]);
}

function shellKey(o: Occurrence): string {
  return JSON.stringify([o.kind, o.namespace, o.name, o.attributes, o.inTemplate]);
}

function tripleKey(t: Triple): string {
  return JSON.stringify([t.namespace, t.element, t.attribute, t.value, t.inTemplate]);
}

function counts(keys: Iterable<string>): Map<string, number> {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return m;
}

function describe(o: Occurrence): string {
  if (o.kind === 'comment') return `<!--${o.text ?? ''}-->`;
  const attrs = o.attributes.map(([n, v]) => ` ${n}="${v}"`).join('');
  return `<${o.namespace === 'html' ? '' : `${o.namespace}:`}${o.name}${attrs}>`;
}

function checkTrees(beforeTree: HtmlFragment, afterTree: HtmlFragment, input: MarkupCheckInput): MarkupCheckResult {
  const before = markupOf(beforeTree);
  const after = markupOf(afterTree);

  // Occurrences outside the allowlist: a multiset, byte for byte.
  const held = counts(before.occurrences.filter((o) => !allowedElement(o)).map(occurrenceKey));
  const heldAtAll = new Set(held.keys());
  const heldShells = new Set(before.occurrences.filter((o) => o.text !== null).map(shellKey));
  for (const o of after.occurrences) {
    if (allowedElement(o)) continue;
    const k = occurrenceKey(o);
    const left = held.get(k) ?? 0;
    if (left > 0) { held.set(k, left - 1); continue; }
    if (o.kind === 'comment') return refused('comment_added', describe(o));
    // The same element with another body; a second copy of a held one is an addition.
    if (o.text !== null && !heldAtAll.has(k) && heldShells.has(shellKey(o))) return refused('content_changed', describe(o));
    if (o.namespace === 'html' && o.name === 'img') return refused('new_img', describe(o));
    return refused('element_not_allowed', describe(o));
  }

  // Attributes with their values: held, or a link whose target passes. One that runs code,
  // styles or loads something counts as a multiset — a held `onclick` is not copied onto a
  // second element; any other (a `class` on every paragraph) only needs to be held at all.
  const heldTriples = counts(before.triples.filter((t) => t.attribute !== null).map(tripleKey));
  const linkDomains = linkedDomains(before.triples, input.storeHost);
  for (const t of after.triples) {
    if (t.attribute === null) continue;
    const k = tripleKey(t);
    const left = heldTriples.get(k) ?? 0;
    if (left > 0) {
      if (countedAttribute(t.attribute)) heldTriples.set(k, left - 1);
      continue;
    }
    if (!isLinkTriple(t)) return refused('attribute_not_allowed', `${t.element} ${t.attribute}="${t.value ?? ''}"`);
    const link = checkLink(t.value ?? '', input, linkDomains);
    if (!link.ok) return link;
  }

  // Hidden characters, per code point against the before-image: none more where real text does
  // not put one; where it does (an emoji's joiner, a soft hyphen) at most HIDDEN_ALLOWED_MAX more
  // across the whole field — the allowance holds per text, and a value can be cut into as many
  // texts as it likes.
  const b = hiddenCounts(beforeTree);
  const a = hiddenCounts(afterTree);
  let extra = 0;
  for (const [cp, n] of a.all) {
    const held = b.all.get(cp) ?? 0;
    const name = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    if ((a.out.get(cp) ?? 0) > held) return refused('hidden_char', name);
    extra += Math.max(0, n - held);
    if (extra > HIDDEN_ALLOWED_MAX) return refused('hidden_char', name);
  }
  return { ok: true };
}

/** Attributes counted per occurrence: they run code, style the page or load something — or, as
 *  `id` and `name`, name an element the page's scripts look up, so a copy would shadow it. */
function countedAttribute(name: string): boolean {
  return /^on/i.test(name) || name === 'style' || name === 'srcdoc' || name === 'srcset' || name === 'id' || name === 'name' || URL_ATTRIBUTES.has(name);
}

/** Every text an HTML value carries once parsed, as {@link checkMarkup} counts hidden characters
 *  in them: text nodes and attribute values with their character references resolved, comments
 *  as written. */
export function htmlTextsOf(value: string): string[] {
  return textsOf(parseHtmlFragment(value));
}

/** {@link htmlTextsOf} over a tree already parsed, such as the one `readWithinBounds` returns. */
export function htmlTextsOfTree(tree: HtmlFragment): string[] {
  return textsOf(tree);
}

/** Every text a tree carries: text nodes, attribute values, comments. */
function textsOf(n: Node): string[] {
  const out: string[] = [];
  for (const [c] of descendants(n, false)) {
    if (c.nodeName === '#text') out.push((c as DefaultTreeAdapterTypes.TextNode).value);
    else if (c.nodeName === '#comment') out.push((c as DefaultTreeAdapterTypes.CommentNode).data);
    else if (isElement(c)) for (const a of c.attrs) out.push(a.value);
  }
  return out;
}

/** Per code point: every hidden character (`all`), and those outside the places real text puts
 *  one (`out`). */
function hiddenCounts(tree: HtmlFragment): { all: Map<number, number>; out: Map<number, number> } {
  const all = new Map<number, number>();
  const out = new Map<number, number>();
  const add = (m: Map<number, number>, cp: number): void => { m.set(cp, (m.get(cp) ?? 0) + 1); };
  for (const text of textsOf(tree)) {
    const chars = Array.from(text);
    for (const i of hiddenCharIndexes(text, { inPlace: false })) add(all, chars[i]!.codePointAt(0)!);
    for (const i of hiddenCharIndexes(text)) add(out, chars[i]!.codePointAt(0)!);
  }
  return { all, out };
}

// --- The domain rule.

const LINK_SCHEMES = new Set(['https:', 'http:', 'mailto:']);
/** C0 controls and DEL, U+FFFD (what `parse5` makes of NUL and `&#0;`), and the backslash. */
const URL_CONTROL = /[\u0000-\u001f\u007f\ufffd\\]/;
/** Attributes a before-image links through; their hosts count as already linked to. */
const URL_ATTRIBUTES = new Set(['href', 'xlink:href', 'src', 'poster', 'data', 'action', 'formaction', 'cite', 'background', 'ping']);

/** A web link and a mail address are told apart: linking to a host is not writing to it. */
type LinkTarget = { ok: true; kind: 'web' | 'mail'; domain: string } | { ok: false; reason: 'url_scheme' | 'url_control_char'; detail: string };

/** The longest host, as written, the URL parser reads here where it may not be plain ASCII. Mapping
 *  such a host to Punycode costs up to the square of its length. A domain name has at most 253
 *  characters; written in another script or percent-encoded it stays below this. */
export const LINK_HOST_MAX = 1024;
/** What makes the parser map a host: a character outside ASCII, a percent escape, a Punycode label. */
const MAPPED_HOST = /[^\u0000-\u007f]|%|xn--/i;
/** Where the URL parser starts a host in a value resolved against an `https:` base: after two slashes,
 *  or after another scheme whose URLs have a mapped host, with or without them. */
const WRITTEN_AUTHORITY = /^(?:https:[/\\]{2}|(?:http|wss?|ftp|file):|[/\\]{2})[/\\]*([^/\\?#]*)/i;

/**
 * A shop's, a plan's or a model's value as the URL parser reads it against an `https:` base. Every
 * value read as a link here goes through this. `no_url` where the parser refuses it;
 * `host_too_long` where it names a host this does not read ({@link LINK_HOST_MAX}): a link to a
 * host nobody checked, so a caller refuses it and never takes it for a text that names none. A
 * space ends no host, the parser refuses one that holds it: such a value is a text, however long.
 */
function readLinkUrl(value: string, base: string): URL | 'no_url' | 'host_too_long' {
  const authority = WRITTEN_AUTHORITY.exec(trimC0AndSpace(value.replace(/[\t\n\r]/g, '')))?.[1] ?? '';
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  if (host.length > LINK_HOST_MAX && MAPPED_HOST.test(host)) return / |%20/.test(host) ? 'no_url' : 'host_too_long';
  try {
    return new URL(value, base);
  } catch {
    return 'no_url';
  }
}

/** The domain a link points at: the host of an `http(s)` URL resolved against the store, or the
 *  address domain of a `mailto:` with exactly one address. */
function linkTarget(value: string, storeHost: string): LinkTarget {
  if (URL_CONTROL.test(value)) return { ok: false, reason: 'url_control_char', detail: value };
  const url = readLinkUrl(value, `https://${storeHost}/`);
  if (typeof url === 'string') return { ok: false, reason: 'url_scheme', detail: value };
  if (!LINK_SCHEMES.has(url.protocol)) return { ok: false, reason: 'url_scheme', detail: value };
  if (url.protocol !== 'mailto:') return { ok: true, kind: 'web', domain: url.hostname.replace(/\.$/, '') };
  // `?bcc=` or a second recipient would carry addresses the rule does not check; nor does a plain
  // address need a fragment.
  if (/[?,#]/.test(value)) return { ok: false, reason: 'url_scheme', detail: value };
  let address: string;
  try {
    // Decoded once, as a mail client reads it; a broken escape is no address.
    address = decodeURIComponent(url.pathname);
  } catch {
    return { ok: false, reason: 'url_scheme', detail: value };
  }
  // What was percent-encoded is checked as it decodes: a newline or a space would split the
  // address the domain rule reads from the one a mail client sends to.
  if (URL_CONTROL.test(address) || /\s/.test(address)) return { ok: false, reason: 'url_control_char', detail: value };
  const at = address.split('@');
  if (at.length !== 2) return { ok: false, reason: 'url_scheme', detail: value };
  // A plain address only: a quoted or escaped local part (`;`, `"`, a second `%`-escape) can make
  // a client read another recipient than the one checked here. The domain as ASCII, an
  // internationalised one in Punycode, as `new URL` gives a web link's host; a domain given
  // here in Unicode would match no allowed one in Punycode, so it is refused, never let through.
  if (!/^[A-Za-z0-9._+-]+$/.test(at[0]!) || !/^[A-Za-z0-9.-]+$/.test(at[1]!)) {
    return { ok: false, reason: 'url_scheme', detail: value };
  }
  return { ok: true, kind: 'mail', domain: at[1]!.toLowerCase().replace(/\.$/, '') };
}

function linkedDomains(triples: Triple[], storeHost: string): Set<string> {
  const out = new Set<string>();
  for (const t of triples) {
    if (t.attribute === null || !URL_ATTRIBUTES.has(t.attribute)) continue;
    const target = linkTarget(t.value ?? '', storeHost);
    if (target.ok) out.add(`${target.kind}:${target.domain}`);
  }
  return out;
}

/** A host matches a domain exactly, or as a subdomain at a dot boundary. */
function hostMatches(host: string, domain: string): boolean {
  const d = domain.toLowerCase();
  return d.length > 0 && (host === d || host.endsWith(`.${d}`));
}

/** The longest a domain name can be (RFC 1035). */
const DOMAIN_MAX_LENGTH = 253;

/** Whether the before-image links to the host itself or to a domain above it, as `hostMatches`
 *  reads one. The host's own parents are looked up, not every linked domain read per link. A parent
 *  longer than a domain name can be lends nothing, so a host of many dots costs no more. */
function linkedHolds(linked: ReadonlySet<string>, kind: 'web' | 'mail', host: string): boolean {
  if (linked.has(`${kind}:${host}`)) return host.length > 0;
  for (let dot = host.indexOf('.', Math.max(0, host.length - DOMAIN_MAX_LENGTH - 1)); dot >= 0; dot = host.indexOf('.', dot + 1)) {
    if (dot + 1 < host.length && linked.has(`${kind}:${host.slice(dot + 1)}`)) return true;
  }
  return false;
}

function checkLink(value: string, input: MarkupCheckInput, linked: Set<string>): MarkupCheckResult {
  const target = linkTarget(value, input.storeHost);
  if (!target.ok) return refused(target.reason, target.detail);
  const allowed = [input.storeHost, ...input.startDomains];
  if (allowed.some((d) => hostMatches(target.domain, d)) || linkedHolds(linked, target.kind, target.domain)) return { ok: true };
  // Not through `refused`: its cut at DETAIL_MAX would shorten a host (up to 253 characters) without
  // a sign, and the owner's page names this domain (1010). It is the host as `new URL` reads it,
  // ASCII and lower case, an internationalised one in Punycode, so the page never shows a lookalike.
  return { ok: false, reason: 'new_link_domain', detail: target.domain, hostWritten: hostAsWritten(value) };
}

/** The host a link's value spells: after `scheme://` or `//`, without user info and port, or the
 *  domain of a `mailto:` address. Undefined for any other form (`https:host`, a backslash), which
 *  `new URL` may still read; the caller then names no domain. */
function hostAsWritten(value: string): string | undefined {
  const mail = /^\s*mailto:[^@]*@(.*)$/i.exec(value);
  if (mail) return mail[1]!.trim();
  const web = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#\\\s]*)/.exec(value);
  if (!web) return undefined;
  const authority = web[1]!;
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  return host.replace(/:\d*$/, '');
}

// --- Links inside shortcodes.

/** WordPress's own reading of a shortcode's attributes (`get_shortcode_atts_regex`): a named value
 *  in double, single or no quotes, or a positional one. */
const SHORTCODE_ATTRIBUTE = /([\w-]+)\s*=\s*"([^"]*)"(?:\s|$)|([\w-]+)\s*=\s*'([^']*)'(?:\s|$)|([\w-]+)\s*=\s*([^\s'"]+)(?:\s|$)|"([^"]*)"(?:\s|$)|'([^']*)'(?:\s|$)|(\S+)(?:\s|$)/g;

/** A pair's enclosed text is read down to this depth of nested pairs. Deeper, a before-image is read
 *  only for the text right before a closing tag, and a value that still holds a pair is refused.
 *  Each level reads the text once more, so the cost stays linear. */
const ENCLOSED_DEPTH = 8;

/** The text right before a closing tag, after the tag before it: what a pair such as
 *  `[embed]…[/embed]` hands its handler, at whatever depth it sits. The second group, read ahead
 *  without taking it, is the closing tag's name: the place the text is read at. It stops at a
 *  bracket, so each match reads on at most to the next one. */
const BEFORE_CLOSER = /\]([^[\]]*)\[\/(?=(?:([^[\]]*)\])?)/g;

/** WordPress's `autoembed`: a URL on its own line, or alone in a paragraph, which it embeds — by
 *  oEmbed discovery for any site, so an unknown host can still put a frame on the page. A URL
 *  among words is not embedded and, as text, not checked (as in HTML). Its patterns run without
 *  `/u`, where `\s` is ASCII only: a no-break or an ideographic space inside a URL does not end it,
 *  so here only the six ASCII spaces do. The space before a URL on its line holds no line break
 *  (`\n`, nor `\r`, at which a JavaScript line starts too), so a run of empty lines is read once. */
const OWN_LINE_URL = /^[ \t\v\f]*(https?:\/\/[^ \t\n\v\f\r<>"]+)[ \t\v\f\r]*$/gim;
const OWN_PARAGRAPH_URL = /<p(?: [^<>]*)?>[ \t\n\v\f\r]*(https?:\/\/[^ \t\n\v\f\r<>"]+)[ \t\n\v\f\r]*<\/p>/gi;

/** A shortcode's text in a link's place: its tags dropped and trimmed. */
function enclosedText(text: string): string {
  return text.replace(/<[^<>]*>/g, '').trim();
}

/**
 * Where in a before-image WordPress prints what it reads as text: each HTML comment and CDATA
 * section, from its opener to its end or the value's end. The shop holds the before-image as it is
 * and splits it as `wp_html_split` does (a comment, a CDATA section, or a tag up to its `>`; a
 * comment ends at the first `-->` after its `<!`, so `<!-->` is one), running no shortcode inside a
 * comment or a CDATA section (`do_shortcodes_in_html_tags`); `autoembed` joins their lines, so no
 * URL there stands on a line of its own.
 */
function storedTextRangesOf(value: string): [number, number][] {
  const out: [number, number][] = [];
  let at = value.indexOf('<');
  // run-group-starter: a scan of one string in memory; it starts no run, call or timer, and ends at the string's end.
  while (at >= 0) {
    let to: number;
    if (value.startsWith('<!--', at)) {
      const close = value.indexOf('-->', at + 2);
      to = close < 0 ? value.length : close + 3;
      out.push([at, to]);
    } else if (value.startsWith('<![CDATA[', at)) {
      const close = value.indexOf(']]>', at + 9);
      to = close < 0 ? value.length : close + 3;
      out.push([at, to]);
    } else {
      const close = value.indexOf('>', at + 1);
      to = close < 0 ? value.length : close + 1;
    }
    at = value.indexOf('<', to);
  }
  return out;
}

/** Spans joined where they touch or overlap, in order: what {@link inCover} looks an offset up in. */
function coverOf(spans: readonly [number, number][]): [number, number][] {
  const sorted = [...spans].sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** Whether an offset lies in a cover, by halving: each offset costs steps in the logarithm of the
 *  spans, so a value of many comments and many shortcodes is read in near-linear time. */
function inCover(cover: readonly [number, number][], at: number): boolean {
  let lo = 0;
  let hi = cover.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cover[mid]![1] <= at) lo = mid + 1; else hi = mid;
  }
  return lo < cover.length && cover[lo]![0] <= at;
}

/** A pair's text with the offsets of its opening and its closing tag in the whole value. */
type PairText = { value: string; at: number; end: number; place: string; escaped: boolean; spans: [number, number] | null };

/** The text a pair encloses, at each depth down to `ENCLOSED_DEPTH`, at the place of its pair:
 *  the name it is read by, and its opening tag as written, which hands the handler its attributes
 *  with the text — or the name alone in a shop that runs no shortcodes, where an attribute changes
 *  nothing the text is printed as. `base` is the offset of `value` in the whole value. An escaped
 *  pair also gives the span it covers, opening `[[` to closing `]]`. */
function enclosedTextsOf(value: string, depth: number, base: number, runsShortcodes: boolean, budget: ReadingBudget | undefined, out: PairText[]): void {
  if (depth === 0) {
    // The value's text below the deepest level read may still hold a pair WordPress runs.
    if (budget !== undefined && shortcodePairsOf(value, { budget: undefined }).length > 0) budget.over = true;
    return;
  }
  for (const p of shortcodePairsOf(value, { budget })) {
    const enclosed = value.slice(p.shut + 1, p.end);
    const tag = runsShortcodes ? ` ${value.slice(p.openAt, p.shut + 1)}` : '';
    out.push({
      value: enclosedText(enclosed), at: base + p.openAt, end: base + p.end, place: `pair ${placeName(p.name)}${tag}`, escaped: p.escaped,
      spans: p.escaped && p.primary ? [base + p.openAt - 1, base + p.end + p.name.length + 4] : null,
    });
    // Only the pattern's own reading is read further down: the pairs a shorter start encloses
    // overlap, and reading each again would read the text once per start, not once per level.
    if (p.primary && enclosed.includes('[')) enclosedTextsOf(enclosed, depth - 1, base + p.shut + 1, runsShortcodes, budget, out);
  }
}

/** A value of a shortcode or of the page that the shop may print as a link: an attribute's value,
 *  or a text (what a pair encloses, a URL `autoembed` reads). Both are read the same way. `place`
 *  is where the shop reads it: the attribute of a shortcode by name or position, the text of a pair
 *  by the name it is read by and its opening tag as written, the text before a closing tag by
 *  that tag's name, a URL on its own line or alone in a paragraph. A shortcode's handler decides
 *  what it prints at each place, so a value the before-image holds passes unchecked only where it
 *  held it. The place does not see a running pair that encloses it: a pair moved out of a parent
 *  whose handler prints its text as it stands keeps its place.
 *
 *  `inert` is read in a before-image only: a place there that WordPress prints as it stands —
 *  inside an HTML comment or a CDATA section, an escaped pair (`[[…]]`) and all inside it, or the
 *  text before a closing tag that closes no pair read as running. An inert place is a place of its
 *  own, which no place of the value shares, and a full address there lends no domain. So inert
 *  can only hold and lend less: a value's own places are never inert, and a value that moves a
 *  held text out of a comment or an escaped pair, or keeps one there while changing other text,
 *  has it checked. Where the check cannot tell how WordPress reads a held text, the before-image
 *  holds nothing there, so the value's text is checked as new: a before-image is read by no
 *  shorter start of a name and across no pair an opening tag stands in, and the text there before
 *  a closing tag after `[x /]`, a stray one, or one deeper than the pairs are read, is inert. */
type LinkCandidate = { value: string; place: string; inert: boolean };

/** A shortcode's name as the place of its attributes names it: as written, a long one as the hash
 *  of its code units (as UTF-8, two halves of a character would read alike).
 *  Each attribute's place holds it, so a long name would be written out once per attribute. */
function placeName(name: string): string {
  return name.length <= 64 ? name : `sha256 ${createHash('sha256').update(name, 'utf16le').digest('hex')}`;
}

/** The values a shortcode or a page may turn into a link: every attribute value of an opening
 *  shortcode tag, the text each pair encloses and the text before each closing tag, and each URL
 *  `autoembed` embeds. For the value (`beforeImage` false) each pair is also read where WordPress may
 *  run it by a registration the pattern does not assume — by the shorter starts of its name, and
 *  across a pair it opens in — within a budget of four times the value's length; `overBudget` says
 *  a reading was left out, or the value holds a shortcode below the deepest level read. For a
 *  before-image the inert places are marked. */
function linkCandidatesOf(value: string, runsShortcodes: boolean, beforeImage: boolean): { candidates: LinkCandidate[]; overBudget: boolean } {
  const out: LinkCandidate[] = [];
  const pairs: PairText[] = [];
  const budget: ReadingBudget | undefined = beforeImage ? undefined : { left: 4 * value.length, over: false };
  enclosedTextsOf(value, ENCLOSED_DEPTH, 0, runsShortcodes, budget, pairs);
  const text = beforeImage ? coverOf(storedTextRangesOf(value)) : [];
  const escaped = beforeImage ? coverOf(pairs.flatMap((p) => (p.spans === null ? [] : [p.spans]))) : [];
  const unrun = (at: number): boolean => inCover(text, at) || inCover(escaped, at);
  const add = (v: string, place: string, inert: boolean): void => {
    if (v !== '') out.push({ value: v, place: inert ? `inert ${place}` : place, inert });
  };
  for (const { tag, at } of shortcodeTagSpansOf(value)) {
    // WordPress reads a no-break and a zero-width space as a space, the name included: in
    // `[video\u200bsrc="…"]` the name is `video` and `src` an attribute.
    const spaced = tag.replace(/[\u00a0\u200b]/g, ' ');
    if (spaced.startsWith('[/')) continue;
    const run = nameRunAt(spaced, 0, spaced.length - 1);
    const name = placeName(spaced.slice(1, 1 + run));
    const rest = spaced.slice(1 + run, -1).replace(/\/\s*$/, '');
    let position = 0;
    for (const m of rest.matchAll(SHORTCODE_ATTRIBUTE)) {
      const v = m[2] ?? m[4] ?? m[6] ?? m[7] ?? m[8] ?? m[9];
      // WordPress lower-cases a named attribute (`shortcode_parse_atts`); a positional one is read
      // by its index.
      const key = m[1] ?? m[3] ?? m[5];
      // WordPress skips an empty positional value; it takes no index.
      if (key === undefined && (v === undefined || v === '')) continue;
      const place = key === undefined ? `attribute ${name} #${String(position++)}` : `attribute ${name} ${key.toLowerCase()}`;
      if (v !== undefined && v.trim() !== '') add(v, place, unrun(at));
    }
  }
  for (const p of pairs) add(p.value, p.place, beforeImage && (p.escaped || unrun(p.at)));
  // In a before-image, the text before a closing tag runs only where the tag closes a pair read as
  // running: a stray one, one after `[x /]`, or one deeper than the pairs are read is held apart.
  const runningEnds = new Set(pairs.filter((p) => !p.escaped && !unrun(p.at)).map((p) => p.end));
  for (const m of value.matchAll(BEFORE_CLOSER)) {
    const closer = m.index + 1 + m[1]!.length;
    add(enclosedText(m[1]!), `closer ${m[2] ?? ''}`, beforeImage && (unrun(m.index) || !runningEnds.has(closer)));
  }
  // `autoembed` runs before the shortcodes, so a URL inside an escaped pair is embedded all the same.
  for (const m of value.matchAll(OWN_LINE_URL)) add(m[1]!, 'line', inCover(text, m.index));
  for (const m of value.matchAll(OWN_PARAGRAPH_URL)) add(m[1]!, 'paragraph', inCover(text, m.index));
  return { candidates: out, overBudget: budget?.over ?? false };
}

/** WordPress's default `wp_allowed_protocols()`: a link `esc_url` prints keeps one of these schemes;
 *  with any other, `wp_kses_bad_protocol` changes it and `esc_url` prints nothing. */
const WP_ALLOWED_PROTOCOLS = new Set(['http', 'https', 'ftp', 'ftps', 'mailto', 'news', 'irc', 'irc6', 'ircs', 'gopher', 'nntp', 'feed', 'telnet', 'mms', 'rtsp', 'sms', 'svn', 'tel', 'fax', 'xmpp', 'webcal', 'urn']);

/** The scheme of a value as a URL parser reads it, lower case, or null for none. */
function schemeOf(value: string): string | null {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value);
  return m === null ? null : m[1]!.toLowerCase();
}

/** Schemes that run something when a page follows them, refused wherever a value is read as a link,
 *  a label's form included (`ms-settings: x`): these, a local file, Windows's `search-ms`, and every `ms-` one. */
const RUNNING_SCHEMES = new Set(['javascript', 'vbscript', 'data', 'file', 'search-ms']);

function runsSomething(scheme: string): boolean {
  return RUNNING_SCHEMES.has(scheme) || scheme.startsWith('ms-');
}

/** `_deep_replace(['%0d', '%0a', '%0D', '%0A'], …)` in one pass: each removal can join what is left
 *  into another (`%0%0aa`), so a kept character is taken back as soon as it ends one. */
function withoutEncodedLineBreaks(url: string): string {
  const out: string[] = [];
  for (const ch of url) {
    out.push(ch);
    const n = out.length;
    if (n >= 3 && out[n - 3] === '%' && out[n - 2] === '0' && /^[adAD]$/.test(out[n - 1]!)) out.length = n - 3;
  }
  return out.join('');
}

/** The characters `esc_url` keeps (`a-z0-9-~+_.?#=!&;,/:%@$|*'()[]` and every byte from 0x80). */
const ESC_URL_DROPS = /[^a-z0-9\-~+_.?#=!&;,/:%@$|*'()[\]\u0080-\uffff]/gi;

/**
 * WordPress's `esc_url` up to its scheme check, step by step (wp-includes/formatting.php): leading
 * whitespace trimmed and a space made `%20`; every character outside its set dropped — a backslash
 * too, so `shop.example\@evil.example` reaches the page as `shop.example@evil.example`; an encoded
 * CR or LF removed until none is left (but in a `mailto:`); `;//` read as `://`; and `http://` in
 * front of a value with no `:` that starts with none of `/`, `#`, `?` and is no `name.php`.
 */
function escUrl(value: string): { url: string; prefixed: boolean } {
  let url = value.replace(/^[ \t\n\r\0\x0B]+/, '').replace(/ /g, '%20').replace(ESC_URL_DROPS, '');
  if (url === '') return { url, prefixed: false };
  if (!/^mailto:/i.test(url)) url = withoutEncodedLineBreaks(url);
  url = url.replace(/;\/\//g, '://');
  if (url === '' || url.includes(':') || '/#?'.includes(url[0]!) || /^[a-z0-9-]+?\.php/i.test(url)) return { url, prefixed: false };
  return { url: `http://${url}`, prefixed: true };
}

/**
 * Whether a value `esc_url` gave `http://` reads as a link to a host, rather than a word an
 * attribute holds (`large`, `1.5`, `1.5kg`, `ja/nein`): its host as the URL parser reads it — `%2E`
 * and `。` as dots, a trailing dot dropped — is a name of at least two labels whose last starts with
 * a letter and has two characters or more, as every top-level domain does; or an IPv4 address
 * outside 0.0.0.0/8 written as one number (`16843009` is 1.1.1.1), as four, or followed by a path.
 * Not counted, and so not checked: a host of one label (`localhost`, `media/a.mp4`), which names
 * no foreign domain, and an address of two or three numbers without a path (`1.5`, `2.1.3`),
 * which counting would refuse as sizes and versions.
 */
function readsAsHost(prefixed: string): boolean {
  const url = readLinkUrl(prefixed, 'https://store.invalid/');
  // Counted as a host, so that the link check refuses it.
  if (url === 'host_too_long') return true;
  if (url === 'no_url') return false;
  const host = url.hostname.replace(/\.$/, '');
  const written = prefixed.slice('http://'.length);
  const hostPart = written.split(/[/?#]/)[0]!.replace(/\.$/, '');
  const ipv4 = /^(\d+)\.\d+\.\d+\.\d+$/.exec(host);
  if (ipv4 !== null) {
    const parts = hostPart.split('.').length;
    return ipv4[1] !== '0' && (parts === 1 || parts === 4 || hostPart.length < written.length);
  }
  const labels = host.split('.');
  const last = labels[labels.length - 1]!;
  return labels.length >= 2 && last.length >= 2 && /^[a-z]/.test(last);
}

/** `value` without the C0 controls and spaces at both ends. Read from each end: a pattern anchored
 *  at the end reads a run of spaces inside the value again from every space of it. */
function trimC0AndSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end);
}

/**
 * A value read as a link the way it reaches a browser.
 *
 * As `esc_url` prints it, for a shortcode that escapes it: with `http://` in front where that
 * names a host; with a scheme of `wp_allowed_protocols` (any other makes `esc_url` print nothing);
 * or relative.
 *
 * As written, for a shortcode that prints it as it is, with any scheme: a page follows an unknown
 * one too, so only a web or a mail link passes, and `a:b` or `Zeit:12h` is refused. A label — a
 * word with a colon and then a space or nothing (`Hinweis: neu`, `Kontakt: Anfrage`, `Neu:`) — is
 * no link as written, unless its scheme runs something (`javascript: alert(1)`).
 */
function printedForms(candidate: LinkCandidate): string[] {
  const { value } = candidate;
  const out: string[] = [];
  const escaped = escUrl(value);
  const escapedScheme = schemeOf(escaped.url);
  if (escaped.url !== '' && (escaped.prefixed ? readsAsHost(escaped.url) : escapedScheme === null || WP_ALLOWED_PROTOCOLS.has(escapedScheme))) {
    out.push(escaped.url);
  }
  // The URL parser drops tab and newline and trims C0 and space at both ends.
  const parsed = trimC0AndSpace(value.replace(/[\t\n\r]/g, ''));
  const scheme = schemeOf(parsed);
  if (scheme !== null && runsSomething(scheme)) {
    out.push(parsed);
  } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:(?:\s|$)/.test(parsed)) {
    // Every scheme but a label's is read, an unknown one too: a page follows `ms-msdt:` or
    // `file:` printed as written, so anything but a web or mail link is refused.
    out.push(value);
  }
  return out;
}

/** A value that names its host itself (`https://…`, `//…`) and holds no space: what a before-image
 *  holds so is a link it already makes, and lends its domain; a bare `evil.example` in a pair, or
 *  `https://evil.example/ ist Partner`, may be only words. */
const ABSOLUTE_LINK = /^[\u0000-\u0020]*(?:https?:)?[/\\]{2}/i;

/** A value as a browser reads it once the shop prints it into an attribute, with its character
 *  references decoded (`&#x6a;avascript:` is `javascript:`), and as written: each as printed. */
function linkForms(candidate: LinkCandidate): string[] {
  const forms = printedForms(candidate);
  if (candidate.value.includes('&')) {
    const decoded = textBelow(parseHtmlFragment(candidate.value.replace(/</g, '&lt;')));
    forms.push(...printedForms({ ...candidate, value: decoded }));
  }
  return [...new Set(forms)];
}

/**
 * Whether every link a shortcode of the value may print points where an HTML link may: the store,
 * a start domain, or a domain the before-image already links to, in HTML, in a shortcode or as a URL
 * WordPress embeds, each naming its host itself. A value the before-image holds as often at the
 * same place is the owner's own and passes as it stands; moved to another place (into another
 * pair, onto a line of its own) it is checked, since that place's handler may print it as a link
 * where the first did not.
 */
function checkShortcodeLinks(input: MarkupCheckInput): MarkupCheckResult {
  const before = input.before ?? '';
  const beforeCandidates = linkCandidatesOf(before, input.runsShortcodes, true).candidates;
  const heldKey = (c: LinkCandidate): string => JSON.stringify([c.place, c.value]);
  const held = counts(beforeCandidates.map(heldKey));
  // A text field's before-image comes here with no bound asked before. Beyond the reading bounds its
  // HTML is not read and lends no domain, nor where it holds for nothing ({@link holdsForAdded});
  // what it holds in a shortcode or on its own line still does.
  const holds = holdsForAdded(before);
  const tree = holds ? readWithinBounds(before) : null;
  const unread = holds && tree === null;
  const linked = tree === null ? new Set<string>() : linkedDomains(markupOf(tree).triples, input.storeHost);
  for (const c of beforeCandidates) {
    if (c.inert || !ABSOLUTE_LINK.test(c.value) || /[\s\u0000-\u001f]/.test(c.value.trim())) continue;
    for (const form of linkForms(c)) {
      const target = linkTarget(form, input.storeHost);
      if (target.ok) linked.add(`${target.kind}:${target.domain}`);
    }
  }
  const after = linkCandidatesOf(input.after, input.runsShortcodes, false);
  // A value whose readings would cost more than the budget, or that nests a shortcode below the
  // deepest level read, is refused, not read in part: a reading left out would pass unchecked.
  if (after.overBudget) return refused('shortcode_unreadable', 'The value holds more nested shortcode names than this check reads.');
  for (const c of after.candidates) {
    const n = held.get(heldKey(c)) ?? 0;
    if (n > 0) { held.set(heldKey(c), n - 1); continue; }
    for (const form of linkForms(c)) {
      const link = checkLink(form, input, linked);
      // A before-image past the bounds was not read: whether it links to this domain is not known,
      // and the owner is told so, not that the product never pointed there. Where one holds for nothing,
      // its HTML lends nothing by design, within the bounds or not, so its refusal names the domain as new.
      if (!link.ok) return unread && link.reason === 'new_link_domain' ? { ...link, reason: 'new_link_domain_unread' } : link;
    }
  }
  return { ok: true };
}

/**
 * {@link checkShortcodeLinks} for a text field that holds no HTML, of a shop that runs shortcodes:
 * WordPress turns a shortcode's link and a URL on its own line into an embed, a button or a frame
 * there as in an HTML field, so they are held to the same domains.
 */
export function checkPlainTextShortcodeLinks(input: Omit<MarkupCheckInput, 'runsShortcodes'>): MarkupCheckResult {
  return checkShortcodeLinks({ ...input, runsShortcodes: true });
}

// --- Plain-text fields.

/** A tag, a closing tag, a comment or a processing instruction as written: from its `<` to its
 *  `>`, or to the next `<` or the end where it has none. A quoted value is read whole, as the
 *  browser reads it: a `>` inside quotes does not end the tag. */
const TAG = /<[A-Za-z/!?](?:"[^"]*"?|'[^']*'?|[^<>"'])*>?/g;

function countOf(text: string, char: string): number {
  return text.split(char).length - 1;
}

/**
 * Whether a verdict for a text field that is not HTML adds markup characters. A theme may put
 * the field into a page unescaped, so the value may hold no more `<` and no more `>` than the
 * before-image of that field, and no tag the before-image does not hold as written. `"` is not
 * refused: inch marks are common in product titles.
 */
export function plainTextMarkupOf(
  before: string | null, after: string,
): { ok: true } | { ok: false; reason: 'markup_in_text'; detail: string } {
  const prior = before ?? '';
  for (const probe of ['<', '>'] as const) {
    if (countOf(after, probe) > countOf(prior, probe)) {
      return { ok: false, reason: 'markup_in_text', detail: `The value holds "${probe}" its current text does not.` };
    }
  }
  // Each tag as written, as a multiset: a held `<b>` does not make room for an `<img …>`.
  const held = counts(prior.match(TAG) ?? []);
  for (const tag of after.match(TAG) ?? []) {
    const left = held.get(tag) ?? 0;
    if (left === 0) return { ok: false, reason: 'markup_in_text', detail: 'The value holds a tag its current text does not.' };
    held.set(tag, left - 1);
  }
  return { ok: true };
}

// --- The list the approval view shows.

/** One element or comment the after-state adds or removes, with its full value. */
export interface MarkupItem {
  kind: 'element' | 'comment';
  namespace: MarkupNamespace | '';
  element: string;
  attributes: (readonly [name: string, value: string])[];
  text: string | null;
  inTemplate: boolean;
}

export interface FieldMarkupChange {
  field: string;
  added: MarkupItem[];
  removed: MarkupItem[];
  /** Whether an added item lies outside what a write may add: an element off the allowlist, an
   *  attribute other than an `a`'s `href`, an `href` whose scheme or characters the link check
   *  refuses (`javascript:`, a control character), raw text, a comment, anything inside a
   *  `template`. On an undo it says the undo writes back markup from before the run that the run
   *  itself could not have sent (ux U-092).
   *  It errs towards saying so: what `checkMarkup` lets a write keep because the before-image
   *  already held it (content of a `template` it had, an attribute it had copied to another
   *  element) counts as outside here. It does not judge a link's domain, which depends on what
   *  the product pointed to before: a link to a domain new to the product counts as within. */
  addsOutsideAllowlist: boolean;
  /** Whether every added item is one lynox can tell is harmless to show again ({@link passiveItem}):
   *  on an undo it picks the sentence that says so, else the one that names markup lynox cannot
   *  confirm is harmless (U-092). Display only: the undo sends the same bytes
   *  either way. Fail-closed: anything not on the passive list counts as active. */
  addsOnlyPassive: boolean;
  /** Set where the value or its before-image lies beyond {@link withinReadingBounds}: nothing is
   *  listed, the page says the field's markup could not be listed, and `addsOutsideAllowlist` is
   *  set, so an undo still says it may write back a script. */
  unread?: true;
}

/** A base for resolving a relative `href`: the scheme and character checks do not read the host. */
const ANY_STORE_HOST = 'store.invalid';

/** Whether an item is one a write may add (`checkMarkup`): an allowlisted HTML element outside a
 *  `template`, with no raw text and no attribute but an `a`'s `href`, one the link check reads. */
export function withinAllowlist(item: MarkupItem): boolean {
  return item.kind === 'element' && item.namespace === 'html' && ALLOWED_ELEMENTS.has(item.element) && item.text === null
    && !item.inTemplate
    && item.attributes.every(([name, value]) => item.element === 'a' && name === 'href' && linkTarget(value, ANY_STORE_HOST).ok);
}

/** Elements whose occurrence does nothing on the page but lay out or format text: the write
 *  allowlist, tables, and text-level formatting. Not `img`: its `src` loads from a host the
 *  owner may not control. */
const PASSIVE_ELEMENTS: ReadonlySet<string> = new Set([
  ...ALLOWED_ELEMENTS,
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  'span', 'div', 'b', 'i', 'u', 's', 'sub', 'sup', 'small', 'blockquote', 'hr', 'h1', 'h5', 'h6', 'pre', 'code',
]);
/** Attributes that only size, align or label. Not `class` (themes hang behaviour on classes,
 *  utility classes hide content), not `id`/`name` (they shadow what a theme's script looks up),
 *  not `style` (`url()` loads), and no URL but an `a`'s checked `href`. */
const PASSIVE_ATTRIBUTES: ReadonlySet<string> = new Set([
  'width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'border', 'cellpadding', 'cellspacing', 'title', 'alt', 'lang', 'dir',
]);
const PASSIVE_CELL_ATTRIBUTES: ReadonlySet<string> = new Set(['scope', 'headers', 'abbr']);

function passiveAttribute(element: string, name: string, value: string): boolean {
  if (PASSIVE_ATTRIBUTES.has(name)) return true;
  if ((element === 'td' || element === 'th') && PASSIVE_CELL_ATTRIBUTES.has(name)) return true;
  if (element === 'a' && name === 'rel') return true;
  return element === 'a' && name === 'href' && linkTarget(value, ANY_STORE_HOST).ok;
}

/** Whether an item is harmless to show again: a comment node of the parser outside a
 *  `template`, or an HTML element — by its namespace, so an `svg` `a` is not an HTML one —
 *  outside a `template`, on the passive list, with no raw text and only passive attributes.
 *  Every element of an added subtree is an item of its own ({@link markupOf}), so an `iframe`
 *  inside a passive `div` makes the change active. */
export function passiveItem(item: MarkupItem): boolean {
  if (item.inTemplate) return false;
  if (item.kind === 'comment') return true;
  return item.namespace === 'html' && PASSIVE_ELEMENTS.has(item.element) && item.text === null
    && item.attributes.every(([name, value]) => passiveAttribute(item.element, name, value));
}

/** Whether an occurrence is worth naming. Left out is only a bare allowlisted element — on
 *  the allowlist, without attributes, carrying no raw text, and not inside a `template`'s
 *  content (sec-core, 2026-10-27): a `p` or a `strong` carries nothing a reader could miss, and
 *  listing every one would bury what does. Everything else is named, comments included. */
function named(o: Occurrence): boolean {
  const bare = o.kind === 'element' && allowedElement(o) && o.attributes.length === 0 && o.text === null && !o.inTemplate;
  return !bare;
}

function toItem(o: Occurrence): MarkupItem {
  return { kind: o.kind, namespace: o.namespace, element: o.name, attributes: o.attributes, text: o.text, inTemplate: o.inTemplate };
}

/** The elements and comments the after-state of one field adds and removes, over the tree of
 *  the bytes sent (sec-core M3: a rewrite to the allowlist must not delete an image unseen). */
export function markupChangesOf(field: string, before: string | null, after: string): FieldMarkupChange {
  if (!withinReadingBounds(after) || (before !== null && !withinReadingBounds(before))) {
    return { field, added: [], removed: [], addsOutsideAllowlist: true, addsOnlyPassive: false, unread: true };
  }
  const b = markupOf(parseHtmlFragment(before ?? '')).occurrences.filter(named);
  const a = markupOf(parseHtmlFragment(after)).occurrences.filter(named);
  // What it removes is read against the before-image as it is; what it adds, against none where the
  // before-image holds for nothing, as the check reads it.
  const added = multisetMinus(a, holdsForAdded(before ?? '') ? b : []).map(toItem);
  return { field, added, removed: multisetMinus(b, a).map(toItem), addsOutsideAllowlist: added.some((i) => !withinAllowlist(i)), addsOnlyPassive: added.every(passiveItem) };
}

function multisetMinus(xs: Occurrence[], ys: Occurrence[]): Occurrence[] {
  const left = counts(ys.map(occurrenceKey));
  const out: Occurrence[] = [];
  for (const x of xs) {
    const k = occurrenceKey(x);
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else out.push(x);
  }
  return out;
}

// --- The translation rule: a translated description against the text it translates.

/**
 * Elements a translated description may carry at all, in the HTML namespace only. A translation
 * keeps the source's markup, so this list does not widen what a source may hold; it narrows it:
 * the source is the store's own text, which may carry what no translation should copy (a script,
 * a frame, a form, an inline SVG), and such an element is refused even where the source has it.
 * Three exceptions pass what a store's own text carries from a named list through as the source
 * holds it: the elements of {@link PASSTHROUGH_ATTRIBUTES}, the attributes of
 * {@link SOURCE_MARK_ATTRIBUTE} on a `div` or a `span`, and those of {@link SOURCE_HELD_ATTRIBUTE}
 * that the same element of the source holds with the same value.
 */
const TRANSLATION_ELEMENTS: ReadonlySet<string> = new Set([
  'p', 'br', 'strong', 'em', 'b', 'i', 'u', 's', 'span', 'div', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'a', 'img', 'blockquote', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'hr', 'sub', 'sup', 'small',
]);

/** The elements whose order and nesting a translation keeps: its block skeleton. Every other
 *  element of {@link TRANSLATION_ELEMENTS} is inline and may move inside its block, as a
 *  translation reorders words, but not out of it. */
export const TRANSLATION_BLOCKS: ReadonlySet<string> = new Set([
  'p', 'div', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col', 'hr',
]);

/** Attributes a translated description may carry at all, even where the source has another: no
 *  `on…` handler, `srcdoc`, `srcset` or `formaction`. Of those that link or load, `href` and
 *  `src` are held to {@link TRANSLATION_SCHEMES} and `style` to {@link styleNotRead}; the layout
 *  attributes a store's editor writes into tables and paragraphs pass, as their values must stand
 *  in the source byte for byte. */
const TRANSLATION_ATTRIBUTES: ReadonlySet<string> = new Set([
  'href', 'src', 'title', 'alt', 'width', 'height', 'class', 'style', 'colspan', 'rowspan', 'target', 'rel', 'lang', 'dir',
  'align', 'valign', 'border', 'cellpadding', 'cellspacing', 'scope', 'headers', 'abbr', 'start',
]);

/** The one mark a store's rich-text editor leaves on its own markup that it never turns back into
 *  markup. Its other marks (`data-mce-href`, `-src`, `-style`, `-p-*`) it copies back onto the
 *  element when it opens a text, so they would carry what the lists here refuse. */
const EDITOR_ATTRIBUTE = /^data-mce-fragment$/;

/** Attributes that carry text a reader sees, so a translation translates them: only their name
 *  must stand at the source's element. Every other attribute keeps its value. */
const TRANSLATED_ATTRIBUTES: ReadonlySet<string> = new Set(['title', 'alt']);

/** Attributes that hold a URL, and the schemes a translated description may link or load with.
 *  A relative URL resolves to the store's own `https:`. */
const TRANSLATION_URL_ATTRIBUTES: ReadonlySet<string> = new Set(['href', 'src']);
const TRANSLATION_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/**
 * Elements outside {@link TRANSLATION_ELEMENTS} that a store's own description carries and a
 * translation passes through untouched, each with the attributes it may hold: the `meta charset`
 * and the stylesheet `link` Shopify's editor leaves in a text, and the video a store embeds. Such
 * an element stands in a translation exactly as in its source: in the same order among the blocks,
 * byte for byte once serialised, none added, changed, moved or dropped ({@link translationShapeOf}).
 * Leaving one out is no way around it, as the translated page would show otherwise. A translation
 * thus shows nothing the store does not already show in the source language.
 */
const PASSTHROUGH_ATTRIBUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['meta', new Set(['charset', 'name', 'content'])],
  ['link', new Set(['rel', 'href', 'type', 'media'])],
  ['iframe', new Set(['src', 'width', 'height', 'title', 'frameborder', 'allow', 'allowfullscreen', 'referrerpolicy', 'loading', 'sandbox'])],
]);

/** The hosts a passed-through stylesheet may load from (Shopify's own CDN), and those a passed-through
 *  frame may show (the video players a store embeds), each exactly, over `https:`. */
const PASSTHROUGH_STYLESHEET_HOSTS: ReadonlySet<string> = new Set(['cdn.shopify.com']);
const PASSTHROUGH_FRAME_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com', 'www.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'player.vimeo.com',
]);

/** Attributes a `div` or a `span` may carry besides {@link TRANSLATION_ATTRIBUTES}, as the source
 *  holds them byte for byte: what a theme's editor writes for its widgets and their reading. */
const SOURCE_MARK_ELEMENTS: ReadonlySet<string> = new Set(['div', 'span']);
const SOURCE_MARK_ATTRIBUTE = /^(?:role|id|aria-[a-z]+)$/;

/** Attributes a translation may keep on any element of {@link TRANSLATION_ELEMENTS} only where its
 *  source holds the same one: `tabindex`, and the data attributes a theme reads for its widgets.
 *  The name alone passes none: each must stand in the source with the same element name, the same
 *  name and the same value ({@link sourceHeldAttributes}), and the element as a whole where the
 *  source has it ({@link translationShapeOf}). The editor's own marks (`data-mce-…`) stay refused
 *  but for {@link EDITOR_ATTRIBUTE}: the editor copies them back onto the element when it opens a
 *  text, so they carry what the lists here refuse. */
const SOURCE_HELD_ATTRIBUTE = /^(?:tabindex|data-(?!mce-)[a-z0-9_]+(?:-[a-z0-9_]+)*)$/;

/** The attributes of {@link SOURCE_HELD_ATTRIBUTE} a source holds, outside a `template`'s content,
 *  each as its element's name, its own name and its value. */
function sourceHeldAttributes(tree: HtmlFragment): ReadonlySet<string> {
  const held = new Set<string>();
  for (const [c, inTemplate] of descendants(tree, false)) {
    if (inTemplate || !isElement(c) || c.namespaceURI !== p5.NS.HTML) continue;
    for (const a of c.attrs) {
      if (!a.prefix && !a.namespace && SOURCE_HELD_ATTRIBUTE.test(a.name)) held.add(JSON.stringify([c.tagName, a.name, a.value]));
    }
  }
  return held;
}

function isPassthrough(el: Element): boolean {
  return el.namespaceURI === p5.NS.HTML && PASSTHROUGH_ATTRIBUTES.has(el.tagName);
}

/** Whether a URL is an `https:` one on exactly one of the hosts, with no user, password or port. */
function onHost(value: string | undefined, hosts: ReadonlySet<string>): boolean {
  if (value === undefined || URL_CONTROL.test(value)) return false;
  const url = readLinkUrl(value, 'https://store.invalid/');
  return typeof url !== 'string' && url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' && hosts.has(url.hostname);
}

/** What keeps an element of {@link PASSTHROUGH_ATTRIBUTES} from passing through, or null: an
 *  attribute outside its list, an `http-equiv` among them; a `link` that is not one stylesheet on
 *  {@link PASSTHROUGH_STYLESHEET_HOSTS}; a frame not on {@link PASSTHROUGH_FRAME_HOSTS}, `srcdoc`
 *  included, which would show its own markup in place of the player. */
function passthroughRefusal(el: Element): TranslatedMarkupResult | null {
  const allowed = PASSTHROUGH_ATTRIBUTES.get(el.tagName)!;
  for (const a of el.attrs) {
    const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
    if (a.prefix || a.namespace || !(allowed.has(name) || EDITOR_ATTRIBUTE.test(name))) return translationRefused('attribute_not_allowed', `${el.tagName} ${name}`);
  }
  const value = (name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value;
  if (el.tagName === 'link') {
    if (value('rel')?.toLowerCase() !== 'stylesheet' || !onHost(value('href'), PASSTHROUGH_STYLESHEET_HOSTS)) {
      return translationRefused('element_not_allowed', `<link rel="${value('rel') ?? ''}" href="${value('href') ?? ''}">`);
    }
  } else if (el.tagName === 'iframe' && !onHost(value('src'), PASSTHROUGH_FRAME_HOSTS)) {
    return translationRefused('element_not_allowed', `<iframe src="${value('src') ?? ''}">`);
  }
  return null;
}

/** The CSS functions a translated style may call: colours and arithmetic, none of which loads. */
const STYLE_FUNCTIONS: ReadonlySet<string> = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'calc']);

/** Whether a style may load something or this check cannot read it: any function other than
 *  {@link STYLE_FUNCTIONS} (`url(`, `image-set(` with a bare string, `cross-fade(`, `src(`), an
 *  at-rule, a backslash (a CSS escape that may spell any of them) or a comment. */
function styleNotRead(style: string): boolean {
  if (/[\\@]|\/\*/.test(style)) return true;
  // Each `(` with the name read backwards from it: no pattern that starts at every position and
  // runs to the end of a style without one, quadratic in its length.
  for (let open = style.indexOf('('); open >= 0; open = style.indexOf('(', open + 1)) {
    let end = open;
    while (end > 0 && /\s/.test(style[end - 1]!)) end--;
    let start = end;
    while (start > 0 && /[a-z0-9_-]/i.test(style[start - 1]!)) start--;
    if (!STYLE_FUNCTIONS.has(style.slice(start, end).toLowerCase())) return true;
  }
  return false;
}

/** Schemes a reader may follow where a text names one without `//`. */
const MARK_SCHEMES = /(?:^|[^\p{L}\p{N}])(?:mailto|tel|data):(?=[^.,;:!?)\]}"'»])/iu;
/** Where a page that copies a value into its markup may read a tag: a `<` before a letter, `/`, `!`
 *  or `?`. A `<` before anything else is text. */
const TAG_START = /<[A-Za-z/!?]/;

/** A script scheme: no source vouches for one in a translated attribute, whatever follows it. */
const SCRIPT_SCHEME = /(?:^|[^\p{L}\p{N}])(?:javascript|vbscript):/iu;
/** What a word may be wrapped in, before and after. */
const WORD_WRAP = new Set([...'()[]{}<>"\'«»‹›„“”‚‘’.,;:!?']);
/** Characters a browser reads as the dot between two labels of a host (IDNA), besides `.`; NFKC
 *  folds the others (`．`, `․`, `﹒`) to `.` and `｡` to `。`. */
const HOST_DOTS = /\u3002/g;
/** One dot before a letter: what every host has between its last two labels. Two dots in a row
 *  (an ellipsis between words) join no labels. */
const DOT_BEFORE_LETTER = /[^.]\.[\p{L}\p{M}]/u;
const IPV4_LIKE = /\d\.\d+\.\d+\.\d/;

/** A word as this check compares it: in its compatibility form (full-width letters as ASCII, `…`
 *  as `...`), every dot a host may be spelled with as `.`, its wrapping taken off at both ends. */
function comparedWord(raw: string): string {
  const word = raw.normalize('NFKC').replace(HOST_DOTS, '.');
  let from = 0;
  let to = word.length;
  while (from < to && WORD_WRAP.has(word[from]!)) from++;
  while (to > from && WORD_WRAP.has(word[to - 1]!)) to--;
  return word.slice(from, to);
}

/**
 * The words of a text, split at white space, as {@link comparedWord} gives them; with `marked`,
 * only those that may name something a reader follows: a word with `//`, an `@`, a dot before a
 * letter or four dotted numbers, or one that begins a scheme of {@link MARK_SCHEMES}.
 *
 * The check does not tell a host from an abbreviation (`evil.example` from `z.B.`, two Chinese
 * sentences joined by `。` from a host of their labels): it asks the source for the same word.
 * Reading what a browser takes for a host is the reading that let one through before. A URL parser
 * drops a tab, a line feed and a carriage return, so the words of the text without them count too,
 * for a scheme, `//` and `@`: a line break after a sentence joins two words with a dot between.
 */
function wordsOf(text: string, marked: boolean): string[] {
  const out: string[] = [];
  const linkWord = (raw: string, word: string): boolean => word.includes('//') || word.includes('@') || MARK_SCHEMES.test(raw.normalize('NFKC'));
  for (const raw of text.split(/\s/)) {
    const word = comparedWord(raw);
    if (word === '') continue;
    if (!marked || linkWord(raw, word) || DOT_BEFORE_LETTER.test(word) || IPV4_LIKE.test(word)) out.push(word);
  }
  const joined = text.replace(/[\t\n\r]/g, '');
  if (joined === text) return out;
  for (const raw of joined.split(/\s/)) {
    const word = comparedWord(raw);
    if (word !== '' && (!marked || linkWord(raw, word))) out.push(word);
  }
  return out;
}

/** The first word of a text that holds a script scheme ({@link SCRIPT_SCHEME}), also with tab,
 *  line feed and carriage return taken out, as a URL parser reads it; or null. */
function scriptSchemeIn(text: string): string | null {
  for (const raw of [...text.split(/\s/), ...text.replace(/[\t\n\r]/g, '').split(/\s/)]) {
    if (SCRIPT_SCHEME.test(raw.normalize('NFKC'))) return raw;
  }
  return null;
}

/**
 * The Liquid outputs and tags of a value as Liquid's tokenizer reads them, left to right: the
 * earlier opener wins, `{%` runs to the first `%}`, `{{` to the first `}` (and a second `}` right
 * after it). `stray`: the first opener without its closer, which Liquid refuses or reads as text.
 * Every character is read a bounded number of times.
 */
function liquidSpansOf(value: string): { spans: [number, number][]; stray: string | null } {
  const spans: [number, number][] = [];
  let output = value.indexOf('{{');
  let tag = value.indexOf('{%');
  let at = 0;
  // run-group-starter: a scan of one string in memory; it starts no run, call or timer, and ends at the string's end.
  for (;;) {
    if (output >= 0 && output < at) output = value.indexOf('{{', at);
    if (tag >= 0 && tag < at) tag = value.indexOf('{%', at);
    if (output < 0 && tag < 0) return { spans, stray: null };
    const isTag = tag >= 0 && (output < 0 || tag < output);
    const start = isTag ? tag : output;
    let end: number;
    // Each closer is searched from the opener on, and a span ends past it, so no search reads the
    // same characters twice.
    if (isTag) {
      const percent = value.indexOf('%}', start + 2);
      end = percent < 0 ? -1 : percent + 2;
    } else {
      const brace = value.indexOf('}', start + 2);
      end = brace < 0 ? -1 : value[brace + 1] === '}' ? brace + 2 : brace + 1;
    }
    if (end < 0) return { spans, stray: isTag ? '{%' : '{{' };
    spans.push([start, end]);
    at = end;
  }
}

/**
 * The Liquid spans of a value, in order, each as its stored bytes; null when the value vouches for
 * none.
 *
 * Liquid reads the bytes without knowing HTML: it runs a tag in a comment, an end tag, raw text or
 * a WordPress escape as much as anywhere, so no span is passed over, and an `{% if %}` hidden in a
 * comment keeps the output after it inside its block. A value with a Liquid span starting in an
 * inert stretch of {@link inertMask} vouches for no Liquid at all, nor does a value Liquid cannot
 * read (an opener without its closer): a translation of it keeps none of its Liquid. The rule does
 * not follow CSS: what a style hides in the source is in its HTML, as in the translation's.
 */
function liquidSequenceOf(value: string): string[] | null {
  const liquid = liquidSpansOf(value);
  if (liquid.stray !== null) return null;
  const inert = inertMask(value);
  return liquid.spans.some(([from]) => inert[from] === 1) ? null : liquid.spans.map(([from, to]) => value.slice(from, to));
}

/** The first place two sequences differ, as `got … where the source has …`, or null. */
function sequenceDiffers(got: readonly string[], want: readonly string[]): string | null {
  for (let i = 0; i < Math.max(got.length, want.length); i++) {
    if (got[i] !== want[i]) return `${got[i] ?? 'none'} where the source has ${want[i] ?? 'none'}`;
  }
  return null;
}

export type TranslatedMarkupRefusal =
  | 'not_canonical'
  | 'markup_dropped'
  | 'element_not_allowed'
  | 'attribute_not_allowed'
  | 'url_scheme'
  | 'markup_beyond_source'
  | 'block_structure'
  | 'inline_moved'
  | 'hidden_char'
  | 'template_syntax'
  /** the translated description writes a `[`, which none may, whatever the source holds */
  | 'bracket'
  | 'attribute_text_mark'
  /** a translated `alt` or `title` holds a script scheme or a tag, which no translation may, whatever the source holds */
  | 'attribute_not_plain'
  /** the source is larger or nested deeper than this check reads, or cannot be read as HTML */
  | 'source_unreadable'
  /** the source holds what leaves a translation nothing to keep to ({@link holdsForAdded}) */
  | 'source_not_allowed';

/** A translation that passes carries the bytes to write: the serialisation of the tree that was
 *  checked, never the value as given, so the store holds what this check read (the store keeps a
 *  translation byte for byte and filters nothing). */
export type TranslatedMarkupResult =
  | { ok: true; serialized: string }
  | { ok: false; reason: TranslatedMarkupRefusal; detail: string };

function translationRefused(reason: TranslatedMarkupRefusal, detail: string): TranslatedMarkupResult {
  return { ok: false, reason, detail: detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX)}…` : detail };
}

/** A fragment with its comments taken out: they are never written, whatever the source holds.
 *  Each list of children, a `template`'s content included, is rebuilt once without them: taking
 *  one comment out at a time searches and shifts its parent's list for each, quadratic in a value
 *  of many comments, and the reading bounds do not count work done on a tree after the parse. */
function withoutComments(tree: HtmlFragment): HtmlFragment {
  const lists: Node[] = [tree];
  while (lists.length > 0) {
    const owner = lists.pop()!;
    if (!('childNodes' in owner)) continue;
    const kept: Node[] = [];
    for (const c of owner.childNodes as Node[]) {
      if (c.nodeName === '#comment') {
        (c as DefaultTreeAdapterTypes.CommentNode).parentNode = null;
        continue;
      }
      kept.push(c);
      if (isElement(c) && c.tagName === 'template' && c.namespaceURI === p5.NS.HTML) {
        lists.push(defaultTreeAdapter.getTemplateContent(c as DefaultTreeAdapterTypes.Template));
      }
      lists.push(c);
    }
    (owner as { childNodes: Node[] }).childNodes = kept;
  }
  return tree;
}

/** An element as a translation must keep it: its name and every attribute with its value, sorted,
 *  where a translated attribute keeps its name only. */
function translationKey(el: Element): string {
  const attrs = attributesOf(el).map(([n, v]) => (TRANSLATED_ATTRIBUTES.has(n) ? [n] : [n, v]));
  return JSON.stringify([el.tagName, attrs]);
}

/** What in a tree a translation may not add: the first element or attribute outside the lists
 *  above, a URL outside the schemes, or a style this check does not read. An attribute of
 *  {@link SOURCE_HELD_ATTRIBUTE} passes only as one of `held`, the source's. */
function translationSafetyRefusal(tree: HtmlFragment, held: ReadonlySet<string>): TranslatedMarkupResult | null {
  for (const [c] of descendants(tree, false)) {
    if (!isElement(c)) continue;
    if (isPassthrough(c)) {
      const refusal = passthroughRefusal(c);
      if (refusal !== null) return refusal;
      continue;
    }
    if (c.namespaceURI !== p5.NS.HTML || !TRANSLATION_ELEMENTS.has(c.tagName)) {
      return translationRefused('element_not_allowed', `<${c.tagName}>`);
    }
    for (const a of c.attrs) {
      const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
      const sourceMark = SOURCE_MARK_ELEMENTS.has(c.tagName) && SOURCE_MARK_ATTRIBUTE.test(name);
      const sourceHeld = SOURCE_HELD_ATTRIBUTE.test(name) && held.has(JSON.stringify([c.tagName, name, a.value]));
      // One the source would vouch for, on another element or with another value: a difference from
      // the source, not an attribute no translation may write.
      if (!a.prefix && !a.namespace && SOURCE_HELD_ATTRIBUTE.test(name) && !sourceHeld) {
        return translationRefused('markup_beyond_source', `${c.tagName} ${name}`);
      }
      if (a.prefix || a.namespace || !(TRANSLATION_ATTRIBUTES.has(name) || EDITOR_ATTRIBUTE.test(name) || sourceMark || sourceHeld)) {
        return translationRefused('attribute_not_allowed', `${c.tagName} ${name}`);
      }
      if (name === 'style' && styleNotRead(a.value)) return translationRefused('attribute_not_allowed', `${c.tagName} style="${a.value}"`);
      if (TRANSLATION_URL_ATTRIBUTES.has(name)) {
        if (URL_CONTROL.test(a.value)) return translationRefused('url_scheme', a.value);
        const url = readLinkUrl(a.value, 'https://store.invalid/');
        if (typeof url === 'string' || !TRANSLATION_SCHEMES.has(url.protocol)) return translationRefused('url_scheme', a.value);
      }
    }
  }
  return null;
}

interface TranslationShape {
  /** Every block element in document order, with how many blocks stand above it. */
  blocks: string[];
  /** Per block (by its index in `blocks`, -1 for none), the multiset of inline elements in it. */
  inline: Map<number, Map<string, number>>;
}

function translationShapeOf(tree: HtmlFragment): TranslationShape {
  const blocks: string[] = [];
  const inline = new Map<number, Map<string, number>>();
  // A loop over a stack of (node, index of the nearest block above, blocks above, the inline
  // elements between it and that block): no recursion, as a value nests as deep as its bytes allow.
  const stack: [Node, number, number, string][] = [];
  const push = (p: Node, block: number, depth: number, wrappers: string): void => {
    const kids = childrenOf(p);
    for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i]!, block, depth, wrappers]);
  };
  push(tree, -1, 0, '');
  while (stack.length > 0) {
    const [c, block, depth, wrappers] = stack.pop()!;
    if (!isElement(c)) continue;
    // A `template`'s content is inert in the source, so it holds nothing a translation may show;
    // a target with a `template` is refused before this is asked.
    if (c.tagName === 'template' && c.namespaceURI === p5.NS.HTML) continue;
    // A passed-through element is a block of its own, keyed by its attributes in their order, its
    // content serialised and the inline elements it stands in: it stands in the source's order and
    // in the source's wrappers, and is the source's byte for byte, its frame's content included. A
    // frame's `title` is what a reader hears for it, so it may be translated as anywhere ({@link
    // TRANSLATED_ATTRIBUTES}); its words are checked below.
    if (isPassthrough(c)) {
      const attrs = c.attrs.map((a) => (TRANSLATED_ATTRIBUTES.has(a.name) ? [a.name] : [a.name, a.value]));
      blocks.push(`${depth} ${JSON.stringify([c.tagName, attrs, serialize(c), wrappers])}`);
      continue;
    }
    const key = translationKey(c);
    if (TRANSLATION_BLOCKS.has(c.tagName)) {
      blocks.push(`${depth} ${key}`);
      push(c, blocks.length - 1, depth + 1, '');
    } else {
      const m = inline.get(block) ?? new Map<string, number>();
      m.set(key, (m.get(key) ?? 0) + 1);
      inline.set(block, m);
      push(c, block, depth, `${wrappers}${key}`);
    }
  }
  return { blocks, inline };
}

/** The texts of a tree outside a `template`'s content: its text nodes, or its attribute values. */
function liveTexts(tree: HtmlFragment, kind: 'text' | 'attribute'): string[] {
  const out: string[] = [];
  for (const [c, inTemplate] of descendants(tree, false)) {
    if (inTemplate) continue;
    if (kind === 'text' && c.nodeName === '#text') out.push((c as DefaultTreeAdapterTypes.TextNode).value);
    else if (kind === 'attribute' && isElement(c)) for (const a of c.attrs) out.push(a.value);
  }
  return out;
}

/** Elements whose content nothing reads as markup or runs as a template where the value is shown:
 *  raw text, escapable raw text, and `template`'s inert content. `plaintext` runs to the end. */
const INERT_CONTENT = /<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext|template)(?=[\t\n\f\r />])/gi;
const INERT_CLOSE = /<\/(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|template)(?=[\t\n\f\r />])/gi;

/**
 * Where in a value's stored bytes HTML shows nothing of what a server writes there: a mask, 1 for
 * such a byte. Inert are comments and other markup declarations, end tags (a browser drops what
 * they carry), and the content of raw-text elements and of a `template`. A source with a Liquid
 * span that starts in such a stretch vouches for none ({@link liquidSequenceOf}).
 *
 * Each stretch reaches as far as it may: a comment to its `-->`, a declaration or an end tag to its
 * `>`, an element's content to the LAST closing of its name (or the end), so a closing the parser
 * does not take (one inside an attribute, a script's escaped `</script>`) cuts none short. A
 * stretch read too far only takes more spans for inert, so it refuses more, never less. Every
 * byte is read a bounded number of times.
 */
function inertMask(value: string): Uint8Array {
  const mask = new Uint8Array(value.length);
  // Markup declarations, comments, processing instructions and end tags: the tokenizer makes the
  // first three a comment and keeps nothing of what an end tag carries.
  for (let i = value.indexOf('<'); i >= 0 && i < value.length; i = value.indexOf('<', i + 1)) {
    const next = value[i + 1] ?? '';
    const comment = value.startsWith('<!--', i);
    if (!comment && next !== '!' && next !== '?' && !(next === '/' && /[A-Za-z]/.test(value[i + 2] ?? ''))) continue;
    const end = comment ? value.indexOf('-->', i + 4) : value.indexOf('>', i + 2);
    const to = end < 0 ? value.length : end + (comment ? 3 : 1);
    mask.fill(1, i, to);
    i = to - 1;
  }
  // Past the last closing of each name: one `>` search per name.
  const lastClose = new Map<string, number>();
  INERT_CLOSE.lastIndex = 0;
  for (let m = INERT_CLOSE.exec(value); m !== null; m = INERT_CLOSE.exec(value)) lastClose.set(m[1]!.toLowerCase(), m.index);
  for (const [name, start] of lastClose) {
    const gt = value.indexOf('>', start);
    lastClose.set(name, gt < 0 ? value.length : gt + 1);
  }
  INERT_CONTENT.lastIndex = 0;
  for (let m = INERT_CONTENT.exec(value); m !== null; m = INERT_CONTENT.exec(value)) {
    const name = m[1]!.toLowerCase();
    const last = lastClose.get(name);
    const unclosed = name === 'plaintext' || last === undefined || last <= m.index;
    const to = unclosed ? value.length : last;
    mask.fill(1, m.index, to);
    if (unclosed) break;
    INERT_CONTENT.lastIndex = to;
  }
  return mask;
}

/** Every hidden character of some texts, counted per code point. */
function hiddenIn(texts: readonly string[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const text of texts) {
    const chars = Array.from(text);
    for (const i of hiddenCharIndexes(text, { inPlace: false })) {
      const cp = chars[i]!.codePointAt(0)!;
      m.set(cp, (m.get(cp) ?? 0) + 1);
    }
  }
  return m;
}

/**
 * Whether a translated description keeps to the markup of the text it translates: the target may
 * hold no markup the source does not, and none outside the lists above even where the source does.
 * - Elements with their attributes (values decoded) are a multiset; the target's is within the
 *   source's. `title` and `alt` may be translated, but must stand where the source has them.
 *   `tabindex` and a data attribute pass only as the same element of the source holds them.
 * - The block skeleton (order and nesting of {@link TRANSLATION_BLOCKS}) is the source's; an inline
 *   element stays inside the block the source has it in.
 * - Hidden characters, per code point, no more often than in the source, in its text and in its
 *   attribute values apart.
 * - The Liquid spans the bytes written hold are the source's ({@link liquidSequenceOf}), byte for
 *   byte and in order, read in the source's stored bytes and in its tree serialised alike; none
 *   written where Liquid reads no closer. A source with a span starting in a comment, an end tag,
 *   raw text or a `template` vouches for none; one spelled with references in the stored bytes
 *   differs between the readings. No `[` is written: no shortcode, whatever the source holds.
 * - A word in a translated attribute that may name a link ({@link wordsOf}) is a word of the
 *   source, and none holds a script scheme (`javascript:`, `vbscript:`) or a tag ({@link
 *   TAG_START}), whatever the source holds.
 * - A `template`'s content in the source is inert and holds nothing for the target.
 * Comments fall away and are never written. Every check reads the tree of the bytes returned, so
 * what passes is what the store will hold. It never throws.
 */
export function checkTranslatedMarkup(source: string, target: string): TranslatedMarkupResult {
  try {
    const sourceRead = readWithinBounds(source);
    const targetRead = readWithinBounds(target);
    // The bounds count the attribute text of every element the parser builds, the copies it makes
    // of a formatting element included, so every check below reads a bounded tree.
    if (sourceRead === null) {
      return translationRefused('source_unreadable', 'The source is larger or nested deeper than this check reads, or cannot be read as HTML.');
    }
    if (targetRead === null) {
      return translationRefused('not_canonical', 'The translation is larger or nested deeper than this check reads, or cannot be read as HTML.');
    }
    if (!endsClosed(target, targetRead)) return translationRefused('not_canonical', 'The translation leaves a tag, a comment, raw text or an element open at its end.');
    // The source holds for every element and attribute below; one that holds for nothing
    // ({@link holdsForAdded}) leaves a translation nothing to keep to.
    if (!holdsForAdded(source)) return translationRefused('source_not_allowed', '<select> in the source');
    const dropped = droppedTagsOf(target);
    const tag = dropped.find((stretch) => stretch.includes('<'));
    if (tag !== undefined) return translationRefused('markup_dropped', tag);
    // A stretch with no `<` is no tag: a character the parser drops, such as a null character.
    const char = dropped[0]?.trim().codePointAt(0);
    if (char !== undefined) return translationRefused('hidden_char', `U+${char.toString(16).toUpperCase().padStart(4, '0')}`);
    // The bounded trees are the ones every check below reads: neither side is parsed again as such.
    const serialized = serialize(withoutComments(targetRead));
    // Serialising spells a character as a reference (`&nbsp;`, `&amp;`), so the bytes returned may
    // grow past what the checks below read.
    const tree = readWithinBounds(serialized);
    if (tree === null) {
      return translationRefused('not_canonical', 'The translation once serialised is larger or nested deeper than this check reads, or cannot be read as HTML.');
    }
    if (serialize(tree) !== serialized) return translationRefused('not_canonical', 'The translation parses to another tree once serialised.');
    const sourceTree = withoutComments(sourceRead);
    const safety = translationSafetyRefusal(tree, sourceHeldAttributes(sourceTree));
    if (safety !== null) return safety;

    const t = translationShapeOf(tree);
    const s = translationShapeOf(sourceTree);
    for (let i = 0; i < Math.max(t.blocks.length, s.blocks.length); i++) {
      if (t.blocks[i] !== s.blocks[i]) {
        return translationRefused('block_structure', `block ${i + 1}: ${t.blocks[i] ?? 'none'} where the source has ${s.blocks[i] ?? 'none'}`);
      }
    }
    const sourceInline = new Map<string, number>();
    for (const m of s.inline.values()) for (const [k, n] of m) sourceInline.set(k, (sourceInline.get(k) ?? 0) + n);
    for (const [block, m] of t.inline) {
      const held = s.inline.get(block) ?? new Map<string, number>();
      for (const [k, n] of m) {
        if (n <= (held.get(k) ?? 0)) continue;
        return n <= (sourceInline.get(k) ?? 0)
          ? translationRefused('inline_moved', `${k} in block ${block + 1}`)
          : translationRefused('markup_beyond_source', k);
      }
    }

    // Hidden characters per code point, the texts a reader reads and the attribute values apart, so
    // one the source holds in its text does not move into an `alt`.
    for (const kind of ['text', 'attribute'] as const) {
      const sourceHidden = hiddenIn(liveTexts(sourceTree, kind));
      for (const [cp, n] of hiddenIn(liveTexts(tree, kind))) {
        if (n > (sourceHidden.get(cp) ?? 0)) return translationRefused('hidden_char', `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
      }
    }

    // Shortcodes: none is written. Where WordPress runs one, and with what, depends on how it splits
    // the value into markup and text, which no reading here matched in full; a translation writes
    // no `[` at all, so a source's shortcodes and brackets stay with the source.
    if (serialized.includes('[')) return translationRefused('bracket', '[');

    // Liquid: the target's spans are the source's, byte for byte, in the same order, none dropped
    // and none added; a translation has no reason to touch one. Keeping them in order keeps each
    // inside the block it stood in (`{% if %} … {% endif %}`), also a block whose tags the source
    // hides in a comment. The source's are read twice, in its stored bytes and in its tree
    // serialised, and both must agree: a span spelled with character references, or carried where
    // the browser drops it (a comment, an end tag's attribute, a repeated attribute), reads
    // differently in the two, and no target matches both. A source with a span in an inert stretch
    // vouches for none ({@link liquidSequenceOf}).
    const targetLiquid = liquidSpansOf(serialized);
    if (targetLiquid.stray !== null) return translationRefused('template_syntax', targetLiquid.stray);
    const targetSequence = targetLiquid.spans.map(([from, to]) => serialized.slice(from, to));
    for (const sourceSequence of [liquidSequenceOf(source), liquidSequenceOf(serialize(sourceTree))]) {
      const differs = sequenceDiffers(targetSequence, sourceSequence ?? []);
      if (differs !== null) return translationRefused('template_syntax', differs);
    }

    // A word in a translated attribute that may name a link (a dot before a letter, `//`, `@`, a
    // scheme) is a word of the source, the same after its compatibility form; one with a script
    // scheme is refused whatever the source holds.
    const sourceWords = new Set([...liveTexts(sourceTree, 'text'), ...liveTexts(sourceTree, 'attribute')].flatMap((text) => wordsOf(text, false)));
    for (const [c] of descendants(tree, false)) {
      if (!isElement(c)) continue;
      for (const a of c.attrs) {
        if (!TRANSLATED_ATTRIBUTES.has(a.name)) continue;
        const script = scriptSchemeIn(a.value);
        if (script !== null) return translationRefused('attribute_not_plain', `${c.tagName} ${a.name}: ${script}`);
        // Serialising leaves a `<` raw in an attribute value, where a page that copies the value into
        // its markup (a theme's tooltip, a lightbox caption) reads a tag it opens. An `alt` or a
        // `title` is plain text: a translated one holds no tag, whatever the source holds.
        const tag = TAG_START.exec(a.value);
        if (tag !== null) return translationRefused('attribute_not_plain', `${c.tagName} ${a.name}: ${a.value.slice(tag.index, tag.index + 16)}`);
        for (const word of wordsOf(a.value, true)) {
          if (!sourceWords.has(word)) return translationRefused('attribute_text_mark', `${c.tagName} ${a.name}: ${word}`);
        }
      }
    }

    return { ok: true, serialized };
  } catch {
    return translationRefused('not_canonical', 'The translation could not be read as HTML.');
  }
}
