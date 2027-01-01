/**
 * `keyword_card_propose` on a real store connection fixture: the catalog read goes through the
 * credential funnel (which contains the chat), the card is stored only for a chat contained for
 * exactly this connection, and a second call in the same chat is refused with a text that says
 * what to do.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

/** The credential funnel as it is, unless a test puts another answer in its place. */
const funnel = vi.hoisted(() => ({ instead: null as null | ((...args: Parameters<typeof import('./http.js').attachChatReadCredential>) => Promise<import('../../core/api-store.js').ApiProfile | null>) }));
vi.mock('./http.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./http.js')>();
  return {
    ...real,
    attachChatReadCredential: (...args: Parameters<typeof real.attachChatReadCredential>) =>
      funnel.instead !== null ? funnel.instead(...args) : real.attachChatReadCredential(...args),
  };
});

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
import { KEYWORD_CARDS_PER_CHAT_MAX, KeywordCardStore, keywordCardsSink } from '../../core/keyword-cards.js';
import { RunHistory } from '../../core/run-history.js';
import { ThreadStore } from '../../core/thread-store.js';
import { PromptStore } from '../../core/prompt-store.js';
import { ContainedSinkRegistry, NO_CONTAINED_IDS, type ContainedTxSink } from '../../core/contained-sinks.js';
import { eraseThreads, registerThreadContentSinks, threadErasureIds, type SinkCoverage, type ThreadErasureResult } from '../../core/thread-erasure.js';
import {
  Containment, CONTAINED_STORE_TOOLS, CONTAINED_TOOLS, KEYWORD_LIST_SWITCH_OFF_REFUSAL, KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED, containedCallRefusal, threadIsContained,
} from '../../core/containment.js';
import { createToolContext, type ToolContext } from '../../core/tool-context.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { Agent } from '../../core/agent.js';
import { CATALOG_READ_ACTION } from '../../core/shop-catalog-terms.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';
import { KEYWORD_CARD_CHAT_DELETED, KEYWORD_CARD_NO_ISOLATION, KEYWORD_LIST_FULL_REFUSAL, KEYWORD_LIST_OPEN_CARD_REFUSAL, KEYWORD_LIST_OTHER_STORE_REFUSAL, keywordCardProposeTool } from './keyword-card-propose.js';
import { attachChatReadCredential } from './http.js';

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
  // A list is proposed only with the contained-tools switch on; the off case has its own block.
  LYNOX_FEATURE_CONTAINED_TOOLS: '1',
};

function shopProfile(): ApiProfile {
  return {
    id: 'shop-acme', name: 'Acme', base_url: ORIGIN, description: 'stub',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-10-18T00:00:00.000Z' },
    oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind('shop-acme', ORIGIN, TOKEN) },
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
/** What the store answers to a catalog page; the catalog by default. */
let respond: () => Promise<Response>;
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
  respond = async () => new Response(CATALOG, { status: 200, headers: { 'content-type': 'application/json' } });
  funnel.instead = null;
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
    isDeleted: () => false,
  } as never;
  restoreTransport = setPinnedTransportForTests(async (input) => {
    received.push(input.url);
    return respond();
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
    expect(out).toContain(`Keyword card ${stored[0]!.id} proposed. On the card: 2 search terms from the store's catalog. Not in the catalog: 1 of the 3 terms asked for. The same term in another spelling counts once.`);
    expect(out).toContain('Tell the user the card is ready, that the owner of this instance ticks the search terms on it, and that nothing goes to DataForSEO before the owner approves the list there.');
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
  it('while the first card is open, is refused in the handler without a read, and stores no second card', async () => {
    await propose(chat('chat-1'));
    expect(cards.listForThread('chat-1')).toHaveLength(1);
    // The gate the dispatch asks (`containedCallRefusal`) lets it through with the switch on.
    expect(containedCallRefusal('keyword_card_propose', { profile_id: 'shop-acme', terms: ['kerze'] })).toBeNull();
    received.length = 0;
    const again = await propose(chat('chat-1'));
    expect(again).toBe(KEYWORD_LIST_OPEN_CARD_REFUSAL);
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toHaveLength(1);
  });
});

describe('refusals that read nothing and store nothing', () => {
  it('a shell that does not run apart from lynox is refused first: nothing read, the chat stays clean, no card', async () => {
    ctx.shellIsolation = { kind: 'local' };
    const erasing = vi.spyOn(containment, 'erasing');
    // Terms that are refused and no containment: the isolation is asked before either.
    ctx.containment = null;
    const out = await propose(chat('chat-1'), []);
    ctx.containment = containment;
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
    expect(out).toBe('Not run: this store connection is being removed. Nothing was read or sent. No keyword card was made. Tell the user that to keep using the store, they connect it again once the removal is complete (api_setup action "connect").');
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

  it('a term with a control, format, surrogate or invisible character, a line separator, only combining marks or over 200 characters is refused without reading', async () => {
    const invisible = [
      'ker\u0000ze', 'ker\u0085ze', 'ker\u2028ze', 'ker\u00ADze', 'ker\u200Bze', 'ker\u202Eze', 'ker\u2066ze', 'ker\u034Fze',
      'ker\u115Fze', 'ker\u17B4ze', 'ker\u180Bze', 'ker\u3164ze', 'ker\uFE0Fze', 'ker\uFFA0ze', 'ker\u{E0041}ze', 'ker\u{E01EF}ze',
      'ker\u2065ze', 'ker\uFFF0ze', 'ker\uFFF8ze', 'ker\uD800ze', 'ker\u2800ze',
    ];
    for (const bad of invisible) {
      const out = await propose(chat('chat-1'), ['lampe', bad]);
      expect(out, JSON.stringify(bad)).toBe('Not run: a search term holds a control, format or invisible character or a line break. Nothing was read.');
    }
    const marks = await propose(chat('chat-1'), ['lampe', ' \u0301\u0308 ']);
    expect(marks).toBe('Not run: a search term holds only combining marks. Nothing was read.');
    const long = await propose(chat('chat-1'), ['lampe', 'k'.repeat(201)]);
    expect(long).toMatch(/^Not run: a search term is at most 200 characters long\./);
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('terms of which none holds a letter or digit are refused without reading, and the chat stays clean', async () => {
    for (const terms of [['---'], ['!!!', ' / ', '\u00b4']]) {
      const out = await propose(chat('chat-1'), terms);
      expect(out, JSON.stringify(terms)).toBe('Not run: no search term holds a letter or digit. Nothing was read.');
    }
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
    // One term with a letter among them is enough to read.
    expect(await propose(chat('chat-1'), ['---', 'kerze'])).not.toContain('no search term holds');
  });

  it('a profile id with no profile behind it is refused without reading', async () => {
    const out = await propose(chat('chat-1'), ['kerze'], 'no-such-profile');
    expect(out).toContain('is not a Shopify store connected through the built-in provider');
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('an oauth2 profile without a provider and one of another provider are refused without reading', async () => {
    const own = { ...shopProfile(), id: 'shop-own' } as ApiProfile;
    own.auth = { type: 'oauth2', oauth: { preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } } as ApiProfile['auth'];
    const other = { ...shopProfile(), id: 'shop-other-provider' } as ApiProfile;
    other.auth = { type: 'oauth2', oauth: { preset_id: 'google', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } } as ApiProfile['auth'];
    ctx.apiStore!.register(own);
    ctx.apiStore!.register(other);
    for (const id of ['shop-own', 'shop-other-provider']) {
      const out = await propose(chat('chat-1'), ['kerze'], id);
      expect(out, id).toBe(`Not run: "${id}" is not a Shopify store connected through the built-in provider. No keyword card was made.`);
    }
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a run without a chat, or with an empty chat id, is refused without reading', async () => {
    for (const thread of [undefined, '']) {
      const out = await propose(chat(thread));
      expect(out, JSON.stringify(thread)).toContain('Make the request from a chat.');
    }
    expect(received).toEqual([]);
    expect(cards.listForThread('')).toEqual([]);
  });
});

describe('a read the funnel refuses, or a stamp that is not this connection alone', () => {
  it('a store binding that does not match sends nothing, contains nothing and stores no card', async () => {
    ctx.storeBindingDigest = (id, origin, value) => createHmac('sha256', 'another-key').update(`${id}|${origin}|${value}`).digest('hex');
    const out = await propose(chat('chat-1'));
    expect(out).toBe('Not run: the store refused to let its catalog be read with this connection. No keyword card was made. Tell the user that the store has to be connected again (api_setup action "connect"), then they can try again.');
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

describe('a catalog read refused for a cause connecting again does not help with', () => {
  const OWNER_WAY = 'Tell the user to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again with api_setup action "connect".';
  const ACCESS_WAY = 'Tell the user that the owner of this lynox instance has to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again.';
  const ALONE = ' Connecting again alone does not help, because the store then grants the same scopes again.';
  const grant = (granted: unknown): void => {
    const p = shopProfile();
    ctx.apiStore!.register({ ...p, oauth_grant: { ...p.oauth_grant!, granted_scope: granted } } as ApiProfile);
  };

  it('a connection granted read_orders is refused for its scopes, named, with the way out in its order: nothing sent, chat clean, no card', async () => {
    grant(['write_products', 'read_orders', 'read_customers']);
    const out = await propose(chat('chat-1'));
    expect(out).toBe(`Not run: this store connection may read more than a chat may read through it (read_orders, read_customers), so nothing was read or sent. No keyword card was made. ${OWNER_WAY}${ALONE}`);
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a person with access is told the owner has to do it', async () => {
    grant(['write_products', 'read_orders']);
    const out = await propose(chat('chat-1', MANDATE));
    expect(out).toBe(`Not run: this store connection may read more than a chat may read through it (read_orders), so nothing was read or sent. No keyword card was made. ${ACCESS_WAY}`);
    expect(received).toEqual([]);
  });

  it('a connection that records no scopes is refused as from before they were recorded, without saying a connect alone does not help', async () => {
    for (const granted of Array.of<unknown>([], undefined)) {
      grant(granted);
      const out = await propose(chat(`chat-${String(granted)}`));
      expect(out, String(granted)).toBe(`Not run: this store connection dates from before lynox recorded what a connection may read, so nothing was read or sent. No keyword card was made. ${OWNER_WAY}`);
    }
    expect(received).toEqual([]);
  });

  it('a grant widened while the catalog is read is refused on the next page, saying the read stopped', async () => {
    const first = JSON.stringify({ data: { products: { nodes: [product(1, 'Kerze Rot', 'Kerze')], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } });
    respond = async () => {
      // A connect saves a wider grant once the first page went out.
      grant(['write_products', 'read_orders']);
      return new Response(first, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const out = await propose(chat('chat-1'));
    expect(received).toHaveLength(1);
    expect(out).toBe(`Not run: this store connection may read more than a chat may read through it (read_orders), so lynox stopped reading the catalog and sent nothing. No keyword card was made. ${OWNER_WAY}${ALONE}`);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a connection the funnel finds being removed is refused by that cause, for the owner and a person with access', async () => {
    // The handler's own check passes; the funnel's finds the erasure.
    let asks = 0;
    vi.spyOn(containment, 'erasing').mockImplementation(() => ++asks > 1);
    expect(await propose(chat('chat-1'))).toBe('Not run: this store connection is being removed. Nothing was read or sent. No keyword card was made. Tell the user that to keep using the store, they connect it again once the removal is complete (api_setup action "connect").');
    asks = 0;
    expect(await propose(chat('chat-2', MANDATE))).toBe('Not run: this store connection is being removed. Nothing was read or sent. No keyword card was made. Tell the user that for the store to be used further, the owner of this lynox instance has to connect it again once the removal is complete.');
    expect(received).toEqual([]);
  });

  it('a removal found on a later page says the read stopped, and stores no card', async () => {
    const first = JSON.stringify({ data: { products: { nodes: [product(1, 'Kerze Rot', 'Kerze')], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } });
    respond = async () => new Response(first, { status: 200, headers: { 'content-type': 'application/json' } });
    // The handler and the first page's attach see no removal; the second page's attach does.
    vi.spyOn(containment, 'erasing').mockImplementation(() => received.length > 0);
    const out = await propose(chat('chat-1'));
    expect(received).toHaveLength(1);
    expect(out).toBe('Not run: this store connection is being removed. lynox stopped reading the catalog and sent nothing. No keyword card was made. Tell the user that to keep using the store, they connect it again once the removal is complete (api_setup action "connect").');
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a self-hosted instance is refused by that cause: connecting again does not change it', async () => {
    vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', '');
    const out = await propose(chat('chat-1'));
    expect(out).toBe('Not run: lynox reaches Shopify stores only on an instance that lynox runs, so nothing was read or sent. No keyword card was made. Connecting again does not change that. Tell the user that on this instance the terms cannot be checked against the store\'s catalog.');
    expect(received).toEqual([]);
  });
});

describe('after the read', () => {
  it('a connection that starts being erased during the read stores no card', async () => {
    // The funnel asks too: the erasure starts once the page was sent.
    vi.spyOn(containment, 'erasing').mockImplementation(() => received.length > 0);
    const out = await propose(chat('chat-1'));
    expect(received).toHaveLength(1);
    expect(out).toBe('Not run: this store connection is being removed. lynox read the catalog but sent nothing. No keyword card was made. Tell the user that to keep using the store, they connect it again once the removal is complete (api_setup action "connect").');
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a page the store does not answer with its catalog is a failed read, after the attach, and stores no card', async () => {
    respond = async () => new Response('{"errors":"boom"}', { status: 500, headers: { 'content-type': 'application/json' } });
    const out = await propose(chat('chat-1'));
    expect(received).toHaveLength(1);
    expect(out).toBe("Not run: the store's catalog could not be read. No keyword card was made. Tell the user to try again in a new chat.");
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a funnel that attaches the credential of another profile sends nothing and stores no card', async () => {
    funnel.instead = async () => ({ ...shopProfile(), id: 'shop-other' } as ApiProfile);
    const out = await propose(chat('chat-1'));
    expect(out).toMatch(/^Not run: /);
    expect(out).toContain('No keyword card was made.');
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('a store that throws on the proposal is answered with a refusal, and no card is made', async () => {
    ctx.keywordCards = { countForThread: () => 0, propose: () => { throw new Error('a keyword card takes only catalog forms the catalog match built'); } } as never;
    const out = await propose(chat('chat-1'));
    expect(out).toBe('Not run: the catalog gave a form this engine cannot keep. No keyword card was made.');
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('counts the accepted terms of the stored card, one per catalog form', async () => {
    const out = await propose(chat('chat-1'), ['kerze', 'Kerze', 'fenster']);
    const stored = cards.listForThread('chat-1');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.accepted).toHaveLength(1);
    expect(out).toContain(`Keyword card ${stored[0]!.id} proposed. On the card: 1 search terms from the store's catalog. Not in the catalog: 1 of the 3 terms asked for. The same term in another spelling counts once.`);
  });

  it('two calls of one turn store one card, and the other is told to start a new chat', async () => {
    const outs = await Promise.all([propose(chat('chat-1')), propose(chat('chat-1'))]);
    expect(cards.listForThread('chat-1')).toHaveLength(1);
    expect(outs.filter((o) => o.startsWith('Keyword card '))).toHaveLength(1);
    expect(outs.filter((o) => o === KEYWORD_LIST_OPEN_CARD_REFUSAL)).toHaveLength(1);
  });
});

describe('the funnel for a chat\'s catalog read', () => {
  it('attaches nothing for a write method and answers null', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const headers: Record<string, string> = {};
      const got = await attachChatReadCredential(`${ORIGIN}/admin/api/2025-01/graphql.json`, headers, method, ctx, chat('chat-1'));
      expect(got, method).toBeNull();
      expect(headers, method).toEqual({});
    }
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
  });
});

describe('a chat deleted while its catalog is read (real chat erasure, real history.db and engine.db)', () => {
  let history: RunHistory;
  let threads: ThreadStore;
  let prompts: PromptStore;

  beforeEach(() => {
    history = new RunHistory(join(dir, 'history.db'));
    threads = new ThreadStore(history.getDb());
    prompts = new PromptStore(history.getDb());
    ctx.threadStore = threads;
    threads.createThread('chat-1', { title: 'chat' });
  });
  afterEach(() => {
    history.close();
  });

  /** The user's delete of a chat as the route runs it: the built-in sinks plus the keyword cards' sink. */
  const deleteChat = (t: string): Promise<ThreadErasureResult> => {
    const registry = new ContainedSinkRegistry();
    registerThreadContentSinks(registry, {
      knowledgeLayer: () => null,
      durableStore: async () => null,
      threadStore: () => threads,
      promptStore: () => prompts,
      env: { LYNOX_DEBUG_WIRE_SINK: join(dir, 'wire'), LYNOX_DEBUG_WIRE_RAW_SINK: join(dir, 'wire-raw') },
    });
    registry.register(keywordCardsSink);
    return eraseThreads(registry, { history: history.getDb(), engine: engineDb.getDb() }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), [t]),
    });
  };
  const cardRows = (t: string): number =>
    (engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM keyword_cards WHERE thread_id = ?').get(t) as { n: number }).n;

  it('an erasure that completes while the page is pending leaves the chat deleted, and the call refuses and stores no card', async () => {
    let erased: ThreadErasureResult | undefined;
    respond = async () => {
      // The page was asked for (the chat is contained); the store has not answered yet.
      expect(threadIsContained(containment, 'chat-1')).toBe(true);
      erased = await deleteChat('chat-1');
      return new Response(CATALOG, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const out = await propose(chat('chat-1'));
    expect(erased?.ok).toBe(true);
    expect(threads.isDeleted('chat-1')).toBe(true);
    expect(out).toBe(KEYWORD_CARD_CHAT_DELETED);
    expect(out).toBe('Not run: this chat was deleted. No keyword card was made.');
    expect(cardRows('chat-1')).toBe(0);
  });

  it('a card stored before the erasure is taken by it', async () => {
    const out = await propose(chat('chat-1'));
    expect(out).toMatch(/^Keyword card /);
    expect(cardRows('chat-1')).toBe(1);
    const erased = await deleteChat('chat-1');
    expect(erased.ok).toBe(true);
    expect(erased.ok && erased.sinks.find((s) => s.name === 'keyword-cards')).toMatchObject({ state: 'done', count: 1 });
    expect(cardRows('chat-1')).toBe(0);
  });

  it('a card asked for after the cards went in a first attempt of the connection\'s erasure is refused, and the retry leaves no card', async () => {
    // The retry skips the cards' sink once it ran over the same chats (`covered`), so it would
    // not take a card made in between: the open mark of the erasure is what keeps one from being made.
    // The two attempts below follow that skip rule of the real retry (`ContainmentErasure.erase`),
    // with the chats and the coverage given directly instead of read back from the record.
    threads.createThread('chat-2', { title: 'other chat' });
    expect(await propose(chat('chat-1'))).toMatch(/^Keyword card /);
    expect(cardRows('chat-1')).toBe(1);
    engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('erasure-1', 'api', 'shop-acme', 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run();
    let historyFails = true;
    const registry = new ContainedSinkRegistry();
    registry.register(keywordCardsSink);
    registry.register({
      name: 'history-step', reads: ['threads'], target: { kind: 'tx', db: 'history' },
      erase: () => { if (historyFails) throw new Error('history.db is busy'); return 0; },
    } satisfies ContainedTxSink);
    const attempt = (covered: Readonly<Record<string, SinkCoverage>>): Promise<ThreadErasureResult> =>
      eraseThreads(registry, { history: history.getDb(), engine: engineDb.getDb() },
        { kind: 'api', connectionId: 'shop-acme', containerIds: { ...NO_CONTAINED_IDS, threads: ['chat-1'] } }, { covered });

    const first = await attempt({});
    expect(first.ok).toBe(false);
    const ran = first.sinks.find((s) => s.name === 'keyword-cards');
    expect(ran).toMatchObject({ state: 'done', count: 1, covered: { threads: ['chat-1'] } });
    expect(cardRows('chat-1')).toBe(0);

    const before = received.length;
    const refused = 'Not run: this store connection is being removed. Nothing was read or sent. No keyword card was made. Tell the user that to keep using the store, they connect it again once the removal is complete (api_setup action "connect").';
    // A new chat, which the retry does not reach, is refused by the open mark before it reads anything.
    expect(await propose(chat('chat-2'))).toBe(refused);
    expect(threadIsContained(containment, 'chat-2')).toBe(false);
    // A chat contained for this connection may propose again, and its new card is one the retry
    // would skip: the open mark refuses it too.
    expect(await propose(chat('chat-1'))).toBe(refused);
    expect(received).toHaveLength(before);
    expect(cardRows('chat-1') + cardRows('chat-2')).toBe(0);

    historyFails = false;
    const retry = await attempt({ 'keyword-cards': ran!.covered! });
    expect(retry.ok).toBe(true);
    expect(retry.sinks.map((s) => s.name)).toEqual(['history-step']);
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM keyword_cards').get()).toEqual({ n: 0 });
  });
});

describe('with the contained-tools switch on', () => {
  const FLAG = 'LYNOX_FEATURE_CONTAINED_TOOLS';
  beforeEach(() => { vi.stubEnv(FLAG, '1'); });
  /** Marks every card of the chat as the owner having decided on it. */
  const decideAll = (t: string): void => { engineDb.getDb().prepare("UPDATE keyword_cards SET state = 'decided' WHERE thread_id = ?").run(t); };
  const OTHER = { kind: 'api', connectionId: 'shop-other', host: 'other.myshopify.com' } as const;

  it('says what the owner does first, or that the chat is full, in its fixed words', () => {
    expect(KEYWORD_CARDS_PER_CHAT_MAX).toBe(20);
    expect(KEYWORD_LIST_OPEN_CARD_REFUSAL).toBe('Not run: this chat has a search term list that the owner of this instance has not approved yet. Tell the user in one sentence that the owner first approves that list on its card in this chat, after which you can propose another one, or that they start a new chat for another search term list, for example with "Plan in a new chat" (you cannot open it for them).');
    expect(KEYWORD_LIST_OTHER_STORE_REFUSAL).toBe('Not run: a search term list is made only for the store a chat has read data from, and this chat has read through another store connection, or lynox cannot tell which one. Tell the user in one sentence that for a search term list of this store they start a new chat and ask for it there, for example with "Plan in a new chat" (you cannot open it for them).');
    expect(keywordCardProposeTool.definition.description).toBe('Propose search terms for a connected Shopify store: they are checked against its product catalog and shown to the owner as a keyword card to decide on. Use it in a chat that has not read a store. Where this instance allows it, you can also use it in a chat that has read only this store, once the owner has decided on any open card in that chat.');
    expect(KEYWORD_LIST_FULL_REFUSAL).toBe('Not run: this chat already holds 20 search term lists, the most one chat holds. Tell the user in one sentence that for another search term list they start a new chat, for example with "Plan in a new chat" (you cannot open it for them).');
  });

  it('lets a chat contained for exactly this connection propose again once its card is decided, through the dispatch and the handler', async () => {
    await propose(chat('chat-1'));
    expect(containedCallRefusal('keyword_card_propose', { profile_id: 'shop-acme', terms: ['kerze'] })).toBeNull();
    decideAll('chat-1');
    received.length = 0;
    const out = await propose(chat('chat-1'), ['lampe']);
    expect(out).toMatch(/^Keyword card /);
    expect(received).toHaveLength(1);
    const stored = cards.listForThread('chat-1');
    expect(stored).toHaveLength(2);
    expect(stored[1]!.stamp).toEqual([CONNECTION]);
    expect(stored[1]!.state).toBe('proposed');
    expect(containment.writerStamp('chat-1')).toEqual([CONNECTION]);
  });

  it('refuses while the chat holds a card the owner has not decided on, before reading anything', async () => {
    await propose(chat('chat-1'));
    received.length = 0;
    expect(await propose(chat('chat-1'), ['lampe'])).toBe(KEYWORD_LIST_OPEN_CARD_REFUSAL);
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toHaveLength(1);
  });

  it('counts only a proposed card as open: a decided one and a removed one free the chat for another', async () => {
    await propose(chat('chat-1'));
    decideAll('chat-1');
    expect(await propose(chat('chat-1'), ['lampe'])).toMatch(/^Keyword card /);
    // The second card is open now; removing it, as the erasure of a card does, frees the chat again.
    const open = cards.listForThread('chat-1').find((c) => c.state === 'proposed')!;
    engineDb.getDb().prepare('DELETE FROM keyword_cards WHERE id = ?').run(open.id);
    expect(await propose(chat('chat-1'), ['kerze'])).toMatch(/^Keyword card /);
    expect(cards.listForThread('chat-1')).toHaveLength(2);
  });

  it('holds at most 20 cards in one chat, in any state, and a removed card frees its place', async () => {
    for (let i = 0; i < KEYWORD_CARDS_PER_CHAT_MAX; i++) {
      expect(await propose(chat('chat-1'), ['kerze']), String(i)).toMatch(/^Keyword card /);
      decideAll('chat-1');
    }
    received.length = 0;
    expect(await propose(chat('chat-1'), ['kerze'])).toBe(KEYWORD_LIST_FULL_REFUSAL);
    expect(received).toEqual([]);
    expect(cards.countForThread('chat-1')).toBe(KEYWORD_CARDS_PER_CHAT_MAX);
    const first = cards.listForThread('chat-1')[0]!;
    engineDb.getDb().prepare('DELETE FROM keyword_cards WHERE id = ?').run(first.id);
    expect(await propose(chat('chat-1'), ['kerze'])).toMatch(/^Keyword card /);
    expect(cards.countForThread('chat-1')).toBe(KEYWORD_CARDS_PER_CHAT_MAX);
  });

  const notThisOne: Array<[string, () => ReturnType<Containment['writerStamp']>]> = [
    ['a chat contained for another store', () => [OTHER]],
    ['a chat contained for this store and another one', () => [CONNECTION, OTHER]],
    ['a chat contained for this connection id at another host', () => [{ ...CONNECTION, host: OTHER.host }]],
    ['a chat contained without a stamp', () => 'clean'],
    ['a chat whose stamp cannot be read', () => { throw new Error('no engine.db'); }],
  ];
  it.each(notThisOne)('refuses %s before reading anything, and stores no card', async (_name, stamp) => {
    await propose(chat('chat-1'));
    decideAll('chat-1');
    vi.spyOn(containment, 'writerStamp').mockImplementation(stamp);
    received.length = 0;
    expect(await propose(chat('chat-1'), ['lampe'])).toBe(KEYWORD_LIST_OTHER_STORE_REFUSAL);
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toHaveLength(1);
  });

  it('two calls of one turn store one card, and the other is told the owner decides first', async () => {
    const fresh = await Promise.all([propose(chat('chat-1')), propose(chat('chat-1'))]);
    expect(fresh.filter((o) => o.startsWith('Keyword card '))).toHaveLength(1);
    expect(fresh.filter((o) => o === KEYWORD_LIST_OPEN_CARD_REFUSAL)).toHaveLength(1);
    decideAll('chat-1');
    const again = await Promise.all([propose(chat('chat-1'), ['lampe']), propose(chat('chat-1'), ['lampe'])]);
    expect(again.filter((o) => o.startsWith('Keyword card '))).toHaveLength(1);
    expect(again.filter((o) => o === KEYWORD_LIST_OPEN_CARD_REFUSAL)).toHaveLength(1);
    expect(cards.countForThread('chat-1', 'proposed')).toBe(1);
    expect(cards.countForThread('chat-1')).toBe(2);
  });
});

describe('with the contained-tools switch off', () => {
  it('says in fixed words that no list can be made here, with support named only on a managed instance', () => {
    expect(KEYWORD_LIST_SWITCH_OFF_REFUSAL).toBe('Not run: search term lists are not available on this instance yet. Nothing was read or stored. Tell the user in one sentence that lynox cannot make a search term list here yet.');
    expect(KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED).toBe('Not run: search term lists are not available on this instance yet. Nothing was read or stored. Tell the user in one sentence that lynox cannot make a search term list here yet. If they need it, they can write to support@lynox.ai.');
  });

  it.each([undefined, '0', 'false'])('proposes no list in a clean chat (%s): no attach, no store request, the chat stays clean, no card', async (value) => {
    if (value === undefined) vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', undefined as never);
    else vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', value);
    let attached = 0;
    funnel.instead = async () => { attached++; return null; };
    const out = await propose(chat('chat-1'));
    expect(out).toBe(KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED);
    expect(attached).toBe(0);
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(skipSet).toEqual([]);
    expect(cards.listForThread('chat-1')).toEqual([]);
    expect(catalogRows()).toEqual([]);
  });

  it.each(['', undefined])('on a self-hosted instance (instance id %j) names no support, and reads nothing', async (id) => {
    vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '0');
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', id as never);
    const out = await propose(chat('chat-1'));
    expect(out).toBe(KEYWORD_LIST_SWITCH_OFF_REFUSAL);
    expect(received).toEqual([]);
    expect(threadIsContained(containment, 'chat-1')).toBe(false);
    expect(cards.listForThread('chat-1')).toEqual([]);
  });

  it('is turned away with the same words at the dispatch gate of a contained chat and in the handler, without a read', async () => {
    await propose(chat('chat-1'));
    expect(cards.listForThread('chat-1')).toHaveLength(1);
    vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '0');
    received.length = 0;
    expect(containedCallRefusal('keyword_card_propose', { profile_id: 'shop-acme', terms: ['lampe'] })).toEqual({ reason: 'contained_call', text: KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED, noWayOut: true });
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', '');
    expect(containedCallRefusal('keyword_card_propose', { profile_id: 'shop-acme', terms: ['lampe'] })).toEqual({ reason: 'contained_call', text: KEYWORD_LIST_SWITCH_OFF_REFUSAL, noWayOut: true });
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-1');
    expect(await propose(chat('chat-1'), ['lampe'])).toBe(KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED);
    expect(received).toEqual([]);
    expect(cards.listForThread('chat-1')).toHaveLength(1);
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
