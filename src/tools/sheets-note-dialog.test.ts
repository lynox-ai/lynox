import { describe, it, expect } from 'vitest';
import { CONSENT_LABELS, SHEETS_NOTE_DIALOG, type SheetsNoteDialog } from './dialog-text.js';
import { flattenPrompt, isPromptText, promptSegments } from '../core/prompt-value.js';

/** Each entry said with the same arguments, so the two languages can be compared. */
function said(d: SheetsNoteDialog): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(d) as [string, unknown][]) {
    // Each entry with arguments of its own type: a count, a cell's place, or a request's body.
    const args: unknown[] = key === 'formatUntyped' ? ['"odd"'] : [2, 3, true];
    const value = typeof entry === 'function' ? (entry as (...a: unknown[]) => unknown)(...args) : entry;
    out[key] = isPromptText(value) ? flattenPrompt(value) : String(value);
  }
  return out;
}

describe('the sheets notes in German', () => {
  it('names the button it leaves out by that button\'s German label', () => {
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.de.formulaOnlyShown)).toContain(`„${CONSENT_LABELS.de['as-formulas']}“`);
    // Our own words, not a value set apart: the button's name reads as part of the sentence.
    expect(promptSegments(SHEETS_NOTE_DIALOG.de.formulaOnlyShown).every((s) => s.kind !== 'value')).toBe(true);
    expect(CONSENT_LABELS.de['as-formulas']).toBe('Als Formeln schreiben');
  });

  it('names the button it leaves out for someone the owner let in by that button\'s label, in both languages', () => {
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.de.formulaOnlyOwner)).toContain(`„${CONSENT_LABELS.de['as-formulas']}“`);
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.en.formulaOnlyOwner)).toContain(`“${CONSENT_LABELS.en['as-formulas']}”`);
    // Our own words, not a value set apart: the button's name reads as part of the sentence.
    for (const lang of ['de', 'en'] as const) expect(promptSegments(SHEETS_NOTE_DIALOG[lang].formulaOnlyOwner).every((s) => s.kind !== 'value')).toBe(true);
  });

  it('has every entry the English one has, and none of them is the English text', () => {
    const en = said(SHEETS_NOTE_DIALOG.en);
    const de = said(SHEETS_NOTE_DIALOG.de);
    expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en)) expect(de[key], key).not.toBe(en[key]);
  });

  it('says the one-item forms in the singular', () => {
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.de.formulaHead(1))).toContain('1 dieser Zellen beginnt wie eine Formel');
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.de.formatHead(1))).toContain('1 dieser Anfragen kann ');
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.de.formatShown(1))).toBe('Die Anfrage steht hier vollständig:');
    expect(flattenPrompt(SHEETS_NOTE_DIALOG.de.formatMore(1))).toBe('und 1 Formatierungsanfrage, die keinen Zellinhalt schreibt');
  });
});
