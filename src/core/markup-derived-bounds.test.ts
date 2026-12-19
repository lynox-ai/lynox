import { describe, it, expect } from 'vitest';
import { canonicalWithinBounds, checkMarkup } from './bulk-html.js';
import { translatedBodyPasses, translatedBodyRefusal } from './bulk-translation-checks.js';
import { canonicalHtml, withinReadingBounds } from './html-tree.js';

// The parser copies an open formatting element into every new block, and serialising writes each
// copy out as its own tag. A value within the reading bounds can so have a serialised form far
// past them, and a tree whose copies carry a long attribute far more attribute text than bytes.
// What parses such a text again, or reads its attributes per element, asks the bounds first.

const HOST = 'shop.example.com';
const check = (after: string, before: string | null = null) =>
  checkMarkup({ before, after, storeHost: HOST, startDomains: [], runsShortcodes: false });

/** One formatting element left open before many blocks: few tags as written, one copy per block once serialised. */
const OPEN_BEFORE_BLOCKS = `<p><b>a${'<p>a'.repeat(2000)}</b></p>`;
/** One formatting element with a long attribute before many blocks: each copy holds the attribute. */
const COPIED_ATTRIBUTE = `<p><b title="${'t'.repeat(200_000)}">a${'<p>a'.repeat(2400)}</b></p>`;

const timed = <T>(f: () => T): [T, number] => {
  const start = performance.now();
  const out = f();
  return [out, performance.now() - start];
};

describe('a serialised form past the reading bounds', () => {
  it('is what a value within them can serialise to (the amplification the checks below meet)', () => {
    expect(withinReadingBounds(OPEN_BEFORE_BLOCKS)).toBe(true);
    expect(withinReadingBounds(canonicalHtml(OPEN_BEFORE_BLOCKS))).toBe(false);
  });

  it('is not handed out to be parsed again, and a form within them is', () => {
    expect(canonicalWithinBounds(OPEN_BEFORE_BLOCKS)).toBeNull();
    // CONTROL: a value whose form stays within the bounds gets that form.
    const plain = '<p><b>x</b> y</p>';
    expect(canonicalWithinBounds(plain)).toBe(canonicalHtml(plain));
  });

  it('makes the markup check refuse the value, within a time bound', () => {
    const [result, ms] = timed(() => check(OPEN_BEFORE_BLOCKS));
    expect(result.ok).toBe(false);
    expect(result.ok ? null : [result.reason, result.detail]).toEqual(['not_canonical', 'The value or its before-image is larger or nested deeper than this check reads once serialised.']);
    expect(ms).toBeLessThan(3000);
  });

  it('makes the markup check refuse a value whose before-image serialises past them, within a time bound', () => {
    const [result, ms] = timed(() => check('<p>y</p>', OPEN_BEFORE_BLOCKS));
    expect(result.ok ? null : [result.reason, result.detail]).toEqual(['not_canonical', 'The value or its before-image is larger or nested deeper than this check reads once serialised.']);
    expect(ms).toBeLessThan(3000);
    // CONTROL: the same value against a before-image within them passes.
    expect(check('<p>y</p>', '<p>z</p>').ok).toBe(true);
  });
});

describe('a translated body checked before the markup check', () => {
  it('does not pass where the source or the translation holds more attribute text than the bounds, within a time bound', () => {
    expect(withinReadingBounds(COPIED_ATTRIBUTE)).toBe(false);
    const [fromSource, msSource] = timed(() => translatedBodyPasses(COPIED_ATTRIBUTE, '<p>Hallo Welt</p>'));
    const [fromTarget, msTarget] = timed(() => translatedBodyPasses('<p>Hello world</p>', COPIED_ATTRIBUTE));
    expect([fromSource, fromTarget]).toEqual([false, false]);
    expect(msSource + msTarget).toBeLessThan(3000);
  });

  it('CONTROL: passes a translation within the bounds that the body check passes', () => {
    expect(translatedBodyRefusal('<p>Hello world</p>', '<p>Hallo Welt</p>')).toBeNull();
    expect(translatedBodyPasses('<p>Hello world</p>', '<p>Hallo Welt</p>')).toBe(true);
  });
});
