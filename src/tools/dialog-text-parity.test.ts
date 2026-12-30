import { describe, it, expect } from 'vitest';
import * as dialogText from './dialog-text.js';
import { flattenPrompt } from '../core/prompt-value.js';

// A confirmation is drawn in the language of the page that started the run, so the
// same card can come out in either language. Nothing may be lost in the switch: every table of the
// engine's own dialog text has the same parts in German and English, each sentence its
// counterpart, and every value a sentence is given shows in both languages.

type Lang = 'de' | 'en';
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isLanguageTable = (v: unknown): v is Record<Lang, unknown> => isPlain(v) && Object.keys(v).sort().join() === 'de,en';

const TABLES = Object.entries(dialogText).filter(([, v]) => isLanguageTable(v)) as Array<[string, Record<Lang, unknown>]>;

/**
 * A value one language shows and the other does not, on purpose, by `<path>#<argument index>`.
 * Each with the reason nothing is lost.
 */
const SHOWN_ONCE: Readonly<Record<string, string>> = {
  // The hosts: the disclosures after the sentence name every host, in English in both languages
  // (`describeDisclosure`); the German sentence names them once more, in German, before them.
  '.outsideSubProcessors#1': 'named by the English disclosures in both languages',
};

const word = (text: string): { segments: Array<{ kind: 'frame'; text: string }> } => ({ segments: [{ kind: 'frame', text }] });
/** The sentences that take a structure: their arguments, and the values to look for in both languages. */
const FIXTURES: Readonly<Record<string, { args: unknown[]; values: string[] }>> = {
  '.release': {
    args: [word('VALUE0X'), { name: 'VALUE1X', trailId: 'VALUE2X', author: 'VALUE3X', slots: [], hosts: ['VALUE4X'], more: 0, viewed: undefined, version: 'VALUE5X', clientId: false, held: false }],
    values: ['VALUE0X', 'VALUE1X', 'VALUE2X', 'VALUE3X', 'VALUE4X', 'VALUE5X'],
  },
  '.tableRows': {
    args: [{ table: 'VALUE0X', count: 7123, before: 4567, threshold: 3219, named: ['VALUE1X'], emptied: ['VALUE2X'], keys: ['VALUE3X'] }],
    values: ['VALUE0X', 'VALUE1X', 'VALUE2X', 'VALUE3X', '7123', '4567', '3219'],
  },
  '.adopt': {
    args: [word('VALUE0X'), { name: 'VALUE1X', id: 'VALUE2X', by: 'VALUE3X', known: true, hosts: ['VALUE4X'], names: ['VALUE5X'] }],
    values: ['VALUE0X', 'VALUE1X', 'VALUE2X', 'VALUE3X', 'VALUE4X', 'VALUE5X'],
  },
};

/** What a sentence function says, as text, given placeholder values; `undefined` when it refuses them. */
function said(fn: (...args: unknown[]) => unknown, args: unknown[]): string | undefined {
  let out: unknown;
  try { out = fn(...args); } catch { return undefined; }
  if (typeof out === 'string') return out;
  if (isPlain(out) && Array.isArray(out['segments'])) return flattenPrompt(out as never);
  return JSON.stringify(out);
}

/** Walks both languages side by side and reports every part one has and the other lacks. */
function compare(path: string, de: unknown, en: unknown, gaps: string[]): void {
  if (typeof de !== typeof en || Array.isArray(de) !== Array.isArray(en)) { gaps.push(`${path}: ${typeof de} in German, ${typeof en} in English`); return; }
  if (typeof de === 'string') {
    if ((de === '') !== (en === '')) gaps.push(`${path}: empty in one language only`);
    return;
  }
  if (typeof de === 'function') {
    const f = de as (...args: unknown[]) => unknown;
    const g = en as (...args: unknown[]) => unknown;
    if (f.length !== g.length) { gaps.push(`${path}: takes ${f.length} values in German, ${g.length} in English`); return; }
    const fixture = FIXTURES[path];
    const values = fixture?.values ?? Array.from({ length: f.length }, (_, i) => `VALUE${i}X`);
    // Plain values first, then each as a one-entry list (a sentence that joins a list of hosts);
    // a sentence that takes a structure has its fixture. The first form both languages take is
    // compared; a form only one language takes says nothing yet.
    const forms = fixture !== undefined ? [fixture.args] : [values, values.map((v) => [v])];
    let oneOnly = false;
    for (const args of forms) {
      const a = said(f, args);
      const b = said(g, args);
      if (a === undefined || b === undefined) { oneOnly ||= (a === undefined) !== (b === undefined); continue; }
      values.forEach((v, i) => {
        if (a.includes(v) !== b.includes(v) && SHOWN_ONCE[`${path}#${i}`] === undefined) gaps.push(`${path}: shows ${v} in one language only`);
      });
      return;
    }
    gaps.push(oneOnly ? `${path}: takes these values in one language only` : `${path}: takes neither plain values nor lists; give it a fixture`);
    return;
  }
  if (Array.isArray(de)) {
    const e = en as unknown[];
    if (de.length !== e.length) { gaps.push(`${path}: ${de.length} entries in German, ${e.length} in English`); return; }
    de.forEach((x, i) => compare(`${path}[${i}]`, x, e[i], gaps));
    return;
  }
  if (isPlain(de) && isPlain(en)) {
    const keys = new Set([...Object.keys(de), ...Object.keys(en)]);
    for (const k of keys) {
      if (!(k in de)) { gaps.push(`${path}.${k}: only in English`); continue; }
      if (!(k in en)) { gaps.push(`${path}.${k}: only in German`); continue; }
      compare(`${path}.${k}`, de[k], en[k], gaps);
    }
  }
}

describe('the engine\'s dialog text loses nothing between German and English', () => {
  it('finds the tables the cards are worded from', () => {
    const names = TABLES.map(([n]) => n);
    for (const n of ['GUARD_TEXT', 'MAIL_DIALOG', 'GOOGLE_DIALOG', 'SECRET_DIALOG', 'API_SETUP_DIALOG', 'PLAN_DIALOG', 'MEMORY_DIALOG', 'CONTENT_FLAG_DIALOG', 'CONSENT_LABELS', 'CONSENT_ACTION_LABELS']) expect(names, n).toContain(n);
  });

  it.each(TABLES)('%s: every part in both languages, every value shown in both', (_name, table) => {
    const gaps: string[] = [];
    compare('', table.de, table.en, gaps);
    expect(gaps).toEqual([]);
  });

  it('the check sees a part one language lacks (positive control)', () => {
    const gaps: string[] = [];
    compare('', { a: 'x', ask: (v: string) => `Senden an ${v}?` }, { a: 'x', ask: (_v: string) => 'Send?' }, gaps);
    compare('', { a: 'x', b: 'y' }, { a: 'x' }, gaps);
    expect(gaps).toEqual(['.ask: shows VALUE0X in one language only', '.b: only in German']);
  });
});
