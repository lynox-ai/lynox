import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale, t } from '../i18n.svelte.js';
import { alarmLines, heldLines, heldUntilText, notKeptLine, retryNote, webhookRefusalText, type WebhookEvent } from '../utils/webhook-trigger.js';
import { getToasts } from '../stores/toast.svelte.js';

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

// The webhook triggers on the trigger page: the owner's form behind the instance's switch, and per
// webhook row its type, state, alarm, events and the routes its buttons use.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
let viewer: 'owner' | 'mandate' = 'owner';
let switchOn = true;
let createAnswer: { status: number; body: unknown } = { status: 201, body: { id: 'w-new' } };
let events: Record<string, unknown>[] = [];
let notKept: Record<string, unknown> | null = null;
let eventsStatus = 200;
let runAnswer: { status: number; body: unknown } = { status: 200, body: { state: 'received' } };
const calls: Array<{ method: string; url: string; body?: unknown }> = [];
const before = getLocale();

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const WEBHOOK_ROW = { id: 'w-1', title: 'Produkte', status: 'open', effect: 'run_workflow', source: 'webhook', pipeline_id: 'wf-1', enabled: 1, confirmed_at: '2026-01-01T00:00:00.000Z' };
const view = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	topic: 'products/update', state: 'active', connection_id: 'shop-a', connection_name: 'Shop A', waiting: 0, failed: 0, alarm: null, ...over,
});

beforeEach(() => {
	calls.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const method = init?.method ?? 'GET';
		calls.push({ method, url: u, ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
		if (u.endsWith('/triggers')) return json(200, { triggers: rows, viewer });
		if (u.endsWith('/config')) return json(200, { inbound_webhooks: { on: switchOn }, viewer });
		if (u.includes('/workflows/library')) return json(200, { workflows: [{ id: 'wf-1', name: 'Produkte prüfen' }] });
		if (u.endsWith('/api-profiles')) return json(200, { profiles: [{ id: 'plain', name: 'CRM', built_in_provider: null }, { id: 'shop-a', name: 'Shop A', built_in_provider: 'Shopify' }, { id: 'g', name: 'Google', built_in_provider: 'Google' }] });
		if (u.endsWith('/triggers/webhook') && method === 'POST') return json(createAnswer.status, createAnswer.body);
		if (u.endsWith('/events') && method === 'GET') return eventsStatus === 200 ? json(200, { events, waiting: 0, not_kept: notKept }) : json(eventsStatus, { error: 'unavailable' });
		if (u.endsWith('/run') && method === 'POST') return json(runAnswer.status, runAnswer.body);
		return json(200, {});
	}));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	setLocale(before);
	viewer = 'owner';
	switchOn = true;
	notKept = null;
	eventsStatus = 200;
	createAnswer = { status: 201, body: { id: 'w-new' } };
	events = [];
	runAnswer = { status: 200, body: { state: 'received' } };
	rows = [];
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(lang: 'de' | 'en' = 'de'): Promise<void> {
	setLocale(lang);
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
}

const q = (sel: string): HTMLElement | null => target.querySelector(sel);
const all = (sel: string): HTMLElement[] => [...target.querySelectorAll<HTMLElement>(sel)];

async function openForm(): Promise<void> {
	q('[data-webhook-create]')!.click();
	await settle();
}

async function fill(title: string): Promise<void> {
	const input = q('[data-webhook-title]') as HTMLInputElement;
	input.value = title;
	input.dispatchEvent(new Event('input'));
	const topic = q('[data-webhook-topic]') as HTMLSelectElement;
	topic.value = 'products/delete';
	topic.dispatchEvent(new Event('change'));
	await settle();
}

async function submit(): Promise<void> {
	(q('[data-webhook-form]') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
	await settle();
}

describe('the form to set up a webhook trigger', () => {
	it('is shown to the owner where the switch is on', async () => {
		await render();
		expect(q('[data-webhook-create]')?.textContent).toContain(t('triggers.webhook.create'));
	});

	it('is not shown with the switch off', async () => {
		switchOn = false;
		await render();
		expect(q('[data-trigger-title]') === null && q('h1') !== null, 'positive control: the page rendered').toBe(true);
		expect(q('[data-webhook-panel]')).toBeNull();
	});

	it('is not shown to a person with access, even with the switch on', async () => {
		viewer = 'mandate';
		await render();
		expect(q('h1'), 'positive control: the page rendered').not.toBeNull();
		expect(q('[data-webhook-panel]')).toBeNull();
	});

	it('offers only Shopify connections and sends exactly the title, workflow, connection and event', async () => {
		await render();
		await openForm();
		const options = [...(q('[data-webhook-connection]') as HTMLSelectElement).options].map((o) => o.value);
		expect(options).toEqual(['shop-a']);
		expect(q('[data-webhook-no-write]')?.textContent).toBe(t('triggers.webhook.form.no_write'));
		await fill('Neue Produkte');
		await submit();
		const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/triggers/webhook'));
		expect(post?.body).toEqual({ title: 'Neue Produkte', pipelineId: 'wf-1', connectionId: 'shop-a', topic: 'products/delete' });
		expect(q('[data-webhook-form]'), 'closed after it was created').toBeNull();
	});

	it('says a refusal by its code: the self-hosting hint for an ORIGIN that is not public', async () => {
		createAnswer = { status: 409, body: { code: 'origin_not_public', error: 'Webhook triggers need ORIGIN to be …' } };
		await render();
		await openForm();
		await fill('Neue Produkte');
		await submit();
		const text = q('[data-webhook-refusal]')?.textContent ?? '';
		expect(text).toBe(t('triggers.webhook.refusal.self_host'));
		expect(text).toContain('ORIGIN');
		expect(text).toContain('LYNOX_HTTP_SECRET');
		expect(text).toContain('LYNOX_ALLOWED_IPS');
	});

	it('says each known code in its own words, and an unknown code by the server\'s text', async () => {
		createAnswer = { status: 409, body: { code: 'topic_taken', error: 'server words' } };
		await render();
		await openForm();
		await fill('Neue Produkte');
		await submit();
		expect(q('[data-webhook-refusal]')?.textContent).toBe(t('triggers.webhook.refusal.topic_taken'));
		createAnswer = { status: 409, body: { code: 'something_new', error: 'A sentence from the engine.' } };
		await submit();
		expect(q('[data-webhook-refusal]')?.textContent).toBe('A sentence from the engine.');
	});

	it('says a workflow that needs a person by its own sentence, not the one for a malformed request', () => {
		setLocale('de');
		const text = webhookRefusalText({ code: 'workflow_needs_person', error: 'Cannot bind pipeline' });
		expect(text).toBe(t('triggers.webhook.refusal.workflow_needs_person'));
		expect(text).not.toBe(t('triggers.webhook.refusal.invalid'));
		expect(text).toContain('im Chat');
	});
});

describe('a webhook trigger\'s row', () => {
	it('names its event as its type and shows its state', async () => {
		rows = [{ ...WEBHOOK_ROW, webhook: view() }];
		await render();
		expect(q('[data-trigger-type]')?.textContent).toBe('Webhook · Produkt geändert');
		expect(q('[data-webhook-state="active"]')?.textContent).toBe('Aktiv');
	});

	it('offers "Turn on again" only where Shopify removed the subscription', async () => {
		rows = [
			{ ...WEBHOOK_ROW, id: 'w-r', webhook: view({ state: 'removed_by_provider' }) },
			{ ...WEBHOOK_ROW, id: 'w-c', webhook: view({ state: 'connection_removed', topic: 'products/create' }) },
			{ ...WEBHOOK_ROW, id: 'w-a', webhook: view({ topic: 'products/delete' }) },
		];
		await render();
		expect(all('[data-webhook-details]'), 'positive control: three rows').toHaveLength(3);
		const buttons = all('[data-webhook-reenable]');
		expect(buttons).toHaveLength(1);
		expect(buttons[0]!.closest('.group')?.querySelector('[data-webhook-state]')?.getAttribute('data-webhook-state')).toBe('removed_by_provider');
		expect(q('[data-webhook-removed]')?.textContent).toContain('Ereignisse, die Shopify in der Zwischenzeit nicht gesendet hat, holt lynox nicht nach.');
		expect(q('[data-webhook-connection-removed]')?.textContent).toBe(t('triggers.webhook.connection_removed_note'));
		buttons[0]!.click();
		await settle();
		expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/triggers/webhook/w-r/enable'))).toBe(true);
	});

	it('is deleted through the webhook trigger route, not the task route', async () => {
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		rows = [{ ...WEBHOOK_ROW, webhook: view() }];
		await render();
		q('[data-trigger-delete]')!.click();
		await settle();
		const deletes = calls.filter((c) => c.method === 'DELETE');
		expect(deletes.map((c) => c.url)).toEqual(['/api/triggers/webhook/w-1']);
	});

	it('a webhook trigger whose view could not be read is still deleted through the webhook trigger route', async () => {
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		rows = [{ ...WEBHOOK_ROW }];
		await render();
		q('[data-trigger-delete]')!.click();
		await settle();
		expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/triggers/webhook/w-1']);
	});

	it('a plain plan is still deleted through the task route (control)', async () => {
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		rows = [{ ...WEBHOOK_ROW, id: 'p-1', source: 'cron', schedule_cron: '0 9 * * 1' }];
		await render();
		q('[data-trigger-delete]')!.click();
		await settle();
		expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/tasks/p-1']);
	});

	it('shows no alarm block without an alarm', async () => {
		rows = [{ ...WEBHOOK_ROW, webhook: view() }];
		await render();
		expect(q('[data-webhook-details]'), 'positive control').not.toBeNull();
		expect(q('[data-webhook-alarm]')).toBeNull();
	});

	for (const lang of ['de', 'en'] as const) {
		it(`says the alarm in its bound words, one and many, the repeats only when there were any (${lang})`, async () => {
			rows = [
				{ ...WEBHOOK_ROW, id: 'w-one', webhook: view({ alarm: { window_start: '2026-12-28T08:00:00.000Z', failures: 1, duplicates: 0 } }) },
				{ ...WEBHOOK_ROW, id: 'w-many', webhook: view({ topic: 'products/create', alarm: { window_start: '2026-12-28T08:00:00.000Z', failures: 3, duplicates: 2 } }) },
				{ ...WEBHOOK_ROW, id: 'w-rep', webhook: view({ topic: 'products/delete', alarm: { window_start: '2026-12-28T08:00:00.000Z', failures: 2, duplicates: 1 } }) },
			];
			await render(lang);
			const blocks = all('[data-webhook-alarm]').map((b) => [...b.querySelectorAll('[data-webhook-alarm-line]')].map((l) => l.textContent));
			const way = lang === 'de'
				? 'lynox prüft jede Lieferung mit dem Client-Secret deiner Shopify-App. Wurde es in Shopify geändert oder ist es in lynox nicht eingetragen, trag das aktuelle unter Einstellungen → API-Verbindungen ein, in der Shopify-Verbindung unter „App-Zugang für Shopify“.'
				: 'lynox checks each delivery with the Client Secret of your Shopify app. If it was changed in Shopify or is not entered in lynox, enter the current one under Settings → API connections, in the Shopify connection under “App credentials for Shopify”.';
			const stops = lang === 'de'
				? 'Ändert sich nichts, kann Shopify nach mehreren Stunden mit Fehlern aufhören, diese Ereignisse zu senden.'
				: 'If nothing changes, Shopify may stop sending these events after several hours of failures.';
			if (lang === 'de') {
				expect(blocks).toEqual([
					['Innerhalb einer Stunde ist bei 1 Lieferung die Signaturprüfung fehlgeschlagen, und keine neue Lieferung hat sie bestanden.', way, stops],
					['Innerhalb einer Stunde ist bei 3 Lieferungen die Signaturprüfung fehlgeschlagen, und keine neue Lieferung hat sie bestanden.', '2 Lieferungen kamen ein weiteres Mal an. lynox hat diese Wiederholungen übergangen.', way, stops],
					['Innerhalb einer Stunde ist bei 2 Lieferungen die Signaturprüfung fehlgeschlagen, und keine neue Lieferung hat sie bestanden.', '1 Lieferung kam ein weiteres Mal an. lynox hat die Wiederholung übergangen.', way, stops],
				]);
			} else {
				expect(blocks).toEqual([
					['Within one hour, 1 delivery failed the signature check and no new delivery passed it.', way, stops],
					['Within one hour, 3 deliveries failed the signature check and no new delivery passed it.', '2 deliveries came in again. lynox skipped these repeats.', way, stops],
					['Within one hour, 2 deliveries failed the signature check and no new delivery passed it.', '1 delivery came in again. lynox skipped the repeat.', way, stops],
				]);
			}
		});
	}

	it('the alarm lines are built the same way outside the view', () => {
		setLocale('en');
		expect(alarmLines({ window_start: '', failures: 4, duplicates: 0 })).toHaveLength(3);
		expect(alarmLines({ window_start: '', failures: 4, duplicates: 3 })[1]).toBe('3 deliveries came in again. lynox skipped these repeats.');
	});

	it('lists its events on demand and offers "Run again" only where the engine allows it, after a confirmation', async () => {
		const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
		rows = [{ ...WEBHOOK_ROW, webhook: view({ waiting: 2, failed: 1 }) }];
		events = [
			{ id: 'e-f', state: 'failed', received_at: '2026-12-28T08:00:00.000Z', ended_at: '2026-12-28T08:01:00.000Z', reason: 'Der Workflow-Lauf wurde nicht abgeschlossen.', runs_again: true },
			{ id: 'e-s', state: 'failed', received_at: '2026-12-27T09:00:00.000Z', ended_at: '2026-12-27T09:01:00.000Z', reason: 'Angehalten.', runs_again: false },
			{ id: 'e-d', state: 'dropped', received_at: '2026-12-27T08:00:00.000Z', ended_at: '2026-12-27T08:00:00.000Z', reason: 'Der Trigger nimmt keine Ereignisse an.' },
		];
		await render();
		expect(q('[data-webhook-counts]')?.textContent).toBe('2 warten · 1 fehlgeschlagen');
		expect(q('[data-webhook-events]')).toBeNull();
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		const items = all('[data-webhook-event]');
		expect(items.map((i) => i.getAttribute('data-webhook-event'))).toEqual(['failed', 'failed', 'dropped']);
		expect(items.map((i) => i.querySelector('[data-webhook-event-retry]') !== null)).toEqual([true, false, false]);
		const eventReads = (): number => calls.filter((c) => c.method === 'GET' && c.url.endsWith('/triggers/webhook/w-1/events')).length;
		expect(eventReads()).toBe(1);
		const runs = (): number => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/triggers/webhook/w-1/events/e-f/run')).length;
		// Declined: nothing is sent.
		(q('[data-webhook-event-retry]') as HTMLButtonElement).click();
		await settle();
		expect(confirm).toHaveBeenCalledWith(t('triggers.webhook.events.retry_confirm'));
		expect(runs()).toBe(0);
		// Confirmed: the start goes out, and the list is read again.
		confirm.mockReturnValue(true);
		(q('[data-webhook-event-retry]') as HTMLButtonElement).click();
		await settle();
		expect(runs()).toBe(1);
		expect(eventReads()).toBe(2);
	});

	it('says under the reason that lynox does not start the event by itself, only where the button stands, and names a needed change where the reason does', async () => {
		rows = [{ ...WEBHOOK_ROW, webhook: view({ failed: 3 }) }];
		events = [
			{ id: 'e-f', state: 'failed', received_at: '2026-12-28T08:00:00.000Z', ended_at: '2026-12-28T08:01:00.000Z', reason: 'Der Workflow-Lauf wurde nicht abgeschlossen.', runs_again: true, after_change: false },
			{ id: 'e-m', state: 'failed', received_at: '2026-12-28T07:00:00.000Z', ended_at: '2026-12-28T07:01:00.000Z', reason: 'Nicht ausgeführt: …', runs_again: true, after_change: true },
			{ id: 'e-s', state: 'failed', received_at: '2026-12-27T09:00:00.000Z', ended_at: '2026-12-27T09:01:00.000Z', reason: 'Angehalten.', runs_again: false, after_change: true },
		];
		await render();
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		const items = all('[data-webhook-event]');
		expect(items.map((i) => i.querySelector('[data-webhook-event-retry-note]')?.textContent ?? null)).toEqual([
			t('triggers.webhook.events.retry_note'), t('triggers.webhook.events.retry_note_after_change'), null,
		]);
		// Below the reason, above the button.
		const first = items[0]!;
		const order = [...first.children].map((c) => c.hasAttribute('data-webhook-event-reason') ? 'reason' : c.hasAttribute('data-webhook-event-retry-note') ? 'note' : c.hasAttribute('data-webhook-event-retry') ? 'button' : 'other');
		expect(order.filter((o) => o !== 'other')).toEqual(['reason', 'note', 'button']);
	});

	it('names over the list how many deliveries the trigger did not keep over its cap, only when there were any', async () => {
		rows = [{ ...WEBHOOK_ROW, webhook: view({ waiting: 500, failed: 0 }) }];
		events = [];
		notKept = { count: 12, last_at: '2026-12-31T09:30:00.000Z', limit: 500 };
		await render();
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		const line = q('[data-webhook-not-kept]')?.textContent ?? '';
		expect(line).toMatch(/^Über der Grenze von 500 wartenden Ereignissen hat lynox 12 Ereignisse nicht aufbewahrt, zuletzt .+\.$/);
		expect(line).not.toContain('2026-12-31T');
		expect(q('[data-webhook-events-empty]')?.textContent).toBe('Sonst keine fehlgeschlagenen oder nicht ausgeführten Ereignisse in den letzten 30 Tagen.');
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		notKept = null;
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		expect(q('[data-webhook-events-empty]')?.textContent).toBe('Keine fehlgeschlagenen oder nicht ausgeführten Ereignisse in den letzten 30 Tagen.');
		expect(q('[data-webhook-not-kept]')).toBeNull();
	});

	it('drops the line of deliveries not kept when the list could not be read again', async () => {
		rows = [{ ...WEBHOOK_ROW, webhook: view({ waiting: 500, failed: 0 }) }];
		notKept = { count: 12, last_at: '2026-12-31T09:30:00.000Z', limit: 500 };
		await render();
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		expect(q('[data-webhook-not-kept]')).not.toBeNull();
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		eventsStatus = 503;
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		expect(q('[data-webhook-events-error]')).not.toBeNull();
		expect(q('[data-webhook-not-kept]')).toBeNull();
	});

	it('the line of deliveries not kept, in both languages and both forms, with the limit the engine sends', () => {
		const at = (iso: string): string => `[${iso}]`;
		setLocale('de');
		expect(notKeptLine({ count: 1, last_at: 'T', limit: 500 }, at)).toBe('Über der Grenze von 500 wartenden Ereignissen hat lynox am [T] ein Ereignis nicht aufbewahrt.');
		expect(notKeptLine({ count: 3, last_at: 'T', limit: 40 }, at)).toBe('Über der Grenze von 40 wartenden Ereignissen hat lynox 3 Ereignisse nicht aufbewahrt, zuletzt [T].');
		setLocale('en');
		expect(notKeptLine({ count: 1, last_at: 'T', limit: 500 }, at)).toBe('Above the limit of 500 waiting events, lynox did not keep 1 event on [T].');
		expect(notKeptLine({ count: 3, last_at: 'T', limit: 500 }, at)).toBe('Above the limit of 500 waiting events, lynox did not keep 3 events, the last one [T].');
		expect(t('triggers.webhook.events.empty_besides_not_kept')).toBe('No other events in the last 30 days that failed or did not run.');
	});

	it('the line under the reason, in both languages and both forms', () => {
		setLocale('de');
		expect(t('triggers.webhook.events.retry_note')).toBe('Von selbst führt lynox es nicht noch einmal aus. Du kannst es hier von Hand starten.');
		expect(t('triggers.webhook.events.retry_note_after_change')).toBe('Von selbst führt lynox es nicht noch einmal aus. Sobald du das geändert hast, kannst du es hier von Hand starten.');
		setLocale('en');
		expect(t('triggers.webhook.events.retry_note')).toBe('lynox does not run it again by itself. You can start it here by hand.');
		expect(t('triggers.webhook.events.retry_note_after_change')).toBe('lynox does not run it again by itself. Once you have changed that, you can start it here by hand.');
	});

	it('under a limit\'s reason the line says when the limit lets it through, and after a named step that finished steps run again', async () => {
		rows = [{ ...WEBHOOK_ROW, webhook: view({ failed: 4 }) }];
		events = [
			{ id: 'e-p', state: 'failed', received_at: '2026-12-28T08:00:00.000Z', ended_at: '2026-12-28T08:01:00.000Z', reason: 'Angehalten nach Schritt 2.', runs_again: true, after_change: false, retry_limit: 'period', repeats_steps: true },
			{ id: 'e-r', state: 'failed', received_at: '2026-12-28T07:00:00.000Z', ended_at: '2026-12-28T07:01:00.000Z', reason: 'Angehalten nach Schritt 1.', runs_again: true, after_change: false, retry_limit: 'run', repeats_steps: true },
			{ id: 'e-c', state: 'failed', received_at: '2026-12-27T09:00:00.000Z', ended_at: '2026-12-27T09:01:00.000Z', reason: 'Nicht gestartet.', runs_again: true, after_change: false, retry_limit: 'period' },
			{ id: 'e-n', state: 'failed', received_at: '2026-12-27T08:00:00.000Z', ended_at: '2026-12-27T08:01:00.000Z', reason: 'Nicht gestartet.', runs_again: true, after_change: false, retry_limit: 'run' },
		];
		await render();
		q('[data-webhook-events-toggle]')!.click();
		await settle();
		expect(all('[data-webhook-event]').map((i) => i.querySelector('[data-webhook-event-retry-note]')?.textContent ?? null)).toEqual([
			'Von selbst führt lynox es nicht noch einmal aus. Sobald das Limit es wieder zulässt, kannst du es hier von Hand starten. Dann laufen auch die schon fertigen Schritte noch einmal.',
			'Von selbst führt lynox es nicht noch einmal aus. Sobald die Grenze pro Lauf es zulässt, kannst du es hier von Hand starten. Dann laufen auch die schon fertigen Schritte noch einmal.',
			'Von selbst führt lynox es nicht noch einmal aus. Sobald das Limit es wieder zulässt, kannst du es hier von Hand starten.',
			'Von selbst führt lynox es nicht noch einmal aus. Sobald die Grenze pro Lauf es zulässt, kannst du es hier von Hand starten.',
		]);
	});

	it('the line under a limit\'s reason, in both languages, per limit, with and without the finished steps', () => {
		const ev = (over: Partial<WebhookEvent>): WebhookEvent => ({ id: 'e', state: 'failed', received_at: 'T', ended_at: 'T', reason: null, runs_again: true, after_change: false, ...over });
		setLocale('de');
		expect(retryNote(ev({ retry_limit: 'period' }))).toBe('Von selbst führt lynox es nicht noch einmal aus. Sobald das Limit es wieder zulässt, kannst du es hier von Hand starten.');
		expect(retryNote(ev({ retry_limit: 'run' }))).toBe('Von selbst führt lynox es nicht noch einmal aus. Sobald die Grenze pro Lauf es zulässt, kannst du es hier von Hand starten.');
		expect(retryNote(ev({ retry_limit: 'period', repeats_steps: true }))).toBe('Von selbst führt lynox es nicht noch einmal aus. Sobald das Limit es wieder zulässt, kannst du es hier von Hand starten. Dann laufen auch die schon fertigen Schritte noch einmal.');
		expect(retryNote(ev({}))).toBe('Von selbst führt lynox es nicht noch einmal aus. Du kannst es hier von Hand starten.');
		expect(retryNote(ev({ after_change: true }))).toBe('Von selbst führt lynox es nicht noch einmal aus. Sobald du das geändert hast, kannst du es hier von Hand starten.');
		setLocale('en');
		expect(retryNote(ev({ retry_limit: 'period' }))).toBe('lynox does not run it again by itself. Once the limit allows it again, you can start it here by hand.');
		expect(retryNote(ev({ retry_limit: 'run' }))).toBe('lynox does not run it again by itself. Once the limit per run allows it, you can start it here by hand.');
		expect(retryNote(ev({ retry_limit: 'run', repeats_steps: true }))).toBe('lynox does not run it again by itself. Once the limit per run allows it, you can start it here by hand. The steps that already finished then run again too.');
		expect(retryNote(ev({}))).toBe('lynox does not run it again by itself. You can start it here by hand.');
	});

	it('the confirmation says what happens, then what to check first, in both languages', () => {
		setLocale('de');
		expect(t('triggers.webhook.events.retry_confirm')).toBe('lynox führt dieses Ereignis noch einmal mit denselben Werten aus. Hat der erste Lauf schon etwas bewirkt, kann es ein zweites Mal geschehen. Prüf das zuerst.');
		setLocale('en');
		expect(t('triggers.webhook.events.retry_confirm')).toBe('lynox runs this event again with the same values. If the first run already did something, it can happen a second time. Check that first.');
	});

	describe('an event a spending limit ended, while the same period cap is reached', () => {
		// The reader's zone is fixed east of UTC, so UTC midnight falls on the reader's next day at 01:00.
		const savedTz = process.env['TZ'];
		beforeAll(() => { process.env['TZ'] = 'Europe/Zurich'; });
		afterAll(() => { if (savedTz === undefined) delete process.env['TZ']; else process.env['TZ'] = savedTz; });

		const failed = { state: 'failed', received_at: '2026-12-28T08:00:00.000Z', ended_at: '2026-12-28T08:01:00.000Z', reason: 'Ein Lauf stoppte an einem Ausgabenlimit.' };

		it('says in place of the button when it can be started again and why, with the way to sooner the engine names: the settings, support, or none', async () => {
			const at = new Date();
			const dayEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1)).toISOString();
			const monthEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString();
			rows = [{ ...WEBHOOK_ROW, webhook: view({ failed: 4 }) }];
			events = [
				{ id: 'e-day', ...failed, runs_again: false, held_by: 'daily', held_until: dayEnd, held_way: 'settings' },
				{ id: 'e-month', ...failed, runs_again: false, held_by: 'monthly', held_until: monthEnd, held_way: 'support' },
				{ id: 'e-self', ...failed, runs_again: false, held_by: 'daily', held_until: dayEnd, held_way: 'none' },
				{ id: 'e-free', ...failed, runs_again: true },
			];
			await render();
			q('[data-webhook-events-toggle]')!.click();
			await settle();
			const items = all('[data-webhook-event]');
			expect(items.map((i) => i.querySelector('[data-webhook-event-retry]') !== null)).toEqual([false, false, false, true]);
			expect(items.map((i) => i.querySelector('[data-webhook-event-retry-note]') !== null)).toEqual([false, false, false, true]);
			const held = items.map((i) => i.querySelector('[data-webhook-event-held]')?.textContent ?? null);
			expect(held[0]).toBe(`${t('triggers.webhook.events.retry_blocked_day').replace('{time}', heldUntilText('daily', dayEnd, 'de'))} ${t('triggers.webhook.events.retry_blocked_sooner')}`);
			expect(held[1]).toBe(`${t('triggers.webhook.events.retry_blocked_month').replace('{date}', heldUntilText('monthly', monthEnd, 'de'))} ${t('triggers.webhook.events.retry_blocked_support')}`);
			expect(held[2]).toBe(t('triggers.webhook.events.retry_blocked_day').replace('{time}', heldUntilText('daily', dayEnd, 'de')));
			expect(held[3]).toBeNull();
		});

		it('a start the route refuses at the cap is told by the same sentence, and the list is read again', async () => {
			vi.spyOn(window, 'confirm').mockReturnValue(true);
			const dayEnd = '2026-12-31T00:00:00.000Z';
			rows = [{ ...WEBHOOK_ROW, webhook: view({ failed: 1 }) }];
			events = [{ id: 'e-f', ...failed, runs_again: true }];
			runAnswer = { status: 409, body: { error: 'The daily limit is reached.', code: 'limit_reached', held_by: 'daily', held_until: dayEnd, held_way: 'none' } };
			await render();
			q('[data-webhook-events-toggle]')!.click();
			await settle();
			(q('[data-webhook-event-retry]') as HTMLButtonElement).click();
			await settle();
			const told = getToasts().at(-1);
			expect(told?.type).toBe('error');
			expect(told?.message).toBe(t('triggers.webhook.events.retry_blocked_day').replace('{time}', heldUntilText('daily', dayEnd, 'de')));
			expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith('/triggers/webhook/w-1/events'))).toHaveLength(2);
		});

		it('the day\'s end names the date only when it is not on the reader\'s today; the month\'s names the time only when it is not midnight there', () => {
			const dayEnd = '2026-12-31T00:00:00.000Z';
			// 01:00 on the 31st in Zurich: on the 30th it is tomorrow, so the date is said; on the 31st it is not.
			expect(heldUntilText('daily', dayEnd, 'de', new Date('2026-12-30T15:00:00.000Z'))).toBe('31.12., 01:00');
			expect(heldUntilText('daily', dayEnd, 'de', new Date('2026-12-31T00:30:00.000Z'))).toBe('01:00');
			expect(heldUntilText('daily', dayEnd, 'en', new Date('2026-12-30T15:00:00.000Z'))).toBe('12/31, 1:00 AM');
			expect(heldUntilText('monthly', '2027-01-01T00:00:00.000Z', 'de')).toBe('01.01.2027, 01:00');
			expect(heldUntilText('monthly', '2027-01-01T00:00:00.000Z', 'en')).toBe('01/01/2027, 1:00 AM');
			// Midnight in the reader's zone: the date alone.
			expect(heldUntilText('monthly', '2026-12-31T23:00:00.000Z', 'de')).toBe('01.01.2027');
			expect(heldUntilText('daily', 'not a time', 'de')).toBe(t('tasks.date_unknown'));
		});

		it('an event that is not held says nothing, and a hold without its end says nothing either', () => {
			expect(heldLines({ id: 'e', ...failed, runs_again: true })).toEqual([]);
			expect(heldLines({ id: 'e', ...failed, held_by: 'daily' })).toEqual([]);
		});

		it('the held sentences in both languages', () => {
			setLocale('de');
			expect(t('triggers.webhook.events.retry_blocked_day')).toBe('Von Hand starten geht erst wieder ab {time}. Das Tageslimit ist erreicht, und ein neuer Lauf hielte daran an.');
			expect(t('triggers.webhook.events.retry_blocked_month')).toBe('Von Hand starten geht erst wieder ab {date}. Das Monatslimit ist erreicht, und ein neuer Lauf hielte daran an.');
			expect(t('triggers.webhook.events.retry_blocked_sooner')).toBe('Früher geht es, wenn du das Limit unter Einstellungen → Limits anhebst.');
			expect(t('triggers.webhook.events.retry_blocked_support')).toBe('Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai.');
			setLocale('en');
			expect(t('triggers.webhook.events.retry_blocked_day')).toBe('You can start it by hand again from {time}. The daily limit is reached, and a new run would stop at it.');
			expect(t('triggers.webhook.events.retry_blocked_month')).toBe('You can start it by hand again from {date}. The monthly limit is reached, and a new run would stop at it.');
			expect(t('triggers.webhook.events.retry_blocked_sooner')).toBe('Sooner if you raise the limit in Settings → Limits.');
			expect(t('triggers.webhook.events.retry_blocked_support')).toBe('The limit is set for this instance. To change it, write to support@lynox.ai.');
		});
	});
});
