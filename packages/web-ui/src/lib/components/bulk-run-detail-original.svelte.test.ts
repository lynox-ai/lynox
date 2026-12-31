import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, t, tf } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// A translation run shows, per field, the text it translates beside the new translation, whole, with the
// previous one below (U-797): the owner approves a translation only against its original.

// Every text read for hidden characters: how often a previous translation is cut is counted by it.
const read: string[] = [];
vi.mock('../hidden-chars.js', async (original) => {
	const real = await original<typeof import('../hidden-chars.js')>();
	return { ...real, hiddenCharIndexes: (...a: Parameters<typeof real.hiddenCharIndexes>) => { read.push(a[0]); return real.hiddenCharIndexes(...a); } };
});

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-11-12T07:50:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'undone', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 2, failed: 0, conflicts: 0, sentUnknown: 0, undone: 2,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: { runId: 'u1', at: '2026-11-12T08:00:30.000Z' },
		...o,
	};
}
const LONG = `<p>${'Olivenöl aus erster Pressung. '.repeat(60)}Ende des Textes</p>`;
const translated = (seq: number, field: string, original: { text: string | null; locale?: string } | null, before: string | null, after: string): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}#fr/${field.slice(3)}`, title: 'Olivenöl', change: 'update', diff: { kind: 'fields', fields: [{ field, before, after }] }, error: null,
		deselected: false, written: false, undone: false, ...(original === null ? {} : { originals: [{ field, ...original }] }) }) as BulkTarget;
const waiting = (...list: BulkTarget[]): void => {
	targets = list;
	run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, applied: 0, total: list.length, changes: { update: list.length, create: 0, delete: 0, unchanged: 0, invalid: 0 }, checksum: 'c' });
};

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];
let seen: number[];

beforeEach(() => {
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [];
	seen = [];
	read.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const toggle = /\/targets\/(\d+)\/(deselect|reselect)$/.exec(u);
		if (toggle) {
			const out = toggle[2] === 'deselect';
			targets = targets.map((x) => (x.seq === Number(toggle[1]) ? { ...x, deselected: out } : x));
			run = { ...run, checksum: `${run.checksum!}+`, deselected: run.deselected + (out ? 1 : -1) };
			return reply({ checksum: run.checksum });
		}
		if (u.endsWith('/seen')) {
			const { seqs } = JSON.parse(String(init!.body)) as { seqs: number[] };
			seen.push(...seqs);
			return reply({ marked: seqs.length, seen: seen.length, judged: targets.length, confirmed: false, confirmable: true, capped: true, sample: { ...run.judgeSample, seen: 1 } });
		}
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(?:&changed=1)?$/.exec(u);
		if (page) {
			return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		}
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale('de');
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}
const at = (id: string): HTMLElement | null => target.querySelector(`[data-testid="${id}"]`);
const text = (id: string): string => (at(id)?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('a translation run\'s values', () => {
	it('shows the original, the new and the previous translation in this order, each named, without the arrow or its head', async () => {
		waiting(translated(1, 'tr_title', { text: 'Olivenöl kalt gepresst', locale: 'de' }, 'Ancien titre', 'Huile d’olive'));
		await render();
		expect([...at('bulk-translated')!.children].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim())).toEqual([
			'Original (Deutsch) Olivenöl kalt gepresst', 'Neue Übersetzung Huile d’olive', 'Bisherige Übersetzung Ancien titre',
		]);
		expect(text('bulk-values-cell')).not.toContain('→');
		expect(at('bulk-values-label')).toBeNull();
		expect(text('bulk-values-head')).toBe('Original, neue und bisherige Übersetzung');
	});

	// The engine gives a translation target one text today, so one original; the page still looks each
	// field's original up by its field, and a target that ever carries two keeps them apart.
	it('looks each field\'s original up by its field, should a target ever carry two', async () => {
		waiting({
			...translated(1, 'tr_title', null, 'Ancien titre', 'Huile d’olive'),
			key: 'gid://shopify/Product/1#fr',
			diff: { kind: 'fields', fields: [{ field: 'tr_title', before: 'Ancien titre', after: 'Huile d’olive' }, { field: 'tr_body_html', before: null, after: '<p>Huile</p>' }] },
			originals: [{ field: 'tr_body_html', text: 'Kaltgepresstes Öl', locale: 'de' }, { field: 'tr_title', text: 'Olivenöl kalt gepresst', locale: 'de' }],
		} as BulkTarget);
		await render();
		expect([...target.querySelectorAll('[data-testid="bulk-translated"]')].map((c) => (c.children[0]?.textContent ?? '').replace(/\s+/g, ' ').trim())).toEqual([
			'Original (Deutsch) Olivenöl kalt gepresst', 'Original (Deutsch) Kaltgepresstes Öl',
		]);
	});

	it('names them in English, and says where there is no previous translation', async () => {
		setLocale('en');
		waiting(translated(1, 'tr_title', { text: 'Olivenöl', locale: 'de' }, null, 'Huile d’olive'));
		await render();
		expect([...at('bulk-translated')!.children].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim())).toEqual([
			'Original (German) Olivenöl', 'New translation Huile d’olive', 'Previous translation: none',
		]);
	});

	it('shows a long HTML original whole and as text, its markup never rendered', async () => {
		waiting(translated(1, 'tr_body_html', { text: LONG, locale: 'de' }, null, '<p>Huile</p>'));
		await render();
		expect(at('bulk-original-value')!.textContent).toBe(LONG);
		expect(at('bulk-original-value')!.querySelector('p')).toBeNull();
		expect(at('bulk-original-value')!.querySelector('bdi')).not.toBeNull();
	});

	it('prints a character of the original that would turn the text around as its code point', async () => {
		waiting(translated(1, 'tr_title', { text: `Oliven${String.fromCharCode(0x202e)}öl`, locale: 'de' }, null, 'Huile'));
		await render();
		expect(at('bulk-original-value')!.textContent).toContain('U+202E');
		expect(at('bulk-original-value')!.textContent).not.toContain(String.fromCharCode(0x202e));
	});

	const SUN = `${String.fromCodePoint(0x2600)}${String.fromCodePoint(0xfe0f)}`;
	const marksIn = (id: string): HTMLElement[] => [...at(id)!.querySelectorAll<HTMLElement>('[data-testid="bulk-hidden-mark"]')];

	it('marks a hidden character of the original where the translation marks the same one, in grey', async () => {
		const x = translated(1, 'tr_title', { text: `Sommer ${SUN}`, locale: 'de' }, null, `Été ${SUN}`);
		x.hiddenAdds = [{ field: 'tr_title', codePoints: [0xfe0f] }];
		waiting(x);
		await render();
		expect(marksIn('bulk-original')).toHaveLength(1);
		expect(marksIn('bulk-original').map((m) => m.title)).toEqual(marksIn('bulk-translation-new').map((m) => m.title));
		expect(marksIn('bulk-original')[0]!.className).not.toContain('warning');
		expect(marksIn('bulk-translation-new')[0]!.className).toContain('warning');
	});

	it('marks neither where the previous translation held it already: it does not look dropped', async () => {
		waiting(translated(1, 'tr_title', { text: `Sommer ${SUN}`, locale: 'de' }, `Été ${SUN}`, `Bel été ${SUN}`));
		await render();
		expect(marksIn('bulk-original')).toEqual([]);
		expect(marksIn('bulk-translation-new')).toEqual([]);
		expect(at('bulk-original-value')!.textContent).toBe(`Sommer ${SUN}`);
	});

	it('marks a character reference of an HTML original where the translation adds the same character', async () => {
		const x = translated(1, 'tr_body_html', { text: '<p>Oliven&shy;öl</p>', locale: 'de' }, null, '<p>Hui&shy;le</p>');
		x.hiddenAdds = [{ field: 'tr_body_html', codePoints: [0xad], html: true }];
		waiting(x);
		await render();
		expect(marksIn('bulk-original')).toHaveLength(1);
	});

	it.each([0x200e, 0x200f, 0x061c])('always marks a direction mark that only the original holds: %i', async (cp) => {
		// Behind a letter real text may carry one, so it is not printed as its code point there.
		const original = `Paket${String.fromCodePoint(cp)} 5 - 3`;
		waiting(translated(1, 'tr_title', { text: original, locale: 'de' }, null, 'Lot 5 - 3'));
		await render();
		expect(at('bulk-original-value')!.textContent).not.toContain('U+');
		expect(marksIn('bulk-original')).toHaveLength(1);
		expect(marksIn('bulk-translation-new')).toEqual([]);
	});

	it.each([
		['U+200E', String.fromCodePoint(0x200e)], ['&lrm;', '&lrm;'], ['U+200F', String.fromCodePoint(0x200f)],
		['&rlm;', '&rlm;'], ['U+061C', String.fromCodePoint(0x061c)], ['&#x61C;', '&#x61C;'],
	])('marks %s in the same link of the original, the new and the previous translation alike', async (_name, written) => {
		const link = `<a href="https://shop.example/tee${written}">`;
		const x = translated(1, 'tr_body_html', { text: `<p>${link}Tee</a></p>`, locale: 'de' }, `<p>${link}Th</a></p>`, `<p>Un ${link}th</a></p>`);
		waiting(x);
		await render();
		const seen = (id: string): [string, boolean][] => marksIn(id).map((m) => [m.title, m.className.includes('warning')]);
		expect(seen('bulk-original')).toHaveLength(1);
		// Grey in all three: the link stood in the previous translation already, so nothing new is written.
		expect(seen('bulk-original')[0]![1]).toBe(false);
		expect(seen('bulk-translation-new')).toEqual(seen('bulk-original'));
		expect(seen('bulk-translation-previous')).toEqual(seen('bulk-original'));
	});

	it('marks a direction mark the new translation adds in colour there, one it only keeps in grey', async () => {
		const link = `<a href="https://shop.example/tee${String.fromCodePoint(0x200e)}">`;
		const x = translated(1, 'tr_body_html', { text: `<p>${link}Tee&rlm;</a></p>`, locale: 'de' }, '<p>Th&rlm;</p>', `<p>${link}Th&rlm;</a></p>`);
		x.hiddenAdds = [{ field: 'tr_body_html', codePoints: [0x200e], html: true }];
		waiting(x);
		await render();
		expect(marksIn('bulk-translation-new').map((m) => m.className.includes('warning'))).toEqual([true, false]);
		expect(marksIn('bulk-original').map((m) => m.className.includes('warning'))).toEqual([false, false]);
	});

	it('keeps a direction mark grey in a translation whose numbers are marked, inside such a mark and beside it', async () => {
		const number = '300&lrm; ml';
		const after = `<p>Th&rlm; ${number}</p>`;
		const x = translated(1, 'tr_body_html', { text: '<p>Tee&rlm;</p>', locale: 'de' }, `<p>Th&rlm; ${number}</p>.`, after);
		x.unsourced = [{ field: 'tr_body_html', spans: [[after.indexOf(number), after.indexOf(number) + number.length]], claims: [] }];
		waiting(x);
		await render();
		expect(at('bulk-translation-new')!.querySelector('[data-testid="bulk-unsourced-mark"] [data-testid="bulk-hidden-mark"]')).not.toBeNull();
		expect(marksIn('bulk-translation-new').map((m) => m.className.includes('warning'))).toEqual([false, false]);
	});

	it('says under a previous translation that marks are missing, and keeps those of the original and the new one', async () => {
		const added = `<a href="https://shop.example/tee${String.fromCodePoint(0x200e)}">`;
		const x = translated(1, 'tr_body_html', { text: `<p>${added}Tee</a></p>`, locale: 'de' }, 'a&rlm; '.repeat(1001), `<p>${added}Th</a></p>`);
		x.hiddenAdds = [{ field: 'tr_body_html', codePoints: [0x200e], html: true }];
		waiting(x, translated(2, 'tr_title', { text: 'Tee', locale: 'de' }, 'Ancien', 'Th'));
		await render();
		expect(marksIn('bulk-translation-previous')).toHaveLength(1000);
		expect(marksIn('bulk-translation-new').map((m) => m.className.includes('warning'))).toEqual([true]);
		expect(marksIn('bulk-original')).toHaveLength(1);
		const said = [...target.querySelectorAll('[data-testid="bulk-marks-cut"]')];
		expect(said.map((e) => e.textContent)).toEqual(['Hier sind nicht alle unsichtbaren Zeichen markiert, weil es auf dieser Seite zu viele sind. Der Text selbst ist vollständig.']);
		expect(at('bulk-translation-previous')!.contains(said[0]!)).toBe(true);
	});

	it('cuts the previous translations once per load: not when a target is taken out, put back or reported as seen', async () => {
		let report: ((entries: { target: Element; isIntersecting: boolean }[]) => void) | null = null;
		const observed: Element[] = [];
		vi.stubGlobal('IntersectionObserver', class {
			constructor(cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) { report = cb; }
			observe(el: Element): void { observed.push(el); }
			unobserve(): void {}
			disconnect(): void {}
		});
		const olds = ['a&lrm; '.repeat(600), 'b&lrm; '.repeat(600), 'c&lrm; '];
		waiting(...olds.map((old, i) => translated(i + 1, 'tr_body_html', { text: '<p>Tee</p>', locale: 'de' }, old, '<p>Th</p>')));
		run = { ...run, judge: { tier: 'balanced', unjudged: 0, judged: 3 } as BulkRunDetailData['judge'],
			judgeSeen: { seen: 0, judged: 3, firstRunMax: 50, capped: true, confirmable: true }, judgeSample: { seqs: [3, 1], seen: 0, total: 2 } };
		await render();
		const cuts = (): number => read.filter((x) => olds.includes(x)).length;
		// Per target in the order of the plan, wherever its row stands: the sample stands first on the page.
		const rows = (): [string | null, number, boolean][] => [...target.querySelectorAll('[data-testid="bulk-target-row"]')].map((r) => [r.getAttribute('data-seq'),
			r.querySelectorAll('[data-testid="bulk-translation-previous"] [data-testid="bulk-hidden-mark"]').length, r.querySelector('[data-testid="bulk-marks-cut"]') !== null]);
		const shown = rows();
		expect(Object.fromEntries(shown.map(([seq, marks, cut]) => [seq, [marks, cut]]))).toEqual({ 1: [600, false], 2: [400, true], 3: [0, true] });
		expect(shown.map(([seq]) => seq)).not.toEqual(['1', '2', '3']);
		expect(cuts()).toBe(3);

		const press = async (key: string): Promise<void> => {
			[...target.querySelectorAll<HTMLButtonElement>('[data-seq="1"] button')].find((b) => b.textContent?.trim() === t(key))!.click();
			await settle();
		};
		await press('bulk.deselect.off');
		expect([run.deselected, cuts(), rows()]).toEqual([1, 3, shown]);
		await press('bulk.deselect.on');
		expect([run.deselected, cuts(), rows()]).toEqual([0, 3, shown]);
		report!(observed.filter((e) => e.closest('[data-seq="3"]') !== null).map((e) => ({ target: e, isIntersecting: true })));
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect([seen, cuts(), rows()]).toEqual([[3], 3, shown]);

		// A load that brings another text cuts again.
		unmount(component!);
		olds[0] = 'd&lrm; ';
		targets = targets.map((x) => (x.seq === 1 ? translated(1, 'tr_body_html', { text: '<p>Tee</p>', locale: 'de' }, olds[0]!, '<p>Th</p>') : x));
		await render();
		expect(Object.fromEntries(rows().map(([seq, marks, cut]) => [seq, [marks, cut]]))).toEqual({ 1: [1, false], 2: [600, false], 3: [1, false] });
	});

	it('cuts the targets loaded later too, the budget handed on in the order of the plan', async () => {
		const list = Array.from({ length: 8 }, (_, i) => translated(i + 1, 'tr_body_html', { text: '<p>Tee</p>', locale: 'de' }, i === 0 ? 'a&lrm; '.repeat(999) : i > 5 ? 'b&lrm; ' : 'Th', '<p>Th</p>'));
		targets = list;
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, applied: 0, total: 8, changes: { update: 8, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await render();
		const rows = (): number[] => [...target.querySelectorAll('[data-testid="bulk-translation-previous"]')].map((r) => r.querySelectorAll('[data-testid="bulk-hidden-mark"]').length);
		expect(rows()).toEqual([999, 0, 0, 0, 0, 0]);
		[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === tf('bulk.preview.show_all', { n: '8' }))!.click();
		await settle();
		expect(rows()).toEqual([999, 0, 0, 0, 0, 0, 1, 0]);
		expect(target.querySelectorAll('[data-testid="bulk-marks-cut"]')).toHaveLength(1);
	});

	it('leaves a reference in a title as the text it is, in every column', async () => {
		waiting(translated(1, 'tr_title', { text: 'Paket&lrm; Tee', locale: 'de' }, 'Lot&lrm;', 'Lot&lrm; de th'));
		await render();
		expect(marksIn('bulk-translated')).toEqual([]);
		expect(at('bulk-original-value')!.textContent).toBe('Paket&lrm; Tee');
	});

	it('says before and after itself on a row without an original beside translated ones, on a wide screen too', async () => {
		const refused = { ...translated(2, 'tr_title', null, 'Ancien', ''), change: 'invalid', error: 'translation_new_number' } as BulkTarget;
		waiting(translated(1, 'tr_title', { text: 'Olivenöl', locale: 'de' }, null, 'Huile'), refused);
		await render();
		const labels = [...target.querySelectorAll('[data-testid="bulk-values-label"]')];
		expect(labels.map((l) => l.textContent)).toEqual(['Vorher → Nachher']);
		expect(labels[0]!.closest('[data-testid="bulk-target-row"]')!.getAttribute('data-seq')).toBe('2');
		expect(labels[0]!.classList.contains('sm:hidden')).toBe(false);
	});

	it('names the shop\'s main language where none is known, and says where no original is kept', async () => {
		waiting(translated(1, 'tr_title', { text: null }, 'Ancien', 'Huile'));
		await render();
		expect(text('bulk-original-label')).toBe('Original (Hauptsprache des Shops)');
		expect(text('bulk-original-missing')).toBe('Das Original ist für dieses Ziel nicht gespeichert.');
		expect(at('bulk-original-value')).toBeNull();
	});

	it('keeps before and after with their arrow for a target without an original', async () => {
		waiting(translated(1, 'tr_title', null, 'Ancien', 'Huile'));
		await render();
		expect(at('bulk-translated')).toBeNull();
		expect(text('bulk-values-cell')).toMatch(/Ancien → Huile/);
		expect(text('bulk-values-head')).toBe('Vorher → Nachher');
		// The head stands over the column on a wide screen: the row's own label is the narrow one's.
		expect(at('bulk-values-label')!.classList.contains('sm:hidden')).toBe(true);
	});
});
