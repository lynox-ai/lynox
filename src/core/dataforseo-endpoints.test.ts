import { describe, expect, it } from 'vitest';
import {
  DATAFORSEO_ENDPOINTS,
  DATAFORSEO_HOST,
  buildDataForSeoTask,
  isDataForSeoEndpointId,
  maxDataForSeoTaskUsd,
  SERP_OPERATOR_FACTOR,
  pickDataForSeoItem,
  type DataForSeoEndpointId,
} from './dataforseo-endpoints.js';
import { SHOP_CATALOG_QUERY, SHOP_CATALOG_QUERY_FIELDS } from './shop-catalog-query.js';
import { isKeywordSettingsValue, KEYWORD_LANGUAGE_CODES, KEYWORD_LOCATION_CODES } from './dataforseo-endpoints.js';
import * as cardView from '../../packages/web-ui/src/lib/components/keyword-cards.js';

const IDS = Object.keys(DATAFORSEO_ENDPOINTS) as DataForSeoEndpointId[];
const CH_DE = { locationCode: 2756, languageCode: 'de' } as const;
const refusal = (terms: string[], id: DataForSeoEndpointId = 'search_volume') => buildDataForSeoTask(id, { terms, ...CH_DE });

describe('the fixed DataForSEO endpoint list', () => {
  it('holds exactly the five term endpoints and no endpoint that takes a site as its target', () => {
    expect([...IDS].sort()).toEqual(['keyword_ideas', 'keyword_suggestions', 'related_keywords', 'search_volume', 'serp_organic']);
    for (const id of IDS) {
      expect(DATAFORSEO_ENDPOINTS[id].path).not.toMatch(/for_site|ranked_keywords|competitors|domain|backlinks|on_page|content_analysis|business_data|intersection|subdomains|relevant_pages|traffic/);
      expect(DATAFORSEO_ENDPOINTS[id].path).toMatch(/\/live(?:\/advanced)?$/);
    }
  });

  it('is frozen to the leaves: no endpoint can be added and no path, setting, field list or price changed', () => {
    const list = DATAFORSEO_ENDPOINTS as unknown as Record<string, Record<string, unknown>>;
    expect(() => { list['keywords_for_site'] = {}; }).toThrow(TypeError);
    const serp = DATAFORSEO_ENDPOINTS.serp_organic as unknown as Record<string, unknown>;
    expect(() => { serp['path'] = '/v3/backlinks/summary/live'; }).toThrow(TypeError);
    expect(() => { (DATAFORSEO_ENDPOINTS.serp_organic.fixed as Record<string, number>)['depth'] = 700; }).toThrow(TypeError);
    expect(() => { (DATAFORSEO_ENDPOINTS.serp_organic.seed as unknown as Record<string, number>)['maxChars'] = 1e6; }).toThrow(TypeError);
    expect(() => { (DATAFORSEO_ENDPOINTS.search_volume.itemFields as string[]).push('tag'); }).toThrow(TypeError);
    expect(() => { (DATAFORSEO_ENDPOINTS.search_volume.price as unknown as Record<string, number>)['perTaskUsd'] = 0; }).toThrow(TypeError);
  });

  it('names only its own keys as endpoints', () => {
    for (const id of IDS) expect(isDataForSeoEndpointId(id)).toBe(true);
    for (const id of ['__proto__', 'constructor', 'toString', 'keywords_for_site']) {
      expect(isDataForSeoEndpointId(id)).toBe(false);
      expect(buildDataForSeoTask(id, { terms: ['kaffeemühle'], ...CH_DE })).toEqual({ ok: false, reason: 'not an endpoint on the list' });
    }
  });
});

describe('buildDataForSeoTask', () => {
  it('sends only the terms, the location, the language and the fixed settings, to the one host', () => {
    for (const id of IDS) {
      const r = buildDataForSeoTask(id, { terms: ['laufschuhe'], ...CH_DE });
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(new URL(r.url).host).toBe(DATAFORSEO_HOST);
      expect(r.body).toHaveLength(1);
      const keys = Object.keys(r.body[0]).sort();
      const ep = DATAFORSEO_ENDPOINTS[id];
      expect(keys).toEqual([ep.seed.field, 'language_code', 'location_code', ...Object.keys(ep.fixed)].sort());
      for (const k of ['tag', 'filters', 'order_by', 'target', 'url', 'se_domain', 'search_param', 'remove_from_url', 'include_clickstream_data']) {
        expect(keys).not.toContain(k);
      }
    }
  });

  it('puts a list endpoint\'s terms in an array and a single endpoint\'s term as a string', () => {
    const list = buildDataForSeoTask('search_volume', { terms: ['kaffeemühle', 'laufschuhe'], ...CH_DE });
    const single = buildDataForSeoTask('serp_organic', { terms: ['kaffeemühle'], ...CH_DE });
    expect(list.ok && list.body[0]['keywords']).toEqual(['kaffeemühle', 'laufschuhe']);
    expect(single.ok && single.body[0]['keyword']).toBe('kaffeemühle');
  });

  it('refuses a term that names a web address, in each form the check knows', () => {
    const cases = [
      'example.com', 'example.com.', 'example.com,', '(example.com)', '"example.com"', 'example.com!', 'example.com/shop',
      'http://localhost', 'https://example.org', 'info@example', 'www.example', 'kaffee www.example',
      '192.0.2.1', 'localhost', 'localhost:3000', 'example.рф', 'example。com', 'example．com', 'example｡com', 'Gr.XL',
      // each of these is caught by one branch only
      'ftp://x', 'www.x', 'xn--p1ai', 'example .com', '１９２.０.２.１',
      `example.c${String.fromCharCode(0x0301)}om`, `example.c${String.fromCharCode(0x0332)}om`, `example.c${String.fromCharCode(0x0336)}om`, `example${String.fromCharCode(0x2024)}com`, `example${String.fromCharCode(0x00b7)}com`,
    ];
    for (const t of cases) expect(refusal(['kaffeemühle', t]), t).toEqual({ ok: false, reason: 'a term that names a web address' });
  });

  it('refuses a search operator and a term with invisible characters', () => {
    for (const t of ['site:example', 'inurl:kaffee', 'kaffee intitle:bohnen', '-site:example', 'kaffee,site:x', 'kaffee+inurl:x', 'site：x', 'site :x']) {
      expect(refusal([t]), t).toEqual({ ok: false, reason: 'a term with a search operator' });
    }
    expect(refusal([`example${String.fromCharCode(0x200b)}.com`])).toEqual({ ok: false, reason: 'a term with invisible characters' });
  });

  it('refuses a character outside the allowed set, and a second colon', () => {
    for (const t of ['site%3Ax', 'example%2ecom', '[site:x]', 'kaffee|site:x', '[.]', 'kaffee "bohnen"', 'kaffee\tbohnen', `site${String.fromCharCode(0xa789)}x`, 'kaffee*', 'kaffee#1']) {
      expect(refusal([t]), t).toEqual({ ok: false, reason: 'a term with a character outside the allowed set' });
    }
    for (const t of ['definition:a 1site:b', 'a:b:c']) expect(refusal([t]), t).toEqual({ ok: false, reason: 'a term with more than one colon' });
  });

  it('keeps search terms with a decimal, a size or a word abbreviation', () => {
    for (const t of ['regal 60/30', 'bohnen 2.5 kg', 'ca. 5 liter', 'kühlschrank 10000 l', 'Becher: 2 Stück', 'Lampe: 36 W', 'paid: 5', 'Info: inkl. Versand', 'Artikel-ID: 4711', "Men's & Women's", 'Grösse 42, rot']) {
      expect(refusal([t]).ok, t).toBe(true);
    }
  });

  it('refuses instead of trimming: too many terms, two terms for a single endpoint, a long or wordy term', () => {
    expect(buildDataForSeoTask('keyword_ideas', { terms: Array.from({ length: 201 }, (_, i) => `t${i}`), ...CH_DE }))
      .toEqual({ ok: false, reason: 'more than 200 terms' });
    expect(refusal(['a', 'b'], 'serp_organic')).toEqual({ ok: false, reason: 'this endpoint takes one term per task' });
    expect(refusal(['x'.repeat(81)])).toEqual({ ok: false, reason: 'a term longer than 80 characters' });
    expect(refusal(['a b c d e f g h i j k'])).toEqual({ ok: false, reason: 'a term with more than 10 words' });
    expect(refusal([])).toEqual({ ok: false, reason: 'no terms' });
    expect(refusal(['  '])).toEqual({ ok: false, reason: 'an empty term' });
  });

  it('refuses a location or language that is not a plain code', () => {
    for (const locationCode of [0, -1, 1.5, Number.NaN, 10_000_000]) {
      expect(buildDataForSeoTask('search_volume', { terms: ['x'], locationCode, languageCode: 'de' }))
        .toEqual({ ok: false, reason: 'no valid location code' });
    }
    for (const languageCode of ['example.com', 'DE', 'de-ch', 'deu', '']) {
      expect(buildDataForSeoTask('search_volume', { terms: ['x'], locationCode: 2756, languageCode }))
        .toEqual({ ok: false, reason: 'no valid language code' });
    }
  });
});

describe('maxDataForSeoTaskUsd', () => {
  it('prices a task at its task price plus the fixed number of billed items', () => {
    expect(maxDataForSeoTaskUsd('search_volume', ['kaffee'])).toBeCloseTo(0.09, 10);
    expect(maxDataForSeoTaskUsd('serp_organic', ['kaffee'])).toBeCloseTo(0.002, 10);
    for (const id of ['related_keywords', 'keyword_ideas'] as const) {
      expect(maxDataForSeoTaskUsd(id, ['kaffee'])).toBeCloseTo(0.012 + 100 * 0.00012, 10);
      expect(DATAFORSEO_ENDPOINTS[id].fixed['limit']).toBe(100);
    }
  });

  it('asks keyword suggestions for the seed\'s own data and bounds the cost with the seed as one more billed item', () => {
    expect(DATAFORSEO_ENDPOINTS.keyword_suggestions.fixed).toEqual({ limit: 100, include_seed_keyword: true });
    const built = buildDataForSeoTask('keyword_suggestions', { terms: ['kaffee'], ...CH_DE });
    expect(built.ok && built.body[0]['include_seed_keyword']).toBe(true);
    expect(maxDataForSeoTaskUsd('keyword_suggestions', ['kaffee'])).toBeCloseTo(0.012 + 101 * 0.00012, 10);
  });

  it('prices a SERP term with any colon as an operator search, listed operator or not', () => {
    expect(SERP_OPERATOR_FACTOR).toBe(5);
    for (const t of ['site:x', 'Becher: 2 Stück', 'unlisted:x', 'kaffee：bohnen']) {
      expect(maxDataForSeoTaskUsd('serp_organic', [t]), t).toBeCloseTo(0.002 * 5, 10);
    }
    expect(maxDataForSeoTaskUsd('search_volume', ['Becher: 2 Stück'])).toBeCloseTo(0.09, 10);
  });

  it('is a finite positive number for every endpoint, and Infinity for an id not on the list', () => {
    for (const id of IDS) {
      const usd = maxDataForSeoTaskUsd(id, ['kaffee']);
      expect(Number.isFinite(usd) && usd > 0, id).toBe(true);
    }
    for (const id of ['__proto__', 'keywords_for_site']) expect(maxDataForSeoTaskUsd(id, ['kaffee'])).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('pickDataForSeoItem', () => {
  it('keeps nothing for an id not on the list', () => {
    expect(pickDataForSeoItem('__proto__', { keyword: 'kaffee' })).toEqual({});
  });

  it('keeps the listed fields of an item and drops the rest', () => {
    const item = { keyword: 'kaffeemühle', search_volume: 880, tag: 'free text', se_type: 'google' };
    expect(pickDataForSeoItem('search_volume', item)).toEqual({ keyword: 'kaffeemühle', search_volume: 880 });
  });

  it('keeps a related-keywords item\'s term under keyword_data', () => {
    const item = { se_type: 'google', keyword_data: { keyword: 'kaffeemühle', keyword_info: { search_volume: 880 } }, depth: 1, related_keywords: ['espressomaschine'] };
    expect(pickDataForSeoItem('related_keywords', item)).toEqual({
      keyword_data: { keyword: 'kaffeemühle', keyword_info: { search_volume: 880 } }, depth: 1, related_keywords: ['espressomaschine'],
    });
  });
});

describe('SHOP_CATALOG_QUERY', () => {
  it('reads active, published products without gift cards, joined with AND', () => {
    expect(SHOP_CATALOG_QUERY).toBe('status:active published_status:published -gift_card:true');
    for (const f of SHOP_CATALOG_QUERY_FIELDS) expect(SHOP_CATALOG_QUERY).toContain(`${f}:`);
    expect(SHOP_CATALOG_QUERY).not.toMatch(/\bOR\b/);
  });
});

describe('keyword settings an owner may set', () => {
  it('are exactly a listed country and a listed language', () => {
    for (const location_code of KEYWORD_LOCATION_CODES) {
      for (const language_code of KEYWORD_LANGUAGE_CODES) expect(isKeywordSettingsValue({ location_code, language_code })).toBe(true);
    }
    expect(KEYWORD_LOCATION_CODES).toHaveLength(12);
    expect([...KEYWORD_LANGUAGE_CODES].sort()).toEqual(['de', 'en', 'es', 'fr', 'it', 'nl']);
  });

  it('are nothing else: another code, another type, a missing or an extra key', () => {
    for (const v of [
      null, undefined, 'x', [], [2756, 'de'], {},
      { location_code: 2208, language_code: 'de' }, { location_code: 2756, language_code: 'pt' },
      { location_code: '2756', language_code: 'de' }, { location_code: 2756, language_code: 'DE' },
      { location_code: 2756, language_code: 'de ' }, { location_code: 2756 }, { language_code: 'de' },
      { location_code: 2756, language_code: 'de', endpoint: 'serp_organic' },
    ]) expect(isKeywordSettingsValue(v), JSON.stringify(v)).toBe(false);
  });
});

describe('the lists the settings page offers', () => {
  it('are exactly the lists the config route accepts', () => {
    expect([...cardView.KEYWORD_LOCATION_CODES].sort()).toEqual([...KEYWORD_LOCATION_CODES].sort());
    expect([...cardView.KEYWORD_LANGUAGE_CODES].sort()).toEqual([...KEYWORD_LANGUAGE_CODES].sort());
  });
});
