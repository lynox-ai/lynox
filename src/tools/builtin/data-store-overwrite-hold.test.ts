import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../../core/data-store.js';
import { dataStoreInsertTool, dataStoreInsertBulkTool, OVERWRITE_HOLD_THRESHOLD } from './data-store.js';
import { createToolContext } from '../../core/tool-context.js';
import { flattenPrompt, promptSegments } from '../../core/prompt-value.js';
import type { IAgent, PromptText, SessionCounters } from '../../types/index.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';

type Ask = (q: string | PromptText) => Promise<string>;

const SCOPE = { type: 'global' as const, id: '' };
const STAMP = { grants: null, runId: null, writtenBy: null, untrusted: false };

let dir: string;
let ds: DataStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ds-overwrite-hold-'));
  ds = new DataStore(join(dir, 'test.db'));
  ds.createCollection({ name: 'products', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }, { name: 'status', type: 'string' }, { name: 'price', type: 'number' }], uniqueKey: ['sku'] }, { kind: 'owner' });
});

afterEach(() => {
  ds.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function agentOf(opts: { promptUser?: Ask; principal?: unknown; autonomy?: string; counters?: SessionCounters; language?: 'de' | 'en' } = {}): IAgent {
  return {
    principal: opts.principal ?? OWNER_PRINCIPAL,
    toolContext: { ...createToolContext({}), dataStore: ds },
    sessionCounters: opts.counters ?? { httpRequests: 0, writeBytes: 0, costUSD: 0 },
    ...(opts.promptUser ? { promptUser: opts.promptUser } : {}),
    ...(opts.autonomy ? { autonomy: opts.autonomy } : {}),
    ...(opts.language ? { dialogLanguage: opts.language } : {}),
  } as unknown as IAgent;
}

/** `n` rows sku-0 … sku-(n-1), written as the owner before the run under test. */
function seed(n: number): void {
  const records = Array.from({ length: n }, (_, i) => ({ sku: `sku-${i}`, status: 'old', price: 1 }));
  for (let i = 0; i < records.length; i += 1000) {
    ds.insertRecords({ collection: 'products', records: records.slice(i, i + 1000), stamp: STAMP }, { kind: 'headless' });
  }
}

const rows = (from: number, to: number, status = 'new'): Record<string, unknown>[] =>
  Array.from({ length: to - from }, (_, i) => ({ sku: `sku-${from + i}`, status, price: 2 }));

function statusOf(sku: string): unknown {
  const res = ds.queryRecords({ collection: 'products', filter: { sku }, reader: { kind: 'owner' } });
  return res.rows[0]?.['status'];
}

function count(): number {
  return ds.queryRecords({ collection: 'products', limit: 10_000, reader: { kind: 'owner' } }).total;
}

describe('data_store_insert holds a run that would overwrite more existing rows than it may without the owner', () => {
  it('writes nothing of a call in an unattended run that would overwrite more than the threshold, and notes it', async () => {
    seed(150);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, OVERWRITE_HOLD_THRESHOLD + 1) }, agentOf({ autonomy: 'autonomous' })));
    expect(out).toMatch(/^Blocked: nothing was written to "products"/);
    expect(out).toContain('the owner runs it in the chat');
    expect(statusOf('sku-0')).toBe('old');
    expect(statusOf(`sku-${OVERWRITE_HOLD_THRESHOLD}`)).toBe('old');
    const lines = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[lynox:data-store] held'));
    expect(lines).toEqual(['[lynox:data-store] held a run\'s overwrite of existing table rows: 101 in the call, 101 in the run\n']);
    expect(lines[0]).not.toContain('products');
  });

  it('records each held call in the run\'s tally, and whether its keys could be shown to the owner', async () => {
    seed(150);
    for (let i = 0; i < 120; i++) ds.insertRecords({ collection: 'products', records: [{ sku: `k\u200B${i}`, status: 'old', price: 1 }], stamp: STAMP }, { kind: 'headless' });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const counters: SessionCounters = { httpRequests: 0, writeBytes: 0, costUSD: 0 };
    const agent = agentOf({ autonomy: 'autonomous', counters });
    await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 101) }, agent);
    await dataStoreInsertTool.handler({ collection: 'products', records: Array.from({ length: 120 }, (_, i) => ({ sku: `k\u200B${i}`, status: 'new', price: 2 })) }, agent);
    expect(counters.dataStoreOverwrites?.held).toEqual([{ table: 'products', rows: 101 }, { table: 'products', rows: 120, unshowable: true }]);
  });

  it('holds a run without a way to ask (no prompt) the same as an autonomous one', async () => {
    seed(150);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 101) }, agentOf()));
    expect(out).toMatch(/^Blocked: nothing was written/);
    expect(statusOf('sku-0')).toBe('old');
  });

  it('holds an autonomous run that still carries a prompt channel, and never asks', async () => {
    seed(150);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const ask = vi.fn<Ask>(async () => 'allow');
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 101) }, agentOf({ autonomy: 'autonomous', promptUser: ask })));
    expect(out).toMatch(/^Blocked: nothing was written/);
    expect(ask).not.toHaveBeenCalled();
    expect(statusOf('sku-0')).toBe('old');
  });

  it('lets exactly the threshold go', async () => {
    seed(150);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, OVERWRITE_HOLD_THRESHOLD) }, agentOf({ autonomy: 'autonomous' })));
    expect(out).toContain('updated 100');
    expect(statusOf('sku-99')).toBe('new');
  });

  it('sums the calls of one run: 99 go, the next 99 are held', async () => {
    seed(300);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const agent = agentOf({ autonomy: 'autonomous' });
    expect(String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 99) }, agent))).toContain('updated 99');
    const second = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(99, 198) }, agent));
    expect(second).toMatch(/^Blocked: nothing was written/);
    expect(second).toContain('this run would then have overwritten 198');
    expect(statusOf('sku-98')).toBe('new');
    expect(statusOf('sku-99')).toBe('old');
  });

  it('sums across agents that share the run\'s counters, as a workflow\'s steps do', async () => {
    seed(300);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const counters: SessionCounters = { httpRequests: 0, writeBytes: 0, costUSD: 0 };
    for (let step = 0; step < 10; step++) {
      const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(step * 11, step * 11 + 11) }, agentOf({ autonomy: 'autonomous', counters })));
      if (step < 9) expect(out).toContain('updated 11');
      else expect(out).toMatch(/^Blocked: nothing was written/);
    }
    expect(counters.dataStoreOverwrites?.count).toBe(99);
  });

  it('two calls started together are decided on each other\'s count', async () => {
    seed(300);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const agent = agentOf({ autonomy: 'autonomous' });
    const outs = (await Promise.all([
      dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 60) }, agent),
      dataStoreInsertTool.handler({ collection: 'products', records: rows(60, 120) }, agent),
    ])).map(String);
    expect(outs.filter((o) => o.startsWith('Blocked:'))).toHaveLength(1);
  });

  it('does not count new rows: a run that adds more than the threshold keeps its flow', async () => {
    seed(10);
    const agent = agentOf({ autonomy: 'autonomous' });
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(10, 1010) }, agent));
    expect(out).toContain('Inserted 1000');
    expect(count()).toBe(1010);
    expect(agent.sessionCounters.dataStoreOverwrites?.count ?? 0).toBe(0);
  });

  it('a call that only adds rows still goes after the run used up its overwrites', async () => {
    seed(100);
    const agent = agentOf({ autonomy: 'autonomous' });
    expect(String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 100) }, agent))).toContain('updated 100');
    expect(String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(100, 200) }, agent))).toContain('Inserted 100');
  });

  it('holds a call that mixes new rows with too many existing ones as a whole', async () => {
    seed(101);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 151) }, agentOf({ autonomy: 'autonomous' })));
    expect(out).toMatch(/^Blocked: nothing was written/);
    expect(count()).toBe(101);
  });

  it('counts an existing row once, however often the call names its key', async () => {
    seed(60);
    const records = [...rows(0, 60), ...rows(0, 60, 'again')];
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records }, agentOf({ autonomy: 'autonomous' })));
    expect(out).not.toMatch(/^Blocked/);
  });

  it('holds the same way with bulk runs on (the insert that names bulk_plan)', async () => {
    seed(150);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = String(await dataStoreInsertBulkTool.handler({ collection: 'products', records: rows(0, 101) }, agentOf({ autonomy: 'autonomous' })));
    expect(out).toMatch(/^Blocked: nothing was written/);
    expect(statusOf('sku-0')).toBe('old');
  });

  it('holds a mandate\'s run even with someone in the chat, and asks no one', async () => {
    seed(150);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const ask = vi.fn<Ask>(async () => 'allow');
    const principal = { kind: 'mandate', email: 'setup@example.org', mandateId: 'M-1' };
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 101) }, agentOf({ principal, promptUser: ask })));
    expect(out).toMatch(/^Blocked: nothing was written/);
    expect(out).toContain('Only the owner can allow it');
    expect(ask).not.toHaveBeenCalled();
    expect(statusOf('sku-0')).toBe('old');
  });

  it('a table without a unique key overwrites nothing and keeps its flow', async () => {
    ds.createCollection({ name: 'log', scope: SCOPE, columns: [{ name: 'line', type: 'string' }] }, { kind: 'owner' });
    const out = String(await dataStoreInsertTool.handler({ collection: 'log', records: Array.from({ length: 500 }, (_, i) => ({ line: `l${i}` })) }, agentOf({ autonomy: 'autonomous' })));
    expect(out).toContain('Inserted 500');
  });
});

describe('the owner in the chat is asked before the run overwrites more than the threshold', () => {
  it('asks with the table, the count, the columns written and emptied and some keys, then writes on a yes', async () => {
    seed(150);
    const asked: Array<string | PromptText> = [];
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 120).map(({ sku, status }) => ({ sku, status })) },
      agentOf({ promptUser: async (q) => { asked.push(q); return 'allow'; } })));
    expect(out).toContain('updated 120');
    expect(asked).toHaveLength(1);
    expect(flattenPrompt(asked[0]!)).toBe('This would overwrite 120 existing rows in the table products.\n\nIn these rows it empties the columns: price.\n\nIt writes the columns: status.\n\nAmong them: sku-0, sku-1, sku-2, sku-3, sku-4.\n\nlynox overwrites more than 100 existing rows in one run only if you allow it. Overwrite them?');
    // Each name and key is its own value; the counts and words are lynox's own.
    const values = promptSegments(asked[0]!).filter((s) => s.kind === 'value').map((s) => s.text);
    expect(values).toEqual(['products', 'price', 'status', 'sku-0', 'sku-1', 'sku-2', 'sku-3', 'sku-4']);
    expect(statusOf('sku-119')).toBe('new');
  });

  it('asks in German, naming what the run overwrote before', async () => {
    seed(300);
    const asked: Array<string | PromptText> = [];
    const agent = agentOf({ promptUser: async (q) => { asked.push(q); return 'allow'; }, language: 'de' });
    expect(String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 90) }, agent))).toContain('updated 90');
    expect(asked).toHaveLength(0);
    await dataStoreInsertTool.handler({ collection: 'products', records: rows(90, 101) }, agent);
    expect(flattenPrompt(asked[0]!)).toBe('Das würde in der Tabelle products 11 bestehende Zeilen überschreiben. Dieser Lauf hat schon 90 bestehende Zeilen überschrieben.\n\nEs schreibt die Spalten: status, price.\n\nDarunter: sku-90, sku-91, sku-92, sku-93, sku-94.\n\nMehr als 100 bestehende Zeilen in einem Lauf überschreibt lynox nur, wenn du es erlaubst. Überschreiben?');
    expect(agent.sessionCounters.dataStoreOverwrites?.count).toBe(101);
  });

  it('writes nothing on a no', async () => {
    seed(150);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 120) }, agentOf({ promptUser: async () => 'deny' })));
    expect(out).toMatch(/^Blocked: nothing was written to "products" — the owner did not allow overwriting 120 existing row\(s\)\./);
    expect(statusOf('sku-0')).toBe('old');
  });

  it('writes nothing when more of the rows exist after the yes than were asked about', async () => {
    seed(110);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 120) }, agentOf({
      promptUser: async () => { await dataStoreInsertTool.handler({ collection: 'products', records: rows(110, 115, 'other') }, agentOf()); return 'allow'; },
    })));
    expect(out).toMatch(/^Blocked: nothing was written to "products" — more of its rows exist now than when the owner was asked \(115, not 110\)/);
    expect(statusOf('sku-0')).toBe('old');
  });

  it('does not ask when the run was stopped', async () => {
    seed(150);
    const ask = vi.fn<Ask>(async () => 'allow');
    const agent = agentOf({ promptUser: ask });
    (agent as unknown as { runSignal: AbortSignal }).runSignal = AbortSignal.abort();
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 120) }, agent));
    expect(out).toMatch(/^Blocked: nothing was written to "products" — the run was stopped/);
    expect(ask).not.toHaveBeenCalled();
  });

  it('names every row when it shows them all, one row as one, and one row overwritten before as one', async () => {
    seed(300);
    const cases: Array<{ language: 'de' | 'en'; before: number; from: number; n: number; text: string }> = [
      { language: 'en', before: 98, from: 98, n: 3, text: 'This would overwrite 3 existing rows in the table products. This run has already overwritten 98 existing rows.\n\nIt writes the columns: status, price.\n\nThe rows: sku-98, sku-99, sku-100.\n\nlynox overwrites more than 100 existing rows in one run only if you allow it. Overwrite them?' },
      { language: 'de', before: 100, from: 100, n: 1, text: 'Das würde in der Tabelle products 1 bestehende Zeile überschreiben. Dieser Lauf hat schon 100 bestehende Zeilen überschrieben.\n\nEs schreibt die Spalten: status, price.\n\nDie Zeile: sku-100.\n\nMehr als 100 bestehende Zeilen in einem Lauf überschreibt lynox nur, wenn du es erlaubst. Überschreiben?' },
      { language: 'en', before: 100, from: 100, n: 1, text: 'This would overwrite 1 existing row in the table products. This run has already overwritten 100 existing rows.\n\nIt writes the columns: status, price.\n\nThe row: sku-100.\n\nlynox overwrites more than 100 existing rows in one run only if you allow it. Overwrite it?' },
      { language: 'de', before: 1, from: 0, n: 100, text: 'Das würde in der Tabelle products 100 bestehende Zeilen überschreiben. Dieser Lauf hat schon 1 bestehende Zeile überschrieben.\n\nEs schreibt die Spalten: status, price.\n\nDarunter: sku-0, sku-1, sku-2, sku-3, sku-4.\n\nMehr als 100 bestehende Zeilen in einem Lauf überschreibt lynox nur, wenn du es erlaubst. Überschreiben?' },
    ];
    for (const c of cases) {
      const asked: Array<string | PromptText> = [];
      const counters: SessionCounters = { httpRequests: 0, writeBytes: 0, costUSD: 0, dataStoreOverwrites: { count: c.before } };
      await dataStoreInsertTool.handler({ collection: 'products', records: rows(c.from, c.from + c.n) }, agentOf({ counters, language: c.language, promptUser: async (q) => { asked.push(q); return 'deny'; } }));
      expect(asked.map((q) => flattenPrompt(q))).toEqual([c.text]);
    }
  });

  it('counts the rows asked about for the run while the question is open, and gives them back on a no', async () => {
    seed(300);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const counters: SessionCounters = { httpRequests: 0, writeBytes: 0, costUSD: 0 };
    let meanwhile = '';
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(0, 101) }, agentOf({ counters, promptUser: async () => {
      meanwhile = String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(150, 250) }, agentOf({ counters, autonomy: 'autonomous' })));
      return 'deny';
    } })));
    expect(meanwhile).toMatch(/^Blocked: nothing was written/);
    expect(out).toMatch(/^Blocked: nothing was written to "products" — the owner did not allow/);
    expect(counters.dataStoreOverwrites?.count).toBe(0);
    expect(String(await dataStoreInsertTool.handler({ collection: 'products', records: rows(150, 250) }, agentOf({ counters, autonomy: 'autonomous' })))).toContain('updated 100');
  });

  it('does not ask about a key the owner could not see, and writes nothing', async () => {
    seed(0);
    const hidden = Array.from({ length: 101 }, (_, i) => ({ sku: `k\u200B${i}`, status: 'old', price: 1 }));
    await dataStoreInsertTool.handler({ collection: 'products', records: hidden }, agentOf());
    const ask = vi.fn<Ask>(async () => 'allow');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = String(await dataStoreInsertTool.handler({ collection: 'products', records: hidden.map((r) => ({ ...r, status: 'new' })) }, agentOf({ promptUser: ask })));
    expect(out).toContain('cannot be shown to the owner');
    expect(ask).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[lynox:data-store] held'))).toHaveLength(1);
    expect(statusOf('k\u200B0')).toBe('old');
  });

  it('names a key of several columns as one value', async () => {
    ds.createCollection({ name: 'stock', scope: SCOPE, columns: [{ name: 'shop', type: 'string' }, { name: 'sku', type: 'string' }, { name: 'qty', type: 'number' }], uniqueKey: ['shop', 'sku'] }, { kind: 'owner' });
    const recs = Array.from({ length: 101 }, (_, i) => ({ shop: 'a', sku: `s${i}`, qty: 1 }));
    await dataStoreInsertTool.handler({ collection: 'stock', records: recs }, agentOf());
    const asked: Array<string | PromptText> = [];
    await dataStoreInsertTool.handler({ collection: 'stock', records: recs.map((r) => ({ ...r, qty: 2 })) }, agentOf({ promptUser: async (q) => { asked.push(q); return 'allow'; } }));
    expect(promptSegments(asked[0]!).filter((s) => s.kind === 'value').map((s) => s.text).slice(0, 3)).toEqual(['stock', 'qty', 'a / s0']);
  });

  it('shows a key as one line', async () => {
    ds.createCollection({ name: 'notes', scope: SCOPE, columns: [{ name: 'id', type: 'number' }, { name: 'text', type: 'string' }], uniqueKey: ['id'] }, { kind: 'owner' });
    ds.insertRecords({ collection: 'notes', records: Array.from({ length: 101 }, (_, i) => ({ id: i, text: 'a' })), stamp: STAMP }, { kind: 'headless' });
    const asked: Array<string | PromptText> = [];
    await dataStoreInsertTool.handler({ collection: 'notes', records: Array.from({ length: 101 }, (_, i) => ({ id: `${i}\u2029\u2029`, text: 'b' })) }, agentOf({ promptUser: async (q) => { asked.push(q); return 'deny'; } }));
    const keys = promptSegments(asked[0]!).filter((s) => s.kind === 'value').map((s) => s.text).slice(2);
    expect(keys[0]).toBe('0');
    expect(keys.every((k) => !/[\u2028\u2029\n]/u.test(k))).toBe(true);
  });
});
