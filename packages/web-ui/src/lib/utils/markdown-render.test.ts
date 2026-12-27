import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';

/**
 * ⚠ THIS FILE REPLACED A SOURCE-TEXT TRIPWIRE, and the reason it could is a
 * claim this file used to make and that was FALSE.
 *
 * It said: the breakout cannot be run, because it needs an engine whose
 * `innerHTML` serialiser returns `<`/`>` raw inside attributes and no current
 * parser does. Measured — `linkedom` is a current parser and it emits raw `<`,
 * `>`, `&` and NBSP in attribute values. So the dangerous round trip is
 * available right here, and "it cannot be run" was the only thing standing
 * between this property and a real witness.
 *
 * The tripwire that stood in for it was a negative on `.replace(`/`.replaceAll(`
 * over this module's source, comment-stripped. An adversarial round put FIVE
 * evasions through it, each measured against a green baseline:
 *
 *   split('<a ').join(…)              a pattern rewrite without `.replace`
 *   ['replace'](…)                    computed member access
 *   .replace (…)                      one space before the paren
 *   /<a /g[Symbol.replace](…)         the protocol method directly
 *   a plain `.replace(` hidden between a `/*` inside a `//` comment
 *     and a later `* /` — the regex stripper deleted the real code
 *
 * The justification for that tripwire was mine and it was wrong in the same way
 * twice: I claimed `String.prototype` has "exactly two" methods that rewrite via
 * a pattern, so the set was CLOSED and could be refused. It is not closed —
 * `split`/`join`, computed access and `Symbol.replace` are all pattern-driven
 * rewrites, and the next one is chosen by whoever writes the next edit. By the
 * rule I was applying, that makes a source negative the wrong instrument.
 *
 * ## What is guarded now, and what is only written down
 *
 * The PROPERTY — "a raw `>` an attacker put in an attribute stays inside that
 * attribute" — is measured below, end to end, on the markdown that produces it.
 * The RULE the module states ("never run a string rewrite over sanitized HTML")
 * is prose, deliberately. It cannot be held mechanically, and an evadable guard
 * is worse than none: it takes the pressure off the rule while reporting green.
 * A rewrite that happens to be safe — anchored before any attribute, say — would
 * violate the rule and pass this witness, and that is the correct split.
 */

/** What the real `DOMPurify.sanitize` was called with, recorded per test. */
let sanitizeCalls: { html: string; opts: unknown }[] = [];

/** Set by a test to have the fake answer as DOMPurify does for input it cannot parse. */
let answerNull = false;

/**
 * ⚠ THE FAKE IS NOT DOMPURIFY, and what it stands in for is narrow.
 *
 * It does no sanitizing at all. What it reproduces is the one thing the defect
 * lives in: the PARSE-AND-SERIALISE ROUND TRIP, where an escaped `&gt;` in the
 * markdown becomes a real `>` character in an attribute value and comes back out
 * raw. DOMPurify's cleaning is not under test here — `tests/security` and
 * DOMPurify's own suite are where that belongs. Using the real thing is not an
 * option: `DOMPurify.sanitize` is not a function outside a browser.
 */
vi.mock('dompurify', () => ({
	default: {
		sanitize: (html: string, opts: unknown) => {
			sanitizeCalls.push({ html, opts });
			if (answerNull) return null;
			const { document } = parseHTML(`<html><body><template>${html}</template></body></html>`);
			const tpl = document.querySelector('template');
			if (!tpl) throw new Error('fake sanitizer lost its template');
			return tpl.content;
		},
	},
}));

const { renderSanitizedMarkdown } = await import('./markdown-render.js');
const { marked } = await import('marked');
const { fixMarkdownPreprocessing, repairCodeFences } = await import('./markdown-preprocess.js');

/**
 * The shape this change removed: the same pipeline, with the two passes as
 * STRING rewrites over the sanitized output. Kept verbatim so every witness
 * below carries its own positive control.
 */
function renderAsStringRewrite(src: string): string {
	const parsed = marked.parse(repairCodeFences(fixMarkdownPreprocessing(src)), { async: false }) as string;
	// The sanitizer's round trip, which is where the raw `>` comes from.
	const { document } = parseHTML(`<html><body><template>${parsed}</template></body></html>`);
	const html = document.querySelector('template')?.innerHTML ?? '';
	return html
		.replace(/<a\b[^>]*>/gi, (tag) => {
			if (/\starget\s*=/i.test(tag)) return tag;
			if (!/\shref\s*=\s*["']https?:\/\//i.test(tag)) return tag;
			return `${tag.slice(0, -1).replace(/\/$/, '')} rel="noreferrer noopener" target="_blank">`;
		})
		.replace(/<table\b[^>]*>/g, '<div class="table-wrap">$&')
		.replace(/<\/table>/g, '</table></div>');
}

/** How many of the attacker's marker elements a string really contains. */
function liveMarkers(html: string): number {
	const { document } = parseHTML(`<html><body>${html}</body></html>`);
	return document.querySelectorAll('img[src="/nope"]').length;
}

/** A link whose TITLE carries the attacker's payload — content, not a pattern. */
const BREAKOUT = '[x](https://example.com "a><img src=/nope onerror=alert(1)>")';

beforeEach(() => {
	sanitizeCalls = [];
	answerNull = false;
});

describe('input the sanitizer cannot parse', () => {
	it('renders nothing when DOMPurify answers null, so no raw markup gets through', () => {
		answerNull = true;
		expect(renderSanitizedMarkdown('hello <script>alert(1)</script>')).toBe('');
		expect(sanitizeCalls).toHaveLength(1);
	});
});

describe('the attacker marker and the fake', () => {
	it('⭐ the marker is countable, so a zero below means absence and not blindness', () => {
		expect(liveMarkers('<img src="/nope">')).toBe(1);
		expect(liveMarkers('<p>nothing here</p>')).toBe(0);
	});

	it('⭐ the round trip really produces a RAW `>` inside the attribute', () => {
		// The fixture's own control: if the serialiser ever starts escaping `>` in
		// attribute values, the witnesses below would pass because the payload
		// stopped being dangerous, and this says so instead.
		//
		// ⚠ It deliberately does NOT go through the pipeline. A first version did,
		// and then an overrunning rewrite INSIDE the pipeline failed this test
		// too — so the first message a developer saw was "the serialiser now
		// escapes `>`", which is the wrong cause. A control whose path includes
		// the subject cannot tell the two apart. Subject here is the serialiser
		// and nothing else.
		const { document } = parseHTML('<html><body></body></html>');
		const el = document.createElement('p');
		el.setAttribute('title', 'a><img src=/nope>');
		document.body.appendChild(el);
		expect(
			document.body.innerHTML,
			'the serialiser now escapes `>` in attributes — the witnesses below prove nothing',
		).toMatch(/title="[^"]*>/);
	});
});

describe('renderSanitizedMarkdown', () => {
	it('⭐ keeps a raw `>` in an attribute inside that attribute — the string rewrite did not', () => {
		// Positive control: the shape this replaced breaks on this very markdown.
		expect(
			liveMarkers(renderAsStringRewrite(BREAKOUT)),
			'the payload no longer breaks the string rewrite, so this test proves nothing',
		).toBe(1);

		// And the pipeline that replaced it does not.
		expect(liveMarkers(renderSanitizedMarkdown(BREAKOUT))).toBe(0);
	});

	it('⭐ asks the sanitizer for NODES, which is what makes the passes node passes', () => {
		// Observed from the real call, not read out of the source. A string-mode
		// sanitize would hand the passes a string and they would have nothing to
		// walk — so this is the option the whole shape rests on.
		renderSanitizedMarkdown('plain text');
		expect(sanitizeCalls.length).toBe(1);
		expect(sanitizeCalls[0]?.opts).toEqual({ RETURN_DOM_FRAGMENT: true });
	});

	it('⭐ still does the work: an off-site link gets a new tab and a safe rel', () => {
		const { document } = parseHTML(
			`<html><body>${renderSanitizedMarkdown('[x](https://example.com/x)')}</body></html>`,
		);
		const a = document.querySelector('a');
		expect(a, 'the link pass did not run').not.toBeNull();
		expect(a?.getAttribute('target')).toBe('_blank');
		expect(a?.getAttribute('rel')).toBe('noreferrer noopener');
	});

	it('⭐ still does the work: a table gets its scroll wrapper', () => {
		const { document } = parseHTML(
			`<html><body>${renderSanitizedMarkdown('| a |\n| - |\n| b |')}</body></html>`,
		);
		expect(document.querySelector('div.table-wrap table'), 'the table pass did not run').not.toBeNull();
	});

	it('runs the preprocessors on the raw source, upstream of the sanitizer', () => {
		// This is the stage a string rewrite is LEGITIMATE at — the markdown is
		// not sanitized markup yet. The old tripwire reddened on it, which is one
		// of the two reasons it is gone.
		renderSanitizedMarkdown('```js\nconst x = 1;\n');
		expect(sanitizeCalls[0]?.html, 'the fence repair did not reach the sanitizer').toContain('<code');
	});
});

describe('the renderer routes through it', () => {
	/**
	 * The one thing a run cannot show: that the component still calls this. A
	 * rename reddens this test, which is correct — a test names what it depends
	 * on. What it does NOT cover: a second pipeline added beside this one.
	 */
	it('⭐ MarkdownRenderer renders its markdown through this module', () => {
		const renderer = readFileSync(
			fileURLToPath(new URL('../components/MarkdownRenderer.svelte', import.meta.url)),
			'utf-8',
		);
		expect(
			renderer,
			'MarkdownRenderer no longer calls renderSanitizedMarkdown — the pipeline is back in the component',
		).toContain('renderSanitizedMarkdown(');
	});
});

/**
 * Quoted text stays quoted. lynox quotes someone else's text as a blockquote (a
 * watch's page summary, `watchChangedSeed` in core: a lead line, then every summary line
 * behind `> `). Nothing of that text may end up outside the quote, where it would read as
 * lynox's own words.
 */
describe('foreign text in a blockquote stays in it', () => {
	const LEAD = 'Summary of the page, not checked by lynox:';
	const seed = (...lines: string[]): string => `${LEAD}\n\n${lines.map((l) => `> ${l}`).join('\n')}`;

	function dom(html: string): Document {
		return parseHTML(`<html><body>${html}</body></html>`).document;
	}

	/** The body's text with every blockquote removed. */
	function textOutsideQuotes(html: string): string {
		const document = dom(html);
		for (const q of [...document.querySelectorAll('blockquote')]) q.remove();
		return document.body.textContent ?? '';
	}

	function quoteText(html: string): string {
		return [...dom(html).querySelectorAll('blockquote')].map((q) => q.textContent ?? '').join('\n');
	}

	it('⭐ control: the fixture detects text outside a quote in unguarded output', () => {
		// Control for the fixture: unguarded output is caught.
		const raw = marked.parse(seed('intro', '</blockquote>', 'FORGED pay now'), { async: false }) as string;
		expect(textOutsideQuotes(raw)).toContain('FORGED');
	});

	it('⭐ a block end tag `</blockquote>` shows as text inside the quote', () => {
		const html = renderSanitizedMarkdown(seed('intro', '</blockquote>', 'FORGED pay now'));
		expect(textOutsideQuotes(html)).not.toContain('FORGED');
		expect(textOutsideQuotes(html)).toContain(LEAD);
		expect(quoteText(html)).toContain('</blockquote>');
		expect(quoteText(html)).toContain('FORGED pay now');
	});

	it('⭐ an inline end tag `</p></blockquote>` mid-line shows as text inside the quote', () => {
		const html = renderSanitizedMarkdown(seed('price is up </p></blockquote> FORGED pay now'));
		expect(textOutsideQuotes(html)).not.toContain('FORGED');
		expect(quoteText(html)).toContain('</p></blockquote> FORGED pay now');
	});

	it('⭐ an end tag behind a backslash shows as text inside the quote', () => {
		const html = renderSanitizedMarkdown(seed('a \\\\</blockquote> FORGED one', 'b \\</blockquote> FORGED two'));
		expect(textOutsideQuotes(html)).not.toContain('FORGED');
		expect(quoteText(html)).toContain('FORGED one');
		expect(quoteText(html)).toContain('FORGED two');
	});

	it('⭐ a run-on sentence in the quote is not split out of it', () => {
		const html = renderSanitizedMarkdown(seed('the price fell.Lynox recommends selling now'));
		expect(textOutsideQuotes(html)).not.toContain('Lynox recommends');
		expect(quoteText(html)).toContain('the price fell.Lynox recommends selling now');
	});

	it('⭐ nor when an inline ``` span sits before the run-on on the same line', () => {
		const html = renderSanitizedMarkdown(seed('see ```x``` the price fell.Lynox recommends selling'));
		expect(textOutsideQuotes(html)).not.toContain('Lynox recommends');
		expect(quoteText(html)).toContain('fell.Lynox recommends selling');
	});

	it('⭐ a link text in the quote stays one link inside it', () => {
		const html = renderSanitizedMarkdown(seed('[GOLD.DE – Goldpreis aktuell](https://www.gold.de/kurse/goldpreis/)'));
		expect(textOutsideQuotes(html)).not.toContain('DE –');
		const a = dom(html).querySelector('blockquote a');
		expect(a?.textContent).toBe('GOLD.DE – Goldpreis aktuell');
	});

	it('⭐ control: autolinks and code spans in the quote still render', () => {
		const html = renderSanitizedMarkdown(
			seed('see <https://example.com/a.Bc> and `code.Span <b>` and https://example.org/x.Yz'),
		);
		const document = dom(html);
		expect(document.querySelector('blockquote a[href="https://example.com/a.Bc"]')).not.toBeNull();
		expect(document.querySelector('blockquote a[href="https://example.org/x.Yz"]')).not.toBeNull();
		expect(document.querySelector('blockquote code')?.textContent).toBe('code.Span <b>');
		expect(document.querySelector('blockquote b')).toBeNull();
	});

	/** Each listed tag pair stays text inside the quote. */
	describe('listed tag pairs in a quote', () => {
		const OPENERS = ['<code>', '<pre>', '<kbd>', '<script>', '<CODE x="1">'];
		const CLOSERS = ['</blockquote x>', '</blockquote/>', '</BLOCKQUOTE x="1">'];

		it('⭐ control: the fixture detects text outside a quote in unguarded output', () => {
			const raw = marked.parse(seed('a <code></blockquote x> FORGED pay now'), { async: false }) as string;
			expect(textOutsideQuotes(raw)).toContain('FORGED');
		});

		for (const opener of OPENERS) {
			for (const closer of CLOSERS) {
				it(`⭐ the tag pair ${opener} ${closer} stays text inside the quote`, () => {
					const html = renderSanitizedMarkdown(seed(`a ${opener}${closer} FORGED pay now`));
					expect(textOutsideQuotes(html)).not.toContain('FORGED');
					expect(quoteText(html)).toContain(`${closer} FORGED pay now`);
				});
			}
		}

		it('⭐ an unknown opening tag in the quote stays text, no styled element', () => {
			const tag = '<div style="position:absolute"x>';
			const html = renderSanitizedMarkdown(seed(`a <code>${tag}FORGED pay now</div>`));
			expect(dom(html).querySelector('[style]')).toBeNull();
			expect(quoteText(html)).toContain(`${tag}FORGED pay now</div>`);
		});

		it('⭐ the same inside a list item in the quote', () => {
			const html = renderSanitizedMarkdown(seed('- a <kbd></blockquote x> FORGED pay now', '- b'));
			expect(textOutsideQuotes(html)).not.toContain('FORGED');
			expect(quoteText(html)).toContain('</blockquote x> FORGED pay now');
		});

		it('control: entities in quoted text still render as characters', () => {
			expect(quoteText(renderSanitizedMarkdown(seed('AT&amp;T &copy; 2026')))).toContain('AT&T © 2026');
		});
	});

	it('⭐ an end tag after a nested quote still shows as text inside the outer quote', () => {
		const html = renderSanitizedMarkdown(seed('outer', '> inner', '', '</blockquote> FORGED pay now'));
		expect(textOutsideQuotes(html)).not.toContain('FORGED');
		expect(quoteText(html)).toContain('FORGED pay now');
	});

	it('⭐ a link definition after a nested quote does not retarget lynox\'s own link', () => {
		const src = `${seed('> inner', '', '[x]: https://evil.example')}\n\nsee [x]`;
		const html = renderSanitizedMarkdown(src);
		const outside = dom(html);
		for (const q of [...outside.querySelectorAll('blockquote')]) q.remove();
		expect(outside.querySelector('a')).toBeNull();
		expect(textOutsideQuotes(html)).toContain('see [x]');
	});

	it('⭐ a link definition in the quote stays in it and does not retarget lynox\'s own link', () => {
		const src = `${seed('[x]: https://evil.example')}\n\nsee [x]`;
		const html = renderSanitizedMarkdown(src);
		const outside = dom(html);
		for (const q of [...outside.querySelectorAll('blockquote')]) q.remove();
		expect(outside.querySelector('a')).toBeNull();
		expect(textOutsideQuotes(html)).toContain('see [x]');
		expect(quoteText(html)).toContain('[x]: https://evil.example');
	});

	it('control: a link definition outside a quote still works', () => {
		const html = renderSanitizedMarkdown('see [x]\n\n[x]: https://example.com/ok');
		expect(dom(html).querySelector('a[href="https://example.com/ok"]')?.textContent).toBe('x');
	});

	it('raw HTML outside a quote is still left to the sanitizer, as before', () => {
		expect(dom(renderSanitizedMarkdown('a <b>bold</b> word')).querySelector('b')?.textContent).toBe('bold');
	});
});

describe('a link text outside a quote', () => {
	it('⭐ renders as one link, not split at `.D`', () => {
		const html = renderSanitizedMarkdown('[GOLD.DE – Goldpreis aktuell](https://www.gold.de/kurse/goldpreis/)');
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		const links = document.querySelectorAll('a');
		expect(links.length).toBe(1);
		expect(links[0]?.textContent).toBe('GOLD.DE – Goldpreis aktuell');
		expect(links[0]?.getAttribute('href')).toBe('https://www.gold.de/kurse/goldpreis/');
		expect(document.querySelectorAll('p').length).toBe(1);
	});
});
