/**
 * The closed vocabulary of the subscriptions the instance creates for its webhook triggers. A leaf
 * module: the GraphQL documents, the trigger store and the verifiers all read it, and none of them
 * may pull the others in through it.
 */

/**
 * The Shopify topics a trigger may subscribe to. Closed: each needs only `read_products`
 * (measured on a development store, Admin API 2026-10), and an order topic carries protected
 * customer data that this cut does not take.
 */
export const WEBHOOK_TOPICS = ['products/create', 'products/update', 'products/delete'] as const;
export type WebhookTopic = (typeof WEBHOOK_TOPICS)[number];

export function isWebhookTopic(value: unknown): value is WebhookTopic {
  return typeof value === 'string' && (WEBHOOK_TOPICS as readonly string[]).includes(value);
}

/**
 * Why a trigger accepts no delivery although its token is valid: its connection was removed, or
 * the provider removed its subscription. Only re-creating the subscription (a new route token)
 * leaves `removed_by_provider`; `connection_removed` is final.
 */
export const WEBHOOK_TRIGGER_STATES = ['connection_removed', 'removed_by_provider'] as const;
export type WebhookTriggerState = (typeof WEBHOOK_TRIGGER_STATES)[number];

/** A Shopify webhook subscription id as the Admin API returns it. */
const SUBSCRIPTION_GID = /^gid:\/\/shopify\/WebhookSubscription\/[1-9][0-9]{0,19}$/;

export function isWebhookSubscriptionId(value: unknown): value is string {
  return typeof value === 'string' && SUBSCRIPTION_GID.test(value);
}

/** 32 random bytes as base64url, no padding: 256 bits in 43 characters. */
export const ROUTE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The path the receiver is mounted at; a route token follows it. */
export const WEBHOOK_ROUTE_PREFIX = '/api/webhooks/';

/**
 * `raw` as an origin a provider can deliver to, or `null`: https, a host name that is neither
 * local nor an address literal, no credentials, no path beyond `/`. A self-hosted instance's
 * default (`http://localhost:<port>`) is refused here, so no subscription points at an address
 * only this machine reaches. An address literal is refused whatever range it is in: a public one
 * would need its own certificate, which is not what an instance serves.
 */
export function publicHttpsOrigin(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === '' || host.startsWith('[') || /^[0-9.]+$/.test(host) || !host.includes('.')) return null;
  if (host === 'localhost' || /\.(?:localhost|local|internal|lan|home|test|invalid|example)$/.test(host)) return null;
  return url.origin;
}

/** The address a subscription delivers to: the public origin and the trigger's own route token. */
export function webhookCallbackUrl(origin: string, routeToken: string): string | null {
  const base = publicHttpsOrigin(origin);
  if (base === null || !ROUTE_TOKEN_PATTERN.test(routeToken)) return null;
  return `${base}${WEBHOOK_ROUTE_PREFIX}${routeToken}`;
}
