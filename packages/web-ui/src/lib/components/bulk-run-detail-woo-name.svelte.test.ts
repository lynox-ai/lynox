import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { bulkBindAfter, bulkNameWords, bulkProbeNameAfter, bulkProbeNameAfterParts, bulkProbeNameFloor, bulkProbeNameRoom, bulkProbeTarget, bulkVisibleText } from './bulk-runs.js';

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
const i18nStub = { t: (k: string) => k, tf: (k: string, v: Record<string, string>) => `${k}:${Object.values(v).join(',')}` };
const VAR = `https://${HOST}/wp-json/wc/v3/products/239/variations/240`;
const LABEL = 'Größe M, Farbe Grün';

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
/** The whole sentence as the probe template says it, with the target text given and the host and field filled in:
 *  on a WooCommerce run the field by the shop's own name for it (U-597), on Shopify's by its own name. */
const expected = (targetText: string, host = HOST): string =>
	tf('bulk.probe.explain', { target: targetText, provider: host, host, field: host === HOST ? t('bulk.field.woocommerce.regular_price') : 'regular_price' });

describe('bulkProbeTarget', () => {
	it('names a target with a title by it, a WooCommerce product with its id, a Shopify one without', () => {
		expect(bulkProbeTarget(`http:${HOST}`, { key: KEY, title: 'Teekanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Teekanne', id: '11' });
		expect(bulkProbeTarget(`http:${HOST}`, { key: `${KEY}/`, title: 'Teekanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Teekanne', id: '11' });
		expect(bulkProbeTarget(`http:${SHOP}`, { key: 'gid://shopify/Product/42', title: 'Kanne' }, i18nStub)).toEqual({ kind: 'name', name: 'Kanne', id: null });
	});

	it('gives no id where the address is not exactly a WooCommerce product', () => {
		for (const key of [`https://${HOST}/wp-json/wc/v3/products/categories/3`, `https://${HOST}/products/11`, `https://${HOST}/?rest_route=/wc/v3/products/11`, 'not a url']) {
			expect(bulkProbeTarget(`http:${HOST}`, { key, title: 'Kanne' }, i18nStub), key).toEqual({ kind: 'name', name: 'Kanne', id: null });
		}
	});

	it('names a WooCommerce variation by its label alone in the box, with its ids to follow it', () => {
		const ids = { product: '239', variation: '240' };
		expect(bulkProbeTarget(`http:${HOST}`, { key: VAR, title: LABEL }, i18nStub)).toEqual({ kind: 'name', name: LABEL, id: null, variation: ids });
		expect(bulkProbeTarget(`http:${HOST}`, { key: `${VAR}/`, title: LABEL }, i18nStub)).toEqual({ kind: 'name', name: LABEL, id: null, variation: ids });
		// Without a label, its address, as any target without a title.
		expect(bulkProbeTarget(`http:${HOST}`, { key: VAR }, i18nStub)).toEqual({ kind: 'key', key: VAR });
	});

	it('puts after the box a product\'s id, a variation\'s ids, or nothing', () => {
		expect(bulkProbeNameAfter({ id: '11' }, { tf })).toBe('(ID 11)');
		expect(bulkProbeNameAfter({ id: null, variation: { product: '239', variation: '240' } }, { tf })).toBe('(Variante 240 von Produkt 239)');
		expect(bulkProbeNameAfter({ id: null }, { tf })).toBeNull();
	});

	it('reads no key of a workspace or data-store run as a WooCommerce address: no id, no variation', () => {
		for (const system of ['workspace', 'data_store']) {
			expect(bulkProbeTarget(system, { key: KEY, title: 'Kanne' }, i18nStub), system).toEqual({ kind: 'name', name: 'Kanne', id: null });
			expect(bulkProbeTarget(system, { key: VAR, title: LABEL }, i18nStub), system).toEqual({ kind: 'name', name: LABEL, id: null });
			expect(bulkProbeTarget(system, { key: VAR }, i18nStub), system).toEqual({ kind: 'key', key: VAR });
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

	it('glues a product\'s id whole to the box and of a variation\'s ids only the first word, in German and English', () => {
		expect(bulkProbeNameAfterParts({ id: '11' }, { tf })).toEqual({ glued: '(ID 11)', rest: '' });
		expect(bulkProbeNameAfterParts({ id: null }, { tf })).toBeNull();
		const variation = { id: null, variation: { product: '239', variation: '240' } };
		expect(bulkProbeNameAfterParts(variation, { tf })).toEqual({ glued: '(Variante', rest: ' 240 von Produkt 239)' });
		setLocale('en');
		expect(bulkProbeNameAfterParts(variation, { tf })).toEqual({ glued: '(variant', rest: ' 240 of product 239)' });
	});

	it('floors the name box at twelve characters, or the name\'s own length when shorter, never past the line', () => {
		expect(bulkProbeNameFloor(LABEL)).toBe('min(100%, 12ch)');
		expect(bulkProbeNameFloor('Teekanne Gusseisen 0,8 l')).toBe('min(100%, 12ch)');
		expect(bulkProbeNameFloor('Kanne')).toBe('min(100%, 5ch)');
		// A combining mark takes no width of its own.
		expect(bulkProbeNameFloor(`Gro${String.fromCodePoint(0x308)}`)).toBe('min(100%, 3ch)');
		// An emoji joined from seven code points draws as one character.
		const family = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466].map((c) => String.fromCodePoint(c)).join('');
		expect(bulkProbeNameFloor(family)).toBe('min(100%, 1ch)');
		expect(bulkProbeNameFloor(`Tee ${family}`)).toBe('min(100%, 5ch)');
	});

	it('leaves room on the name box\'s last line for an id of any length, a variation\'s ids and a bound mark', () => {
		expect(bulkProbeNameRoom(null, false)).toBeNull();
		expect(bulkProbeNameRoom(null, true)).toBe('calc(100% - 1ch)');
		expect(bulkProbeNameRoom('(ID 11)', false)).toBe('calc(100% - 9ch)');
		expect(bulkProbeNameRoom('(ID 48213)', true)).toBe('calc(100% - 13ch)');
		// Any text glued to the box counts by its length the same way.
		expect(bulkProbeNameRoom('(Variante 240 von Produkt 239)', false)).toBe('calc(100% - 32ch)');
		expect(bulkProbeNameRoom('(variant 240 of product 239)', true)).toBe('calc(100% - 31ch)');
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

	// Every probe sentence that names its target: with fields or the whole target, sent once or found
	// on a second look. The box holds the label alone, the ids follow it outside, and lynox's word for
	// a variation stands nowhere before it.
	const PROBE_SENTENCES = [
		{ key: 'bulk.probe.explain', fields: ['regular_price'], found: false },
		{ key: 'bulk.probe.explain_whole', fields: [], found: false },
		{ key: 'bulk.probe.explain_found', fields: ['regular_price'], found: true },
		{ key: 'bulk.probe.explain_found_whole', fields: [], found: true },
	] as const;

	it('finds the target in every probe sentence it names', () => {
		for (const { key } of PROBE_SENTENCES) {
			expect(t(key), key).toContain('{target}');
			setLocale('en');
			expect(t(key), key).toContain('{target}');
			setLocale('de');
		}
	});

	for (const probe of PROBE_SENTENCES) {
		it(`names a WooCommerce variation in „${probe.key}“ by its label in the value box, its ids after it`, async () => {
			run = makeRun({ probe: { key: VAR, fields: [...probe.fields], found: probe.found } });
			targets = [wooTarget(LABEL, VAR)];
			await render();
			const text = sentence()?.textContent ?? '';
			expect(text).toBe(tf(probe.key, { target: `${LABEL}\u00A0(Variante 240 von Produkt 239)`, provider: HOST, host: HOST, field: t('bulk.field.woocommerce.regular_price') }));
			const box = sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]');
			expect(box?.textContent).toBe(LABEL);
			expect(box?.tagName).toBe('BDI');
			expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')?.textContent).toBe('(Variante 240 von Produkt 239)');
			// The ids stand outside the box, after it, and the box leaves room on its last line for their
			// first word only; a full stop right after the target follows their last word, not that line.
			expect(box?.contains(sentence()?.querySelector('[data-testid="bulk-probe-id"]') ?? null)).toBe(false);
			expect(box?.style.maxWidth).toBe('calc(100% - 11ch)');
			expect(text).not.toContain('Variante:');
			expect(text).not.toContain('::');
			expect(text).not.toContain('/wp-json/');
		});
	}

	it('says a variation in the probe sentence in English the same way', async () => {
		setLocale('en');
		run = makeRun({ probe: { key: VAR, fields: ['regular_price'] } });
		targets = [wooTarget(LABEL, VAR)];
		await render();
		const text = sentence()?.textContent ?? '';
		expect(text).toBe(expected(`${LABEL}\u00A0(variant 240 of product 239)`));
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')?.textContent).toBe(LABEL);
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')?.textContent).toBe('(variant 240 of product 239)');
		expect(text).not.toContain('Variant:');
		expect(text).not.toContain('::');
	});

	it('keeps only a variation\'s first id word on the box\'s line and lets the rest wrap, in German', async () => {
		run = makeRun({ probe: { key: VAR, fields: ['regular_price'] } });
		targets = [wooTarget(LABEL, VAR)];
		await render();
		const box = sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]');
		const id = sentence()?.querySelector('[data-testid="bulk-probe-id"]');
		const rest = id?.querySelector('[data-testid="bulk-probe-id-rest"]');
		// The box leaves room for the no-break space, „(Variante“ and one character: 9 + 2.
		expect(box?.style.maxWidth).toBe('calc(100% - 11ch)');
		expect(id?.firstChild?.textContent).toBe('(Variante');
		expect(rest?.textContent).toBe(' 240 von Produkt 239)');
		expect(rest?.className).toBe('whitespace-normal');
		// The glued part stands in the line that does not wrap, the rest wraps inside it.
		expect(id?.closest('.whitespace-nowrap')?.contains(box ?? null)).toBe(true);
		// The full stop after the target follows the rest's last word, in the bound span.
		const bound = sentence()?.querySelector('[data-testid="bulk-bound"]');
		expect(bound?.textContent).toBe(`${LABEL}\u00A0(Variante 240 von Produkt 239).`);
		expect(bound?.lastChild?.textContent).toBe('.');
		expect(bound?.contains(rest ?? null)).toBe(true);
	});

	it('keeps only a variation\'s first id word on the box\'s line and lets the rest wrap, in English', async () => {
		setLocale('en');
		run = makeRun({ probe: { key: VAR, fields: ['regular_price'] } });
		targets = [wooTarget(LABEL, VAR)];
		await render();
		const box = sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]');
		const id = sentence()?.querySelector('[data-testid="bulk-probe-id"]');
		// „(variant“ and the two characters more: 8 + 2.
		expect(box?.style.maxWidth).toBe('calc(100% - 10ch)');
		expect(id?.firstChild?.textContent).toBe('(variant');
		expect(id?.querySelector('[data-testid="bulk-probe-id-rest"]')?.textContent).toBe(' 240 of product 239)');
		expect(sentence()?.querySelector('[data-testid="bulk-bound"]')?.textContent).toBe(`${LABEL}\u00A0(variant 240 of product 239).`);
	});

	it('keeps a product\'s id glued whole, with no part that wraps', async () => {
		await render();
		const id = sentence()?.querySelector('[data-testid="bulk-probe-id"]');
		// The id span holds its text alone, as before a variation's ids were cut.
		expect(id?.childNodes).toHaveLength(1);
		expect(id?.firstChild?.nodeType).toBe(Node.TEXT_NODE);
		expect(id?.textContent).toBe('(ID 11)');
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id-rest"]')).toBeNull();
	});

	it('puts the floor on the name box of a product, a variation and a name without an id', async () => {
		await render();
		expect(sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]')?.style.minWidth).toBe('min(100%, 12ch)');
		if (component) unmount(component);
		run = makeRun({ probe: { key: VAR, fields: ['regular_price'] } });
		targets = [wooTarget(LABEL, VAR)];
		await render();
		expect(sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]')?.style.minWidth).toBe('min(100%, 12ch)');
		if (component) unmount(component);
		run = makeRun({ targetSystem: `http:${SHOP}`, probe: { key: 'gid://shopify/Product/42', fields: ['regular_price'] } });
		targets = [wooTarget('Kanne', 'gid://shopify/Product/42')];
		await render();
		expect(sentence()?.querySelector<HTMLElement>('[data-testid="bulk-probe-name"]')?.style.minWidth).toBe('min(100%, 5ch)');
	});

	it('puts a variation\'s address in the value box when the read answered no label', async () => {
		run = makeRun({ probe: { key: VAR, fields: ['regular_price'] } });
		targets = [wooTarget(undefined, VAR)];
		await render();
		expect(sentence()?.querySelector('[data-testid="bulk-probe-key"]')?.textContent).toBe(VAR);
		expect(sentence()?.querySelector('[data-testid="bulk-probe-name"]')).toBeNull();
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')).toBeNull();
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

// The targets table names a WooCommerce product as the probe sentence does: by the name its read
// answered, in the name box, with its id below; its address only where the read answered no name.
describe('the targets table', () => {
	const row = (seq: number): Element | null => target.querySelector(`[data-testid="bulk-target-row"][data-seq="${String(seq)}"]`);
	const rows = (): Element[] => [...target.querySelectorAll('[data-testid="bulk-target-row"]')];

	it('names a WooCommerce product by its name in the box, with its id below, not by its address', async () => {
		targets = [wooTarget('Teekanne Gusseisen 0,8 l', KEY, 1), wooTarget('Becher', `https://${HOST}/wp-json/wc/v3/products/0012`, 2)];
		await render();
		expect(rows()).toHaveLength(2);
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-title"]')?.textContent)).toEqual(['Teekanne Gusseisen 0,8 l', 'Becher']);
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-woo-id"]')?.textContent)).toEqual([tf('bulk.target.woo_id', { n: '11' }), tf('bulk.target.woo_id', { n: '12' })]);
		expect(row(1)?.querySelector('[data-testid="bulk-target-key"]')).toBeNull();
		expect(row(1)?.textContent).not.toContain('/wp-json/');
		// The id stands below the name, on a line of its own, and breaks inside where a line is too short.
		const id = row(1)?.querySelector('[data-testid="bulk-target-woo-id"]');
		const title = row(1)?.querySelector('[data-testid="bulk-target-title"]');
		expect(id?.classList.contains('block')).toBe(true);
		expect(id?.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
		// The name stands in the name box, as a Shopify title does.
		expect(title?.classList.contains('inline-block')).toBe(true);
		expect(title !== null && title !== undefined && id !== null && id !== undefined && (title.compareDocumentPosition(id) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
	});

	it('shows the address where the read answered no name', async () => {
		targets = [wooTarget(undefined, KEY, 1), wooTarget('   ', `https://${HOST}/wp-json/wc/v3/products/12`, 2)];
		await render();
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-key"]')?.textContent)).toEqual([KEY, `https://${HOST}/wp-json/wc/v3/products/12`]);
		expect(target.querySelector('table [data-testid="bulk-target-woo-id"]')).toBeNull();
		expect(target.querySelector('table [data-testid="bulk-target-title"]')).toBeNull();
	});

	it('keeps the address of a target that is neither a product nor a variation, even with a name', async () => {
		const category = `https://${HOST}/wp-json/wc/v3/products/categories/3`;
		targets = [wooTarget('Kannen', category, 1)];
		await render();
		expect(row(1)?.querySelector('[data-testid="bulk-target-key"]')?.textContent).toBe(category);
		expect(target.querySelector('table [data-testid="bulk-target-title"]')).toBeNull();
		expect(target.querySelector('table [data-testid="bulk-target-woo-id"]')).toBeNull();
		expect(target.querySelector('table [data-testid="bulk-target-woo-variation"]')).toBeNull();
	});

	it('names a WooCommerce variation by „Variante: “ and its label, with the variation\'s and its product\'s id below', async () => {
		targets = [wooTarget(LABEL, VAR, 1), wooTarget('Größe L', `https://${HOST}/shop/wp-json/wc/v3/products/0239/variations/0241/`, 2)];
		await render();
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-title"]')?.textContent)).toEqual([`Variante: ${LABEL}`, 'Variante: Größe L']);
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-woo-variation"]')?.textContent)).toEqual(['(Variante 240 von Produkt 239)', '(Variante 241 von Produkt 239)']);
		expect(row(1)?.querySelector('[data-testid="bulk-target-key"]')).toBeNull();
		expect(row(1)?.querySelector('[data-testid="bulk-target-woo-id"]')).toBeNull();
		expect(row(1)?.textContent).not.toContain('/wp-json/');
		// The ids stand below the label, on a line of their own.
		const ids = row(1)?.querySelector('[data-testid="bulk-target-woo-variation"]');
		const title = row(1)?.querySelector('[data-testid="bulk-target-title"]');
		expect(ids?.classList.contains('block')).toBe(true);
		expect(title !== null && title !== undefined && ids !== null && ids !== undefined && (title.compareDocumentPosition(ids) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
	});

	it('adds no handle or number to a variation\'s label another variation holds too: the ids below tell them apart', async () => {
		targets = [
			{ ...wooTarget('Größe M', VAR, 1), titleShared: true, handle: 'shirt-m' } as BulkTarget,
			{ ...wooTarget('Größe M', `https://${HOST}/wp-json/wc/v3/products/300/variations/301`, 2), titleShared: true } as BulkTarget,
		];
		await render();
		expect(target.querySelector('table [data-testid="bulk-target-second"]')).toBeNull();
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-woo-variation"]')?.textContent)).toEqual(['(Variante 240 von Produkt 239)', '(Variante 301 von Produkt 300)']);
	});

	it('shows a variation\'s label as text, its hidden characters visible', async () => {
		targets = [wooTarget('Farbe <b>Grün</b> \u202Egnirts\u202C', VAR, 1)];
		await render();
		const title = row(1)?.querySelector('[data-testid="bulk-target-title"]');
		expect(title?.querySelector('b')).toBeNull();
		expect(title?.textContent).toBe(`Variante: ${bulkVisibleText('Farbe <b>Grün</b> \u202Egnirts\u202C')}`);
		expect(title?.textContent).not.toMatch(/[\u202E\u202C]/);
	});

	it('keeps the address of a variation whose read answered no label', async () => {
		targets = [wooTarget(undefined, VAR, 1), wooTarget('  ', `https://${HOST}/wp-json/wc/v3/products/239/variations/241`, 2)];
		await render();
		expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-key"]')?.textContent)).toEqual([VAR, `https://${HOST}/wp-json/wc/v3/products/239/variations/241`]);
		expect(target.querySelector('table [data-testid="bulk-target-title"]')).toBeNull();
		expect(target.querySelector('table [data-testid="bulk-target-woo-variation"]')).toBeNull();
	});

	it('names a variation\'s changed field by the shop\'s word, as a product\'s', async () => {
		targets = [wooTarget(LABEL, VAR, 1)];
		await render();
		expect(row(1)?.querySelector('[data-testid="bulk-field-name"]')?.textContent?.trim()).toBe(`${t('bulk.field.woocommerce.regular_price')}:`);
		expect(row(1)?.querySelector('[data-testid="bulk-field-own-name"]')).toBeNull();
	});

	it('says a variation in English the same way', async () => {
		setLocale('en');
		targets = [wooTarget(LABEL, VAR, 1)];
		await render();
		expect(row(1)?.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe(`Variant: ${LABEL}`);
		expect(row(1)?.querySelector('[data-testid="bulk-target-woo-variation"]')?.textContent).toBe('(variant 240 of product 239)');
		expect(t('bulk.target.woo_variation_id')).toBe('(variant {v} of product {p})');
		expect(row(1)?.querySelector('[data-testid="bulk-field-name"]')?.textContent?.trim()).toBe('Regular price:');
	});

	it('names a WooCommerce product an undo deletes by its name, with its id below, not by its address', async () => {
		run = makeRun({ kind: 'undo', phase: 'previewed', undone: 0, sourceRunId: 'r0', total: 1, applied: 0, haltReason: null, haltKey: null, probe: null,
			changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
		targets = [{ ...wooTarget('Teekanne Gusseisen 0,8 l', KEY, 1), change: 'delete', diff: { kind: 'none' } } as BulkTarget];
		await render();
		const list = target.querySelector('[data-testid="bulk-undo-creates"]')?.parentElement;
		expect(list?.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe('Teekanne Gusseisen 0,8 l');
		expect(list?.querySelector('[data-testid="bulk-target-woo-id"]')?.textContent).toBe(tf('bulk.target.woo_id', { n: '11' }));
		expect(list?.querySelector('[data-testid="bulk-target-key"]')).toBeNull();
		expect(list?.textContent).not.toContain('/wp-json/');
	});

	it('shows a name as text, its hidden characters visible', async () => {
		targets = [wooTarget('Kanne <b>Set</b> \u202Egnirts\u202C', KEY, 1)];
		await render();
		const title = row(1)?.querySelector('[data-testid="bulk-target-title"]');
		expect(title?.querySelector('b')).toBeNull();
		expect(title?.textContent).toBe(bulkVisibleText('Kanne <b>Set</b> \u202Egnirts\u202C'));
		expect(title?.textContent).not.toMatch(/[\u202E\u202C]/);
	});

	it('names a Shopify product with a blank title by its number, as the probe sentence does, without an empty box', async () => {
		run = makeRun({ targetSystem: `http:${SHOP}`, probe: { key: 'gid://shopify/Product/42', fields: ['regular_price'] } });
		targets = [wooTarget('   ', 'gid://shopify/Product/42', 1)];
		await render();
		expect(row(1)?.querySelector('[data-testid="bulk-target-title"]')).toBeNull();
		expect(row(1)?.querySelector('[data-testid="bulk-target-admin"]')?.textContent).toContain(tf('bulk.target.product', { n: '42' }));
		expect(sentence()?.textContent).toBe(expected(tf('bulk.target.product', { n: '42' }), SHOP));
	});

	it('control: a Shopify product keeps its admin link and shows no id line', async () => {
		run = makeRun({ targetSystem: `http:${SHOP}`, probe: { key: 'gid://shopify/Product/42', fields: ['regular_price'] } });
		targets = [wooTarget('Kanne Gusseisen', 'gid://shopify/Product/42', 1)];
		await render();
		expect(row(1)?.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe('Kanne Gusseisen');
		expect(row(1)?.querySelector('[data-testid="bulk-target-admin"]')).not.toBeNull();
		expect(row(1)?.querySelector('[data-testid="bulk-target-woo-id"]')).toBeNull();
	});
	// A workspace or data-store run keys its targets by whatever string its plan chose: one shaped like a
	// shop's product or variation address is still just a key there, with no WooCommerce name or field label.
	for (const system of ['workspace', 'data_store'] as const) {
		it(`keeps the plain key of a ${system} run whose keys look like a WooCommerce product and variation`, async () => {
			run = makeRun({ targetSystem: system, probe: { key: VAR, fields: ['regular_price'] } });
			targets = [wooTarget('Kanne', KEY, 1), wooTarget(LABEL, VAR, 2)];
			await render();
			expect(rows().map((r) => r.querySelector('[data-testid="bulk-target-key"]')?.textContent)).toEqual([KEY, VAR]);
			expect(target.querySelector('table [data-testid="bulk-target-woo-id"]')).toBeNull();
			expect(target.querySelector('table [data-testid="bulk-target-woo-variation"]')).toBeNull();
			expect(target.textContent).not.toContain('Variante');
			expect(target.textContent).not.toContain('(ID ');
			// The changed field keeps its own name, not the shop's word for it.
			for (const r of rows()) {
				expect(r.querySelector('[data-testid="bulk-field-name"]')?.textContent).not.toContain(t('bulk.field.woocommerce.regular_price'));
				expect(r.querySelector('[data-testid="bulk-field-name"]')?.textContent).toContain('regular_price');
			}
			// The probe sentence names the variation-shaped key's target by its title, with no ids after it.
			expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')).toBeNull();
			expect(sentence()?.textContent).not.toContain('Variante');
			expect(sentence()?.textContent).not.toContain(t('bulk.field.woocommerce.regular_price'));
		});

		it(`shows the probe of a ${system} run by its key where the read answered no title`, async () => {
			run = makeRun({ targetSystem: system, probe: { key: KEY, fields: ['regular_price'] } });
			targets = [wooTarget(undefined, KEY, 1)];
			await render();
			expect(sentence()?.querySelector('[data-testid="bulk-probe-key"]')?.textContent).toBe(KEY);
			expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')).toBeNull();
		});
	}

	it('control: the same keys on an external run get the WooCommerce display', async () => {
		run = makeRun({ probe: { key: VAR, fields: ['regular_price'] } });
		targets = [wooTarget('Kanne', KEY, 1), wooTarget(LABEL, VAR, 2)];
		await render();
		expect(row(1)?.querySelector('[data-testid="bulk-target-woo-id"]')?.textContent).toBe('(ID 11)');
		expect(row(2)?.querySelector('[data-testid="bulk-target-woo-variation"]')?.textContent).toBe('(Variante 240 von Produkt 239)');
		expect(row(2)?.querySelector('[data-testid="bulk-field-name"]')?.textContent?.trim()).toBe(`${t('bulk.field.woocommerce.regular_price')}:`);
		expect(sentence()?.querySelector('[data-testid="bulk-probe-id"]')?.textContent).toBe('(Variante 240 von Produkt 239)');
	});
});
