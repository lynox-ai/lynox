import { describe, it, expect } from 'vitest';
import { bulkRunContract, externalRunWriter, type BulkApplyClientFor } from './bulk-external-writer.js';
import { externalWriter, type ExternalClient } from './bulk-external.js';
import { BulkWriterStopped } from './bulk-apply.js';
import type { BulkRunForApply } from './bulk-ledger.js';
import { contractGrants, type ShopifyApplyPhase } from '../tools/permission-guard.js';
import { shopifyProductReadBody, shopifyProductWriteBody } from './shopify-graphql.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { approvedRunContract } from '../../tests/helpers/contract-brands.js';

// Which client, under which grant, the worker hands a run's apply or undo.

const HOST = 'acme.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const P1 = 'gid://shopify/Product/101';
const AFTER = { title: 'Neu' };
const PHASE: ShopifyApplyPhase = { form: 'shopify_product', reads: [P1], writes: [{ form: 'shopify_product', gid: P1, after: AFTER }] };
const store: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: [],
  hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
};
const ordinary: CapabilityContract = { ...store, hostPatterns: ['shop.example.invalid'], httpMethods: ['GET', 'PUT'], pathPatterns: ['/items/*'] };
const run = (targetSystem: string, contract: CapabilityContract): BulkRunForApply => ({
  id: 'run-1', kind: 'apply', targetSystem, targetCollection: null, atomic: false, phase: 'approved', approvalChecksum: 'c',
  maxTargets: 1, expiresAt: null, applied: 0, failed: 0, haltReason: null, sourceRunId: null,
  contractJson: JSON.stringify(contract), delegatedPlanner: null,
});
const fakeClient = {} as ExternalClient;
function recording(): { calls: unknown[][]; clientFor: BulkApplyClientFor } {
  const calls: unknown[][] = [];
  return { calls, clientFor: (...args) => { calls.push(args); return fakeClient; } };
}

describe('externalRunWriter', () => {
  it('hands a Shopify run a client granted the apply phase its rows hold, and nothing else', () => {
    const { calls, clientFor } = recording();
    const r = run(`http:${HOST}`, store);
    expect(externalRunWriter(r, { shopifyApplyOf: () => PHASE, startDomainsOf: () => [], isStopRequested: () => false }, clientFor)).not.toBeNull();
    expect(calls).toEqual([[r, undefined, undefined, PHASE]]);
  });

  it('hands any other external run its stored contract, and writes with its one verb', () => {
    const { calls, clientFor } = recording();
    const r = run('http:shop.example.invalid', ordinary);
    expect(externalRunWriter(r, { shopifyApplyOf: () => null, startDomainsOf: () => [], isStopRequested: () => false }, clientFor)).not.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([r]);
  });

  it('has no writer without a client, or for a store host it cannot reach', () => {
    expect(externalRunWriter(run(`http:${HOST}`, store), { shopifyApplyOf: () => PHASE, startDomainsOf: () => [], isStopRequested: () => false }, () => null)).toBeNull();
    const { calls, clientFor } = recording();
    expect(externalRunWriter(run('http:not-a-store.example.invalid', store), { shopifyApplyOf: () => PHASE, startDomainsOf: () => [], isStopRequested: () => false }, clientFor)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("reads its own run's stop in a rate limit's pause, on each kind of writer it builds", async () => {
    // A client every request of which meets a spent limit that refills in five seconds.
    const limited = new Proxy({}, {
      get: (_t, name) => (name === 'track' ? () => null : name === 'then' ? undefined : async () => ({ kind: 'rate_limited', ms: 5_000 })),
    }) as ExternalClient;
    const cases = [
      { r: run(`http:${HOST}`, store), apply: PHASE, key: P1 },
      { r: run(`http:${HOST}`, store), apply: { ...PHASE, form: 'shopify_product' as const }, key: P1 },
      { r: run('http:shop.example.invalid', ordinary), apply: null, key: 'https://shop.example.invalid/items/1' },
    ];
    for (const { r, apply, key } of cases) {
      const asked: string[] = [];
      const w = externalRunWriter(r, {
        shopifyApplyOf: () => apply, startDomainsOf: () => [], isStopRequested: (id) => { asked.push(id); return true; },
      }, () => limited)!;
      await expect(w.read(key, ['title'])).rejects.toBeInstanceOf(BulkWriterStopped);
      expect(asked).toEqual(['run-1']);
    }
  });
});

describe('the read-back check of a written description (PRD shopify-preset §21.2 item 6, N5)', () => {
  const SCRIPT = '<script>steal()</script>';
  const kept = { title: 'T', descriptionHtml: `<p>Neu</p>${SCRIPT}`, seo: { title: null, description: null } };
  // A host that keeps whatever is written with a script appended, and reads it back so.
  const host = {
    track: () => () => null,
    graphqlWrite: async () => ({ kind: 'ok', value: {} }),
    graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept } } }),
    write: async () => ({ kind: 'ok', value: {} }),
    get: async () => ({ kind: 'ok', value: { id: 1, description: `<p>Neu</p>${SCRIPT}` } }),
  } as unknown as ExternalClient;

  it('marks a product whose read-back holds markup the write never sent', async () => {
    // `shopifyApplyOf` names the form beside the phase.
    const w = externalRunWriter(run(`http:${HOST}`, store), { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false }, () => host)!;
    expect(await w.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } })).toMatchObject({ result: 'written', hostAddedMarkup: true });
    // The same read-back of a field that was not sent is not the run's doing.
    expect(await w.write(P1, { absent: false, value: { title: 'T' } })).not.toHaveProperty('hostAddedMarkup');
  });

  it('takes the link domains of the run it writes for, not of another', async () => {
    const linked = { ...host, graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept, descriptionHtml: '<p>Neu <a href="https://partner.example/">x</a></p>' } } }) } as unknown as ExternalClient;
    const domains = (id: string): string[] => (id === 'run-1' ? ['partner.example'] : []);
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: domains, isStopRequested: () => false };
    const own = externalRunWriter(run(`http:${HOST}`, store), product, () => linked)!;
    expect(await own.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } })).not.toHaveProperty('hostAddedMarkup');
    const other = externalRunWriter({ ...run(`http:${HOST}`, store), id: 'run-2' }, product, () => linked)!;
    expect(await other.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } })).toMatchObject({ hostAddedMarkup: true });
  });

  it('counts a read-back stored otherwise than sent, within what the run may write, and leaves one kept byte for byte unmarked', async () => {
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false };
    const backing = (descriptionHtml: string): ExternalClient =>
      ({ ...host, graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept, descriptionHtml } } }) }) as unknown as ExternalClient;
    // A re-serialisation the comparison explains is no rewrite: `<br/>` as `<br>`,
    // and the line breaks a store lays a list out with.
    for (const [sent, back] of [
      ['<p>Neu<br/></p>', '<p>Neu<br></p>'],
      ['<ul><li><strong>x</strong></li><li>y</li></ul>', '<ul>\n<li>\n<strong>x</strong></li>\n<li>y</li>\n</ul>'],
    ] as const) {
      const out = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing(back))!.write(P1, { absent: false, value: { descriptionHtml: sent } });
      expect(out).toMatchObject({ result: 'written' });
      expect(out).not.toHaveProperty('hostRewrote');
      expect(out).not.toHaveProperty('hostAddedMarkup');
    }
    // The same bytes otherwise: one space fewer where `white-space: pre` shows it.
    const shown = '<div style="white-space:pre">Neu  alt</div>';
    const out = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing('<div style="white-space:pre">Neu alt</div>'))!
      .write(P1, { absent: false, value: { descriptionHtml: shown } });
    expect(out).toMatchObject({ result: 'written', hostRewrote: true });
    expect(out).not.toHaveProperty('hostAddedMarkup');
    const wrapped = externalRunWriter(run(`http:${HOST}`, store), product, () => backing('<p>Neu</p>'))!;
    expect(await wrapped.write(P1, { absent: false, value: { descriptionHtml: 'Neu' } })).toMatchObject({ hostRewrote: true });
    const same = externalRunWriter(run(`http:${HOST}`, store), product, () => backing('<p>Neu</p>'))!;
    const kept1 = await same.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } });
    expect(kept1).toMatchObject({ result: 'written' });
    expect(kept1).not.toHaveProperty('hostRewrote');
    // Markup the write never sent is the halt, never also the count.
    const marked = await externalRunWriter(run(`http:${HOST}`, store), product, () => host)!.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } });
    expect(marked).toMatchObject({ hostAddedMarkup: true });
    expect(marked).not.toHaveProperty('hostRewrote');
  });

  it('records a write the store took as written whatever the read-back holds, one that cannot be read included', async () => {
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false };
    const backing = (descriptionHtml: string): ExternalClient =>
      ({ ...host, graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept, descriptionHtml } } }) }) as unknown as ExternalClient;
    // Half a character, and an element depth past the reading bounds.
    for (const unreadable of ['<p>\uDC00\uDC00</p>', `${'<div>'.repeat(600)}x`]) {
      // Another value came back: it may hold anything, so a person looks.
      const other = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing(unreadable))!.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } });
      expect(other).toMatchObject({ result: 'written', hostAddedMarkup: true, actual: { value: { descriptionHtml: unreadable }, estimated: false } });
      // The store's own earlier value put back by an undo, and held as sent.
      const same = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing(unreadable))!.write(P1, { absent: false, value: { descriptionHtml: unreadable } });
      expect(same).toMatchObject({ result: 'written', actual: { value: { descriptionHtml: unreadable }, estimated: false } });
      expect(same).not.toHaveProperty('hostAddedMarkup');
      expect(same).not.toHaveProperty('hostRewrote');
    }
    // A reading that throws is no failed write either.
    const throwing = externalWriter({ track: () => () => null } as unknown as ExternalClient, {
      io: { read: async () => ({ kind: 'ok', value: { description: 'b' } }), write: async () => ({ kind: 'ok', value: {} }) },
      readBack: () => { throw new Error('unread'); },
    });
    expect(await throwing.write(P1, { absent: false, value: { description: 'a' } })).toMatchObject({ result: 'written', hostAddedMarkup: true });
  });

  it('marks a read-back with a stretch the parser drops that the write never sent', async () => {
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false };
    const backing = (descriptionHtml: string): ExternalClient =>
      ({ ...host, graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept, descriptionHtml } } }) }) as unknown as ExternalClient;
    for (const back of ['<body onload=alert(1)><p>Neu</p>', '<p>Neu</p></div>', '<p>N</div>eu</p>', '<p>N<body onload=alert(1)>eu</p>']) {
      const out = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing(back))!.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } });
      expect(out).toMatchObject({ result: 'written', hostAddedMarkup: true });
      expect(out).not.toHaveProperty('hostRewrote');
    }
    // A stretch the value sent held itself, kept as sent: not added.
    const held = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing('<p>Neu</p></div>'))!.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p></div>' } });
    expect(held).not.toHaveProperty('hostAddedMarkup');
    // Held once, read back twice: the second copy is added.
    const twice = await externalRunWriter(run(`http:${HOST}`, store), product, () => backing('<p>Neu</p></div> </div>'))!.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p></div>' } });
    expect(twice).toMatchObject({ hostAddedMarkup: true });
  });

  it('records a write whose read-back holds a template in SVG as written, its read-back laid out otherwise', async () => {
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false };
    const sent = '<p>Neu</p><svg><template><g></g></template></svg>';
    const back = { ...host, graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept, descriptionHtml: `<p>Neu</p>\n<svg><template><g></g></template></svg>` } } }) } as unknown as ExternalClient;
    const out = await externalRunWriter(run(`http:${HOST}`, store), product, () => back)!.write(P1, { absent: false, value: { descriptionHtml: sent } });
    expect(out).toMatchObject({ result: 'written' });
  });

  it('counts a description the store cleared as stored otherwise than sent', async () => {
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false };
    const cleared = { ...host, graphqlRead: async () => ({ kind: 'ok', value: { product: { id: P1, ...kept, descriptionHtml: null } } }) } as unknown as ExternalClient;
    expect(await externalRunWriter(run(`http:${HOST}`, store), product, () => cleared)!.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } }))
      .toMatchObject({ result: 'written', hostRewrote: true });
  });

  it('counts nothing on a read-back that failed: the write is estimated', async () => {
    const product = { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false };
    const failing = { ...host, graphqlRead: async () => { throw new Error('down'); } } as unknown as ExternalClient;
    const out = await externalRunWriter(run(`http:${HOST}`, store), product, () => failing)!.write(P1, { absent: false, value: { descriptionHtml: 'Neu' } });
    expect(out).toMatchObject({ result: 'written', actual: { estimated: true } });
    expect(out).not.toHaveProperty('hostRewrote');
  });

  it('checks no field on the image form', async () => {
    const w = externalRunWriter(run(`http:${HOST}`, store), { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_media_alt' as const }), startDomainsOf: () => [], isStopRequested: () => false }, () => host)!;
    expect(await w.write(P1, { absent: false, value: { descriptionHtml: '<p>Neu</p>' } })).not.toHaveProperty('hostAddedMarkup');
  });

  it('checks no other form: a WooCommerce description keeps today\'s read-back', async () => {
    const w = externalRunWriter(run('http:shop.example.invalid', ordinary), { shopifyApplyOf: () => null, startDomainsOf: () => [], isStopRequested: () => false }, () => host)!;
    expect(await w.write('https://shop.example.invalid/items/1', { absent: false, value: { description: '<p>Neu</p>' } }))
      .toEqual({ result: 'written', actual: { value: { description: `<p>Neu</p>${SCRIPT}` }, estimated: false } });
  });
});

describe('the title a product read answers beside its image', () => {
  const answering = (product: Record<string, unknown>): { client: ExternalClient; reads: () => number } => {
    let n = 0;
    const client = {
      track: () => () => null,
      graphqlRead: async () => { n++; return { kind: 'ok', value: { product: { id: P1, ...product } } }; },
      get: async () => { n++; return { kind: 'ok', value: { id: 1, title: 'T', description: 'D' } }; },
    } as unknown as ExternalClient;
    return { client, reads: () => n };
  };
  const seoOnly = ['seo_title', 'seo_description'];

  it('takes the title from the one read that answered the image, and never puts it in the image', async () => {
    const { client, reads } = answering({ title: 'T1', descriptionHtml: '<p>x</p>', seo: { title: null, description: 'D1' } });
    const w = externalRunWriter(run(`http:${HOST}`, store), { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false }, () => client)!;
    expect(await w.read(P1, seoOnly)).toEqual({ absent: false, value: { seo_title: null, seo_description: 'D1' }, titleNow: 'T1' });
    expect(reads()).toBe(1);
  });

  it('answers no title where the product read holds none, and none on any other form', async () => {
    const untitled = answering({ seo: { title: null, description: 'D1' } });
    const product = externalRunWriter(run(`http:${HOST}`, store), { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_product' as const }), startDomainsOf: () => [], isStopRequested: () => false }, () => untitled.client)!;
    // The title is not one of the run's fields, so its absence is no missing field.
    expect(await product.read(P1, seoOnly)).toEqual({ absent: false, value: { seo_title: null, seo_description: 'D1' }, titleNow: null });
    const titled = answering({ title: 'T1', alt: 'A' });
    const media = externalRunWriter(run(`http:${HOST}`, store), { shopifyApplyOf: () => ({ ...PHASE, form: 'shopify_media_alt' as const }), startDomainsOf: () => [], isStopRequested: () => false }, () => titled.client)!;
    expect(await media.read(P1, ['alt'])).not.toHaveProperty('titleNow');
    const woo = externalRunWriter(run('http:shop.example.invalid', ordinary), { shopifyApplyOf: () => null, startDomainsOf: () => [], isStopRequested: () => false }, () => titled.client)!;
    expect(await woo.read('https://shop.example.invalid/items/1', ['title'])).toEqual({ absent: false, value: { title: 'T' } });
  });
});

describe('bulkRunContract', () => {
  const post = (c: CapabilityContract | null, body: string | null): boolean =>
    c !== null && body !== null && contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: { 'content-type': 'application/json' }, body }, c);

  it('grants an apply phase its reads and writes on a copy, the stored contract untouched', () => {
    const c = bulkRunContract(approvedRunContract(store), `http:${HOST}`, { shopifyApply: PHASE }, 'run-approved');
    expect(post(c, shopifyProductWriteBody(P1, AFTER))).toBe(true);
    expect(post(c, shopifyProductReadBody(P1))).toBe(true);
    expect(post(store, shopifyProductWriteBody(P1, AFTER))).toBe(false);
  });

  it('grants a read phase no write', () => {
    const c = bulkRunContract(approvedRunContract(store), `http:${HOST}`, { shopifyRead: { phase: 'read', form: 'shopify_product', targets: [P1] } }, 'run-approved');
    expect(post(c, shopifyProductReadBody(P1))).toBe(true);
    expect(post(c, shopifyProductWriteBody(P1, AFTER))).toBe(false);
  });

  it('is the stored contract without a phase, and nothing for a phase it cannot grant', () => {
    const handed = approvedRunContract(store);
    expect(bulkRunContract(handed, `http:${HOST}`, {}, 'run-approved')).toBe(handed);
    expect(bulkRunContract(approvedRunContract(store), 'data_store', { shopifyApply: PHASE }, 'run-approved')).toBeNull();
    expect(bulkRunContract(approvedRunContract({ ...store, httpMethods: ['POST'] }), `http:${HOST}`, { shopifyApply: PHASE }, 'run-approved')).toBeNull();
  });
});
