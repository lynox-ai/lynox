import { describe, expect, it } from 'vitest';
import { THINKING_LINE_CHARS, thinkingHead, thinkingTail } from './thinking-line.js';

const words = (n: number): string => Array.from({ length: n }, (_, i) => `word${String(i)}`).join(' ');

describe('the line of a reasoning', () => {
	it('while it is written shows its newest words, from a word\'s start', () => {
		const line = thinkingTail(words(200));
		expect(line.startsWith('…word')).toBe(true);
		expect(line.endsWith('word198 word199')).toBe(true);
		expect(line.length).toBeLessThanOrEqual(THINKING_LINE_CHARS + 1);
		expect(` ${words(200)} `).toContain(` ${line.slice(1)} `);
	});

	it('keeps a word that starts exactly at the cut', () => {
		const tail = `${'b'.repeat(9)} ${'c'.repeat(80)}`;
		expect(tail).toHaveLength(THINKING_LINE_CHARS);
		expect(thinkingTail(`first ${tail}`)).toBe(`…${tail}`);
	});

	it('shows a short text whole, on one line, and cuts a stretch without a space inside', () => {
		expect(thinkingTail('one\n  two\n')).toBe('one two');
		expect(thinkingTail('x'.repeat(200))).toBe(`…${'x'.repeat(THINKING_LINE_CHARS)}`);
	});

	it('says that something comes before, also when the end of a long text is mostly blank', () => {
		expect(thinkingTail(`${words(200)}${' '.repeat(590)}end`)).toMatch(/^….*end$/);
	});

	it('once finished shows its start', () => {
		expect(thinkingHead(words(200))).toBe(`${words(200).slice(0, THINKING_LINE_CHARS)}…`);
		expect(thinkingHead('short\ntext')).toBe('short text');
	});
});
