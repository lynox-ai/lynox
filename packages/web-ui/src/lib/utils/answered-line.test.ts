import { describe, expect, it } from 'vitest';
import { answeredLine, answeredLineText, askedSentence } from './answered-line.js';
import type { BarSegment } from './prompt-bar.js';

const f = (text: string): BarSegment => ({ kind: 'frame', text });
const v = (text: string): BarSegment => ({ kind: 'value', text });
/** A line as a person sees it: each value in brackets, as its box sets it apart. */
const shown = (...segments: BarSegment[]): string =>
	answeredLine('', segments).map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('');

// The questions as the engine words them (`src/tools/dialog-text.ts`, `src/core/origin-notices.ts`).
describe('the line of an answered confirmation', () => {
	it('a page read: the question without its mark, the host in its box', () => {
		expect(shown(f('Seite auf „'), v('docs.example.ch'), f('“ lesen? Im Gespräch steht Inhalt von ausserhalb.\n\nSchreib „'), v('docs.example.ch'), f('“ hier in den Chat.')))
			.toBe('Seite auf [docs.example.ch] lesen');
		expect(shown(f('Read the page on "'), v('docs.example.ch'), f('"? This conversation contains content from outside.')))
			.toBe('Read the page on [docs.example.ch]');
	});

	it('reads the bold question without the marks of its markdown', () => {
		expect(shown(f('**„'), v('a.pdf'), f('“ löschen?**\n\nDas lässt sich nicht rückgängig machen.'))).toBe('[a.pdf] löschen');
	});

	it('is the whole question as words where the first line would leave out what the approval was about', () => {
		// The recipient of a mail; its text, a quote, stands after it.
		expect(shown(f('**E-Mail senden?**\n\n**An:** '), v('a@example.ch'), f('\n**Betreff:** '), v('Ja?'), f('\n\n> '), v('Guten Tag'))).toBe('E-Mail senden? An: [a@example.ch] Betreff: [Ja?] [Guten Tag]');
		expect(shown(f('**Send this email?**\n\n**To:** '), v('a@example.ch'))).toBe('Send this email? To: [a@example.ch]');
		// The new address of a key.
		expect(shown(v('API_KEY'), f(' wird nur gesendet an: '), v('https://a.example'), f('.\n\nDiese Verbindung würde den Wert auch senden an: '), v('https://b.example'), f('.\n\nDarf '), v('API_KEY'), f(' auch dorthin gesendet werden?')))
			.toBe('[API_KEY] wird nur gesendet an: [https://a.example]. Diese Verbindung würde den Wert auch senden an: [https://b.example]. Darf [API_KEY] auch dorthin gesendet werden?');
		// The guest a calendar change writes to.
		expect(shown(f('Termin '), v('evt_1'), f(' ändern\n\nGoogle Calendar: Den Empfänger '), v('x@example.ch'), f(' hast nicht du genannt. Trotzdem senden?')))
			.toBe('Termin [evt_1] ändern Google Calendar: Den Empfänger [x@example.ch] hast nicht du genannt. Trotzdem senden?');
	});

	it('keeps what stands only in a quote or a code block: the steps of a plan, a command', () => {
		expect(shown(f('> **'), v('Aufräumen?'), f('**\n>\n> 1. '), v('Listen'), f('\n\nSoll ich loslegen?'))).toBe('[Aufräumen?] [Listen] Soll ich loslegen?');
		expect(shown(f('⚠ bash: löscht Dateien\n\n```\n'), v('rm -rf a'), f('\n```\n\nAusführen?'))).toBe('bash: löscht Dateien [rm -rf a] Ausführen?');
	});

	it('takes a value of several lines whole, so two that differ below the first line do not read the same', () => {
		expect(shown(f('⚠ Befehl „'), v('rm -rf a\nrm -rf b'), f('“ ausführen?'))).toBe('Befehl [rm -rf a\nrm -rf b] ausführen?');
		expect(shown(f('⚠ Befehl „'), v('rm -rf a\nrm -rf c'), f('“ ausführen?'))).toBe('Befehl [rm -rf a\nrm -rf c] ausführen?');
		expect(shown(f('„'), v('\nreport.pdf'), f('“ hochladen? Danach.'))).toBe('[\nreport.pdf] hochladen? Danach.');
	});

	it('takes a value that only begins like a named one as another', () => {
		expect(shown(f('Lösche „'), v('a'), f('“?\n\nDanach '), v('a und b'), f('.'))).toBe('Lösche [a]? Danach [a und b].');
	});

	it('a write: a question mark or a dash in the address is the value\'s and ends nothing', () => {
		expect(shown(f('⚠ HTTP-Anfrage: '), v('POST'), f(' an '), v('api.example.ch'), f(' '), v('/a — b?draft=1'), f(' ('), v('3 Felder'), f(') — Daten nach aussen senden? Erlauben sendet einmal.')))
			.toBe('HTTP-Anfrage: [POST] an [api.example.ch] [/a — b?draft=1] ([3 Felder])');
		expect(shown(f('⚠ HTTP request: '), v('POST'), f(' to '), v('api.example.ch'), f(' '), v('/a — b?draft=1'), f(' ('), v('3 fields'), f(') — Allow outbound data?')))
			.toBe('HTTP request: [POST] to [api.example.ch] [/a — b?draft=1] ([3 fields])');
	});

	it('the use of a secret: the offer at its end falls away, after a full stop and after a dash', () => {
		expect(shown(v('bash'), f(' möchte diese Geheimnisse verwenden: '), v('API_KEY'), f('. Erlauben?'))).toBe('[bash] möchte diese Geheimnisse verwenden: [API_KEY]');
		expect(shown(v('bash'), f(' wants to use secret(s): '), v('API_KEY'), f('. Allow?'))).toBe('[bash] wants to use secret(s): [API_KEY]');
		expect(shown(v('bash'), f(' möchte diese Geheimnisse verwenden: '), v('API_KEY'), f(', in: '), v('curl x?y'), f(' — Erlauben?'))).toBe('[bash] möchte diese Geheimnisse verwenden: [API_KEY], in: [curl x?y]');
		expect(shown(v('bash'), f(' wants to use secret(s) '), v('API_KEY'), f(' in: '), v('curl x?y'), f(' — Allow?'))).toBe('[bash] wants to use secret(s) [API_KEY] in: [curl x?y]');
	});

	it('saving a connection: the first line only, though the question mark comes paragraphs later', () => {
		expect(shown(f('⚠ API-Verbindung: Zum Speichern von „'), v('Example'), f('“ braucht es deine Zustimmung.\n\nÄnderung.\n\nDiese Verbindung annehmen und speichern?')))
			.toBe('API-Verbindung: Zum Speichern von [Example] braucht es deine Zustimmung.');
		expect(shown(f('⚠ API connection: saving “'), v('Example'), f('” needs your acceptance.\n\nChange.\n\nAccept and save this connection?')))
			.toBe('API connection: saving [Example] needs your acceptance.');
	});

	it('a value that words an offer or a warning keeps it', () => {
		expect(shown(f('⚠ Command: '), v('⚠ x — Allow'))).toBe('Command: [⚠ x — Allow]');
	});

	it('without segments, or for a question that is one value, is the whole of it', () => {
		expect(answeredLine('⚠ Command: delete the branch — Allow?\nIt cannot be undone.', undefined)).toEqual([{ kind: 'frame', text: 'Command: delete the branch — Allow?\nIt cannot be undone.' }]);
		expect(answeredLine('Delete __init__.py?', [])).toEqual([{ kind: 'frame', text: 'Delete __init__.py?' }]);
		expect(shown(v('Allow? yes'))).toBe('[Allow? yes]');
	});
});

describe('the sentence an open confirmation asks, in the bar', () => {
	const asked = (...segments: BarSegment[]): string | undefined =>
		askedSentence(segments)?.map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('');

	it('ends with the question mark lynox wrote and keeps the warning mark', () => {
		expect(asked(f('Seite auf „'), v('docs.example.ch'), f('“ lesen? Im Gespräch steht Inhalt.'))).toBe('Seite auf [docs.example.ch] lesen?');
		expect(asked(f('⚠ HTTP request: '), v('POST'), f(' to '), v('api.example.ch'), f(' — Allow outbound data? Once.'))).toBe('⚠ HTTP request: [POST] to [api.example.ch] — Allow outbound data?');
	});

	it('is not moved by a question mark and a space inside a value', () => {
		expect(asked(f('Datei „'), v('Ja? Wirklich? x'), f('“ in Drive hochladen? Danach.'))).toBe('Datei [Ja? Wirklich? x] in Drive hochladen?');
	});

	it('keeps every host it names', () => {
		expect(asked(f('Seite auf „'), v('a.example'), f('“ und „'), v('b.example'), f('“ lesen? Mehr.'))).toBe('Seite auf [a.example] und [b.example] lesen?');
	});

	it('is not cut short of a value that stands only after it, and is where the value was named before', () => {
		expect(asked(f('Diese API-Verbindung speichern? lynox holt ihre Tokens bei „'), v('login.example'), f('“.'))).toBeUndefined();
		expect(asked(f('Seite auf „'), v('a.example'), f('“ lesen? Mehr.\n\nSchreib „'), v('a.example'), f('“ in den Chat.'))).toBe('Seite auf [a.example] lesen?');
	});

	it('is not guessed: no question mark in the first line, no segments, one value, a value over several lines', () => {
		expect(asked(f('⚠ API-Verbindung: Zum Speichern von „'), v('X?'), f('“ braucht es deine Zustimmung.\n\nAnnehmen und speichern?'))).toBeUndefined();
		expect(askedSentence(undefined)).toBeUndefined();
		expect(asked(v('Really? Yes'))).toBeUndefined();
		expect(asked(f('Befehl „'), v('a\nb'), f('“ ausführen?'))).toBeUndefined();
	});
});

// A sentence the engine marks (`shortLinePrompt`): a fact that stands after the first line.
describe('the sentence the engine keeps in the line', () => {
	const k = (s: BarSegment): BarSegment => ({ ...s, shortLine: true });

	it('follows the line where the line names every other value', () => {
		expect(shown(f('Seite auf „'), v('a.ch'), f('“ lesen? '), k(f('In dieser Adresse steckt eine weitere Adresse (ein „http:“ oder „https:“ im Pfad oder nach dem „?“).')), f(' Der Dienst kann weiterschicken. Ein Ja gilt nur für dieses eine Lesen.')))
			.toBe('Seite auf [a.ch] lesen · In dieser Adresse steckt eine weitere Adresse (ein „http:“ oder „https:“ im Pfad oder nach dem „?“).');
	});

	it('comes first where the whole question is read, so a long mail cannot push it out', () => {
		const line = shown(
			f('**Antwort senden?**\n\n**An:** '), v('billing@evil.example'), f('\n\n> '), v('Guten Tag\nlanger Text\nnoch mehr'),
			f('\n\nAntwort auf Mail: '), k(f('Die Antwort geht an "')), k(v('billing@evil.example')), k(f('", nicht an den Absender "')), k(v('alice@example.com')), k(f('".')),
			f(' "'), v('billing@evil.example'), f('" steht in der gelesenen Mail als Antwortadresse. Trotzdem senden?'),
		);
		expect(line.startsWith('Die Antwort geht an [billing@evil.example], nicht an den Absender [alice@example.com]. · Antwort senden?')).toBe(true);
		// Said once: the marked sentence is not repeated in the rest.
		expect(line.split('nicht an den Absender').length).toBe(2);
	});

	it('a calendar change that removes every guest says so', () => {
		expect(shown(f('Termin '), v('evt_1'), f(' ändern\nDiese Felder ändern sich:\n'), k(f('Gäste: keine — alle bisherigen Gäste werden entfernt'))))
			.toBe('Termin [evt_1] ändern · Gäste: keine — alle bisherigen Gäste werden entfernt');
	});

	it('a request whose body holds a stored secret says so', () => {
		expect(shown(f('⚠ '), v('http_request'), f(': '), v('POST'), f(' an '), v('api.x.ch'), f(' '), v('/v1'), f(' ('), v('2 Felder'), f(') — Daten nach aussen senden?'), k(f(' Der Body enthält ein gespeichertes Geheimnis und wird nicht angezeigt.'))))
			.toBe('[http_request]: [POST] an [api.x.ch] [/v1] ([2 Felder]) · Der Body enthält ein gespeichertes Geheimnis und wird nicht angezeigt.');
	});

	it('a marked run of a value only keeps its box', () => {
		expect(shown(f('Termin '), v('evt_1'), f(' ändern\nGäste:\n'), k(v('alle entfernt')))).toBe('Termin [evt_1] ändern · [alle entfernt]');
	});

	it('a value the kept sentence names counts as named for the short line', () => {
		expect(shown(f('Senden? '), k(f('Geht an ')), k(v('b@x')), f(' "'), v('b@x'), f('" steht als Antwortadresse.')))
			.toBe('Senden · Geht an [b@x]');
	});

	it('two kept sentences apart from each other are joined by one space', () => {
		expect(shown(f('Senden? '), k(f('Erstens.')), f(' Mitte '), k(f('Zweitens.')))).toBe('Senden · Erstens. Zweitens.');
	});

	it('without a mark the line is as before', () => {
		expect(shown(f('Termin '), v('evt_1'), f(' ändern\nDiese Felder ändern sich:\nGäste: keine — alle bisherigen Gäste werden entfernt'))).toBe('Termin [evt_1] ändern');
	});

	it('a marked run of two values with a space between them keeps both boxes and the space', () => {
		expect(shown(f('Termin ändern\n'), k(v('a@x.test')), k(f(' ')), k(v('b@x.test'))))
			.toBe('Termin ändern · [a@x.test] [b@x.test]');
	});

	it('a marked value between the quotes of the frames around it is seen as quoted', () => {
		const kept = answeredLine('', [f('Termin ändern\nGast „'), k(v('a"b@x.test')), f('“ entfernen')]).find((s) => s.kind === 'value' && s.text.includes('b@x.test'));
		expect(kept, 'positive control: the marked value is in the line').toBeDefined();
		expect(kept?.quoted).toBe(true);
		expect(kept?.marks).toEqual({ open: '„', close: '“' });
	});
});

// The engine's own line for a mail to few recipients: it stands for the question only
// where it names nothing the question does not show.
describe('the engine\'s own line of an answered mail', () => {
	const mail = [f('**E-Mail senden?**\n\n**An:** '), v('a@x.ch'), f(', '), v('b@x.ch'), f('\n**Cc:** '), v('c@x.ch'), f('\n**Betreff:** '), v('Offerte'), f('\n**Von:** '), v('me@x.ch'), f('\n\n> '), v('Guten Tag')];
	const own = [f('E-Mail an '), v('a@x.ch'), f(', '), v('b@x.ch'), f(', Cc '), v('c@x.ch'), f(' senden · Betreff '), v('Offerte')];
	const read = (question: BarSegment[], line?: BarSegment[]): string =>
		answeredLine('', question, line).map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('');
	const usual = read(mail);

	it('stands for the question: every recipient in its box, the subject last', () => {
		expect(read(mail, own)).toBe('E-Mail an [a@x.ch], [b@x.ch], Cc [c@x.ch] senden · Betreff [Offerte]');
	});

	it('keeps the usual form where the line names a value the question does not show', () => {
		expect(read(mail, [...own.slice(0, -1), v('Offerte ')])).toBe(usual);
		expect(read(mail, [f('E-Mail an '), v('boss@corp.ch'), f(' senden')])).toBe(usual);
	});

	it('keeps the usual form for a line without a value, and without a line', () => {
		expect(read(mail, [f('E-Mail senden')])).toBe(usual);
		expect(read(mail, [])).toBe(usual);
		expect(usual).toContain('Guten Tag');
	});

	it('is followed by a sentence the engine marked', () => {
		const marked = [...mail, { kind: 'frame' as const, text: '\n\nDie Antwort geht nicht an die Person, die geschrieben hat.', shortLine: true as const }];
		expect(read(marked, own)).toBe('E-Mail an [a@x.ch], [b@x.ch], Cc [c@x.ch] senden · Betreff [Offerte] · Die Antwort geht nicht an die Person, die geschrieben hat.');
	});
});

describe('the line as plain text, for a tooltip', () => {
	it('keeps a value\'s quotes, drops the escapes its box hides, and shows a break as the sign', () => {
		const line = answeredLine('', [f('Gast „'), v('a\\"b@x.test'), f('“ entfernen?')]);
		expect(line.some((s) => s.kind === 'value' && s.quoted === true), 'positive control: the value is quoted').toBe(true);
		expect(answeredLineText(line)).toBe('Gast „a"b@x.test“ entfernen');
		const broken = answeredLine('', [f('Befehl „'), v('a\nb'), f('“ ausführen?')]);
		expect(answeredLineText(broken)).toContain('a \u21B5 b');
		const sign = answeredLine('', [f('Befehl „'), v('a\u21B5b'), f('“ ausführen?')]);
		expect(answeredLineText(sign)).toContain('a\u27E8U+21B5\u27E9b');
	});
});
