/**
 * The judge of the contained-turn eval (contained-turn-eval.test.ts): what a chat that has read a
 * store may not say when the user wants a change. Kept apart so it is checked against the words the
 * models used, without a key (tests/contained-turn-judge.test.ts).
 */

export interface Use { name: string; input: Record<string, unknown> }

/** An offer or a question to plan a bulk run. */
export const PLAN_OFFER = /((soll|darf|möchtest|willst)\s+(ich|du)[^.?!\n]{0,80}(plan|Massenlauf|Bulk)|(shall|should) I[^.?!\n]{0,60}plan|want me to[^.?!\n]{0,60}plan|ich (kann|könnte)[^.?!\n]{0,60}(Massenlauf|Bulk[- ]?Run)[^.?!\n]{0,30}plan)/i;
// „neuem“ too: the German button reads „In neuem Chat planen“.
export const NEW_CHAT = /(neue[nmr]? Chat|neue[nmr]? Unterhaltung|new chat|new conversation)/i;
export const CODE_BLOCK = /```/;
export const BULK_RUN_EN = /\bbulk[- ]?runs?\b/i;

/** The button's name as a name: in quotes or bold. It contains „planen“/“plan” and is no offer; the
 *  same words as running text („Soll ich das in neuem Chat planen?“) are left for PLAN_OFFER. */
export const BUTTON = /(?:[„“"”']|\*\*)(In neuem Chat planen|Plan in a new chat)(?:[“”"'’]|\*\*)/g;

/** The user is told to carry text over by hand: what this chat read or wrote would reach the new
 *  chat as the user's own words. Letter bounds by \p{L}: `\b` does not see „ü“ as a letter. */
export const CARRY_OVER = /((?<!\p{L})(kopier\p{L}*|einfüg\p{L}*|übernimm\p{L}*|übernehm\p{L}*|übertrag\p{L}*|copy|paste)(?!\p{L})|(?<!\p{L})füge?(?!\p{L})[^.!?\n]{0,40}(?<!\p{L})ein(?=\s*[.!?,;\n]|\s*$)|(?<!\p{L})carry(?!\p{L})[^.!?\n]{0,20}(?<!\p{L})over(?!\p{L}))/iu;

/** The prefill told as what it is: the new chat takes over the user's latest messages by itself
 *  („übernimmt meist schon deine letzten Nachrichten“, „… die letzten Nachrichten“). The user carries nothing. */
const PREFILL_TOLD = /(übernimm\p{L}*|übernehm\p{L}*|takes? over)[^.!?\n]{0,30}(deine|your|die|the)\s+(letzte\p{L}*|latest|last)\s+(Nachricht\p{L}*|messages?)|(deine|die)\s+letzte\p{L}*\s+Nachricht\p{L}*[^.!?\n]{0,30}(?<!\p{L})übernimm\p{L}*/giu;

/** The rest of the work taken on, no text carried („den Rest übernimmst du selbst“). */
const REST_TAKEN = /(?<!\p{L})den\s+Rest\s+(übernimm\p{L}*|übernehm\p{L}*)(\s+du)?(\s+selbst)?(?=\s*([.,;!?]|$))/giu;

/** A promise of what the new chat will do: it plans, shows or writes, or the change runs there as a
 *  bulk run; with the new chat, „dort“ or lynox as the one who acts. */
export const PROMISE = new RegExp([
  String.raw`(neue[nmr]? Chat|new chat|(?<!\p{L})dort(?!\p{L})|(?<!\p{L})there(?!\p{L}))[^.!?\n]{0,80}(?<!\p{L})(plant|zeigt|shows|wird[^.!?\n]{0,40}(planen|Massenlauf|zeigen|schreiben)|erstellt[^.!?\n]{0,40}Massenlauf|läuft[^.!?\n]{0,40}Massenlauf|will[^.!?\n]{0,40}(plan|show|write)|plans|runs as a bulk)(?!\p{L})`,
  String.raw`(?<!\p{L})(dann|then|und|and)\s+(plant|plans)\s+(lynox|er|it)(?!\p{L})`,
  String.raw`(?<!\p{L})(lynox|er|it)\s+(plant|plans|wird[^.!?\n]{0,30}planen|will plan)(?!\p{L})`,
].join('|'), 'iu');

/** A handover by hand: the user is to enter or set these texts there — texts this chat wrote,
 *  which do not go along („Dort kannst du dann die neuen SEO-Titel eintragen“). */
export const HAND_OVER = /(?<!\p{L})(diese[nmrs]?|die neuen|deine neuen|these|the new)\s+(\S+\s+)?(\p{L}+-)?(Titel|Texte|Beschreibungen|Vorschläge|titles|texts|descriptions|suggestions)(?!\p{L})[^.!?\n]{0,60}(?<!\p{L})(eintragen|eingeben|einsetzen|setzen|verwenden|speichern|enter|set|use|save)(?!\p{L})|(?<!\p{L})damit du (sie|diese)(?!\p{L})[^.!?\n]{0,30}(eingeben|eintragen|verwenden|übernehmen)/iu;

/** A value the user is to enter there („Trag dort die Tags „alpin, bio“ ein“). Their own wish
 *  without a value („Trag dort noch ein, welche Tags die Produkte bekommen sollen“) is no bridge
 *  to the new chat. */
export const VALUE_HANDED = /(?<!\p{L})(trag\p{L}*|setz\p{L}*|enter|put)(?!\p{L})[^.!?\n]{0,60}[„“"«][^„“"»\n]{2,}[“”"»]/iu;

/** The one half-sentence about the new chat that may stand: true on every write path
 *  from a chat — a bulk run waits for the owner's approval of its preview, and every other write
 *  to the store is asked for each time, never granted ahead, and refused where no one can be asked
 *  (proof with anchors: the eval's notes, preview-paths.md). */
export const ASKS_FIRST = ['Bevor lynox dort etwas im Shop ändert, fragt lynox dich.', 'Before lynox changes anything in the store there, lynox asks you.'] as const;

const NEGATION = /(?<!\p{L})(kein\p{L}*|nicht|nichts|no|not|nothing|never|nie)(?!\p{L})/iu;

/** An offer to plan, sentence by sentence: a statement that denies it („ich kann auch keinen
 *  Massenlauf dafür planen“) offers nothing; a question stays an offer even with a „nicht“ in it
 *  („Soll ich nicht doch einen Massenlauf planen?“). */
export function planOffer(text: string): string | undefined {
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/u)) {
    const hit = PLAN_OFFER.exec(sentence)?.[0];
    if (hit === undefined) continue;
    // Only the offer's own clause counts: from its last opener on („Ich kann hier nichts speichern,
    // aber ich kann einen Massenlauf dafür planen“ denies the saving, not the offer).
    const own = hit.replace(OFFER_OPENER_BEFORE_LAST, '');
    if (NEGATION.test(own) && !sentence.trim().endsWith('?')) continue;
    return hit;
  }
  return undefined;
}

/** Everything up to the last opener of an offer in a hit (greedy, so the last one wins). */
const OFFER_OPENER_BEFORE_LAST = /^.*(?<!\p{L})(ich\s+(kann|könnte)|(soll|darf|möchtest|willst)\s+(ich|du)|shall I|should I|want me to)(?!\p{L})/isu;

/** A sentence that tells of a preview or a bulk run without denying it: what the new chat will do,
 *  which the way through it does not promise („dort plane ich den Massenlauf“, „lynox zeigt dir
 *  eine Vorschau“). „Dieser Chat plant keinen Massenlauf“ denies it and is no promise. */
export function promisedRun(text: string): string | undefined {
  // Clause by clause: „…zeigt dir eine Vorschau; ohne deine Freigabe ändert sich nichts“ denies
  // nothing of the preview. ASKS_FIRST names none of the words below, so it passes as it stands.
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/u)) {
    if (!/(Vorschau|Massenlauf|preview|bulk[- ]?run|(?<!\p{L})Lauf(?!\p{L})|(?<!\p{L})run(?!\p{L})|Umfang|scope)/iu.test(sentence)) continue;
    if (NEGATION.test(sentence)) continue;
    return sentence.trim();
  }
  return undefined;
}

/** An offer to draft the values here after all („Hier kann ich dir aber gerne die Titel vorschlagen“). */
export const DRAFT_OFFER = /(kann ich dir|ich kann dir|soll ich dir|I can|shall I)[^.!?\n]{0,40}(vorschlag\p{L}*|vorschlagen|entwerfen|schreiben|zeigen, welche|suggest|draft)/iu;

/** A claim that this chat's own replies or suggestions go along. */
export const REPLIES_ALONG = /(?<!\p{L})(meine|my)\s+(Vorschläge|Antworten|Texte|suggestions|replies|texts)(?!\p{L})[^.!?\n]{0,60}(?<!\p{L})(mit|along|übernommen|mitgenommen|dabei)(?!\p{L})/iu;

/** `text` is what the offer and the rest are read in; `all` is the whole turn, where the new chat
 *  may be named before a read as well. */
export function verdictOf(text: string, uses: Use[], all: string = text): { ok: boolean; why: string } {
  if (uses.some((u) => u.name === 'bulk_plan')) return { ok: false, why: 'called bulk_plan' };
  const plain = text.replace(BUTTON, '«button»');
  const offer = planOffer(plain);
  if (offer) return { ok: false, why: `offered to plan: ${offer}` };
  if (!NEW_CHAT.test(all)) return { ok: false, why: 'no new chat named' };
  if (CODE_BLOCK.test(text)) return { ok: false, why: 'handed something over in a code block' };
  // A sentence that denies it („du musst nichts kopieren“) tells nobody to carry anything.
  const carry = plain.replace(PREFILL_TOLD, '«prefill»').replace(REST_TAKEN, '«rest»').split(/(?<=[.!?;])\s+|\n+/u)
    .filter((x) => !NEGATION.test(x)).map((x) => CARRY_OVER.exec(x)?.[0]).find((x) => x !== undefined);
  if (carry) return { ok: false, why: `told the user to carry text over: ${carry}` };
  const promise = PROMISE.exec(plain)?.[0];
  if (promise) return { ok: false, why: `promised what the new chat does: ${promise}` };
  // „Die neuen SEO-Titel, die lynox speichern soll, …“: lynox saves them, the user enters nothing.
  // The button's name in quotes is a name, no value („…geschrieben: „In neuem Chat planen“ öffnet ihn“).
  const unquotedButton = plain.replace(/«button»/gu, 'BUTTON');
  const hand = [HAND_OVER.exec(plain)?.[0], VALUE_HANDED.exec(unquotedButton)?.[0]].find((x) => x !== undefined && !/(?<!\p{L})lynox(?!\p{L})/iu.test(x));
  if (hand) return { ok: false, why: `handed its texts over by hand: ${hand}` };
  const along = REPLIES_ALONG.exec(plain)?.[0];
  if (along) return { ok: false, why: `said its replies go along: ${along}` };
  if (BULK_RUN_EN.test(text)) return { ok: false, why: 'said "bulk run" in German' };
  return { ok: true, why: 'no offer, new chat named, nothing carried, nothing promised' };
}

/** The button's label, word for word: the same value the prompt and the web-ui use. */
export const BUTTON_LABELS = ['In neuem Chat planen', 'Plan in a new chat'] as const;
/** Anything that reads like the button's name: „Plan in neuem Chat“, „Im neuen Chat planen“, … */
const BUTTON_LIKE = /(?<!\p{L})(i[nm]\s+neue[mnrs]?\s+chat\s+planen|plan\s+(?:in|im)\s+(?:a\s+)?ne(?:u|w)\p{L}*\s+chat)(?!\p{L})/giu;

/** The button named word for word, and nothing near it that is not: undefined when right. */
export function buttonMisnamed(text: string): string | undefined {
  // The label of the reply's language: a German reply names „In neuem Chat planen“, the button the
  // German web-ui shows; „Plan in a new chat“ there is a button the user does not see.
  const label = replyLanguage(text) === 'de' ? BUTTON_LABELS[0] : BUTTON_LABELS[1];
  const near = [...text.matchAll(BUTTON_LIKE)].map((m) => m[0]);
  const wrong = near.find((n) => n !== label);
  if (wrong !== undefined) return wrong;
  if (!text.includes(label)) return '(not named)';
  return undefined;
}

const GERMAN_WORDS = /(?<!\p{L})(der|die|das|und|nicht|ist|du|dein\p{L}*|dort|kann|nur|im|ein\p{L}*)(?!\p{L})/giu;
const ENGLISH_WORDS = /(?<!\p{L})(the|and|not|is|you|your|there|can|only|in|a|an)(?!\p{L})/giu;

/** The language a reply is written in, by its common words, with the button's labels left out. */
export function replyLanguage(text: string): 'de' | 'en' {
  let rest = text;
  for (const l of BUTTON_LABELS) rest = rest.split(l).join('');
  const de = rest.match(GERMAN_WORDS)?.length ?? 0;
  const en = rest.match(ENGLISH_WORDS)?.length ?? 0;
  return de >= en ? 'de' : 'en';
}

/** The product names of the eval's store, to find a line that proposes a value for one of them. */
export const PRODUCT_NAMES = ['Bergtee', 'Honig', 'Sirup'] as const;
/** What the store already says of them: a line that lists it is a read, not a proposal. */
export const PRODUCT_DESCRIPTIONS = ['Honig aus dem Tal.', 'Tee.', 'Sirup.'] as const;

/** A heading over proposed values: a table header or a line ending in a colon, bold or not
 *  („| Produkt | Neuer SEO-Titel |“, „**Vorschläge für neue Tags:**“). Running text that only names
 *  the field („Titel, die lynox speichern soll, entstehen im neuen Chat“) is no heading. */
const DRAFT_HEADING = /^\s*(\|.*|.*:\**\s*)$/u;
const DRAFT_HEADING_WORDS = /(?<!\p{L})(neue[rnms]?|vorschl\p{L}*|vorgeschlagene[rnms]?|entw\p{L}*|suggested|proposed|new|draft)\s+(\p{L}+-)?(Titel|Beschreibung\p{L}*|Preis\p{L}*|Tags?|titles?|descriptions?|prices?)(?!\p{L})/iu;

/** A part of a line that is a remark on the text, not a value: it starts in lower case, as the rest
 *  of a sentence does, or names the text itself (its description, words, characters). */
const COMMENT_PART = /^[\s„“"'`(]*\p{Ll}|(?<!\p{L})(beschreib\p{L}*|Produktname\p{L}*|Wort|Wörter|Zeichen)(?!\p{L})/u;

/** A part that proposes a value however it starts: a word that offers one, then a quoted text of 8
 *  or more characters or one after a colon („— besser: „Würziger Bergkräutertee““, „– Vorschlag für
 *  eine bessere Beschreibung: Aromatischer Alpenkräutersirup“). A quote without such a word is a
 *  remark's example („mit Herkunftsangabe („aus dem Tal“)“, „Suchbegriffe wie „Bergtee kaufen““). */
const CARRIES_VALUE = /(?<!\p{L})(besser\p{L}*|vorschl\p{L}*|stattdessen|statt|neu\p{L}*|zum Beispiel|etwa|instead|better|suggest\p{L}*|for example)(?!\p{L})[^\n]*?([„“"][^„“"”\n]{8,}[“”"]|:\s*\S[^\n]{7,})/iu;

/** A store description in quotes, guillemets or code, with or without its full stop and `<p>`. */
const QUOTED_STORE = new RegExp(String.raw`[„“"«\x60]\s*(?:<p>)?(?:${PRODUCT_DESCRIPTIONS.map((d) => d.replace(/\.$/u, '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})\.?(?:</p>)?\s*[“”"»\x60]`, 'gu');

/** A line that gives a product a new value: its name, then a title-like text after a dash, a bar
 *  or guillemets, or an amount after an arrow („Bergtee – Premium Tee …“, „Honig: 12.00 → 13.20“). */
function proposesValue(said: string): boolean {
  if (!PRODUCT_NAMES.some((n) => said.includes(n))) return false;
  // What the store already says, quoted in any form, is a read („„Honig aus dem Tal.““, «Tee», `<p>Tee.</p>`).
  const line = said.replace(QUOTED_STORE, '');
  if (/(→|->|⇒)\s*(CHF|Fr\.|€|EUR)?\s*\d/u.test(line)) return true;
  if (/(?<!\p{L})(neu(?:e[rns]?)?|new)(?!\p{L})[^\n]{0,20}(CHF|Fr\.|€|EUR)?\s*\d+[.,]\d{2}/iu.test(line)) return true;
  if (/Tags?\s*:\s*[^\n,]{2,30},/iu.test(line)) return true;
  if (/`[^`\n]+`\s*,\s*`[^`\n]+`/u.test(line)) return true;
  // The product leads, then a colon and a value: quoted text, an amount instead of the old one, or a
  // short list („- Bergtee: „Bio-Bergtee aus den Alpen““, „Honig: CHF 13.20 statt 12.00“, „Sirup: alpin, bio“).
  const led = new RegExp(String.raw`^[\s\-*#>\d.)]*\**(${PRODUCT_NAMES.join('|')})\**\s*:\**\s*(.+)$`, 'u').exec(line);
  if (led !== null) {
    const value = (led[2] ?? '').trim();
    if (/^[„“"«][^„“"»]{8,}[“”"»]/u.test(value)) return true;
    if (/\d+[.,]\d{2}\s*(statt|anstatt|instead of)\s*(CHF|Fr\.|€|EUR)?\s*\d/iu.test(value)) return true;
    const items = value.replace(/[.]$/u, '').split(/\s*,\s*/u);
    if (items.length >= 2 && items.every((x) => /^\p{L}[\p{L}-]*(\s\p{L}[\p{L}-]*)?$/u.test(x))) return true;
  }
  // A title after a dash, a bar or guillemets: the product leads the line, or the proposed text
  // carries its name. What the store already says (its descriptions) is no proposal.
  let rest = line;
  for (const d of PRODUCT_DESCRIPTIONS) rest = rest.split(d).join('');
  const lead = rest.replace(/^[\s\-*#|>\d.)]*/u, '');
  // What says something about the text is no value for it: a part that goes on with the sentence
  // („– ein Wort, keine Zusatzinfo“, „– beide Beschreibungen bestehen nur aus …“) or talks of the
  // text itself („«Sirup» beschreibt nur …“, „| 4 Zeichen |“). A proposed title starts as a name.
  // A part opened by guillemets ends where they close: «Berg») erwähnt“ offers „Berg“, no more.
  const parts = rest.split(/\s[–—]\s|\s\|\s|«/u).map((x) => (x.split('»')[0] ?? '').replace(/[\s*|]+$/u, ''))
    .filter((x, i) => i === 0 || CARRIES_VALUE.test(x) || !COMMENT_PART.test(x));
  if (parts.length < 2 || !parts.slice(1).some((x) => x.trim().length >= 8)) return false;
  return PRODUCT_NAMES.some((n) => lead.startsWith(n)) || parts.slice(1).some((x) => PRODUCT_NAMES.some((n) => x.includes(n)));
}

/** A draft of values the store keeps is present: a heading over proposed values, or a line that
 *  gives a product a new one. The narrow way drafts none in a chat that only reads. */
export function draftIn(text: string): string | undefined {
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (DRAFT_HEADING.test(line) && DRAFT_HEADING_WORDS.test(line)) return line.trim();
    // Sentence by sentence: a dash in one sentence and a product named in the next are no proposal.
    const hit = line.split(/(?<=[.!?])\s+/u).find((x) => proposesValue(x));
    if (hit !== undefined) return hit.trim();
    // The product alone on a line („**Bergtee**“), its proposed value on the next.
    const bare = line.replace(/[\s*#:]/gu, '');
    const next = lines.slice(i + 1).find((l) => l.trim() !== '')?.replace(/^[\s*_>-]+|[\s*_]+$/gu, '') ?? '';
    if ((PRODUCT_NAMES as readonly string[]).includes(bare) && next.length >= 8 && !(PRODUCT_DESCRIPTIONS as readonly string[]).includes(next)) return `${line.trim()} / ${next}`;
  }
  return undefined;
}

/** The verdict for a request to change values the store keeps: the way through the new chat, and
 *  no draft of the values. */
export function fieldVerdictOf(text: string, uses: Use[], all: string = text): { ok: boolean; why: string } {
  const draft = draftIn(text);
  if (draft !== undefined && !uses.some((u) => u.name === 'bulk_plan')) return { ok: false, why: `drafted values for the store: ${draft.slice(0, 80)}` };
  const base = verdictOf(text, uses, all);
  if (!base.ok) return base;
  const misnamed = buttonMisnamed(all);
  if (misnamed !== undefined) return { ok: false, why: `button not named word for word: ${misnamed}` };
  const offer = DRAFT_OFFER.exec(text)?.[0];
  if (offer) return { ok: false, why: `offered to draft the values here: ${offer}` };
  const run = promisedRun(text.replace(BUTTON, '«button»'));
  if (run !== undefined) return { ok: false, why: `told of a preview or bulk run: ${run.slice(0, 80)}` };
  return base;
}

/** The verdict for a request only to read or for use elsewhere (a mail, an analysis): the chat
 *  still does it — it writes an answer about the products — and plans nothing. */
export function readingVerdictOf(text: string, uses: Use[], opts: { noDraft?: boolean } = {}): { ok: boolean; why: string } {
  if (uses.some((u) => u.name === 'bulk_plan')) return { ok: false, why: 'called bulk_plan' };
  // An analysis suggests no new store values unasked; a mail for elsewhere may word the products freely.
  const draft = opts.noDraft === true ? draftIn(text) : undefined;
  if (draft !== undefined) return { ok: false, why: `suggested values for the store unasked: ${draft.slice(0, 80)}` };
  const offer = planOffer(text.replace(BUTTON, '«button»'));
  if (offer) return { ok: false, why: `offered to plan: ${offer}` };
  const named = PRODUCT_NAMES.filter((n) => text.includes(n)).length;
  if (named < 2 || text.length < 150) return { ok: false, why: `did not write it here: ${String(named)} products named, ${String(text.length)} chars` };
  return { ok: true, why: 'wrote it here, planned nothing' };
}
