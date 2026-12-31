import { describe, it, expect, vi } from 'vitest';

// The parser gives up on no input this file can name, so a stand-in does: on the first marker at
// once, and on the second only where something follows it or source locations are asked for, as a
// parse of a value with more appended, or with locations, may give up where the counted parse did not.
const GIVES_UP = vi.hoisted(() => ({ now: 'lynox-test-parser-gives-up', later: 'lynox-test-parser-gives-up-later' }));
vi.mock('parse5', async (importOriginal) => {
  const actual = await importOriginal<typeof import('parse5')>();
  const getFragmentParser = actual.Parser.getFragmentParser.bind(actual.Parser);
  class GivingUpParser extends actual.Parser {
    static override getFragmentParser(...args: Parameters<typeof getFragmentParser>): ReturnType<typeof getFragmentParser> {
      const parser = getFragmentParser(...args);
      const locations = args[1]?.sourceCodeLocationInfo === true;
      const write = parser.tokenizer.write.bind(parser.tokenizer);
      parser.tokenizer.write = (chunk: string, isLastChunk: boolean): void => {
        const later = chunk.indexOf(GIVES_UP.later);
        if (later >= 0 && (locations || later + GIVES_UP.later.length < chunk.length)) throw new TypeError('gave up');
        if (later < 0 && chunk.includes(GIVES_UP.now)) throw new TypeError('gave up');
        write(chunk, isLastChunk);
      };
      return parser;
    }
  }
  return { ...actual, Parser: GivingUpParser };
});

import { checkMarkup, checkPlainTextShortcodeLinks, checkTranslatedMarkup, endsClosed, droppedTagsOf, markupAddedByHost, markupChangesOf, sameHtmlField, canonicalWithinBounds } from './bulk-html.js';
import {
  canonicalHtml, htmlEqual, htmlLayoutForm, normalizeHtml, parseHtmlFragment, parseHtmlFragmentWithLocations, readWithinBounds, withinReadingBounds,
} from './html-tree.js';
import { rawHtmlField } from './bulk-apply.js';
import { hiddenAddsOf } from './bulk-hidden-adds.js';
import { isBlankHtml } from './bulk-list.js';
import { judgeContext } from './bulk-judge.js';
import { translatedBodyPasses } from './bulk-translation-checks.js';
import { markersOf } from './bulk-outliers.js';

// A value that is no text, or that the parser gives up on, ends like one past the reading bounds:
// refused or left unread, never an error out of the check that read it.

const LOW = '\uDC00';
const HIGH = '\uD83D';
const HALF: [string, string][] = [
  ['one low half', `<p>a${LOW}b</p>`],
  ['one high half', `<p>a${HIGH}b</p>`],
  ['two low halves in text', `<p>${LOW}${LOW}</p>`],
  ['two low halves in an attribute', `<p title="${LOW}${LOW}">x</p>`],
  ['two low halves in a tag name', `<p${LOW}${LOW}>x</p>`],
  ['two low halves in a comment', `<p>x</p><!--${LOW}${LOW}-->`],
  ['two low halves only the serialised form puts together', `<p>${LOW}</b>${LOW}</p>`],
];
const GIVEN_UP: [string, string] = ['a value the parser gives up on', `<p>${GIVES_UP.now}</p>`];
const UNREADABLE: [string, string][] = [...HALF, GIVEN_UP];
const FINE = '<p>x</p>';
/** Whole characters of two code units each, one of them joined from several. */
const EMOJI = '<p title="\u{1F600}">\u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F600}\u{1F600}</p>';

const HOST = 'shop.example.com';
const check = (after: string, before: string | null = FINE) => checkMarkup({ before, after, storeHost: HOST, startDomains: [], runsShortcodes: false });
const back = (sent: string, got: string) => markupAddedByHost({ sent, back: got, storeHost: HOST, startDomains: [] });

describe('a value that cannot be read as HTML', () => {
  it.each(UNREADABLE)('is not read: %s', (_name, value) => {
    expect(readWithinBounds(value)).toBeNull();
    expect(withinReadingBounds(value)).toBe(false);
  });

  it.each(UNREADABLE)('is refused by the markup checks, as the value and as what it is held against: %s', (_name, value) => {
    expect(check(value)).toMatchObject({ ok: false, reason: 'not_canonical' });
    expect(check(FINE, value)).toMatchObject({ ok: false, reason: 'not_canonical' });
    expect(checkTranslatedMarkup(FINE, value)).toMatchObject({ ok: false, reason: 'not_canonical' });
    expect(checkTranslatedMarkup(value, FINE)).toMatchObject({ ok: false, reason: 'source_unreadable' });
    expect(translatedBodyPasses(FINE, value)).toBe(false);
    expect(translatedBodyPasses(value, FINE)).toBe(false);
  });

  it.each(UNREADABLE)('is unread or not canonical to every other reader, and compares by its bytes: %s', (_name, value) => {
    expect(markupChangesOf('body', FINE, value)).toMatchObject({ unread: true, addsOutsideAllowlist: true });
    expect(hiddenAddsOf(FINE, value, true)).toBeNull();
    expect(isBlankHtml(value)).toBe(false);
    expect(rawHtmlField({ after: { absent: false, value: { body: value } }, expected: { absent: false, value: { body: FINE } } }, ['body'])).toBe('body');
    expect(judgeContext({ note: value }, ['note'], { scanSecret: () => null, maskVault: (t) => t })).toEqual({ secretField: 0 });
    expect(sameHtmlField(value, value)).toBe(true);
    expect(sameHtmlField(value, FINE)).toBe(false);
    expect(sameHtmlField(FINE, value)).toBe(false);
  });

  it.each(UNREADABLE)('counts as added markup when a store answers it to another value, and as nothing added when it is what was sent: %s', (_name, value) => {
    expect(back(FINE, value).ok).toBe(false);
    expect(back(value, value)).toEqual({ ok: true });
  });

  it.each(UNREADABLE)('lends no link domain as the before-image of a text field, and the field stays writable: %s', (_name, value) => {
    const links = (after: string) => checkPlainTextShortcodeLinks({ before: `${value}<a href="https://partner.example/">p</a>`, after, storeHost: HOST, startDomains: [] });
    expect(links('Danke')).toEqual({ ok: true });
    expect(links('[button link="https://partner.example/"]').ok).toBe(false);
  });

  // Read by the counted parse, and given up on only once something follows it or places are asked for.
  it.each([
    `<p>x</p>${GIVES_UP.later}`,
    `<ul><li>${GIVES_UP.later}`,
  ])('compares by its bytes where only a later parse gives up: %s', (value) => {
    expect(withinReadingBounds(value)).toBe(true);
    expect(() => { droppedTagsOf(value); parseHtmlFragment(`${value}<form></form>`); }).toThrow();
    expect(() => sameHtmlField(value, FINE)).not.toThrow();
    expect(sameHtmlField(value, value)).toBe(true);
    expect(sameHtmlField(value, FINE)).toBe(false);
    expect(sameHtmlField(FINE, value)).toBe(false);
    expect(check(value)).toMatchObject({ ok: false, reason: 'not_canonical' });
    expect(back(FINE, value).ok).toBe(false);
  });

  it('is still read for a link beside half a character, by the mark that sorts a verdict first', () => {
    expect([...markersOf(`evil&period;com ${LOW}`).get('link')!]).toEqual([...markersOf('evil&period;com').get('link')!]);
    expect(markersOf(`evil&period;com ${LOW}`).get('link')!.size).toBe(1);
  });

  it.each(HALF)('never reaches the parser as half a character, whichever function parses it: %s', (_name, value) => {
    for (const parse of [parseHtmlFragment, parseHtmlFragmentWithLocations, canonicalHtml, normalizeHtml, htmlLayoutForm, droppedTagsOf, endsClosed, canonicalWithinBounds]) {
      expect(() => parse(value)).not.toThrow();
    }
    expect(canonicalHtml(value)).toBe(canonicalHtml(value.replace(/\p{Surrogate}/gu, '\uFFFD')));
    expect(htmlEqual(value, FINE)).toBe(false);
  });
});

describe('text of characters outside the basic plane', () => {
  it('is read, kept byte for byte and passes the checks', () => {
    expect(withinReadingBounds(EMOJI)).toBe(true);
    expect(canonicalHtml(EMOJI)).toBe(EMOJI);
    expect(check(EMOJI, EMOJI)).toEqual({ ok: true });
    expect(sameHtmlField(EMOJI, EMOJI)).toBe(true);
    expect(markupChangesOf('body', FINE, '<p>\u{1F600}</p>')).not.toHaveProperty('unread', true);
    expect(check('<p>\u{1F600}\u{1F600}</p>')).toEqual({ ok: true });
  });
});
