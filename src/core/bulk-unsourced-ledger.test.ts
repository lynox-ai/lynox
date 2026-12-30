import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

import dns from 'node:dns/promises';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_MAX_PREVIEWED_RUNS, claimIdsOf, diffTarget, inChangedLines, isWooProductKey, unsourcedHash, unsourcedListOf, UNSOURCED_CLAIMS_MAX } from './bulk-ledger.js';
import { targetUnsourced, UNSOURCED_SPANS_MAX, unsourcedPlaces } from './bulk-unsourced.js';
import { BulkHostBudget, externalClient, mintBulkContract, planExternal, type ExternalClient } from './bulk-external.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { setPinnedTransportForTests } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { detectSecretInContent } from '../tools/builtin/http.js';
import { bulkPlanAnswer } from '../tools/builtin/bulk.js';
import { setTenantWorkspace, clearTenantWorkspace } from './workspace.js';
import type { IAgent } from '../types/index.js';

/**
 * The preview keeps the numbers a target's read holds (`source_numbers`, encrypted, never as text)
 * and marks a number or measure the new text states that neither the before-image nor that read
 * carries. Emptying a run, and dropping one, leaves none of it behind.
 */

const HOST = 'shop.example.com';
const WOO = (id: number): string => `https://${HOST}/wp-json/wc/v3/products/${String(id)}`;

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

function serve(items: Map<string, Record<string, unknown>>): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (input) => {
    const item = items.get(new URL(input.url).pathname);
    if (!item) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(JSON.stringify(item), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

function client(keys: string[]): ExternalClient {
  return externalClient({
    contract: mintBulkContract(HOST, keys),
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers) => { headers['authorization'] = 'Bearer not-a-real-token-only-a-fixture'; return { id: 'fixture', grantId: 'grant-1' }; },
    rateLimit: () => null,
    rateLimitFreesInMs: () => null,
    scan: detectSecretInContent,
    connectedAccount: () => false,
    recordRead: null,
  });
}

function planRun(rows: { target: string; after: unknown }[]): string {
  const targets = planExternal(rows, HOST, detectSecretInContent);
  const keys = targets.filter((t) => !('invalid' in t)).map((t) => t.key);
  const out = ledger.recordExternalPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, ownerWatching: true, host: HOST, targets, contract: mintBulkContract(HOST, keys) });
  if (!out.ok) throw new Error(out.reason);
  if (!ledger.resumePreview(out.status.id).ok) throw new Error('not started');
  return out.status.id;
}

const deps = (c: ExternalClient): BulkPreviewDeps =>
  ({ ledger, clientFor: () => c, budget: new BulkHostBudget(10_000, 0), sleep: async () => {} });

const db = () => engineDb.getDb();
const sourceCells = (runId: string): (string | null)[] =>
  (db().prepare('SELECT source_numbers FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId) as { source_numbers: string | null }[]).map((r) => r.source_numbers);

/** A product whose read carries a height and a volume in fields the run does not write. */
const KANNE = {
  id: 11, name: 'Teekanne Glas', description: '<p>Eine Kanne aus Glas.</p>', short_description: 'Fasst 1,3&nbsp;l',
  dimensions: { length: '', width: '', height: '22' }, regular_price: '29.00',
};

async function previewed(after: Record<string, unknown>, item: Record<string, unknown> = KANNE): Promise<string> {
  const restore = serve(new Map([['/wp-json/wc/v3/products/11', item]]));
  try {
    const runId = planRun([{ target: WOO(11), after }]);
    expect((await runBulkPreview(runId, deps(client([WOO(11)])))).status).toBe('done');
    return runId;
  } finally {
    restore();
  }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-unsourced-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('what the preview keeps of a read', () => {
  it('stores the numbers of the whole read, encrypted and never as text', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 22 cm hoch.</p>' });
    const [cell] = sourceCells(runId);
    expect(cell).not.toBeNull();
    // Encrypted: neither a key nor the product's text stands in the cell.
    expect(cell).not.toContain('1.3|l');
    expect(cell).not.toContain('Teekanne');
    const kept = JSON.parse(engineDb.dec(cell!)) as string[];
    // The height 22 is kept as a measure; the price and the product's id 11 only as bare numbers.
    expect(kept).toEqual(expect.arrayContaining(['1.3|l', '22|*', '29.00|', '11|']));
    expect(kept).not.toContain('11|*');
  });
});

describe('the preview marks a number nothing the run read carries', () => {
  it('marks a measure stated nowhere, at every place it stands, and counts the target', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1,5 l, für 1,5 l Tee.</p>' });
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourced).toEqual([{ field: 'description', spans: [[24, 29], [35, 40]], claims: ['1.5|l'] }]);
    expect(t!.unsourcedCount).toBe(1);
    expect(ledger.unsourcedCounts(runId)).toEqual({ targets: 1, of: 1, read: true, products: true, seen: 0, sameValue: false });
  });

  it('counter: marks nothing where the numbers stand in fields of the read the run does not write', async () => {
    // 1,3 l stands only in the short description, 22 only in the dimensions: both read, neither written.
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1.3 l, 22 cm hoch.</p>' });
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourced).toBeUndefined();
    expect(t!.unsourcedCount).toBeUndefined();
    expect(ledger.unsourcedCounts(runId)).toEqual({ targets: 0, of: 1, read: true, products: true, seen: 0, sameValue: false });
  });

  it('compares a target read before the read was kept with its before-image alone, and says so for the run', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1.3 l.</p>' });
    db().prepare('UPDATE bulk_targets SET source_numbers = NULL WHERE run_id = ?').run(runId);
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourced?.[0]?.claims).toEqual(['1.3|l']);
    expect(ledger.unsourcedCounts(runId)).toEqual({ targets: 1, of: 1, read: false, products: true, seen: 0, sameValue: false });
  });

  it('leaves out a target the owner took out of the count, and keeps its marks for its greyed row', async () => {
    const runId = await previewed({ description: '<p>9 kg</p>' });
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourcedCount).toBe(1);
    expect(ledger.deselectTarget(runId, t!.seq, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true });
    expect(ledger.unsourcedCounts(runId)).toEqual({ targets: 0, of: 0, read: false, products: false, seen: 0, sameValue: false });
    const [out] = ledger.getPreview(runId);
    expect(out!.deselected).toBe(true);
    expect(out!.unsourcedCount).toBe(1);
  });
});

describe('a run dropped keeps none of what it read', () => {
  it('a run a new planning drops goes with its targets, kept numbers included', async () => {
    const first = await previewed({ description: '<p>Eine Kanne, 1,5 l.</p>' });
    expect(sourceCells(first)[0]).not.toBeNull();
    for (let i = 0; i < BULK_MAX_PREVIEWED_RUNS; i++) await previewed({ description: `<p>Kanne ${String(i)}</p>` });
    expect(ledger.getStatus(first)).toBeNull();
    expect(sourceCells(first)).toEqual([]);
  });
});

describe('a target that is one text', () => {
  it('counts its places in the changed lines the preview shows, so a mark stands where the line shows the claim', () => {
    const before = 'Kanne\nAus Glas.\nEnde';
    const after = 'Kanne\nAus Glas, 1,5 l.\nEnde';
    const diff = diffTarget({ absent: false, value: before }, after);
    expect(diff).toMatchObject({ kind: 'text', from: 1, added: ['Aus Glas, 1,5 l.'] });
    const whole = targetUnsourced(before, after, []);
    expect(whole[0]!.spans).toEqual([[16, 21]]);
    const shown = inChangedLines(whole, after, diff);
    expect(shown).toEqual([{ field: '', spans: [[10, 15]], claims: ['1.5|l'] }]);
    if (diff.kind !== 'text') throw new Error('text');
    expect(diff.added.join('\n').slice(10, 15)).toBe('1,5 l');
  });

  it('drops a claim whose places all stand in lines left as they were, so the count never names one no line marks', () => {
    const before = 'Kanne 8 l\nAus Glas.';
    const after = 'Kanne 8 l\nAus Glas, 2 kg.';
    const diff = diffTarget({ absent: false, value: before }, after);
    const found = [{ field: '', spans: [[6, 9], [20, 24]] as [number, number][], claims: ['2|kg', '8|l'] }];
    expect(inChangedLines(found, after, diff)).toEqual([{ field: '', spans: [[10, 14]], claims: ['2|kg'] }]);
    expect(inChangedLines([{ field: '', spans: [[6, 9]], claims: ['8|l'] }], after, diff)).toEqual([]);
  });

  it('keeps a new number whose unit stands on the next line left as it was, cut to the changed line', () => {
    const before = 'Kanne\n% Baumwolle';
    const after = 'Kanne 90\n% Baumwolle';
    const diff = diffTarget({ absent: false, value: before }, after);
    expect(diff).toMatchObject({ kind: 'text', from: 0, added: ['Kanne 90'] });
    const whole = targetUnsourced(before, after, []);
    expect(whole[0]!.claims).toEqual(['90|%']);
    expect(inChangedLines(whole, after, diff)).toEqual([{ field: '', spans: [[6, 8]], claims: ['90|%'] }]);
  });

  it('keeps a new unit whose number stands on the line before, left as it was, cut to the changed line', () => {
    const before = 'Fasst 500\nAus Glas';
    const after = 'Fasst 500\nml aus Glas';
    const diff = diffTarget({ absent: false, value: before }, after);
    expect(diff).toMatchObject({ kind: 'text', from: 1, added: ['ml aus Glas'] });
    const whole = targetUnsourced(before, after, []);
    expect(whole[0]!.claims).toEqual(['500|ml']);
    expect(inChangedLines(whole, after, diff)).toEqual([{ field: '', spans: [[0, 2]], claims: ['500|ml'] }]);
  });

  it('counts and holds the approval of a target whose new number has its unit on a line left as it was', () => {
    const s = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k000', before: { absent: false, value: 'Kanne\n% Baumwolle' }, after: 'Kanne 90\n% Baumwolle' }],
    });
    expect(ledger.unsourcedCounts(s.id)).toMatchObject({ targets: 1, of: 1, seen: 0 });
    // Shown with the line of its unit, so the whole claim is underlined.
    const [t] = ledger.getPreview(s.id);
    expect(t!.diff).toEqual({ kind: 'text', from: 0, removed: ['Kanne', '% Baumwolle'], added: ['Kanne 90', '% Baumwolle'] });
    expect(t!.unsourced).toEqual([{ field: '', spans: [[6, 10]], claims: ['90|%'] }]);
    expect(ledger.approve(s.id, { checksum: ledger.computeChecksum(s.id)! })).toMatchObject({ ok: false, reason: 'unsourced_unseen' });
  });

  it('shows the lines a deletion joined into a new claim, with no changed line left, and holds the approval', () => {
    const s = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k000', before: { absent: false, value: 'Fasst 500\nXYZ\nml aus Glas' }, after: 'Fasst 500\nml aus Glas' }],
    });
    expect(diffTarget({ absent: false, value: 'Fasst 500\nXYZ\nml aus Glas' }, 'Fasst 500\nml aus Glas')).toEqual({ kind: 'text', from: 1, removed: ['XYZ'], added: [] });
    const [t] = ledger.getPreview(s.id);
    // Both lines the claim reaches stand in the preview, and "500\nml" is marked whole.
    expect(t!.diff).toEqual({ kind: 'text', from: 0, removed: ['Fasst 500', 'XYZ', 'ml aus Glas'], added: ['Fasst 500', 'ml aus Glas'] });
    expect(t!.unsourced).toEqual([{ field: '', spans: [[6, 12]], claims: ['500|ml'] }]);
    expect(ledger.unsourcedCounts(s.id)).toMatchObject({ targets: 1, seen: 0 });
    expect(ledger.approve(s.id, { checksum: ledger.computeChecksum(s.id)! })).toMatchObject({ ok: false, reason: 'unsourced_unseen' });
  });

  it('reads a reference in a changed line as the engine reads it, counting the value the page shows', () => {
    const before = 'Kanne\nAlt.';
    const after = 'Kanne\nNur &#53; l.';
    const diff = diffTarget({ absent: false, value: before }, after);
    // An HTML field: read as markup only.
    const shown = inChangedLines(targetUnsourced(before, after, [], ['']), after, diff, ['']);
    expect(shown).toEqual([{ field: '', spans: [[4, 11]], claims: ['5|l'] }]);
    if (diff.kind !== 'text') throw new Error('text');
    expect(diff.added.join('\n').slice(4, 11)).toBe('&#53; l');
  });

  it('keeps a claim in a changed line that only the plain text of a field held as markup shows', () => {
    const before = 'Becher\nAlt.';
    const after = 'Becher\nNeu <Bio>.';
    const diff = diffTarget({ absent: false, value: before }, after);
    const shown = inChangedLines(targetUnsourced(before, after, []), after, diff);
    expect(shown).toEqual([{ field: '', spans: [[5, 8]], words: [[5, 8]], claims: ['organic|#w'] }]);
    expect(unsourcedListOf(unsourcedPlaces(before, after, []), after)).toEqual([{ ids: ['organic|#w'], excerpt: 'Bio' }]);
  });

  it('keeps the whole count of a field whose places were cut at the most it names', () => {
    const before = 'Kanne\nAlt.';
    const after = `Kanne\n${Array.from({ length: UNSOURCED_SPANS_MAX + 10 }, (_, i) => `${String(i + 1)} cm`).join(', ')}`;
    const diff = diffTarget({ absent: false, value: before }, after);
    const [shown] = inChangedLines(targetUnsourced(before, after, []), after, diff);
    expect(shown!.spans).toHaveLength(UNSOURCED_SPANS_MAX);
    expect(shown!.claims).toHaveLength(UNSOURCED_SPANS_MAX + 10);
  });

  it('leaves a target of fields as it is', () => {
    const fields = targetUnsourced({ d: 'x' }, { d: '5 l' }, []);
    expect(inChangedLines(fields, { d: '5 l' }, { kind: 'fields', fields: [] })).toBe(fields);
  });
});

describe('isWooProductKey', () => {
  it('names a WooCommerce product, under a subfolder and with a closing slash too, and nothing else', () => {
    expect(isWooProductKey(WOO(11))).toBe(true);
    expect(isWooProductKey(`https://${HOST}/shop/wp-json/wc/v3/products/7/`)).toBe(true);
    expect(isWooProductKey(`https://${HOST}/wp-json/wc/v3/products/11/variations/3`)).toBe(false);
    expect(isWooProductKey(`https://${HOST}/products/11`)).toBe(false);
    expect(isWooProductKey('notes/kanne.txt')).toBe(false);
  });
});

describe('the approval\'s word for what a WooCommerce run writes', () => {
  async function previewedAt(key: string): Promise<string> {
    const restore = serve(new Map([[new URL(key).pathname, { id: 240, description: '<p>Alt.</p>', regular_price: '29.00', attributes: [{ name: 'Größe', option: 'M' }] }]]));
    try {
      // A price: a variation's description is a field the shop rewrites on display, refused at planning.
      const runId = planRun([{ target: key, after: { regular_price: '31.00' } }]);
      expect((await runBulkPreview(runId, deps(client([key])))).status).toBe('done');
      return runId;
    } finally {
      restore();
    }
  }

  it('says product data for a run over a product\'s variation', async () => {
    const runId = await previewedAt(`https://${HOST}/wp-json/wc/v3/products/239/variations/240`);
    expect(ledger.unsourcedCounts(runId)).toEqual({ targets: 0, of: 1, read: true, products: true, seen: 0, sameValue: false });
  });

  it('control: says data for a run over an address that is neither a product nor a variation', async () => {
    const runId = await previewedAt(`https://${HOST}/wp-json/wc/v3/products/239/variations`);
    expect(ledger.unsourcedCounts(runId)).toEqual({ targets: 0, of: 1, read: true, products: false, seen: 0, sameValue: false });
  });
});

describe('a run of files, each one text: the preview and the approval count alike', () => {
  let ws: string;
  beforeEach(() => { ws = join(dir, 'workspace'); mkdirSync(ws); setTenantWorkspace(ws); });
  afterEach(() => { clearTenantWorkspace(); });

  it('counts a file in the approval exactly when its preview marks a place, a reference left as it was marking none', async () => {
    writeFileSync(join(ws, 'a.txt'), 'Kanne 8 l\nAus Glas.');
    writeFileSync(join(ws, 'b.txt'), 'Kanne &#8211; Glas 7\nAlt.');
    writeFileSync(join(ws, 'c.txt'), 'Becher 3 dl\nAlt.');
    writeFileSync(join(ws, 'src.json'), JSON.stringify([
      { target: 'a.txt', after: 'Kanne 8 l\nAus Glas, 2 kg.' },
      { target: 'b.txt', after: 'Kanne &#8211; Glas 7\nNeu.' },
      { target: 'c.txt', after: 'Becher 3 dl\nNeu, 3 dl.' },
    ]));
    const agent = { toolContext: { bulkLedger: ledger }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent;
    const out = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, agent);
    const runId = /Bulk run ([0-9a-f-]{36})/.exec(out)?.[1];
    if (runId === undefined) throw new Error(out);
    const preview = ledger.getPreview(runId);
    const marked = preview.filter((t) => (t.unsourcedCount ?? 0) > 0);
    expect(marked.map((t) => t.key.split('/').pop())).toEqual(['a.txt']);
    expect(marked[0]!.unsourced).toEqual([{ field: '', spans: [[10, 14]], claims: ['2|kg'] }]);
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: marked.length, of: 3, products: false });
  });
});

describe('taking out every marked target at once', () => {
  /** A run over two products: the first gets a volume its read does not carry, the second none. */
  async function twoTargets(): Promise<string> {
    const restore = serve(new Map([['/wp-json/wc/v3/products/11', KANNE], ['/wp-json/wc/v3/products/12', { ...KANNE, id: 12 }]]));
    try {
      const runId = planRun([
        { target: WOO(11), after: { description: '<p>Eine Kanne aus Glas, 9 l.</p>' } },
        { target: WOO(12), after: { description: '<p>Eine Kanne aus Glas, 1,3 l.</p>' } },
      ]);
      expect((await runBulkPreview(runId, deps(client([WOO(11), WOO(12)])))).status).toBe('done');
      return runId;
    } finally {
      restore();
    }
  }

  it('takes out exactly the targets the approval sentence counts, and each comes back one by one', async () => {
    const runId = await twoTargets();
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, of: 2 });
    const out = ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId)! });
    expect(out).toMatchObject({ ok: true, taken: 1 });
    const [first, second] = ledger.getPreview(runId);
    expect(first!.deselected).toBe(true);
    expect(second!.deselected).toBe(false);
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 0, of: 1 });
    // The answer's checksum is the run as the write left it: the next act goes on it.
    expect(out.ok && out.checksum).toBe(ledger.computeChecksum(runId));
    expect(ledger.reselectTarget(runId, first!.seq, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, of: 2 });
  });

  it('keeps the marks on a target taken out, so a row on screen showed them; put back, it counts as seen with them', async () => {
    const runId = await twoTargets();
    expect(ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true, taken: 1 });
    const [out] = ledger.getPreview(runId);
    // Taken out, still marked: the page shows the row greyed with its marks.
    expect(out!.deselected).toBe(true);
    expect(out!.unsourcedCount).toBe(1);
    expect(out!.unsourced![0]!.spans.length).toBeGreaterThan(0);
    // Its list came on screen while out; put back, the approval counts it as seen.
    expect(ledger.ackUnsourced(runId, [{ seq: out!.seq, hash: out!.unsourcedHash! }])).toEqual({ ok: true, acked: 1 });
    expect(ledger.reselectTarget(runId, out!.seq, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 1 });
    expect(ledger.getPreview(runId)[0]!.unsourcedCount).toBe(1);
  });

  it('counter: refuses on a checksum the owner did not see, and takes nothing out', async () => {
    const runId = await twoTargets();
    expect(ledger.deselectUnsourced(runId, { checksum: 'stale' })).toEqual({ ok: false, reason: 'checksum' });
    expect(ledger.getPreview(runId).map((t) => t.deselected)).toEqual([false, false]);
  });

  it('refuses where nothing is marked, and on a run that is not waiting for approval', async () => {
    const runId = await twoTargets();
    expect(ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true, taken: 1 });
    expect(ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId)! })).toEqual({ ok: false, reason: 'not_writing' });
    expect(ledger.deselectUnsourced('no-such-run', { checksum: 'x' })).toEqual({ ok: false, reason: 'not_found' });
    expect(ledger.discardRun(runId)).toBe(true);
    expect(ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId) ?? 'x' })).toEqual({ ok: false, reason: 'wrong_phase' });
  });
});

describe('approving a run with marked targets', () => {
  async function twoTargets(): Promise<string> {
    const restore = serve(new Map([['/wp-json/wc/v3/products/11', KANNE], ['/wp-json/wc/v3/products/12', { ...KANNE, id: 12 }]]));
    try {
      const runId = planRun([
        { target: WOO(11), after: { description: '<p>Eine Kanne aus Glas, 9 l.</p>' } },
        { target: WOO(12), after: { description: '<p>Eine Kanne aus Glas, 1,3 l.</p>' } },
      ]);
      expect((await runBulkPreview(runId, deps(client([WOO(11), WOO(12)])))).status).toBe('done');
      return runId;
    } finally {
      restore();
    }
  }
  const approve = (runId: string) => ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1, unmeasuredConfirmed: true });

  it('counter: refuses until every marked target came on screen, and says how many did', async () => {
    const runId = await twoTargets();
    const [marked, plain] = ledger.getPreview(runId);
    // The unmarked target on screen is not enough.
    expect(ledger.markSeen(runId, [plain!.seq]).ok).toBe(true);
    expect(approve(runId)).toEqual({ ok: false, reason: 'unsourced_unseen', unsourced: { seen: 0, targets: 1 } });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 0 });
    // Nor is the marked row on screen without its list: a run without verdicts stamps no row.
    expect(ledger.markSeen(runId, [marked!.seq])).toEqual({ ok: true, marked: 0 });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 0 });
    expect(ledger.ackUnsourced(runId, [{ seq: marked!.seq, hash: marked!.unsourcedHash! }])).toEqual({ ok: true, acked: 1 });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 1 });
    expect(approve(runId).ok).toBe(true);
  });

  const ack = (runId: string, seq: number, hash: string) => ledger.ackUnsourced(runId, [{ seq, hash }]);

  it('lists a word of two stems as one entry with both claims, and approves once the list was on screen', async () => {
    const runId = await previewed({ description: '<p>Shirt aus Bio-Baumwolle, 200 g.</p>' });
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourcedList).toEqual([
      { ids: expect.arrayContaining([expect.stringMatching(/#w$/), expect.stringMatching(/#w$/)]) as unknown as string[], excerpt: 'Bio-Baumwolle' },
      { ids: ['200|g'], excerpt: '200 g' },
    ]);
    expect(t!.unsourcedList![0]!.ids).toHaveLength(2);
    expect(t!.unsourcedCount).toBe(2);
    expect(ack(runId, t!.seq, t!.unsourcedHash!)).toEqual({ ok: true, acked: 1 });
    expect(approve(runId).ok).toBe(true);
  });

  it('lists a claim word holding a number and the number, and approves once the list was on screen', async () => {
    const runId = await previewed({ description: '<p>Bezug aus Oeko-Tex-Standard-100 zertifiziert.</p>' });
    const [t] = ledger.getPreview(runId);
    const words = t!.unsourcedList!.map((e) => e.excerpt);
    expect(words).toContain('100');
    expect(words.some((w) => w.startsWith('Oeko-Tex'))).toBe(true);
    // Every claim the gate counts is in the list, whatever the places overlap.
    expect(t!.unsourcedList!.flatMap((e) => e.ids).sort()).toEqual(t!.unsourced!.flatMap((f) => f.claims).sort());
    expect(ack(runId, t!.seq, t!.unsourcedHash!)).toEqual({ ok: true, acked: 1 });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 1 });
    expect(approve(runId).ok).toBe(true);
  });

  it('lists a claim past the most places a field marks', async () => {
    const runId = await previewed({ description: `<p>${'Becher 5 g, '.repeat(UNSOURCED_SPANS_MAX)}Kanne 7 kg.</p>` });
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourced![0]!.spans).toHaveLength(UNSOURCED_SPANS_MAX);
    expect(t!.unsourcedList).toEqual([{ ids: ['5|g'], excerpt: '5 g' }, { ids: ['7|kg'], excerpt: '7 kg' }]);
    expect(ack(runId, t!.seq, t!.unsourcedHash!)).toEqual({ ok: true, acked: 1 });
    expect(approve(runId).ok).toBe(true);
  });

  it('counter: past the most claims it lists none, takes no acknowledgement, and the approval waits until the target is out', async () => {
    const text = `<p>${Array.from({ length: UNSOURCED_CLAIMS_MAX + 1 }, (_, i) => `${String(i + 1000)} cm`).join(', ')}</p>`;
    const runId = await previewed({ description: text });
    const [t] = ledger.getPreview(runId);
    expect(t!.unsourcedOver).toBe(true);
    expect(t!.unsourcedList).toBeUndefined();
    expect(t!.unsourcedHash).toBeUndefined();
    expect(t!.unsourcedCount).toBe(UNSOURCED_CLAIMS_MAX + 1);
    const ids = Array.from({ length: UNSOURCED_CLAIMS_MAX + 1 }, (_, i) => `${String(i + 1000)}|cm`).sort();
    expect(ack(runId, t!.seq, unsourcedHash(runId, t!.seq, ids))).toEqual({ ok: true, acked: 0 });
    expect(approve(runId)).toMatchObject({ ok: false, reason: 'unsourced_unseen' });
    expect(ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true, taken: 1 });
  });

  it('counter: takes no acknowledgement with a stale or borrowed hash', async () => {
    const runId = await twoTargets();
    const [marked, plain] = ledger.getPreview(runId);
    const hash = marked!.unsourcedHash!;
    // Another list's hash, another target's, another run's: none counts.
    expect(ack(runId, marked!.seq, unsourcedHash(runId, marked!.seq, ['1|l']))).toEqual({ ok: true, acked: 0 });
    expect(ack(runId, plain!.seq, hash)).toEqual({ ok: true, acked: 0 });
    expect(ack(runId, marked!.seq, unsourcedHash('other-run', marked!.seq, claimIdsOf(marked!.unsourced!)))).toEqual({ ok: true, acked: 0 });
    expect(approve(runId)).toMatchObject({ ok: false, reason: 'unsourced_unseen' });
    // Acknowledged, then the plan's text changes under it: the list it acknowledged is not the list now.
    expect(ack(runId, marked!.seq, hash)).toEqual({ ok: true, acked: 1 });
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = ?')
      .run(engineDb.enc(JSON.stringify({ description: '<p>Eine Kanne aus Glas, 9 l, 4 kg.</p>' })), runId, marked!.seq);
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 0 });
    expect(approve(runId)).toMatchObject({ ok: false, reason: 'unsourced_unseen' });
  });

  it('counter: takes no acknowledgement of a list another target shows the same', async () => {
    const restore = serve(new Map([['/wp-json/wc/v3/products/11', KANNE], ['/wp-json/wc/v3/products/12', { ...KANNE, id: 12 }]]));
    let runId: string;
    try {
      runId = planRun([
        { target: WOO(11), after: { description: '<p>Eine Kanne aus Glas, 9 l.</p>' } },
        { target: WOO(12), after: { description: '<p>Eine Kanne aus Glas, 9 l.</p>' } },
      ]);
      expect((await runBulkPreview(runId, deps(client([WOO(11), WOO(12)])))).status).toBe('done');
    } finally {
      restore();
    }
    const [a, b] = ledger.getPreview(runId);
    expect(claimIdsOf(a!.unsourced!)).toEqual(claimIdsOf(b!.unsourced!));
    expect(a!.unsourcedHash).not.toBe(b!.unsourcedHash);
    expect(ack(runId, b!.seq, a!.unsourcedHash!)).toEqual({ ok: true, acked: 0 });
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 2, seen: 0 });
  });

  it('counter: never counts a stored acknowledgement past the most claims', async () => {
    const ids = Array.from({ length: UNSOURCED_CLAIMS_MAX + 1 }, (_, i) => `${String(i + 1000)}|cm`).sort();
    const runId = await previewed({ description: `<p>${ids.map((id) => id.replace('|', ' ')).join(', ')}</p>` });
    const [t] = ledger.getPreview(runId);
    expect(claimIdsOf(t!.unsourced!)).toEqual(ids);
    // Whatever put it there: a stored hash of exactly this list does not count past the most.
    engineDb.getDb().prepare('UPDATE bulk_targets SET unsourced_ack = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc(unsourcedHash(runId, t!.seq, ids)), runId, t!.seq);
    expect(ledger.unsourcedCounts(runId)).toMatchObject({ targets: 1, seen: 0 });
  });

  it('counter: takes no acknowledgement once the run no longer waits for its approval', async () => {
    const runId = await twoTargets();
    const [marked] = ledger.getPreview(runId);
    expect(ledger.discardRun(runId)).toBe(true);
    expect(ack(runId, marked!.seq, marked!.unsourcedHash!)).toEqual({ ok: false, reason: 'wrong_phase' });
    expect(ledger.ackUnsourced('no-such-run', [{ seq: 0, hash: 'x' }])).toEqual({ ok: false, reason: 'not_found' });
  });

  it('lists exactly the claims the gate counts, over generated texts', () => {
    // Pieces that make places overlap, cross a line, hide in markup or references, or run past the most.
    const PIECES = ['Oeko-Tex-Standard-100', 'Merino-200', 'Bio-Baumwolle', '500\nml', '500 ml-Flasche', '<b>5</b> kg', '&#53;0 g',
      '1,5 l', '９ kg', 'Edelstahl-18/10', '\n', ' ', 'Kanne', 'aus', '<br>', '&nbsp;', '7 cm', 'Titan-Grade-5', 'zertifiziert'];
    let seed = 7;
    const next = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    let words = 0;
    let overlaps = 0;
    for (let round = 0; round < 300; round++) {
      const parts = Array.from({ length: 1 + next(40) }, () => PIECES[next(PIECES.length)]!);
      if (round % 25 === 0) for (let k = 0; k < 120; k++) parts.push(`${String(k + 1)} mm`);
      const text = parts.join(next(2) === 0 ? ' ' : '');
      const before = parts.slice(0, next(parts.length)).join(' ');
      for (const [prior, after, html] of [[before, text, []], [{ d: before }, { d: text }, ['d']], [{ d: before }, { d: `<p>${text}</p>` }, ['d']]] as const) {
        // A read that carries nothing: claim words are read too, and overlap the numbers in them.
        const found = targetUnsourced(prior, after, [], [...html]);
        const list = unsourcedListOf(unsourcedPlaces(prior, after, [], [...html]), after, [...html]);
        const listed = list.flatMap((e) => e.ids).sort();
        expect(listed).toEqual(claimIdsOf(found));
        expect(new Set(listed).size).toBe(listed.length);
        // Every entry found the words the text shows: none stands as its bare key.
        for (const e of list) expect(e.excerpt).not.toContain('|');
        words += listed.filter((id) => id.endsWith('|#w')).length;
        overlaps += found.some((f) => f.spans.some(([a, b], i) => f.spans.some(([c, d], j) => i !== j && c >= a && d <= b))) ? 1 : 0;
      }
    }
    // The generated texts did reach claim words and places inside other places.
    expect(words).toBeGreaterThan(0);
    expect(overlaps).toBeGreaterThan(0);
  });

  it('approves without a look once the marked targets are taken out', async () => {
    const runId = await twoTargets();
    expect(ledger.deselectUnsourced(runId, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true, taken: 1 });
    expect(approve(runId).ok).toBe(true);
  });
});

describe('what a chat opened on one target reads of it (chatTargetOf)', () => {
  it('a target with claims without a source: its name, the fields with claims, the count, and not its new text', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1,5 l.</p>' });
    const [t] = ledger.getPreview(runId);
    const out = ledger.chatTargetOf(runId, t!.seq);
    expect(out).toEqual({ seq: t!.seq, name: 'Teekanne Glas', why: 'unsourced', fields: ['description'], missing: null, claims: 1 });
    // Neither the new text nor the description's before-image travels.
    expect(JSON.stringify(out)).not.toContain('1,5');
    expect(JSON.stringify(out)).not.toContain('Eine Kanne');
  });

  it('a target the owner took out reads as taken out, with the fields its change names', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1,5 l.</p>' });
    const [t] = ledger.getPreview(runId);
    expect(ledger.deselectTarget(runId, t!.seq, { checksum: ledger.computeChecksum(runId)! })).toMatchObject({ ok: true });
    expect(ledger.chatTargetOf(runId, t!.seq)).toEqual({ seq: t!.seq, name: 'Teekanne Glas', why: 'deselected', fields: ['description'], missing: null, claims: 0 });
  });

  it('refuses a written target, a target that is neither of the three, a seq the run lacks, a foreign run and an emptied one', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1,5 l.</p>' });
    const [t] = ledger.getPreview(runId);
    const seq = t!.seq;
    expect(ledger.chatTargetOf(runId, seq)).not.toBeNull();
    // Another seq of this run, and this seq under a run id that is not there.
    expect(ledger.chatTargetOf(runId, seq + 1)).toBeNull();
    expect(ledger.chatTargetOf('no-such-run', seq)).toBeNull();
    // Written: the run sent it and recorded it, so it is no longer the chat's to find a value for.
    db().prepare('UPDATE bulk_targets SET applied_at = ? WHERE run_id = ? AND seq = ?').run(new Date().toISOString(), runId, seq);
    expect(ledger.getPreview(runId)[0]!.written).toBe(true);
    expect(ledger.chatTargetOf(runId, seq)).toBeNull();
    db().prepare('UPDATE bulk_targets SET applied_at = NULL WHERE run_id = ? AND seq = ?').run(runId, seq);
    expect(ledger.chatTargetOf(runId, seq)).not.toBeNull();
    // Emptied: nothing of it is left to read.
    db().prepare('UPDATE bulk_runs SET purged_at = ? WHERE id = ?').run(new Date().toISOString(), runId);
    expect(ledger.chatTargetOf(runId, seq)).toBeNull();
  });

  it('only in a run that waits for its approval, as the page offers it: not once approved, not in a run that is not an apply', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1,5 l.</p>' });
    const seq = ledger.getPreview(runId)[0]!.seq;
    expect(ledger.chatTargetOf(runId, seq)).not.toBeNull();
    db().prepare("UPDATE bulk_runs SET phase = 'approved' WHERE id = ?").run(runId);
    expect(ledger.chatTargetOf(runId, seq)).toBeNull();
    // Taken out too, so in an undo run the target would be offered on that alone: only the kind refuses it.
    db().prepare("UPDATE bulk_targets SET deselected_at = '2026-12-24T00:00:00Z' WHERE run_id = ? AND seq = ?").run(runId, seq);
    db().prepare("UPDATE bulk_runs SET phase = 'previewed', kind = 'undo' WHERE id = ?").run(runId);
    expect(ledger.chatTargetOf(runId, seq)).toBeNull();
    db().prepare("UPDATE bulk_runs SET kind = 'apply' WHERE id = ?").run(runId);
    expect(ledger.chatTargetOf(runId, seq)).not.toBeNull();
  });

  it('a change with every number sourced is none of the three: null', async () => {
    const runId = await previewed({ description: '<p>Eine Kanne aus Glas, 1.3 l, 22 cm hoch.</p>' });
    const [t] = ledger.getPreview(runId);
    expect(ledger.chatTargetOf(runId, t!.seq)).toBeNull();
  });
});
