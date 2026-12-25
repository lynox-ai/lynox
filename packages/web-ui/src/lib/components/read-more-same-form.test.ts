import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Three boxes scroll with a fade and a "read more" button under them: a confirmation's field, a
// question's box and the rule of a judged run. The question's box opens to its full height on the
// button instead of stepping (`ChatView.svelte`), so this test holds the other two: the field and
// the rule. They count and step with the same helpers (`linesBelow`, and the step that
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
	return { fade: classes(m![1]!), fadeTag: sortedClass(m![1]!), row: sortedClass(m![2]!), button: sortedClass(m![3]!), content: m![4]! };
}

/** A tag or its attributes as written, only the order of its classes set aside. */
function sortedClass(tag: string): string {
	return tag.replace(/class="([^"]*)"/, (_all, c: string) => `class="${c.split(/\s+/).filter(Boolean).sort().join(' ')}"`);
}

/** The frame a scrolling element stands in: the `<div>` opened right before it, only comments
 *  between, as written. */
function frameOf(source: string, marker: string): string {
	const m = new RegExp(String.raw`(<div [^>]*>)\s*(?:<!--[\s\S]*?-->\s*)*<(?:div|pre)\b[^>]*${marker}`).exec(source);
	expect(m, marker).not.toBeNull();
	return sortedClass(m![1]!);
}

describe('the two stepping boxes keep one form', () => {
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
		// The fade's whole tag: no further attribute changes its height or hides it.
		expect(field.fadeTag).toBe('<div data-prompt-fade bind:this={fade} class="absolute bg-gradient-to-t bottom-0 from-bg-subtle h-8 inset-x-0 pointer-events-none to-transparent">');
		expect(rule.fadeTag).toBe('<div data-testid="bulk-rule-fade" bind:this={fade} class="absolute bg-gradient-to-t bottom-px from-bg h-8 inset-x-px pointer-events-none rounded-b-[var(--radius-sm)] to-transparent">');
		// The fade is placed against the frame the scrolling element stands in.
		expect(frameOf(FIELD, 'data-prompt-field')).toBe('<div class="flex flex-1 flex-col min-h-0 relative">');
		expect(frameOf(RULE, 'data-testid="bulk-rule-box"')).toBe('<div class="relative">');
	});

	it('the button stands on the same row, with the same look and text', () => {
		expect(rule.row).toBe(field.row);
		expect(field.row).toBe('<div class="flex justify-end pt-1 shrink-0">');
		expect(rule.button).toBe(field.button);
		expect(rule.content).toBe(field.content);
		expect(field.content).toBe('{label} <span aria-hidden="true">↓</span>');
	});

	it('the label is the same pair of words', () => {
		const label = "const label = $derived(below === 1 ? t('common.read_more_lines_one') : tf('common.read_more_lines', { n: String(below) }));";
		expect(RULE).toContain(label);
		// The field speaks the language of the confirmation it shows: the same words, by the same keys.
		expect(FIELD).toContain("const label = $derived(below === 1 ? tIn(lang, 'common.read_more_lines_one') : tfIn(lang, 'common.read_more_lines', { n: String(below) }));");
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

	// Both bodies are pinned as written, on purpose brittle: a change to one side's step, its
	// inputs or what follows it fails here, and both sides are changed together.
	it('both read on from the same inputs, and scroll by the step and nothing else', () => {
		const squash = (code: string): string => code.replace(/\s+/g, ' ').trim();
		const body = (source: string, head: string, end: string): string => {
			const a = source.indexOf(head);
			expect(a, head).toBeGreaterThanOrEqual(0);
			return squash(source.slice(a, source.indexOf(end, a) + end.length));
		};
		expect(body(FIELD, 'function readOn(): void {', '\n\t}\n')).toBe(squash(`function readOn(): void {
			const el = field;
			if (!el) return;
			const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 22;
			const fadeHeight = fade?.offsetHeight ?? 0;
			const top = el.getBoundingClientRect().top;
			const seenTo = top + el.clientHeight - fadeHeight;
			let step = 0;
			for (const line of el.querySelectorAll<HTMLElement>('[data-prompt-line]')) {
				const box = line.getBoundingClientRect();
				if (box.bottom > seenTo + 0.5) {
					step = box.top - top;
					if (step < 0.5) step += Math.max(1, Math.floor((seenTo - box.top + 0.5) / lineHeight)) * lineHeight;
					break;
				}
			}
			if (step < 0.5) step = Math.max(lineHeight, el.clientHeight - Math.max(lineHeight, fadeHeight));
			el.scrollBy({ top: step, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });
		}`));
		// The rule's box has a border, the field none: its seen part starts inside the border.
		expect(body(RULE, 'function readOn(): void {', '\n\t}\n')).toBe(squash(`function readOn(): void {
			const el = box;
			if (!el) return;
			const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
			const step = readOnLineStep(lineBoxes(el), el.getBoundingClientRect().top + el.clientTop, el.clientHeight, fade?.offsetHeight ?? 0, lineHeight);
			el.scrollBy({ top: step, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });
		}`));
		expect(body(HELPERS, 'export function readOnLineStep(', '\n}\n')).toBe(squash(`export function readOnLineStep(lineBoxes: readonly { top: number; bottom: number }[], boxTop: number, clientHeight: number, fadeHeight: number, lineHeight: number): number {
			const seenTo = boxTop + clientHeight - fadeHeight;
			let step = 0;
			for (const line of lineBoxes) {
				if (line.bottom > seenTo + 0.5) {
					step = line.top - boxTop;
					if (step < 0.5) step += Math.max(1, Math.floor((seenTo - line.top + 0.5) / lineHeight)) * lineHeight;
					break;
				}
			}
			if (step < 0.5) step = Math.max(lineHeight, clientHeight - Math.max(lineHeight, fadeHeight));
			return step;
		}
		`));
		// The rule's lines as they are read, unchanged.
		expect(body(RULE, 'function lineBoxes(el: HTMLElement)', '\n\t}\n')).toBe(squash(`function lineBoxes(el: HTMLElement): { top: number; bottom: number }[] {
			return [...el.querySelectorAll<HTMLElement>('[data-rule-line]')].map((l) => { const r = l.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
		}`));
	});

	it('each reads on in the element that scrolls', () => {
		// The element bound to `field` and `box` is the one with the lines and the scroll handler.
		expect(FIELD).toMatch(/<pre data-prompt-field bind:this=\{field\} onscroll=\{schedule\} /);
		expect(FIELD.match(/bind:this=\{field\}/g)).toHaveLength(1);
		expect(RULE).toMatch(/data-testid="bulk-rule-box"\s+bind:this=\{box\}\s+onscroll=\{schedule\}\s*>\{#each lines as line, i \(i\)\}<span data-rule-line /);
		expect(RULE.match(/bind:this=\{box\}/g)).toHaveLength(1);
	});
});
