import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { BULK_MANDATE_KEYS, bulkMandateI18n, type BulkMerge, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';

// Every act on a bulk run, and taking a merge back, is the owner's: the routes refuse a mandate.
// A mandate's session reads the runs and the merges without those buttons, and the run's page
// says once who can act. The owner's session keeps every button. A sentence that names an act
// of the owner's ("you approved", "you took out") names the owner to a mandate.

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/activity?tab=bulk') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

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

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-10-28T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'previewed', total: 1,
		changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}
const TARGETS: BulkTarget[] = [
	{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'], error: null, deselected: false },
];
const MERGE: BulkMerge = {
	id: 'm1', createdAt: '2026-10-28T00:00:00Z', dupName: 'Anna M.', canonicalName: 'Anna Muster',
	applied: true, inEffect: true, superseded: false, dataStoreRows: 1, threadRows: 0,
};

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let viewer: 'owner' | 'mandate' | 'none' | null;
let shownTargets: BulkTarget[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	run = makeRun();
	viewer = 'mandate';
	shownTargets = TARGETS;
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return viewer === null ? new Response('', { status: 502 }) : reply({ managed: true, viewer });
		if (u.endsWith('/bulk/runs')) return reply({ runs: [run] });
		if (u.endsWith('/merges')) return reply({ merges: [MERGE] });
		// `changed=1`: as the engine serves it, the changed targets, the written ones first.
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: (page[3] ? shownTargets.filter((x) => x.change !== 'unchanged').sort((a, b) => Number(b.written === true) - Number(a.written === true) || a.seq - b.seq) : shownTargets).slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	resetSettingsViewer();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function renderDetail(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

async function renderList(): Promise<void> {
	const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
	component = mount(BulkRunsView, { target });
	await settle();
}

const buttonByText = (text: string): HTMLButtonElement | undefined =>
	[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

describe('a run\'s page as a mandate sees it', () => {
	it('shows a preview without approving or taking a target out, and says who can act', async () => {
		await renderDetail();
		expect(target.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')).toBe('https://demo.myshopify.com/admin/products/1');
		expect(buttonByText(t('bulk.approve.approve'))).toBeUndefined();
		expect(buttonByText(t('bulk.deselect.off'))).toBeUndefined();
		expect(target.textContent).toContain(t('bulk.owner_only_notice'));
	});

	it('keeps approving and taking a target out for the owner, without the sentence', async () => {
		viewer = 'owner';
		await renderDetail();
		expect(buttonByText(t('bulk.approve.approve'))).toBeDefined();
		expect(buttonByText(t('bulk.deselect.off'))).toBeDefined();
		expect(target.textContent).not.toContain(t('bulk.owner_only_notice'));
	});

	// The cause names no owner act and is the same for both; what to do next (write on, take the run
	// back) is the owner's alone.
	it('names markup the store added to a mandate, without writing on or the owner\'s next steps', async () => {
		const halted = { phase: 'writing', haltKey: 'markupAddedByShop', haltReason: 'engine English', applied: 1, probeConfirmed: true, total: 1, shopAddedMarkup: 1 } as const;
		run = makeRun(halted);
		await renderDetail();
		expect(target.textContent).toContain(t('bulk.halt.markupAddedByShop'));
		expect(target.textContent).not.toContain(t('bulk.halt.markupAddedByShop_before'));
		expect(buttonByText(t('bulk.resume.write'))).toBeUndefined();
		unmount(component!);
		component = undefined;
		resetSettingsViewer();
		viewer = 'owner';
		run = makeRun(halted);
		await renderDetail();
		expect(target.textContent).toContain(t('bulk.halt.markupAddedByShop_before'));
		expect(buttonByText(t('bulk.resume.write'))).toBeDefined();
	});

	it('says who starts a run that waits for its start, not which button to press', async () => {
		run = makeRun({ phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English', total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await renderDetail();
		expect(buttonByText(t('bulk.start.read'))).toBeUndefined();
		expect(target.textContent).toContain(t('bulk.halt.wait_owner_only'));
		expect(target.textContent).not.toContain(t('bulk.halt.awaitingStart_start').replace('{button}', t('bulk.start.read')));
		expect(target.textContent).not.toContain('engine English');
	});

	it('names the start button to the owner of the same waiting run', async () => {
		viewer = 'owner';
		run = makeRun({ phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English', total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await renderDetail();
		expect(buttonByText(t('bulk.start.read'))).toBeDefined();
		expect(target.textContent).toContain(t('bulk.halt.awaitingStart_start').replace('{button}', t('bulk.start.read')));
	});

	it('at a probe, names no step to a mandate, and offers neither confirming nor taking it back', async () => {
		run = makeRun({ phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1, probeConfirmed: false, probe: { key: 'gid://shopify/Product/1', fields: ['title'] } });
		await renderDetail();
		expect(buttonByText(t('bulk.probe.continue'))).toBeUndefined();
		expect(buttonByText(t('bulk.probe.undo_one'))).toBeUndefined();
		expect(target.textContent).toContain(t('bulk.halt.probeRequired_mandate'));
		expect(target.textContent).not.toContain(t('bulk.halt.probeRequired'));
		expect(target.textContent).not.toContain(t('bulk.halt.probeRequired_confirm'));
	});

	it('shows a mandate no list sentence and no step for a read list, only who starts it and its note', async () => {
		run = makeRun({ phase: 'planned', haltKey: 'listed', haltReason: 'engine English', total: 1, listFirstPage: 'https://demo.myshopify.com/products.json', listStartChecksum: 'l1', changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await renderDetail();
		expect(target.textContent).not.toContain(tf('bulk.start.listed_one', { n: '1' }));
		expect(target.textContent).not.toContain(t('bulk.halt.listed_start').split('{button}')[0]);
		expect(target.textContent).toContain(t('bulk.halt.wait_owner_only'));
		expect(target.textContent).toContain(t('bulk.start.list_note'));
	});
});

describe('an undo\'s approval as a reader who is not the owner sees it (U-466)', () => {
	const UNDO: BulkTarget[] = [{ seq: 0, key: 'gid://shopify/Product/1', change: 'update', diff: { kind: 'fields', fields: [{ field: 'title', before: 'Neu', after: 'Alt' }] } as BulkTarget['diff'], error: null, deselected: false, title: 'Snowboard Blau' }];
	for (const atomic of [false, true]) {
		for (const [name, answer] of [['a mandate', 'mandate'], ['no answer', null]] as const) {
			it(`lists the targets of ${atomic ? 'an atomic' : 'a non-atomic'} undo to ${name}, without taking one out or the sentence on the owner's taking one out`, async () => {
				viewer = answer;
				run = makeRun({ kind: 'undo', sourceRunId: 'r0', atomic });
				shownTargets = UNDO;
				await renderDetail();
				expect(target.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe('Snowboard Blau');
				expect([...target.querySelectorAll('th')].map((h) => h.textContent)).toContain(t('bulk.undo.now_back'));
				expect(buttonByText(t('bulk.deselect.off'))).toBeUndefined();
				expect(buttonByText(t('bulk.undo.approve'))).toBeUndefined();
				expect(target.querySelector('[data-testid="bulk-undo-atomic"]')).toBeNull();
			});
		}
	}

	// The owner took out every target that gets a value back; with no entry to delete, or one.
	for (const deletes of [0, 1]) {
		it(`never tells a mandate "you took out" on an undo the owner took every target out of (${String(deletes)} to delete): each row names the owner, the approval and its sentence stay the owner's`, async () => {
			const was = getLocale();
			setLocale('de');
			try {
				run = makeRun({ kind: 'undo', sourceRunId: 'r0', atomic: false, total: 1 + deletes, deselected: 1, changes: { update: 0, create: 0, delete: deletes, unchanged: 0, invalid: 0 } });
				shownTargets = [
					{ ...UNDO[0]!, deselected: true },
					...(deletes === 1 ? [{ seq: 1, key: 'gid://shopify/Product/2', change: 'delete', diff: { kind: 'none' } as BulkTarget['diff'], error: null, deselected: false } as BulkTarget] : []),
				];
				await renderDetail();
				expect(target.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe('Snowboard Blau');
				expect(target.textContent).toContain('Vom Inhaber herausgenommen.');
				expect(target.textContent).toContain(t('bulk.owner_only_notice'));
				expect(target.querySelector('[data-testid="bulk-undo-approve-explain"]')).toBeNull();
				expect(buttonByText(t('bulk.undo.approve'))).toBeUndefined();
				expect(target.textContent).not.toContain('Du hast');
				expect(target.textContent).not.toContain('Von dir');
			} finally {
				setLocale(was);
			}
		});
	}

	it('control: offers the owner the same undo\'s target out', async () => {
		viewer = 'owner';
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', atomic: false });
		shownTargets = UNDO;
		await renderDetail();
		expect(buttonByText(t('bulk.deselect.off'))).toBeDefined();
	});
});

describe('a session whose reader the server has not named as the owner', () => {
	for (const [name, answer] of [['no answer', null], ['a viewer that is neither', 'none']] as const) {
		it(`offers no act and says nothing about the owner on ${name}`, async () => {
			viewer = answer;
			await renderDetail();
			expect(target.querySelector('[data-testid="bulk-target-admin"]')?.getAttribute('href')).toBe('https://demo.myshopify.com/admin/products/1');
			expect(buttonByText(t('bulk.approve.approve'))).toBeUndefined();
			expect(buttonByText(t('bulk.deselect.off'))).toBeUndefined();
			expect(target.textContent).not.toContain(t('bulk.owner_only_notice'));
			unmount(component!);
			component = undefined;
			await renderList();
			expect(target.textContent).toContain('Anna Muster');
			expect(buttonByText(t('bulk.merges.take_back'))).toBeUndefined();
		});
	}

	it('tells a reader not known to be the owner who starts a waiting run, not which button to press', async () => {
		viewer = null;
		run = makeRun({ phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English', total: 1, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await renderDetail();
		expect(buttonByText(t('bulk.start.read'))).toBeUndefined();
		expect(target.textContent).toContain(t('bulk.halt.wait_owner_only'));
		expect(target.textContent).not.toContain(t('bulk.halt.awaitingStart_start').replace('{button}', t('bulk.start.read')));
	});

	it('shows a reader not known to be the owner no list sentence and no step for a read list, only who starts it and its note', async () => {
		viewer = null;
		run = makeRun({ phase: 'planned', haltKey: 'listed', haltReason: 'engine English', total: 1, listFirstPage: 'https://demo.myshopify.com/products.json', listStartChecksum: 'l1', changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		await renderDetail();
		expect(target.textContent).not.toContain(tf('bulk.start.listed_one', { n: '1' }));
		expect(target.textContent).not.toContain(t('bulk.halt.listed_start').split('{button}')[0]);
		expect(target.textContent).toContain(t('bulk.halt.wait_owner_only'));
		expect(target.textContent).toContain(t('bulk.start.list_note'));
	});
});

describe('the run list as a mandate sees it', () => {
	it('lists a merge without taking it back, and adds no sentence', async () => {
		await renderList();
		expect(target.textContent).toContain('Anna Muster');
		expect(buttonByText(t('bulk.merges.take_back'))).toBeUndefined();
		expect(target.textContent).not.toContain(t('bulk.owner_only_notice'));
	});

	it('names what the merge moved over, one data row in the singular', async () => {
		const before = getLocale();
		setLocale('de');
		try {
			await renderList();
			expect(target.textContent).toContain('1 Datenzeile, 0 Gespräche');
			expect(target.textContent).not.toContain('1 Datenzeilen');
		} finally { setLocale(before); }
	});

	it('offers the owner to take the merge back', async () => {
		viewer = 'owner';
		await renderList();
		expect(buttonByText(t('bulk.merges.take_back'))).toBeDefined();
	});
});

describe('a sentence that names an act of the owner\'s', () => {
	it('has a form naming the owner, in both languages, for every key a mandate reads so', () => {
		const locale = getLocale();
		try {
			for (const lang of ['de', 'en'] as const) {
				setLocale(lang);
				for (const key of BULK_MANDATE_KEYS) {
					const mandate = t(`${key}_mandate`);
					expect(mandate, `${lang} ${key}`).not.toBe(`${key}_mandate`);
					expect(mandate, `${lang} ${key}`).not.toBe(t(key));
					expect(bulkMandateI18n({ t, tf }).t(key), `${lang} ${key}`).toBe(mandate);
					// A key with a singular has the mandate's singular too, so neither reads as a raw key.
					if (t(`${key}_one`) !== `${key}_one`) {
						expect(t(`${key}_mandate_one`), `${lang} ${key}_mandate_one`).not.toBe(`${key}_mandate_one`);
						expect(bulkMandateI18n({ t, tf }).t(`${key}_one`), `${lang} ${key}_one`).toBe(t(`${key}_mandate_one`));
					}
				}
				expect(bulkMandateI18n({ t, tf }).t('bulk.halt.wait_owner_only')).toBe(t('bulk.halt.wait_owner_only'));
			}
		} finally {
			setLocale(locale);
		}
	});

	const nothing = { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 };
	// `mandate`: the mandate's key where it is not `<key>_mandate` — a count of one reads `_mandate_one`.
	const cases: { name: string; run: Partial<BulkRunDetailData>; targets?: BulkTarget[]; key: string; mandate?: string; vars?: Record<string, string> }[] = [
		{ name: 'lynox skips a target of a preview', run: { total: 2, changes: { ...nothing, update: 1, invalid: 1 } },
			targets: [TARGETS[0]!, { seq: 2, key: 'gid://shopify/Product/2', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'not_found', deselected: false }],
			key: 'bulk.skipped.products_one', mandate: 'bulk.skipped.products_mandate_one', vars: { n: '1' } },
		{ name: 'lynox skips one target of another host and one was taken out', run: { targetSystem: 'http:api.example.com', total: 3, deselected: 1, changes: { ...nothing, update: 1, invalid: 1 } },
			targets: [
				{ ...TARGETS[0]!, key: 'https://api.example.com/items/1' },
				{ seq: 2, key: 'https://api.example.com/items/2', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'not_found', deselected: false },
				{ ...TARGETS[0]!, seq: 3, key: 'https://api.example.com/items/3', deselected: true },
			],
			key: 'bulk.skipped.both_targets_one', mandate: 'bulk.skipped.both_targets_mandate_one', vars: { n: '1', m: '1' } },
		{ name: 'a target was taken out', run: { total: 2, deselected: 1, changes: { ...nothing, update: 1 } },
			targets: [TARGETS[0]!, { ...TARGETS[0]!, seq: 2, key: 'gid://shopify/Product/2', deselected: true }],
			key: 'bulk.deselect.taken_out' },
		{ name: 'a judged run reached its spend limit', run: { phase: 'planned', haltKey: 'costCap', haltReason: 'engine English', judge: {} as BulkRunDetailData['judge'], costCapUsd: 2, costUsd: 2, changes: nothing },
			key: 'bulk.halt.costCap', vars: { cap: '2.00', spent: '2.00' } },
		{ name: 'another judged run took its place', run: { phase: 'aborted', haltKey: 'superseded', haltReason: 'engine English', changes: nothing },
			key: 'bulk.halt.superseded' },
		{ name: 'the run changed since it was approved', run: { phase: 'writing', haltKey: 'checksum', haltReason: 'engine English', applied: 0 },
			key: 'bulk.halt.checksum' },
		{ name: 'Shopify writes were switched off while it wrote', run: { phase: 'writing', haltKey: 'shopifyWriteOff', haltReason: 'engine English', applied: 0 },
			key: 'bulk.halt.shopifyWriteOff' },
		{ name: 'the access of whoever planned it ended', run: { phase: 'aborted', haltKey: 'mandateEnded', haltReason: 'engine English', changes: nothing },
			key: 'bulk.halt.mandateEnded' },
		{ name: 'a probe waits for its confirmation', run: { phase: 'writing', haltKey: 'probeRequired', haltReason: 'engine English', applied: 1, probeConfirmed: false, probe: { key: 'gid://shopify/Product/1', fields: ['title'] } },
			key: 'bulk.halt.probeRequired' },
	];

	for (const c of cases) {
		it(`names the owner to a mandate, and keeps "you" for the owner, when ${c.name}`, async () => {
			const text = (key: string): string => (c.vars ? tf(key, c.vars) : t(key));
			const show = async (who: 'owner' | 'mandate'): Promise<string> => {
				resetSettingsViewer();
				viewer = who;
				run = makeRun(c.run);
				shownTargets = c.targets ?? TARGETS;
				await renderDetail();
				const seen = target.textContent ?? '';
				if (component) unmount(component);
				component = undefined;
				return seen;
			};
			const mandateKey = c.mandate ?? `${c.key}_mandate`;
			const asMandate = await show('mandate');
			expect(asMandate).toContain(text(mandateKey));
			expect(asMandate).not.toContain(text(c.key));
			const asOwner = await show('owner');
			expect(asOwner).toContain(text(c.key));
			// A mandate's form may be the owner's first sentence alone; the owner's full one is asserted above.
			if (!text(c.key).includes(text(mandateKey))) expect(asOwner).not.toContain(text(mandateKey));
		});
	}

	it('puts a run\'s system on its own line under the date on a narrow list', async () => {
		viewer = 'owner';
		await renderList();
		// The system stands on a line of its own below the date, so the two never run together (U-352).
		const system = target.querySelector<HTMLElement>('tbody [data-testid="bulk-run-host-narrow"]')!;
		expect(system.classList.contains('block') && system.classList.contains('sm:hidden')).toBe(true);
		expect(system.previousSibling?.textContent).toMatch(/\d{2}:\d{2}( [AP]M)?$/);
		unmount(component!);
		component = undefined;
	});

	it('tells a mandate on the list who approves and takes back, and the owner that it is them', async () => {
		await renderList();
		expect(target.textContent).toContain(t('bulk.intro_mandate'));
		expect(target.textContent).not.toContain(t('bulk.intro'));
		unmount(component!);
		component = undefined;
		resetSettingsViewer();
		viewer = 'owner';
		await renderList();
		expect(target.textContent).toContain(t('bulk.intro'));
	});
});

describe('what the owner\'s pages say about a run\'s time and its list', () => {
	// The engine stamps a run with SQLite's `datetime('now')`: UTC, without a zone. The pages
	// show it in the viewer's time; read as local time, it stood an hour early in Zurich.
	const tz = process.env['TZ'];
	beforeEach(() => { process.env['TZ'] = 'Europe/Zurich'; viewer = 'owner'; });
	afterEach(() => { if (tz === undefined) delete process.env['TZ']; else process.env['TZ'] = tz; });

	it('shows a run\'s time in the list as the viewer\'s time, not the engine\'s UTC', async () => {
		run = makeRun({ createdAt: '2026-11-12 07:53:09' });
		await renderList();
		expect(target.textContent).toContain('08:53');
		expect(target.textContent).not.toContain('07:53');
	});

	// The engine sends this time with its zone; the page reads it as every engine time, so one
	// written without a zone, as the engine's tables stamp theirs, shows the same.
	for (const resumesAt of ['2026-11-12T07:53:09.000Z', '2026-11-12 07:53:09']) {
		it(`shows when a run goes on in the viewer's time on its page (${resumesAt})`, async () => {
			run = makeRun({ resumesAt });
			await renderDetail();
			expect(target.textContent).toContain('08:53');
			expect(target.textContent).not.toContain('07:53');
		});
	}

	const listed = (list: BulkRunDetailData['list']): BulkRunDetailData => makeRun({
		phase: 'planned', haltKey: 'listed', haltReason: 'engine English', total: 3, list,
		listFirstPage: 'https://demo.myshopify.com/products.json', listStartChecksum: 'l1',
		changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 },
	});

	it('gives a list read in one page no warning that it was read page by page', async () => {
		run = listed({ state: 'done', pagesRead: 1 });
		await renderDetail();
		expect(target.textContent).toContain(t('bulk.start.listed').replace('{n}', '3'));
		expect(target.textContent).not.toContain(t('bulk.start.list_note'));
	});

	it('warns where the list took more than one page, or the engine does not say', async () => {
		for (const list of [{ state: 'done', pagesRead: 2 }, undefined]) {
			run = listed(list);
			await renderDetail();
			expect(target.textContent).toContain(t('bulk.start.list_note'));
			unmount(component!);
			component = undefined;
		}
	});
});

describe('the reason under a value lynox leaves out, as a mandate reads it', () => {
	it('names the owner as the one who can still approve the other products', async () => {
		run = makeRun({ total: 2, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		shownTargets = [...TARGETS, { seq: 2, key: 'gid://shopify/Product/2', change: 'invalid', diff: { kind: 'none' } as BulkTarget['diff'], error: 'html_too_long', deselected: false }];
		await renderDetail();
		expect(target.textContent).toContain(t('bulk.invalid.html_too_long_mandate'));
		expect(target.textContent).not.toContain(t('bulk.invalid.html_too_long'));
	});
});
