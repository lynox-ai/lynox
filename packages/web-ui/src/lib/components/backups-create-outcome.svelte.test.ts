import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { getToasts, dismissToast } from '../stores/toast.svelte.js';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let config: Record<string, unknown>;
let answer: { status: number; body: unknown };

const clearToasts = (): void => { for (const toast of [...getToasts()]) dismissToast(toast.id); };

beforeEach(() => {
	_resetManagedStatus();
	resetSettingsViewer();
	clearToasts();
	target = document.createElement('div');
	document.body.appendChild(target);
	config = { backup_retention_days: 30, backup_encrypt: false, billing_tier_set: false, viewer: 'owner' };
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		if (u.endsWith('/backups') && init?.method === 'POST') {
			return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body), { status: answer.status });
		}
		return Response.json(u.endsWith('/config') ? config : { backups: [] });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	clearToasts();
	vi.unstubAllGlobals();
	_resetManagedStatus();
	resetSettingsViewer();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

/** Press "create backup" and return what the page says to it. */
async function create(): Promise<Array<{ type: string; message: string }>> {
	const { default: BackupsView } = await import('./BackupsView.svelte');
	component = mount(BackupsView, { target });
	await settle();
	[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('backups.create'))!.click();
	await settle();
	return getToasts().map(({ type, message }) => ({ type, message }));
}

const REASON = "EACCES: permission denied, mkdir '/home/x/backups'";

describe('what the Backups page says to "create backup"', () => {
	it('a backup that was made: created', async () => {
		answer = { status: 200, body: { success: true } };
		expect(await create()).toEqual([{ type: 'success', message: 'Backup erstellt.' }]);
	});

	// 200 is what an engine from before the error status answers.
	it.each([500, 200])('a failed backup is never reported as made, and the engine\'s reason is not shown (status %i)', async (status) => {
		answer = { status, body: { success: false, error: REASON } };
		expect(await create()).toEqual([{ type: 'error', message: 'Das Backup ist nicht gelungen. Schau im Log von lynox nach.' }]);
	});

	it('a failed backup on a hosted instance names support, not a log', async () => {
		config = { ...config, managed: 'managed', billing_tier_set: true };
		answer = { status: 500, body: { success: false, error: REASON } };
		expect(await create()).toEqual([{ type: 'error', message: 'Das Backup ist nicht gelungen. Versuch es noch einmal. Klappt es wieder nicht, schreib an support@lynox.ai.' }]);
	});

	it('while data is being erased it says to wait', async () => {
		answer = { status: 409, body: { error: 'An erasure is running', code: 'erasure_in_progress' } };
		expect(await create()).toEqual([{ type: 'error', message: 'Gerade werden Daten gelöscht. Erstelle das Backup, wenn das fertig ist.' }]);
	});

	// The engine has not said whether it is hosted: neither support nor a log is named.
	it('a failed backup while it is unknown who runs the instance says only that', async () => {
		config = { backup_retention_days: 30, backup_encrypt: false, viewer: 'owner' };
		answer = { status: 500, body: { success: false, error: REASON } };
		expect(await create()).toEqual([{ type: 'error', message: 'Das Backup ist nicht gelungen.' }]);
	});

	it('a backup that failed its check is on disk, so the list is read again', async () => {
		answer = { status: 500, body: { success: false, error: REASON } };
		const reads = (): number => vi.mocked(fetch).mock.calls.filter(([u, i]) => String(u).endsWith('/backups') && i?.method !== 'POST').length;
		await create();
		expect(reads()).toBe(2);
	});

	// A proxy's own answer: the backup behind it may still finish.
	it.each([[403, 'no json'], [502, '<html>'], [504, '<html>']])('any other refusal is an error too, not a failed backup (status %i)', async (status, body) => {
		answer = { status, body };
		expect(await create()).toEqual([{ type: 'error', message: t('common.error') }]);
	});
});
