/**
 * Web Push notification channel — delivers notifications via Web Push API.
 * Stores push subscriptions in SQLite, sends via `web-push` library.
 * VAPID keys are auto-generated on first use and persisted to disk.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import webPush from 'web-push';
import Database from 'better-sqlite3';
import { scrubFreedPages, zeroDeletedContent } from '../../core/sqlite-constants.js';
import { processErrorText } from '../../core/error-egress.js';
import { registerProcessSecret } from '../../core/secret-store.js';
import type {
  ChannelOutcome,
  NotificationChannel,
  NotificationMessage,
} from '../../core/notification-router.js';
import { isMandateTag, isOwnerPrincipal, principalTag, type RequestPrincipal, grantHasEnded } from '../../core/request-principal.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PushSubscriptionRow {
  endpoint: string;
  keys_p256dh: string;
  keys_auth: string;
  created_at: string;
  /** Who added it, as a principal tag; NULL for the owner (and every row from before tags). */
  created_by: string | null;
  /** The grant a mandate added it under; its end ends the subscription. NULL for the owner. */
  mandate_id: string | null;
}

/** How many subscriptions the whole instance keeps. */
const MAX_SUBSCRIPTIONS = 50;
/** How many of those one mandate may hold (PRD customer-granted-operator-access §3.13 B3). */
export const MAX_MANDATE_SUBSCRIPTIONS = 5;

/** Who a subscription is added for: the owner, or a mandate with the grant whose end ends it. */
type SubscriptionOwner = { readonly createdBy: null; readonly mandateId: null } | { readonly createdBy: string; readonly mandateId: string };

interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  data?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// VAPID key management
// ---------------------------------------------------------------------------

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

function loadOrGenerateVapidKeys(dataDir: string): VapidKeys {
  const keysPath = join(dataDir, 'vapid-keys.json');

  if (existsSync(keysPath)) {
    const raw = readFileSync(keysPath, 'utf-8');
    try {
      return JSON.parse(raw) as VapidKeys;
    } catch {
      // Not the parser's message: it quotes the text around the fault, and this file holds the private key.
      throw new Error(`${keysPath} is not valid JSON`);
    }
  }

  const keys = webPush.generateVAPIDKeys();
  const subject = 'mailto:notifications@lynox.ai';
  const vapidKeys: VapidKeys = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject,
  };

  // Ensure directory exists
  const dir = join(keysPath, '..');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  writeFileSync(keysPath, JSON.stringify(vapidKeys, null, 2), { mode: 0o600 });
  return vapidKeys;
}

// ---------------------------------------------------------------------------
// Subscription store (SQLite)
// ---------------------------------------------------------------------------

class PushSubscriptionStore {
  private readonly db: InstanceType<typeof Database>;

  constructor(dbPath: string) {
    const dir = join(dbPath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    zeroDeletedContent(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint     TEXT PRIMARY KEY,
        keys_p256dh  TEXT NOT NULL,
        keys_auth    TEXT NOT NULL,
        created_at   TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    // Who added a subscription, added to files from before; their rows stay the owner's (NULL).
    const columns = new Set((this.db.prepare('PRAGMA table_info(push_subscriptions)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!columns.has('created_by')) this.db.exec('ALTER TABLE push_subscriptions ADD COLUMN created_by TEXT');
    if (!columns.has('mandate_id')) this.db.exec('ALTER TABLE push_subscriptions ADD COLUMN mandate_id TEXT');
  }

  /**
   * Add or replace a subscription. The instance keeps 50; the owner's add always succeeds and
   * makes room by removing the owner's own oldest, or the oldest a mandate added when the owner
   * holds none. A mandate holds at most `MAX_MANDATE_SUBSCRIPTIONS` and makes
   * room only among its own, so its adds never remove one of the owner's; when the instance is
   * full and it has none of its own to remove, the add is refused (`full`). Re-adding an endpoint
   * that is already stored takes no room.
   */
  add(endpoint: string, p256dh: string, auth: string, owner: SubscriptionOwner): 'ok' | 'full' {
    if (this.get(endpoint) === undefined) {
      if (owner.createdBy === null) {
        // The owner always gets in: room comes from the owner's own oldest, and only when the
        // owner holds none, from the oldest a mandate added.
        if (this.count() >= MAX_SUBSCRIPTIONS) {
          this.db.prepare(`DELETE FROM push_subscriptions WHERE rowid IN (SELECT rowid FROM push_subscriptions ORDER BY COALESCE(created_by LIKE 'mandate:%', 0) ASC, created_at ASC, rowid ASC LIMIT 1)`).run();
        }
      } else {
        const own = (this.db.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE created_by = ?').get(owner.createdBy) as { cnt: number }).cnt;
        if (own >= MAX_MANDATE_SUBSCRIPTIONS) {
          this.db.prepare(`DELETE FROM push_subscriptions WHERE rowid IN (SELECT rowid FROM push_subscriptions WHERE created_by = ? ORDER BY created_at ASC, rowid ASC LIMIT 1)`).run(owner.createdBy);
        } else if (this.count() >= MAX_SUBSCRIPTIONS) {
          return 'full';
        }
      }
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO push_subscriptions (endpoint, keys_p256dh, keys_auth, created_by, mandate_id) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(endpoint, p256dh, auth, owner.createdBy, owner.mandateId);
    return 'ok';
  }

  get(endpoint: string): PushSubscriptionRow | undefined {
    return this.db
      .prepare(`SELECT endpoint, keys_p256dh, keys_auth, created_at, created_by, mandate_id FROM push_subscriptions WHERE endpoint = ?`)
      .get(endpoint) as PushSubscriptionRow | undefined;
  }

  /** Remove subscriptions older than 90 days. */
  prune(): number {
    const result = this.db
      .prepare(`DELETE FROM push_subscriptions WHERE created_at < datetime('now', '-90 days')`)
      .run();
    return result.changes;
  }

  remove(endpoint: string): void {
    this.db
      .prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`)
      .run(endpoint);
  }

  getAll(): PushSubscriptionRow[] {
    return this.db
      .prepare(`SELECT endpoint, keys_p256dh, keys_auth, created_at, created_by, mandate_id FROM push_subscriptions`)
      .all() as PushSubscriptionRow[];
  }

  /** GDPR Art. 17: every subscription (each names a browser endpoint of the user). */
  deleteAll(): void {
    this.db.prepare('DELETE FROM push_subscriptions').run();
  }

  scrubFreedPages(): void {
    scrubFreedPages(this.db);
  }

  count(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM push_subscriptions`)
      .get() as { cnt: number };
    return row.cnt;
  }
}

// ---------------------------------------------------------------------------
// Channel
// ---------------------------------------------------------------------------

/**
 * A message without `taskId` gets a tag of its own. A shown notification is replaced by the next one
 * with its tag (`sw.js`), and messages sent in the same tick share a `Date.now()`, so the count
 * keeps two of them from replacing each other while both are reported delivered.
 */
let untaggedSends = 0;

/**
 * The subscriptions a message for `msg.audience` goes to, out of the live ones (`liveSubscriptions`
 * has already left out every device of an ended grant, and of one whose state cannot be read).
 * Every audience is named here: one this does not know does not compile, and reaches nobody.
 */
function forAudience(msg: NotificationMessage, reachable: PushSubscriptionRow[]): PushSubscriptionRow[] {
  const audience = msg.audience;
  switch (audience) {
    case undefined: return reachable;
    case 'owner': return reachable.filter((row) => !isMandateTag(row.created_by));
    // One grant's devices; without a named grant, none (a live mandate's row always names its grant).
    case 'mandates': return reachable.filter((row) => isMandateTag(row.created_by) && row.mandate_id === msg.mandateId);
    // Every live grant's devices, never the owner's.
    case 'all_mandates': return reachable.filter((row) => isMandateTag(row.created_by));
    default: {
      const unknown: never = audience;
      void unknown;
      return [];
    }
  }
}

export class WebPushNotificationChannel implements NotificationChannel {
  readonly name = 'web-push';
  private readonly store: PushSubscriptionStore;
  private readonly vapidKeys: VapidKeys;

  /** GDPR Art. 17: delete every subscription and scrub the file. */
  eraseSubscriptions(): void {
    this.store.deleteAll();
  }

  scrubFreedPages(): void {
    this.store.scrubFreedPages();
  }

  /** Whether a mandate is still live; a subscription it added ends with it. */
  private readonly isMandateLive: (mandateId: string) => boolean;

  /**
   * `isMandateLive` answers for the grant a mandate's subscription was added under. Without
   * one, every mandate counts as ended, so nothing reaches a device a mandate added.
   */
  constructor(dataDir: string, opts: { isMandateLive?: (mandateId: string) => boolean } = {}) {
    this.isMandateLive = opts.isMandateLive ?? (() => false);
    this.vapidKeys = loadOrGenerateVapidKeys(dataDir);
    // The private key lives in its own file, outside env and vault: masked with the engine's
    // env secrets so a run that prints it does not carry it on.
    if (typeof this.vapidKeys.privateKey === 'string') registerProcessSecret(this.vapidKeys.privateKey);
    this.store = new PushSubscriptionStore(join(dataDir, 'push-subscriptions.db'));
    webPush.setVapidDetails(
      this.vapidKeys.subject,
      this.vapidKeys.publicKey,
      this.vapidKeys.privateKey,
    );
  }

  /** Public VAPID key — safe to expose to browser. */
  getPublicKey(): string {
    return this.vapidKeys.publicKey;
  }

  /**
   * Add a push subscription for whoever asked. A mandate's is tied to the grant it logged in
   * with: `no_grant` when its session names no grant, or one this engine does not hold as live
   * (its end was never recorded, or it has ended); `taken` when the endpoint already belongs to
   * someone else, which happens when a mandate turns notifications on in a browser the owner
   * already uses (taking the row over would end the owner's subscription with the grant);
   * `full` when the instance has no room it may take (see `PushSubscriptionStore.add`);
   * `unavailable` when the grant could not be looked up just now. Rows of ended grants are
   * cleared first, so they take no room. The owner re-adding an endpoint a mandate holds takes
   * it: the owner reaches every subscription anyway, and it is the owner's own browser.
   */
  subscribe(endpoint: string, p256dh: string, auth: string, by: RequestPrincipal): 'ok' | 'full' | 'no_grant' | 'taken' | 'unavailable' {
    this.liveSubscriptions();
    if (isOwnerPrincipal(by)) return this.store.add(endpoint, p256dh, auth, { createdBy: null, mandateId: null });
    if (by.kind !== 'mandate' || by.mandateId === undefined) return 'no_grant';
    const grant = this.grantState(by.mandateId);
    if (grant === 'unknown') return 'unavailable';
    if (grant === 'ended') return 'no_grant';
    const tag = principalTag(by);
    const existing = this.store.get(endpoint);
    if (existing !== undefined && existing.created_by !== tag) return 'taken';
    return this.store.add(endpoint, p256dh, auth, { createdBy: tag, mandateId: by.mandateId });
  }

  /**
   * Whether a grant is live. A lookup that fails is `unknown`: nothing is sent on it, but its
   * subscription is kept, because a busy database says nothing about the grant.
   */
  private grantState(mandateId: string): 'live' | 'ended' | 'unknown' {
    try {
      return grantHasEnded(mandateId, this.isMandateLive) ? 'ended' : 'live';
    } catch (err: unknown) {
      process.stderr.write(`[lynox] push: access grant could not be checked: ${err instanceof Error ? err.message : String(err)}\n`);
      return 'unknown';
    }
  }

  /** Remove a push subscription. */
  unsubscribe(endpoint: string): void {
    this.store.remove(endpoint);
  }

  /** Who added the subscription at `endpoint` (`created_by`, NULL for the owner); undefined when none is stored. */
  addedBy(endpoint: string): { created_by: string | null } | undefined {
    const row = this.store.get(endpoint);
    return row === undefined ? undefined : { created_by: row.created_by };
  }

  /** Number of live subscriptions; for a mandate, of its own. With `msg`, only those its audience reaches. */
  subscriptionCount(of?: RequestPrincipal, msg?: NotificationMessage): number {
    const live = this.liveSubscriptions(of);
    return msg === undefined ? live.length : forAudience(msg, live).length;
  }

  /**
   * The subscriptions a send may reach: the owner's, and those of mandates still live. One a
   * mandate added whose grant has ended (or that names no grant) is removed here, so its
   * device is told nothing after the end (PRD customer-granted-operator-access §3.13 B3). One
   * whose grant cannot be looked up just now is skipped and kept. With `of` a mandate, only
   * that mandate's own.
   */
  private liveSubscriptions(of?: RequestPrincipal): PushSubscriptionRow[] {
    const live: PushSubscriptionRow[] = [];
    for (const row of this.store.getAll()) {
      if (isMandateTag(row.created_by)) {
        const grant = row.mandate_id === null ? 'ended' : this.grantState(row.mandate_id);
        if (grant === 'ended') this.store.remove(row.endpoint);
        if (grant !== 'live') continue;
      }
      live.push(row);
    }
    if (of === undefined || isOwnerPrincipal(of)) return live;
    const tag = principalTag(of);
    return live.filter((row) => row.created_by === tag);
  }

  /**
   * `delivered` only when one of the owner's devices took the message. A send reaches the
   * devices of live mandates too, but a notice the owner did not get was not delivered to the
   * person the router reports for, so a message for every device that reached only a
   * mandate's phone is `reached_others` (an escalation is for the owner's devices alone, so it
   * never is). When nobody was reached: `failed` if a send to a device of the side the
   * message is for was tried and did not get through (the push service refused or could not
   * be reached), `no_recipient` if that side had no live subscription to try, counting one the
   * push service answered as gone (404/410) — then setting up a device would help, after
   * `failed` it would not. A mandate's device that failed does not make an owner's message
   * `failed`. A message for the mandates' side
   * (`audience: 'mandates'`) is meant for them, so reaching one of them is its delivery. A message
   * for every grant (`audience: 'all_mandates'`) is the mandates' sentence of a notice the owner is
   * told apart: with no mandate's device to try it is `skipped`, not `no_recipient`, because setting
   * up a device of the owner's would not help it.
   */
  async send(msg: NotificationMessage): Promise<ChannelOutcome> {
    const result = await this.sendDetailed(msg);
    if (msg.audience === 'mandates') {
      if (result.sent > 0) return 'delivered';
      return result.failed > 0 ? 'failed' : 'no_recipient';
    }
    // Every grant's sentence of a notice the owner is told apart: an instance where no mandate has
    // a device has nobody it is for, which is no failure (`skipped`).
    if (msg.audience === 'all_mandates') return result.sent > 0 ? 'delivered' : result.failed > 0 ? 'failed' : 'skipped';
    if (result.sentToOwner > 0) return 'delivered';
    if (result.sent > 0) return 'reached_others';
    return result.failedOwner > 0 ? 'failed' : 'no_recipient';
  }

  /** With `onlyFor` a mandate, the message goes only to that mandate's own subscriptions. */
  async sendDetailed(msg: NotificationMessage, onlyFor?: RequestPrincipal): Promise<{ sent: number; sentToOwner: number; failed: number; failedOwner: number; cleaned: number }> {
    // Prune expired subscriptions on each send (lightweight — SQLite handles it fast)
    this.store.prune();

    // A message for one side goes to that side's subscriptions only, within what `onlyFor` allows:
    // the owner's sentence never reaches a mandate's device, and a mandate's device cannot make
    // the owner's message count as sent while the owner heard nothing.
    const subscriptions = forAudience(msg, this.liveSubscriptions(onlyFor));
    if (subscriptions.length === 0) return { sent: 0, sentToOwner: 0, failed: 0, failedOwner: 0, cleaned: 0 };

    const tag = msg.taskId ?? `lynox-${Date.now()}-${String(++untaggedSends)}`;
    const payload: PushPayload = {
      title: msg.title.slice(0, 64),
      body: msg.body.slice(0, 240),
      tag,
      data: {
        // Channel passthrough — inbox notifier sets `itemId`; SW reads
        // it for the deep-link. Spread first so the typed `priority`/
        // `taskId` fields below WIN — caller `data` can't silently
        // override them just by reusing the key name.
        ...(msg.data ?? {}),
        priority: msg.priority,
        taskId: msg.taskId,
      },
    };

    const payloadStr = JSON.stringify(payload);
    const staleEndpoints: string[] = [];
    let sent = 0;
    let sentToOwner = 0;
    let failed = 0;
    // Sends to an owner's device that were tried and did not get through; a gone subscription
    // (404/410) is not one of them.
    let failedOwner = 0;

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          await webPush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.keys_p256dh, auth: sub.keys_auth },
            },
            payloadStr,
            { TTL: 86400 }, // 24h
          );
          sent++;
          if (!isMandateTag(sub.created_by)) sentToOwner++;
        } catch (err: unknown) {
          // 404 or 410 = subscription expired, remove it
          const statusCode = (err as { statusCode?: number })?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            staleEndpoints.push(sub.endpoint);
          } else {
            failed++;
            if (!isMandateTag(sub.created_by)) failedOwner++;
            // Reduced on an exact instance, as every channel failure is.
            process.stderr.write(
              `[web-push] failed for ${sub.endpoint.slice(0, 50)}…: ${processErrorText(err)}\n`,
            );
          }
        }
      }),
    );

    // Clean up stale subscriptions
    for (const ep of staleEndpoints) {
      this.store.remove(ep);
    }

    return { sent, sentToOwner, failed, failedOwner, cleaned: staleEndpoints.length };
  }
}
