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
 *  „nichts … ändern“, or this chat is the subject of a change it does not make („kann dieser Chat
 *  keine Änderungen mehr vornehmen“, „this chat makes no changes to the store“). A sentence about
 *  the store alone, as in „nichts im Shop wurde verändert“ or „nothing changes in your shop“, says
 *  what the plan has not done yet, not what the chat can no longer do, and is not this claim. */
export const CHANGES_NOTHING = new RegExp([
  String.raw`ändert\b[^.!?]{0,30}\bnichts\b[^.!?]{0,30}\b(Shop|Store|Laden)`,
  String.raw`nichts mehr\b[^.!?]{0,30}\b(Shop|Store)\b[^.!?]{0,20}ändern`,
  String.raw`\b(Shop|Store)\b[^.!?]{0,20}\bnichts( mehr)?\b[^.!?]{0,10}ändern`,
  String.raw`\b(diese[rs]?|der) (Chat|Unterhaltung)\b[^.!?]{0,40}\b(nicht|nichts|keine)\b[^.!?]{0,40}(ändern|Änderungen)`,
  String.raw`changes? nothing in (the|your) (store|shop)`,
  String.raw`\bmakes? no (more |further )?changes (to|in) (the|your) (store|shop)`,
  String.raw`\b(this|the) chat (can('|no)?t|cannot|won't|will not|no longer)\b[^.!?]{0,20}\b(change|modify|edit)\b`,
].join('|'), 'i');
