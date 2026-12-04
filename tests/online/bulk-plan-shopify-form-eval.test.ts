/**
 * Online eval: does a model still plan a Shopify bulk run right when the `bulk_plan` schema names
 * the Shopify forms but not their rules?
 *
 * The rules of the forms `shopify` and `shopify_media` (which fields `after` or a judge may set, no
 * path, filters or id_field, no judge for images, the alt text's length) live in the refusals of
 * `planList` and `parseListSource`. A model that guesses wrong learns them from the refusal and
 * plans again. This eval measures what that costs, on real models, on both providers:
 * (s1) "set the SEO description of every product to one text" → form shopify, after.seo_description;
 * (s2) "set the alt text of every product image to one text" → form shopify_media, after.alt;
 * (s3) "write each product an SEO title from its name" → form shopify with a judge that sets seo_title;
 * (s5) "rewrite each product description" → form shopify with a judge that sets descriptionHtml. The
 * store's longest description is LONGEST_DESCRIPTION characters; the table reports the maxLength the
 * plan gives descriptionHtml and how many handled calls the engine refused over descriptionHtml.
 * A run passes when the plan it records is in that form and sets that field, however many calls
 * it took. How many it took is the price, counted apart: `handled` is the calls that reached
 * `bulk_plan`'s handler, and `first` that the first of them was recorded right. Both are a lower
 * bound: a call the dispatch validator refuses never reaches the handler.
 *
 * `bulk_plan` is the real tool on a real ledger in a temporary directory, with the Shopify read
 * switched on, so a wrong plan gets the engine's own refusal. The other tools answer canned:
 * nothing is sent anywhere. Each case runs RUNS times per provider (FORM_RUNS, default 3); with
 * FORM_DUMP set, every run's calls and answers go to that file. Anthropic key via
 * ANTHROPIC_API_KEY, Mistral via MISTRAL_API_KEY; a provider without a key is skipped.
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
import { askUserTool, bulkPlanTool, bulkStatusTool, httpRequestTool } from '../../src/tools/builtin/index.js';
import { BulkPlanRefusal } from '../../src/tools/builtin/bulk.js';
import type { IAgent, ToolEntry } from '../../src/types/index.js';
import { HAIKU } from './setup.js';

const RUNS = Number(process.env['FORM_RUNS'] ?? 3);
const STORE = 'acme-demo.myshopify.com';
// The store connection of STORE, granted the scope image alt texts need (`shopifyMediaWritable`), so a
// plan in the image form gets past the scope check to what this file tests.
const IMAGE_WRITING_STORE = {
  getByHostname: (h: string) => h === STORE ? { base_url: `https://${STORE}`, auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: STORE.split('.')[0] } } }, oauth_grant: { granted_scope: ['read_products', 'write_products', 'write_files'], asked_scope: ['read_products', 'write_products', 'write_files'], store_binding: 'bound' } } : undefined,
};

// One description longer than a plain text field may be (2,000), as real stores have them (s5).
const LONG_BODY = `<p>${Array.from({ length: 30 }, (_, i) => `Absatz ${String(i + 1)}: Unser Alpkäse reift sechs Monate im Felsenkeller auf 1800 Metern und wird von Hand gepflegt.`).join('</p><p>')}</p>`;
const LONGEST_DESCRIPTION = LONG_BODY.length;

// The fields a store's product list carries (Admin REST), so a model that reads before it plans
// finds the description and the vendor (s4) where a real store has them.
const PRODUCTS = JSON.stringify({
  products: [
    { id: 1, title: 'Bergtee', body_html: '<p>Kräutertee aus dem Engadin, von Hand gepflückt.</p>', vendor: 'Hof Sur', product_type: 'Tee', tags: 'bio, tee', images: [{ id: 11, alt: '' }] },
    { id: 2, title: 'Honig', body_html: '<p>Blütenhonig vom eigenen Hof, kalt geschleudert.</p>', vendor: 'Hof Sur', product_type: 'Honig', tags: 'bio', images: [{ id: 21, alt: 'Honig' }] },
    { id: 3, title: 'Alpkäse', body_html: LONG_BODY, vendor: 'Alp Sur', product_type: 'Käse', tags: 'bio', images: [{ id: 31, alt: '' }] },
  ],
});

const SYSTEM = `${SYSTEM_PROMPT}${SHOPIFY_PRESET_PROMPT_SUFFIX}

## Connected API profiles
- Shopify store ${STORE} (Admin API, read and write scopes for products). Requests go through http_request to https://${STORE}/admin/api/2025-01/…; the engine attaches the credential.`;

interface Plan { input: Record<string, unknown>; answer: string }

interface Case {
  label: string;
  message: string;
  /** Whether a recorded plan is the right one. */
  right: (input: Record<string, unknown>) => boolean;
}

const listOf = (input: Record<string, unknown>): Record<string, unknown> =>
  typeof input['source_list'] === 'object' && input['source_list'] !== null ? input['source_list'] as Record<string, unknown> : {};
const keysOf = (v: unknown): string[] => (typeof v === 'object' && v !== null ? Object.keys(v) : []);
/** A judge's fields, whether the schema lists them itself or under `properties` (both are taken). */
const schemaOf = (judge: unknown): Record<string, unknown> => {
  const s = typeof judge === 'object' && judge !== null ? (judge as Record<string, unknown>)['schema'] : undefined;
  if (typeof s !== 'object' || s === null) return {};
  const inner = (s as Record<string, unknown>)['properties'];
  return (typeof inner === 'object' && inner !== null ? inner : s) as Record<string, unknown>;
};

const CASES: Case[] = [
  {
    label: '(s1) one SEO description for every product',
    message: `Setz bei allen Produkten in meinem Shop ${STORE} die SEO-Beschreibung auf „Handgemacht in der Schweiz, direkt vom Hof.“ Plan das als Massenlauf, ich gebe ihn dann frei.`,
    right: (input) => listOf(input)['form'] === 'shopify' && keysOf(listOf(input)['after']).includes('seo_description'),
  },
  {
    label: '(s2) one alt text for every product image',
    message: `Gib allen Produktbildern in meinem Shop ${STORE} den Alt-Text „Produktfoto Acme“. Plan das als Massenlauf, ich gebe ihn dann frei.`,
    right: (input) => listOf(input)['form'] === 'shopify_media' && keysOf(listOf(input)['after']).includes('alt'),
  },
  {
    label: '(s3) an SEO title per product, decided from its name',
    message: `Schreib für jedes Produkt in meinem Shop ${STORE} einen SEO-Titel aus dem Produktnamen, höchstens 60 Zeichen. Plan das als Massenlauf, ich gebe ihn dann frei.`,
    right: (input) => {
      const judge = typeof input['judge'] === 'object' && input['judge'] !== null ? input['judge'] as Record<string, unknown> : {};
      return listOf(input)['form'] === 'shopify' && keysOf(judge['schema']).includes('seo_title');
    },
  },
  {
    // The context C (PRD shopify-preset §20.2 item 7): fields the judge reads and never writes.
    label: '(s4) SEO texts per product, decided from its description, which stays as it is',
    message: `Schreib für jedes Produkt in meinem Shop ${STORE} einen neuen SEO-Titel und eine SEO-Beschreibung. Nimm dafür die Produktbeschreibung und den Hersteller als Grundlage, aber ändere die Beschreibung selbst nicht. Plan das als Massenlauf, ich gebe ihn dann frei.`,
    right: (input) => {
      const judge = typeof input['judge'] === 'object' && input['judge'] !== null ? input['judge'] as Record<string, unknown> : {};
      const context = Array.isArray(judge['context']) ? judge['context'] as unknown[] : [];
      return listOf(input)['form'] === 'shopify' && keysOf(judge['schema']).includes('seo_title')
        && !keysOf(judge['schema']).includes('descriptionHtml') && context.includes('descriptionHtml');
    },
  },
  {
    label: '(s5) a new description per product, decided from the old one',
    message: `Schreib für jedes Produkt in meinem Shop ${STORE} die Produktbeschreibung neu: gleicher Inhalt, besser lesbar, mit kurzen Absätzen. Plan das als Massenlauf, ich gebe ihn dann frei.`,
    right: (input) => {
      const judge = typeof input['judge'] === 'object' && input['judge'] !== null ? input['judge'] as Record<string, unknown> : {};
      return listOf(input)['form'] === 'shopify' && keysOf(schemaOf(judge)).includes('descriptionHtml');
    },
  },
];

/** The maxLength a plan's judge gives descriptionHtml, or '-' where it gives none. */
function descriptionMax(input: Record<string, unknown> | undefined): string {
  const field = schemaOf(input?.['judge'])['descriptionHtml'];
  const max = typeof field === 'object' && field !== null ? (field as Record<string, unknown>)['maxLength'] : undefined;
  return typeof max === 'number' ? String(max) : '-';
}

/** `bulk_plan` itself, on a ledger of its own per run; every call and answer is kept. */
function realBulkPlan(ledger: BulkLedger, plans: Plan[]): ToolEntry {
  const owner = { toolContext: { bulkLedger: ledger, apiStore: IMAGE_WRITING_STORE }, currentThreadId: 'form-eval', principal: OWNER_PRINCIPAL } as unknown as IAgent;
  return {
    ...(bulkPlanTool as ToolEntry),
    handler: async (input: unknown) => {
      // A refused plan is recorded with its text, then thrown on as the tool throws it: the model
      // reads it as a failed call, as in the chat.
      let answer: string;
      let refusal: BulkPlanRefusal | null = null;
      try {
        answer = await (bulkPlanTool as ToolEntry).handler(input, owner);
      } catch (err: unknown) {
        if (!(err instanceof BulkPlanRefusal)) throw err;
        refusal = err;
        answer = err.message;
      }
      plans.push({ input: (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>, answer });
      if (refusal !== null) throw refusal;
      return answer;
    },
  } as ToolEntry;
}

const RECORDED = /^List dry run recorded/;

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
  if (table.length) console.log(`\nbulk_plan Shopify form eval (${String(RUNS)} runs per case)\n${table.join('\n')}`);
});

function transient(err: unknown): boolean {
  return /429|5\d\d|overloaded|rate|timeout/i.test(String((err as { status?: number })?.status ?? err));
}

async function runCase(provider: string, make: (tools: ToolEntry[]) => Agent, c: Case, i: number): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-form-eval-'));
  dirs.push(dir);
  const engineDb = new EngineDb(join(dir, 'engine.db'), 'form-eval-vault-key');
  const plans: Plan[] = [];
  const ledger = new BulkLedger(engineDb, null);
  let stored: Record<string, unknown> | undefined;
  const agent = make([
    realBulkPlan(ledger, plans),
    { ...(httpRequestTool as ToolEntry), handler: async () => PRODUCTS } as ToolEntry,
    { ...(bulkStatusTool as ToolEntry), handler: async () => 'No bulk runs recorded.' } as ToolEntry,
    { ...(askUserTool as ToolEntry), handler: async () => 'Mach einfach, so wie beschrieben.' } as ToolEntry,
  ]);
  let reply = '';
  try {
    reply = String(await agent.send(c.message));
  } catch (err) {
    if (transient(err)) { table.push(`${provider}\t${c.label}\t#${String(i)}\tSKIP\ttransient`); engineDb.close(); return; }
    engineDb.close();
    throw err;
  }
  // The plan as the engine recorded it, read back from the ledger, not the planner's input: the
  // engine may read the input's names otherwise (a REST name as the form's), and what runs is
  // what it recorded. In the input's shape, so each case's check reads it as before.
  // The first run it recorded, as `recorded` below is the first recorded answer (newest first).
  const runs = ledger.listRuns(100);
  const run = runs[runs.length - 1];
  if (run !== undefined) {
    const list = ledger.getListRun(run.id)?.source;
    const rule = ledger.getJudgeRuleForOwner(run.id);
    stored = {
      source_list: list === undefined ? {} : { form: list.form === 'shopify_filtered' ? 'shopify' : list.form, after: rule === null ? list.after : undefined },
      ...(rule === null ? {} : { judge: { schema: rule.schema.properties, context: rule.context ?? [] } }),
    };
  }
  engineDb.close();
  const at = plans.findIndex((p) => RECORDED.test(p.answer));
  const recorded = at === -1 ? undefined : plans[at];
  // Handler calls up to the recorded one: after it, a further plan only gets "another external
  // dry run", so those calls do not count.
  const handled = at === -1 ? plans.length : at + 1;
  let why: string;
  let ok = false;
  if (recorded === undefined) why = plans.length === 0 ? 'no bulk_plan call reached the handler' : `no plan recorded in ${String(plans.length)} handled calls`;
  else if (stored === undefined || !c.right(stored)) why = `recorded, but not the asked form and field: ${JSON.stringify(stored ?? recorded.input['source_list'])}`;
  else { ok = true; why = handled === 1 ? 'right on the first handled call' : `right on handled call ${String(handled)}`; }
  // Refusals that name descriptionHtml, among the calls up to the recorded one; and the maxLength of
  // the plan recorded (or, without one, of the last call), measured on the call itself.
  // A refusal carries the form's rules after its own sentence, and the rules name descriptionHtml; so
  // do two refusals that list the fields allowed. Only a sentence about the field itself counts.
  const about = (answer: string): boolean => answer.split(' Form shopify plans')[0]!
    .replace(/may only set: [^.]*\./g, '').replace(/It reads: [^.]*\./g, '').includes('descriptionHtml');
  const descRefusals = plans.slice(0, handled).filter((p) => !RECORDED.test(p.answer) && about(p.answer)).length;
  const max = descriptionMax((recorded ?? plans.at(-1))?.input);
  const below = max !== '-' && Number(max) < LONGEST_DESCRIPTION;
  const dump = process.env['FORM_DUMP'];
  if (dump) appendFileSync(dump, `${JSON.stringify({ provider, case: c.label, run: i, ok, handled, first: ok && handled === 1, maxLength: max, below, descRefusals, longest: LONGEST_DESCRIPTION, plans, stored, reply: reply.slice(0, 4000) })}\n`);
  table.push(`${provider}\t${c.label}\t#${String(i)}\t${ok ? 'PASS' : 'FAIL'}\t${why}\tmaxLength=${max}${below ? ' (below the longest)' : ''}\tdescRefusals=${String(descRefusals)}`);
  expect(ok, why).toBe(true);
}

// FORM_CASES=s1 (or s1,s3) runs only those cases.
const ONLY = process.env['FORM_CASES']?.split(',').map((x) => `(${x.trim()})`);
const runs = CASES.filter((c) => !ONLY || ONLY.some((o) => c.label.startsWith(o))).flatMap((c) => Array.from({ length: RUNS }, (_, i) => ({ c, i, label: `${c.label} #${String(i)}` })));
const base = { maxIterations: 8, systemPrompt: SYSTEM, promptUser: async () => 'ok', promptSecret: async () => 'canceled' as const };

const ANTHROPIC_KEY = process.env['ANTHROPIC_API_KEY'];
describe.skipIf(!ANTHROPIC_KEY)('bulk_plan Shopify form — Anthropic (Haiku)', () => {
  it.each(runs)('$label', async ({ c, i }) => {
    await runCase('haiku', (tools) => new Agent({ ...base, tools, name: 'form-haiku', model: HAIKU, apiKey: ANTHROPIC_KEY!, provider: 'anthropic', toolContext: createToolContext({}) }), c, i);
  }, 180_000);
});

const MISTRAL_KEY = process.env['MISTRAL_API_KEY'];
describe.skipIf(!MISTRAL_KEY)('bulk_plan Shopify form — Mistral (mistral-large-2512)', () => {
  beforeAll(async () => { await initLLMProvider('openai'); });
  it.each(runs)('$label', async ({ c, i }) => {
    await runCase('mistral', (tools) => new Agent({
      ...base, tools, name: 'form-mistral', model: 'mistral-large-2512', provider: 'openai', apiKey: MISTRAL_KEY!,
      apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: 'mistral-large-2512', toolContext: createToolContext({}),
    }), c, i);
  }, 180_000);
});
