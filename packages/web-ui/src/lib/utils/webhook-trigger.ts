import { t, tf } from '../i18n.svelte.js';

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
