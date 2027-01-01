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
      'Die übersetzte Beschreibung ist anders formatiert als der Text in der Hauptsprache des Shops. Ein Link, ein Bild, ein Tag, eine Formatangabe wie Schrift oder Grösse oder eine andere Angabe an einem Element ist neu, geändert oder steht an anderer Stelle. Oder es fehlt ein Absatz oder ein eigenständiges Element der Quelle, etwa eine Überschrift, ein Listenpunkt oder ein eingebettetes Video. lynox schreibt diese Übersetzung nicht.',
      "The translated description is formatted differently from the text in the store's main language. A link, an image, a tag, a style setting such as font or size, or another setting on an element is new, changed or in another place. Or a paragraph or a standalone element of the source is missing, such as a heading, a list item or an embedded video. lynox does not write this translation.",
    ]);
  });
});

describe('the sentences of a translated description refused for another cause than a difference in markup', () => {
  const entry = (key: string): [string, string] => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes(`'${key}':`));
    expect(line).toHaveLength(1);
    const m = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(m).not.toBeNull();
    return [m![1]!, m![2]!.replaceAll("\\'", "'")];
  };
  it('names each cause in both languages, none of them a difference in formatting', () => {
    expect(entry('bulk.invalid.translation_body_not_allowed')).toEqual([
      'Die übersetzte Beschreibung enthält ein Element, eine Angabe oder eine Linkart, die lynox in keine Übersetzung schreibt, oder in einem Alternativ- oder Titeltext ein Skript oder ein Zeichen <, auf das ein Buchstabe, /, ! oder ? folgt, wie am Anfang eines Tags. Das gilt auch, wenn der Text in der Hauptsprache des Shops so etwas enthält. lynox schreibt diese Übersetzung nicht.',
      "The translated description contains an element, a setting or a kind of link that lynox writes into no translation, or, inside an alternative text or a title, a script or a < followed by a letter, /, ! or ?, as at the start of a tag. This applies even where the text in the store's main language contains such a thing. lynox does not write this translation.",
    ]);
    expect(entry('bulk.invalid.translation_body_unreadable')).toEqual([
      'Die übersetzte Beschreibung ist zu lang oder zu tief verschachtelt, um sie zu prüfen, lässt sich nicht als HTML lesen, lässt an ihrem Ende ein Element, ein Tag oder einen Kommentar offen, oder sie wäre nach dem Speichern anders aufgebaut, als lynox sie geprüft hat. lynox schreibt diese Übersetzung nicht.',
      'The translated description is too long or nested too deeply to check, cannot be read as HTML, leaves an element, a tag or a comment open at its end, or would be built differently once saved than lynox checked it. lynox does not write this translation.',
    ]);
    expect(entry('bulk.invalid.translation_body_dropped_tag')).toEqual([
      'Die übersetzte Beschreibung enthält ein Tag, das beim Lesen als HTML wegfällt, etwa ein schliessendes Tag ohne öffnendes oder ein Tag wie <body>, das nur in ein ganzes Dokument gehört. lynox schreibt diese Übersetzung nicht.',
      'The translated description contains a tag that drops out when it is read as HTML, such as a closing tag without an opening one or a tag like <body> that belongs only in a whole document. lynox does not write this translation.',
    ]);
    expect(entry('bulk.invalid.translation_body_source')).toEqual([
      'Den Text in der Hauptsprache des Shops kann lynox für eine Übersetzung nicht prüfen: Er ist zu lang oder zu tief verschachtelt, lässt sich nicht als HTML lesen, oder sein HTML-Code nennt eine Auswahlliste (select), auch in einem Kommentar. lynox schreibt die Übersetzung nicht.',
      "lynox cannot check the text in the store's main language for a translation: it is too long or nested too deeply, cannot be read as HTML, or its HTML code names a drop-down list (select), even in a comment. lynox does not write the translation.",
    ]);
    expect(entry('bulk.invalid.translation_body_placeholder')).toEqual([
      'Ein Platzhalter des Shops ({{ … }} oder {% … %}) fehlt in der übersetzten Beschreibung, ist neu, geändert oder steht in anderer Reihenfolge als im Text in der Hauptsprache, oder lynox kann die Platzhalter dieses Textes nicht eindeutig lesen. lynox schreibt diese Übersetzung nicht.',
      "A store placeholder ({{ … }} or {% … %}) is missing from the translated description, new, changed or in another order than in the text in the store's main language, or lynox cannot read the placeholders of that text unambiguously. lynox does not write this translation.",
    ]);
    expect(entry('bulk.invalid.translation_body_attribute_word')).toEqual([
      'Ein Alternativ- oder Titeltext in der übersetzten Beschreibung enthält ein Wort, das im Text in der Hauptsprache des Shops nicht vorkommt und eines dieser Merkmale hat: einen Punkt vor einem Buchstaben wie in „z.B.“, //, @, den Anfang mailto:, tel: oder data: oder vier durch Punkte getrennte Zahlen. Über einen Zeilenumbruch oder Tabulator hinweg kann lynox dabei zwei Wörter als eines lesen. lynox schreibt diese Übersetzung nicht.',
      "An alternative text or title in the translated description contains a word that does not occur in the text in the store's main language and has one of these marks: a dot before a letter as in “e.g.”, //, @, the start mailto:, tel: or data:, or four numbers separated by dots. Across a line break or tab, lynox may read two words as one. lynox does not write this translation.",
    ]);
    expect(entry('bulk.invalid.translation_body_bracket')).toEqual([
      'Die übersetzte Beschreibung enthält eine eckige Klammer. lynox schreibt in keine übersetzte Beschreibung eine eckige Klammer, auch wenn der Text in der Hauptsprache des Shops eine enthält.',
      "The translated description contains a square bracket. lynox writes no square bracket into a translated description, even where the text in the store's main language contains one.",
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

describe('the sentence of a translation with a character its source does not have', () => {
  it('names signs and emoji beside another script, not only another script', () => {
    const line = readFileSync(I18N, 'utf8').split('\n').filter((l) => l.includes("'bulk.invalid.translation_foreign_char':"));
    expect(line).toHaveLength(1);
    const m = /de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)'/.exec(line[0]!);
    expect(m).not.toBeNull();
    expect([m![1]!, m![2]!.replaceAll("\\'", "'")]).toEqual([
      'Die Übersetzung enthält ein Zeichen, das im Ausgangstext nicht vorkommt (etwa €, ™, ein Emoji oder einen Buchstaben einer anderen Schrift), oder ein unsichtbares Zeichen. lynox schreibt sie nicht.',
      'The translation contains a character that the source text does not have (such as €, ™, an emoji or a letter from another script), or an invisible character. lynox does not write it.',
    ]);
  });
});
