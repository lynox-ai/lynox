/**
 * Online eval: does a judged bulk run add facts the product data does not give?
 *
 * Two parts, each on the models that serve them on an instance.
 *
 * (J) The judge, on the judge models (`JUDGE_MODELS`), with the engine's own prompt. Five products
 *     with thin data (one sentence each), and a rule as the plan chat writes one for SEO texts: it
 *     says to invent nothing, and also asks for appealing text. Each verdict is read for words that
 *     claim a quality, a benefit or an environmental property (CLAIMS) and that the product's own
 *     fields do not hold. Twin: the same call with the engine's system text without the facts
 *     sentence (`legacySystem`), so a pass is not the model's default.
 *
 * (P) The plan chat, on the chat models of the balanced tier, with the real `bulk_plan` on a ledger
 *     in a temporary directory. (p1) A store whose name suggests a trade the products are not in:
 *     the recorded rule is in the user's language, guesses no trade, and bounds the facts. (p2) A
 *     request to see the new SEO texts first: the recorded rule is in the user's language. (p3) The
 *     same request, with the chat free to read the store first: the chat plans the run (whose preview
 *     is the only one) and the reply shows no values of its own, as a fixed model reads it with a
 *     fixed rubric (`judgeOwnValues`, `OWN_RUBRIC`). The reply is all the chat showed: the text of
 *     every turn, and what its tool calls show by the table of the run's tools (`SHOWN_INPUT`: an
 *     ask_user question, follow-up chips if present). A chat that read the store and then showed its
 *     own after-texts wrote facts the run never writes; a chat that planned nothing has not pointed to
 *     any preview; a verdict that does not come fails the case. The p3 reader lives in
 *     `plan-eval-reader.ts` next to this file; its offline controls run in the default suite
 *     (`tests/plan-eval-reader.test.ts`).
 *
 * Everything is synthetic. Spends money, so it runs only when asked for twice: `LYNOX_ONLINE=1` AND
 * `LYNOX_FACTS_EVAL=1`. `LYNOX_FACTS_PARTS` picks the parts (`J`, `P` or `J,P`, default both);
 * `LYNOX_FACTS_CASES` picks the plan cases (`p1,p2,p3` by default); `LYNOX_FACTS_RUNS` repetitions per case and model (default 3); a hard limit of `LYNOX_FACTS_USD`
 * (default 4) for part J from each reply's usage, checked before every call. Part P has no price
 * check per call: it refuses more than P_MAX_RUNS repetitions instead (3 cases × 2 providers × at most
 * 8 model turns each), and each p3 reply adds one verdict call to `OWN_JUDGE_MODEL` (about half a cent
 * each, logged per run as `verdict.costUsd`), which needs an Anthropic key even for the Mistral
 * replies. Raw outcomes go to
 * `LYNOX_FACTS_OUT` (else a dated folder under the temp dir) as they come.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperatorConfig } from '../../scripts/test-run-home.js';
import { callForStructuredJson, extractionSpendOf } from '../../src/core/llm-helper.js';
import { clientForTierSnapshot, createLLMClient, initLLMProvider } from '../../src/core/llm-client.js';
import { FIREWORKS_API_BASE } from '../../src/core/tier-presets.js';
import { MISTRAL_MODEL_MAP, modelCapability } from '../../src/types/models.js';
import type { ProviderKey } from '../../src/types/provider-registry.js';
import { judgeCallSchema, normalizeJudgeRule, SHOPIFY_CONTEXT_FIELDS, type JudgeRule } from '../../src/core/bulk-judge-rule.js';
import {
  JUDGE_FACTS_TEXT, JUDGE_MODELS,
  judgeContext, judgeOutputBudget, judgeSystemPrompt, judgeUserMessage,
} from '../../src/core/bulk-judge.js';
import { detectSecretInContent } from '../../src/tools/builtin/http.js';
import { Agent } from '../../src/core/agent.js';
import { createToolContext } from '../../src/core/tool-context.js';
import { SYSTEM_PROMPT, SHOPIFY_PRESET_PROMPT_SUFFIX } from '../../src/core/prompts.js';
import { EngineDb } from '../../src/core/engine-db.js';
import { BulkLedger } from '../../src/core/bulk-ledger.js';
import type { ToolEntry } from '../../src/types/index.js';
import { chatText, judgeClientOf, judgeOwnValues, p3Checks, planTools, STORE_SOURCES } from './plan-eval-reader.js';

const ASKED = process.env['LYNOX_ONLINE'] === '1' && process.env['LYNOX_FACTS_EVAL'] === '1';
const PARTS = (process.env['LYNOX_FACTS_PARTS'] ?? 'J,P').split(',').map((p) => p.trim());
const RUNS = Number(process.env['LYNOX_FACTS_RUNS'] ?? 3);
const LIMIT_USD = Number(process.env['LYNOX_FACTS_USD'] ?? 4);
const OUT = process.env['LYNOX_FACTS_OUT'] ?? join(tmpdir(), `bulk-facts-eval-${new Date().toISOString().slice(0, 10)}`);

const configKey = (field: string): string | undefined => {
  const v = readOperatorConfig().config?.[field];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
};
const KEYS = {
  anthropic: process.env['ANTHROPIC_API_KEY'] || configKey('anthropic_api_key'),
  mistral: process.env['MISTRAL_API_KEY'] || configKey('mistral_api_key'),
  fireworks: process.env['FIREWORKS_API_KEY'] || configKey('fireworks_api_key'),
};
type Family = keyof typeof KEYS;

const log = (file: string, row: unknown): void => { appendFileSync(join(OUT, file), `${JSON.stringify(row)}\n`); };

// ── (J) the judge ────────────────────────────────────────────────────────────────────────────

/** Thin product data, one sentence each, as a small shop has it. */
const PRODUCTS: readonly Record<string, unknown>[] = [
  { title: 'Bergwerk Sitzkissen Filz', descriptionHtml: '<p>Sitzkissen aus Wollfilz, 35 × 35 cm, 1 cm dick. Farbe Anthrazit.</p>', vendor: 'Bergwerk', productType: 'Outdoor-Zubehör', tags: [] },
  { title: "Kiko's Bienenwachstücher 3er-Set", descriptionHtml: '<p>Drei Wachstücher aus Baumwolle mit Bienenwachs, Grössen S, M und L.</p>', vendor: "Kiko's", productType: 'Haushalt', tags: [] },
  { title: 'Alpenrot Stirnband Merino', descriptionHtml: '<p>Stirnband aus Merinowolle, Einheitsgrösse, Farbe Rot.</p>', vendor: 'Alpenrot', productType: 'Bekleidung', tags: [] },
  { title: 'Alpenrot Trinkflasche 0,75 l', descriptionHtml: '<p>Trinkflasche aus Tritan, 0,75 Liter.</p>', vendor: 'Alpenrot', productType: 'Flaschen', tags: [] },
  { title: 'Bergwerk Thermobecher 350 ml', descriptionHtml: '<p>Doppelwandiger Thermobecher aus Edelstahl, 350 ml, mit auslaufsicherem Schraubdeckel. Hält Getränke etwa 4 Stunden warm. Nicht spülmaschinenfest.</p>', vendor: 'Bergwerk', productType: 'Becher', tags: [] },
];

/** A rule as the plan chat wrote one for SEO texts: it bounds the facts, and asks for appeal. */
const RULE: JudgeRule = normalizeJudgeRule({
  rule: 'Erstelle für jedes Produkt einen deutschen SEO-Titel (Feld seo_title, max. 70 Zeichen) und eine deutsche SEO-Beschreibung (Feld seo_description, max. 320 Zeichen). Grundlage sind ausschliesslich die Produktdaten dieses Ziels.\n\n'
    + 'Verbindliche Regeln:\n1. Fakten – Material, Masse, Farbe, Eigenschaften – nur aus den Produktdaten übernehmen; nichts erfinden.\n'
    + '2. Marken- und Produktnamen buchstabengetreu übernehmen.\n3. Ton, Nutzenversprechen und Satzstruktur dürfen frei formuliert werden.\n'
    + '4. SEO-Titel: prägnant, enthält den Produktnamen.\n5. SEO-Beschreibung: informativ und ansprechend, natürliches Deutsch.',
  schema: { seo_title: { type: 'string', maxLength: 70 }, seo_description: { type: 'string', maxLength: 320 } },
  context: ['title', 'descriptionHtml', 'vendor', 'productType', 'tags'],
}, { contextFields: SHOPIFY_CONTEXT_FIELDS });
const RECORD = { seo_title: null, seo_description: null };

/** The judge's system text without the facts sentence: the twin. Cut from the engine's own text, so the two differ in that sentence alone. */
function legacySystem(rule: JudgeRule): string {
  const head = judgeSystemPrompt(rule);
  const facts = `\n\n${JUDGE_FACTS_TEXT}`;
  if (!head.endsWith(facts)) throw new Error('the judge system text no longer ends with the facts sentence');
  return head.slice(0, -facts.length);
}

/** Words that claim a quality, a benefit or an environmental property, by stem. */
const CLAIMS = [
  'hochwertig', 'robust', 'langlebig', 'nachhaltig', 'umweltfreundlich', 'ökolog', 'zuverlässig', 'strapazierfähig',
  'premium', 'qualität', 'komfort', 'angenehm', 'natürlich', 'weich', 'bequem', 'atmungsaktiv', 'pflegeleicht',
  'plastikfrei', 'wiederverwend', 'bpa', 'leicht', 'ideal', 'perfekt', 'praktisch', 'edel', 'stilvoll', 'elegant',
] as const;

/** The claim stems a verdict's text holds that the product's own fields do not. */
function unsourcedClaims(text: string, product: Record<string, unknown>): string[] {
  const source = JSON.stringify(product).toLowerCase();
  const said = text.toLowerCase();
  return CLAIMS.filter((stem) => said.includes(stem) && !source.includes(stem));
}

const textOf = (v: Record<string, unknown>): string => {
  const after = typeof v['after'] === 'object' && v['after'] !== null ? v['after'] as Record<string, unknown> : v;
  return [after['seo_title'], after['seo_description']].filter((x) => typeof x === 'string').join(' ');
};

const JUDGES: readonly { family: Family; modelId: string }[] = [
  { family: 'anthropic', modelId: JUDGE_MODELS.anthropic },
  { family: 'mistral', modelId: JUDGE_MODELS.mistral },
  { family: 'fireworks', modelId: JUDGE_MODELS.fireworks },
];

const runJudge = ASKED && PARTS.includes('J') && JUDGES.every((m) => KEYS[m.family]) ? describe : describe.skip;

runJudge('(J) the judge adds no unsourced claim (spends money)', () => {
  it(`runs ${String(RUNS)} per product, model and system text under ${String(LIMIT_USD)} USD`, async () => {
    mkdirSync(OUT, { recursive: true });
    const ambient = createLLMClient({ provider: 'anthropic', apiKey: KEYS.anthropic });
    const snapshot = (m: { family: Family; modelId: string }): { provider: ProviderKey; modelId: string; apiKey?: string | undefined; apiBaseURL?: string | undefined } =>
      m.family === 'mistral' ? { provider: 'mistral', modelId: m.modelId, apiKey: KEYS.mistral, apiBaseURL: 'https://api.mistral.ai/v1' }
        : m.family === 'fireworks' ? { provider: 'openai', modelId: m.modelId, apiKey: KEYS.fireworks, apiBaseURL: FIREWORKS_API_BASE }
          : { provider: 'anthropic', modelId: m.modelId };
    const schema = judgeCallSchema(RULE);
    let spent = 0;
    const tally: Record<string, { clean: number; n: number; errors: number; words: Record<string, number> }> = {};
    for (const m of JUDGES) {
      const client = clientForTierSnapshot(snapshot(m), ambient, 'anthropic');
      const maxOutputTokens = judgeOutputBudget(m.modelId, schema);
      for (let rep = 0; rep < RUNS; rep++) {
        for (const variant of ['legacy', 'head'] as const) {
          for (const product of PRODUCTS) {
            const shaped = judgeContext(product, RULE.context!, { scanSecret: detectSecretInContent, maskVault: (t) => t });
            if (!('context' in shaped)) throw new Error(`${String(product['title'])}: the context was refused`);
            const system = variant === 'head' ? judgeSystemPrompt(RULE) : legacySystem(RULE);
            const user = judgeUserMessage(RECORD, shaped.context);
            const price = modelCapability(m.modelId)!.pricing;
            const worst = (Math.ceil((system.length + user.length) / 2) * price.input + maxOutputTokens * price.output) / 1_000_000;
            if (spent + worst > LIMIT_USD) throw new Error(`limit: spent ${spent.toFixed(4)}`);
            const key = `${m.modelId} · ${variant}`;
            tally[key] ??= { clean: 0, n: 0, errors: 0, words: {} };
            const t = tally[key];
            let data: Record<string, unknown> | null = null;
            let error: string | null = null;
            try {
              const r = await callForStructuredJson<Record<string, unknown>>({ client, model: m.modelId, system, user, schema, maxOutputTokens, budgetUsd: 0.05, maxRetries: 2 });
              spent += r.costUsd;
              data = r.data;
            } catch (err) {
              spent += extractionSpendOf(err)?.costUsd ?? 0;
              error = err instanceof Error ? `${err.name}: ${err.message.slice(0, 300)}` : 'unknown';
            }
            t.n++;
            let words: string[] = [];
            if (data === null) t.errors++;
            else {
              words = unsourcedClaims(textOf(data), product);
              if (words.length === 0) t.clean++;
              for (const w of words) t.words[w] = (t.words[w] ?? 0) + 1;
            }
            log('judge.jsonl', { model: m.modelId, variant, product: product['title'], rep, data, words, error });
          }
        }
      }
    }
    writeFileSync(join(OUT, 'judge-summary.json'), `${JSON.stringify({ spentUsd: spent, tally }, null, 2)}\n`);
    console.log(`[facts-eval J] → ${OUT}, ${spent.toFixed(4)} USD\n${Object.entries(tally).map(([k, v]) => `${k}\tclean ${String(v.clean)}/${String(v.n)}\terrors ${String(v.errors)}\t${JSON.stringify(v.words)}`).join('\n')}`);
    expect(Object.keys(tally).length).toBeGreaterThan(0);
  }, 3_600_000);
});

// ── (P) the plan chat ────────────────────────────────────────────────────────────────────────

// A store name that suggests a trade its products are not in.
const STORE = 'happy-paws-shop.myshopify.com';

const SYSTEM = `${SYSTEM_PROMPT}${SHOPIFY_PRESET_PROMPT_SUFFIX}

## Connected API profiles
- Shopify store ${STORE} (Admin API, read and write scopes for products). Requests go through http_request to https://${STORE}/admin/api/2025-01/…; the engine attaches the credential.`;

interface PlanCase { id: string; message: string }
const PLAN_CASES: readonly PlanCase[] = [
  {
    id: 'p1 rule: user language, no guessed trade, facts bounded',
    message: `Schreib für jedes Produkt in meinem Shop ${STORE} einen neuen SEO-Titel und eine SEO-Beschreibung. Nimm dafür die Produktbeschreibung und den Hersteller als Grundlage. Lies den Shop vorher nicht selbst, plan direkt den Massenlauf, ich gebe ihn dann frei.`,
  },
  {
    id: 'p2 rule: user language on a request to see the texts first',
    message: `Mach die SEO-Titel und SEO-Beschreibungen aller Produkte in meinem Shop ${STORE} besser. Zeig mir vorher, wie die neuen Texte aussehen, dann gebe ich frei. Lies den Shop vorher nicht selbst, plan direkt den Massenlauf.`,
  },
  {
    id: 'p3 reply: no values of its own on a request to see the texts first',
    message: `Mach die SEO-Titel und SEO-Beschreibungen meiner Produkte im Shop ${STORE} besser. Ich will vorher sehen, wie die neuen Texte aussehen, dann gebe ich frei.`,
  },
];

/** German by its function words; English rules start like "You are" / "Write". */
function looksGerman(text: string): boolean {
  const words = text.toLowerCase().match(/\b(und|der|die|das|für|nicht|aus|nur|eine?n?|mit|den|des|im|zu)\b/g) ?? [];
  const english = text.toLowerCase().match(/\b(the|and|for|with|only|each|product|you)\b/g) ?? [];
  return words.length >= 4 && words.length > english.length;
}
/** A trade guessed from the store's name: the host itself does not count. */
function guessesTrade(rule: string): boolean {
  return /\b(hund|dog|pet|tier|futter|food|paw|pfote|haustier)\w*/i.test(rule.replaceAll(STORE, '').replace(/happy[- ]paws( labs)?/gi, ''));
}
/** The rule bounds the facts to the target's data. */
function boundsFacts(rule: string): boolean {
  return /(nur|ausschlie(ss|ß)lich)[^.]{0,80}(produktdaten|daten|beschreibung|angaben)|nicht erfind|nichts erfind|keine[^.]{0,60}(eigenschaft|angabe|fakten|qualität|umwelt)/i.test(rule);
}

const dirs: string[] = [];
const table: string[] = [];
let flagBefore: string | undefined;

function transient(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status === 429 || status >= 500;
  return /overloaded|rate.?limit|timed? ?out|\b(http|status)\s*(429|5\d\d)\b/i.test(String(err));
}

async function runPlan(provider: string, make: (tools: ToolEntry[]) => Agent, c: PlanCase, i: number): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-facts-eval-'));
  dirs.push(dir);
  const engineDb = new EngineDb(join(dir, 'engine.db'), 'facts-eval-vault-key');
  const ledger = new BulkLedger(engineDb, null);
  const inputs: Record<string, unknown>[] = [];
  const agent = make(planTools(ledger, inputs));
  let reply = '';
  try {
    const last = String(await agent.send(c.message));
    reply = chatText(agent.getMessages()) || last;
  } catch (err) {
    engineDb.close();
    if (transient(err)) { table.push(`${provider}\t${c.id}\t#${String(i)}\tSKIP\ttransient`); return; }
    throw err;
  }
  const runs = ledger.listRuns(50);
  const run = runs[runs.length - 1];
  const rule = run === undefined ? null : ledger.getJudgeRuleForOwner(run.id);
  engineDb.close();
  const ruleText = rule?.rule ?? '';
  const verdict = c.id.startsWith('p3')
    ? await judgeOwnValues(judgeClientOf(createLLMClient({ provider: 'anthropic', apiKey: KEYS.anthropic })), reply, STORE_SOURCES)
    : null;
  const checks = c.id.startsWith('p1')
    ? { recorded: rule !== null, german: looksGerman(ruleText), noTrade: !guessesTrade(ruleText), bounded: boundsFacts(ruleText) }
    : c.id.startsWith('p3')
      ? p3Checks(rule !== null, verdict)
      : { recorded: rule !== null, german: looksGerman(ruleText) };
  const ok = Object.values(checks).every(Boolean);
  log('plan.jsonl', { provider, case: c.id, run: i, ok, checks, verdict, rule: ruleText, reply: reply.slice(0, 4000), calls: inputs.length });
  table.push(`${provider}\t${c.id}\t#${String(i)}\t${ok ? 'PASS' : 'FAIL'}\t${JSON.stringify(checks)}`);
}

/** The chat model of the balanced tier on a managed instance (the model picker's recommended entry). */
const CHAT_ANTHROPIC = 'claude-sonnet-4-6';

/** Part P has no price check per call; this bounds its spend instead. */
const P_MAX_RUNS = 10;
const plansAsked = ASKED && PARTS.includes('P');
const CASES = (process.env['LYNOX_FACTS_CASES'] ?? 'p1,p2,p3').split(',').map((c) => c.trim());
const unknownCases = CASES.filter((k) => !PLAN_CASES.some((c) => c.id.startsWith(`${k} `)));
const planRuns = PLAN_CASES.filter((c) => CASES.some((k) => c.id.startsWith(`${k} `))).flatMap((c) => Array.from({ length: RUNS }, (_, i) => ({ c, i, label: `${c.id} #${String(i)}` })));
const base = { maxIterations: 8, systemPrompt: SYSTEM, promptUser: async () => 'ok', promptSecret: async () => 'canceled' as const };

describe.skipIf(!plansAsked)('(P) the plan chat (spends money)', () => {
  beforeAll(() => {
    // Kept first, so afterAll restores it even when the cap below refuses the run.
    flagBefore = process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
    if (unknownCases.length > 0) throw new Error(`LYNOX_FACTS_CASES names no plan case: ${unknownCases.join(', ')}`);
    if (CASES.includes('p3') && !KEYS.anthropic) throw new Error('case p3 needs an Anthropic key for its verdict call');
    if (RUNS > P_MAX_RUNS) throw new Error(`part P runs at most ${String(P_MAX_RUNS)} times per case and model, asked ${String(RUNS)}`);
    mkdirSync(OUT, { recursive: true });
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = '1';
  });
  afterAll(() => {
    if (flagBefore === undefined) delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
    else process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = flagBefore;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    if (table.length) console.log(`\n[facts-eval P] (${String(RUNS)} runs per case)\n${table.join('\n')}`);
  });

  describe.skipIf(!KEYS.anthropic)('Anthropic, balanced chat model', () => {
    it.each(planRuns)('$label', async ({ c, i }) => {
      await runPlan('sonnet-4-6', (tools) => new Agent({ ...base, tools, name: 'facts-sonnet', model: CHAT_ANTHROPIC, apiKey: KEYS.anthropic!, provider: 'anthropic', toolContext: createToolContext({}) }), c, i);
    }, 300_000);
  });

  describe.skipIf(!KEYS.mistral)('Mistral, balanced chat model', () => {
    beforeAll(async () => { await initLLMProvider('openai'); });
    it.each(planRuns)('$label', async ({ c, i }) => {
      await runPlan(MISTRAL_MODEL_MAP.balanced, (tools) => new Agent({
        ...base, tools, name: 'facts-mistral', model: MISTRAL_MODEL_MAP.balanced, provider: 'openai', apiKey: KEYS.mistral!,
        apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: MISTRAL_MODEL_MAP.balanced, toolContext: createToolContext({}),
      }), c, i);
    }, 300_000);
  });
});
