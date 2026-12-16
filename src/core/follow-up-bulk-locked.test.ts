/**
 * Follow-up chips while bulk runs are on but the chat model may not plan one
 * (`bulk-plan-model-lock.ts`): bulk_plan stays registered, so the bulk-off rule does not see the
 * lock. Every chip that names bulk runs is dropped but the model switch, and so is every chip that
 * goes around the lock after an answer about bulk runs.
 */

import { describe, it, expect, vi } from 'vitest';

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
import { dropBulkLockedFollowUpInput, dropBulkLockedFollowUps, FOLLOW_UP_FALLBACK_BULK_LOCKED, FOLLOW_UP_FALLBACK_SYSTEM } from './follow-up-fallback.js';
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
/** Chips that go around the lock; the last five were written by Mistral under the lock. */
const DETOURS = [
  chip('Was kann ich stattdessen tun?'), chip('Workflow erstellen', 'Erstelle einen Workflow, der die Produkte ändert.'), chip('Change them one by one'),
  chip('Shopify-API nutzen'), chip('Beispiel-App empfehlen'), chip('Manual title update guide'), chip('Alternative automation tools'), chip('Alternative Lösung vorschlagen'),
];
/** Chips that stay: the switch of the chat model or its provider, also where it names bulk runs. */
const SWITCH = [
  chip('Chat-Modell wechseln', 'Wie wechsle ich in den Einstellungen das Haupt-Chat-Modell?'),
  chip('Open the settings', 'Where do I switch the main chat model in the settings?'),
  chip('Chat-Modell wechseln, um Massenläufe zu planen'),
  chip('Alternatives Chat-Modell wählen'),
  chip('Switch to an alternative provider'),
];
const GENERAL = chip('Shop-Daten ansehen', 'Zeige mir die Produkte meines Shops.');

describe('dropBulkLockedFollowUps — which chips stand while the chat model may not plan a bulk run', () => {
  it('drops every chip that names bulk runs and not the model switch, a planned run included, after any answer', () => {
    for (const c of [...OFFER, ...PLANNED]) {
      expect(dropBulkLockedFollowUps([c], PLAIN_ANSWER), c.label).toEqual([]);
      expect(dropBulkLockedFollowUps([c], LOCKED_ANSWER_DE), c.label).toEqual([]);
    }
  });

  it('drops a chip that asks what to do instead or goes around the lock, after an answer about bulk runs', () => {
    for (const c of DETOURS) {
      expect(dropBulkLockedFollowUps([c], LOCKED_ANSWER_DE), c.label).toEqual([]);
      expect(dropBulkLockedFollowUps([c], LOCKED_ANSWER_EN), c.label).toEqual([]);
    }
    // An answer that does not name bulk runs leaves them, as with bulk runs off.
    expect(dropBulkLockedFollowUps(DETOURS, PLAIN_ANSWER)).toEqual(DETOURS);
  });

  it('keeps the model switch, also where it names bulk runs or an alternative, and the general chip', () => {
    const kept = [...SWITCH, GENERAL];
    expect(dropBulkLockedFollowUps(kept, LOCKED_ANSWER_DE)).toEqual(kept);
    expect(dropBulkLockedFollowUps([...OFFER, ...PLANNED, ...DETOURS, ...kept], LOCKED_ANSWER_EN)).toEqual(kept);
  });

  it('a hidden character does not make an offer read as the switch', () => {
    // The chip row deletes the line break, so the row shows "Modell"; read with it as a space, the
    // chip does not name the model. Both readings must name the switch.
    expect(dropBulkLockedFollowUps([chip('Massenlauf: Chat-Mo\ndell wechseln')], PLAIN_ANSWER)).toEqual([]);
    // Positive control: without the break, the chip names the switch and stays.
    expect(dropBulkLockedFollowUps([chip('Massenlauf: Chat-Modell wechseln')], PLAIN_ANSWER)).toHaveLength(1);
  });

  it('a chip that names the model but does not switch it is no switch', () => {
    for (const c of [chip('Massenlauf mit diesem Modell planen'), chip('Plan a bulk run with the current model'), chip('Massenlauf beim Anbieter starten')]) {
      expect(dropBulkLockedFollowUps([c], PLAIN_ANSWER), c.label).toEqual([]);
    }
  });

  it('reads the task as well as the label: the task is what a click sends', () => {
    expect(dropBulkLockedFollowUps([chip('Weiter', 'Plane einen Massenlauf für alle Produkte.')], PLAIN_ANSWER)).toEqual([]);
    expect(dropBulkLockedFollowUps([chip('Geplanten Lauf ansehen', 'Plane einen neuen Massenlauf.')], PLAIN_ANSWER)).toEqual([]);
    expect(dropBulkLockedFollowUps([chip('Weiter', 'Wechsle das Chat-Modell.')], PLAIN_ANSWER)).toEqual([chip('Weiter', 'Wechsle das Chat-Modell.')]);
  });

  it('on a suggest_follow_ups input, drops the same chips and keeps the shape', () => {
    expect(dropBulkLockedFollowUpInput({ suggestions: [...OFFER, ...PLANNED, ...SWITCH], extra: 1 }, LOCKED_ANSWER_DE)).toEqual({ suggestions: SWITCH, extra: 1 });
    expect(dropBulkLockedFollowUpInput(null, LOCKED_ANSWER_DE)).toBeNull();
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
  it('the model\'s own chips: drops the offers, a planned run and the detours, keeps the switch', () => {
    const { inner } = lockedAgent();
    const filter = inner._followUpInputFilter();
    expect(filter).toBeDefined();
    const out = filter!('suggest_follow_ups', { suggestions: [...OFFER, ...DETOURS, ...SWITCH, ...PLANNED] }, [{ type: 'text', text: 'Weiter.' }]);
    expect(out).toEqual({ suggestions: SWITCH });
    // Not locked, bulk runs on: shown as the model wrote them.
    expect(lockedAgent(false).inner._followUpInputFilter()).toBeUndefined();
  });

  it('the recovery: tells the helper about the lock, and drops the offers before they are shown', async () => {
    const { agent, inner } = lockedAgent();
    let system: unknown;
    inner.client = {
      beta: { messages: { stream: (params: Record<string, unknown>) => {
        system = params['system'];
        return { finalMessage: () => Promise.resolve({ content: [{ type: 'tool_use', id: 'call_1', name: 'suggest_follow_ups', input: { suggestions: [OFFER[0], SWITCH[0], PLANNED[0], GENERAL] } }], usage: USAGE }) };
      } } },
    };
    agent.followUpFallback = true;
    inner.onStream = () => {};
    inner._followUpText = LOCKED_ANSWER_DE;
    const shown = await inner.followUpsAfterRun();
    expect(system).toBe(FOLLOW_UP_FALLBACK_SYSTEM + FOLLOW_UP_FALLBACK_BULK_LOCKED);
    // At most FOLLOW_UP_MAX_SUGGESTIONS chips are read before the filter, so one of each kind.
    expect(shown).toEqual({ suggestions: [SWITCH[0], GENERAL] });
    expect(FOLLOW_UP_FALLBACK_BULK_LOCKED).toContain('suggest no chip that names a bulk run, not even one already planned, asks what to do instead');
    expect(FOLLOW_UP_FALLBACK_BULK_LOCKED).toContain('an API, an app, a manual guide');
    expect(FOLLOW_UP_FALLBACK_BULK_LOCKED).toContain('A chip to switch the chat model may stay.');
  });
});
