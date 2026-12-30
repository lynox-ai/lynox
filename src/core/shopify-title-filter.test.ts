/**
 * A bulk run over a few products the owner names by title: the filter's rule, its search and
 * grant, the check after the read, the titles no product holds, and its sentences.
 */
import { describe, it, expect } from 'vitest';
import {
  SHOPIFY_LIST_FILTER_MAX_VALUES, SHOPIFY_LIST_TITLE_MAX, SHOPIFY_TITLE_REFUSAL, isShopifyFilterValues, isShopifyListFilters, isShopifyTitleValues,
  shopifyFilterListRefusal, shopifyFilterRefusal, shopifyListBody,
} from './shopify-graphql.js';
import { parseListSource, SHOPIFY_FILTERED_LIST_FORM, type BulkListSource } from './bulk-list.js';
import { shopifyInFilter, shopifyNoMatchSentence, shopifyNoneLeftSentence, shopifyTitlesNotFound, shopifyTitlesNotFoundSentence } from './bulk-shopify.js';
import { BULK_NOTICES } from './bulk-notices.js';
import { containedCallRefusal } from './containment.js';
import { contractGrants, withShopifyRead } from '../tools/permission-guard.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { engineReadContract } from '../../tests/helpers/contract-brands.js';

const HOST = 'acme.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const titles = (n: number): string[] => Array.from({ length: n }, (_, i) => `Bio Tee ${String(i + 1)}`);

describe('a title filter, as the planner gives it', () => {
  const parse = (filters: unknown): BulkListSource =>
    parseListSource(HOST, { form: 'shopify', filters, after: { title: 'x' } }, 'PATCH', () => null);

  it('takes one title as text, or 2 to 5 as a list, and stores it under the filtered form as written', () => {
    expect(parse({ title: 'Bio Tee 1' })).toMatchObject({ form: SHOPIFY_FILTERED_LIST_FORM, filters: { title: 'Bio Tee 1' } });
    expect(parse({ title: titles(2) }).filters).toEqual({ title: titles(2) });
    expect(parse({ title: titles(5) }).filters).toEqual({ title: titles(5) });
  });

  it('refuses six titles with the title rule, though a group list of six would be taken', () => {
    expect(() => parse({ title: titles(6) })).toThrow(SHOPIFY_TITLE_REFUSAL);
    expect(parse({ product_type: titles(6) }).filters).toEqual({ product_type: titles(6) });
  });

  it('refuses a title beside a group or a status, rather than dropping either', () => {
    for (const other of [{ product_type: 'Tee' }, { vendor: 'Acme' }, { status: 'active' }]) {
      expect(() => parse({ title: 'Bio Tee 1', ...other }), JSON.stringify(other)).toThrow(SHOPIFY_TITLE_REFUSAL);
    }
  });

  it('refuses a title the value rule does not take, a list of one, and a repeat, as every filter does', () => {
    expect(() => parse({ title: 'Olivenöl, 500 ml' })).toThrow(shopifyFilterRefusal('title'));
    expect(() => parse({ title: 'Tee" OR title:"x' })).toThrow(shopifyFilterRefusal('title'));
    expect(() => parse({ title: '' })).toThrow(shopifyFilterRefusal('title'));
    expect(() => parse({ title: ['Bio Tee 1', 'Tee, 500 ml'] })).toThrow(shopifyFilterRefusal('title'));
  });

  it('refuses a title list of one, a repeat and more than five with the title rule, never the groups\' 2 to 50', () => {
    for (const list of [['Bio Tee 1'], ['Bio Tee 1', 'bio tee 1'], titles(6), titles(51)]) {
      expect(() => parse({ title: list }), String(list.length)).toThrow(SHOPIFY_TITLE_REFUSAL);
    }
    expect(SHOPIFY_TITLE_REFUSAL).not.toContain('50');
    expect(shopifyFilterListRefusal('product_type')).toContain('2 to 50');
  });

  it('refuses a title that looks like a credential', () => {
    expect(() => parseListSource(HOST, { form: 'shopify', filters: { title: 'Acme' }, after: { title: 'x' } }, 'PATCH', (t) => (t === 'Acme' ? 'token' : null)))
      .toThrow('source_list.filters.title holds something that looks like a credential.');
  });
});

describe('the cap on titles', () => {
  it('is its own number, five, and not the size of a group list', () => {
    expect(SHOPIFY_LIST_TITLE_MAX).toBe(5);
    expect(SHOPIFY_LIST_FILTER_MAX_VALUES).not.toBe(SHOPIFY_LIST_TITLE_MAX);
    expect(isShopifyTitleValues(titles(5))).toBe(true);
    expect(isShopifyTitleValues(titles(6))).toBe(false);
    // The group rule alone would take six: the title rule is what refuses them.
    expect(isShopifyFilterValues(titles(6))).toBe(true);
  });

  it('holds where a stored source is checked, so no grant or body is built for six titles or a title beside another filter', () => {
    expect(isShopifyListFilters({ title: titles(5) })).toBe(true);
    expect(isShopifyListFilters({ title: titles(6) })).toBe(false);
    expect(isShopifyListFilters({ title: 'Bio Tee 1', status: 'active' })).toBe(false);
    expect(shopifyListBody(0, { title: titles(6) })).toBeNull();
    expect(shopifyListBody(0, { title: 'Bio Tee 1', vendor: 'Acme' })).toBeNull();
  });
});

describe('the search and grant of a title list', () => {
  const q = (body: string | null): unknown => (body === null ? null : (JSON.parse(body) as { variables: { q: string } }).variables.q);

  it('sends each title quoted, a list joined by OR in parentheses', () => {
    expect(q(shopifyListBody(0, { title: 'Bio Tee 1' }))).toBe('id:>0 AND title:"Bio Tee 1"');
    expect(q(shopifyListBody(9, { title: ['Bio Tee 1', 'Bio Tee 2'] }))).toBe('id:>9 AND (title:"Bio Tee 1" OR title:"Bio Tee 2")');
  });

  it('is granted with its own titles only — not the whole store, not another title', () => {
    const base: CapabilityContract = { version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: [], hostPatterns: [HOST], pathPatterns: [], paramConstraints: {} };
    const post = (contract: CapabilityContract, body: unknown): boolean =>
      contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: { 'content-type': 'application/json' }, body }, contract);
    const one = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 0, filters: { title: 'Bio Tee 1' } });
    expect(post(one, shopifyListBody(0, { title: 'Bio Tee 1' }))).toBe(true);
    expect(post(one, shopifyListBody(0, {}))).toBe(false);
    expect(post(one, shopifyListBody(0, { title: 'Bio Tee 2' }))).toBe(false);
    expect(() => withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 0, filters: { title: titles(6) } })).toThrow(/filters the value rule takes/);
  });
});

describe('the check after a title list is read', () => {
  const read = (title: unknown): unknown => ({ product: { id: 'gid://shopify/Product/1', title } });

  it('holds a product whose whole title equals a named one, letter case of A-Z aside', () => {
    expect(shopifyInFilter(read('Bio Tee 1'), { title: 'Bio Tee 1' })).toBe(true);
    expect(shopifyInFilter(read('BIO TEE 1'), { title: 'bio tee 1' })).toBe(true);
    expect(shopifyInFilter(read('Bio Tee 2'), { title: ['Bio Tee 1', 'Bio Tee 2'] })).toBe(true);
  });

  it('does not hold a product whose title only holds the named one, or is spelled otherwise', () => {
    expect(shopifyInFilter(read('Bio Tee 1 extra'), { title: 'Bio Tee 1' })).toBe(false);
    expect(shopifyInFilter(read('Bio Tee'), { title: 'Bio Tee 1' })).toBe(false);
    expect(shopifyInFilter(read('Grüntee'), { title: 'Gruntee' })).toBe(false);
    expect(shopifyInFilter(read(null), { title: 'Bio Tee 1' })).toBe(false);
    expect(shopifyInFilter({ product: { id: 'x', productType: 'Bio Tee 1' } }, { title: 'Bio Tee 1' })).toBe(false);
  });

  it('holds nothing for a stored title list the rule refuses', () => {
    expect(shopifyInFilter(read('Bio Tee 1'), { title: titles(6) })).toBe(false);
  });
});

describe('the titles no listed product holds', () => {
  it('are the named ones no stored title matches as the store\'s search does, in the filter\'s order and spelling', () => {
    expect(shopifyTitlesNotFound({ title: ['Bio Tee 1', 'Gibt es nicht', 'Bio Tee 2'] }, ['bio tee 2', 'Bio Tee 1'], 2)).toEqual(['Gibt es nicht']);
    expect(shopifyTitlesNotFound({ title: 'Bio Tee 1' }, ['Bio Tee 1', 'Bio Tee 1'], 2)).toEqual([]);
    expect(shopifyTitlesNotFound({ title: 'Bio Tee 1' }, ['Bio Tee 1 extra'], 1)).toEqual(['Bio Tee 1']);
  });

  it('do not name a title a product holds under another spelling: the store has it, its own row says it is left out', () => {
    expect(shopifyTitlesNotFound({ title: ['Gruntee', 'Gibt es nicht'] }, ['Grüntee'], 1)).toEqual(['Gibt es nicht']);
    expect(shopifyTitlesNotFound({ title: 'GRÜNTEE' }, ['grüntee'], 1)).toEqual([]);
  });

  it('are not named for a list not named by title, nor where a read kept no title', () => {
    expect(shopifyTitlesNotFound({ product_type: 'Tee' }, [], 0)).toBeNull();
    expect(shopifyTitlesNotFound({}, [], 0)).toBeNull();
    expect(shopifyTitlesNotFound({ title: ['Bio Tee 1', 'Bio Tee 2'] }, ['Bio Tee 1'], 2)).toBeNull();
    expect(shopifyTitlesNotFound({ title: ['Bio Tee 1', 'Bio Tee 2'] }, [], 0)).toEqual(['Bio Tee 1', 'Bio Tee 2']);
  });

  it('are counted for the model in one sentence, empty where none is missing', () => {
    expect(shopifyTitlesNotFoundSentence({ title: ['A', 'B'] }, ['A'], 1, BULK_NOTICES.en)).toBe(` ${BULK_NOTICES.en.titlesNotFound(1, 2)}`);
    expect(shopifyTitlesNotFoundSentence({ title: ['A', 'B'] }, ['A', 'b'], 2, BULK_NOTICES.en)).toBe('');
    expect(shopifyTitlesNotFoundSentence({ vendor: 'A' }, [], 0, BULK_NOTICES.en)).toBe('');
  });
});

describe('the sentences of a title list', () => {
  it('say in English and German that no product has the title, one or several', () => {
    expect(shopifyNoMatchSentence({ title: 'Bio Tee 1' }, BULK_NOTICES.en)).toBe('List read: no product has the title in the filter. Check the title in the store, then ask lynox in a chat to plan the list again.');
    expect(shopifyNoMatchSentence({ title: titles(2) }, BULK_NOTICES.en)).toBe('List read: no product has any of the titles in the filter. Check the titles in the store, then ask lynox in a chat to plan the list again.');
    expect(shopifyNoMatchSentence({ title: 'Bio Tee 1' }, BULK_NOTICES.de)).toBe('Liste gelesen: Kein Produkt hat den Titel aus dem Filter. Prüf den Titel im Shop und bitte lynox im Chat, die Liste neu zu planen.');
    expect(shopifyNoMatchSentence({ title: titles(2) }, BULK_NOTICES.de)).toBe('Liste gelesen: Kein Produkt hat einen der Titel aus dem Filter. Prüf die Titel im Shop und bitte lynox im Chat, die Liste neu zu planen.');
  });

  it('say that products were found but none spelled as a title, where every listed one fell out', () => {
    const status = { total: 1, invalidReasons: { not_in_filter: 1 } };
    expect(shopifyNoneLeftSentence({ title: 'Bio Tee 1' }, status, BULK_NOTICES.en)).toBe('Preview: products found, but none with the title spelled as in the filter. Ask lynox in a chat to plan again with the spelling the store shows.');
    expect(shopifyNoneLeftSentence({ title: titles(2) }, status, BULK_NOTICES.de)).toBe('Vorschau: Produkte gefunden, aber bei keinem ist der Titel so geschrieben wie einer im Filter. Bitte lynox im Chat, mit der Schreibweise aus dem Shop neu zu planen.');
  });

  it('count the titles not found for the model, never naming one', () => {
    expect(BULK_NOTICES.en.titlesNotFound(1, 2)).toBe('1 of the 2 titles in the filter match no product in the store. They are not in this run. The run\'s page names them.');
    expect(BULK_NOTICES.de.titlesNotFound(1, 2)).toBe('1 der 2 Titel aus dem Filter passen zu keinem Produkt im Shop. Sie sind nicht in diesem Lauf. Die Seite des Laufs nennt sie.');
  });
});

describe('a chat that has read the store', () => {
  it('still plans no run, also not one over products named by title', () => {
    const plan = { target_system: 'http', target_host: HOST, source_list: { form: 'shopify', filters: { title: 'Bio Tee 1' }, after: { title: 'x' } } };
    expect(containedCallRefusal('bulk_plan', plan)?.reason).toBe('contained_plan');
  });
});
