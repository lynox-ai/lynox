import { describe, it, expect } from 'vitest';
import { barPieces, promptBarSegments, type BarSegment } from './prompt-bar.js';
import { VALUE_SLOT } from './prompt-markdown.js';

const f = (text: string): BarSegment => ({ kind: 'frame', text });
const v = (text: string): BarSegment => ({ kind: 'value', text });
/** The line as one string, each value in [brackets] — the box it stands in. */
const shown = (segments: BarSegment[]): string => promptBarSegments(segments).map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('');

describe('the answer bar shows a confirmation as one line of words', () => {
	it('drops the frame\'s markdown marks and leaves out the quoted mail text', () => {
		const send = [f('**E-Mail senden?**\n\n**An:** '), v('anna.keller@example.ch'), f('\n**Betreff:** '), v('Offerte Q1'), f('\n**Von:** '), v('office@example.ch'), f('\n\n> '), v('Guten Tag'), f('\n\n⚠ **Der Text hat 5000 Zeichen.**')];
		expect(shown(send)).toBe('E-Mail senden? An: [anna.keller@example.ch] Betreff: [Offerte Q1] Von: [office@example.ch] ⚠ Der Text hat 5000 Zeichen.');
	});

	it('leaves out a plan\'s quote, its frame words and its values alike, and keeps the question', () => {
		const plan = [f('> '), v('Offene Rechnungen prüfen'), f('\n>\n> '), v('1. Rechnungen laden'), f('\n> '), v('2. Erinnerungen entwerfen'), f('\n\n\nSoll ich loslegen?')];
		expect(promptBarSegments(plan)).toEqual([{ kind: 'frame', text: 'Soll ich loslegen?' }]);
		expect(shown([f('**Plan ausführen?**\n\n> Offene Rechnungen prüfen\n> - erste\n> - zweite')])).toBe('Plan ausführen?');
	});

	it('leaves out a value in a code block or a nested quote, and keeps the values after it in place', () => {
		expect(shown([f('**Befehl:**\n\n```\n'), v('rm -rf /tmp/x'), f('\n```\n\n**Ziel:** '), v('srv1'), f('\n\n> > '), v('tief'), f('\n\n**Ende:** '), v('ok')])).toBe('Befehl: Ziel: [srv1] Ende: [ok]');
	});

	it('clears frames of both slot characters and shows them in a value as code points, so neither can force or shift a reading', () => {
		const block = String.fromCodePoint(0xe001);
		expect(shown([f(`**A:** ${block}`), v(`x${block}y`), f('\n\n> '), v('Text'), f('\n\n**B:** '), v('z')])).toBe('A: [x⟨U+E001⟩y] B: [z]');
	});

	it('keeps a value in a list item outside any quote boxed', () => {
		expect(shown([f('**Zugriffe:**\n\n- '), v('crm.read')])).toBe('Zugriffe: [crm.read]');
	});

	it('keeps a value in an inline code span, as the card boxes it', () => {
		expect(shown([f('**Datei:** `'), v('report.pdf'), f('`')])).toBe('Datei: [report.pdf]');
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

	it('shows the slot the frame is read with in a value as its code point, so it cannot shift the values', () => {
		const out = promptBarSegments([f('**A:** '), v(`x${VALUE_SLOT}y`), f(' **B:** '), v('z')]);
		expect(out.filter((s) => s.kind === 'value').map((s) => s.text)).toEqual(['x⟨U+E000⟩y', 'z']);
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
		expect(shown([f('[a]: https://example.com "\n**Senden?**"\n'), v('x')])).toContain('Senden?');
	});

	it('reads a list the frame builds around values, as api_setup does', () => {
		expect(shown([f('**Zugriffe:**\n- '), v('crm.read'), f('\n- '), v('crm.write')])).toBe('Zugriffe: [crm.read] [crm.write]');
	});

	it('clears a frame of the slot too, so a slot lost in a link cannot shift a value', () => {
		const out = promptBarSegments([f(`**A:** ${VALUE_SLOT}[x](`), v('https://example.com'), f(') **B:** '), v('Ordner')]);
		expect(out.map((s) => (s.kind === 'value' ? `[${s.text}]` : s.text)).join('')).toBe('A: [x]( [https://example.com]) B: [Ordner]');
	});
});

describe('the answer bar lays its line out in pieces it can wrap between', () => {
	it('splits the frame into words with the space after each, and keeps each value whole', () => {
		const pieces = barPieces(promptBarSegments([f('**An:** '), v('anna keller@example.ch'), f(' **Betreff:** '), v('Q1')]));
		expect(pieces.map((p) => (p.kind === 'value' ? `${p.lead}[${p.seg.text}]` : p.text))).toEqual(['An: [anna keller@example.ch]', ' ', 'Betreff: [Q1]']);
	});

	it('gives a value no label when no word stands right before it', () => {
		const pieces = barPieces(promptBarSegments([v('a@b.ch'), f(' und '), v('c@d.ch')]));
		expect(pieces.map((p) => (p.kind === 'value' ? `${p.lead}|[${p.seg.text}]` : p.text))).toEqual(['|[a@b.ch]', ' ', 'und |[c@d.ch]']);
	});
});
