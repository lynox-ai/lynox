/**
 * The judge side of a translation run: the context it reads is fixed (the source text and the
 * language), the language comes only from a code table, the model is told to translate the
 * source rather than to keep the context out of its verdict, and a source is never cut.
 */
import { describe, it, expect } from 'vitest';
import {
  TRANSLATION_CONTEXT_FIELDS, TRANSLATION_LANGUAGES, contextFieldsOfListForm, judgesTranslationOfListForm,
  normalizeJudgeRule, translationLanguageOf,
} from './bulk-judge-rule.js';
import { JUDGE_CONTEXT_MAX_CHARS, JUDGE_CONTEXT_TEXT, JUDGE_TRANSLATION_TEXT, judgeContext, judgeSystemPrompt, translationSourceRefusal } from './bulk-judge.js';
import { BulkSourceError } from './bulk-plan.js';

const FORM = 'shopify_translation';
const OPTS = { idField: 'id', contextFields: contextFieldsOfListForm(FORM), translation: judgesTranslationOfListForm(FORM) };
const RULE = { rule: 'Keep the tone short.', schema: { tr_title: { type: 'string', maxLength: 255 } } };

describe('the context of a translation run', () => {
  it('is the source and the language, and only a translation form is one', () => {
    expect(contextFieldsOfListForm(FORM)).toEqual(['source', 'language']);
    expect(judgesTranslationOfListForm(FORM)).toBe(true);
    for (const other of ['shopify', 'shopify_filtered', 'shopify_metafields', 'shopify_media', undefined, 'Shopify_translation']) {
      expect(judgesTranslationOfListForm(other)).toBe(false);
    }
  });

  it('takes a rule that reads exactly that context and refuses one that leaves part of it out, reorders it or adds to it', () => {
    expect(normalizeJudgeRule({ ...RULE, context: ['source', 'language'] }, OPTS).context).toEqual(['source', 'language']);
    for (const context of [undefined, [], ['source'], ['language'], ['language', 'source'], ['source', 'language', 'title']]) {
      expect(() => normalizeJudgeRule({ ...RULE, ...(context === undefined ? {} : { context }) }, OPTS)).toThrow(BulkSourceError);
    }
  });

  it('refuses a literal field, which a translation never is', () => {
    expect(() => normalizeJudgeRule({ ...RULE, context: TRANSLATION_CONTEXT_FIELDS, literal: ['tr_title'] }, OPTS)).toThrow(/literal is not taken on form shopify_translation/);
  });
});

describe('the language of a translation', () => {
  it('names French and Italian by their codes', () => {
    expect(translationLanguageOf('fr')).toBe('French');
    expect(translationLanguageOf('it')).toBe('Italian');
    expect(Object.keys(TRANSLATION_LANGUAGES)).toEqual(['fr', 'it']);
  });

  it('has no language for any other code, a region, another case or a name every object has', () => {
    for (const code of ['de', 'en', 'FR', 'fr-CA', 'it-CH', '', ' fr', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(translationLanguageOf(code)).toBeNull();
    }
  });
});

describe('what the judge of a translation run is told', () => {
  const rule = normalizeJudgeRule({ ...RULE, context: TRANSLATION_CONTEXT_FIELDS }, OPTS);

  it('to translate the source, in place of keeping the context out of its verdict, beside the owner\'s rule', () => {
    const system = judgeSystemPrompt(rule, { translation: true });
    expect(system).toContain(JUDGE_TRANSLATION_TEXT);
    expect(system).not.toContain(JUDGE_CONTEXT_TEXT);
    expect(system).toContain('Keep the tone short.');
  });

  it('what any run with a context is told, without the translation flag', () => {
    const system = judgeSystemPrompt(rule);
    expect(system).toContain(JUDGE_CONTEXT_TEXT);
    expect(system).not.toContain(JUDGE_TRANSLATION_TEXT);
  });
});

describe('a source sent to a translation', () => {
  const translationSourceFits = (source: string, language: string): boolean => translationSourceRefusal(source, language) === null;
  it('fits up to the context\'s bound for one text, counted in code points, and is not sent beyond it', () => {
    expect(translationSourceFits('', 'French')).toBe(true);
    expect(translationSourceFits('a'.repeat(JUDGE_CONTEXT_MAX_CHARS), 'French')).toBe(true);
    expect(translationSourceFits('a'.repeat(JUDGE_CONTEXT_MAX_CHARS + 1), 'French')).toBe(false);
    expect(translationSourceRefusal('a'.repeat(JUDGE_CONTEXT_MAX_CHARS + 1), 'French')).toBe('translation_source_too_long');
    const astral = String.fromCodePoint(0x1f600);
    expect(translationSourceFits(astral.repeat(JUDGE_CONTEXT_MAX_CHARS), 'French')).toBe(true);
    expect(translationSourceFits(astral.repeat(JUDGE_CONTEXT_MAX_CHARS + 1), 'French')).toBe(false);
  });

  it('fits only where the whole context is sent uncut, its JSON escapes counted, and a source that fits reaches the judge whole', () => {
    const check = { scanSecret: () => null, maskVault: (t: string) => t };
    const sent = (source: string) => judgeContext({ source, language: 'French' }, ['source', 'language'], check);
    // A quote takes two characters in the context's JSON: half the code points fill the whole.
    let most = 0;
    while (translationSourceFits('"'.repeat(most + 1), 'French')) most++;
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThan(JUDGE_CONTEXT_MAX_CHARS);
    expect(sent('"'.repeat(most))).toEqual({ context: { source: '"'.repeat(most), language: 'French' } });
    // One more is cut by the whole context's bound, so it is not sent at all.
    // Within the code points, so it is named by the context, never by the number of characters.
    expect(translationSourceRefusal('"'.repeat(most + 1), 'French')).toBe('translation_context_too_long');
    expect(sent('"'.repeat(most + 1))).not.toEqual({ context: { source: '"'.repeat(most + 1), language: 'French' } });
    expect(translationSourceRefusal('\\'.repeat(JUDGE_CONTEXT_MAX_CHARS), 'French')).toBe('translation_context_too_long');
  });
});
