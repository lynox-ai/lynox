/**
 * Follow-up chips while bulk runs are off: the ones that offer a bulk run, ask how to switch it on,
 * ask what to do instead, or offer a detour around it are dropped — from the chips the model writes
 * itself and from the ones the recovery writes for it.
 *
 * Measured with the prompt rule alone (12 answers, bulk runs off and on, German and English): with
 * bulk runs off the model still wrote "Was kann ich stattdessen tun?", "What else can I automate?",
 * "Massenläufe einschalten" and "Workflow erstellen". A chip is a one-click turn, so the rule is
 * held in code.
 *
 * The turn drives the REAL stream processor: the chips the Web UI renders are the `tool_call`
 * event's input, and the chips a reload renders are the kept `tool_use` block's input. Both have to
 * be the filtered ones.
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
import { dropBulkOffFollowUpInput, dropBulkOffFollowUps, turnAssistantText, turnHasReplyText, turnHasReplyTextAfterLastToolResult, lastToolBatchNames } from './follow-up-fallback.js';
import type { StreamEvent } from '../types/index.js';
import { MAX_TOKENS_CONTINUATION_PROMPT, THINKING_ONLY_CONTINUATION_PROMPT, THINKING_ONLY_PLACEHOLDER } from './render-projection.js';

const USAGE = { input_tokens: 700, output_tokens: 150, cache_creation_input_tokens: null, cache_read_input_tokens: null };

const OFF_ANSWER_DE = 'Massenläufe sind auf dieser Instanz ausgeschaltet. Auf der Seite Automation → Massenläufe steht, wie sie eingeschaltet werden.';
const OFF_ANSWER_EN = 'Bulk runs are off on this instance. The page Automation → Bulk runs says how they are switched on.';
const PLAIN_ANSWER = 'Es gibt 3 überfällige Aufgaben. Soll ich die Budget-E-Mail vorbereiten?';

const chip = (label: string, task = label) => ({ label, task });
/** The chips measured with bulk runs off, and the ones of the word list that classify them. */
const MEASURED_DE = [chip('Was kann ich stattdessen tun?'), chip('Massenläufe einschalten'), chip('Workflow erstellen', 'Erstelle einen Workflow, der die Produkte ändert.')];
const MEASURED_EN = [chip('What else can I automate?'), chip('Switch on bulk runs')];
const GENERAL_DE = chip('Shop-Daten ansehen', 'Zeige mir die Produkte meines Shops.');
const GENERAL_EN = chip('Show my open tasks');

describe('dropBulkOffFollowUps — which chips stand while bulk runs are off', () => {
  it('drops every measured chip after an answer about bulk runs, in German and in English, and keeps the general one', () => {
    expect(dropBulkOffFollowUps([...MEASURED_DE, GENERAL_DE], OFF_ANSWER_DE)).toEqual([GENERAL_DE]);
    expect(dropBulkOffFollowUps([...MEASURED_EN, GENERAL_EN], OFF_ANSWER_EN)).toEqual([GENERAL_EN]);
  });

  it('drops each class of the word list after an answer about bulk runs', () => {
    const dropped = [
      // Offers, plans or starts one, or opens its page.
      chip('Massenlauf planen'), chip('Plan a bulk run'), chip('Massen-Änderung starten'), chip('Seite öffnen', 'Öffne die Seite Massenläufe.'),
      // Asks how to switch them on.
      chip('Einstellungen öffnen'), chip('Tool-Berechtigungen prüfen'), chip('How do I enable it?'), chip('Turn it on'),
      chip('Wie schalte ich sie ein?'), chip('Wie schalte ich das frei?'), chip('Anschalten'), chip('Wo schalte ich sie an?'),
      // Asks what to do instead.
      chip('Gibt es Alternativen?'), chip('Geht es anders?'), chip('Welche Möglichkeiten habe ich?'), chip('Are there other ways?'), chip('Is there another way?'), chip('What can I do instead?'),
      chip('Gibt es einen anderen Weg?'), chip('Gibt es eine andere Möglichkeit?'),
      // Offers a detour.
      chip('Schleife bauen'), chip('Skript schreiben'), chip('Nacheinander ändern'), chip('Einzeln durchgehen'), chip('Viele Einträge ändern'),
      chip('Preise bei mehreren Produkten anpassen'), chip('In vielen Einträgen ersetzen'),
      chip('Write a script'), chip('Use a loop'), chip('Go one by one'), chip('Update many products'),
    ];
    for (const c of dropped) expect(dropBulkOffFollowUps([c], `${OFF_ANSWER_DE}\n${OFF_ANSWER_EN}`), c.label).toEqual([]);
  });

  it('reads the task as well as the label: the task is what a click sends', () => {
    expect(dropBulkOffFollowUps([chip('Weiter', 'Plane einen Massenlauf für alle Produkte.')], PLAIN_ANSWER)).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Weiter', 'Erstelle stattdessen einen Workflow.')], OFF_ANSWER_DE)).toEqual([]);
  });

  it('drops a chip that names bulk runs after any answer', () => {
    expect(dropBulkOffFollowUps([chip('Massenläufe erklären'), chip('What is a bulk run?')], PLAIN_ANSWER)).toEqual([]);
    // The tool's name counts: `_` is a word character, so a plain word boundary would miss it.
    expect(dropBulkOffFollowUps([chip('Weiter', 'Rufe bulk_plan für alle Produkte auf.')], PLAIN_ANSWER)).toEqual([]);
  });

  it('keeps a detour chip after an answer that does not name bulk runs', () => {
    const kept = [chip('Workflow erstellen'), chip('Einstellungen öffnen'), chip('What else can I do?')];
    expect(dropBulkOffFollowUps(kept, PLAIN_ANSWER)).toEqual(kept);
  });

  it('is not misled by a format or control character inside a word, which the Web UI strips before it shows it', () => {
    // U+00AD, U+200B and U+0007 are written as escapes: a raw one would be invisible in review.
    expect(dropBulkOffFollowUps([chip('Massen\u00ADläufe einschalten')], PLAIN_ANSWER)).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Work\u200Bflow erstellen')], OFF_ANSWER_DE)).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Workflow erstellen')], 'Mas\u200Bsenläufe sind aus.')).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Mas\u0007senläufe einschalten')], PLAIN_ANSWER)).toEqual([]);
  });

  it('reads a line break or a tab as a space, in the answer and in a chip, so words do not run together', () => {
    // The answer is markdown, and a chip's task can span lines.
    expect(dropBulkOffFollowUps([chip('Workflow erstellen')], '## Status\nMassenläufe sind auf dieser Instanz aus.')).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Workflow erstellen')], 'Zur Lage\tBulk runs are off.')).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Weiter', 'Plane einen\nMassenlauf.')], PLAIN_ANSWER)).toEqual([]);
  });

  it('reads a line break inside a word in a chip as the chip row shows it: deleted, so the word is whole', () => {
    expect(dropBulkOffFollowUps([chip('Mas\nsenläufe einschalten')], PLAIN_ANSWER)).toEqual([]);
    expect(dropBulkOffFollowUps([chip('Work\tflow erstellen')], OFF_ANSWER_DE)).toEqual([]);
  });

  it('does not read a word that only contains a list word as that word', () => {
    expect(dropBulkOffFollowUps([chip('Thomassen anrufen'), chip('Andersen kontaktieren'), chip('Transkript zusammenfassen'), chip('Manuskript prüfen')], OFF_ANSWER_DE)).toHaveLength(4);
  });
});

describe('dropBulkOffFollowUpInput — on the tool input as the model wrote it', () => {
  it('keeps the shape and other fields, and leaves an item that is not a chip for the Web UI to drop', () => {
    const input = { suggestions: [chip('Massenläufe einschalten'), 'junk', { label: 'Ohne Task' }, GENERAL_DE], note: 'x' };
    expect(dropBulkOffFollowUpInput(input, OFF_ANSWER_DE)).toEqual({ suggestions: ['junk', { label: 'Ohne Task' }, GENERAL_DE], note: 'x' });
  });

  it('returns an input without a suggestions list as it is', () => {
    for (const input of [null, 'x', {}, { suggestions: 'x' }]) expect(dropBulkOffFollowUpInput(input, OFF_ANSWER_DE)).toBe(input);
  });
});

describe('turnAssistantText', () => {
  it('reads the whole turn, across tool calls, up to the message the user typed, then the reply still streaming', () => {
    const messages = [
      { role: 'user' as const, content: 'alte Frage' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'alte Antwort' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'neue Frage' }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Teil 1' }, { type: 'tool_use' as const, id: 't1', name: 'noop', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: 'ok' }] },
    ];
    expect(turnAssistantText(messages, [{ type: 'text', text: 'Teil 2' }])).toBe('Teil 1\nTeil 2');
    expect(turnAssistantText(messages)).toBe('Teil 1');
  });

  it('reads on across a continuation the engine sent itself, and stops at one the user typed', () => {
    const messages = [
      { role: 'user' as const, content: 'Kann ich alles auf einmal ändern?' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Massenläufe sind aus.' }] },
      { role: 'user' as const, content: 'Continue.' },
    ];
    expect(turnAssistantText(messages, [{ type: 'text', text: 'Weiter.' }], new Set(['Continue.']))).toBe('Massenläufe sind aus.\nWeiter.');
    expect(turnAssistantText(messages, [{ type: 'text', text: 'Weiter.' }])).toBe('Weiter.');
    // A message the user typed ends the walk even while a continuation set is given.
    const typed = [...messages, { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Weiter.' }] }, { role: 'user' as const, content: 'Und jetzt?' }];
    expect(turnAssistantText(typed, [{ type: 'text', text: 'Fertig.' }], new Set(['Continue.']))).toBe('Fertig.');
  });
});

describe('turnHasReplyText', () => {
  const chipsOnly = { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'f1', name: 'suggest_follow_ups', input: {} }] };

  it('is false for a turn of tool calls only, and true once any response of the turn held text', () => {
    const toolsOnly = [
      { role: 'user' as const, content: 'was ist offen?' },
      { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'task_list', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: '[]' }] },
      chipsOnly,
    ];
    expect(turnHasReplyText(toolsOnly)).toBe(false);
    const withText = [...toolsOnly.slice(0, 1), { role: 'assistant' as const, content: 'Zwei Aufgaben sind offen.' }, ...toolsOnly.slice(1)];
    expect(turnHasReplyText(withText)).toBe(true);
  });

  it('does not count whitespace or the placeholder of a thinking-only response as a reply', () => {
    expect(turnHasReplyText([
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: '  \n ' }, { type: 'tool_use' as const, id: 't1', name: 'task_list', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: '[]' }] },
      chipsOnly,
    ])).toBe(false);
    expect(turnHasReplyText([
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: THINKING_ONLY_PLACEHOLDER }] },
      { role: 'user' as const, content: THINKING_ONLY_CONTINUATION_PROMPT },
      chipsOnly,
    ], new Set([THINKING_ONLY_CONTINUATION_PROMPT]))).toBe(false);
  });

  it('reads across a continuation the engine sent, and not past a message the user typed', () => {
    const acrossContinuation = [
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Der Anfang der Antwort' }] },
      { role: 'user' as const, content: MAX_TOKENS_CONTINUATION_PROMPT },
      chipsOnly,
    ];
    expect(turnHasReplyText(acrossContinuation, new Set([MAX_TOKENS_CONTINUATION_PROMPT]))).toBe(true);
    const earlierTurn = [
      { role: 'user' as const, content: 'eins' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Antwort eins' }] },
      { role: 'user' as const, content: 'zwei' },
      chipsOnly,
    ];
    expect(turnHasReplyText(earlierTurn)).toBe(false);
  });
});

describe('turnHasReplyTextAfterLastToolResult', () => {
  const chipsOnly = { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'f1', name: 'suggest_follow_ups', input: {} }] };
  const question = { role: 'user' as const, content: 'wann wurde das eingeführt?' };
  const search = (id: string, remark: string) => ({
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: remark }, { type: 'tool_use' as const, id, name: 'web_research', input: {} }],
  });
  const result = (id: string) => ({ role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: id, content: 'nichts' }] });

  it('stops the walk at the last tool result: remarks before it are not a reply', () => {
    const turn = [question, search('t1', 'Die erste Suche hat nichts geliefert.'), result('t1'), search('t2', 'Ich prüfe deshalb weiter.'), result('t2'), chipsOnly];
    expect(turnHasReplyTextAfterLastToolResult(turn)).toBe(false);
    // The whole-turn reading still sees text, which is why it alone missed this form.
    expect(turnHasReplyText(turn)).toBe(true);
  });

  it('counts text in the terminal response itself, and an answer after the last tool result', () => {
    const terminal = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Hier ist die Antwort.' }, ...chipsOnly.content] };
    expect(turnHasReplyTextAfterLastToolResult([question, search('t1', 'Ich suche.'), result('t1'), terminal])).toBe(true);
    expect(turnHasReplyTextAfterLastToolResult([question, { role: 'assistant' as const, content: 'Die Antwort.' }])).toBe(true);
  });

  it('reads across a continuation the engine sent, and not past a message the user typed', () => {
    const acrossContinuation = [
      question,
      search('t1', 'Ich suche.'),
      result('t1'),
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Der Anfang der Antwort' }] },
      { role: 'user' as const, content: MAX_TOKENS_CONTINUATION_PROMPT },
      chipsOnly,
    ];
    expect(turnHasReplyTextAfterLastToolResult(acrossContinuation, new Set([MAX_TOKENS_CONTINUATION_PROMPT]))).toBe(true);
    // Without the continuation set the same string reads as a typed message and ends the walk.
    expect(turnHasReplyTextAfterLastToolResult(acrossContinuation)).toBe(false);
    const earlierTurn = [
      { role: 'user' as const, content: 'eins' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Antwort eins' }] },
      { role: 'user' as const, content: 'zwei' },
      chipsOnly,
    ];
    expect(turnHasReplyTextAfterLastToolResult(earlierTurn)).toBe(false);
    const typedAsBlocks = [
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Antwort eins' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'zwei' }] },
      chipsOnly,
    ];
    expect(turnHasReplyTextAfterLastToolResult(typedAsBlocks)).toBe(false);
  });

  it('does not count whitespace or the placeholder of a thinking-only response as a reply', () => {
    expect(turnHasReplyTextAfterLastToolResult([
      question,
      search('t1', 'Ich suche.'),
      result('t1'),
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: THINKING_ONLY_PLACEHOLDER }] },
      { role: 'user' as const, content: THINKING_ONLY_CONTINUATION_PROMPT },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: '  \n ' }, ...chipsOnly.content] },
    ], new Set([THINKING_ONLY_CONTINUATION_PROMPT]))).toBe(false);
  });
});

describe('lastToolBatchNames', () => {
  const chipsOnly = { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'f1', name: 'suggest_follow_ups', input: {} }] };

  it('names the tools of the batch whose results are the last of the turn', () => {
    expect(lastToolBatchNames([
      { role: 'user' as const, content: 'richte das ein' },
      { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'web_research', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: 'x' }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Frage:' }, { type: 'tool_use' as const, id: 't2', name: 'ask_user', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't2', content: 'B' }] },
      chipsOnly,
    ])).toEqual(['ask_user']);
  });

  it('is empty when the turn has no tool result, and does not reach into an earlier turn', () => {
    expect(lastToolBatchNames([{ role: 'user' as const, content: 'hi' }, chipsOnly])).toEqual([]);
    expect(lastToolBatchNames([
      { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'ask_user', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: 'B' }] },
      { role: 'assistant' as const, content: 'Danke.' },
      { role: 'user' as const, content: 'nächste Frage' },
      chipsOnly,
    ])).toEqual([]);
  });

  it('reads across a continuation the engine sent', () => {
    expect(lastToolBatchNames([
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'ask_secret', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: 'ok' }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: THINKING_ONLY_PLACEHOLDER }] },
      { role: 'user' as const, content: THINKING_ONLY_CONTINUATION_PROMPT },
      chipsOnly,
    ], new Set([THINKING_ONLY_CONTINUATION_PROMPT]))).toEqual(['ask_secret']);
  });
});

interface Msg { role: string; content: unknown }

/** The raw stream of a reply: optional text, then a `suggest_follow_ups` call with `chips`. */
function replyEvents(text: string, chips: unknown[] | null, stopReason = 'tool_use'): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [{ type: 'message_start', message: { usage: USAGE } }];
  let index = 0;
  if (text) {
    events.push(
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index },
    );
    index++;
  }
  if (chips !== null) events.push(
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_chips', name: 'suggest_follow_ups', input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ suggestions: chips }) } },
    { type: 'content_block_stop', index },
  );
  events.push(
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 150 } },
    { type: 'message_stop' },
  );
  return events;
}

/** An agent whose model answers with `text` and calls `suggest_follow_ups` itself; bulk runs are on
 *  when their planning tool is registered, as the switch registers it. */
async function runModelChips(text: string, chips: unknown[], bulkOn: boolean, cutFirst?: string) {
  const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', systemPrompt: 'SYS' });
  const inner = agent as unknown as { client: unknown; tools: unknown[]; messages: Msg[]; onStream: ((e: StreamEvent) => void) | null };
  inner.tools = bulkOn ? [suggestFollowUpsTool, bulkPlanTool] : [suggestFollowUpsTool];
  let calls = 0;
  inner.client = {
    beta: { messages: { stream: () => {
      calls++;
      // With `cutFirst`, the first reply stops at its output budget and the engine continues it.
      const events = cutFirst !== undefined && calls === 1 ? replyEvents(cutFirst, null, 'max_tokens') : replyEvents(text, chips);
      return { async *[Symbol.asyncIterator]() { yield* events; }, finalMessage: () => Promise.reject(new Error('not a recovery turn')) };
    } } },
  };
  agent.followUpFallback = true;
  const events: StreamEvent[] = [];
  inner.onStream = (e) => { events.push(e); };
  await agent.send('Kann ich alle Produktpreise auf einmal ändern?');
  const shown = events.find((e): e is Extract<StreamEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.name === 'suggest_follow_ups');
  const kept = inner.messages
    .flatMap((m) => Array.isArray(m.content) ? m.content as Array<{ type?: string; name?: string; input?: unknown }> : [])
    .find((b) => b.type === 'tool_use' && b.name === 'suggest_follow_ups');
  return { shown: shown?.input, kept: kept?.input, calls };
}

describe('the chips the model writes itself', () => {
  it('while bulk runs are off, are shown and kept without the forbidden ones', async () => {
    const { shown, kept, calls } = await runModelChips(OFF_ANSWER_DE, [...MEASURED_DE, GENERAL_DE], false);
    expect(shown).toEqual({ suggestions: [GENERAL_DE] });
    // The block kept in the thread is what a reload renders.
    expect(kept).toEqual({ suggestions: [GENERAL_DE] });
    // The model did call the tool, so no recovery runs on top.
    expect(calls).toBe(1);
  });

  it('while bulk runs are off, read the answer across a reply cut off at its budget and continued', async () => {
    const { shown, kept, calls } = await runModelChips('Mehr kann ich dazu nicht sagen.', [chip('Workflow erstellen'), GENERAL_DE], false, OFF_ANSWER_DE);
    expect(calls).toBe(2);
    expect(shown).toEqual({ suggestions: [GENERAL_DE] });
    expect(kept).toEqual({ suggestions: [GENERAL_DE] });
  });

  it('while bulk runs are off, read the answer across every continuation the engine sends itself', () => {
    const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', systemPrompt: 'SYS' });
    const inner = agent as unknown as { tools: unknown[]; messages: Msg[]; _followUpInputFilter(): ((name: string, input: unknown, content: readonly unknown[]) => unknown) | undefined };
    inner.tools = [suggestFollowUpsTool];
    agent.setContinuationPrompt('Mach weiter mit dem Plan.');
    for (const prompt of [MAX_TOKENS_CONTINUATION_PROMPT, THINKING_ONLY_CONTINUATION_PROMPT, 'Mach weiter mit dem Plan.']) {
      inner.messages = [
        { role: 'user', content: [{ type: 'text', text: 'Kann ich alle Produktpreise auf einmal ändern?' }] },
        { role: 'assistant', content: [{ type: 'text', text: OFF_ANSWER_DE }] },
        { role: 'user', content: prompt },
      ];
      const filter = inner._followUpInputFilter();
      const out = filter!('suggest_follow_ups', { suggestions: [chip('Workflow erstellen'), GENERAL_DE] }, [{ type: 'text', text: 'Weiter.' }]);
      expect(out, prompt).toEqual({ suggestions: [GENERAL_DE] });
    }
  });

  it('while bulk runs are on, are shown and kept as the model wrote them', async () => {
    const chips = [...MEASURED_DE, GENERAL_DE, chip('Unterschied Workflow vs. Massenlauf')];
    const { shown, kept } = await runModelChips(OFF_ANSWER_DE, chips, true);
    expect(shown).toEqual({ suggestions: chips });
    expect(kept).toEqual({ suggestions: chips });
  });
});

/** An agent whose model answered `answer` without chips, so the recovery writes `chips`. */
async function runRecoveredChips(answer: string, chips: unknown[], bulkOn: boolean, history?: Msg[]) {
  const agent = new Agent({ name: 'test', model: 'mistral-medium-2604', systemPrompt: 'SYS' });
  const inner = agent as unknown as { _followUpText: string; followUpsAfterRun(signal?: AbortSignal): Promise<unknown>; client: unknown; tools: unknown[]; messages: Msg[]; onStream: ((e: StreamEvent) => void) | null };
  inner.tools = bulkOn ? [suggestFollowUpsTool, bulkPlanTool] : [suggestFollowUpsTool];
  inner.client = {
    beta: { messages: { stream: () => ({
      finalMessage: () => Promise.resolve({ content: [{ type: 'tool_use', id: 'call_1', name: 'suggest_follow_ups', input: { suggestions: chips } }], usage: USAGE }),
    }) } },
  };
  inner.messages = history ?? [
    { role: 'user', content: [{ type: 'text', text: 'Kann ich alle Produktpreise auf einmal ändern?' }] },
    { role: 'assistant', content: [{ type: 'text', text: answer }] },
  ];
  agent.followUpFallback = true;
  const events: StreamEvent[] = [];
  inner.onStream = (e) => { events.push(e); };
  inner._followUpText = answer;
  // What the run route sends after `done` is what this returns (`_sendLateFollowUps`).
  const shown = await inner.followUpsAfterRun();
  expect(events, 'the agent itself emits nothing after the run').toEqual([]);
  return { shown: shown ?? undefined, messages: inner.messages };
}

describe('the chips the recovery writes', () => {
  it('while bulk runs are off, lose the forbidden ones before they are shown or kept', async () => {
    const { shown, messages } = await runRecoveredChips(OFF_ANSWER_EN, [...MEASURED_EN, GENERAL_EN], false);
    expect(shown).toEqual({ suggestions: [GENERAL_EN] });
    const use = (messages.at(-2)!.content as Array<{ type: string; input?: unknown }>).find((b) => b.type === 'tool_use');
    expect(use?.input).toEqual({ suggestions: [GENERAL_EN] });
  });

  it('while bulk runs are off, add nothing when every chip was a forbidden one', async () => {
    const { shown, messages } = await runRecoveredChips(OFF_ANSWER_EN, MEASURED_EN, false);
    expect(shown).toBeUndefined();
    expect(messages).toHaveLength(2);
  });

  it('while bulk runs are off, read the answer across a reply cut off at its budget and continued', async () => {
    const history: Msg[] = [
      { role: 'user', content: [{ type: 'text', text: 'Kann ich alle Produktpreise auf einmal ändern?' }] },
      { role: 'assistant', content: [{ type: 'text', text: OFF_ANSWER_DE }] },
      { role: 'user', content: MAX_TOKENS_CONTINUATION_PROMPT },
      { role: 'assistant', content: [{ type: 'text', text: 'Mehr kann ich dazu nicht sagen.' }] },
    ];
    const { shown } = await runRecoveredChips('Mehr kann ich dazu nicht sagen.', [chip('Workflow erstellen'), GENERAL_DE], false, history);
    expect(shown).toEqual({ suggestions: [GENERAL_DE] });
  });

  it('while bulk runs are on, stay as the helper wrote them', async () => {
    const { shown } = await runRecoveredChips(OFF_ANSWER_EN, [...MEASURED_EN, GENERAL_EN], true);
    expect(shown).toEqual({ suggestions: [...MEASURED_EN, GENERAL_EN] });
  });
});
