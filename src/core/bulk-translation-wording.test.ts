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

describe('the two sentences of a text to translate that is not sent', () => {
  const entry = (key: string): [string, string] => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes(`'${key}':`));
    expect(line).toHaveLength(1);
    const m = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(m).not.toBeNull();
    return [m![1]!, m![2]!.replaceAll("\\'", "'")];
  };
  it('says the number only where the text holds more characters than it', () => {
    expect(entry('bulk.invalid.translation_source_too_long')).toEqual([
      'Der Text in der Hauptsprache des Shops hat mehr als 4000 Zeichen samt Formatierung. So viel übersetzt lynox nicht auf einmal, und gekürzt käme auch die Übersetzung gekürzt heraus. Darum übersetzt lynox dieses Feld nicht und schreibt nichts.',
      "The text in the store's main language has more than 4,000 characters including formatting. lynox does not translate that much at once, and a shortened text would give a shortened translation. So lynox does not translate this field and writes nothing.",
    ]);
  });
  it('says no number where the text is too long only with its formatting as sent', () => {
    expect(entry('bulk.invalid.translation_context_too_long')).toEqual([
      'Der Text in der Hauptsprache des Shops ist samt Formatierung zu lang, um ihn auf einmal zu übersetzen. Gekürzt käme auch die Übersetzung gekürzt heraus. Darum übersetzt lynox dieses Feld nicht und schreibt nichts.',
      "The text in the store's main language is too long, including formatting, to translate at once. A shortened text would give a shortened translation. So lynox does not translate this field and writes nothing.",
    ]);
  });
});

describe('the sentence of a translated description whose markup differs from its source', () => {
  it('names a changed style and a missing standalone element of the source, not only a new or moved tag', () => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes("'bulk.invalid.translation_body_markup':"));
    expect(line).toHaveLength(1);
    const m = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(m).not.toBeNull();
    expect([m![1]!, m![2]!.replaceAll("\\'", "'")]).toEqual([
      'Die übersetzte Beschreibung ist anders formatiert als der Text in der Hauptsprache des Shops. Ein Link, ein Bild, ein Tag oder eine Formatangabe wie Schrift oder Grösse ist neu, geändert oder steht an anderer Stelle. Oder es fehlt ein Absatz, ein Platzhalter oder ein eigenständiges Element der Quelle, etwa eine Überschrift, ein Listenpunkt oder ein eingebettetes Video. lynox schreibt sie nicht.',
      "The translated description is formatted differently from the text in the store's main language. A link, an image, a tag or a style setting such as font or size is new, changed or in another place. Or a paragraph, a placeholder or a standalone element of the source is missing, such as a heading, a list item or an embedded video. lynox does not write it.",
    ]);
  });
});

describe('the sentence of a translated title or SEO text with a link or an address', () => {
  it('says such texts never carry a link or an address, not that the source lacks it', () => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes("'bulk.invalid.translation_seo_mark':"));
    expect(line).toHaveLength(1);
    const m = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(m).not.toBeNull();
    expect([m![1]!, m![2]!.replaceAll("\\'", "'")]).toEqual([
      'Der übersetzte Titel oder SEO-Text enthält einen Link, eine E-Mail-Adresse oder etwas, das wie eine Domain aussieht, etwa ein Wort mit Punkt wie „Node.js“. Links, etwa mit http://, https:// oder www., und E-Mail-Adressen schreibt lynox in Titel und SEO-Texte nie, auch wenn der Text in der Hauptsprache des Shops sie enthält. Was nur wie eine Domain aussieht, ohne etwas wie http:// oder www. davor, schreibt lynox nur, wenn es dort schon steht.',
      "The translated title or SEO text contains a link, an email address or something that looks like a domain, such as a word with a dot like “Node.js”. lynox never writes links, such as with http://, https:// or www., or email addresses into titles and SEO texts, even where the text in the store's main language contains them. lynox writes something that only looks like a domain, with nothing like http:// or www. in front, only where it is already there.",
    ]);
  });
});
