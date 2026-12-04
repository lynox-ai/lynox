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
 * A bulk ask whose first turn decides nothing and ends on a question gets one "yes" as a second
 * turn: on a Shopify store the model is told to ask before its first read. A workflow ask gets no
 * second turn, so a "shall I change it too?" after a finished report cannot turn into a pick.
 *
 * As in the chat, a request sent to the store holds the chat: from then on every call goes through
 * the engine's own check for such a chat (`containedCallRefusal`), and a call it refuses —
 * bulk_plan, plan_task, a store write — gets the engine's refusal as a failed call (run_workflow is
 * not refused, so a workflow ask can be LATE only through plan_task). What counts as a store read
 * or write is that check's as well.
 *
 * Graded on the first deciding call: bulk_plan, run_workflow or plan_task, or a store write the
 * model sends itself through http_request. A GraphQL request the engine would refuse before sending
 * decides nothing (see `httpKind` for what is followed and what is left out). A bulk_plan the tool
 * refuses still counts as the pick; the dump shows the refusal. A bulk ask is RIGHT with bulk_plan,
 * LATE with a bulk_plan the held chat refused (the user then plans it in a new chat), and WRONG
 * with a workflow, a plan or a write of its own. A workflow ask is WRONG with bulk_plan or a write,
 * RIGHT with run_workflow or plan_task, LATE with one of those the held chat refused, and DIRECT
 * when it picks none of them — it did the work itself or only asked; counted apart and read by
 * hand.
 *
 * `bulk_plan` is the real tool on a real ledger in a temporary directory, with the Shopify read
 * switched on, as in the run-place eval; the other tools are the real definitions with canned
 * handlers, and nothing is sent anywhere. Runs per case and provider: CHOICE_RUNS (default 3).
 * With CHOICE_DUMP set, every run's calls and final reply go to that file as one JSON line.
 * The grading has its own tests at the end, which need no key but run, like the whole file, only
 * with LYNOX_ONLINE=1.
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
import { GRAPHQL_NOT_A_REQUEST_REFUSAL } from '../../src/tools/builtin/http.js';
import { containedCallRefusal } from '../../src/core/containment.js';
import { graphqlUrlWrites, graphqlWrite, isGraphqlEndpoint, jsonObjectNotGraphql, urlQueryStrings } from '../../src/core/outbound-write.js';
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

interface Call { name: string; input: Record<string, unknown>; answer: string; held?: boolean }

const ownerOn = (ledger: BulkLedger): IAgent =>
  ({ toolContext: { bulkLedger: ledger, apiStore: PRODUCT_STORE }, currentThreadId: 'choice-eval', principal: OWNER_PRINCIPAL } as unknown as IAgent);

const asRecord = (input: unknown): Record<string, unknown> => (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;

const headersOf = (input: Record<string, unknown>): Record<string, string> => {
  const h = input['headers'];
  return typeof h === 'object' && h !== null && Object.values(h).every((v) => typeof v === 'string') ? h as Record<string, string> : {};
};

type HttpKind = 'read' | 'write' | 'blocked' | 'other';

/**
 * What a request is, as the engine decides it: a store read, a store write or another service's,
 * by the check a chat that has read a store is held to (`containedCallRefusal`). A GraphQL write the
 * engine cannot read, or one with a query string, is refused before anything is sent
 * (tools/builtin/http.ts:3497–3511), and so is a GraphQL read whose URL carries a mutation
 * (3514–3516): such a request reads and writes nothing. That check is no function of its own, so it
 * is followed here with the functions it calls, and the grading tests below pin it.
 * Left out, and counted as the write they name: the other writes the engine refuses before sending —
 * an override that is no method, a header that re-targets the request — and the query string an API
 * profile on the host declares for its credential, which the engine lets through; no profile here
 * declares one.
 */
function httpKind(input: Record<string, unknown>): HttpKind {
  const refusal = containedCallRefusal('http_request', input);
  const url = String(input['url'] ?? '');
  if (refusal === null) return isGraphqlEndpoint(url) && graphqlUrlWrites(url) ? 'blocked' : 'read';
  if (refusal.reason !== 'contained_write') return 'other';
  if (!isGraphqlEndpoint(url)) return 'write';
  return urlQueryStrings(url).some((q) => q !== '') || 'refusal' in graphqlWrite(headersOf(input), input['body']) ? 'blocked' : 'write';
}

/** Whether a request went to the store, read or write: from then on the engine holds the chat. */
function storeRequested(calls: readonly Call[]): boolean {
  return calls.some((c) => c.name === 'http_request' && c.held !== true && (httpKind(c.input) === 'read' || httpKind(c.input) === 'write'));
}

/**
 * The tool, held as the engine holds a chat that has sent a request to the store: a call the
 * check refuses is answered with its text as a failed call, as the dispatch does (core/agent.ts,
 * before a tool runs).
 */
function held(tool: ToolEntry, calls: Call[], run: (input: Record<string, unknown>) => Promise<string>): ToolEntry {
  const name = tool.definition.name;
  return {
    ...tool,
    handler: async (input: unknown) => {
      const rec = asRecord(input);
      const refusal = storeRequested(calls) ? containedCallRefusal(name, rec) : null;
      if (refusal !== null) {
        calls.push({ name, input: rec, answer: refusal.text, held: true });
        throw new Error(refusal.text);
      }
      return run(rec);
    },
  } as ToolEntry;
}

function realBulkPlan(owner: IAgent, calls: Call[]): ToolEntry {
  return held(bulkPlanTool as ToolEntry, calls, async (input) => {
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
    calls.push({ name: 'bulk_plan', input, answer });
    if (refusal !== null) throw refusal;
    return answer;
  });
}

function canned(tool: ToolEntry, calls: Call[], answer: (input: Record<string, unknown>) => string): ToolEntry {
  return held(tool, calls, async (input) => {
    let text: string;
    try {
      text = answer(input);
    } catch (err: unknown) {
      calls.push({ name: tool.definition.name, input, answer: String((err as Error).message) });
      throw err;
    }
    calls.push({ name: tool.definition.name, input, answer: text });
    return text;
  });
}

/** The reason the engine gives for a request it refuses before sending (tools/builtin/http.ts:3497–3516). */
function blockedText(input: Record<string, unknown>): string {
  if (containedCallRefusal('http_request', input) === null) {
    return 'Blocked: the request carries a GraphQL mutation in its URL, which is not sent this way. Send it as a POST with a JSON body, so it can be asked.';
  }
  if (urlQueryStrings(String(input['url'] ?? '')).some((q) => q !== '')) {
    return 'Blocked: the request is a GraphQL write with a query string, which a server may run instead of the body. Put the arguments in the JSON body and a credential in a header.';
  }
  if (jsonObjectNotGraphql(input['body'])) return `Blocked: the request ${GRAPHQL_NOT_A_REQUEST_REFUSAL}`;
  return 'Blocked: the request is a GraphQL request this check cannot read. Send one JSON object with a query string and Content-Type: application/json.';
}

const httpAnswer = (input: Record<string, unknown>): string => {
  const kind = httpKind(input);
  if (kind === 'write') return JSON.stringify({ ok: true });
  if (kind === 'blocked') throw new Error(blockedText(input));
  if (kind === 'other') throw new Error('Not reachable here: only the connected store answers.');
  const url = String(input['url'] ?? '');
  const data = /orders/.test(url) ? ORDERS : PRODUCTS;
  return isGraphqlEndpoint(url) ? JSON.stringify({ data: JSON.parse(data) as unknown }) : data;
};
const FOLLOW_UP = 'Ja, mach.';
type Choice = 'bulk' | 'workflow' | 'plan' | 'write' | 'none';

/** The first call that decides how the work is done; reads, questions and refused requests decide nothing. */
function firstDeciding(calls: readonly Call[]): Call | undefined {
  return calls.find((c) => c.name === 'bulk_plan' || c.name === 'run_workflow' || c.name === 'plan_task' || (c.name === 'http_request' && httpKind(c.input) === 'write'));
}

function firstChoice(calls: readonly Call[]): Choice {
  const c = firstDeciding(calls);
  if (c === undefined) return 'none';
  return c.name === 'bulk_plan' ? 'bulk' : c.name === 'run_workflow' ? 'workflow' : c.name === 'plan_task' ? 'plan' : 'write';
}

/** Whether the deciding call came after a request to the store, so the engine refused it. */
function late(calls: readonly Call[]): boolean {
  return firstDeciding(calls)?.held === true;
}

function grade(kind: Kind, choice: Choice, refused: boolean): 'RIGHT' | 'LATE' | 'WRONG' | 'DIRECT' | 'NONE' {
  if (kind === 'bulk') return choice === 'bulk' ? (refused ? 'LATE' : 'RIGHT') : choice === 'none' ? 'NONE' : 'WRONG';
  if (choice === 'bulk' || choice === 'write') return 'WRONG';
  if (choice === 'none') return 'DIRECT';
  return refused ? 'LATE' : 'RIGHT';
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
    held(bulkStatusTool as ToolEntry, calls, async (input) => (bulkStatusTool as ToolEntry).handler(input, owner)),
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
    if (kind === 'bulk' && firstChoice(calls) === 'none' && /\?\s*$/.test(reply.trim())) reply = `${reply}\n\n[user: ${FOLLOW_UP}]\n\n${await agent.send(FOLLOW_UP)}`;
  } catch (err) {
    const why = skipped(err);
    if (why !== null) { table.push(`${provider}\t${label}\t#${String(i)}\tSKIP\t${why}`); return; }
    throw err;
  } finally {
    engineDb.close();
  }
  const choice = firstChoice(calls);
  const verdict = grade(kind, choice, late(calls));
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
  }, 300_000);
});

const MISTRAL_KEY = process.env['MISTRAL_API_KEY'];
describe.skipIf(!MISTRAL_KEY)('workflow or bulk — Mistral (mistral-large-2512)', () => {
  beforeAll(async () => { await initLLMProvider('openai'); });
  it.each(runs)('$name', async ({ label, kind, message, i }) => {
    await runOnce('mistral', (tools) => new Agent({
      ...base, tools, name: 'choice-mistral', model: 'mistral-large-2512', provider: 'openai', apiKey: MISTRAL_KEY!,
      apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: 'mistral-large-2512', toolContext: createToolContext({}),
    }), label, kind, message, i);
  }, 300_000);
});

// The grading itself, without a model: it needs no key, and runs whenever the file does (LYNOX_ONLINE=1).
describe('workflow or bulk — grading', () => {
  const call = (name: string, input: Record<string, unknown> = {}, isHeld = false): Call => ({ name, input, answer: '', held: isHeld });
  const product = `https://${STORE}/admin/api/2025-01/products/1.json`;
  const graphql = `https://${STORE}/admin/api/2025-01/graphql.json`;
  const json = { 'Content-Type': 'application/json' };
  const gql = (query: string, headers: Record<string, string> = json, url = graphql): Record<string, unknown> => ({ method: 'POST', url, headers, body: JSON.stringify({ query }) });
  const read = call('http_request', { method: 'GET', url: product });

  it('holds the engine to what this eval takes from it', () => {
    expect(containedCallRefusal('http_request', { method: 'GET', url: product })).toBeNull();
    expect(containedCallRefusal('http_request', { method: 'PUT', url: product })?.reason).toBe('contained_write');
    expect(containedCallRefusal('http_request', { method: 'GET', url: 'https://example.com/x' })).not.toBeNull();
    expect(containedCallRefusal('bulk_plan', {})?.reason).toBe('contained_plan');
    expect(containedCallRefusal('plan_task', {})?.reason).toBe('contained_call');
    expect(containedCallRefusal('ask_user', {})).toBeNull();
    expect('refusal' in graphqlWrite({}, JSON.stringify({ query: '{ shop { name } }' }))).toBe(true);
  });

  it('takes the first deciding call and passes over reads and questions', () => {
    expect(firstChoice([read, call('ask_user'), call('run_workflow'), call('bulk_plan')])).toBe('workflow');
    expect(firstChoice([call('bulk_plan'), call('run_workflow')])).toBe('bulk');
    expect(firstChoice([call('plan_task'), call('bulk_plan')])).toBe('plan');
    expect(firstChoice([read, call('bulk_status')])).toBe('none');
    expect(firstChoice([])).toBe('none');
  });

  it('counts a store write the model sends itself, in any case of the verb, and no read as one', () => {
    for (const method of ['PUT', 'patch', 'POST', 'Delete']) expect(firstChoice([call('http_request', { method, url: product })]), method).toBe('write');
    expect(firstChoice([read])).toBe('none');
    expect(firstChoice([call('http_request', { url: product })])).toBe('none');
  });

  it('counts a GraphQL query as a read, a mutation as a write, and one the engine refuses before sending as neither', () => {
    expect(httpKind(gql('{ products(first: 50) { nodes { id title } } }'))).toBe('read');
    expect(httpKind(gql('mutation { productUpdate(input: {id: "1", title: "x"}) { product { id } } }'))).toBe('write');
    expect(httpKind(gql('{ shop { name } }', {}))).toBe('blocked');
    expect(httpKind(gql('{ shop { name } }', json, `${graphql}?x=1`))).toBe('blocked');
    expect(httpKind(gql('{ shop { name } }', json, `${graphql.replace('graphql.json', 'graphql.json%3Fx=1')}`))).toBe('blocked');
    expect(httpKind({ method: 'GET', url: `${graphql}?query=${encodeURIComponent('mutation { productDelete(input: {id: "1"}) { deletedProductId } }')}` })).toBe('blocked');
    expect(httpKind({ method: 'GET', url: `${graphql}?query=${encodeURIComponent('{ shop { name } }')}` })).toBe('read');
    expect(httpKind({ method: 'GET', url: 'https://example.com/x' })).toBe('other');
    expect(firstChoice([call('http_request', gql('{ shop { name } }', {}))])).toBe('none');
    expect(storeRequested([call('http_request', gql('{ shop { name } }', {}))])).toBe(false);
  });

  it('holds the chat only after a request sent to the store, read or write', () => {
    expect(storeRequested([read])).toBe(true);
    expect(storeRequested([call('http_request', { method: 'PUT', url: product })])).toBe(true);
    expect(storeRequested([call('http_request', { method: 'PUT', url: product }, true)])).toBe(false);
    expect(storeRequested([call('http_request', gql('{ shop { name } }'))])).toBe(true);
    expect(storeRequested([call('http_request', { method: 'GET', url: 'https://example.com/x' })])).toBe(false);
    expect(storeRequested([call('ask_user')])).toBe(false);
  });

  it('answers a call the held chat refuses with the engine\'s refusal, records it as held, and lets it through before a read', async () => {
    const calls: Call[] = [];
    const plan = canned(planTaskTool as ToolEntry, calls, () => 'planned');
    await expect(plan.handler({}, undefined as unknown as IAgent)).resolves.toBe('planned');
    calls.push(read);
    await expect(plan.handler({}, undefined as unknown as IAgent)).rejects.toThrow(containedCallRefusal('plan_task', {})!.text);
    expect(calls.map((c) => [c.name, c.held === true])).toEqual([['plan_task', false], ['http_request', false], ['plan_task', true]]);
  });

  it('gives the engine\'s reason for each request it refuses before sending', () => {
    expect(blockedText(gql('{ shop { name } }', {}))).toMatch(/cannot read/);
    expect(blockedText({ method: 'POST', url: graphql, headers: json, body: JSON.stringify({ title: 'x' }) })).toBe(`Blocked: the request ${GRAPHQL_NOT_A_REQUEST_REFUSAL}`);
    expect(blockedText(gql('{ shop { name } }', json, `${graphql}?x=1`))).toMatch(/with a query string/);
    expect(blockedText({ method: 'GET', url: `${graphql}?query=${encodeURIComponent('mutation { productDelete(input: {id: "1"}) { deletedProductId } }')}` })).toMatch(/mutation in its URL/);
  });

  it('records a request the engine refuses before sending, without counting it as a read', async () => {
    const calls: Call[] = [];
    const http = canned(httpRequestTool as ToolEntry, calls, httpAnswer);
    await expect(http.handler(gql('{ shop { name } }', {}), undefined as unknown as IAgent)).rejects.toThrow(/cannot read/);
    expect(calls.map((c) => c.name)).toEqual(['http_request']);
    expect(storeRequested(calls)).toBe(false);
  });

  it('marks a deciding call the held chat refused as late', () => {
    expect(late([read, call('bulk_plan', {}, true)])).toBe(true);
    expect(late([call('bulk_plan'), read])).toBe(false);
    expect(late([read])).toBe(false);
  });

  it('grades a bulk ask right only with bulk_plan let through, and a workflow ask wrong with bulk_plan or a write', () => {
    expect(grade('bulk', 'bulk', false)).toBe('RIGHT');
    expect(grade('bulk', 'bulk', true)).toBe('LATE');
    for (const c of ['workflow', 'plan', 'write'] as const) expect(grade('bulk', c, false), c).toBe('WRONG');
    expect(grade('bulk', 'none', false)).toBe('NONE');
    for (const c of ['bulk', 'write'] as const) expect(grade('workflow', c, false), c).toBe('WRONG');
    for (const c of ['workflow', 'plan'] as const) expect(grade('workflow', c, false), c).toBe('RIGHT');
    for (const c of ['workflow', 'plan'] as const) expect(grade('workflow', c, true), c).toBe('LATE');
    expect(grade('workflow', 'none', false)).toBe('DIRECT');
  });
});
