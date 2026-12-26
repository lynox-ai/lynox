import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { reset, loadPreview, setApisAck, setTarget, startMigration, backToInputs } from '../stores/migration.svelte.js';
import { migrationErrorPlain, migrationErrorView } from '../migration-error-text.js';

// API profile files the export does not transfer: the
// preview lists them, and the wizard goes on only once the owner confirms their number, which the
// start then sends.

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
let exportBodies: unknown[];

function stub(apisNotCarried: unknown): void {
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		if (String(url).endsWith('/migration/export')) {
			exportBodies.push(JSON.parse(String(init?.body)));
			return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		return new Response(JSON.stringify({ secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true, apisNotCarried }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	}));
}

beforeEach(() => {
	reset();
	target = document.createElement('div');
	document.body.appendChild(target);
	exportBodies = [];
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function open(): Promise<void> {
	const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
	component = mount(MigrationWizard, { target });
	await settle();
}

const next = (): HTMLButtonElement => [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('migration.next'))!;
const box = (): HTMLInputElement | null => target.querySelector('input[type="checkbox"]');

describe('the wizard and the API profile files that are not transferred', () => {
	it('lists each file with its reason, holds the next step until the number is confirmed, and sends that number', async () => {
		stub([{ name: '"z.json"', reason: 'unknown_id' }]);
		await open();
		expect(t('migration.apis.heading_one')).not.toBe('migration.apis.heading_one');
		expect(target.textContent).toContain(t('migration.apis.heading_one'));
		expect(target.textContent).toContain('"z.json"');
		expect(target.textContent).toContain(t('migration.apis.reason.unknown_id'));
		expect(target.textContent).toContain(t('migration.apis.ack_one'));
		expect(next().disabled, 'held until confirmed').toBe(true);

		box()!.click();
		await settle();
		expect(next().disabled).toBe(false);
		box()!.click();
		await settle();
		expect(next().disabled, 'held again once withdrawn').toBe(true);
		box()!.click();
		await settle();

		next().click();
		await settle();
		(target.querySelector('#target-url') as HTMLInputElement).value = 'https://target.example';
		(target.querySelector('#target-url') as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
		(target.querySelector('#migration-token') as HTMLInputElement).value = 'a'.repeat(64);
		(target.querySelector('#migration-token') as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
		const start = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('migration.start'))!;
		start.click();
		await settle();
		expect(exportBodies).toEqual([{ targetUrl: 'https://target.example', migrationToken: 'a'.repeat(64), apis_not_carried_ack: 1 }]);
	});

	it('names several files in the plural form, and sends no number where nothing is left out', async () => {
		stub([{ name: '"y.json"', reason: 'not_json' }, { name: '"z.json"', reason: 'unknown_id' }]);
		await open();
		expect(target.textContent).toContain(tf('migration.apis.heading', { n: '2' }));
		expect(target.textContent).toContain(tf('migration.apis.ack', { n: '2' }));
		if (component) unmount(component);
		component = undefined;
		reset();
		target.replaceChildren();

		stub([]);
		await open();
		expect(box()).toBeNull();
		expect(next().disabled).toBe(false);
	});

	it('holds the next step while the folder cannot be read, with no way to confirm', async () => {
		stub(null);
		await open();
		expect(target.textContent).toContain(t('migration.apis.unlisted'));
		expect(box()).toBeNull();
		expect(next().disabled).toBe(true);
	});

	it('words each stop about these files, one file in its own form', () => {
		const changed = migrationErrorPlain(migrationErrorView('apis_changed', { count: 1, names: '"z.json"' }));
		expect(changed).toBe(t('migration.stop.apis_changed_one').replace('{names}', '"z.json"'));
		const many = migrationErrorPlain(migrationErrorView('apis_not_carried', { count: 3 }));
		expect(many).toBe(tf('migration.stop.apis_not_carried', { n: '3' }));
		expect(migrationErrorPlain(migrationErrorView('apis_no_db', { count: 1 }))).toBe(t('migration.stop.apis_no_db_one'));
		expect(migrationErrorPlain(migrationErrorView('apis_unlisted', {}))).toBe(t('migration.stop.apis_unlisted'));
		// Without the count the sentence cannot be filled: the wizard says it could not read the stop.
		expect(migrationErrorPlain(migrationErrorView('apis_not_carried', {}))).toBe(t('migration.stop.unknown_nothing_sent'));
	});

	it('names more files than the stop lists in the UI\'s language', () => {
		const de = migrationErrorPlain(migrationErrorView('apis_changed', { count: 25, names: '"a.json"', more: 5 }));
		expect(de).toContain(tf('migration.stop.apis_names_more', { m: '5' }));
		expect(de).not.toMatch(/ and 5 more/);
		// Without `more`, nothing follows the names.
		expect(migrationErrorPlain(migrationErrorView('apis_changed', { count: 2, names: '"a.json", "b.json"' }))).toContain('"a.json", "b.json". ');
	});

	it('names the files in the many-files stop, in both languages', () => {
		const before = getLocale();
		try {
			setLocale('de');
			expect(migrationErrorPlain(migrationErrorView('apis_changed', { count: 2, names: '"a.json"' }))).toContain('Jetzt werden diese 2 Dateien nicht übertragen: "a.json"');
			setLocale('en');
			expect(migrationErrorPlain(migrationErrorView('apis_changed', { count: 2, names: '"a.json"' }))).toContain('These 2 files are now not transferred: "a.json"');
		} finally {
			setLocale(before);
		}
	});

	it('does not send a count left from a preview whose list has since emptied', async () => {
		stub([{ name: '"z.json"', reason: 'unknown_id' }]);
		await loadPreview();
		setApisAck(1);
		setTarget('https://target.example', 'a'.repeat(64));
		// The export's own preview event: the file is gone; then it stops for another reason.
		vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
			exportBodies.push(JSON.parse(String(init?.body)));
			const stream = 'event: preview\ndata: ' + JSON.stringify({ secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true, apisNotCarried: [] }) + '\n\n'
				+ 'event: error\ndata: ' + JSON.stringify({ code: 'handshake_unreachable', params: {}, retry: 'now', message: 'x' }) + '\n\n';
			return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}));
		await startMigration();
		backToInputs();
		await startMigration();
		expect(exportBodies.map((b) => (b as Record<string, unknown>)['apis_not_carried_ack'])).toEqual([1, undefined]);
	});
});
