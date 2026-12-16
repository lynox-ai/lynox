/**
 * `keyword_card_propose` on a real store connection fixture: the catalog read goes through the
 * credential funnel (which contains the chat), the card is stored only for a chat contained for
 * exactly this connection, and a second call in the same chat is refused with a text that says
 * what to do.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

import dns from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import Database from 'better-sqlite3';
import { accessTokenKey, ApiStore, type ApiProfile } from '../../core/api-store.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { ExactClearance } from '../../core/exact-clearance.js';
import { EngineDb } from '../../core/engine-db.js';
import { AuditLog } from '../../core/audit-log.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from '../../core/history-markers.js';
import { KeywordCardStore } from '../../core/keyword-cards.js';
import {
  Containment, CONTAINED_STORE_TOOLS, CONTAINED_TOOLS, KEYWORD_LIST_CONTAINED_REFUSAL, containedCallRefusal, threadIsContained,
} from '../../core/containment.js';
import { createToolContext, type ToolContext } from '../../core/tool-context.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { Agent } from '../../core/agent.js';
import { CATALOG_READ_ACTION } from '../../core/shop-catalog-terms.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';
import { KEYWORD_CARD_NO_ISOLATION, keywordCardProposeTool } from './keyword-card-propose.js';

const HOST = 'acme.myshopify.com';
const ORIGIN = `https://${HOST}`;
const TOKEN = 'shpat-store-value';
const KEY = 'vault-key-of-this-instance';
const bind = (id: string, origin: string, value: string): string => createHmac('sha256', KEY).update(`${id}|${origin}|${value}`).digest('hex');
const CONNECTION = { kind: 'api', connectionId: 'shop-acme', host: HOST } as const;
const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'M-1' };

const ENV = {
  LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.example.invalid',
  LYNOX_MANAGED_INSTANCE_ID: 'inst-1',
  LYNOX_HTTP_SECRET: 's',
};

function shopProfile(): ApiProfile {
  return {
    id: 'shop-acme', name: 'Acme', base_url: ORIGIN, description: 'stub',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-10-18T00:00:00.000Z' },
    oauth_grant: { origin: 'callback', state: 'connected', store_binding: bind('shop-acme', ORIGIN, TOKEN) },
  } as ApiProfile;
}

/** A product the catalog keeps: active, not a gift card, shown publicly. */
function product(id: number, title: string, productType: string): Record<string, unknown> {
  return {
    id: `gid://shopify/Product/${id}`, title, productType, vendor: 'Haus', status: 'ACTIVE', isGiftCard: false,
    onlineStoreUrl: `${ORIGIN}/products/${id}`, category: null,
  };
}

const CATALOG = JSON.stringify({ data: { products: { nodes: [product(1, 'Kerze Rot', 'Kerze'), product(2, 'Lampe Blau', 'Lampe')], pageInfo: { hasNextPage: false } } } });

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let containment: Containment;
let cards: KeywordCardStore;
let ctx: ToolContext;
let skipSet: string[];
let received: string[];
let restoreTransport: () => void;

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '1.2.3.4', family: 4 }] as never);
  dir = mkdtempSync(join(tmpdir(), 'lynox-keyword-propose-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  // history.db's copy, as a real engine has it: without it a chat's first attach also records
  // the unknown host beside the checked one.
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  cards = new KeywordCardStore(engineDb.getDb());
  skipSet = [];
  received = [];
  const store = new ApiStore();
  store.register(shopProfile());
  ctx = createToolContext({});
  ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
  ctx.apiStore = store;
  ctx.exactClearance = new ExactClearance(
    { url: 'https://cp.example.invalid', instanceId: 'inst-1', secret: 's' },
    { isSet: () => false, set: () => undefined },
    { fetch: (async () => new Response('{"ok":true}', { status: 200 })) as unknown as typeof fetch },
  );
  ctx.storeBindingDigest = bind;
  ctx.containment = containment;
  ctx.vaultNameBindings = bindingsAsMigrated(store);
  ctx.auditLog = new AuditLog(engineDb.getDb());
  ctx.keywordCards = cards;
  ctx.threadStore = {
    getThread: (id: string) => ({ id, skip_extraction: skipSet.includes(id) ? 1 : 0 }),
    updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (u.skip_extraction === true) skipSet.push(id); },
  } as never;
  restoreTransport = setPinnedTransportForTests(async (input) => {
    received.push(input.url);
    return new Response(CATALOG, { status: 200, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(() => {
  restoreTransport();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function chat(thread: string | undefined, principal: RequestPrincipal = OWNER_PRINCIPAL): never {
  return {
    toolContext: ctx,
    sessionCounters: { httpRequests: 0, writeBytes: 0 },
    principal,
    currentRunId: 'run-chat-1',
    currentThreadId: thread,
    originThreadId: undefined,
    governingContract: () => ({ contract: undefined, withheld: 'none' }),
    secretStore: {
      resolve: (n: string) => (n === accessTokenKey('shop-acme') ? TOKEN : null),
      containsSecret: () => false,
      maskSecrets: (t: string) => t,
      listNames: () => [accessTokenKey('shop-acme')],
    },
  } as never;
}

const propose = (a: never, terms: string[] = ['kerze', 'lampe', 'fenster'], profileId = 'shop-acme'): Promise<string> =>
  keywordCardProposeTool.handler({ profile_id: profileId, terms }, a);

const catalogRows = (): { action: string; actor_kind: string; target: string; run_id: string | null }[] =>
  engineDb.getDb().prepare('SELECT action, actor_kind, target, run_id FROM audit_log WHERE action = ?').all(CATALOG_READ_ACTION) as never;

describe('keyword_card_propose in a chat that has not read the store', () => {
  it('reads the catalog once, which contains the chat for this connection, and stores one card with that stamp', async () => {
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    const out = await propose(chat('chat-1'));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatch(/^https:\/\/acme\.myshopify\.com\/admin\/api\/[^/]+\/graphql\.json$/);
    expect(threadIsContained(containment, 'chat-1')).toBe(true);
    expect(containment.writerStamp('chat-1')).toEqual([CONNECTION]);
    expect(skipSet).toEqual(['chat-1']);
    const stored = cards.listForThread('chat-1');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.stamp).toEqual([CONNECTION]);
    expect(stored[0]!.accepted.map((t) => t.catalogForm)).toEqual(['kerze', 'lampe']);
    expect(stored[0]!.notInCatalog).toEqual(['fenster']);
    expect(out).toContain(`Keyword card ${stored[0]!.id} proposed: 2 of 3 search terms are in the store's catalog, 1 are not.`);
    expect(out).toContain('only what the owner of this instance ticks on it goes to DataForSEO');
    // The owner's reads leave no row.
    expect(catalogRows()).toEqual([]);
  });

  it('records the one catalog page read under catalog:read for a principal that is not the owner', async () => {
    const out = await propose(chat('chat-1', MANDATE));
    expect(out).toMatch(/^Keyword card /);
    expect(received).toHaveLength(1);
    const rows = catalogRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'catalog:read', actor_kind: 'mandate', run_id: 'run-chat-1' });
    expect(rows[0]!.target).toContain(HOST);
  });
});

describe('a second call in the same chat', () => {
  it('is refused at the dispatch gate and in the handler with the text that says to start a new chat, and stores no second card', async () => {
    await propose(chat('chat-1'));
    expect(cards.listForThread('chat-1')).toHaveLength(1);
    // The gate the dispatch asks (`containedCallRefusal`): the same reason as every call off the list.
    const gate = containedCallRefusal('keyword_card_propose', { profile_id: 'shop-acme', terms: ['kerze'] });
    expect(gate).toEqual({ reason: 'contained_call', text: KEYWORD_LIST_CONTAINED_REFUSAL });
    expect(KEYWORD_LIST_CONTAINED_REFUSAL).toContain('for a search term list they start a new chat');
    received.length = 0;
    const again = await propose(chat('chat-1'));
    expect(again).toBe(KEYWORD_LIST_CONTAINED_REFUSAL);
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toHaveLength(1);
  });
});

describe('refusals that read nothing and store nothing', () => {
  it('a shell that does not run apart from lynox is refused first: nothing read, the chat stays clean, no card', async () => {
    ctx.shellIsolation = { kind: 'local' };
    const erasing = vi.spyOn(containment, 'erasing');
    const out = await propose(chat('chat-1'));
    expect(out).toBe(KEYWORD_CARD_NO_ISOLATION);
    expect(out).toContain('its shell does not run apart from lynox');
    // Before the erasure check, and before any read.
    expect(erasing).not.toHaveBeenCalled();
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(skipSet).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a connection being erased is refused before any read, and the chat stays clean', async () => {
    vi.spyOn(containment, 'erasing').mockReturnValue(true);
    const out = await propose(chat('chat-1'));
    expect(out).toContain('being erased');
    expect(out).toContain('No keyword card was made.');
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('more than 200 terms are refused without reading, and the chat stays clean', async () => {
    const out = await propose(chat('chat-1'), Array.from({ length: 201 }, (_, i) => `kerze ${i}`));
    expect(out).toContain('at most 200 search terms');
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a term with a control character, a line separator or over 200 characters is refused without reading', async () => {
    for (const bad of ['ker\u0000ze', 'ker\u0085ze', 'ker\u2028ze', 'k'.repeat(201)]) {
      const out = await propose(chat('chat-1'), ['lampe', bad]);
      expect(out, JSON.stringify(bad)).toMatch(/^Not run: /);
    }
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a profile that is not a store of the built-in provider is refused without reading', async () => {
    const out = await propose(chat('chat-1'), ['kerze'], 'no-such-profile');
    expect(out).toContain('is not a Shopify store connected through the built-in provider');
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a run without a chat is refused without reading', async () => {
    const out = await propose(chat(undefined));
    expect(out).toContain('Make the request from a chat.');
    expect(received).toEqual([]);
  });
});

describe('a read the funnel refuses, or a stamp that is not this connection alone', () => {
  it('a store binding that does not match sends nothing, contains nothing and stores no card', async () => {
    ctx.storeBindingDigest = (id, origin, value) => createHmac('sha256', 'another-key').update(`${id}|${origin}|${value}`).digest('hex');
    const out = await propose(chat('chat-1'));
    expect(out).toMatch(/^Not run: the store did not let its catalog be read/);
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a stamp that is clean, of two connections, or unreadable after the read stores no card', async () => {
    const stamps: Array<() => ReturnType<Containment['writerStamp']>> = [
      () => 'clean',
      () => [CONNECTION, { kind: 'api', connectionId: 'shop-other', host: 'other.myshopify.com' }],
      () => [{ ...CONNECTION, host: 'other.myshopify.com' }],
      () => { throw new Error('no engine.db'); },
    ];
    for (const [i, stamp] of stamps.entries()) {
      vi.spyOn(containment, 'writerStamp').mockImplementation(stamp);
      const out = await propose(chat(`chat-${i}`));
      // The catalog was read: the refusal is the stamp check's, after the match.
      expect(received, String(i)).toHaveLength(i + 1);
      expect(out, String(i)).toMatch(i === 3 ? /^Not run: this engine could not read which store this chat read\./ : /^Not run: this chat is not recorded as reading this one store connection alone\./);
      expect(out, String(i)).toContain('No keyword card was made.');
      expect(cards.listForThread(`chat-${i}`), String(i)).toEqual([]);
    }
  });
});

describe('where the tool is listed', () => {
  it('is a direct-ingest tool, and on neither list a contained chat may call', () => {
    const lists = Agent as unknown as Record<'DIRECT_INGEST_TOOLS', ReadonlySet<string>>;
    expect(lists.DIRECT_INGEST_TOOLS.has('keyword_card_propose')).toBe(true);
    expect(CONTAINED_TOOLS.has('keyword_card_propose')).toBe(false);
    expect(CONTAINED_STORE_TOOLS.has('keyword_card_propose')).toBe(false);
  });
});
