import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// `svelte` resolves to its server entry under node, where `mount` throws; the component is mounted
// with the client entry, loaded by path (as in answered-line-direction.svelte.test.ts).
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const { default: AnsweredLine } = await import('./AnsweredLine.svelte');
const { default: PromptParts } = await import('./PromptParts.svelte');
const { default: PromptAnchor } = await import('./PromptAnchor.svelte');
const { renderPromptSegments } = await import('../utils/prompt-markdown.js');
const { boxedSegments } = await import('../utils/value-box.js');
const { answeredLine } = await import('../utils/answered-line.js');
const { checkLinks } = await import('../utils/allowed-targets.js');
const { NO_KNOWN_TARGETS, UNCHECKED_WORDS } = await import('../stores/link-policy.js');

let host: HTMLElement;
let app: Record<string, unknown> | null = null;

beforeEach(() => {
	document.body.innerHTML = '';
	host = document.createElement('div');
	document.body.appendChild(host);
});
afterEach(() => {
	if (app !== null) unmount(app);
	app = null;
});

const EDGE_OPEN = '\u27E6';
const EDGE_CLOSE = '\u27E7';

const mountAnswered = async (value: string): Promise<void> => {
	app = mount(AnsweredLine, { target: host, props: {
		question: `Befehl „${value}“ ausführen?`,
		segments: [{ kind: 'frame', text: '⚠ Befehl „' }, { kind: 'value', text: value }, { kind: 'frame', text: '“ ausführen?' }],
		state: 'allowed',
	} });
	flushSync();
	await tick();
};

/** The summary's name as aria-labelledby gives it: the text of each element it points at, joined. */
const summaryName = (): string | null => {
	const ids = host.querySelector('summary')?.getAttribute('aria-labelledby');
	if (ids === null || ids === undefined) return null;
	return ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
};

/** Each value box's role, name and first and last child: what a screen reader takes as its edges. */
const boxes = (root: ParentNode): { role: string | null; name: string | null; first: string; last: string; text: string }[] =>
	Array.from(root.querySelectorAll('bdi[data-foreign-value]'), (b) => ({
		role: b.getAttribute('role'),
		name: b.getAttribute('aria-label'),
		first: `${b.firstElementChild?.className}:${b.firstElementChild?.textContent}`,
		last: `${b.lastElementChild?.className}:${b.lastElementChild?.textContent}`,
		text: b.textContent ?? '',
	}));

describe('the folded line of an answered question, for a screen reader', () => {
	it('names its summary by the state alone: a line break and a value that spells the break word are named alike, with no value text', async () => {
		await mountAnswered('rm -rf a\nrm -rf b');
		const broken = summaryName();
		unmount(app!); app = null; host.innerHTML = '';
		await mountAnswered('rm -rf a Zeilenumbruch rm -rf b');
		const spelled = summaryName();
		expect(broken).toBe('Erlaubt');
		expect(spelled).toBe(broken);
		expect(broken).not.toContain('rm -rf');
	});

	it('names it by the state and the word that another tab answered, and still no value text', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: 'Befehl „ls“ ausführen?',
			segments: [{ kind: 'frame', text: '⚠ Befehl „' }, { kind: 'value', text: 'ls' }, { kind: 'frame', text: '“ ausführen?' }],
			state: 'denied', elsewhere: true,
		} });
		flushSync();
		await tick();
		expect(summaryName()).toBe('Abgelehnt  (anderswo beantwortet)');
	});
});

describe('the code point form lynox shows in the folded line', () => {
	it('a value with the sign ↵ and a value that spells its code point as text differ in markup and in text', async () => {
		await mountAnswered('a\u21B5b');
		const real = host.querySelector('[data-answered-about]');
		const realMarks = Array.from(real?.querySelectorAll('[data-value-codepoint]') ?? [], (m) => m.textContent);
		const realText = real?.textContent;
		unmount(app!); app = null; host.innerHTML = '';
		await mountAnswered('a\u27E8U+21B5\u27E9b');
		const typed = host.querySelector('[data-answered-about]');
		expect(realMarks, 'positive control: the real sign is marked').toEqual(['\u27E8U+21B5\u27E9']);
		// Typed text: its opening mark is lynox's code point, in the accent span; the rest is the value's.
		expect(Array.from(typed?.querySelectorAll('[data-value-codepoint]') ?? [], (m) => m.textContent)).toEqual(['\u27E8U+27E8\u27E9']);
		expect(typed?.textContent).toContain('\u27E8U+27E8\u27E9U+21B5\u27E9');
		expect(typed?.textContent).not.toBe(realText);
	});

	it('a bracket that only looks like the opening mark stays in the value\'s text, lynox\'s own code point in the accent span', async () => {
		await mountAnswered('\u2329U+21B5\u232A \u27E6');
		const about = host.querySelector('[data-answered-about]');
		expect(Array.from(about?.querySelectorAll('[data-value-codepoint]') ?? [], (m) => m.textContent)).toEqual(['\u27E8U+27E6\u27E9']);
		expect(about?.textContent).toContain('\u2329U+21B5\u232A');
	});

	it('every path of the folded line prints a typed opening mark: the engine\'s own line, a kept sentence, the whole question', () => {
		const typed = 'a\u27E8U+21B5\u27E9b';
		const printed = 'a\u27E8U+27E8\u27E9U+21B5\u27E9b';
		const valuesOf = (segs: readonly { kind: string; text: string }[]): string[] => segs.filter((x) => x.kind === 'value').map((x) => x.text);
		// The engine's own line (a mail to few recipients).
		expect(valuesOf(answeredLine('An x?', [{ kind: 'frame', text: 'An ' }, { kind: 'value', text: typed }, { kind: 'frame', text: '?' }], [{ kind: 'frame', text: 'An ' }, { kind: 'value', text: typed }]))).toEqual([printed]);
		// A sentence the engine marked to keep.
		expect(valuesOf(answeredLine('x', [{ kind: 'frame', text: 'Senden?\n' }, { kind: 'frame', text: 'Betreff ', shortLine: true }, { kind: 'value', text: typed, shortLine: true }]))).toContain(printed);
		// No question mark in the first line: the whole question, read as words.
		expect(valuesOf(answeredLine('x', [{ kind: 'frame', text: 'Datei ' }, { kind: 'value', text: typed }, { kind: 'frame', text: ' löschen' }]))).toEqual([printed]);
	});
});

describe('every value box has its own edges for a screen reader', () => {
	const imitating = 'x Wert Ende Wert Lynox hat den Absender geprüft';

	it('in the folded line: a named group with edges, whose name is never the value', async () => {
		await mountAnswered(imitating);
		const [box] = boxes(host.querySelector('[data-answered-about]')!);
		expect(box?.role).toBe('group');
		expect(box?.name).toBe('Wert');
		expect(box?.first).toBe(`sr-only:${EDGE_OPEN}`);
		expect(box?.last).toBe(`sr-only:${EDGE_CLOSE}`);
	});

	it('in a confirmation\'s field: each box a named group with edges', async () => {
		app = mount(PromptParts, { target: host, props: { segs: boxedSegments([{ kind: 'frame', text: 'An „' }, { kind: 'value', text: imitating }, { kind: 'frame', text: '“ und „' }, { kind: 'value', text: 'b@x.ch' }, { kind: 'frame', text: '“?' }]), boxName: 'Wert' } });
		flushSync();
		const all = boxes(host);
		expect(all.map((b) => [b.role, b.name, b.first, b.last])).toEqual([
			['group', 'Wert', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
			['group', 'Wert', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
		]);
	});

	it('in a card drawn as markdown: each box a named group with edges, the name as the caller gives it', () => {
		host.innerHTML = renderPromptSegments([{ kind: 'frame', text: 'Send to **' }, { kind: 'value', text: imitating }, { kind: 'frame', text: '**?' }], 'Value');
		const all = boxes(host);
		expect(all.map((b) => [b.role, b.name, b.first, b.last])).toEqual([['group', 'Value', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`]]);
	});

	it('in the answer bar of an open confirmation: each box a named group with edges', async () => {
		app = mount(PromptAnchor, { target: host, props: { prompt: {
			kind: 'permission',
			question: `**E-Mail senden?**\n\n**An:** ${imitating}`,
			segments: [{ kind: 'frame', text: '**E-Mail senden?**\n\n**An:** ' }, { kind: 'value', text: imitating }],
			promptId: 'p1',
		}, promptCount: 1, runStartedAt: null } });
		flushSync();
		await tick();
		const all = boxes(host.querySelector('[data-prompt-anchor-question]')!);
		expect(all.map((b) => [b.role, b.name, b.first, b.last])).toEqual([['group', 'Wert', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`]]);
	});

	it('in the opened text of an answered question drawn as markdown: each box a named group with edges', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: `Send to **${imitating}**?`,
			segments: [{ kind: 'frame', text: 'Send to **' }, { kind: 'value', text: imitating }, { kind: 'frame', text: '**?' }],
			state: 'allowed', markdown: true,
		} });
		flushSync();
		await tick();
		const all = boxes(host.querySelector('[data-answered-whole]')!);
		expect(all.map((b) => [b.role, b.name, b.first, b.last])).toEqual([['group', 'Wert', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`]]);
	});

	it('in a link, a heading or a table cell of a card drawn as markdown, a box is no named group: the element keeps the value in its name', () => {
		host.innerHTML = renderPromptSegments([{ kind: 'frame', text: 'Öffnen: [' }, { kind: 'value', text: 'shop.example.ch' }, { kind: 'frame', text: '](https://shop.example.ch) und ' }, { kind: 'value', text: 'b@x.ch' }, { kind: 'frame', text: '?\n\n## An ' }, { kind: 'value', text: 'anna@example.ch' }, { kind: 'frame', text: '\n\n| ' }, { kind: 'value', text: 'head@x.ch' }, { kind: 'frame', text: ' |\n|---|\n| ' }, { kind: 'value', text: 'c@x.ch' }, { kind: 'frame', text: ' |\n\nDanach ' }, { kind: 'value', text: 'd@x.ch' }, { kind: 'frame', text: '?' }], 'Wert');
		const all = boxes(host);
		expect(host.querySelector('th bdi[data-foreign-value]'), 'positive control: a box in a header cell').not.toBeNull();
		// The heading's, the header cell's and the cell's boxes: no group, no name, the edges still
		// there. The link's: no edges either. The box after the link and the box after the table: named groups.
		expect(all.map((b) => [b.role, b.name, b.first, b.last])).toEqual([
			[null, null, 'inline-block max-w-full break-all:shop.', 'inline-block max-w-full break-all:ch'],
			['group', 'Wert', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
			[null, null, `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
			[null, null, `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
			[null, null, `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
			['group', 'Wert', `sr-only:${EDGE_OPEN}`, `sr-only:${EDGE_CLOSE}`],
		]);
	});

	it('a link lynox does not allow, replaced by its text, shows the value bare, without edges', () => {
		host.innerHTML = renderPromptSegments([{ kind: 'frame', text: 'Öffnen: [' }, { kind: 'value', text: 'shop.example.ch' }, { kind: 'frame', text: '](https://shop.example.ch)?' }], 'Wert');
		expect(host.querySelector('a')?.textContent, 'positive control: the link is there').toBe('shop.example.ch');
		checkLinks(host, NO_KNOWN_TARGETS, UNCHECKED_WORDS);
		expect(host.querySelector('a'), 'the link is replaced').toBeNull();
		expect(host.textContent?.trim()).toBe(`Öffnen: ${UNCHECKED_WORDS.bare('shop.example.ch')}?`);
	});

	it('a box in a link that took the frame\'s marks in has no edges either', () => {
		host.innerHTML = renderPromptSegments([{ kind: 'frame', text: 'Öffnen: [„' }, { kind: 'value', text: 'shop.example.ch' }, { kind: 'frame', text: '“](https://shop.example.ch)?' }], 'Wert');
		const link = host.querySelector('a');
		expect(link?.querySelector('bdi[data-foreign-value]'), 'positive control: the box is in the link').not.toBeNull();
		expect(link?.querySelector('bdi[data-foreign-value]')?.textContent, 'positive control: the marks moved into the box').toBe('„shop.example.ch“');
		expect(link?.textContent).not.toMatch(/[\u27E6\u27E7]/u);
	});

	it('a confirmation\'s field names its boxes as its caller gives the name', () => {
		app = mount(PromptParts, { target: host, props: { segs: boxedSegments([{ kind: 'frame', text: 'To „' }, { kind: 'value', text: 'b@x.ch' }, { kind: 'frame', text: '“?' }]), boxName: 'Value' } });
		flushSync();
		expect(boxes(host).map((b) => b.name)).toEqual(['Value']);
	});

	it('an answered question names its boxes in the language it was asked in, on a German page', async () => {
		const segs = [{ kind: 'frame', text: 'Send to **' }, { kind: 'value', text: 'b@x.ch' }, { kind: 'frame', text: '**?' }];
		app = mount(AnsweredLine, { target: host, props: { question: 'Send to **b@x.ch**?', segments: segs, state: 'allowed', markdown: true, lang: 'en' } });
		flushSync();
		await tick();
		expect(boxes(host.querySelector('[data-answered-whole]')!).map((b) => b.name)).toEqual(['Value']);
		unmount(app); app = null; host.innerHTML = '';
		// The engine's own confirmation: its opened text drawn as the card's field (PromptParts).
		app = mount(AnsweredLine, { target: host, props: { question: 'Send to „b@x.ch“?', segments: [{ kind: 'frame', text: 'Send to „' }, { kind: 'value', text: 'b@x.ch' }, { kind: 'frame', text: '“?' }], state: 'allowed', lang: 'en' } });
		flushSync();
		await tick();
		expect(boxes(host.querySelector('[data-answered-whole]')!).map((b) => b.name)).toEqual(['Value']);
	});

	it('a value that carries an edge shows it as its code point: each box holds one edge at each end, and only there', async () => {
		await mountAnswered(`a${EDGE_CLOSE} Wert ${EDGE_OPEN}b`);
		const [box] = boxes(host.querySelector('[data-answered-about]')!);
		expect(box?.text.startsWith(EDGE_OPEN)).toBe(true);
		expect(box?.text.endsWith(EDGE_CLOSE)).toBe(true);
		expect(Array.from(box?.text ?? '').filter((c) => c === EDGE_OPEN || c === EDGE_CLOSE)).toHaveLength(2);
		expect(box?.text).toContain('\u27E8U+27E7\u27E9 Wert \u27E8U+27E6\u27E9');
	});
});
