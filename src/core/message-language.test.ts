import { describe, it, expect } from 'vitest';
import { messageLanguage, messageReading } from './message-language.js';

describe('messageLanguage', () => {
  it('reads English messages as English, also with German names and places in them', () => {
    expect(messageLanguage('Please make exactly these three tool calls, one after the other, without asking.')).toBe('en');
    expect(messageLanguage('Summarize the open invoices from Keller AG in Zürich.')).toBe('en');
    expect(messageLanguage('Orders go out on Mondays to Müller AG, and we pay within 30 days.')).toBe('en');
  });

  it('reads German messages as German', () => {
    expect(messageLanguage('Welche Rechnungen sind diesen Monat noch offen?')).toBe('de');
    expect(messageLanguage('Plane einen Massenlauf für meinen Shopify-Shop: bessere SEO-Titel für alle aktiven Produkte.')).toBe('de');
    expect(messageLanguage('Schreib mir bitte eine kurze Offerte für die Keller AG.')).toBe('de');
  });

  it('does not count a quoted passage, inline code or a link', () => {
    expect(messageLanguage('The customer wrote: „Ich will jede Änderung zuerst in einer Vorschau sehen, bevor ich sie freigebe.“ What should I answer?')).toBe('en');
    expect(messageLanguage('Der Kunde schrieb: "We only want to see the preview before we approve it." Was antworte ich ihm?')).toBe('de');
    expect(messageLanguage('Was bedeutet `the value is not set for this key` in der Meldung von https://example.com/the/api/for/you?')).toBe('de');
  });

  it('leaves undecided what the words do not settle: another language, a short reply, a mixed message', () => {
    expect(messageLanguage('Bonjour, pouvez-vous préparer une offre pour la société Dupont ?')).toBeNull();
    expect(messageLanguage('ok, mach')).toBeNull();
    expect(messageLanguage('ok, run it')).toBeNull();
    expect(messageLanguage('Call the open-meteo API for Zürich und sag mir, ob es morgen regnet.')).toBeNull();
    expect(messageLanguage('')).toBeNull();
  });

  it('leaves every other offered language undecided, not English', () => {
    for (const message of [
      'On a besoin de toi, il me faut une réponse avant vendredi.',
      'Non mi piace, a me sembra che il prezzo sia troppo alto e no.',
      'No me gusta, a mi me parece que el precio es muy alto.',
      'Dit is een test en het is belangrijk voor ons bedrijf.',
      'Eu não sei se a reunião do projeto é amanhã, me diga.',
      'Jag bor i Stockholm och jag har en bil i garaget.',
      'Puoi mandare la fattura a Marco e a Giulia entro domani?',
      'Yo no se si mi jefe is in the office today.',
    ]) expect(messageLanguage(message), message).toBeNull();
  });

  it('leaves undecided a message whose opening instruction is in the other language than the pasted text', () => {
    expect(messageLanguage('Bitte beantworte diese Mail kurz:\n\nHi, could you send us the updated price list for the spring season? We would like to place an order by Friday and need the new numbers for that.')).toBeNull();
    expect(messageLanguage('Fass das zusammen: The quarterly report shows that revenue grew by 4 % and that the costs of the new warehouse were higher than planned.')).toBeNull();
    expect(messageLanguage('Summarize this for me: Der Quartalsbericht zeigt, dass der Umsatz um 4 % gewachsen ist und die Kosten für das neue Lager höher waren als geplant.')).toBeNull();
    expect(messageLanguage('Please summarize: Der Quartalsbericht zeigt, dass der Umsatz um 4 % gewachsen ist und die Kosten für das neue Lager höher waren als geplant.')).toBeNull();
    expect(messageLanguage('Bitte zusammenfassen: The quarterly report shows that revenue grew by 4 % and that the costs of the new warehouse were higher than planned.')).toBeNull();
    // Control: an opening in the same language decides as before.
    expect(messageLanguage('Please make exactly these three tool calls, one after the other, without asking: 1) api_setup with action list.')).toBe('en');
  });

  it('still decides ordinary German and English work messages with mail words, addresses and abbreviations', () => {
    expect(messageLanguage('Bitte schick die E-Mail an Anna und kopiere die E-Mail-Adresse in den Verteiler.')).toBe('de');
    expect(messageLanguage('Please forward the e-mail to Anna and add her e-mail address to the list.')).toBe('en');
    expect(messageLanguage('Schreib eine Antwort an info@firma.de und an verkauf@firma.de, dass wir am Montag liefern.')).toBe('de');
    expect(messageLanguage('Please send the offer to info@müller-ag.ch and to the-agency.co.uk before we talk to them.')).toBe('en');
    expect(messageLanguage('Die neue EU-Richtlinie gilt ab Januar, z.B. für alle Shops in der EU, und wir müssen das prüfen.')).toBe('de');
    expect(messageLanguage('Bitte prüfe die Verträge mit SAP SE und verschiebe den Termin mit Herrn de Vries auf Mi.')).toBe('de');
  });

  it('lets one word of the other language at the start stand, not decide', () => {
    expect(messageLanguage('Thanks! Kannst du mir bitte die offenen Rechnungen von diesem Monat zeigen?')).toBe('de');
    expect(messageLanguage('Check: sind alle Bestellungen von dieser Woche schon bei uns im System?')).toBe('de');
  });

  it('reads only the start of a long message', () => {
    const german = 'Welche Rechnungen sind diesen Monat noch offen? ';
    const english = 'Please show me the open invoices for this month and the ones that are due. ';
    // German at the start, then far more English than the start could outweigh.
    expect(messageLanguage(german + ' '.repeat(4000) + english.repeat(200))).toBe('de');
  });

  it('answers within a second for a long message', () => {
    const started = Date.now();
    expect(messageLanguage('Bitte prüfe diesen Wert: ' + 'x7'.repeat(100_000))).toBe('de');
    expect(Date.now() - started).toBeLessThan(1000);
  }, 10_000);

  it('does not count the code of a code block the cut leaves open', () => {
    const question = 'Warum geht das nicht, und was muss ich bei diesem Code ändern? ';
    const code = 'if (this.value) { return from(this.items).filter((it) => it.is(not)); }\n'.repeat(80);
    expect(messageLanguage(question + '```ts\n' + code + '```\nDanke!')).toBe('de');
  });

  it('does not count the part of a word the cut leaves', () => {
    // One word of another language, and the cut keeps "de" of "der": two would leave it undecided.
    const start = 'Welche Rechnungen sind diesen Monat noch offen? Le ';
    expect(messageLanguage(start + ' '.repeat(3998 - start.length) + 'der Kunde wartet.')).toBe('de');
  });

  it('counts words spelled alike in both languages for neither side', () => {
    // "in", "an", "will", "am", "also", "so", "was", "die", "es", "da": none of them may decide.
    expect(messageLanguage('in an will am also so was die es da')).toBeNull();
  });
});

describe('messageReading', () => {
  it('tells a message in a third language from one too short to tell', () => {
    expect(messageReading('Ciao, puoi preparare un\'offerta per la ditta Rossi entro venerdì?')).toBe('other');
    expect(messageReading('Bonjour, pouvez-vous préparer une offre pour la société Dupont ?')).toBe('other');
    expect(messageReading('ok, mach')).toBeNull();
    expect(messageReading('Erledigt.')).toBeNull();
    expect(messageReading('Done.')).toBeNull();
  });

  it('reads German and English as messageLanguage does, and is null wherever it is', () => {
    const cases = [
      'Schreib mir bitte eine kurze Offerte für die Keller AG über 20 Stunden Beratung.',
      'Please draft a short quote for Nordglas GmbH for 20 hours of consulting.',
      'Ciao, puoi preparare un\'offerta per la ditta Rossi entro venerdì?',
      'ok',
    ];
    for (const m of cases) {
      const reading = messageReading(m);
      expect(reading === 'other' ? null : reading).toBe(messageLanguage(m));
    }
  });
});
