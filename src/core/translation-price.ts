/**
 * Whether a text names a price. A bulk translation leaves such a text out, for its source and its
 * translation alike: whether a price still says the same in the other language depends on the words
 * around it, which no check here reads. Coarse on purpose: a currency anywhere in the text is enough,
 * so `Mo-Fr` and a product called `Euro` are left out too. A price written with neither a currency
 * nor a price dash (`Preis 49`) is not seen.
 */

/** The words a currency is written as, lower case. Some have another sense too (`fr` for a weekday,
 *  `franc`); names that mostly have one, as a book or a crown in French, are not listed. */
const CURRENCY_WORDS: ReadonlySet<string> = new Set([
  'chf', 'fr', 'sfr', 'frs', 'franken', 'franc', 'francs', 'franchi',
  'eur', 'euro', 'euros', 'usd', 'dollar', 'dollars', 'dollaro', 'dollari',
  'gbp', 'jpy', 'cad', 'aud', 'sek', 'nok', 'dkk', 'pln', 'czk',
]);

const CURRENCY_SIGN = /\p{Sc}/u;

/** The dash a price is written with in place of its cents or its francs, parted from the number by a
 *  point or a comma: `49.–`, `49,-`, `–.50`, also with a word written onto it (`49.–inkl.`). A dash
 *  with neither is a range or punctuation. */
const PRICE_DASH = /\p{Nd}[.,][\p{Pd}\u2212]{1,3}(?!\p{Nd})|(?<![\p{L}\p{Nd}])[\p{Pd}\u2212]{1,3}[.,]\p{Nd}{2}(?!\p{Nd})/u;

/** Characters a page shows as nothing. */
const UNSHOWN = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

/** Whether `text`, its character references decoded, names a currency, as a word of its own or
 *  written on a number (`CHF49`), or a number with a price dash. */
export function namesPrice(text: string): boolean {
  const written = text.replace(UNSHOWN, '');
  // The sign before the folding, which writes one of them (U+20A8) as letters.
  if (CURRENCY_SIGN.test(written)) return true;
  const shown = written.normalize('NFKC');
  if (PRICE_DASH.test(shown)) return true;
  for (const [word] of shown.normalize('NFD').replace(/\p{M}/gu, '').matchAll(/\p{L}+/gu)) {
    if (CURRENCY_WORDS.has(word.toLowerCase())) return true;
  }
  return false;
}
