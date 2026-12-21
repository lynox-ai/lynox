import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { PipelineInfo } from '../stores/chat.svelte.js';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
const { mount, unmount, flushSync } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const { default: PipelineProgress } = await import('./PipelineProgress.svelte');
const { setLocale } = await import('../i18n.svelte.js');

let host: HTMLElement;
let app: Record<string, unknown> | null = null;

beforeEach(() => {
	vi.useFakeTimers();
	host = document.createElement('div');
	document.body.append(host);
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
	host.remove();
	setLocale('de');
	vi.useRealTimers();
});

function show(pipeline: PipelineInfo, more: { questionOpen?: boolean; waitingStepId?: string } = {}): void {
	if (app) unmount(app);
	app = mount(PipelineProgress, { target: host, props: { pipeline, ...more } });
	flushSync();
}
const text = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const head = (): string => text(host.querySelector('[data-workflow-card] > button'));
const toggle = (): void => { host.querySelector('button')!.click(); flushSync(); };
const lines = (): string[] => [...host.querySelectorAll('li')].map((li) => `${li.getAttribute('data-step-status')}|${text(li)}`);

let runs = 0;
const run = (steps: PipelineInfo['steps'], name = 'Kundenbericht'): PipelineInfo => ({ pipelineId: `r${++runs}`, name, steps });

describe('the workflow card', () => {
	it('names the workflow and the step it is on, in the language of the app', () => {
		const p = run([
			{ id: 'recherche', task: '', status: 'completed', durationMs: 21_000 },
			{ id: 'speichern', task: '', status: 'running', startedAt: Date.now() },
			{ id: 'mail-senden', task: '', status: 'pending' },
		]);
		setLocale('de');
		show(p);
		expect(head()).toBe('Workflow „Kundenbericht“ · Schritt 2 von 3');
		setLocale('en');
		show(p);
		expect(head()).toBe('Workflow "Kundenbericht" · step 2 of 3');
	});

	it('gives each step one line with its state, name and time, and the running one counts on', () => {
		setLocale('de');
		show(run([
			{ id: 'recherche', task: '', status: 'completed', durationMs: 21_000 },
			{ id: 'speichern', task: '', status: 'running', startedAt: Date.now() - 82_000 },
			{ id: 'mail-senden', task: '', status: 'pending' },
		]));
		expect(lines()).toEqual(['completed|✓ Recherche fertig 21s', 'running|Speichern läuft 1:22', 'pending|Mail senden noch nicht gestartet']);
		vi.advanceTimersByTime(3_000);
		flushSync();
		expect(lines()[1]).toBe('running|Speichern läuft 1:25');
	});

	it('folds while a question is open and says in its head that it waits; unfolded, the step says it', () => {
		setLocale('de');
		const p = { ...run([{ id: 'recherche', task: '', status: 'running', startedAt: Date.now() }, { id: 'preise', task: '', status: 'running', startedAt: Date.now() }]), pipelineId: 'asks' };
		show(p, { questionOpen: true });
		expect(lines(), 'the question comes from elsewhere').toEqual([]);
		expect(head()).toBe('Workflow „Kundenbericht“ · Schritt 1 von 2');
		show(p, { questionOpen: true, waitingStepId: 'preise' });
		expect(lines()).toEqual([]);
		expect(head()).toBe('Workflow „Kundenbericht“ · Schritt 2 von 2, wartet auf dich');
		toggle();
		expect(head()).toBe('Workflow „Kundenbericht“ · Schritt 1 von 2');
		expect(lines()).toEqual(['running|Recherche läuft 0s', 'waiting|Preise wartet auf dich 0s']);
	});

	it('opens and folds its steps on a click, a finished run too', () => {
		setLocale('de');
		const expanded = (): string | null => host.querySelector('button')!.getAttribute('aria-expanded');
		show(run([{ id: 'a', task: '', status: 'running', startedAt: Date.now() }]));
		expect([expanded(), lines().length]).toEqual(['true', 1]);
		toggle();
		expect([expanded(), lines().length]).toEqual(['false', 0]);
		show(run([{ id: 'a', task: '', status: 'running', startedAt: Date.now() }]));
		expect(expanded(), 'another run is not folded with it').toBe('true');
		const done = { ...run([{ id: 'a', task: '', status: 'completed' as const }]), pipelineId: 'done' };
		show(done);
		expect([expanded(), lines().length]).toEqual(['false', 0]);
		toggle();
		expect([expanded(), lines().length]).toEqual(['true', 1]);
		show(done);
		expect(expanded(), 'the same run, shown again after leaving the chat').toBe('true');
	});

	it('says in the head of a run that is over what was done, failed and skipped', () => {
		const heads = (...status: Array<'completed' | 'failed' | 'skipped' | 'pending'>): string[] => (['de', 'en'] as const).map((l) => {
			setLocale(l);
			show(run(status.map((s, i) => ({ id: `s${i}`, task: '', status: s }))));
			return head().split(' · ')[1]!;
		});
		expect(heads('completed', 'completed')).toEqual(['fertig', 'done']);
		expect(heads('completed', 'skipped')).toEqual(['fertig, 1 übersprungen', 'done, 1 skipped']);
		expect(heads('completed', 'failed', 'pending')).toEqual(['1 von 3 fertig, 1 gescheitert', '1 of 3 done, 1 failed']);
		expect(lines()[1]).toBe('failed|✗ S1 failed');
		expect(heads('completed', 'failed', 'skipped')).toEqual(['1 von 3 fertig, 1 gescheitert, 1 übersprungen', '1 of 3 done, 1 failed, 1 skipped']);
	});
});
