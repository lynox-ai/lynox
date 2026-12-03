import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale, t } from '../i18n.svelte.js';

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

// The owner's stamp of a reminder or a backup a mandate set up (`StampConfirm`). Neither run hands
// text to a model: a reminder sends its title to the owner's devices, a backup runs no text. The
// block shows what the run does, and never an "instruction" the run would not carry out.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const before = getLocale();
let effect = 'notify';
let posted: unknown[] = [];

const preview = () => ({
	expect: 'digest-1', by: 'mandate@kanzlei.example', workflow: null, connections: [],
	subject: {
		id: 'r1', effect, source: 'cron', title: 'Rechnung an Meier schicken', description: 'Run the full month-end close and mail it out',
		schedule_cron: '0 9 * * 1', watch: null, pipeline_id: null, pipeline_params: null, model_tier: 'opus', wf: null,
	},
});
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	effect = 'notify';
	posted = [];
	setLocale('de');
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		if (String(url).endsWith('/tasks/r1/stamp-preview')) return json(200, preview());
		if (String(url).endsWith('/tasks/r1/confirm')) { posted.push(JSON.parse(String(init?.body))); return json(200, {}); }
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

async function open(): Promise<void> {
	const { default: StampConfirm } = await import('./StampConfirm.svelte');
	component = mount(StampConfirm, { target, props: { id: 'r1', mode: 'held', cronText: (c: string) => c, onstamped: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

describe('the stamp of a reminder', () => {
	it('shows the title it sends and what it does, not an instruction, its description or a model tier', async () => {
		await open();
		const block = target.querySelector('[data-stamp-reminder]');
		expect(block?.textContent).toContain('Rechnung an Meier schicken');
		expect(block?.textContent).toContain(t('stamp.reminder_does'));
		expect(block?.textContent).toContain(t('stamp.reminder'));
		expect(target.querySelector('[data-stamp-instruction]')).toBeNull();
		expect(target.textContent).not.toContain('month-end close');
		expect(target.querySelector('[data-stamp-model]')).toBeNull();
		expect(target.querySelector('[data-stamp-schedule]')).not.toBeNull();
	});

	it('confirms with the digest of what it showed', async () => {
		await open();
		(target.querySelector('[data-stamp-confirm-button]') as HTMLButtonElement).click();
		await settle();
		expect(posted).toEqual([{ expect: 'digest-1' }]);
	});
});

describe('the stamp of a backup', () => {
	it('shows its name and what a backup does, and no description, instruction or model tier', async () => {
		effect = 'backup';
		await open();
		expect(target.querySelector('[data-stamp-backup-name]')?.textContent).toBe('Rechnung an Meier schicken');
		expect(target.querySelector('[data-stamp-backup-does]')?.textContent).toBe(t('stamp.backup_does'));
		expect(target.querySelector('[data-stamp-backup]')?.textContent).toContain(t('stamp.backup_name'));
		expect(target.querySelector('[data-stamp-instruction]')).toBeNull();
		expect(target.querySelector('[data-stamp-reminder]')).toBeNull();
		expect(target.textContent).not.toContain('month-end close');
		expect(target.querySelector('[data-stamp-model]')).toBeNull();
		expect(target.querySelector('[data-stamp-confirm-button]')).not.toBeNull();
	});
});

describe('the stamp of an agent run', () => {
	it('still shows its instruction and its model tier', async () => {
		effect = 'run_agent';
		await open();
		expect(target.querySelector('[data-stamp-instruction]')?.textContent).toContain('month-end close');
		expect(target.querySelector('[data-stamp-model]')).not.toBeNull();
	});
});
