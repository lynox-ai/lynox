/**
 * A translation run's text against the German text it translates, as the target's read stored it:
 * the checks of `bulk-translation-checks.ts` where the preview and the judge refuse a value
 * (`verdictTextRefusalOf`). The source comes only from the read, never from the plan or a model.
 */
import { describe, it, expect } from 'vitest';
import { verdictTextRefusalOf, type VerdictTextRun } from './bulk-judge.js';
import { SHOPIFY_TRANSLATION_LIST_FORM } from './bulk-list.js';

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
