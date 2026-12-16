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

/** 100 attributes, the last one apart, so no two nested elements compare equal to the end. */
const attrs = (last: number): string => Array.from({ length: 99 }, (_, i) => `a${i}=1`).join(' ') + ` z${last}=1`;
/** `nest` formatting elements open above one another, then `flat` more each compared with all of them. */
const comparedForm = (nest: number, flat: number): string =>
  Array.from({ length: nest }, (_, i) => `<b ${attrs(i)}>`).join('') + 'x' + `<b ${attrs(0)}></b>`.repeat(flat) + '</b>'.repeat(nest);
/** One formatting element under `depth` blocks, and `runs` runs of text each searching for it. */
const searchedForm = (depth: number, runs: number): string =>
  '<b>' + '<div>'.repeat(depth) + 'a '.repeat(runs) + '</div>'.repeat(depth) + '</b>';
/** Formatting elements never closed, each with a long attribute, each compared with all before it. */
const unclosedForm = (n: number): string =>
  Array.from({ length: n }, (_, i) => '<b a="' + 'x'.repeat(190) + String(i).padStart(4, '0') + '">').join('');

describe('the parser the steps are counted on', () => {
  it('is the version whose walks html-tree.ts lists', () => {
    // The list of walks above parseCounted is read off this version. Another one may walk where
    // nothing counts: list its walks again, then change this version.
    const own = JSON.parse(readFileSync(new URL('../../node_modules/parse5/package.json', import.meta.url), 'utf8')) as { version: string };
    expect(own.version).toBe('8.0.1');
  });
});

describe('the steps the parser may spend', () => {
  it('are a fixed bound', () => {
    expect(MARKUP_MAX_PARSE_STEPS).toBe(20_000_000);
  });

  it('end the comparison of formatting elements, as measured at 730 KB (1.3 s per parse before)', () => {
    const value = comparedForm(250, 975);
    expect(Buffer.byteLength(value)).toBe(730_491);
    const [tree, ms] = timed(() => readWithinBounds(value));
    expect(tree).toBeNull();
    expect(ms).toBeLessThan(3000);
    // Without the step bound the same value is within every other bound.
    expect(withinReadingBounds(value, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
  }, 60_000);

  it('end the comparison of formatting elements just under the byte bound', () => {
    const value = comparedForm(350, 1350);
    expect(Buffer.byteLength(value)).toBeLessThan(MARKUP_MAX_BYTES);
    const [tree, ms] = timed(() => readWithinBounds(value));
    expect(tree).toBeNull();
    expect(ms).toBeLessThan(3000);
    expect(withinReadingBounds(value, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
  }, 60_000);

  it('end the comparison of unclosed formatting elements before their depth is read', () => {
    const value = unclosedForm(4_999);
    expect(Buffer.byteLength(value)).toBeLessThan(MARKUP_MAX_BYTES);
    // The depth would refuse it after the parse; the steps refuse it during.
    expect(withinReadingBounds(value, { depth: Number.POSITIVE_INFINITY })).toBe(false);
    expect(withinReadingBounds(value, { depth: Number.POSITIVE_INFINITY, parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
  }, 60_000);

  it('end the search of the open elements for a formatting element under deep blocks', () => {
    const value = searchedForm(500, 250_000);
    const [tree, ms] = timed(() => readWithinBounds(value));
    expect(tree).toBeNull();
    expect(ms).toBeLessThan(3000);
    expect(withinReadingBounds(value, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
  }, 60_000);

  it('count each kind on its own, at a bound set small', () => {
    expect(withinReadingBounds(comparedForm(5, 5), { parseSteps: 1_000 })).toBe(false);
    expect(withinReadingBounds(searchedForm(20, 100), { parseSteps: 1_000 })).toBe(false);
    // Without a formatting element, text spends no step: only the tags do.
    expect(withinReadingBounds('<div>'.repeat(20), { parseSteps: 300 })).toBe(true);
    expect(withinReadingBounds('<div>'.repeat(20) + 'a '.repeat(10_000), { parseSteps: 300 })).toBe(true);
  });

  it('count the search of a parent\'s children for the node the parser inserts before', () => {
    // Text the parser moves out of a table goes before the table, among many siblings.
    const fostered = '<!>'.repeat(2_000) + '<table>' + 'a '.repeat(1_000) + 'a';
    expect(withinReadingBounds(fostered, { parseSteps: 200_000 })).toBe(false);
    expect(withinReadingBounds(fostered, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
    // An element moved out of a table, the same.
    const element = '<!>'.repeat(2_000) + '<table>' + '<i></i>'.repeat(1_000);
    expect(withinReadingBounds(element, { parseSteps: 200_000 })).toBe(false);
    expect(withinReadingBounds(element, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
  });

  it('count each child the parser moves out of a block it closes early', () => {
    // A misnested end tag moves every child of the block into a new element, one at a time.
    const value = '<b><div>' + '<i></i>'.repeat(1_500) + '</b>';
    expect(withinReadingBounds(value, { parseSteps: 200_000 })).toBe(false);
    expect(withinReadingBounds(value, { parseSteps: Number.POSITIVE_INFINITY })).toBe(true);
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

  // Each walk of the formatting list, at a bound set between what the value spends with that walk
  // charged and without it (measured: each bound sits about halfway). A marker opens with each
  // `object`, so the list grows by one per tag and a walk of it costs the tags before it.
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
  const n = 400;
  const markers = '<object>'.repeat(n);
  const added = (tail: string): number => steps(markers + tail) - steps(markers);

  it('count the list at each marker it opens', () => {
    // n² / 2 for the walks of the open elements per tag, as much again for the markers.
    expect(steps(markers)).toBeGreaterThan(0.75 * n * n);
  });

  it('count the list where it clears to its last marker', () => {
    expect(added('</object>'.repeat(n))).toBeGreaterThan(0.75 * n * n);
  });

  it('count the list where an end tag looks for its formatting element', () => {
    // Each `</b>` reads the list back to its last marker, and walks the open elements.
    expect(added('</b>'.repeat(n))).toBeGreaterThan(1.5 * n * n);
  });

  it('count the list where a formatting element is closed and removed from it', () => {
    // Per `<b></b>`: two tags, pushed, looked up and removed, each the length of the list.
    expect(added('<b></b>'.repeat(n))).toBeGreaterThan(4.5 * n * n);
  });

  it('count the list where the adoption agency looks up each element it passes', () => {
    // Each misnested `</b>` passes the `i` between it and the block, and looks it up in the list.
    expect(added('<b><i><div>x</b></div></i>'.repeat(200))).toBeGreaterThan(1_250_000);
  });

  it('count a search of the open elements that does not find the element, through all of them', () => {
    // Each `</p>` closes the `b`s in it, which stay on the formatting list (up to three alike). The
    // next `<b>` and the text after it each reopen them, after searching all the open elements for
    // each one and not finding it: about six such searches per repetition.
    const blocks = '<div>'.repeat(n);
    const reopened = steps(blocks + '<p><b></p><p>x</p>'.repeat(n)) - steps(blocks);
    // Measured: 1,768,767 with the full search charged, 809,976 with one step for it.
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

  it('end the comparison of foreign names at the name length with every end tag, as measured at 516 ms', () => {
    // Names within the bound: each end tag in foreign content is charged its walk at the name length.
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
