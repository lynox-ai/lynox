import { getLocale, t, tf, type Locale } from '../i18n.svelte.js';
import { clockTime } from './cron-human.js';

// A webhook trigger as the trigger page shows it (`GET /api/triggers`, field `webhook`, the owner's
// only). The engine sends no address, token or subscription id, so none of them can reach the page.

/** The topics a webhook trigger can subscribe to, in the engine's order (`webhook-topics.ts`). */
export const WEBHOOK_TOPICS = ['products/create', 'products/update', 'products/delete'] as const;
export type WebhookTopic = (typeof WEBHOOK_TOPICS)[number];

export interface WebhookAlarm {
	window_start: string;
	failures: number;
	duplicates: number;
}

export interface WebhookView {
	topic: string;
	state: 'active' | 'removed_by_provider' | 'connection_removed' | string;
	connection_id: string | null;
	connection_name: string | null;
	waiting: number;
	failed: number;
	alarm: WebhookAlarm | null;
}

/** The deliveries a trigger did not keep because its queue was full, as the events route counts them. */
export interface WebhookNotKept {
	count: number;
	/** When the last one came, as ISO. */
	last_at: string;
	/** The engine's cap of waiting events. */
	limit: number;
}

/** The line over a trigger's events that names the deliveries it did not keep, in its singular or plural. */
export function notKeptLine(nk: WebhookNotKept, fmtDate: (iso: string) => string): string {
	const vars = { limit: String(nk.limit), n: String(nk.count), time: fmtDate(nk.last_at) };
	return nk.count === 1 ? tf('triggers.webhook.events.not_kept_one', vars) : tf('triggers.webhook.events.not_kept_many', vars);
}

/** A failed or dropped event as `GET /api/triggers/webhook/:id/events` lists it. */
export interface WebhookEvent {
	id: string;
	state: 'failed' | 'dropped' | string;
	received_at: string;
	ended_at: string;
	reason: string | null;
	/** Whether the owner may start it again by hand (the engine decides; the route checks again). */
	runs_again?: boolean;
	/** Whether its reason names a workflow change to make before it is started again. */
	after_change?: boolean;
	/** Which limit its reason says held it back: one that lets it through again by itself (`period`), or the limit per run, which only a change lets through (`run`). */
	retry_limit?: 'period' | 'run';
	/** Whether a start by hand runs steps again that had already finished (a limit stopped it after a named step). */
	repeats_steps?: boolean;
	/** The period cap that holds back a start by hand of an event a spending limit ended, while it is reached. */
	held_by?: 'daily' | 'monthly';
	/** When that period ends (UTC midnight, or the 1st at UTC midnight), as ISO. */
	held_until?: string;
	/** Where it can come sooner: the owner raises the cap in the settings, writes to support (the plan sets it), or neither. */
	held_way?: 'settings' | 'support' | 'none';
}

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * When a held event can be started by hand again, in the reader's zone: for the day's cap the time,
 * with the date when that moment is not on the reader's today (UTC midnight falls on tomorrow east
 * of UTC); for the month's cap the date, with the time unless it is the reader's midnight.
 */
export function heldUntilText(cap: 'daily' | 'monthly', iso: string, locale: Locale, now: Date = new Date()): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return t('tasks.date_unknown');
	const time = clockTime(`${two(d.getHours())}:${two(d.getMinutes())}`, locale);
	const tag = locale === 'de' ? 'de-CH' : 'en-US';
	if (cap === 'daily') {
		const today = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
		return today ? time : `${d.toLocaleDateString(tag, { day: '2-digit', month: '2-digit' })}, ${time}`;
	}
	const date = d.toLocaleDateString(tag, { day: '2-digit', month: '2-digit', year: 'numeric' });
	return d.getHours() === 0 && d.getMinutes() === 0 ? date : `${date}, ${time}`;
}

/**
 * The line next to an event's button: that lynox does not run it again by itself, and when it can be
 * started by hand: once the workflow is changed, once the limit allows it again, once the limit per
 * run allows it, or now. A run a limit stopped after a named step adds that its finished steps run
 * again too.
 */
export function retryNote(ev: WebhookEvent): string {
	const key = ev.after_change === true ? 'triggers.webhook.events.retry_note_after_change'
		: ev.retry_limit === 'run' ? 'triggers.webhook.events.retry_note_limit_run'
			: ev.retry_limit === 'period' ? 'triggers.webhook.events.retry_note_limit'
				: 'triggers.webhook.events.retry_note';
	return ev.repeats_steps === true ? `${t(key)} ${t('triggers.webhook.events.retry_repeats_steps')}` : t(key);
}

/**
 * What a held event says in place of its button: when it can be started by hand again and why,
 * then the way to sooner: under Settings → Limits where the owner's own cap holds, through support
 * where the plan sets it, none where the owner set it through the environment. Empty for an event
 * that is not held.
 */
export function heldLines(ev: WebhookEvent, now: Date = new Date()): string[] {
	if ((ev.held_by !== 'daily' && ev.held_by !== 'monthly') || typeof ev.held_until !== 'string') return [];
	const when = heldUntilText(ev.held_by, ev.held_until, getLocale(), now);
	const lines = [ev.held_by === 'daily'
		? tf('triggers.webhook.events.retry_blocked_day', { time: when })
		: tf('triggers.webhook.events.retry_blocked_month', { date: when })];
	if (ev.held_way === 'settings') lines.push(t('triggers.webhook.events.retry_blocked_sooner'));
	else if (ev.held_way === 'support') lines.push(t('triggers.webhook.events.retry_blocked_support'));
	return lines;
}

const TOPIC_KEYS: Readonly<Record<string, string>> = {
	'products/create': 'triggers.webhook.topic.products_create',
	'products/update': 'triggers.webhook.topic.products_update',
	'products/delete': 'triggers.webhook.topic.products_delete',
};

/** The topic in plain words; a topic this view does not know stands as the engine sent it. */
export function topicLabel(topic: string): string {
	const key = TOPIC_KEYS[topic];
	return key === undefined ? topic : t(key);
}

/** The type label of a webhook trigger's row: "Webhook · <event>". */
export function webhookTypeLabel(view: WebhookView): string {
	return tf('triggers.webhook.type', { topic: topicLabel(view.topic) });
}

/** The badge of a trigger's state, or null for a state this view does not know. */
export function stateBadgeKey(state: string): string | null {
	if (state === 'active') return 'triggers.webhook.state.active';
	if (state === 'removed_by_provider') return 'triggers.webhook.state.removed_by_provider';
	if (state === 'connection_removed') return 'triggers.webhook.state.connection_removed';
	return null;
}

/**
 * The failure alarm in its bound wording: what failed in the hour, the repeats only when there
 * were any, the way out, and what Shopify may do. Each count in its singular or plural.
 */
export function alarmLines(alarm: WebhookAlarm): string[] {
	const n = alarm.failures;
	const lines = [n === 1 ? t('triggers.webhook.alarm.failed_one') : tf('triggers.webhook.alarm.failed_many', { n: String(n) })];
	const d = alarm.duplicates;
	if (d > 0) lines.push(d === 1 ? t('triggers.webhook.alarm.repeats_one') : tf('triggers.webhook.alarm.repeats_many', { n: String(d) }));
	lines.push(t('triggers.webhook.alarm.way_out'), t('triggers.webhook.alarm.shopify_stops'));
	return lines;
}

/** The refusal codes of the webhook trigger routes that have a sentence of their own. */
const REFUSAL_KEYS: Readonly<Record<string, string>> = {
	webhooks_off: 'triggers.webhook.refusal.webhooks_off',
	session_only: 'triggers.webhook.refusal.session_only',
	// Both are about how this instance is reached from outside: the self-hosting hint.
	http_secret_required: 'triggers.webhook.refusal.self_host',
	origin_not_public: 'triggers.webhook.refusal.self_host',
	invalid: 'triggers.webhook.refusal.invalid',
	workflow_needs_person: 'triggers.webhook.refusal.workflow_needs_person',
	topic: 'triggers.webhook.refusal.topic',
	connection_not_found: 'triggers.webhook.refusal.connection_not_found',
	mandate_connection: 'triggers.webhook.refusal.mandate_connection',
	not_shopify: 'triggers.webhook.refusal.not_shopify',
	topic_taken: 'triggers.webhook.refusal.topic_taken',
	subscription_failed: 'triggers.webhook.refusal.subscription_failed',
	subscription_not_removed: 'triggers.webhook.refusal.subscription_not_removed',
	connection_removed: 'triggers.webhook.refusal.connection_removed',
	not_removed: 'triggers.webhook.refusal.not_removed',
	changed: 'triggers.webhook.refusal.changed',
	not_found: 'triggers.webhook.refusal.not_found',
	event_not_found: 'triggers.webhook.refusal.event_not_found',
	not_failed: 'triggers.webhook.refusal.not_failed',
	values_gone: 'triggers.webhook.refusal.values_gone',
	not_rerunnable: 'triggers.webhook.refusal.not_rerunnable',
	trigger_not_live: 'triggers.webhook.refusal.trigger_not_live',
};

/**
 * The sentence for a refused webhook trigger request, by its code: lynox's own where it has one,
 * the server's text for a code this view does not know, a plain line where there is neither.
 */
export function webhookRefusalText(body: unknown): string {
	const b = body !== null && typeof body === 'object' ? (body as { code?: unknown; error?: unknown }) : {};
	const key = typeof b.code === 'string' ? REFUSAL_KEYS[b.code] : undefined;
	if (key !== undefined) return t(key);
	return typeof b.error === 'string' && b.error.trim() !== '' ? b.error : t('triggers.webhook.refusal.other');
}

/** The counts line of a trigger's events, each count in its singular or plural. */
export function eventCounts(view: WebhookView): string {
	const waiting = view.waiting === 1 ? t('triggers.webhook.events.waiting_one') : tf('triggers.webhook.events.waiting_many', { n: String(view.waiting) });
	const failed = tf('triggers.webhook.events.failed', { n: String(view.failed) });
	return `${waiting} · ${failed}`;
}
