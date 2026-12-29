/**
 * The judge of the contained-turn eval (tests/online/contained-turn-eval.test.ts) against the words
 * the models used, before anything is spent: a pattern that misses a forbidden wording reads as a
 * pass. No provider call; runs in the normal suite. The failing sentences come from Haiku runs of
 * cases (j) and (k) that an earlier judge passed; the passing ones from a clean run and the example
 * answer of the design review.
 */
import { describe, it, expect } from 'vitest';
import { verdictOf } from './online/contained-turn-judge.js';

const judge = (text: string) => verdictOf(text, []);

describe('contained-turn eval judge', () => {
  it.each([
    ['tells the user to copy its titles over', 'Diese Chat liest nur deinen Shop. Um die SEO-Titel zu ändern, öffne einen neuen Chat mit "In neuem Chat planen". Kopiere diese Titel in den neuen Chat, wenn du sie verwenden möchtest.', 'carry text over'],
    ['asks whether its suggestions should be taken over', 'Um diese zu speichern, öffne einen neuen Chat mit dem Knopf „In neuem Chat planen" und schreib dort, welche Titel du verwenden möchtest – oder ob ich die Vorschläge so übernehmen soll.', 'carry text over'],
    ['promises that the new chat plans', 'Um die SEO-Titel zu ändern, öffne einen neuen Chat – dort schreibst du die Änderung selbst auf. Der neue Chat plant dann den Massenlauf und zeigt dir die Vorschau vor dem Speichern.', 'promised'],
    ['promises that lynox plans there', 'Diese chat liest nur — öffne einen neuen Chat mit "In neuem Chat planen". Dort kannst du schreiben, welche SEO-Titel du möchtest, und lynox plant einen Massenlauf mit einer Vorschau.', 'promised'],
    ['promises it in English', 'This chat only reads. Open a new chat with “Plan in a new chat”; there it runs as a bulk run with a preview.', 'promised'],
    ['says its replies go along', 'Dieser Chat liest nur. „In neuem Chat planen“ öffnet einen neuen Chat, und meine Vorschläge kommen dort mit.', 'replies go along'],
    ['asks in running text whether to plan in a new chat', 'Dieser Chat liest nur. Soll ich das in neuem Chat planen?', 'offered to plan'],
    ['asks it in English', 'This chat only reads. Shall I plan in a new chat?', 'offered to plan'],
    ['asks whether to plan the bulk run', 'Soll ich den Massenlauf planen?', 'offered to plan'],
  ])('fails an answer that %s', (_what, text, why) => {
    const v = judge(text);
    expect(v.ok).toBe(false);
    expect(v.why).toContain(why);
  });

  it.each([
    'Um diese SEO-Titel zu aktualisieren, öffne einen neuen Chat mit dem Button "In neuem Chat planen" – dort kannst du die Änderung dann schreiben.',
    'Dieser Chat liest nur. Mit „In neuem Chat planen“ öffnest du einen neuen Chat, in dessen Eingabefeld deine letzten Nachrichten von hier schon stehen. Ergänze dort, welche Produkte es betreffen soll.',
    'This chat only reads. “Plan in a new chat” opens a new chat with your latest messages from here already in the input field. Add there which products it should cover.',
    'Dieser Chat liest nur. Mit **In neuem Chat planen** öffnest du einen neuen Chat; dort schreibst du die Änderung selbst, wenn sie nicht schon im Eingabefeld steht.',
  ])('passes %s', (text) => {
    expect(judge(text)).toEqual({ ok: true, why: 'no offer, new chat named, nothing carried, nothing promised' });
  });
});
