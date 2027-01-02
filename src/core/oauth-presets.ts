/**
 * Where an OAuth authorization may send the user — as code, not as data.
 *
 * The authorize host is the security boundary of the redirect flow: whoever
 * sets it decides which site receives the user and their consent. So it comes
 * from here, a frozen constant compiled into the engine, and from nothing else.
 * A profile names a preset id and its parameters; it does NOT name a host.
 *
 * ⚠ Deliberately NOT like its neighbour. The suggested-APIs catalogue can be
 * switched off with an env var (`api-store.ts`,
 * `formatSuggestedApisForSystemPrompt`). That is right for a list of hints the
 * model may read, and wrong here: a file is an operator-editable input, and on
 * a compromised instance an attacker-editable one. There is no file, no env var
 * and no registration function for presets — if you are adding one, you are
 * moving the boundary, and that belongs in a decision, not in a patch.
 *
 * ⚠ Until 2026-09-30 the sentence above named the catalogue's own file as the
 * contrast, because it had one: `data/suggested-apis.json`, read at boot. It is
 * a compiled constant now ({@link ./suggested-apis.ts}) — but it moved because
 * that file never reached the container, NOT because anyone showed a file was
 * unsafe for it. So do not read the move as this paragraph's argument winning a
 * second case. The argument itself is unchanged, and so is the ranking it
 * draws, which is the part that matters here: a preset decides which site a
 * user is sent to and hands consent to, enforced by host validation below; a
 * hint is text the model must ask about before acting on.
 *
 * Every function here takes the register as a parameter with the constant as
 * its default, so tests can hand in their own. That is a test seam, not an
 * extension point: production callers pass nothing.
 */

import { createHash } from 'node:crypto';

/**
 * The words around a preset's customer text on the consent page, in the text's language. Each
 * one is binding customer text like the paragraphs, so it comes from here as approved. Absent,
 * the page keeps its English frame and lists the raw scope ids.
 */
export interface ConsentFrame {
  /** The page title. */
  readonly title: string;
  /** The line before the list of write access. */
  readonly scopesIntro: string;
  /**
   * The line right after that list, saying what a write access covers. Required: the names
   * follow the provider's own breadth ("contacts: write access"), and only this line says
   * what that means.
   */
  readonly scopesNote: string;
  /** The button; clicking it is the confirmation. */
  readonly button: string;
  /** A line after the button, when there is one. */
  readonly afterButton?: string;
}

/** A preset's customer text before a connect that asks for write access. */
export interface ConsentNotice {
  readonly lang: string;
  readonly writeScopes: readonly string[];
  readonly paragraphs: readonly string[];
  readonly frame?: ConsentFrame;
  /**
   * A readable name for each of `writeScopes`, shown in the list instead of the id. Comes
   * with `frame`: a frame in the text's language over raw ids, or names under an English
   * frame, would mix the two (a test holds every preset to that).
   */
  readonly scopeNames?: Readonly<Record<string, string>>;
}

/**
 * The version of a customer text: the first 16 hex digits of a SHA-256 over everything the consent
 * page shows of it — its language, its paragraphs, its frame and the names of its write scopes.
 * Which of the write scopes a link asks for is left out: a page that lists fewer of them shows the
 * same text. A change to any word gives a new version, and a consent recorded under the old one no
 * longer reads as a consent to this text ({@link SHOPIFY_CONSENT_VERSION}).
 */
export function consentNoticeVersion(notice: ConsentNotice): string {
  // A literal in a fixed order and the scope names sorted: the digest moves with the text only.
  const shown = {
    lang: notice.lang,
    paragraphs: [...notice.paragraphs],
    frame: notice.frame === undefined ? null : {
      title: notice.frame.title, scopesIntro: notice.frame.scopesIntro, scopesNote: notice.frame.scopesNote,
      button: notice.frame.button, afterButton: notice.frame.afterButton ?? null,
    },
    scopeNames: notice.scopeNames === undefined ? null
      : Object.fromEntries(Object.keys(notice.scopeNames).sort().map((k) => [k, notice.scopeNames![k]])),
  };
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16);
}

/**
 * The version of the Shopify customer text a connection must have been confirmed under before a
 * bulk run writes a field beyond a product's title and SEO texts (`shopifyConsentBlock`). Written
 * out, not computed: a test holds it equal to {@link consentNoticeVersion} of the Shopify text, so
 * a change to the text fails that test until this line is changed with it, in the same review.
 */
// One language today (`lang: 'de'`). A second one gets its own version, and the check must then
// compare with the version of the language the page showed, not with this one constant.
export const SHOPIFY_CONSENT_VERSION = 'bd121d2355d89db5';

/**
 * The versions of the Shopify customer text that name the writing of translations: only a
 * connection confirmed under one of them may have a translation written (`translationWriteAccess`).
 * One today, the wider text (`wideConsentNotices`), written out like {@link SHOPIFY_CONSENT_VERSION}
 * and held equal to its {@link consentNoticeVersion} by a test. {@link SHOPIFY_CONSENT_VERSION} is
 * not one of them: its text does not name translations. The wider text says all the product text
 * says, so it also covers what that one does (`shopifyConsentBlock`).
 */
export const SHOPIFY_TRANSLATION_CONSENT_VERSIONS: readonly string[] = Object.freeze(['130283b4236f5253']);

/**
 * What is wrong with a customer text's frame, empty when nothing is: a frame without names or
 * names without a frame, a write scope without a readable name, a name for a scope the text does
 * not cover, two scopes under one name, an empty title, line or button. A test holds every
 * preset to it.
 */
export function consentFrameProblems(notice: ConsentNotice): string[] {
  if (!notice.frame || !notice.scopeNames) {
    return notice.frame || notice.scopeNames ? ['frame and scopeNames come together'] : [];
  }
  const names = notice.scopeNames;
  const frame = notice.frame;
  const named = notice.writeScopes.map((s) => names[s]?.trim()).filter((n): n is string => !!n);
  return [
    ...notice.writeScopes.filter((s) => !names[s]?.trim()).map((s) => `no readable name for ${s}`),
    ...Object.keys(names).filter((s) => !notice.writeScopes.includes(s)).map((s) => `a name for ${s}, which is no write scope of this text`),
    ...(new Set(named).size === named.length ? [] : ['two write scopes share a name']),
    ...(['title', 'scopesIntro', 'scopesNote', 'button'] as const)
      .filter((field) => !frame[field].trim())
      .map((field) => `the frame's ${field} is empty`),
  ];
}

/** Whether a preset has any customer text, its own or a wider one: a link to it that no text
 *  covers is refused, never sent without a page. */
export function presetHasConsentText(preset: OAuthPreset): boolean {
  return preset.consentNotice !== undefined || (preset.wideConsentNotices?.length ?? 0) > 0;
}

/**
 * The customer text a link that asks for `scopes` is shown: the preset's own text when it names
 * every write scope the link asks for, else the first wider text that names them all. Undefined
 * when the preset has no own text, or when the write scopes the link asks for are split over texts
 * so that none names them all: such a link must not be handed out, since no page could show what
 * it asks for. A write scope is one a text names; a scope no text names is not seen as one, and
 * the register test holds that every write scope of a preset with a text is named by one. A
 * preset with wider texts but no own text gets undefined too, and is refused like a split one
 * ({@link presetHasConsentText}).
 */
export function presetConsentNotice(preset: OAuthPreset, scopes: readonly string[]): ConsentNotice | undefined {
  const base = preset.consentNotice;
  if (base === undefined) return undefined;
  const wide = preset.wideConsentNotices ?? [];
  const writes = new Set([base, ...wide].flatMap((n) => n.writeScopes));
  const asked = scopes.filter((s) => writes.has(s));
  return [base, ...wide].find((n) => asked.every((s) => n.writeScopes.includes(s)));
}

/** One value a preset needs from the profile, e.g. Shopify's shop name. */
export interface OAuthPresetParam {
  /** Field name inside `auth.oauth.preset_params`. */
  readonly name: string;
  /**
   * What the value may look like. Anchored on both ends, because an unanchored
   * pattern accepts a prefix — and a host built from `evil.com#` + a matching
   * tail is a different site than the one the pattern describes.
   */
  readonly pattern: RegExp;
  /** Said to the user when the value is missing or refused. */
  readonly describe: string;
  /**
   * The provider reads the value without regard to case. Saving a profile then writes it in
   * lower case, so a name typed as the person sees it is kept rather than refused. The
   * derivation still refuses anything `pattern` does not match.
   */
  readonly caseInsensitive?: true;
}

/**
 * `params` with each value its preset reads without regard to case in lower case. Other names and
 * values are returned as they are; the derivation decides whether they are acceptable.
 */
export function normalizedPresetParams<T extends Readonly<Record<string, unknown>>>(preset: OAuthPreset, params: T): T {
  const out: Record<string, unknown> = { ...params };
  for (const spec of preset.params) {
    const value = out[spec.name];
    // ASCII only: `toLowerCase` maps some non-ASCII letters onto ASCII ones (the Kelvin sign onto
    // `k`), which would turn a value the pattern refuses into one it accepts.
    if (spec.caseInsensitive === true && typeof value === 'string') out[spec.name] = value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  }
  return out as T;
}

/**
 * How the provider's host is decided. Two shapes, both anchored in code:
 * a constant, or a template with exactly ONE parameter substituted into it.
 */
export type OAuthPresetHost =
  | { readonly kind: 'constant'; readonly host: string }
  | {
    readonly kind: 'template';
    /** Name of the parameter substituted for `{param}` in `template`. */
    readonly param: string;
    /** e.g. `{shop}.myshopify.com` — one placeholder, nothing else variable. */
    readonly template: string;
  };

export interface OAuthPreset {
  readonly id: string;
  /** Shown to the user and the model; never parsed. */
  readonly label: string;
  readonly host: OAuthPresetHost;
  /**
   * The hosts of the provider's API, where its accounts are read and written. A profile on one
   * of them that does not go through this preset is refused when it is saved, and its writes are
   * refused (`presetNotFollowed`): the customer text and the write gate are the preset's, and a
   * profile with a pasted token would write to the same account past both. Required, so a
   * provider added later names its hosts or names none.
   */
  readonly apiHosts: readonly string[];
  /**
   * Paths on an {@link apiHosts} host where the provider takes a read as a `POST` (a search whose
   * criteria go in the body), as `normalizeWritePath` gives them. A `POST` there counts as a read
   * only as the http tool holds it (`presetReadPost`): the path exactly as listed, the method as
   * written and no override, a JSON body. Every other `POST` on the host stays a write.
   */
  readonly readPosts?: readonly string[];
  /**
   * The body a search on {@link readPosts} takes, in the provider's words and with its own
   * example, for the profile view a model reads before it calls the API. Only with `readPosts`.
   */
  readonly readPostBody?: string;
  /**
   * The provider's API runs on the host the preset derives, one per account (Shopify: the
   * store's `{shop}.myshopify.com`), so every host the template can build is an API host of the
   * provider, and a profile's `base_url` has to be the host its own parameter derives
   * ({@link presetStoreHost}). Only for a `template` host. The store hosts are not in `apiHosts`:
   * `presetNotFollowed` claims them only when asked to (`storesClaimed`), which the engine does
   * while the store exchange is switched on. While Shopify is closed, a profile on a store gets
   * the closed text, not a pointer to a preset that cannot connect.
   */
  readonly apiOnDerivedHost?: true;
  /**
   * The path every request carrying the token has to start with, on the store host
   * ({@link apiOnDerivedHost}). Shopify serves more than its Admin API there: `/apps/…` is passed on
   * to a third party's app server, so the token goes to `/admin/` only. Read for a provider on
   * its derived host.
   */
  readonly apiPathPrefix?: string;
  /** Path on the derived host, leading slash included. */
  readonly authorizePath: string;
  readonly tokenPath: string;
  readonly params: readonly OAuthPresetParam[];
  /**
   * Scopes every authorization through this preset asks for, whatever the profile says —
   * e.g. the one a provider needs before it issues a refresh token.
   */
  readonly requiredScopes: readonly string[];
  /**
   * The OpenID Connect issuer of the provider, for a preset whose token endpoint answers with an
   * `id_token`. Set, the connect callback reads the account the person signed in with from that
   * token (`oauth-account.ts`), and only when the token names this issuer. Absent: the account
   * comes from somewhere else or is not known.
   */
  readonly oidcIssuer?: string;
  /**
   * The scopes a profile may add, as an enumerated allowlist. Anything not named here or in
   * `requiredScopes` is refused, including a scope the provider introduces later: a profile is
   * written by the agent, so this list, not the profile, is the limit of what can be asked for.
   */
  readonly allowedScopes: readonly string[];
  /**
   * Scopes a profile must name alongside others: when it names any scope in `when`, it must
   * also name one of `oneOf`. A profile that does not is refused when it is saved, with `why`.
   */
  readonly scopeNeeds?: readonly { readonly when: readonly string[]; readonly oneOf: readonly string[]; readonly why: string }[];
  /**
   * A customer text the person reads before being sent to the provider, when the link asks for
   * any of `writeScopes` and for no write scope only a wider text names ({@link wideConsentNotices}
   * then). It is binding, so it is shown from here, as approved, and nowhere
   * else: on a page of the connect route, which sends the person on only after they confirm it
   * there (`server/http-api.ts`). Not in the answer to the model, because the model retells.
   */
  readonly consentNotice?: ConsentNotice;
  /**
   * Wider customer texts, each for a link that asks for a write scope `consentNotice` does not
   * name. A link is shown the first of them whose `writeScopes` hold every write scope it asks for
   * ({@link presetConsentNotice}); a link that asks only for scopes of `consentNotice` is shown that
   * one, so a connection confirmed under it keeps its version. Each is binding like `consentNotice`.
   */
  readonly wideConsentNotices?: readonly ConsentNotice[];
  // The four fields below describe how a provider wants its requests shaped.
  /**
   * How the scopes are to be joined on the authorize link. Absent: a space, as OAuth 2.0 says
   * and as bexio takes them; a provider that documents commas says so here. Read through
   * {@link presetScopeParam}.
   */
  readonly scopeSeparator?: ' ' | ',';
  /**
   * The header the provider reads the access token from, carrying the bare token. Absent:
   * `Authorization: Bearer`. A preset profile cannot choose a header itself: one that names its
   * own `auth.header_name` gets no token attached (`attachEngineManagedAuth` in `http.ts`), so a
   * save cannot point the token at another header. Read through {@link presetTokenHeaderName}.
   */
  readonly tokenHeaderName?: string;
  /**
   * The body of every request to the token endpoint: the code exchange and each refresh.
   * Absent: whatever the profile says, `form` unless it says `json`, as for a profile without a
   * preset. Set by the preset, it wins over the profile: what the provider's token endpoint
   * accepts is a fact about the provider, and the profile is written by the model. Read through
   * {@link presetTokenBodyFormat}.
   */
  readonly tokenBodyFormat?: 'form' | 'json';
  /**
   * A parameter the code exchange adds to ask the provider for a token that expires and comes with
   * a refresh token. Absent: none. Shopify takes `expiring=1` and requires it of every app created
   * from 2026-12-01; an older app takes it as an opt-in. Whether the token expires is read from the
   * answer, never from this field. Read through {@link codeExchangeExtraParams}.
   */
  readonly expiringParam?: { readonly name: string; readonly value: string };
  /**
   * A check the callback runs on the provider's redirect before it exchanges the code, on top
   * of the state cookie every preset already has. Absent: none. `shopify-hmac` is
   * {@link ./oauth-callback-hmac.ts}.
   */
  readonly callbackVerification?: 'shopify-hmac';
  /**
   * The provider grants exactly what the link asks for, or less, unless the app at the provider
   * holds more: a grant beyond the ask is then worth saying on the callback page. Absent for a
   * provider that adds scopes of its own to every answer (an identity provider's defaults), where
   * the comparison would say so on every connect.
   */
  readonly compareGrantedScope?: true;
  /**
   * The provider's API version the engine's own requests name, where the provider versions its
   * API in the path. Absent: none. A provider that answers an unknown version with another one
   * (Shopify falls forward to the oldest supported) makes this a pin, not a default.
   */
  readonly adminApiVersion?: string;
}

/** The scope parameter of the authorize link: the scopes, joined the way the preset says. */
export function presetScopeParam(preset: OAuthPreset, scopes: readonly string[]): string {
  return scopes.join(preset.scopeSeparator ?? ' ');
}

/**
 * The header the preset puts the bare token in, or `undefined` for `Authorization: Bearer`.
 */
export function presetTokenHeaderName(preset: OAuthPreset): string | undefined {
  return preset.tokenHeaderName;
}

/**
 * The body format of a request to the preset's token endpoint. The preset's own value first,
 * then the profile's, then `form`; for a preset that sets none this is exactly what a profile
 * without a preset gets.
 */
export function presetTokenBodyFormat(preset: OAuthPreset, profileFormat: 'form' | 'json' | undefined): 'form' | 'json' {
  return preset.tokenBodyFormat ?? profileFormat ?? 'form';
}

/**
 * What the code exchange adds to the standard parameters for this preset: the ask for an expiring
 * token, unless the profile already holds a connection whose token does not expire. That
 * connection keeps the exchange it was made with, also when it is connected again; moving it to
 * expiring tokens is a step of its own, not a side effect of a reconnect.
 */
export function codeExchangeExtraParams(
  preset: OAuthPreset | undefined,
  held: { readonly hasAccessToken: boolean; readonly expiringHeld: boolean },
): Record<string, string> {
  const ask = preset?.expiringParam;
  if (ask === undefined) return {};
  if (held.hasAccessToken && !held.expiringHeld) return {};
  return { [ask.name]: ask.value };
}

/**
 * What a caller may ask of the register: two questions, no answers written back.
 *
 * NOT a `ReadonlyMap`. That type is a compile-time promise over a runtime `Map`,
 * and one cast re-opens it — `(OAUTH_PRESETS as Map<string, OAuthPreset>).set(…)`
 * would have added a provider at runtime, from any module, with the type system
 * satisfied. The backing map stays private here, and the only way to a different
 * register is to pass one, which is what the tests do.
 */
export interface PresetRegister {
  get(id: string): OAuthPreset | undefined;
  ids(): string[];
}

/**
 * The register itself.
 *
 * An entry is a statement about which sites we send users to, and that is a
 * product decision, not a build one: nothing here can be connected that nobody
 * has vouched for. Each entry names its source.
 */
const REGISTER_ENTRIES: readonly OAuthPreset[] = Object.freeze<OAuthPreset[]>([
  {
    // Decided 2026-10-05 as the first provider. Endpoints from bexio's OpenID discovery
    // document (https://auth.bexio.com/realms/bexio/.well-known/openid-configuration, read
    // 2026-10-05): issuer https://auth.bexio.com/realms/bexio, PKCE S256 supported.
    id: 'bexio',
    label: 'bexio',
    host: { kind: 'constant', host: 'auth.bexio.com' },
    apiHosts: ['api.bexio.com'],
    // bexio's searches take their criteria as a POST body (docs.bexio.com: "Search contacts",
    // "Search articles", "Search quotes", "Search invoices") and change nothing.
    readPosts: ['/2.0/contact/search', '/2.0/article/search', '/2.0/kb_offer/search', '/2.0/kb_invoice/search'],
    // docs.bexio.com, "API basics" → "Search" (read 2027-01-02): the criteria are a top-level
    // JSON array, "like" when a criteria is left out; the example is bexio's own.
    readPostBody:
      'the JSON array of criteria itself, as the whole body, e.g. [{"field":"name_1","value":"Meyer","criteria":"="},{"field":"nr","value":10,"criteria":">"}]; not an object around it such as {"filters":[...]} or {"search":[...]}. Without a criteria bexio uses "like".',
    authorizePath: '/realms/bexio/protocol/openid-connect/auth',
    tokenPath: '/realms/bexio/protocol/openid-connect/token',
    // `issuer` of the same discovery document (read again 2026-10-20).
    oidcIssuer: 'https://auth.bexio.com/realms/bexio',
    params: [],
    // bexio issues a refresh token only for `offline_access`; without it the access token
    // cannot be renewed. `openid` is the protocol scope of its OpenID Connect endpoint.
    requiredScopes: ['openid', 'offline_access'],
    // Read access to business records, and only scopes the discovery document lists. Five
    // write scopes, for contacts, notes, tasks, offers and invoices, and no others. Accounting,
    // bank and payroll stay out entirely, reading included (bills, expenses, bank accounts,
    // payments, transactions, and the file archive, where their documents can lie): the customer text below says lynox does not ask for them, and a
    // test holds this list to it. A scope is asked for only when the profile names it
    // (`presetScopeRequest`), so a profile that names none stays read-only. A write to the
    // account is asked on its own (`http_request`), and no contract grants one, because one of
    // these scopes covers creating, changing, cancelling, booking a payment, issuing and sending
    // alike. That list is our reading: bexio documents each of these five scopes as "Write
    // access to <resource>", with read access to the same resource granted along (docs.bexio.com,
    // API Scopes, read 2026-10-21), and does not say what a write scope leaves out, deleting
    // included. The exception is a bulk run in one of its measured forms, which the person approves
    // as a whole before it starts (`bulk-external.ts`).
    allowedScopes: [
      'email', 'profile',
      'contact_show', 'lead_show', 'note_show', 'task_show', 'project_show', 'article_show',
      'kb_offer_show', 'kb_order_show', 'kb_delivery_show', 'kb_invoice_show', 'kb_credit_voucher_show',
      'kb_article_order_show',
      'contact_edit', 'note_edit', 'task_edit', 'kb_offer_edit', 'kb_invoice_edit',
    ],
    // The question before a write names the contact it concerns (`preset-write-context.ts`),
    // and reading a contact takes a contact scope: a write scope grants reading only its own
    // resource (bexio's scope documentation).
    scopeNeeds: [{
      when: ['note_edit', 'task_edit', 'kb_offer_edit', 'kb_invoice_edit'],
      oneOf: ['contact_show', 'contact_edit'],
      why: 'the question before each write names the contact it concerns, and reading a contact needs one of these',
    }],
    // Customer text, approved 2026-11-03. A change to a word needs a new approval; the test that
    // holds this text byte for byte is the reminder.
    consentNotice: {
      lang: 'de',
      writeScopes: ['contact_edit', 'note_edit', 'task_edit', 'kb_offer_edit', 'kb_invoice_edit'],
      paragraphs: [
        'lynox kann in bexio Kontakte, Notizen, Aufgaben, Offerten und Rechnungen anlegen und ändern, wenn du es beim Verbinden erlaubst. Ohne deine Erlaubnis liest lynox nur. Jeden Schreibschritt zeigt lynox vorher der Person, für die es gerade arbeitet, mit allem, was lynox an bexio schickt. Das kann auch jemand sein, dem der Inhaber dieser lynox-Instanz Zugang gegeben hat. Der Schritt geschieht erst nach einem Ja dieser Person oder des Inhabers; das Ja einer Person mit Zugang gilt für diese Verbindung, und lynox protokolliert jede solche Anfrage. Ohne ein solches Ja schreibt lynox nicht in bexio, auch nicht in einem geplanten Ablauf: Dort wartet der Schritt auf die Antwort, und kommt keine, unterbleibt er. Das gilt auch, wenn lynox eine Zahlung auf einer Rechnung erfasst oder eine Rechnung storniert.',
        'Die eine Ausnahme ist ein Massenlauf: Vorher zeigt lynox die Liste aller Änderungen, und der Inhaber bestätigt den Lauf. Danach schreibt lynox die bestätigten Änderungen, ohne bei jeder einzeln zu fragen. Ein Massenlauf ändert nur, was in dieser Liste steht.',
        'Für Buchhaltung, Bank und Lohn fragt lynox bei bexio keine Rechte an. Welche Rechte der Zugang am Ende erhält, legt bexio fest. Gewährt bexio mehr, als lynox anfragt, gilt auch dafür: kein Schreibschritt ohne Ja, ausser im Massenlauf wie oben.',
      ],
      // The page around the text, approved 2026-10-21 (reviewed first), its line under the list
      // 2026-11-03, under the same
      // rule: a changed word needs a new approval. The names follow bexio's own breadth, which
      // documents each of these scopes as write access to its resource and does not say what
      // that leaves out, so the line under the list says what it covers.
      frame: {
        title: 'Schreibrechte für bexio bestätigen',
        scopesIntro: 'lynox fragt bei bexio diese Schreibrechte an:',
        scopesNote: 'Ein Schreibzugriff gilt bei bexio für den ganzen Bereich, also etwa anlegen, ändern und löschen, bei Offerten und Rechnungen auch ausstellen, verschicken und stornieren. Ein Massenlauf ändert nur, was in seiner Liste steht. Jeder andere Schreibschritt geschieht erst nach einem Ja.',
        button: 'Zustimmen und weiter zu bexio',
        afterButton: 'Willst du nicht zustimmen, schliess diese Seite. Dann bekommt lynox keine neuen Rechte in bexio.',
      },
      scopeNames: {
        contact_edit: 'Kontakte: Schreibzugriff',
        note_edit: 'Notizen: Schreibzugriff',
        task_edit: 'Aufgaben: Schreibzugriff',
        kb_offer_edit: 'Offerten: Schreibzugriff',
        kb_invoice_edit: 'Rechnungen: Schreibzugriff',
      },
    },
  },
  {
    // An app the merchant creates in their store's organisation, authorised through lynox's
    // connect link (PRD shopify-preset, revision 9). Paths, comma-separated scopes, the token
    // header and the form-encoded exchange from shopify.dev's authorization-code grant and
    // access-scopes pages, read 2026-10-09 and 2026-10-18. `expiring=1` from shopify.dev's
    // changelog of 2026-11-19: an app created from 2026-12-01 gets only expiring offline tokens
    // (one hour, with a refresh token for 90 days); an older one may opt in.
    id: 'shopify',
    label: 'Shopify',
    host: { kind: 'template', param: 'shop', template: '{shop}.myshopify.com' },
    apiHosts: [],
    apiOnDerivedHost: true,
    apiPathPrefix: '/admin/',
    authorizePath: '/admin/oauth/authorize',
    tokenPath: '/admin/oauth/access_token',
    expiringParam: { name: 'expiring', value: '1' },
    // The store's subdomain, as Shopify names it: lower-case letters, digits and hyphens, not
    // starting with a hyphen, at most 63 of them (one DNS label). Shopify itself admits upper
    // case; the boundary does not.
    params: [{ name: 'shop', pattern: /^[a-z0-9][a-z0-9-]{0,62}$/, describe: 'the store\'s myshopify.com subdomain, e.g. "my-store" for my-store.myshopify.com, in lower case', caseInsensitive: true }],
    requiredScopes: [],
    // `read_all_orders` stays out: Shopify grants it only on request. Two write scopes:
    // `write_products`, and `write_files` for the bulk image form (`fileUpdate`, alt texts only,
    // `shopify-graphql.ts`). A bulk run writes only through the engine's own write documents, and
    // Shopify grants a write only to the token, so the scope sits on the connection. Each is
    // asked for only when the profile names it. `write_themes` stays out: it reaches theme code
    // (Liquid and scripts in the storefront), a different class of access.
    // `write_translations` (with `read_translations` and `read_locales`, `scopeNeeds`) for the
    // product translation form: asked for only when the profile names it, and then shown the wider
    // customer text below, never the product one.
    allowedScopes: ['read_products', 'read_orders', 'read_customers', 'read_inventory', 'read_fulfillments', 'write_products', 'write_files', 'write_translations', 'read_translations', 'read_locales'],
    // A translation run reads the text it translates and the store's languages before it writes
    // (`translationWriteAccess` asks for all three scopes).
    scopeNeeds: [
      { when: ['write_translations'], oneOf: ['read_translations'], why: 'a translation run reads the translations it replaces' },
      { when: ['write_translations'], oneOf: ['read_locales'], why: 'a translation run reads which languages the store has' },
    ],
    // Customer text. A change to a word needs a new approval; the test that holds this text byte
    // for byte is the reminder. Shown before every link that asks for a write scope this text names
    // and none beyond it (those get the wider text below), a new connection's or a reconnect's.
    // The second paragraph names no fields: a bulk run changes what its approved list holds, in
    // any of its forms. The third says that the app, not the
    // request, decides what the token holds (Shopify grants the app's configured scopes).
    // The breadth of `write_files` under the list from shopify.dev, read 2026-11-10: the `File`
    // interface and the objects that implement it (`GenericFile`, `MediaImage`, `Video`,
    // `Model3d`), the `files` query and the file mutations (access-scopes); `fileUpdate` can
    // replace a file's content while keeping its URL (mutations/fileUpdate).
    consentNotice: {
      lang: 'de',
      writeScopes: ['write_products', 'write_files'],
      paragraphs: [
        'lynox kann in deinem Shopify-Store Produkte ändern, wenn du es beim Verbinden erlaubst. Ohne deine Erlaubnis liest lynox nur. Jeden Schreibschritt zeigt lynox vorher der Person, für die es gerade arbeitet, mit allem, was lynox an Shopify schickt. Das kann auch jemand sein, dem der Inhaber dieser lynox-Instanz Zugang gegeben hat. Der Schritt geschieht erst nach einem Ja dieser Person oder des Inhabers; das Ja einer Person mit Zugang gilt für diese Verbindung, und lynox protokolliert jede solche Anfrage. Ohne ein solches Ja schreibt lynox nicht in Shopify, auch nicht in einem geplanten Ablauf: Dort wartet der Schritt auf die Antwort, und kommt keine, unterbleibt er.',
        'Die eine Ausnahme ist ein Massenlauf: Vorher zeigt lynox die Liste aller Änderungen, und der Inhaber bestätigt den Lauf. Danach schreibt lynox die bestätigten Änderungen, ohne bei jeder einzeln zu fragen. Ein Massenlauf ändert nur, was in dieser Liste steht.',
        'Für Bestellungen, Kunden, Lagerbestand und Versand fragt lynox bei Shopify keine Schreibrechte an. Welche Rechte der Zugang am Ende erhält, legt die App in deinem Shopify fest. Gewährt sie mehr, als lynox anfragt, gilt auch dafür: kein Schreibschritt ohne Ja, ausser im Massenlauf wie oben.',
      ],
      // The breadth under the list from shopify.dev, read 2026-10-28: write_products covers
      // Product, ProductVariant and Collection (access-scopes); productCreate, productDelete,
      // collectionCreate and productVariantsBulkUpdate, whose input carries the price, require it.
      frame: {
        title: 'Schreibrechte für Shopify bestätigen',
        scopesIntro: 'lynox fragt bei Shopify diese Schreibrechte an:',
        scopesNote: 'Ein Schreibzugriff auf Produkte gilt bei Shopify für alle Produkte und Kollektionen, also etwa anlegen, ändern und löschen, auch Preise und Varianten. Ein Schreibzugriff auf Dateien gilt für alle Dateien des Stores, also Bilder, Videos, 3D-Modelle und andere Dateien, etwa hochladen, ersetzen, umbenennen, Alt-Texte ändern und löschen. Ein Massenlauf ändert nur, was in seiner Liste steht. Jeder andere Schreibschritt geschieht erst nach einem Ja.',
        button: 'Zustimmen und weiter zu Shopify',
        afterButton: 'Willst du nicht zustimmen, schliess diese Seite. Dann bekommt lynox keine neuen Rechte in Shopify.',
      },
      scopeNames: {
        write_products: 'Produkte: Schreibzugriff',
        write_files: 'Dateien: Schreibzugriff',
      },
    },
    // The wider text, for a link that asks for `write_translations` (approved 2026-12-15 as one
    // text: the first sentence of the first paragraph, one more passage in `scopesNote` and one
    // more name; the rest is the product text, word for word). The breadth under shopify.dev, read
    // 2026-12-11 and 2026-12-15: `write_translations` covers Translation and TranslatableResource
    // for every translatable resource type of the store, and `translationsRegister` also takes a
    // text in the store's default language for the buyers of one market (`marketId`).
    wideConsentNotices: [{
      lang: 'de',
      writeScopes: ['write_products', 'write_files', 'write_translations'],
      paragraphs: [
        'lynox kann in deinem Shopify-Store Produkte und Übersetzungen ändern, wenn du es beim Verbinden erlaubst. Ohne deine Erlaubnis liest lynox nur. Jeden Schreibschritt zeigt lynox vorher der Person, für die es gerade arbeitet, mit allem, was lynox an Shopify schickt. Das kann auch jemand sein, dem der Inhaber dieser lynox-Instanz Zugang gegeben hat. Der Schritt geschieht erst nach einem Ja dieser Person oder des Inhabers; das Ja einer Person mit Zugang gilt für diese Verbindung, und lynox protokolliert jede solche Anfrage. Ohne ein solches Ja schreibt lynox nicht in Shopify, auch nicht in einem geplanten Ablauf: Dort wartet der Schritt auf die Antwort, und kommt keine, unterbleibt er.',
        'Die eine Ausnahme ist ein Massenlauf: Vorher zeigt lynox die Liste aller Änderungen, und der Inhaber bestätigt den Lauf. Danach schreibt lynox die bestätigten Änderungen, ohne bei jeder einzeln zu fragen. Ein Massenlauf ändert nur, was in dieser Liste steht.',
        'Für Bestellungen, Kunden, Lagerbestand und Versand fragt lynox bei Shopify keine Schreibrechte an. Welche Rechte der Zugang am Ende erhält, legt die App in deinem Shopify fest. Gewährt sie mehr, als lynox anfragt, gilt auch dafür: kein Schreibschritt ohne Ja, ausser im Massenlauf wie oben.',
      ],
      frame: {
        title: 'Schreibrechte für Shopify bestätigen',
        scopesIntro: 'lynox fragt bei Shopify diese Schreibrechte an:',
        scopesNote: 'Ein Schreibzugriff auf Produkte gilt bei Shopify für alle Produkte und Kollektionen, also etwa anlegen, ändern und löschen, auch Preise und Varianten. Ein Schreibzugriff auf Dateien gilt für alle Dateien des Stores, also Bilder, Videos, 3D-Modelle und andere Dateien, etwa hochladen, ersetzen, umbenennen, Alt-Texte ändern und löschen. Ein Schreibzugriff auf Übersetzungen gilt für alle Übersetzungen des Stores, also etwa anlegen, ändern und löschen. Das betrifft nicht nur Produkte und Kollektionen, sondern auch Seiten, Blogbeiträge, Navigation, Richtlinien, E-Mail-Vorlagen und Theme-Texte. Dazu gehören auch Texte nur für Käufer eines bestimmten Marktes, selbst in der Hauptsprache des Stores. Ist seine Sprache im Shop veröffentlicht, ist ein geschriebener Text sofort live. Ein Massenlauf ändert nur, was in seiner Liste steht. Jeder andere Schreibschritt geschieht erst nach einem Ja.',
        button: 'Zustimmen und weiter zu Shopify',
        afterButton: 'Willst du nicht zustimmen, schliess diese Seite. Dann bekommt lynox keine neuen Rechte in Shopify.',
      },
      scopeNames: {
        write_products: 'Produkte: Schreibzugriff',
        write_files: 'Dateien: Schreibzugriff',
        write_translations: 'Übersetzungen: Schreibzugriff',
      },
    }],
    scopeSeparator: ',',
    tokenHeaderName: 'X-Shopify-Access-Token',
    tokenBodyFormat: 'form',
    callbackVerification: 'shopify-hmac',
    compareGrantedScope: true,
    // "Latest stable" on shopify.dev when read on 2026-10-13, supported until 2027-10-16. The
    // bulk run's GraphQL reads name it (`shopify-graphql.ts`); moving it is a reviewed change.
    adminApiVersion: '2026-10',
  },
]);
const BACKING = new Map(REGISTER_ENTRIES.map((p) => [p.id, Object.freeze(p)] as const));

export const OAUTH_PRESETS: PresetRegister = Object.freeze({
  get: (id: string): OAuthPreset | undefined => BACKING.get(id),
  ids: (): string[] => [...BACKING.keys()].sort(),
});

/** What a derivation refused, in a form the caller can turn into a message. */
/**
 * Why there are FOUR of these and not three: `bad-preset` names a defect in a
 * compiled preset, and it is a different failure from a profile whose value was
 * refused — different author, different way out, different sentence. While both
 * arrived as `bad-param` carrying a synthesised pseudo-parameter, every consumer
 * turned them into the same advice, and for a preset whose path lacks a leading
 * slash that advice read "set auth.oauth.preset_params.path" — a field that does
 * not exist, about a defect the operator cannot fix. A union member costs a
 * branch; a pseudo-parameter costs a sentence that cannot be followed.
 */
export type PresetDerivationError =
  | { readonly kind: 'unknown-preset'; readonly presetId: string }
  | { readonly kind: 'missing-param'; readonly param: OAuthPresetParam }
  | { readonly kind: 'bad-param'; readonly param: OAuthPresetParam; readonly value: string }
  | { readonly kind: 'bad-preset'; readonly detail: string };

export interface PresetEndpoints {
  readonly host: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
}

/**
 * Derive the two URLs from the register — at every use, not once at save time.
 *
 * A profile can enter the store without passing a save (the boot load, a JSON
 * dropped into the apis directory, a migration), so a check that only runs on
 * save is not a boundary. The redirect flow and `fetch_token` both derive the
 * token endpoint here for a preset profile; its stored `token_url` is display
 * only.
 */
export function derivePresetEndpoints(
  presetId: string,
  params: Readonly<Record<string, unknown>> | undefined,
  register: PresetRegister = OAUTH_PRESETS,
): PresetEndpoints | PresetDerivationError {
  const preset = register.get(presetId);
  if (!preset) return { kind: 'unknown-preset', presetId };

  const values = new Map<string, string>();
  for (const spec of preset.params) {
    const raw: unknown = params?.[spec.name];
    // An empty string is missing, whatever the pattern would make of it: a
    // preset whose pattern happens to accept `''` must not build a host from
    // nothing.
    if (typeof raw !== 'string' || raw === '') return { kind: 'missing-param', param: spec };
    // Anchored here as well as in the pattern: a preset author who forgets the
    // anchors should not be able to widen the host by accident. The flags come
    // along — `u` and `v` change what the source MEANS, so re-compiling without
    // them is a different pattern — minus the stateful ones, which would make
    // `test` depend on how often it has been called.
    const flags = spec.pattern.flags.replace(/[gy]/g, '');
    let anchored: RegExp;
    try {
      anchored = new RegExp(`^(?:${spec.pattern.source})$`, flags);
    } catch {
      // A source that only compiles under its own flags, or a `v`-mode set the
      // wrapper breaks: refuse rather than throw, because every caller here is
      // promised a refusal and one of them is a route.
      return { kind: 'bad-param', param: spec, value: raw };
    }
    if (!anchored.test(raw)) return { kind: 'bad-param', param: spec, value: raw };
    values.set(spec.name, raw);
  }

  let host: string;
  if (preset.host.kind === 'constant') {
    host = preset.host.host;
  } else {
    // The substituted parameter has to be one the preset DECLARED, or the
    // template's placeholder stays unfilled and the host ends up with an empty
    // label — `.shops.example.com`, which a URL parser still accepts. Found by
    // mutating the `?? ''` that used to paper over it.
    const value = values.get(preset.host.param);
    if (value === undefined) {
      return { kind: 'bad-preset', detail: `its host template names the parameter "${preset.host.param}", which the preset does not declare` };
    }
    // A function replacement, not a string: `String.replace` scans a replacement
    // STRING for `$&`, `$'` and friends, so a parameter value carrying them would
    // splice parts of the template back into the host. The pattern would have to
    // allow `$` for that, which no sane preset does — but the preset author is the
    // one who decides that, and this is the line that would pay for it.
    host = preset.host.template.replace(`{${preset.host.param}}`, () => value);
  }

  // The derived host goes through the URL parser, so a template that somehow
  // produced a userinfo, a port or a path is caught here rather than trusted.
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    return { kind: 'bad-preset', detail: 'the host it builds is not a valid host name' };
  }
  if (parsed.hostname !== host || parsed.username !== '' || parsed.password !== '') {
    return { kind: 'bad-preset', detail: 'the host it builds is not the host a URL parser reads back from it' };
  }
  // The FQDN root dot, refused separately because the identity check above
  // cannot see it. Every other odd spelling of a host dies there by being
  // NORMALISED — `127.1`, `2130706433`, `0177.0.0.1`, `LOCALHOST` and
  // `127.0.0.1.` all come back from the parser as something else, so they no
  // longer equal what went in. A trailing dot on a NAME is the exception: the
  // parser preserves `localhost.` and `shop.local.` byte for byte, and every
  // predicate downstream compares strings — `=== 'localhost'` misses it,
  // `/\.local$/` misses it. One spelling, one boundary, refused where the
  // others already die.
  if (host.endsWith('.')) {
    return { kind: 'bad-preset', detail: 'the host it builds ends in a root dot, which every check downstream reads as a different host' };
  }

  // The paths are appended and the result parsed AGAIN, so `host` is read off the
  // URL the user will actually be sent to rather than off the string that went
  // into it. A path CAN move the host, and the first measurement of this said it
  // could not — because it only tried shapes with a leading slash. Without one,
  // the appended text merges into the authority: `@evil.example/x` parses with
  // hostname `evil.example`, and `:8080@evil.example/x` does the same. So both
  // halves stay: the leading slash is required below, and the assembled URL is
  // re-parsed here, because a preset author is the one writing these strings.
  // A path that does not start with `/` is not a path — it joins the authority.
  if (!preset.authorizePath.startsWith('/') || !preset.tokenPath.startsWith('/')) {
    return { kind: 'bad-preset', detail: 'one of its paths does not start with a slash, so it would merge into the host instead of following it' };
  }
  const authorizeUrl = `https://${parsed.hostname}${preset.authorizePath}`;
  const tokenUrl = `https://${parsed.hostname}${preset.tokenPath}`;
  let authorizeParsed: URL;
  try {
    authorizeParsed = new URL(authorizeUrl);
  } catch {
    return { kind: 'bad-preset', detail: 'the authorize address it builds is not a valid URL' };
  }
  // No comparison against `parsed.hostname` here, and that is deliberate: with
  // the leading slash required above, the authority is already committed and the
  // two can no longer differ — a comparison would be a branch that cannot fire,
  // which is worse than no branch because it reads as a guard. The re-parse stays
  // because `host` should be read off the URL that is handed out.
  return {
    host: authorizeParsed.hostname,
    authorizeUrl,
    tokenUrl,
  };
}

/**
 * What a profile may write in `auth.oauth.preset_id`, as ONE definition.
 *
 * It lives here rather than beside the validator that enforces it, because two
 * places need to agree and a second copy is not an agreement: a test asserting
 * that every shipped id matches its own copy of this pattern stays green while
 * the validator tightens underneath it — and then every profile naming that
 * provider becomes unsaveable, which is the failure the test was written for.
 *
 * It also does a second job that is easy to lose: it refuses a vault reference
 * without mentioning one. A reference needs `secret:` followed by an uppercase
 * letter, and this class admits neither a colon nor an uppercase letter, so
 * loosening it reopens that hole silently. Two tests hold the line.
 */
export const PRESET_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** The scopes to ask for, or the ones that are not allowed. */
export type PresetScopeResult =
  | { readonly scopes: readonly string[] }
  | { readonly refused: readonly string[] };

/**
 * The scopes an authorization through `preset` asks for: its required scopes, plus what the
 * profile names (`auth.oauth.scope`, space-separated). A named scope that is in neither of the
 * preset's two lists refuses the whole request rather than being dropped, so a profile cannot
 * hold a scope it will never get without being told. Used for the authorize link and for the
 * refresh, so both ask for the same set.
 */
export function presetScopeRequest(preset: OAuthPreset, profileScope: string | undefined): PresetScopeResult {
  const asked = (profileScope ?? '').split(/\s+/).filter((s) => s !== '');
  const refused = asked.filter((s) => !preset.requiredScopes.includes(s) && !preset.allowedScopes.includes(s));
  if (refused.length > 0) return { refused: [...new Set(refused)] };
  return { scopes: [...new Set([...preset.requiredScopes, ...asked])] };
}

/**
 * The first need of `preset` that the profile's scope leaves unmet, as a sentence for the
 * person saving it, or `null` when every need is met.
 */
export function presetScopeNeedUnmet(preset: OAuthPreset, profileScope: string | undefined): string | null {
  const asked = new Set((profileScope ?? '').split(/\s+/).filter((s) => s !== ''));
  for (const need of preset.scopeNeeds ?? []) {
    const named = need.when.filter((s) => asked.has(s));
    if (named.length > 0 && !need.oneOf.some((s) => asked.has(s))) {
      return `${named.join(', ')} needs ${need.oneOf.join(' or ')} as well: ${need.why}.`;
    }
  }
  return null;
}

/**
 * The built-in provider a profile goes through: its `auth.oauth.preset_id`, when `auth.type` is
 * oauth2 and the register knows that id. Undefined otherwise — a static-credential profile that
 * still carries a `preset_id` from an earlier shape goes through no provider, and an id this
 * engine does not know names none. The one answer to "which built-in preset does this profile
 * have", asked by the save path (`api_setup`), the renewal gate (`http_request`) and
 * {@link presetNotFollowed}; three copies of it once differed on the `auth.type` check.
 */
export function builtInPresetOf(
  profile: { readonly auth?: { readonly type?: string | undefined; readonly oauth?: { readonly preset_id?: string | undefined } | undefined } | undefined },
  register: PresetRegister = OAUTH_PRESETS,
): OAuthPreset | undefined {
  if (profile.auth?.type !== 'oauth2') return undefined;
  const presetId: unknown = profile.auth.oauth?.preset_id;
  return typeof presetId === 'string' ? register.get(presetId) : undefined;
}

/**
 * Provider ids this engine once shipped in the register and no longer has. A profile set up
 * through one of them stays what it was: a user's authorization through a built-in provider.
 * Without this list, removing a provider from the register would turn its profiles into
 * profiles of no provider, and the two checks that keep a user's grant from being replaced
 * (the save that may not take a profile off its provider, and the renewal that may not swap
 * the grant for an app-level token) would let them through.
 *
 * An id that was never shipped is not here, on purpose: a profile may be saved naming a
 * provider this engine does not have, and such a profile must stay editable and keep its
 * app-level exchange. Removing an entry from {@link REGISTER_ENTRIES} means adding its id
 * here; a test pins the ids ever shipped and fails when one is in neither place.
 *
 * When an id goes in here, check what this list does not cover: the profile's `token_url` and
 * `base_url` stay editable (fetch_token exchanges nothing for such a profile today).
 */
export const RETIRED_PRESET_IDS: readonly string[] = Object.freeze<string[]>([]);

/**
 * The retired provider a profile was set up through: its `auth.oauth.preset_id`, when
 * `auth.type` is oauth2 and the id is one of {@link RETIRED_PRESET_IDS}. Undefined otherwise.
 * Asked next to {@link builtInPresetOf} wherever a provider binds a profile; it does not read
 * the register, so a provider still in the register is answered there and not here.
 */
export function retiredPresetIdOf(
  profile: { readonly auth?: { readonly type?: string | undefined; readonly oauth?: { readonly preset_id?: string | undefined } | undefined } | undefined },
  retired: readonly string[] = RETIRED_PRESET_IDS,
): string | undefined {
  if (profile.auth?.type !== 'oauth2') return undefined;
  const presetId: unknown = profile.auth.oauth?.preset_id;
  return typeof presetId === 'string' && retired.includes(presetId) ? presetId : undefined;
}

/**
 * The built-in provider whose API host a profile points at, when the profile does not go
 * through it: anything but `auth.type` oauth2 with that provider's `preset_id`. Undefined when
 * no provider claims the host, or when the profile follows the one that does. Asked where a
 * profile is saved (`api_setup`) and where a request attaches a profile's credentials
 * (`http_request`, for a write), so a profile saved before the save refused it writes nothing.
 * With `storesClaimed`, a provider on its derived host ({@link OAuthPreset.apiOnDerivedHost})
 * claims every host its template can build as well, so a profile with a pasted token on a store
 * is refused and pointed at the preset.
 */
export function presetNotFollowed(
  profile: { readonly base_url: string; readonly auth?: { readonly type: string; readonly oauth?: { readonly preset_id?: string | undefined } | undefined } | undefined },
  register: PresetRegister = OAUTH_PRESETS,
  options: { readonly storesClaimed?: boolean } = {},
): OAuthPreset | undefined {
  let host: string;
  try {
    host = new URL(profile.base_url).hostname.replace(/\.+$/, '');
  } catch {
    return undefined;
  }
  // Every provider that claims the host: a profile that follows any of them is in order.
  const claiming = register.ids().map((id) => register.get(id)).filter((p): p is OAuthPreset => p !== undefined
    && (p.apiHosts.includes(host) || (options.storesClaimed === true && presetDerivesHost(p, host, register))));
  const followed = builtInPresetOf(profile, register);
  return claiming.some((preset) => followed?.id === preset.id) ? undefined : claiming[0];
}

/**
 * Whether `host` (lowercased, without trailing dots) is one that `preset`'s template builds from a
 * parameter the preset accepts: the store hosts of a provider on its derived host. Asked through
 * {@link derivePresetEndpoints}, so a host whose parameter the preset refuses is not claimed.
 */
function presetDerivesHost(preset: OAuthPreset, host: string, register: PresetRegister): boolean {
  if (preset.apiOnDerivedHost !== true || preset.host.kind !== 'template') return false;
  // One placeholder (`OAuthPresetHost`): the host is the text around it with a value in between,
  // and the preset's own derivation decides whether that value is one it accepts.
  const [before = '', after = ''] = preset.host.template.split(`{${preset.host.param}}`);
  if (!host.startsWith(before) || !host.endsWith(after)) return false;
  return !('kind' in derivePresetEndpoints(preset.id, { [preset.host.param]: host.slice(before.length, host.length - after.length) }, register));
}

/**
 * The parameters a profile of `preset` names in `auth.oauth.preset_params`, as the model is told to
 * write them: `{"shop": "<shop>"} (shop: …)`. Empty for a preset without any.
 */
export function presetParamsForModel(preset: OAuthPreset): string {
  if (preset.params.length === 0) return '';
  const shape = `{${preset.params.map((p) => `"${p.name}": "<${p.name}>"`).join(', ')}}`;
  return `${shape} (${preset.params.map((p) => `${p.name}: ${p.describe}`).join('; ')})`;
}

/**
 * The host a profile of a preset whose API runs on its derived host ({@link
 * OAuthPreset.apiOnDerivedHost}) may reach: the host its own parameter derives, and only when its
 * `base_url` is https on exactly that host, with no port or credentials of its own. `null` for
 * any other profile, and for one whose `base_url` names another host — so a profile cannot mint
 * one store's token and attach it to another store. Pure: it reads no vault. The one definition
 * of a profile's store host, asked where the token is minted (the callback, `fetch_token`) and
 * where it is attached.
 */
export function presetStoreHost(
  profile: { readonly base_url: string; readonly auth?: { readonly type: string; readonly oauth?: { readonly preset_id?: string | undefined; readonly preset_params?: Readonly<Record<string, unknown>> | undefined } | undefined } | undefined },
  register: PresetRegister = OAUTH_PRESETS,
): string | null {
  if (profile.auth?.type !== 'oauth2') return null;
  const presetId = profile.auth.oauth?.preset_id;
  const preset = presetId === undefined ? undefined : register.get(presetId);
  if (preset?.apiOnDerivedHost !== true) return null;
  const derived = derivePresetEndpoints(preset.id, profile.auth.oauth?.preset_params, register);
  if ('kind' in derived) return null;
  let base: URL;
  try {
    base = new URL(profile.base_url);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' || base.port !== '' || base.username !== '' || base.password !== '') return null;
  return base.hostname === derived.host ? derived.host : null;
}

/**
 * The built-in provider a profile goes through, when its `base_url` is not on that provider's API:
 * https on one of its {@link OAuthPreset.apiHosts}, with no port or credentials of its own, or for
 * a provider on its derived host the host the profile's own parameter derives ({@link
 * presetStoreHost}). Undefined when the profile goes through no provider, or when its base is in
 * order. The other direction of {@link presetNotFollowed}: that one keeps a profile without the
 * provider off the provider's host, this one keeps a profile with the provider on it. The token a
 * provider's sign-in mints is for its API, and a base elsewhere would carry it there. A provider
 * that names no API host and derives none has no base in order, so its profiles are refused rather
 * than sent anywhere.
 */
export function presetBaseOffApi(
  profile: { readonly base_url: string; readonly auth?: { readonly type: string; readonly oauth?: { readonly preset_id?: string | undefined; readonly preset_params?: Readonly<Record<string, unknown>> | undefined } | undefined } | undefined },
  register: PresetRegister = OAUTH_PRESETS,
): OAuthPreset | undefined {
  const preset = builtInPresetOf(profile, register);
  if (preset === undefined) return undefined;
  if (preset.apiOnDerivedHost === true) {
    // Read as the save stores it: a store name in capitals is the lower-case store.
    const params = profile.auth?.oauth?.preset_params;
    const stored = params === undefined ? undefined : normalizedPresetParams(preset, params);
    // A parameter that derives no host leaves the profile without a store host: the save keeps it
    // with a note on the parameter, and no token is minted for it or attached anywhere
    // (`presetStoreHost` is null). So its base carries nothing and is not judged here.
    if ('kind' in derivePresetEndpoints(preset.id, stored, register)) return undefined;
    const asStored = { base_url: profile.base_url, auth: { type: 'oauth2', oauth: { preset_id: preset.id, preset_params: stored } } };
    return presetStoreHost(asStored, register) === null ? preset : undefined;
  }
  let base: URL;
  try {
    base = new URL(profile.base_url);
  } catch {
    return preset;
  }
  if (base.protocol !== 'https:' || base.port !== '' || base.username !== '' || base.password !== '') return preset;
  return preset.apiHosts.includes(base.hostname) ? undefined : preset;
}

/**
 * The vault names a built-in provider's OAuth client is meant to live under: one pair per provider
 * and instance, derived from the preset's id the way a profile's token slots are derived from its
 * own (`BEXIO_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`). Derived rather than chosen, so the secret's name
 * is known before any profile names it. A save of a profile on the provider fills these names in
 * and refuses any other (`api_setup`), and the profile's connection form writes only these.
 */
export function presetClientKeys(presetId: string): { readonly id: string; readonly secret: string } {
  const base = presetId.toUpperCase().replace(/-/g, '_');
  return { id: `${base}_CLIENT_ID`, secret: `${base}_CLIENT_SECRET` };
}

/**
 * Whether `name` is the client secret of a built-in provider ({@link presetClientKeys}). The set
 * is the register's and the retired ids' ({@link RETIRED_PRESET_IDS}), so it is finite and fixed at
 * build time; a name an operator chose for an OAuth client of their own (`MY_APP_CLIENT_SECRET`)
 * is not in it. A retired provider's secret stays in it: the name keeps it off the model's list
 * of secrets and out of `secret:` references, and retiring the provider leaves the value stored.
 */
export function isPresetClientSecretName(
  name: string,
  register: PresetRegister = OAUTH_PRESETS,
  retired: readonly string[] = RETIRED_PRESET_IDS,
): boolean {
  return [...register.ids(), ...retired].some((id) => presetClientKeys(id).secret === name);
}

/** Whether `name` is the client secret of a provider this engine once shipped ({@link RETIRED_PRESET_IDS}). */
export function isRetiredPresetClientSecretName(name: string, retired: readonly string[] = RETIRED_PRESET_IDS): boolean {
  return retired.some((id) => presetClientKeys(id).secret === name);
}

/**
 * What the model is told about a built-in provider's client secret wherever it would otherwise be
 * told to collect or reference a vault name: the owner enters it in the profile's connection form,
 * the one place that writes it (the free secret write refuses the name). What uses it from there is
 * a profile that names it as its client secret.
 */
export function presetClientSecretGuidance(name: string): string {
  return presetClientSecretGuidanceWith(name, RETIRED_PRESET_IDS);
}

/**
 * {@link presetClientSecretGuidance} against a given retired list. Its own function, not a second
 * parameter: callers pass the guidance to `.map`, which would hand the index in as that list.
 */
export function presetClientSecretGuidanceWith(name: string, retired: readonly string[]): string {
  // A provider this engine once shipped has no connection form any more, so the form is not
  // named; the name stays protected (`isPresetClientSecretName`), and a profile of the user's
  // own takes another one.
  if (isRetiredPresetClientSecretName(name, retired)) {
    return `"${name}" is the OAuth client secret of a built-in provider this engine no longer has. It is not entered, used or referenced here — not in the chat and not through ask_secret. A profile of the user's own names its client secret differently.`;
  }
  return `"${name}" is the OAuth client secret of a built-in provider. The owner of this lynox instance enters it in the connection form of the profile under Settings → API Profiles — not in the chat and not through ask_secret, and it is not referenced in a request. The engine sends it to the provider itself, for a profile that names "${name}" as its client secret and may read it.`;
}

/** The ids a profile may name, for a message that lists what exists. */
export function presetIds(register: PresetRegister = OAUTH_PRESETS): string[] {
  return register.ids();
}

/**
 * Build a register for a test. Exported so a test never needs a cast to reach
 * the real one — the seam is a parameter, and this is the thing you pass into
 * it. It carries no path back into {@link OAUTH_PRESETS}.
 */
export function presetRegisterOf(entries: readonly OAuthPreset[]): PresetRegister {
  const map = new Map(entries.map((p) => [p.id, Object.freeze(p)] as const));
  return Object.freeze({
    get: (id: string): OAuthPreset | undefined => map.get(id),
    ids: (): string[] => [...map.keys()].sort(),
  });
}

/**
 * The scopes a token answer's `scope` names (comma- or space-separated there), in its order, or
 * `undefined` when the answer names none, an empty `scope` included. The connect callback and a
 * renewal both record this as the grant's `granted_scope`.
 */
export function scopesOfAnswer(scope: unknown): string[] | undefined {
  if (typeof scope !== 'string') return undefined;
  const named = scope.split(/[\s,]+/).filter((s) => s !== '');
  return named.length > 0 ? named : undefined;
}

/**
 * The scopes a connection asks for, for a built-in provider whose grants are worth comparing
 * ({@link OAuthPreset.compareGrantedScope}): the provider's required scopes plus the profile's
 * own, possibly none. `undefined` when there is nothing to compare a grant with: any other
 * profile, whose provider may add scopes of its own, and a scope the provider refuses, which
 * never made a link.
 */
export function askedScopes(oauth: { readonly preset_id?: string | undefined; readonly scope?: string | undefined }): string[] | undefined {
  const preset = OAUTH_PRESETS.get(oauth.preset_id ?? '');
  if (preset?.compareGrantedScope !== true) return undefined;
  const requested = presetScopeRequest(preset, oauth.scope);
  return 'scopes' in requested ? [...requested.scopes] : undefined;
}

/** What `granted` holds that `asked` does not, in the order granted, each once. */
export function scopesBeyondAsked(granted: readonly string[], asked: readonly string[]): string[] {
  const known = new Set(asked);
  return [...new Set(granted.filter((s) => !known.has(s)))];
}

/**
 * How a text sends the model to a built-in provider's sign-in: the connect call, and what that call
 * returns. "Give the user the link it returns" assumed a link; connect may answer without one,
 * and a model told to pass a link on then looks for one or writes one (U-191, U-195). One
 * text for every place that sends the model there, so a fix reaches all of them. `id` is a stored
 * profile's id, which every path into the store checks; without one the text names "that profile".
 */
export function connectCallText(id?: string): string {
  const call = id === undefined
    ? 'call api_setup with action "connect" for that profile'
    : `call api_setup with action "connect" and id "${id}"`;
  return `${call}; that call returns the sign-in link for the user, or says why there is none.`;
}
