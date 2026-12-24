import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';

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

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

// What the person who set up a plan gets when it runs is said on the plan's card in fixed words per
// kind (U-837, U-853), not by the model: only to the reader a run of the plan is for, never to the owner.

const ME = 'mandate:h@x.ch';
let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
let viewer: 'owner' | 'mandate' = 'mandate';
let before = 'en';

beforeEach(() => {
	rows = [];
	viewer = 'mandate';
	before = getLocale();
	vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ triggers: rows, viewer, viewer_tag: viewer === 'owner' ? 'owner' : ME }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	setLocale(before as 'de' | 'en');
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function render(): Promise<void> {
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const RUN = { status: 'open', source: 'cron', effect: 'run_agent', schedule_cron: '0 9 * * 1', created_by: ME };
const KINDS = {
	run: { ...RUN, id: 'run', title: 'Bericht' },
	workflow: { ...RUN, id: 'wf', title: 'Report', effect: 'run_workflow', pipeline_id: 'wf-1' },
	watch: { ...RUN, id: 'watch', title: 'Preise', source: 'watch', schedule_cron: undefined, watch_config: JSON.stringify({ url: 'https://example.com/items', intervalMinutes: 60 }) },
} as const;
const WORDS = {
	de: {
		run: 'Läuft der Plan, bekommst du sein Ergebnis als Push, der Inhaber auch. Hat der Lauf eine Seite nicht gelesen, durfte er die Verbindung eines Mitglieds nicht nutzen oder kann er Daten aus einem verbundenen Shop gelesen haben, bekommst du nur, wie er endete. Übernimmt der Inhaber den Plan, bekommst du sein Ergebnis danach nicht mehr.',
		workflow: 'Läuft der Workflow, bekommst du nur, wie er endete. Das Ergebnis bekommt nur der Inhaber dieser Instanz.',
		watch: 'Ändert sich die Seite, bekommst du nur die Nachricht, dass sie sich geändert hat. Adresse und Zusammenfassung bekommt nur der Inhaber dieser Instanz. Übernimmt der Inhaber den Plan, bekommst du danach nichts mehr.',
	},
	en: {
		run: "When the plan runs, you get its result as a push, and so does the owner. If the run did not read a page, was not allowed to use a member's connection, or may have read data from a connected shop, you get only how it ended. If the owner takes over the plan, you no longer get its result.",
		workflow: 'When the workflow runs, you get only how it ended. Only the owner of this instance gets the result.',
		watch: 'If the page changes, you get only a notice that it changed. Only the owner of this instance gets the address and the summary. If the owner takes over the plan, you get nothing after that.',
	},
} as const;

const UNKNOWN = {
	de: 'Das Ergebnis bekommt der Inhaber dieser Instanz. Was du selbst bekommst, hängt davon ab, was der Plan tut.',
	en: 'The owner of this instance gets the result. What you get yourself depends on what the plan does.',
} as const;

const line = (): string | null => target.querySelector('[data-trigger-grant-end]')?.textContent?.trim() ?? null;

describe('the card of a plan says what its setter gets when it runs', () => {
	for (const lang of ['de', 'en'] as const) {
		for (const kind of ['run', 'workflow', 'watch'] as const) {
			it(`${kind}, in ${lang}: the setter reads the fixed line of its kind, held or confirmed`, async () => {
				setLocale(lang);
				rows = [KINDS[kind]];
				await render();
				expect(line()).toBe(WORDS[lang][kind]);
			});
		}
	}

	it('stays once the owner confirmed it: it says every run, not only the wait', async () => {
		setLocale('de');
		rows = [{ ...KINDS.run, confirmed_at: '2026-12-24T00:00:00.000Z', edited_by: 'owner' }];
		await render();
		expect(line()).toBe(WORDS.de.run);
	});

	it('CONTROL: the owner reads no such line', async () => {
		viewer = 'owner';
		rows = [KINDS.run];
		await render();
		expect(target.querySelector('[data-trigger-title]')).not.toBeNull();
		expect(line()).toBeNull();
	});

	it('CONTROL: a plan someone else set up says nothing of what this reader gets', async () => {
		rows = [{ ...KINDS.run, created_by: 'mandate:' }];
		await render();
		expect(target.querySelector('[data-trigger-title]')).not.toBeNull();
		expect(line()).toBeNull();
	});

	it('after another person with access changed it, its run is theirs: the setter reads no line', async () => {
		rows = [{ ...KINDS.run, mandate_editor: 'mandate:', edited_by: 'mandate:' }];
		await render();
		expect(target.querySelector('[data-trigger-title]')).not.toBeNull();
		expect(line()).toBeNull();
	});

	it('after the owner took the plan over, its run is the owner\'s: the setter reads no line', async () => {
		rows = [{ ...KINDS.run, covered_created_by: ME }];
		await render();
		expect(target.querySelector('[data-trigger-title]')).not.toBeNull();
		expect(line()).toBeNull();
	});

	it('a plan another person set up and this reader changed last runs for this reader: the line is theirs', async () => {
		setLocale('de');
		rows = [{ ...KINDS.run, created_by: 'mandate:', mandate_editor: ME, edited_by: ME }];
		await render();
		expect(line()).toBe(WORDS.de.run);
	});

	it('once the owner took this reader\'s change over, the run goes back to who set it up: no line here', async () => {
		rows = [{ ...KINDS.run, created_by: 'mandate:', mandate_editor: ME, covered_edited_by: ME }];
		await render();
		expect(target.querySelector('[data-trigger-title]')).not.toBeNull();
		expect(line()).toBeNull();
	});

	it('a workflow an event starts pushes nothing on success, so it promises nothing', async () => {
		for (const source of ['webhook', 'inbox_event']) {
			rows = [{ ...KINDS.workflow, source, schedule_cron: undefined }];
			await render();
			expect(target.querySelector('[data-trigger-title]'), source).not.toBeNull();
			expect(line(), source).toBeNull();
			if (component) unmount(component);
			component = undefined;
		}
	});

	for (const lang of ['de', 'en'] as const) {
		it(`an agent run whose chat this reader cannot read cannot be told from a watch, in ${lang}: it says only who gets the result`, async () => {
			setLocale(lang);
			rows = [{ ...KINDS.run, title: '', chat_unreadable: true }];
			await render();
			expect(line()).toBe(UNKNOWN[lang]);
		});
	}

	it('a workflow whose chat this reader cannot read still says its line', async () => {
		setLocale('de');
		rows = [{ ...KINDS.workflow, title: '', chat_unreadable: true }];
		await render();
		expect(line()).toBe(WORDS.de.workflow);
	});

	it('CONTROL: a plan that is no run of the setter (a backup) says nothing', async () => {
		rows = [{ ...KINDS.run, effect: 'backup' }];
		await render();
		expect(target.querySelector('[data-trigger-title]')).not.toBeNull();
		expect(line()).toBeNull();
	});
});
