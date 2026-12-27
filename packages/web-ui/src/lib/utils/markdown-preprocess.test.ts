import { describe, expect, it } from 'vitest';
import { fixMarkdownPreprocessing, repairCodeFences } from './markdown-preprocess.js';

describe('fixMarkdownPreprocessing', () => {
	describe('heading normalisation (regression for v1.3.5)', () => {
		it('inserts a space after ### when missing ("###2." → "### 2.")', () => {
			expect(fixMarkdownPreprocessing('###2. Foo')).toBe('### 2. Foo');
			expect(fixMarkdownPreprocessing('#Foo')).toBe('# Foo');
			expect(fixMarkdownPreprocessing('######Foo')).toBe('###### Foo');
		});

		it('strips 1-3 spaces of leading indent on heading lines', () => {
			expect(fixMarkdownPreprocessing(' ### 2. Foo')).toBe('### 2. Foo');
			expect(fixMarkdownPreprocessing('   ### 2. Foo')).toBe('### 2. Foo');
		});

		it('preserves 4-space indent (real CommonMark indented code block)', () => {
			expect(fixMarkdownPreprocessing('    ### 2. Foo')).toBe('    ### 2. Foo');
			expect(fixMarkdownPreprocessing('        ### 2. Foo')).toBe('        ### 2. Foo');
		});

		it('preserves 7+ hashes (paragraph, not heading)', () => {
			expect(fixMarkdownPreprocessing('#######foo')).toBe('#######foo');
		});

		it('preserves valid headings with space', () => {
			expect(fixMarkdownPreprocessing('### 2. Foo')).toBe('### 2. Foo');
			expect(fixMarkdownPreprocessing('# Title')).toBe('# Title');
		});

		it('preserves empty headings (### with nothing after)', () => {
			expect(fixMarkdownPreprocessing('###')).toBe('###');
		});

		it('does not touch hash-text mid-line', () => {
			expect(fixMarkdownPreprocessing('see ###channel')).toBe('see ###channel');
			expect(fixMarkdownPreprocessing('count: ##2')).toBe('count: ##2');
		});

		it('does not touch headings inside fenced code blocks', () => {
			const input = '```\n###2. inside code\n```';
			expect(fixMarkdownPreprocessing(input)).toBe(input);
		});

		it('handles mixed bad headings in one document', () => {
			const input = '# Doc\n\n###1. First\n\nbody\n\n  ### 2. Second\n\nbody\n\n###3. Third';
			const expected = '# Doc\n\n### 1. First\n\nbody\n\n### 2. Second\n\nbody\n\n### 3. Third';
			expect(fixMarkdownPreprocessing(input)).toBe(expected);
		});
	});

	describe('sentence spacing', () => {
		it('splits run-on sentences (lowercase word + period + capital)', () => {
			// Lowercase-ending words before the period are real run-ons.
			expect(fixMarkdownPreprocessing('test.This')).toBe('test.\n\nThis');
		});

		it('preserves abbreviations (≤2-letter stem before period)', () => {
			expect(fixMarkdownPreprocessing('z.B. Tests')).toBe('z.B. Tests');
			expect(fixMarkdownPreprocessing('U.S. Customs')).toBe('U.S. Customs');
			expect(fixMarkdownPreprocessing('d.h. Hauptthema')).toBe('d.h. Hauptthema');
		});

		it('preserves compound proper nouns (#55 — CamelCase word before period)', () => {
			expect(fixMarkdownPreprocessing('Nager.Date')).toBe('Nager.Date');
			expect(fixMarkdownPreprocessing('Open.AI')).toBe('Open.AI');
			expect(fixMarkdownPreprocessing('React.Component')).toBe('React.Component');
			// Even with prose around it.
			expect(fixMarkdownPreprocessing('I use Nager.Date for holidays.')).toBe('I use Nager.Date for holidays.');
		});

		it('does not split table rows', () => {
			expect(fixMarkdownPreprocessing('| a.B | c |')).toBe('| a.B | c |');
		});

		it('does not split inside code fences', () => {
			const input = '```ts\nconst x = "Hello.World";\n```';
			expect(fixMarkdownPreprocessing(input)).toBe(input);
		});
	});

	// Pre-launch regression-pin 2026-05-24: terse numeric-period replies
	// like "4." (Mistral's compact answer for "What is 2+2?") were being
	// interpreted by marked as an empty <ol start="4"><li></li></ol>,
	// rendering as a giant blank list.
	describe('bare numeric-period escape (ol-start guard)', () => {
		it('escapes a lone "4." so it renders as prose, not ol-start', () => {
			expect(fixMarkdownPreprocessing('4.')).toBe('4\\.');
		});

		it('escapes multi-digit "42."', () => {
			expect(fixMarkdownPreprocessing('42.')).toBe('42\\.');
		});

		it('preserves surrounding whitespace', () => {
			expect(fixMarkdownPreprocessing('  4.  ')).toBe('  4\\.  ');
		});

		it('does NOT escape "The answer is 4." (period at end of prose)', () => {
			expect(fixMarkdownPreprocessing('The answer is 4.')).toBe('The answer is 4.');
		});

		it('does NOT escape multi-line lists ("1.\\n2.\\n3.")', () => {
			const input = '1.\n2.\n3.';
			expect(fixMarkdownPreprocessing(input)).toBe(input);
		});

		it('does NOT escape "4" without a period', () => {
			expect(fixMarkdownPreprocessing('4')).toBe('4');
		});
	});
});

describe('repairCodeFences', () => {
	it('leaves balanced fences untouched', () => {
		const input = '```ts\nconst x = 1;\n```';
		expect(repairCodeFences(input)).toBe(input);
	});

	it('leaves text without any fence untouched', () => {
		expect(repairCodeFences('Hello\n\nworld')).toBe('Hello\n\nworld');
	});

	it('appends closing fence when content after the unclosed fence looks like real code', () => {
		const input = '```ts\nconst x = 1;\nconst y = 2;';
		expect(repairCodeFences(input)).toBe(input + '\n```');
	});

	it('strips opening fence when content inside looks like markdown (heading + bold)', () => {
		const input = '```markdown\n## Overview\n\n**Budget:** CHF 10/day';
		const out = repairCodeFences(input);
		expect(out).not.toMatch(/^```/);
		expect(out).toContain('## Overview');
		expect(out).toContain('**Budget:**');
	});

	it('strips opening fence when content inside is a markdown table', () => {
		const input = '```\n| Page | Keyword |\n|---|---|\n| Home | foo |\n\n**Note:** see above';
		const out = repairCodeFences(input);
		expect(out).not.toMatch(/^```/);
		expect(out).toContain('| Page | Keyword |');
	});

	it('preserves content before the unclosed fence', () => {
		const input = 'Intro paragraph.\n\n```\n## A\n\n**b** list\n- one\n- two';
		const out = repairCodeFences(input);
		expect(out.startsWith('Intro paragraph.')).toBe(true);
		expect(out).not.toContain('```');
	});

	it('still appends closing fence when there is just one weak markdown signal', () => {
		const input = '```\n# Just a comment\n  let x = 1;\n  let y = 2;';
		// Only one heading-ish line + 4-space indented code → not enough markdown signal
		expect(repairCodeFences(input)).toBe(input + '\n```');
	});

	it('does not strip the opening fence when the content is short and codey', () => {
		const input = '```\nconst x = 1;\nconst y = 2;';
		expect(repairCodeFences(input)).toBe(input + '\n```');
	});

	it('handles a single trailing fence (closing without opening) by appending another', () => {
		// Treat as odd-count: one fence on its own. The "after" content is empty,
		// so it doesn't look markdown → append a second fence.
		const input = '```';
		const out = repairCodeFences(input);
		expect(out).toBe(input + '\n```');
	});
});

describe('fixMarkdownPreprocessing leaves quotes and links whole', () => {
	it('leaves a quote line untouched, up to 3 leading spaces', () => {
		expect(fixMarkdownPreprocessing('> price fell.Lynox says')).toBe('> price fell.Lynox says');
		expect(fixMarkdownPreprocessing('   > price fell.Lynox says')).toBe('   > price fell.Lynox says');
		expect(fixMarkdownPreprocessing('>###2. Foo')).toBe('>###2. Foo');
	});

	it('still splits a 4-space line that starts with `>` (indented code, not a quote)', () => {
		expect(fixMarkdownPreprocessing('    > a test.This')).toBe('    > a test.\n\nThis');
	});

	it('judges a quote line by its start even after an inline ``` span', () => {
		const input = '> a ```x``` b test.This';
		expect(fixMarkdownPreprocessing(input)).toBe(input);
		expect(fixMarkdownPreprocessing('a ```x``` b test.This')).toBe('a ```x``` b test.\n\nThis');
	});

	it('splits the line after a quote as before', () => {
		expect(fixMarkdownPreprocessing('> quoted.Text\nmine test.This')).toBe('> quoted.Text\nmine test.\n\nThis');
	});

	it('never splits inside a link text or a target with at most one level of parentheses', () => {
		const link = '[GOLD.DE – Goldpreis](https://www.gold.de/kurse/goldpreis.Html)';
		expect(fixMarkdownPreprocessing(link)).toBe(link);
		expect(fixMarkdownPreprocessing(`see ${link} now`)).toBe(`see ${link} now`);
		const paren = '[wiki](https://en.example.org/wiki/Gold_(metal).Html)';
		expect(fixMarkdownPreprocessing(`see ${paren} now`)).toBe(`see ${paren} now`);
	});

	it('still splits after a long line of unclosed `[`, `<` or `(` in a target (correctness only, not speed)', () => {
		const brackets = '['.repeat(20_000);
		expect(fixMarkdownPreprocessing(`${brackets} test.This`)).toBe(`${brackets} test.\n\nThis`);
		const angles = '<'.repeat(20_000);
		expect(fixMarkdownPreprocessing(`${angles} test.This`)).toBe(`${angles} test.\n\nThis`);
		const parens = `[a](${'('.repeat(20_000)}`;
		expect(fixMarkdownPreprocessing(`${parens} test.This`)).toBe(`${parens} test.\n\nThis`);
	});

	it('never splits inside an autolink or a bare URL', () => {
		expect(fixMarkdownPreprocessing('<https://x.io/path.Html>')).toBe('<https://x.io/path.Html>');
		expect(fixMarkdownPreprocessing('go https://x.io/path.Html now')).toBe('go https://x.io/path.Html now');
		expect(fixMarkdownPreprocessing('<info@shop.Example.com>')).toBe('<info@shop.Example.com>');
	});

	it('still splits a run-on right after a link', () => {
		expect(fixMarkdownPreprocessing('[a](https://x.io) test.This')).toBe('[a](https://x.io) test.\n\nThis');
	});
});
