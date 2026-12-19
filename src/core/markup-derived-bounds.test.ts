import { describe, it, expect } from 'vitest';
import { CANONICAL_MAX_BYTES, canonicalWithinBounds, checkMarkup } from './bulk-html.js';
import { translatedBodyPasses, translatedBodyRefusal } from './bulk-translation-checks.js';
import { MARKUP_MAX_BYTES, MARKUP_MAX_TAGS, canonicalHtml, withinReadingBounds } from './html-tree.js';

// Serialising writes each element the parser closed or copied with its own end tag and escapes its
// text, so a value within the reading bounds can serialise to more tags and more bytes than they
// allow. Parsed again, the form is read within the bounds of its tree and its work, not of those.
// A body whose copied elements carry a long attribute is past the bounds before it is serialised.

const HOST = 'shop.example.com';
const check = (after: string, before: string | null = null) =>
  checkMarkup({ before, after, storeHost: HOST, startDomains: [], runsShortcodes: false });

/** A formatting element left open before many paragraphs: each paragraph gets a copy, each copy and paragraph an end tag. */
const OPEN_BEFORE_BLOCKS = `<p><b>a${'<p>a'.repeat(2000)}</b></p>`;
/** As above, the formatting element with a long attribute: each copy holds the attribute. */
const COPIED_ATTRIBUTE = `<p><b title="${'t'.repeat(200_000)}">a${'<p>a'.repeat(2400)}</b></p>`;

const tagsOf = (value: string): number => (value.match(/<\/?[a-z]/g) ?? []).length;

const timed = <T>(f: () => T): [T, number] => {
  const start = performance.now();
  const out = f();
  return [out, performance.now() - start];
};

describe('a serialised form parsed again', () => {
  it('is handed out where its tags exceed the bound the value is read within', () => {
    expect(withinReadingBounds(OPEN_BEFORE_BLOCKS)).toBe(true);
    const canonical = canonicalHtml(OPEN_BEFORE_BLOCKS);
    expect(tagsOf(canonical)).toBeGreaterThan(MARKUP_MAX_TAGS);
    expect(canonicalWithinBounds(OPEN_BEFORE_BLOCKS)).toBe(canonical);
  });

  it('is handed out where escaping makes it larger than the bytes the value is read within', () => {
    const value = `<p>${'&'.repeat(900_000)}</p>`;
    expect(withinReadingBounds(value)).toBe(true);
    expect(Buffer.byteLength(canonicalHtml(value))).toBeGreaterThan(MARKUP_MAX_BYTES);
    expect(canonicalWithinBounds(value)).toBe(canonicalHtml(value));
  });

  it('is not handed out past the bytes a form of a value within the bounds can reach, nor past the bounds of its tree', () => {
    // Neither value is within the bounds, which a caller asks first: the stop holds without that.
    const bytes = '&'.repeat(Math.ceil(CANONICAL_MAX_BYTES / 5) + 1);
    expect(Buffer.byteLength(canonicalHtml(bytes))).toBeGreaterThan(CANONICAL_MAX_BYTES);
    expect(canonicalWithinBounds(bytes)).toBeNull();
    // CONTROL: one character fewer of the same, and the form stays under the stop.
    expect(canonicalWithinBounds('&'.repeat(Math.floor(CANONICAL_MAX_BYTES / 5)))).not.toBeNull();
    const [deep, ms] = timed(() => canonicalWithinBounds('<div>'.repeat(600)));
    expect(deep).toBeNull();
    expect(ms).toBeLessThan(3000);
  }, 60_000);

  it('passes the markup check for a value and a before-image whose forms exceed those bounds', () => {
    const changed = OPEN_BEFORE_BLOCKS.replace('<p>a</b>', '<p>b</b>');
    expect(changed).not.toBe(OPEN_BEFORE_BLOCKS);
    expect(check(changed, OPEN_BEFORE_BLOCKS)).toMatchObject({ ok: true });
  });
});

describe('a translated body checked before the markup check', () => {
  it('does not pass where the source or the translation holds more attribute text than the bounds, within a time bound', () => {
    expect(Buffer.byteLength(COPIED_ATTRIBUTE)).toBeLessThan(MARKUP_MAX_BYTES);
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
