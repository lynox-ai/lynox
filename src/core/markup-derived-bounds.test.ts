import { describe, it, expect, vi } from 'vitest';

/** Each text hashed as UTF-16 code units: how bulk-html.ts holds a long shortcode name. */
const hashedNames = vi.hoisted((): string[] => []);
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      const hash = actual.createHash(...args);
      const update = hash.update.bind(hash);
      hash.update = ((data: string, encoding?: BufferEncoding) => {
        if (encoding === 'utf16le' && typeof data === 'string') hashedNames.push(data);
        return encoding === undefined ? update(data) : update(data, encoding);
      }) as typeof hash.update;
      return hash;
    },
  };
});
import { CANONICAL_MAX_BYTES, LINK_HOST_MAX, canonicalBeforeWithinBounds, canonicalWithinBounds, checkMarkup, checkPlainTextShortcodeLinks, checkTranslatedMarkup } from './bulk-html.js';
import { translatedBodyPasses, translatedBodyRefusal } from './bulk-translation-checks.js';
import { MARKUP_MAX_BYTES, MARKUP_MAX_TAGS, canonicalHtml, withinReadingBounds } from './html-tree.js';

// Serialising writes each element the parser closed or copied with its own end tag and escapes its
// text, so a value within the reading bounds can serialise to more tags and more bytes than they
// allow. A value is stored in that form and read later within the bounds, so it is refused where
// it is checked. A before-image is stored as the shop holds it; only its form is parsed again, and
// that within the bounds of its tree and its work. A body whose copied elements carry a long
// attribute is past the bounds before it is serialised.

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
  it('of a value, is not handed out where its tags exceed the bounds the stored value is read within', () => {
    expect(withinReadingBounds(OPEN_BEFORE_BLOCKS)).toBe(true);
    expect(tagsOf(canonicalHtml(OPEN_BEFORE_BLOCKS))).toBeGreaterThan(MARKUP_MAX_TAGS);
    expect(canonicalWithinBounds(OPEN_BEFORE_BLOCKS)).toBeNull();
    // CONTROL: a value whose form stays within them gets that form.
    const plain = '<p><b>x</b> y</p>';
    expect(canonicalWithinBounds(plain)).toBe(canonicalHtml(plain));
  });

  it('of a before-image, is handed out where its tags exceed the bound the value is read within', () => {
    expect(canonicalBeforeWithinBounds(OPEN_BEFORE_BLOCKS)).toBe(canonicalHtml(OPEN_BEFORE_BLOCKS));
  });

  it('of a before-image, is handed out where escaping makes it larger than the bytes the value is read within', () => {
    const value = `<p>${'&'.repeat(900_000)}</p>`;
    expect(withinReadingBounds(value)).toBe(true);
    expect(Buffer.byteLength(canonicalHtml(value))).toBeGreaterThan(MARKUP_MAX_BYTES);
    expect(canonicalBeforeWithinBounds(value)).toBe(canonicalHtml(value));
  });

  it('of a before-image, is not handed out past the bytes a form of one within the bounds can reach, nor past the bounds of its tree', () => {
    // Neither value is within the bounds, which a caller asks first: the stop holds without that.
    const bytes = '&'.repeat(Math.ceil(CANONICAL_MAX_BYTES / 5));
    expect(Buffer.byteLength(canonicalHtml(bytes))).toBeGreaterThan(CANONICAL_MAX_BYTES);
    expect(canonicalBeforeWithinBounds(bytes)).toBeNull();
    // CONTROL: a little fewer of the same, and the form stays under the stop.
    expect(canonicalBeforeWithinBounds('&'.repeat(Math.floor(CANONICAL_MAX_BYTES / 5)))).not.toBeNull();
    const [deep, ms] = timed(() => canonicalBeforeWithinBounds('<div>'.repeat(600)));
    expect(deep).toBeNull();
    expect(ms).toBeLessThan(3000);
  }, 60_000);

  it('refuses in the markup check a value whose form exceeds the bounds, and passes it against a before-image whose form does', () => {
    const [refused, ms] = timed(() => check(OPEN_BEFORE_BLOCKS, OPEN_BEFORE_BLOCKS.replace('<p>a</b>', '<p>b</b>')));
    expect(refused.ok ? null : [refused.reason, refused.detail]).toEqual(['not_canonical', 'The value or its before-image is larger or nested deeper than this check reads once serialised.']);
    expect(ms).toBeLessThan(3000);
    // CONTROL: the before-image may serialise past them; a value within them passes against it.
    expect(check('<p><b>neu</b></p>', OPEN_BEFORE_BLOCKS)).toMatchObject({ ok: true });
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

describe("a text field's before-image, read for the domains it links to", () => {
  const links = (before: string, after: string) =>
    checkPlainTextShortcodeLinks({ before, after, storeHost: HOST, startDomains: [] });
  const DEEP = '<div>'.repeat(600);
  const LINK = '<a href="https://partner.example/a">x</a>';
  const NEW = '[button url="https://partner.example/b"]';

  it('lends no domain from its HTML past the reading bounds, and does within them', () => {
    expect(withinReadingBounds(`${DEEP}${LINK}`)).toBe(false);
    expect(links(`${DEEP}${LINK}`, NEW)).toMatchObject({ ok: false, reason: 'new_link_domain_unread', detail: 'partner.example' });
    // CONTROL: the same link within the bounds lends its domain.
    expect(links(`<div>${LINK}`, NEW)).toEqual({ ok: true });
    // CONTROL: a before-image within the bounds that links nowhere names the domain as new.
    expect(links('<div>', NEW)).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'partner.example' });
  });

  it('names the domain as new, not as unread, where a before-image holds for nothing, within the bounds or past them', () => {
    const select = `<select><option>x</option></select>${LINK}`;
    expect(withinReadingBounds(select)).toBe(true);
    expect(links(select, NEW)).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'partner.example' });
    // Past the bounds too: holding for nothing decides before the bound does.
    expect(withinReadingBounds(`${DEEP}<select>${LINK}`)).toBe(false);
    expect(links(`${DEEP}<select>${LINK}`, NEW)).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'partner.example' });
  });

  it('past the bounds, still lends the domain a shortcode of it names and passes a value it holds', () => {
    const held = '[button url="https://partner.example/a"]';
    expect(links(`${DEEP}${held}`, NEW)).toEqual({ ok: true });
    expect(links(`${DEEP}[button url="partner.example/a"]`, '[button url="partner.example/a"]')).toEqual({ ok: true });
    // A URL on its own line lends its domain too.
    expect(links(`${DEEP}\nhttps://partner.example/a\n`, NEW)).toEqual({ ok: true });
    // CONTROL: the value it does not hold, with no domain lent, is refused.
    expect(links(DEEP, '[button url="partner.example/a"]')).toMatchObject({ ok: false, reason: 'new_link_domain_unread' });
  });

  it('counts a subdomain of a domain it links to, and neither its parent nor a host that only ends alike', () => {
    const before = '[a url="https://shop.partner.example/a"]';
    const to = (host: string) => links(before, `[b url="https://${host}/b"]`);
    expect(to('shop.partner.example')).toEqual({ ok: true });
    expect(to('x.y.shop.partner.example')).toEqual({ ok: true });
    for (const host of ['partner.example', 'evilshop.partner.example', 'shop.partner.example.evil.example']) {
      expect(to(host), host).toMatchObject({ ok: false, reason: 'new_link_domain', detail: host });
    }
    // A mail address at a domain it only links to on the web is a new one.
    expect(links(before, '[b url="mailto:a@shop.partner.example"]')).toMatchObject({ ok: false, reason: 'new_link_domain' });
  });

  it('keeps the places of two long shortcode names apart', () => {
    const tag = (name: string) => `[${name} url="partner.example/a"]`;
    const long = 'n'.repeat(100);
    expect(links(tag(long), tag(long))).toEqual({ ok: true });
    expect(links(tag(long), tag(`${long}m`))).toMatchObject({ ok: false, reason: 'new_link_domain' });
  });

  it('holds a shortcode name over 64 code units as a hash, and one of 64 as written', () => {
    const tag = (name: string) => `[${name} url="partner.example/a"]`;
    const hashed = (name: string): number => {
      hashedNames.length = 0;
      expect(links(tag(name), tag(name))).toEqual({ ok: true });
      return hashedNames.filter((n) => n === name).length;
    };
    expect(hashed('n'.repeat(65))).toBeGreaterThan(0);
    // CONTROL: a name at the bound is not hashed.
    expect(hashed('n'.repeat(64))).toBe(0);
  });

  it('keeps the places of two long names apart that differ in half a character', () => {
    const tag = (last: string) => `[${'n'.repeat(70)}${last} url="partner.example/a"]`;
    expect(links(tag('\ufffd'), tag('\ufffd'))).toEqual({ ok: true });
    expect(links(tag('\ufffd'), tag('\ud800'))).toMatchObject({ ok: false, reason: 'new_link_domain' });
  });

  it('looks up a parent as long as a domain name can be, and none longer', () => {
    const parent = (length: number) => `${'a.'.repeat(120)}${'b'.repeat(length - 240)}`;
    const mail = (host: string) => `<a href="mailto:a@${host}">x</a>`;
    const under = (length: number) => links(mail(parent(length)), `[b url="mailto:a@x.${parent(length)}"]`);
    expect(parent(253)).toHaveLength(253);
    expect(under(253)).toEqual({ ok: true });
    expect(under(254)).toMatchObject({ ok: false, reason: 'new_link_domain' });
  });
});

describe('a link whose host is too long to be read', () => {
  const text = (after: string, before = '') =>
    checkPlainTextShortcodeLinks({ before, after, storeHost: HOST, startDomains: ['partner.example'] });
  /** `partner.example` with soft hyphens, which the parser drops: a host of any written length that names it. */
  const padded = (length: number) => `partner${'\u00ad'.repeat(length - 'partner.example'.length)}.example`;

  it('is refused with a scheme or two slashes, and read up to the bound', () => {
    expect(padded(LINK_HOST_MAX)).toHaveLength(LINK_HOST_MAX);
    for (const start of ['https://', '//', 'http:', 'https://a@', ' //']) {
      expect(text(`[b url="${start}${padded(LINK_HOST_MAX)}/a"]`), start).toEqual({ ok: true });
      expect(text(`[b url="${start}${padded(LINK_HOST_MAX + 1)}/a"]`), start).toMatchObject({ ok: false, reason: 'url_scheme' });
    }
  });

  it('is refused where the shop would put the scheme in front, never taken for a word', () => {
    expect(text(`[b url="${padded(LINK_HOST_MAX)}"]`)).toEqual({ ok: true });
    expect(text(`[b url="${padded(LINK_HOST_MAX + 1)}"]`)).toMatchObject({ ok: false, reason: 'url_scheme' });
  });

  it('is refused in an HTML link and in a translated one', () => {
    // Percent escapes of a soft hyphen: as characters, the check for hidden ones would refuse them first.
    const escaped = (length: number) => {
      const rest = length - '.partner.example'.length;
      return `${'%C2%AD'.repeat(Math.floor(rest / 6))}${'a'.repeat(rest % 6)}.partner.example`;
    };
    const link = (length: number, space = '') => `<p><a href="${space}https://${escaped(length)}/">x</a></p>`;
    const html = (length: number, space = '') => checkMarkup({ before: null, after: link(length, space), storeHost: HOST, startDomains: ['partner.example'], runsShortcodes: false });
    expect(html(LINK_HOST_MAX)).toMatchObject({ ok: true });
    expect(html(LINK_HOST_MAX + 1)).toMatchObject({ ok: false, reason: 'url_scheme' });
    expect(html(LINK_HOST_MAX, ' ')).toMatchObject({ ok: true });
    // A browser drops the space in front, so the bound reads the host behind it.
    expect(html(LINK_HOST_MAX + 1, ' ')).toMatchObject({ ok: false, reason: 'url_scheme' });
    expect(checkTranslatedMarkup(link(LINK_HOST_MAX), link(LINK_HOST_MAX))).toMatchObject({ ok: true });
    expect(checkTranslatedMarkup(link(LINK_HOST_MAX + 1), link(LINK_HOST_MAX + 1))).toMatchObject({ ok: false, reason: 'url_scheme' });
  });

  it('lends no domain from a before-image', () => {
    const before = (length: number) => `[a url="//${padded(length)}/a"]`;
    const own = (length: number) => checkPlainTextShortcodeLinks({ before: before(length), after: '[b url="//partner.example/b"]', storeHost: HOST, startDomains: [] });
    expect(own(LINK_HOST_MAX)).toEqual({ ok: true });
    expect(own(LINK_HOST_MAX + 1)).toMatchObject({ ok: false, reason: 'new_link_domain' });
  });

  it('CONTROL: passes a long text and a long block of ASCII in a pair', () => {
    expect(text(`[box]${'Schöne Grüsse aus Zürich '.repeat(100)}[/box]`)).toEqual({ ok: true });
    expect(text(`[raw]${'JTNDc2NyaXB0'.repeat(200)}[/raw]`)).toEqual({ ok: true });
  });
});
