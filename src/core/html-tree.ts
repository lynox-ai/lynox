import { defaultTreeAdapter, html, Parser, serialize, type DefaultTreeAdapterTypes } from 'parse5';

/**
 * The one place an HTML field value is parsed (a Shopify product description, a WooCommerce
 * description), and the two forms derived from that tree: the canonical bytes stored and sent
 * (`canonicalHtml`) and the normalised form two values are compared by (`normalizeHtml`).
 *
 * The parser is `parse5` (exactly 8.1.1, a runtime dependency): the HTML5 tree construction,
 * not a tokenizer and not a tree builder of our own. A tokenizer cannot see what the tree
 * construction does to markup (the adoption agency, foster parenting, `<image>` as `img`,
 * `noscript` as raw text with scripting on, the SVG and MathML names), and a tree builder of our
 * own would be exactly the mutation-XSS surface a markup check must not have. Every value is
 * parsed as a fragment in a `div` context with scripting on, as a theme that drops the
 * description into a `div` would. The tree is `parse5`'s own objects, not a DOM: nothing in it
 * runs.
 *
 * Inputs are strings only. A field value that is not a string, `null` included, the caller
 * compares byte for byte.
 */

/** `parse5`'s fragment type, as `parseHtmlFragment` returns it. */
export type HtmlFragment = DefaultTreeAdapterTypes.DocumentFragment;
type HtmlParent = DefaultTreeAdapterTypes.ParentNode;
type HtmlChild = DefaultTreeAdapterTypes.ChildNode;
type HtmlElement = DefaultTreeAdapterTypes.Element;

const HTML_NS = html.NS.HTML;
// A fresh context element per parse: `parse5` reads it, a shared one would be a shared object.
const divContext = (): HtmlElement => defaultTreeAdapter.createElement('div', HTML_NS, []);

/**
 * The fragment a parser built, taken over in one pass. `parse5`'s own `getFragment` moves the
 * root's children one by one through the tree adapter; this takes the list over in one pass. The
 * tree is the same.
 */
function fragmentOf(parser: Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>): HtmlFragment {
  const root = defaultTreeAdapter.getFirstChild(parser.document) as HtmlElement;
  const fragment = defaultTreeAdapter.createDocumentFragment();
  fragment.childNodes = root.childNodes;
  root.childNodes = [];
  for (const child of fragment.childNodes) child.parentNode = fragment;
  return fragment;
}

/** Half of a surrogate pair without its other half. It is no character: `parse5` is not written for a
 *  string holding one, and no UTF-8 text can carry it, so a store could not keep it either. */
const HALF_CHARACTER = /\p{Surrogate}/u;
const HALF_CHARACTERS = /\p{Surrogate}/gu;

/**
 * The one place a string enters `parse5`: every parse in this module goes through it, and no other
 * module holds a parser (`tests/osv-accepted-premise.test.ts` checks both). The parser gets
 * well-formed text only: half a character goes in as U+FFFD, as encoding the value would write it,
 * one code unit for one, so every place in the value stays where it was. {@link readWithinBounds}
 * refuses such a value before; a caller that asked it first never has one replaced here.
 */
function feed(parser: Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>, value: string): void {
  parser.tokenizer.write(value.replace(HALF_CHARACTERS, '\uFFFD'), true);
}

/** `parse5`'s fragment parse of `value` in a `div`, as `parseFragment` does it. */
export function parseHtmlFragment(value: string): HtmlFragment {
  const parser = Parser.getFragmentParser(divContext(), { scriptingEnabled: true, treeAdapter: defaultTreeAdapter });
  feed(parser, value);
  return fragmentOf(parser);
}

/** {@link parseHtmlFragment} with each node's place in `value`, as `parseFragment` gives it with
 *  `sourceCodeLocationInfo`. */
export function parseHtmlFragmentWithLocations(value: string): HtmlFragment {
  const parser = Parser.getFragmentParser(divContext(), { scriptingEnabled: true, sourceCodeLocationInfo: true, treeAdapter: defaultTreeAdapter });
  feed(parser, value);
  return fragmentOf(parser);
}

/**
 * `parse5`'s serialisation of the tree of `value`, with nothing normalised. It is meant as the form
 * an HTML field's after-state is stored and sent in, so that the bytes sent are the bytes a check
 * read; the bulk run wires that up. Serialisation does not round-trip in general:
 * `canonicalHtml(canonicalHtml(v))` can differ from `canonicalHtml(v)` (foreign content,
 * raw-text parents, form re-nesting), and a markup check has to refuse such a value.
 */
export function canonicalHtml(value: string): string {
  return serialize(parseHtmlFragment(value));
}

/**
 * The size and shape a value may have for a check to read it. A text carrier's occurrence holds
 * the text and layout of everything below it, so each carrier above a node reads that node again;
 * the parser may build many nodes from few bytes; and the element depth bounds the recursive
 * walks and the serialiser. Far above product descriptions as shops write them. A value beyond
 * them is refused or left unread, never cut.
 */
export const MARKUP_MAX_BYTES = 1024 * 1024;
export const MARKUP_MAX_DEPTH = 512;
export const MARKUP_MAX_CARRIER_NESTING = 8;
export const MARKUP_MAX_NODES = 50_000;
/** Tags and the attributes of one tag, as the parser's own tokenizer reads them: its work on
 *  some inputs grows faster than the nodes it builds, so it stops before that. */
export const MARKUP_MAX_TAGS = 5_000;
export const MARKUP_MAX_ATTRIBUTES_PER_TAG = 128;
/** The steps the tree builder may spend on the walks it repeats per token, listed above
 *  `parseCounted`: among them walking the open elements per tag, searching them for an element,
 *  stepping through them in the adoption agency and removing one from their middle. Measured again
 *  with parse5 8.1.1, which indexes the walks that grew with the tags: the costliest values found
 *  that reach it parse in milliseconds, and any other bound ends a value before it. A description
 *  as shops write them spends a few steps per token. */
export const MARKUP_MAX_PARSE_STEPS = 20_000_000;
/** The attribute names and values all elements of a tree may hold together, in UTF-16 code units.
 *  The parser copies a formatting element into every new block, and each copy holds the first
 *  one's attributes: one long attribute and many blocks make a tree whose walks read that
 *  attribute once per copy, far more than the bytes. Counted per element, copies included. */
export const MARKUP_MAX_ATTRIBUTE_TEXT = MARKUP_MAX_BYTES;
/** The characters a tag name, an attribute name, and the value of an attribute the parser compares
 *  or folds the case of (`encoding`, `type`) may have. The parser reads them again per open
 *  element, per end tag or per change of the current element: unbounded, each such read costs
 *  the string's length, far more than the bytes over a whole parse. Bounded, each costs a
 *  constant. No element or attribute HTML, SVG or MathML defines, nor a custom element a shop's
 *  editor writes, comes near it. */
export const MARKUP_MAX_NAME_LENGTH = 64;
/** The attribute whose value the parser compares as a keyword, lower-casing it each time, by the
 *  tag it reads it on: `input`'s `type`, MathML `annotation-xml`'s `encoding`. On any other tag the
 *  same attribute is text, a MIME type of 70 characters on a link included. */
const KEYWORD_ATTRIBUTE: ReadonlyMap<string, string> = new Map([['input', 'type'], ['annotation-xml', 'encoding']]);

/** The bounds a test may set smaller, to reach them quickly; `canonicalBeforeWithinBounds` (bulk-html.ts) drops two for a serialised before-image. */
export interface ReadingBounds {
  readonly bytes: number;
  readonly depth: number;
  readonly nodes: number;
  readonly tags: number;
  readonly attributesPerTag: number;
  readonly parseSteps: number;
  readonly attributeText: number;
}
const READING_BOUNDS: ReadingBounds = {
  bytes: MARKUP_MAX_BYTES,
  depth: MARKUP_MAX_DEPTH,
  nodes: MARKUP_MAX_NODES,
  tags: MARKUP_MAX_TAGS,
  attributesPerTag: MARKUP_MAX_ATTRIBUTES_PER_TAG,
  parseSteps: MARKUP_MAX_PARSE_STEPS,
  attributeText: MARKUP_MAX_ATTRIBUTE_TEXT,
};

/** The elements whose text a markup extraction reads again for each one above it, by name in
 *  every namespace: wider than `carriesContent`, which only errs toward refusing. */
export const READ_AGAIN_CARRIERS: ReadonlySet<string> = new Set([
  'script', 'style', 'noscript', 'xmp', 'noembed', 'noframes', 'iframe', 'plaintext', 'textarea', 'title',
]);

class BoundExceeded extends Error {}

/** The tokenizer steps the counting parse wraps: `parse5`'s own, not part of its typed interface. */
interface TokenizerSteps {
  _createStartTagToken(): void;
  _createEndTagToken(): void;
  _createAttr(first: string): void;
}
const TOKENIZER_STEPS = ['_createStartTagToken', '_createEndTagToken', '_createAttr'] as const;

/** The tree builder's own lists the counting parse wraps: `parse5`'s, not part of its typed
 *  interface. */
interface FormattingList {
  newest: unknown;
  pushElement(element: DefaultTreeAdapterTypes.Element, token: unknown): void;
  insertElementAfterBookmark(element: DefaultTreeAdapterTypes.Element, token: unknown): void;
}
interface OpenElements {
  stackTop: number;
  depth: number;
  indexed: boolean;
  formattingSlots: ReadonlyMap<unknown, number>;
  _indexOf(element: unknown): number;
  push(element: unknown, tagID: unknown): void;
  removeAt(idx: number): void;
  slotBelow(idx: number): number;
  slotAbove(idx: number): number;
}
interface TreeBuilderLists {
  activeFormattingElements: FormattingList;
  openElements: OpenElements;
  onStartTag(token: TagToken): void;
  onEndTag(token: TagToken): void;
  currentNotInHTML: boolean;
}
interface TagToken {
  tagName: string;
  attrs: readonly { name: string; value: string }[];
}

/** Name and value characters of an element's attributes: what reading them once may cost. */
function attributeText(element: DefaultTreeAdapterTypes.Element): number {
  let n = 0;
  for (const a of element.attrs) n += a.name.length + a.value.length;
  return n;
}

/*
 * Every walk of parse5 8.1.1's tree builder over the open elements, the formatting list or a
 * node's children, each charged or bounded by a constant per call. "Per tag" walks are paid by the
 * charge of `depth` on every start and end tag: each tag walks the open elements a constant number
 * of times. Redo this list when parse5 changes; a test fails on any other version.
 *
 * The stack of open elements scans its slots until it is 64 deep, and from then on keeps an index
 * (`indexed`, never reset in a parse). An indexed stack leaves a slot free where an element is
 * removed from its middle: `stackTop` is a slot, `depth` the open elements, and the slots may be
 * more than the depth by the elements removed so.
 *
 * open-element-stack.js
 * - _indexOf: an open formatting element on an indexed stack is one map read, charged 1; any
 *   other search (lastIndexOf over the slots, free ones included) is charged at the slots
 *   searched, through all of them where it finds nothing. A formatting element that is not open
 *   is a map read too on an indexed stack, charged as the full search: more than it reads.
 *   Through it: contains, replace, remove, getCommonAncestor, hasInScope with an element.
 * - removeAt of an element below the top: walks the open elements above it twice at most, charged
 *   twice the slots above it. remove goes through it.
 * - slotBelow, slotAbove: one step, charged 1. Every walk of the adoption agency over the open
 *   elements (aaObtainFurthestBlock, aaInnerLoop, the search for the furthest block after it),
 *   hasInSelectScope, getCommonAncestor and the foster-parenting search step through them.
 * - Scans of the slots before the index (indexOfTopmost*, the scope checks, hasSpecialElementAbove,
 *   hasListItemBoundaryAbove): at most 63 slots, per tag. On an indexed stack each is constant.
 * - replaceFormattingElement: at most the 3 elements the inner loop keeps, plus one: constant.
 * - _indexAll: 64 steps once per parse. _index, _nameKey: constant, and one name of at most
 *   MARKUP_MAX_NAME_LENGTH, per element pushed.
 * - shortenToLength, popUntil*, clearBackTo*, generateImpliedEndTags*: one lookup and pops; each
 *   pop takes an element pushed before, so all of them together are bounded by the nodes.
 * formatting-element-list.js
 * - The entries after the last marker are indexed once they are more than 3, so every walk of
 *   them that is not indexed reads at most 3 (insertMarker, pushElement's count,
 *   getElementEntryInScopeWithTagName, getElementEntry): constant.
 * - pushElement, insertElementAfterBookmark: the entry's key is its tag's attributes sorted and
 *   joined, charged at the element's attribute text. When the entries after the last marker are
 *   first indexed, the up to 3 before are keyed too; an entry is keyed once, and its attributes are
 *   counted against `bounds.attributeText` when its element is built.
 * - removeEntry: constant (an ark holds at most 4 entries). clearToLastMarker: each entry it reads
 *   it removes, bounded by the elements built. replaceElement: constant.
 * parser/index.js
 * - getFragmentParser: the template mode stack stays empty in a `div` context.
 * - _findFormInFragmentContext: the ancestors of the context element, a fresh `div`: constant.
 * - _setDocumentType: a doctype is ignored in a fragment: not reached.
 * - _insertCharacters (siblings.lastIndexOf) and the loop in stopParsing run only with source
 *   locations, which this parse does not ask for: not reached.
 * - getFragment (_adoptNodes of the root): not called; `fragmentOf` takes the root's children
 *   over in one pass.
 * - _adoptNodes (once per adoption agency step): copies the donor's children, detaches each from
 *   the end and appends it: charged through detachNode, the copy and the appends as many again.
 * - _reconstructActiveFormattingElements: walks the entries that are not open, from the newest,
 *   each through contains (charged), and builds one element per entry it walked, counted as a node.
 * - _getInsertionLocation, _findFosterParentingLocation: two indexOfTopmost and one slotBelow:
 *   per call, constant on an indexed stack.
 * - _resetInsertionMode, _resetInsertionModeForSelect, listItemStartTagInBody,
 *   genericEndTagInBody, aStartTagInBody, formEndTagInBody (one remove each): per tag.
 * - endTagInForeignContent: up to three searches by name and one for the topmost HTML element;
 *   before the index each compares up to 63 names of at most MARKUP_MAX_NAME_LENGTH, on an indexed
 *   stack each builds one key: per tag, charged once at the name length per open element, on an
 *   indexed stack too. Below the index that is at least a third of what the searches compare: a
 *   constant per tag, on a stack fewer than 64 deep.
 * - callAdoptionAgency: at most 8 outer steps per end tag, each walking through slotBelow and
 *   slotAbove (charged) and removing through removeAt (charged).
 * - eofInTemplate (a loop per open template), eofInText, tokenInTableText (each pending text token
 *   once), popUntilHtmlOrIntegrationPoint (pops): bounded by the nodes.
 * - A tag the parser hands on to another insertion mode passes the wrappers again: at most a few
 *   times per tag, each charged.
 * - _isIntegrationPoint: a MathML `annotation-xml`'s attributes once per element (an `encoding`
 *   of at most MARKUP_MAX_NAME_LENGTH), kept while it is open; any other element reads none.
 * tree-adapters/default.js
 * - insertBefore, insertTextBefore, detachNode: constant where the node is the last child,
 *   otherwise indexOf and splice: charged at the parent's children.
 * - setDocumentType: not reached, as above. adoptAttributes: the attributes of the two tags,
 *   at most twice MARKUP_MAX_ATTRIBUTES_PER_TAG.
 * common/foreign-content.js, common/token.js
 * - causesExit, adjustTokenMathMLAttrs, adjustTokenSVGAttrs, adjustTokenXMLAttrs, getTokenAttr
 *   (input `type`, at most MARKUP_MAX_NAME_LENGTH): the attributes of one tag, once.
 * tokenizer
 * - Reads each input character a bounded number of times; the duplicate-attribute check compares
 *   a new attribute with at most 64 earlier ones of the same tag, then with a set.
 */
/**
 * A parse that stops once its tokenizer has read more than `bounds.tags` tags or one tag with more
 * than `bounds.attributesPerTag` attributes, it has built more than `bounds.nodes` nodes, given
 * one element more than `bounds.attributesPerTag` attributes, given its elements more than
 * `bounds.attributeText` characters of attributes together, held more than `bounds.depth`
 * elements open, built an element whose name, or a MathML `annotation-xml` whose `encoding`, is
 * longer than {@link MARKUP_MAX_NAME_LENGTH}, or spent more than `bounds.parseSteps` steps on the
 * walks it repeats per token. Text appended to the text node before it builds none, so it does
 * not count. The tags are counted where the tokenizer makes them, so whatever state it reads them
 * in — raw text, a comment, foreign content — is its own, never a guess from the bytes.
 *
 * A step is an upper bound of one entry a walk reads: keying a new formatting element, at its
 * attribute text; a search of the open elements' slots from the top down to the element it finds,
 * or through all of them; a step from one open element to the next below or above it; the open
 * elements a removal from their middle walks; the walks of the open elements each start or end tag
 * starts (an end tag in foreign content compares names, charged at {@link MARKUP_MAX_NAME_LENGTH}
 * each); and the search of a parent's children for the node the parser inserts before or
 * detaches. Each is charged after it ran: it reads at most the slots there are.
 */
function parseCounted(value: string, bounds: ReadingBounds): HtmlFragment {
  let built = 0;
  const count = (): void => {
    built += 1;
    if (built > bounds.nodes) throw new BoundExceeded();
  };
  const appendsToText = (parent: DefaultTreeAdapterTypes.ParentNode): boolean =>
    defaultTreeAdapter.getChildNodes(parent).at(-1)?.nodeName === '#text';
  // Every element the parser builds holds its attributes, also a copy it makes of a formatting
  // element for each new block, which shares the first one's list: counted per element, as each
  // later walk reads them. Attributes a later tag adds to an element already built are counted
  // all, also those the element keeps its own value for: more than it holds, never less.
  let attributeChars = 0;
  const holds = (attrs: readonly { name: string; value: string }[]): void => {
    for (const a of attrs) attributeChars += a.name.length + a.value.length;
    if (attributeChars > bounds.attributeText) throw new BoundExceeded();
  };
  let steps = 0;
  const spend = (n: number): void => {
    steps += n;
    if (steps > bounds.parseSteps) throw new BoundExceeded();
  };
  // A search of a parent's children: none where the node is the last one, which is looked at first.
  const searched = (children: readonly unknown[] | undefined, node: unknown): number =>
    children === undefined || children.at(-1) === node ? 1 : children.length + 1;
  // Checked where the tokenizer hands a tag to the tree builder, before it reads anything of it.
  const named = (token: TagToken): void => {
    if (token.tagName.length > MARKUP_MAX_NAME_LENGTH) throw new BoundExceeded();
    const keyword = KEYWORD_ATTRIBUTE.get(token.tagName);
    for (const a of token.attrs) {
      if (a.name.length > MARKUP_MAX_NAME_LENGTH) throw new BoundExceeded();
      if (a.name === keyword && a.value.length > MARKUP_MAX_NAME_LENGTH) throw new BoundExceeded();
    }
  };
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createElement: (tagName, namespaceURI, attrs) => {
      count();
      holds(attrs);
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
    createCommentNode: (...a) => { count(); return defaultTreeAdapter.createCommentNode(...a); },
    insertText: (parent, text) => { if (!appendsToText(parent)) count(); defaultTreeAdapter.insertText(parent, text); },
    // Both search the parent's children for the node they insert before.
    insertTextBefore: (parent, text, reference) => {
      count();
      spend(searched(parent.childNodes, reference));
      defaultTreeAdapter.insertTextBefore(parent, text, reference);
    },
    insertBefore: (parent, node, reference) => {
      spend(searched(parent.childNodes, reference));
      defaultTreeAdapter.insertBefore(parent, node, reference);
    },
    // Searches the parent's children for the node and shifts the ones after it.
    detachNode: (node) => {
      spend(searched(node.parentNode?.childNodes, node));
      defaultTreeAdapter.detachNode(node);
    },
    adoptAttributes: (recipient, attrs) => {
      if (recipient.attrs.length + attrs.length > bounds.attributesPerTag) throw new BoundExceeded();
      holds(attrs);
      defaultTreeAdapter.adoptAttributes(recipient, attrs);
    },
  };
  const parser = Parser.getFragmentParser(divContext(), { scriptingEnabled: true, treeAdapter });
  const tokenizer = parser.tokenizer as unknown as TokenizerSteps;
  const own = Object.getPrototypeOf(tokenizer) as TokenizerSteps;
  // A parse5 without these steps is not the one this was written against: refuse, never read uncounted.
  if (!TOKENIZER_STEPS.every((step) => typeof own[step] === 'function')) throw new Error('html-tree: parse5 tokenizer steps not found');
  let tags = 0;
  let attributes = 0;
  const tag = (): void => {
    tags += 1;
    attributes = 0;
    if (tags > bounds.tags) throw new BoundExceeded();
  };
  tokenizer._createStartTagToken = () => { tag(); own._createStartTagToken.call(tokenizer); };
  tokenizer._createEndTagToken = () => { tag(); own._createEndTagToken.call(tokenizer); };
  tokenizer._createAttr = (first) => {
    attributes += 1;
    if (attributes > bounds.attributesPerTag) throw new BoundExceeded();
    own._createAttr.call(tokenizer, first);
  };

  const lists = parser as unknown as TreeBuilderLists;
  const formatting = lists.activeFormattingElements;
  const open = lists.openElements;
  const formattingOwn = Object.getPrototypeOf(formatting) as FormattingList;
  const openOwn = Object.getPrototypeOf(open) as OpenElements;
  const parserOwn = Object.getPrototypeOf(parser) as TreeBuilderLists;
  if (
    !('newest' in formatting) || typeof formattingOwn.pushElement !== 'function' || typeof formattingOwn.insertElementAfterBookmark !== 'function'
    || typeof open.stackTop !== 'number' || typeof open.depth !== 'number' || typeof open.indexed !== 'boolean'
    || !(open.formattingSlots instanceof Map)
    || typeof openOwn._indexOf !== 'function' || typeof openOwn.push !== 'function' || typeof openOwn.removeAt !== 'function'
    || typeof openOwn.slotBelow !== 'function' || typeof openOwn.slotAbove !== 'function'
    || typeof parserOwn.onStartTag !== 'function' || typeof parserOwn.onEndTag !== 'function'
    || typeof lists.currentNotInHTML !== 'boolean'
  ) {
    throw new Error('html-tree: parse5 tree builder lists not found');
  }
  // The open elements count the root the fragment parser holds: one more than the depth of the
  // tree's elements. The tree is never deeper than they are, and is shallower where the parser
  // moved a node up (the adoption agency) or out of a table: the walk in `readWithinBounds` reads
  // the tree, this reads the stack, and refuses such a value at the depth of its stack, which errs
  // toward refusing. Only a push makes the stack deeper.
  const deepest = (): void => {
    if (open.depth - 1 > bounds.depth) throw new BoundExceeded();
  };
  formatting.pushElement = (element, token) => {
    spend(1 + attributeText(element));
    formattingOwn.pushElement.call(formatting, element, token);
  };
  formatting.insertElementAfterBookmark = (element, token) => {
    spend(1 + attributeText(element));
    formattingOwn.insertElementAfterBookmark.call(formatting, element, token);
  };
  // Every tag may walk the open elements a bounded number of times: scope checks, the search for
  // a list item or the element an end tag closes.
  lists.onStartTag = (token) => {
    named(token);
    spend(open.depth + 1);
    parserOwn.onStartTag.call(parser, token);
  };
  // In foreign content an end tag compares the names of the open elements with its own.
  lists.onEndTag = (token) => {
    named(token);
    spend((open.depth + 1) * (lists.currentNotInHTML ? MARKUP_MAX_NAME_LENGTH : 1));
    parserOwn.onEndTag.call(parser, token);
  };
  open._indexOf = (element) => {
    const mapped = open.indexed && open.formattingSlots.has(element);
    const at = openOwn._indexOf.call(open, element);
    spend(mapped ? 1 : at < 0 ? open.stackTop + 1 : open.stackTop - at + 1);
    return at;
  };
  // Walks at most the open elements above the slot, twice: fewer than the slots above it.
  open.removeAt = (idx) => {
    spend(2 * (open.stackTop - idx) + 1);
    openOwn.removeAt.call(open, idx);
  };
  open.slotBelow = (idx) => { spend(1); return openOwn.slotBelow.call(open, idx); };
  open.slotAbove = (idx) => { spend(1); return openOwn.slotAbove.call(open, idx); };
  open.push = (element, tagID) => {
    openOwn.push.call(open, element, tagID);
    deepest();
  };
  // Outside this block a throw is this module's own (a parser it was not written against) and stays
  // one. Here it is the parser giving up on the value: refused like a value past the bounds.
  try {
    feed(parser, value);
  } catch {
    throw new BoundExceeded();
  }
  return fragmentOf(parser);
}

/** Whether a value stays within the bounds above and can be read at all: one counted parse and one
 *  pass over its tree. A value holding half a character, or one the parser gives up on, is not.
 *  Ask it before any other parse or walk of a value a shop, a plan or a model wrote. A test may set smaller bounds to reach them quickly. */
export function withinReadingBounds(value: string, bounds: Partial<ReadingBounds> = {}): boolean {
  return readWithinBounds(value, bounds) !== null;
}

/** The tree of `value` from the one counted parse {@link withinReadingBounds} asks, or `null` past
 *  the bounds, for a value holding half a character, or for one the parser gives up on: for a
 *  caller that reads the value right after, so it is not parsed twice. The tree is the one
 *  {@link parseHtmlFragment} builds. */
export function readWithinBounds(value: string, bounds: Partial<ReadingBounds> = {}): HtmlFragment | null {
  const limits: ReadingBounds = { ...READING_BOUNDS, ...bounds };
  if (Buffer.byteLength(value, 'utf8') > limits.bytes || HALF_CHARACTER.test(value)) return null;
  let fragment: HtmlFragment;
  try {
    fragment = parseCounted(value, limits);
  } catch (err: unknown) {
    if (err instanceof BoundExceeded) return null;
    throw err;
  }
  const stack: [HtmlParent | HtmlChild, number, number][] = [[fragment, 0, 0]];
  while (stack.length > 0) {
    const [n, depth, above] = stack.pop()!;
    const carriers = above + ('tagName' in n && READ_AGAIN_CARRIERS.has(n.tagName) ? 1 : 0);
    if (depth > limits.depth || carriers > MARKUP_MAX_CARRIER_NESTING) return null;
    if ('childNodes' in n) for (const c of childrenOf(n).nodes) stack.push([c, depth + 1, carriers]);
  }
  return fragment;
}

/**
 * Elements whose text the reference walk carries as `content`, because a change to it is a change
 * to what runs or what is read raw: `script` and `style` in every namespace (an SVG `script` runs),
 * and the HTML raw-text and RCDATA elements. A markup extraction keeps its own list and is tested
 * against the walk: shared, a wrong entry would be wrong in both and no comparison could see it.
 */
export const CONTENT_CARRYING_ELEMENTS: ReadonlySet<string> = new Set(['noscript', 'xmp', 'noembed', 'noframes', 'iframe', 'plaintext', 'textarea', 'title']);
const CONTENT_CARRYING_ANY_NAMESPACE: ReadonlySet<string> = new Set(['script', 'style']);

export function carriesContent(namespace: string, name: string): boolean {
  return CONTENT_CARRYING_ANY_NAMESPACE.has(name) || (namespace === HTML_NS && CONTENT_CARRYING_ELEMENTS.has(name));
}

/** An attribute as the tree holds it: the value decoded, the namespace and prefix of a foreign attribute kept. */
export interface HtmlAttr {
  readonly namespace: string | null;
  readonly prefix: string | null;
  readonly name: string;
  readonly value: string;
}

/** One node of the reference walk, in document order. */
export type HtmlNodeRef =
  | {
    readonly kind: 'element';
    readonly namespace: string;
    readonly name: string;
    readonly attrs: readonly HtmlAttr[];
    /** The direct text of a content-carrying element (`carriesContent`), else null. */
    readonly content: string | null;
    /** Inside the content of a `template`, at any depth. */
    readonly inTemplate: boolean;
    readonly depth: number;
  }
  | { readonly kind: 'comment'; readonly data: string; readonly inTemplate: boolean; readonly depth: number }
  | { readonly kind: 'text'; readonly value: string; readonly inTemplate: boolean; readonly depth: number };

function isElement(node: HtmlChild): node is HtmlElement {
  return defaultTreeAdapter.isElementNode(node);
}

/** A node's children as the tree adapter gives them; for a `template`, its content's children. */
function childrenOf(node: HtmlParent): { nodes: readonly HtmlChild[]; template: boolean } {
  if ('tagName' in node && node.tagName === 'template' && node.namespaceURI === HTML_NS) {
    return { nodes: defaultTreeAdapter.getChildNodes(defaultTreeAdapter.getTemplateContent(node as DefaultTreeAdapterTypes.Template)), template: true };
  }
  return { nodes: defaultTreeAdapter.getChildNodes(node), template: false };
}

function attrsOf(el: HtmlElement): HtmlAttr[] {
  return defaultTreeAdapter.getAttrList(el).map((a) => ({ namespace: a.namespace ?? null, prefix: a.prefix ?? null, name: a.name, value: a.value }));
}

function directText(el: HtmlElement): string {
  let out = '';
  for (const c of defaultTreeAdapter.getChildNodes(el)) if (defaultTreeAdapter.isTextNode(c)) out += c.value;
  return out;
}

/**
 * The reference walk: every element, text and comment of the tree in document order, `template`
 * contents included and marked, over the tree adapter's accessors only (`getChildNodes`,
 * `getTemplateContent`). It holds two rules, each pinned by a test: which elements carry
 * `content` (`carriesContent`), and that only an HTML `template` has template content. A markup extraction is tested against it (the fuzz's property 1) and must
 * use neither the walk nor that list.
 */
export function walkHtml(fragment: HtmlFragment): HtmlNodeRef[] {
  const out: HtmlNodeRef[] = [];
  const visit = (parent: HtmlParent, inTemplate: boolean, depth: number): void => {
    const { nodes, template } = childrenOf(parent);
    const inside = inTemplate || template;
    for (const node of nodes) {
      if (isElement(node)) {
        const namespace = node.namespaceURI as string;
        out.push({
          kind: 'element', namespace, name: node.tagName, attrs: attrsOf(node),
          content: carriesContent(namespace, node.tagName) ? directText(node) : null,
          inTemplate: inside, depth,
        });
        visit(node, inside, depth + 1);
      } else if (defaultTreeAdapter.isTextNode(node)) {
        out.push({ kind: 'text', value: node.value, inTemplate: inside, depth });
      } else if (defaultTreeAdapter.isCommentNode(node)) {
        out.push({ kind: 'comment', data: node.data, inTemplate: inside, depth });
      }
    }
  };
  visit(fragment, false, 0);
  return out;
}

// ── normalizeHtml ─────────────────────────────────────────────────────────────

/** HTML elements that bound a whitespace-only text node, so it can be dropped (M6's list re-layout). */
export const BLOCK_ELEMENTS: ReadonlySet<string> = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'dd', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr',
  'li', 'main', 'nav', 'ol', 'p', 'section', 'summary', 'ul',
]);

/**
 * Elements below which every whitespace character counts: none is collapsed, none is dropped.
 * `pre`, `textarea`, `listing` and `plaintext` show whitespace as it is, and the content-carrying
 * elements (`carriesContent`) are read raw.
 */
const WHITESPACE_KEEPING: ReadonlySet<string> = new Set(['pre', 'textarea', 'listing', 'plaintext']);
const keepsWhitespace = (el: HtmlElement): boolean =>
  (el.namespaceURI === HTML_NS && WHITESPACE_KEEPING.has(el.tagName)) || carriesContent(el.namespaceURI as string, el.tagName);

/** ASCII whitespace as HTML defines it: space, tab, LF, FF, CR. Never U+00A0. */
const ASCII_WS_RUN = /[\t\n\f\r ]+/g;
const ASCII_WS_ONLY = /^[\t\n\f\r ]+$/;

const isBlock = (node: HtmlChild | undefined): boolean =>
  node !== undefined && isElement(node) && node.namespaceURI === HTML_NS && BLOCK_ELEMENTS.has(node.tagName);

const isHtml = (node: HtmlParent | HtmlChild | undefined, ...names: string[]): boolean =>
  node !== undefined && 'tagName' in node && node.namespaceURI === HTML_NS && names.includes(node.tagName);

/** A `style` attribute that names `white-space`: below it a line break may show. */
const stylesWhitespace = (el: HtmlElement): boolean =>
  defaultTreeAdapter.getAttrList(el).some((a) => a.name === 'style' && /white-space/i.test(a.value));

/**
 * A single line break Shopify inserts when it stores a description, measured on a
 * development store, at exactly two places the block rule does not reach:
 * - directly after `<li>`, before an inline element (`<li>\n<strong>x</strong>`);
 * - inside a `tr`, between its start, a `td` or `th`, and its end (`<tr>\n<td>a</td>\n</tr>`).
 * The third measured place, before `</li>` after a nested list, the block rule already explains.
 * Only a text node that is exactly one LF, never one that touches text, and never below an element
 * that keeps whitespace or a `style` naming `white-space` (the caller's `shown`).
 */
function storeLayoutBreak(parent: HtmlParent, nodes: readonly HtmlChild[], i: number): boolean {
  const prev = nodes[i - 1];
  const next = nodes[i + 1];
  if (isHtml(parent, 'li')) return i === 0 && next !== undefined && isElement(next) && !isBlock(next);
  if (isHtml(parent, 'tr')) {
    return (prev === undefined || isHtml(prev, 'td', 'th')) && (next === undefined || isHtml(next, 'td', 'th'));
  }
  return false;
}

// The normalised tree, as arrays so that JSON.stringify gives one string per tree:
// element ['E', namespace, name, attrs sorted, children], text ['T', value], comment ['C', data].
type NormNode = readonly ['E', string, string, readonly (readonly [string, string, string, string])[], readonly NormNode[]] | readonly ['T', string] | readonly ['C', string];

function normChildren(parent: HtmlParent, keepWs: boolean, parentIsBlock: boolean, shown = false, loose = false): NormNode[] {
  const { nodes } = childrenOf(parent);
  const out: NormNode[] = [];
  nodes.forEach((node, i) => {
    if (isElement(node)) {
      const attrs = attrsOf(node)
        .map((a) => [a.namespace ?? '', a.prefix ?? '', a.name, a.value] as const)
        .sort((x, y) => (x[0] + '\u0000' + x[1] + '\u0000' + x[2] < y[0] + '\u0000' + y[1] + '\u0000' + y[2] ? -1 : 1));
      out.push(['E', node.namespaceURI as string, node.tagName, attrs, normChildren(node, keepWs || keepsWhitespace(node), isBlock(node), shown || stylesWhitespace(node), loose)]);
    } else if (defaultTreeAdapter.isTextNode(node)) {
      if (loose && ASCII_WS_ONLY.test(node.value)) return;
      if (keepWs) { out.push(['T', node.value]); return; }
      if (ASCII_WS_ONLY.test(node.value)) {
        // Dropped only between two block boundaries: a block element, or the start or end of a
        // block parent (or of the fragment). Between inline elements it stays one space.
        const before = i === 0 ? parentIsBlock : isBlock(nodes[i - 1]);
        const after = i === nodes.length - 1 ? parentIsBlock : isBlock(nodes[i + 1]);
        if (before && after) return;
        if (!shown && node.value === '\n' && storeLayoutBreak(parent, nodes, i)) return;
      }
      out.push(['T', node.value.replace(ASCII_WS_RUN, ' ')]);
    } else if (defaultTreeAdapter.isCommentNode(node)) {
      out.push(['C', node.data]);
    }
  });
  return out;
}

/**
 * The normalised form of an HTML field value: two values are the same when these strings are
 * equal (`htmlEqual`). It is an encoding of the normalised `parse5` tree, not HTML, and it is
 * never stored as the field's value, shown or sent; it is only compared (or hashed). HTML would
 * not do: two different trees can serialise to the same markup.
 *
 * Normalised (Shopify PRD §21.2 item 5):
 * - element names as the tree holds them, with their namespace;
 * - attributes as a set of (namespace, prefix, name, decoded value): order and spacing do not count;
 * - text with its entities decoded (the tree holds it so);
 * - runs of ASCII whitespace collapsed to one space, never U+00A0, and never below `pre`,
 *   `textarea`, `listing`, `plaintext` or a raw-text or RCDATA element;
 * - whitespace-only text dropped only between two block boundaries (a block element, or the
 *   start or end of a block parent or of the fragment), never between inline elements, so
 *   `<b>a</b> <i>b</i>` stays apart from `<b>a</b><i>b</i>`;
 * - one line break a store inserts after `<li>` before an inline element, or between the cells of
 *   a `tr`, dropped ({@link storeLayoutBreak}), except below an element whose `style` names
 *   `white-space`;
 * - comments are tokens, compared by their text;
 * - `template` contents are part of the tree.
 *
 * It errs strict: a looser form would hide a change someone else made, and a run would write over
 * it; a stricter one reports a conflict, which is the safe direction.
 */
export function normalizeHtml(value: string): string {
  return JSON.stringify(normChildren(parseHtmlFragment(value), false, true));
}

export function htmlEqual(a: string, b: string): boolean {
  return normalizeHtml(a) === normalizeHtml(b);
}

/**
 * {@link htmlEqual} with every text node of ASCII white space alone dropped, wherever it stands: a
 * store that saves a value again may lay it out with a line break more or less (at a `li`, between
 * cells) than {@link storeLayoutBreak} knows. Looser, so only where looser is the safe direction:
 * finding a value a write left marked. Never to decide that a write may go ahead.
 */
export function htmlEqualIgnoringLayout(a: string, b: string): boolean {
  return htmlLayoutForm(a) === htmlLayoutForm(b);
}

/** The form {@link htmlEqualIgnoringLayout} compares: two values are equal under it exactly when
 *  their forms are equal, so a digest of the form stands in for the value it was taken of. */
export function htmlLayoutForm(value: string): string {
  return JSON.stringify(normChildren(parseHtmlFragment(value), false, true, false, true));
}
