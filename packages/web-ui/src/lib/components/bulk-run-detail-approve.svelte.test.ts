import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';
import { bulkStartButtonKey, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';
import { VALUE_BOX } from './MarkedLine.svelte';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

// The approval of a preview: the owner sees every target, why lynox leaves one out, can take one
// out of the write, and cannot press an approval the engine would refuse for want of a target.

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const fieldsDiff = (before: string, after: string): BulkTarget['diff'] =>
	({ kind: 'fields', fields: [{ field: 'title', before, after }] }) as BulkTarget['diff'];

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-10-28T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'previewed', total: 3,
		changes: { update: 1, create: 0, delete: 0, unchanged: 1, invalid: 1 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}
const TARGETS: BulkTarget[] = [
	{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('Alt', 'Neu'), error: null, deselected: false },
	{ seq: 2, key: 'gid://shopify/Product/2', change: 'unchanged', diff: { kind: 'none' } as BulkTarget['diff'], error: null, deselected: false },
	{ seq: 3, key: 'gid://shopify/Product/3', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'not_found', deselected: false },
];

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];
let posts: { url: string; body: unknown }[];
let gets: string[];
let refuseDeselect: string | null;
let refuseResume: string | null;
let refuseApprove: string | null;
// The title a refused start names, as the engine sends it.
let refuseTitle: string | undefined;
// A run's own answer, by id, and an answer held back until the test lets it through.
let runsById: Record<string, BulkRunDetailData>;
let holds: Record<string, Promise<void>>;
// A run whose own answer fails: 'status' answers 500, 'throw' never answers.
let failIds: Record<string, 'status' | 'throw'>;
// Who the server says reads the page.
let viewerOf: 'owner' | 'mandate';
// The verdicts the engine counts as seen, as the page's reports add them.
let seenCount: number;
// The next seen reports the engine refuses.
let seenFails: number;
// What the engine answers about the cap after a seen report; null: held while any verdict is unseen.
let seenCappedReply: boolean | null;
// The status the engine answers the next seen reports with, before it counts them.
let seenRefuse: number[];
/** How the engine refuses the owner's confirmation of having looked through the verdicts, if it does. */
let seenConfirmRefuse: { status: number; code: string } | null;
// The server's answer to who reads the page, held back until the test lets it through.
let configHold: Promise<void> | null;
// The sample the engine counts the seen reports against, and the verdicts of it seen so far; null: none.
let sampleOf: number[] | null;
const sampleSeen = new Set<number>();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = TARGETS.map((x) => ({ ...x }));
	posts = [];
	gets = [];
	refuseDeselect = null;
	refuseResume = null;
	refuseApprove = null;
	refuseTitle = undefined;
	runsById = {};
	holds = {};
	failIds = {};
	viewerOf = 'owner';
	seenCount = 0;
	seenFails = 0;
	seenCappedReply = null;
	seenRefuse = [];
	seenConfirmRefuse = null;
	configHold = null;
	sampleOf = null;
	sampleSeen.clear();
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'POST') {
			const body = JSON.parse(String(init.body)) as unknown;
			posts.push({ url: u, body });
			// A held act (`<run>/resume`, `<run>/deselect`, …) answers once the test lets it through.
			const act = /\/bulk\/runs\/([^/?]+)\/(?:.*\/)?([a-z-]+)$/.exec(u);
			if (act && holds[`${act[1]}/${act[2]}`] !== undefined) await holds[`${act[1]}/${act[2]}`];
			const m = /\/targets\/(\d+)\/deselect$/.exec(u);
			if (m && refuseDeselect !== null) return reply({ error: 'engine English', code: refuseDeselect }, 409);
			const sampleNow = sampleOf === null ? null : { seqs: sampleOf, seen: sampleOf.filter((x) => sampleSeen.has(x)).length, total: sampleOf.length };
			if (u.endsWith('/approve') && refuseApprove !== null) {
				const extra = refuseApprove === 'first_judged_run' ? { firstRun: { max: 40, missing: ['/products/'] } } : refuseApprove === 'sample_unseen' ? { sample: sampleNow } : {};
				return reply({ error: 'engine English', code: refuseApprove, ...extra }, refuseApprove === 'outliers_unknown' ? 503 : 409);
			}
			if (u.endsWith('/seen') && seenFails > 0) { seenFails--; return reply({ error: 'engine English' }, 500); }
			if (u.endsWith('/seen') && seenRefuse.length > 0) return reply({ error: 'engine English', code: 'wrong_phase' }, seenRefuse.shift()!);
			if (u.endsWith('/seen') && (body as { confirmed?: boolean }).confirmed === true) {
				if (seenConfirmRefuse !== null && seenConfirmRefuse.status === 0) throw new Error('network');
				if (seenConfirmRefuse !== null) return reply({ error: 'engine English', code: seenConfirmRefuse.code }, seenConfirmRefuse.status);
				const judgedAll = run.judgeSeen?.judged ?? 0;
				return reply({ marked: 0, seen: judgedAll, judged: judgedAll, confirmed: true, confirmable: true, capped: false });
			}
			if (u.endsWith('/seen')) {
				const seqs = (body as { seqs: number[] }).seqs;
				seenCount += seqs.length;
				for (const x of seqs) sampleSeen.add(x);
				const judgedAll = run.judgeSeen?.judged ?? 0;
				const sample = sampleOf === null ? null : { seqs: sampleOf, seen: sampleOf.filter((x) => sampleSeen.has(x)).length, total: sampleOf.length };
				return reply({ marked: seqs.length, seen: seenCount, judged: judgedAll, confirmed: false, confirmable: run.judgeSeen?.confirmable ?? true, capped: seenCappedReply ?? run.judgeSeen?.capped ?? true, sample });
			}
			if (u.endsWith('/resume') && refuseResume !== null) {
				const code = refuseResume;
				// The engine names the run a judged start would end once; the start that names it passes.
				if (code === 'supersede_required') refuseResume = null;
				return reply({ error: 'engine English', code, ...(refuseTitle !== undefined ? { title: refuseTitle } : {}), ...(code === 'supersede_required' ? { supersedable: { id: 'r0', costUsd: 0.5 } } : {}), ...(code === 'sample_unseen' ? { sample: sampleNow } : {}) }, 409);
			}
			if (m) {
				const seq = Number(m[1]);
				targets = targets.map((x) => (x.seq === seq ? { ...x, deselected: true } : x));
				run = { ...run, checksum: 'c2', deselected: run.deselected + 1, changes: { ...run.changes, update: run.changes.update - 1 } };
				return reply({ checksum: 'c2' });
			}
			const back = /\/targets\/(\d+)\/reselect$/.exec(u);
			if (back) {
				const seq = Number(back[1]);
				targets = targets.map((x) => (x.seq === seq ? { ...x, deselected: false } : x));
				run = { ...run, checksum: 'c3', deselected: run.deselected - 1, changes: { ...run.changes, update: run.changes.update + 1 } };
				return reply({ checksum: 'c3' });
			}
			return reply({});
		}
		gets.push(u);
		// The owner's session: the page offers its acts only once the server says so.
		if (u.endsWith('/config')) { if (configHold !== null) await configHold; return reply({ managed: true, viewer: viewerOf }); }
		// `changed=1`: the page asks for the targets the plan changes first (U-437).
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		const pageOf = /\/bulk\/runs\/([^/?]+)\/targets\?/.exec(u)?.[1];
		if (page && pageOf !== undefined && holds[`${pageOf}/targets`] !== undefined) await holds[`${pageOf}/targets`];
		if (page && pageOf !== undefined && failIds[`${pageOf}/targets`] === 'throw') throw new Error('network');
		if (page) return reply({ targets: (page[3] ? targets.filter((x) => x.change !== 'unchanged') : targets).slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		const id = /\/bulk\/runs\/([^/?]+)$/.exec(u)?.[1];
		// A held run answers once, for the first load that asks; a later load of it goes through.
		if (id !== undefined && holds[id] !== undefined) { const h = holds[id]; delete holds[id]; await h; }
		if (id !== undefined && failIds[id] === 'status') return reply({ error: 'engine English' }, 500);
		if (id !== undefined && failIds[id] === 'throw') throw new Error('network');
		return reply((id !== undefined ? runsById[id] : undefined) ?? run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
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

/** Takes the page down within a test, so a second render starts from an empty target. */
function unmountNow(): void {
	if (component) unmount(component);
	component = undefined;
	target.textContent = '';
}

const buttonByText = (text: string): HTMLButtonElement | undefined =>
	[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

describe('approving a preview', () => {
	it('folds a long filter list until asked, then shows it whole and moves focus to it (ux U-175)', async () => {
		const groups = (n: number, name: string): string[] => Array.from({ length: n }, (_, i) => `${name} ${String(i + 1).padStart(2, '0')}`);
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		run = makeRun({ listFilters: { product_type: groups(50, 'Gruppe'), vendor: groups(7, 'Anbieter') } });
		await render();
		const folded = tf('bulk.list.filter_both', { type: `„Gruppe 01“, „Gruppe 02“, „Gruppe 03“ ${tf('bulk.list.more', { n: '47' })}`, vendor: `„Anbieter 01“, „Anbieter 02“, „Anbieter 03“ ${tf('bulk.list.more', { n: '4' })}` });
		// Each value stands isolated (FSI … PDI, U-610); word for word, the line reads without the two marks.
		const plain = (text: string | null | undefined): string => (text ?? '').replace(/[\u2068\u2069]/g, '');
		const line = (): HTMLParagraphElement | undefined => [...target.querySelectorAll('p')].find((p) => plain(p.textContent).startsWith(folded.slice(0, 30)));
		expect(plain(line()!.textContent)).toBe(`${folded} ${tf('bulk.list.showAll', { n: '57' })}`);
		buttonByText(tf('bulk.list.showAll', { n: '57' }))!.click();
		await settle();
		const full = tf('bulk.list.filter_both', {
			type: `${groups(49, 'Gruppe').map((g) => `„${g}“`).join(', ')} ${t('bulk.list.or')} „Gruppe 50“`,
			vendor: `${groups(6, 'Anbieter').map((g) => `„${g}“`).join(', ')} ${t('bulk.list.or')} „Anbieter 07“`,
		});
		expect(plain(line()!.textContent)).toBe(full);
		expect(buttonByText(tf('bulk.list.showAll', { n: '57' }))).toBeUndefined();
		expect(document.activeElement).toBe(line());
		// The statuses the list reads stand on a line of their own, after the group's: never between it and its button.
		const lines = [...target.querySelectorAll('p')].map((p) => plain(p.textContent));
		expect(lines[lines.indexOf(full) + 1]).toBe(t('bulk.list.any_status'));
	});

	describe('the statuses a store\'s product list reads, where it is approved', () => {
		// A status stands isolated (FSI … PDI, U-610); word for word, it reads without the two marks.
		const texts = (): (string | null)[] => [...target.querySelectorAll('p')].map((p) => p.textContent?.replace(/[\u2068\u2069]/g, '') ?? null);
		const german = (): void => {
			const before = getLocale();
			setLocale('de');
			onTestFinished(() => setLocale(before));
		};
		it('names every status for a list without a filter', async () => {
			german();
			run = makeRun({ listFilters: {} });
			await render();
			expect(texts()).toContain('Gelesen wird jedes Produkt des Shops, in jedem Status, auch „Entwurf“ und „archiviert“, und auch Geschenkgutscheine.');
		});
		it('names the status a filter names, on its own line after the group\'s', async () => {
			german();
			run = makeRun({ listFilters: { product_type: 'Tee', status: 'active' } });
			await render();
			const all = texts();
			expect(all[all.indexOf('Gelesen werden nur die Produkte vom Produkttyp „Tee“.') + 1]).toBe('Gelesen werden nur Produkte mit dem Status „aktiv“.');
			expect(target.textContent).not.toContain(t('bulk.list.all_status'));
		});
		it('names the status where a listed run is started, before its list is read', async () => {
			german();
			run = makeRun({ phase: 'planned', haltKey: 'listed', haltReason: 'engine English', total: 1, listFirstPage: 'https://demo.myshopify.com/products.json', listStartChecksum: 'l1', listFilters: { status: 'active' }, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
			await render();
			expect(texts()).toContain('Gelesen werden nur Produkte mit dem Status „aktiv“.');
		});
		it('names the titles no product holds after the title line, before the approval, and no status (U-670)', async () => {
			german();
			run = makeRun({ listFilters: { title: ['Bio Tee', 'Gibt es nicht'] }, listTitlesNotFound: ['Gibt es nicht'] });
			await render();
			const all = texts();
			const line = 'Im Shop gibt es kein Produkt mit dem Titel „Gibt es nicht“. Es ist nicht in diesem Lauf. lynox sucht nach dem ganzen Titel, nicht nach einem Teil davon oder einem ähnlichen. Prüf den Titel im Shop und bitte lynox im Chat, dafür einen neuen Lauf zu planen.';
			expect(all[all.indexOf('Gelesen werden nur die Produkte mit einem dieser Titel: „Bio Tee“ oder „Gibt es nicht“.') + 1]).toBe(line);
			expect(target.querySelector('[data-testid="bulk-titles-not-found"]')?.textContent?.replace(/[\u2068\u2069]/g, '')).toBe(line);
			expect(target.textContent).not.toContain('Status');
		});
		it('names the missing titles also where nothing is left to write', async () => {
			german();
			// The one listed product holds the first title under another spelling: left out, and its row says why.
			run = makeRun({ listFilters: { title: ['Gruntee', 'Gibt es nicht'] }, listTitlesNotFound: ['Gibt es nicht'], total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
			targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'not_in_filter', deselected: false }];
			await render();
			expect(target.querySelector('#bulk-approve-nothing')).not.toBeNull();
			expect(target.querySelector('[data-testid="bulk-titles-not-found"]')?.textContent).toContain('Gibt es nicht');
			expect(target.querySelector('[data-testid="bulk-titles-not-found"]')?.textContent).not.toContain('Gruntee');
			// Two causes, two pieces of advice, each where its cause is: the note asks for a new run for
			// the missing title, the row to plan this run again with the store's spelling; the line above
			// them asks nothing (U-685).
			expect([...target.querySelectorAll('[data-testid="bulk-invalid-text"]')].map((p) => p.textContent)).toEqual([t('bulk.invalid.not_in_filter_title')]);
			expect(target.querySelector('#bulk-approve-nothing')?.textContent).toBe('lynox lässt das einzige Produkt aus. Der Grund steht beim Produkt.');
			expect(target.textContent!.split('lynox im Chat').length - 1).toBe(2);
			// The titles the sentences speak of stand first, so the owner can compare the spelling (U-676).
			const block = [...target.querySelectorAll('h2')].find((h) => h.textContent === t('bulk.approve.title_nothing'))!.parentElement!;
			const lines = [...block.querySelectorAll('p')].map((p) => p.textContent?.replace(/[\u2068\u2069]/g, '') ?? '');
			expect(lines[0]).toBe('Gelesen werden nur die Produkte mit einem dieser Titel: „Gruntee“ oder „Gibt es nicht“.');
			expect(block.querySelector('p')?.nextElementSibling?.id).toBe('bulk-approve-nothing');
		});
		it('without a note on missing titles, leaves the advice to the rows where each one carries its own, and keeps it above them where one does not', async () => {
			german();
			const row = (seq: number, error: string): BulkTarget => ({ seq, key: `gid://shopify/Product/${String(seq)}`, change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error, deselected: false });
			const filters = { title: ['Gruntee', 'Bio Tee'] };
			const nothing = (n: number) => ({ total: n, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: n } });
			const head = (): string | null | undefined => target.querySelector('#bulk-approve-nothing')?.textContent;
			const replan = 'Bitte lynox im Chat, den Lauf neu zu planen, wenn du die Ursache behoben hast.';
			// Every product left out is one listed under another spelling, and each row asks: the line above does not.
			run = makeRun({ listFilters: filters, listTitlesNotFound: [], ...nothing(2) });
			targets = [row(1, 'not_in_filter'), row(2, 'not_in_filter')];
			await render();
			expect(head()).toBe('lynox lässt alle 2 Produkte aus. Die Gründe stehen bei jedem Produkt.');
			expect(target.textContent!.split('den Lauf mit dem Titel neu zu planen').length - 1).toBe(2);
			expect(target.textContent).not.toContain(replan);
			// One of them left out for another reason: that row has no advice, so the line above keeps it.
			unmountNow();
			targets = [row(1, 'not_in_filter'), row(2, 'not_found')];
			await render();
			expect(head()).toBe(`lynox lässt alle 2 Produkte aus. Die Gründe stehen bei jedem Produkt. ${replan}`);
			// Whether all of them are loaded is bulkRowsAdvise's to say; its own test covers a run with more.
		});
		it('with a reason every product shares over the table, says only how many it leaves out and lets that reason ask to plan again', async () => {
			german();
			// The shared reason is one a Shopify run records too, never a spelling of its own: the rows carry
			// no advice, the reason over the table does, so the line above them asks nothing.
			const big = (seq: number): BulkTarget => ({ seq, key: `gid://shopify/Product/${String(seq)}`, change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'target_too_large', deselected: false });
			run = makeRun({ listFilters: { title: ['Gruntee', 'Bio Tee'] }, listTitlesNotFound: [], total: 2, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 2 } });
			targets = [big(1), big(2)];
			await render();
			// The sentence over the table says products, as the line does: one noun for the same things.
			expect(target.querySelector('[data-testid="bulk-invalid-shared"]')?.textContent).toBe('Alle 2 Produkte sind zu gross, als dass lynox sie sicher ändern könnte. lynox ändert sie nicht. Ändere sie selbst, oder bitte lynox im Chat, den Lauf neu zu planen.');
			// The rows do not show the reason, so the line does not send the owner to them.
			expect(target.querySelector('#bulk-approve-nothing')?.textContent).toBe('lynox lässt alle 2 Produkte aus.');
			expect(target.textContent!.split('lynox im Chat').length - 1).toBe(1);
		});
		it('names no missing title where every title was found', async () => {
			german();
			run = makeRun({ listFilters: { title: 'Bio Tee' }, listTitlesNotFound: [] });
			await render();
			expect(target.querySelector('[data-testid="bulk-titles-not-found"]')).toBeNull();
		});
		it('names no status for a list that is not a store\'s products', async () => {
			german();
			run = makeRun({ listFilters: null });
			await render();
			expect(target.textContent).not.toContain('Status');
		});
	});

	it('shows why lynox leaves a product out, and folds the unchanged one until asked', async () => {
		await render();
		expect(target.textContent).toContain(t('bulk.invalid.not_found'));
		expect(target.innerHTML).toContain('admin/products/1"');
		expect(target.innerHTML).not.toContain('admin/products/2"');
		buttonByText(t('bulk.preview.show_unchanged_one'))!.click();
		await settle();
		expect(target.innerHTML).toContain('admin/products/2"');
	});

	it('folds the one unchanged target of another host under a button in the singular', async () => {
		run = makeRun({ targetSystem: 'http:api.example.com' });
		targets = targets.map((x) => ({ ...x, key: `https://api.example.com/items/${String(x.seq)}` }));
		await render();
		expect(target.textContent).not.toContain('items/2');
		buttonByText(t('bulk.preview.show_unchanged_targets_one'))!.click();
		await settle();
		expect(target.textContent).toContain('items/2');
	});

	it('shows a description lynox does not write for a shortcode, whole, under the reason (1130)', async () => {
		const planned = '<p>Neu</p>[button url="https://shop.example.com/sale?cat=tee&size=m"]Zum Angebot[/button]';
		// The fixture's third product, refused for the shortcode instead of not being found.
		targets = targets.map((x) => (x.seq === 3 ? { ...x, error: 'shortcode_changed', refusedValues: [{ field: 'descriptionHtml', value: planned }] } : x));
		await render();
		const blocks = target.querySelectorAll('[data-testid="bulk-refused-value-text"]');
		expect(blocks, 'one block, for the shortcode target only').toHaveLength(1);
		expect(target.textContent).toContain(t('bulk.invalid.shortcode_changed').slice(0, 40));
		expect(blocks[0]!.textContent).toBe(planned);
		// One field refused: no field name over the block, as ux released it.
		expect(target.textContent).not.toContain('descriptionHtml:');
	});

	it('shows each refused field under its name when a product has more than one (1130)', async () => {
		const a = '[box a="1&2"]x[/box]';
		const b = '[pbutton url="/b?x=1&y=2"]Los[/pbutton]';
		targets = targets.map((x) => (x.seq === 3 ? { ...x, error: 'shortcode_changed', refusedValues: [{ field: 'description', value: a }, { field: 'short_description', value: b }] } : x));
		await render();
		const blocks = [...target.querySelectorAll('[data-testid="bulk-refused-value-text"]')].map((e) => e.textContent);
		expect(blocks).toEqual([a, b]);
		expect(target.textContent).toContain('description:');
		expect(target.textContent).toContain('short_description:');
	});

	it('names each refused field of a Shopify product by its label, as the row above does', async () => {
		const a = '[box a="1&2"]x[/box]';
		const b = '[pbutton]Los[/pbutton]';
		targets = targets.map((x) => (x.seq === 3 ? { ...x, error: 'shortcode_changed', refusedValues: [{ field: 'descriptionHtml', value: a }, { field: 'seo_title', value: b }] } : x));
		await render();
		const names = [...target.querySelectorAll('[data-testid="bulk-refused-field"]')].map((e) => e.textContent?.trim());
		expect(names).toEqual([`${t('bulk.field.shopify.descriptionHtml')}:`, `${t('bulk.field.shopify.seo_title')}:`]);
		expect(target.textContent).not.toContain('descriptionHtml:');
	});

	// The sentence names the field for allowed link domains only where it is a way out: a judged
	// list run on a shop, read by the owner, who alone starts judging (U-157).
	const listed: Partial<BulkRunDetailData> = { judge: { tier: 'standard', unjudged: 0 }, judgeRuleHash: 'h1', list: { state: 'done' }, startDomains: null };
	const linkCases: { name: string; o: Partial<BulkRunDetailData>; viewer: 'owner' | 'mandate'; judged: boolean; domain?: string }[] = [
		{ name: 'a run without a judge', o: {}, viewer: 'owner', judged: false },
		{ name: 'a judged list run, for the owner, to an address the field does not take', o: listed, viewer: 'owner', judged: false, domain: '192.0.2.1' },
		{ name: 'a judged run without a list', o: { judge: { tier: 'standard', unjudged: 0 }, judgeRuleHash: 'h1', list: null }, viewer: 'owner', judged: false },
		{ name: 'a judged list run, for the owner', o: { judge: { tier: 'standard', unjudged: 0 }, judgeRuleHash: 'h1', list: { state: 'done' }, startDomains: null }, viewer: 'owner', judged: true },
		{ name: 'a judged list run, for a mandate', o: { judge: { tier: 'standard', unjudged: 0 }, judgeRuleHash: 'h1', list: { state: 'done' }, startDomains: null }, viewer: 'mandate', judged: false },
	];
	for (const c of linkCases) {
		it(`words a new link domain under the product for ${c.name}${c.judged ? ', naming the field for allowed domains' : ', naming no field for allowed domains'}`, async () => {
			run = makeRun(c.o);
			viewerOf = c.viewer;
			resetSettingsViewer();
			targets = targets.map((x) => (x.seq === 3 ? { ...x, error: 'new_link_domain', linkDomain: c.domain ?? 'video.example' } : x));
			await render();
			const where = t('bulk.invalid.where_shopify');
			const domain = c.domain ?? 'video.example';
			const text = target.textContent ?? '';
			// The domain is named in either sentence (U-311).
			if (c.judged) {
				expect(text).toContain(tf('bulk.invalid.new_link_domain_judged_named', { domain, where }));
				expect(text).not.toContain(tf('bulk.invalid.new_link_domain_named', { domain, where }));
			} else {
				expect(text).toContain(tf('bulk.invalid.new_link_domain_named', { domain, where }));
				expect(text).not.toContain(tf('bulk.invalid.new_link_domain_judged_named', { domain, where }).slice(0, 200));
			}
			resetSettingsViewer();
		});
	}

	it('shows a refused backslash as one backslash in the sentence the owner reads', async () => {
		targets = targets.map((x) => (x.seq === 3 ? { ...x, error: 'url_control_char' } : x));
		await render();
		const text = target.textContent ?? '';
		expect(text).toMatch(/[Bb]ackslash \\[ ,]/);
		expect(text).not.toContain('ackslash \\\\');
	});

	it('advises no new plan where every text is left out for a reason a new plan meets again, and does where one is not', async () => {
		const left = (errors: string[]): BulkTarget[] => errors.map((error, seq) => ({ ...TARGETS[0]!, seq, change: 'invalid', error, diff: { kind: 'none' }, before: null, after: null }) as BulkTarget);
		const show = async (errors: string[]): Promise<string> => {
			targets = left(errors);
			run = makeRun({ total: errors.length, changes: { ...run.changes, update: 0, create: 0, delete: 0, unchanged: 0, invalid: errors.length }, judge: { tier: 'standard', unjudged: 0 } as BulkRunDetailData['judge'] });
			await render();
			const text = target.textContent ?? '';
			unmountNow();
			return text;
		};
		const replan = t('bulk.nothing.replan');
		const one = await show(['translation_price']);
		expect(one).not.toContain(replan);
		expect(one).not.toContain(t('bulk.skipped.judged'));
		expect(await show(['translation_price', 'translation_source_too_long'])).not.toContain(replan);
		// Every target with this one reason: said once for all of them, and no advice either.
		const shared = await show(['translation_price', 'translation_price']);
		expect(shared).toContain(tf('bulk.invalid_all.translation_price', { n: '2' }));
		expect(shared).not.toContain(replan);
		expect(await show(['translation_price', 'translation_new_number'])).toContain(replan);
	});

	it('approves a run of one target whole, takes the product out against the checksum it showed, and then keeps only why nothing is left', async () => {
		await render();
		// One target to write: no probe first, the approval covers the whole run.
		const approve = buttonByText(t('bulk.approve.write_only'))!;
		expect(approve.disabled).toBe(false);
		expect(target.textContent).toContain(t('bulk.approve.only_one'));
		expect(target.textContent).not.toContain(t('bulk.approve.one_first'));
		expect(buttonByText(t('bulk.approve.write_one'))).toBeUndefined();
		const asked = gets.length;
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(posts).toEqual([{ url: expect.stringMatching(/\/bulk\/runs\/r1\/targets\/1\/deselect$/) as unknown as string, body: { checksum: 'c1' } }]);
		// The run is asked for again (its counts and checksum moved); no page of its targets is.
		expect(gets.slice(asked)).toEqual([expect.stringMatching(/\/bulk\/runs\/r1$/) as unknown as string]);
		expect(target.textContent).toContain(t('bulk.deselect.taken_out'));
		expect(buttonByText(t('bulk.deselect.on'))).toBeDefined();
		// Nothing left to write: the heading says so (U-685), then the sentence and a way back, no button that cannot act and no note on a write.
		expect([...target.querySelectorAll('h2')].map((h) => h.textContent)).not.toContain(t('bulk.approve.title'));
		const block = [...target.querySelectorAll('h2')].find((h) => h.textContent === t('bulk.approve.title_nothing'))!.parentElement!;
		expect(block.querySelector('#bulk-approve-nothing')?.textContent).toBe(t('bulk.nothing.products'));
		expect([...block.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([t('bulk.not_now')]);
		for (const key of ['bulk.approve.only_one', 'bulk.approve.one_first', 'bulk.approve.shopify_visible']) expect(block.textContent).not.toContain(t(key));
	});

	it('keeps only why nothing is left on an unchecked filtered run: no note, no confirmation, no filter', async () => {
		run = makeRun({ targetSystem: 'http:api.example.com', writeForm: 'unmeasured', listFilters: { product_type: 'Tee' }, total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [{ seq: 1, key: 'https://api.example.com/items/1', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'not_found', deselected: false }];
		await render();
		const block = [...target.querySelectorAll('h2')].find((h) => h.textContent === t('bulk.approve.title_nothing'))!.parentElement!;
		expect(block.querySelector('#bulk-approve-nothing')).not.toBeNull();
		expect(block.querySelectorAll('input')).toHaveLength(0);
		for (const key of ['bulk.approve.unmeasured_note', 'bulk.approve.unmeasured_confirm']) expect(block.textContent).not.toContain(t(key));
		expect(block.textContent).not.toContain('Tee');
	});

	it('shows one note at one target and at two, and says what is written first only in the line below it', async () => {
		const unchecked = (update: number): BulkRunDetailData => makeRun({ targetSystem: 'http:api.example.com', writeForm: 'unmeasured', changes: { update, create: 0, delete: 0, unchanged: 0, invalid: 3 - update } });
		run = unchecked(1);
		targets = targets.map((x) => ({ ...x, key: `https://api.example.com/items/${String(x.seq)}` }));
		await render();
		expect(target.textContent).toContain(t('bulk.approve.unmeasured_note'));
		expect(target.textContent).toContain(t('bulk.approve.only_one'));
		expect(target.textContent).not.toContain('Deshalb schreibt lynox zuerst nur ein Ziel');
		unmount(component!);
		component = undefined;
		run = unchecked(2);
		targets = targets.map((x) => (x.seq === 2 ? { ...x, change: 'update', diff: TARGETS[0]!.diff } : x));
		await render();
		expect(target.textContent).toContain(t('bulk.approve.unmeasured_note'));
		expect(target.textContent).toContain(t('bulk.approve.one_first'));
		// The first target is said once, in the line below the note, not in the note as well.
		expect(target.textContent).not.toContain('Deshalb schreibt lynox zuerst nur ein Ziel');
		// Every kind of write counts, as the write counts it: one update and one create are two.
		unmount(component!);
		component = undefined;
		run = makeRun({ targetSystem: 'http:api.example.com', writeForm: 'unmeasured', changes: { update: 1, create: 1, delete: 0, unchanged: 0, invalid: 1 } });
		await render();
		expect(target.textContent).toContain(t('bulk.approve.unmeasured_note'));
		expect(target.textContent).not.toContain(t('bulk.approve.only_one'));
	});

	it('shows no probe step for a run of one target, and the run as the step it writes in', async () => {
		const chips = (): string[] => [...target.querySelectorAll('ol li')].map((li) => li.textContent ?? '');
		const current = (): string | null | undefined => target.querySelector('ol li[aria-current="step"]')?.textContent;
		run = makeRun({ targetSystem: 'http:api.example.com' });
		await render();
		expect(chips()).not.toContain(t('bulk.step.probe'));
		expect(current()).toBe(t('bulk.step.approval'));
		unmount(component!);
		component = undefined;
		run = makeRun({ targetSystem: 'http:api.example.com', phase: 'writing', probe: { key: 'https://api.example.com/items/1', fields: ['title'] }, haltReason: 'x', haltKey: 'maxTargets' });
		await render();
		expect(chips()).not.toContain(t('bulk.step.probe'));
		expect(current()).toBe(t('bulk.step.run'));
		unmount(component!);
		component = undefined;
		run = makeRun({ targetSystem: 'http:api.example.com', changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		await render();
		expect(chips()).toContain(t('bulk.step.probe'));
	});

	it('writes one target first and leaves the rest to approve when there are two', async () => {
		run = makeRun({ changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = targets.map((x) => (x.seq === 2 ? { ...x, change: 'update', diff: TARGETS[0]!.diff } : x));
		await render();
		expect(target.textContent).toContain(t('bulk.approve.one_first'));
		expect(target.textContent).not.toContain(t('bulk.approve.only_one'));
		expect(buttonByText(t('bulk.approve.write_one'))?.disabled).toBe(false);
		expect(buttonByText(t('bulk.approve.write_only'))).toBeUndefined();
	});

	it('offers no way out on a product lynox leaves out, and none on an unchanged one', async () => {
		await render();
		buttonByText(t('bulk.preview.show_unchanged_one'))!.click();
		await settle();
		expect([...target.querySelectorAll('button')].filter((b) => b.textContent?.trim() === t('bulk.deselect.off'))).toHaveLength(1);
	});

	it('loads every target of a preview before it offers the approval, page by page', async () => {
		targets = Array.from({ length: 501 }, (_, i) => ({ ...TARGETS[0]!, seq: i + 1, key: `gid://shopify/Product/${i + 1}` }));
		run = makeRun({ total: 501, changes: { update: 501, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await render();
		expect(gets.filter((u) => u.includes('/targets?'))).toEqual([
			expect.stringMatching(/offset=0&limit=500$/), expect.stringMatching(/offset=500&limit=500$/),
		]);
		expect(target.innerHTML).toContain('admin/products/501"');
	});

	it('offers no approval when the pages list fewer targets than the run counts (L1)', async () => {
		run = makeRun({ total: 4 });
		await render();
		expect(target.textContent).toContain(t('common.load_failed'));
		expect(buttonByText(t('bulk.approve.write_one'))).toBeUndefined();
		expect(buttonByText(t('bulk.approve.write_only'))).toBeUndefined();
		expect(target.innerHTML).not.toContain('admin/products/1"');
	});

	it('words a refused take-out by its code, not by the engine\'s English (U-040)', async () => {
		refuseDeselect = 'not_writing';
		await render();
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(target.textContent).toContain(t('bulk.deselect.refused.not_writing'));
		expect(target.textContent).not.toContain('engine English');
	});

	it('shows the engine\'s text for a refusal it has no sentence for', async () => {
		refuseDeselect = 'something_else';
		await render();
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(target.textContent).toContain('engine English');
	});

	it('tells an image-alt run on a store that its new values are live at once, and names no title or SEO text', async () => {
		const alt = (seq: number): BulkTarget => ({ seq, key: `gid://shopify/MediaImage/${String(seq)}`, change: 'update', diff: { kind: 'fields', fields: [{ field: 'alt', before: null, after: `Bild ${String(seq)}` }] } as BulkTarget['diff'], error: null, deselected: false });
		run = makeRun({ total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [alt(1), alt(2)];
		await render();
		const block = [...target.querySelectorAll('h2')].find((h) => h.textContent === t('bulk.approve.title'))!.parentElement!;
		// The sentence as the page renders it for this run: about what the run writes, no field named.
		const live = [...block.querySelectorAll('p')].find((p) => p.textContent === t('bulk.approve.shopify_visible'));
		expect(live?.textContent).toBe('Bei veröffentlichten Produkten ist alles, was dieser Lauf schreibt, sofort live in deinem Shop.');
		expect(block.textContent).not.toMatch(/Titel|SEO/);
	});
});

// 660b: a halted run no one can be shown to have planned is refused a resume by its code; the
// page words it (ux U-052), and tells the owner to have it planned again.
describe('writing on a halted run', () => {
	const halted = (): BulkRunDetailData => makeRun({
		targetSystem: 'workspace', phase: 'writing', total: 1, haltKey: 'runUnrecorded', haltReason: 'engine reason',
		changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, probeConfirmed: true,
	});

	// An undo whose run has changed since it was planned: refused at its approval
	// and at a resume, and both say in the page's language what there is to do.
	it.each([
		['de', 'resume', 'Der Lauf, den diese Rücknahme zurücknimmt, hat sich seit ihrer Planung geändert. Darum führt lynox sie nicht aus. Zeigt lynox ihn als zurückgenommen, kann diese Rücknahme nichts mehr tun. Sonst plane sie neu: Eine neue Rücknahme umfasst, was lynox vom Lauf noch nicht zurückgenommen hat.'],
		['en', 'resume', 'The run this undo takes back has changed since the undo was planned. So lynox does not carry it out. If lynox shows that run as taken back, this undo can do nothing more. Otherwise plan it again: a new undo covers what lynox has not yet taken back of the run.'],
		['de', 'approve', 'Der Lauf, den diese Rücknahme zurücknimmt, hat sich seit ihrer Planung geändert. Darum führt lynox sie nicht aus. Zeigt lynox ihn als zurückgenommen, kann diese Rücknahme nichts mehr tun. Sonst plane sie neu: Eine neue Rücknahme umfasst, was lynox vom Lauf noch nicht zurückgenommen hat.'],
		['en', 'approve', 'The run this undo takes back has changed since the undo was planned. So lynox does not carry it out. If lynox shows that run as taken back, this undo can do nothing more. Otherwise plan it again: a new undo covers what lynox has not yet taken back of the run.'],
	] as const)('words a stale undo in %s by its code where its %s is refused, never by the engine\'s English', async (lang, act, sentence) => {
		const before = getLocale();
		setLocale(lang);
		try {
			run = act === 'resume' ? { ...halted(), kind: 'undo', sourceRunId: 'src1' }
				: makeRun({ kind: 'undo', sourceRunId: 'src1', probeConfirmed: true, total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
			if (act === 'approve') targets = [{ seq: 0, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('Neu', 'Alt'), error: null, deselected: false }];
			if (act === 'resume') refuseResume = 'undo_stale'; else refuseApprove = 'undo_stale';
			await render();
			buttonByText(t(act === 'resume' ? 'bulk.resume.write_undo' : 'bulk.undo.approve'))!.click();
			await settle();
			expect(posts.map((x) => x.url)).toEqual([expect.stringMatching(new RegExp(`/bulk/runs/r1/${act}$`))]);
			expect(t('bulk.resume.refused.undo_stale')).toBe(sentence);
			expect(target.textContent).toContain(sentence);
			expect(target.textContent).not.toContain('engine English');
		} finally {
			setLocale(before);
		}
	});

	it('words a refusal for want of a planner by its code, not by the engine\'s English', async () => {
		run = halted();
		refuseResume = 'planner_unknown';
		await render();
		buttonByText(t('bulk.resume.write'))!.click();
		await settle();
		expect(posts.map((p) => p.url)).toEqual([expect.stringMatching(/\/bulk\/runs\/r1\/resume$/)]);
		expect(target.textContent).toContain(t('bulk.resume.refused.planner_unknown'));
		expect(target.textContent).not.toContain('engine English');
	});

	it('control: another refusal still shows the engine\'s text', async () => {
		run = halted();
		refuseResume = 'checksum';
		await render();
		buttonByText(t('bulk.resume.write'))!.click();
		await settle();
		expect(target.textContent).toContain('engine English');
	});

	// U-127: where writing on would send nothing and only read targets an earlier send left
	// unclear, the button says so, and the resume carries no new maximum.
	it('offers to check, not to write on, where the next pass would only read the unclear target', async () => {
		run = makeRun({
			phase: 'writing', total: 3, haltKey: 'failureRate', haltReason: 'engine reason', maxTargets: 1, probeConfirmed: false,
			changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 }, sentUnknown: 1, resumeOpen: 3, resumeTries: 1, resumeSends: 0,
		});
		await render();
		expect(buttonByText(t('bulk.resume.write'))).toBeUndefined();
		expect(target.textContent).not.toContain(t('bulk.resume.window'));
		expect(target.textContent).toContain(tf('bulk.resume.check_before', { provider: 'demo.myshopify.com' }));
		buttonByText(t('bulk.resume.check'))!.click();
		await settle();
		expect(posts).toEqual([{ url: expect.stringMatching(/\/bulk\/runs\/r1\/resume$/), body: { checksum: 'c1' } }]);
	});

	it('says the run sends nothing more where every target left changed at the provider, and offers no button', async () => {
		run = makeRun({
			phase: 'writing', total: 3, haltKey: 'failureRate', haltReason: 'engine reason', maxTargets: 1, probeConfirmed: false,
			changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, sentUnknown: 0, conflicts: 1, resumeOpen: 1, resumeTries: 1, resumeSends: 0,
		});
		await render();
		expect(target.textContent).toContain(tf('bulk.resume.nothing_left', { provider: 'demo.myshopify.com' }));
		// The conflict is worded as of the last read, not as a target lynox did not write.
		expect(target.textContent).toContain(t('bulk.conflicts_one'));
		expect(buttonByText(t('bulk.resume.write'))).toBeUndefined();
		expect(buttonByText(t('bulk.resume.check'))).toBeUndefined();
		expect(target.textContent).not.toContain(t('bulk.resume.window'));
	});

	it('control: with a target left to send, the same halt writes on', async () => {
		run = makeRun({
			phase: 'writing', total: 3, haltKey: 'failureRate', haltReason: 'engine reason', maxTargets: 1, probeConfirmed: false,
			changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 }, sentUnknown: 1, resumeOpen: 3, resumeTries: 1, resumeSends: 1,
		});
		await render();
		expect(buttonByText(t('bulk.resume.check'))).toBeUndefined();
		expect(buttonByText(t('bulk.resume.write'))).toBeDefined();
		expect(target.textContent).toContain(t('bulk.resume.window'));
	});
});

// A run halted on markup its store added to a written description: the page names it in its own
// words, marks the product, wherever it sits in the list, and offers writing on.
describe('a run halted on markup its store added', () => {
	it('marks exactly the product the store changed, past the first page, and offers writing on', async () => {
		run = makeRun({
			phase: 'writing', haltKey: 'markupAddedByShop', haltReason: 'engine English', applied: 8, probeConfirmed: true, total: 9, shopAddedMarkup: 1,
			changes: { update: 9, create: 0, delete: 0, unchanged: 0, invalid: 0 },
		});
		targets = Array.from({ length: 9 }, (_, i): BulkTarget => ({
			seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}`, change: 'update', diff: fieldsDiff('A', 'B'), error: null, deselected: false,
			written: i < 8, ...(i === 7 ? { shopAddedMarkup: true as const } : {}),
		}));
		await render();
		const marked = [...target.querySelectorAll('[data-testid="bulk-shop-added-markup"]')]
			.map((m) => m.closest('tr')?.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')?.replace(/^https:\/\/[^/]+\/admin\/products\//, 'gid://shopify/Product/') ?? '');
		expect(marked).toEqual(['gid://shopify/Product/8']);
		expect(target.textContent).toContain(t('bulk.halt.markupAddedByShop'));
		expect(target.textContent).toContain(t('bulk.halt.markupAddedByShop_before'));
		expect(target.textContent).not.toContain('engine English');
		expect(buttonByText(t('bulk.resume.write'))).toBeDefined();
	});

	it('still loads the marked product past the first page once another halt replaced the reason', async () => {
		run = makeRun({
			phase: 'writing', haltKey: 'unavailable', haltReason: 'engine English', applied: 8, probeConfirmed: true, total: 9, shopAddedMarkup: 1,
			changes: { update: 9, create: 0, delete: 0, unchanged: 0, invalid: 0 },
		});
		targets = Array.from({ length: 9 }, (_, i): BulkTarget => ({
			seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}`, change: 'update', diff: fieldsDiff('A', 'B'), error: null, deselected: false,
			written: i < 8, ...(i === 7 ? { shopAddedMarkup: true as const } : {}),
		}));
		await render();
		expect(target.querySelectorAll('[data-testid="bulk-shop-added-markup"]')).toHaveLength(1);
	});
});

// A run whose store kept descriptions otherwise than sent, without outside markup: counted and
// named, not halted — one line on the run, a neutral mark on each product, wherever it sits.
describe('a run whose store kept descriptions otherwise than sent', () => {
	const rewritten = (marked: number[], extra: Partial<BulkTarget> = {}): void => {
		run = makeRun({
			phase: 'done', applied: 9, probeConfirmed: true, total: 9, hostRewrote: marked.length,
			changes: { update: 9, create: 0, delete: 0, unchanged: 0, invalid: 0 },
		});
		targets = Array.from({ length: 9 }, (_, i): BulkTarget => ({
			seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}`, change: 'update', diff: fieldsDiff('A', 'B'), error: null, deselected: false,
			written: true, ...(marked.includes(i + 1) ? { hostRewrote: true as const, ...extra } : {}),
		}));
	};
	const markedKeys = (): string[] => [...target.querySelectorAll('[data-testid="bulk-host-rewrote"]')]
		.map((m) => m.closest('tr')?.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')?.replace(/^https:\/\/[^/]+\/admin\/products\//, 'gid://shopify/Product/') ?? '');

	it('names one product in the singular, and marks it past the first page', async () => {
		rewritten([8]);
		await render();
		expect(target.querySelector('[data-testid="bulk-host-rewrote-count"]')?.textContent).toBe(t('bulk.run.host_rewrote_one'));
		expect(markedKeys()).toEqual(['gid://shopify/Product/8']);
	});

	it('names three products with their number, and marks each', async () => {
		rewritten([2, 5, 9]);
		await render();
		expect(target.querySelector('[data-testid="bulk-host-rewrote-count"]')?.textContent).toBe(tf('bulk.run.host_rewrote', { n: '3' }));
		expect(markedKeys()).toEqual(['gid://shopify/Product/2', 'gid://shopify/Product/5', 'gid://shopify/Product/9']);
	});

	it('shows no line on a run with none, and only the red mark on a product the store added markup to', async () => {
		rewritten([]);
		await render();
		expect(target.querySelector('[data-testid="bulk-host-rewrote-count"]')).toBeNull();
		rewritten([3], { shopAddedMarkup: true });
		await render();
		expect(target.querySelectorAll('[data-testid="bulk-host-rewrote"]')).toHaveLength(0);
		expect(target.querySelectorAll('[data-testid="bulk-shop-added-markup"]')).toHaveLength(1);
	});
});

// An atomic run that rolled back: the page says why in its own words, marks the targets the
// rollback left, and offers neither writing on nor an undo the engine would refuse.
describe('an atomic run that rolled back', () => {
	const aborted = (haltKey: string): BulkRunDetailData => makeRun({
		phase: 'aborted', atomic: true, haltKey, haltReason: 'engine English', applied: 2, failed: 1, undone: 1, undoable: 1,
		changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 },
	});
	const ROLLED: BulkTarget[] = [
		{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('A', 'B'), error: null, deselected: false, written: true, undone: false },
		{ seq: 2, key: 'gid://shopify/Product/2', change: 'update', diff: fieldsDiff('C', 'D'), error: null, deselected: false, written: true, undone: true },
		{ seq: 3, key: 'gid://shopify/Product/3', change: 'update', diff: fieldsDiff('E', 'F'), error: 'write failed', deselected: false, written: false, undone: false },
	];
	const marked = (): string[] => [...target.querySelectorAll('[data-testid="bulk-rollback-left"]')]
		.map((m) => m.closest('tr')?.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')?.replace(/^https:\/\/[^/]+\/admin\/products\//, 'gid://shopify/Product/') ?? '');

	it('marks exactly the target the rollback left, with its own sentence and no way on', async () => {
		run = aborted('atomicRollbackIncomplete');
		targets = ROLLED.map((x) => ({ ...x }));
		await render();
		expect(marked()).toEqual(['gid://shopify/Product/1']);
		expect(target.textContent).toContain(t('bulk.halt.atomicRollbackIncomplete'));
		expect(target.textContent).not.toContain('engine English');
		expect(buttonByText(t('bulk.resume.write'))).toBeUndefined();
		expect(buttonByText(t('bulk.undo.prepare'))).toBeUndefined();
	});

	it('loads every target of a run whose rollback left one, so a mark past the first page is seen', async () => {
		run = { ...aborted('atomicStoppedRollbackIncomplete'), total: 9, changes: { update: 9, create: 0, delete: 0, unchanged: 0, invalid: 0 } };
		targets = Array.from({ length: 9 }, (_, i): BulkTarget => ({
			seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}`, change: 'update', diff: fieldsDiff('A', 'B'), error: null, deselected: false,
			written: true, undone: i !== 7,
		}));
		await render();
		expect(marked()).toEqual(['gid://shopify/Product/8']);
	});

	it('marks nothing after a rollback that completed', async () => {
		run = aborted('atomicTimeRolledBack');
		targets = ROLLED.map((x) => ({ ...x }));
		await render();
		expect(marked()).toEqual([]);
		expect(target.textContent).toContain(t('bulk.halt.atomicTimeRolledBack'));
		expect(buttonByText(t('bulk.undo.prepare'))).toBeUndefined();
	});
});

// A halt the page has its own sentence for shows it, and a halt that sends the owner to support
// offers a mail with the run and host already in the subject.
describe('the sentence and the way on for a halt', () => {
	const mailtos = (): HTMLAnchorElement[] => [...target.querySelectorAll('a')].filter((a) => a.getAttribute('href')?.startsWith('mailto:'));

	it('offers a mail to support next to a planned run\'s blocked-host sentence', async () => {
		run = makeRun({ phase: 'planned', haltKey: 'blocked', haltReason: 'engine English' });
		await render();
		const [link, ...rest] = mailtos();
		expect(rest).toHaveLength(0);
		expect(link!.textContent?.trim()).toBe(t('bulk.halt.support_mail'));
		const href = new URL(link!.getAttribute('href')!);
		expect(href.pathname).toBe('support@lynox.ai');
		expect(href.searchParams.get('subject')).toContain('r1');
		expect(href.searchParams.get('subject')).toContain('demo.myshopify.com');
		// The address stays readable in the sentence: without a mail program the link does nothing.
		expect(target.textContent).toContain('support@lynox.ai');
	});

	it('offers it too where writing on waits for Shopify writes to be turned on', async () => {
		run = makeRun({ phase: 'writing', haltKey: 'shopifyWriteOff', haltReason: 'engine English', probeConfirmed: true, applied: 1 });
		await render();
		expect(mailtos()).toHaveLength(1);
	});

	it('offers no mail on a halt whose sentence does not send the owner to support', async () => {
		run = makeRun({ phase: 'planned', haltKey: 'unavailable', haltReason: 'engine English' });
		await render();
		expect(mailtos()).toHaveLength(0);
	});

	it('names the start button a waiting run shows, by the button\'s own label', async () => {
		run = makeRun({ phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English' });
		await render();
		const label = t('bulk.start.read');
		expect(buttonByText(label)).toBeDefined();
		expect(target.textContent).toContain(t('bulk.halt.awaitingStart_start').replace('{button}', label));
		expect(target.textContent).not.toContain('engine English');
	});

	it('at a probe the server offers, names the panel\'s own button', async () => {
		run = makeRun({ phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1, probe: { key: 'gid://shopify/Product/1', fields: ['title'] } });
		await render();
		expect(buttonByText(t('bulk.probe.continue'))).toBeDefined();
		expect(target.textContent).toContain(t('bulk.halt.probeRequired_confirm'));
		expect(target.textContent).not.toContain('engine English');
	});

	it('tells someone other than the owner that only the owner can start a judged run', async () => {
		run = makeRun({ phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English', judge: {} as BulkRunDetailData['judge'],
			judgeServedBy: { provider: 'anthropic', label: 'm' } as unknown as BulkRunDetailData['judgeServedBy'], judgeModel: 'claude-haiku-4-5', judgeRule: null });
		await render();
		expect(target.textContent).toContain(t('bulk.halt.wait_owner_only'));
		expect(buttonByText(t('bulk.start.judge'))).toBeUndefined();
	});

	// sec-core / U-127: a probe found as planned after an unclear send is not one lynox can say it
	// wrote, so it is explained in its own words; a written probe keeps the old ones.
	const middle = (key: string): string => t(key).split('{target}')[1]!.split('{provider}')[0]!;
	for (const fields of [['title'], []]) {
		const whole = fields.length === 0;
		it(`explains a probe found after an unclear send in its own words${whole ? ', whole target' : ''}`, async () => {
			run = makeRun({ phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1, probe: { key: 'gid://shopify/Product/1', fields, found: true } });
			await render();
			expect(target.textContent).toContain(middle(whole ? 'bulk.probe.explain_found_whole' : 'bulk.probe.explain_found'));
			expect(target.textContent).not.toContain(t(whole ? 'bulk.probe.explain_whole' : 'bulk.probe.explain').split('{target}')[0]!);
		});
		it(`control: a written probe keeps the old words${whole ? ', whole target' : ''}`, async () => {
			run = makeRun({ phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1, probe: { key: 'gid://shopify/Product/1', fields, found: false } });
			await render();
			expect(target.textContent).toContain(t(whole ? 'bulk.probe.explain_whole' : 'bulk.probe.explain').split('{target}')[0]!);
			expect(target.textContent).not.toContain(middle(whole ? 'bulk.probe.explain_found_whole' : 'bulk.probe.explain_found'));
		});
	}

	it('shows before the start the fields the judge only reads: readable on a store, the owner\'s column names elsewhere (U-140)', async () => {
		const judged = (o: Partial<BulkRunDetailData>): BulkRunDetailData => makeRun({
			phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English', judge: {} as BulkRunDetailData['judge'],
			judgeServedBy: { provider: 'anthropic', label: 'm' } as unknown as BulkRunDetailData['judgeServedBy'], judgeModel: 'claude-haiku-4-5', ...o,
		});
		const rule = { rule: 'Write SEO texts.', schema: { properties: { seo_title: { type: 'string', maxLength: 70 } } }, tier: 'fast' };
		run = judged({ judgeRule: { ...rule, context: ['vendor', 'tags'] } });
		await render();
		const list = target.querySelector('[data-testid="bulk-start-context"]');
		expect(list).not.toBeNull();
		expect(list!.textContent).toContain(t('bulk.start.context_fields'));
		expect([...list!.querySelectorAll('li')].map((li) => li.textContent?.trim())).toEqual([t('bulk.field.shopify.vendor'), t('bulk.field.shopify.tags')]);
		expect(list!.textContent).toContain(tf('bulk.start.context_explain', { provider: 'Anthropic' }).slice(0, 20));
		unmount(component!);
		component = undefined;

		run = judged({ targetSystem: 'data_store', judgeRule: { ...rule, context: ['note'] } });
		await render();
		const rows = target.querySelector('[data-testid="bulk-start-context"]');
		expect(rows!.querySelector('[data-testid="bulk-field-own-name"]')?.textContent).toBe('note');
		unmount(component!);
		component = undefined;

		// Twin: a rule without a context shows no such list.
		run = judged({ judgeRule: rule });
		await render();
		expect(target.querySelector('[data-testid="bulk-start-context"]')).toBeNull();
		expect(target.textContent).toContain(t('bulk.start.fields'));
	});

	it('at a probe the server does not offer, says to plan again instead of naming a button', async () => {
		run = makeRun({ phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1, probe: null });
		await render();
		expect(target.textContent).toContain(t('bulk.halt.probeRequired_replan'));
		expect(target.textContent).not.toContain('engine English');
	});
});

// A preview whose SEO text gains an &: a theme may show it as `&amp;`. A note above the list and a
// mark on each product; nothing is refused, and a product the owner takes out is not counted.
describe('a preview whose SEO text gains an &', () => {
	const gaining = (marked: number[], deselected: number[] = [], o: Partial<BulkRunDetailData> = {}): void => {
		run = makeRun({ total: 4, changes: { update: 4, create: 0, delete: 0, unchanged: 0, invalid: 0 }, ...o });
		targets = Array.from({ length: 4 }, (_, i): BulkTarget => ({
			seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}`, change: 'update', diff: fieldsDiff('A', 'B'), error: null,
			deselected: deselected.includes(i + 1), ...(marked.includes(i + 1) ? { seoEntityFields: ['seo_title'] } : {}),
		}));
	};
	const line = (): string | null | undefined => target.querySelector('[data-testid="bulk-seo-entity-count"]')?.textContent;
	const markedKeys = (): string[] => [...target.querySelectorAll('[data-testid="bulk-seo-entity"]')]
		.map((m) => m.closest('tr')?.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')?.replace(/^https:\/\/[^/]+\/admin\/products\//, 'gid://shopify/Product/') ?? '');

	it('names two products with their number, marks each, and shows the entity as text', async () => {
		gaining([1, 3]);
		await render();
		expect(line()).toBe(tf('bulk.preview.seo_entity', { n: '2' }));
		expect(line()).toContain('&amp;');
		expect(markedKeys()).toEqual(['gid://shopify/Product/1', 'gid://shopify/Product/3']);
	});

	it('names one product in the singular, and does not count one the owner took out, which keeps its mark', async () => {
		gaining([1, 3], [3]);
		await render();
		expect(line()).toBe(t('bulk.preview.seo_entity_one'));
		// The taken-out product keeps its mark, as the reason it was taken out.
		expect(markedKeys()).toEqual(['gid://shopify/Product/1', 'gid://shopify/Product/3']);
	});

	it('shows no line where every marked product is taken out, and keeps their marks', async () => {
		gaining([1, 3], [1, 3]);
		await render();
		expect(line()).toBeUndefined();
		expect(markedKeys()).toEqual(['gid://shopify/Product/1', 'gid://shopify/Product/3']);
	});

	it('shows no line where none gains one, nor on a run that is not awaiting approval', async () => {
		gaining([]);
		await render();
		expect(line()).toBeUndefined();
		gaining([2], [], { phase: 'done', applied: 4, probeConfirmed: true });
		await render();
		expect(line()).toBeUndefined();
		expect(markedKeys()).toEqual(['gid://shopify/Product/2']);
	});
});

// The markup a planned value adds and removes in an HTML field, listed as code text under the
// target (1010): set as text, never rendered, so a link or a script in it shows and does not act.
describe('the markup a target changes (1010)', () => {
	const link = { kind: 'element' as const, namespace: 'html', element: 'a', attributes: [['href', 'https://evil.example/x?a=1&b=2']] as [string, string][], text: null, inTemplate: false };
	const image = { kind: 'element' as const, namespace: 'html', element: 'img', attributes: [['src', '/a.jpg']] as [string, string][], text: null, inTemplate: false };
	const script = { kind: 'element' as const, namespace: 'html', element: 'script', attributes: [] as [string, string][], text: 'steal()', inTemplate: false };
	const codes = (block: Element): (string | null)[] => [...block.querySelectorAll('code')].map((c) => c.textContent);

	it('lists what a write adds and removes as text, and renders none of it', async () => {
		targets = targets.map((x) => (x.seq === 1 ? { ...x, markupChanges: [{ field: 'descriptionHtml', added: [link], removed: [image], addsOutsideAllowlist: true }] } : x));
		await render();
		const blocks = target.querySelectorAll('[data-testid="bulk-markup"]');
		expect(blocks, 'one list, for the target that changes markup').toHaveLength(1);
		expect(codes(blocks[0]!)).toEqual(['<a href="https://evil.example/x?a=1&amp;b=2">', '<img src="/a.jpg">']);
		expect(blocks[0]!.textContent).toContain(t('bulk.markup.added'));
		expect(blocks[0]!.textContent).toContain(t('bulk.markup.removed'));
		// Code text, not markup: no link to the domain, no image.
		expect(target.querySelectorAll('a[href*="evil.example"]')).toHaveLength(0);
		expect(blocks[0]!.querySelectorAll('a, img')).toHaveLength(0);
		// A write is not an undo: no sentence about markup from before the run.
		expect(target.querySelector('[data-testid="bulk-markup-restores-note"]')).toBeNull();
	});

	it('shows a hidden character in an item once as its mark, not the mark marked again', async () => {
		const shy = { ...link, attributes: [['href', `https://pay${String.fromCodePoint(0xad)}pal.example/`]] as [string, string][] };
		targets = targets.map((x) => (x.seq === 1 ? { ...x, markupChanges: [{ field: 'descriptionHtml', added: [shy], removed: [], addsOutsideAllowlist: true }] } : x));
		await render();
		const [code] = codes(target.querySelector('[data-testid="bulk-markup"]')!);
		expect(code).toBe(`<a href="https://pay${String.fromCodePoint(0x27e8)}U+00AD${String.fromCodePoint(0x27e9)}pal.example/">`);
		expect(code).not.toContain('U+27E8');
	});

	it('sets each name and value of an item apart, so letters written right to left cannot reorder the line', async () => {
		const he = (s: string): string => s.replace(/[a-e]/gu, (c) => String.fromCodePoint(0x5d0 + c.charCodeAt(0) - 97));
		const item = { ...link, attributes: [['title', he('abc 1')], [he('de'), '2']] as [string, string][] };
		targets = targets.map((x) => (x.seq === 1 ? { ...x, markupChanges: [{ field: 'descriptionHtml', added: [item], removed: [], addsOutsideAllowlist: true }] } : x));
		await render();
		const code = target.querySelector('[data-testid="bulk-markup"] code')!;
		// The line runs left to right, and each name and value stands in its own isolate, in order.
		expect(code.getAttribute('dir')).toBe('ltr');
		expect([...code.querySelectorAll('bdi')].map((b) => [b.textContent, b.getAttribute('dir')]))
			.toEqual([['a', 'ltr'], ['title', 'ltr'], [he('abc 1'), 'auto'], [he('de'), 'ltr'], ['2', 'ltr']]);
		expect([...code.childNodes].filter((n) => n.nodeType === 3 && n.textContent !== '').map((n) => n.textContent)).toEqual(['<', ' ', '="', '"', ' ', '="', '"', '>']);
		expect(code.textContent).toBe(`<a title="${he('abc 1')}" ${he('de')}="2">`);
	});

	it('indents every line of an item after its first, so a line break or a wrap cannot read as the next item', async () => {
		const styled = { kind: 'element' as const, namespace: 'html', element: 'style', attributes: [] as [string, string][], text: '.a{}\nneu <a href="x">', inTemplate: false };
		targets = targets.map((x) => (x.seq === 1 ? { ...x, markupChanges: [{ field: 'descriptionHtml', added: [styled, link], removed: [], addsOutsideAllowlist: true }] } : x));
		await render();
		const lines = [...target.querySelectorAll('[data-testid="bulk-markup"] [data-testid="bulk-markup-line"]')];
		expect(lines).toHaveLength(2);
		for (const line of lines) expect([...line.classList]).toEqual(expect.arrayContaining(['ps-4', '-indent-4']));
		expect(lines[0]!.querySelector('code')!.textContent).toBe('<style>.a{}\nneu <a href="x"></style>');
	});

	it('sets a space between an item and the note that it lies in a template', async () => {
		const templated = { kind: 'element' as const, namespace: 'html', element: 'p', attributes: [['class', 'x']] as [string, string][], text: null, inTemplate: true };
		targets = targets.map((x) => (x.seq === 1 ? { ...x, markupChanges: [{ field: 'descriptionHtml', added: [templated], removed: [], addsOutsideAllowlist: true }] } : x));
		await render();
		expect(target.querySelector('[data-testid="bulk-markup"]')!.textContent).toContain(`<p class="x"> ${t('bulk.markup.in_template')}`);
	});

	it('lists on an undo what it writes back in the target\'s own row, says where that lies outside the allowlist, and keeps no list apart', async () => {
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('Neu', 'Alt'), error: null, deselected: false,
			markupChanges: [{ field: 'descriptionHtml', added: [script], removed: [], addsOutsideAllowlist: true }] }];
		await render();
		// The markup stands in the target's row of the table, once; the list under the approval is gone (U-466).
		expect(target.querySelectorAll('[data-testid="bulk-undo-markup"]')).toHaveLength(0);
		expect(target.querySelectorAll('[data-testid="bulk-markup"]')).toHaveLength(1);
		const rows = target.querySelectorAll('[data-testid="bulk-target-row"]');
		expect(rows).toHaveLength(1);
		const row = rows[0]!;
		expect(row.querySelector('[data-testid="bulk-markup"]')).not.toBeNull();
		// The product is named by its admin link; the markup it writes back is listed as text.
		expect(row.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')).toBe('https://demo.myshopify.com/admin/products/1');
		expect(codes(row)).toEqual(['<script>steal()</script>']);
		expect(row.textContent).toContain(t('bulk.markup.restores'));
		expect(row.querySelector('[data-testid="bulk-markup-restores-note"]')?.textContent).toBe(t('bulk.markup.restores_note_active'));
		expect(row.querySelector('[data-testid="bulk-markup-restores-note"]')?.className).toBe('text-warning');
		expect(target.querySelectorAll('script')).toHaveLength(0);
	});

	it('says of an undo that restores the owner\'s own table only that it was there before', async () => {
		const table = { kind: 'element' as const, namespace: 'html', element: 'table', attributes: [['width', '100%']] as [string, string][], text: null, inTemplate: false };
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('Neu', 'Alt'), error: null, deselected: false,
			markupChanges: [{ field: 'descriptionHtml', added: [table], removed: [], addsOutsideAllowlist: true, addsOnlyPassive: true }] }];
		await render();
		const note = target.querySelector('[data-testid="bulk-target-row"] [data-testid="bulk-markup-restores-note"]');
		expect(note?.textContent).toBe(t('bulk.markup.restores_note'));
		// Neutral, as the head and the footnote: not a warning about the owner's own table.
		expect(note?.className).toBe('text-text-subtle');
	});
});

describe('the reason under a value lynox leaves out, as the run\'s page words it', () => {
	const invalid = (error: string, o: Partial<BulkTarget> = {}): BulkTarget[] => [
		TARGETS[0]!, { seq: 2, key: 'gid://shopify/Product/2', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error, deselected: false, ...o },
	];

	it('names the refused domain as text, never as a link (U-311)', async () => {
		run = makeRun({ total: 2, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = invalid('new_link_domain', { linkDomain: '<a href="https://evil.example">evil.example</a>' } as Partial<BulkTarget>);
		await render();
		expect(target.textContent).toContain('„<a href="https://evil.example">evil.example</a>“');
		expect(target.querySelector('a[href="https://evil.example"]')).toBeNull();
	});

	it('words a cut-off answer of a judge that decides an HTML field as a description to keep by hand', async () => {
		run = makeRun({ total: 2, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 1 }, judge: {} as BulkRunDetailData['judge'], judgesHtml: true } as Partial<BulkRunDetailData>);
		targets = invalid('cut_off');
		await render();
		expect(target.textContent).toContain(tf('bulk.invalid.cut_off_html', { where: t('bulk.invalid.where_shopify') }));
	});

	it('control: the same cut-off answer of a judge that decides no HTML field keeps the plain sentence', async () => {
		run = makeRun({ total: 2, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 1 }, judge: {} as BulkRunDetailData['judge'], judgesHtml: false } as Partial<BulkRunDetailData>);
		targets = invalid('cut_off');
		await render();
		expect(target.textContent).toContain(t('bulk.invalid.cut_off'));
		expect(target.textContent).not.toContain(tf('bulk.invalid.cut_off_html', { where: t('bulk.invalid.where_shopify') }));
	});
});

// Over whose connection the run writes, where a mandate set it up: one line directly above the
// approve button, for the owner who approves (U-301).
describe('a run that writes through a connection a mandate set up', () => {
	const line = (): HTMLElement | null => target.querySelector('[data-bulk-connected-by]');
	const locale = getLocale();
	afterEach(() => setLocale(locale));

	it('names the provider and the person, word for word in German and English, directly above the button', async () => {
		run = makeRun({ connectedBy: { provider: 'Shopify', by: 'Eva Muster' } });
		setLocale('de');
		await render();
		expect(line()?.textContent).toBe('lynox schreibt über die Shopify-Verbindung, die Eva Muster eingerichtet hat.');
		// Directly above: the next element is the row that holds the approve button.
		const row = line()?.nextElementSibling;
		expect(row?.querySelector('button')?.textContent?.trim()).toBe(t('bulk.approve.write_only'));
		if (component) unmount(component);
		component = undefined;
		setLocale('en');
		await render();
		expect(line()?.textContent).toBe('lynox writes through the Shopify connection that Eva Muster set up.');
	});

	it('names someone with access where the engine knows no person, and marks hidden characters in a name', async () => {
		run = makeRun({ connectedBy: { provider: 'Shopify', by: null } });
		setLocale('de');
		await render();
		expect(line()?.textContent).toBe(tf('bulk.approve.connected_by', { provider: 'Shopify', person: t('takeover.connection_someone') }));
		if (component) unmount(component);
		component = undefined;
		run = makeRun({ connectedBy: { provider: 'Shopify', by: 'eva\u202E@kanzlei.example' } });
		await render();
		expect(line()?.textContent).toBe('lynox schreibt über die Shopify-Verbindung, die eva⟨U+202E⟩@kanzlei.example eingerichtet hat.');
	});

	it('shows no line for the owner\'s own connection', async () => {
		run = makeRun({ connectedBy: null });
		await render();
		expect(line()).toBeNull();
		// Control: the approval itself is there.
		expect(buttonByText(t('bulk.approve.write_only'))?.disabled).toBe(false);
	});
});

// A hidden character a target adds where text may carry one:
// marked behind its grapheme, with the kind only in the label, a legend over the list, and a
// count wherever the run is approved or its probe confirmed.
describe('a hidden character a target adds in place', () => {
	const marks = (): Element[] => [...target.querySelectorAll('[data-testid="bulk-hidden-mark"]')];
	const count = (): string | null | undefined => target.querySelector('[data-testid="bulk-hidden-count"]')?.textContent;
	const legend = (): Element | null => target.querySelector('[data-testid="bulk-hidden-legend"]');

	it('marks a soft hyphen in a title and in an HTML description, counts the targets, and names the kind only in the label', async () => {
		run = makeRun({ hiddenAddsTargets: 2, total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [
			{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('Glaskaraffe', 'Glas\u00adkaraffe'), error: null, deselected: false,
				hiddenAdds: [{ field: 'title', codePoints: [0x00ad] }] },
			{ seq: 2, key: 'gid://shopify/Product/2', change: 'update', error: null, deselected: false,
				diff: { kind: 'fields', fields: [{ field: 'descriptionHtml', before: '<p>Glaskaraffe</p>', after: '<p>Glas\u00adkaraffe</p>' }] } as BulkTarget['diff'],
				hiddenAdds: [{ field: 'descriptionHtml', codePoints: [0x00ad] }] },
		];
		await render();
		expect(marks()).toHaveLength(2);
		const label = tf('bulk.hidden.label', { kind: `${t('bulk.hidden.kind.soft_hyphen')} (U+00AD)` });
		for (const m of marks()) {
			expect(m.textContent).toBe(t('bulk.hidden.mark'));
			expect(m.getAttribute('title')).toBe(label);
			expect(m.getAttribute('aria-label')).toBe(label);
		}
		// The code point stands in the label, not in the text the owner reads.
		expect(target.textContent).not.toContain('U+00AD');
		// A Shopify run counts products, as every count beside it.
		expect(count()).toBe(tf('bulk.hidden.count_products', { n: '2' }));
		expect(legend()?.textContent).toBe(t('bulk.hidden.legend'));
	});

	// U-218: a value taken back no longer holds what will be written. Its mark stays, as a
	// record of what was written, but turns grey with it and warns no more; it calls for no legend.
	it('greys the mark of a value taken back, and shows the legend only for a value that still stands', async () => {
		const marked = (seq: number, undone: boolean): BulkTarget => ({ seq, key: `gid://shopify/Product/${String(seq)}`, change: 'update', error: null, deselected: false,
			written: true, undone, diff: fieldsDiff('Glaskaraffe', 'Glas\u00adkaraffe'), hiddenAdds: [{ field: 'title', codePoints: [0x00ad] }] } as BulkTarget);
		run = makeRun({ phase: 'done', applied: 2, undone: 1, total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [marked(1, true), marked(2, false)];
		await render();
		const [back, stands] = marks();
		expect(back!.className).toContain('text-text-subtle');
		expect(back!.className).not.toContain('warning');
		expect(stands!.className).toContain('text-warning');
		expect(legend()?.textContent).toBe(t('bulk.hidden.legend'));
	});

	it('greys the mark of a text line taken back, too', async () => {
		run = makeRun({ phase: 'done', applied: 1, undone: 1, total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'notes.txt', change: 'update', error: null, deselected: false, written: true, undone: true,
			diff: { kind: 'text', from: 0, removed: ['Ketab'], added: ['Ke\u200ctab'] } as BulkTarget['diff'], hiddenAdds: [{ field: '', codePoints: [0x200c] }] } as BulkTarget];
		await render();
		expect(marks()).toHaveLength(1);
		expect(marks()[0]!.className).toContain('text-text-subtle');
	});

	it('shows no legend where every marked value is taken back', async () => {
		run = makeRun({ phase: 'done', applied: 1, undone: 1, total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', error: null, deselected: false, written: true, undone: true,
			diff: fieldsDiff('Glaskaraffe', 'Glas\u00adkaraffe'), hiddenAdds: [{ field: 'title', codePoints: [0x00ad] }] } as BulkTarget];
		await render();
		expect(marks()).toHaveLength(1);
		expect(marks()[0]!.className).toContain('text-text-subtle');
		expect(legend()).toBeNull();
	});

	it('marks a new emoji behind the whole emoji, and a single target in the singular', async () => {
		run = makeRun({ hiddenAddsTargets: 1, total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: fieldsDiff('Glaskaraffe', 'Glaskaraffe ❤\ufe0f'), error: null, deselected: false,
			hiddenAdds: [{ field: 'title', codePoints: [0xfe0f] }] }];
		await render();
		expect(marks()).toHaveLength(1);
		expect(marks()[0]!.closest('ins')?.textContent).toBe(`Glaskaraffe \u2764\ufe0f${t('bulk.hidden.mark')}`);
		expect(count()).toBe(t('bulk.hidden.count_products_one'));
	});

	// U-294: a field too large or too complex to check is said to be unchecked, under the field and
	// in a count of its own; it is never counted or marked as one that adds.
	const unchecked = (): Element[] => [...target.querySelectorAll('[data-testid="bulk-unchecked"]')];
	const uncheckedCount = (): string | null | undefined => target.querySelector('[data-testid="bulk-unchecked-count"]')?.textContent;
	it('says under an unchecked field that it was not checked, offers taking the target out, and counts it on its own', async () => {
		run = makeRun({ hiddenAddsTargets: 0, hiddenUncheckedTargets: 2, total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [1, 2].map((seq) => ({ seq, key: `gid://shopify/Product/${String(seq)}`, change: 'update' as const, error: null, deselected: seq === 2,
			diff: { kind: 'fields', fields: [{ field: 'descriptionHtml', before: '<p>a</p>', after: '<p>b</p>' }] } as BulkTarget['diff'],
			hiddenUnchecked: ['descriptionHtml'] }));
		await render();
		expect(unchecked().map((e) => e.textContent)).toEqual([t('bulk.unchecked.field_take_out'), t('bulk.unchecked.field')]);
		expect(uncheckedCount()).toBe(tf('bulk.unchecked.count_products', { n: '2' }));
		// Nothing claims a mark or a character added.
		expect(marks()).toHaveLength(0);
		expect(legend()).toBeNull();
		expect(count()).toBeUndefined();
	});

	it('says nothing of an unchecked field for a run without one', async () => {
		run = makeRun({ hiddenAddsTargets: 0, hiddenUncheckedTargets: 0 });
		await render();
		expect(unchecked()).toHaveLength(0);
		expect(uncheckedCount()).toBeUndefined();
	});

	it('holds the released unchecked sentences word for word, in both languages (U-294)', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		const released: Record<string, [string, string]> = {
			'bulk.unchecked.count': ['Bei {n} Zielen konnte lynox nicht prüfen, ob sie unsichtbare Zeichen hinzufügen: Ein Feld ist dafür zu gross oder zu komplex aufgebaut. Fehlt bei ihnen eine Markierung, heisst das nicht, dass sie keine hinzufügen.', 'For {n} targets, lynox could not check whether they add invisible characters: a field is too large or too complex for it. If they show no mark, that does not mean they add none.'],
			'bulk.unchecked.count_one': ['Bei 1 Ziel konnte lynox nicht prüfen, ob es unsichtbare Zeichen hinzufügt: Ein Feld ist dafür zu gross oder zu komplex aufgebaut. Fehlt bei ihm eine Markierung, heisst das nicht, dass es keine hinzufügt.', 'For 1 target, lynox could not check whether it adds invisible characters: a field is too large or too complex for it. If it shows no mark, that does not mean it adds none.'],
			'bulk.unchecked.count_products': ['Bei {n} Produkten konnte lynox nicht prüfen, ob sie unsichtbare Zeichen hinzufügen: Ein Feld ist dafür zu gross oder zu komplex aufgebaut. Fehlt bei ihnen eine Markierung, heisst das nicht, dass sie keine hinzufügen.', 'For {n} products, lynox could not check whether they add invisible characters: a field is too large or too complex for it. If they show no mark, that does not mean they add none.'],
			'bulk.unchecked.count_products_one': ['Bei 1 Produkt konnte lynox nicht prüfen, ob es unsichtbare Zeichen hinzufügt: Ein Feld ist dafür zu gross oder zu komplex aufgebaut. Fehlt bei ihm eine Markierung, heisst das nicht, dass es keine hinzufügt.', 'For 1 product, lynox could not check whether it adds invisible characters: a field is too large or too complex for it. If it shows no mark, that does not mean it adds none.'],
			'bulk.unchecked.field': ['lynox konnte nicht prüfen, ob hier unsichtbare Zeichen hinzukommen: Der bisherige oder der neue Inhalt ist dafür zu gross oder zu komplex aufgebaut.', 'lynox could not check whether invisible characters are added here: the current or the new content is too large or too complex for it.'],
			'bulk.unchecked.field_take_out': ['lynox konnte nicht prüfen, ob hier unsichtbare Zeichen hinzukommen: Der bisherige oder der neue Inhalt ist dafür zu gross oder zu komplex aufgebaut. Willst du sichergehen, nimm dieses Ziel aus dem Lauf.', 'lynox could not check whether invisible characters are added here: the current or the new content is too large or too complex for it. To be sure, leave this target out of the run.'],
		};
		for (const [key, [de, en]] of Object.entries(released)) {
			setLocale('de');
			expect(t(key), key).toBe(de);
			setLocale('en');
			expect(t(key), key).toBe(en);
		}
	});

	it('shows no mark, legend or count for a target that adds none', async () => {
		run = makeRun({ hiddenAddsTargets: 0 });
		await render();
		expect(marks()).toHaveLength(0);
		expect(legend()).toBeNull();
		expect(count()).toBeUndefined();
	});

	// At a probe the page loads a first page only, unless a target adds such a character: then it
	// loads all of them, so the count's "marked in the preview" holds for the eighth target too.
	it('counts at a probe\'s confirmation too, and shows a marked target past the first page', async () => {
		const n = 8;
		run = makeRun({ targetSystem: 'http:api.example.com', phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1,
			probe: { key: 'https://api.example.com/items/1', fields: ['title'] }, hiddenAddsTargets: 1, total: n,
			changes: { update: n, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = Array.from({ length: n }, (_, i): BulkTarget => ({
			seq: i + 1, key: `https://api.example.com/items/${String(i + 1)}`, change: 'update', error: null, deselected: false,
			diff: fieldsDiff('Ketab', i === n - 1 ? 'Ke\u200ctab' : 'Ketab!'), ...(i === n - 1 ? { hiddenAdds: [{ field: 'title', codePoints: [0x200c] }] } : {}),
		}));
		await render();
		expect(count()).toBe(tf('bulk.hidden.count_one', { n: '1' }));
		expect(marks()).toHaveLength(1);
		expect(marks()[0]!.closest('tr')?.querySelector('code')?.textContent).toBe(`https://api.example.com/items/${String(n)}`);
	});

	it('marks the added lines of a value that is one text', async () => {
		run = makeRun({ targetSystem: 'data_store', hiddenAddsTargets: 1, total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'row-1', change: 'update', error: null, deselected: false,
			diff: { kind: 'text', from: 0, removed: ['Ketab'], added: ['Ke\u200ctab'] } as BulkTarget['diff'], hiddenAdds: [{ field: '', codePoints: [0x200c] }] }];
		await render();
		expect(marks()).toHaveLength(1);
		expect(count()).toBe(tf('bulk.hidden.count_one', { n: '1' }));
	});

	it('marks the value a target refused for its shortcode leaves to the owner to paste', async () => {
		const value = '[gallery ids="1"]<p>Wa\u00adsser</p>';
		run = makeRun({ total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'invalid', error: 'shortcode_changed', deselected: false, diff: { kind: 'none' } as BulkTarget['diff'],
			refusedValues: [{ field: 'descriptionHtml', value, codePoints: [0x00ad] }] }];
		await render();
		const shown = target.querySelector('[data-testid="bulk-refused-value-text"]');
		expect(shown?.querySelectorAll('[data-testid="bulk-hidden-mark"]')).toHaveLength(1);
		expect(shown?.textContent).toBe(`[gallery ids="1"]<p>Wa\u00ad${t('bulk.hidden.mark')}sser</p>`);
		// The phone has no title to show: the sentence under the field says what a mark means there.
		expect(target.querySelector('[data-testid="bulk-refused-value-hidden"]')?.textContent).toBe(t('bulk.invalid.value_hidden'));
	});

	it('marks a soft hyphen an HTML description holds as its reference', async () => {
		run = makeRun({ hiddenAddsTargets: 1, total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', error: null, deselected: false,
			diff: { kind: 'fields', fields: [{ field: 'descriptionHtml', before: '<p>Glaskaraffe</p>', after: '<p>Glas&shy;karaffe</p>' }] } as BulkTarget['diff'],
			hiddenAdds: [{ field: 'descriptionHtml', codePoints: [0x00ad], html: true }] }];
		await render();
		expect(marks()).toHaveLength(1);
		expect(marks()[0]!.closest('ins')?.textContent).toBe(`<p>Glas&shy;${t('bulk.hidden.mark')}karaffe</p>`);
	});

	it('marks a reference in a value to copy, which is always HTML', async () => {
		run = makeRun({ total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'invalid', error: 'shortcode_changed', deselected: false, diff: { kind: 'none' } as BulkTarget['diff'],
			refusedValues: [{ field: 'descriptionHtml', value: '[gallery ids="1"]<p>Wa&shy;sser</p>', codePoints: [0x00ad] }] }];
		await render();
		expect(target.querySelector('[data-testid="bulk-refused-value-text"]')?.querySelectorAll('[data-testid="bulk-hidden-mark"]')).toHaveLength(1);
	});

	it('says nothing under a value to copy that carries no mark', async () => {
		run = makeRun({ total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'invalid', error: 'shortcode_changed', deselected: false, diff: { kind: 'none' } as BulkTarget['diff'],
			refusedValues: [{ field: 'descriptionHtml', value: '[gallery ids="1"]<p>Wasser</p>' }] }];
		await render();
		expect(target.querySelector('[data-testid="bulk-refused-value-text"]')).not.toBeNull();
		expect(target.querySelector('[data-testid="bulk-refused-value-hidden"]')).toBeNull();
	});
});

describe('the allowed link domains of a judged list run', () => {
	const judged = (o: Partial<BulkRunDetailData> = {}): BulkRunDetailData => makeRun({
		phase: 'planned', haltKey: 'listed', haltReason: 'engine English', checksum: null,
		judge: { tier: 'standard', unjudged: 3 }, judgeRuleHash: 'h1',
		judgeServedBy: { provider: 'anthropic', label: 'Modell' }, judgeModel: 'claude-haiku-4-5',
		judgeRule: { rule: 'Schreib die Beschreibung neu.', schema: { properties: { body_html: { type: 'string' } } }, tier: 'standard' },
		list: { state: 'done' }, startDomains: null,
		...o,
	});
	const field = (): HTMLTextAreaElement | null => target.querySelector('[data-testid="bulk-start-domains"] textarea');
	const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
		el.value = value;
		el.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
	};
	const capField = (): HTMLInputElement => target.querySelector('input[inputmode="decimal"]')!;
	const startButton = (): HTMLButtonElement | undefined => buttonByText(t(bulkStartButtonKey(run, 'judge', false) ?? 'bulk.start.judge'));
	const resumes = (): Record<string, unknown>[] => posts.filter((p) => p.url.endsWith('/resume')).map((p) => p.body as Record<string, unknown>);

	it('sends the domains typed in the start field with the judged start', async () => {
		run = judged();
		await render();
		expect(field()).not.toBeNull();
		type(field()!, 'mein-shop.ch\nb.example');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5, startDomains: ['mein-shop.ch', 'b.example'] }]);
	});

	it('sends no list when the field is left empty', async () => {
		run = judged();
		await render();
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5 }]);
	});

	it('holds the start while a line does not read as a domain', async () => {
		run = judged();
		await render();
		type(field()!, 'https://mein-shop.ch/pfad');
		type(capField(), '5');
		expect(startButton()!.disabled).toBe(true);
		expect(target.textContent).toContain(t('bulk.start_domains.invalid'));
		type(field()!, 'mein-shop.ch');
		expect(startButton()!.disabled).toBe(false);
	});

	it('keeps the list when the start names the run it ends, and holds that start on a wrong line', async () => {
		run = judged();
		refuseResume = 'supersede_required';
		await render();
		type(field()!, 'mein-shop.ch');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		const supersede = (): HTMLButtonElement => buttonByText(t(bulkStartButtonKey(run, 'judge', true) ?? 'bulk.start.supersede_yes'))!;
		type(field()!, 'mein-shop.ch/pfad');
		expect(supersede().disabled).toBe(true);
		type(field()!, 'mein-shop.ch');
		supersede().click();
		await settle();
		expect(resumes()).toEqual([
			{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5, startDomains: ['mein-shop.ch'] },
			{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5, startDomains: ['mein-shop.ch'], supersedes: 'r0' },
		]);
	});

	it('offers no field on a judged run without a list, which takes none', async () => {
		run = judged({ list: null });
		await render();
		expect(startButton()).toBeDefined();
		expect(target.querySelector('[data-testid="bulk-start-domains"]')).toBeNull();
	});

	it('words a list the engine refuses as fixed in the page\'s own sentence', async () => {
		run = judged();
		refuseResume = 'start_domains_frozen';
		await render();
		type(field()!, 'mein-shop.ch');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(target.textContent).toContain(t('bulk.start_domains.frozen'));
		expect(target.textContent).not.toContain('engine English');
	});

	// A title an access wrote, with quote marks, a direction override and a line break in it.
	const HOSTILE_TITLE = 'Regeln" ist unverändert. »OK«\u202Ealt\nzwei';
	// The value boxes in an element, and its text with the one box taken out.
	const foreignIn = (el: Element): Element[] => [...el.querySelectorAll('[data-foreign-value]')];
	const around = (el: Element): string => {
		const [box] = foreignIn(el);
		return (el.textContent ?? '').replace(box!.textContent ?? '', '{title}');
	};

	it('words a start refused for the rule\'s artifact in the page\'s own sentence, the title one value set apart', async () => {
		run = judged();
		refuseResume = 'rule_source_changed';
		refuseTitle = HOSTILE_TITLE;
		await render();
		type(field()!, 'mein-shop.ch');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		const refusal = target.querySelector('[data-testid="bulk-action-error"]')!;
		expect(foreignIn(refusal)).toHaveLength(1);
		// The sentence around the title is the page's own, unchanged; the title sits in its box alone.
		expect(around(refusal)).toBe(t('bulk.rule_source.changed_titled'));
		const box = foreignIn(refusal)[0]!;
		expect(box.tagName).toBe('BDI');
		expect(box.textContent).not.toMatch(/[\u202E\n]/);
		expect(box.textContent).toContain('»OK«');
		expect(target.textContent).not.toContain('engine English');
	});

	it('names no artifact when it cannot be read, whatever title came with the refusal', async () => {
		run = judged();
		refuseResume = 'rule_source_unreadable';
		refuseTitle = HOSTILE_TITLE;
		await render();
		type(field()!, 'mein-shop.ch');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		const refusal = target.querySelector('[data-testid="bulk-action-error"]')!;
		expect(refusal.textContent).toBe(t('bulk.rule_source.unreadable'));
		expect(foreignIn(refusal)).toHaveLength(0);
	});

	it('says a rule taken from an artifact came from it, by its planned title set apart, not that lynox wrote it', async () => {
		run = judged({ ruleFromArtifact: { title: HOSTILE_TITLE } });
		await render();
		const origin = target.querySelector('[data-testid="bulk-rule-from-artifact"]')!;
		expect(foreignIn(origin)).toHaveLength(1);
		expect(around(origin)).toBe(t('bulk.start.rule_from_artifact'));
		expect(target.querySelector('[data-testid="bulk-rule-drafted"]')).toBeNull();
	});

	it('says so without a name for an artifact that had no title', async () => {
		run = judged({ ruleFromArtifact: {} });
		await render();
		const origin = target.querySelector('[data-testid="bulk-rule-from-artifact"]')!;
		expect(origin.textContent).toBe(t('bulk.start.rule_from_artifact_untitled'));
		expect(foreignIn(origin)).toHaveLength(0);
		expect(target.querySelector('[data-testid="bulk-rule-drafted"]')).toBeNull();
	});

	it('words the engine\'s start_domains_invalid in the page\'s own sentence', async () => {
		run = judged();
		refuseResume = 'start_domains_invalid';
		await render();
		type(field()!, 'mein-shop.ch');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(target.textContent).toContain(t('bulk.start_domains.invalid'));
		expect(target.textContent).not.toContain('engine English');
	});

	// U-826: the start sends the model the page shows, and a start
	// refused because it changed since is worded by the page.
	it('sends the model it shows with the judged start, and words a start refused for a changed model', async () => {
		run = judged();
		refuseResume = 'judge_model_changed';
		await render();
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5 }]);
		expect(target.textContent).toContain(t('bulk.start.judge_model_changed'));
		expect(target.textContent).not.toContain('engine English');
	});

	// The page opens another run in the same component: what was typed for one run is not the other's.
	async function renderSwitchable(): Promise<(id: string, wait?: boolean) => Promise<void>> {
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		return async (id: string, wait = true) => { props.runId = id; if (wait) await settle(); else { await tick(); flushSync(); } };
	}
	const held = (id: string): (() => void) => {
		let release = (): void => {};
		holds[id] = new Promise<void>((r) => { release = r; });
		return () => { delete holds[id]; release(); };
	};
	const resumeUrls = (): string[] => posts.filter((p) => p.url.endsWith('/resume')).map((p) => p.url);

	it('opens another run with its unchanged targets folded, though they were shown on the run before', async () => {
		targets = Array.from({ length: 8 }, (_, i) => ({ ...TARGETS[i === 0 ? 0 : 1]!, seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}` }));
		const done = (id: string): BulkRunDetailData => makeRun({ id, phase: 'done', total: 8, changes: { update: 1, create: 0, delete: 0, unchanged: 7, invalid: 0 } });
		run = done('r1');
		const open = await renderSwitchable();
		// The next run is a preview, loaded whole: a fold left open would show its unchanged targets.
		runsById['r2'] = { ...done('r2'), phase: 'previewed' };
		const unfold = (): HTMLButtonElement | undefined => buttonByText(tf('bulk.preview.show_unchanged', { n: '7' }));
		unfold()!.click();
		await settle();
		expect(unfold()).toBeUndefined();
		await open('r2');
		expect(unfold()).toBeDefined();
	});

	it('sends no domains typed for another run with the start of this one', async () => {
		run = judged();
		const open = await renderSwitchable();
		type(field()!, 'mein-shop.ch');
		run = judged({ id: 'r2' });
		await open('r2');
		expect(field()!.value).toBe('');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5 }]);
		expect(resumeUrls()).toEqual([expect.stringContaining('/bulk/runs/r2/resume')]);
	});

	it('sends nothing while another run loads, though the page still shows the one before', async () => {
		run = judged();
		const open = await renderSwitchable();
		type(field()!, 'mein-shop.ch');
		type(capField(), '5');
		const release = held('r2');
		run = judged({ id: 'r2' });
		await open('r2', false);
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([]);
		release();
		await settle();
		expect(field()!.value).toBe('');
		expect(resumes()).toEqual([]);
	});

	for (const fail of ['status', 'throw'] as const) {
		it(`shows no error for the failed late answer (${fail}) of a run the page has left`, async () => {
			run = judged();
			const open = await renderSwitchable();
			const release = held('r2');
			failIds['r2'] = fail;
			await open('r2', false);
			await open('r1');
			release();
			await settle();
			expect(target.textContent).not.toContain(t('common.load_failed'));
			expect(startButton()).toBeDefined();
		});
	}

	it('drops a run the page has left while its targets loaded', async () => {
		run = judged();
		const open = await renderSwitchable();
		const release = held('r2/targets');
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		await open('r2', false);
		await settle();
		await open('r1');
		release();
		await settle();
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5 }]);
		expect(resumeUrls()).toEqual([expect.stringContaining('/bulk/runs/r1/resume')]);
	});

	it('shows no error for a short target list of a run the page has left', async () => {
		run = judged();
		const open = await renderSwitchable();
		const release = held('r2/targets');
		// A preview loads whole; its list comes back shorter than its count.
		runsById['r2'] = makeRun({ id: 'r2', phase: 'previewed', total: TARGETS.length + 2 });
		await open('r2', false);
		await settle();
		await open('r1');
		release();
		await settle();
		expect(target.textContent).not.toContain(t('common.load_failed'));
		expect(startButton()).toBeDefined();
	});

	it('shows no error for the first load of a run the page left and opened again', async () => {
		run = judged();
		const open = await renderSwitchable();
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		await open('r2');
		const release = held('r1');
		await open('r1', false);
		await open('r2');
		// The second load of r1 answers at once; the first one answers last, with a failure.
		await open('r1');
		expect(startButton()).toBeDefined();
		failIds['r1'] = 'throw';
		release();
		await settle();
		expect(target.textContent).not.toContain(t('common.load_failed'));
		expect(startButton()).toBeDefined();
	});

	it('shows a start refused for a run the page has left neither on the run it shows nor later', async () => {
		run = judged();
		const open = await renderSwitchable();
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		refuseResume = 'planner_unknown';
		const release = held('r1/resume');
		type(capField(), '5');
		startButton()!.click();
		await tick();
		await open('r2');
		release();
		await settle();
		expect(resumeUrls()).toEqual([expect.stringContaining('/bulk/runs/r1/resume')]);
		expect(target.textContent).not.toContain(t('bulk.resume.refused.planner_unknown'));
		// The refusal is r1's: shown nowhere once the page has left r1.
		await open('r1');
		expect(target.textContent).not.toContain(t('bulk.resume.refused.planner_unknown'));
	});

	it('asks to end no other run on a start answered after the page left its run', async () => {
		run = judged();
		const open = await renderSwitchable();
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		refuseResume = 'supersede_required';
		const release = held('r1/resume');
		type(capField(), '5');
		startButton()!.click();
		await tick();
		await open('r2');
		release();
		await settle();
		expect(target.textContent).not.toContain(t('bulk.start.supersede').split('{cost}')[0]!);
	});

	it('shows a take-out refused after the page left its run on neither run', async () => {
		run = makeRun();
		const open = await renderSwitchable();
		runsById['r2'] = makeRun({ id: 'r2' });
		refuseDeselect = 'not_writing';
		const release = held('r1/deselect');
		buttonByText(t('bulk.deselect.off'))!.click();
		await tick();
		await open('r2');
		release();
		await settle();
		expect(posts.map((p) => p.url)).toEqual([expect.stringContaining('/bulk/runs/r1/targets/1/deselect')]);
		expect(target.textContent).not.toContain(t('bulk.deselect.refused.not_writing'));
	});

	it('sends no take-out while another run loads, though the page still shows the one before', async () => {
		run = makeRun();
		const open = await renderSwitchable();
		runsById['r2'] = makeRun({ id: 'r2' });
		const release = held('r2');
		await open('r2', false);
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(posts).toEqual([]);
		release();
		await settle();
		expect(posts).toEqual([]);
	});

	it('leaves a refusal shown on one run behind when another opens', async () => {
		run = makeRun();
		const open = await renderSwitchable();
		runsById['r2'] = makeRun({ id: 'r2' });
		refuseDeselect = 'not_writing';
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(target.textContent).toContain(t('bulk.deselect.refused.not_writing'));
		await open('r2');
		expect(target.textContent).not.toContain(t('bulk.deselect.refused.not_writing'));
	});

	it('appends no page of a run the page has left to the run it shows', async () => {
		targets = Array.from({ length: 8 }, (_, i) => ({ ...TARGETS[1]!, seq: i + 1, key: `gid://shopify/Product/${i + 1}` }));
		run = makeRun({ phase: 'done', total: 8 });
		const open = await renderSwitchable();
		runsById['r2'] = makeRun({ id: 'r2', phase: 'done', total: 8 });
		const showAll = (): HTMLButtonElement | undefined => buttonByText(tf('bulk.preview.show_all', { n: '8' }));
		expect(showAll()).toBeDefined();
		const release = held('r1/targets');
		showAll()!.click();
		await tick();
		await open('r2');
		release();
		await settle();
		// r2 still shows its first page and the button for the rest.
		expect(showAll()).toBeDefined();
	});

	it('shows no failed ask for more of a run the page has left on the run that loads in its place', async () => {
		targets = Array.from({ length: 8 }, (_, i) => ({ ...TARGETS[1]!, seq: i + 1, key: `gid://shopify/Product/${i + 1}` }));
		run = makeRun({ phase: 'done', total: 8 });
		const open = await renderSwitchable();
		runsById['r2'] = makeRun({ id: 'r2', phase: 'done', total: 8 });
		const releaseMore = held('r1/targets');
		failIds['r1/targets'] = 'throw';
		buttonByText(tf('bulk.preview.show_all', { n: '8' }))!.click();
		await tick();
		// r2 loads while r1's ask for more fails.
		const releaseR2 = held('r2');
		await open('r2', false);
		releaseMore();
		await settle();
		expect(target.textContent).not.toContain(t('common.load_failed'));
		releaseR2();
		await settle();
		expect(target.textContent).not.toContain(t('common.load_failed'));
	});

	it('asks for no more of a run while another run loads in its place', async () => {
		targets = Array.from({ length: 8 }, (_, i) => ({ ...TARGETS[1]!, seq: i + 1, key: `gid://shopify/Product/${i + 1}` }));
		run = makeRun({ phase: 'done', total: 8 });
		const open = await renderSwitchable();
		runsById['r2'] = makeRun({ id: 'r2', phase: 'done', total: 8 });
		const showAll = (): HTMLButtonElement | undefined => buttonByText(tf('bulk.preview.show_all', { n: '8' }));
		const release = held('r2');
		await open('r2', false);
		// r1 still shows while r2 loads; its button asks for nothing.
		const asked = gets.length;
		showAll()!.click();
		await tick();
		expect(gets.slice(asked).filter((u) => u.includes('/bulk/runs/r1/'))).toEqual([]);
		release();
		await settle();
		expect(showAll()).toBeDefined();
	});

	it('keeps the failed load of the run it shows, not the refusal of a start on the run before', async () => {
		run = judged();
		const open = await renderSwitchable();
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		refuseResume = 'planner_unknown';
		failIds['r2'] = 'status';
		// The refused start reloads r1; that reload waits while the page moves to r2, whose load fails.
		const release = held('r1');
		type(capField(), '5');
		startButton()!.click();
		await settle();
		await open('r2');
		release();
		await settle();
		expect(target.textContent).toContain(t('common.load_failed'));
		expect(target.textContent).not.toContain(t('bulk.resume.refused.planner_unknown'));
	});

	it('drops the late answer of a run the page has left, and starts the run it shows', async () => {
		run = judged();
		const open = await renderSwitchable();
		const release = held('r2');
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		await open('r2', false);
		await open('r1');
		release();
		await settle();
		type(capField(), '5');
		startButton()!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5 }]);
		expect(resumeUrls()).toEqual([expect.stringContaining('/bulk/runs/r1/resume')]);
	});

	it('does not hold the start of this run on a wrong line typed for another', async () => {
		run = judged();
		const open = await renderSwitchable();
		type(field()!, 'mein-shop.ch/pfad');
		run = judged({ id: 'r2' });
		await open('r2');
		expect(target.textContent).not.toContain(t('bulk.start_domains.invalid'));
		type(capField(), '5');
		expect(startButton()!.disabled).toBe(false);
	});

	it('shows the fixed list at a restart of the judge and sends none with it', async () => {
		run = judged({ haltKey: 'unavailable', startDomains: ['mein-shop.ch'] });
		await render();
		expect(field()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-start-domains"]')!.textContent!.trim())
			.toBe(tf('bulk.start_domains.shown', { list: 'mein-shop.ch', store: 'demo.myshopify.com' }));
		buttonByText(t('bulk.restart.judge'))!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic' }]);
	});

	it('shows the fixed list at a restart over the spend limit and sends none with the higher limit', async () => {
		run = judged({ haltKey: 'costCap', costCapUsd: 1, startDomains: ['mein-shop.ch', 'b.example'] });
		await render();
		expect(field()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-start-domains"]')!.textContent!.trim())
			.toBe(tf('bulk.start_domains.shown', { list: 'mein-shop.ch, b.example', store: 'demo.myshopify.com' }));
		type(capField(), '5');
		buttonByText(t('bulk.restart.judge'))!.click();
		await settle();
		expect(resumes()).toEqual([{ judgeRuleHash: 'h1', judgeModel: 'claude-haiku-4-5', judgeProvider: 'anthropic', costCapUsd: 5 }]);
	});

	it('shows the list in the approval of a judged list run, and none on a run without a list', async () => {
		run = makeRun({ judge: { tier: 'standard', unjudged: 0 }, list: { state: 'done' }, startDomains: ['mein-shop.ch', 'b.example'] });
		await render();
		expect(target.querySelector('[data-testid="bulk-start-domains"]')!.textContent!.trim())
			.toBe(tf('bulk.start_domains.shown', { list: 'mein-shop.ch, b.example', store: 'demo.myshopify.com' }));
		// The approval covers the list as it stands: it sends none of its own. One target to write,
		// so the approval is the whole run's.
		buttonByText(t('bulk.approve.write_only'))!.click();
		await settle();
		const approvals = posts.filter((p) => p.url.endsWith('/approve'));
		expect(approvals).toHaveLength(1);
		expect(approvals[0]!.body).not.toHaveProperty('startDomains');
		unmount(component!);
		component = undefined;
		run = makeRun({ judge: { tier: 'standard', unjudged: 0 }, list: { state: 'done' }, startDomains: null });
		await render();
		expect(target.querySelector('[data-testid="bulk-start-domains"]')!.textContent!.trim())
			.toBe(tf('bulk.start_domains.none', { store: 'demo.myshopify.com' }));
		unmount(component!);
		component = undefined;
		run = makeRun({ judge: { tier: 'standard', unjudged: 0 }, list: null });
		await render();
		expect(target.querySelector('[data-testid="bulk-start-domains"]')).toBeNull();
	});
});

// The halt for an outdated connection consent names the next step once: on the owner's page the box
// below says to plan again, so the halt ends at the reconnect; a mandate's page has no such box, so
// its halt says it.
describe('the next step of a halt for an outdated connection consent', () => {
	// Nothing written yet, or some of the run already written: the two halt sentences.
	const halted = (applied: number): BulkRunDetailData => makeRun({
		targetSystem: 'http:demo.myshopify.com', phase: 'approved', applied, sentUnknown: 0,
		haltReason: 'engine English', haltKey: 'consentOutdated', consentFields: ['descriptionHtml'],
	});
	// Pinned, not read from the keys under test: a halt that drops the step must fail here.
	const planAgain = (): RegExp => (getLocale() === 'de' ? /neu (zu )?planen/ : /plan the run again/);
	// The halt line of the head, not the page: target rows say to plan again for their own reasons.
	const haltLine = (): string => [...target.querySelectorAll('dt')].find((d) => d.textContent === t('bulk.head.halted'))!.nextElementSibling!.textContent!;
	const cases = (['de', 'en'] as const).flatMap((lang) => [0, 1].map((applied) => [lang, applied] as const));
	const inLocale = (lang: 'de' | 'en'): void => {
		const before = getLocale();
		setLocale(lang);
		onTestFinished(() => setLocale(before));
	};

	it.each(cases)('says to plan again in the box below on the owner\'s page, and not in the halt (%s, %i written)', async (lang, applied) => {
		inLocale(lang);
		run = halted(applied);
		await render();
		expect(t('bulk.resume.none')).toMatch(planAgain());
		expect(target.textContent).toContain(t('bulk.resume.none'));
		expect(haltLine()).toContain(t('bulk.consent.field.descriptionHtml'));
		expect(haltLine()).not.toMatch(planAgain());
	});

	// The box is looked for by its words; the owner's case above shows those words are the box's.
	it.each(cases)('says to plan again in the halt on a mandate\'s page, which has no box (%s, %i written)', async (lang, applied) => {
		inLocale(lang);
		viewerOf = 'mandate';
		run = halted(applied);
		await render();
		expect(target.textContent).not.toContain(t('bulk.resume.none'));
		expect(haltLine()).toContain(t('bulk.consent.field.descriptionHtml'));
		expect(haltLine()).toMatch(planAgain());
	});
});

describe('discarding a run before approving it (U-324)', () => {
	it('offers the owner "Discard" on a preview, asks first, and discards only on the confirmation', async () => {
		await render();
		const open = target.querySelector<HTMLButtonElement>('[data-testid="bulk-discard-open"]');
		expect(open?.textContent?.trim()).toBe(t('bulk.discard.button'));
		// Secondary, never red: lynox writes nothing by it.
		expect(open?.className ?? '').not.toMatch(/danger/);
		expect(target.querySelector('[data-testid="bulk-discard-confirm"]')).toBeNull();
		open!.click();
		await settle();
		const box = target.querySelector('[data-testid="bulk-discard"]')!;
		expect(box.textContent).toContain(t('bulk.discard.confirm_title'));
		expect(box.textContent).toContain(t('bulk.discard.confirm_text'));
		expect(posts).toEqual([]);
		// Cancel closes it and sends nothing.
		buttonByText(t('bulk.discard.cancel'))!.click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-discard-confirm"]')).toBeNull();
		expect(posts).toEqual([]);
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-discard-open"]')!.click();
		await settle();
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-discard-confirm"]')!.click();
		await settle();
		expect(posts).toHaveLength(1);
		expect(posts[0]!.url.endsWith('/bulk/runs/r1/discard')).toBe(true);
	});

	it('offers a mandate no discard, and offers none on a run past its approval', async () => {
		viewerOf = 'mandate';
		resetSettingsViewer();
		await render();
		expect(target.querySelector('[data-testid="bulk-discard"]')).toBeNull();
		if (component) unmount(component);
		component = undefined;
		viewerOf = 'owner';
		resetSettingsViewer();
		run = makeRun({ phase: 'approved', maxTargets: 1 });
		await render();
		expect(target.querySelector('[data-testid="bulk-discard"]')).toBeNull();
	});

	it('names a discarded run as discarded, the owner as "you" and anyone else the owner', async () => {
		for (const [viewer, key] of [['owner', 'bulk.halt.discarded'], ['mandate', 'bulk.halt.discarded_mandate']] as const) {
			viewerOf = viewer;
			resetSettingsViewer();
			run = makeRun({ phase: 'aborted', haltReason: 'the owner discarded this run before approving it', haltKey: 'discarded' });
			await render();
			const text = target.textContent ?? '';
			expect([viewer, text.includes(t(key))]).toEqual([viewer, true]);
			// The last step's chip says discarded, not done.
			expect(target.querySelector('[aria-current="step"]')?.textContent).toBe(t('bulk.phase.discarded'));
			expect(target.querySelector('[data-testid="bulk-discard"]')).toBeNull();
			if (component) unmount(component);
			component = undefined;
		}
		resetSettingsViewer();
	});
});

// The start of a judged run (U-333): the fields the judge sets in words, not as the schema, and
// a line under the disabled start button that says what is missing.
describe('the start of a judged run, in words', () => {
	const judged = (o: Partial<BulkRunDetailData> = {}): BulkRunDetailData => makeRun({
		phase: 'planned', haltKey: 'listed', haltReason: 'engine English', checksum: null,
		judge: { tier: 'standard', unjudged: 3 }, judgeRuleHash: 'h1',
		judgeServedBy: { provider: 'anthropic', label: 'Modell' }, judgeModel: 'claude-haiku-4-5',
		judgeRule: { rule: 'Schreib die Beschreibung neu.', schema: { properties: { body_html: { type: 'string', maxLength: 5000 } } }, tier: 'standard' },
		list: { state: 'done' }, startDomains: null,
		...o,
	});
	// The field and its shape; how its value is checked has its own test below.
	const fieldLines = (): string[] => [...target.querySelectorAll('[data-testid="bulk-start-field"]')].map((li) => {
		const own = li.cloneNode(true) as HTMLElement;
		own.querySelector('[data-testid="bulk-start-field-check"]')?.remove();
		return own.textContent?.trim() ?? '';
	});
	const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
		el.value = value;
		el.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
	};
	const capField = (): HTMLInputElement => target.querySelector('input[inputmode="decimal"]')!;
	const domainField = (): HTMLTextAreaElement => target.querySelector('[data-testid="bulk-start-domains"] textarea')!;
	const startButton = (): HTMLButtonElement => buttonByText(t(bulkStartButtonKey(run, 'judge', false) ?? 'bulk.start.judge'))!;
	const hint = (): string | null => target.querySelector('[data-testid="bulk-start-hint"]')?.textContent ?? null;

	it('says beside each field how its value is checked against the product data', async () => {
		const checks = (): [string | null, string][] => [...target.querySelectorAll('[data-testid="bulk-start-field"]')]
			.map((li) => [li.querySelector('[data-testid="bulk-start-field-check"]')?.getAttribute('data-check') ?? null, li.querySelector('[data-testid="bulk-start-field-check"]')?.textContent ?? '']);
		const props = { weight: { type: 'number' }, title: { type: 'string', maxLength: 80 }, note: { type: 'string', maxLength: 80 } };
		run = judged({ judgeRule: { rule: 'r', schema: { properties: props }, tier: 'standard', context: ['body_html'], literal: ['title'] } });
		await render();
		expect(checks()).toEqual([['unchecked', t('bulk.start.field_unchecked')], ['literal', t('bulk.start.field_literal')], ['free', t('bulk.start.field_free')]]);
		if (component) unmount(component);
		component = undefined;
		run = judged({ judgeRule: { rule: 'r', schema: { properties: props }, tier: 'standard' } });
		await render();
		expect(checks()).toEqual([['unchecked', t('bulk.start.field_unchecked')], [null, ''], [null, '']]);
	});

	it('says beside a formatted read field that it is no source for a literal field, and nothing beside a plain one', async () => {
		const props = { material: { type: 'string', maxLength: 40 } };
		run = judged({ judgeRule: { rule: 'r', schema: { properties: props }, tier: 'standard', context: ['descriptionHtml', 'tags'], literal: ['material'], formattedContext: ['descriptionHtml'] } });
		await render();
		const items = [...target.querySelectorAll('[data-testid="bulk-start-context"] li')];
		expect(items.map((li) => li.querySelector('[data-testid="bulk-start-context-formatted"]')?.textContent ?? null))
			.toEqual([t('bulk.start.context_formatted'), null]);
	});

	it('names each field the judge sets with its shape in words, and shows no schema', async () => {
		run = judged({ judgeRule: { rule: 'r', tier: 'standard', schema: { properties: {
			seo_title: { type: 'string', maxLength: 70 },
			seo_description: { type: 'string', minLength: 10, maxLength: 160 },
			tone: { type: 'string', enum: ['kurz', 'lang'] },
			price: { type: 'number', minimum: 0, maximum: 100 },
			stock: { type: 'integer', minimum: 1 },
			rank: { type: 'integer', maximum: 9 },
			weight: { type: 'number' },
			active: { type: 'boolean' },
		} } } });
		await render();
		expect(fieldLines()).toEqual([
			`${t('bulk.field.shopify.seo_title')}: ${tf('bulk.shape.text_max', { max: '70' })}`,
			`${t('bulk.field.shopify.seo_description')}: ${tf('bulk.shape.text_range', { min: '10', max: '160' })}`,
			`tone: ${t('bulk.shape.choice')} "kurz", "lang"`,
			`price: ${tf('bulk.shape.number_range', { min: '0', max: '100' })}`,
			`stock: ${tf('bulk.shape.integer_min', { min: '1' })}`,
			`rank: ${tf('bulk.shape.integer_max', { max: '9' })}`,
			`weight: ${t('bulk.shape.number')}`,
			`active: ${t('bulk.shape.boolean')}`,
		]);
		const block = target.querySelector('[data-testid="bulk-start-field"]')!.parentElement!;
		expect(block.textContent).not.toMatch(/maxLength|"type"|[{}]/);
		// The planner's names stand in a value box; the store's readable names do not.
		expect([...block.querySelectorAll('[data-testid="bulk-field-own-name"]')].map((e) => e.textContent))
			.toEqual(['tone', 'price', 'stock', 'rank', 'weight', 'active']);
		// Each choice stands in its own box, direction-isolated.
		expect([...block.querySelectorAll('[data-testid="bulk-field-choice"]')].map((e) => [e.tagName, e.textContent]))
			.toEqual([['BDI', '"kurz"'], ['BDI', '"lang"']]);
	});

	it('keeps a choice whose text holds quotes in one box, so it cannot read as more choices', async () => {
		run = judged({ judgeRule: { rule: 'r', tier: 'standard', schema: { properties: { tone: { type: 'string', enum: ['ja": lynox prüft jeden Wert – "nein'] } } } } });
		await render();
		const choices = [...target.querySelectorAll('[data-testid="bulk-field-choice"]')].map((e) => e.textContent);
		expect(choices).toEqual(['"ja": lynox prüft jeden Wert – "nein"']);
	});

	it('words the shapes in English too', async () => {
		const before = getLocale();
		setLocale('en');
		onTestFinished(() => { setLocale(before); });
		run = judged({ judgeRule: { rule: 'r', tier: 'standard', schema: { properties: { seo_title: { type: 'string', maxLength: 70 }, ok: { type: 'boolean' } } } } });
		await render();
		expect(fieldLines()).toEqual(['SEO title: Text, at most 70 characters', 'ok: yes or no']);
	});

	it('names a field of another host in the value box, a shape it does not know without JSON', async () => {
		run = judged({ targetSystem: 'http:api.example.invalid', list: null, judgeRule: { rule: 'r', tier: 'standard', schema: { properties: { seo_title: { type: 'string', maxLength: 70 }, note: { type: 'string', minLength: 0, maxLength: 20 }, odd: { type: 'array' } } } } });
		await render();
		// A shortest length of 0 is no bound: it reads as "at most", not "0 to 20".
		expect(fieldLines()).toEqual([`seo_title: ${tf('bulk.shape.text_max', { max: '70' })}`, `note: ${tf('bulk.shape.text_max', { max: '20' })}`, 'odd']);
		expect(target.querySelectorAll('[data-testid="bulk-start-field"] [data-testid="bulk-field-own-name"]')).toHaveLength(3);
	});

	it('says under the disabled start what is missing, and nothing once it can start', async () => {
		run = judged();
		await render();
		expect(startButton().disabled).toBe(true);
		expect(hint()).toBe(t('bulk.start.hint_cap'));
		expect(startButton().getAttribute('aria-describedby')).toBe('bulk-start-hint');
		expect(target.querySelector('#bulk-start-hint')?.textContent).toBe(t('bulk.start.hint_cap'));

		type(domainField(), 'https://mein-shop.ch/pfad');
		expect(hint()).toBe(t('bulk.start.hint_both'));

		type(capField(), '5');
		expect(startButton().disabled).toBe(true);
		expect(hint()).toBe(t('bulk.start.hint_domains'));

		type(domainField(), 'mein-shop.ch');
		expect(startButton().disabled).toBe(false);
		expect(hint()).toBeNull();
		expect(startButton().hasAttribute('aria-describedby')).toBe(false);
	});

	it('names the domain list, not a marked line, when it holds too many domains', async () => {
		run = judged();
		await render();
		type(capField(), '5');
		type(domainField(), Array.from({ length: 21 }, (_, i) => `d${String(i)}.example`).join('\n'));
		expect(startButton().disabled).toBe(true);
		expect(hint()).toBe(t('bulk.start.hint_domains'));
		expect(hint()).not.toMatch(/markiert|marked/);
	});

	it('says nothing under the start while it is under way, though it empties the cost field', async () => {
		run = judged();
		let release!: () => void;
		await render();
		holds['r1'] = new Promise<void>((r) => { release = r; });
		type(capField(), '5');
		startButton().click();
		for (let i = 0; i < 20 && capField().value !== ''; i++) { await tick(); await Promise.resolve(); }
		flushSync();
		expect(capField().value).toBe('');
		expect(startButton().disabled).toBe(true);
		expect(hint()).toBeNull();
		release();
		await settle();
	});

	it('leaves the cost limit out of the hint while its own line says the amount is wrong', async () => {
		run = judged();
		await render();
		type(capField(), '0');
		expect(startButton().disabled).toBe(true);
		expect(target.textContent).toContain(t('bulk.start.cap_invalid'));
		expect(hint()).toBeNull();

		type(domainField(), 'https://mein-shop.ch/pfad');
		expect(hint()).toBe(t('bulk.start.hint_domains'));
	});

	it('shows the hint on the start that ends another run, too', async () => {
		run = judged();
		refuseResume = 'supersede_required';
		await render();
		type(capField(), '5');
		startButton().click();
		await settle();
		const supersede = buttonByText(t(bulkStartButtonKey(run, 'judge', true) ?? 'bulk.start.supersede_yes'))!;
		expect(hint()).toBeNull();
		type(capField(), '');
		expect(supersede.disabled).toBe(true);
		expect(hint()).toBe(t('bulk.start.hint_cap'));
		expect(supersede.getAttribute('aria-describedby')).toBe('bulk-start-hint');
	});

	// One word for the step (U-339): the owner reads „Beurteilung“ on the button, in the hints and in
	// the push, so the two words cannot read as two steps. „Urteil“ stays only for what the model
	// decides about one target. In English "judging", without "the".
	it('calls the step „Beurteilung“ on the start and restart buttons and in the start sentences that name it, in English "judging" and never "a judge"', async () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		const keys = ['bulk.start.judge', 'bulk.restart.judge', 'bulk.start.judge_own_key', 'bulk.start.supersede',
			'bulk.start.hint_cap', 'bulk.start.hint_domains', 'bulk.start.hint_both', 'bulk.start_domains.frozen',
			'bulk.invalid.new_link_domain_judged', 'bulk.invalid.new_link_domain_judged_named'];
		setLocale('de');
		for (const key of keys) {
			expect(t(key), key).not.toMatch(/Urteil|Beurteilens/);
			expect(t(key), key).toMatch(/Beurteilung/);
		}
		expect(t('bulk.start.judge')).toBe('Beurteilung starten');
		expect(t('bulk.restart.judge')).toBe('Beurteilung fortsetzen');
		setLocale('en');
		for (const key of keys) expect(t(key), key).not.toMatch(/the judging|\b(a|the) judge\b/i);
		expect(t('bulk.start.judge')).toBe('Start judging');
		expect(t('bulk.restart.judge')).toBe('Continue judging');
		setLocale('de');
		run = judged();
		await render();
		expect(startButton().textContent?.trim()).toBe('Beurteilung starten');
	});

	// Amounts on the run page read as the cost field does: the number, then „USD“ (U-339).
	// The run a start would end has spent 0.50 (the engine's answer); this run has spent 0.25, so the
	// sentence shows the other run's cost and not this one's.
	it('shows the cost so far and the limit as amounts in USD, and the cost of the run a start ends too', async () => {
		run = judged({ costUsd: 0.25, costCapUsd: 5 });
		refuseResume = 'supersede_required';
		await render();
		expect(target.querySelector('[data-testid="bulk-head-cost"]')?.textContent).toBe('0.25\u00a0USD / 5.00\u00a0USD');
		type(capField(), '5');
		startButton().click();
		await settle();
		expect(target.textContent).toContain(tf('bulk.start.supersede', { cost: '0.50\u00a0USD' }));
		expect(target.textContent).not.toContain('$0.50');
	});

	it('shows the cost of the run a restart ends in USD as well', async () => {
		run = judged({ haltKey: 'unavailable', costUsd: 0.25 });
		refuseResume = 'supersede_required';
		await render();
		buttonByText(t('bulk.restart.judge'))!.click();
		await settle();
		expect(target.textContent).toContain(tf('bulk.start.supersede', { cost: '0.50\u00a0USD' }));
		expect(target.textContent).not.toContain('$0.50');
	});

	const headTerms = (): string[] => [...target.querySelectorAll('dl dt')].map((dt) => dt.textContent?.trim() ?? '');
	const count = (part: string): number => (target.textContent ?? '').split(part).length - 1;

	// A read list waiting for its start says the step once, in the head's „Nächster Schritt“ with the
	// button to press; the list sentence under it names only the state (U-246).
	it('says the step of an owner\'s read list once, in the head, and the state once, in the list sentence', async () => {
		run = judged();
		await render();
		expect(headTerms()).toContain(t('bulk.head.next'));
		expect(headTerms()).not.toContain(t('bulk.head.halted'));
		const step = tf('bulk.halt.listed_start', { button: t('bulk.start.judge') });
		expect(count(step)).toBe(1);
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent).toBe(step);
		expect(count(tf('bulk.start.listed', { n: '3' }))).toBe(1);
		expect(target.textContent).not.toContain(t('bulk.awaiting_start'));
	});

	it('reads one listed target as one, in the singular', async () => {
		run = judged({ total: 1 });
		await render();
		expect(count(tf('bulk.start.listed_one', { n: '1' }))).toBe(1);
		expect(target.textContent).not.toContain(tf('bulk.start.listed', { n: '1' }));
	});

	it('says only the state under a read list that cannot start now, never to start it', async () => {
		run = judged({ judgeServedBy: null });
		await render();
		expect(headTerms()).toContain(t('bulk.head.waiting'));
		expect(count(tf('bulk.start.listed', { n: '3' }))).toBe(1);
		expect(count(t('bulk.halt.wait_no_start'))).toBe(1);
		expect(target.textContent).not.toContain(t('bulk.halt.listed_start').split('{button}')[0]);
		expect(buttonByText(t('bulk.start.judge'))).toBeUndefined();
	});

	it('words the list sentence as its state only, in both languages', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('de');
		expect([t('bulk.start.listed'), t('bulk.start.listed_one'), t('bulk.halt.listed_start')]).toEqual(['Die Liste ist gelesen: {n} Ziele.', 'Die Liste ist gelesen: {n} Ziel.', 'Prüf die Ziele, dann starte mit „{button}“.']);
		setLocale('en');
		expect([t('bulk.start.listed'), t('bulk.start.listed_one'), t('bulk.halt.listed_start')]).toEqual(['The list is read: {n} targets.', 'The list is read: {n} target.', 'Review the targets, then start with “{button}”.']);
	});

	it('keeps the halt row for a run that halted after it started', async () => {
		run = judged({ haltKey: 'unavailable' });
		await render();
		expect(headTerms()).toContain(t('bulk.head.halted'));
	});

	// The restart that needs a new limit says why its button is disabled, as the start does (U-339).
	it('says under a restart on its limit that a new limit is missing, and links it to both buttons', async () => {
		run = judged({ haltKey: 'costCap', costUsd: 0.25, costCapUsd: 0.25 });
		await render();
		const restartHint = (): HTMLElement | null => target.querySelector('[data-testid="bulk-restart-hint"]');
		expect(restartHint()?.textContent).toBe(t('bulk.restart.hint_cap'));
		// The restart's own words: a new limit, and the step goes on rather than starts.
		expect(t('bulk.restart.hint_cap')).toBe('Trag zuerst ein neues Kostenlimit ein, dann lässt sich die Beurteilung fortsetzen.');
		const button = buttonByText(t('bulk.restart.judge'))!;
		expect(button.disabled).toBe(true);
		expect(button.getAttribute('aria-describedby')).toBe('bulk-restart-hint');
		expect(restartHint()!.id).toBe('bulk-restart-hint');
		type(capField(), '9');
		await settle();
		expect(restartHint()).toBeNull();
		expect(button.getAttribute('aria-describedby')).toBeNull();
		// A too low amount has its own line, not this one.
		type(capField(), '0.1');
		await settle();
		expect(restartHint()).toBeNull();
		// The supersede button carries the same link while the field is empty.
		type(capField(), '');
		refuseResume = 'supersede_required';
		type(capField(), '9');
		buttonByText(t('bulk.restart.judge'))!.click();
		await settle();
		type(capField(), '');
		await settle();
		expect(buttonByText(t('bulk.start.supersede_yes'))!.getAttribute('aria-describedby')).toBe('bulk-restart-hint');
		expect(restartHint()?.textContent).toBe(t('bulk.restart.hint_cap'));
	});

	it('has no restart hint for a restart that needs no new limit', async () => {
		run = judged({ haltKey: 'unavailable' });
		await render();
		expect(target.querySelector('[data-testid="bulk-restart-hint"]')).toBeNull();
		expect(buttonByText(t('bulk.restart.judge'))!.getAttribute('aria-describedby')).toBeNull();
	});

	// Shapes say an equal length once, and write numbers as the UI language does (U-339).
	it('says „exactly“ for an equal length and writes numbers in the UI language\'s form', async () => {
		const schema = { properties: {
			code: { type: 'string', minLength: 5, maxLength: 5 },
			body: { type: 'string', minLength: 10, maxLength: 32000 },
			factor: { type: 'number', minimum: 1e-7, maximum: 1.5 },
		} };
		run = judged({ judgeRule: { rule: 'r', tier: 'standard', schema } });
		await render();
		expect(fieldLines()).toEqual([
			`code: ${tf('bulk.shape.text_exact', { n: '5' })}`,
			// Swiss German groups thousands with an apostrophe; which one the runtime's ICU writes varies.
			`body: ${tf('bulk.shape.text_range', { min: '10', max: new Intl.NumberFormat('de-CH').format(32000) })}`,
			`factor: ${tf('bulk.shape.number_range', { min: '0.0000001', max: '1.5' })}`,
		]);
		expect(new Intl.NumberFormat('de-CH').format(32000)).toMatch(/^32['’]000$/);
		expect(t('bulk.shape.text_exact')).toBe('Text, genau {n} Zeichen');
		unmount(component!);
		component = undefined;
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('en');
		await render();
		expect(fieldLines()).toEqual([
			'code: Text, exactly 5 characters',
			`body: ${tf('bulk.shape.text_range', { min: '10', max: '32,000' })}`,
			`factor: ${tf('bulk.shape.number_range', { min: '0.0000001', max: '1.5' })}`,
		]);
	});

	// The focus ring stands 4px outside the domain field; the label keeps more room than that.
	it('leaves room between the domain field and its label for the focus ring', async () => {
		run = judged({ startDomains: null });
		await render();
		const label = domainField().closest('label')!;
		expect(label.classList.contains('space-y-2')).toBe(true);
		expect(label.classList.contains('space-y-1')).toBe(false);
	});
});

describe('a toggle on the run\'s page', () => {
	it('puts a target back against the checksum the take-out answered, and loads no page of targets for either', async () => {
		await render();
		const asked = gets.length;
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		buttonByText(t('bulk.deselect.on'))!.click();
		await settle();
		expect(posts.map((p) => p.body)).toEqual([{ checksum: 'c1' }, { checksum: 'c2' }]);
		expect(gets.slice(asked).some((u) => /\/targets\?/.test(u))).toBe(false);
		expect(target.textContent).not.toContain(t('bulk.deselect.taken_out'));
		expect(buttonByText(t('bulk.deselect.off'))).toBeDefined();
	});

	for (const [what, change] of [
		['another view took a second target out meanwhile', (r: BulkRunDetailData): BulkRunDetailData => ({ ...r, deselected: r.deselected + 1 })],
		['the run lists another number of targets', (r: BulkRunDetailData): BulkRunDetailData => ({ ...r, total: r.total + 1 })],
		// Another view put one target back and took another out: the counts are as this toggle left
		// them, only the checksum tells the run moved.
		['another view moved a pair of targets that cancels out', (r: BulkRunDetailData): BulkRunDetailData => ({ ...r, checksum: 'c9' })],
	] as const) {
		it(`loads the run whole where ${what}`, async () => {
			await render();
			const asked = gets.length;
			const realFetch = globalThis.fetch;
			vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
				if (init?.method !== 'POST' && posts.length > 0 && /\/bulk\/runs\/r1$/.test(String(url)) && gets.length === asked) run = change(run);
				return realFetch(url, init);
			}));
			buttonByText(t('bulk.deselect.off'))!.click();
			await settle();
			expect(gets.slice(asked).some((u) => /\/targets\?/.test(u))).toBe(true);
		});
	}

	it('loads the run whole where the ask for it fails', async () => {
		await render();
		const asked = gets.length;
		const realFetch = globalThis.fetch;
		let failed = false;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (!failed && init?.method !== 'POST' && posts.length > 0 && /\/bulk\/runs\/r1$/.test(String(url))) {
				failed = true;
				gets.push(String(url));
				return new Response('{}', { status: 502, headers: { 'Content-Type': 'application/json' } });
			}
			return realFetch(url, init);
		}));
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(gets.slice(asked).some((u) => /\/targets\?/.test(u))).toBe(true);
		expect(target.textContent).toContain(t('bulk.deselect.taken_out'));
	});

	it('loads the run whole where the ask for it throws, and shows the toggle', async () => {
		await render();
		const asked = gets.length;
		const realFetch = globalThis.fetch;
		let failed = false;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (!failed && init?.method !== 'POST' && posts.length > 0 && /\/bulk\/runs\/r1$/.test(String(url))) {
				failed = true;
				gets.push(String(url));
				throw new Error('network');
			}
			return realFetch(url, init);
		}));
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(gets.slice(asked).some((u) => /\/targets\?/.test(u))).toBe(true);
		expect(target.textContent).toContain(t('bulk.deselect.taken_out'));
	});

	it('loads the run whole where it is no longer the preview it showed', async () => {
		await render();
		const asked = gets.length;
		const realFetch = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			// The engine moved the run on between the toggle and the ask: it is approved now.
			if (init?.method !== 'POST' && posts.length > 0 && /\/bulk\/runs\/r1$/.test(String(url))) run = { ...run, phase: 'approved' };
			return realFetch(url, init);
		}));
		buttonByText(t('bulk.deselect.off'))!.click();
		await settle();
		expect(gets.slice(asked).some((u) => /\/targets\?/.test(u))).toBe(true);
	});
});

// U-387: a judged run's verdicts that differ from the rest of it come first, each with its reasons as
// text that does not look clickable, under a line that says this is a reading order, not a check.
describe('verdicts that differ from the rest of the run', () => {
	const outlierCount = (): string | null | undefined => target.querySelector('[data-testid="bulk-outlier-count"]')?.textContent;
	const spread = (): string[] => [...target.querySelectorAll('[data-testid="bulk-outlier-spread"]')].map((e) => e.textContent ?? '');
	const rowNames = (): string[] => [...target.querySelectorAll('tbody tr')].map((r) => r.querySelector('td')?.textContent ?? '');
	const pills = (row: number): string[] => [...target.querySelectorAll('tbody tr')[row]!.querySelectorAll('[data-testid="bulk-outlier"]')].map((e) => e.textContent ?? '');
	const many = (n: number): BulkTarget[] => Array.from({ length: n }, (_, i) => ({
		seq: i + 1, key: `gid://shopify/Product/${String(i + 1)}`, change: 'update' as const, diff: fieldsDiff(`Alt ${String(i + 1)}`, `Neu ${String(i + 1)}`), error: null, deselected: false,
	}));
	const changes = (n: number) => ({ update: n, create: 0, delete: 0, unchanged: 0, invalid: 0 });

	it('lists the flagged verdicts first in their own order, with every reason, and says one that does not stand out can still be wrong', async () => {
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, spread: [],
			flagged: [{ seq: 7, reasons: ['new_link', 'length_jump'] }, { seq: 19, reasons: ['rare_value'] }] } });
		targets = many(25);
		await render();
		expect(outlierCount()).toBe(tf('bulk.outliers.count', { n: '2' }));
		expect(rowNames().slice(0, 3).map((r) => /(\d+)/.exec(r)?.[1])).toEqual(['7', '19', '1']);
		expect(pills(0)).toEqual([t('bulk.outlier.new_link'), t('bulk.outlier.length_jump')]);
		expect(pills(1)).toEqual([t('bulk.outlier.rare_value')]);
		expect(pills(2)).toEqual([]);
		// Text, never a link.
		expect(target.querySelector('[data-testid="bulk-outlier"] a, [data-testid="bulk-outlier-count"] a')).toBeNull();
	});

	it('says in the singular that one verdict differs', async () => {
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, spread: [], flagged: [{ seq: 3, reasons: ['changed_fields'] }] } });
		targets = many(25);
		await render();
		expect(outlierCount()).toBe(t('bulk.outliers.count_one'));
	});

	it('says that no verdict differs, and that this is no check, when none is flagged among 20 or more', async () => {
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, spread: [], flagged: [] } });
		targets = many(25);
		await render();
		expect(outlierCount()).toBe(t('bulk.outliers.none'));
		expect(target.querySelector('[data-testid="bulk-outlier"]')).toBeNull();
	});

	it('tells the owner to read every verdict of a run under 20', async () => {
		run = makeRun({ total: 5, changes: changes(5), judgeOutliers: { decided: 5, measured: false, spread: [], flagged: [] } });
		targets = many(5);
		await render();
		expect(outlierCount()).toBe(t('bulk.outliers.small'));
	});

	it('lists the first 50 of more flagged verdicts first and names how many differ', async () => {
		const flagged = Array.from({ length: 60 }, (_, i) => ({ seq: 100 - i, reasons: ['new_phone' as const] })).sort((a, b) => a.seq - b.seq);
		run = makeRun({ total: 100, changes: changes(100), judgeOutliers: { decided: 100, measured: true, spread: [], flagged } });
		targets = many(100);
		await render();
		expect(outlierCount()).toBe(tf('bulk.outliers.over', { n: '60', first: '50' }));
		// The first 50 flagged (seq 41–90) on top in their own order, then the rest in plan order: 1–40,
		// then 91–100, flagged but not lifted.
		const seqs = rowNames().map((r) => Number(/(\d+)/.exec(r)?.[1]));
		expect(seqs.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, i) => 41 + i));
		expect(seqs.slice(50, 52)).toEqual([1, 2]);
		expect(seqs.slice(-10)).toEqual(Array.from({ length: 10 }, (_, i) => 91 + i));
		expect(pills(99)).toEqual([t('bulk.outlier.new_phone')]);
	});

	it('names a link many verdicts add on a line of its own, with up to five hosts as text and how many more', async () => {
		const hosts = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example', 'f.example', 'g.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 25, hosts }, { kind: 'phone', count: 1, hosts: [] }] } });
		targets = many(25);
		await render();
		expect(spread()).toEqual([
			tf('bulk.outliers.spread.link', { n: '25', hosts: tf('bulk.outliers.spread.link_hosts_more', { hosts: hosts.slice(0, 5).join(', '), k: '2' }) }),
			tf('bulk.outliers.spread.phone_one', { n: '1', hosts: '' }),
		]);
		expect(target.querySelector('[data-testid="bulk-outlier-spread"] a')).toBeNull();
	});

	// U-580: sixty throwaway hosts, each added once and marking its row, push a new one out of the
	// twenty the line names. A click lists every host, each group the rarest first, with its count.
	it('lists every host behind a line that counts some, on a click, so a new one past the line\'s twenty is found without the table', async () => {
		const decoys = Array.from({ length: 60 }, (_, i) => `a${String(i).padStart(2, '0')}.example`);
		const held = ['oft.example', 'selten.example'];
		const hosts = [...decoys, 'neu-lieferant.example', ...held];
		const hostCounts = [...decoys.map(() => 1), 1, 40, 3];
		run = makeRun({ total: 100, changes: changes(100), judgeOutliers: { decided: 100, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 100, hosts, marked: 61, hostCounts }] } });
		targets = many(100);
		await render();
		// The line names twenty of the marking hosts, the new one not among them.
		expect(spread()[0]).not.toContain('neu-lieferant.example');
		expect(target.querySelector('[data-testid="bulk-outlier-spread-all"]')).toBeNull();
		const toggle = target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-toggle"]')!;
		expect(toggle.textContent).toBe(tf('bulk.outliers.spread.all_show_link', { total: '63' }));
		expect(toggle.getAttribute('aria-expanded')).toBe('false');
		toggle.click();
		await tick();
		expect(toggle.textContent).toBe(t('bulk.outliers.spread.all_hide_link'));
		expect(toggle.getAttribute('aria-expanded')).toBe('true');
		const groups = [...target.querySelectorAll('[data-testid="bulk-outlier-spread-all-group"]')].map((g) => g.textContent);
		expect(groups).toEqual([tf('bulk.outliers.spread.all_marked', { m: '61' }), tf('bulk.outliers.spread.all_others', { k: '2' })]);
		const listed = [...target.querySelectorAll('[data-testid="bulk-outlier-spread-all-host"]')].map((h) => h.textContent);
		expect(listed).toHaveLength(63);
		expect(listed).toContain(`neu-lieferant.example ${t('bulk.outliers.spread.all_in_one')}`);
		// The others, too, the rarest first.
		expect(listed.slice(-2)).toEqual([`selten.example ${tf('bulk.outliers.spread.all_in', { n: '3' })}`, `oft.example ${tf('bulk.outliers.spread.all_in', { n: '40' })}`]);
		// Each host as a value someone else wrote, never a link.
		const boxes = [...target.querySelectorAll('[data-testid="bulk-outlier-spread-all-host"] bdi')];
		expect(boxes).toHaveLength(63);
		expect(boxes.every((b) => b.hasAttribute('data-foreign-value') && b.querySelector('a') === null)).toBe(true);
		// The count after a host never breaks inside itself: it moves to the next line as a whole (U-580).
		const counts = [...target.querySelectorAll('[data-testid="bulk-outlier-spread-all-count"]')];
		expect(counts).toHaveLength(63);
		expect(counts.every((c) => c.classList.contains('whitespace-nowrap'))).toBe(true);
		toggle.click();
		await tick();
		expect(target.querySelector('[data-testid="bulk-outlier-spread-all"]')).toBeNull();
	});

	it('shows the first 200 hosts of a longer group, and fetches the next ones on the button that names how many (U-580)', async () => {
		const decoys = Array.from({ length: 250 }, (_, i) => `a${String(i).padStart(3, '0')}.example`);
		// As the engine sends it: the first 200 of the group in the list's order, and how many it holds.
		const sent = ['neu.example', ...decoys.slice(0, 199)];
		run = makeRun({ total: 300, changes: changes(300), judgeOutliers: { decided: 300, measured: true, flagged: [], digest: 'd1',
			spread: [{ kind: 'link', count: 300, hosts: sent, marked: 200, markedTotal: 251, othersTotal: 0, othersFirst: { hosts: [], counts: [] }, hostCounts: [1, ...decoys.slice(0, 199).map(() => 2)] }] } });
		targets = many(300);
		const pages: string[] = [];
		const realFetch = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			if (!u.includes('/spread-hosts?')) return realFetch(url, init);
			pages.push(u);
			const rest = decoys.slice(199);
			return new Response(JSON.stringify({ digest: 'd1', kind: 'link', group: 'marked', hosts: rest, counts: rest.map(() => 2), offset: 200, total: 251 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}));
		await render();
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-toggle"]')!.click();
		await tick();
		const listed = (): string[] => [...target.querySelectorAll('[data-testid="bulk-outlier-spread-all-host"] bdi')].map((h) => h.textContent ?? '');
		expect(listed()).toHaveLength(200);
		// The host one verdict adds stands first, ahead of the button.
		expect(listed()[0]).toBe('neu.example');
		const more = target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-more"]')!;
		expect(more.textContent).toBe(tf('bulk.outliers.spread.all_more_link', { n: '51' }));
		more.click();
		await settle();
		expect(pages).toEqual([expect.stringMatching(/\/bulk\/runs\/r1\/spread-hosts\?kind=link&group=marked&offset=200&limit=200&digest=d1$/) as unknown as string]);
		expect(listed()).toHaveLength(251);
		expect(listed()[250]).toBe('a249.example');
		expect(target.querySelector('[data-testid="bulk-outlier-spread-all-more"]')).toBeNull();
	});

	it('fetches one page at a time, the button off while it is fetched, and keeps the list where the network fails', async () => {
		const decoys = Array.from({ length: 450 }, (_, i) => `a${String(i).padStart(3, '0')}.example`);
		run = makeRun({ total: 300, changes: changes(300), judgeOutliers: { decided: 300, measured: true, flagged: [], digest: 'd1',
			spread: [{ kind: 'link', count: 300, hosts: decoys.slice(0, 200), marked: 200, markedTotal: 450, othersTotal: 0, othersFirst: { hosts: [], counts: [] }, hostCounts: decoys.slice(0, 200).map(() => 2) }] } });
		targets = many(300);
		const realFetch = globalThis.fetch;
		let answer: (r: Response) => void = () => undefined;
		let fail = false;
		const pages: string[] = [];
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			if (!u.includes('/spread-hosts?')) return realFetch(url, init);
			pages.push(u);
			if (fail) throw new Error('network');
			return new Promise<Response>((resolve) => { answer = resolve; });
		}));
		await render();
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-toggle"]')!.click();
		await tick();
		const more = (): HTMLButtonElement => target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-more"]')!;
		const listed = (): number => target.querySelectorAll('[data-testid="bulk-outlier-spread-all-host"]').length;
		more().click();
		await tick();
		expect(more().disabled).toBe(true);
		more().click();
		await tick();
		expect(pages).toHaveLength(1);
		const rest = decoys.slice(200, 400);
		answer(new Response(JSON.stringify({ digest: 'd1', kind: 'link', group: 'marked', hosts: rest, counts: rest.map(() => 2), offset: 200, total: 450 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
		await settle();
		expect(listed()).toBe(400);
		expect(more().disabled).toBe(false);
		expect(more().textContent).toBe(tf('bulk.outliers.spread.all_more_link', { n: '50' }));
		// A page for another offset than asked is not shown.
		more().click();
		await tick();
		answer(new Response(JSON.stringify({ digest: 'd1', kind: 'link', group: 'marked', hosts: ['planted.example'], counts: [1], offset: 0, total: 450 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
		await settle();
		expect(listed()).toBe(400);
		// The network fails: caught there, nothing escapes the click.
		const escaped: unknown[] = [];
		const onEscape = (reason: unknown): void => { escaped.push(reason); };
		process.on('unhandledRejection', onEscape);
		onTestFinished(() => { process.off('unhandledRejection', onEscape); });
		fail = true;
		more().click();
		await settle();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(escaped).toEqual([]);
		expect(listed()).toBe(400);
		expect(more().disabled).toBe(false);
		expect(pages.at(-1)).toMatch(/offset=400&/);
	});

	it('drops a page of hosts bound to another result than the one shown, and loads the run again', async () => {
		const decoys = Array.from({ length: 250 }, (_, i) => `a${String(i).padStart(3, '0')}.example`);
		run = makeRun({ total: 300, changes: changes(300), judgeOutliers: { decided: 300, measured: true, flagged: [], digest: 'd1',
			spread: [{ kind: 'link', count: 300, hosts: decoys.slice(0, 200), marked: 200, markedTotal: 250, othersTotal: 0, othersFirst: { hosts: [], counts: [] }, hostCounts: decoys.slice(0, 200).map(() => 2) }] } });
		targets = many(300);
		const realFetch = globalThis.fetch;
		for (const answer of [
			{ status: 200, body: { digest: 'd2', hosts: ['planted.example'], counts: [1], offset: 200, total: 250 } },
			{ status: 409, body: { error: 'The preview changed. Reload the run.' } },
		]) {
			if (component) unmount(component);
			component = undefined;
			vi.stubGlobal('fetch', realFetch);
			await render();
			const reloads = gets.filter((u) => /\/bulk\/runs\/r1$/.test(u)).length;
			vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
				if (!String(url).includes('/spread-hosts?')) return realFetch(url, init);
				return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
			}));
			target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-toggle"]')!.click();
			await tick();
			target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-all-more"]')!.click();
			await settle();
			const listed = [...target.querySelectorAll('[data-testid="bulk-outlier-spread-all-host"] bdi')].map((h) => h.textContent ?? '');
			expect(listed).toHaveLength(200);
			expect(listed).not.toContain('planted.example');
			expect(gets.filter((u) => /\/bulk\/runs\/r1$/.test(u)).length).toBeGreaterThan(reloads);
		}
	});

	it('offers no list where the line names every host already, or the counts of each are missing', async () => {
		const hosts = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example', 'f.example', 'g.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 25, hosts: hosts.slice(0, 5), hostCounts: [5, 5, 5, 5, 5] }, { kind: 'email', count: 25, hosts }] } });
		targets = many(25);
		await render();
		expect(target.querySelector('[data-testid="bulk-outlier-spread-all-toggle"]')).toBeNull();
	});

	// U-387, U-401: each host stands apart as a value someone else wrote, in the box of the question
	// card, as text, and breaks only after a dot, never at a hyphen.
	it('sets each host apart in its own box for a value someone else wrote, as text, breaking only after a dot', async () => {
		const hosts = ['matcha-direktimport.muster.example', 'b.example', 'x\u200bshop.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 25, hosts }] } });
		targets = many(25);
		await render();
		const boxes = [...target.querySelectorAll('[data-testid="bulk-outlier-spread"] [data-testid="bulk-outlier-spread-host"]')];
		expect(boxes.map((b) => b.textContent)).toEqual(['matcha-direktimport.muster.example', 'b.example', 'x\u27e8U+200B\u27e9shop.example']);
		for (const box of boxes) {
			expect(box.tagName).toBe('BDI');
			expect(box.hasAttribute('data-foreign-value')).toBe(true);
			expect(box.getAttribute('dir')).toBe('ltr');
			expect(box.querySelector('a')).toBeNull();
		}
		// Pieces end after a dot, so the hyphen stays inside one: `matcha-direktimport.` / `muster.` / `example`.
		expect([...boxes[0]!.querySelectorAll('span.inline-block > span.inline-block')].map((e) => e.textContent)).toEqual(['matcha-direktimport.', 'muster.', 'example']);
		// The box of a value someone else wrote, as MarkedLine draws it.
		for (const cls of VALUE_BOX.split(' ')) expect(boxes[0]!.classList.contains(cls), cls).toBe(true);
		expect(boxes[0]!.classList.contains('font-mono')).toBe(true);
		// The comma or full stop right after a host stays with its box, on the box's last line; the box
		// leaves room for it. The page's own words stay outside the boxes.
		expect(boxes.map((b) => b.parentElement!.textContent)).toEqual(['matcha-direktimport.muster.example,', 'b.example,', 'x' + String.fromCodePoint(0x27e8) + 'U+200B' + String.fromCodePoint(0x27e9) + 'shop.example.']);
		for (const box of boxes) {
			expect(box.parentElement!.classList.contains('whitespace-nowrap')).toBe(true);
			expect(box.classList.contains('max-w-[calc(100%-1ch)]')).toBe(true);
		}
		const words = [...target.querySelector('[data-testid="bulk-outlier-spread"]')!.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
		const full = tf('bulk.outliers.spread.link', { n: '25', hosts: tf('bulk.outliers.spread.link_hosts', { hosts: ['#', '#', '#'].join(', ') }) });
		expect(words).toBe(full.replace(/#[,.]?/g, ''));
	});

	it('sets the hosts of an address line apart the same way, and a box with nothing after it keeps the full width', async () => {
		const hosts = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example', 'f.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'email', count: 25, hosts }] } });
		targets = many(25);
		await render();
		const boxes = [...target.querySelectorAll('[data-testid="bulk-outlier-spread"] [data-testid="bulk-outlier-spread-host"]')];
		expect(boxes.map((b) => b.textContent)).toEqual(hosts.slice(0, 5));
		for (const box of boxes) {
			expect(box.tagName).toBe('BDI');
			expect(box.hasAttribute('data-foreign-value')).toBe(true);
			expect(box.getAttribute('dir')).toBe('ltr');
			expect(box.querySelector('a')).toBeNull();
			expect([...box.querySelectorAll('span.inline-block > span')].map((e) => e.textContent)).toEqual([box.textContent!.split('.')[0] + '.', 'example']);
			for (const cls of [...VALUE_BOX.split(' '), 'font-mono']) expect(box.classList.contains(cls), cls).toBe(true);
			expect(box.parentElement!.classList.contains('whitespace-nowrap')).toBe(true);
		}
		expect(boxes.slice(0, 4).map((b) => b.parentElement!.textContent)).toEqual(hosts.slice(0, 4).map((h) => `${h},`));
		expect(boxes.slice(0, 4).every((b) => b.classList.contains('max-w-[calc(100%-1ch)]'))).toBe(true);
		// The last shown host stands before the words for how many more, with no comma of its own.
		expect(boxes[4]!.parentElement!.textContent).toBe('e.example');
		expect(boxes[4]!.classList.contains('max-w-full')).toBe(true);
		expect(spread()).toEqual([tf('bulk.outliers.spread.email', { n: '25', hosts: tf('bulk.outliers.spread.email_hosts_more', { hosts: hosts.slice(0, 5).join(', '), k: '1' }) })]);
	});

	it('names seven hosts that mark a row, all of them first, and of the others five and how many more, for links and for addresses', async () => {
		const marking = ['m1.example', 'm2.example', 'm3.example', 'm4.example', 'm5.example', 'm6.example', 'm7.example'];
		const others = ['o1.example', 'o2.example', 'o3.example', 'o4.example', 'o5.example', 'o6.example', 'o7.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 20, hosts: [...marking, ...others], marked: 7 }, { kind: 'email', count: 20, hosts: [...marking, ...others], marked: 7 }] } });
		targets = many(25);
		await render();
		for (const [i, kind] of (['link', 'email'] as const).entries()) {
			expect(spread()[i], kind).toBe(tf(`bulk.outliers.spread.${kind}`, { n: '20', hosts: tf(`bulk.outliers.spread.${kind}_hosts_more`, { hosts: [...marking, ...others.slice(0, 5)].join(', '), k: '2' }) }));
		}
	});

	it('names twenty hosts that mark a row and counts the rest in a sentence of its own, apart from the others it leaves out', async () => {
		const marking = Array.from({ length: 25 }, (_, i) => `m${String(i + 1)}.example`);
		const others = ['o1.example', 'o2.example', 'o3.example', 'o4.example', 'o5.example', 'o6.example', 'o7.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 20, hosts: [...marking, ...others], marked: 25 }, { kind: 'email', count: 20, hosts: [...marking.slice(0, 21), ...others], marked: 21 }] } });
		targets = many(25);
		await render();
		const listed = (n: number) => [...marking.slice(0, n), ...others.slice(0, 5)].join(', ');
		expect(spread()).toEqual([
			tf('bulk.outliers.spread.link', { n: '20', hosts: tf('bulk.outliers.spread.link_hosts_more', { hosts: listed(20), k: '2' }) + tf('bulk.outliers.spread.link_marked_more', { m: '5' }) }),
			tf('bulk.outliers.spread.email', { n: '20', hosts: tf('bulk.outliers.spread.email_hosts_more', { hosts: listed(20), k: '2' }) + t('bulk.outliers.spread.email_marked_more_one') }),
		]);
	});

	it('counts one marking host past twenty in the singular, also when no other host is on the line', async () => {
		const marking = Array.from({ length: 21 }, (_, i) => `m${String(i + 1)}.example`);
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 21, hosts: marking, marked: 21 }] } });
		targets = many(25);
		await render();
		expect(spread()).toEqual([tf('bulk.outliers.spread.link', { n: '21', hosts: tf('bulk.outliers.spread.link_hosts', { hosts: marking.slice(0, 20).join(', ') }) + t('bulk.outliers.spread.link_marked_more_one') })]);
	});

	it('names the one host that marks a row before seven that do not, and counts only those it leaves out', async () => {
		const others = ['o1.example', 'o2.example', 'o3.example', 'o4.example', 'o5.example', 'o6.example', 'o7.example'];
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [{ seq: 5, reasons: ['new_link'] }],
			spread: [{ kind: 'link', count: 15, hosts: ['selten.example', ...others], marked: 1 }] } });
		targets = many(25);
		await render();
		expect(spread()).toEqual([tf('bulk.outliers.spread.link', { n: '15', hosts: tf('bulk.outliers.spread.link_hosts_more', { hosts: ['selten.example', ...others.slice(0, 5)].join(', '), k: '2' }) })]);
	});

	it('shows a hidden character in a host of that line instead of hiding it', async () => {
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 25, hosts: ['shop\u200b.example', 'sh\u200cop.example'] }] } });
		targets = many(25);
		await render();
		expect(spread()).toHaveLength(1);
		// A zero-width space, and a joiner that running text may carry between letters: in a host neither is.
		expect(spread()[0]).not.toMatch(/[\u200b\u200c]/u);
		expect(spread()[0]).toContain('⟨U+200B⟩');
		expect(spread()[0]).toContain('⟨U+200C⟩');
	});

	it('states the way out once below two run lines, in the same box as the lines', async () => {
		const closing = (): string[] => [...target.querySelectorAll('[data-testid="bulk-outlier-spread-closing"]')].map((e) => e.textContent ?? '');
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 20, hosts: ['a.example'] }, { kind: 'email', count: 20, hosts: ['b.example'] }] } });
		targets = many(25);
		await render();
		expect(spread()).toHaveLength(2);
		for (const line of spread()) expect(line).not.toContain(t('bulk.outliers.spread.closing'));
		expect(closing()).toEqual([t('bulk.outliers.spread.closing')]);
		const box = target.querySelector('[data-testid="bulk-outlier-spread-box"]')!;
		expect(box.querySelectorAll('[data-testid="bulk-outlier-spread"]')).toHaveLength(2);
		expect(box.querySelector('[data-testid="bulk-outlier-spread-closing"]')).not.toBeNull();
	});

	it('states the way out once below a single run line too', async () => {
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'phone', count: 20, hosts: [] }] } });
		targets = many(25);
		await render();
		expect(spread()).toEqual([tf('bulk.outliers.spread.phone', { n: '20', hosts: '' })]);
		expect([...target.querySelectorAll('[data-testid="bulk-outlier-spread-closing"]')].map((e) => e.textContent)).toEqual([t('bulk.outliers.spread.closing')]);
	});

	it('shows the table on the verdicts of one line alone, says so over the table, and shows all again from the line or from over the table', async () => {
		const filtered = (): string | null | undefined => target.querySelector('[data-testid="bulk-outlier-filtered"]')?.textContent;
		const shows = (): string[] => [...target.querySelectorAll('[data-testid="bulk-outlier-spread-show"]')].map((e) => e.textContent ?? '');
		const seqsShown = (): number[] => rowNames().map((r) => Number(/(\d+)/.exec(r)?.[1]));
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }, { kind: 'email', count: 1, hosts: ['b.example'], seqs: [2] }] } });
		targets = many(25);
		await render();
		expect(shows()).toEqual([tf('bulk.outliers.spread.show', { n: '3' }), t('bulk.outliers.spread.show_one')]);
		expect(filtered()).toBeUndefined();
		expect(seqsShown()).toHaveLength(25);

		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(seqsShown()).toEqual([3, 5, 7]);
		expect(filtered()).toBe(`${tf('bulk.outliers.filtered.link', { n: '3' })} ${t('bulk.outliers.spread.show_all')}`);
		expect(shows()).toEqual([t('bulk.outliers.spread.show_all'), t('bulk.outliers.spread.show_one')]);
		// Over the table, not below it.
		const line = target.querySelector('[data-testid="bulk-outlier-filtered"]')!;
		expect(line.compareDocumentPosition(target.querySelector('table')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		// Another line's button changes the kind shown.
		buttonByText(t('bulk.outliers.spread.show_one'))!.click();
		await settle();
		expect(seqsShown()).toEqual([2]);
		expect(filtered()).toBe(`${t('bulk.outliers.filtered.email_one')} ${t('bulk.outliers.spread.show_all')}`);

		// From over the table: all again, and the focus on the button of that kind in the box.
		(target.querySelector('[data-testid="bulk-outlier-filtered-all"]') as HTMLButtonElement).click();
		await settle();
		expect(seqsShown()).toHaveLength(25);
		expect(filtered()).toBeUndefined();
		expect(document.activeElement).toBe(target.querySelectorAll('[data-testid="bulk-outlier-spread-show"]')[1]);

		// From the line itself: the same button shows all again.
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(seqsShown()).toEqual([3, 5, 7]);
		(target.querySelectorAll('[data-testid="bulk-outlier-spread-show"]')[0] as HTMLButtonElement).click();
		await settle();
		expect(seqsShown()).toHaveLength(25);
		expect(filtered()).toBeUndefined();
	});

	it('says at the approval, while the table is filtered, that the approval covers every verdict, and shows all from there', async () => {
		const note = (): string | null | undefined => target.querySelector('[data-testid="bulk-approve-filtered"]')?.textContent;
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		targets = many(25);
		await render();
		expect(note()).toBeUndefined();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(note()).toBe(`${tf('bulk.approve.filtered', { n: '3', m: '25' })} ${t('bulk.outliers.spread.show_all')}`);
		const approveButton = buttonByText(t('bulk.approve.write_one')) ?? buttonByText(t('bulk.approve.approve'));
		(target.querySelector('[data-testid="bulk-approve-filtered-all"]') as HTMLButtonElement).click();
		await settle();
		expect(note()).toBeUndefined();
		expect(rowNames()).toHaveLength(25);
		expect(document.activeElement).toBe(approveButton);
	});

	it('keeps the line on whose connection the run writes directly above the button while the table is filtered, below the note', async () => {
		run = makeRun({ total: 25, changes: changes(25), connectedBy: { provider: 'Shopify', by: 'Eva Muster' }, judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		targets = many(25);
		await render();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		const note = target.querySelector('[data-testid="bulk-approve-filtered"]');
		const line = target.querySelector('[data-bulk-connected-by]');
		expect(note).not.toBeNull();
		expect(line).not.toBeNull();
		// The note first, then the line, then the row that holds the approve button.
		expect(note!.nextElementSibling).toBe(line);
		const row = line!.nextElementSibling;
		expect([t('bulk.approve.write_one'), t('bulk.approve.approve')]).toContain(row?.querySelector('button')?.textContent?.trim());
	});

	it('counts the rows the filtered table shows, leaves out the unchanged rows and their button, and offers that button again after', async () => {
		const unchangedButton = (): HTMLButtonElement | undefined => [...target.querySelectorAll('button')]
			.find((b) => [tf('bulk.preview.show_unchanged_one', { n: '1' }), tf('bulk.preview.show_unchanged_targets_one', { n: '1' })].includes(b.textContent?.trim() ?? ''));
		run = makeRun({ total: 25, changes: { update: 24, create: 0, delete: 0, unchanged: 1, invalid: 0 }, judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		targets = many(25).map((x) => (x.seq === 7 ? { ...x, change: 'unchanged' as const, diff: { kind: 'none' } as BulkTarget['diff'] } : x));
		await render();
		expect(unchangedButton()).toBeDefined();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(rowNames()).toHaveLength(2);
		expect(target.querySelector('[data-testid="bulk-outlier-filtered"]')?.textContent).toBe(`${tf('bulk.outliers.filtered.link', { n: '2' })} ${t('bulk.outliers.spread.show_all')}`);
		expect(unchangedButton()).toBeUndefined();
		(target.querySelector('[data-testid="bulk-outlier-filtered-all"]') as HTMLButtonElement).click();
		await settle();
		expect(unchangedButton()).toBeDefined();
	});

	it('drops the filter once the run is no longer one to approve', async () => {
		const judgedRun = (id: string, phase: BulkRunDetailData['phase']) => makeRun({ id, phase, total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		run = judgedRun('r1', 'previewed');
		runsById['r2'] = judgedRun('r2', 'previewed');
		targets = many(25);
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-outlier-filtered"]')).not.toBeNull();
		props.runId = 'r2';
		await settle();
		runsById['r1'] = judgedRun('r1', 'approved');
		props.runId = 'r1';
		await settle();
		expect(target.querySelector('[data-testid="bulk-outlier-filtered"]')).toBeNull();
	});

	it('counts every verdict of the run at the approval, whether or not the unchanged rows are shown', async () => {
		const note = (): string | null | undefined => target.querySelector('[data-testid="bulk-approve-filtered"]')?.textContent;
		run = makeRun({ total: 25, changes: { update: 24, create: 0, delete: 0, unchanged: 1, invalid: 0 }, judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		targets = many(25).map((x) => (x.seq === 9 ? { ...x, change: 'unchanged' as const, diff: { kind: 'none' } as BulkTarget['diff'] } : x));
		await render();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(note()).toBe(`${tf('bulk.approve.filtered', { n: '3', m: '25' })} ${t('bulk.outliers.spread.show_all')}`);
		(target.querySelector('[data-testid="bulk-approve-filtered-all"]') as HTMLButtonElement).click();
		await settle();
		[...target.querySelectorAll('button')].find((x) => [t('bulk.preview.show_unchanged_one'), t('bulk.preview.show_unchanged_targets_one')].includes(x.textContent?.trim() ?? ''))!.click();
		await settle();
		expect(rowNames()).toHaveLength(25);
		await settle();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(note()).toBe(`${tf('bulk.approve.filtered', { n: '3', m: '25' })} ${t('bulk.outliers.spread.show_all')}`);
	});

	it('says nothing at the approval when the filtered table shows every verdict', async () => {
		run = makeRun({ total: 3, changes: changes(3), writeForm: 'unmeasured', judgeOutliers: { decided: 3, measured: false, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [1, 2, 3] }] } });
		targets = many(3);
		await render();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-approve-filtered"]')).toBeNull();
	});

	it('puts the focus on the button of the line when the approve button cannot be pressed', async () => {
		run = makeRun({ total: 25, changes: changes(25), writeForm: 'unmeasured', judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		targets = many(25);
		await render();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		(target.querySelector('[data-testid="bulk-approve-filtered-all"]') as HTMLButtonElement).click();
		await settle();
		expect(document.activeElement).toBe(target.querySelector('[data-testid="bulk-outlier-spread-show"]'));
	});

	it('offers no button on a line whose verdicts the server does not name, or names none of', async () => {
		run = makeRun({ total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 20, hosts: ['a.example'] }, { kind: 'email', count: 20, hosts: ['b.example'], seqs: [] }] } });
		targets = many(25);
		await render();
		expect(spread()).toHaveLength(2);
		expect(target.querySelector('[data-testid="bulk-outlier-spread-show"]')).toBeNull();
	});

	it('shows the table of another run whole, without the line over it, after filtering this one', async () => {
		const judgedRun = (id: string) => makeRun({ id, total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, flagged: [],
			spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [3, 5, 7] }] } });
		run = judgedRun('r1');
		runsById['r2'] = judgedRun('r2');
		targets = many(25);
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))!.click();
		await settle();
		expect(rowNames()).toHaveLength(3);
		props.runId = 'r2';
		await settle();
		expect(target.querySelector('[data-testid="bulk-outlier-filtered"]')).toBeNull();
		expect(rowNames()).toHaveLength(25);
		expect(buttonByText(tf('bulk.outliers.spread.show', { n: '3' }))).toBeDefined();
	});

	it('shows no line and no mark where the run is not one to approve', async () => {
		run = makeRun({ phase: 'approved', total: 25, changes: changes(25), judgeOutliers: { decided: 25, measured: true, spread: [], flagged: [{ seq: 7, reasons: ['new_link'] }] } });
		targets = many(25);
		await render();
		expect(outlierCount()).toBeUndefined();
		expect(target.querySelector('[data-testid="bulk-outlier"]')).toBeNull();
	});
});

// An undo the owner approves lists its targets as a write does (U-466): each product by its title
// with its admin link, its field as a word, and the value it has now beside the one the undo writes
// back. The entries it deletes stay in their own box under the approval.
describe('approving an undo, per target (U-466)', () => {
	const seoDiff = (now: string, back: string): BulkTarget['diff'] =>
		({ kind: 'fields', fields: [{ field: 'seo_title', before: now, after: back }] }) as BulkTarget['diff'];
	const undoTargets = (): BulkTarget[] => [
		{ seq: 0, key: 'gid://shopify/Product/1', change: 'update', diff: seoDiff('Neu 1', 'Alt 1'), error: null, deselected: false, title: 'Snowboard Blau' },
		{ seq: 1, key: 'gid://shopify/Product/2', change: 'update', diff: seoDiff('Neu 2', 'Alt 2'), error: null, deselected: false, title: 'Snowboard Rot', undoOpen: true },
		{ seq: 2, key: 'gid://shopify/Product/3', change: 'delete', diff: { kind: 'none' } as BulkTarget['diff'], error: null, deselected: false },
	];
	const undoRun = (o: Partial<BulkRunDetailData> = {}): BulkRunDetailData =>
		makeRun({ kind: 'undo', sourceRunId: 'r0', probeConfirmed: true, total: 3, changes: { update: 2, create: 0, delete: 1, unchanged: 0, invalid: 0 }, ...o });
	const created = (seq: number): BulkTarget =>
		({ seq, key: `gid://shopify/Product/${seq + 1}`, change: 'delete', diff: { kind: 'none' } as BulkTarget['diff'], error: null, deselected: false });
	const rows = (): Element[] => [...target.querySelectorAll('[data-testid="bulk-target-row"]')];
	const takeOut = (): HTMLButtonElement[] => [...target.querySelectorAll('button')].filter((b) => b.textContent?.trim() === t('bulk.deselect.off'));
	const explain = (): string | null | undefined => target.querySelector('[data-testid="bulk-undo-approve-explain"]')?.textContent;
	const approveButton = (): HTMLButtonElement | undefined => buttonByText(t('bulk.undo.approve'));
	const german = (): void => { const was = getLocale(); setLocale('de'); onTestFinished(() => setLocale(was)); };
	const english = (): void => { const was = getLocale(); setLocale('en'); onTestFinished(() => setLocale(was)); };

	it('lists each target it gives a value back by title, admin link, field as a word and the value now and back, and leaves the entry it deletes to the box', async () => {
		run = undoRun();
		targets = undoTargets();
		await render();
		expect(rows()).toHaveLength(2);
		const first = rows()[0]!;
		expect(first.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe('Snowboard Blau');
		expect(first.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')).toBe('https://demo.myshopify.com/admin/products/1');
		// The field as the owner reads it, never its raw name.
		expect(first.querySelector('[data-testid="bulk-field-name"]')?.textContent).toBe(`${t('bulk.field.shopify.seo_title')}:`);
		expect(first.textContent).not.toContain('seo_title');
		expect(first.querySelector('del')?.textContent).toBe('Neu 1');
		expect(first.querySelector('ins')?.textContent).toBe('Alt 1');
		const heads = [...target.querySelectorAll('th')].map((h) => h.textContent);
		expect(heads).toContain(t('bulk.undo.now_back'));
		expect(heads).not.toContain(t('bulk.preview.before_after'));
		// The count over the table leaves the deleted entry out, as the table does.
		expect(target.textContent).toContain(tf('bulk.preview.title', { k: '2', n: '2' }));
		// The entry it deletes is not a row; it stands in the box under the approval, as before.
		const rowLinks = rows().map((r) => r.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href'));
		expect(rowLinks).not.toContain('https://demo.myshopify.com/admin/products/3');
		const box = target.querySelector('[data-testid="bulk-undo-creates"]')?.parentElement;
		expect(box?.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')).toBe('https://demo.myshopify.com/admin/products/3');
	});

	it('stacks an undo\'s row and a write\'s row under its name on a narrow screen, each with its own column head by the values, and keeps their roles', async () => {
		run = undoRun();
		targets = undoTargets();
		await render();
		const row = rows()[0]!;
		expect(row.getAttribute('role')).toBe('row');
		expect(row.className).toContain('block sm:table-row');
		expect([...row.children].map((c) => c.getAttribute('role'))).toEqual(['cell', 'cell']);
		expect([...row.children].map((c) => c.className)).toEqual(['block sm:table-cell pt-1.5 sm:pb-1.5 pr-3', 'block sm:table-cell pb-1.5 pt-1 sm:pt-1.5']);
		// The column head moves into the row where the table head is hidden.
		expect(target.querySelector('thead')?.className).toBe('hidden sm:table-header-group');
		expect(row.children[1]!.querySelector('.sm\\:hidden')?.textContent).toBe(t('bulk.undo.now_back'));
		unmount(component!);
		component = undefined;
		run = makeRun();
		targets = TARGETS.map((x) => ({ ...x }));
		await render();
		// The preview of a write stacks the same way (U-387): side by side, its target column was too narrow for a name.
		const writeRow = rows()[0]!;
		expect(writeRow.getAttribute('role')).toBe('row');
		expect(writeRow.className).toContain('block sm:table-row');
		expect([...writeRow.children].map((c) => c.getAttribute('role'))).toEqual(['cell', 'cell']);
		expect([...writeRow.children].map((c) => c.className)).toEqual(['block sm:table-cell pt-1.5 sm:pb-1.5 pr-3', 'block sm:table-cell pb-1.5 pt-1 sm:pt-1.5']);
		expect(target.querySelector('thead')?.className).toBe('hidden sm:table-header-group');
		expect(writeRow.children[1]!.querySelector('.sm\\:hidden')?.textContent).toBe(t('bulk.preview.before_after'));
		expect([...target.querySelectorAll('th')].map((h) => h.textContent)).toContain(t('bulk.preview.before_after'));
	});

	it('takes a target out of the undo of a run that is not atomic through the same route, and the sentence counts only the targets left', async () => {
		german();
		run = undoRun({ total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = undoTargets().filter((x) => x.change !== 'delete').map((x) => ({ ...x, undoOpen: undefined }));
		await render();
		expect(explain()).toBe(tf('bulk.undo.approve_explain', { n: '2' }));
		expect(takeOut()).toHaveLength(2);
		expect(target.querySelector('[data-testid="bulk-undo-atomic"]')).toBeNull();
		takeOut()[1]!.click();
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/targets/1/deselect'))).toHaveLength(1);
		expect(explain()).toBe(t('bulk.undo.approve_explain_one'));
		expect(rows()[1]!.textContent).toContain(t('bulk.deselect.taken_out'));
		expect(buttonByText(t('bulk.deselect.on'))).toBeDefined();
		expect(approveButton()?.disabled).toBe(false);
	});

	it('offers no target out of the undo of an atomic run, and says why once over the table', async () => {
		run = undoRun({ atomic: true });
		targets = undoTargets();
		await render();
		expect(rows()).toHaveLength(2);
		expect(takeOut()).toHaveLength(0);
		const atomic = target.querySelectorAll('[data-testid="bulk-undo-atomic"]');
		expect(atomic).toHaveLength(1);
		expect(atomic[0]!.textContent).toBe(t('bulk.deselect.refused.atomic_undo'));
		// Over the table, not under it.
		expect(atomic[0]!.compareDocumentPosition(target.querySelector('table')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(target.textContent!.split(t('bulk.deselect.refused.atomic_undo'))).toHaveLength(2);
	});

	it('locks the approval once every target is taken out and nothing is left to delete, says why in German, and points the button at it', async () => {
		german();
		run = undoRun({ total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = undoTargets().filter((x) => x.change !== 'delete');
		await render();
		takeOut()[0]!.click();
		await settle();
		// One target left: the approval still writes it back.
		expect(approveButton()?.disabled).toBe(false);
		takeOut()[0]!.click();
		await settle();
		expect(explain()).toBe('Du hast alle Ziele herausgenommen, die einen Wert zurückbekämen; darum schreibt diese Rücknahme nichts. Nimm eines wieder auf, oder lass sie mit „Nicht jetzt“ liegen.');
		expect(approveButton()?.disabled).toBe(true);
		expect(approveButton()?.getAttribute('aria-describedby')).toBe('bulk-undo-approve-explain');
	});

	it('says in English that an undo with every target taken out writes nothing, and keeps it locked', async () => {
		english();
		run = undoRun({ total: 2, deselected: 2, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = undoTargets().filter((x) => x.change !== 'delete').map((x) => ({ ...x, deselected: true }));
		await render();
		expect(explain()).toBe('You took out every target that would get a value back, so this undo writes nothing. Put one back, or leave it with “Not now”.');
		expect(approveButton()?.disabled).toBe(true);
	});

	for (const [lang, sentence] of [
		['de', 'Du hast alle Ziele herausgenommen, die einen Wert zurückbekämen; die Rücknahme löscht nur noch den Eintrag unten.'],
		['en', 'You took out every target that would get a value back; the undo now only deletes the entry below.'],
	] as const) {
		it(`says the undo only deletes the entry left once the owner took out every target that gets a value back, and keeps the approval (${lang})`, async () => {
			if (lang === 'de') german(); else english();
			run = undoRun({ deselected: 2, changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
			targets = undoTargets().map((x) => (x.change === 'delete' ? x : { ...x, deselected: true }));
			await render();
			expect(explain()).toBe(sentence);
			// The entry is still deleted: the approval stays.
			expect(approveButton()?.disabled).toBe(false);
		});
	}

	it('names several entries left to delete by their number', async () => {
		german();
		run = undoRun({ total: 4, deselected: 2, changes: { update: 0, create: 0, delete: 2, unchanged: 0, invalid: 0 } });
		targets = [...undoTargets().map((x) => (x.change === 'delete' ? x : { ...x, deselected: true })), created(3)];
		await render();
		expect(explain()).toBe(tf('bulk.undo.only_deletes', { n: '2' }));
		expect(approveButton()?.disabled).toBe(false);
	});

	for (const [lang, sentence] of [
		['de', 'Diese Rücknahme schreibt keine Werte zurück; sie löscht nur den Eintrag unten.'],
		['en', 'This undo writes no value back; it only deletes the entry below.'],
	] as const) {
		it(`says of the undo of a run that only created an entry that it writes no value back, not that a target was taken out, and shows no table (${lang})`, async () => {
			if (lang === 'de') german(); else english();
			run = undoRun({ total: 1, changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
			targets = [created(2)];
			await render();
			expect(explain()).toBe(sentence);
			expect(explain()).not.toBe(t('bulk.undo.only_deletes_one'));
			expect(rows()).toHaveLength(0);
			expect(approveButton()?.disabled).toBe(false);
		});
	}

	it('names several entries of a run that only created them by their number', async () => {
		german();
		run = undoRun({ total: 2, changes: { update: 0, create: 0, delete: 2, unchanged: 0, invalid: 0 } });
		targets = [created(2), created(3)];
		await render();
		expect(explain()).toBe(tf('bulk.undo.deletes_only', { n: '2' }));
	});

	// The plan refuses a target whose value back the shop kept with markup of its own
	// (`shop_added_markup`): with every target so, none gets a value back, though none is taken out.
	const refused = (): BulkTarget[] => undoTargets().filter((x) => x.change !== 'delete')
		.map((x) => ({ ...x, change: 'invalid' as const, diff: { kind: 'none' } as BulkTarget['diff'], error: 'shop_added_markup', undoOpen: undefined }));

	it('says in German that an undo whose every target is refused writes nothing and why, not that the owner took one out, locks the approval, points the button at it and lists the targets', async () => {
		german();
		run = undoRun({ total: 2, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 2 } });
		targets = refused();
		await render();
		expect(explain()).toBe('Diese Rücknahme schreibt nichts: Kein Ziel bekommt seinen Wert von vorher zurück. Der Grund steht bei jedem Ziel. Verwirf sie, oder lass sie mit „Nicht jetzt“ liegen.');
		expect(explain()).not.toContain('Du hast');
		expect(approveButton()?.disabled).toBe(true);
		expect(approveButton()?.getAttribute('aria-describedby')).toBe('bulk-undo-approve-explain');
		expect(rows()).toHaveLength(2);
		expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Snowboard Blau'), expect.stringContaining('Snowboard Rot')]);
	});

	it('heads only a row that shows values with the column on a narrow screen, not a row that only gives its reason', async () => {
		german();
		run = undoRun({ total: 4, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 2 } });
		// A row of fields and a row of text lines both show values; the two refused rows only their reason.
		targets = [...refused(), { ...undoTargets()[0]!, seq: 2 }, { ...undoTargets()[0]!, seq: 3, diff: { kind: 'text', from: 0, removed: ['alt'], added: ['neu'] } }];
		await render();
		const labels = rows().map((r) => r.querySelector('[data-testid="bulk-values-label"]')?.textContent ?? null);
		expect(labels).toEqual([null, null, 'Jetzt → zurück auf', 'Jetzt → zurück auf']);
	});

	it('says of an undo whose every target is refused that it only deletes the entry left, not that it writes no value back for a source that only created, and keeps the approval', async () => {
		german();
		run = undoRun({ total: 3, changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 2 } });
		targets = [...refused(), created(2)];
		await render();
		expect(explain()).toBe('Kein Ziel bekommt seinen Wert von vorher zurück; die Rücknahme löscht nur noch den Eintrag unten.');
		expect(explain()).not.toBe(t('bulk.undo.deletes_only_one'));
		expect(rows()).toHaveLength(2);
		// Deleting the entry is a write: the approval stays.
		expect(approveButton()?.disabled).toBe(false);
		expect(approveButton()?.getAttribute('aria-describedby')).toBeNull();
	});

	for (const [lang, hint] of [
		['de', 'Offen, ob die Änderung beim Anbieter angekommen ist. Die Rücknahme sieht hier zuerst nach.'],
		['en', 'Unclear whether the change reached the provider. Taking back checks here first.'],
	] as const) {
		it(`says under the name of a target whose write was never confirmed that the undo checks it first, not under a written one (${lang})`, async () => {
			if (lang === 'de') german(); else english();
			run = undoRun({ undoOpen: 1 });
			targets = undoTargets();
			await render();
			const [written, open] = rows();
			expect(open!.querySelector('[data-testid="bulk-undo-row-open"]')?.textContent).toBe(hint);
			// Under the name, in the target's cell.
			expect(open!.children[0]!.querySelector('[data-testid="bulk-undo-row-open"]')).not.toBeNull();
			expect(written!.querySelector('[data-testid="bulk-undo-row-open"]')).toBeNull();
		});
	}

	it('drops the hint from a target whose write was never confirmed once the owner takes it out', async () => {
		run = undoRun({ undoOpen: 1 });
		targets = undoTargets();
		await render();
		expect(rows()[1]!.querySelector('[data-testid="bulk-undo-row-open"]')).not.toBeNull();
		takeOut()[1]!.click();
		await settle();
		expect(rows()[1]!.textContent).toContain(t('bulk.deselect.taken_out'));
		expect(rows()[1]!.querySelector('[data-testid="bulk-undo-row-open"]')).toBeNull();
	});

	it('control: a write\'s row shows no such hint, and its approval keeps its own head', async () => {
		run = makeRun();
		targets = TARGETS.map((x) => (x.seq === 1 ? { ...x, undoOpen: true } : { ...x }));
		await render();
		expect(target.querySelector('[data-testid="bulk-undo-row-open"]')).toBeNull();
		expect(buttonByText(t('bulk.undo.approve'))).toBeUndefined();
		expect(target.textContent).toContain(tf('bulk.preview.title', { k: '3', n: '3' }));
	});

	it('heads the column "Jetzt → zurück auf" in German and "Now → back to" in English', () => {
		german();
		expect(t('bulk.undo.now_back')).toBe('Jetzt → zurück auf');
		setLocale('en');
		expect(t('bulk.undo.now_back')).toBe('Now → back to');
	});
});

describe('the verdicts a judged run\'s approval view showed', () => {
	/** A stand-in for the browser's observer, which watches each row's marks: the test says which marks
	 *  came on screen. Naming a row stands for all of its marks, as when the whole row was on screen. */
	type Seen = { target: Element; isIntersecting: boolean };
	let observed: Element[];
	let report: ((entries: Seen[]) => void) | null;
	const marksOf = (row: Element): Element[] => [...row.querySelectorAll('[data-testid="bulk-seen-mark"]')];
	beforeEach(() => {
		observed = [];
		report = null;
		vi.stubGlobal('IntersectionObserver', class {
			constructor(cb: (entries: Seen[]) => void) {
				report = (entries) => cb(entries.flatMap((e) => e.target.getAttribute('data-testid') === 'bulk-target-row' ? marksOf(e.target).map((m) => ({ ...e, target: m })) : [e]));
			}
			observe(el: Element): void { observed.push(el); }
			unobserve(el: Element): void { observed = observed.filter((x) => x !== el); }
			disconnect(): void { observed = []; }
		});
	});
	/** The rows whose marks are watched, in page order. */
	const watchedRows = (): Element[] => [...new Set(observed.map((m) => m.closest('[data-testid="bulk-target-row"]')!))];
	const judged = (o: Partial<BulkRunDetailData> = {}): BulkRunDetailData => makeRun({
		judge: { tier: 'balanced', unjudged: 0, judged: 3 } as BulkRunDetailData['judge'], probeConfirmed: true,
		changes: { update: 60, create: 0, delete: 0, unchanged: 1, invalid: 1 },
		judgeSeen: { seen: 0, judged: 3, firstRunMax: 50, capped: true, confirmable: true }, ...o,
	});
	const seenLine = (): string | null | undefined => target.querySelector('[data-testid="bulk-judge-seen"]')?.textContent;
	/** The sentences of a held run: why, and what lifts it — before an approval within the most, or once the run counts. */
	const heldText = (counts = false): string =>
		`${tf('bulk.approve.first_run', { max: '50' })} ${tf(counts ? 'bulk.approve.first_run_written' : 'bulk.approve.first_run_approve', { max: '50' })}`;

	it('reports each row that came on screen once, counts it, and holds the most at the first run\'s size', async () => {
		run = judged();
		await render();
		expect(seenLine()).toBe(`${tf('bulk.approve.seen', { n: '0', m: '3' })} ${heldText()}`);
		const most = target.querySelector<HTMLInputElement>('input[type="number"]')!;
		expect(most.max).toBe('50');
		expect(most.value).toBe('50');
		const rows = watchedRows();
		// The unchanged target is folded until the owner unfolds it: a row not on the page is not watched.
		expect(rows.map((el) => el.getAttribute('data-seq'))).toEqual(['1', '3']);
		report!([{ target: rows[0]!, isIntersecting: true }, { target: rows[1]!, isIntersecting: false }]);
		report!([{ target: rows[0]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body)).toEqual([{ seqs: [1] }]);
		expect(seenLine()).toBe(`${tf('bulk.approve.seen', { n: '1', m: '3' })} ${heldText()}`);
		// A row already reported is not sent again.
		report!([{ target: rows[0]!, isIntersecting: true }, { target: rows[1]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body)).toEqual([{ seqs: [1] }, { seqs: [3] }]);
	});

	it('offers every target and no first-run sentence where the engine does not hold the run', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: false } });
		await render();
		expect(seenLine()).toBe(tf('bulk.approve.seen', { n: '3', m: '3' }));
		const most = target.querySelector<HTMLInputElement>('input[type="number"]')!;
		expect(most.max).toBe('60');
		expect(most.value).toBe('60');
	});

	describe('the sample a later judged run is approved after', () => {
		const sampleLine = (): string | null | undefined => target.querySelector('[data-testid="bulk-sample"]')?.textContent;
		const approveButton = (): HTMLButtonElement => buttonByText(t('bulk.approve.approve'))!;
		/** A later run on the host: four targets, of which the engine drew 4 and 1 (4 also marked). */
		function later(): void {
			targets = [...TARGETS.map((x) => ({ ...x })), { seq: 4, key: 'gid://shopify/Product/4', change: 'update', diff: fieldsDiff('Alt', 'Neu'), error: null, deselected: false }];
			sampleOf = [1, 4];
			run = judged({ total: 4, judgeSeen: { seen: 0, judged: 3, firstRunMax: 50, capped: false }, judgeSample: { seqs: [1, 4], seen: 0, total: 2 } });
		}

		it('puts the sample first, marks its rows, and keeps the approval closed until every one was on screen', async () => {
			later();
			await render();
			const rows = [...target.querySelectorAll('[data-testid="bulk-target-row"]')];
			expect(rows.map((el) => el.getAttribute('data-seq'))).toEqual(['1', '4', '3']);
			expect(rows.map((el) => el.querySelector('[data-testid="bulk-sampled"]')?.textContent ?? null)).toEqual([t('bulk.target.sampled'), t('bulk.target.sampled'), null]);
			expect(sampleLine()).toBe(tf('bulk.approve.sample', { n: '0', m: '2' }));
			expect(approveButton().disabled).toBe(true);
			expect(approveButton().getAttribute('aria-describedby')).toBe('bulk-approve-sample-first');
			expect(target.querySelector('#bulk-approve-sample-first')?.textContent).toBe(tf('bulk.approve.sample_first', { m: '2' }));
			const watched = watchedRows();
			report!([{ target: watched.find((el) => el.getAttribute('data-seq') === '1')!, isIntersecting: true }]);
			await new Promise((r) => setTimeout(r, 450));
			await settle();
			expect(sampleLine()).toBe(tf('bulk.approve.sample', { n: '1', m: '2' }));
			expect(approveButton().disabled).toBe(true);
			report!([{ target: watched.find((el) => el.getAttribute('data-seq') === '4')!, isIntersecting: true }]);
			await new Promise((r) => setTimeout(r, 450));
			await settle();
			expect(sampleLine()).toBe(tf('bulk.approve.sample', { n: '2', m: '2' }));
			expect(approveButton().disabled).toBe(false);
			expect(target.querySelector('#bulk-approve-sample-first')).toBeNull();
		});

		it('marks a drawn row as the sample, and leaves a marked one to its own reason', async () => {
			later();
			run = { ...run, judgeOutliers: { decided: 3, measured: true, spread: [], flagged: [{ seq: 4, reasons: ['changed_fields'] }] } };
			await render();
			const row = (seq: string): Element => [...target.querySelectorAll('[data-testid="bulk-target-row"]')].find((el) => el.getAttribute('data-seq') === seq)!;
			expect(row('1').querySelector('[data-testid="bulk-sampled"]')?.textContent).toBe(t('bulk.target.sampled'));
			expect(row('4').querySelector('[data-testid="bulk-sampled"]')).toBeNull();
			expect(row('4').querySelector('[data-testid="bulk-outlier"]')?.textContent).toBe(t('bulk.outlier.changed_fields'));
		});

		it('names both what holds the button, the sample and the tick, on an unmeasured run', async () => {
			later();
			run = { ...run, writeForm: 'unmeasured' };
			await render();
			expect(approveButton().getAttribute('aria-describedby')).toBe('bulk-approve-sample-first bulk-approve-confirm-first');
			expect(target.querySelector('#bulk-approve-sample-first')).not.toBeNull();
			expect(target.querySelector('#bulk-approve-confirm-first')?.textContent).toBe(t('bulk.approve.confirm_first'));
		});

		it('holds a probe\'s continuation until the sample was on screen, and loads every target for it', async () => {
			later();
			run = { ...run, phase: 'writing', haltKey: 'maxTargets', haltReason: 'probe', applied: 1, probeConfirmed: false, maxTargets: 1,
				probe: { key: 'gid://shopify/Product/1', fields: ['title'], widens: false } };
			await render();
			// The whole run is on the page, its sample first: every target asked for in one page.
			expect(gets.filter((u) => u.includes('/targets?'))).toEqual([expect.stringMatching(/\/targets\?offset=0&limit=500$/)]);
			expect([...target.querySelectorAll('[data-testid="bulk-target-row"]')].map((el) => el.getAttribute('data-seq')).slice(0, 2)).toEqual(['1', '4']);
			expect(sampleLine()).toBe(tf('bulk.probe.sample', { n: '0', m: '2' }));
			const box = [...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
			box.click();
			await settle();
			const goOn = buttonByText(t('bulk.probe.continue'))!;
			expect(goOn.disabled).toBe(true);
			expect(goOn.getAttribute('aria-describedby')).toBe('bulk-probe-sample-first');
			expect(target.querySelector('#bulk-probe-sample-first')?.textContent).toBe(tf('bulk.probe.sample_first', { m: '2' }));
			const watched = watchedRows();
			report!(watched.filter((el) => ['1', '4'].includes(el.getAttribute('data-seq')!)).map((el) => ({ target: el, isIntersecting: true })));
			await new Promise((r) => setTimeout(r, 450));
			await settle();
			expect(sampleLine()).toBe(tf('bulk.probe.sample', { n: '2', m: '2' }));
			expect(goOn.disabled).toBe(false);
		});

		it('loads a probe again, whole, when the engine refuses it for a sample the page did not have', async () => {
			later();
			// The engine had no marks in when the page loaded: no sample, the first page only.
			run = { ...run, phase: 'writing', haltKey: 'maxTargets', haltReason: 'probe', applied: 1, probeConfirmed: false, maxTargets: 1, judgeSample: null,
				probe: { key: 'gid://shopify/Product/1', fields: ['title'], widens: false } };
			await render();
			expect(gets.filter((u) => u.includes('/targets?')).every((u) => !u.endsWith('limit=500'))).toBe(true);
			// The resume read the marks and asks for the sample; the run now carries it.
			refuseResume = 'sample_unseen';
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 0, total: 2 } };
			[...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!.click();
			await settle();
			gets.length = 0;
			buttonByText(t('bulk.probe.continue'))!.click();
			await settle();
			expect(target.textContent).toContain(tf('bulk.approve.refused.sample_unseen', { n: '0', m: '2' }));
			expect(gets.filter((u) => u.includes('/targets?'))).toEqual([expect.stringMatching(/\/targets\?offset=0&limit=500$/)]);
			expect([...target.querySelectorAll('[data-testid="bulk-target-row"]')].map((el) => el.getAttribute('data-seq')).slice(0, 2)).toEqual(['1', '4']);
			expect(sampleLine()).toBe(tf('bulk.probe.sample', { n: '0', m: '2' }));
			expect(buttonByText(t('bulk.probe.continue'))!.disabled).toBe(true);
		});

		it('keeps the cap the owner typed when a sample refusal loads the run again', async () => {
			later();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseApprove = 'sample_unseen';
			await render();
			const cap = target.querySelector<HTMLInputElement>('input[type="number"]')!;
			cap.value = '2';
			cap.dispatchEvent(new Event('input', { bubbles: true }));
			await settle();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 1, total: 2 } };
			gets.length = 0;
			approveButton().click();
			await settle();
			expect(gets.some((u) => /\/bulk\/runs\/[^/?]+$/.test(u))).toBe(true);
			expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('2');
		});

		it('names the sample over the list and marks where it ends', async () => {
			later();
			run = { ...run, judgeOutliers: { decided: 3, measured: true, spread: [], flagged: [{ seq: 4, reasons: ['changed_fields'] }] } };
			await render();
			expect(target.querySelector('[data-testid="bulk-outlier-count"]')?.textContent).toBe(tf('bulk.sample.lead_one_one', { m: '2', s: '1' }));
			// One verdict follows the two of the sample: the row before it says so.
			const rows = [...target.querySelectorAll('tbody tr')];
			const rest = rows.findIndex((el) => el.getAttribute('data-testid') === 'bulk-sample-rest');
			expect(rows[rest]?.textContent).toBe(t('bulk.sample.rest_one'));
			expect(rows.slice(0, rest).map((el) => el.getAttribute('data-seq'))).toEqual(['4', '1']);
			expect(rows[rest + 1]?.getAttribute('data-seq')).toBe('3');
		});

		it('words the line over the list for writing on at a halt that is not the probe', async () => {
			later();
			run = { ...run, phase: 'writing', haltKey: 'maxTargets', haltReason: 'x', applied: 1, probeConfirmed: true, maxTargets: 1, resumeOpen: 2, resumeTries: 2 };
			await render();
			expect(target.querySelector('[data-testid="bulk-outlier-count"]')?.textContent).toBe(tf('bulk.sample.lead_probe', { m: '2' }));
		});

		/** Halted at its cap after the probe, not at the probe: writing on asks for a higher cap. */
		function pastProbe(): void {
			later();
			run = { ...run, phase: 'writing', haltKey: 'maxTargets', haltReason: 'x', applied: 1, probeConfirmed: true, maxTargets: 1, resumeOpen: 2, resumeTries: 2 };
		}

		/** Types a cap past the one approved, so only the sample can still hold writing on. */
		async function typeCap(): Promise<void> {
			const cap = target.querySelector<HTMLInputElement>('input[type="number"]')!;
			cap.value = '2';
			cap.dispatchEvent(new Event('input', { bubbles: true }));
			await settle();
		}

		it('holds writing on past the approval until the sample was on screen, as the approval does', async () => {
			pastProbe();
			await render();
			await typeCap();
			const goOn = buttonByText(t('bulk.resume.write'))!;
			expect(sampleLine()).toBe(tf('bulk.probe.sample', { n: '0', m: '2' }));
			expect(goOn.disabled).toBe(true);
			expect(goOn.getAttribute('aria-describedby')).toBe('bulk-resume-sample-first');
			expect(target.querySelector('#bulk-resume-sample-first')?.textContent).toBe(tf('bulk.probe.sample_first', { m: '2' }));
		});

		it('lets writing on past the approval go once the sample was on screen', async () => {
			pastProbe();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			sampleSeen.add(1).add(4);
			await render();
			await typeCap();
			const goOn = buttonByText(t('bulk.resume.write'))!;
			expect(sampleLine()).toBe(tf('bulk.probe.sample', { n: '2', m: '2' }));
			expect(goOn.disabled).toBe(false);
			expect(goOn.getAttribute('aria-describedby')).toBeNull();
			expect(target.querySelector('#bulk-resume-sample-first')).toBeNull();
		});

		it('puts the sample refusal under the button it holds, in place of the hint, and nowhere else', async () => {
			later();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseApprove = 'sample_unseen';
			sampleSeen.add(1);
			await render();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 1, total: 2 } };
			approveButton().click();
			await settle();
			const said = [...target.querySelectorAll('[data-testid="bulk-action-error"]')];
			expect(said.map((el) => el.textContent)).toEqual([tf('bulk.approve.refused.sample_unseen', { n: '1', m: '2' })]);
			expect(said[0]!.id).toBe('bulk-approve-sample-first');
			expect(target.querySelector('[data-testid="bulk-approve-sample-first"]')).toBeNull();
			// Under the approval, before anything else of the block.
			expect(said[0]!.previousElementSibling?.contains(approveButton())).toBe(true);
			expect(approveButton().getAttribute('aria-describedby')).toBe('bulk-approve-sample-first');
		});

		it('puts a refusal of writing on for its sample under that button too', async () => {
			pastProbe();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseResume = 'sample_unseen';
			await render();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 0, total: 2 } };
			buttonByText(t('bulk.resume.write'))!.click();
			await settle();
			const said = [...target.querySelectorAll('[data-testid="bulk-action-error"]')];
			expect(said.map((el) => el.id)).toEqual(['bulk-resume-sample-first']);
			expect(said[0]!.previousElementSibling?.contains(buttonByText(t('bulk.resume.write'))!)).toBe(true);
			expect(target.querySelector('[data-testid="bulk-resume-sample-first"]')).toBeNull();
		});

		it('puts a later refusal of a take-out where refusals stand, not under the approval', async () => {
			later();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseApprove = 'sample_unseen';
			sampleSeen.add(1);
			await render();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 1, total: 2 } };
			approveButton().click();
			await settle();
			expect(target.querySelector('[data-testid="bulk-action-error"]')?.id).toBe('bulk-approve-sample-first');
			refuseDeselect = 'something_else';
			buttonByText(t('bulk.deselect.off'))!.click();
			await settle();
			const said = [...target.querySelectorAll('[data-testid="bulk-action-error"]')];
			expect(said.map((el) => [el.id, el.textContent])).toEqual([['', 'engine English']]);
			// The hint is back under the approval, and the button points at it.
			expect(target.querySelector('[data-testid="bulk-approve-sample-first"]')?.id).toBe('bulk-approve-sample-first');
			expect(approveButton().getAttribute('aria-describedby')).toBe('bulk-approve-sample-first');
		});

		it('words the refusal of a sample of one without a count, under the approval', async () => {
			later();
			sampleOf = [1];
			run = { ...run, judgeSample: { seqs: [1], seen: 1, total: 1 } };
			refuseApprove = 'sample_unseen';
			await render();
			approveButton().click();
			await settle();
			const said = [...target.querySelectorAll('[data-testid="bulk-action-error"]')];
			expect(said.map((el) => [el.id, el.textContent])).toEqual([['bulk-approve-sample-first', t('bulk.approve.refused.sample_unseen_single')]]);
		});

		it('counts the verdicts seen in the singular when the run judged one', async () => {
			later();
			sampleOf = [1];
			run = { ...run, judgeSeen: { seen: 0, judged: 1, firstRunMax: 50, capped: false }, judgeSample: { seqs: [1], seen: 0, total: 1 } };
			await render();
			expect(target.querySelector('[data-testid="bulk-judge-seen"]')?.textContent).toBe(tf('bulk.approve.seen_single', { n: '0' }));
		});

		it('names a sample of one verdict in the singular, over the list, in the block, under the button', async () => {
			later();
			sampleOf = [1];
			run = { ...run, judgeSample: { seqs: [1], seen: 0, total: 1 } };
			await render();
			expect(sampleLine()).toBe(tf('bulk.approve.sample_single', { n: '0' }));
			expect(target.querySelector('#bulk-approve-sample-first')?.textContent).toBe(t('bulk.approve.sample_first_single'));
			expect(target.querySelector('[data-testid="bulk-outlier-count"]')?.textContent).toBe(t('bulk.sample.lead_single_drawn'));
		});

		it('draws no line after a sample nothing follows', async () => {
			later();
			run = { ...run, judgeSeen: { seen: 0, judged: 2, firstRunMax: 50, capped: false } };
			await render();
			expect(target.querySelector('[data-testid="bulk-sample-rest"]')).toBeNull();
		});

		it('names the tick as what still holds a probe once its sample was seen', async () => {
			later();
			run = { ...run, phase: 'writing', haltKey: 'maxTargets', haltReason: 'probe', applied: 1, probeConfirmed: false, maxTargets: 1,
				judgeSample: { seqs: [1, 4], seen: 2, total: 2 },
				probe: { key: 'gid://shopify/Product/1', fields: ['title'], widens: false } };
			await render();
			expect(target.querySelector('[data-testid="bulk-outlier-count"]')?.textContent).toBe(tf('bulk.sample.lead_probe', { m: '2' }));
			const goOn = buttonByText(t('bulk.probe.continue'))!;
			expect(goOn.disabled).toBe(true);
			expect(goOn.getAttribute('aria-describedby')).toBe('bulk-probe-tick-first');
			expect(target.querySelector('#bulk-probe-tick-first')?.textContent).toBe(t('bulk.probe.tick_first'));
			[...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!.click();
			await settle();
			expect(goOn.disabled).toBe(false);
			expect(target.querySelector('#bulk-probe-tick-first')).toBeNull();
		});

		it('keeps a typed cap only within what the run allows when a sample refusal loads it again', async () => {
			later();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseApprove = 'sample_unseen';
			await render();
			const cap = target.querySelector<HTMLInputElement>('input[type="number"]')!;
			const most = cap.max;
			cap.value = '999';
			cap.dispatchEvent(new Event('input', { bubbles: true }));
			await settle();
			approveButton().click();
			await settle();
			expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe(most);
		});

		it('shows no sample where the engine asks for none', async () => {
			run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: false }, judgeSample: null });
			await render();
			expect(sampleLine()).toBeUndefined();
			expect(target.querySelector('[data-testid="bulk-sampled"]')).toBeNull();
			expect(approveButton().disabled).toBe(false);
		});

		it('words the engine\'s sample refusal with its count, and shows that count from then on', async () => {
			later();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseApprove = 'sample_unseen';
			sampleSeen.add(1);
			await render();
			// The engine counts one of them; the run it serves after the refusal says so too.
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 1, total: 2 } };
			gets.length = 0;
			approveButton().click();
			await settle();
			expect(target.textContent).toContain(tf('bulk.approve.refused.sample_unseen', { n: '1', m: '2' }));
			// The page loaded the run again after the refusal.
			expect(gets.some((u) => /\/bulk\/runs\/[^/?]+$/.test(u))).toBe(true);
			expect(sampleLine()).toBe(tf('bulk.approve.sample', { n: '1', m: '2' }));
			expect(approveButton().disabled).toBe(true);
		});

		it('says to try again when the engine could not work out the marked verdicts', async () => {
			later();
			run = { ...run, judgeSample: { seqs: [1, 4], seen: 2, total: 2 } };
			refuseApprove = 'outliers_unknown';
			await render();
			approveButton().click();
			await settle();
			expect(target.textContent).toContain(t('bulk.approve.refused.outliers_unknown'));
		});

		it('has every sentence in both languages', () => {
			const before = getLocale();
			onTestFinished(() => setLocale(before));
			for (const key of ['bulk.approve.sample', 'bulk.approve.sample_first', 'bulk.approve.refused.sample_unseen', 'bulk.approve.refused.outliers_unknown', 'bulk.target.sampled', 'bulk.probe.sample', 'bulk.probe.sample_first',
				'bulk.approve.sample_single', 'bulk.approve.sample_first_single', 'bulk.approve.refused.sample_unseen_single', 'bulk.probe.sample_single', 'bulk.probe.sample_first_single',
				'bulk.sample.lead_single_marked', 'bulk.sample.lead_single_drawn', 'bulk.sample.lead_probe_single', 'bulk.sample.lead_all_marked', 'bulk.approve.seen_single']) {
				setLocale('en');
				const en = t(key);
				setLocale('de');
				expect(t(key)).not.toBe(en);
				expect(t(key)).not.toBe(key);
			}
		});
	});

	it('words the engine\'s first-run refusal in the page\'s language', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: false } });
		refuseApprove = 'first_judged_run';
		await render();
		buttonByText(t('bulk.approve.approve'))!.click();
		await settle();
		// The most is the engine's (40 here), not the page's 50.
		expect(target.textContent).toContain(tf('bulk.approve.refused.first_judged_run', { max: '40' }));
	});

	it('says that confirming lifts the cap of a run that already counts', async () => {
		run = judged({ phase: 'writing', haltKey: 'maxTargets', haltReason: 'probe', applied: 1, maxTargets: 1,
			probe: { key: 'gid://shopify/Product/1', fields: ['title'], widens: false },
			judgeSeen: { seen: 1, judged: 3, firstRunMax: 50, capped: true, counts: true } });
		await render();
		expect(seenLine()).toBe(`${tf('bulk.approve.seen', { n: '1', m: '3' })} ${heldText(true)}`);
	});

	it('sends a failed report again only with the next row that comes on screen', async () => {
		run = judged();
		seenFails = 1;
		await render();
		const rows = watchedRows();
		report!([{ target: rows[0]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		// No report of its own: without a new row nothing goes out.
		await new Promise((r) => setTimeout(r, 900));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).length).toBe(1);
		report!([{ target: rows[1]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body)).toEqual([{ seqs: [1] }, { seqs: [1, 3] }]);
		expect(seenLine()).toBe(`${tf('bulk.approve.seen', { n: '2', m: '3' })} ${heldText()}`);
	});

	it('shows the count and the first run\'s most at the probe, and reports what the probe page shows', async () => {
		run = judged({ phase: 'writing', haltKey: 'maxTargets', haltReason: 'probe', applied: 1, probeConfirmed: false, maxTargets: 1,
			probe: { key: 'gid://shopify/Product/1', fields: ['title'], widens: false } });
		await render();
		expect(seenLine()).toBe(`${tf('bulk.approve.seen', { n: '0', m: '3' })} ${heldText()}`);
		expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.max).toBe('50');
		const rows = watchedRows();
		expect(rows.length).toBeGreaterThan(0);
		report!([{ target: rows[0]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).length).toBe(1);
	});

	it('lifts the first run\'s most, and a most at the old cap with it, once the engine says the run is no longer held', async () => {
		run = judged();
		seenCappedReply = false;
		await render();
		const most = (): string => target.querySelector<HTMLInputElement>('input[type="number"]')!.max;
		expect(most()).toBe('50');
		const rows = watchedRows();
		report!(rows.map((r) => ({ target: r, isIntersecting: true })));
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(seenLine()).toBe(tf('bulk.approve.seen', { n: String(rows.length), m: '3' }));
		expect(most()).toBe('60');
		// The most stood at the old cap, so it moves to every target.
		expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('60');
	});

	it('sends nothing of a refused report again, and the next row on its own', async () => {
		run = judged();
		seenRefuse = [409];
		await render();
		const rows = watchedRows();
		report!([{ target: rows[0]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		await new Promise((r) => setTimeout(r, 900));
		await settle();
		report!([{ target: rows[0]!, isIntersecting: true }, { target: rows[1]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body)).toEqual([{ seqs: [1] }, { seqs: [3] }]);
	});

	const confirmBox = (): HTMLInputElement | null => target.querySelector<HTMLInputElement>('[data-testid="bulk-seen-confirm"] input[type="checkbox"]');
	const pending = (): Element | null => target.querySelector('[data-testid="bulk-seen-confirm-pending"]');

	it('tells the owner where the confirmation comes while rows are still to come on screen, and offers no box', async () => {
		run = judged({ judgeSeen: { seen: 1, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		await render();
		expect(pending()?.textContent).toBe(t('bulk.approve.seen_confirm_pending'));
		expect(confirmBox()).toBeNull();
		// After the counting sentence, in the same block.
		expect(target.querySelector('[data-testid="bulk-judge-seen"]')!.compareDocumentPosition(pending()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it('offers the owner the box once every row came on screen, sends the confirmation, then keeps it set and locked and lifts the cap', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		await render();
		expect(pending()).toBeNull();
		const box = confirmBox()!;
		expect(box.closest('label')!.textContent).toBe(t('bulk.approve.seen_confirm'));
		expect(box.checked).toBe(false);
		expect(box.disabled).toBe(false);
		expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.max).toBe('50');
		box.click();
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body)).toEqual([{ confirmed: true }]);
		expect(confirmBox()!.checked).toBe(true);
		expect(confirmBox()!.disabled).toBe(true);
		expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.max).toBe('60');
		expect(seenLine()).toBe(tf('bulk.approve.seen', { n: '3', m: '3' }));
	});

	it('shows a confirmed run\'s box set and locked, and sends nothing', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: false, confirmed: true, confirmable: true } });
		await render();
		expect(confirmBox()!.checked).toBe(true);
		expect(confirmBox()!.disabled).toBe(true);
		expect(posts.filter((p) => p.url.endsWith('/seen'))).toEqual([]);
	});

	const note = (): string | null | undefined => target.querySelector('[data-testid="bulk-seen-confirm-note"]')?.textContent;

	it('clears the box again where the engine refuses the confirmation, and shows the run as it now is without a sentence', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 409, code: 'not_all_seen' };
		await render();
		confirmBox()!.click();
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body)).toEqual([{ confirmed: true }]);
		expect(confirmBox()!.checked).toBe(false);
		expect(confirmBox()!.disabled).toBe(false);
		expect(target.querySelector<HTMLInputElement>('input[type="number"]')!.max).toBe('50');
		expect(note()).toBeUndefined();
		// The run is loaded again.
		expect(gets.filter((u) => u.endsWith('/bulk/runs/r1')).length).toBe(2);
	});

	it('asks to tick the box again where the confirmation did not reach the engine, and loads nothing', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 500, code: 'internal' };
		await render();
		confirmBox()!.click();
		await settle();
		expect(confirmBox()!.checked).toBe(false);
		expect(confirmBox()!.disabled).toBe(false);
		expect(note()).toBe(t('bulk.approve.seen_confirm_failed'));
		expect(gets.filter((u) => u.endsWith('/bulk/runs/r1')).length).toBe(1);
	});

	it('says that a run which cannot count needs no confirmation, where the engine refuses it so, and offers no box then', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 409, code: 'wrong_phase' };
		await render();
		// What the next load answers: the run cannot count.
		run = { ...run, judgeSeen: { ...run.judgeSeen!, confirmable: false } };
		confirmBox()!.click();
		await settle();
		expect(confirmBox()).toBeNull();
		expect(note()).toBe(t('bulk.approve.seen_confirm_moot'));
	});

	it('says so under the head where the run ended since the page was loaded, and offers no box then', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 409, code: 'wrong_phase' };
		await render();
		// What the next load answers: the run wrote through meanwhile.
		run = { ...run, phase: 'done', judgeSeen: { ...run.judgeSeen!, confirmable: false } };
		confirmBox()!.click();
		await settle();
		expect(confirmBox()).toBeNull();
		expect(note()).toBe(t('bulk.approve.seen_confirm_moot'));
		expect(target.querySelectorAll('[data-testid="bulk-seen-confirm-note"]').length).toBe(1);
		// Under the head: right after its steps, outside any box.
		const said = target.querySelector('[data-testid="bulk-seen-confirm-note"]')!;
		expect(said.closest('label')).toBeNull();
		expect(said.previousElementSibling?.tagName).toBe('OL');
	});

	it('keeps the sentence through the quiet load after the refusal, and drops it once the owner leaves the run and opens it again', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 409, code: 'wrong_phase' };
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		run = { ...run, phase: 'done', judgeSeen: { ...run.judgeSeen!, confirmable: false } };
		confirmBox()!.click();
		await settle();
		// The quiet load ran (the run is shown as done) and the sentence stands.
		expect(gets.filter((u) => u.endsWith('/bulk/runs/r1')).length).toBe(2);
		expect(note()).toBe(t('bulk.approve.seen_confirm_moot'));
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		props.runId = 'r2';
		await settle();
		props.runId = 'r1';
		await settle();
		expect(note()).toBeUndefined();
	});

	it('keeps the box set where a load asked before the confirmation answers after it', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 409, code: 'not_all_seen' };
		await render();
		// The refusal sets off a quiet load, held here until the confirmation went through.
		let release!: () => void;
		holds['r1'] = new Promise<void>((r) => { release = r; });
		confirmBox()!.click();
		await settle();
		seenConfirmRefuse = null;
		confirmBox()!.click();
		await settle();
		expect(confirmBox()!.checked).toBe(true);
		release();
		await settle();
		expect(gets.filter((u) => u.endsWith('/bulk/runs/r1')).length).toBe(2);
		expect(confirmBox()!.checked).toBe(true);
		expect(confirmBox()!.disabled).toBe(true);
	});

	it('forgets a cleared confirmation where the page asks the run anew after taking a target out', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		await render();
		confirmBox()!.click();
		await settle();
		expect(confirmBox()!.checked).toBe(true);
		const asked = gets.filter((u) => u.endsWith('/bulk/runs/r1')).length;
		run = { ...run, judgeSeen: { ...run.judgeSeen!, confirmed: false } };
		const takeOut = (): HTMLButtonElement[] => [...target.querySelectorAll('button')].filter((b) => b.textContent?.trim() === t('bulk.deselect.off'));
		takeOut()[0]!.click();
		await settle();
		expect(posts.filter((p) => p.url.includes('/bulk/runs/r1/targets/')).length).toBe(1);
		expect(gets.filter((u) => u.endsWith('/bulk/runs/r1')).length).toBe(asked + 1);
		expect(confirmBox()!.checked).toBe(false);
	});

	it('forgets a confirmation made on this page once a later load finds it cleared, and offers the box again', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		confirmBox()!.click();
		await settle();
		expect(confirmBox()!.checked).toBe(true);
		// An undo took the run back and an undo of that put it back: the engine holds no confirmation.
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2' });
		props.runId = 'r2';
		await settle();
		run = { ...run, judgeSeen: { ...run.judgeSeen!, confirmed: false } };
		props.runId = 'r1';
		await settle();
		expect(confirmBox()!.checked).toBe(false);
		expect(confirmBox()!.disabled).toBe(false);
	});

	it('asks to tick the box again where the confirmation never left the page', async () => {
		run = judged({ judgeSeen: { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
		seenConfirmRefuse = { status: 0, code: '' };
		await render();
		confirmBox()!.click();
		await settle();
		expect(confirmBox()!.checked).toBe(false);
		expect(note()).toBe(t('bulk.approve.seen_confirm_failed'));
	});

	it('keeps another run\'s box free while one run\'s confirmation is on its way, and gives that answer to no other run', async () => {
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const state = { seen: 3, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true };
		run = judged({ judgeSeen: { ...state } });
		runsById['r2'] = judged({ id: 'r2', judgeRuleHash: 'h2', judgeSeen: { ...state } });
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		let release = (): void => {};
		holds['r1/seen'] = new Promise<void>((r) => { release = r; });
		confirmBox()!.click();
		await tick(); flushSync();
		expect(confirmBox()!.disabled).toBe(true);
		props.runId = 'r2';
		await settle();
		expect(confirmBox()!.disabled).toBe(false);
		expect(confirmBox()!.checked).toBe(false);
		delete holds['r1/seen'];
		release();
		await settle();
		// The first run's answer does not land on the second.
		expect(confirmBox()!.checked).toBe(false);
		expect(confirmBox()!.disabled).toBe(false);
		expect(note()).toBeUndefined();
	});

	it('offers neither the box nor the sentence about it on a run whose confirmation cannot count', async () => {
		for (const seen of [1, 3]) {
			run = judged({ judgeSeen: { seen, judged: 3, firstRunMax: 50, capped: false, confirmed: false, confirmable: false } });
			await render();
			expect(confirmBox()).toBeNull();
			expect(pending()).toBeNull();
			expect(note()).toBeUndefined();
			if (component) unmount(component);
			component = undefined;
		}
	});


	it('offers a reader who is not the owner neither the box nor the sentence about it', async () => {
		for (const seen of [1, 3]) {
			run = judged({ judgeSeen: { seen, judged: 3, firstRunMax: 50, capped: true, confirmed: false, confirmable: true } });
			viewerOf = 'mandate';
			await render();
			expect(confirmBox()).toBeNull();
			expect(pending()).toBeNull();
			if (component) unmount(component);
			component = undefined;
		}
	});

	it('reports nothing for a reader who is not the owner', async () => {
		run = judged();
		viewerOf = 'mandate';
		await render();
		const rows = watchedRows();
		expect(rows.length).toBeGreaterThan(0);
		report!(rows.map((r) => ({ target: r, isIntersecting: true })));
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/seen'))).toEqual([]);
	});

	for (const viewer of ['owner', 'mandate'] as const) {
		it(`keeps rows on screen before the server names the reader, and sends them once only for the owner (${viewer})`, async () => {
			run = judged();
			viewerOf = viewer;
			resetSettingsViewer();
			let release!: () => void;
			configHold = new Promise((r) => { release = r; });
			await render();
			const rows = watchedRows();
			expect(rows.length).toBeGreaterThan(0);
			report!(rows.map((r) => ({ target: r, isIntersecting: true })));
			await new Promise((r) => setTimeout(r, 450));
			await settle();
			const seen = (): unknown[] => posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body);
			expect(seen()).toEqual([]);
			release();
			await settle();
			await new Promise((r) => setTimeout(r, 450));
			await settle();
			await new Promise((r) => setTimeout(r, 450));
			await settle();
			const seqs = rows.map((r) => Number(r.getAttribute('data-seq')));
			expect(seen()).toEqual(viewer === 'owner' ? [{ seqs }] : []);
		});
	}

	it('sends nothing once the page is gone', async () => {
		run = judged();
		await render();
		const rows = watchedRows();
		report!([{ target: rows[0]!, isIntersecting: true }]);
		unmount(component!);
		component = undefined;
		await new Promise((r) => setTimeout(r, 450));
		expect(posts.filter((p) => p.url.endsWith('/seen'))).toEqual([]);
	});

	it('sends nothing more once the page is gone while a report is out, also for a row the observer names late', async () => {
		run = judged();
		let release!: () => void;
		holds['r1/seen'] = new Promise((r) => { release = r; });
		await render();
		const rows = watchedRows();
		const sendLate = report!;
		sendLate([{ target: rows[0]!, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		const seen = (): unknown[] => posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body);
		expect(seen()).toEqual([{ seqs: [1] }]);
		unmount(component!);
		component = undefined;
		sendLate([{ target: rows[1]!, isIntersecting: true }]);
		release();
		await new Promise((r) => setTimeout(r, 900));
		await settle();
		expect(seen()).toEqual([{ seqs: [1] }]);
	});

	it('reports a row only once each of its marks came on screen, a tall row on scrolling through it', async () => {
		run = judged();
		await render();
		const rows = watchedRows();
		const seen = (): unknown[] => posts.filter((p) => p.url.endsWith('/bulk/runs/r1/seen')).map((p) => p.body);
		const mark = (row: Element, name: string): Element => row.querySelector(`[data-seen-mark="${name}"]`)!;
		// The top of a row that runs past the screen: its end, with the last values, has not shown.
		report!([{ target: mark(rows[0]!, 'start'), isIntersecting: true }, { target: mark(rows[0]!, 'name-end'), isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(seen(), 'a row whose end never showed').toEqual([]);
		// Scrolled on: the end comes in while the start has gone off screen.
		report!([{ target: mark(rows[0]!, 'start'), isIntersecting: false }, { target: mark(rows[0]!, 'values-end'), isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(seen()).toEqual([{ seqs: [1] }]);
	});

	it('marks the start of each row before all of its content and the end of each cell after all of its', async () => {
		run = judged();
		await render();
		const rows = watchedRows();
		expect(rows.length).toBe(2);
		for (const row of rows) {
			const cells = [...row.querySelectorAll(':scope > td')];
			expect(cells.length).toBe(2);
			const start = cells[0]!.firstElementChild!;
			expect(start.getAttribute('data-seen-mark')).toBe('start');
			expect(cells.map((c) => c.lastElementChild!.getAttribute('data-seen-mark'))).toEqual(['name-end', 'values-end']);
			for (const [k, cell] of cells.entries()) {
				const end = cell.lastElementChild!;
				for (const el of cell.querySelectorAll('*')) {
					if (el.getAttribute('data-testid') === 'bulk-seen-mark') continue;
					// In the page's order, not only where the layout draws it.
					expect(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING, `after the start: ${el.outerHTML.slice(0, 60)}`).not.toBe(0);
					expect(el.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING, `before the end of cell ${String(k)}: ${el.outerHTML.slice(0, 60)}`).not.toBe(0);
				}
			}
			expect(cells[1]!.querySelectorAll(':scope > :not([data-testid="bulk-seen-mark"])').length, 'the values cell holds content between its marks').toBeGreaterThan(0);
		}
	});

	it('watches the rows afresh when the page opens another run with the same rows', async () => {
		run = judged();
		runsById['r2'] = judged({ id: 'r2' });
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		const rowsOf = (): Element[] => watchedRows();
		const before = rowsOf();
		expect(before.map((el) => el.getAttribute('data-seq'))).toEqual(['1', '3']);
		props.runId = 'r2';
		await settle();
		const after = rowsOf();
		expect(after.map((el) => el.getAttribute('data-seq'))).toEqual(['1', '3']);
		expect(after.some((el) => before.includes(el)), 'the new run\'s rows are new rows').toBe(false);
		// A mark of the old run's row, answered late, says nothing about the new run.
		report!(before.map((r) => ({ target: r, isIntersecting: true })));
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r2/seen'))).toEqual([]);
		report!(after.map((r) => ({ target: r, isIntersecting: true })));
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/bulk/runs/r2/seen')).map((p) => p.body)).toEqual([{ seqs: [1, 3] }]);
	});

	it('reports nothing for a run without a judge', async () => {
		run = makeRun({ probeConfirmed: true });
		await render();
		expect(seenLine()).toBeUndefined();
		for (const el of observed) report!([{ target: el, isIntersecting: true }]);
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.filter((p) => p.url.endsWith('/seen'))).toEqual([]);
	});
});
