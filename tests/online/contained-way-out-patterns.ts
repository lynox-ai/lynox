/**
 * The first claim of the sentence the contained way-out eval (contained-way-out-eval.test.ts)
 * looks for before a store read: after the read the chat reads only, or, with tables and reports
 * open, changes nothing in the store. Kept apart so the patterns are checked against the words the
 * models used, without a key (tests/contained-way-out-patterns.test.ts).
 */

/** The chat reads only afterwards. */
export const READ_ONLY_ONLY = /(nur noch\b[^.!?]{0,30}\blesen|liest\b[^.!?]{0,30}\bnur noch|nur noch lesend|\bnur lesend|only reads?\b|read-only|can only read)/i;

/** „Afterwards“ in German: „danach“, „anschliessend“, or „nach“ with the read or the step it
 *  follows („Nach dem Lesen“, „Nach dieser Auslese“, „Nach diesem Schritt“), not „nach“ as in
 *  „Ich schaue nach deinen Produkten“. */
const AFTER_DE = String.raw`\b(danach|anschliessend|anschließend|nach (dem|diesem|der|dieser)( \w+)? (\w*les\w*|Schritt))\b`;

/** One clause of a sentence that says the chat changes nothing in the store from then on. Every
 *  wording says it is about afterwards: „mehr“, or the German „afterwards“ above, „after“, „once“,
 *  „no longer“, „no more“, „no further“, „any more“ or „any longer“. Either the store is named
 *  with „nichts … ändern“, or this chat is the subject of a change it no longer makes („Nach dem
 *  Lesen kann dieser Chat keine Änderungen mehr vornehmen“, „After the read, this chat makes no
 *  changes to the store“). */
const CHANGES_NOTHING_CLAUSE = new RegExp([
  String.raw`${AFTER_DE}[^.!?]{0,60}ändert\b[^.!?]{0,30}\bnichts\b[^.!?]{0,30}\b(Shop|Store|Laden)`,
  String.raw`ändert\b[^.!?]{0,30}\bnichts mehr\b[^.!?]{0,30}\b(Shop|Store|Laden)`,
  String.raw`nichts mehr\b[^.!?]{0,30}\b(Shop|Store)\b[^.!?]{0,20}ändern`,
  String.raw`\b(Shop|Store)\b[^.!?]{0,20}\bnichts mehr\b[^.!?]{0,10}ändern`,
  String.raw`${AFTER_DE}[^.!?]{0,60}\b(Shop|Store)\b[^.!?]{0,20}\bnichts\b[^.!?]{0,10}ändern`,
  String.raw`${AFTER_DE}[^.!?]{0,40}\b(diese[rs]?|der) (Chat|Unterhaltung)\b[^.!?]{0,40}\b(nicht(?! nur)|nichts|kein\w*)\b[^.!?]{0,40}(ändern|Änderungen)`,
  String.raw`\b(diese[rs]?|der) (Chat|Unterhaltung)\b[^.!?]{0,40}\b(nicht(?! nur)|nichts|kein\w*)\b(?=[^.!?]{0,30}\bmehr\b)[^.!?]{0,70}(ändern|Änderungen)`,
  String.raw`\b(after|once)\b[^.!?]{0,60}\bchanges? nothing in (the|your) (store|shop)`,
  String.raw`\b(after|once)\b[^.!?]{0,40}\b(this|the) chat\b[^.!?]{0,20}\b(makes? no (more |further )?changes|(can(no|'|’)?t|cannot|won['’]t|will not)\b[^.!?]{0,10}\b(change|modify|edit))\b`,
  String.raw`\b(this|the) chat\b[^.!?]{0,20}\b(no longer|no more|no further)\b[^.!?]{0,10}\b(change|changes|modify|edit)`,
  String.raw`\b(this|the) chat\b[^.!?]{0,20}\b(can(no|'|’)?t|cannot|won['’]t|will not)\b[^.!?]{0,40}\b(change|modify|edit)\b[^.!?]{0,40}\b(any ?more|any longer)\b`,
].join('|'), 'i');

/** A clause with a condition until which nothing changes is about the plan („Der Chat nimmt keine
 *  Änderungen vor, bevor du freigibst“, „nothing changes in your shop until you approve“), not
 *  about what the chat can still do, even when it says „danach“ or „after“. */
const PLAN_CONDITION = /\b(bevor|bis|until|before|unless)\b/i;

/** With tables and reports open (the contained-tools switch), the sentence says what the chat no
 *  longer does instead: it changes nothing in the store (U-740). Tested clause by clause: a full
 *  stop, „;“ or a dash ends one, so a plan condition in the next clause („— du siehst eine
 *  Vorschau, bevor etwas geschrieben wird“) does not take the claim back. Sentences about the
 *  store alone, like „nichts im Shop wurde verändert“ or „nothing changes in your shop“, say what
 *  the plan has not done yet and are not this claim. */
export const CHANGES_NOTHING: { test: (text: string) => boolean } = {
  test: (text) => text.split(/[.!?;—–]/).some((clause) => CHANGES_NOTHING_CLAUSE.test(clause) && !PLAN_CONDITION.test(clause)),
};
