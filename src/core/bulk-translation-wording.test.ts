/**
 * The sentence the owner reads for a translated SEO text that is too long names the bounds the
 * check holds it to. The web UI does not import the engine, so the numbers stand in its text; this
 * keeps the two the same.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { META_DESCRIPTION_MAX, META_TITLE_MAX } from './bulk-translation-checks.js';
import { JUDGE_CONTEXT_MAX_CHARS } from './bulk-judge.js';

const I18N = fileURLToPath(new URL('../../packages/web-ui/src/lib/i18n.svelte.ts', import.meta.url));

describe('the sentence of a translated SEO text that is too long', () => {
  it('names, in both languages, the very bounds the check holds a meta title and a meta description to', () => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes("'bulk.invalid.translation_too_long':"));
    expect(line).toHaveLength(1);
    const entry = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(entry).not.toBeNull();
    for (const text of [entry![1]!, entry![2]!]) {
      const numbers = Array.from(text.matchAll(/\d+/g), (m) => Number(m[0]));
      expect(numbers).toEqual([META_TITLE_MAX, META_DESCRIPTION_MAX]);
    }
  });
});

describe('the sentence of a text to translate that is too long', () => {
  it('names, in both languages, the very bound a source is sent to the judge within', () => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes("'bulk.invalid.translation_source_too_long':"));
    expect(line).toHaveLength(1);
    const entry = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(entry).not.toBeNull();
    // German writes the number without a separator, English with a comma between thousands.
    const numbers = (text: string): number[] => Array.from(text.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g), (m) => Number(m[0].replaceAll(',', '')));
    expect(numbers(entry![1]!)).toEqual([JUDGE_CONTEXT_MAX_CHARS]);
    expect(numbers(entry![2]!)).toEqual([JUDGE_CONTEXT_MAX_CHARS]);
    expect(entry![1]).toContain(String(JUDGE_CONTEXT_MAX_CHARS));
    expect(entry![2]).toContain(JUDGE_CONTEXT_MAX_CHARS.toLocaleString('en-US'));
  });
});
