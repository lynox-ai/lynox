import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gluedSegments, planList, shownValue } from '../utils/plan-takeover.js';
import { setLocale } from '../i18n.svelte.js';

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = { mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>; unmount: (c: Record<string, unknown>) => void; flushSync: () => void };
const { mount, unmount, flushSync } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// Punctuation right behind a value's box or behind "and {n} more" stays on the box's line: the view
// draws the two in one element that does not wrap, and the box inside it still wraps a long value.

const mounted: Array<{ c: Record<string, unknown>; el: HTMLElement }> = [];
afterEach(() => { for (const m of mounted.splice(0)) { unmount(m.c); m.el.remove(); } setLocale('de'); });
async function draw(text: string): Promise<HTMLElement> {
	const { default: View } = await import('./MarkedLine.svelte');
	const el = document.createElement('div');
	document.body.appendChild(el);
	mounted.push({ c: mount(View, { target: el, props: { text } }), el });
	flushSync();
	return el;
}
const TITLES = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'];

describe('gluedSegments takes the punctuation behind a box or the fold into the box\'s tail', () => {
	it('takes a full stop, a colon, a comma or a closing quote, and leaves the rest of the words', () => {
		const tails = (line: string): string[] => gluedSegments(line).filter((s) => s.foreign || s.more !== undefined).map((s) => s.tail);
		expect(tails(`Der Plan ${shownValue('Wochenbericht')}.`)).toEqual(['.']);
		expect(tails(`„${shownValue('Wochenbericht')}“, danach`)).toEqual(['“,']);
		expect(tails(`von ${shownValue('a@x.ch')}: los`)).toEqual([':']);
		expect(tails(`»${shownValue('Wochenbericht')}«, danach`)).toEqual(['«,']);
		expect(tails(`Pläne ${planList(TITLES)}.`)).toEqual([',', ',', ',', ',', '', '.']);
		const words = gluedSegments(`von ${shownValue('a@x.ch')}: los`).filter((s) => !s.foreign).map((s) => s.text);
		expect(words).toEqual(['von ', ' los']);
	});

	it('takes nothing behind a box followed by a space or by nothing', () => {
		expect(gluedSegments(`${shownValue('a@x.ch')} hat`).map((s) => s.tail)).toEqual(['', '']);
		expect(gluedSegments(`von ${shownValue('a@x.ch')}`).map((s) => s.tail)).toEqual(['', '']);
	});
});

describe('MarkedLine keeps the punctuation on the box\'s line', () => {
	it('a full stop behind a box stands with the box in one element that does not wrap, and the box still wraps inside', async () => {
		const el = await draw(`Der Plan läuft unter ${shownValue('buchhaltung@kanzlei-muster.example')}.`);
		const glued = el.querySelector('[data-glued]')!;
		expect(glued.className).toContain('whitespace-nowrap');
		expect(glued.querySelector('bdi[data-foreign-value]')!.textContent).toBe('buchhaltung@kanzlei-muster.example');
		expect(glued.querySelector('bdi[data-foreign-value]')!.className).toContain('whitespace-normal');
		expect(glued.textContent).toBe('buchhaltung@kanzlei-muster.example.');
		expect(el.textContent).toBe('Der Plan läuft unter buchhaltung@kanzlei-muster.example.');
	});

	it('a full stop behind "and {n} more" stands with the button, and after it opens, each comma with its title and the full stop with the last', async () => {
		setLocale('de');
		const el = await draw(`Diese Pläne laufen danach weiter: ${planList([...TITLES, 'P7'])}.`);
		const button = el.querySelector('[data-testid="plans-more"]') as HTMLButtonElement;
		expect(button.parentElement!.hasAttribute('data-glued')).toBe(true);
		expect(button.parentElement!.textContent).toBe(`${button.textContent}.`);
		// The button's own label may still wrap inside it, as a box does.
		expect(button.className).toContain('whitespace-normal');
		button.click();
		flushSync();
		const glued = [...el.querySelectorAll('[data-glued]')].map((g) => g.textContent);
		expect(glued).toEqual(['P1,', 'P2,', 'P3,', 'P4,', 'P6,', 'P7.']);
		expect(el.textContent!.endsWith('P5, P6, P7.')).toBe(true);
	});

	it('control: a box with a space behind it is drawn on its own, without an element around it', async () => {
		const el = await draw(`${shownValue('a@x.ch')} hat den Plan geändert`);
		expect(el.querySelector('[data-glued]')).toBeNull();
		expect(el.querySelector('bdi[data-foreign-value]')!.className).not.toContain('whitespace-normal');
	});
});
