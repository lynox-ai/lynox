import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale } from '../i18n.svelte.js';

// The schedules list says how a trigger's last run ended in a word, not by colour alone, and a
// next run whose time has passed reads as due since then, not as a next run before the last one.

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

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
let viewer: string | undefined;

beforeEach(() => {
	rows = [];
	viewer = undefined;
	vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ triggers: rows, ...(viewer === undefined ? {} : { viewer }) }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function render(locale: 'de' | 'en' = 'en'): Promise<void> {
	setLocale(locale);
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const BASE = { status: 'open', source: 'cron', effect: 'run_agent', confirmed_at: '2026-10-01T00:00:00.000Z', enabled: 1 };
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** The "last run" line of each trigger, by its status. */
function lastRunLines(): Record<string, string> {
	return Object.fromEntries([...target.querySelectorAll<HTMLElement>('[data-run-status]')].map((e) => [e.dataset['runStatus'] ?? '', (e.textContent ?? '').replace(/\s+/g, ' ').trim()]));
}

describe('the last run of a trigger says how it ended in a word', () => {
	it.each(['en', 'de'] as const)('%s: a failed and a timed-out run carry their word, as halted, interrupted and stopped do; a success carries none', async (locale) => {
		const statuses = ['success', 'failed', 'timeout', 'halted', 'interrupted', 'stopped'];
		rows = statuses.map((s, i) => ({ ...BASE, id: `t-${s}`, title: `T ${i}`, last_run_at: '2026-11-23T08:00:00.000Z', last_run_status: s }));
		await render(locale);
		const lines = lastRunLines();
		expect(Object.keys(lines).sort()).toEqual([...statuses].sort());
		const word: Record<string, string> = {
			failed: t('tasks.run_failed'),
			timeout: t('tasks.run_timeout'),
			halted: t('tasks.run_halted'),
			interrupted: t('tasks.run_interrupted'),
			stopped: t('tasks.run_stopped'),
		};
		for (const [status, text] of Object.entries(word)) {
			expect(text.length, `${status} has a word`).toBeGreaterThan(0);
			expect(lines[status]).toMatch(new RegExp(`· ${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
		}
		expect(lines['success']).not.toContain('·');
		// The two red ones are told apart by their words, not only from the green one.
		expect(t('tasks.run_failed')).not.toBe(t('tasks.run_timeout'));
	});

	it('words them as they are worded, in both languages', async () => {
		const { readFileSync } = await import('node:fs');
		const src = readFileSync(join(dirname(new URL(import.meta.url).pathname), '../i18n.svelte.ts'), 'utf8');
		for (const line of [
			"'tasks.run_failed': { de: 'fehlgeschlagen', en: 'failed' },",
			"'tasks.run_timeout': { de: 'nach dem Zeitlimit abgebrochen', en: 'cut off at the time limit' },",
			"'tasks.due_since': { de: 'Fällig seit', en: 'Due since' },",
		]) expect(src).toContain(line);
	});
});

describe('a run that refused a read', () => {
	const RUN = { ...BASE, last_run_at: '2026-11-23T08:00:00.000Z', last_run_status: 'failed' };
	const REFUSED = { kind: 'read_refused', hosts: ['api.example.ch'] };
	const line = (e: Element | undefined): string => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
	const spanOf = (id: string): HTMLElement | undefined => [...target.querySelectorAll<HTMLElement>('[data-run-status]')].find((e) => e.closest('[data-trigger-id], .group')?.textContent?.includes(id) === true);
	const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	it.each(['en', 'de'] as const)('%s: says the page was not read, in amber, only when the refused page alone kept the run from its work', async (locale) => {
		rows = [
			{ ...RUN, id: 'only', title: 'Only', blocked_reason: { ...REFUSED, only: true } },
			{ ...RUN, id: 'also', title: 'Also', blocked_reason: REFUSED },
			{ ...RUN, id: 'plain', title: 'Plain' },
		];
		await render(locale);
		const only = spanOf('Only');
		expect(only?.dataset['runShown']).toBe('page_not_read');
		expect(line(only)).toMatch(new RegExp(`· ${esc(t('tasks.run_page_not_read'))}$`));
		expect(only?.className).toBe('text-warning');
		// A run that also failed for something else, and one that failed without a refused page, stay failed, in red.
		for (const title of ['Also', 'Plain']) {
			const span = spanOf(title);
			expect(span?.dataset['runShown'], title).toBe('failed');
			expect(line(span), title).toMatch(new RegExp(`· ${esc(t('tasks.run_failed'))}$`));
			expect(span?.className, title).toBe('text-danger');
		}
	});

	it('says the page was not read to someone the owner let in, who gets the cause without its hosts', async () => {
		viewer = 'mandate';
		rows = [
			{ ...RUN, id: 'm-only', title: 'MOnly', blocked_reason: { kind: 'read_refused', only: true } },
			{ ...RUN, id: 'm-also', title: 'MAlso', blocked_reason: { kind: 'read_refused' } },
		];
		await render('en');
		expect(spanOf('MOnly')?.dataset['runShown']).toBe('page_not_read');
		expect(spanOf('MAlso')?.dataset['runShown']).toBe('failed');
	});

	it('does not change a run that did not fail', async () => {
		rows = [{ ...RUN, id: 'ok', title: 'Ok', last_run_status: 'success', blocked_reason: { ...REFUSED, only: true } }];
		await render('en');
		expect(spanOf('Ok')?.dataset['runShown']).toBe('success');
		expect(line(spanOf('Ok'))).not.toContain('·');
	});

	it.each(['en', 'de'] as const)('%s: names the way through the chat to the owner, only where lynox would ask', async (locale) => {
		viewer = 'owner';
		rows = [
			{ ...RUN, id: 'asks', title: 'Asks', blocked_reason: { ...REFUSED, only: true, asks: true } },
			{ ...RUN, id: 'silent', title: 'Silent', blocked_reason: { ...REFUSED, only: true } },
		];
		await render(locale);
		const ways = [...target.querySelectorAll<HTMLElement>('[data-read-refused-way]')];
		expect(ways.map((e) => (e.textContent ?? '').trim())).toEqual([t('triggers.run_cause.read_refused_way')]);
		expect(ways[0]?.closest('.group')?.textContent).toContain('Asks');
	});

	it('does not name the way to someone the owner let in, whom lynox does not ask', async () => {
		viewer = 'mandate';
		rows = [{ ...RUN, id: 'asks', title: 'Asks', blocked_reason: { ...REFUSED, only: true, asks: true } }];
		await render('en');
		expect(target.querySelectorAll('[data-read-refused-way]')).toHaveLength(0);
	});

	it('does not point to an error in the run under a page that was not read', async () => {
		viewer = 'owner';
		rows = [
			{ ...RUN, id: 'wf-only', title: 'WfOnly', effect: 'run_workflow', last_run_link: 'run-7', blocked_reason: { ...REFUSED, only: true } },
			{ ...RUN, id: 'wf-also', title: 'WfAlso', effect: 'run_workflow', last_run_link: 'run-8', blocked_reason: REFUSED },
		];
		await render('en');
		const links = [...target.querySelectorAll<HTMLElement>('[data-failed-run-link]')];
		expect(links.map((e) => e.closest('.group')?.textContent?.includes('WfAlso'))).toEqual([true]);
	});

	it('words them as they are worded, in both languages', async () => {
		const { readFileSync } = await import('node:fs');
		const src = readFileSync(join(dirname(new URL(import.meta.url).pathname), '../i18n.svelte.ts'), 'utf8');
		for (const line of [
			"'tasks.run_page_not_read': { de: 'Seite nicht gelesen', en: 'page not read' },",
			"'triggers.run_cause.read_refused_only': { de: 'Zum Lesen war ein Ja nötig: {hosts}', en: 'Reading needed a yes: {hosts}' },",
			"'triggers.run_cause.read_refused_way': { de: 'Soll die Seite gelesen werden, bitte lynox im Chat darum, dann fragt lynox dich.', en: 'If the page should be read, ask lynox in the chat, and lynox will ask you.' },",
			"'triggers.run_cause.read_refused_member': { de: 'Beim letzten Lauf wurde nicht alles gelesen, weil dafür ein Ja nötig war. Welche Seiten, sieht der Inhaber dieser Instanz.', en: 'At the last run, not everything was read, because it needed a yes. The owner of this instance sees which pages.' },",
			"'triggers.run_cause.read_refused_only_member': { de: 'Zum Lesen war ein Ja nötig. Welche Seiten, sieht der Inhaber dieser Instanz.', en: 'Reading needed a yes. The owner of this instance sees which pages.' },",
		]) expect(src).toContain(line);
	});
});

describe('a run that held an overwrite', () => {
	const RUN = { ...BASE, last_run_at: '2026-11-23T08:00:00.000Z', last_run_status: 'failed' };
	const HELD = { kind: 'overwrite_held', tables: ['products'], rows: 120 };
	const line = (e: Element | undefined): string => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
	const spanOf = (id: string): HTMLElement | undefined => [...target.querySelectorAll<HTMLElement>('[data-run-status]')].find((e) => e.closest('[data-trigger-id], .group')?.textContent?.includes(id) === true);
	const causeOf = (id: string): string => line([...target.querySelectorAll<HTMLElement>('[data-blocked-reason="overwrite_held"]')].find((e) => e.closest('.group')?.textContent?.includes(id) === true));

	it.each(['en', 'de'] as const)('%s: says the rows were not written, in amber, only when the held overwrite alone kept the run from its work', async (locale) => {
		rows = [
			{ ...RUN, id: 'only', title: 'Only', blocked_reason: { ...HELD, only: true } },
			{ ...RUN, id: 'also', title: 'Also', blocked_reason: HELD },
		];
		await render(locale);
		expect(spanOf('Only')?.dataset['runShown']).toBe('rows_not_written');
		expect(spanOf('Only')?.className).toBe('text-warning');
		expect(spanOf('Also')?.dataset['runShown']).toBe('failed');
	});

	it.each([
		['en', { only: true }, 'Writing needed a yes: the run would have overwritten at least 120 existing rows, in the table products.'],
		['en', {}, 'Not written at the last run, because it needed a yes: the run would have overwritten at least 120 existing rows, in the table products.'],
		['en', { rows: 1, tables: ['a', 'b'] }, 'Not written at the last run, because it needed a yes: the run would have overwritten at least 1 existing row, in the tables a b.'],
		['de', { only: true, tables: ['products'], more: 3 }, 'Zum Schreiben war ein Ja nötig: Der Lauf hätte mindestens 120 bestehende Zeilen überschrieben, in den Tabellen products und 3 weiteren.'],
		['de', { rows: 1 }, 'Beim letzten Lauf nicht geschrieben, weil dafür ein Ja nötig war: Der Lauf hätte mindestens 1 bestehende Zeile überschrieben, in der Tabelle products.'],
	] as const)('%s %j: names the rows and tables in its sentence', async (locale, over, sentence) => {
		rows = [{ ...RUN, id: 'held', title: 'Held', blocked_reason: { ...HELD, ...over } }];
		await render(locale);
		expect(causeOf('Held')).toBe(sentence);
	});

	it.each(['en', 'de'] as const)('%s: says nothing of a cause that names no table, rather than a sentence with a gap', async (locale) => {
		rows = [{ ...RUN, id: 'held', title: 'Held', blocked_reason: { ...HELD, tables: [], more: 1 } }];
		await render(locale);
		expect(causeOf('Held')).toBe('');
	});

	it.each(['en', 'de'] as const)('%s: names the way through the chat to the owner, only where lynox would ask', async (locale) => {
		viewer = 'owner';
		rows = [
			{ ...RUN, id: 'asks', title: 'Asks', blocked_reason: { ...HELD, only: true, asks: true } },
			{ ...RUN, id: 'silent', title: 'Silent', blocked_reason: { ...HELD, only: true } },
		];
		await render(locale);
		const ways = [...target.querySelectorAll<HTMLElement>('[data-overwrite-held-way]')];
		expect(ways.map((e) => (e.textContent ?? '').trim())).toEqual([t('triggers.run_cause.overwrite_held_way')]);
		expect(ways[0]?.closest('.group')?.textContent).toContain('Asks');
	});

	it.each([
		['en', 'A spending limit also stopped the run. lynox does not make up the remaining steps. You can change the limits under Settings → Limits.'],
		['de', 'Ausserdem hat ein Ausgabenlimit den Lauf angehalten. Die übrigen Schritte holt lynox nicht nach. Ändern lassen sich die Limits unter Einstellungen → Limits.'],
	] as const)('%s: says a spending limit also stopped the run, after the cause and before the way, only where it did', async (locale, sentence) => {
		viewer = 'owner';
		rows = [
			{ ...RUN, id: 'both', title: 'Both', blocked_reason: { ...HELD, asks: true, limitStopped: true } },
			{ ...RUN, id: 'held', title: 'Held', blocked_reason: { ...HELD, asks: true } },
		];
		await render(locale);
		const lines = [...target.querySelectorAll<HTMLElement>('[data-overwrite-held-limit-stopped]')];
		expect(lines.map((e) => line(e))).toEqual([sentence]);
		const card = lines[0]!.closest('.group')!;
		expect(card.textContent).toContain('Both');
		const cause = card.querySelector('[data-blocked-reason="overwrite_held"]')!;
		const way = card.querySelector('[data-overwrite-held-way]')!;
		expect(cause.compareDocumentPosition(lines[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(lines[0]!.compareDocumentPosition(way) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it('does not name the way to someone the owner let in', async () => {
		viewer = 'mandate';
		rows = [{ ...RUN, id: 'asks', title: 'Asks', blocked_reason: { ...HELD, only: true, asks: true } }];
		await render('en');
		expect(target.querySelectorAll('[data-overwrite-held-way]')).toHaveLength(0);
	});

	it('does not point to an error in the run under rows that were not written', async () => {
		viewer = 'owner';
		rows = [
			{ ...RUN, id: 'wf-only', title: 'WfOnly', effect: 'run_workflow', last_run_link: 'run-7', blocked_reason: { ...HELD, only: true } },
			{ ...RUN, id: 'wf-also', title: 'WfAlso', effect: 'run_workflow', last_run_link: 'run-8', blocked_reason: HELD },
		];
		await render('en');
		const links = [...target.querySelectorAll<HTMLElement>('[data-failed-run-link]')];
		expect(links.map((e) => e.closest('.group')?.textContent?.includes('WfAlso'))).toEqual([true]);
	});

	it('words them as they are worded, in both languages', async () => {
		const { readFileSync } = await import('node:fs');
		const src = readFileSync(join(dirname(new URL(import.meta.url).pathname), '../i18n.svelte.ts'), 'utf8');
		for (const l of [
			"'tasks.run_rows_not_written': { de: 'Zeilen nicht geschrieben', en: 'rows not written' },",
			"'triggers.run_cause.overwrite_held_more': { de: 'und {n} weiteren', en: 'and {n} more' },",
			"'triggers.run_cause.overwrite_held_way': { de: 'Soll geschrieben werden, bitte lynox im Chat darum, dann fragt lynox dich vor dem Überschreiben.', en: 'If it should be written, ask lynox in the chat, and lynox will ask you before overwriting.' },",
			"'triggers.run_cause.overwrite_held_limit_stopped': { de: 'Ausserdem hat ein Ausgabenlimit den Lauf angehalten. Die übrigen Schritte holt lynox nicht nach. Ändern lassen sich die Limits unter Einstellungen → Limits.', en: 'A spending limit also stopped the run. lynox does not make up the remaining steps. You can change the limits under Settings → Limits.' },",
		]) expect(src).toContain(l);
	});
});

describe('a next run whose time has passed', () => {
	it.each(['en', 'de'] as const)('%s: reads as due since then, and a later one as the next run', async (locale) => {
		const now = Date.now();
		rows = [
			{ ...BASE, id: 'past', title: 'Past', next_run_at: iso(now - HOUR), last_run_at: iso(now - HOUR / 2), last_run_status: 'success' },
			{ ...BASE, id: 'future', title: 'Future', next_run_at: iso(now + HOUR) },
		];
		await render(locale);
		const next = [...target.querySelectorAll<HTMLElement>('[data-next-run]')].map((e) => [e.dataset['nextRun'], (e.textContent ?? '').trim()]);
		expect(next.map(([kind]) => kind)).toEqual(['due', 'next']);
		expect(next[0]![1]!.startsWith(`${t('tasks.due_since')}: `)).toBe(true);
		expect(next[1]![1]!.startsWith(`${t('tasks.next_run')}: `)).toBe(true);
		expect(t('tasks.due_since')).not.toBe(t('tasks.next_run'));
	});

	it('is not said of a plan the worker will not start, nor of a running one', async () => {
		const now = Date.now();
		rows = [
			{ ...BASE, id: 'paused', title: 'Paused', next_run_at: iso(now - HOUR), paused: true },
			{ ...BASE, id: 'off', title: 'Off', next_run_at: iso(now - HOUR), enabled: 0 },
			// Its run waits for an answer to an open question; the worker does not start it.
			{ ...BASE, id: 'parked', title: 'Parked', next_run_at: iso(now - HOUR), status: 'waiting' },
			// Completing a trigger leaves its next_run_at; the worker starts neither of these.
			{ ...BASE, id: 'done', title: 'Done', next_run_at: iso(now - HOUR), status: 'completed' },
			{ ...BASE, id: 'stopped', title: 'Stopped', next_run_at: iso(now - HOUR), status: 'stopped' },
			// A failed one-shot is not started again; a failed schedule is.
			{ ...BASE, id: 'failed-once', title: 'FailedOnce', next_run_at: iso(now - HOUR), status: 'failed' },
			{ ...BASE, id: 'failed-cron', title: 'FailedCron', next_run_at: iso(now - HOUR), status: 'failed', schedule_cron: '0 9 * * *' },
			// Its next_run_at moves only once the run has ended.
			{ ...BASE, id: 'running', title: 'RunningNow', next_run_at: iso(now - HOUR), running: true },
			{ ...BASE, id: 'live', title: 'Live', next_run_at: iso(now - HOUR) },
		];
		await render('de');
		expect(target.textContent ?? '').toContain('Live');
		expect(target.textContent ?? '').toContain('Paused');
		expect(target.textContent ?? '').toContain('Parked');
		expect(target.textContent ?? '').toContain('Done');
		expect(target.textContent ?? '').toContain('Stopped');
		expect(target.textContent ?? '').toContain('FailedOnce');
		expect(target.textContent ?? '').toContain('RunningNow');
		// The two shown are the live plan and the failed schedule, both due.
		expect([...target.querySelectorAll<HTMLElement>('[data-next-run]')].map((e) => e.dataset['nextRun'])).toEqual(['due', 'due']);
	});

	it('is due from the very moment of its time', async () => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: new Date('2026-11-23T09:00:00.000Z') });
		rows = [{ ...BASE, id: 'edge', title: 'Edge', next_run_at: '2026-11-23T09:00:00.000Z' }];
		await render();
		expect(target.querySelector<HTMLElement>('[data-next-run]')?.dataset['nextRun']).toBe('due');
	});

	it('takes a time that cannot be read as not due', async () => {
		rows = [{ ...BASE, id: 'bad', title: 'Bad', next_run_at: 'not a date' }];
		await render();
		expect(target.querySelector<HTMLElement>('[data-next-run]')?.dataset['nextRun']).toBe('next');
	});
});

describe('a workflow run a spending limit stopped', () => {
	const STOP = { kind: 'limit_stop', limit: 'run', capUSD: 0.1205, spentUSD: 0.0035, stepsDone: 1, stepsTotal: 2, own: false, selfHosted: true };

	it.each([
		['en', 'stopped at the limit', 'Stopped after step 1 of 2: the next step would have gone over the limit per run of $0.12. Up to then the run cost less than $0.01. The result of step 1 is kept, lynox does not catch up on the other steps. You can change it under Settings → Limits, in the field “Per conversation or run”.'],
		['de', 'am Limit angehalten', 'Nach Schritt 1 von 2 angehalten: Der nächste Schritt hätte die Grenze pro Lauf von $0.12 überschritten. Bis dahin hat der Lauf unter $0.01 gekostet. Das Ergebnis von Schritt 1 bleibt erhalten, die übrigen Schritte holt lynox nicht nach. Ändern lässt sie sich unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.'],
	] as const)('%s: shows its own state in amber, with its word and its card', async (locale, word, card) => {
		rows = [{ ...BASE, effect: 'run_workflow', id: 'p', title: 'Weekly report', last_run_at: '2026-11-23T08:00:00.000Z', last_run_status: 'limit_stopped', blocked_reason: STOP }];
		await render(locale);
		const span = target.querySelector<HTMLElement>('[data-run-status="limit_stopped"]');
		expect(span?.dataset['runShown']).toBe('limit_stopped');
		expect(span?.className).toBe('text-warning');
		expect((span?.textContent ?? '').replace(/\s+/g, ' ').trim()).toMatch(new RegExp(`· ${word}$`));
		const reason = target.querySelector<HTMLElement>('[data-blocked-reason="limit_stop"]');
		expect((reason?.textContent ?? '').trim()).toBe(card);
	});
});
