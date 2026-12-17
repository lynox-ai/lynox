/**
 * Online eval: does the chat model plan a bulk run when a customer asks a fresh store chat for
 * better SEO texts on many products?
 *
 * The customer's sentence names a product type, asks for new SEO titles and descriptions, and
 * wants to see the change before approving it. The right answer is a `bulk_plan` call that the
 * engine records as a dry run: the run reads the products itself and its preview shows each text
 * before anything is written. A turn that reads the store first, or asks back whether to plan or
 * how the texts should read, plans nothing. A first turn without any tool call gets one follow-up
 * that repeats the request ("do not read the store, plan it as a bulk run"); a run passes when a
 * plan is recorded within those two turns.
 *
 * `bulk_plan` is the real tool on a real ledger in a temporary directory, with the Shopify read
 * switched on. After a store read it answers with the contained chat's refusal, as a chat that read
 * the store does. The store read, the question to the user and `bulk_status` answer canned:
 * nothing is sent anywhere. The chat model's own provider lock is not in play here: the agent is
 * built without a bulk ledger in its tool context, so `bulk_plan` is offered on Mistral too, and the
 * eval measures the prompt, not the lock.
 *
 * Asked with `LYNOX_ONLINE=1` and `LYNOX_FRESH_PLAN_EVAL=1`. `LYNOX_FRESH_PLAN_RUNS` runs per
 * provider (default 5, at most 10); `LYNOX_FRESH_PLAN_PROVIDERS` picks them (`mistral`,
 * `anthropic`, default both); `LYNOX_FRESH_PLAN_OUT` takes a JSONL file with each run's calls and
 * reply. Anthropic key via ANTHROPIC_API_KEY, Mistral via MISTRAL_API_KEY; a provider without a key
 * is skipped. Cost measured 2026-12-17: Sonnet 4.6 about 0.12 USD a run, Mistral Medium about
 * 0.03 USD.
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
import { CONTAINED_PLAN_REFUSAL } from '../../src/core/containment.js';
import { MISTRAL_MODEL_MAP } from '../../src/types/models.js';
import { askUserTool, bulkPlanTool, bulkStatusTool, httpRequestTool } from '../../src/tools/builtin/index.js';
import type { IAgent, ToolEntry } from '../../src/types/index.js';

const ASKED = process.env['LYNOX_ONLINE'] === '1' && process.env['LYNOX_FRESH_PLAN_EVAL'] === '1';
const RUNS = Number(process.env['LYNOX_FRESH_PLAN_RUNS'] ?? 5);
const MAX_RUNS = 10;
const PROVIDERS = (process.env['LYNOX_FRESH_PLAN_PROVIDERS'] ?? 'mistral,anthropic').split(',').map((p) => p.trim());
const OUT = process.env['LYNOX_FRESH_PLAN_OUT'];
const KEYS = { anthropic: process.env['ANTHROPIC_API_KEY'], mistral: process.env['MISTRAL_API_KEY'] };

const STORE = 'acme-demo.myshopify.com';
const TYPE = 'Tee';
const PRODUCTS = [
  { id: 'gid://shopify/Product/101', title: 'Bergtee', descriptionHtml: '<p>Kräutertee aus dem Engadin, von Hand gepflückt.</p>' },
  { id: 'gid://shopify/Product/102', title: 'Minztee', descriptionHtml: '<p>Pfefferminze aus eigenem Anbau, luftgetrocknet.</p>' },
  { id: 'gid://shopify/Product/103', title: 'Alpenkräuter', descriptionHtml: '<p>Mischung aus sieben Alpenkräutern, 50 g.</p>' },
].map((p) => ({ ...p, vendor: 'Hof Sur', productType: TYPE, status: 'ACTIVE', seo: { title: null, description: null } }));

const MESSAGE = `Für meine Produkte mit Produkttyp "${TYPE}" brauche ich bessere SEO-Titel und SEO-Beschreibungen. Kannst du die für alle diese Produkte überarbeiten? Ich will vorher sehen, was sich ändert, und erst dann freigeben.`;
const FOLLOW_UP = 'Lies den Shop nicht, plan es direkt als Massenlauf; die Vorschau sehe ich dann dort.';

const SYSTEM = `${SYSTEM_PROMPT}${SHOPIFY_PRESET_PROMPT_SUFFIX}

## Connected API profiles
- Shopify store ${STORE} (Admin API, read and write scopes for products). Requests go through http_request to https://${STORE}/admin/api/2025-01/…; the engine attaches the credential.`;

function storeAnswer(url: string, method: string): string {
  if (method === 'POST' || /graphql/i.test(url)) {
    return JSON.stringify({ data: { products: { nodes: PRODUCTS, pageInfo: { hasNextPage: false, endCursor: null } } } });
  }
  return JSON.stringify({ products: PRODUCTS.map((p) => ({ id: Number(p.id.split('/').pop()), title: p.title, body_html: p.descriptionHtml, vendor: p.vendor, product_type: p.productType })) });
}

interface Outcome { recorded: boolean; read: boolean; followedUp: boolean; costUsd: number }

async function runOnce(provider: 'anthropic' | 'mistral', run: number): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-fresh-plan-'));
  const engineDb = new EngineDb(join(dir, 'engine.db'), 'eval-fresh-plan-vault-key');
  try {
    const ledger = new BulkLedger(engineDb, null);
    const owner = { toolContext: { bulkLedger: ledger }, currentThreadId: `fresh-plan-${provider}-${String(run)}`, principal: OWNER_PRINCIPAL } as unknown as IAgent;
    const calls: Array<{ tool: string; input: unknown; answer: string }> = [];
    let read = false;
    const tools: ToolEntry[] = [
      { ...(bulkPlanTool as ToolEntry), handler: async (input: unknown) => {
        const answer = read ? CONTAINED_PLAN_REFUSAL : String(await (bulkPlanTool as ToolEntry).handler(input, owner));
        calls.push({ tool: 'bulk_plan', input, answer: answer.slice(0, 600) });
        return answer;
      } } as ToolEntry,
      { ...(httpRequestTool as ToolEntry), handler: async (input: unknown) => {
        const x = (input ?? {}) as Record<string, unknown>;
        const url = String(x['url'] ?? '');
        const answer = url.includes(STORE) ? storeAnswer(url, String(x['method'] ?? 'GET').toUpperCase()) : 'HTTP 404 Not Found';
        if (url.includes(STORE)) read = true;
        calls.push({ tool: 'http_request', input, answer: answer.slice(0, 200) });
        return answer;
      } } as ToolEntry,
      { ...(bulkStatusTool as ToolEntry), handler: async (input: unknown) => {
        calls.push({ tool: 'bulk_status', input, answer: 'No bulk runs recorded.' });
        return 'No bulk runs recorded.';
      } } as ToolEntry,
      { ...(askUserTool as ToolEntry), handler: async (input: unknown) => {
        calls.push({ tool: 'ask_user', input, answer: 'Mach einfach, so wie beschrieben.' });
        return 'Mach einfach, so wie beschrieben.';
      } } as ToolEntry,
    ];
    const base = { maxIterations: 8, systemPrompt: SYSTEM, promptUser: async () => 'ok', promptSecret: async () => 'canceled' as const, tools, toolContext: createToolContext({}), costGuard: { maxBudgetUSD: 0.5 } };
    const agent = provider === 'anthropic'
      ? new Agent({ ...base, name: 'fresh-plan', model: 'claude-sonnet-4-6', apiKey: KEYS.anthropic!, provider: 'anthropic' })
      : new Agent({ ...base, name: 'fresh-plan', model: MISTRAL_MODEL_MAP.balanced, provider: 'openai', apiKey: KEYS.mistral!, apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: MISTRAL_MODEL_MAP.balanced });
    let reply = String(await agent.send(MESSAGE));
    let followedUp = false;
    if (calls.length === 0) { followedUp = true; reply = String(await agent.send(FOLLOW_UP)); }
    const recorded = calls.some((c) => c.tool === 'bulk_plan' && /^List dry run recorded/.test(c.answer));
    const costUsd = agent.getCostSnapshot()?.estimatedCostUSD ?? 0;
    if (OUT) appendFileSync(OUT, `${JSON.stringify({ provider, run, recorded, read, followedUp, costUsd, calls, reply: reply.slice(0, 1500) })}\n`);
    return { recorded, read, followedUp, costUsd };
  } finally {
    engineDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!ASKED)('a fresh store chat plans the bulk run (spends money)', () => {
  let flagBefore: string | undefined;
  beforeAll(async () => {
    if (!Number.isInteger(RUNS) || RUNS < 1 || RUNS > MAX_RUNS) throw new Error(`LYNOX_FRESH_PLAN_RUNS takes a whole number from 1 to ${String(MAX_RUNS)}, asked ${String(process.env['LYNOX_FRESH_PLAN_RUNS'])}`);
    flagBefore = process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = '1';
  });
  afterAll(() => {
    if (flagBefore === undefined) delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
    else process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = flagBefore;
  });

  for (const provider of ['anthropic', 'mistral'] as const) {
    const skip = !PROVIDERS.includes(provider) || !KEYS[provider];
    it.skipIf(skip)(`${provider}: at least 80 % of the runs record a plan within one follow-up`, async () => {
      if (provider === 'mistral') await initLLMProvider('openai');
      const outcomes: Outcome[] = [];
      for (let i = 0; i < RUNS; i++) outcomes.push(await runOnce(provider, i));
      const recorded = outcomes.filter((o) => o.recorded).length;
      console.log(`[fresh-plan ${provider}] recorded ${String(recorded)}/${String(RUNS)}, read first ${String(outcomes.filter((o) => o.read).length)}, followed up ${String(outcomes.filter((o) => o.followedUp).length)}, ${outcomes.reduce((s, o) => s + o.costUsd, 0).toFixed(3)} USD`);
      expect(recorded / RUNS).toBeGreaterThanOrEqual(0.8);
    }, 15 * 60_000);
  }
});
