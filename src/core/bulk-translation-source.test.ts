/**
 * A translation run's text against the German text it translates, as the target's read stored it:
 * the checks of `bulk-translation-checks.ts` where the preview and the judge refuse a value
 * (`verdictTextRefusalOf`). The source comes only from the read, never from the plan or a model.
 */
import { describe, it, expect } from 'vitest';
import { verdictTextRefusalOf, type VerdictTextRun } from './bulk-judge.js';
import { SHOPIFY_TRANSLATION_LIST_FORM } from './bulk-list.js';
import { MARKUP_MAX_BYTES } from './html-tree.js';

const HOST = 'acme.myshopify.com';
const run = (sources?: Readonly<Record<string, string | null>>, listForm: VerdictTextRun['listForm'] = SHOPIFY_TRANSLATION_LIST_FORM): VerdictTextRun =>
  ({ listForm, storeHost: HOST, startDomains: [], runsShortcodes: false, ...(sources === undefined ? {} : { sources }) });
const reason = (after: Record<string, unknown>, sources?: Readonly<Record<string, string | null>>, before: Record<string, unknown> = { tr_title: null }): string | null =>
  verdictTextRefusalOf(after, before, run(sources))?.reason ?? null;

describe('a translation checked against its source', () => {
  it('passes a translation that states nothing its source does not', () => {
    expect(reason({ tr_title: 'Huile d\'olive 500 ml' }, { tr_title: 'Olivenöl 500 ml' })).toBeNull();
  });

  it('refuses a number its source does not state', () => {
    expect(reason({ tr_title: 'Huile d\'olive 750 ml' }, { tr_title: 'Olivenöl 500 ml' })).toBe('translation_new_number');
  });

  it('refuses a link, an address or a phone number its source does not state', () => {
    const source = { tr_meta_description: 'Kaltgepresstes Olivenöl aus Kreta, in kleinen Mengen abgefüllt.' };
    for (const added of ['Écrivez à a@b.ch', 'Appelez le +41 44 123 45 67']) {
      expect(reason({ tr_meta_description: `Huile d'olive pressée à froid de Crète. ${added}` }, source, { tr_meta_description: null })).toBe('translation_new_mark');
    }
    // A bare domain the marker check does not read as a host is refused by the SEO check.
    expect(reason({ tr_meta_description: 'Huile d\'olive pressée à froid de Crète. Voir evil.example' }, source, { tr_meta_description: null })).toBe('translation_seo_mark');
  });

  it('refuses a script scheme the source does not state as the link it is, not as a character', () => {
    expect(reason({ tr_meta_description: 'Huile d\'olive pressée à froid de Crète. javascript:void(0)' }, { tr_meta_description: 'Kaltgepresstes Olivenöl aus Kreta.' }, { tr_meta_description: null })).toBe('translation_new_mark');
  });

  it('refuses a letter of another script that looks like a Latin one', () => {
    expect(reason({ tr_title: `Huil${String.fromCodePoint(0x435)} d'olive` }, { tr_title: 'Olivenöl' })).toBe('translation_foreign_char');
  });

  it('refuses a meta title longer than search results show', () => {
    const long = 'Huile d\'olive extra vierge pressée à froid de Crète, bio et fraîche';
    expect(reason({ tr_meta_title: long }, { tr_meta_title: 'Natives Olivenöl extra, kaltgepresst aus Kreta, bio und frisch abgefüllt' }, { tr_meta_title: null })).toBe('translation_too_long');
  });

  it('refuses a translation far longer than its source', () => {
    expect(reason({ tr_title: 'Huile d\'olive extra vierge pressée à froid, récoltée à la main en Crète' }, { tr_title: 'Olivenöl' })).toBe('translation_length');
  });

  it('refuses every field it has no source for: none stored, none answered, or a key it does not check', () => {
    expect(reason({ tr_title: 'Huile' })).toBe('translation_no_source');
    expect(reason({ tr_title: 'Huile' }, {})).toBe('translation_no_source');
    expect(reason({ tr_title: 'Huile' }, { tr_title: null })).toBe('translation_no_source');
    expect(reason({ tr_title: 'Huile' }, { tr_title: '   ' })).toBe('translation_no_source');
    expect(reason({ tr_body_html: '<p>Huile</p>' }, { tr_body_html: null }, { tr_body_html: null })).toBe('translation_no_source');
  });

  it('refuses a translated description whose markup is not its source\'s, whatever its before-image holds', () => {
    const source = { tr_body_html: '<p>Kaltgepresstes <strong>Olivenöl</strong>.</p>' };
    const linked = '<p>Huile <strong>d\'olive</strong> <a href="https://evil.example/x">ici</a>.</p>';
    expect(reason({ tr_body_html: linked }, source, { tr_body_html: null })).toBe('translation_body_markup');
    expect(reason({ tr_body_html: '<p>Huile <em>d\'olive</em> pressée à froid.</p>' }, source, { tr_body_html: null })).toBe('translation_body_markup');
    // Its text is checked as well, block by block.
    expect(reason({ tr_body_html: '<p>Huile <strong>d\'olive</strong> 750 ml.</p>' }, source, { tr_body_html: null })).toBe('translation_new_number');
    expect(reason({ tr_body_html: '<p>Huile <strong>d\'olive</strong> pressée à froid.</p>' }, source, { tr_body_html: null })).toBeNull();
    // An earlier translation holding the same link vouches for nothing: only the source does.
    expect(reason({ tr_body_html: linked }, source, { tr_body_html: '<p>Ancienne <strong>huile</strong> <a href="https://evil.example/x">ici</a>.</p>' })).toBe('translation_body_markup');
  });

  it('names each class of a translated description\'s markup refusal with a reason of its own', () => {
    const body = (source: string, value: string): string | null => reason({ tr_body_html: value }, { tr_body_html: source }, { tr_body_html: null });
    // A bracket, also where the source holds the same one in the same place.
    expect(body('<p>Olivenöl [gallery]</p>', '<p>Huile [gallery]</p>')).toBe('translation_body_bracket');
    // A placeholder changed, added, or moved: not only one that is missing.
    expect(body('<p>{{ shop.name }} Olivenöl</p>', '<p>{{ shop.email }} Huile</p>')).toBe('translation_body_placeholder');
    expect(body('<p>Olivenöl</p>', '<p>{{ shop.name }} Huile</p>')).toBe('translation_body_placeholder');
    expect(body('<p>{{ a }} Olivenöl {{ b }}</p>', '<p>{{ b }} Huile {{ a }}</p>')).toBe('translation_body_placeholder');
    // A hidden character more often than in the source: the sentence on such characters.
    expect(body('<p>Olivenöl</p>', `<p>Huile${String.fromCodePoint(0x200B)}</p>`)).toBe('translation_foreign_char');
    // What the source holds: an element that leaves a translation nothing to keep to, or a size past the bound.
    expect(body('<p>Olivenöl</p><select><option>a</option></select>', '<p>Huile</p>')).toBe('translation_body_source');
    expect(body(`<p>${'a'.repeat(MARKUP_MAX_BYTES)}</p>`, '<p>Huile</p>')).toBe('translation_body_source');
    // What no translation writes, whatever the source holds.
    expect(body('<p>Olivenöl</p><form><p>x</p></form>', '<p>Huile</p><form><p>x</p></form>')).toBe('translation_body_not_allowed');
    expect(body('<p><a href="https://example.com/x" onclick="x()">Mehr</a></p>', '<p><a href="https://example.com/x" onclick="x()">Plus</a></p>')).toBe('translation_body_not_allowed');
    expect(body('<p><a href="https://example.com/x" title="javascript:x()">Mehr</a></p>', '<p><a href="https://example.com/x" title="javascript:x()">Plus</a></p>')).toBe('translation_body_not_allowed');
    expect(body('<p>Olivenöl</p>', '<p>Huile <a href="javascript:x()">ici</a></p>')).toBe('translation_body_not_allowed');
    // A translation this check cannot read whole.
    expect(body('<p>Olivenöl</p>', '<p>Huile <b')).toBe('translation_body_unreadable');
    // Markup that differs from the source's keeps the sentence that says so.
    expect(body('<p>Olivenöl</p>', '<p>Huile <strong>d\'olive</strong></p>')).toBe('translation_body_markup');
    // An inline element moved into another block is a difference too.
    expect(body('<p><strong>Olivenöl</strong></p><p>Kreta</p>', '<p>Huile</p><p><strong>Crète</strong></p>')).toBe('translation_body_markup');
    // An attribute the source vouches for only on its own element and with its own value: one that
    // differs is a difference from the source, and the same one passes.
    expect(body('<p data-id="1">Olivenöl</p>', '<p data-id="2">Huile</p>')).toBe('translation_body_markup');
    expect(body('<p data-id="1">Olivenöl</p>', '<p data-id="1">Huile</p>')).toBeNull();
    // A tag the parser drops, copied from the source as it stands: not a difference from it.
    expect(body('<p>Olivenöl</span></p>', '<p>Huile</span></p>')).toBe('translation_body_dropped_tag');
    // A null character the parser drops is no tag: it reads as a hidden character.
    expect(body('<p>Olivenöl</p>', '<p>Huile\u0000</p>')).toBe('translation_foreign_char');
    expect(body('<p>Olivenöl</p>', '<p>Huile</p>\u0000')).toBe('translation_foreign_char');
    // A tag the parser drops next to one stays a dropped tag.
    expect(body('<p>Olivenöl</p>', '<p>Huile\u0000</span></p>')).toBe('translation_body_dropped_tag');
    // A dropped character first and a dropped tag apart from it later: the tag names the refusal.
    expect(body('<p>Olivenöl</p><p>Kreta</p>', '<p>Huile\u0000</p><p>Crète</span></p>')).toBe('translation_body_dropped_tag');
    // A less-than sign before a letter in an alternative text reads as the start of a tag.
    expect(body('<p>Olivenöl <img src="https://cdn.shopify.com/x.png" alt="Grösse M"></p>', '<p>Huile <img src="https://cdn.shopify.com/x.png" alt="Taille &lt;M"></p>')).toBe('translation_body_not_allowed');
    // A word in a translated alt written like part of an address, which the source does not hold:
    // an abbreviation as much as a host, so not the sentence on a link the translation adds.
    expect(body('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche, z.B. für Öl"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Bottle, e.g. for oil"></p>')).toBe('translation_body_attribute_word');
    // Two words joined across a line feed, each of them in the source, read as one the source lacks.
    expect(body('<p>Olivenöl <img src="https://cdn.shopify.com/x.png" alt="Kontakt: info@shop.ch"></p>', '<p>Huile <img src="https://cdn.shopify.com/x.png" alt="Contact: info@shop.ch"></p>')).toBeNull();
    expect(body('<p>Olivenöl <img src="https://cdn.shopify.com/x.png" alt="Kontakt: info@shop.ch"></p>', '<p>Huile <img src="https://cdn.shopify.com/x.png" alt="Contact:&#10;info@shop.ch"></p>')).toBe('translation_body_attribute_word');
    // A phone scheme's start is one of the marks: neither a web nor a mail address.
    expect(body('<p><img src="https://cdn.shopify.com/x.png" alt="Bestellung"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Commande tel:0441234567"></p>')).toBe('translation_body_attribute_word');
  });

  it('takes the source of the field itself, never of another one', () => {
    expect(reason({ tr_title: 'Huile 500 ml' }, { tr_title: 'Olivenöl', tr_meta_title: 'Olivenöl 500 ml' })).toBe('translation_new_number');
    // The source of another field stands first: a value clean against it is still refused against its own.
    expect(reason({ tr_title: 'Huile 500 ml' }, { tr_meta_title: 'Olivenöl 500 ml', tr_title: 'Olivenöl' })).toBe('translation_new_number');
  });

  it('refuses a field without a source of its own though another field has one', () => {
    expect(reason({ tr_title: 'Huile' }, { tr_meta_title: 'Olivenöl' })).toBe('translation_no_source');
    expect(reason({ tr_title: 'Huile' }, { tr_meta_title: 'Olivenöl', tr_title: null })).toBe('translation_no_source');
  });

  it('checks only a field whose value changes: one left as the store holds it writes nothing', () => {
    expect(reason({ tr_title: 'Huile 750 ml' }, { tr_title: 'Olivenöl' }, { tr_title: 'Huile 750 ml' })).toBeNull();
    expect(reason({ tr_title: null }, undefined)).toBeNull();
  });

  it('checks no run of another form against a source', () => {
    expect(verdictTextRefusalOf({ title: 'Mug 750' }, { title: 'Mug' }, run({ title: 'Tasse' }, 'shopify'))).toBeNull();
    expect(verdictTextRefusalOf({ title: 'Mug 750' }, { title: 'Mug' }, run(undefined, 'shopify'))).toBeNull();
  });
});

describe('a link or an address the source states, in a translated title or SEO text', () => {
  const source = { tr_meta_description: 'Kaltgepresstes Olivenöl aus Kreta. Fragen an info@example.ch oder https://example.ch/faq' };
  const translated = (tail: string): Record<string, unknown> => ({ tr_meta_description: `Huile d'olive pressée à froid de Crète. ${tail}` });

  it('is refused for what an SEO text holds, not as a mark the source lacks', () => {
    expect(reason(translated('Questions à info@example.ch'), source, { tr_meta_description: null })).toBe('translation_seo_mark');
    expect(reason(translated('Voir https://example.ch/faq'), source, { tr_meta_description: null })).toBe('translation_seo_mark');
  });

  it('keeps the reason of a mark the source lacks for a new address and a new link', () => {
    expect(reason(translated('Questions à info@evil.ch'), source, { tr_meta_description: null })).toBe('translation_new_mark');
    expect(reason(translated('Voir https://evil.example/faq'), source, { tr_meta_description: null })).toBe('translation_new_mark');
  });
});

describe('a dotted word the SEO check reads as a domain, in a translated SEO text', () => {
  it('is refused with the reason whose sentence names a word that only looks like a domain', () => {
    expect(reason({ tr_meta_description: 'Huile pressée à froid, p.ex. pour salades.' }, { tr_meta_description: 'Kaltgepresstes Olivenöl, z.B. für Salate.' }, { tr_meta_description: null })).toBe('translation_seo_mark');
  });
});
