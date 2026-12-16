import { describe, it, expect } from 'vitest';
import {
  readWithinBounds, withinReadingBounds, MARKUP_MAX_ATTRIBUTE_TEXT, MARKUP_MAX_BYTES, MARKUP_MAX_DEPTH, MARKUP_MAX_PARSE_STEPS,
} from './html-tree.js';

// The parser's own work grows faster than the bytes, tags and nodes it reads on two inputs: a new
// formatting element is compared with every one still open before it, attribute by attribute, and
// every run of text while a formatting element is open searches the open elements for it. The
// counted parse charges both and stops past its step bound, before the work is done.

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
    // Neither form spends a step without a formatting element.
    expect(withinReadingBounds('<div>'.repeat(20) + 'a '.repeat(10_000), { parseSteps: 1 })).toBe(true);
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
