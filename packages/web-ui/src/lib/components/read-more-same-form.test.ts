import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Two boxes scroll with a fade and a "read more" button under them: a confirmation's field and the
// rule of a judged run. They count and step with the same helpers (`linesBelow`, and the step that
// `readOnLineStep` holds), and look the same. The confirmation's field keeps its markup and its step
// in its own file, apart from the shared module on purpose; this test holds the two equal, so a
// change on one side fails here until the other follows.
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf-8');
const FIELD = read('./PromptQuestionField.svelte');
const RULE = read('./BulkRuleBox.svelte');
const HELPERS = read('../utils/prompt-head.ts');

const classes = (tag: string): string[] => (/\bclass="([^"]*)"/.exec(tag)?.[1] ?? '').split(/\s+/).filter(Boolean).sort();
const without = (list: string[], own: string[]): string[] => list.filter((c) => !own.includes(c));

/** The fade's tag, and what follows the scrolling element up to the button's text: the fade inside
 *  the frame, only while lines lie below; the button on its own row under the frame. */
function form(source: string, fadeMarker: string, buttonMarker: string) {
	const re = new RegExp(String.raw`</(?:div|pre)>\s*\{#if below > 0\}\s*(<div ${fadeMarker}[^>]*>)</div>\s*\{/if\}\s*</div>\s*\{#if below > 0\}\s*(<div [^>]*>)\s*<button ${buttonMarker} ([^>]*)>([^<]*<span [^>]*>[^<]*</span>)</button>\s*</div>\s*\{/if\}`);
	const m = re.exec(source);
	expect(m, fadeMarker).not.toBeNull();
	return { fade: classes(m![1]!), row: classes(m![2]!), button: m![3]!.replace(/class="([^"]*)"/, (_all, c: string) => `class="${c.split(/\s+/).sort().join(' ')}"`), content: m![4]! };
}

/** The classes of the frame around a scrolling element: the last `<div class="…">` before it. */
function frameOf(source: string, marker: string): string[] {
	const at = source.indexOf(marker);
	expect(at, marker).toBeGreaterThanOrEqual(0);
	const opens = [...source.slice(0, at).matchAll(/<div class="([^"]*)">/g)];
	return classes(opens[opens.length - 1]![0]);
}

describe('the two scrolling boxes keep one form', () => {
	const field = form(FIELD, 'data-prompt-fade bind:this=\\{fade\\}', 'data-prompt-read-more');
	const rule = form(RULE, 'data-testid="bulk-rule-fade" bind:this=\\{fade\\}', 'data-testid="bulk-rule-read-more"');
	// Where the fade sits and what it fades into differ: the rule's box has a border and its own
	// background, the field neither.
	const FIELD_OWN = ['inset-x-0', 'bottom-0', 'from-bg-subtle'];
	const RULE_OWN = ['inset-x-px', 'bottom-px', 'rounded-b-[var(--radius-sm)]', 'from-bg'];

	it('the fade has the same height, gradient and place in its frame', () => {
		expect(field.fade).toEqual(expect.arrayContaining(FIELD_OWN));
		expect(rule.fade).toEqual(expect.arrayContaining(RULE_OWN));
		expect(without(rule.fade, RULE_OWN)).toEqual(without(field.fade, FIELD_OWN));
		expect(without(field.fade, FIELD_OWN)).toEqual(['pointer-events-none', 'absolute', 'h-8', 'bg-gradient-to-t', 'to-transparent'].sort());
		// The fade is placed against the frame the scrolling element stands in.
		expect(frameOf(FIELD, 'data-prompt-field')).toContain('relative');
		expect(frameOf(RULE, 'data-testid="bulk-rule-box"')).toContain('relative');
	});

	it('the button stands on the same row, with the same look and text', () => {
		expect(rule.row).toEqual(field.row);
		expect(rule.button).toBe(field.button);
		expect(rule.content).toBe(field.content);
		expect(field.content).toBe('{label} <span aria-hidden="true">↓</span>');
	});

	it('the label is the same pair of words', () => {
		const label = "const label = $derived(below === 1 ? t('common.read_more_lines_one') : tf('common.read_more_lines', { n: String(below) }));";
		expect(FIELD).toContain(label);
		expect(RULE).toContain(label);
	});

	it('the rule counts and steps with the shared helpers', () => {
		expect(RULE).toContain("import { linesBelow, readOnLineStep } from '../utils/prompt-head.js';");
		expect(RULE).toMatch(/below = linesBelow\(/);
		expect(RULE).toMatch(/const step = readOnLineStep\(/);
		expect(FIELD).toMatch(/below = linesBelow\(/);
	});

	it("the field's step is the shared one, statement for statement and in order", () => {
		// From where the seen part ends to the step taken when no line lies below it, as written.
		const span = (source: string, from: string, to: string): string => {
			const a = source.indexOf(from);
			expect(a, from).toBeGreaterThanOrEqual(0);
			const b = source.indexOf(to, a);
			expect(b, to).toBeGreaterThan(a);
			return source.slice(a, b + to.length);
		};
		const squash = (code: string): string => code.replace(/\s+/g, ' ');
		// The field reads each line's box inside the loop and names it `box`, the box's top `top`,
		// and its height off the element; the shared step is given the boxes, the top and the height.
		const fieldStep = squash(span(FIELD, 'const seenTo =', 'fadeHeight));'))
			.replace(/for \(const line of el\.querySelectorAll<HTMLElement>\('\[data-prompt-line\]'\)\) \{ const box = line\.getBoundingClientRect\(\);/, 'for (const line of LINES) {')
			.replace(/\bbox\./g, 'line.')
			.replace(/(?<![.\w])top\b/g, 'boxTop')
			.replace(/\bel\.clientHeight\b/g, 'clientHeight');
		const sharedStep = squash(span(HELPERS, 'const seenTo =', 'fadeHeight));')).replace('for (const line of lineBoxes) {', 'for (const line of LINES) {');
		expect(fieldStep).toBe(sharedStep);
		expect(sharedStep).toBe(squash(`const seenTo = boxTop + clientHeight - fadeHeight;
			let step = 0;
			for (const line of LINES) {
				if (line.bottom > seenTo + 0.5) {
					step = line.top - boxTop;
					if (step < 0.5) step += Math.max(1, Math.floor((seenTo - line.top + 0.5) / lineHeight)) * lineHeight;
					break;
				}
			}
			if (step < 0.5) step = Math.max(lineHeight, clientHeight - Math.max(lineHeight, fadeHeight));`));
		expect(HELPERS).toContain('\treturn step;\n}');
	});

	it('both measure the step from the same places', () => {
		// The field has no border: its top is its box's top. The rule's box has one: its seen part
		// starts inside it. Both take the fade's height as it is drawn, and scroll by the step.
		expect(FIELD).toContain('const fadeHeight = fade?.offsetHeight ?? 0;');
		expect(FIELD).toContain('const top = el.getBoundingClientRect().top;');
		expect(FIELD).toContain('el.scrollBy({ top: step, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });');
		expect(RULE).toContain('const step = readOnLineStep(lineBoxes(el), el.getBoundingClientRect().top + el.clientTop, el.clientHeight, fade?.offsetHeight ?? 0, lineHeight);');
		expect(RULE).toContain('el.scrollBy({ top: step, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });');
	});
});
