import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';
import { readPreview } from '../utils/stamp-confirm.js';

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

// The owner's stamp of an agent plan lists the hosts its words name, which its runs may then read
// from without asking, each marked when the plan came from a chat that had read outside content.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const before = getLocale();
let hosts: unknown;

const preview = () => ({
	expect: 'digest-1', by: null, workflow: null, connections: [],
	...(hosts !== undefined ? { hosts } : {}),
	subject: {
		id: 'r1', effect: 'run_agent', source: 'cron', title: 'Prices', description: 'Read https://shop.example/prices and docs.example',
		schedule_cron: '0 9 * * 1', watch: null, pipeline_id: null, pipeline_params: null, model_tier: null, wf: null,
	},
});
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	hosts = undefined;
	setLocale('de');
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		if (String(url).endsWith('/tasks/r1/stamp-preview')) return json(200, preview());
		return json(404, {});
	}));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(before);
});

async function open(mode: 'held' | 'check' = 'held'): Promise<void> {
	const { default: StampConfirm } = await import('./StampConfirm.svelte');
	component = mount(StampConfirm, { target, props: { id: 'r1', mode, cronText: (c: string) => c, onstamped: () => {}, onclose: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const items = (): (string | undefined)[] => [...target.querySelectorAll('[data-stamp-host]')].map((li) => li.textContent?.trim());

describe('the hosts the stamp of an agent plan shows', () => {
	it('lists each host under its heading, and one line under the list when the plan came after outside content', async () => {
		hosts = [{ host: 'docs.example', afterTaint: true }, { host: 'shop.example', afterTaint: true }];
		await open();
		expect(target.querySelector('[data-stamp-hosts]')!.textContent).toContain('Dieser Plan liest ohne Rückfrage von diesen Seiten:');
		expect(items()).toEqual(['docs.example', 'shop.example']);
		const after = target.querySelectorAll('[data-stamp-hosts-after-taint]');
		expect(after).toHaveLength(1);
		expect(after[0]!.textContent).toBe('Der Plan entstand, nachdem fremde Inhalte gelesen worden waren. Prüf, ob du diese Seiten kennst.');
	});

	it('control: no line under the list when the plan did not come after outside content', async () => {
		hosts = [{ host: 'docs.example', afterTaint: false }];
		await open();
		expect(items(), 'positive control: the host is listed').toEqual(['docs.example']);
		expect(target.querySelector('[data-stamp-hosts-after-taint]')).toBeNull();
	});

	it('in English', async () => {
		setLocale('en');
		hosts = [{ host: 'shop.example', afterTaint: true }];
		await open();
		expect(target.querySelector('[data-stamp-hosts]')!.textContent).toContain('This plan reads from these sites without asking:');
		expect(items()).toEqual(['shop.example']);
		expect(target.querySelector('[data-stamp-hosts-after-taint]')!.textContent).toBe('The plan was written after external content had been read. Check that you know these sites.');
	});

	it('shows no section when the plan names no host, or the engine sends none', async () => {
		hosts = [];
		await open();
		expect(target.querySelector('[data-stamp-instruction]'), 'positive control: the instruction is shown').not.toBeNull();
		expect(target.querySelector('[data-stamp-hosts]')).toBeNull();
		unmount(component!);
		component = undefined;
		hosts = undefined;
		await open();
		expect(target.querySelector('[data-stamp-hosts]')).toBeNull();
	});

	it('in a check of a confirmed plan, offers the confirm once hosts are listed, and not without them', async () => {
		hosts = [{ host: 'shop.example', afterTaint: true }];
		await open('check');
		expect(target.querySelector('[data-stamp-confirm-button]')).not.toBeNull();
		unmount(component!);
		component = undefined;
		hosts = [];
		await open('check');
		expect(target.querySelector('[data-stamp-confirm-button]')).toBeNull();
	});

	it('a preview whose hosts have another shape is not read', () => {
		hosts = [{ host: 'shop.example' }];
		expect(readPreview(preview())).toBeNull();
		hosts = 'shop.example';
		expect(readPreview(preview())).toBeNull();
		hosts = [{ host: 'shop.example', afterTaint: false }];
		expect(readPreview(preview()), 'positive control: the right shape is read').not.toBeNull();
	});
});
