import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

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
	resetSettingsViewer();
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
	resetSettingsViewer();
});

async function render(): Promise<void> {
	const { default: BackupsView } = await import('./BackupsView.svelte');
	component = mount(BackupsView, { target });
	await settle();
}

async function settle(): Promise<void> {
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

	// A self-hosted instance deletes old backups when it first starts on a new version, a hosted one at
	// every start; the question before a number of days replaces "never" names the one that applies.
	it.each([
		['self-hosted', { billing_tier_set: false }, 'Startet lynox zum ersten Mal in einer neuen Version, löscht es lokale Backups, die älter als 7 Tage sind. Die Backups der vorigen lynox-Version bleiben mindestens bis zum nächsten Versionswechsel.'],
		['hosted', { managed: 'managed', billing_tier_set: true }, 'Ab jetzt löscht lynox lokale Backups, die älter als 7 Tage sind, schon beim nächsten Start. Das letzte Backup vor einer neuen Version bleibt bis zu 30 Tage.'],
		['not known yet', {}, 'Künftig löscht lynox lokale Backups, die älter als 7 Tage sind. Backups der vorigen lynox-Version können länger bleiben.'],
	])('says when old backups go before it saves a number of days: %s', async (_what, instance, says) => {
		stored = { backup_retention_days: 0, backup_encrypt: false, ...instance };
		await render();
		const input = target.querySelector<HTMLInputElement>('#backup-retention')!;
		input.value = '7';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
		[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('settings.save'))!.click();
		await settle();
		expect(target.querySelector('[role="status"]')?.textContent?.trim()).toBe(says);
	});

	it('a set retention on a self-hosted instance is described by nothing', async () => {
		stored = { backup_retention_days: 90, backup_encrypt: false, billing_tier_set: false };
		await render();
		expect(target.querySelector('#backup-retention')?.hasAttribute('aria-describedby')).toBe(false);
	});
});

describe('the retention a mandate reads on a hosted instance', () => {
	/** The value next to the retention label in the read-only rows a mandate's session gets. */
	function shownRetention(): string | undefined {
		const label = `${t('config.backup_retention')}:`;
		const dt = [...target.querySelectorAll('dt')].find((d) => d.textContent?.trim() === label);
		return dt?.nextElementSibling?.textContent?.trim();
	}

	it('reads the bound for a longer or switched-off retention, and a shorter one as set', async () => {
		for (const [days, shown] of [[90, '30'], [0, '30'], [14, '14']] as const) {
			stored = { backup_retention_days: days, backup_encrypt: false, managed: 'managed', billing_tier_set: true, viewer: 'mandate' };
			await render();
			expect(shownRetention(), `stored ${days}`).toBe(shown);
			if (component) unmount(component);
			component = undefined;
		}
	});

	it('reads the stored value on a self-hosted instance', async () => {
		stored = { backup_retention_days: 90, backup_encrypt: false, billing_tier_set: false, viewer: 'mandate' };
		await render();
		expect(shownRetention()).toBe('90');
	});
});
