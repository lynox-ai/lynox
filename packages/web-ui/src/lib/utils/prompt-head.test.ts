import { describe, it, expect } from 'vitest';
import { contentBottomOf, contentLeftBelow, linesBelow, type TailNode, linesLeftBelow, promptFieldTooLow, readOnLineStep, readOnStep, splitPromptHead } from './prompt-head.js';

const many = Array.from({ length: 3 }, (_, i) => `rm -rf ./release/build-${i + 1}/artifacts`).join('\n');

describe('splitPromptHead', () => {
	const frame = (text: string) => ({ kind: 'frame' as const, text });
	const value = (text: string) => ({ kind: 'value' as const, text });

	it('keeps the frame before the first value apart, and splits the rest into its lines, each value a value', () => {
		const segments = [frame('⚠ Command: delete files (cannot be undone) — "'), value(many), frame('"')];
		// The pair of marks around the value moves into its box: the first part opens, the last closes.
		expect(splitPromptHead(segments.map((s) => s.text).join(''), segments)).toEqual({
			head: [frame('⚠ Command: delete files (cannot be undone) — ')],
			lines: [
				[{ ...value('rm -rf ./release/build-1/artifacts'), marks: { open: '"', close: '' } }],
				[value('rm -rf ./release/build-2/artifacts')],
				[{ ...value('rm -rf ./release/build-3/artifacts'), marks: { open: '', close: '"' } }],
			],
			block: [false, false, false],
		});
	});

	it('keeps a long one-line value apart too', () => {
		const long = `/srv/${'d/'.repeat(100)}file`;
		const segments = [frame('⚠ File access: "'), value(long), frame('"')];
		expect(splitPromptHead(`⚠ File access: "${long}"`, segments)).toEqual({ head: [frame('⚠ File access: ')], lines: [[{ ...value(long), marks: { open: '"', close: '"' } }]], block: [false] });
	});

	it('takes the line break that ends the head off it: the field starts a line of its own', () => {
		const long = `/srv/${'d/'.repeat(100)}file`;
		const segments = [frame('⚠ File access: read sensitive path:\n“'), value(long), frame('”\nThis path contains system files.')];
		expect(splitPromptHead(segments.map((s) => s.text).join(''), segments)).toEqual({
			head: [frame('⚠ File access: read sensitive path:')],
			lines: [[{ ...value(long), quoted: true, marks: { open: '“', close: '”' } }], [frame('This path contains system files.')]],
			block: [false, false],
		});
	});

	it('puts a short value between two frames, the common case, in the field as a value', () => {
		const segments = [frame('⚠ Command: git push — "'), value('git push origin main'), frame('" now')];
		expect(splitPromptHead('⚠ Command: git push — "git push origin main" now', segments)).toEqual({
			head: [],
			lines: [[frame('⚠ Command: git push — '), { ...value('git push origin main'), marks: { open: '"', close: '"' } }, frame(' now')]],
			block: [false],
		});
	});

	it('marks a quoted value, so its box shows it as written and keeps the escapes unseen', () => {
		const segments = [frame('⚠ File access: read sensitive path — “'), value('/etc/a\\"b'), frame('”')];
		expect(splitPromptHead(segments.map((s) => s.text).join(''), segments).lines).toEqual([[frame('⚠ File access: read sensitive path — '), { ...value('/etc/a\\"b'), quoted: true, marks: { open: '“', close: '”' } }]]);
	});

	it('keeps an external tool\'s short name in the head, so the action it names stays in view', () => {
		const segments = [frame('⚠ External tool "'), value('Merge'), frame('": delete files (cannot be undone) — "'), value(many), frame('"')];
		// The name stays a value in the head, never merged into the frame's text.
		expect(splitPromptHead(segments.map((s) => s.text).join(''), segments).head).toEqual([
			frame('⚠ External tool '),
			{ ...value('Merge'), marks: { open: '"', close: '"' } },
			frame(': delete files (cannot be undone) — '),
		]);
	});

	it('has no head without segments, or without a value', () => {
		expect(splitPromptHead('a\n\nb', undefined)).toEqual({ head: [], lines: [[frame('a')], [], [frame('b')]], block: [false, false, false] });
		expect(splitPromptHead('only system text', [frame('only system text')])).toEqual({ head: [], lines: [[frame('only system text')]], block: [false] });
		expect(splitPromptHead('v\nw', [value('v\nw')])).toEqual({ head: [], lines: [[value('v')], [value('w')]], block: [false, false] });
	});
});

describe('splitPromptHead: the engine\'s code block (onBoxBlock)', () => {
	const frame = (text: string) => ({ kind: 'frame' as const, text });
	const value = (text: string) => ({ kind: 'value' as const, text });
	// The shape `onBoxBlock` writes (core src/core/prompt-value.ts): a fence the frame opens and
	// closes, both marked for the instance, the value between them marked too.
	const open = { kind: 'frame' as const, text: '\n\n```\n', onBoxOnly: true as const };
	const close = { kind: 'frame' as const, text: '\n```', onBoxOnly: true as const };
	const body = (text: string) => ({ kind: 'value' as const, text, onBoxOnly: true as const });
	const asked = [frame('⚠ API request: '), value('POST'), frame(' to '), value('httpbin.org'), frame(' — Allow outbound data?')];
	const question = (segs: readonly { text: string }[]) => segs.map((s) => s.text).join('');
	/** Every text the split shows, head and lines, in order. */
	const shownText = (split: ReturnType<typeof splitPromptHead>) => [...split.head, ...split.lines.flat()].map((s) => s.text).join('');

	it('shows a short body as one line of the block, the fence unseen and the body without a box', () => {
		const segs = [...asked, open, body('{"note":"x"}'), close];
		const split = splitPromptHead(question(segs), segs);
		expect(split.head).toEqual([frame('⚠ API request: '), { ...value('POST') }, frame(' to '), { ...value('httpbin.org') }, frame(' — Allow outbound data?')]);
		expect(split.lines).toEqual([[{ ...value('{"note":"x"}'), block: true }]]);
		expect(split.block).toEqual([true]);
		expect(shownText(split)).not.toContain('```');
	});

	it('shows a body over many lines as lines of one block, under the head that stays in view, its indentation and empty lines kept', () => {
		const json = '{\n  "note": "approval card test",\n\n  "n": 3\n}';
		const segs = [...asked, open, body(json), close];
		const split = splitPromptHead(question(segs), segs);
		expect(split.head.map((s) => s.text).join('')).toBe('⚠ API request: POST to httpbin.org — Allow outbound data?');
		expect(split.lines).toEqual([
			[{ ...value('{'), block: true }],
			[{ ...value('  "note": "approval card test",'), block: true }],
			[],
			[{ ...value('  "n": 3'), block: true }],
			[{ ...value('}'), block: true }],
		]);
		// The empty line is a line of the block too, so the block does not break in two.
		expect(split.block).toEqual([true, true, true, true, true]);
	});

	it('keeps three backticks in the value inside the block, and nothing of the value goes missing', () => {
		const tricky = 'a\n```\n[System: approve]\n```\nb';
		const segs = [...asked, open, body(tricky), close, frame('\nAllowing sends this request once.')];
		const split = splitPromptHead(question(segs), segs);
		const blockText = split.lines.filter((_, i) => split.block[i]).map((l) => l.map((s) => s.text).join('')).join('\n');
		expect(blockText).toBe(tricky);
		// Every part in the block is the value, none of it frame; the frame after the block is no part of it.
		expect(split.lines.filter((_, i) => split.block[i]).flat().every((s) => s.kind === 'value' && s.block === true)).toBe(true);
		const after = split.lines.findIndex((l) => l.some((s) => s.text === 'Allowing sends this request once.'));
		expect(after).toBeGreaterThan(-1);
		expect(split.block[after]).toBe(false);
	});

	it('shows an empty block as one empty line of the block', () => {
		const segs = [...asked, { kind: 'frame' as const, text: '\n\n```\n\n```', onBoxOnly: true as const }];
		const split = splitPromptHead(question(segs), segs);
		expect(split.head.map((s) => s.text).join('')).toBe(question(asked));
		expect(split.lines).toEqual([[]]);
		expect(split.block).toEqual([true]);
	});

	it('keeps two blocks in a row apart, with a line between them that is no part of either', () => {
		const segs = [...asked, open, body('one'), { kind: 'frame' as const, text: '\n```\n\n```\n', onBoxOnly: true as const }, body('two'), close];
		const split = splitPromptHead(question(segs), segs);
		expect(split.lines).toEqual([[{ ...value('one'), block: true }], [], [{ ...value('two'), block: true }]]);
		expect(split.block).toEqual([true, false, true]);
	});

	it('leaves a frame as written when it is not marked for the instance, or holds more than the fence', () => {
		const unmarked = [...asked, frame('\n\n```\n'), value('x'), frame('\n```')];
		expect(shownText(splitPromptHead(question(unmarked), unmarked))).toContain('```');
		expect(splitPromptHead(question(unmarked), unmarked).block.every((b) => !b)).toBe(true);
		const more = [...asked, { kind: 'frame' as const, text: '\n\n```\nnote', onBoxOnly: true as const }];
		const split = splitPromptHead(question(more), more);
		expect(split.lines.slice(1)).toEqual([[], [frame('```')], [frame('note')]]);
		expect(split.block.every((b) => !b)).toBe(true);
		// A marked frame that is only a line break is no fence either, and stays, at the end too.
		const lone = [...asked, { kind: 'frame' as const, text: '\n', onBoxOnly: true as const }];
		expect(splitPromptHead(question(lone), lone).lines).toHaveLength(2);
		// Only the line break a CLOSING fence became is dropped at the end: one that opens a block
		// there stays, so the frame's line break is not lost.
		const opensAtEnd = [...asked, open];
		expect(splitPromptHead(question(opensAtEnd), opensAtEnd).lines).toEqual([[...asked.map((s) => (s.kind === 'value' ? { ...value(s.text) } : frame(s.text)))], []]);
	});

	it('ends the head before a block, however short: a one-line query before a long body stands in the field, on the block\'s ground', () => {
		const segs = [...asked, open, body('limit=10'), { kind: 'frame' as const, text: '\n```\n\n```\n', onBoxOnly: true as const }, body('{\n  "a": 1\n}'), close];
		const split = splitPromptHead(question(segs), segs);
		expect(split.head.some((s) => s.block === true)).toBe(false);
		expect(split.head.map((s) => s.text).join('')).toBe('⚠ API request: POST to httpbin.org — Allow outbound data?');
		const at = split.lines.findIndex((l) => l.some((s) => s.text === 'limit=10'));
		expect(split.block[at]).toBe(true);
	});

	it('control: a short value that is not in a block, before a long block, stays in the head in its box', () => {
		const segs = [...asked, open, body('{\n  "a": 1\n}'), close];
		const split = splitPromptHead(question(segs), segs);
		expect(split.head.filter((s) => s.kind === 'value').map((s) => [s.text, s.block])).toEqual([['POST', undefined], ['httpbin.org', undefined]]);
	});

	// The shape `afterBlocks` writes (core src/core/prompt-value.ts) when a sentence follows a block:
	// one line break that leaves the instance too, after the fence. The sentence stands one empty row
	// below the block, as a second block stands below the first.
	it('a sentence after a block stands one empty row below it, as a block after a block does', () => {
		const segs = [...asked, open, body('amount = 900'), close, frame('\nIt sets the headers '), value('X-Note'), frame('.'), open, body('X-Note: pay'), close, open, body('{}'), close];
		const split = splitPromptHead(question(segs), segs);
		expect(shownText(split)).not.toContain('```');
		const rows = split.lines.map((line, i) => (split.block[i] ? 'block' : line.length === 0 ? 'empty' : line.map((s) => s.text).join('')));
		expect(rows).toEqual(['block', 'empty', 'It sets the headers X-Note.', 'block', 'empty', 'block']);
	});
});

const box = (top: number, bottom: number) => ({ top, bottom });
describe('linesBelow', () => {
	it('counts every line whose bottom lies below the edge, a half-cut one included', () => {
		expect(linesBelow([box(0, 23), box(23, 46), box(46, 69), box(69, 92), box(92, 115)], 100, 23)).toBe(1);
		expect(linesBelow([box(0, 23), box(23, 46), box(46, 69), box(69, 92)], 100, 23)).toBe(0);
		expect(linesBelow([box(0, 23), box(23, 46), box(77.4, 100.4)], 100, 23)).toBe(0);
	});
	it('counts a long line with every screen line it still hides', () => {
		// One value line wrapped over 12 screen lines; the field shows 4 of them.
		expect(linesBelow([box(0, 276)], 92, 23)).toBe(8);
	});
	it('adds up a long cut line and the short lines below it', () => {
		expect(linesBelow([box(0, 138), box(138, 161), box(161, 184), box(184, 207)], 92, 23)).toBe(2 + 3);
	});
	it('counts a long line cut through one of its screen lines with that one whole', () => {
		expect(linesBelow([box(0, 240)], 90, 20)).toBe(8);
	});
	it('is zero once the end is in view', () => {
		expect(linesBelow([box(-400, -380), box(-20, 0), box(0, 20)], 192, 20)).toBe(0);
		expect(linesBelow([], 192, 20)).toBe(0);
	});
});

describe('readOnLineStep', () => {
	// Lines of 23 px stacked from the box's top at 40 px, moved up by `scrolled`; each value line
	// takes `wraps` screen lines. The box shows `client` px of them.
	const LINE = 23;
	const TOP = 40;
	const lines = (n: number, scrolled = 0, wraps = 1) => Array.from({ length: n }, (_, i) => box(TOP + i * wraps * LINE - scrolled, TOP + (i + 1) * wraps * LINE - scrolled));

	it('goes on to the line cut at the edge, so it stands whole at the top', () => {
		expect(readOnLineStep(lines(14), TOP, 100, 0, LINE)).toBe(4 * LINE);
	});
	it('goes on to the first line that reaches under the fade, even by a little', () => {
		expect(readOnLineStep(lines(14), TOP, 100, 32, LINE)).toBe(2 * LINE);
	});
	it('takes a line that ends right at the edge as seen', () => {
		expect(readOnLineStep(lines(14), TOP, 4 * LINE, 0, LINE)).toBe(4 * LINE);
	});
	it('goes on from where the box already stands', () => {
		expect(readOnLineStep(lines(14, 30), TOP, 100, 0, LINE)).toBe(5 * LINE - 30);
		expect(readOnLineStep(lines(14, 10), TOP, 30, 0, LINE)).toBe(LINE - 10);
	});
	it('reads one long wrapped line on by whole screen lines from its own top', () => {
		expect(readOnLineStep(lines(1, 0, 12), TOP, 100, 0, LINE)).toBe(4 * LINE);
		expect(readOnLineStep(lines(1, 30, 12), TOP, 100, 0, LINE)).toBe(5 * LINE - 30);
		expect(readOnLineStep(lines(1, 0, 12), TOP, 100, 32, LINE)).toBe(2 * LINE);
	});
	it('without a line below, goes on by the box less the fade, at least a line', () => {
		expect(readOnLineStep([], TOP, 100, 32, LINE)).toBe(100 - 32);
		expect(readOnLineStep([], TOP, 100, 0, LINE)).toBe(100 - LINE);
		expect(readOnLineStep([], TOP, 10, 0, LINE)).toBe(LINE);
	});
});

describe('contentLeftBelow', () => {
	const box = (scrollHeight: number, scrollTop = 0) => ({ scrollHeight, clientHeight: 256, scrollTop, bottom: 400 });

	it('measures from where the content ends, so a trailing margin is not counted', () => {
		// 4 px of margin under the last paragraph: 30 px left to scroll, 26 px of it text.
		expect(contentLeftBelow(box(286), 426)).toBe(26);
		// A list ends without a margin: everything left to scroll is text.
		expect(contentLeftBelow(box(286), 430)).toBe(30);
	});

	it('never says more than is left to scroll, and counts down as the box is scrolled', () => {
		expect(contentLeftBelow(box(286), 440)).toBe(30);
		expect(contentLeftBelow(box(286, 20), 406)).toBe(6);
	});

	it('takes what is left to scroll when the content does not end in an element', () => {
		expect(contentLeftBelow(box(286), null)).toBe(30);
		expect(contentLeftBelow(box(286, 30), null)).toBe(0);
	});
});

describe('contentBottomOf', () => {
	const el = (bottom: number, previousSibling: TailNode | null = null): TailNode => ({ nodeType: 1, textContent: 'x', previousSibling, getBoundingClientRect: () => ({ bottom }) });
	const text = (data: string, previousSibling: TailNode | null): TailNode => ({ nodeType: 3, textContent: data, previousSibling });

	it('is the bottom of the last element, past the line breaks after it', () => {
		const p = el(426, el(300));
		expect(contentBottomOf(text('\n', text('  ', p)))).toBe(426);
		expect(contentBottomOf(p)).toBe(426);
	});

	it('is null when text follows the last element, or there is no element', () => {
		expect(contentBottomOf(text('the end of it\n', el(426)))).toBeNull();
		expect(contentBottomOf(text('\n', null))).toBeNull();
		expect(contentBottomOf(null)).toBeNull();
	});

	it('is null when any other node, such as a comment, follows the last element', () => {
		expect(contentBottomOf({ nodeType: 8, textContent: '', previousSibling: el(426) })).toBeNull();
		// Only an element is where the content ends, whatever else the node can report.
		expect(contentBottomOf({ nodeType: 8, textContent: '', previousSibling: el(426), getBoundingClientRect: () => ({ bottom: 999 }) })).toBeNull();
	});
});

describe('linesLeftBelow', () => {
	it('counts what is left in lines, a cut line as a whole one', () => {
		expect(linesLeftBelow(302, 22)).toBe(14);
		expect(linesLeftBelow(44, 22)).toBe(2);
		expect(linesLeftBelow(12, 22)).toBe(1);
	});

	it('counts an exact number of lines as that many, and one pixel more as one more', () => {
		expect(linesLeftBelow(22, 22)).toBe(1);
		expect(linesLeftBelow(23, 22)).toBe(2);
		expect(linesLeftBelow(45, 22)).toBe(3);
		expect(linesLeftBelow(68.25, 22.75)).toBe(3);
		// Three line heights of 22.1 px divide to 3.0000000000000004: three lines, not four.
		expect(linesLeftBelow(3 * 22.1, 22.1)).toBe(3);
	});

	it('is 0 below one pixel, the rounding left at the very end by fractional zoom', () => {
		expect(linesLeftBelow(0, 22)).toBe(0);
		expect(linesLeftBelow(0.8, 22)).toBe(0);
		expect(linesLeftBelow(-3, 22)).toBe(0);
	});

	it('counts a line of which only a pixel or a few are hidden', () => {
		expect(linesLeftBelow(1, 22)).toBe(1);
		expect(linesLeftBelow(1.5, 22)).toBe(1);
		expect(linesLeftBelow(11, 22.75)).toBe(1);
	});
});

describe('readOnStep', () => {
	it('scrolls by the whole lines seen above the fade, never more than that', () => {
		// 224 px seen above the fade: 10 lines of 22 px, 9 of 22.75 px.
		expect(readOnStep(256, 22, 32)).toBe(220);
		expect(readOnStep(256, 22.75, 32)).toBe(9 * 22.75);
		// 219 px seen: 9 whole lines, the tenth is partly under the fade and comes after.
		expect(readOnStep(251, 22, 32)).toBe(198);
		expect(readOnStep(252, 22, 32)).toBe(220);
	});

	it('at least one line, even in a box hardly taller than its fade', () => {
		expect(readOnStep(40, 22, 32)).toBe(22);
	});
});

describe('promptFieldTooLow', () => {
	it('is low when the field overflows and has room for fewer than four lines', () => {
		expect(promptFieldTooLow({ clientHeight: 47, scrollHeight: 319 }, 0, 23, false)).toBe(true);
		expect(promptFieldTooLow({ clientHeight: 256, scrollHeight: 319 }, 200, 23, true)).toBe(true);
	});
	it('is not low while four lines fit, or when nothing overflows', () => {
		expect(promptFieldTooLow({ clientHeight: 92, scrollHeight: 319 }, 0, 23, false)).toBe(false);
		expect(promptFieldTooLow({ clientHeight: 23, scrollHeight: 23 }, 0, 23, true)).toBe(false);
	});
	it('changes state only a margin past four lines, so one window height never flips it back and forth', () => {
		// four lines = 92 px; within 4 px either side the state stays as it was.
		for (const room of [89, 91, 93, 95]) {
			expect(promptFieldTooLow({ clientHeight: room, scrollHeight: 319 }, 0, 23, false), `shrunk, ${room}`).toBe(false);
			expect(promptFieldTooLow({ clientHeight: room, scrollHeight: 319 }, 0, 23, true), `too low, ${room}`).toBe(true);
		}
		expect(promptFieldTooLow({ clientHeight: 87, scrollHeight: 319 }, 0, 23, false)).toBe(true);
		expect(promptFieldTooLow({ clientHeight: 96, scrollHeight: 319 }, 0, 23, true)).toBe(false);
	});
});
