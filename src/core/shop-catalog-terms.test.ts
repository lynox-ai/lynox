import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { ExternalClient, ExternalRead } from './bulk-external.js';
import { STAMP_HOST_UNKNOWN, type StoreConnection } from './containment.js';
import { contractGrants } from '../tools/permission-guard.js';
import { shopifyCatalogListBody } from './shopify-graphql.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import {
  buildCatalogForm,
  CATALOG_FORM_MAX,
  CATALOG_READ_ACTION,
  CATALOG_FORM_MAX_WORDS,
  catalogPageReader,
  CATALOG_TERMS_MAX,
  catalogProductOf,
  CatalogTermIndex,
  compareCatalogForms,
  createCatalogMatcher,
  normalizeCatalogText,
  sendableCatalogForm,
  type CatalogMatchResult,
  type CatalogMatcherDeps,
} from './shop-catalog-terms.js';

// Every value here is made up for these tests; none comes from a real shop.
const CONN: StoreConnection = { kind: 'api', connectionId: 'p1', host: 'example-test.myshopify.com' };
const ENDPOINT = 'https://example-test.myshopify.com/admin/api/2026-10/graphql.json';

function node(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'gid://shopify/Product/1',
    title: 'VELOMAX Fahrradlampe Front-Licht 40 Lux / SCHWARZ',
    productType: 'Fahrradlampe',
    vendor: 'VELOMAX',
    status: 'ACTIVE',
    isGiftCard: false,
    onlineStoreUrl: 'https://example-test.example/products/a',
    category: { name: 'Beleuchtung', fullName: 'Fahrrad > Beleuchtung' },
    ...over,
  };
}

function page(nodes: unknown[], more = false): ExternalRead {
  return { kind: 'ok', value: { products: { nodes, pageInfo: { hasNextPage: more } } } };
}

const gid = (n: number): string => `gid://shopify/Product/${n}`;

function deps(pages: ExternalRead[], over: Partial<CatalogMatcherDeps> = {}): CatalogMatcherDeps & { afters: number[] } {
  const afters: number[] = [];
  let i = 0;
  return {
    afters,
    stampOf: () => [CONN],
    readPage: (_c, after) => {
      afters.push(after);
      const p = pages[i] ?? pages[pages.length - 1]!;
      i += 1;
      return Promise.resolve(p);
    },
    wait: () => Promise.resolve(),
    ...over,
  };
}

async function run(d: CatalogMatcherDeps, terms: string[], signal = new AbortController().signal): Promise<CatalogMatchResult> {
  return createCatalogMatcher(d)({ threadId: 't1' }, terms, signal);
}

function accepted(r: CatalogMatchResult): Record<string, string> {
  if (!r.ok) throw new Error(`refused: ${r.refusal}`);
  return Object.fromEntries(r.match.accepted.map((a) => [a.input, a.catalogForm]));
}

describe('CATALOG_READ_ACTION', () => {
  it('is the action the web UI shows as its own kind, never a bulk run', () => {
    const words = readFileSync(new URL('../../packages/web-ui/src/lib/access-trail-words.ts', import.meta.url), 'utf8');
    expect(words).toContain(`export const CATALOG_READ_ACTION = '${CATALOG_READ_ACTION}';`);
    expect(CATALOG_READ_ACTION).not.toBe('bulk:read');
  });
});

describe('compareCatalogForms', () => {
  it('orders by code point where UTF-16 code units would order the other way', () => {
    const astral = String.fromCodePoint(0x1f600);
    const highBmp = String.fromCodePoint(0xff21);
    expect(astral < highBmp).toBe(true);
    expect(compareCatalogForms(astral, highBmp)).toBe(1);
    expect(compareCatalogForms(highBmp, astral)).toBe(-1);
  });

  it('puts a prefix first and calls equal strings equal', () => {
    expect(compareCatalogForms('alpha', 'alpha beta')).toBe(-1);
    expect(compareCatalogForms('alpha beta', 'alpha')).toBe(1);
    expect(compareCatalogForms('alpha', 'alpha')).toBe(0);
    expect(compareCatalogForms('', '')).toBe(0);
    expect(compareCatalogForms('', 'a')).toBe(-1);
  });

  it('agrees with code-unit order inside the Basic Multilingual Plane', () => {
    const words = ['Zeta', 'alpha', 'Alpha', 'alpha-beta', 'älpha', 'alpha beta', '10', '9'];
    expect([...words].sort(compareCatalogForms)).toEqual([...words].sort());
  });

  it('steps over a whole astral character before comparing the next one', () => {
    const astral = String.fromCodePoint(0x1f600);
    expect(compareCatalogForms(`${astral}a`, `${astral}b`)).toBe(-1);
    expect(compareCatalogForms(`x${astral}`, `x${astral}`)).toBe(0);
  });
});

describe('normalizeCatalogText', () => {
  it('folds width, lowers case and turns punctuation, symbols and invisible characters into one space', () => {
    expect(normalizeCatalogText('ＶＥＬＯ/Max', 'term')).toBe('velo max');
    expect(normalizeCatalogText(`Velo${String.fromCodePoint(0x200b)}max`, 'term')).toBe('velo max');
    expect(normalizeCatalogText('  Licht  +  Lampe ', 'term')).toBe('licht lampe');
    expect(normalizeCatalogText('!!!', 'term')).toBe('');
  });

  it('reads a dash as a space on the term side and in two ways on the catalog side', () => {
    expect(normalizeCatalogText('Front-Licht', 'term')).toBe('front licht');
    expect(normalizeCatalogText('Front-Licht', 'dash_space')).toBe('front licht');
    expect(normalizeCatalogText('Front-Licht', 'dash_drop')).toBe('frontlicht');
  });

  it('lowers a sigma the same way whatever stands next to it', () => {
    expect(normalizeCatalogText('ΟΔΟΣ.ΤΕΣΤ', 'term')).toBe(normalizeCatalogText('ΟΔΟΣ', 'term') + ' ' + normalizeCatalogText('ΤΕΣΤ', 'term'));
    expect(normalizeCatalogText('οδος', 'term')).toBe('οδοσ');
  });
});

describe('buildCatalogForm', () => {
  it('builds the sent form from the span, the examples', () => {
    const table: Array<[string, string]> = [
      ['VELOMAX', 'velomax'],
      ['Front-Licht 40 Lux / SCHWARZ', 'front-licht 40 lux schwarz'],
      ['Glas-Flasche', 'glas-flasche'],
      ['Front\u2011Licht', 'front-licht'],
      ['Lampe — Rot', 'lampe rot'],
      ['Lampe - Rot', 'lampe rot'],
      ['Ersatz -Akku', 'ersatz akku'],
      ['-Akku-', 'akku'],
      ['Akku + Ladegerät', 'akku ladegerät'],
      ["Bob's Lampe", 'bob s lampe'],
      ['2,5 mm', '2 5 mm'],
      ['www.example.com/x', 'www example com x'],
      ['http://example.com', 'http example com'],
      ['Black OR White', 'black or white'],
      ['a＜script＞b', 'a script b'],
      ['Monitor 27" Full HD', 'monitor 27 full hd'],
      ['Flaschenbürste', 'flaschenbürste'],
      ['Flaschenbu\u0308rste', 'flaschenbürste'],
      [`Spei${String.fromCodePoint(0x200b)}chen`, 'spei chen'],
      ['Akku\u3164Pro', 'akku pro'],
      ['Akku\uffa0Pro', 'akku pro'],
      ['Akku\u1160\u115fPro', 'akku pro'],
      ['\u3164', ''],
      ['Lampe\u034fRot', 'lampe rot'],
      ['ΟΔΟΣ ΟΔΟΣ', 'οδοσ οδοσ'],
      ['Fahrrad\u00adhelm', 'fahrradhelm'],
      ['Cafe\u00ad\u0301', 'caf\u00e9'],
      ['Cafe\u200d\u0301 Rot', 'caf\u00e9 rot'],
      ['\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u0645\u06cc\u062e\u0648\u0627\u0647\u0645'],
      ['a\u200db', 'ab'],
      ['Ａkku', 'akku'],
      ['!!!', ''],
      ['', ''],
    ];
    for (const [span, form] of table) {
      expect(buildCatalogForm(span), span).toBe(form);
      // A hint between a letter and its mark is gone before the normalization, so every form is composed.
      expect(buildCatalogForm(span), span).toBe(buildCatalogForm(span).normalize('NFC'));
    }
  });

  it('sends the same words it matched, marks and all, in any script', () => {
    const corpus = [
      '\u0915\u093f\u0924\u093e\u092c Lampe', '\u0e2a\u0e35\u0e41\u0e14\u0e07-Rot', '\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd', '\u0643\u064e\u062a\u064e\u0628\u064e 2', '\u0130stanbul Tee', 'Caf\u00e9 Cr\u00e8me', 'Akku\u3164Pro', 'x\u0353\u0301-Licht',
      'Fahrrad\u0915\u093f\u0924\u093e\u092c', '\u0301Lampe', 'A \u0308B', 'Glas-Flasche \u2014 Rot',
    ];
    for (const span of corpus) {
      const form = buildCatalogForm(span);
      expect(form, span).not.toBe('');
      expect(sendableCatalogForm(form), span).toBe(true);
      expect(form.replaceAll('-', ' '), span).toBe(normalizeCatalogText(span, 'dash_space'));
    }
    expect(buildCatalogForm('\u0915\u093f\u0924\u093e\u092c')).toBe('\u0915\u093f\u0924\u093e\u092c');
    expect(buildCatalogForm('\u0130stanbul')).toBe('i\u0307stanbul');
    expect(buildCatalogForm('\u0e2a\u0e35\u0e41\u0e14\u0e07-Rot')).toBe('\u0e2a\u0e35\u0e41\u0e14\u0e07-rot');
    expect(buildCatalogForm('\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd')).toBe('\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd');
    expect(buildCatalogForm('\u0643\u064e\u062a\u064e\u0628\u064e 2')).toBe('\u0643\u064e\u062a\u064e\u0628\u064e 2');
    expect(buildCatalogForm('\u0301Lampe')).toBe('lampe');
    expect(buildCatalogForm('A \u0308B')).toBe('a b');
    expect(buildCatalogForm('x\u0353\u0301')).toBe('x\u0353\u0301');
  });

  it('keeps a hyphen only alone between two letters or digits', () => {
    expect(buildCatalogForm('a--b')).toBe('a b');
    expect(buildCatalogForm('a-b-c')).toBe('a-b-c');
    expect(buildCatalogForm('a-/b')).toBe('a b');
    expect(buildCatalogForm('a/b')).toBe('a b');
  });

  it('builds nothing longer than the provider takes, in characters or in words', () => {
    expect(buildCatalogForm('a'.repeat(CATALOG_FORM_MAX))).toBe('a'.repeat(CATALOG_FORM_MAX));
    expect(buildCatalogForm('a'.repeat(CATALOG_FORM_MAX + 1))).toBe('');
    // The limit counts UTF-16 units: an astral letter counts twice.
    const astral = String.fromCodePoint(0x10400);
    expect(buildCatalogForm(astral.repeat(CATALOG_FORM_MAX / 2))).toBe(astral.toLowerCase().repeat(CATALOG_FORM_MAX / 2));
    expect(buildCatalogForm(`${astral.repeat(CATALOG_FORM_MAX / 2)}a`)).toBe('');
    const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${String(i)}`).join(' ');
    expect(buildCatalogForm(words(CATALOG_FORM_MAX_WORDS))).toBe(words(CATALOG_FORM_MAX_WORDS));
    expect(buildCatalogForm(words(CATALOG_FORM_MAX_WORDS + 1))).toBe('');
    expect(buildCatalogForm(Array.from({ length: CATALOG_FORM_MAX_WORDS + 1 }, () => 'w').join('-'))).toBe('');
  });

  it('builds only forms of the grammar, in lower case, whatever the span holds', () => {
    // A fixed pseudo-random walk over letters, digits, marks, dashes, quotes, operators, markup,
    // spaces of every kind, format and full-width characters.
    const pool = ['A', 'z', 'Ä', 'ß', 'Σ', '7', '١', '\u0308', '\u0301', '-', '\u2011', '–', '—', '\u2212', '+', "'", '"', '„', ':', '/', '.', '<', '>', '[', '#', '*', '_', ' ', '\u00a0', '\u3000', '\t', '\u200b', '\u202e', '\u3164', '\u115f', '\u1160', '\uffa0', '\u034f', '\ufe0f', 'Ａ', '－', '＜', '™', '½'];
    // Park-Miller: the product stays below 2^53, so every step is exact.
    let seed = 7;
    const next = (): number => { seed = (seed * 48271) % 2147483647; return seed; };
    const seen = new Set<string>();
    for (let n = 0; n < 2000; n += 1) {
      const span = Array.from({ length: 1 + (next() % 24) }, () => pool[next() % pool.length]!).join('');
      seen.add(span);
      const form = buildCatalogForm(span);
      if (form === '') continue;
      expect(sendableCatalogForm(form), JSON.stringify(span)).toBe(true);
      expect(form, JSON.stringify(span)).toBe(form.toLowerCase());
      expect(/^[\p{L}\p{N}]\p{M}*(?:[ -]?[\p{L}\p{N}]\p{M}*)*$/u.test(form), JSON.stringify(span)).toBe(true);
      expect(form.replaceAll('-', ' '), JSON.stringify(span)).toBe(normalizeCatalogText(span, 'dash_space'));
      expect(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/u.test(form), JSON.stringify(span)).toBe(false);
    }
    // Short spans repeat by chance (a one-character span has only the pool to pick from); the walk does not cycle.
    expect(seen.size).toBeGreaterThan(1900);
  });
});

describe('sendableCatalogForm', () => {
  it('holds a form to the grammar of a built one', () => {
    for (const form of ['licht', 'front-licht 40 lux', '4', 'café', 'glas-flasche', 'a\u0308', 'i\u0307stanbul']) expect(sendableCatalogForm(form), form).toBe(true);
    for (const form of ['', 'Licht', 'a  b', 'a--b', '-a', 'a-', ' a', 'a ', 'a.b', 'a\u200bb', '\u0308a', 'a \u0308', 'a\u1160b', '\u3164', 'a'.repeat(CATALOG_FORM_MAX + 1)]) {
      expect(sendableCatalogForm(form), form).toBe(false);
    }
    const words = (n: number): string => Array.from({ length: n }, () => 'w').join(' ');
    expect(sendableCatalogForm(words(CATALOG_FORM_MAX_WORDS))).toBe(true);
    // Marks that could draw over the neighbouring rows of the card: an enclosing one, or a stack.
    expect(sendableCatalogForm('a\u0301\u0301\u0301')).toBe(true);
    for (const form of ['a\u0301\u0301\u0301\u0301', 'a\u20dd', 'licht\u20e3', 'x\u0903\u0301\u0301\u0301\u0301', 'x\u0301\u0903\u0301\u0301\u0301']) expect(sendableCatalogForm(form), form).toBe(false);
    // Spacing marks take their own width and are not counted: a Burmese word with four marks on one
    // letter, three of them non-spacing, may go out.
    expect(sendableCatalogForm('\u1019\u103c\u102d\u102f\u1037')).toBe(true);
    expect(sendableCatalogForm(words(CATALOG_FORM_MAX_WORDS + 1))).toBe(false);
    expect(sendableCatalogForm(Array.from({ length: CATALOG_FORM_MAX_WORDS + 1 }, () => 'w').join('-'))).toBe(false);
  });
});

describe('catalogProductOf', () => {
  it('reads an active, public product that is no gift card', () => {
    expect(catalogProductOf(node())).toEqual({
      title: 'VELOMAX Fahrradlampe Front-Licht 40 Lux / SCHWARZ', productType: 'Fahrradlampe', vendor: 'VELOMAX', category: 'Beleuchtung',
    });
    expect(catalogProductOf(node({ category: null, productType: null }))).toMatchObject({ category: null, productType: null });
  });

  it('drops a product that is not active, is a gift card, is not public or misses a field', () => {
    for (const over of [
      { status: 'DRAFT' }, { status: 'ARCHIVED' }, { isGiftCard: true }, { isGiftCard: undefined },
      { onlineStoreUrl: null }, { onlineStoreUrl: '' }, { onlineStoreUrl: undefined },
      { title: undefined }, { title: 7 }, { productType: undefined }, { vendor: 3 }, { category: undefined }, { category: { name: 5 } }, { category: [] },
    ]) {
      expect(catalogProductOf(node(over))).toBeNull();
    }
    expect(catalogProductOf(null)).toBeNull();
    expect(catalogProductOf([node()])).toBeNull();
  });
});

describe('createCatalogMatcher — the rule', () => {
  it('accepts a whole field value (a) and sends the form built from it', async () => {
    const r = await run(deps([page([node()])]), ['fahrradlampe', 'Beleuchtung', 'velomax']);
    expect(accepted(r)).toEqual({ fahrradlampe: 'fahrradlampe', Beleuchtung: 'beleuchtung', velomax: 'velomax' });
  });

  it('accepts a stretch of one title (b), a dash read both ways, and sends one form for every spelling', async () => {
    const r = await run(deps([page([node()])]), ['front licht', 'frontlicht', 'FRONT-LICHT', '40 lux', 'licht 40 lux schwarz']);
    expect(accepted(r)).toEqual({
      'front licht': 'front-licht', frontlicht: 'front-licht', 'FRONT-LICHT': 'front-licht', '40 lux': '40 lux', 'licht 40 lux schwarz': 'licht 40 lux schwarz',
    });
  });

  it('refuses a stretch longer than four words, one out of order and one with a gap', async () => {
    const r = await run(deps([page([node()])]), ['fahrradlampe front licht 40 lux', 'licht front', 'front 40']);
    if (!r.ok) throw new Error('refused');
    expect(r.match.accepted).toEqual([]);
    expect(r.match.notInCatalog).toEqual(['fahrradlampe front licht 40 lux', 'licht front', 'front 40']);
  });

  it('accepts two parts of two fields of one product (c) in either order, sent in the order typed', async () => {
    const plain = node({ title: 'Front-Licht 40 Lux / SCHWARZ' });
    const r = await run(deps([page([plain])]), ['beleuchtung velomax', 'velomax beleuchtung', 'front licht velomax', 'velomax front licht', 'fahrradlampe licht', 'licht fahrradlampe']);
    expect(accepted(r)).toEqual({
      'beleuchtung velomax': 'beleuchtung velomax', 'velomax beleuchtung': 'velomax beleuchtung',
      'front licht velomax': 'front-licht velomax', 'velomax front licht': 'velomax front-licht',
      'fahrradlampe licht': 'fahrradlampe licht', 'licht fahrradlampe': 'licht fahrradlampe',
    });
  });

  it('sends a span whose word starts with a dash without the dash, and nothing the span holds around its words', async () => {
    const r = await run(deps([page([node({ title: 'Ersatz -Akku (Lampe — Rot) www.example.com', vendor: 'RADWERK', productType: null, category: null })])]), ['akku', 'ersatz akku', 'lampe rot', 'example com']);
    expect(accepted(r)).toEqual({ akku: 'akku', 'ersatz akku': 'ersatz akku', 'lampe rot': 'lampe rot', 'example com': 'example com' });
  });

  it('keeps the typed order of a pair even where the other order is the smaller form', async () => {
    // VELOMAX is the vendor and starts the title, so the pair can be built in both orders; the
    // smaller of the two forms starts with b, and the typed order wins anyway.
    const r = await run(deps([page([node()])]), ['velomax beleuchtung', 'beleuchtung velomax']);
    expect(accepted(r)).toEqual({ 'velomax beleuchtung': 'velomax beleuchtung', 'beleuchtung velomax': 'beleuchtung velomax' });
  });

  it('picks the smallest form among pairs in the same order, whichever field the shared word came from', async () => {
    // "Glas-Flasche" in the title read with the dash dropped and "Glasflasche" as the type both pair with
    // the vendor as "velomax glasflasche"; the dashed form is the smaller, in either order of the products.
    const titled = node({ title: 'Glas-Flasche', productType: null, category: null });
    const typed = node({ id: gid(2), title: 'Becher', productType: 'Glasflasche', category: null });
    for (const order of [[titled, typed], [typed, titled]]) {
      expect(accepted(await run(deps([page(order)]), ['velomax glasflasche', 'glasflasche velomax']))).toEqual({
        'velomax glasflasche': 'velomax glas-flasche', 'glasflasche velomax': 'glas-flasche velomax',
      });
    }
  });

  it('never pairs parts of two products, nor two parts of one field', async () => {
    const other = node({ title: 'Speichen Reflektor', vendor: 'RADWERK', productType: 'Reflektor', category: null });
    // Only the title holds words here: "alpha gamma" would be two of its parts, never contiguous.
    const lone = node({ id: 'gid://shopify/Product/3', title: 'Alpha Beta Gamma', vendor: null, productType: null, category: null });
    const r = await run(deps([page([node(), other, lone])]), ['velomax reflektor', 'radwerk fahrradlampe', 'fahrradlampe schwarz lux', 'alpha gamma']);
    if (!r.ok) throw new Error('refused');
    expect(r.match.accepted).toEqual([]);
    expect(accepted(await run(deps([page([lone])]), ['alpha beta']))).toEqual({ 'alpha beta': 'alpha beta' });
  });

  it('sends the smallest built form by code point when several share a normal form', async () => {
    // "Glas-Flasche" and "Glas Flasche" share the normal form "glas flasche"; their built forms differ.
    const hyphen = node({ title: 'Glas-Flasche', vendor: null, productType: null, category: null });
    const space = node({ title: 'Glas Flasche', vendor: null, productType: null, category: null });
    for (const order of [[hyphen, space], [space, hyphen]]) {
      expect(accepted(await run(deps([page(order)]), ['glas flasche']))).toEqual({ 'glas flasche': 'glas flasche' });
    }
  });

  it('sends the smallest form of all the places of one title that give the same normal form', async () => {
    // "Glas-Flasche" read with the dash dropped and "Glasflasche" both give "glasflasche"; the dashed
    // place comes first and its form is the smaller, so it is sent only if the later place does not replace it.
    const one = node({ title: 'Glas-Flasche Glasflasche', vendor: null, productType: null, category: null });
    expect(accepted(await run(deps([page([one])]), ['glasflasche']))).toEqual({ glasflasche: 'glas-flasche' });
  });

  it('reads a word with a soft hyphen as one word, and never accepts a span whose marks could draw over the card', async () => {
    const stacked = 'X\u0301\u0301\u0301\u0301';
    const enclosed = 'Licht\u20dd';
    expect(normalizeCatalogText(stacked, 'term')).toBe('x\u0301\u0301\u0301\u0301');
    const r = await run(deps([page([node({ title: 'Fahrrad\u00adhelm Rot', vendor: stacked, productType: enclosed, category: null })])]), ['fahrradhelm', 'fahrrad helm', stacked, enclosed, 'x\u0301\u0301\u0301']);
    if (!r.ok) throw new Error('refused');
    // The four-mark and the enclosed term match their parts (both sides keep marks), and the forms built
    // from them may not go out. The three-mark term matches no part: its normal form differs from the
    // four-mark vendor's.
    expect(accepted(r)).toEqual({ fahrradhelm: 'fahrradhelm' });
    expect(r.match.notInCatalog).toEqual(['fahrrad helm', stacked, enclosed, 'x\u0301\u0301\u0301']);
  });

  it('turns an invisible character into a gap in the form, and finds no form for an overlong value', async () => {
    const zw = String.fromCodePoint(0x200b);
    const long = `Lampe ${'x'.repeat(CATALOG_FORM_MAX)}`;
    const r = await run(deps([page([node({ title: `Spei${zw}chen Reflektor`, productType: long })])]), ['spei chen reflektor', long, 'speichen']);
    if (!r.ok) throw new Error('refused');
    expect(accepted(r)).toEqual({ 'spei chen reflektor': 'spei chen reflektor' });
    expect(r.match.notInCatalog).toEqual([long, 'speichen']);
  });

  it('splits a title into units at an invisible character, so each word around it is accepted alone', async () => {
    // Fillers, zero-width, format and default-ignorable characters are gaps in the word split, and so
    // are they between title units: each word on either side matches on its own.
    for (const gap of [0x3164, 0x115f, 0x1160, 0xffa0, 0x200b, 0x2060, 0x034f, 0xfe0f, 0x202e].map((c) => String.fromCodePoint(c))) {
      const r = await run(deps([page([node({ title: `Akku${gap}Plus Lampe`, vendor: null, productType: null, category: null })])]), ['akku plus lampe', 'akku', 'plus', 'plus lampe', 'lampe']);
      if (!r.ok) throw new Error('refused');
      expect(accepted(r), JSON.stringify(gap)).toEqual({ 'akku plus lampe': 'akku plus lampe', akku: 'akku', plus: 'plus', 'plus lampe': 'plus lampe', lampe: 'lampe' });
    }
  });

  it('splits a title at a spacing accent, whose marks the word split drops, but keeps a word with its own marks whole', async () => {
    for (const accent of [0x00b4, 0x00a8, 0x02d8, 0x0384, 0x309b, 0xfe70].map((c) => String.fromCodePoint(c))) {
      const r = await run(deps([page([node({ title: `Akku${accent}Lampe`, vendor: null, productType: null, category: null })])]), ['akku', 'lampe', 'akku lampe']);
      expect(accepted(r), JSON.stringify(accent)).toEqual({ akku: 'akku', lampe: 'lampe', 'akku lampe': 'akku lampe' });
    }
    // A combining mark alone after a letter is part of its word, and one character holding a digit
    // between two gaps does not split the title either: the unit's words stay the words of its span.
    const r = await run(deps([page([node({ title: 'Flaschenbu\u0308rste Licht\u2474Lampe', vendor: null, productType: null, category: null })])]), ['flaschenbürste', 'flaschenbu', 'licht', 'licht 1 lampe']);
    if (!r.ok) throw new Error('refused');
    expect(accepted(r)).toEqual({ 'flaschenbürste': 'flaschenbürste', 'licht 1 lampe': 'licht 1 lampe' });
    expect(r.match.notInCatalog).toEqual(['flaschenbu', 'licht']);
  });

  it('keeps a word around a join hint whole, so neither half is accepted alone', async () => {
    for (const hint of ['\u00ad', '\u200c', '\u200d']) {
      const r = await run(deps([page([node({ title: `Fahrrad${hint}helm Rot`, vendor: null, productType: null, category: null })])]), ['fahrradhelm', 'fahrrad', 'helm', 'helm rot']);
      if (!r.ok) throw new Error('refused');
      expect(accepted(r), JSON.stringify(hint)).toEqual({ fahrradhelm: 'fahrradhelm' });
      expect(r.match.notInCatalog).toEqual(['fahrrad', 'helm', 'helm rot']);
    }
  });

  it('keeps the input order, keeps duplicates and puts an empty term among those not found', async () => {
    const r = await run(deps([page([node()])]), ['!!!', 'velomax', 'unbekannt', 'VELOMAX']);
    if (!r.ok) throw new Error('refused');
    expect(r.match.accepted).toEqual([{ input: 'velomax', catalogForm: 'velomax' }, { input: 'VELOMAX', catalogForm: 'velomax' }]);
    expect(r.match.notInCatalog).toEqual(['!!!', 'unbekannt']);
  });

  it('reads nothing from a product the filter drops', async () => {
    const r = await run(deps([page([node({ onlineStoreUrl: null }), node({ status: 'DRAFT', vendor: 'ANDERS' })])]), ['velomax', 'anders']);
    if (!r.ok) throw new Error('refused');
    expect(r.match.accepted).toEqual([]);
    expect(r.match.nothingPublic).toBe(true);
  });

  it('reads no page when no term has a normal form, and says nothing about the catalog', async () => {
    for (const terms of [[], ['!!!'], ['', ' - ', '\u200b']]) {
      const d = deps([page([node()])]);
      expect(await run(d, terms)).toEqual({ ok: true, match: { accepted: [], notInCatalog: terms, truncated: null, nothingPublic: false } });
      expect(d.afters).toEqual([]);
    }
    // One term with a normal form among them is enough to read.
    const d = deps([page([node()])]);
    expect(accepted(await run(d, ['!!!', 'velomax']))).toEqual({ velomax: 'velomax' });
    expect(d.afters).toEqual([0]);
  });

  it('throws on more terms than one call takes', async () => {
    await expect(run(deps([page([])]), Array.from({ length: CATALOG_TERMS_MAX + 1 }, (_, i) => `t${i}`))).rejects.toThrow();
    await expect(run(deps([page([])]), Array.from({ length: CATALOG_TERMS_MAX }, (_, i) => `t${i}`))).resolves.toMatchObject({ ok: true });
  });
});

describe('CatalogTermIndex — the cost of pairs', () => {
  it('walks only pairs that hold a part of a field other than the title, however long the title', () => {
    // 200 one-word title units give a stretch of up to four words from each start: 4 * 197 + 3 + 2 + 1
    // = 794 title parts. Three other fields give three parts. Each title part is walked with each of
    // the three, and the three with each other: 3 * 794 + 3, where every pair of all 797 parts would
    // be 797 * 796 / 2.
    const title = Array.from({ length: 200 }, (_, i) => `w${String(i)}`).join(' ');
    const titleParts = 4 * 197 + 3 + 2 + 1;
    const index = new CatalogTermIndex(new Set(['velomax w0']));
    index.add({ title, vendor: 'VELOMAX', productType: 'Fahrradlampe', category: 'Beleuchtung' });
    expect(index.pairsWalked).toBe(3 * titleParts + 3);
    expect(index.formOf('velomax w0')).toBe('velomax w0');
    // A second product adds its own pairs, no more.
    index.add({ title: 'Lampe', vendor: 'VELOMAX', productType: null, category: null });
    expect(index.pairsWalked).toBe(3 * titleParts + 3 + 1);
    // Of all those pairs, only the one a term names had its span joined.
    expect(index.pairSpansJoined).toBe(1);
  });

  it('joins no pair span a term does not name, even when a long term lets every pair past the length check', () => {
    const title = Array.from({ length: 200 }, (_, i) => `w${String(i)}`).join(' ');
    const product = { title, vendor: 'VELOMAX', productType: 'Fahrradlampe', category: 'Beleuchtung' };
    const index = new CatalogTermIndex(new Set(['x'.repeat(3600)]));
    index.add(product);
    expect(index.pairsWalked).toBe(3 * (4 * 197 + 3 + 2 + 1) + 3);
    expect(index.pairSpansJoined).toBe(0);
    // Each order of a named pair joins its own span, once for this product.
    const both = new CatalogTermIndex(new Set(['x'.repeat(3600), 'velomax w7', 'w7 velomax']));
    both.add(product);
    expect(both.pairSpansJoined).toBe(2);
    expect([both.formOf('velomax w7'), both.formOf('w7 velomax')]).toEqual(['velomax w7', 'w7 velomax']);
  });
});

describe('CatalogTermIndex — the cost of one lookup', () => {
  it('looks up no form longer than the longest a term could be sent as, however long the terms and fields grow under NFKC', () => {
    // A 200-character term of a ligature that NFKC spreads to 18 characters, and fields of 85
    // ligatures that NFKC spreads to 255 characters: no lookup of a part or pair is longer than CATALOG_FORM_MAX.
    const longTerm = normalizeCatalogText('\ufdfa'.repeat(200), 'term');
    expect(longTerm.length).toBeGreaterThan(3000);
    const wide = '\ufb03'.repeat(85);
    const title = Array.from({ length: 120 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join(' ');
    const index = new CatalogTermIndex(new Set([longTerm, 'velomax w0', `${normalizeCatalogText(wide, 'term')} x`]));
    index.add({ title, vendor: wide, productType: wide, category: wide });
    index.add({ title: 'W0', vendor: 'VELOMAX', productType: null, category: null });
    expect(index.pairsWalked).toBeGreaterThan(1000);
    expect(index.longestLookup).toBeGreaterThan(0);
    expect(index.longestLookup).toBeLessThanOrEqual(CATALOG_FORM_MAX);
    // The bound takes nothing that could be sent: the short term is still found.
    expect(index.formOf('velomax w0')).toBe('velomax w0');
    expect(index.formOf(longTerm)).toBeUndefined();
  });

  it('keeps a wanted form exactly as long as the longest that may be sent', () => {
    const word = 'a'.repeat(CATALOG_FORM_MAX);
    const index = new CatalogTermIndex(new Set([word, `${word}b`]));
    index.add({ title: word, vendor: null, productType: null, category: null });
    index.add({ title: `${word}b`, vendor: null, productType: null, category: null });
    expect(index.formOf(word)).toBe(word);
    expect(index.formOf(`${word}b`)).toBeUndefined();
    expect(index.longestLookup).toBe(CATALOG_FORM_MAX);
  });
});

describe('createCatalogMatcher — the chat and the read', () => {
  it('refuses a chat contained for no connection, for two, or with the unknown host, and one whose record cannot be read', async () => {
    const two = [CONN, { ...CONN, connectionId: 'p2' }];
    expect(await run(deps([page([])], { stampOf: () => 'clean' }), ['a'])).toEqual({ ok: false, refusal: 'not_one_connection' });
    expect(await run(deps([page([])], { stampOf: () => two }), ['a'])).toEqual({ ok: false, refusal: 'not_one_connection' });
    expect(await run(deps([page([])], { stampOf: () => STAMP_HOST_UNKNOWN }), ['a'])).toEqual({ ok: false, refusal: 'host_unknown' });
    expect(await run(deps([page([])], { stampOf: () => { throw new Error('unreadable'); } }), ['a'])).toEqual({ ok: false, refusal: 'read_failed' });
  });

  it('reads the chat\'s one connection', async () => {
    const seen: StoreConnection[] = [];
    await run(deps([page([])], { readPage: (c) => { seen.push(c); return Promise.resolve(page([])); } }), ['a']);
    expect(seen).toEqual([CONN]);
  });

  it('names a refused credential or connection apart from a failed read', async () => {
    for (const read of [{ kind: 'unauthorized' }, { kind: 'unauthorized', status: 403 }, { kind: 'reconnect', why: 'ended' }, { kind: 'no_credential' },
      { kind: 'store_refused', reason: 'shopifyNotSetUp' }, { kind: 'store_refused', reason: 'containedTarget' }] as ExternalRead[]) {
      expect(await run(deps([read]), ['a'])).toEqual({ ok: false, refusal: 'connection_refused' });
    }
    for (const read of [{ kind: 'failed' }, { kind: 'graphql_error' }, { kind: 'not_granted' }, { kind: 'blocked' }, { kind: 'form_cost' }] as ExternalRead[]) {
      expect(await run(deps([read]), ['a'])).toEqual({ ok: false, refusal: 'read_failed' });
    }
  });

  it('names an erasure and a self-hosted instance by their causes, which connecting again does not help with', async () => {
    expect(await run(deps([{ kind: 'store_refused', reason: 'connectionErasing' }]), ['a'])).toEqual({ ok: false, refusal: 'connection_erasing' });
    expect(await run(deps([{ kind: 'store_refused', reason: 'shopifySelfHosted' }]), ['a'])).toEqual({ ok: false, refusal: 'store_unavailable' });
  });

  it('marks a refusal on a later page as partly read, and one on the first page not', async () => {
    const refused: ExternalRead = { kind: 'store_refused', reason: 'connectionErasing' };
    expect(await run(deps([page([node({ id: gid(1) })], true), refused]), ['a'])).toEqual({ ok: false, refusal: 'connection_erasing', partly: true });
    expect(await run(deps([page([node({ id: gid(1) })], true), { kind: 'no_credential' }]), ['a'])).toEqual({ ok: false, refusal: 'connection_refused', partly: true });
    expect(await run(deps([refused]), ['a'])).toEqual({ ok: false, refusal: 'connection_erasing' });
  });

  it('refuses an answer that is not a product page as a failed read', async () => {
    for (const value of [null, {}, { products: null }, { products: { nodes: {}, pageInfo: { hasNextPage: false } } }, { products: { nodes: [] } },
      { products: { nodes: [], pageInfo: { hasNextPage: true } } }, { products: { nodes: [], pageInfo: { hasNextPage: 'no' } } },
      { products: { nodes: [node({ id: 'gid://shopify/Collection/9' })], pageInfo: { hasNextPage: true } } },
      { products: { nodes: [node({ id: 7 })], pageInfo: { hasNextPage: true } } }]) {
      expect(await run(deps([{ kind: 'ok', value }]), ['a'])).toEqual({ ok: false, refusal: 'read_failed' });
    }
  });

  it('refuses a next page that would not move past the cursor', async () => {
    const d = deps([page([node({ id: gid(5) })], true), page([node({ id: gid(5) })], true)]);
    // The second page is refused: the first was read.
    expect(await run(d, ['a'])).toEqual({ ok: false, refusal: 'read_failed', partly: true });
    expect(d.afters).toEqual([0, 5]);
  });

  it('follows the cursor across pages and stops at the page cap, saying how many products it read', async () => {
    const d = deps([page([node({ id: gid(11), vendor: 'EINS' })], true), page([node({ id: gid(22), vendor: 'ZWEI' })], true), page([node({ id: gid(33), vendor: 'DREI' })], true)], { maxPages: 2 });
    const r = await run(d, ['eins', 'zwei', 'drei']);
    expect(d.afters).toEqual([0, 11]);
    if (!r.ok) throw new Error('refused');
    expect(r.match.truncated).toEqual({ productsRead: 2 });
    expect(r.match.notInCatalog).toEqual(['drei']);
    expect(r.match.nothingPublic).toBe(false);
  });

  it('reads to the end when the catalog fits, and says so', async () => {
    const r = await run(deps([page([node({ id: gid(3) }), node({ id: gid(9), status: 'DRAFT' })], true), page([node({ id: gid(12), vendor: 'ZWEI' })])]), ['zwei']);
    if (!r.ok) throw new Error('refused');
    expect(r.match.truncated).toBeNull();
    expect(accepted(r)).toEqual({ zwei: 'zwei' });
  });

  it('waits once on a throttle and reads the page again; a second throttle or one past the time is a failed read', async () => {
    const waits: number[] = [];
    const wait = (ms: number): Promise<void> => { waits.push(ms); return Promise.resolve(); };
    const ok = await run(deps([{ kind: 'retry_after', ms: 50 }, page([node()])], { wait }), ['velomax']);
    expect(accepted(ok)).toEqual({ velomax: 'velomax' });
    expect(waits).toEqual([50]);
    expect(await run(deps([{ kind: 'retry_after', ms: 50 }, { kind: 'retry_after', ms: 50 }], { wait }), ['a'])).toEqual({ ok: false, refusal: 'read_failed' });
    expect(await run(deps([{ kind: 'retry_after', ms: 60_000 }], { wait, readMs: 1_000 }), ['a'])).toEqual({ ok: false, refusal: 'read_failed' });
  });

  it('waits on the client\'s own spacing for the host as on a throttle, and fails a spacing that says no time', async () => {
    const waits: number[] = [];
    const wait = (ms: number): Promise<void> => { waits.push(ms); return Promise.resolve(); };
    expect(accepted(await run(deps([{ kind: 'rate_limited', ms: 70 }, page([node()])], { wait }), ['velomax']))).toEqual({ velomax: 'velomax' });
    expect(waits).toEqual([70]);
    expect(await run(deps([{ kind: 'rate_limited' }, page([node()])], { wait }), ['velomax'])).toEqual({ ok: false, refusal: 'read_failed' });
    expect(waits).toEqual([70]);
  });

  it('answers aborted for the caller\'s signal and timeout for its own limit', async () => {
    const gone = new AbortController();
    gone.abort();
    expect(await run(deps([page([])]), ['a'], gone.signal)).toEqual({ ok: false, refusal: 'aborted' });

    const during = new AbortController();
    const hang = (_c: StoreConnection, _a: number, signal: AbortSignal): Promise<ExternalRead> => {
      during.abort();
      return Promise.resolve(signal.aborted ? { kind: 'failed' } : page([]));
    };
    expect(await run(deps([page([])], { readPage: hang }), ['a'], during.signal)).toEqual({ ok: false, refusal: 'aborted' });

    const slow = (_c: StoreConnection, _a: number, signal: AbortSignal): Promise<ExternalRead> =>
      new Promise((resolve) => { signal.addEventListener('abort', () => resolve({ kind: 'failed' }), { once: true }); });
    expect(await run(deps([page([])], { readPage: slow, readMs: 20 }), ['a'])).toEqual({ ok: false, refusal: 'timeout' });
  });
});

describe('catalogPageReader', () => {
  function fakeClient(answer: ExternalRead): { client: ExternalClient; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const client = {
      sent: 0,
      get: () => Promise.resolve({ kind: 'failed' } as ExternalRead),
      write: () => Promise.resolve({ kind: 'failed' } as ExternalRead),
      graphqlWrite: () => Promise.resolve({ kind: 'failed' } as ExternalRead),
      graphqlRead: (...args: unknown[]) => { calls.push(args); return Promise.resolve(answer); },
      track: () => () => null,
    } as ExternalClient;
    return { client, calls };
  }

  it('mints a contract that grants this page\'s body and no other, and reads it with the catalog form', async () => {
    const minted: CapabilityContract[] = [];
    const { client, calls } = fakeClient(page([]));
    const read = catalogPageReader((contract, connection) => { minted.push(contract); expect(connection).toEqual(CONN); return client; });
    const signal = new AbortController().signal;
    expect(await read(CONN, 42, signal)).toEqual(page([]));
    expect(calls).toEqual([[ENDPOINT, { form: 'shopify_catalog_list', afterId: 42 }, signal]]);
    const contract = minted[0]!;
    const post = (body: unknown, method = 'POST'): boolean =>
      contractGrants('http_request', { method, url: ENDPOINT, headers: { 'content-type': 'application/json' }, body }, contract);
    expect(post(shopifyCatalogListBody(42))).toBe(true);
    expect(post(shopifyCatalogListBody(41))).toBe(false);
    expect(post(shopifyCatalogListBody(43))).toBe(false);
    expect(post(shopifyCatalogListBody(42), 'PUT')).toBe(false);
    expect(contract.httpMethods).toEqual(['GET']);
    expect(contract.hostPatterns).toEqual([CONN.host]);
  });

  it('sends nothing to a host that is no store, for a cursor that cannot be granted, or without a client', async () => {
    let built = 0;
    const { client, calls } = fakeClient(page([]));
    const read = catalogPageReader(() => { built += 1; return client; });
    const signal = new AbortController().signal;
    expect(await read({ ...CONN, host: 'example.com' }, 0, signal)).toEqual({ kind: 'not_granted' });
    expect(await read(CONN, -1, signal)).toEqual({ kind: 'not_granted' });
    expect(built).toBe(0);
    expect(calls).toEqual([]);
    expect(await catalogPageReader(() => null)(CONN, 0, signal)).toEqual({ kind: 'failed' });
  });
});
