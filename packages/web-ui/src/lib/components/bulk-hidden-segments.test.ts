// The marks behind character references: where they stand, and that finding them takes one walk.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let looked = 0;
// The references as the real reader finds them, each counting how often its end is looked at.
vi.mock('../hidden-chars.js', async (original) => {
	const real = await original<typeof import('../hidden-chars.js')>();
	return {
		...real,
		inPlaceReferences: (text: string) => real.inPlaceReferences(text).map(({ start, end, cp }) => ({ start, cp, get end() { looked++; return end; } })),
	};
});
const { bulkHiddenSegments, bulkPreviousValues, bulkPreviousKey, bulkValueText, BULK_PREVIOUS_MARKS_MAX } = await import('./bulk-runs.js');
const { inPlaceReferences } = await import('../hidden-chars.js');
const i18n = { t: (k: string) => k, tf: (k: string) => k } as Parameters<typeof bulkHiddenSegments>[2];
const MARKED = [0x200e, 0x200f, 0x061c];

describe('references in bulkHiddenSegments', () => {
	beforeEach(() => { looked = 0; });

	it('looks at each reference a fixed number of times, however long the value is', () => {
		const n = 2000;
		const marks = bulkHiddenSegments('&lrm;'.repeat(n), MARKED, i18n, true).filter((p) => 'mark' in p);
		expect(marks).toHaveLength(n);
		// Once per grapheme and once per reference; searched anew for every grapheme it is n times that.
		expect(looked).toBeLessThanOrEqual(2 * '&lrm;'.length * n);
	});

	it('puts each mark behind the grapheme its reference ends in, in mixed text', () => {
		const units = ['&lrm;', 'a', '&rlm;b', '&#x61C;', '&#8206', ' ', '&', '&amp;', '&shy;', `&lrm;${String.fromCodePoint(0x301)}`, String.fromCodePoint(0x1f600)];
		const cuts = new Intl.Segmenter('und', { granularity: 'grapheme' });
		for (let i = 0; i < 400; i++) {
			const text = Array.from({ length: 1 + (i % 9) }, (_, k) => units[(i * 7 + k * k * 5 + k * i) % units.length]!).join('');
			const ends = Array.from(cuts.segment(text), (s) => s.index + s.segment.length);
			const expected = new Map<number, number[]>();
			for (const r of inPlaceReferences(text).filter((x) => MARKED.includes(x.cp))) {
				const at = ends.find((e) => e >= r.end)!;
				expected.set(at, [...new Set([...(expected.get(at) ?? []), r.cp])]);
			}
			const found = new Map<number, number[]>();
			let at = 0;
			for (const p of bulkHiddenSegments(text, MARKED, i18n, true)) {
				if ('mark' in p) found.set(at, p.codePoints);
				else at += p.text.length;
			}
			expect([...found], text).toEqual([...expected]);
			expect(at, text).toBe(text.length);
		}
	});
});

describe('bulkPreviousValues: the marks of all previous translations together', () => {
	type Target = Parameters<typeof bulkPreviousValues>[0][number];
	const target = (seq: number, before: string): Target => ({
		seq, diff: { kind: 'fields', fields: [{ field: 'tr_body_html', before, after: '<p>Th</p>' }] }, originals: [{ field: 'tr_body_html', text: '<p>Tee</p>' }],
	}) as unknown as Target;
	const read = (targets: Target[]) => targets.map((t) => {
		const v = bulkPreviousValues(targets, i18n).get(bulkPreviousKey(t, 'tr_body_html'))!;
		return { marks: v.segments.filter((p) => 'mark' in p).length, cut: v.cut, text: v.segments.map((p) => ('mark' in p ? '' : p.text)).join('') };
	});
	const MAX = 1000;

	it('draws up to the most and says so from the first missing mark, the text whole either way', () => {
		expect(BULK_PREVIOUS_MARKS_MAX).toBe(MAX);
		for (const [n, marks, cut] of [[MAX, MAX, false], [MAX + 1, MAX, true]] as const) {
			// Behind the last mark: a control that is printed as its code point with or without marks.
			// Before them: an emoji, two UTF-16 units but one code point.
			const text = `${String.fromCodePoint(0x1f600)}${'a&lrm; '.repeat(n)}Ende${String.fromCodePoint(0x202e)} ${String.fromCodePoint(0x1f600)}`;
			expect(read([target(1, text)])).toEqual([{ marks, cut, text: bulkValueText(text) }]);
		}
	});

	it('counts over the targets in their order; one without a mark is never cut', () => {
		const some = 'a&lrm; '.repeat(600);
		expect(read([target(1, some), target(2, some), target(3, '<p>Tisane</p>'), target(4, '&lrm;')]).map(({ marks, cut }) => [marks, cut]))
			.toEqual([[600, false], [400, true], [0, false], [0, true]]);
	});

	it('stops reading a text for marks where none may be drawn any more', () => {
		looked = 0;
		read([target(1, '&lrm;'.repeat(MAX)), target(2, '&lrm;'.repeat(5000))].slice(0, 2));
		// Read twice here, once per target asked for. Read to its end, the second text alone takes 29'999 looks each time.
		expect(looked).toBeLessThan(2 * 2 * (MAX * 5 + 100));
	});
});
