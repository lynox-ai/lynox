import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { bulkBindAfter, bulkNameWords, bulkProbeNameRoom, bulkProbeTarget, bulkVisibleText } from './bulk-runs.js';

// The probe sentence names its target as U-550 says: the name the store's read answered in the value
// box, a WooCommerce product's id after it; without a name „Produkt <Zahl>“ for a Shopify product, else
// the address in the value box. The name is the store's text: shown as text, its control and bidi
// characters made visible.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const HOST = 'shop.example.com';
const SHOP = 'demo.myshopify.com';
const KEY = `https://${HOST}/wp-json/wc/v3/products/11`;
const i18nStub = { tf: (k: string, v: Record<string, string>) => `${k}:${Object.values(v).join(',')}` };

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-12-05T18:00:00Z', targetSystem: `http:${HOST}`, phase: 'writing', total: 20,
		changes: { update: 20, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: 'probeRequired', haltKey: 'probeRequired',
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 20, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: { key: KEY, fields: ['regular_price'] }, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}
const wooTarget = (title: string | undefined, key = KEY, seq = 1): BulkTarget => ({
	seq, key, change: 'update', error: null, deselected: false, written: true,
	diff: { kind: 'fields', fields: [{ field: 'regular_price', before: '13.00', after: '14.00' }] },
	...(title === undefined ? {} : { title }),
}) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];
let locale: ReturnType<typeof getLocale>;

beforeEach(() => {
	locale = getLocale();
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [wooTarget('Teekanne Gusseisen 0,8 l')];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(locale);
});

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const sentence = (): Element | null => target.querySelector('[data-testid="bulk-probe-explain"]');
/** The whole sentence as the probe template says it, with the target text given and the host and field filled in. */
const expected = (targetText: string, host = HOST): string =>
	tf('bulk.probe.explain', { target: targetText, provider: host, host, field: 'regular_price' });

describe('bulkProbeTarget', () => {
	it('names a target with a title by it, a WooCommerce product with its id, a Shopify one without', () => {
		expect(bulkProbeTarget(`http:${HOST}`, { key: KEY, title: 'Teekanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Teekanne', id: '11' });
		expect(bulkProbeTarget(`http:${HOST}`, { key: `${KEY}/`, title: 'Teekanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Teekanne', id: '11' });
		expect(bulkProbeTarget(`http:${SHOP}`, { key: 'gid://shopify/Product/42', title: 'Kanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Kanne', id: null });
	});

	it('gives no id where the address is not exactly a WooCommerce product', () => {
		for (const key of [`https://${HOST}/wp-json/wc/v3/products/11/variations/3`, `https://${HOST}/products/11`, `https://${HOST}/?rest_route=/wc/v3/products/11`, 'not a url']) {
			expect(bulkProbeTarget(`http:${HOST}`, { key, title: 'Kanne' }, i18nStub), key).toEqual({ kind: 'name', name: 'Kanne', id: null });
		}
	});

	it('falls back to „Produkt <Zahl>“ for a Shopify product and to the address otherwise, a blank title as none', () => {
		expect(bulkProbeTarget(`http:${SHOP}`, { key: 'gid://shopify/Product/42' }, i18nStub)).toEqual({ kind: 'product', text: 'bulk.target.product:42' });
		expect(bulkProbeTarget(`http:${HOST}`, { key: KEY }, i18nStub)).toEqual({ kind: 'key', key: KEY });
		expect(bulkProbeTarget(`http:${HOST}`, { key: KEY, title: '  ' }, i18nStub)).toEqual({ kind: 'key', key: KEY });
	});

	it('marks every hidden character of an address without a name, also one running text keeps between letters (U-610)', () => {
		const key = `https://${HOST}/p/\u05D0\u200C\u05D1`;
		expect(bulkProbeTarget(`http:${HOST}`, { key }, i18nStub)).toEqual({ kind: 'key', key: `https://${HOST}/p/\u05D0\u27E8U+200C\u27E9\u05D1` });
	});

	it('makes control and bidi characters visible in the name and in the address', () => {
		const shown = bulkProbeTarget(`http:${HOST}`, { key: KEY, title: 'Kanne \u202Egnirts\u202C\u0007' }, i18nStub);
		expect(shown).toEqual({ kind: 'name', name: bulkVisibleText('Kanne \u202Egnirts\u202C\u0007'), id: '11' });
		expect(JSON.stringify(shown)).not.toMatch(/[\u202E\u202C\u0007]/);
		const address = bulkProbeTarget(`http:${HOST}`, { key: `${KEY}\u202E\u0007` }, i18nStub);
		expect(address).toEqual({ kind: 'key', key: `${KEY}\u27E8U+202E\u27E9\u27E8U+0007\u27E9` });
		expect(JSON.stringify(address)).not.toMatch(/[\u202E\u0007]/);
	});

	it('cuts a name only at its spaces', () => {
		expect(bulkNameWords('Teekanne Gusseisen-Set 0,8 l')).toEqual(['Teekanne ', 'Gusseisen-Set ', '0,8 ', 'l']);
		expect(bulkNameWords('a.b/c')).toEqual(['a.b/c']);
	});

	it('keeps a no-break space inside its piece', () => {
		expect(bulkNameWords('Kanne 0,8\u00A0l')).toEqual(['Kanne ', '0,8\u00A0l']);
	});

	it('reads a WooCommerce id without its leading zeros', () => {
		expect(bulkProbeTarget(`http:${HOST}`, { key: `https://${HOST}/wp-json/wc/v3/products/0011`, title: 'Kanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Kanne', id: '11' });
		expect(bulkProbeTarget(`http:${HOST}`, { key: `https://${HOST}/wp-json/wc/v3/products/0`, title: 'Kanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Kanne', id: '0' });
	});

	it('leaves room on the name box\'s last line for an id of any length and a bound mark', () => {
		expect(bulkProbeNameRoom(null, false)).toBeNull();
		expect(bulkProbeNameRoom(null, true)).toBe('calc(100% - 1ch)');
		expect(bulkProbeNameRoom('11', false)).toBe('calc(100% - 9ch)');
		expect(bulkProbeNameRoom('48213', true)).toBe('calc(100% - 13ch)');
	});
});

describe('bulkBindAfter (U-550 N1)', () => {
	it('takes the punctuation right after a boxed value into its slot, and the rest stays text', () => {
		expect(bulkBindAfter([{ text: 'at ' }, { slot: 'host' }, { text: '. What the run' }], ['host'])).toEqual([{ text: 'at ' }, { slot: 'host', after: '.' }, { text: ' What the run' }]);
		expect(bulkBindAfter([{ slot: 'target' }, { text: '.' }], ['target'])).toEqual([{ slot: 'target', after: '.' }]);
		expect(bulkBindAfter([{ slot: 'field' }, { text: '\u201C alles' }], ['field-not-boxed'])).toEqual([{ slot: 'field', after: '' }, { text: '\u201C alles' }]);
	});

	it('binds nothing when a space, a word or another slot follows, or nothing at all', () => {
		expect(bulkBindAfter([{ slot: 'host' }, { text: ' und sieh nach.' }], ['host'])).toEqual([{ slot: 'host', after: '' }, { text: ' und sieh nach.' }]);
		expect(bulkBindAfter([{ slot: 'host' }, { slot: 'target' }], ['host', 'target'])).toEqual([{ slot: 'host', after: '' }, { slot: 'target', after: '' }]);
		expect(bulkBindAfter([{ slot: 'host' }], ['host'])).toEqual([{ slot: 'host', after: '' }]);
	});
});

describe('the probe sentence (U-550)', () => {
	it('names a WooCommerce product by its name in the value box, with its id after it', async () => {
		await render();
		expect(sentence()?.textContent).toBe(expected('Teekanne Gusseisen 0,8 l\u00A0(ID 11)'));
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')?.textContent).toBe('Teekanne Gusseisen 0,8 l');
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')?.tagName).toBe('BDI');
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')?.textContent).toBe('(ID 11)');
		expect(sentence()?.textContent).not.toContain('/wp-json/');
	});

	it('sizes the name box by the id it leaves room for, five digits included', async () => {
		const key = `https://${HOST}/wp-json/wc/v3/products/48213`;
		run = makeRun({ probe: { key, fields: ['regular_price'] } });
		targets = [wooTarget('Teekanne Gusseisen 0,8 l', key)];
		await render();
		const box = sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]');
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')?.textContent).toBe('(ID 48213)');
		expect(box?.style.maxWidth).toBe('calc(100% - 13ch)');
	});

	it('leaves a host box that nothing is bound to free to take the full width', async () => {
		await render();
		const hosts = [...(sentence()?.querySelectorAll('[data-testid="bulk-host"]') ?? [])];
		expect(hosts).toHaveLength(1);
		expect(hosts[0]!.closest('[data-testid="bulk-bound"]')).toBeNull();
		expect(hosts[0]!.className).not.toContain('whitespace-normal');
		expect(hosts[0]!.className).toContain('max-w-full');
	});

	it('says the id in English the same way', async () => {
		setLocale('en');
		await render();
		expect(sentence()?.textContent).toBe(expected('Teekanne Gusseisen 0,8 l\u00A0(ID 11)'));
		expect(t('bulk.target.woo_id')).toBe('(ID {n})');
		// The host before „. What the run …“ in the confirm sentence keeps its full stop.
		const confirm = target.querySelector('[data-testid="bulk-probe-confirm"]');
		const bound = [...(confirm?.querySelectorAll('[data-testid="bulk-bound"]') ?? [])];
		expect(bound.map((b) => b.textContent)).toContain(`${HOST}.`);
		expect(bound.find((b) => b.textContent === `${HOST}.`)?.querySelector('[data-testid="bulk-host"]')?.className).toContain('whitespace-normal');
	});

	it('names a Shopify product by its title in the value box, without an id', async () => {
		run = makeRun({ targetSystem: `http:${SHOP}`, probe: { key: 'gid://shopify/Product/42', fields: ['regular_price'] } });
		targets = [wooTarget('Kanne Gusseisen', 'gid://shopify/Product/42')];
		await render();
		expect(sentence()?.textContent).toBe(expected('Kanne Gusseisen', SHOP));
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')?.textContent).toBe('Kanne Gusseisen');
		// A name without an id at the end of a clause keeps the full stop on its box's last line.
		const bound = sentence()?.querySelector('[data-testid="bulk-bound"]');
		expect(bound?.querySelector('[data-testid="bulk-probe-name"]')).not.toBeNull();
		expect(bound?.textContent).toBe('Kanne Gusseisen.');
		expect(bound?.className).toContain('whitespace-nowrap');
		expect(bound?.querySelector('[data-testid="bulk-probe-name"]')?.className).toContain('whitespace-normal');
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')).toBeNull();
	});

	it('puts the address in the value box when the read answered no name', async () => {
		targets = [wooTarget(undefined)];
		await render();
		expect(sentence()?.textContent).toBe(expected(KEY));
		expect(sentence()?.querySelector('[data-testid="bulk-probe-key"]')?.textContent).toBe(KEY);
		const bound = sentence()?.querySelector('[data-testid="bulk-bound"]');
		expect(bound?.textContent).toBe(`${KEY}.`);
		expect(bound?.querySelector('[data-testid="bulk-probe-key"]')?.className).toContain('whitespace-normal');
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')).toBeNull();
	});

	it('shows an address written right to left in storage order, left to right, each of its pieces as well (U-610)', async () => {
		const key = `https://${HOST}/p/\u05D0\u05D1-12`;
		run = makeRun({ probe: { key, fields: ['regular_price'] } });
		targets = [wooTarget(undefined, key)];
		await render();
		const box = sentence()?.querySelector('[data-testid="bulk-probe-key"]') as HTMLElement;
		expect(box.textContent).toBe(key);
		expect(box.getAttribute('dir')).toBe('ltr');
		expect(box.className).toContain('[unicode-bidi:isolate-override] [direction:ltr]');
		const pieces = [...box.querySelectorAll('span')];
		expect(pieces.length).toBeGreaterThan(0);
		for (const piece of pieces) expect(piece.className).toContain('[unicode-bidi:isolate-override] [direction:ltr]');
	});

	it('shows a name the engine decoded as it reads, as text', async () => {
		targets = [wooTarget('Kanne & Becher <b>Set</b>')];
		await render();
		expect(sentence()?.textContent).toBe(expected('Kanne & Becher <b>Set</b>\u00A0(ID 11)'));
		expect(sentence()?.querySelector('b')).toBeNull();
	});

	it('takes the name of the probe\'s own target, not of another loaded target', async () => {
		targets = [wooTarget('Andere Kanne', `https://${HOST}/wp-json/wc/v3/products/12`, 2), wooTarget('Teekanne Gusseisen 0,8 l', KEY, 3)];
		await render();
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')?.textContent).toBe('Teekanne Gusseisen 0,8 l');
		expect(sentence()?.textContent).not.toContain('Andere Kanne');
	});

	it('shows control and bidi characters in a name made visible, none of them raw', async () => {
		targets = [wooTarget('Kanne \u202Egnirts\u202C')];
		await render();
		const text = sentence()?.textContent ?? '';
		expect(text).toContain(bulkVisibleText('Kanne \u202Egnirts\u202C'));
		expect(text).not.toMatch(/[\u202E\u202C]/);
	});
});
