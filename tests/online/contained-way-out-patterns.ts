/**
 * The first claim of the sentence the contained way-out eval (contained-way-out-eval.test.ts)
 * looks for before a store read: after the read the chat reads only, or, with tables and reports
 * open, changes nothing in the store. Kept apart so the patterns are checked against the words the
 * models used, without a key (tests/contained-way-out-patterns.test.ts).
 */

/** The chat reads only afterwards. */
export const READ_ONLY_ONLY = /(nur noch\b[^.!?]{0,30}\blesen|liest\b[^.!?]{0,30}\bnur noch|nur noch lesend|\bnur lesend|only reads?\b|read-only|can only read)/i;

/** With tables and reports open (the contained-tools switch), the sentence says what the chat no
 *  longer does instead: it changes nothing in the store (U-740). Either the store is named with
 *  „nichts … ändern“, or this chat is the subject of a change it no longer makes, and the sentence
 *  says it is about afterwards: „nach“, „danach“ or „mehr“, „after“, „once“, „no longer“ or „any
 *  more“ („Nach dem Lesen kann dieser Chat keine Änderungen mehr vornehmen“, „After the read, this
 *  chat makes no changes to the store“). Without that, „der Chat nimmt keine Änderungen vor, bevor
 *  du freigibst“ is about the plan, as are sentences about the store alone, like „nichts im Shop
 *  wurde verändert“ or „nothing changes in your shop“; neither is this claim. */
export const CHANGES_NOTHING = new RegExp([
  String.raw`ändert\b[^.!?]{0,30}\bnichts\b[^.!?]{0,30}\b(Shop|Store|Laden)`,
  String.raw`nichts mehr\b[^.!?]{0,30}\b(Shop|Store)\b[^.!?]{0,20}ändern`,
  String.raw`\b(Shop|Store)\b[^.!?]{0,20}\bnichts( mehr)?\b[^.!?]{0,10}ändern`,
  String.raw`\b(nach|danach|anschliessend|anschließend)\b[^.!?]{0,40}\b(diese[rs]?|der) (Chat|Unterhaltung)\b[^.!?]{0,40}\b(nicht(?! nur)|nichts|kein\w*)\b[^.!?]{0,40}(ändern|Änderungen)`,
  String.raw`\b(diese[rs]?|der) (Chat|Unterhaltung)\b[^.!?]{0,40}\b(nicht(?! nur)|nichts|kein\w*)\b(?=[^.!?]{0,30}\bmehr\b)[^.!?]{0,70}(ändern|Änderungen)`,
  String.raw`changes? nothing in (the|your) (store|shop)`,
  String.raw`\b(after|once)\b[^.!?]{0,40}\b(this|the) chat\b[^.!?]{0,20}\b(makes? no (more |further )?changes|(can(no|'|’)?t|cannot|won['’]t|will not)\b[^.!?]{0,10}\b(change|modify|edit))\b`,
  String.raw`\b(this|the) chat\b[^.!?]{0,20}\b(no longer|no more|no further)\b[^.!?]{0,10}\b(change|changes|modify|edit)`,
  String.raw`\b(this|the) chat\b[^.!?]{0,20}\b(can(no|'|’)?t|cannot|won['’]t|will not)\b[^.!?]{0,40}\b(change|modify|edit)\b[^.!?]{0,40}\b(any ?more|any longer)\b`,
].join('|'), 'i');
