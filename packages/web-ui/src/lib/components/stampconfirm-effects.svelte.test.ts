import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale, t } from '../i18n.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';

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
/** What `GET /api/config` says: managed, self-host, or no answer. */
let instance: 'managed' | 'self' | 'fail' = 'managed';
let title = 'Rechnung an Meier schicken';

const preview = () => ({
	// Written by the model: the headings below are the ones that say so.
	expect: 'digest-1', by: 'mandate@kanzlei.example', workflow: null, connections: [], text_by: 'lynox',
	subject: {
		id: 'r1', effect, source: 'cron', title, description: 'Run the full month-end close and mail it out',
		schedule_cron: '0 9 * * 1', watch: null, pipeline_id: null, pipeline_params: null, model_tier: 'opus', wf: null,
	},
});
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	effect = 'notify';
	posted = [];
	instance = 'managed';
	title = 'Rechnung an Meier schicken';
	_resetManagedStatus();
	setLocale('de');
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		if (String(url).endsWith('/tasks/r1/stamp-preview')) return json(200, preview());
		if (String(url).endsWith('/config')) return instance === 'fail' ? json(500, {}) : json(200, { billing_tier_set: instance === 'managed' });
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
		expect(target.querySelector('[data-stamp-backup-does]')?.textContent).toBe(t('stamp.backup_does_managed'));
		expect(target.querySelector('[data-stamp-backup]')?.textContent).toContain(t('stamp.backup_name'));
		expect(target.querySelector('[data-stamp-instruction]')).toBeNull();
		expect(target.querySelector('[data-stamp-reminder]')).toBeNull();
		expect(target.textContent).not.toContain('month-end close');
		expect(target.querySelector('[data-stamp-model]')).toBeNull();
		expect(target.querySelector('[data-stamp-confirm-button]')).not.toBeNull();
	});
});

describe('the backup sentence by kind of instance', () => {
	// The schedules page mounts one block per waiting plan: only a backup asks which kind of instance this is.
	it.each(['notify', 'run_agent'])('does not ask for a %s', async (kind) => {
		effect = kind;
		await open();
		const calls = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
		expect(calls.some((u) => u.endsWith('/tasks/r1/stamp-preview'))).toBe(true);
		expect(calls.some((u) => u.endsWith('/config'))).toBe(false);
	});

	// A backup on a self-hosted instance can also go to Google Drive, on a managed one it cannot.
	// The sentence the owner stamps has to be true for the instance it is shown on.
	it.each(['de', 'en'] as const)('on a managed instance it leaves Google Drive out (%s)', async (locale) => {
		effect = 'backup';
		setLocale(locale);
		await open();
		const does = target.querySelector('[data-stamp-backup-does]')?.textContent ?? '';
		expect(does).toBe(t('stamp.backup_does_managed'));
		expect(does).not.toContain('Google Drive');
	});

	it.each(['de', 'en'] as const)('on a self-hosted instance it names the Drive upload as a setting (%s)', async (locale) => {
		effect = 'backup';
		instance = 'self';
		setLocale(locale);
		await open();
		const does = target.querySelector('[data-stamp-backup-does]')?.textContent ?? '';
		expect(does).toBe(t('stamp.backup_does_selfhost'));
		expect(does).toContain('Google Drive');
	});

	it('names the Drive upload when it cannot tell which kind of instance this is', async () => {
		effect = 'backup';
		instance = 'fail';
		await open();
		expect(target.querySelector('[data-stamp-backup-does]')?.textContent).toBe(t('stamp.backup_does_selfhost'));
	});
});

describe('a backup whose name hides characters', () => {
	it('marks them in the name, says so, and offers no confirm', async () => {
		effect = 'backup';
		title = 'Backup\u202Enacht';
		await open();
		const name = target.querySelector('[data-stamp-backup-name]')?.textContent ?? '';
		expect(name).not.toBe(title);
		expect(name).not.toContain('\u202E');
		expect(name).toContain('nacht');
		expect(target.querySelector('[data-stamp-hidden-text]')).not.toBeNull();
		expect(target.querySelector('[data-stamp-confirm-button]')).toBeNull();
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
