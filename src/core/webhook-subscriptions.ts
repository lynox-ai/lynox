/**
 * The subscriptions the instance holds at Shopify for its webhook triggers (PRD inbound-webhooks
 * §4.7, S-a): created when the owner creates a trigger, deleted with the trigger and before its
 * connection goes, checked once at every start, and created again under a new route token when
 * the owner enables a trigger whose subscription the provider removed.
 *
 * The order of each step is what keeps a route token from outliving what it opens:
 * - create: the subscription first, then the trigger; a trigger whose insert fails takes its
 *   subscription down again, so no subscription points at a token no trigger holds;
 * - delete: the subscription first, then the trigger, so the store stops sending before the token
 *   stops opening anything; a subscription that cannot be deleted keeps the trigger;
 * - connection removed: the subscriptions while the connection's token is still there; the store
 *   sets the trigger's state in the removal's own transaction (`connection-store.ts`), which the
 *   receiver refuses even if a delete failed;
 * - re-enable: a new token and a new subscription; the hash and the subscription id are replaced
 *   in one statement (`TriggerStore.replaceWebhookRoute`), so the old token opens nothing.
 *
 * The callback address carries the route token, so it never leaves this module except into the
 * subscription itself: no log line, error, answer or trail row here names it. The address is
 * built in the guard (`withShopifyWebhookSubscription`), which grants no other.
 */
import type { CapabilityContract } from '../types/capability-contract.js';
import type { TriggerRecord } from '../types/pipeline.js';
import type { ExternalClient } from './bulk-external.js';
import type { EngineDb } from './engine-db.js';
import { OWNER_PRINCIPAL, principalTag } from './request-principal.js';
import { shopifyGraphqlEndpoint } from './shopify-graphql.js';
import { WebhookPipelineNeedsPersonError, type TaskManager } from './task-manager.js';
import { TriggerStore, WebhookTopicTakenError } from './trigger-store.js';
import { isWebhookSubscriptionId, isWebhookTopic, publicHttpsOrigin, webhookCallbackUrl, WEBHOOK_TOPICS, type WebhookTopic } from './webhook-topics.js';
import { mintRouteToken, parseWebhookSpec } from './webhook-verifiers.js';
import { withShopifyWebhookSubscription } from '../tools/permission-guard.js';

/** What the instance asks a store about its own subscriptions. Every answer is about ids, never an address. */
export interface WebhookSubscriptionApi {
  /** A subscription for `topic` that delivers to this instance under `routeToken`. */
  create(connectionId: string, topic: WebhookTopic, routeToken: string): Promise<{ ok: true; subscriptionId: string } | { ok: false }>;
  /** Delete `subscriptionId`; true once the store said it is deleted. */
  remove(connectionId: string, subscriptionId: string): Promise<boolean>;
  /** The app's subscription ids at the store, in one call; `complete` false when the store holds more than one call reads. */
  list(connectionId: string, signal: AbortSignal): Promise<{ ok: true; ids: ReadonlySet<string>; complete: boolean } | { ok: false }>;
}

/** A subscription {@link WebhookSubscriptions.beforeConnectionRemoved} deleted at the store. */
export interface DeletedSubscription {
  readonly triggerId: string;
  readonly subscriptionId: string;
}

/** A refusal of a webhook trigger route, with its HTTP status and code. Its text names no address. */
export class WebhookTriggerRefused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'WebhookTriggerRefused';
  }
}

/** The one refusal for an `ORIGIN` a provider cannot deliver to, with the way out on a self-hosted instance. */
export const ORIGIN_NOT_PUBLIC_TEXT = 'Webhook triggers need ORIGIN to be the public https address of this instance. On a self-hosted instance, reach it through a tunnel with a public https address and set ORIGIN to that address.';

/** How long the start check waits for one connection's list. */
export const START_CHECK_TIMEOUT_MS = 15_000;

/** What the routes read of a connection: whether it is a Shopify preset connection, and whose it is. */
export interface WebhookConnectionView {
  /** The shop's host, or null when it is no Shopify preset connection. */
  shopHost: string | null;
  /** Whether a mandate wrote the profile or connected it. */
  mandateMade: boolean;
}

export interface WebhookSubscriptionsDeps {
  engineDb: EngineDb;
  taskManager: TaskManager;
  api: WebhookSubscriptionApi;
  /** The connection `id`, or undefined when there is none. */
  connection(id: string): WebhookConnectionView | undefined;
  /** One log line; never handed an address or a token. */
  log(line: string): void;
}

export interface CreateWebhookTriggerInput {
  title: string;
  description?: string | undefined;
  pipelineId: string;
  connectionId: string;
  topic: string;
  mapping?: Readonly<Record<string, string>> | undefined;
}

/** The longest title a webhook trigger takes, in characters. */
const TITLE_MAX = 200;

/**
 * The route's body as {@link CreateWebhookTriggerInput}, or the sentence that refuses it. Only
 * these fields are read; the verifier is always Shopify's, and nothing in the body names a token,
 * an address or a subscription.
 */
export function parseWebhookTriggerInput(body: unknown): CreateWebhookTriggerInput | string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'Send a JSON object.';
  const b = body as Record<string, unknown>;
  const text = (key: string): string | undefined => (typeof b[key] === 'string' && (b[key] as string).trim() !== '' ? (b[key] as string).trim() : undefined);
  const title = text('title');
  if (title === undefined || title.length > TITLE_MAX) return `"title" is required, at most ${String(TITLE_MAX)} characters.`;
  const pipelineId = text('pipelineId');
  if (pipelineId === undefined) return '"pipelineId" is required: the saved workflow the trigger starts.';
  const connectionId = text('connectionId');
  if (connectionId === undefined) return '"connectionId" is required: the Shopify connection.';
  const topic = text('topic');
  if (topic === undefined) return `"topic" is required: one of ${WEBHOOK_TOPICS.join(', ')}.`;
  const description = text('description');
  let mapping: Record<string, string> | undefined;
  if (b['mapping'] !== undefined) {
    const m = b['mapping'];
    if (m === null || typeof m !== 'object' || Array.isArray(m) || Object.values(m).some((v) => typeof v !== 'string')) {
      return '"mapping" must map parameter names to JSON pointers such as "/title".';
    }
    mapping = { ...(m as Record<string, string>) };
  }
  return { title, pipelineId, connectionId, topic, ...(description !== undefined ? { description } : {}), ...(mapping !== undefined ? { mapping } : {}) };
}

export class WebhookSubscriptions {
  private readonly triggers: TriggerStore;

  constructor(private readonly deps: WebhookSubscriptionsDeps) {
    this.triggers = new TriggerStore(deps.engineDb);
  }

  /**
   * The owner's new webhook trigger: every check that can refuse runs before the store is asked,
   * then the subscription, then the insert. The route token is minted here and goes only into the
   * subscription; the caller gets the trigger, never the token.
   */
  async create(input: CreateWebhookTriggerInput): Promise<TriggerRecord> {
    requirePublicOrigin();
    if (!isWebhookTopic(input.topic)) {
      throw new WebhookTriggerRefused(400, 'topic', `Unknown topic. Allowed: ${WEBHOOK_TOPICS.join(', ')}.`);
    }
    const topic = input.topic;
    this.requireOwnersShopifyConnection(input.connectionId);
    const owner = principalTag(OWNER_PRINCIPAL);
    const params = {
      title: input.title, description: input.description, pipelineId: input.pipelineId,
      verifier: 'shopify-hmac' as const, connectionId: input.connectionId, mapping: input.mapping, topic,
      confirmedAt: new Date().toISOString(), confirmedBy: owner, createdBy: owner,
    };
    try {
      this.deps.taskManager.prepareWebhookTrigger(params);
    } catch (err: unknown) {
      throw preparedRefusal(err);
    }
    if (this.triggers.webhookTopicTaken(input.connectionId, topic)) throw topicTaken(topic);

    const route = mintRouteToken();
    const made = await this.deps.api.create(input.connectionId, topic, route.token);
    if (!made.ok) throw subscriptionFailed();
    try {
      return this.deps.taskManager.createWebhookTrigger({ ...params, route, subscriptionId: made.subscriptionId }).trigger;
    } catch (err: unknown) {
      // No trigger holds the token the subscription delivers to: it goes again.
      if (!(await this.deps.api.remove(input.connectionId, made.subscriptionId))) {
        this.deps.log('a webhook subscription whose trigger could not be stored could not be removed either; its deliveries are refused');
      }
      if (err instanceof WebhookTopicTakenError) throw topicTaken(topic);
      throw preparedRefusal(err);
    }
  }

  /**
   * Delete the webhook trigger `id`: its subscription first, then the trigger. A subscription the
   * store still lists after a failed delete keeps the trigger, so the owner can try again; one
   * the store no longer has counts as deleted. A trigger whose connection or subscription is gone
   * already is deleted without asking the store.
   */
  async remove(id: string): Promise<boolean> {
    const row = this.triggers.webhookTrigger(id);
    if (row === undefined) return false;
    const spec = parseWebhookSpec(row.conditionJson);
    const connectionId = row.sourceConnectionId;
    const subscriptionId = spec?.subscriptionId;
    if (spec?.state === undefined && connectionId !== null && subscriptionId !== undefined) {
      if (!(await this.deps.api.remove(connectionId, subscriptionId)) && !(await this.goneAtStore(connectionId, subscriptionId))) {
        throw new WebhookTriggerRefused(502, 'subscription_not_removed', 'The subscription at Shopify could not be removed, so the trigger was kept. Try again later.');
      }
    }
    return this.deps.taskManager.deleteSchedule(id);
  }

  /**
   * Before connection `connectionId` is removed: the subscriptions of its webhook triggers, while
   * its token is still there. A delete that fails is logged and does not hold the removal up: the
   * removal sets the triggers' state, and the receiver refuses them from then on. Called only once
   * every step that can still refuse the removal has passed; the subscriptions it deleted are
   * returned for {@link connectionKept}, should the removal not go through after all.
   */
  async beforeConnectionRemoved(connectionId: string): Promise<DeletedSubscription[]> {
    const deleted: DeletedSubscription[] = [];
    for (const row of this.triggers.webhookTriggersOf(connectionId)) {
      const spec = parseWebhookSpec(row.conditionJson);
      if (spec?.subscriptionId === undefined || spec.state !== undefined) continue;
      let removed = false;
      try { removed = await this.deps.api.remove(connectionId, spec.subscriptionId); } catch { removed = false; }
      if (removed) deleted.push({ triggerId: row.id, subscriptionId: spec.subscriptionId });
      else this.deps.log(`webhook trigger ${row.id}: its subscription could not be removed before its connection; the trigger refuses its deliveries`);
    }
    return deleted;
  }

  /**
   * The connection stayed after {@link beforeConnectionRemoved} deleted `deleted` at the store:
   * the removal threw or found nothing to remove. The store sends those triggers nothing any more,
   * so each is set to `removed_by_provider`, which says so, refuses every delivery and lets the
   * owner enable it again under a new subscription. A trigger whose connection went after all, or
   * that holds a state or another subscription since, is left as it is.
   */
  connectionKept(deleted: readonly DeletedSubscription[]): void {
    for (const d of deleted) {
      const row = this.triggers.webhookTrigger(d.triggerId);
      const spec = row === undefined ? null : parseWebhookSpec(row.conditionJson);
      if (row === undefined || row.sourceConnectionId === null || spec === null || spec.state !== undefined || spec.subscriptionId !== d.subscriptionId) continue;
      if (this.triggers.setWebhookState(d.triggerId, 'removed_by_provider', d.subscriptionId)) {
        this.deps.log(`webhook trigger ${d.triggerId}: its connection was kept after its subscription was removed; deliveries are refused until the owner enables it again`);
      }
    }
  }

  /**
   * The owner enables a trigger whose subscription the provider removed: a new route token and a
   * new subscription for it, both recorded in one statement. The old token opens nothing from then
   * on, whatever still carries it. Refused for any other state: a removed connection is final.
   */
  async reenable(id: string): Promise<void> {
    const row = this.triggers.webhookTrigger(id);
    if (row === undefined) throw new WebhookTriggerRefused(404, 'not_found', 'Trigger not found.');
    const spec = parseWebhookSpec(row.conditionJson);
    if (spec?.state === 'connection_removed' || row.sourceConnectionId === null) {
      throw new WebhookTriggerRefused(409, 'connection_removed', 'The connection of this trigger was removed. Create a new trigger on another connection.');
    }
    if (spec?.state !== 'removed_by_provider' || spec.topic === undefined || spec.subscriptionId === undefined) {
      throw new WebhookTriggerRefused(409, 'not_removed', 'This trigger\'s subscription was not removed by the provider, so there is nothing to enable again.');
    }
    requirePublicOrigin();
    this.requireOwnersShopifyConnection(row.sourceConnectionId);
    const route = mintRouteToken();
    const made = await this.deps.api.create(row.sourceConnectionId, spec.topic, route.token);
    if (!made.ok) throw subscriptionFailed();
    if (!this.triggers.replaceWebhookRoute(id, route.hash, made.subscriptionId, spec.subscriptionId)) {
      // The subscription just made delivers to a token no trigger holds: it goes again.
      let undone = false;
      try { undone = await this.deps.api.remove(row.sourceConnectionId, made.subscriptionId); } catch { undone = false; }
      this.deps.log(undone
        ? `webhook trigger ${id}: it changed while it was being enabled; the new subscription was removed again`
        : `webhook trigger ${id}: it changed while it was being enabled, and the new subscription could not be removed again; its deliveries are refused`);
      throw new WebhookTriggerRefused(409, 'changed', 'This trigger changed while it was being enabled. Look at it again.');
    }
  }

  /**
   * Once per start: one list call per connection, each bounded by a timeout, no retry. A trigger
   * whose subscription id the store no longer lists is set to `removed_by_provider`, which the
   * receiver refuses; nothing is created again by itself. A list that fails or does not reach its
   * end sets nothing. Log lines name trigger ids and counts, never an address or a token.
   */
  async startCheck(timeoutMs: number = START_CHECK_TIMEOUT_MS): Promise<void> {
    const byConnection = new Map<string, Array<{ id: string; subscriptionId: string }>>();
    for (const row of this.triggers.subscribedWebhookTriggers()) {
      const spec = parseWebhookSpec(row.conditionJson);
      if (spec === null || spec.state !== undefined || spec.subscriptionId === undefined || row.sourceConnectionId === null) continue;
      const list = byConnection.get(row.sourceConnectionId) ?? [];
      list.push({ id: row.id, subscriptionId: spec.subscriptionId });
      byConnection.set(row.sourceConnectionId, list);
    }
    for (const [connectionId, held] of byConnection) {
      let listed: Awaited<ReturnType<WebhookSubscriptionApi['list']>>;
      try {
        listed = await this.deps.api.list(connectionId, AbortSignal.timeout(timeoutMs));
      } catch {
        listed = { ok: false };
      }
      if (!listed.ok) {
        this.deps.log(`the webhook subscription check could not read the subscriptions of ${String(held.length)} trigger(s); nothing was changed`);
        continue;
      }
      const missing = held.filter((h) => !listed.ids.has(h.subscriptionId));
      if (missing.length > 0 && !listed.complete) {
        this.deps.log(`the webhook subscription check read only part of a store's subscriptions; ${String(missing.length)} trigger(s) were left as they are`);
        continue;
      }
      for (const m of missing) {
        if (this.triggers.setWebhookState(m.id, 'removed_by_provider', m.subscriptionId)) {
          this.deps.log(`webhook trigger ${m.id}: the provider removed its subscription; deliveries are refused until the owner enables it again`);
        }
      }
    }
  }

  /** Whether the store's list, read to its end, no longer holds `subscriptionId`. */
  private async goneAtStore(connectionId: string, subscriptionId: string): Promise<boolean> {
    try {
      const listed = await this.deps.api.list(connectionId, AbortSignal.timeout(START_CHECK_TIMEOUT_MS));
      return listed.ok && listed.complete && !listed.ids.has(subscriptionId);
    } catch {
      return false;
    }
  }

  /** The connection must be a Shopify preset connection that the owner made, not a mandate. */
  private requireOwnersShopifyConnection(connectionId: string): void {
    const connection = this.deps.connection(connectionId);
    if (connection === undefined) throw new WebhookTriggerRefused(404, 'connection_not_found', 'Connection not found.');
    if (connection.mandateMade) {
      throw new WebhookTriggerRefused(403, 'mandate_connection', 'This connection was set up through someone with access, not by you. A webhook trigger needs a connection of your own.');
    }
    if (connection.shopHost === null) throw new WebhookTriggerRefused(400, 'not_shopify', 'A webhook trigger needs a connected Shopify store.');
  }
}

function requirePublicOrigin(): void {
  if (publicHttpsOrigin(process.env['ORIGIN']) === null) throw new WebhookTriggerRefused(409, 'origin_not_public', ORIGIN_NOT_PUBLIC_TEXT);
}

/** A trigger the task manager refused before the insert: a workflow that needs a person has its own code. */
function preparedRefusal(err: unknown): WebhookTriggerRefused {
  if (err instanceof WebhookPipelineNeedsPersonError) return new WebhookTriggerRefused(400, 'workflow_needs_person', err.message);
  return new WebhookTriggerRefused(400, 'invalid', err instanceof Error ? err.message : 'Invalid webhook trigger.');
}

function topicTaken(topic: WebhookTopic): WebhookTriggerRefused {
  return new WebhookTriggerRefused(409, 'topic_taken', `This connection already has a webhook trigger for ${topic}. If the event should start another workflow, delete the existing trigger first.`);
}

function subscriptionFailed(): WebhookTriggerRefused {
  return new WebhookTriggerRefused(502, 'subscription_failed', 'Shopify did not create the subscription, so no trigger was created. Check that the store is still connected and try again.');
}

/** The value at `path` in a GraphQL answer's `data`, or undefined. */
function dig(value: unknown, path: readonly string[]): unknown {
  let at = value;
  for (const key of path) {
    if (at === null || typeof at !== 'object' || Array.isArray(at)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/**
 * The store side of {@link WebhookSubscriptionApi}: each call minted its own grant in the guard
 * (`withShopifyWebhookSubscription`) and sent through `clientFor`, the client every store request
 * of the engine is sent with (contract, network policy, the connection's stored credential). The
 * create's address is built here the same way the guard builds it; a different one is refused
 * there, before anything is sent.
 */
export function shopifyWebhookSubscriptionApi(deps: {
  /** The shop host of connection `id`, or null. */
  host(connectionId: string): string | null;
  /** A client that sends under `contract` with connection `connectionId`'s credential only. */
  clientFor(contract: CapabilityContract, connectionId: string): Promise<ExternalClient | null>;
}): WebhookSubscriptionApi {
  const prepared = async (connectionId: string, mint: (host: string) => CapabilityContract): Promise<{ client: ExternalClient; endpoint: string } | null> => {
    const host = deps.host(connectionId);
    const endpoint = host === null ? null : shopifyGraphqlEndpoint(host);
    if (host === null || endpoint === null) return null;
    let contract: CapabilityContract;
    try { contract = mint(host); } catch { return null; }
    const client = await deps.clientFor(contract, connectionId);
    return client === null ? null : { client, endpoint };
  };
  return {
    async create(connectionId, topic, routeToken) {
      const callbackUrl = webhookCallbackUrl(process.env['ORIGIN'] ?? '', routeToken);
      const at = await prepared(connectionId, (host) => withShopifyWebhookSubscription(host, { phase: 'create', topic, routeToken }));
      if (at === null || callbackUrl === null) return { ok: false };
      const answer = await at.client.graphqlWrite(at.endpoint, { form: 'shopify_webhook_subscription', op: 'create', topic, callbackUrl });
      if (answer.kind !== 'ok') return { ok: false };
      const id = dig(answer.value, ['webhookSubscriptionCreate', 'webhookSubscription', 'id']);
      return isWebhookSubscriptionId(id) ? { ok: true, subscriptionId: id } : { ok: false };
    },
    async remove(connectionId, subscriptionId) {
      const at = await prepared(connectionId, (host) => withShopifyWebhookSubscription(host, { phase: 'delete', subscriptionId }));
      if (at === null) return false;
      const answer = await at.client.graphqlWrite(at.endpoint, { form: 'shopify_webhook_subscription', op: 'delete', gid: subscriptionId });
      return answer.kind === 'ok' && dig(answer.value, ['webhookSubscriptionDelete', 'deletedWebhookSubscriptionId']) === subscriptionId;
    },
    async list(connectionId, signal) {
      const at = await prepared(connectionId, (host) => withShopifyWebhookSubscription(host, { phase: 'list' }));
      if (at === null) return { ok: false };
      const answer = await at.client.graphqlRead(at.endpoint, { form: 'shopify_webhook_subscriptions' }, signal);
      if (answer.kind !== 'ok') return { ok: false };
      const nodes = dig(answer.value, ['webhookSubscriptions', 'nodes']);
      const next = dig(answer.value, ['webhookSubscriptions', 'pageInfo', 'hasNextPage']);
      if (!Array.isArray(nodes) || typeof next !== 'boolean') return { ok: false };
      const ids = new Set<string>();
      for (const node of nodes) {
        const id = dig(node, ['id']);
        if (isWebhookSubscriptionId(id)) ids.add(id);
      }
      return { ok: true, ids, complete: !next };
    },
  };
}
