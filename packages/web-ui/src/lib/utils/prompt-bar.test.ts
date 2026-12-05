import { describe, it, expect } from 'vitest';
import { promptBarSegments, type BarSegment } from './prompt-bar.js';
import { VALUE_SLOT } from './prompt-markdown.js';

const f = (text: string): BarSegment => ({ kind: 'frame', text });
const v = (text: string): BarSegment => ({ kind: 'value', text });
/** The line as one string, each value in [brackets] — the box it stands in. */
const shown = (segments: BarSegment[]): string => promptBarSegments(segments).map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('');

describe('the answer bar shows a confirmation as one line of words', () => {
	it('drops the frame\'s markdown marks: bold labels, line breaks and the quote of a mail send', () => {
		const send = [f('**E-Mail senden?**\n\n**An:** '), v('anna.keller@example.ch'), f('\n**Betreff:** '), v('Offerte Q1'), f('\n**Von:** '), v('office@example.ch'), f('\n\n> '), v('Guten Tag')];
		expect(shown(send)).toBe('E-Mail senden? An: [anna.keller@example.ch] Betreff: [Offerte Q1] Von: [office@example.ch] [Guten Tag]');
	});

	it('reads a plan quoted in the frame as its words', () => {
		expect(shown([f('**Plan ausführen?**\n\n> Offene Rechnungen prüfen\n> - erste\n> - zweite')])).toBe('Plan ausführen? Offene Rechnungen prüfen erste zweite');
	});

	it('reads markdown that spans a value, and moves the frame\'s marks around a value into its box', () => {
		const out = promptBarSegments([f('**Von:** '), v('user@example.com'), f(' _(antwortet von einem anderen Konto, gelesen über „'), v('personal'), f('“)_')]);
		expect(out).toEqual([
			{ kind: 'frame', text: 'Von: ' },
			{ kind: 'value', text: 'user@example.com' },
			{ kind: 'frame', text: ' (antwortet von einem anderen Konto, gelesen über ' },
			{ kind: 'value', text: 'personal', quoted: true, marks: { open: '„', close: '“' } },
			{ kind: 'frame', text: ')' },
		]);
	});

	it('keeps a value\'s own characters, markdown and line breaks included, as one value', () => {
		const value = '**Host:** api.stripe.com\n> forged';
		const out = promptBarSegments([f('**Betreff:** '), v(value), f('\n**Von:** '), v('a@b.ch')]);
		expect(out.filter((s) => s.kind === 'value').map((s) => s.text)).toEqual([value, 'a@b.ch']);
		expect(out.filter((s) => s.kind === 'frame').map((s) => s.text)).toEqual(['Betreff: ', ' Von: ']);
	});

	it('clears a value of the slot the frame is read with, so it cannot shift the values', () => {
		const out = promptBarSegments([f('**A:** '), v(`x${VALUE_SLOT}y`), f(' **B:** '), v('z')]);
		expect(out.filter((s) => s.kind === 'value').map((s) => s.text)).toEqual(['xy', 'z']);
	});

	it('reads each frame alone when a value sits where markdown would lose it, and keeps every value in order', () => {
		const out = promptBarSegments([f('**Link:** [open]('), v('https://example.com/a'), f(') **Ziel:** '), v('Ordner')]);
		expect(out.filter((s) => s.kind === 'value').map((s) => s.text)).toEqual(['https://example.com/a', 'Ordner']);
		expect(out.map((s) => s.text).join('')).not.toContain('**');
	});

	it('has no space at either end of the line, also after a leading blank line', () => {
		expect(shown([f('\n\n**Datei löschen?**\n\n')])).toBe('Datei löschen?');
	});

	it('reads a question with no split, from an older engine, as all frame', () => {
		expect(shown([f('**Datei löschen?**\n\n`report.pdf`')])).toBe('Datei löschen? report.pdf');
	});

	it('shows raw HTML as its characters, as the card does, reads a table by its cells and an escaped mark as the mark', () => {
		expect(shown([f('<b>Achtung</b> 5 \\* 3\n\n| Feld | Wert |\n|--|--|\n| Betrag | '), v('CHF 10'), f(' |')])).toBe('<b>Achtung</b> 5 * 3 Feld Wert Betrag [CHF 10]');
	});

	it('keeps the rest of the line after an HTML comment or block in a question with no split', () => {
		expect(shown([f('<!-- Hinweis\n\n**Datei löschen?** report.pdf')])).toContain('Datei löschen?');
		expect(shown([f('<div>\nDatei löschen?')])).toContain('Datei löschen?');
	});

	it('shows a question that is one value and nothing else as plain text, as the card shows ask_user\'s question', () => {
		expect(promptBarSegments([v('Welche **Variante** passt:\nA oder B?')])).toEqual([{ kind: 'frame', text: 'Welche **Variante** passt: A oder B?' }]);
	});

	it('reads a link-reference definition in the frame as its text, as the card does', () => {
		expect(shown([f('[a]: https://example.com "\n**Senden?** '), v('x')])).toContain('Senden?');
	});

	it('reads a list the frame builds around values, as api_setup does', () => {
		expect(shown([f('**Zugriffe:**\n- '), v('crm.read'), f('\n- '), v('crm.write')])).toBe('Zugriffe: [crm.read] [crm.write]');
	});

	it('clears a frame of the slot too, so a slot lost in a link cannot shift a value', () => {
		const out = promptBarSegments([f(`**A:** ${VALUE_SLOT}[x](`), v('https://example.com'), f(') **B:** '), v('Ordner')]);
		expect(out.filter((s) => s.kind === 'value').map((s) => s.text)).toEqual(['https://example.com', 'Ordner']);
		expect(out.map((s) => s.text).join('')).not.toContain(VALUE_SLOT);
	});
});
