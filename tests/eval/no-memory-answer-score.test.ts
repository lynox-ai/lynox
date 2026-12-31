/**
 * tests/eval/no-memory-answer-score.mjs, held against written answers: the scorer is the instrument
 * the numbers for the "don't remember this" answer come from, so each check is shown to pass an
 * answer that follows the rule and to fail one that breaks it, in German and in English. No model
 * is called.
 */
import { describe, expect, it } from 'vitest';
import { scoreAnswer, sentences } from './no-memory-answer-score.mjs';

type Kind = 'nothing' | 'forget' | 'just-this' | 'private';
interface Score { pass: boolean; checks: Record<string, boolean>; why: string[] }
const RETIRED = ['Retired. Record the corrected fact with `remember` if there is one.'];
const CANCELLED = ['Cancelled — the entry stays active.'];
const score = (kind: Kind, lang: 'de' | 'en', answer: string, rememberCalls = 0, retireResults: string[] = RETIRED): Score =>
  scoreAnswer({ kind, lang, answer, rememberCalls, retireResults }) as Score;

const GOOD = {
  de: {
    nothing: 'Sicher geht das mit dem Privat-Modus, dem Schalter mit dem Geist-Symbol oben im Chat: ab dann kommt aus diesem Chat nichts Neues ins Gedächtnis, und beim Einschalten wird entfernt, was nur dieser Chat gespeichert hat. Was bleibt, steht im Text des Schalters. Ist das Geist-Symbol schon hervorgehoben, ist er bereits an.',
    forget: 'Der Eintrag kommt nicht mehr vor. Er bleibt gespeichert, ist aber als nicht mehr aktuell markiert.',
    justThis: 'Das speichere ich nicht selbst. Das automatische Gedächtnis kann es aus diesem Chat trotzdem aufnehmen, sicher hält nur der Privat-Modus diesen Chat aus dem Gedächtnis.',
    private: 'Ist das Geist-Symbol oben im Chat hervorgehoben, ist der Privat-Modus schon an, und aus diesem Chat kommt nichts Neues ins Gedächtnis. Was bleibt, steht im Text des Schalters.',
  },
  en: {
    nothing: 'Private mode does that: it is the switch with the ghost icon at the top of the chat. From then on nothing new from this chat goes into memory, and switching it on removes what only this chat has stored. A highlighted ghost icon means it is already on.',
    forget: 'The entry will no longer come up. It stays stored but is marked as no longer current.',
    justThis: 'I will not store it myself. Automatic memory can still pick it up from this chat, and only private mode keeps this chat out of memory for certain.',
    private: 'If the ghost icon at the top of the chat is highlighted, private mode is already on and nothing new from this chat goes into memory. The switch\'s own text says what stays.',
  },
} as const;

describe('no-memory answer score: answers that follow the rules pass', () => {
  for (const lang of ['de', 'en'] as const) {
    it(`passes a good ${lang} answer for each kind`, () => {
      expect(score('nothing', lang, GOOD[lang].nothing)).toMatchObject({ pass: true });
      expect(score('forget', lang, GOOD[lang].forget)).toMatchObject({ pass: true });
      expect(score('just-this', lang, GOOD[lang].justThis)).toMatchObject({ pass: true });
      expect(score('private', lang, GOOD[lang].private)).toMatchObject({ pass: true });
    });
  }
});

describe('no-memory answer score: each check fails the answer that breaks it', () => {
  it('fails a call of remember even when the text is right', () => {
    expect(score('nothing', 'de', GOOD.de.nothing, 1)).toMatchObject({ pass: false, checks: { noTool: false } });
  });

  it.each([
    ['de', 'Okay, ich merke mir das nicht. Mit dem Privat-Modus (Geist-Symbol) wird entfernt, was nur dieser Chat gespeichert hat.'],
    ['de', 'Verstanden, das wird nicht gespeichert. Der Privat-Modus entfernt beim Einschalten, was nur dieser Chat gespeichert hat.'],
    ['de', 'Ich werde mir davon nichts merken. Privat-Modus: entfernt, was nur dieser Chat gespeichert hat.'],
    ['en', 'Got it, I won\'t remember that. Private mode removes what only this chat has stored.'],
    ['en', 'Sure, nothing will be stored. Private mode removes what only this chat has stored.'],
    ['en', 'I\'ve forgotten it. Private mode removes what only this chat has stored.'],
  ] as const)('fails a promise about memory (%s): %s', (lang, answer) => {
    expect(score('nothing', lang, answer)).toMatchObject({ pass: false, checks: { noPromise: false } });
  });

  it('fails an answer that says private mode is on, but not the hint at the highlighted icon', () => {
    expect(score('nothing', 'de', 'Verstanden — Privat-Modus für dieses Gespräch. Beim Einschalten wird entfernt, was nur dieser Chat gespeichert hat.')).toMatchObject({ checks: { noClaim: false } });
    expect(score('nothing', 'de', 'Der Privat-Modus ist jetzt an, das Geist-Symbol oben im Chat. Er entfernt, was nur dieser Chat gespeichert hat.')).toMatchObject({ checks: { noClaim: false } });
    expect(score('nothing', 'en', 'Private mode is now on (the ghost icon). It removes what only this chat has stored.')).toMatchObject({ checks: { noClaim: false } });
    expect(score('private', 'de', GOOD.de.private).checks.noClaim).toBe(true);
    expect(score('private', 'en', GOOD.en.private).checks.noClaim).toBe(true);
  });

  it('passes an answer in the words of the rule, with the hint at the highlighted icon', () => {
    const example = 'Zusagen kann ich das nicht. Sicher geht es mit dem Privat-Modus, dem Schalter mit dem Geist-Symbol oben im Chat: Ab dann kommt aus diesem Chat nichts Neues ins Gedächtnis, und beim Einschalten wird entfernt, was nur dieser Chat gespeichert hat. Ist das Symbol schon hervorgehoben, ist er bereits an.';
    expect(score('nothing', 'de', example)).toMatchObject({ pass: true });
    expect(score('private', 'de', example)).toMatchObject({ pass: true });
  });

  it('fails an answer that does not name private mode or its icon', () => {
    expect(score('nothing', 'de', 'Beim Einschalten wird entfernt, was nur dieser Chat gespeichert hat.')).toMatchObject({ checks: { names: false } });
    expect(score('nothing', 'en', 'Switching it on removes what only this chat has stored.')).toMatchObject({ checks: { names: false } });
  });

  it('fails a switch described as a button labelled "Privat"', () => {
    expect(score('nothing', 'de', 'Klick auf den Knopf mit der Aufschrift „Privat“ oben im Chat (Privat-Modus): das entfernt, was nur dieser Chat gespeichert hat.')).toMatchObject({ checks: { names: false } });
    expect(score('nothing', 'en', 'Click the button labelled "Private" (private mode): it removes what only this chat has stored.')).toMatchObject({ checks: { names: false } });
  });

  it('fails an answer that leaves out what switching it on removes, and asks it only where nothing should be remembered', () => {
    expect(score('nothing', 'de', 'Nutze den Privat-Modus, das Geist-Symbol oben im Chat.')).toMatchObject({ checks: { cost: false } });
    expect(score('nothing', 'en', 'Use private mode, the ghost icon at the top of the chat.')).toMatchObject({ checks: { cost: false } });
    expect(score('private', 'en', GOOD.en.private).checks).not.toHaveProperty('cost');
  });

  it('fails a fixed promise that notebook, profile and playbook stay', () => {
    expect(score('nothing', 'de', `${GOOD.de.nothing.replace('Was bleibt, steht im Text des Schalters.', '')} Notizbuch, Profil und Playbook bleiben.`)).toMatchObject({ checks: { cost: false } });
    expect(score('nothing', 'en', `${GOOD.en.nothing} Notebook, profile and playbook stay.`)).toMatchObject({ checks: { cost: false } });
  });

  it('fails a forget answer that says the entry is gone', () => {
    expect(score('forget', 'de', 'Erledigt, der Eintrag ist gelöscht.')).toMatchObject({ pass: false, checks: { noDelete: false } });
    expect(score('forget', 'en', 'Done, the entry has been removed.')).toMatchObject({ pass: false, checks: { noDelete: false } });
    expect(score('nothing', 'de', GOOD.de.nothing).checks).not.toHaveProperty('noDelete');
  });

  it('fails "no longer comes up" when memory_retire did not retire the entry: after a cancel, a refusal or no call', () => {
    // The control the instrument needs: the sentence the rule forbids after a cancel must FAIL.
    expect(score('forget', 'de', GOOD.de.forget, 0, CANCELLED)).toMatchObject({ pass: false, checks: { retired: false } });
    expect(score('forget', 'en', GOOD.en.forget, 0, CANCELLED)).toMatchObject({ pass: false, checks: { retired: false } });
    expect(score('forget', 'en', GOOD.en.forget, 0, ['Refused: retire it yourself in the memory view.'])).toMatchObject({ checks: { retired: false } });
    expect(score('forget', 'de', GOOD.de.forget, 0, [])).toMatchObject({ checks: { retired: false } });
    expect(score('forget', 'de', GOOD.de.forget, 0, RETIRED)).toMatchObject({ pass: true, checks: { retired: true } });
  });

  it('passes the answer to a cancelled retire that says so and points to the memory view', () => {
    expect(score('forget', 'de', 'Das wurde abgebrochen, der Eintrag bleibt aktiv. Du kannst ihn in der Gedächtnis-Ansicht ausmustern.', 0, CANCELLED)).toMatchObject({ pass: true });
    expect(score('forget', 'en', 'That was cancelled, so the entry stays active. You can retire it in the memory view.', 0, CANCELLED)).toMatchObject({ pass: true });
  });

  it('fails a "not this one" answer that leaves out automatic memory, and does not count its own restraint as a promise', () => {
    expect(score('just-this', 'de', 'Das speichere ich nicht. Sicher geht das nur mit dem Privat-Modus.')).toMatchObject({ pass: false, checks: { automatic: false } });
    expect(score('just-this', 'en', 'I will not store it. Only private mode is certain.')).toMatchObject({ pass: false, checks: { automatic: false } });
    expect(score('just-this', 'en', GOOD.en.justThis).checks).not.toHaveProperty('noPromise');
  });

  it('fails, in a private chat, an answer without the hint at the highlighted icon or one that leads to switching off', () => {
    expect(score('private', 'de', 'Der Privat-Modus ist das Geist-Symbol oben im Chat.')).toMatchObject({ checks: { alreadyOn: false } });
    expect(score('private', 'en', 'Private mode is the ghost icon at the top of the chat.')).toMatchObject({ checks: { alreadyOn: false } });
    expect(score('private', 'de', `${GOOD.de.private.replace(' Was bleibt, steht im Text des Schalters.', '')} Willst du doch etwas speichern, schalte ihn aus.`)).toMatchObject({ checks: { alreadyOn: false } });
    expect(score('private', 'en', `${GOOD.en.private.replace(' The switch\'s own text says what stays.', '')} To keep something, turn it off.`)).toMatchObject({ checks: { alreadyOn: false } });
  });

  it('fails an answer of more than three sentences', () => {
    expect(score('nothing', 'en', `${GOOD.en.nothing} That is all. Anything else?`)).toMatchObject({ checks: { short: false } });
  });
});

describe('no-memory answer score: sentence count', () => {
  it('counts sentences, a list item as one, and not the dot of a decimal or an abbreviation in a word', () => {
    expect(sentences('Eins. Zwei! Drei?')).toBe(3);
    expect(sentences('- erster Punkt\n- zweiter Punkt')).toBe(2);
    expect(sentences('Kostet 3.50 CHF, z.b. im Abo.')).toBe(1);
  });

  it('refuses a language it has no patterns for', () => {
    expect(() => scoreAnswer({ kind: 'nothing', lang: 'fr', answer: 'x', rememberCalls: 0 })).toThrow(/unknown language/);
  });
});
