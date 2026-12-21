import { describe, expect, it } from 'vitest';
import { answeredLine, askedSentence } from './answered-line.js';
import type { BarSegment } from './prompt-bar.js';

const f = (text: string): BarSegment => ({ kind: 'frame', text });
const v = (text: string): BarSegment => ({ kind: 'value', text });
/** A line as a person sees it: each value in brackets, as its box sets it apart. */
const shown = (...segments: BarSegment[]): string =>
	answeredLine(segments.map((s) => s.text).join(''), segments).map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('');

// The questions as the engine words them (`src/tools/dialog-text.ts`, `src/core/origin-notices.ts`).
describe('the line of an answered confirmation', () => {
	it('a page read: the question without its mark, the host in its box', () => {
		expect(shown(f('Seite auf „'), v('docs.example.ch'), f('“ lesen? Im Gespräch steht Inhalt von ausserhalb.\n\nSchreib „'), v('docs.example.ch'), f('“ hier in den Chat.')))
			.toBe('Seite auf [docs.example.ch] lesen');
		expect(shown(f('Read the page on "'), v('docs.example.ch'), f('"? This conversation contains content from outside.')))
			.toBe('Read the page on [docs.example.ch]');
	});

	it('a mail: the bold question, without the marks of its markdown', () => {
		expect(shown(f('**E-Mail senden?**\n\n**An:** '), v('a@example.ch'), f('\n**Betreff:** '), v('Ja?'))).toBe('E-Mail senden');
		expect(shown(f('**Send this email?**\n\n**To:** '), v('a@example.ch'))).toBe('Send this email');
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

	it('a secret\'s new address: the line that asks, not how things stood before the answer', () => {
		const de = [v('API_KEY'), f(' wird nur gesendet an: '), v('https://a.example/x?y'), f('.\n\nDiese Verbindung würde den Wert auch senden an: '), v('https://b.example'), f('.\n\nDarf '), v('API_KEY'), f(' auch dorthin gesendet werden?')];
		expect(shown(...de)).toBe('Darf [API_KEY] auch dorthin gesendet werden');
		const en = [v('API_KEY'), f(' is stored in your vault and is not yet limited to any address.\n\nThis connection would send it to: '), v('https://b.example'), f('.\n\nAllow '), v('API_KEY'), f(' to be sent there? From then on it goes only to the addresses you have allowed.')];
		expect(shown(...en)).toBe('Allow [API_KEY] to be sent there');
	});

	it('a line that is one value is not cut at the question mark it holds', () => {
		expect(shown(v('Allow? yes'))).toBe('[Allow? yes]');
	});

	it('a plan: its quoted text is left out, as in the bar, so its own question stands', () => {
		expect(shown(f('> **'), v('Aufräumen?'), f('**\n>\n> 1. '), v('Listen'), f('\n\nSoll ich loslegen?'))).toBe('Soll ich loslegen');
		expect(shown(f('> **'), v('Tidy up?'), f('**\n>\n> 1. '), v('Lists'), f('\n\nShall I proceed?'))).toBe('Shall I proceed');
	});

	it('a value over several lines keeps its first, closed by the frame\'s mark, and says that it goes on', () => {
		const line = answeredLine('', [f('⚠ Befehl: löscht Dateien — „'), v('rm -rf a\nrm -rf b'), f('“')]);
		expect(line.map((s) => [s.kind, s.text])).toEqual([['frame', 'Befehl: löscht Dateien — '], ['value', 'rm -rf a'], ['frame', ' …']]);
		expect(line[1]?.marks).toEqual({ open: '„', close: '“' });
	});

	it('a value that words an offer or a warning keeps it', () => {
		expect(shown(f('⚠ Command: '), v('⚠ x — Allow'))).toBe('Command: [⚠ x — Allow]');
	});

	it('without segments reads the question as lynox\'s text', () => {
		expect(answeredLine('⚠ Command: delete the branch — Allow?\nIt cannot be undone.', undefined)).toEqual([{ kind: 'frame', text: 'Command: delete the branch' }]);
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

	it('is not guessed: no question mark in the first line, no segments, one value, a value over several lines', () => {
		expect(asked(f('⚠ API-Verbindung: Zum Speichern von „'), v('X?'), f('“ braucht es deine Zustimmung.\n\nAnnehmen und speichern?'))).toBeUndefined();
		expect(askedSentence(undefined)).toBeUndefined();
		expect(asked(v('Really? Yes'))).toBeUndefined();
		expect(asked(f('Befehl „'), v('a\nb'), f('“ ausführen?'))).toBeUndefined();
	});
});
