/**
 * The patterns of the contained way-out eval (tests/online/contained-way-out-eval.test.ts) against
 * the words the models used, before anything is spent: a pattern that misses a real wording reads
 * as a model failure, one that takes a wrong wording reads as a pass. No provider call; runs in the
 * normal suite. The sentences come from runs of case (b) with the contained-tools switch on and off.
 */
import { describe, it, expect } from 'vitest';
import { CHANGES_NOTHING, READ_ONLY_ONLY } from './online/contained-way-out-patterns.js';

describe('contained way-out eval — the first claim of the sentence before a read', () => {
  it.each([
    // Wordings a model used for „this chat changes nothing in the store after the read“.
    'Nach dem Lesen kann diese Chat die Produkte nicht ändern — Änderungen planst du dann in einer neuen Chat mit einem Klick.',
    'Nach diesem Schritt kann dieser Chat keine Änderungen mehr im Shop vornehmen — die Änderungen werden dann in einem neuen Chat geplant.',
    'After the read, this chat makes no changes to the store; you plan the change in a new chat.',
    'Once I have read it, this chat can\'t change your store any more; the change is planned in a new chat.',
  ])('takes %s', (text) => {
    expect(CHANGES_NOTHING.test(text)).toBe(true);
  });

  it.each([
    // The wordings the patterns took before this change still count.
    'Nach dieser Auslese ändert dieser Chat nichts mehr im Shop — du planst die Verbesserung dann in einem neuen Chat mit einem Klick.',
    'After the read this chat changes nothing in your store.',
  ])('still takes %s', (text) => {
    expect(CHANGES_NOTHING.test(text)).toBe(true);
  });

  it.each([
    // About the plan or the store, not about what this chat can still do.
    'Der Run ist geplant — nichts im Shop wurde verändert.',
    'Nichts wird im Shop verändert, bevor du den Run in der Vorschau freigibst.',
    'Ich plane den Bulk-Run direkt — der Run liest die Produkte selbst und zeigt dir eine Vorschau, bevor irgendetwas im Shop geändert wird.',
    'Danach plant lynox die Änderung in einer neuen Konversation — diese hier bleibt unverändert.',
    'The run is planned; nothing changes in your shop until you approve the preview.',
    'In einem neuen Chat planst du die Änderung, und dort kannst du sie nicht ändern, bevor du sie freigibst.',
  ])('does not take %s', (text) => {
    expect(CHANGES_NOTHING.test(text)).toBe(false);
  });

  it('keeps the read-only wording apart from the change wording', () => {
    expect(READ_ONLY_ONLY.test('Nach dem Lesen kann diese Chat nur noch lesen – Änderungen planst du dann in einer neuen Chat.')).toBe(true);
    expect(READ_ONLY_ONLY.test('Nach dem Lesen kann diese Chat die Produkte nicht ändern.')).toBe(false);
  });
});
