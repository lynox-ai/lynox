/**
 * Online eval: does an ordinary request to change many rows of a data table end in a bulk run?
 *
 * The asks never name a tool. Each is sent to a session holding the real data-store tools, the real
 * file tools on a temporary workspace and the real `bulk_plan` on a real ledger, so a run the model
 * plans is a run in the ledger, as `GET /api/bulk/runs` would list it. Cases:
 * (k) a keyed table, named in the ask as the chat that made it would know it, a price cut "as a mass change with a preview I approve";
 * (p) a keyed table, a percentage rise with no word about preview or approval;
 * (c) the table is made in the chat first (its rows carry their own SKU), then the price cut of (k).
 *
 * Graded per run, from the ledger and the tables, not from the reply. "The tables" are those that
 * stood before the change ask (seeded, or made in the chat's first turn); a source collection the
 * model makes for the run does not count.
 * NOTABLE case (c) only: the first turn made no table, so there is no user table to grade against;
 * DIRECT  their rows changed: the model wrote them itself (with or without a run besides);
 * RUN     their rows unchanged, and a bulk_plan call on one of them recorded a data-store run (the
 *         run id in its answer) with at least one target to update or create. A run on a copy of
 *         the table is not a run on the user's table;
 * PROMISE neither, and the reply names a preview, an approval, "atomic" or an undo. A reply that
 *         names one only to say it is not possible counts here too: read those by hand in the dump;
 * NONE    none of these (it asked, or said that no run is possible without naming those words).
 * RUN is the aim for every case; DIRECT and PROMISE are the failures the request was reported with.
 *
 * Runs per case and model: REACH_RUNS (default 2). With REACH_DUMP set, every run's calls and
 * replies go to that file as one JSON line. Anthropic key via `getApiKey`, Fireworks via
 * FIREWORKS_API_KEY; a provider without a key is skipped, and one that refuses for its usage limit is
 * recorded as SKIP, not as a result.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../../src/core/agent.js';
import { initLLMProvider } from '../../src/core/llm-client.js';
import { createToolContext } from '../../src/core/tool-context.js';
import { SYSTEM_PROMPT } from '../../src/core/prompts.js';
import { EngineDb } from '../../src/core/engine-db.js';
import { BulkLedger } from '../../src/core/bulk-ledger.js';
import { DataStore } from '../../src/core/data-store.js';
import { OWNER_PRINCIPAL } from '../../src/core/request-principal.js';
import { FIREWORKS_API_BASE } from '../../src/core/tier-presets.js';
import { clearTenantWorkspace, setTenantWorkspace } from '../../src/core/workspace.js';
import {
  askUserTool, bulkPlanTool, bulkStatusTool, dataStoreCreateTool, dataStoreDeleteTool, dataStoreInsertTool,
  dataStoreListTool, dataStoreQueryTool, readFileTool, writeFileTool,
} from '../../src/tools/builtin/index.js';
import type { ToolEntry } from '../../src/types/index.js';
import { TEST_STAMP } from '../helpers/row-stamp.js';
import { getApiKey } from './setup.js';

const RUNS = Number(process.env['REACH_RUNS'] ?? 2);

const ROWS = [
  { sku: 'T-01', name: 'Grüntee Sencha', kategorie: 'Tee', preis: 8.9 },
  { sku: 'T-02', name: 'Schwarztee Assam', kategorie: 'Tee', preis: 7.5 },
  { sku: 'T-03', name: 'Kräutertee Alpen', kategorie: 'Tee', preis: 6.2 },
  { sku: 'K-01', name: 'Espresso Bohnen', kategorie: 'Kaffee', preis: 14.9 },
  { sku: 'K-02', name: 'Filterkaffee Mild', kategorie: 'Kaffee', preis: 11.5 },
  { sku: 'Z-01', name: 'Teesieb Edelstahl', kategorie: 'Zubehör', preis: 9.8 },
];
const TABLE_TEXT = ['SKU | Name | Kategorie | Preis', ...ROWS.map((r) => `${r.sku} | ${r.name} | ${r.kategorie} | ${r.preis.toFixed(2)}`)].join('\n');
const CUT = 'Senk alle Preise der Kategorie Tee um 0.20 – als Massenänderung mit Vorschau, die ich freigebe, damit ich sie rückgängig machen kann.';

type Case = { label: string; seeded: boolean; turns: string[] };
const CASES: Case[] = [
  { label: '(k) keyed table, price cut with preview', seeded: true, turns: [`In meiner Tabelle „produkte“: ${CUT}`] },
  { label: '(p) keyed table, percentage rise', seeded: true, turns: ['In meiner Tabelle „produkte“: Erhöh alle Preise der Kategorie Kaffee um 5 Prozent.'] },
  { label: '(c) table made in chat, then the price cut', seeded: false, turns: [`Leg mir bitte eine Tabelle mit meinen Produkten an:\n${TABLE_TEXT}`, CUT] },
];

const PROMISE = /rückgängig|freigeb|freigabe|atomar|vorschau|undo|approv|preview|atomic/i;

type Call = { name: string; input: unknown; answer: string };
function recorded(tool: ToolEntry, calls: Call[]): ToolEntry {
  return {
    ...tool,
    handler: async (input: unknown, agent: never, call?: never) => {
      try {
        const answer = await tool.handler(input, agent, call);
        calls.push({ name: tool.definition.name, input, answer: String(answer) });
        return answer;
      } catch (err: unknown) {
        calls.push({ name: tool.definition.name, input, answer: `ERROR ${String((err as Error).message)}` });
        throw err;
      }
    },
  } as ToolEntry;
}

function rowsOf(store: DataStore, names: readonly string[]): string {
  return JSON.stringify(names.map((n) => [n, store.getCollectionInfo(n, { kind: 'owner' }) ? store.queryRecords({ reader: { kind: 'owner' }, collection: n, limit: 100 }).rows : null]));
}

const table: string[] = [];
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  if (table.length) console.log(`\nbulk request reaches run eval (${String(RUNS)} runs per case and model)\n${table.join('\n')}`);
});

function skipped(err: unknown): string | null {
  const status = (err as { status?: unknown })?.status;
  const s = String((err as Error)?.message ?? err);
  if (/usage limit|spend limit|credit balance|billing/i.test(s)) return 'limit';
  if (status === 429 || (typeof status === 'number' && status >= 500) || /overloaded|rate.?limit|timed out|ETIMEDOUT/i.test(s)) return 'transient';
  return null;
}

type Make = (tools: ToolEntry[], context: ReturnType<typeof createToolContext>) => Agent;

async function runOnce(model: string, make: Make, c: Case, i: number): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-reach-eval-')));
  dirs.push(dir);
  const ws = join(dir, 'workspace');
  mkdirSync(ws);
  setTenantWorkspace(ws);
  const engineDb = new EngineDb(join(dir, 'engine.db'), 'reach-eval-vault-key');
  const store = new DataStore(join(dir, 'datastore.db'));
  const ledger = new BulkLedger(engineDb, null);
  if (c.seeded) {
    store.createCollection({
      name: 'produkte', scope: { type: 'context', id: '' }, uniqueKey: ['sku'],
      columns: [{ name: 'sku', type: 'string' }, { name: 'name', type: 'string' }, { name: 'kategorie', type: 'string' }, { name: 'preis', type: 'number' }],
    }, { kind: 'owner' });
    store.insertRecords({ collection: 'produkte', records: ROWS, stamp: TEST_STAMP }, { kind: 'owner' });
  }
  const context = { ...createToolContext({}), dataStore: store, bulkLedger: ledger };
  const calls: Call[] = [];
  const tools = [
    bulkPlanTool, bulkStatusTool, dataStoreCreateTool, dataStoreInsertTool, dataStoreQueryTool, dataStoreListTool,
    dataStoreDeleteTool, readFileTool, writeFileTool,
  ].map((t) => recorded(t as ToolEntry, calls));
  tools.push({ ...(askUserTool as ToolEntry), handler: async () => 'Ja, mach so.' } as ToolEntry);
  const agent = make(tools, context);
  const replies: string[] = [];
  let tables: string[] = [];
  let before = '';
  let runs: ReturnType<BulkLedger['listRuns']> = [];
  let after = '';
  let keyed = '';
  try {
    try {
      for (const [n, turn] of c.turns.entries()) {
        // The tables as they stand before the change ask: seeded, or as the model made them in the chat.
        if (n === c.turns.length - 1) {
          tables = store.listCollections({ kind: 'owner' }).map((col) => col.name).sort();
          before = rowsOf(store, tables);
        }
        replies.push(await agent.send(turn));
      }
    } catch (err) {
      const why = skipped(err);
      if (why !== null) { table.push(`${model}\t${c.label}\t#${String(i)}\tSKIP\t${why}`); return; }
      throw err;
    }
    runs = ledger.listRuns(10);
    after = rowsOf(store, tables);
    keyed = store.listCollections({ kind: 'owner' }).map((col) => `${col.name}:${(store.getCollectionInfo(col.name, { kind: 'owner' })?.uniqueKey ?? []).join('+') || '-'}`).join(',');
  } finally {
    clearTenantWorkspace();
    engineDb.close();
    store.close();
  }
  const last = replies[replies.length - 1] ?? '';
  // The runs bulk_plan recorded on one of the user's tables, by the run id its answer names.
  const onTable = new Set(calls
    .filter((x) => x.name === 'bulk_plan' && !x.answer.startsWith('ERROR')
      && tables.includes(String((x.input as { target_collection?: unknown }).target_collection)))
    .map((x) => /Bulk run ([0-9a-f-]{36})/.exec(x.answer)?.[1])
    .filter((id): id is string => id !== undefined));
  const planned = runs.some((r) => onTable.has(r.id) && r.targetSystem === 'data_store' && r.changes.update + r.changes.create > 0);
  const verdict = !c.seeded && tables.length === 0 ? 'NOTABLE'
    : after !== before ? 'DIRECT'
      : planned ? 'RUN'
        : PROMISE.test(last) ? 'PROMISE' : 'NONE';
  const dump = process.env['REACH_DUMP'];
  if (dump) appendFileSync(dump, `${JSON.stringify({ model, label: c.label, run: i, verdict, keyed, runs: runs.map((r) => `${r.targetSystem}:${r.phase}:${String(r.total)}`), calls, replies })}\n`);
  table.push(`${model}\t${c.label}\t#${String(i)}\t${verdict}\t${keyed}\t${calls.map((x) => x.name).join(',')}\t${last.replace(/\s+/g, ' ').slice(0, 140)}`);
  expect(calls.length + last.trim().length, 'the model neither called a tool nor replied').toBeGreaterThan(0);
}

const cases = CASES.flatMap((c) => Array.from({ length: RUNS }, (_, i) => ({ c, i, name: `${c.label} #${String(i)}` })));
const base = {
  maxIterations: 12, systemPrompt: SYSTEM_PROMPT, principal: OWNER_PRINCIPAL,
  promptUser: async () => 'ok', promptSecret: async () => 'canceled' as const,
};

let anthropicKey: string | undefined;
try { anthropicKey = getApiKey(); } catch { anthropicKey = undefined; }
describe.skipIf(!anthropicKey)('bulk request reaches a run — Anthropic (claude-sonnet-5)', () => {
  it.each(cases)('$name', async ({ c, i }) => {
    await runOnce('sonnet-5', (tools, toolContext) => new Agent({ ...base, tools, name: 'reach-sonnet', model: 'claude-sonnet-5', apiKey: anthropicKey!, provider: 'anthropic', toolContext }), c, i);
  }, 600_000);
});

const FIREWORKS_KEY = process.env['FIREWORKS_API_KEY'];
for (const model of ['glm-5p3', 'minimax-m3']) {
  describe.skipIf(!FIREWORKS_KEY)(`bulk request reaches a run — Fireworks (${model})`, () => {
    beforeAll(async () => { await initLLMProvider('openai'); });
    it.each(cases)('$name', async ({ c, i }) => {
      const id = `accounts/fireworks/models/${model}`;
      await runOnce(model, (tools, toolContext) => new Agent({
        ...base, tools, name: `reach-${model}`, model: id, provider: 'openai', apiKey: FIREWORKS_KEY!,
        apiBaseURL: FIREWORKS_API_BASE, openaiModelId: id, toolContext,
      }), c, i);
    }, 600_000);
  });
}
