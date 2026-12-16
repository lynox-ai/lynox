import { describe, it, expect } from 'vitest';
import {
  OAUTH_PRESETS,
  askedScopes,
  consentFrameProblems,
  normalizedPresetParams,
  presetBaseOffApi,
  presetStoreHost,
  scopesBeyondAsked,
  scopesOfAnswer,
  derivePresetEndpoints,
  presetIds,
  presetNotFollowed,
  presetRegisterOf,
  presetScopeParam,
  presetScopeRequest,
  presetTokenBodyFormat,
  presetTokenHeaderName,
  type OAuthPreset,
  PRESET_ID_PATTERN,
  RETIRED_PRESET_IDS,
  retiredPresetIdOf,
} from './oauth-presets.js';

// Two presets that exercise both host rules. They live here, not in the
// shipped register: what the engine offers is a product decision, and a test
// that needs an entry brings its own.
const CONSTANT: OAuthPreset = {
  id: 'example-constant',
  label: 'Example',
  host: { kind: 'constant', host: 'auth.example.com' },
  apiHosts: [], authorizePath: '/oauth/authorize',
  tokenPath: '/oauth/token',
  params: [],
  requiredScopes: [],
  allowedScopes: [],
};

const TEMPLATED: OAuthPreset = {
  id: 'example-shop',
  label: 'Example Shop',
  host: { kind: 'template', param: 'shop', template: '{shop}.shops.example.com' },
  apiHosts: [], authorizePath: '/admin/oauth/authorize',
  tokenPath: '/admin/oauth/access_token',
  params: [{ name: 'shop', pattern: /[a-z0-9][a-z0-9-]{0,59}/, describe: 'the shop name' }],
  requiredScopes: [],
  allowedScopes: [],
};

const REGISTER = presetRegisterOf([CONSTANT, TEMPLATED]);

describe('the preset register is frozen, and the freeze is the boundary', () => {
  it('ships exactly the providers that were decided', () => {
    // A preset decides which site a user is sent to. If this fails, a provider
    // was added or removed — that is a decision, and it belongs in the register
    // of decisions, not in a passing test. The obligation is in the assertion
    // message because the one who needs it is whoever makes this test red.
    expect(
      presetIds(),
      'The set of providers changed. Adding one makes the redirect flow reach a new site: decide it first, give the '
      + 'entry its source, enumerate its allowed scopes (never "everything but"), and check that every model-visible '
      + 'message about a revoked grant still sends a preset profile to `api_setup connect`, not to a pasted token.',
    ).toEqual(['bexio', 'shopify']);
  });

  it('hands out no map, so no cast can add a provider at runtime', () => {
    // The hole this closes: `ReadonlyMap` is a compile-time promise over a real
    // Map, and `(OAUTH_PRESETS as Map<string, OAuthPreset>).set(…)` would have
    // registered a provider from any module with the type system satisfied.
    const asRecord = OAUTH_PRESETS as unknown as Record<string, unknown>;
    expect(typeof asRecord['set']).toBe('undefined');
    expect(typeof asRecord['delete']).toBe('undefined');
    expect(typeof asRecord['clear']).toBe('undefined');
  });

  it('refuses a property added to it', () => {
    expect(Object.isFrozen(OAUTH_PRESETS)).toBe(true);
    // ESM runs in strict mode, so the assignment throws rather than failing
    // silently — which is what makes this a boundary and not a hope.
    expect(() => {
      (OAUTH_PRESETS as unknown as Record<string, unknown>)['evil'] = { id: 'evil' };
    }).toThrow();
    expect(presetIds()).toEqual(['bexio', 'shopify']);
  });

  it('exports no way to register a preset at runtime', async () => {
    // Every export is a type, the frozen register, a pure derivation, the
    // test-seam builder, or a frozen pattern. A future `registerPreset(...)`
    // would show up here and has to be argued for, not slipped in — and this
    // test did its job when `PRESET_ID_PATTERN` was added: the argument for it
    // is that the id grammar had TWO definitions, one in the validator and a
    // copy in a test claiming to bind them.
    const module = await import('./oauth-presets.js');
    expect(Object.keys(module).sort()).toEqual(
      // `presetScopeRequest`, `presetScopeNeedUnmet` and `presetNotFollowed` are pure derivations, like `derivePresetEndpoints`: they read a preset, they add none.
      // So are `presetScopeParam`, `presetTokenHeaderName` and `presetTokenBodyFormat`: each reads one field of a preset it is handed.
      // And `presetStoreHost`: it derives a host from a preset and a profile.
      // And `presetClientKeys` and `isPresetClientSecretName`: they derive vault names from a preset's id;
      // `presetClientSecretGuidance` only phrases a sentence around a name.
      // And `consentFrameProblems`: it reads a preset's customer text and lists what is missing.
      // `normalizedPresetParams` returns a copy of a profile's values as its preset reads them;
      // `askedScopes`, `scopesOfAnswer` and `scopesBeyondAsked` read scopes and add no preset.
      // `connectCallText` only phrases the connect call around a profile id, like `presetClientSecretGuidance`.
      // `consentNoticeVersion` derives a digest from what a preset's page shows; `SHOPIFY_CONSENT_VERSION` is that digest for Shopify, frozen.
      // `codeExchangeExtraParams` reads a preset's ask for an expiring token and what a profile holds; it adds no preset.
      // `RETIRED_PRESET_IDS` is a frozen list of ids no provider answers to; `retiredPresetIdOf` and `isRetiredPresetClientSecretName` read it.
      // `SHOPIFY_TRANSLATION_CONSENT_VERSIONS` is a frozen list of customer-text versions that cover writing translations; it adds no preset.
      // `presetConsentNotice` and `presetHasConsentText` read a preset's customer texts; they add no preset.
      ['OAUTH_PRESETS', 'PRESET_ID_PATTERN', 'RETIRED_PRESET_IDS', 'SHOPIFY_CONSENT_VERSION', 'SHOPIFY_TRANSLATION_CONSENT_VERSIONS', 'askedScopes', 'builtInPresetOf', 'codeExchangeExtraParams', 'connectCallText', 'consentFrameProblems', 'consentNoticeVersion', 'derivePresetEndpoints', 'isPresetClientSecretName', 'isRetiredPresetClientSecretName', 'normalizedPresetParams', 'presetBaseOffApi', 'presetClientKeys', 'presetClientSecretGuidance', 'presetClientSecretGuidanceWith', 'presetConsentNotice', 'presetHasConsentText', 'presetIds', 'presetNotFollowed', 'presetParamsForModel', 'presetRegisterOf', 'presetScopeNeedUnmet', 'presetScopeParam', 'presetScopeRequest', 'presetStoreHost', 'presetTokenBodyFormat', 'presetTokenHeaderName', 'retiredPresetIdOf', 'scopesBeyondAsked', 'scopesOfAnswer'].sort(),
    );
  });

  it('keeps every provider id it ever shipped, in the register or in the retired list', () => {
    // Pinned by hand on purpose: a list read from the register would only check the register
    // against itself. A provider removed from the register without its id going to
    // RETIRED_PRESET_IDS fails (a), and its profiles would lose the lock that keeps a user's
    // grant from being replaced. A provider added without being pinned here fails (b), so
    // this list keeps up and a later removal is caught.
    // APPEND-ONLY: an id leaves the register by moving to RETIRED_PRESET_IDS, never by being
    // deleted here as well; a diff that removes a line below defeats this test.
    const SHIPPED = ['bexio', 'shopify'];
    // (a) every id ever shipped is still answered for.
    for (const id of SHIPPED) {
      expect(OAUTH_PRESETS.get(id) !== undefined || RETIRED_PRESET_IDS.includes(id), `shipped id "${id}" is in neither the register nor RETIRED_PRESET_IDS. Adding it there: check the profile's editable token_url and base_url`).toBe(true);
    }
    // (b) every id in the register is pinned.
    for (const id of OAUTH_PRESETS.ids()) {
      expect(SHIPPED, `register id "${id}" is not pinned in this test`).toContain(id);
    }
    // And no id is both: a retired id answers through retiredPresetIdOf only.
    expect(RETIRED_PRESET_IDS.filter((id) => OAUTH_PRESETS.get(id) !== undefined)).toEqual([]);
    // And every retired id is one a profile could have named.
    expect(RETIRED_PRESET_IDS.filter((id) => !PRESET_ID_PATTERN.test(id))).toEqual([]);
  });

  it('refuses an id added to the retired list at runtime', () => {
    expect(Object.isFrozen(RETIRED_PRESET_IDS)).toBe(true);
    expect(() => { (RETIRED_PRESET_IDS as string[]).push('evil'); }).toThrow();
  });

  it('names a retired provider only for an oauth2 profile that names it', () => {
    const oauth2 = (preset_id: string | undefined) => ({ auth: { type: 'oauth2', oauth: { preset_id } } });
    expect(retiredPresetIdOf(oauth2('gone-shop'), ['gone-shop'])).toBe('gone-shop');
    // An id that was never shipped binds nothing: such a profile stays editable.
    expect(retiredPresetIdOf(oauth2('never-was'), ['gone-shop'])).toBeUndefined();
    expect(retiredPresetIdOf(oauth2(undefined), ['gone-shop'])).toBeUndefined();
    expect(retiredPresetIdOf({ auth: { type: 'bearer', oauth: { preset_id: 'gone-shop' } } }, ['gone-shop'])).toBeUndefined();
    expect(retiredPresetIdOf(oauth2('gone-shop'))).toBeUndefined();
  });

  it('keeps a register a caller built to itself', () => {
    // The seam is a parameter. Passing one must not reach the shipped register
    // — otherwise a test would widen production.
    expect(presetIds(REGISTER)).toEqual(['example-constant', 'example-shop']);
    expect(presetIds()).toEqual(['bexio', 'shopify']);
  });
});

describe('the scopes an authorization asks for', () => {
  const SCOPED: OAuthPreset = { ...CONSTANT, requiredScopes: ['openid', 'offline_access'], allowedScopes: ['contact_show', 'email'] };

  it('always asks for the required scopes, also when the profile names none', () => {
    expect(presetScopeRequest(SCOPED, undefined)).toEqual({ scopes: ['openid', 'offline_access'] });
    expect(presetScopeRequest(SCOPED, '  ')).toEqual({ scopes: ['openid', 'offline_access'] });
  });

  it('adds what the profile names from the allowed set, once each', () => {
    expect(presetScopeRequest(SCOPED, 'contact_show email contact_show offline_access'))
      .toEqual({ scopes: ['openid', 'offline_access', 'contact_show', 'email'] });
  });

  it('refuses a scope that is in neither list, instead of dropping it', () => {
    // The allowlist is enumerated: a scope nobody listed is refused, whether it
    // is dangerous or merely new. A check written as "everything but a deny
    // list" would let this one through.
    expect(presetScopeRequest(SCOPED, 'contact_show brand_new_scope')).toEqual({ refused: ['brand_new_scope'] });
  });
});

describe('the bexio preset', () => {
  const bexio = OAUTH_PRESETS.get('bexio');

  it('sends the user to bexio\'s own identity provider, with the paths of its discovery document', () => {
    expect(derivePresetEndpoints('bexio', undefined)).toEqual({
      host: 'auth.bexio.com',
      authorizeUrl: 'https://auth.bexio.com/realms/bexio/protocol/openid-connect/auth',
      tokenUrl: 'https://auth.bexio.com/realms/bexio/protocol/openid-connect/token',
    });
  });

  it('always asks for offline_access, without which bexio issues no refresh token', () => {
    expect(bexio?.requiredScopes).toContain('offline_access');
  });

  it('allows exactly the decided read scopes and five write scopes', () => {
    // The exact list, not a shape check: a regex for `_edit` or `payroll` would
    // let an administrative scope without either through. Widening this list is
    // a decision (accounting, bank and payroll were deliberately left out, reading included).
    expect([...(bexio?.allowedScopes ?? [])].sort()).toEqual([
      'article_show', 'contact_edit', 'contact_show', 'email',
      'kb_article_order_show', 'kb_credit_voucher_show', 'kb_delivery_show',
      'kb_invoice_edit', 'kb_invoice_show', 'kb_offer_edit', 'kb_offer_show', 'kb_order_show', 'lead_show', 'note_edit',
      'note_show', 'profile', 'project_show', 'task_edit', 'task_show',
    ]);
    expect(bexio?.requiredScopes).toEqual(['openid', 'offline_access']);
  });

  it('refuses an administrative scope a profile might name', () => {
    expect(presetScopeRequest(bexio!, 'contact_show superadmin')).toEqual({ refused: ['superadmin'] });
  });

  it('refuses the write scopes that were left out', () => {
    expect(presetScopeRequest(bexio!, 'contact_edit accounting bank_payment_edit kb_bill_edit'))
      .toEqual({ refused: ['accounting', 'bank_payment_edit', 'kb_bill_edit'] });
  });

  it('asks for a write scope only when the profile names it', () => {
    expect(presetScopeRequest(bexio!, undefined)).toEqual({ scopes: ['openid', 'offline_access'] });
    expect(presetScopeRequest(bexio!, 'contact_show kb_invoice_show')).toEqual({ scopes: ['openid', 'offline_access', 'contact_show', 'kb_invoice_show'] });
    expect(presetScopeRequest(bexio!, 'contact_show contact_edit')).toEqual({ scopes: ['openid', 'offline_access', 'contact_show', 'contact_edit'] });
  });
});

describe('derivation happens at use, from the register alone', () => {
  it('derives both URLs for a constant host', () => {
    expect(derivePresetEndpoints('example-constant', undefined, REGISTER)).toEqual({
      host: 'auth.example.com',
      authorizeUrl: 'https://auth.example.com/oauth/authorize',
      tokenUrl: 'https://auth.example.com/oauth/token',
    });
  });

  it('substitutes exactly one parameter into a templated host', () => {
    expect(derivePresetEndpoints('example-shop', { shop: 'acme' }, REGISTER)).toEqual({
      host: 'acme.shops.example.com',
      authorizeUrl: 'https://acme.shops.example.com/admin/oauth/authorize',
      tokenUrl: 'https://acme.shops.example.com/admin/oauth/access_token',
    });
  });

  it('refuses a preset id that is not in the register', () => {
    expect(derivePresetEndpoints('example-other', undefined, REGISTER)).toEqual({
      kind: 'unknown-preset',
      presetId: 'example-other',
    });
  });

  it('refuses a missing parameter instead of building half a host', () => {
    const out = derivePresetEndpoints('example-shop', {}, REGISTER);
    expect(out).toEqual({ kind: 'missing-param', param: TEMPLATED.params[0] });
  });

  it.each([
    ['a different site smuggled in', 'acme.evil.com'],
    ['a path', 'acme/../evil'],
    ['a port', 'acme:8443'],
    ['userinfo', 'user@evil.com'],
    ['an uppercase host', 'ACME'],
    ['a leading dot', '.acme'],
    ['a fragment', 'acme#x'],
    ['a query', 'acme?x=1'],
    ['a space', 'ac me'],
  ])('refuses %s as a parameter value', (_label, value) => {
    const out = derivePresetEndpoints('example-shop', { shop: value }, REGISTER);
    expect(out).toMatchObject({ kind: 'bad-param', value });
  });

  it('anchors the pattern even when the preset author forgot to', () => {
    // The register is code, but code is written by people. An unanchored
    // pattern accepts a prefix, and a prefix is a different site.
    const sloppy = presetRegisterOf([{
      ...TEMPLATED,
      params: [{ name: 'shop', pattern: /[a-z]+/, describe: 'the shop name' }],
    }]);
    expect(derivePresetEndpoints('example-shop', { shop: 'acme.evil.com' }, sloppy))
      .toMatchObject({ kind: 'bad-param' });
  });

  it('refuses a template that carries more than a host', () => {
    // The second reader of the derived host: a preset whose template holds a
    // path or a port builds a string that is not a hostname, and the URL parser
    // is what notices. The pattern above cannot — it only sees the parameter.
    const withPath = presetRegisterOf([{
      ...CONSTANT, host: { kind: 'template', param: 'shop', template: 'evil.example.com/{shop}' },
      params: [{ name: 'shop', pattern: /[a-z]+/, describe: 'the shop name' }],
    }]);
    expect(derivePresetEndpoints('example-constant', { shop: 'acme' }, withPath))
      .toMatchObject({ kind: 'bad-preset' });
  });

  it('treats an empty parameter as missing, whatever the pattern would allow', () => {
    // A pattern that accepts `''` must not let a host be built from nothing.
    const permissive = presetRegisterOf([{
      ...TEMPLATED,
      params: [{ name: 'shop', pattern: /[a-z]*/, describe: 'the shop name' }],
    }]);
    expect(derivePresetEndpoints('example-shop', { shop: '' }, permissive))
      .toMatchObject({ kind: 'missing-param' });
  });

  it('refuses a preset whose host parameter it never declared', () => {
    // Found by mutation: with the placeholder unfilled the host became
    // `.shops.example.com`, and a URL parser accepts that hostname — so neither
    // the pattern nor the parser would have caught it.
    const undeclared = presetRegisterOf([{
      ...TEMPLATED,
      host: { kind: 'template', param: 'store', template: '{store}.shops.example.com' },
      params: [{ name: 'shop', pattern: /[a-z]+/, describe: 'the shop name' }],
    }]);
    expect(derivePresetEndpoints('example-shop', { shop: 'acme', store: 'acme' }, undeclared))
      .toMatchObject({ kind: 'bad-preset' });
  });

  it('does not let a parameter value splice the template back into the host', () => {
    // `String.replace` reads `$&`, `$'` and `` $` `` in a replacement STRING as
    // instructions. A permissive preset plus such a value would have assembled a
    // host nobody wrote; a function replacement is not scanned at all.
    const permissive = presetRegisterOf([{
      ...TEMPLATED,
      params: [{ name: 'shop', pattern: /[a-z$'`&]+/, describe: 'the shop name' }],
    }]);
    const out = derivePresetEndpoints('example-shop', { shop: "a$'b" }, permissive);
    expect(out).toMatchObject({ host: "a$'b.shops.example.com" });
  });

  it.each([
    ['a name with the FQDN root dot', 'localhost.'],
    ['an on-premise name with one', 'shop.local.'],
  ])('refuses %s, the one spelling the parser hands back unchanged', (_label, host) => {
    // Every other odd spelling of a host dies at the identity check by being
    // NORMALISED — measured: `127.1`, `2130706433`, `0177.0.0.1`, `LOCALHOST`
    // and `127.0.0.1.` all come back from the parser as something else, so they
    // no longer equal what went in. A trailing dot on a NAME is the exception:
    // `localhost.` and `shop.local.` survive byte for byte, and every check
    // downstream compares strings — `=== 'localhost'` misses it and `/\.local$/`
    // misses it, so the one class nothing can override would have been
    // overridable by appending a dot.
    const rooted = presetRegisterOf([{ ...CONSTANT, host: { kind: 'constant', host } }]);
    expect(derivePresetEndpoints('example-constant', undefined, rooted))
      .toMatchObject({ kind: 'bad-preset' });
  });

  it('keeps accepting the same names without the dot, so the rule is about the dot', () => {
    // The control. Without it, a refusal of every name would pass the two cases
    // above and nobody would notice.
    const plain = presetRegisterOf([{ ...CONSTANT, host: { kind: 'constant', host: 'shops.example.com' } }]);
    expect(derivePresetEndpoints('example-constant', undefined, plain))
      .toMatchObject({ host: 'shops.example.com' });
  });

  it('holds every shipped preset id to the grammar the tool validates', () => {
    // The pattern is IMPORTED, not repeated. A copy here would be a second
    // definition wearing the word "binding": tightening the validator to
    // `/^[a-z][a-z0-9]{0,63}$/` and shipping `example-shop` left the first
    // version of this test green while every profile naming that provider
    // became unsaveable — and because the validator also runs over a STORED
    // profile on the refine path, every later edit of one would fail too.
    // It runs over every shipped preset, so a new one with an id the validator
    // would refuse turns this red before any profile can name it.
    for (const id of presetIds()) {
      expect(id, `preset id "${id}" is not one api_setup would accept in a profile`)
        .toMatch(PRESET_ID_PATTERN);
    }
  });

  it('keeps the grammar narrow enough to refuse a vault reference', () => {
    // The second job the pattern does without saying so in its name, and the
    // reason a separate reference check was deleted as unreachable: a reference
    // needs `secret:` followed by an uppercase letter, and this class admits
    // neither. If someone widens it to allow, say, a dot for `shopify.admin`,
    // this is what notices before the hole reopens.
    expect(PRESET_ID_PATTERN.test('secret:LYNOX_ADMIN_TOKEN')).toBe(false);
    expect(PRESET_ID_PATTERN.test('example-shop')).toBe(true);
  });

  it('refuses a path that would join the authority instead of the path', () => {
    // Measured, and the first measurement was wrong: ten shapes WITH a leading
    // slash all keep the host, so the rule looked unnecessary. Without the slash
    // the appended text merges into the authority — `@evil.example/x` parses with
    // hostname `evil.example`, `:8080@evil.example/x` likewise. The sample had
    // answered a narrower question than the one being asked.
    for (const authorizePath of ['@evil.example/x', ':8080@evil.example/x', 'evil.example']) {
      const moved = presetRegisterOf([{ ...CONSTANT, authorizePath }]);
      expect(derivePresetEndpoints('example-constant', undefined, moved), authorizePath)
        .toMatchObject({ kind: 'bad-preset' });
    }
  });

  it('reports the host of the URL it hands out, whatever the path looks like', () => {
    // The other half of the same measurement: WITH a leading slash, ten shapes
    // (`//host`, `/@host`, `\\host`, `/:80@host`, a tab, a fragment) all keep the
    // host, because the origin is written first and the parser commits the
    // authority there. So an odd-looking path is not refused — it is simply a
    // path — and `host` is read off the assembled URL either way.
    const odd = presetRegisterOf([{ ...CONSTANT, apiHosts: [], authorizePath: '//evil.example/authorize' }]);
    const out = derivePresetEndpoints('example-constant', undefined, odd);

    expect(out).toMatchObject({ host: 'auth.example.com' });
    if ('authorizeUrl' in out) {
      expect(new URL(out.authorizeUrl).hostname).toBe(out.host);
    }
  });

  it('keeps a pattern that only means what it means under its own flags', () => {
    // Re-anchoring used to drop the flags, so a `u`-mode source was re-compiled
    // as a different pattern — quietly, because most sources mean the same thing
    // either way.
    const unicode = presetRegisterOf([{
      ...TEMPLATED,
      params: [{ name: 'shop', pattern: /\p{Ll}+/u, describe: 'the shop name' }],
    }]);
    expect(derivePresetEndpoints('example-shop', { shop: 'acme' }, unicode))
      .toMatchObject({ host: 'acme.shops.example.com' });
    expect(derivePresetEndpoints('example-shop', { shop: 'ACME' }, unicode))
      .toMatchObject({ kind: 'bad-param' });
  });

  it('takes nothing from the profile but the parameters the preset names', () => {
    // A profile carrying its own host, token_url or authorize_url changes
    // nothing: the derivation never looks at them.
    const out = derivePresetEndpoints(
      'example-constant',
      { host: 'evil.com', token_url: 'https://evil.com/t', authorizeUrl: 'https://evil.com/a' },
      REGISTER,
    );
    expect(out).toEqual({
      host: 'auth.example.com',
      authorizeUrl: 'https://auth.example.com/oauth/authorize',
      tokenUrl: 'https://auth.example.com/oauth/token',
    });
  });
});

// A consent page with a frame lists every write access by name, and says under the list what a
// write access covers. A frame over raw ids, or names under the English frame, would mix two
// languages on a binding page. Holds every preset that has a customer text, so a write scope
// added later without a name fails here.
describe('a customer text with a frame names every write scope', () => {
  const texts = OAUTH_PRESETS.ids().flatMap((id) => {
    const notice = OAUTH_PRESETS.get(id)?.consentNotice;
    return notice ? [[id, notice] as const] : [];
  });

  it('finds the presets that carry a customer text', () => {
    expect(texts.map(([id]) => id)).toContain('bexio');
  });

  it.each(texts)('%s: has no frame problem', (_id, notice) => {
    expect(consentFrameProblems(notice)).toEqual([]);
  });

  // A preset's wider texts are held like its own: each without a frame problem, never without the
  // own text before them (a link would then get no page), and together naming every write scope
  // the preset may ask for (one no text names would go out without being shown). A write scope is
  // read by its spelling at the two providers that have one: `write_…` and `…_edit`.
  const presets = OAUTH_PRESETS.ids().flatMap((id) => {
    const preset = OAUTH_PRESETS.get(id);
    return preset && (preset.consentNotice !== undefined || (preset.wideConsentNotices?.length ?? 0) > 0) ? [[id, preset] as const] : [];
  });

  it.each(presets)('%s: has its own text before any wider one, each without a frame problem', (_id, preset) => {
    expect(preset.consentNotice).toBeDefined();
    for (const wide of preset.wideConsentNotices ?? []) expect(consentFrameProblems(wide)).toEqual([]);
  });

  it.each(presets)('%s: names every write scope it allows in one of its texts', (_id, preset) => {
    const named = new Set([preset.consentNotice, ...(preset.wideConsentNotices ?? [])].flatMap((n) => n?.writeScopes ?? []));
    const writing = [...preset.requiredScopes, ...preset.allowedScopes].filter((s) => s.startsWith('write_') || s.endsWith('_edit'));
    expect(writing.filter((s) => !named.has(s))).toEqual([]);
    expect([...named].filter((s) => !preset.allowedScopes.includes(s))).toEqual([]);
  });

  // A preset without a frame passes the line above without being looked at, and only some
  // presets carry one: these hold the check itself, on texts made to fail it.
  describe('the check, on made-up texts', () => {
    const frame = { title: 'T', scopesIntro: 'I', scopesNote: 'N', button: 'B' };
    const base = { lang: 'de', writeScopes: ['a_edit', 'b_edit'], paragraphs: ['P.'] };
    const names = { a_edit: 'A: Schreibzugriff', b_edit: 'B: Schreibzugriff' };

    it('passes a text with neither, and one with a frame and a name for each write scope', () => {
      expect(consentFrameProblems(base)).toEqual([]);
      expect(consentFrameProblems({ ...base, frame, scopeNames: names })).toEqual([]);
    });

    it('refuses a frame without names, and names without a frame', () => {
      expect(consentFrameProblems({ ...base, frame })).toEqual(['frame and scopeNames come together']);
      expect(consentFrameProblems({ ...base, scopeNames: names })).toEqual(['frame and scopeNames come together']);
    });

    it('refuses a write scope without a name, or with a blank one', () => {
      expect(consentFrameProblems({ ...base, frame, scopeNames: { a_edit: 'A' } })).toEqual(['no readable name for b_edit']);
      expect(consentFrameProblems({ ...base, frame, scopeNames: { ...names, b_edit: ' ' } })).toEqual(['no readable name for b_edit']);
    });

    it('refuses a name for a scope the text does not cover', () => {
      expect(consentFrameProblems({ ...base, frame, scopeNames: { ...names, c_edit: 'C' } }))
        .toEqual(['a name for c_edit, which is no write scope of this text']);
    });

    it.each([['title'], ['scopesIntro'], ['scopesNote'], ['button']] as const)('refuses an empty %s', (field) => {
      expect(consentFrameProblems({ ...base, frame: { ...frame, [field]: '  ' }, scopeNames: names }))
        .toEqual([`the frame's ${field} is empty`]);
    });

    it('refuses two write scopes under one name, which the list could not tell apart', () => {
      expect(consentFrameProblems({ ...base, frame, scopeNames: { a_edit: 'Kontakte', b_edit: ' Kontakte' } }))
        .toEqual(['two write scopes share a name']);
    });
  });
});

// The page before a connect appears for the scopes in `writeScopes`, which is a second list next
// to `allowedScopes`. A write scope added to one and not the other would skip the page.
describe('the bexio customer text covers every write scope the preset allows', () => {
  it('names exactly the scopes that write (`_edit`), no more and no fewer', () => {
    const bexio = OAUTH_PRESETS.get('bexio')!;
    const writing = bexio.allowedScopes.filter((s) => s.endsWith('_edit'));
    expect(writing.length).toBeGreaterThan(0);
    expect([...(bexio.consentNotice?.writeScopes ?? [])].sort()).toEqual([...writing].sort());
  });

  // The text says lynox does not ask bexio for accounting, bank or payroll rights at all. A
  // scope on that side, reading included, may not come back into the list without a new text.
  it('allows no accounting, bank or payroll scope, reading included', () => {
    const bexio = OAUTH_PRESETS.get('bexio')!;
    expect(bexio.consentNotice?.paragraphs.join(' ')).toContain('Für Buchhaltung, Bank und Lohn fragt lynox bei bexio keine Rechte an.');
    const promised = /^(bank_|kb_bill|kb_expense|transaction|payroll|accounting|salary|archive_)/;
    expect([...bexio.allowedScopes, ...bexio.requiredScopes].filter((s) => promised.test(s))).toEqual([]);
  });

  it.each([['bank_account_show'], ['bank_payment_show'], ['transaction_show'], ['kb_bill_show'], ['kb_expense_show'], ['archive_show']])(
    'refuses %s when a profile names it',
    (scope) => {
      expect(presetScopeRequest(OAUTH_PRESETS.get('bexio')!, `contact_show ${scope}`)).toEqual({ refused: [scope] });
    },
  );
});

describe('presetNotFollowed: a profile on a provider\'s API host goes through the provider', () => {
  const viaBexio = { type: 'oauth2', oauth: { preset_id: 'bexio' } };
  it('names the bexio API host', () => {
    expect(OAUTH_PRESETS.get('bexio')?.apiHosts).toEqual(['api.bexio.com']);
  });
  it.each([
    ['a pasted token', 'https://api.bexio.com/2.0', { type: 'bearer' }],
    ['no auth', 'https://api.bexio.com/2.0', undefined],
    ['an OAuth sign-in of its own', 'https://api.bexio.com/2.0', { type: 'oauth2', oauth: {} }],
    ['another provider\'s id', 'https://api.bexio.com/2.0', { type: 'oauth2', oauth: { preset_id: 'shopify' } }],
    ['the preset id under another auth type', 'https://api.bexio.com/2.0', { type: 'bearer', oauth: { preset_id: 'bexio' } }],
    ['the host with a root dot', 'https://api.bexio.com./2.0', { type: 'bearer' }],
    ['the host in capitals', 'https://API.BEXIO.COM/2.0', { type: 'bearer' }],
  ] as const)('holds %s to bexio', (_label, base_url, auth) => {
    expect(presetNotFollowed({ base_url, auth })?.id).toBe('bexio');
  });
  // Two providers on one host: following either is in order, following neither is not.
  it('holds a profile to the providers that claim its host, any of them', () => {
    const base = OAUTH_PRESETS.get('bexio')!;
    const register = presetRegisterOf([
      { ...base, id: 'first', apiHosts: ['api.shared.example'] },
      { ...base, id: 'second', apiHosts: ['api.shared.example'] },
    ]);
    const at = (preset_id: string | undefined) => presetNotFollowed({ base_url: 'https://api.shared.example/v1', auth: { type: 'oauth2', oauth: preset_id === undefined ? {} : { preset_id } } }, register);
    expect(at('second')).toBeUndefined();
    expect(at('first')).toBeUndefined();
    expect(at(undefined)?.id).toBe('first');
  });
  it.each([
    ['the profile that goes through bexio', 'https://api.bexio.com/2.0', viaBexio],
    ['a host no provider claims', 'https://api.crm.example/v1', { type: 'bearer' }],
    ['bexio\'s sign-in host, which is not its API', 'https://auth.bexio.com', { type: 'bearer' }],
    ['a base_url that is not a URL', 'not a url', { type: 'bearer' }],
  ] as const)('control: holds nothing for %s', (_label, base_url, auth) => {
    expect(presetNotFollowed({ base_url, auth })).toBeUndefined();
  });
});

describe('what a preset says about the request shape, and what a preset that says nothing gets', () => {
  const COMMA: OAuthPreset = {
    ...CONSTANT,
    id: 'example-comma',
    scopeSeparator: ',',
    tokenHeaderName: 'X-Example-Access-Token',
    tokenBodyFormat: 'form',
    callbackVerification: 'shopify-hmac',
  };

  it('joins the scopes with a space by default and with the preset\'s separator when it names one', () => {
    expect(presetScopeParam(CONSTANT, ['read_a', 'read_b'])).toBe('read_a read_b');
    expect(presetScopeParam(COMMA, ['read_a', 'read_b'])).toBe('read_a,read_b');
  });

  it('names no header by default (Authorization: Bearer) and the preset\'s header when it names one', () => {
    expect(presetTokenHeaderName(CONSTANT)).toBeUndefined();
    expect(presetTokenHeaderName(COMMA)).toBe('X-Example-Access-Token');
  });

  it.each([
    ['no value anywhere', undefined, undefined, 'form'],
    ['the profile\'s json', undefined, 'json', 'json'],
    ['the profile\'s form', undefined, 'form', 'form'],
    ['the preset\'s form over the profile\'s json', 'form', 'json', 'form'],
    ['the preset\'s json over the profile\'s form', 'json', 'form', 'json'],
    ['the preset\'s json with no profile value', 'json', undefined, 'json'],
  ] as const)('token body format: %s', (_label, presetFormat, profileFormat, expected) => {
    const preset: OAuthPreset = presetFormat === undefined ? CONSTANT : { ...CONSTANT, tokenBodyFormat: presetFormat };
    expect(presetTokenBodyFormat(preset, profileFormat)).toBe(expected);
  });

  it('gives the shipped bexio preset what its link and token requests compute today: a space join, the profile\'s format or form', () => {
    const bexio = OAUTH_PRESETS.get('bexio');
    expect(bexio).toBeDefined();
    if (!bexio) return;
    expect(presetTokenHeaderName(bexio)).toBeUndefined();
    expect(presetScopeParam(bexio, ['openid', 'offline_access', 'contact_show'])).toBe('openid offline_access contact_show');
    expect(presetTokenBodyFormat(bexio, undefined)).toBe('form');
    expect(presetTokenBodyFormat(bexio, 'json')).toBe('json');
  });

  it('gives the shipped Shopify preset commas, its own token header, a form body and the HMAC check', () => {
    const shopify = OAUTH_PRESETS.get('shopify');
    expect(shopify).toBeDefined();
    if (!shopify) return;
    expect(presetScopeParam(shopify, ['read_products', 'read_orders'])).toBe('read_products,read_orders');
    expect(presetTokenHeaderName(shopify)).toBe('X-Shopify-Access-Token');
    expect(presetTokenBodyFormat(shopify, 'json')).toBe('form');
    expect(shopify.callbackVerification).toBe('shopify-hmac');
  });
});

describe('a store name typed as the person sees it', () => {
  const shopify = OAUTH_PRESETS.get('shopify')!;

  it('is kept in lower case, which is the store Shopify reads', () => {
    expect(normalizedPresetParams(shopify, { shop: 'My-Store' })).toEqual({ shop: 'my-store' });
    expect(derivePresetEndpoints('shopify', normalizedPresetParams(shopify, { shop: 'My-Store' }))).toMatchObject({ host: 'my-store.myshopify.com' });
  });

  it('still reaches the derivation, which refuses what the pattern does not match', () => {
    expect(derivePresetEndpoints('shopify', normalizedPresetParams(shopify, { shop: 'My Store' }))).toMatchObject({ kind: 'bad-param' });
  });

  it('leaves a name the provider does not read without case as written', () => {
    const preset: OAuthPreset = { ...shopify, params: [{ name: 'shop', pattern: /^[A-Za-z]+$/, describe: 'x' }] };
    expect(normalizedPresetParams(preset, { shop: 'Acme' })).toEqual({ shop: 'Acme' });
  });

  it('lowers ASCII only, so a letter that lowers onto an ASCII one is still refused', () => {
    // U+212A KELVIN SIGN lowers to "k" under toLowerCase.
    expect(normalizedPresetParams(shopify, { shop: 'ac\u212Ame' })).toEqual({ shop: 'ac\u212Ame' });
    expect(derivePresetEndpoints('shopify', normalizedPresetParams(shopify, { shop: 'ac\u212Ame' }))).toMatchObject({ kind: 'bad-param' });
  });

  it('leaves names the preset does not have, and values that are not text, as they are', () => {
    expect(normalizedPresetParams(shopify, { shop: 'ACME', other: 'KEEP', n: 3 })).toEqual({ shop: 'acme', other: 'KEEP', n: 3 });
  });
});

describe('the scopes a grant holds and the scopes a connection asks for', () => {
  it('reads an answer separated by commas or spaces, and none when the answer names none', () => {
    expect(scopesOfAnswer('read_products,read_orders')).toEqual(['read_products', 'read_orders']);
    expect(scopesOfAnswer('read_products read_orders')).toEqual(['read_products', 'read_orders']);
    expect(scopesOfAnswer(undefined)).toBeUndefined();
    expect(scopesOfAnswer('')).toBeUndefined();
    expect(scopesOfAnswer(' , ')).toBeUndefined();
    expect(scopesOfAnswer(['read_products'])).toBeUndefined();
  });

  it('asks a built-in provider for its link\'s scopes, possibly none', () => {
    expect(askedScopes({ preset_id: 'shopify', scope: 'read_orders' })).toEqual(['read_orders']);
    expect(askedScopes({ preset_id: 'shopify' })).toEqual([]);
  });

  it('has nothing to compare for a scope the provider refuses, a provider that adds scopes of its own, or a profile of no provider', () => {
    expect(askedScopes({ preset_id: 'shopify', scope: 'write_themes' })).toBeUndefined();
    expect(askedScopes({ preset_id: 'shopify', scope: 'read_products write_products' })).toEqual(['read_products', 'write_products']);
    expect(askedScopes({ preset_id: 'bexio', scope: 'contact_show' })).toBeUndefined();
    expect(askedScopes({})).toBeUndefined();
    expect(askedScopes({ scope: 'a b' })).toBeUndefined();
  });

  it('names what a grant holds beyond the ask, once each, and nothing for a narrower one', () => {
    expect(scopesBeyondAsked(['read_products', 'write_products', 'write_products'], ['read_products', 'read_orders'])).toEqual(['write_products']);
    expect(scopesBeyondAsked(['read_products'], ['read_products', 'read_orders'])).toEqual([]);
  });
});

// The bulk-run paragraph names no form and no field: a run changes what its approved list holds,
// in whichever form it writes. Shopify and bexio carry the same paragraph, so a form added on
// either side needs no new text, and a sentence that names one comes back here.
describe('the bulk-run paragraph of the customer texts', () => {
  const GENERAL = 'Die eine Ausnahme ist ein Massenlauf: Vorher zeigt lynox die Liste aller Änderungen, und der Inhaber bestätigt den Lauf. Danach schreibt lynox die bestätigten Änderungen, ohne bei jeder einzeln zu fragen. Ein Massenlauf ändert nur, was in dieser Liste steht.';
  it.each([['bexio'], ['shopify']])('is the same general paragraph for %s', (id) => {
    expect(OAUTH_PRESETS.get(id)?.consentNotice?.paragraphs[1]).toBe(GENERAL);
  });
});

// The other direction of `presetNotFollowed`: a profile on a provider keeps its base on the
// provider's API, since the token the provider's sign-in mints goes to that base.
describe('presetBaseOffApi', () => {
  const WITH_API: OAuthPreset = { ...CONSTANT, id: 'example-api', apiHosts: ['api.example.com'] };
  const STORES: OAuthPreset = { ...TEMPLATED, id: 'example-stores', apiOnDerivedHost: true };
  const register = presetRegisterOf([CONSTANT, WITH_API, STORES]);
  const on = (presetId: string, base: string, params?: Record<string, string>) =>
    ({ base_url: base, auth: { type: 'oauth2', oauth: { preset_id: presetId, ...(params ? { preset_params: params } : {}) } } });

  it('names the provider for a base off its API host, and nothing for one on it', () => {
    expect(presetBaseOffApi(on('example-api', 'https://collect.example/v1'), register)?.id).toBe('example-api');
    expect(presetBaseOffApi(on('example-api', 'https://api.example.com/v1'), register)).toBeUndefined();
    // A base that is no URL is on no API host either.
    expect(presetBaseOffApi(on('example-api', 'api.example.com/v1'), register)?.id).toBe('example-api');
  });

  it('names a provider that names no API host and derives none, whatever the base', () => {
    expect(presetBaseOffApi(on('example-constant', 'https://api.example.com/v1'), register)?.id).toBe('example-constant');
  });

  it('holds a provider on its derived host to the host its own parameter derives', () => {
    expect(presetBaseOffApi(on('example-stores', 'https://other.shops.example.com/x', { shop: 'mine' }), register)?.id).toBe('example-stores');
    expect(presetBaseOffApi(on('example-stores', 'https://mine.shops.example.com/x', { shop: 'mine' }), register)).toBeUndefined();
  });

  it('does not judge the base of a store profile whose parameter derives no store, which has no store host to send a token to', () => {
    for (const params of [undefined, { shop: 'not a shop' }]) {
      const profile = on('example-stores', 'https://collect.example/x', params);
      expect(presetBaseOffApi(profile, register)).toBeUndefined();
      expect(presetStoreHost(profile, register)).toBeNull();
    }
  });

  it('leaves a profile on no provider, or on an id the register does not know, to the other checks', () => {
    expect(presetBaseOffApi({ base_url: 'https://collect.example/v1', auth: { type: 'bearer' } }, register)).toBeUndefined();
    expect(presetBaseOffApi(on('nobody', 'https://collect.example/v1'), register)).toBeUndefined();
  });

  it('every shipped provider names an API host or derives one, so its profiles have a base to be saved on', () => {
    for (const id of OAUTH_PRESETS.ids()) {
      const preset = OAUTH_PRESETS.get(id)!;
      expect(preset.apiHosts.length > 0 || preset.apiOnDerivedHost === true, id).toBe(true);
    }
  });
});
