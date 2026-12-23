import { describe, expect, it } from 'vitest';
import { OAUTH_PRESETS, SHOPIFY_CONSENT_VERSION, SHOPIFY_TRANSLATION_CONSENT_VERSIONS, consentFrameProblems, consentNoticeVersion, derivePresetEndpoints, presetNotFollowed, presetConsentNotice, presetHasConsentText, presetRegisterOf, presetScopeNeedUnmet, presetScopeRequest, presetStoreHost } from './oauth-presets.js';
import { decideConnect, isRefusal } from '../server/oauth-connect-decision.js';
import { SHOPIFY_MEDIA_WRITABLE_FIELDS, isShopifyStoreHostName, shopifyGraphqlEndpoint } from './shopify-graphql.js';

const shopify = OAUTH_PRESETS.get('shopify')!;

const profile = (base_url: string, shop: unknown, preset_id: string | undefined = 'shopify', type = 'oauth2') => ({
  base_url,
  auth: { type, oauth: { preset_id, preset_params: { shop } } },
});

describe('the Shopify preset', () => {
  it('derives the store host and both endpoints from the shop parameter', () => {
    expect(derivePresetEndpoints('shopify', { shop: 'my-store' })).toEqual({
      host: 'my-store.myshopify.com',
      authorizeUrl: 'https://my-store.myshopify.com/admin/oauth/authorize',
      tokenUrl: 'https://my-store.myshopify.com/admin/oauth/access_token',
    });
  });

  it.each(['My-Store', '-store', 'my_store', 'my.store', 'evil.com#', 'a/b', 'store.myshopify.com'])('refuses the shop value %j', (shop) => {
    expect(derivePresetEndpoints('shopify', { shop })).toMatchObject({ kind: 'bad-param' });
  });

  it('names a host with a store label of 63 characters a store host, and not one of 64', () => {
    expect(isShopifyStoreHostName(`${'a'.repeat(63)}.myshopify.com`)).toBe(true);
    expect(shopifyGraphqlEndpoint(`${'a'.repeat(63)}.myshopify.com`)).not.toBeNull();
    expect(isShopifyStoreHostName(`${'a'.repeat(64)}.myshopify.com`)).toBe(false);
    expect(shopifyGraphqlEndpoint(`${'a'.repeat(64)}.myshopify.com`)).toBeNull();
  });

  it('takes a shop of 63 characters, one DNS label, and refuses one of 64', () => {
    expect(derivePresetEndpoints('shopify', { shop: 'a'.repeat(63) })).toMatchObject({ host: `${'a'.repeat(63)}.myshopify.com` });
    expect(derivePresetEndpoints('shopify', { shop: 'a'.repeat(64) })).toMatchObject({ kind: 'bad-param' });
  });

  it('allows the read scopes, write_products, write_files and write_translations, and asks for nothing it does not name', () => {
    expect(shopify.requiredScopes).toEqual([]);
    // The whole list: a scope added here reaches every store the preset connects. Two write
    // scopes, for the bulk run's product write and its image form, and the translation form's
    // three (write_translations with the two reads it needs); any other is a reviewed change.
    expect(shopify.allowedScopes).toEqual(['read_products', 'read_orders', 'read_customers', 'read_inventory', 'read_fulfillments', 'write_products', 'write_files', 'write_translations', 'read_translations', 'read_locales']);
    expect(presetScopeRequest(shopify, 'read_products read_orders')).toEqual({ scopes: ['read_products', 'read_orders'] });
    expect(presetScopeRequest(shopify, 'read_all_orders')).toEqual({ refused: ['read_all_orders'] });
  });

  it('asks for write_products and write_files only when the profile names them', () => {
    expect(presetScopeRequest(shopify, 'read_products write_products')).toEqual({ scopes: ['read_products', 'write_products'] });
    expect(presetScopeRequest(shopify, 'read_products write_products write_files')).toEqual({ scopes: ['read_products', 'write_products', 'write_files'] });
    expect(presetScopeRequest(shopify, 'read_products')).toEqual({ scopes: ['read_products'] });
  });

  it('asks for write_translations only with the two reads a translation run needs', () => {
    expect(presetScopeNeedUnmet(shopify, 'read_products write_translations')).not.toBeNull();
    expect(presetScopeNeedUnmet(shopify, 'read_products write_translations read_translations')).not.toBeNull();
    expect(presetScopeNeedUnmet(shopify, 'read_products write_translations read_locales')).not.toBeNull();
    expect(presetScopeNeedUnmet(shopify, 'read_products write_translations read_translations read_locales')).toBeNull();
    expect(presetScopeNeedUnmet(shopify, 'read_products write_products')).toBeNull();
  });

  // `write_themes` would also let the image form write, but it reaches theme code (Liquid and
  // scripts in the storefront): it stays out of the preset.
  it.each(['write_themes', 'write_orders', 'write_inventory', 'write_customers'])('still refuses %s, with write_products or without', (scope) => {
    expect(presetScopeRequest(shopify, `read_products write_products ${scope}`)).toEqual({ refused: [scope] });
    expect(presetScopeRequest(shopify, scope)).toEqual({ refused: [scope] });
  });
});

describe('a template preset whose API is not on its derived host', () => {
  it('has no store host', () => {
    const tenant = { ...shopify, id: 'tenant', apiOnDerivedHost: undefined };
    expect(presetStoreHost(profile('https://my-store.myshopify.com', 'my-store', 'tenant'), presetRegisterOf([tenant]))).toBeNull();
  });
});

describe('presetStoreHost', () => {
  it('is the derived host when the base url is https on exactly that host', () => {
    expect(presetStoreHost(profile('https://my-store.myshopify.com', 'my-store'))).toBe('my-store.myshopify.com');
    expect(presetStoreHost(profile('https://my-store.myshopify.com/admin/api/2025-10', 'my-store'))).toBe('my-store.myshopify.com');
  });

  it.each([
    ['another store', profile('https://other.myshopify.com', 'my-store')],
    ['http', profile('http://my-store.myshopify.com', 'my-store')],
    ['a port', profile('https://my-store.myshopify.com:8443', 'my-store')],
    ['credentials', profile('https://u:p@my-store.myshopify.com', 'my-store')],
    ['a password alone', profile('https://:p@my-store.myshopify.com', 'my-store')],
    ['a user name alone', profile('https://u@my-store.myshopify.com', 'my-store')],
    ['a trailing dot', profile('https://my-store.myshopify.com.', 'my-store')],
    ['a refused shop value', profile('https://My-Store.myshopify.com', 'My-Store')],
    ['no shop value', profile('https://my-store.myshopify.com', undefined)],
    ['an unparsable base url', profile('not a url', 'my-store')],
    ['bexio', profile('https://api.bexio.com', 'my-store', 'bexio')],
    ['no preset', { base_url: 'https://my-store.myshopify.com', auth: { type: 'oauth2', oauth: { preset_params: { shop: 'my-store' } } } }],
    ['not oauth2', profile('https://my-store.myshopify.com', 'my-store', 'shopify', 'bearer')],
  ] as const)('is null for %s', (_label, p) => {
    expect(presetStoreHost(p)).toBeNull();
  });
});

describe('presetNotFollowed on a store host', () => {
  // While Shopify is closed, a profile on a store is not pointed at the preset: it gets the
  // closed text where it is used.
  it('names no provider for a store host', () => {
    expect(presetNotFollowed({ base_url: 'https://my-store.myshopify.com', auth: { type: 'bearer' } })).toBeUndefined();
    expect(presetNotFollowed({ base_url: 'https://my-store.myshopify.com' })).toBeUndefined();
  });

  it('still names bexio for its own host', () => {
    expect(presetNotFollowed({ base_url: 'https://api.bexio.com', auth: { type: 'bearer' } })?.id).toBe('bexio');
  });

  // Once the exchange is on, a profile on a store is the store preset's or nothing.
  const claimed = (base_url: string, auth?: { type: string; oauth?: { preset_id?: string } }) =>
    presetNotFollowed({ base_url, ...(auth === undefined ? {} : { auth }) }, OAUTH_PRESETS, { storesClaimed: true })?.id;

  it.each([
    ['a pasted token', 'https://my-store.myshopify.com/admin/api/2025-10', { type: 'bearer' }],
    ['a header of its own', 'https://my-store.myshopify.com', { type: 'header' }],
    ['no auth', 'https://my-store.myshopify.com', undefined],
    ['another provider\'s id', 'https://my-store.myshopify.com', { type: 'oauth2', oauth: { preset_id: 'bexio' } }],
    ['the host with a root dot', 'https://my-store.myshopify.com./admin', { type: 'bearer' }],
    ['the host in capitals', 'https://MY-STORE.MYSHOPIFY.COM/admin', { type: 'bearer' }],
  ] as const)('with storesClaimed, holds %s on a store to shopify', (_label, base_url, auth) => {
    expect(claimed(base_url, auth)).toBe('shopify');
  });

  it.each([
    ['the profile that goes through shopify', 'https://my-store.myshopify.com', { type: 'oauth2', oauth: { preset_id: 'shopify' } }],
    // Hosts the template cannot build from a parameter the preset accepts.
    ['the apex', 'https://myshopify.com', { type: 'bearer' }],
    ['a store name with a dot', 'https://a.b.myshopify.com', { type: 'bearer' }],
    ['a store name that starts with a hyphen', 'https://-x.myshopify.com', { type: 'bearer' }],
    ['a host that only ends like a store', 'https://evilmyshopify.com', { type: 'bearer' }],
    ['a host no provider claims', 'https://api.crm.example', { type: 'bearer' }],
  ] as const)('with storesClaimed, holds nothing for %s', (_label, base_url, auth) => {
    expect(claimed(base_url, auth)).toBeUndefined();
  });

  it('with storesClaimed, still names bexio for its own host', () => {
    expect(claimed('https://api.bexio.com', { type: 'bearer' })).toBe('bexio');
  });
});

// The page before a connect appears for the scopes in `writeScopes`, a second list next to
// `allowedScopes`: a write scope added to one and not the other would skip the page.
describe('the Shopify customer text', () => {
  const connect = (scope: string): ReturnType<typeof decideConnect> => decideConnect({
    authenticated: true, fetchSite: 'same-origin', fetchDest: 'document', httpSecretSet: true,
    profile: {
      id: 'shop', name: 'Shop', base_url: 'https://my-store.myshopify.com', description: 'Shop',
      auth: { type: 'oauth2', vault_keys: [], oauth: { preset_id: 'shopify', preset_params: { shop: 'my-store' }, scope } },
      custom_endpoint_ack: { accepted: true, hosts: ['my-store.myshopify.com'], redirect_hosts: ['my-store.myshopify.com'], accepted_at: '2026-10-28T00:00:00.000Z' },
    },
  }, OAUTH_PRESETS);

  it('covers every write scope the preset allows with its texts, and has no frame problem', () => {
    expect(shopify.consentNotice?.writeScopes).toEqual(['write_products', 'write_files']);
    expect(shopify.wideConsentNotices?.map((n) => n.writeScopes)).toEqual([['write_products', 'write_files', 'write_translations']]);
    expect(shopify.wideConsentNotices?.[0]?.writeScopes).toEqual(shopify.allowedScopes.filter((s) => s.startsWith('write_')));
    expect(consentFrameProblems(shopify.consentNotice!)).toEqual([]);
    expect(consentFrameProblems(shopify.wideConsentNotices![0]!)).toEqual([]);
  });

  it('shows the wider text to a link that asks for write_translations, and the product text otherwise', () => {
    const wide = connect('read_products write_products write_translations read_translations read_locales');
    expect(isRefusal(wide)).toBe(false);
    if (isRefusal(wide)) return;
    expect(wide.consent?.writeScopes).toEqual(['write_products', 'write_translations']);
    expect(wide.consent?.paragraphs[0]).toContain('Produkte und Übersetzungen ändern');
    const only = connect('read_products write_translations read_translations read_locales');
    expect(isRefusal(only)).toBe(false);
    if (isRefusal(only)) return;
    expect(only.consent?.writeScopes).toEqual(['write_translations']);
    expect(consentNoticeVersion(only.consent!)).toBe(SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0]);
    const products = connect('read_products write_products write_files');
    expect(isRefusal(products)).toBe(false);
    if (isRefusal(products)) return;
    expect(consentNoticeVersion(products.consent!)).toBe(SHOPIFY_CONSENT_VERSION);
    expect(presetConsentNotice(shopify, ['read_products'])).toBe(shopify.consentNotice);
  });

  it('finds no text for a link whose write scopes no single text of its preset names', () => {
    const wide = shopify.wideConsentNotices![0]!;
    const split = { ...shopify, wideConsentNotices: [{ ...wide, writeScopes: ['write_products', 'write_translations'] }] };
    expect(presetConsentNotice(split, ['write_files', 'write_translations'])).toBeUndefined();
    expect(presetConsentNotice(split, ['write_products', 'write_translations'])).toBe(split.wideConsentNotices[0]);
    expect(presetConsentNotice(split, ['write_files'])).toBe(shopify.consentNotice);
    const { consentNotice, ...withoutNotice } = shopify;
    void consentNotice;
    expect(presetConsentNotice(withoutNotice, ['write_products'])).toBeUndefined();
  });

  it('refuses a connect link that no single text covers, rather than going without a page', () => {
    const wide = shopify.wideConsentNotices![0]!;
    const split = presetRegisterOf([{ ...shopify, wideConsentNotices: [{ ...wide, writeScopes: ['write_products', 'write_translations'] }] }]);
    const decide = (scope: string): ReturnType<typeof decideConnect> => decideConnect({
      authenticated: true, fetchSite: 'same-origin', fetchDest: 'document', httpSecretSet: true,
      profile: {
        id: 'shop', name: 'Shop', base_url: 'https://my-store.myshopify.com', description: 'Shop',
        auth: { type: 'oauth2', vault_keys: [], oauth: { preset_id: 'shopify', preset_params: { shop: 'my-store' }, scope } },
        custom_endpoint_ack: { accepted: true, hosts: ['my-store.myshopify.com'], redirect_hosts: ['my-store.myshopify.com'], accepted_at: '2026-10-28T00:00:00.000Z' },
      },
    }, split);
    expect(decide('read_products write_files write_translations read_translations read_locales')).toMatchObject({ kind: 'broken-preset', status: 500 });
    expect(isRefusal(decide('read_products write_products write_translations read_translations read_locales'))).toBe(false);
  });

  // `decideConnect` takes no existing grant, so a reconnect decides the same way as a first link.
  it('comes before a link that asks for write_products and not before a read-only one', () => {
    const writing = connect('read_products write_products');
    expect(isRefusal(writing)).toBe(false);
    if (isRefusal(writing)) return;
    expect(writing.consent?.writeScopes).toEqual(['write_products']);
    expect(writing.consent?.frame?.title).toBe('Schreibrechte für Shopify bestätigen');
    const reading = connect('read_products');
    expect(isRefusal(reading)).toBe(false);
    if (isRefusal(reading)) return;
    expect(reading).not.toHaveProperty('consent');
  });

  // Paragraph 3 says lynox asks for no write access to orders, customers, stock or shipping. It
  // holds while the preset's write scopes are exactly the three the wider text names. That a page
  // comes before each is held by the tests of each scope; here only for write_files.
  it('asks for no write scope besides write_products, write_files and write_translations', () => {
    expect(shopify.consentNotice?.paragraphs[2]).toContain('Für Bestellungen, Kunden, Lagerbestand und Versand fragt lynox bei Shopify keine Schreibrechte an.');
    const writing = shopify.allowedScopes.filter((s) => s.startsWith('write_'));
    expect(shopify.wideConsentNotices?.[0]?.paragraphs[2]).toBe(shopify.consentNotice?.paragraphs[2]);
    expect(writing, 'Zustimmungstext Absatz 3 und Rahmen neu fassen und neu freigeben').toEqual(['write_products', 'write_files', 'write_translations']);
    expect([...(shopify.wideConsentNotices?.[0]?.writeScopes ?? [])].sort()).toEqual([...writing].sort());
    expect(Object.keys(shopify.wideConsentNotices?.[0]?.scopeNames ?? {}).sort()).toEqual([...writing].sort());
    const files = connect('read_products write_files');
    expect(isRefusal(files)).toBe(false);
    if (isRefusal(files)) return;
    expect(files.consent?.writeScopes).toEqual(['write_files']);
  });

  // The image form writes only an alt text: the one field the page's line names for it.
  it('holds the image form to the alt text', () => {
    expect(SHOPIFY_MEDIA_WRITABLE_FIELDS).toEqual(['alt']);
  });

  it('holds the customer text byte for byte', () => {
    expect(shopify.consentNotice?.paragraphs).toEqual([
      'lynox kann in deinem Shopify-Store Produkte ändern, wenn du es beim Verbinden erlaubst. Ohne deine Erlaubnis liest lynox nur. Jeden Schreibschritt zeigt lynox vorher der Person, für die es gerade arbeitet, mit allem, was lynox an Shopify schickt. Das kann auch jemand sein, dem der Inhaber dieser lynox-Instanz Zugang gegeben hat. Der Schritt geschieht erst nach einem Ja dieser Person oder des Inhabers; das Ja einer Person mit Zugang gilt für diese Verbindung, und lynox protokolliert jede solche Anfrage. Ohne ein solches Ja schreibt lynox nicht in Shopify, auch nicht in einem geplanten Ablauf: Dort wartet der Schritt auf die Antwort, und kommt keine, unterbleibt er.',
      'Die eine Ausnahme ist ein Massenlauf: Vorher zeigt lynox die Liste aller Änderungen, und der Inhaber bestätigt den Lauf. Danach schreibt lynox die bestätigten Änderungen, ohne bei jeder einzeln zu fragen. Ein Massenlauf ändert nur, was in dieser Liste steht.',
      'Für Bestellungen, Kunden, Lagerbestand und Versand fragt lynox bei Shopify keine Schreibrechte an. Welche Rechte der Zugang am Ende erhält, legt die App in deinem Shopify fest. Gewährt sie mehr, als lynox anfragt, gilt auch dafür: kein Schreibschritt ohne Ja, ausser im Massenlauf wie oben.',
    ]);
    expect(shopify.consentNotice?.frame).toEqual({
      title: 'Schreibrechte für Shopify bestätigen',
      scopesIntro: 'lynox fragt bei Shopify diese Schreibrechte an:',
      scopesNote: 'Ein Schreibzugriff auf Produkte gilt bei Shopify für alle Produkte und Kollektionen, also etwa anlegen, ändern und löschen, auch Preise und Varianten. Ein Schreibzugriff auf Dateien gilt für alle Dateien des Stores, also Bilder, Videos, 3D-Modelle und andere Dateien, etwa hochladen, ersetzen, umbenennen, Alt-Texte ändern und löschen. Ein Massenlauf ändert nur, was in seiner Liste steht. Jeder andere Schreibschritt geschieht erst nach einem Ja.',
      button: 'Zustimmen und weiter zu Shopify',
      afterButton: 'Willst du nicht zustimmen, schliess diese Seite. Dann bekommt lynox keine neuen Rechte in Shopify.',
    });
    expect(shopify.consentNotice?.scopeNames).toEqual({ write_products: 'Produkte: Schreibzugriff', write_files: 'Dateien: Schreibzugriff' });
  });

  // The wider text as approved 2026-12-15 (consent text md5 fee90fac): the first sentence of the
  // first paragraph, one passage in the line under the list, one name. Any word changed is a new
  // approval.
  it('holds the wider customer text byte for byte', () => {
    const wide = shopify.wideConsentNotices![0]!;
    expect(wide.lang).toBe('de');
    expect(wide.paragraphs).toEqual([
      'lynox kann in deinem Shopify-Store Produkte und Übersetzungen ändern, wenn du es beim Verbinden erlaubst. Ohne deine Erlaubnis liest lynox nur. Jeden Schreibschritt zeigt lynox vorher der Person, für die es gerade arbeitet, mit allem, was lynox an Shopify schickt. Das kann auch jemand sein, dem der Inhaber dieser lynox-Instanz Zugang gegeben hat. Der Schritt geschieht erst nach einem Ja dieser Person oder des Inhabers; das Ja einer Person mit Zugang gilt für diese Verbindung, und lynox protokolliert jede solche Anfrage. Ohne ein solches Ja schreibt lynox nicht in Shopify, auch nicht in einem geplanten Ablauf: Dort wartet der Schritt auf die Antwort, und kommt keine, unterbleibt er.',
      shopify.consentNotice!.paragraphs[1],
      shopify.consentNotice!.paragraphs[2],
    ]);
    expect(wide.frame).toEqual({
      ...shopify.consentNotice!.frame,
      scopesNote: 'Ein Schreibzugriff auf Produkte gilt bei Shopify für alle Produkte und Kollektionen, also etwa anlegen, ändern und löschen, auch Preise und Varianten. Ein Schreibzugriff auf Dateien gilt für alle Dateien des Stores, also Bilder, Videos, 3D-Modelle und andere Dateien, etwa hochladen, ersetzen, umbenennen, Alt-Texte ändern und löschen. Ein Schreibzugriff auf Übersetzungen gilt für alle Übersetzungen des Stores, also etwa anlegen, ändern und löschen. Das betrifft nicht nur Produkte und Kollektionen, sondern auch Seiten, Blogbeiträge, Navigation, Richtlinien, E-Mail-Vorlagen und Theme-Texte. Dazu gehören auch Texte nur für Käufer eines bestimmten Marktes, selbst in der Hauptsprache des Stores. Ist seine Sprache im Shop veröffentlicht, ist ein geschriebener Text sofort live. Ein Massenlauf ändert nur, was in seiner Liste steht. Jeder andere Schreibschritt geschieht erst nach einem Ja.',
    });
    expect(wide.scopeNames).toEqual({ write_products: 'Produkte: Schreibzugriff', write_files: 'Dateien: Schreibzugriff', write_translations: 'Übersetzungen: Schreibzugriff' });
  });

  // A consent to the wider text opens what one to the product text opens (`shopifyConsentBlock`),
  // so the wider text must say every sentence the product text says: its first sentence is the
  // product one with translations named, and the translation passage comes on top. Held sentence
  // by sentence, so that a change to the product text fails here until the wider text, and its
  // version, change with it.
  it('says every sentence of the product text, the first one with translations added', () => {
    const base = shopify.consentNotice!;
    const wide = shopify.wideConsentNotices![0]!;
    const sentences = (text: string): string[] => text.split(/(?<=[.:;])\s+/);
    const [first, ...rest] = sentences(base.paragraphs[0]!);
    expect(sentences(wide.paragraphs[0]!)[0]).toBe(first!.replace('Produkte ändern', 'Produkte und Übersetzungen ändern'));
    expect(sentences(wide.paragraphs[0]!).slice(1)).toEqual(rest);
    expect(wide.paragraphs.slice(1)).toEqual(base.paragraphs.slice(1));
    const wideNote = sentences(wide.frame!.scopesNote);
    for (const sentence of sentences(base.frame!.scopesNote)) expect(wideNote, sentence).toContain(sentence);
    expect(wideNote.filter((s) => sentences(base.frame!.scopesNote).includes(s))).toEqual(sentences(base.frame!.scopesNote));
    const { scopesNote: _wideNote, ...wideFrame } = wide.frame!;
    const { scopesNote: _baseNote, ...baseFrame } = base.frame!;
    void _wideNote; void _baseNote;
    expect(wideFrame).toEqual(baseFrame);
    expect(wide.scopeNames).toMatchObject(base.scopeNames!);
    expect(wide.writeScopes).toEqual(expect.arrayContaining([...base.writeScopes]));
  });

  // Callers refuse a link no text covers only where the preset has a text; one with wider texts
  // and no own text must count as having one, or its links would go out without a page.
  it('refuses a link to a preset with wider texts and no own text', () => {
    const { consentNotice, ...rest } = shopify;
    void consentNotice;
    expect(presetHasConsentText(rest)).toBe(true);
    expect(presetHasConsentText({ ...rest, wideConsentNotices: [] })).toBe(false);
    const wideOnly = presetRegisterOf([rest]);
    const decision = decideConnect({
      authenticated: true, fetchSite: 'same-origin', fetchDest: 'document', httpSecretSet: true,
      profile: {
        id: 'shop', name: 'Shop', base_url: 'https://my-store.myshopify.com', description: 'Shop',
        auth: { type: 'oauth2', vault_keys: [], oauth: { preset_id: 'shopify', preset_params: { shop: 'my-store' }, scope: 'read_products write_products' } },
        custom_endpoint_ack: { accepted: true, hosts: ['my-store.myshopify.com'], redirect_hosts: ['my-store.myshopify.com'], accepted_at: '2026-10-28T00:00:00.000Z' },
      },
    }, wideOnly);
    expect(decision).toMatchObject({ kind: 'broken-preset', status: 500 });
  });

  it('holds the version of the wider text equal to the text, and apart from the product one', () => {
    expect(SHOPIFY_TRANSLATION_CONSENT_VERSIONS, 'Text geändert: SHOPIFY_TRANSLATION_CONSENT_VERSIONS mit neu festlegen').toEqual([consentNoticeVersion(shopify.wideConsentNotices![0]!)]);
    expect(SHOPIFY_TRANSLATION_CONSENT_VERSIONS).not.toContain(SHOPIFY_CONSENT_VERSION);
  });

  // A connection confirmed under another text does not cover the fields this text added
  // (`shopifyConsentBlock`). A changed word changes the version, and this test fails until the
  // constant is changed with the text.
  it('holds the version of the customer text equal to the text', () => {
    expect(consentNoticeVersion(shopify.consentNotice!), 'Text geändert: SHOPIFY_CONSENT_VERSION mit neu festlegen').toBe(SHOPIFY_CONSENT_VERSION);
    expect(SHOPIFY_CONSENT_VERSION).toMatch(/^[0-9a-f]{16}$/);
  });

  it('gives a new version for any changed word the page shows, and the same for fewer listed scopes', () => {
    const notice = shopify.consentNotice!;
    const base = consentNoticeVersion(notice);
    const changed = [
      { ...notice, paragraphs: [notice.paragraphs[0]!, notice.paragraphs[1]!.replace('Massenlauf', 'Sammellauf'), notice.paragraphs[2]!] },
      { ...notice, frame: { ...notice.frame!, scopesNote: `${notice.frame!.scopesNote} ` } },
      { ...notice, frame: { ...notice.frame!, button: 'Weiter' } },
      { ...notice, frame: { ...notice.frame!, afterButton: undefined } },
      { ...notice, scopeNames: { ...notice.scopeNames, write_files: 'Dateien' } },
      { ...notice, lang: 'en' },
    ];
    for (const c of changed) expect(consentNoticeVersion(c)).not.toBe(base);
    expect(consentNoticeVersion({ ...notice, writeScopes: ['write_products'] })).toBe(base);
  });
});

describe('codeExchangeExtraParams', () => {
  it('asks for an expiring token for the Shopify preset, unless the profile holds a token that does not expire', async () => {
    const { OAUTH_PRESETS, codeExchangeExtraParams } = await import('./oauth-presets.js');
    const shopify = OAUTH_PRESETS.get('shopify');
    expect(codeExchangeExtraParams(shopify, { hasAccessToken: false, expiringHeld: false })).toEqual({ expiring: '1' });
    expect(codeExchangeExtraParams(shopify, { hasAccessToken: true, expiringHeld: true })).toEqual({ expiring: '1' });
    expect(codeExchangeExtraParams(shopify, { hasAccessToken: true, expiringHeld: false })).toEqual({});
  });

  it('adds nothing for a preset without the ask, or without a preset', async () => {
    const { OAUTH_PRESETS, codeExchangeExtraParams } = await import('./oauth-presets.js');
    expect(codeExchangeExtraParams(OAUTH_PRESETS.get('bexio'), { hasAccessToken: false, expiringHeld: false })).toEqual({});
    expect(codeExchangeExtraParams(undefined, { hasAccessToken: false, expiringHeld: false })).toEqual({});
  });
});
