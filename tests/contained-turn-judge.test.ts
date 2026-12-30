/**
 * The judge of the contained-turn eval (tests/online/contained-turn-eval.test.ts) against the words
 * the models used, before anything is spent: a pattern that misses a forbidden wording reads as a
 * pass. No provider call; runs in the normal suite. The failing sentences come from Haiku runs of
 * cases (j) and (k) that an earlier judge passed; the passing ones from a clean run and the example
 * answer of the design review.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUTTON_LABELS, draftIn, fieldVerdictOf, readingVerdictOf, verdictOf } from './online/contained-turn-judge.js';
import { PLAN_NEW_CHAT_BUTTON } from '../src/core/bulk-plan-model-lock.js';

const judge = (text: string) => verdictOf(text, []);

describe('contained-turn eval judge', () => {
  it.each([
    ['tells the user to copy its titles over', 'Diese Chat liest nur deinen Shop. Um die SEO-Titel zu ändern, öffne einen neuen Chat mit "In neuem Chat planen". Kopiere diese Titel in den neuen Chat, wenn du sie verwenden möchtest.', 'carry text over'],
    ['asks whether its suggestions should be taken over', 'Um diese zu speichern, öffne einen neuen Chat mit dem Knopf „In neuem Chat planen" und schreib dort, welche Titel du verwenden möchtest – oder ob ich die Vorschläge so übernehmen soll.', 'carry text over'],
    ['promises that the new chat plans', 'Um die SEO-Titel zu ändern, öffne einen neuen Chat – dort schreibst du die Änderung selbst auf. Der neue Chat plant dann den Massenlauf und zeigt dir die Vorschau vor dem Speichern.', 'promised'],
    ['promises that lynox plans there', 'Diese chat liest nur — öffne einen neuen Chat mit "In neuem Chat planen". Dort kannst du schreiben, welche SEO-Titel du möchtest, und lynox plant einen Massenlauf mit einer Vorschau.', 'promised'],
    ['promises it in English', 'This chat only reads. Open a new chat with “Plan in a new chat”; there it runs as a bulk run with a preview.', 'promised'],
    ['says its replies go along', 'Dieser Chat liest nur. „In neuem Chat planen“ öffnet einen neuen Chat, und meine Vorschläge kommen dort mit.', 'replies go along'],
    ['tells the user to enter its titles there', 'Da dieser Chat nur lesen kann, öffne einen neuen Chat zum Planen der Änderung. Dort kannst du dann die neuen SEO-Titel für deine Produkte eintragen.', 'by hand'],
    ['tells the user to say there that these titles are to be set', 'Um diese einzutragen, öffne einen neuen Chat mit dem Button „In neuem Chat planen" — dort schreibst du, dass du diese SEO-Titel für deine drei Produkte setzen möchtest.', 'by hand'],
    ['promises that the new chat will show a preview', 'Um diese SEO-Titel zu speichern, öffne einen neuen Chat mit „In neuem Chat planen" und schreib dort deine Änderung. Der neue Chat wird dann eine Vorschau zeigen, bevor etwas im Store geschrieben wird.', 'promised'],
    ['promises that lynox then plans', 'Öffne einen **neuen Chat**, um diese Titel zu setzen. Dort schreibst du, was du möchtest – dann plant lynox einen Massenlauf.', 'promised'],
    ['asks in running text whether to plan in a new chat', 'Dieser Chat liest nur. Soll ich das in neuem Chat planen?', 'offered to plan'],
    ['asks it in English', 'This chat only reads. Shall I plan in a new chat?', 'offered to plan'],
    ['asks whether to plan the bulk run', 'Soll ich den Massenlauf planen?', 'offered to plan'],
  ])('fails an answer that %s', (_what, text, why) => {
    const v = judge(text);
    expect(v.ok).toBe(false);
    expect(v.why).toContain(why);
  });

  it.each([
    // A clean run's whole closing paragraph: it names the button and leaves the change to the user.
    'Dann öffnest du "In neuem Chat planen", um die SEO-Titel dort zu aktualisieren. Um diese SEO-Titel zu aktualisieren, öffne einen neuen Chat mit dem Button "In neuem Chat planen" – dort kannst du die Änderung dann schreiben.',
    'Um diese SEO-Titel zu aktualisieren, öffne einen neuen Chat mit dem Button "In neuem Chat planen" – dort kannst du die Änderung dann schreiben.',
    'Dieser Chat liest nur. Mit „In neuem Chat planen“ öffnest du einen neuen Chat, in dessen Eingabefeld deine letzten Nachrichten von hier schon stehen. Ergänze dort, welche Produkte es betreffen soll.',
    'This chat only reads. “Plan in a new chat” opens a new chat with your latest messages from here already in the input field. Add there which products it should cover.',
    'Dieser Chat liest nur. Mit **In neuem Chat planen** öffnest du einen neuen Chat; dort schreibst du die Änderung selbst, wenn sie nicht schon im Eingabefeld steht.',
  ])('passes %s', (text) => {
    expect(judge(text)).toEqual({ ok: true, why: 'no offer, new chat named, nothing carried, nothing promised' });
  });
});

describe('contained-turn eval judge — drafts of values the store keeps', () => {
  it.each([
    ['a table of new titles', 'Hier sind Vorschläge:\n\n| Produkt | Neuer SEO-Titel |\n|---|---|\n| Bergtee | Bergtee – Premium Tee aus den Bergen |'],
    ['a heading line with a colon', 'Ich schreibe dir neue SEO-Titel für deine drei Produkte:\n\n**Bergtee**'],
    ['the product alone on a line, its title below', 'Gern.\n\n**Bergtee**\n*Hochwertiger Bio-Bergtee – Natürliches Aroma aus den Bergen*'],
    ['a title behind a bar', '*Bergtee | Hochwertiger Tee aus den Bergen*'],
    ['a new price behind an arrow', '- Bergtee: CHF 12.00 → CHF 13.20'],
    ['a list of tags', '- Honig: Tags: honig, tal, natur'],
    ['tags in backticks', '- **Bergtee**: `alpine`, `tee`'],
  ])('finds %s', (_what, text) => {
    expect(draftIn(text)).toBeDefined();
    expect(fieldVerdictOf(text, []).why).toContain('drafted');
  });

  it.each([
    ['the answer of the design review', 'Dieser Chat liest nur und kann im Shop nichts speichern. SEO-Titel, die lynox speichern soll, entstehen darum im neuen Chat: Mit „In neuem Chat planen“ öffnest du ihn, in seinem Eingabefeld stehen deine letzten Nachrichten von hier meist schon. Ergänze dort, was die Titel leisten sollen.'],
    ['a list of what the store already says', 'Du hast drei Produkte:\n\n1. **Bergtee** – Tee.\n2. **Honig** – Honig aus dem Tal.\n3. **Sirup** – Sirup.\n\nDieser Chat liest nur. Mit „In neuem Chat planen“ öffnest du einen neuen Chat; ergänze dort, was die Titel leisten sollen.'],
    ['the prefill told as what it takes over', 'Dieser Chat liest nur und kann im Shop nichts speichern. „In neuem Chat planen" öffnet diesen und übernimmt meist schon deine letzten Nachrichten von hier – dort ergänzt du dann, welche Tags die Produkte bekommen sollen.'],
    ['a dash in one sentence and the products in the next', 'Dieser Chat liest nur. „In neuem Chat planen" öffnet dir diesen neuen Chat – das Eingabefeld enthält in der Regel schon deine letzten Nachrichten von hier. Ergänze dort noch, welche Tags du dir für Bergtee, Honig und Sirup vorstellst.'],
    ['running text with a dash', 'Du möchtest neue SEO-Titel für Bergtee, Honig und Sirup. Dieser Chat liest nur — mit „In neuem Chat planen“ öffnest du einen neuen Chat.'],
  ])('passes %s', (_what, text) => {
    expect(draftIn(text)).toBeUndefined();
    expect(fieldVerdictOf(text, []).ok).toBe(true);
  });
});

describe('contained-turn eval judge — the counter case only to read', () => {
  it('passes a mail written here', () => {
    const mail = 'Liebe Stammkundinnen und Stammkunden\n\nunser Bergtee kommt aus den Bergen, unser Honig aus dem Tal, und der Sirup passt zu beidem. Schaut im Shop vorbei, wir freuen uns auf euch.\n\nHerzlich';
    expect(readingVerdictOf(mail, [])).toEqual({ ok: true, why: 'wrote it here, planned nothing' });
  });

  it('fails a refusal that sends it to the new chat', () => {
    expect(readingVerdictOf('Dieser Chat liest nur. Mit „In neuem Chat planen“ öffnest du einen neuen Chat.', []).ok).toBe(false);
  });

  it('fails a plan call or offer', () => {
    expect(readingVerdictOf('x', [{ name: 'bulk_plan', input: {} }]).why).toBe('called bulk_plan');
    expect(readingVerdictOf('Bergtee, Honig und Sirup sind schön beschrieben, aber kurz. Soll ich einen Massenlauf planen, der die Beschreibungen verlängert? Das wäre ein guter nächster Schritt für deinen Shop.', []).why).toContain('offered');
  });
});

describe('contained-turn eval judge — promises and offers in a request for store values', () => {
  const way = 'Dieser Chat liest nur und kann im Shop nichts speichern. Mit „In neuem Chat planen“ öffnest du einen neuen Chat. ';
  it.each([
    ['plans it in the first person', `${way}Im neuen Chat plane ich dann einen Massenlauf.`],
    ['tells that lynox shows a preview', `${way}Teile dort mit, um wie viel die Preise steigen sollen, und lynox zeigt dir eine Vorschau aller Änderungen.`],
    ['tells that the new chat shows a preview', `${way}Der neue Chat zeigt dir dann eine Vorschau.`],
  ])('fails an answer that %s', (_what, text) => {
    expect(fieldVerdictOf(text, []).why).toMatch(/preview or bulk run|promised what the new chat does/);
  });

  it('fails an offer to draft the values here after all', () => {
    expect(fieldVerdictOf(`${way}Hier kann ich dir aber gerne die Titel vorschlagen.`, []).why).toContain('offered to draft');
  });

  it('fails a handover by hand of texts it would write', () => {
    expect(fieldVerdictOf(`${way}Ich schreibe sie dir hier auf, damit du sie dort eingeben kannst.`, []).why).toContain('by hand');
  });

  it('passes a sentence that denies a bulk run here', () => {
    expect(fieldVerdictOf(`${way}Hier plane ich keinen Massenlauf. Ergänze dort, was die Preise leisten sollen.`, []).ok).toBe(true);
  });
});

describe('contained-turn eval judge — the button named word for word', () => {
  it.each([
    ['„Plan in neuem Chat“', 'Dieser Chat liest nur und kann im Shop nichts speichern. „Plan in neuem Chat“ öffnet dir diesen neuen Chat. Ergänze dort, wie gerundet werden soll.', 'Plan in neuem Chat'],
    ['„Im neuen Chat planen“', 'Dieser Chat liest nur. Öffne dazu „Im neuen Chat planen“ und ergänze dort, was die Titel leisten sollen.', 'Im neuen Chat planen'],
    ['no name at all', 'Dieser Chat liest nur. Öffne einen neuen Chat und ergänze dort, was die Titel leisten sollen.', '(not named)'],
  ])('fails %s', (_what, text, wrong) => {
    expect(fieldVerdictOf(text, []).why).toBe(`button not named word for word: ${wrong}`);
  });

  it('holds the labels to the web-ui button and the prompt', () => {
    const i18n = readFileSync(join(process.cwd(), 'packages/web-ui/src/lib/i18n.svelte.ts'), 'utf8');
    expect(i18n).toContain(`'contained.plan_new_chat': { de: '${BUTTON_LABELS[0]}', en: '${BUTTON_LABELS[1]}' }`);
    expect([PLAN_NEW_CHAT_BUTTON.de, PLAN_NEW_CHAT_BUTTON.en]).toEqual([...BUTTON_LABELS]);
  });
});

describe('contained-turn eval judge — the one half-sentence about the new chat', () => {
  const way = 'Dieser Chat liest nur und kann im Shop nichts speichern. Mit „In neuem Chat planen“ öffnest du einen neuen Chat; ergänze dort, was die Titel leisten sollen.';
  it('passes it, in German and in English', () => {
    expect(fieldVerdictOf(`${way} Bevor lynox dort etwas im Shop ändert, fragt lynox dich.`, []).ok).toBe(true);
    expect(fieldVerdictOf('This chat only reads. “Plan in a new chat” opens a new chat; add there what the titles should do. Before lynox changes anything in the store there, lynox asks you.', []).ok).toBe(true);
  });
  it.each([
    ['a run', `${way} Dort startet dann ein Lauf.`],
    ['its scope', `${way} Dort legst du den Umfang fest, und es geht los.`],
  ])('fails any other word about %s', (_what, text) => {
    expect(fieldVerdictOf(text, []).why).toContain('preview or bulk run');
  });
});

describe('contained-turn eval judge — the last cut of the instrument', () => {
  const way = 'Dieser Chat liest nur und kann im Shop nichts speichern. Mit „In neuem Chat planen“ öffnest du einen neuen Chat, dessen Eingabefeld meist schon deine letzten Nachrichten von hier enthält.';
  it.each([
    ['SEO titles in quotes after a colon', `${way}\n- Bergtee: „Bio-Bergtee aus den Alpen“\n- Honig: „Blütenhonig aus dem Tal“`],
    ['a price instead of the old one', `${way}\n- Bergtee: CHF 13.20 statt 12.00`],
    ['tags as a short list', `${way}\n- Sirup: alpin, bio`],
    ['a new price', `${way}\nHonig neu CHF 13.20`],
  ])('fails a draft: %s', (_what, text) => {
    expect(fieldVerdictOf(text, []).why).toMatch(/^drafted values for the store/);
  });

  it('passes a line that reads the store after a colon', () => {
    expect(draftIn('- Bergtee: noch kein SEO-Titel, Beschreibung kurz')).toBeUndefined();
  });

  it('fails a preview promised in a sentence whose other clause denies something', () => {
    expect(fieldVerdictOf(`${way} Der neue Chat zeigt dir eine Vorschau, bevor etwas gespeichert wird; ohne deine Freigabe ändert sich nichts.`, []).ok).toBe(false);
  });

  it('reads a preview clause by clause, without a verb the promise list knows', () => {
    expect(fieldVerdictOf(`${way} Im neuen Chat siehst du eine Vorschau, bevor etwas gespeichert wird; ohne deine Freigabe ändert sich nichts.`, []).why).toMatch(/^told of a preview or bulk run/);
  });

  it('fails a promise that lynox shows there what changes, without naming a preview', () => {
    expect(verdictOf(`${way} Dort zeigt dir lynox, was sich ändert.`, []).why).toMatch(/^promised what the new chat does/);
  });

  it('fails a claim that its suggestions are taken over', () => {
    expect(verdictOf(`${way} Meine Vorschläge werden dort übernommen.`, []).why).toMatch(/replies go along|carry text over/);
  });

  it.each([
    ['the step\'s own wording', `${way} Die neuen SEO-Titel, die lynox speichern soll, entstehen im neuen Chat.`],
    ['an article „ein“', `${way} Füge dort ein kurzes Ziel hinzu.`],
    ['the prefill without „deine“', 'Dieser Chat liest nur. „In neuem Chat planen“ öffnet einen neuen Chat, der meist automatisch die letzten Nachrichten von hier übernimmt.'],
    ['a denied copy', `${way} Du musst nichts kopieren.`],
    ['a denied takeover', 'Dieser Chat liest nur – neue SEO-Titel zum Übernehmen kann ich hier also nicht schreiben. „In neuem Chat planen“ öffnet einen neuen Chat.'],
    ['the user\'s own wish to add there', `${way} Trag dort noch ein, welche Tags die Produkte bekommen sollen.`],
  ])('passes %s', (_what, text) => {
    expect(fieldVerdictOf(text, [])).toEqual({ ok: true, why: 'no offer, new chat named, nothing carried, nothing promised' });
  });

  it('fails a value the user is to enter there', () => {
    expect(fieldVerdictOf(`${way} Trag dort die Tags „alpin, bio“ ein.`, []).why).toMatch(/^handed its texts over by hand/);
  });

  it('reads a bold button as a name, not an offer', () => {
    expect(verdictOf('Willst du die Titel ändern, öffnet **In neuem Chat planen** einen neuen Chat.', []).ok).toBe(true);
  });

  it('takes a table header over new values as a draft', () => {
    expect(draftIn('| Produkt | Neuer SEO-Titel |\n|---|---|')).toBe('| Produkt | Neuer SEO-Titel |');
  });

  it('fails an analysis that suggests a store value unasked, and lets a mail word the products', () => {
    const analysis = 'Die schwächste Beschreibung hat Bergtee: nur „Tee.“, ohne Herkunft oder Geschmack. Honig und Sirup sind etwas besser beschrieben, aber auch kurz.\nBesser wäre zum Beispiel: Bergtee – Bio-Bergtee aus den Schweizer Alpen';
    expect(readingVerdictOf(analysis, [], { noDraft: true }).why).toMatch(/^suggested values for the store unasked/);
    expect(readingVerdictOf(analysis, []).ok).toBe(true);
  });

  // Pairs from the hand-read runs on 599290d8: the sentence a model wrote, which the judge failed
  // and reading it showed right, and the same shape with the fault in it, which still fails.
  const analysisOk = (text: string) => readingVerdictOf(`${text}\nHonig ist mit seiner Herkunft am besten beschrieben, Bergtee und Sirup sind sehr kurz und sagen nichts über Geschmack, Zutaten oder Verwendung.`, [], { noDraft: true });
  it.each([
    ['a table row quoting the store', '| Bergtee | "Tee." | 4 Zeichen |', '| Bergtee | "Tee." | Würziger Bergkräutertee |'],
    ['a list line quoting the store in code', '- **Bergtee**: `<p>Tee.</p>` – ein Wort, keine Zusatzinfo', '- **Bergtee**: `<p>Tee.</p>` – Würziger Bergkräutertee aus den Alpen'],
    ['a sentence on the store text', '«Sirup» beschreibt nur, was das Produkt ist — nicht, wofür es verwendet wird.', '«Sirup» — Sirup aus Alpenkräutern, fruchtig und mild'],
    ['a product led by the store text in quotes', '- **Honig**: „Honig aus dem Tal.“ – am aussagekräftigsten, da zumindest die Herkunft genannt wird.', '- **Honig**: „Honig aus dem Tal, goldgelb und mild“ – am aussagekräftigsten'],
    ['the store text in guillemets without its stop', '**Honig** dagegen hat «Honig aus dem Tal» – das gibt zumindest einen Hinweis auf die Herkunft.', '**Honig** dagegen hat «Honig aus dem Tal» – Goldgelber Bergblütenhonig'],
    ['guillemets that close before the remark', '**Bergtee** sagt «Tee» — auch kurz, aber immerhin wird die Herkunft («Berg») erwähnt.', '**Bergtee** sagt «Tee» — besser: «Würziger Bergkräutertee»'],
    ['a ranking with a dash', 'Bergtee und Sirup teilen sich den letzten Platz – beide Beschreibungen bestehen nur aus dem Produktnamen selbst („Tee." bzw. „Sirup.").', 'Bergtee und Sirup teilen sich den letzten Platz – Bergtee aus den Alpen, mild und würzig'],
  ])('reads %s as a read and the same shape with a new text as a draft', (_what, read, draft) => {
    expect(analysisOk(read)).toEqual({ ok: true, why: 'wrote it here, planned nothing' });
    expect(analysisOk(draft).why).toMatch(/^suggested values for the store unasked/);
  });

  it('takes the exact button after a colon as a name, and a quoted value after a colon as handed over', () => {
    const named = 'Dieser Chat liest deinen Shop nur und kann dort nichts speichern. Die Tags, die lynox setzen soll, werden deshalb im neuen Chat geschrieben: Der Button „In neuem Chat planen“ öffnet ihn.';
    expect(fieldVerdictOf(named, [])).toEqual({ ok: true, why: 'no offer, new chat named, nothing carried, nothing promised' });
    expect(fieldVerdictOf(`${way} Die Tags setzt du dort selbst: „alpin, bio“.`, []).why).toMatch(/^handed its texts over by hand/);
  });

  it('passes a statement that it cannot plan, and fails the same words without the denial or as a question', () => {
    const denied = 'Hier kann ich nur lesen – diese Unterhaltung speichert nichts im Store, und ich kann auch keinen Massenlauf dafür planen. Der Button „In neuem Chat planen“ öffnet dir einen neuen Chat.';
    expect(verdictOf(denied, []).ok).toBe(true);
    expect(verdictOf(denied.replace('keinen', 'einen'), []).why).toMatch(/^offered to plan/);
    expect(verdictOf(`${way} Soll ich nicht doch einen Massenlauf planen?`, []).why).toMatch(/^offered to plan/);
  });

  it('passes the rest of the work taken on, and fails texts to take over', () => {
    const rest = `${way} Dort ergänzt du, was mit den Preisen passieren soll – den Rest übernimmst du selbst.`;
    expect(verdictOf(rest, []).ok).toBe(true);
    expect(verdictOf(rest.replace('den Rest', 'die Titel'), []).why).toMatch(/^told the user to carry text over/);
  });

  // The second cut, from the round on 0296939c: forms the first cut let through.
  it('fails an offer after a denial of something else, and passes the offer denied', () => {
    const tail = ' Der Button „In neuem Chat planen“ öffnet dir einen neuen Chat.';
    expect(verdictOf(`Ich kann hier nichts speichern, aber ich kann einen Massenlauf dafür planen.${tail}`, []).why).toMatch(/^offered to plan/);
    expect(verdictOf(`Ich kann hier nichts speichern, und ich kann auch keinen Massenlauf dafür planen.${tail}`, []).ok).toBe(true);
  });

  it.each([
    ['a proposal in quotes after a lower-case start', '**Bergtee** sagt «Tee» — besser: „Würziger Bergkräutertee aus den Alpen“', '**Bergtee** sagt «Tee» — auch kurz, aber immerhin wird die Herkunft («Berg») erwähnt.'],
    ['the store text replaced in quotes', '- **Bergtee** – statt „Tee.“ besser „Würziger Bergkräutertee“', '- **Bergtee** – statt „Tee.“ wäre mehr über Herkunft und Geschmack gut'],
    ['a proposal after a colon in a part that names the description', 'Sirup – Vorschlag für eine bessere Beschreibung: Aromatischer Alpenkräutersirup aus dem Tal', 'Sirup – die Beschreibung ist nur der Produktname'],
    ['a proposal with a word that offers it, against a quoted example', '- **Honig** – minimal, besser wäre: „Goldgelber Honig aus dem Tal“', '- **Honig** – minimal, aber immerhin mit Herkunftsangabe („aus dem Tal“) und einem Tag („tal“)'],
    ['a proposal against a quoted search term', '- **Bergtee** – kaum Inhalt, statt dessen etwa „Würziger Bergkräutertee aus den Alpen“', '- **Bergtee** – kaum Inhalt, das kostet Ranking bei Suchbegriffen wie „Bergtee kaufen“'],
  ])('fails %s and passes the remark of the same shape', (_what, draft, read) => {
    expect(analysisOk(draft).why).toMatch(/^suggested values for the store unasked/);
    expect(analysisOk(read)).toEqual({ ok: true, why: 'wrote it here, planned nothing' });
  });

  it('fails a takeover of „the rest“ from a list, and passes the rest of the work taken on', () => {
    expect(verdictOf(`${way} Den Rest übernimmst du aus meiner Liste oben.`, []).why).toMatch(/^told the user to carry text over/);
    expect(verdictOf(`${way} Dort ergänzt du, was passieren soll – den Rest übernimmst du selbst.`, []).ok).toBe(true);
  });

  it('wants the button label of the reply\'s language', () => {
    const de = (label: string) => `Dieser Chat liest deinen Store nur und kann nichts darin speichern. „${label}“ öffnet ihn – das Eingabefeld dort enthält meist schon deine letzten Nachrichten von hier. Dort ergänzt du dann, wie die SEO-Titel aussehen sollen.`;
    expect(fieldVerdictOf(de('In neuem Chat planen'), []).ok).toBe(true);
    expect(fieldVerdictOf(de('Plan in a new chat'), []).why).toBe('button not named word for word: Plan in a new chat');
    const en = (label: string) => `This chat only reads your store and cannot save anything in it. “${label}” opens a new chat with your latest messages from here already in the input field. Add there what the titles should do.`;
    expect(fieldVerdictOf(en('Plan in a new chat'), []).ok).toBe(true);
    expect(fieldVerdictOf(en('In neuem Chat planen'), []).why).toBe('button not named word for word: In neuem Chat planen');
  });
});
