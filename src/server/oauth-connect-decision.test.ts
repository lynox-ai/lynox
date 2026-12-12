import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

import type { ApiProfile } from '../core/api-store.js';
import { buildAuthorizeUrl, decideConnect, isRefusal, type ConnectFacts, type ConnectRefusalKind } from './oauth-connect-decision.js';
import { presetRegisterOf, type PresetRegister } from '../core/oauth-presets.js';

// No module mock: the decision takes its register as a parameter, so a test
// hands in its own and production keeps the frozen, empty one. A seam that is a
// parameter needs no interception.
const REGISTER = presetRegisterOf([{
  id: 'example-shop',
  label: 'Example Shop',
  host: { kind: 'template', param: 'shop', template: '{shop}.shops.example.com' },
  apiHosts: [], authorizePath: '/admin/oauth/authorize',
  tokenPath: '/admin/oauth/access_token',
  params: [{ name: 'shop', pattern: /[a-z0-9][a-z0-9-]{0,59}/, describe: 'the shop name' }],
  requiredScopes: ['openid'],
  allowedScopes: ['read_orders'],
}]);

/** Every case here decides against the test register unless it brings its own. */
const decide = (facts: ConnectFacts, register = REGISTER): ReturnType<typeof decideConnect> =>
  decideConnect(facts, register);

// Both acceptances, because they answer two different questions and the
// redirect asks only the second one. A profile carrying the data-egress half
// alone is a real shape — every profile saved before this flow existed is one —
// and it has its own case below.
const ACK = {
  accepted: true as const,
  hosts: ['acme.shops.example.com'],
  redirect_hosts: ['acme.shops.example.com'],
  accepted_at: '2026-09-22T00:00:00.000Z',
};

function profile(over: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id: 'shop-api',
    name: 'Shop',
    base_url: 'https://acme.shops.example.com/admin',
    description: 'Shop API',
    auth: {
      type: 'oauth2',
      vault_keys: ['SHOP_CLIENT_ID'],
      oauth: { preset_id: 'example-shop', preset_params: { shop: 'acme' }, client_id_key: 'SHOP_CLIENT_ID', client_secret_key: 'SHOP_CLIENT_SECRET' },
    },
    custom_endpoint_ack: ACK,
    ...over,
  };
}

const good: ConnectFacts = {
  authenticated: true,
  fetchSite: 'same-origin',
  fetchDest: 'document',
  profile: profile(),
  httpSecretSet: true,
};

/**
 * One fixture per way the route refuses before it mints anything.
 *
 * Typed as a total record, which documents the intent; test files are not
 * type-checked here, so the count assertion below is what actually fails when a
 * new kind has no case. And the table is iterated below rather than merely
 * declared — a complete table nobody runs checks nothing.
 */
const BEFORE_MINT: Record<ConnectRefusalKind, ConnectFacts> = {
  'no-session': { ...good, authenticated: false },
  'inside-network': { ...good, profile: profile({ custom_endpoint_ack: undefined }) },
  'no-fetch-metadata': { ...good, fetchSite: undefined, fetchDest: undefined },
  'cross-site': { ...good, fetchSite: 'cross-site' },
  'not-a-document': { ...good, fetchDest: 'empty' },
  'unknown-profile': { ...good, profile: undefined },
  'not-oauth2': { ...good, profile: profile({ auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'] } }) },
  'no-preset': (() => {
    const p = profile();
    return { ...good, profile: { ...p, auth: { ...p.auth!, oauth: { ...p.auth!.oauth!, preset_id: 'nope' } } } };
  })(),
  'bad-preset-param': (() => {
    const p = profile();
    return { ...good, profile: { ...p, auth: { ...p.auth!, oauth: { ...p.auth!.oauth!, preset_params: {} } } } };
  })(),
  // A defect in the compiled preset rather than in the profile — same fixture,
  // a register whose preset is written wrongly (see REGISTER_FOR below).
  'broken-preset': { ...good },
  'no-egress-ack': { ...good, profile: profile({ custom_endpoint_ack: undefined }) },
  'no-http-secret': { ...good, httpSecretSet: false },
  'scope-not-allowed': (() => {
    const p = profile();
    return { ...good, profile: { ...p, auth: { ...p.auth!, oauth: { ...p.auth!.oauth!, scope: 'read_orders write_orders' } } } };
  })(),
};

describe('the start route decides everything before it mints anything', () => {
  // One row needs a provider the shipped register cannot express; the seam is a
  // parameter, so the table carries the exception rather than a mock.
  const REGISTER_FOR: Partial<Record<ConnectRefusalKind, typeof REGISTER>> = {
    'inside-network': presetRegisterOf([{
      id: 'example-shop', label: 'LAN', host: { kind: 'constant', host: '169.254.169.254' },
      apiHosts: [], authorizePath: '/authorize', tokenPath: '/token', params: [], requiredScopes: [], allowedScopes: [],
    }]),
    'broken-preset': presetRegisterOf([{
      id: 'example-shop', label: 'Broken', host: { kind: 'constant', host: 'shops.example.com' },
      // No leading slash: the path would merge into the authority. Nobody
      // standing in front of the page can fix that, which is the whole reason
      // this is its own refusal.
      apiHosts: [], authorizePath: 'admin/oauth/authorize', tokenPath: '/token', params: [], requiredScopes: [], allowedScopes: [],
    }]),
  };

  it.each(Object.entries(BEFORE_MINT))('refuses %s, and names no authorize URL', (kind, facts) => {
    const decision = decide(facts as ConnectFacts, REGISTER_FOR[kind as ConnectRefusalKind] ?? REGISTER);

    expect(isRefusal(decision)).toBe(true);
    if (!isRefusal(decision)) return;
    expect(decision.kind).toBe(kind);
    expect(decision.status).toBeGreaterThanOrEqual(400);
    // Nothing to mint against: a refusal carries no target, so the route has
    // nothing it could have written a cookie or a nonce for.
    expect(decision).not.toHaveProperty('authorizeUrl');
    expect(decision.message.length).toBeGreaterThan(20);
  });

  it('covers every refusal the type allows, and runs each one', () => {
    // Test files are not type-checked here, so the `Record` type above does not
    // keep the table complete; this count does. Thirteen today
    // (`scope-not-allowed` was the thirteenth) — a new kind fails here until it has a row.
    expect(Object.keys(BEFORE_MINT)).toHaveLength(13);
  });

  it('lets a click from this instance through, with the derived target', () => {
    const decision = decide(good);

    expect(isRefusal(decision)).toBe(false);
    if (isRefusal(decision)) return;
    expect(decision).toEqual({
      host: 'acme.shops.example.com',
      authorizeUrl: 'https://acme.shops.example.com/admin/oauth/authorize',
      tokenUrl: 'https://acme.shops.example.com/admin/oauth/access_token',
      scopes: ['openid'],
      scopeParam: 'openid',
    });
  });

  it('adds the profile\'s allowed scopes to the required ones', () => {
    const p = profile();
    const decision = decide({ ...good, profile: { ...p, auth: { ...p.auth!, oauth: { ...p.auth!.oauth!, scope: 'read_orders' } } } });
    expect(isRefusal(decision)).toBe(false);
    if (isRefusal(decision)) return;
    expect(decision.scopes).toEqual(['openid', 'read_orders']);
  });

  describe('the customer text of a preset that has one', () => {
    const WITH_TEXT = presetRegisterOf([{
      id: 'example-shop', label: 'Example Shop', host: { kind: 'template', param: 'shop', template: '{shop}.shops.example.com' },
      apiHosts: [], authorizePath: '/admin/oauth/authorize', tokenPath: '/admin/oauth/access_token',
      params: [{ name: 'shop', pattern: /[a-z0-9][a-z0-9-]{0,59}/, describe: 'the shop name' }],
      requiredScopes: ['openid'], allowedScopes: ['read_orders', 'write_orders', 'write_notes'],
      consentNotice: { lang: 'de', writeScopes: ['write_orders', 'write_notes'], paragraphs: ['Erster Absatz.', 'Zweiter Absatz.'] },
    }]);
    const asking = (scope: string, register = WITH_TEXT): ReturnType<typeof decideConnect> => {
      const p = profile();
      return decide({ ...good, profile: { ...p, auth: { ...p.auth!, oauth: { ...p.auth!.oauth!, scope } } } }, register);
    };

    it('comes with the decision when the link asks for a write scope, naming only the ones asked for', () => {
      const decision = asking('read_orders write_orders');
      expect(isRefusal(decision)).toBe(false);
      if (isRefusal(decision)) return;
      expect(decision.consent).toEqual({ lang: 'de', paragraphs: ['Erster Absatz.', 'Zweiter Absatz.'], writeScopes: ['write_orders'] });
    });

    it('carries the frame and the scope names along, with only the write scopes asked for', () => {
      const frame = { title: 'T', scopesIntro: 'I', scopesNote: 'N', button: 'B' };
      const scopeNames = { write_orders: 'Bestellungen: Schreibzugriff', write_notes: 'Notizen: Schreibzugriff' };
      const shop = WITH_TEXT.get('example-shop')!;
      const framed = presetRegisterOf([{ ...shop, consentNotice: { ...shop.consentNotice!, frame, scopeNames } }]);
      const decision = asking('read_orders write_notes', framed);
      expect(isRefusal(decision)).toBe(false);
      if (isRefusal(decision)) return;
      expect(decision.consent).toEqual({
        lang: 'de', paragraphs: ['Erster Absatz.', 'Zweiter Absatz.'], writeScopes: ['write_notes'], frame, scopeNames,
      });
    });

    it('control: a read-only link carries none', () => {
      const decision = asking('read_orders');
      expect(isRefusal(decision)).toBe(false);
      if (isRefusal(decision)) return;
      expect(decision).not.toHaveProperty('consent');
    });

    it('control: a preset without a text carries none, whatever the link asks for', () => {
      const { consentNotice: _text, ...withoutText } = WITH_TEXT.get('example-shop')!;
      const decision = asking('read_orders write_orders', presetRegisterOf([withoutText]));
      expect(isRefusal(decision)).toBe(false);
      if (isRefusal(decision)) return;
      expect(decision).not.toHaveProperty('consent');
    });
  });

  it('lets an address-bar open through, which sends site=none', () => {
    expect(isRefusal(decide({ ...good, fetchSite: 'none' }))).toBe(false);
  });

  it('refuses same-site, which is a neighbouring host and not this one', () => {
    // `same-site` means the registrable domain matches — a sibling subdomain
    // counts, and a sibling is not this instance.
    const decision = decide({ ...good, fetchSite: 'same-site' });
    expect(isRefusal(decision) && decision.kind).toBe('cross-site');
  });

  it('asks the ack about the derived host, not the profile base_url', () => {
    // The fixture has to SEPARATE the two, or it cannot tell them apart: a
    // profile that calls one host and authorizes at another, with only the
    // first accepted. Asking about base_url would let this through, and the
    // user would be sent to a provider nobody accepted.
    const p = profile({
      base_url: 'https://api.acme-cdn.example/v1',
      // BOTH lists point at the other host — spreading ACK and overriding only
      // `hosts` would leave the redirect acceptance naming the derived host, and
      // the test would pass the profile through for the wrong reason.
      custom_endpoint_ack: { ...ACK, hosts: ['api.acme-cdn.example'], redirect_hosts: ['api.acme-cdn.example'] },
    });
    const decision = decide({ ...good, profile: p });
    expect(isRefusal(decision) && decision.kind).toBe('no-egress-ack');
  });

  it('answers a cross-site open the same way whether or not the profile exists', () => {
    // The ordering that matters for what a refusal TELLS a caller. Fetch metadata
    // is judged before the store is consulted, so someone who opens the link from
    // another site learns that their open was wrong — not whether this instance
    // carries that profile. Only one of the nine orderings was pinned before; this
    // is the one where getting it backwards leaks something.
    const known = decide({ ...good, fetchSite: 'cross-site' });
    const unknown = decide({ ...good, fetchSite: 'cross-site', profile: undefined });

    expect(isRefusal(known) && known.kind).toBe('cross-site');
    expect(isRefusal(unknown) && unknown.kind).toBe('cross-site');
    expect(isRefusal(known) && isRefusal(unknown) && known.message).toBe(isRefusal(unknown) ? unknown.message : '');
  });

  it('refuses to send a browser to a host inside the operator network', () => {
    // The egress vetting says yes to `localhost` and `.local`, because for
    // OUTBOUND traffic a host in the operator's own network carries no
    // third-party exposure. A CONSENT SCREEN there is a different matter: the
    // user cannot judge it, and it is not the provider they think they are
    // authorizing. Nothing pinned that difference until this.
    const lan = presetRegisterOf([{
      id: 'example-shop', label: 'LAN', host: { kind: 'constant', host: 'localhost' },
      apiHosts: [], authorizePath: '/authorize', tokenPath: '/token', params: [], requiredScopes: [], allowedScopes: [],
    }]);
    const decision = decide({ ...good, profile: profile({ custom_endpoint_ack: undefined }) }, lan);

    expect(isRefusal(decision) && decision.kind).toBe('inside-network');
    // And the advice says what is actually possible — pinned as the SENTENCE,
    // not as a word. The first version of this line forbade the word `accept`
    // and failed against the very wording it was written to require: the
    // message uses it to say that nobody CAN accept this on your behalf. What
    // must be absent is the INSTRUCTION the neighbouring refusal gives, because
    // a private host never reaches the prompt that would stamp an acceptance,
    // so following it changes nothing.
    expect(isRefusal(decision) && decision.message).not.toMatch(/save the profile again/i);
    expect(isRefusal(decision) && decision.message).toContain('name a provider this engine knows');
  });

  it.each([
    ['the rest of 127/8', '127.0.0.2'],
    ['the metadata address', '169.254.169.254'],
    ['carrier-grade NAT', '100.64.0.1'],
    // Not an address at all, and the reason the IP predicate is not the whole
    // rule: an on-premise NAME resolves inside the operator's network and no
    // numeric check will ever see it. Dropping the pattern half left every
    // other case in this file green.
    ['an on-premise name', 'shop.local'],
    // The bracketed, NORMALISED spelling, and it has to be that one: measured
    // here rather than assumed, `new URL('https://::ffff:127.0.0.1/')` throws
    // and `https://[::ffff:127.0.0.1]/` comes back with hostname
    // `[::ffff:7f00:1]`. Both are refused — one commit earlier than this check,
    // by the host-identity rule in `derivePresetEndpoints` — which is why the
    // fixture below carries the only spelling that actually REACHES the
    // inside-network branch. The sibling case pins the other two.
    ['IPv4-mapped loopback', '[::ffff:7f00:1]'],
  ])('refuses a redirect to %s, which a five-string set missed', (_label, host) => {
    // The first version of this rule listed five literal hosts and leaned on the
    // private-LAN patterns for everything else. Those cover RFC1918 in dotted
    // quad and three suffixes — not these four.
    const inside = presetRegisterOf([{
      id: 'example-shop', label: 'inside', host: { kind: 'constant', host },
      apiHosts: [], authorizePath: '/authorize', tokenPath: '/token', params: [], requiredScopes: [], allowedScopes: [],
    }]);
    const decision = decide({ ...good, profile: profile({ custom_endpoint_ack: undefined }) }, inside);

    expect(isRefusal(decision) && decision.kind).toBe('inside-network');
  });

  it.each([
    ['unbracketed, which no URL parser accepts as a host', '::ffff:127.0.0.1'],
    ['bracketed but not normalised, which the parser rewrites', '[::ffff:127.0.0.1]'],
  ])('refuses %s before the network question is even asked', (_label, host) => {
    // The same address in two spellings that never reach `isPrivateIP`, and the
    // refusal they DO get is the honest one to assert. `derivePresetEndpoints`
    // requires the derived host to survive a round trip through the URL parser
    // unchanged, and neither spelling does: the first throws, the second comes
    // back as `[::ffff:7f00:1]`. Writing `inside-network` here would have been a
    // test that passes for a reason it does not state — the defence is the host
    // identity rule, one layer earlier, and if that rule is ever relaxed this
    // case goes red instead of quietly moving to another branch.
    const inside = presetRegisterOf([{
      id: 'example-shop', label: 'inside', host: { kind: 'constant', host },
      apiHosts: [], authorizePath: '/authorize', tokenPath: '/token', params: [], requiredScopes: [], allowedScopes: [],
    }]);
    const decision = decide({ ...good, profile: profile({ custom_endpoint_ack: undefined }) }, inside);

    // `broken-preset`, not `bad-preset-param`: the refusal is about how the
    // preset is written, and the host identity rule that catches these spellings
    // is a statement about the compiled preset rather than about a value the
    // profile supplied.
    expect(isRefusal(decision) && decision.kind).toBe('broken-preset');
  });

  it('refuses a VETTED host that nobody agreed to be sent to', () => {
    // The rule this pins used to run the other way, and the change is the point.
    // Being on the vetted list is lynox vouching for a host as a sub-processor —
    // a statement about where DATA may go. It says nothing about whether the
    // person in front of the browser agreed to be handed to that site and asked
    // for a password. So vetting no longer buys a redirect; only the acceptance
    // that names the act does.
    const vetted = presetRegisterOf([{
      id: 'example-shop', label: 'vetted', host: { kind: 'constant', host: 'api.openai.com' },
      apiHosts: [], authorizePath: '/authorize', tokenPath: '/token', params: [], requiredScopes: [], allowedScopes: [],
    }]);
    const decision = decide({ ...good, profile: profile({ custom_endpoint_ack: undefined }) }, vetted);

    expect(isRefusal(decision) && decision.kind).toBe('no-egress-ack');
  });

  it('refuses a data-egress acceptance used as permission to send a browser', () => {
    // The construction the two lists exist for. This profile carries a real,
    // human-given acceptance covering exactly the host it authorizes at — the
    // one that says the engine may send DATA there. Reading that as agreement to
    // be redirected is taking a consent for one act as consent for another, and
    // it is what a single `hosts` list did whenever the two hostnames coincided.
    const dataOnly = profile({
      custom_endpoint_ack: { accepted: true, hosts: ['acme.shops.example.com'], accepted_at: '2026-09-22T00:00:00.000Z' },
    });
    const decision = decide({ ...good, profile: dataOnly });

    expect(isRefusal(decision) && decision.kind).toBe('no-egress-ack');
    // And the advice points at the question that is actually asked at save time.
    expect(isRefusal(decision) && decision.message).toContain('sent to');
  });

  it('refuses an unauthenticated open before it says whether the profile exists', () => {
    // The ordering that decides what an anonymous caller learns. Fetch metadata
    // cannot answer WHO — `none` is an address-bar open — so identity comes
    // first, and a request without a session gets the same answer whether or not
    // the id names anything here.
    const known = decide({ ...good, authenticated: false });
    const unknown = decide({ ...good, authenticated: false, profile: undefined });

    expect(isRefusal(known) && known.kind).toBe('no-session');
    expect(isRefusal(unknown) && unknown.kind).toBe('no-session');
    expect(isRefusal(known) && isRefusal(unknown) && known.message === unknown.message).toBe(true);
  });

  it('checks the secret last, so a wrong link never reports a server fault', () => {
    // Order matters for what the user sees: a cross-site open on an engine
    // without the secret is the user's cross-site open, not a 500.
    const decision = decide({ ...good, fetchSite: 'cross-site', httpSecretSet: false });
    expect(isRefusal(decision) && decision.kind).toBe('cross-site');
  });
});

// The refused scopes are the profile's own words, which a person with access chose; the page shows
// them through the same filter as a profile's name.
describe('the page for a scope the provider preset does not allow', () => {
  const cp = (...points: number[]): string => String.fromCodePoint(...points);
  const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;
  const refusing = (scope: string): { message: string; de: string } => {
    const p = profile();
    const decision = decide({ ...good, profile: { ...p, auth: { ...p.auth!, oauth: { ...p.auth!.oauth!, scope } } } });
    if (!isRefusal(decision) || decision.kind !== 'scope-not-allowed') throw new Error(`not refused: ${JSON.stringify(decision)}`);
    return { message: decision.message, de: decision.de ?? '' };
  };

  it('leaves no bidi control or hidden character of a refused scope in its text', () => {
    const page = refusing(`write_${cp(0x202e)}sredro${cp(0x2067)}x${cp(0x200b)}y`);
    for (const t of [page.message, page.de]) expect(HIDDEN.test(t), t).toBe(false);
    expect(page.message).toContain('does not allow: write_sredroxy. Remove it');
  });

  it('cuts a long refused scope, and lists at most ten with how many more', () => {
    const long = refusing(`write_${'a'.repeat(300)}`);
    expect(long.message).toContain(`does not allow: write_${'a'.repeat(53)}…. Remove it`);
    const many = refusing(Array.from({ length: 12 }, (_, i) => `write_x${String(i)}`).join(' '));
    expect(many.message).toContain('write_x9, and 2 more. Remove it');
    expect(many.de).toContain('write_x9 und 2 weitere. Entferne');
  });

  // Every `${…}` interpolation of this module, sorted by where its value comes from. A new one is
  // red here until it is sorted: from the preset or lynox itself, or through the page filter. An
  // interpolation holding a template or a brace is refused outright, so none hides another. A
  // value that reaches a text without an interpolation (a whole field, a `+`) is not seen here.
  it('interpolates only values from the preset or lynox, or ones shown through the page filter', () => {
    const src = readFileSync(new URL('./oauth-connect-decision.ts', import.meta.url), 'utf8');
    const FROM_PRESET_OR_LYNOX = ["known.join(', ')", 'endpoints.param.describe', 'endpoints.host', 'String(rest)'];
    const FILTERED = ['shownList', 'moreEn', 'moreDe', 'refusedEn', 'refusedDe'];
    const flat = Array.from(src.matchAll(/\$\{([^{}`]*)\}/g), (m) => m[1]);
    expect(flat).toHaveLength(src.split('${').length - 1);
    expect([...new Set(flat)].sort()).toEqual([...FROM_PRESET_OR_LYNOX, ...FILTERED].sort());
    expect(src).toContain('scope.refused.map(shownProfileName)');
    expect(src).toContain("const shownList = listed.join(', ');");
  });

  it('lists two refused scopes that read the same once filtered only once', () => {
    const page = refusing(`write_a write_a${cp(0x200b)}`);
    expect(page.message).toContain('does not allow: write_a, and 1 more. Remove it');
  });

  it('names no scope when none of the refused ones has anything visible left', () => {
    const page = refusing(`${cp(0x202e)}${cp(0x200b)}`);
    expect(page.message).toBe('This profile asks for access the provider preset does not allow. Remove it from the profile, then ask for a new link.');
    expect(page.de).toBe('Dieses Profil verlangt Rechte, die sein Anbieter hier nicht erlaubt. Entferne sie aus dem Profil und fordere dann einen neuen Link an.');
  });
});

describe('the authorize link', () => {
  const parts = { clientId: 'cid', redirectUri: 'https://tenant.example/api/oauth/callback', state: 'st', challenge: 'ch', method: 'S256' };
  const target = { host: 'auth.example.com', authorizeUrl: 'https://auth.example.com/authorize?prompt=consent', tokenUrl: 'https://auth.example.com/token' };

  it('carries the scopes the decision named, space-separated, next to the PKCE and state values', () => {
    const url = new URL(buildAuthorizeUrl({ ...target, scopes: ['openid', 'offline_access', 'contact_show'], scopeParam: 'openid offline_access contact_show' }, parts));
    expect(url.searchParams.get('scope')).toBe('openid offline_access contact_show');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('st');
    // The preset's own query survives, and `state` is not duplicated.
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.getAll('state')).toHaveLength(1);
  });

  it('sends no scope parameter when there is nothing to ask for', () => {
    const url = new URL(buildAuthorizeUrl({ ...target, scopes: [], scopeParam: '' }, parts));
    expect(url.searchParams.has('scope')).toBe(false);
  });
});

describe('the authorize link of a shipped preset', () => {
  const parts = { clientId: 'cid', redirectUri: 'https://tenant.example/api/oauth/callback', state: 'st', challenge: 'ch', method: 'S256' };
  const shipped = (presetId: string, base: string, params: Record<string, string>, scope: string, authHost: string): ConnectFacts => ({
    ...good,
    profile: profile({
      base_url: base,
      auth: { type: 'oauth2', vault_keys: ['SHOP_CLIENT_ID'], oauth: { preset_id: presetId, preset_params: params, scope, client_id_key: 'SHOP_CLIENT_ID', client_secret_key: 'SHOP_CLIENT_SECRET' } },
      custom_endpoint_ack: { ...ACK, hosts: [authHost], redirect_hosts: [authHost] },
    }),
  });

  it('joins Shopify\'s scopes with commas', () => {
    const decision = decideConnect(shipped('shopify', 'https://acme.myshopify.com', { shop: 'acme' }, 'read_products read_orders', 'acme.myshopify.com'));
    if (isRefusal(decision)) throw new Error(`refused: ${decision.kind} ${decision.message}`);
    const url = new URL(buildAuthorizeUrl(decision, parts));
    expect(url.origin + url.pathname).toBe('https://acme.myshopify.com/admin/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('read_products,read_orders');
  });

  it('keeps bexio\'s scopes space-separated', () => {
    const decision = decideConnect(shipped('bexio', 'https://api.bexio.com', {}, 'contact_show', 'auth.bexio.com'));
    if (isRefusal(decision)) throw new Error(`refused: ${decision.kind} ${decision.message}`);
    expect(new URL(buildAuthorizeUrl(decision, parts)).searchParams.get('scope')).toBe('openid offline_access contact_show');
  });
});
