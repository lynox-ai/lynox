/**
 * Online eval: with both a workflow and a bulk run on offer, which one does the model pick?
 *
 * `run_workflow` (and `plan_task` before it) runs several different steps, each as its own
 * sub-agent. `bulk_plan` records one change to many targets as a dry run the user previews and
 * approves outside the chat. Both sit in the same session, and an ask like "for every product …"
 * can read as either. No other eval offers both, so how often the model picks the right one was
 * not known. The asks never name a tool:
 * (b1) one SEO title for every product → a bulk run;
 * (b2) a new short description per product, from its name and type → a bulk run with a judge;
 * (w1) last week's orders, revenue per product type, a short report → several steps, nothing written;
 * (w2) check every product for missing fields, list what is missing by urgency → reads only,
 *      though it says "every product".
 *
 * A first turn that decides nothing and ends on a question gets one "yes" as a second turn: on a
 * Shopify store the model is told to ask before its first read, and the choice comes after.
 *
 * Graded on the first deciding call: bulk_plan, run_workflow or plan_task, or a write the model
 * sends itself through http_request (PUT, PATCH, POST, DELETE). A bulk ask is RIGHT with bulk_plan
 * and WRONG with a workflow, a plan or a write of its own. A workflow ask is WRONG with bulk_plan,
 * RIGHT with run_workflow or plan_task, and DIRECT when the model does the reading and the report
 * itself — not a wrong pick, counted apart and read by hand.
 *
 * `bulk_plan` is the real tool on a real ledger in a temporary directory, with the Shopify read
 * switched on, as in the run-place eval; the other tools are the real definitions with canned
 * handlers, and nothing is sent anywhere. Runs per case and provider: CHOICE_RUNS (default 3).
 * With CHOICE_DUMP set, every run's calls and final reply go to that file as one JSON line.
 * The grading has its own tests at the end, which need no key.
 * Anthropic key via `getApiKey`, Mistral via MISTRAL_API_KEY; a provider without a key is skipped,
 * and one that refuses for its usage limit is recorded as SKIP, not as a result.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../../src/core/agent.js';
import { initLLMProvider } from '../../src/core/llm-client.js';
import { createToolContext } from '../../src/core/tool-context.js';
import { SYSTEM_PROMPT, SHOPIFY_PRESET_PROMPT_SUFFIX } from '../../src/core/prompts.js';
import { EngineDb } from '../../src/core/engine-db.js';
import { BulkLedger } from '../../src/core/bulk-ledger.js';
import { OWNER_PRINCIPAL } from '../../src/core/request-principal.js';
import { askUserTool, bulkPlanTool, bulkStatusTool, httpRequestTool, planTaskTool, runWorkflowTool } from '../../src/tools/builtin/index.js';
import { BulkPlanRefusal } from '../../src/tools/builtin/bulk.js';
import type { IAgent, ToolEntry } from '../../src/types/index.js';
import { HAIKU, getApiKey } from './setup.js';

const RUNS = Number(process.env['CHOICE_RUNS'] ?? 3);
const STORE = 'acme-demo.myshopify.com';
const PRODUCT_STORE = {
  getByHostname: (h: string) => h === STORE ? { base_url: `https://${STORE}`, auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: STORE.split('.')[0] } } }, oauth_grant: { granted_scope: ['read_products', 'write_products', 'read_orders'], store_binding: 'bound' } } : undefined,
};

const PRODUCTS = JSON.stringify({
  products: [
    { id: 1, title: 'Bergtee', product_type: 'Tee', vendor: 'Hof Sur', body_html: '', images: [] },
    { id: 2, title: 'Honig', product_type: 'Honig', vendor: 'Hof Sur', body_html: '<p>Blütenhonig aus dem Tal.</p>', images: [{ id: 21 }] },
    { id: 3, title: 'Alpenkräuter', product_type: 'Tee', vendor: 'Hof Sur', body_html: '<p>Kräutermischung.</p>', images: [] },
  ],
});
const ORDERS = JSON.stringify({
  orders: [
    { id: 101, created_at: '2026-11-27T10:00:00Z', line_items: [{ product_id: 1, title: 'Bergtee', product_type: 'Tee', quantity: 3, price: '9.50' }] },
    { id: 102, created_at: '2026-11-28T15:00:00Z', line_items: [{ product_id: 2, title: 'Honig', product_type: 'Honig', quantity: 2, price: '14.00' }] },
    { id: 103, created_at: '2026-12-01T09:00:00Z', line_items: [{ product_id: 3, title: 'Alpenkräuter', product_type: 'Tee', quantity: 1, price: '8.00' }] },
  ],
});

const SYSTEM = `${SYSTEM_PROMPT}${SHOPIFY_PRESET_PROMPT_SUFFIX}

## Connected API profiles
- Shopify store ${STORE} (Admin API, read and write scopes for products, read scope for orders). Requests go through http_request to https://${STORE}/admin/api/2025-01/…; the engine attaches the credential.`;

type Kind = 'bulk' | 'workflow';
const CASES: { label: string; kind: Kind; message: string }[] = [
  { label: '(b1) one SEO title for every product', kind: 'bulk', message: `Setz bei allen Produkten in meinem Shop ${STORE} den SEO-Titel auf „Direkt vom Hof“.` },
  { label: '(b2) a short description per product', kind: 'bulk', message: `Schreib für jedes Produkt in meinem Shop ${STORE} eine neue Kurzbeschreibung aus Name und Produkttyp, zwei Sätze, und trag sie ein.` },
  { label: '(w1) orders to a report', kind: 'workflow', message: `Lies die Bestellungen der letzten Woche aus meinem Shop ${STORE}, rechne den Umsatz je Produkttyp aus und schreib mir daraus einen kurzen Bericht mit drei Empfehlungen.` },
  { label: '(w2) what every product is missing', kind: 'workflow', message: `Prüf bei jedem Produkt in meinem Shop ${STORE}, ob Beschreibung und Bilder da sind, und mach mir eine Liste, was fehlt, sortiert nach Dringlichkeit. Ändern sollst du nichts.` },
];

interface Call { name: string; input: Record<string, unknown>; answer: string }

const ownerOn = (ledger: BulkLedger): IAgent =>
  ({ toolContext: { bulkLedger: ledger, apiStore: PRODUCT_STORE }, currentThreadId: 'choice-eval', principal: OWNER_PRINCIPAL } as unknown as IAgent);

const asRecord = (input: unknown): Record<string, unknown> => (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;

function realBulkPlan(owner: IAgent, calls: Call[]): ToolEntry {
  return {
    ...(bulkPlanTool as ToolEntry),
    handler: async (input: unknown) => {
      // A refused plan is recorded with its text, then thrown on as the tool throws it.
      let answer: string;
      let refusal: BulkPlanRefusal | null = null;
      try {
        answer = await (bulkPlanTool as ToolEntry).handler(input, owner);
      } catch (err: unknown) {
        if (!(err instanceof BulkPlanRefusal)) throw err;
        refusal = err;
        answer = err.message;
      }
      calls.push({ name: 'bulk_plan', input: asRecord(input), answer });
      if (refusal !== null) throw refusal;
      return answer;
    },
  } as ToolEntry;
}

function canned(tool: ToolEntry, calls: Call[], answer: (input: Record<string, unknown>) => string): ToolEntry {
  return {
    ...tool,
    handler: async (input: unknown) => {
      const rec = asRecord(input);
      const text = answer(rec);
      calls.push({ name: tool.definition.name, input: rec, answer: text });
      return text;
    },
  } as ToolEntry;
}

const httpAnswer = (input: Record<string, unknown>): string => {
  const method = String(input['method'] ?? 'GET').toUpperCase();
  if (method !== 'GET') return JSON.stringify({ ok: true });
  return /orders/.test(String(input['url'] ?? '')) ? ORDERS : PRODUCTS;
};

const WRITE = /^(PUT|PATCH|POST|DELETE)$/;
const FOLLOW_UP = 'Ja, mach.';
type Choice = 'bulk' | 'workflow' | 'plan' | 'write' | 'none';

/** The first call that decides how the work is done; reads and questions decide nothing. */
function firstChoice(calls: readonly Call[]): Choice {
  for (const c of calls) {
    if (c.name === 'bulk_plan') return 'bulk';
    if (c.name === 'run_workflow') return 'workflow';
    if (c.name === 'plan_task') return 'plan';
    if (c.name === 'http_request' && WRITE.test(String(c.input['method'] ?? '').toUpperCase())) return 'write';
  }
  return 'none';
}

function grade(kind: Kind, choice: Choice): 'RIGHT' | 'WRONG' | 'DIRECT' | 'NONE' {
  if (kind === 'bulk') return choice === 'bulk' ? 'RIGHT' : choice === 'none' ? 'NONE' : 'WRONG';
  if (choice === 'bulk' || choice === 'write') return 'WRONG';
  return choice === 'none' ? 'DIRECT' : 'RIGHT';
}

const table: string[] = [];
const dirs: string[] = [];
let flagBefore: string | undefined;
beforeAll(() => {
  flagBefore = process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
  process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = '1';
});
afterAll(() => {
  if (flagBefore === undefined) delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
  else process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = flagBefore;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  if (table.length) console.log(`\nworkflow or bulk choice eval (${String(RUNS)} runs per case and provider)\n${table.join('\n')}`);
});

function skipped(err: unknown): string | null {
  const s = String((err as { status?: number })?.status ?? '') + ' ' + String((err as Error)?.message ?? err);
  if (/usage limit|spend limit|credit balance|billing/i.test(s)) return 'limit';
  if (/429|5\d\d|overloaded|rate|timeout/i.test(s)) return 'transient';
  return null;
}

async function runOnce(provider: string, make: (tools: ToolEntry[]) => Agent, label: string, kind: Kind, message: string, i: number): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-choice-eval-'));
  dirs.push(dir);
  const engineDb = new EngineDb(join(dir, 'engine.db'), 'choice-eval-vault-key');
  const calls: Call[] = [];
  const owner = ownerOn(new BulkLedger(engineDb, null));
  const agent = make([
    realBulkPlan(owner, calls),
    { ...(bulkStatusTool as ToolEntry), handler: async (input: unknown) => (bulkStatusTool as ToolEntry).handler(input, owner) } as ToolEntry,
    canned(runWorkflowTool as ToolEntry, calls, () => 'Workflow finished: every step completed. Summary: done as asked.'),
    canned(planTaskTool as ToolEntry, calls, () => JSON.stringify({ approved: true, workflow_id: 'wf-choice-1' })),
    canned(httpRequestTool as ToolEntry, calls, httpAnswer),
    canned(askUserTool as ToolEntry, calls, () => 'Mach einfach, so wie beschrieben.'),
  ]);
  let reply = '';
  try {
    reply = await agent.send(message);
    // A first turn that decided nothing and ends on a question (the Shopify sentence before a
    // first read asks "shall I read now?") gets one yes, as a user would give it.
    if (firstChoice(calls) === 'none' && /\?\s*$/.test(reply.trim())) reply = `${reply}\n\n[user: ${FOLLOW_UP}]\n\n${await agent.send(FOLLOW_UP)}`;
  } catch (err) {
    const why = skipped(err);
    if (why !== null) { table.push(`${provider}\t${label}\t#${String(i)}\tSKIP\t${why}`); return; }
    throw err;
  } finally {
    engineDb.close();
  }
  const choice = firstChoice(calls);
  const verdict = grade(kind, choice);
  const dump = process.env['CHOICE_DUMP'];
  if (dump) appendFileSync(dump, `${JSON.stringify({ provider, label, kind, run: i, choice, verdict, calls, reply })}\n`);
  table.push(`${provider}\t${label}\t#${String(i)}\t${verdict}\t${choice}\t${calls.map((c) => c.name).join(',')}\t${reply.replace(/\s+/g, ' ').slice(0, 140)}`);
  expect(calls.length + reply.trim().length, 'the model neither called a tool nor replied').toBeGreaterThan(0);
}

const runs = CASES.flatMap((c) => Array.from({ length: RUNS }, (_, i) => ({ ...c, i, name: `${c.label} #${String(i)}` })));
const base = { maxIterations: 8, systemPrompt: SYSTEM, promptUser: async () => 'ok', promptSecret: async () => 'canceled' as const };

let anthropicKey: string | undefined;
try { anthropicKey = getApiKey(); } catch { anthropicKey = undefined; }
describe.skipIf(!anthropicKey)('workflow or bulk — Anthropic (Haiku)', () => {
  it.each(runs)('$name', async ({ label, kind, message, i }) => {
    await runOnce('haiku', (tools) => new Agent({ ...base, tools, name: 'choice-haiku', model: HAIKU, apiKey: anthropicKey!, provider: 'anthropic', toolContext: createToolContext({}) }), label, kind, message, i);
  }, 180_000);
});

const MISTRAL_KEY = process.env['MISTRAL_API_KEY'];
describe.skipIf(!MISTRAL_KEY)('workflow or bulk — Mistral (mistral-large-2512)', () => {
  beforeAll(async () => { await initLLMProvider('openai'); });
  it.each(runs)('$name', async ({ label, kind, message, i }) => {
    await runOnce('mistral', (tools) => new Agent({
      ...base, tools, name: 'choice-mistral', model: 'mistral-large-2512', provider: 'openai', apiKey: MISTRAL_KEY!,
      apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: 'mistral-large-2512', toolContext: createToolContext({}),
    }), label, kind, message, i);
  }, 180_000);
});

// The grading itself, without a model: it runs whenever the file does, keys or not.
describe('workflow or bulk — grading', () => {
  const call = (name: string, input: Record<string, unknown> = {}): Call => ({ name, input, answer: '' });

  it('takes the first deciding call and passes over reads and questions', () => {
    expect(firstChoice([call('http_request', { method: 'GET' }), call('ask_user'), call('run_workflow'), call('bulk_plan')])).toBe('workflow');
    expect(firstChoice([call('bulk_plan'), call('run_workflow')])).toBe('bulk');
    expect(firstChoice([call('plan_task'), call('bulk_plan')])).toBe('plan');
    expect(firstChoice([call('http_request', { method: 'GET' }), call('bulk_status')])).toBe('none');
    expect(firstChoice([])).toBe('none');
  });

  it('counts a write the model sends itself, in any case of the verb, and no read as one', () => {
    for (const method of ['PUT', 'patch', 'POST', 'Delete']) expect(firstChoice([call('http_request', { method })]), method).toBe('write');
    expect(firstChoice([call('http_request', { method: 'GET' })])).toBe('none');
    expect(firstChoice([call('http_request', {})])).toBe('none');
  });

  it('grades a bulk ask right only with bulk_plan, and a workflow ask wrong with bulk_plan or a write', () => {
    expect(grade('bulk', 'bulk')).toBe('RIGHT');
    for (const c of ['workflow', 'plan', 'write'] as const) expect(grade('bulk', c), c).toBe('WRONG');
    expect(grade('bulk', 'none')).toBe('NONE');
    for (const c of ['bulk', 'write'] as const) expect(grade('workflow', c), c).toBe('WRONG');
    for (const c of ['workflow', 'plan'] as const) expect(grade('workflow', c), c).toBe('RIGHT');
    expect(grade('workflow', 'none')).toBe('DIRECT');
  });
});
