import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';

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
let stored: Record<string, unknown>;

beforeEach(() => {
	_resetManagedStatus();
	target = document.createElement('div');
	document.body.appendChild(target);
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const body = String(url).endsWith('/config') ? stored : { backups: [] };
		return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	_resetManagedStatus();
});

async function render(): Promise<void> {
	const { default: BackupsView } = await import('./BackupsView.svelte');
	component = mount(BackupsView, { target });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

describe('the retention on a hosted instance', () => {
	it('says that hosting deletes after 30 days at most, and not that backups are never deleted', async () => {
		stored = { backup_retention_days: 0, backup_encrypt: false, managed: 'managed', billing_tier_set: true };
		await render();
		expect(target.textContent).toContain(t('backups.retention_managed'));
		expect(target.textContent).not.toContain(t('backups.retention_never'));
		expect(target.querySelector('#backup-retention')?.getAttribute('aria-describedby')).toBe('backup-retention-managed');
	});

	it('says the same next to a longer retention, and for the own-key hosting tier', async () => {
		stored = { backup_retention_days: 90, backup_encrypt: false, managed: 'hosted', billing_tier_set: true };
		await render();
		expect(target.textContent).toContain(t('backups.retention_managed'));
		expect(target.querySelector('#backup-retention')?.getAttribute('aria-describedby')).toBe('backup-retention-managed');
	});

	it('says nothing of it on a self-hosted instance, where a switched-off retention still reads as never', async () => {
		stored = { backup_retention_days: 0, backup_encrypt: false, billing_tier_set: false };
		await render();
		expect(target.textContent).not.toContain(t('backups.retention_managed'));
		expect(target.textContent).toContain(t('backups.retention_never'));
	});

	it('a set retention on a self-hosted instance is described by nothing', async () => {
		stored = { backup_retention_days: 90, backup_encrypt: false, billing_tier_set: false };
		await render();
		expect(target.querySelector('#backup-retention')?.hasAttribute('aria-describedby')).toBe(false);
	});
});
