import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The stage the rest of the suite structurally cannot reach.
 *
 * `renderPromptSegments` hides each value behind a placeholder, renders the
 * frame as markdown, and substitutes the values back afterwards by splitting on
 * the placeholder. The whole mechanism therefore rests on that placeholder
 * surviving two parsers we do not own: `marked`, and then DOMPurify.
 *
 * DOMPurify is the one nothing could see. It is a no-op outside a browser
 * (`typeof DOMPurify.sanitize !== 'function'` → input returned unchanged), so
 * every test in the main file exercises layer 1 only. And the DOM this package
 * does have, `linkedom`, PRESERVES the characters a real browser destroys — so
 * even running those tests in a DOM environment would have stayed green.
 *
 * It was not hypothetical: the placeholder was U+0000, and a browser's HTML
 * parser deletes U+0000 outright (`innerHTML`, `DOMParser` and `<template>`
 * alike, measured in Chrome 150). In the browser every slot vanished, `split`
 * returned a single part, and EVERY interpolated value was silently dropped —
 * "Delete event ? This cannot be undone." with the id gone.
 *
 * ## Why there are TWO fakes and not one
 *
 * The first version of this file used ONE fake that stripped both U+0000 and the
 * private-use range, on the theory that covering both made it mutation-proof
 * against putting the slot back to NUL. It did the opposite. Stripping both makes
 * the two placeholders INDISTINGUISHABLE: every case landed in the degraded
 * path, so the substitution branch was never executed at all, and
 * `renderPromptSegments = (s) => plainTextPrompt(s)` passed the entire file.
 * Verified by running that mutation — 4/4 green.
 *
 * So the fake is parameterised, and the two paths are pinned separately:
 *   - strips ONLY U+0000 → the real slot SURVIVES → the substitution path runs.
 *     Reverting the slot to NUL breaks these, which is the mutation that matters.
 *   - strips ONLY the private-use range → the real slot is eaten → the degraded
 *     path runs. Removing the reconciliation breaks these.
 * A test that cannot tell the two paths apart cannot defend either of them.
 */

/** Set per describe — the mock closure reads it at call time. */
let sanitizerEats: RegExp = /(?!)/;

vi.mock('dompurify', () => ({
	default: {
		// Besides eating what `sanitizerEats` names, it applies the tag allowlist the way DOMPurify does
		// in the browser: a tag outside `ALLOWED_TAGS` goes, its text stays. Without that a box that
		// layer 2 strips in the browser stayed in the result here, and its tests passed.
		// It also drops every attribute outside `ALLOWED_ATTR` (and every `data-*` one when
		// `ALLOW_DATA_ATTR` is false), so widening the tag list to carry a box through still loses the
		// box's `class`, `dir` and mark here as it does in the browser.
		sanitize: (html: string, config?: { ALLOWED_TAGS?: string[]; ALLOWED_ATTR?: string[]; ALLOW_DATA_ATTR?: boolean }): string => {
			const eaten = html.replace(sanitizerEats, '');
			const allowed = config?.ALLOWED_TAGS;
			if (allowed === undefined) return eaten;
			const attrs = config?.ALLOWED_ATTR ?? [];
			const dataOk = config?.ALLOW_DATA_ATTR !== false;
			return eaten.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (_tag, slash: string, name: string, rest: string) => {
				if (!allowed.includes(name.toLowerCase())) return '';
				const kept = [...rest.matchAll(/\s([a-zA-Z-]+)(="[^"]*")?/g)]
					.filter((m) => attrs.includes((m[1] ?? '').toLowerCase()) || (dataOk && (m[1] ?? '').startsWith('data-')))
					.map((m) => m[0])
					.join('');
				return `<${slash}${name}${kept}>`;
			});
		},
	},
}));

const { renderPromptSegments, VALUE_SLOT, PROMPT_EMITTED_TAGS, PROMPT_ALLOWED_ATTR } = await import('./prompt-markdown.js');
const { VALUE_BOX_CLASS } = await import('./value-box.js');
/** The opening tag of a value's box in the fallback: the segments path's box, with its own white space. */
const BOX_OPEN = `<bdi role="group" aria-label="Value" data-foreign-value dir="ltr" class="${VALUE_BOX_CLASS} whitespace-normal">`;
const { parseHTML } = await import('linkedom');
/** The fallback's first value box as the browser's parser builds it. */
const boxOf = (html: string): Element => {
	const box = parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.querySelector('bdi[data-foreign-value]');
	if (box === null) throw new Error('no value box in the fallback');
	return box;
};

const NUL = String.fromCharCode(0);
const frame = (text: string) => ({ kind: 'frame' as const, text });
const value = (text: string) => ({ kind: 'value' as const, text });
/** The rendered question with the pieces of each value joined again: a boxed value stands in
 *  pieces (`<span …break-all>` per piece, `<wbr>` between), and only white space between them. */
const unpieced = (html: string): string => html.replace(/<span class="inline-block max-w-full break-all">([^<]*)<\/span>/g, '$1').replace(/<wbr>/g, '');

describe('layer 2 leaves the slot alone — the substitution path', () => {
	// Eats NUL and nothing else. With the slot at U+E000 this is a no-op, so the
	// real substitution runs; with the slot back at NUL every case below breaks.
	beforeEach(() => {
		sanitizerEats = new RegExp(NUL, 'g');
	});

	it('substitutes the values and keeps the frame markdown', () => {
		const out = renderPromptSegments([frame('**Host:** '), value('api.example.com')], 'Value');
		// <strong> proves the markdown path actually ran — the degraded path has none.
		expect(out).toContain('<strong>Host:</strong>');
		expect(unpieced(out)).toContain('api.example.com');
		expect(out).not.toContain('<pre>');
	});

	it('places multiple values in their own slots, in order', () => {
		const out = renderPromptSegments([
			frame('Share '), value('q3.xlsx'),
			frame(' with '), value('finance@example.com'),
			frame(' as '), value('editor'), frame('?'),
		], 'Value');
		expect(out).not.toContain('<pre>');
		const joined = unpieced(out);
		expect(joined.indexOf('q3.xlsx')).toBeGreaterThan(-1);
		expect(joined.indexOf('q3.xlsx')).toBeLessThan(joined.indexOf('finance@example.com'));
		expect(joined.indexOf('finance@example.com')).toBeLessThan(joined.indexOf('editor'));
	});

	it('still renders a value as text, not markup', () => {
		const out = renderPromptSegments([frame('File: '), value('<img src=x onerror=alert(1)>')], 'Value');
		expect(out).not.toMatch(/<img/i);
		expect(out).toContain('&lt;img');
	});

	it('emits no placeholder residue when a SLOT-BEARING FRAME forces the fallback', () => {
		// This case has to live here, under the sanitizer that does NOT eat the
		// slot. Asserting it in the degraded describe was theatre: there the fake
		// strips the private-use range, so it removed the residue itself and the
		// assertion held no matter what the code did — verified, the mutation
		// that drops the strip in `plainTextPrompt` passed all 65 tests.
		//
		// A slot inside a FRAME is the realistic route to the same place: the
		// count reconciles to 2 slots against 1 value, so the fallback fires with
		// the sanitizer leaving the character alone. That is exactly when the
		// degraded path has to strip it itself.
		// BOTH sides carry a slot on purpose. With only a slot-bearing frame,
		// stripping just the frames passed the whole file — and a slot inside a
		// VALUE is the case the docstring actually names (an attacker-controlled
		// mail subject).
		const out = renderPromptSegments([
			frame(`Host${VALUE_SLOT}: `), value(`api${VALUE_SLOT}.example.com`),
		], 'Value');
		expect(out).toContain('<pre>');           // the fallback really fired
		expect(out).not.toContain(VALUE_SLOT);    // …and left nothing behind
		expect(unpieced(out)).toContain('api⟨U+E000⟩.example.com'); // …and the value says it carried one
	});
});

describe('layer 2 destroys the slot — the degraded path', () => {
	// Eats the private-use range and nothing else: the real slot vanishes exactly
	// as a browser's parser made U+0000 vanish.
	beforeEach(() => {
		sanitizerEats = /[\uE000-\uF8FF]/g;
	});

	it('still shows every value instead of rendering the frame alone', () => {
		const out = renderPromptSegments([
			frame('Delete event '), value('evt_2026_07_29_a41'), frame('? This cannot be undone.'),
		], 'Value');
		// The failure being pinned is silence, not corruption: the old code
		// returned the frame with the id simply absent, and looked fine.
		expect(out).toContain('evt_2026_07_29_a41');
		expect(out).toContain('Delete event');
		expect(out).toContain('This cannot be undone.');
	});

	it('keeps the frame/value distinction instead of flattening both to text', () => {
		// Without this the degraded mode disables the very property the module
		// exists for: with no markup left, a value forging "**Host:**" reads
		// exactly like the system's own label — arguably more like it, since the
		// real one loses its bold.
		const out = renderPromptSegments([
			frame('**Host:** '), value(`attacker.example\n**Host:** api.stripe.com`),
		], 'Value');
		expect(out).toContain(BOX_OPEN);
		const inBox = unpieced(out.slice(out.indexOf(BOX_OPEN), out.indexOf('</bdi>')));
		expect(inBox).toContain('api.stripe.com');
		expect(inBox).toContain('attacker.example');
		// …and the system's frame is NOT inside the value element.
		expect(out.slice(0, out.indexOf(BOX_OPEN))).toContain('Host:');
	});

	it('gives a right-to-left name of two words the box\'s right-to-left direction in the fallback too', () => {
		const out = renderPromptSegments([frame('Send to '), value('\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd'), frame(' now?')], 'Value');
		expect(out).toContain('<pre>');
		expect(boxOf(out).getAttribute('dir')).toBe('rtl');
		expect(boxOf(renderPromptSegments([frame('Send to '), value('\u05d0@com.paypal.attacker.io'), frame(' now?')], 'Value')).getAttribute('dir')).toBe('ltr');
		// The direction is that of the value as the fallback shows it: a line separator there is a blank.
		expect(boxOf(renderPromptSegments([frame('Send to '), value('\u05e9\u05dc\u05d5\u05dd\u2028\u05e2\u05d5\u05dc\u05dd'), frame(' now?')], 'Value')).getAttribute('dir')).toBe('rtl');
	});

	it('marks a value with the segments path\'s box (with its own white space), not with a bare code element', () => {
		// The question box has no rule for `code`, and `pre` and `code` share one monospace font: a
		// value in a bare `<code>` looked exactly like the frame around it. The box is the mark the
		// regular path draws, so the fallback carries it too, with its own white space.
		const out = renderPromptSegments([frame('Send to '), value('ops@example.com'), frame(' now?')], 'Value');
		expect(out).toContain('<pre>');
		expect(out).not.toContain('<code>');
		expect(out).toContain(BOX_OPEN);
		const box = out.slice(out.indexOf(BOX_OPEN), out.indexOf('</bdi>') + '</bdi>'.length);
		expect(unpieced(box)).toBe(`${BOX_OPEN}<span class="sr-only">⟦</span>ops@example.com<span class="sr-only">⟧</span></bdi>`);
		// The frame stays outside the box on both sides.
		expect(out.slice(0, out.indexOf(BOX_OPEN))).toContain('Send to ');
		expect(out.slice(out.indexOf('</bdi>'))).toContain(' now?');
	});

	it('keeps the box out of layer 2 even if its tags were allowed there', () => {
		// The tempting wrong fix: put `bdi`/`span` on the allowlist and send the box through layer 2
		// again. The browser would still drop its `class`, `dir` and `data-foreign-value`.
		expect(PROMPT_EMITTED_TAGS).not.toContain('bdi');
		expect(PROMPT_EMITTED_TAGS).not.toContain('span');
		expect(PROMPT_ALLOWED_ATTR).not.toContain('class');
		expect(PROMPT_ALLOWED_ATTR).not.toContain('dir');
	});

	it('keeps a boxed value on one line: its own white space, no uncollapsed separators, entities as literal text', () => {
		// The `<pre>` keeps line breaks and runs of spaces, and the box would inherit that: a forged
		// `**Host:**` line would stand on a line of its own, laid out like the frame's.
		const forged = (sep: string) => renderPromptSegments([frame('**Host:** '), value(`attacker.example${sep}**Host:** api.stripe.com`)], 'Value');
		// Line feeds, tabs and runs of spaces reach the box as they are; the box's own white space
		// makes the browser collapse them (linkedom has no layout, so the class is what can be checked).
		expect(boxOf(forged('\n')).getAttribute('class')?.split(' ')).toContain('whitespace-normal');
		for (const sep of ['\n', '\t', ' '.repeat(300)]) {
			expect(boxOf(forged(sep)).textContent, JSON.stringify(sep)).toBe(`⟦attacker.example${sep}**Host:** api.stripe.com⟧`);
		}
		// What CSS does not collapse never reaches the box.
		for (const code of [0x0c, 0x0b, 0x85, 0x2028, 0x2029]) {
			const text = boxOf(forged(String.fromCharCode(code))).textContent ?? '';
			expect(text, `U+${code.toString(16)}`).not.toMatch(/[\f\v\u0085\u2028\u2029]/);
			expect(text).toBe('⟦attacker.example **Host:** api.stripe.com⟧');
		}
		// An entity stays the text it was written as: the parser makes no line break of it.
		for (const entity of ['&#10;', '&NewLine;', '&#x2028;', '&#xA;']) {
			const text = boxOf(forged(entity)).textContent ?? '';
			expect(text, entity).toBe(`⟦attacker.example${entity}**Host:** api.stripe.com⟧`);
		}
	});

	it('escapes the frame text around a boxed value', () => {
		const out = renderPromptSegments([frame('Limit < 5 for '), value('ops'), frame(' & more?')], 'Value');
		expect(out).toContain('Limit &lt; 5 for ');
		expect(out).toContain(' &amp; more?');
		expect(out).not.toContain('Limit < 5');
	});

	it('leaves a value that is the whole question as prose, without a box', () => {
		// As on the segments path: with no frame there is nothing to set the value apart from.
		const out = renderPromptSegments([value('Which of the two drafts should go out first?')], 'Value');
		expect(out).toContain('<pre>');
		expect(out).not.toContain('<bdi');
		expect(out).toContain('Which of the two drafts should go out first?');
	});

	it('degrades to escaped text rather than letting a value become markup', () => {
		const out = renderPromptSegments([frame('File: '), value('<img src=x onerror=alert(1)>')], 'Value');
		expect(out).not.toMatch(/<img/i);
		expect(out).toContain('&lt;img');
	});

	it('keeps a value readable even when it carries the OLD placeholder', () => {
		// NUL is ordinary content now, and deliberately NOT stripped: the browser's
		// own parser deletes it, and adding a strip here would be code written to
		// satisfy an assertion rather than a requirement. What has to hold is that
		// the value still arrives, inside its value element.
		const out = renderPromptSegments([frame('Host: '), value(`api${NUL}.example.com`)], 'Value');
		expect(out).toContain(BOX_OPEN);
		expect(unpieced(out.slice(out.indexOf(BOX_OPEN), out.indexOf('</bdi>')))).toContain('.example.com');
	});
});
