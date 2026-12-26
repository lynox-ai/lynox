import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { bulkTargetName, bulkTargetLabel, bulkLanguageName, bulkProbeTarget, bulkProbeNameRoom } from './bulk-runs.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

// A Shopify target is named „Produkt <Zahl>“, linked to the product in the store's admin. Before,
// the page showed the raw key `gid://shopify/Product/…`. No title: the engine keeps only the fields
// a run writes in a target's before-image, so a run that writes SEO fields holds no title at all.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const fieldsDiff = (before: string, after: string): BulkTarget['diff'] =>
	({ kind: 'fields', fields: [{ field: 'seo_title', before, after }] }) as BulkTarget['diff'];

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
const written = (seq: number, undone: boolean): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}`, change: 'update', diff: fieldsDiff('', `Neu ${seq}`), error: null, deselected: false, written: true, undone }) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];
let opened: string[];
let viewer: 'owner' | 'mandate';

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [written(1, true), written(2, true)];
	opened = [];
	viewer = 'owner';
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer });
		// `changed=1`: as the engine serves it, the changed targets, the written ones first.
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: (page[3] ? targets.filter((x) => x.change !== 'unchanged').sort((a, b) => Number(b.written === true) - Number(a.written === true) || a.seq - b.seq) : targets).slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: (id: string) => opened.push(id) } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

// The shapes the engine stores (bulk-preview `beforeOverFields`): the before-image holds only the
// fields the run writes. A SEO run holds no title; a run that rewrites the title holds the OLD one.
const seoTarget = (seq: number): BulkTarget =>
	({ ...written(seq, false), before: { absent: false, value: { seo_title: `SEO ${seq}`, seo_description: '' } } }) as unknown as BulkTarget;
const titleTarget = (seq: number, oldTitle: string): BulkTarget =>
	({ ...written(seq, false), diff: fieldsDiff(oldTitle, `Neu ${seq}`), before: { absent: false, value: { title: oldTitle } } }) as unknown as BulkTarget;
const SHOP = 'http:demo.myshopify.com';
const i18nStub = { tf: (k: string, v: Record<string, string>) => `${k}:${v['n']}` };
const adminLinks = (): HTMLAnchorElement[] => [...target.querySelectorAll<HTMLAnchorElement>('[data-testid="bulk-target-admin"]')];

describe('bulkTargetName', () => {
	it('names a Shopify product by its number and the admin link on the run\'s host', () => {
		expect(bulkTargetName(SHOP, { key: 'gid://shopify/Product/42' })).toEqual({ number: '42', adminUrl: 'https://demo.myshopify.com/admin/products/42' });
	});

	it('gives no link and no number to a key that is not exactly a product gid', () => {
		for (const key of ['gid://shopify/Product/42?x=1', 'gid://shopify/ProductVariant/42', 'gid://shopify/Product/', 'gid://shopify/Product/4a2',
			' gid://shopify/Product/42', 'gid://shopify/Product/42\n', 'https://evil.example/gid://shopify/Product/42', 'gid://shopify/Collection/42']) {
			expect(bulkTargetName(SHOP, { key })).toEqual({ number: null, adminUrl: null });
		}
	});

	it('takes the host from the run and only a Shopify store host', () => {
		expect(bulkTargetName('http:evil.example', { key: 'gid://shopify/Product/42' }).adminUrl).toBeNull();
		expect(bulkTargetName('local', { key: 'gid://shopify/Product/42' }).adminUrl).toBeNull();
	});

	it('names it in a sentence as „Produkt <Zahl>“, anything else by its key', () => {
		expect(bulkTargetLabel(SHOP, { key: 'gid://shopify/Product/42' }, i18nStub)).toBe('bulk.target.product:42');
		expect(bulkTargetLabel('local', { key: 'a/b.md' }, i18nStub)).toBe('a/b.md');
		// A key is a name: a joiner between letters is marked too (U-610).
		expect(bulkTargetLabel('local', { key: 'a\u200Cb.md' }, i18nStub)).toBe('a\u27E8U+200C\u27E9b.md');
	});
});

describe('a Shopify run\'s page', () => {
	it('names each target of a SEO run „Produkt <Zahl>“ with its admin link, in a new tab, and no raw key', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2 });
		targets = [seoTarget(1), seoTarget(2)];
		await render();
		const links = adminLinks();
		expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://demo.myshopify.com/admin/products/1', 'https://demo.myshopify.com/admin/products/2']);
		for (const a of links) {
			expect(a.getAttribute('target')).toBe('_blank');
			expect(a.getAttribute('rel')).toBe('noopener noreferrer');
			// The arrow is not read out; the link reads „Produkt <Zahl>“.
			expect(a.querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe('↗');
		}
		expect(links[0]!.textContent).toContain(tf('bulk.target.product', { n: '1' }));
		expect(target.textContent).not.toContain('gid://shopify/Product/1');
	});

	it('names the changed field by its label, not its raw name, as the sent-unchanged line does', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		targets = [seoTarget(1)];
		await render();
		const names = [...target.querySelectorAll('[data-testid="bulk-field-name"]')].map((e) => e.textContent?.trim());
		expect(names).toEqual([`${t('bulk.field.shopify.seo_title')}:`]);
		expect(target.textContent).not.toContain('seo_title:');
	});

	it('shows no old title on a run that rewrites the title', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		targets = [titleTarget(1, 'Alte Teekanne')];
		await render();
		const cell = adminLinks()[0]!.closest('td')!;
		expect(cell.textContent).not.toContain('Alte Teekanne');
		expect(adminLinks()).toHaveLength(1);
	});

	it('links the probe\'s product in the probe box, also when it is not among the shown targets', async () => {
		run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 17, applied: 1,
			haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: 'gid://shopify/Product/77', fields: ['seo_title'] } });
		targets = [seoTarget(1)];
		await render();
		const link = target.querySelector<HTMLAnchorElement>('[data-testid="bulk-probe-admin"]');
		expect(link?.getAttribute('href')).toBe('https://demo.myshopify.com/admin/products/77');
		expect(link?.getAttribute('target')).toBe('_blank');
		expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
		expect(link?.textContent).toContain('77');
	});

	it('sets each shop link\'s underline below the letters, so a descender stays whole', async () => {
		run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 17, applied: 1,
			haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: 'gid://shopify/Product/77', fields: ['seo_title'] } });
		targets = [seoTarget(1), { ...seoTarget(2), title: 'Teekanne' } as BulkTarget];
		await render();
		const links = [...adminLinks(), target.querySelector<HTMLAnchorElement>('[data-testid="bulk-probe-admin"]')!];
		// The product link, the link under a target's title, and the probe's link.
		expect(target.querySelector('[data-testid="bulk-target-title"]')?.textContent).toBe('Teekanne');
		expect(links).toHaveLength(3);
		for (const link of links) expect(link.classList).toContain('underline-offset-4');
	});

	it('gives the probe box no link for a key that is not a product gid', async () => {
		run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 17, applied: 1,
			haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: 'gid://shopify/ProductVariant/77', fields: ['seo_title'] } });
		targets = [seoTarget(1)];
		await render();
		expect(target.querySelector('[data-testid="bulk-probe-admin"]')).toBeNull();
	});

	it('names the products an undo deletes by their admin link too', async () => {
		run = makeRun({ kind: 'undo', phase: 'previewed', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1, applied: 0,
			changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/9', change: 'delete', diff: { kind: 'none' }, error: null, deselected: false } as unknown as BulkTarget];
		await render();
		expect(adminLinks().map((a) => a.getAttribute('href'))).toContain('https://demo.myshopify.com/admin/products/9');
		expect(target.textContent).not.toContain('gid://shopify/Product/9');
	});

	it('names a store\'s metafield by the word for it and its name in the box, with the value written', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP });
		const t1 = written(1, false);
		targets = [{ ...t1, diff: { kind: 'fields', fields: [{ field: 'metafield:custom.material', before: 'Cotton', after: 'Wool' }] } } as BulkTarget];
		await render();
		const name = target.querySelector('[data-testid="bulk-field-name"]');
		expect(name?.textContent?.trim()).toBe('Metafeld custom.material:');
		expect(name?.querySelector('[data-testid="bulk-field-own-name"]')?.textContent).toBe('custom.material');
		expect(target.textContent).not.toContain('metafield:');
		expect(target.textContent).toContain('Wool');
	});

	it('a local run keeps showing its keys and its field names as written', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: 'workspace' });
		targets = [written(1, false)];
		await render();
		expect(target.querySelector('[data-testid="bulk-target-admin"]')).toBeNull();
		expect(target.textContent).toContain('gid://shopify/Product/1');
		expect(target.querySelector('[data-testid="bulk-field-name"]')?.textContent?.trim()).toBe('seo_title:');
		// The name the planner set stands in a value box, so it does not read as a word of lynox's (U-333).
		const box = target.querySelector('[data-testid="bulk-field-name"] [data-testid="bulk-field-own-name"]');
		expect(box?.textContent).toBe('seo_title');
		// A name to check is not paler than the row it stands in: the box sets its own text colour.
		expect(box?.classList.contains('text-text')).toBe(true);
	});

	it('marks a field name\'s break points only after a dot or an underscore, not after a hyphen, and glues its colon on', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: 'workspace' });
		const t1 = written(1, false);
		targets = [{ ...t1, diff: { kind: 'fields', fields: [{ field: 'meta.regular-price_net', before: '', after: '15.00' }] } } as BulkTarget];
		await render();
		const box = target.querySelector('[data-testid="bulk-field-name"] [data-testid="bulk-field-own-name"]');
		expect(box?.textContent).toBe('meta.regular-price_net');
		// Each part is a box of its own, whole while it fits on a line; only a part longer than the whole
		// line breaks inside (U-597): the column is at least as wide as the longest part.
		const parts = [...(box?.children ?? [])].filter((e) => e.nodeName === 'SPAN');
		expect(parts.map((p) => p.textContent)).toEqual(['meta.', 'regular-price_', 'net']);
		for (const p of parts) {
			expect(p.classList.contains('inline-block')).toBe(true);
			expect(p.classList.contains('max-w-full')).toBe(true);
			expect(p.classList.contains('[overflow-wrap:break-word]')).toBe(true);
			expect(p.classList.contains('[overflow-wrap:anywhere]')).toBe(false);
			// Not at any letter: a part that fits a line moves on whole (U-597), it does not fill the line and break.
			expect(p.classList.contains('break-all')).toBe(false);
		}
		// A break opportunity stands after the dot and the underscore, not after the hyphen.
		const before: string[] = [];
		let sofar = '';
		for (const node of box?.childNodes ?? []) {
			if (node.nodeName === 'WBR') { before.push(sofar); sofar = ''; } else sofar += node.textContent ?? '';
		}
		expect(before).toEqual(['meta.', 'regular-price_']);
		// The hyphen stays with the character after it in an element that does not wrap, so no line ends after it.
		const glued = [...(box?.querySelectorAll('[data-hyphen-glued]') ?? [])];
		expect(glued.map((g) => g.textContent)).toEqual(['-p']);
		expect(glued[0]?.classList.contains('whitespace-nowrap')).toBe(true);
		// The colon stands in one flex row with the box, right behind it: the row moves on as a whole
		// and never breaks between them; the box shrinks to leave the colon room.
		const glue = box?.parentElement;
		expect(glue?.classList.contains('inline-flex')).toBe(true);
		expect(glue?.classList.contains('max-w-full')).toBe(true);
		// The colon sits on the baseline of the box's last line, not its first.
		expect(glue?.classList.contains('items-baseline-last')).toBe(true);
		expect(box?.classList.contains('min-w-0')).toBe(true);
		expect(glue?.textContent).toBe('meta.regular-price_net:');
		expect(target.querySelector('[data-testid="bulk-field-name"]')?.textContent?.trim()).toBe('meta.regular-price_net:');
	});

	it('reads a field name led by a right-to-left letter left to right, its parts in their order', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: 'workspace' });
		const t1 = written(1, false);
		targets = [{ ...t1, diff: { kind: 'fields', fields: [{ field: 'א.price_net', before: '', after: '15.00' }] } } as BulkTarget];
		await render();
		const box = target.querySelector('[data-testid="bulk-field-name"] [data-testid="bulk-field-own-name"]');
		// Its parts are boxes that carry no direction: the box sets one, or they would stand in reverse.
		expect(box?.getAttribute('dir')).toBe('ltr');
		expect([...(box?.children ?? [])].filter((e) => e.nodeName === 'SPAN').map((p) => p.textContent)).toEqual(['א.', 'price_', 'net']);
	});

	it('shows a joiner or a direction mark hidden between the letters of a field name, so it does not read as another name', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: 'workspace' });
		const t1 = written(1, false);
		targets = [{ ...t1, diff: { kind: 'fields', fields: [{ field: 'pri\u200cce', before: '', after: '1' }, { field: 'a\u200f-1', before: '', after: '2' }] } } as BulkTarget];
		await render();
		const boxes = [...target.querySelectorAll('[data-testid="bulk-field-own-name"]')].map((b) => b.textContent);
		expect(boxes).toEqual(['pri⟨U+200C⟩ce', 'a⟨U+200F⟩-1']);
	});

	it('a Shopify field\'s readable name stands as lynox\'s own word, without the value box (U-333)', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null });
		targets = [written(1, false)];
		await render();
		expect(target.querySelector('[data-testid="bulk-field-name"]')?.textContent?.trim()).toBe(`${t('bulk.field.shopify.seo_title')}:`);
		expect(target.querySelector('[data-testid="bulk-field-own-name"]')).toBeNull();
	});
});

// A field name the planner set stands in its value box also where the page names it inside a
// sentence (U-333): the head of the markup list, the sent-unchanged line, the probe sentence and the
// sentence of a target refused for a credential in a field it reads. A Shopify field keeps its
// readable name, without a box. The words around the name stay lynox's, in their order.
describe('a field name inside a sentence (U-333)', () => {
	const boxes = (el: Element | null): (string | null)[] => [...(el?.querySelectorAll('[data-testid="bulk-field-own-name"]') ?? [])].map((b) => b.textContent);
	const link = { kind: 'element' as const, namespace: 'html', element: 'a', attributes: [['href', 'https://x.example/']] as [string, string][], text: null, inTemplate: false };
	const withMarkup = (field: string): BulkTarget =>
		({ ...written(1, false), markupChanges: [{ field, added: [link], removed: [], addsOutsideAllowlist: true }] }) as unknown as BulkTarget;

	it('boxes a planner-set name in the head of the markup list, and not a Shopify label', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: 'workspace', total: 1 });
		targets = [withMarkup('body_html')];
		await render();
		const head = target.querySelector('[data-testid="bulk-markup-head"]');
		expect(boxes(head)).toEqual(['body_html']);
		expect(head?.textContent).toBe(tf('bulk.markup.head', { field: 'body_html' }));
		unmount(component!); component = undefined; target.replaceChildren();
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		targets = [withMarkup('descriptionHtml')];
		await render();
		const shopHead = target.querySelector('[data-testid="bulk-markup-head"]');
		expect(boxes(shopHead)).toEqual([]);
		expect(shopHead?.textContent).toBe(tf('bulk.markup.head', { field: t('bulk.field.shopify.descriptionHtml') }));
	});

	it('boxes each planner-set name in the sent-unchanged line, a Shopify label stays a word', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		targets = [{ ...written(1, false), sentUnchanged: ['seo_description', 'custom_note'] } as BulkTarget];
		await render();
		const line = target.querySelector('[data-testid="bulk-sent-unchanged"]');
		expect(boxes(line)).toEqual(['custom_note']);
		expect(line?.textContent).toBe(tf('bulk.preview.sent_unchanged', { fields: `${t('bulk.field.shopify.seo_description')}, custom_note` }));
	});

	it('boxes a planner-set name in the probe sentence, isolated, next to a Shopify label without one', async () => {
		run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 17, applied: 1,
			haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: 'gid://shopify/Product/77', fields: ['seo_title', 'custom_note'] } });
		targets = [seoTarget(1)];
		await render();
		const sentence = target.querySelector('[data-testid="bulk-probe-explain"]');
		expect(boxes(sentence)).toEqual(['custom_note']);
		// The whole sentence, so the target and the provider around the name are filled in too.
		expect(sentence?.textContent).toBe(tf('bulk.probe.explain', { target: tf('bulk.target.product', { n: '77' }), provider: 'demo.myshopify.com', field: `${t('bulk.field.shopify.seo_title')}, custom_note` }));
		// The box isolates its text, so a name written right to left cannot move the quotes around it.
		expect(sentence?.querySelector('[data-testid="bulk-field-own-name"]')?.tagName).toBe('BDI');
	});

	it('boxes the field that held a credential at each place the refusal names it', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: 'workspace', total: 1, applied: 0,
			changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [{ seq: 1, key: 'k1', change: 'invalid', diff: { kind: 'none' }, error: 'secret_in_context', contextField: 'api_notes', deselected: false } as unknown as BulkTarget];
		await render();
		const text = target.querySelector('[data-testid="bulk-invalid-text"]');
		expect(boxes(text)).toEqual(['api_notes', 'api_notes']);
		expect(text?.textContent).toBe(tf('bulk.invalid.secret_in_context_field', { field: 'api_notes' }));
	});

	it('names the field and the limit an answer broke on the run page, word for word in German and English', async () => {
		const refused = (key: string, field: string): BulkTarget =>
			({ seq: 1, key, change: 'invalid', diff: { kind: 'none' }, error: 'verdict_invalid', refusalDetail: { field, kind: 'maxLength', limit: 60 }, deselected: false }) as unknown as BulkTarget;
		const invalidOne = { phase: 'previewed' as const, undone: 0, undoneBy: null, total: 1, applied: 0, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } };
		const before = getLocale();
		try {
			setLocale('de');
			run = makeRun({ ...invalidOne, targetSystem: SHOP });
			targets = [refused('gid://shopify/Product/1', 'seo_title')];
			await render();
			const shop = target.querySelector('[data-testid="bulk-invalid-text"]');
			expect(boxes(shop)).toEqual([]);
			expect(shop?.textContent).toBe('Das Modell hat für dieses Produkt keine verwertbare Antwort gegeben. Feld SEO-Titel: Der Text ist länger als 60 Zeichen. lynox schreibt nichts. Bitte lynox im Chat, den Lauf neu zu planen; hilft das nicht, pass die Regel für dieses Feld an.');
			unmount(component!); component = undefined; target.replaceChildren();
			setLocale('en');
			await render();
			expect(target.querySelector('[data-testid="bulk-invalid-text"]')?.textContent).toBe('The model gave no usable answer for this product. Field SEO title: the text is longer than 60 characters. lynox writes nothing. Ask lynox in the chat to plan the run again; if that does not help, change the rule for this field.');
			unmount(component!); component = undefined; target.replaceChildren();
			// Any other list: the rule's own name for the field, set apart in its box.
			run = makeRun({ ...invalidOne, targetSystem: 'workspace' });
			targets = [refused('k1', 'summary')];
			await render();
			const own = target.querySelector('[data-testid="bulk-invalid-text"]');
			expect(boxes(own)).toEqual(['summary']);
			expect(own?.textContent).toBe('The model gave no usable answer for this target. Field summary: the text is longer than 60 characters. lynox writes nothing. Ask lynox in the chat to plan the run again; if that does not help, change the rule for this field.');
		} finally {
			setLocale(before);
		}
	});

	// The engine compares keys by the strict rule: a joiner between two letters makes another name.
	// Running text keeps such a mark in place, so each sentence must show it as the box does.
	const invalidMarked = { phase: 'previewed' as const, undone: 0, undoneBy: null, total: 1, applied: 0, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } };
	const marked = 'pri\u200cce';
	it.each([
		['the head of the markup list', 'bulk-markup-head', 1, () => {
			run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: 'workspace', total: 1 });
			targets = [withMarkup(marked)];
		}],
		['the sent-unchanged line', 'bulk-sent-unchanged', 1, () => {
			run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
			targets = [{ ...written(1, false), sentUnchanged: [marked] } as BulkTarget];
		}],
		['the probe sentence', 'bulk-probe-explain', 1, () => {
			run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 17, applied: 1,
				haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: 'gid://shopify/Product/77', fields: [marked] } });
			targets = [seoTarget(1)];
		}],
		['the refusal for a credential in a field', 'bulk-invalid-text', 2, () => {
			run = makeRun({ ...invalidMarked, targetSystem: 'workspace' });
			targets = [{ seq: 1, key: 'k1', change: 'invalid', diff: { kind: 'none' }, error: 'secret_in_context', contextField: marked, deselected: false } as unknown as BulkTarget];
		}],
		['the refusal for an answer over a limit', 'bulk-invalid-text', 1, () => {
			run = makeRun({ ...invalidMarked, targetSystem: 'workspace' });
			targets = [{ seq: 1, key: 'k1', change: 'invalid', diff: { kind: 'none' }, error: 'verdict_invalid', refusalDetail: { field: marked, kind: 'maxLength', limit: 60 }, deselected: false } as unknown as BulkTarget];
		}],
	])('shows a joiner between the letters of a field name in %s, as its box does', async (_where, testid, count, setup) => {
		setup();
		await render();
		const el = target.querySelector(`[data-testid="${testid}"]`);
		expect(boxes(el)).toEqual(Array.from({ length: count }, () => 'pri\u27E8U+200C\u27E9ce'));
		expect(el?.textContent).not.toContain('\u200c');
	});

	it('names a Shopify field that held a credential by its label, without a box', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1, applied: 0,
			changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [{ seq: 1, key: 'gid://shopify/Product/1', change: 'invalid', diff: { kind: 'none' }, error: 'secret_in_context', contextField: 'vendor', deselected: false } as unknown as BulkTarget];
		await render();
		const text = target.querySelector('[data-testid="bulk-invalid-text"]');
		expect(boxes(text)).toEqual([]);
		expect(text?.textContent).toBe(tf('bulk.invalid.secret_in_context', { field: t('bulk.field.shopify.vendor') }));
	});
});

// A key such as `tee-abendruhe` read „tee / -ab / end / ruh / e“ in a narrow column: the key broke
// anywhere. It now breaks only after a hyphen, a dot or an underscore, and the target column keeps a minimum width
// (U-341).
describe('a target key in the preview', () => {
	const handle = 'tee-abendruhe.sommer_2026';
	it('breaks only after a hyphen, a dot or an underscore, never inside a word, and keeps the key whole as text', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: 'workspace', total: 1, applied: 0,
			changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: handle, change: 'update', diff: fieldsDiff('', 'Neu'), error: null, deselected: false } as BulkTarget];
		await render();
		const key = target.querySelector('table [data-testid="bulk-target-key"]');
		expect(key?.textContent).toBe(handle);
		expect(key?.classList.contains('break-all')).toBe(false);
		// A part longer than the line breaks inside on a narrow screen (`anywhere`), and keeps its column wide
		// on a wide one (`break-word`); never `break-all`.
		expect(key?.className).toBe('inline-block max-w-full text-xs [overflow-wrap:anywhere] sm:max-w-[min(20rem,30vw)] sm:[overflow-wrap:break-word] [unicode-bidi:isolate-override]');
		// Each place it may break, and only those: the text before every <wbr> ends in „-“, „.“ or „_“.
		const before = [...(key?.childNodes ?? [])].flatMap((n, i, all) => (n.nodeName === 'WBR' ? [all[i - 1]?.textContent ?? ''] : []));
		expect(before).toEqual(['tee-', 'abendruhe.', 'sommer_']);
	});

	// The row stacks on a narrow screen in the preview and in an undo alike, and in both it carries its number and
	// the mark of its start as the first thing in the name's cell.
	for (const mode of ['preview', 'undo'] as const) {
		it(`stacks the row in the ${mode}, numbers it, and starts its name's cell with the start mark`, async () => {
			run = makeRun({ ...(mode === 'undo' ? { kind: 'undo', sourceRunId: 'r0' } : {}), phase: 'previewed', undone: 0, undoneBy: null,
				targetSystem: 'workspace', total: 1, applied: 0, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
			targets = [{ seq: 7, key: 'k7', change: 'update', diff: fieldsDiff('Alt', 'Neu'), error: null, deselected: false } as BulkTarget];
			await render();
			const row = target.querySelector('[data-testid="bulk-target-row"]');
			expect(row?.getAttribute('data-seq')).toBe('7');
			expect(row?.classList.contains('block')).toBe(true);
			expect(row?.classList.contains('sm:table-row')).toBe(true);
			const start = row?.querySelector('[data-testid="bulk-target-cell"]')?.firstElementChild;
			expect(start?.getAttribute('data-seen-mark')).toBe('start');
			expect(start?.getAttribute('data-seq')).toBe('7');
			// The values' head tells the undo from the preview, so each case is the layout it names.
			expect(row?.querySelector('[data-testid="bulk-values-label"]')?.textContent).toBe(t(mode === 'undo' ? 'bulk.undo.now_back' : 'bulk.preview.before_after'));
		});
	}

	// In the list of what an undo deletes, which does not scroll, a key with no hyphen, dot or underscore gets
	// no break point of its own, but its class lets the browser cut it where it would leave its box. Where a
	// browser then breaks the key needs a layout and is not checked here.
	it('gives a key with no hyphen, dot or underscore in the list of what an undo deletes no break point of its own and the class that lets it break inside', async () => {
		run = makeRun({ kind: 'undo', phase: 'previewed', undone: 0, undoneBy: null, sourceRunId: 'r0', targetSystem: 'workspace', total: 1, applied: 0,
			changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: handle.replace(/[-._]/g, ''), change: 'delete', diff: { kind: 'none' }, error: null, deselected: false } as unknown as BulkTarget];
		await render();
		const key = target.querySelector('[data-testid="bulk-undo-creates"]')?.parentElement?.querySelector('[data-testid="bulk-target-key"]');
		expect(key?.textContent).toBe('teeabendruhesommer2026');
		expect(key?.querySelectorAll('wbr').length).toBe(0);
		expect(key?.className).toBe('inline-block max-w-full text-xs [overflow-wrap:anywhere] sm:max-w-[min(20rem,30vw)] sm:[overflow-wrap:break-word] [unicode-bidi:isolate-override]');
	});

	// A key wraps after its separators only where the page shows the key; a product with a title the
	// store answered stands by that title, as text, with its link below, and no key part at all.
	it('shows a product with a title by its title and link, with no key, as one box that may break after a dot or an underscore and never at a hyphen', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		targets = [{ ...seoTarget(1), title: handle } as unknown as BulkTarget];
		await render();
		const title = target.querySelector('[data-testid="bulk-target-title"]');
		expect(title?.textContent).toBe(handle);
		expect(title?.classList.contains('inline-block')).toBe(true);
		expect([...(title?.children ?? [])].filter((c) => c.tagName === 'SPAN').map((c) => c.textContent)).toEqual(['tee-abendruhe.', 'sommer_', '2026']);
		expect(title?.querySelectorAll('wbr').length).toBe(2);
		expect(target.querySelector('[data-testid="bulk-target-key"]')).toBeNull();
		expect(adminLinks().map((x) => x.getAttribute('href'))).toEqual(['https://demo.myshopify.com/admin/products/1']);
	});

	// A name read „Senche/a 001“ beside the diff (U-387): the name is now one box that moves to the next line
	// whole, and a longer one breaks between words or after a slash, a dot or an underscore; every piece is its
	// own box, and only a piece longer than the line breaks inside: on a narrow screen anywhere, so the table fits
	// the screen, and on a wide one only where it would leave the cell, so the column stays as wide as a piece;
	// never `break-all`. The spaces stay text between the pieces.
	it('shows a product\'s title of several words as one box of whole words, each its own box, with the spaces between them as text', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		const name = 'Sencha Kagoshima Bio 50 g / Dose-Nachfüllpack';
		targets = [{ ...seoTarget(1), title: name } as unknown as BulkTarget];
		await render();
		const title = target.querySelector('[data-testid="bulk-target-title"]');
		expect(title?.textContent).toBe(name);
		expect(title?.className).toBe('inline-block max-w-full sm:max-w-[min(20rem,30vw)]');
		const pieces = [...(title?.children ?? [])].filter((c) => c.tagName === 'SPAN');
		expect(pieces.map((c) => c.textContent)).toEqual(['Sencha', 'Kagoshima', 'Bio', '50', 'g', '/', 'Dose-Nachfüllpack']);
		expect(pieces.every((c) => c.className === 'inline-block max-w-full [overflow-wrap:anywhere] sm:max-w-[min(20rem,30vw)] sm:[overflow-wrap:break-word]')).toBe(true);
		// A break may fall at each space (text between the boxes); none falls at the hyphen.
		expect(title?.querySelectorAll('wbr').length).toBe(0);
		expect([...(title?.childNodes ?? [])].filter((n) => n.nodeType === 3 && n.textContent !== '').map((n) => n.textContent)).toEqual([' ', ' ', ' ', ' ', ' ', ' ']);
	});

	// On a narrow screen the column's head stands in the row above a pair of values; a row of the preview that
	// shows no pair (a refused target) gets none, or the head would label nothing.
	it('puts the column head into a preview row only above a pair of values, not into a row that shows none', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: 'workspace', total: 3, applied: 0,
			changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 1 } });
		targets = [
			{ seq: 1, key: 'a-1', change: 'update', diff: fieldsDiff('', 'Neu'), error: null, deselected: false } as BulkTarget,
			{ seq: 2, key: 'a-2', change: 'update', diff: { kind: 'text', from: 0, removed: ['alt'], added: ['neu'] } as BulkTarget['diff'], error: null, deselected: false } as BulkTarget,
			{ seq: 3, key: 'k1', change: 'invalid', diff: { kind: 'none' }, error: 'secret_in_context', contextField: 'api_notes', deselected: false } as unknown as BulkTarget,
		];
		await render();
		const rowsShown = [...target.querySelectorAll('[data-testid="bulk-target-row"]')];
		expect(rowsShown).toHaveLength(3);
		const labels = rowsShown.map((r) => r.querySelector('[data-testid="bulk-values-label"]')?.textContent ?? null);
		const keys = rowsShown.map((r) => r.querySelector('[data-testid="bulk-target-key"]')?.textContent);
		expect(Object.fromEntries(keys.map((k, i) => [k, labels[i]]))).toEqual({ 'a-1': t('bulk.preview.before_after'), 'a-2': t('bulk.preview.before_after'), k1: null });
		// Above the values: the head is the first thing in the values' cell.
		for (const r of rowsShown.slice(0, 2)) expect(r.querySelector('[data-testid="bulk-values-cell"]')?.firstElementChild?.getAttribute('data-testid')).toBe('bulk-values-label');
	});

	// A name above the bound gets no box per piece (that would cost a node each, without bound). It stays plain
	// text that breaks between its words, as before the boxes, and never inside a word with `break-all`.
	it('shows a title above the bound as plain text that breaks between its words, with no piece boxes and no break-all', async () => {
		const { BULK_KEY_PARTS_MAX } = await import('./bulk-runs.js');
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		const name = 'Sencha Kagoshima '.repeat(Math.ceil((BULK_KEY_PARTS_MAX + 1) / 17)).trimEnd();
		expect(name.length).toBeGreaterThan(BULK_KEY_PARTS_MAX);
		targets = [{ ...seoTarget(1), title: name } as unknown as BulkTarget];
		await render();
		const title = target.querySelector('[data-testid="bulk-target-title"]');
		expect(title?.textContent).toBe(name);
		expect(title?.className).toBe('block text-sm [overflow-wrap:anywhere] sm:max-w-[min(20rem,30vw)] sm:[overflow-wrap:break-word]');
		expect(title?.querySelectorAll('span').length).toBe(0);
		const cell = title?.closest('[data-testid="bulk-target-cell"]');
		expect(cell).not.toBeNull();
		expect(cell?.querySelector('.break-all')).toBeNull();
	});

	// A title exactly at the bound still gets its boxes: the bound is on the visible text, and only above it the
	// page falls back.
	it('still boxes a title of exactly the bound', async () => {
		const { BULK_KEY_PARTS_MAX } = await import('./bulk-runs.js');
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1 });
		const name = `${'ab '.repeat(Math.floor(BULK_KEY_PARTS_MAX / 3))}`.padEnd(BULK_KEY_PARTS_MAX, 'x');
		expect(name.length).toBe(BULK_KEY_PARTS_MAX);
		targets = [{ ...seoTarget(1), title: name } as unknown as BulkTarget];
		await render();
		const title = target.querySelector('[data-testid="bulk-target-title"]');
		expect(title?.textContent).toBe(name);
		expect(title?.className).toBe('inline-block max-w-full sm:max-w-[min(20rem,30vw)]');
		const pieces = [...(title?.children ?? [])].filter((c) => c.tagName === 'SPAN');
		expect(pieces.length).toBeGreaterThan(1);
		expect(pieces.map((c) => c.textContent).join(' ')).toBe(name.replace(/ +/g, ' ').trim());
	});

	it('cuts a name after a space, a slash, a dot or an underscore, never at a hyphen, between digits, after a word\'s opening dot or before a mark, and leaves a name above the bound in one piece', async () => {
		const { bulkNameParts, BULK_KEY_PARTS_MAX } = await import('./bulk-runs.js');
		expect(bulkNameParts('Grüntee-Mischung Nr. 3')).toEqual(['Grüntee-Mischung ', 'Nr. ', '3']);
		expect(bulkNameParts('a/b.c_d-e f')).toEqual(['a/', 'b.', 'c_', 'd-e ', 'f']);
		expect(bulkNameParts('')).toEqual([]);
		// No cut after a dot or a slash between two digits, nor after separators that open a word.
		expect(bulkNameParts('Sencha 1.5 kg 3/4 Dose')).toEqual(['Sencha ', '1.5 ', 'kg ', '3/4 ', 'Dose']);
		// A combining mark right after a separator or a space stays with it, and an accented letter
		// after a separator opens the next piece whole.
		expect(bulkNameParts('Tee/e\u0301clair')).toEqual(['Tee/', 'e\u0301clair']);
		expect(bulkNameParts('Nr.\u0301 3')).toEqual(['Nr.\u0301 ', '3']);
		expect(bulkNameParts('a.\u0301b')).toEqual(['a.\u0301', 'b']);
		expect(bulkNameParts('Tee \u0301Dose')).toEqual(['Tee \u0301', 'Dose']);
		expect(bulkNameParts('.NET Core 2.0/x')).toEqual(['.NET ', 'Core ', '2.0/', 'x']);
		expect(bulkNameParts('Set ..x und _y')).toEqual(['Set ', '..x ', 'und ', '_y']);
		expect(bulkNameParts('2026_2027')).toEqual(['2026_', '2027']);
		// A run of separators stays whole and the cut falls after it.
		expect(bulkNameParts('x/./y Tee_./Mix')).toEqual(['x/./', 'y ', 'Tee_./', 'Mix']);
		const long = 'x '.repeat(BULK_KEY_PARTS_MAX);
		expect(bulkNameParts(long)).toEqual([long]);
		for (const v of ['Sencha 001', 'a  b', ' lead', 'trail ', '..x', 'x/./y', '1.5', '.', ' .', 'a. b', '1./2']) expect(bulkNameParts(v).join('')).toBe(v);
	});

	// An undo's approval lists its targets in the same table, as blocks on a narrow screen (U-466).
	it('breaks a key in an undo\'s approval table only after a hyphen, a dot or an underscore', async () => {
		run = makeRun({ kind: 'undo', phase: 'previewed', undone: 0, undoneBy: null, sourceRunId: 'r0', targetSystem: 'workspace', total: 1, applied: 0,
			changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: handle, change: 'update', diff: fieldsDiff('', 'Neu'), error: null, deselected: false } as BulkTarget];
		await render();
		expect(target.querySelector('[data-testid="bulk-target-row"]')?.classList.contains('block')).toBe(true);
		const key = target.querySelector('[data-testid="bulk-target-row"] [data-testid="bulk-target-key"]');
		expect(key?.textContent).toBe(handle);
		expect(key?.classList.contains('break-all')).toBe(false);
		expect(key?.className).toBe('inline-block max-w-full text-xs [overflow-wrap:anywhere] sm:max-w-[min(20rem,30vw)] sm:[overflow-wrap:break-word] [unicode-bidi:isolate-override]');
		const before = [...(key?.childNodes ?? [])].flatMap((n, i, all) => (n.nodeName === 'WBR' ? [all[i - 1]?.textContent ?? ''] : []));
		expect(before).toEqual(['tee-', 'abendruhe.', 'sommer_']);
	});

	it('gives the target column a minimum width', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: 'workspace', total: 1, applied: 0,
			changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 } });
		targets = [{ seq: 1, key: handle, change: 'update', diff: fieldsDiff('', 'Neu'), error: null, deselected: false } as BulkTarget];
		await render();
		const column = target.querySelector('table th[data-testid="bulk-target-column"]');
		expect(column?.textContent).toBe(t('bulk.head.target'));
		expect(column?.classList.contains('min-w-[8rem]')).toBe(true);
	});
});

// A metafield's definition halts a run in planning or before a pass writes: the page says it with
// its own sentence in the writing phase too, the namespace boxed as a name, not the engine's reason.
describe('a Shopify run halted on a metafield\'s definition', () => {
	it('says the page\'s sentence while writing, with the namespace in its own box, and not the engine\'s reason', async () => {
		const engine = 'a metafield the run writes has no definition in the store that lynox can write by';
		run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2, applied: 1,
			haltKey: 'metafieldDefinitionRefused', haltReason: engine });
		targets = [written(1, false), written(2, false)];
		await render();
		const cause = target.querySelector('[data-testid="bulk-halt-cause"]');
		expect(cause?.textContent).toBe(tf('bulk.halt.metafieldDefinitionRefused', { namespace: 'custom' }));
		expect([...(cause?.querySelectorAll('[data-testid="bulk-halt-namespace"]') ?? [])].map((b) => b.textContent)).toEqual(['custom']);
		expect(target.textContent).not.toContain(engine);
	});

	it('says an undo\'s own sentence while writing, with the namespace boxed and a link that opens the run it undoes', async () => {
		const engine = 'a metafield the run writes has no definition in the store that lynox can write by';
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2, applied: 1,
			haltKey: 'metafieldDefinitionRefused', haltReason: engine });
		targets = [written(1, false), written(2, false)];
		await render();
		const cause = target.querySelector('[data-testid="bulk-halt-cause"]');
		expect(cause?.textContent).toBe(tf('bulk.halt.metafieldDefinitionRefused_undo', { namespace: 'custom', link: t('bulk.resume.none_undo_link') }));
		expect([...(cause?.querySelectorAll('[data-testid="bulk-halt-namespace"]') ?? [])].map((b) => b.textContent)).toEqual(['custom']);
		const link = cause?.querySelector<HTMLButtonElement>('[data-testid="bulk-halt-source-link"]');
		expect(link?.textContent).toBe(t('bulk.resume.none_undo_link'));
		link?.click();
		expect(opened).toEqual(['r0']);
	});

	it('says an undo\'s mandate sentence in a mandate session, with the namespace boxed and the link to the run it undoes', async () => {
		viewer = 'mandate';
		onTestFinished(resetSettingsViewer);
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2, applied: 1,
			haltKey: 'metafieldDefinitionRefused', haltReason: 'engine reason' });
		targets = [written(1, false), written(2, false)];
		await render();
		const cause = target.querySelector('[data-testid="bulk-halt-cause"]');
		expect(cause?.textContent).toBe(tf('bulk.halt.metafieldDefinitionRefused_undo_mandate', { namespace: 'custom', link: t('bulk.resume.none_undo_link') }));
		expect([...(cause?.querySelectorAll('[data-testid="bulk-halt-namespace"]') ?? [])].map((b) => b.textContent)).toEqual(['custom']);
		const link = cause?.querySelector<HTMLButtonElement>('[data-testid="bulk-halt-source-link"]');
		expect(link?.textContent).toBe(t('bulk.resume.none_undo_link'));
		link?.click();
		expect(opened).toEqual(['r0']);
	});

	it('names the run an undo undoes without a link when the undo has no source run', async () => {
		run = makeRun({ kind: 'undo', sourceRunId: null, phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2, applied: 1,
			haltKey: 'metafieldDefinitionRefused', haltReason: 'engine reason' });
		targets = [written(1, false), written(2, false)];
		await render();
		const cause = target.querySelector('[data-testid="bulk-halt-cause"]');
		expect(cause?.textContent).toBe(tf('bulk.halt.metafieldDefinitionRefused_undo', { namespace: 'custom', link: t('bulk.resume.none_undo_link') }));
		expect(cause?.querySelector('[data-testid="bulk-halt-source-link"]')).toBeNull();
		expect(opened).toEqual([]);
	});
});

// A translation target is keyed `gid://shopify/Product/<n>#<locale>/<key>` (the engine's
// `shopifyTranslationTargetKey`). The owner approves a write into a language: the page names the
// product by its title, else „Produkt <Zahl>“, and the language in the page's language, never the key.
describe('a translation run\'s targets', () => {
	const TR = (n: number, locale = 'fr', key = 'body_html'): string => `gid://shopify/Product/${n}#${locale}/${key}`;
	const translated = (seq: number, title?: string): BulkTarget =>
		({ seq, key: TR(seq), change: 'update', diff: { kind: 'fields', fields: [{ field: 'body_html', before: '', after: `<p>Texte ${seq}</p>` }] }, error: null,
			deselected: false, ...(title === undefined ? {} : { title }) }) as unknown as BulkTarget;
	const previewed = { phase: 'previewed' as const, undone: 0, undoneBy: null, applied: 0, total: 2, targetSystem: SHOP };

	it('reads the product and the locale of a translation target, on a Shopify store host only', () => {
		expect(bulkTargetName(SHOP, { key: TR(42) })).toEqual({ number: '42', adminUrl: 'https://demo.myshopify.com/admin/products/42', locale: 'fr' });
		expect(bulkTargetName(SHOP, { key: TR(42, 'pt-BR', 'meta_title') }).locale).toBe('pt-BR');
		expect(bulkTargetName('http:evil.example', { key: TR(42) })).toEqual({ number: null, adminUrl: null });
		for (const key of [`${TR(42)}x/`, 'gid://shopify/Product/42#fr', 'gid://shopify/Product/42#fr/', 'gid://shopify/Product/042#fr/title',
			'gid://shopify/Product/42#FR/title', 'gid://shopify/Product/42#fr/Title', 'gid://shopify/ProductVariant/42#fr/title']) {
			expect(bulkTargetName(SHOP, { key })).toEqual({ number: null, adminUrl: null });
		}
	});

	it('names a locale by its language in the page\'s language, and an unknown one by itself', () => {
		expect(bulkLanguageName('fr', 'de')).toBe('Französisch');
		expect(bulkLanguageName('fr', 'en')).toBe('French');
		expect(bulkLanguageName('zz', 'de')).toBe('zz');
	});

	it('names a translation target in a sentence as „Produkt <Zahl> · <Sprache>“ where the page\'s language is given, the dot held to the language', () => {
		expect(bulkTargetLabel(SHOP, { key: TR(42) }, i18nStub, 'de')).toBe('bulk.target.product:42 ·\u00A0Französisch');
		expect(bulkTargetLabel(SHOP, { key: TR(42) }, i18nStub, 'en')).toBe('bulk.target.product:42 ·\u00A0French');
		expect(bulkTargetLabel(SHOP, { key: 'gid://shopify/Product/42' }, i18nStub, 'de')).toBe('bulk.target.product:42');
	});

	it('names each target by its product\'s title or number and its language, in German and English, never by its key', async () => {
		const before = getLocale();
		try {
			for (const [lang, language] of [['de', 'Französisch'], ['en', 'French']] as const) {
				setLocale(lang);
				run = makeRun(previewed);
				targets = [translated(1, 'Olivenöl extra vergine'), translated(2)];
				await render();
				expect(target.textContent).not.toContain('gid://');
				expect(target.textContent).not.toContain('#fr');
				expect([...target.querySelectorAll('[data-testid="bulk-target-title"]')].map((e) => e.textContent?.replace(/\u00a0/g, ' ').trim()))
					.toEqual([`Olivenöl extra vergine · ${language}`]);
				const links = adminLinks();
				expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://demo.myshopify.com/admin/products/1', 'https://demo.myshopify.com/admin/products/2']);
				expect(links[1]!.textContent).toContain(tf('bulk.target.product', { n: '2' }));
				expect([...target.querySelectorAll('[data-testid="bulk-target-language"]')].map((e) => e.textContent?.replace(/\u00a0/g, ' ').trim()))
					.toEqual([`· ${language}`, `· ${language}`]);
				unmount(component!); component = undefined; target.replaceChildren();
			}
		} finally {
			setLocale(before);
		}
	});

	it('names the probe\'s translation target by its title or number and its language, in the sentence and on its link', async () => {
		const before = getLocale();
		try {
			setLocale('de');
			const probed = (key: string) => makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2, applied: 1,
				haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key, fields: ['tr_body_html'] } });
			run = probed(TR(1));
			targets = [translated(1, 'Olivenöl extra vergine')];
			await render();
			const explain = target.querySelector('[data-testid="bulk-probe-explain"]');
			expect(explain?.querySelector('[data-testid="bulk-probe-name"]')?.textContent).toBe('Olivenöl extra vergine');
			expect(explain?.querySelector('[data-testid="bulk-probe-language"]')?.textContent).toBe('·\u00A0Französisch');
			expect(target.querySelector('[data-testid="bulk-probe-admin"]')?.textContent).toBe(`${tf('bulk.target.product', { n: '1' })} ·\u00A0Französisch↗`);
			expect(explain?.textContent).not.toContain('gid://');
			unmount(component!); component = undefined; target.replaceChildren();
			// Not among the shown targets: no title, so its number and language.
			run = probed(TR(7));
			targets = [translated(1, 'Olivenöl extra vergine')];
			await render();
			expect(target.querySelector('[data-testid="bulk-probe-explain"]')?.textContent).toContain(`${tf('bulk.target.product', { n: '7' })} ·\u00A0Französisch`);
		} finally {
			setLocale(before);
		}
	});

	it('gives the probe target its language only where the page\'s language is given', () => {
		expect(bulkProbeTarget(SHOP, { key: TR(5), title: 'Seife' }, i18nStub, 'en')).toEqual({ kind: 'name', name: 'Seife', id: null, language: 'French' });
		expect(bulkProbeTarget(SHOP, { key: TR(5) }, i18nStub, 'en')).toEqual({ kind: 'product', text: 'bulk.target.product:5 ·\u00A0French' });
		expect(bulkProbeTarget(SHOP, { key: TR(5), title: 'Seife' }, i18nStub)).toEqual({ kind: 'name', name: 'Seife', id: null });
	});

	it('holds „· <Sprache>“ as one unit a line breaks only before, in the list and in the probe sentence', async () => {
		const unitOf = (el: Element | null): { nowrap: boolean; text: string | null; before: string } => ({
			nowrap: el?.classList.contains('whitespace-nowrap') ?? false,
			text: el?.textContent ?? null,
			// What stands before the unit: a plain space, where the line may break, never a no-break one.
			before: el?.previousSibling?.nodeType === 3 ? (el.previousSibling.textContent ?? '').slice(-1) : '',
		});
		const before = getLocale();
		try {
			setLocale('de');
			run = makeRun({ phase: 'writing', undone: 0, undoneBy: null, targetSystem: SHOP, total: 2, applied: 1,
				haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: TR(1), fields: ['tr_body_html'] } });
			targets = [translated(1, 'Olivenöl extra vergine aus Ligurien'), translated(2)];
			await render();
			const units = [...target.querySelectorAll('[data-testid="bulk-target-language"]'), target.querySelector('[data-testid="bulk-probe-language"]')];
			expect(units.map(unitOf)).toEqual(Array.from({ length: 3 }, () => ({ nowrap: true, text: '·\u00A0Französisch', before: ' ' })));
		} finally {
			setLocale(before);
		}
	});

	it('leaves the probe\'s name box room on its last line for „ · <Sprache>“', () => {
		expect(bulkProbeNameRoom(null, false, 'Französisch')).toBe('calc(100% - 15ch)');
		expect(bulkProbeNameRoom(null, true, 'French')).toBe('calc(100% - 11ch)');
		expect(bulkProbeNameRoom(null, false)).toBeNull();
	});

	it('names no language beside a product a run writes in its own language', async () => {
		run = makeRun({ ...previewed, total: 1 });
		targets = [{ ...seoTarget(1), title: 'Teekanne' } as BulkTarget];
		await render();
		expect(target.querySelector('[data-testid="bulk-target-language"]')).toBeNull();
	});
});
