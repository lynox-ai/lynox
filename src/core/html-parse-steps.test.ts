import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { defaultTreeAdapter, html, parseFragment, serialize } from 'parse5';
import {
  parseHtmlFragment, readWithinBounds, withinReadingBounds, MARKUP_MAX_ATTRIBUTE_TEXT, MARKUP_MAX_BYTES, MARKUP_MAX_DEPTH,
  MARKUP_MAX_NAME_LENGTH, MARKUP_MAX_NODES, MARKUP_MAX_PARSE_STEPS,
} from './html-tree.js';

// The parser's own work can grow faster than the bytes, tags and nodes it reads: walks it repeats
// per token over the open elements, the formatting list or a node's children, and names and
// keywords it reads again. The counted parse charges every such walk (listed in html-tree.ts),
// bounds every such string, and stops past its bounds before the work is done.

const timed = <T>(f: () => T): [T, number] => {
  const start = performance.now();
  const out = f();
  return [out, performance.now() - start];
};

/** 100 attributes, the last one apart, so no two nested elements are alike. */
const attrs = (last: number): string => Array.from({ length: 99 }, (_, i) => `a${i}=1`).join(' ') + ` z${last}=1`;
/** `nest` formatting elements open above one another, then `flat` more, each of 100 attributes. */
const comparedForm = (nest: number, flat: number): string =>
  Array.from({ length: nest }, (_, i) => `<b ${attrs(i)}>`).join('') + 'x' + `<b ${attrs(0)}></b>`.repeat(flat) + '</b>'.repeat(nest);
/** One formatting element under `depth` blocks, and `runs` runs of text each looking it up. */
const searchedForm = (depth: number, runs: number): string =>
  '<b>' + '<div>'.repeat(depth) + 'a '.repeat(runs) + '</div>'.repeat(depth) + '</b>';
/** Formatting elements never closed, each with a long attribute. */
const unclosedForm = (n: number): string =>
  Array.from({ length: n }, (_, i) => '<b a="' + 'x'.repeat(190) + String(i).padStart(4, '0') + '">').join('');

describe('the parser the steps are counted on', () => {
  it('is the version whose walks html-tree.ts lists', () => {
    // The list of walks above parseCounted is read off this version. Another one may walk where
    // nothing counts: list its walks again, then change this version.
    const own = JSON.parse(readFileSync(new URL('../../node_modules/parse5/package.json', import.meta.url), 'utf8')) as { version: string };
    expect(own.version).toBe('8.1.1');
  });
});

describe('the steps the parser may spend', () => {
  // The steps a value spends: the least bound it is read within. Each charge below is set between
  // what the value spends with that walk charged and without it.
  const steps = (value: string): number => {
    expect(withinReadingBounds(value, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
    let lo = 0;
    let hi = 1;
    while (!withinReadingBounds(value, { parseSteps: hi })) hi *= 2;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (withinReadingBounds(value, { parseSteps: mid })) hi = mid; else lo = mid;
    }
    return hi;
  };

  it('are a fixed bound', () => {
    expect(MARKUP_MAX_PARSE_STEPS).toBe(20_000_000);
  });

  // The parser keys a new formatting element once, where the one before compared it with every
  // entry of its list: values that list made too costly to read are read now, in a tenth of the bound.
  it('read formatting elements of many attributes, as measured at 730 KB (1.3 s per parse with the parser before)', () => {
    const value = comparedForm(250, 975);
    expect(Buffer.byteLength(value)).toBe(730_491);
    expect(withinReadingBounds(value, { parseSteps: MARKUP_MAX_PARSE_STEPS / 10 })).toBe(true);
  }, 60_000);

  it('read formatting elements of many attributes just under the byte bound', () => {
    const value = comparedForm(350, 1350);
    expect(Buffer.byteLength(value)).toBeLessThan(MARKUP_MAX_BYTES);
    expect(withinReadingBounds(value, { parseSteps: MARKUP_MAX_PARSE_STEPS / 10 })).toBe(true);
  }, 60_000);

  it('end unclosed formatting elements at their depth, not at their steps', () => {
    const value = unclosedForm(4_999);
    expect(Buffer.byteLength(value)).toBeLessThan(MARKUP_MAX_BYTES);
    expect(withinReadingBounds(value)).toBe(false);
    expect(withinReadingBounds(value, { depth: Number.POSITIVE_INFINITY })).toBe(true);
  }, 60_000);

  it('read runs of text under a formatting element and deep blocks at one step each', () => {
    // On a stack that deep the parser finds an open formatting element by an index.
    const value = searchedForm(500, 250_000);
    expect(withinReadingBounds(value, { parseSteps: 1_000_000 })).toBe(true);
  }, 60_000);

  it('count each kind on its own, at a bound set small', () => {
    expect(withinReadingBounds(comparedForm(5, 5), { parseSteps: 1_000 })).toBe(false);
    expect(withinReadingBounds(searchedForm(20, 100), { parseSteps: 1_000 })).toBe(false);
    // Without a formatting element, text spends no step: only the tags do.
    expect(withinReadingBounds('<div>'.repeat(20), { parseSteps: 300 })).toBe(true);
    expect(withinReadingBounds('<div>'.repeat(20) + 'a '.repeat(10_000), { parseSteps: 300 })).toBe(true);
  });

  it('charge a node the parser moves out of a table without the siblings before it', () => {
    // It goes before the table, its parent's last child, which is looked at first.
    for (const moved of ['a '.repeat(1_000) + 'a', '<i></i>'.repeat(1_000)]) {
      expect(steps('<!>'.repeat(2_000) + '<table>' + moved) - steps('<table>' + moved)).toBeLessThan(100);
    }
  });

  it('charge each run of text the parser moves out of a table once', () => {
    // Each `a` becomes a node of its own before the table, the `i` before it in between. An open
    // table is the last child of its parent, so the place before it is found at once.
    const moved = steps('<table>' + 'a<i></i>'.repeat(1_000)) - steps('<table>' + '<i></i>'.repeat(1_000));
    expect(moved).toBeGreaterThanOrEqual(1_000);
    expect(moved).toBeLessThan(2_000);
  });

  it('count the walk of the open elements each tag starts', () => {
    // Every end tag under deep blocks searches them for the element it closes.
    const value = '<div>'.repeat(400) + '</span>'.repeat(1_000);
    expect(withinReadingBounds(value, { parseSteps: 300_000 })).toBe(false);
    expect(withinReadingBounds(value, { parseSteps: 500_000 })).toBe(true);
    const starts = '<div>'.repeat(400) + '<br>'.repeat(1_000);
    expect(withinReadingBounds(starts, { parseSteps: 300_000 })).toBe(false);
    expect(withinReadingBounds(starts, { parseSteps: 500_000 })).toBe(true);
  });

  // A marker opens with each `object`.
  const n = 400;
  const markers = '<object>'.repeat(n);
  const added = (tail: string): number => steps(markers + tail) - steps(markers);

  it('count the walks of the open elements each tag starts, also under markers', () => {
    // n² / 2 for the walks per tag; the markers themselves cost a constant each.
    expect(steps(markers)).toBeGreaterThan(0.45 * n * n);
    expect(added('</object>'.repeat(n))).toBeGreaterThan(0.45 * n * n);
  });

  it('charge keying a formatting element at its attribute text', () => {
    const keyed = (length: number): number => steps(`<b title="${'x'.repeat(length)}"></b>`.repeat(100));
    const extra = keyed(1_000) - keyed(0);
    expect(extra).toBeGreaterThanOrEqual(100 * 1_000);
    expect(extra).toBeLessThan(100 * 1_000 + 1_000);
  });

  it('charge keying the copy of a formatting element the adoption agency makes at its attribute text', () => {
    // Each `</b>` past a block copies the `b` below the block: the copy is keyed as the `b` was.
    const copied = (length: number): number => steps(`<b title="${'x'.repeat(length)}"><div>y</b>`.repeat(50));
    expect(copied(1_000) - copied(0)).toBeGreaterThanOrEqual(2 * 50 * 1_000);
  });

  it('count each child the parser moves out of a block it closes early, once', () => {
    // A misnested end tag moves every child of the block into a new element.
    const before = '<b><div>' + '<i></i>'.repeat(1_500);
    const moved = steps(before + '</b>') - steps(before);
    expect(moved).toBeGreaterThanOrEqual(1_500);
    expect(moved).toBeLessThan(2_000);
  });

  it('count each step the adoption agency takes through the open elements', () => {
    // A `</b>` with no block above it walks up through the 300 elements before it gives up.
    const before = '<b>' + '<span>'.repeat(300);
    expect(steps(before + '</b>') - steps(before)).toBeGreaterThan(550);
  });

  it('count the open elements above where the parser removes one from their middle', () => {
    // The adoption agency removes the 50 `span`s between the `b` and the block; each removal walks
    // the elements above it.
    const tail = (above: string): string => '<div>'.repeat(100) + '<b>' + '<span>'.repeat(50) + '<div>' + above + 'x';
    const removed = (above: string): number => steps(tail(above) + '</b>') - steps(tail(above));
    expect(removed('')).toBeLessThan(4_000);
    expect(removed('<i>'.repeat(300))).toBeGreaterThan(30_000);
  });

  it('count each step the adoption agency takes up from the block it found', () => {
    // What the `</b>` alone spends, the start tags before it left out. Each `span` between the `div`
    // and the `b` adds nine steps to it: one step up from the `div` to the `span`, three lookups of
    // the `span` among the open elements, two to remove it, and three more.
    const endTag = (spans: number): number => {
      const before = '<b>' + '<span>'.repeat(spans) + '<div>x';
      return steps(before + '</b>') - steps(before);
    };
    expect(endTag(50) - endTag(0)).toBeGreaterThanOrEqual(50 * 9);
    expect(endTag(50) - endTag(30)).toBeGreaterThanOrEqual(20 * 9);
  });

  it('count the free slots a search of the open elements reads', () => {
    // Each round leaves 20 slots free where the adoption agency removed the `span`s; the search for
    // the `form` reads them all.
    const free = (round: string): number => {
      const before = '<form>' + '<div>'.repeat(70) + round.repeat(100);
      return steps(before + '</form>') - steps(before);
    };
    expect(free('<a>' + '<span>'.repeat(20) + '<div></a>') - free('<a><div></a>')).toBeGreaterThanOrEqual(2_000);
  });

  it('count a search of the open elements that does not find the element, through all of them', () => {
    // Each `</p>` closes the `b`s in it, which stay on the formatting list (up to three alike). The
    // next `<b>` and the text after it each reopen them, after looking each one up among the open
    // elements and not finding it: about six such searches per repetition. On a stack this deep the
    // parser answers from an index; it is charged as the search through all of them.
    const blocks = '<div>'.repeat(n);
    const reopened = steps(blocks + '<p><b></p><p>x</p>'.repeat(n)) - steps(blocks);
    expect(reopened).toBeGreaterThan(1_300_000);
  });

  it('leave a description as shops write them a tenth of the bound to spare, sloppy markup included', () => {
    const text = 'Das kaltgepresste Öl ist naturbelassen und frisch. '.repeat(40);
    const paragraph = `<p>${text}<strong>Olivenöl</strong> aus <em>Kreta</em> <a href="https://shop.example/x" title="mehr">mehr</a> ${text}</p>`;
    const prose = '<div class="desc">' + paragraph.repeat(Math.floor((MARKUP_MAX_BYTES - 64) / Buffer.byteLength(paragraph))) + '</div>';
    // A formatting element left open over every block, under nested blocks.
    const unclosed = '<div>'.repeat(20) + '<font color="red"><b><i>' + `<p>${'wort und mehr '.repeat(150)}</p>`.repeat(480);
    for (const value of [prose, unclosed]) {
      expect(Buffer.byteLength(value)).toBeLessThan(MARKUP_MAX_BYTES);
      expect(withinReadingBounds(value, { parseSteps: MARKUP_MAX_PARSE_STEPS / 10 })).toBe(true);
    }
  }, 60_000);
});

describe('the names and keywords the parser reads again', () => {
  it('end at the name length, for tags, end tags and attributes', () => {
    const name = (n: number): string => 'a'.repeat(n);
    expect(withinReadingBounds(`<${name(MARKUP_MAX_NAME_LENGTH)}>x`)).toBe(true);
    expect(withinReadingBounds(`<${name(MARKUP_MAX_NAME_LENGTH + 1)}>x`)).toBe(false);
    expect(withinReadingBounds(`<p>x</${name(MARKUP_MAX_NAME_LENGTH)}>`)).toBe(true);
    expect(withinReadingBounds(`<p>x</${name(MARKUP_MAX_NAME_LENGTH + 1)}>`)).toBe(false);
    expect(withinReadingBounds(`<p ${name(MARKUP_MAX_NAME_LENGTH)}=1>x</p>`)).toBe(true);
    expect(withinReadingBounds(`<p ${name(MARKUP_MAX_NAME_LENGTH + 1)}=1>x</p>`)).toBe(false);
    // Other attribute values are text, of any length.
    expect(withinReadingBounds(`<p title="${name(10_000)}">x</p>`)).toBe(true);
  });

  it('end at the name length for a keyword the parser compares, encoding and type', () => {
    const keyword = (n: number): string => 'A'.repeat(n);
    for (const [open, close] of [['<math><annotation-xml encoding="', '"></annotation-xml></math>'], ['<input type="', '">']] as const) {
      expect(withinReadingBounds(open + keyword(MARKUP_MAX_NAME_LENGTH) + close)).toBe(true);
      expect(withinReadingBounds(open + keyword(MARKUP_MAX_NAME_LENGTH + 1) + close)).toBe(false);
    }
  });

  it('read the same attributes as text on any other tag, an Office type on a link included', () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    expect(docx.length).toBeGreaterThan(MARKUP_MAX_NAME_LENGTH);
    expect(withinReadingBounds(`<p><a href="/files/sheet.docx" type="${docx}">Datenblatt</a></p>`)).toBe(true);
    expect(withinReadingBounds(`<object data="/files/deck.pptx" type="${pptx}"></object>`)).toBe(true);
    expect(withinReadingBounds(`<video><source src="/files/deck.pptx" type="${pptx}"></video>`)).toBe(true);
    expect(withinReadingBounds(`<math><mi encoding="${docx}">x</mi></math>`)).toBe(true);
    expect(withinReadingBounds(`<input type="${docx}">`)).toBe(false);
  });

  it('end the comparison of long foreign names with every end tag, as measured at 10.6 s', () => {
    const value = '<svg>' + ('<' + 'a'.repeat(1948) + '\u0142>').repeat(510) + '</y>'.repeat(4489);
    const [within, ms] = timed(() => withinReadingBounds(value));
    expect(within).toBe(false);
    expect(ms).toBeLessThan(3000);
  }, 60_000);

  it('end the comparison of foreign names at the name length with every end tag, as measured at 516 ms with the parser before', () => {
    // Names within the bound: each end tag in foreign content is charged its walk at the name length,
    // on a stack the parser indexes too.
    const value = '<svg>' + ('<' + 'a'.repeat(MARKUP_MAX_NAME_LENGTH - 1) + '\u0142>').repeat(510) + '</y>'.repeat(4489);
    const [within, ms] = timed(() => withinReadingBounds(value));
    expect(within).toBe(false);
    expect(ms).toBeLessThan(300);
    expect(withinReadingBounds(value, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
    // The same end tags in HTML walk the open elements at one step each.
    const inHtml = ('<' + 'a'.repeat(MARKUP_MAX_NAME_LENGTH - 1) + '\u0142>').repeat(510) + '</y>'.repeat(4489);
    expect(withinReadingBounds(inHtml)).toBe(true);
  }, 60_000);

  it('end the long encoding read again at every change of the current element, as measured at 8.8 s', () => {
    const value = '<math><annotation-xml encoding="' + 'a'.repeat(1_000_000) + '\u0142">' + '<x></x>'.repeat(2499);
    const [within, ms] = timed(() => withinReadingBounds(value));
    expect(within).toBe(false);
    expect(ms).toBeLessThan(3000);
  }, 60_000);
});

describe('the fragment a parse returns', () => {
  it('is the tree parse5 returns, taken over in one pass', () => {
    for (const value of ['', 'x', '<p>a</p><p>b</p>', '<table><tr><td>a</table>b', '<b><div>x</b>y', '<svg><title>t</title></svg>']) {
      const ours = parseHtmlFragment(value);
      const theirs = parseFragment(defaultTreeAdapter.createElement('div', html.NS.HTML, []), value, { scriptingEnabled: true });
      expect(serialize(ours)).toBe(serialize(theirs));
      for (const child of ours.childNodes) expect(child.parentNode).toBe(ours);
    }
  });

  it('takes many nodes at the top over at the cost of reading them', () => {
    const value = '<br>'.repeat(MARKUP_MAX_NODES - 2);
    const [tree, ms] = timed(() => parseHtmlFragment(value));
    expect(tree.childNodes).toHaveLength(MARKUP_MAX_NODES - 2);
    expect(ms).toBeLessThan(1000);
    const [within, counted] = timed(() => withinReadingBounds(value, { tags: MARKUP_MAX_NODES }));
    expect(within).toBe(true);
    expect(counted).toBeLessThan(1000);
  }, 60_000);
});

describe('the attribute text a tree may hold', () => {
  it('is the byte bound, in characters', () => {
    expect(MARKUP_MAX_ATTRIBUTE_TEXT).toBe(MARKUP_MAX_BYTES);
  });

  it('counts the copy of a formatting element the parser makes for each block', () => {
    // One `class` of 200,000 characters in a paragraph each next one closes, so the parser copies
    // the `b` into all 2,400 of them: under every other bound, ~480 MB of attribute text for any
    // walk that reads it.
    for (const name of ['class', 'title']) {
      const value = `<p><b ${name}="${'x'.repeat(200_000)}">a` + '<p>a'.repeat(2_400) + '</b></p>';
      expect(Buffer.byteLength(value)).toBeLessThan(MARKUP_MAX_BYTES);
      const [tree, ms] = timed(() => readWithinBounds(value));
      expect(tree).toBeNull();
      expect(ms).toBeLessThan(3000);
      expect(withinReadingBounds(value, { attributeText: Number.POSITIVE_INFINITY })).toBe(true);
    }
  }, 60_000);

  it('ends at the sum, not one character earlier, a single long attribute included', () => {
    const one = (n: number): string => `<p title="${'x'.repeat(n)}">t</p>`;
    // `title` is five characters of the sum.
    expect(withinReadingBounds(one(995), { attributeText: 1000 })).toBe(true);
    expect(withinReadingBounds(one(996), { attributeText: 1000 })).toBe(false);
    expect(withinReadingBounds(one(MARKUP_MAX_BYTES - 64))).toBe(true);
  });

  it('counts attributes the parser adds to an element it already built', () => {
    // An `html` start tag in the body adds its attributes to the root the parser already holds.
    expect(withinReadingBounds(`<p>t</p><html title="${'x'.repeat(600)}">`, { attributeText: 500 })).toBe(false);
    expect(withinReadingBounds(`<p>t</p><html title="${'x'.repeat(400)}">`, { attributeText: 500 })).toBe(true);
  });
});

describe('the depth the parser may hold open', () => {
  it('ends while it parses, not only on the tree it built', () => {
    // Past the depth the parser would go on searching ever more open elements; the bound on depth
    // stops it at the first element too deep, before the steps would.
    const value = '<b>' + '<div>'.repeat(MARKUP_MAX_DEPTH + 1) + 'a '.repeat(200_000);
    const unlimited = { parseSteps: Number.POSITIVE_INFINITY };
    const runs = (bounds: object, within: boolean): number => {
      const ms: number[] = [];
      for (let i = 0; i < 3; i++) {
        const [got, t] = timed(() => withinReadingBounds(value, bounds));
        expect(got).toBe(within);
        ms.push(t);
      }
      return ms.sort((a, b) => a - b)[1]!;
    };
    const atDepth = runs(unlimited, false);
    // With no depth bound the same value is read to its end.
    const fullParse = runs({ ...unlimited, depth: Number.POSITIVE_INFINITY }, true);
    // Refused in a fraction of the full parse, which searches past the depth on every run of text.
    expect(atDepth * 4).toBeLessThan(fullParse);
  }, 60_000);
});
