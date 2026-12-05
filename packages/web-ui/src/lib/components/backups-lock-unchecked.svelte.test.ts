import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { dismissToast, getToasts } from '../stores/toast.svelte.js';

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

// A restore refused by a lock holder the engine cannot check names a file to remove on the host:
// the notice stays in the view until it is closed or the next restore starts, and no toast says it
// (U-549).

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const localeBefore = getLocale();
/** What each restore request answers, in turn. */
let restoreAnswers: Array<{ status: number; body: Record<string, unknown> }>;
let restoreCalls: number;

const backup = { backup_id: 'b1', version: '2.17.0', created_at: '2026-10-30T08:00:00Z', encrypted: false, files: [{ path: 'history.db', size_bytes: 2048 }], checksum: 'x' };

beforeEach(() => {
	setLocale('en');
	resetSettingsViewer();
	_resetManagedStatus();
	for (const toast of getToasts()) dismissToast(toast.id);
	restoreCalls = 0;
	restoreAnswers = [];
	target = document.createElement('div');
	document.body.appendChild(target);
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const path = String(url).split('?')[0]!;
		if (path.endsWith('/restore') && init?.method === 'POST') {
			const answer = restoreAnswers[restoreCalls++] ?? { status: 500, body: { success: false, error: 'no answer set' } };
			return Response.json(answer.body, { status: answer.status });
		}
		if (path.endsWith('/config')) return Response.json({ backup_retention_days: 14, backup_encrypt: false, managed: 'self-host', viewer: 'owner' });
		if (path.endsWith('/backups')) return Response.json({ backups: [backup] });
		return Response.json({});
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(localeBefore);
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const notice = (): HTMLElement | null => target.querySelector('[data-testid="restore-lock-unchecked"]');
const button = (root: ParentNode, text: string): HTMLButtonElement => {
	const found = [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
	if (found === undefined) throw new Error(`no button "${text}"`);
	return found;
};

/** Ask for a restore of the one backup and confirm it. */
async function restore(): Promise<void> {
	button(target, t('backups.restore')).click();
	await settle();
	button(target, t('backups.restore')).click();
	await settle();
}

const refused = { status: 409, body: { success: false, code: 'restore_lock_unchecked', error: 'any text' } };

describe('BackupsView: a restore refused by a lock holder the engine cannot check', () => {
	it('shows a notice that stays, names the lock file, and closes with its button; no toast', async () => {
		restoreAnswers = [refused];
		const { default: BackupsView } = await import('./BackupsView.svelte');
		component = mount(BackupsView, { target });
		await settle();
		expect(notice()).toBeNull();

		await restore();
		expect(restoreCalls).toBe(1);
		expect(notice()?.querySelector('p')?.textContent).toBe(t('backups.restore_lock_unchecked'));
		// The file name stays on one line, and is the only part kept so.
		const fileName = [...notice()!.querySelectorAll('[data-testid="restore-lock-file"]')];
		expect(fileName.map((e) => [e.textContent, e.classList.contains('whitespace-nowrap')])).toEqual([['.restore-lock', true]]);
		expect(getToasts().map((toast) => toast.message)).toEqual([]);

		// Still there later: it is not a toast that times out.
		await new Promise((r) => setTimeout(r, 50));
		await settle();
		expect(notice()).not.toBeNull();

		button(notice()!, t('common.dismiss')).click();
		await settle();
		expect(notice()).toBeNull();
	});

	it('goes away when the next restore starts', async () => {
		restoreAnswers = [refused, { status: 409, body: { success: false, code: 'restore_in_progress', error: 'any text' } }];
		const { default: BackupsView } = await import('./BackupsView.svelte');
		component = mount(BackupsView, { target });
		await settle();
		await restore();
		expect(notice()).not.toBeNull();

		await restore();
		expect(restoreCalls).toBe(2);
		expect(notice()).toBeNull();
		// Control: the next refusal is told the way it always was.
		expect(getToasts().map((toast) => toast.message)).toEqual([t('backups.restore_running')]);
	});
});
