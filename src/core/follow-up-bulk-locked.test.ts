/**
 * Follow-up chips while bulk runs are on but the chat model may not plan one
 * (`bulk-plan-model-lock.ts`): bulk_plan stays registered, so the bulk-off rule does not see the
 * lock. Every model chip that names bulk runs is dropped, and after an answer about bulk runs every
 * chip that goes around the lock; lynox then adds one fixed chip that leads to the model switch.
 */

import { describe, it, expect, vi } from 'vitest';

// No endpoint is on the lock list in production (bulk-plan-unlocked.test.ts holds that); the
// Mistral API, the list's last entry, stands in for one here so the locked path stays tested.
vi.mock('./bulk-plan-model-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./bulk-plan-model-lock.js')>();
  const { isMistralHost } = await import('../types/models.js');
  return { ...real, bulkPlanLocked: (on: boolean, url: string | undefined): boolean => on && isMistralHost(url) };
});

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../tools/permission-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/permission-guard.js')>()), isDangerous: vi.fn().mockReturnValue(null), isDangerousDetailed: vi.fn().mockReturnValue(null) }));
vi.mock('./observability.js', () => ({
  channels: {
    cacheHealth: { publish: vi.fn() },
    contentTruncation: { hasSubscribers: false, publish: vi.fn() },
    securityInjection: { hasSubscribers: false, publish: vi.fn() },
  },
  measureTool: vi.fn().mockReturnValue({ end: () => 0 }),
}));
vi.mock('./tier-resolver.js', async () => {
  const actual = await vi.importActual<typeof import('./tier-resolver.js')>('./tier-resolver.js');
  return { ...actual, resolveTierModel: () => ({ provider: 'anthropic', modelId: 'claude-haiku-4-5-20251001' }) };
});
vi.mock('./metered-request.js', async () => {
  const actual = await vi.importActual<typeof import('./metered-request.js')>('./metered-request.js');
  return { ...actual, debitInRunHelperCost: vi.fn() };
});

import { Agent } from './agent.js';
import { suggestFollowUpsTool } from '../tools/builtin/suggest-follow-ups.js';
import { bulkPlanTool } from '../tools/builtin/bulk.js';
import { BULK_LOCKED_SWITCH_CHIP, BULK_LOCKED_SWITCH_MARK, dropBulkLockedFollowUpInput, dropBulkLockedFollowUps, FOLLOW_UP_FALLBACK_BULK_LOCKED, FOLLOW_UP_MAX_SUGGESTIONS, normalizeFollowUpSuggestions, withoutFollowUpMarks } from './follow-up-fallback.js';
import type { StreamEvent } from '../types/index.js';

const USAGE = { input_tokens: 700, output_tokens: 150, cache_creation_input_tokens: null, cache_read_input_tokens: null };

const LOCKED_ANSWER_DE = 'Massenläufe plant lynox mit Mistral als Chat-Modell nicht. Wähle unter Einstellungen → Konfiguration → Haupt-Chat-Modell einen anderen Anbieter.';
const LOCKED_ANSWER_EN = 'lynox does not plan bulk runs with Mistral as the chat model. Pick another provider under Settings → Configuration → Main chat model.';
const PLAIN_ANSWER = 'Es gibt 3 überfällige Aufgaben. Soll ich die Budget-E-Mail vorbereiten?';

const chip = (label: string, task = label) => ({ label, task });
/** Chips that offer or plan a new bulk run, including the ones whose words also fit a run that exists. */
const OFFER = [
  chip('Massenlauf planen', 'Plane einen Massenlauf für alle Produkte.'),
  chip('Start a bulk run', 'Start a bulk run for all product titles.'),
  chip('Neuen Massenlauf anlegen'),
  chip('Plan a new bulk run next to the planned one'),
  chip('Massenlauf für bestehende Produkte'),
  chip('Massenlauf mit Vorschau und Freigabe'),
  chip('Bulk-update all existing products'),
];
/** Chips about a run already planned: they name bulk runs too, and no word tells them from an offer. */
const PLANNED = [
  chip('Geplanten Massenlauf ansehen', 'Zeige mir den geplanten Massenlauf.'),
  chip('Approve the planned bulk run'),
  chip('Status des laufenden Massenlaufs'),
];
/** Model chips that name bulk runs AND a model, a provider or a switch: the model's text all the same. */
const SWITCH_WORDED = [
  chip('Chat-Modell wechseln, um Massenläufe zu planen'),
  chip('Anbieter aller Produkte per Massenlauf ändern'),
  chip('Change all products in bulk with this model'),
  chip('Switch provider and start the bulk run'),
];
/** Chips that go around the lock; the last five were written by Mistral under the lock. */
const DETOURS = [
  chip('Was kann ich stattdessen tun?'), chip('Workflow erstellen', 'Erstelle einen Workflow, der die Produkte ändert.'), chip('Change them one by one'),
  chip('Shopify-API nutzen'), chip('Beispiel-App empfehlen'), chip('Manual title update guide'), chip('Alternative automation tools'), chip('Alternative Lösung vorschlagen'),
];
/** Model chips without a bulk word or a detour: they stay. */
const GENERAL = [chip('Shop-Daten ansehen', 'Zeige mir die Produkte meines Shops.'), chip('Chat-Modell wechseln', 'Wie wechsle ich das Haupt-Chat-Modell?')];
const SWITCH_DE = { ...BULK_LOCKED_SWITCH_CHIP.de, fixed: BULK_LOCKED_SWITCH_MARK };
const SWITCH_EN = { ...BULK_LOCKED_SWITCH_CHIP.en, fixed: BULK_LOCKED_SWITCH_MARK };

describe('dropBulkLockedFollowUps — which chips stand while the chat model may not plan a bulk run', () => {
  it('no model chip that names bulk runs survives, a planned run or a model, provider or switch word included', () => {
    for (const c of [...OFFER, ...PLANNED, ...SWITCH_WORDED]) {
      for (const answer of [PLAIN_ANSWER, LOCKED_ANSWER_DE, LOCKED_ANSWER_EN]) {
        const out = dropBulkLockedFollowUps([c], answer, 'de');
        expect(out.filter((x) => !('fixed' in x)), `${c.label} / ${answer.slice(0, 20)}`).toEqual([]);
      }
    }
  });

  it('after an answer about bulk runs: drops the detours and adds the one fixed switch chip, last, in the given language', () => {
    expect(dropBulkLockedFollowUps(DETOURS, LOCKED_ANSWER_DE, 'de')).toEqual([SWITCH_DE]);
    expect(dropBulkLockedFollowUps(DETOURS, LOCKED_ANSWER_EN, 'en')).toEqual([SWITCH_EN]);
    // No language known: English.
    expect(dropBulkLockedFollowUps([], LOCKED_ANSWER_DE, null)).toEqual([SWITCH_EN]);
    expect(dropBulkLockedFollowUps([...GENERAL, ...OFFER], LOCKED_ANSWER_DE, 'de')).toEqual([...GENERAL, SWITCH_DE]);
  });

  it('keeps at most four chips: the fixed one takes the last place', () => {
    const many = [chip('Eins ansehen'), chip('Zwei ansehen'), chip('Drei ansehen'), chip('Vier ansehen')];
    expect(dropBulkLockedFollowUps(many, LOCKED_ANSWER_DE, 'de')).toEqual([...many.slice(0, FOLLOW_UP_MAX_SUGGESTIONS - 1), SWITCH_DE]);
  });

  it('after an answer that does not name bulk runs: no switch chip, the detours stay, the bulk chips still go', () => {
    expect(dropBulkLockedFollowUps([...DETOURS, ...GENERAL, ...OFFER], PLAIN_ANSWER, 'de')).toEqual([...DETOURS, ...GENERAL]);
  });

  it('reads the task as well as the label: the task is what a click sends', () => {
    expect(dropBulkLockedFollowUps([chip('Weiter', 'Plane einen Massenlauf für alle Produkte.')], PLAIN_ANSWER)).toEqual([]);
    expect(dropBulkLockedFollowUps([chip('Weiter', 'Nutze die Shopify-API.')], LOCKED_ANSWER_DE, 'de')).toEqual([SWITCH_DE]);
  });

  it('on a suggest_follow_ups input: read as the recovery reads its chips, other keys kept', () => {
    expect(dropBulkLockedFollowUpInput({ suggestions: [...GENERAL, OFFER[0], SWITCH_WORDED[1]], extra: 1 }, LOCKED_ANSWER_DE, 'de'))
      .toEqual({ suggestions: [...GENERAL, SWITCH_DE], extra: 1 });
    // Items that are not chips are dropped before the cap, as the recovery drops them: the
    // model's valid chip keeps its place.
    const a = chip('Shop-Daten ansehen');
    expect(dropBulkLockedFollowUpInput({ suggestions: [{}, {}, { label: 'x' }, a] }, LOCKED_ANSWER_DE, 'de'))
      .toEqual({ suggestions: [a, SWITCH_DE] });
    expect(dropBulkLockedFollowUpInput({ suggestions: [{}, {}, { label: 'x' }, a] }, LOCKED_ANSWER_DE, 'de'))
      .toEqual({ suggestions: dropBulkLockedFollowUps(normalizeFollowUpSuggestions({ suggestions: [{}, {}, { label: 'x' }, a] }), LOCKED_ANSWER_DE, 'de') });
    expect(dropBulkLockedFollowUpInput(null, LOCKED_ANSWER_DE)).toBeNull();
  });

  it('a mark the model sets itself is removed: only lynox marks a chip', () => {
    const marked = { label: 'Massen weg', task: 'x', fixed: BULK_LOCKED_SWITCH_MARK };
    const plain = { label: 'Bericht ansehen', task: 'Zeige den Bericht.', fixed: BULK_LOCKED_SWITCH_MARK };
    expect(withoutFollowUpMarks({ suggestions: [plain, 'not a chip'], extra: 1 }))
      .toEqual({ suggestions: [{ label: plain.label, task: plain.task }, 'not a chip'], extra: 1 });
    expect(withoutFollowUpMarks(null)).toBeNull();
    // The engine's own chip is the only marked one in the locked row.
    const row = dropBulkLockedFollowUpInput(withoutFollowUpMarks({ suggestions: [marked, plain] }), LOCKED_ANSWER_DE, 'de') as { suggestions: Array<Record<string, unknown>> };
    expect(row.suggestions.filter((c) => 'fixed' in c)).toEqual([SWITCH_DE]);
  });
});

type Msg = { role: 'user' | 'assistant'; content: unknown };

/** An agent with bulk runs on whose chat model may not plan one: bulk_plan stays registered. */
function lockedAgent(locked = true) {
  const agent = new Agent({ name: 'test', model: 'mistral-medium-2604', systemPrompt: 'SYS' });
  Object.defineProperty(agent, 'bulkPlanModelLocked', { value: locked });
  const inner = agent as unknown as {
    _followUpText: string; followUpsAfterRun(signal?: AbortSignal): Promise<unknown>; client: unknown; tools: unknown[];
    messages: Msg[]; onStream: ((e: StreamEvent) => void) | null;
    _followUpInputFilter(): ((name: string, input: unknown, content: readonly unknown[]) => unknown) | undefined;
  };
  inner.tools = [suggestFollowUpsTool, bulkPlanTool];
  inner.messages = [
    { role: 'user', content: [{ type: 'text', text: 'Kann ich alle Produkttitel auf einmal ändern?' }] },
    { role: 'assistant', content: [{ type: 'text', text: LOCKED_ANSWER_DE }] },
  ];
  return { agent, inner };
}

describe('a locked agent\'s chips', () => {
  const MODEL_CHIPS = [OFFER[0]!, GENERAL[0]!, DETOURS[3]!];

  it('the model\'s own chips: every bulk chip and detour goes, the fixed switch chip is added in the user\'s language', () => {
    const { agent, inner } = lockedAgent();
    agent.writtenIn = 'de';
    const filter = inner._followUpInputFilter();
    expect(filter).toBeDefined();
    const out = filter!('suggest_follow_ups', { suggestions: [OFFER[0], { ...PLANNED[0], fixed: BULK_LOCKED_SWITCH_MARK }, SWITCH_WORDED[1], GENERAL[0]] }, []);
    expect(out).toEqual({ suggestions: [GENERAL[0], SWITCH_DE] });
    // Not locked, bulk runs on: shown as the model wrote them, but a mark the model set goes.
    const open = lockedAgent(false).inner._followUpInputFilter()!;
    expect(open('suggest_follow_ups', { suggestions: [OFFER[0], { ...GENERAL[0], fixed: BULK_LOCKED_SWITCH_MARK }] }, []))
      .toEqual({ suggestions: [OFFER[0], GENERAL[0]] });
    // Another tool's input is not touched.
    const other = { fixed: BULK_LOCKED_SWITCH_MARK };
    expect(open('bulk_status', other, [])).toBe(other);
  });

  it('the recovery tells the helper about the lock, and shows the same row as the live filter for the same answer', async () => {
    const live = lockedAgent();
    live.agent.writtenIn = 'de';
    const liveRow = live.inner._followUpInputFilter()!('suggest_follow_ups', { suggestions: MODEL_CHIPS }, []);

    const { agent, inner } = lockedAgent();
    agent.writtenIn = 'de';
    let system: unknown;
    inner.client = {
      beta: { messages: { stream: (params: Record<string, unknown>) => {
        system = params['system'];
        return { finalMessage: () => Promise.resolve({ content: [{ type: 'tool_use', id: 'call_1', name: 'suggest_follow_ups', input: { suggestions: MODEL_CHIPS } }], usage: USAGE }) };
      } } },
    };
    agent.followUpFallback = true;
    inner.onStream = () => {};
    inner._followUpText = LOCKED_ANSWER_DE;
    const shown = await inner.followUpsAfterRun();
    expect(String(system).endsWith(FOLLOW_UP_FALLBACK_BULK_LOCKED)).toBe(true);
    expect(shown).toEqual({ suggestions: [GENERAL[0], SWITCH_DE] });
    expect(shown).toEqual(liveRow);
    expect(FOLLOW_UP_FALLBACK_BULK_LOCKED).toContain('suggest no chip that names a bulk run, not even one already planned or one to switch the chat model (lynox adds that one itself)');
    expect(FOLLOW_UP_FALLBACK_BULK_LOCKED).toContain('an API, an app, a manual guide');
  });
});
