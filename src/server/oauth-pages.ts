/**
 * The frame every page of the profile OAuth flow is drawn in: the consent page before a connect,
 * and the result page after it (connected, or not completed).
 *
 * These pages are served under `/api/`, where the engine sends
 * `Content-Security-Policy: default-src 'none'`. That blocks every style as well as every script,
 * so until this frame they were bare browser defaults. The frame keeps the rest of that policy:
 * no script, no image, no font, no request of any kind. It adds exactly one permission, the one
 * stylesheet below, by its SHA-256 in `style-src`. Not `'unsafe-inline'`: a hash admits these
 * bytes and nothing else, so markup injected into a page could not bring a style of its own.
 */
import type { StoreExchangeRefusal } from '../tools/builtin/http.js';
import { createHash } from 'node:crypto';

/**
 * The stylesheet, fixed bytes. Any change here changes {@link OAUTH_PAGE_STYLE_HASH} with it,
 * because both are computed from this one constant; a test pins that the header and the
 * element carry the same bytes.
 */
export const OAUTH_PAGE_CSS = [
  ':root{color-scheme:light dark;--bg:#f6f6fb;--card:#fff;--text:#1b1b2f;--muted:#55557a;--line:#e3e3f0;--accent:#6525ef;--accent-text:#fff}',
  '@media (prefers-color-scheme:dark){:root{--bg:#050510;--card:#0e0e22;--text:#e8e8f5;--muted:#9a9ac0;--line:#23234a;--accent:#7c4dff;--accent-text:#fff}}',
  '*{box-sizing:border-box}',
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  'main{width:100%;max-width:36rem;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px 28px 24px}',
  '.mark{margin:0 0 20px;font-weight:700;font-size:20px;letter-spacing:.01em;color:var(--accent)}',
  'h1{margin:0 0 16px;font-size:22px;line-height:1.3}',
  'p{margin:0 0 12px;overflow-wrap:anywhere}',
  'ul{margin:0 0 12px;padding-left:20px}',
  'li{margin:0 0 4px}',
  'form{margin:20px 0 8px}',
  'button{display:block;width:100%;padding:12px 20px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-text);font:inherit;font-weight:600;cursor:pointer}',
  'button:focus-visible{outline:3px solid var(--text);outline-offset:2px}',
  '@media (min-width:600px){button{display:inline-block;width:auto}}',
  '.small{font-size:14px;color:var(--muted)}',
  '.go{display:block;margin-top:20px;padding:12px 20px;border-radius:10px;background:var(--accent);color:var(--accent-text);font-weight:600;text-align:center;text-decoration:none}',
  '.go:focus-visible{outline:3px solid var(--text);outline-offset:2px}',
  '@media (min-width:600px){.go{display:inline-block}}',
].join('');

/** `'sha256-…'` of {@link OAUTH_PAGE_CSS}, as `style-src` names it. */
export const OAUTH_PAGE_STYLE_HASH = `'sha256-${createHash('sha256').update(OAUTH_PAGE_CSS, 'utf8').digest('base64')}'`;

/**
 * The policy of a result page: nothing but the frame's stylesheet — no `script-src`, no `img-src`,
 * no `connect-src`. `frame-ancestors`, `base-uri` and `form-action` are not covered by
 * `default-src`, so they are named too — the page stays unframeable and without a base or a form
 * target even outside the `/api/` branch that sets `X-Frame-Options`.
 */
export const OAUTH_PAGE_CSP = `default-src 'none'; style-src ${OAUTH_PAGE_STYLE_HASH}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

/**
 * The consent page's policy: the same, without `form-action`. Its form posts back to this origin,
 * and that POST answers with a 302 to the provider's authorize endpoint on another origin. Browsers
 * check `form-action` against every redirect of a form submission, so `form-action 'self'` blocks
 * that 302 and the connect never reaches the provider (measured in Chrome, 10.11.2026). The page
 * holds one form whose action this server writes; no script can add another.
 */
export const OAUTH_CONSENT_CSP = `default-src 'none'; style-src ${OAUTH_PAGE_STYLE_HASH}; frame-ancestors 'none'; base-uri 'none'`;

/** HTML-escape, for text and attribute values alike. */
export function escapeOAuthHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c
  ));
}

/** The languages these pages are written in. Anything else falls back to English. */
export type OAuthLang = 'de' | 'en';

/** One text in both languages. */
export interface OAuthText {
  readonly en: string;
  readonly de: string;
}

/**
 * The page language from the instance's configured language (`config.language`,
 * `LYNOX_LANGUAGE`): German for any `de` tag (`de`, `de-CH`, …), English for everything else,
 * unset included.
 */
export function oauthLangOf(language: string | undefined): OAuthLang {
  return typeof language === 'string' && /^de(?:$|[-_])/i.test(language.trim()) ? 'de' : 'en';
}

/**
 * Every fixed text of the result page, by the place that sends it, in German and English. The
 * English one names lynox or this instance where it used to say "this engine", a word a
 * customer does not know.
 */
export const OAUTH_RESULT_TEXTS = {
  confirmFromOwnPage: {
    en: 'This confirmation has to come from the page this instance showed. Open the link again and confirm there. Nothing was sent to the provider.',
    de: 'Diese Bestätigung muss von der Seite kommen, die diese Instanz angezeigt hat. Öffne den Link noch einmal und bestätige dort. An den Anbieter wurde nichts gesendet.',
  },
  ownProfileOnly: {
    en: 'In this session you can connect only an API profile you set up yourself. Nothing was sent to the provider.',
    de: 'In dieser Sitzung kannst du nur ein API-Profil verbinden, das du selbst eingerichtet hast. An den Anbieter wurde nichts gesendet.',
  },
  // The owner on a profile a person with access set up (`ownerConnectionCarries`).
  setUpByMember: {
    en: 'A person with access set up this connection, so only they can connect it. To connect it yourself, tell lynox in the chat that you are taking it over, then connect it. Nothing was sent to the provider.',
    de: 'Diese Verbindung hat eine Person mit Zugang eingerichtet; verbinden kann sie nur diese Person. Willst du sie selbst verbinden, sag lynox im Chat, dass du sie übernimmst, und verbinde sie danach. An den Anbieter wurde nichts gesendet.',
  },
  tokenSlotNotOwn: {
    en: 'This connection would store its token under a name that is not this session\'s to fill. Nothing was sent to the provider.',
    de: 'Diese Verbindung würde ihr Token unter einem Namen speichern, den diese Sitzung nicht füllen darf. An den Anbieter wurde nichts gesendet.',
  },
  startFailed: {
    en: 'lynox could not start the authorization. Nothing was sent to the provider.',
    de: 'lynox konnte die Anmeldung beim Anbieter nicht starten. An den Anbieter wurde nichts gesendet.',
  },
  clientIdBesideCredential: {
    en: 'The client id of this profile is stored under a name that also holds a credential, and a client id is sent in the link. Store the client id under its own name, then ask for a new link. Nothing was sent to the provider.',
    de: 'Die Client-ID dieses Profils ist unter einem Namen gespeichert, unter dem auch ein Zugangsschlüssel liegt, und eine Client-ID steht im Link. Speichere die Client-ID unter einem eigenen Namen und fordere dann einen neuen Link an. An den Anbieter wurde nichts gesendet.',
  },
  clientIdWithheld: {
    en: 'The owner has not released the client id of this profile to it. Nothing was sent to the provider.',
    de: 'Der Inhaber dieser Instanz hat die Client-ID für dieses Profil nicht freigegeben. An den Anbieter wurde nichts gesendet.',
  },
  clientIdMissing: {
    en: 'The client id for this profile is no longer in the vault. Set it again, then ask for a new link.',
    de: 'Die Client-ID für dieses Profil liegt nicht mehr im Tresor. Speichere sie erneut und fordere dann einen neuen Link an.',
  },
  scopesChanged: {
    en: 'This connection asks for other access than the page you confirmed showed. Open the link again and read the page. Nothing was sent to the provider.',
    de: 'Diese Verbindung verlangt andere Rechte als die, die auf der bestätigten Seite standen. Öffne den Link noch einmal und lies die Seite. An den Anbieter wurde nichts gesendet.',
  },
  erasing: {
    en: 'Your data is being erased right now. Connect this API again after it has finished. Nothing was stored.',
    de: 'Deine Daten werden gerade gelöscht. Verbinde diese API erneut, wenn das abgeschlossen ist. Es wurde nichts gespeichert.',
  },
  providerDeclined: {
    en: 'The provider did not complete the authorization. Nothing was stored. You can start the connection again.',
    de: 'Der Anbieter hat die Anmeldung nicht abgeschlossen. Es wurde nichts gespeichert. Du kannst die Verbindung neu starten.',
  },
  linkExpired: {
    en: 'This sign-in link is no longer valid. Start the connection again in lynox.',
    de: 'Dieser Anmelde-Link ist nicht mehr gültig. Starte die Verbindung in lynox neu.',
  },
  connectionGone: {
    en: 'That connection no longer exists on this instance. Nothing was changed.',
    de: 'Diese Verbindung gibt es in dieser Instanz nicht mehr. Es wurde nichts geändert.',
  },
  otherSessionChanged: {
    en: 'This connection can no longer be completed for the session that started it. Nothing was changed.',
    de: 'Diese Verbindung lässt sich für die Sitzung, die sie gestartet hat, nicht mehr abschliessen. Es wurde nichts geändert.',
  },
  notCompletableChanged: {
    en: 'This connection can no longer be completed on this instance. Nothing was changed.',
    de: 'Diese Verbindung lässt sich in dieser Instanz nicht mehr abschliessen. Es wurde nichts geändert.',
  },
  credentialTargetRefused: {
    en: 'This connection points somewhere lynox may not send credentials. Nothing was changed.',
    de: 'Diese Verbindung zeigt auf eine Adresse, an die lynox keine Zugangsdaten senden darf. Es wurde nichts geändert.',
  },
  tokenAsClientCredential: {
    en: 'This connection names an OAuth token as its client credentials, which lynox does not send. Nothing was changed.',
    de: 'Diese Verbindung nennt ein OAuth-Token als Client-Zugangsdaten, und so etwas sendet lynox nicht. Es wurde nichts geändert.',
  },
  keyNotAllowedThere: {
    en: 'Nothing was changed. This connection would send a stored key to an address it is not allowed to go to. The owner of this instance can allow it: save the profile again in the chat and answer the question that appears.',
    de: 'Es wurde nichts geändert. Diese Verbindung würde einen gespeicherten Schlüssel an eine Adresse senden, an die er nicht gehen darf. Erlauben kann das der Inhaber dieser Instanz: das Profil im Chat noch einmal speichern und die Frage beantworten, die dann erscheint.',
  },
  credentialsWithheld: {
    en: 'The owner has not released the credentials of this profile to it. Nothing was changed.',
    de: 'Der Inhaber dieser Instanz hat die Zugangsdaten für dieses Profil nicht freigegeben. Es wurde nichts geändert.',
  },
  credentialsMissing: {
    en: 'The credentials for this connection are no longer in the vault. Set them again, then ask for a new link.',
    de: 'Die Zugangsdaten für diese Verbindung liegen nicht mehr im Tresor. Speichere sie erneut und fordere dann einen neuen Link an.',
  },
  storeMismatch: {
    en: 'This connection\'s address is not the store it authorizes. Nothing was changed.',
    de: 'Die Adresse dieser Verbindung ist nicht der Shop, den sie autorisiert. Es wurde nichts geändert.',
  },
  signatureRefused: {
    en: 'The provider\'s signature on this authorization does not hold for this connection. Nothing was stored.',
    de: 'Die Signatur des Anbieters passt nicht zu dieser Verbindung. Es wurde nichts gespeichert.',
  },
  logUnavailable: {
    en: 'This connection cannot be recorded in the instance log right now. Nothing was stored. Try again later.',
    de: 'Diese Verbindung kann gerade nicht im Protokoll der Instanz festgehalten werden. Es wurde nichts gespeichert. Versuch es später noch einmal.',
  },
  exchangeFailed: {
    en: 'The authorization could not be completed with the provider. Nothing was stored. You can start the connection again.',
    de: 'Die Anmeldung beim Anbieter liess sich nicht abschliessen. Es wurde nichts gespeichert. Du kannst die Verbindung neu starten.',
  },
  // A store's exchange that got no pass (`storeExchangePassFor`), one text per cause. Only the
  // one the control plane did not answer says to try again: for the others, it changes nothing.
  shopifySwitchedOff: {
    en: 'Shopify connections are switched off on this instance. Nothing was stored. Trying again does not change that; only the lynox team can switch them on.',
    de: 'Shopify-Verbindungen sind auf dieser Instanz ausgeschaltet. Es wurde nichts gespeichert. Ein neuer Versuch ändert daran nichts; einschalten kann sie nur das lynox-Team.',
  },
  shopifySelfHosted: {
    en: 'lynox reaches Shopify stores only on instances run by lynox, and this one is not among them. Nothing was stored.',
    de: 'Shopify-Shops erreicht lynox nur auf Instanzen, die lynox betreibt, und diese gehört nicht dazu. Es wurde nichts gespeichert.',
  },
  shopifyNotSetUp: {
    en: 'Shopify is not set up on this instance. Nothing was stored. The lynox team has to fix this, not you; until then, trying again changes nothing.',
    de: 'Shopify ist auf dieser Instanz nicht eingerichtet. Es wurde nichts gespeichert. Das behebt das lynox-Team, nicht du; bis dahin ändert ein neuer Versuch nichts.',
  },
  shopifyUnconfirmed: {
    en: 'lynox could not confirm just now that this instance may reach Shopify. Nothing was stored. Try again in a few minutes.',
    de: 'lynox konnte gerade nicht bestätigen, dass diese Instanz Shopify erreichen darf. Es wurde nichts gespeichert. Versuch es in ein paar Minuten noch einmal.',
  },
  shopifyNotCleared: {
    en: 'Shopify is not cleared for this instance right now. Nothing was stored. Trying again does not change that; only the lynox team can clear it.',
    de: 'Shopify ist für diese Instanz zurzeit nicht freigegeben. Es wurde nichts gespeichert. Ein neuer Versuch ändert daran nichts; freigeben kann nur das lynox-Team.',
  },
  unreadableAnswer: {
    en: 'The provider answered with something lynox could not read. Nothing was stored.',
    de: 'Der Anbieter hat mit etwas geantwortet, das lynox nicht lesen konnte. Es wurde nichts gespeichert.',
  },
  noAccessToken: {
    en: 'The provider answered without an access token. Nothing was stored.',
    de: 'Der Anbieter hat ohne Zugangstoken geantwortet. Es wurde nichts gespeichert.',
  },
  otherSessionStored: {
    en: 'This connection can no longer be completed for the session that started it. Nothing was stored.',
    de: 'Diese Verbindung lässt sich für die Sitzung, die sie gestartet hat, nicht mehr abschliessen. Es wurde nichts gespeichert.',
  },
  // owner text: the store connection is being erased, so it cannot be connected meanwhile.
  storeErasing: {
    en: 'This store connection is being erased, so it cannot be connected now. Nothing was stored. To use the store with lynox again, ask lynox support.',
    de: 'Diese Shop-Verbindung wird gerade gelöscht und lässt sich deshalb jetzt nicht verbinden. Es wurde nichts gespeichert. Willst du den Shop wieder mit lynox nutzen, wende dich an den lynox-Support.',
  },
  // owner text: a connection bound to one shop is not connected to another; the way there, on an
  // instance lynox runs (the self-hosted version is `shopRebindSelf`).
  shopRebind: {
    en: 'This connection already belongs to another shop, so nothing was stored. To connect another shop, first remove the connection to the current shop in lynox. That erases what lynox holds from it. Then connect the new shop. If the connection cannot be removed yet, ask lynox support to erase the current shop\'s data.',
    de: 'Diese Verbindung gehört schon zu einem anderen Shop, darum wurde nichts gespeichert. Um einen anderen Shop zu verbinden, entferne zuerst die Verbindung zum bisherigen Shop in lynox. Dabei wird gelöscht, was lynox aus ihm hat. Verbinde danach den neuen Shop. Lässt sich die Verbindung noch nicht entfernen, bitte den lynox-Support, die Daten des bisherigen Shops zu löschen.',
  },
  // owner text: the same on a self-hosted instance, which has no support to name.
  shopRebindSelf: {
    en: 'This connection already belongs to another shop, so nothing was stored. Connect the other shop under a new name. This version cannot remove the current connection yet.',
    de: 'Diese Verbindung gehört schon zu einem anderen Shop, darum wurde nichts gespeichert. Verbinde den anderen Shop unter einem neuen Namen. Die bisherige Verbindung lässt sich in dieser Version noch nicht entfernen.',
  },
  // owner text: no shop is bound under this name, and chats or runs still hold data an earlier
  // store connection under it read; on an instance lynox runs (self-hosted: `shopIdHeldSelf`).
  shopIdHeld: {
    en: 'lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved. Use another name, or ask lynox support to erase the store\'s data.',
    de: 'lynox hat noch Daten, die eine frühere Shop-Verbindung mit diesem Namen gelesen hat, darum wird unter diesem Namen kein Shop verbunden. Es wurde nichts gespeichert. Verwende einen anderen Namen, oder bitte den lynox-Support, die Daten des Shops zu löschen.',
  },
  // owner text: the same on a self-hosted instance, which has no support to name.
  shopIdHeldSelf: {
    en: 'lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved. Use another name.',
    de: 'lynox hat noch Daten, die eine frühere Shop-Verbindung mit diesem Namen gelesen hat, darum wird unter diesem Namen kein Shop verbunden. Es wurde nichts gespeichert. Verwende einen anderen Namen.',
  },
  // owner text: which shop this connection belongs to can no longer be told; on an instance lynox
  // runs (self-hosted: `shopUnknownSelf`).
  shopUnknown: {
    en: 'lynox can no longer tell which shop this connection belongs to, so nothing was stored. Ask lynox support to erase the store\'s data, then connect the shop again.',
    de: 'lynox kann nicht mehr erkennen, zu welchem Shop diese Verbindung gehört, darum wurde nichts gespeichert. Bitte den lynox-Support, die Daten des Shops zu löschen, und verbinde den Shop danach neu.',
  },
  // owner text: the same on a self-hosted instance, which has no support to name.
  shopUnknownSelf: {
    en: 'lynox can no longer tell which shop this connection belongs to, so nothing was stored. Connect the shop under a new name.',
    de: 'lynox kann nicht mehr erkennen, zu welchem Shop diese Verbindung gehört, darum wurde nichts gespeichert. Verbinde den Shop unter einem neuen Namen.',
  },
  refreshRunning: {
    en: 'lynox is renewing its access to this store right now. Nothing was stored. Wait a minute, then start the connection again.',
    de: 'lynox erneuert gerade seinen Zugang zu diesem Shop. Es wurde nichts gespeichert. Warte eine Minute und starte die Verbindung dann noch einmal.',
  },
  addressChanged: {
    en: 'This connection\'s address changed while it was being completed. Nothing was stored.',
    de: 'Die Adresse dieser Verbindung hat sich geändert, während sie abgeschlossen wurde. Es wurde nichts gespeichert.',
  },
  storeIncomplete: {
    en: 'The authorization arrived but lynox could not finish storing it. The connection is incomplete — ask for a new link and try again.',
    de: 'Die Anmeldung ist angekommen, aber lynox konnte sie nicht fertig speichern. Die Verbindung ist unvollständig: Fordere einen neuen Link an und versuch es noch einmal.',
  },
  bindFailed: {
    en: 'The authorization arrived, but lynox could not bind it to the store, so lynox will not use this connection. Ask for a new link and try again.',
    de: 'Die Anmeldung ist angekommen, aber lynox konnte sie nicht an den Shop binden und nutzt diese Verbindung deshalb nicht. Fordere einen neuen Link an und versuch es noch einmal.',
  },
  recordFailed: {
    en: 'The authorization arrived, but lynox could not record the new connection, so the profile still counts as revoked and a deletion announced for it still stands. Reconnect again from the profile.',
    de: 'Die Anmeldung ist angekommen, aber lynox konnte die neue Verbindung nicht festhalten. Das Profil gilt deshalb weiter als widerrufen, und eine dafür angekündigte Löschung bleibt bestehen. Verbinde das Profil noch einmal.',
  },
  noteProviderUnknown: {
    en: 'This connection has no provider this instance knows, so it cannot show what the owner sees of it. Nothing was sent to the provider.',
    de: 'Diese Verbindung nennt keinen Anbieter, den lynox kennt. Deshalb kann diese Seite nicht zeigen, was der Inhaber dieser Instanz von ihr sieht. An den Anbieter wurde nichts gesendet.',
  },
  consentChanged: {
    en: 'The text for this connection changed while you had the page open. Open the link again and read the new text. Nothing was sent to the provider.',
    de: 'Der Text zu dieser Verbindung hat sich geändert, während du die Seite offen hattest. Öffne den Link noch einmal und lies den neuen Text. An den Anbieter wurde nichts gesendet.',
  },
  noteChanged: {
    en: 'This connection now shows another note than the page you confirmed. Open the link again and read the page. Nothing was sent to the provider.',
    de: 'Der Hinweis zu dieser Verbindung hat sich geändert, seit du die Seite bestätigt hast. Öffne den Link noch einmal und lies die Seite. An den Anbieter wurde nichts gesendet.',
  },
} as const satisfies Record<string, OAuthText>;

/**
 * The version a session under a mandate reads instead, for the texts above whose way on is
 * storing a value. In a mandate's session nothing stores one: the client pair is the owner's,
 * and a key asked for in a mandate's turn is not stored. So the helper is told who can, as on
 * the engine-less page ({@link ENGINE_LESS_PAGE_CLOSE}).
 */
export const OAUTH_HELPER_TEXTS = {
  clientIdBesideCredential: {
    en: 'The client id of this profile is stored in a way that lynox may not put into the link. Only the owner of this instance can change that. Let the owner know, then ask for a new link. Nothing was sent to the provider.',
    de: 'Die Client-ID dieses Profils ist so gespeichert, dass lynox sie nicht in den Link setzen darf. Ändern kann das nur der Inhaber dieser Instanz. Sag dem Inhaber Bescheid und fordere danach einen neuen Link an. An den Anbieter wurde nichts gesendet.',
  },
  clientIdMissing: {
    en: 'The client id for this profile is no longer in the vault. Only the owner of this instance can store it again. Let the owner know, then ask for a new link.',
    de: 'Die Client-ID für dieses Profil liegt nicht mehr im Tresor. Erneut speichern kann sie nur der Inhaber dieser Instanz. Sag dem Inhaber Bescheid und fordere danach einen neuen Link an.',
  },
  credentialsMissing: {
    en: 'The credentials for this connection are no longer in the vault. Only the owner of this instance can store them again. Let the owner know, then ask for a new link.',
    de: 'Die Zugangsdaten für diese Verbindung liegen nicht mehr im Tresor. Erneut speichern kann sie nur der Inhaber dieser Instanz. Sag dem Inhaber Bescheid und fordere danach einen neuen Link an.',
  },
} as const satisfies Partial<Record<keyof typeof OAUTH_RESULT_TEXTS, OAuthText>>;

/** A result text in the version for this session: the helper's where it has one, else the one text. */
export function oauthResultText(key: keyof typeof OAUTH_RESULT_TEXTS, owner: boolean): OAuthText {
  if (!owner && Object.hasOwn(OAUTH_HELPER_TEXTS, key)) return OAUTH_HELPER_TEXTS[key as keyof typeof OAUTH_HELPER_TEXTS];
  return OAUTH_RESULT_TEXTS[key];
}

/** The longest profile name a page shows, in characters as a reader counts them; a longer one is
 *  cut and ends in an ellipsis. */
export const SHOWN_PROFILE_NAME_MAX = 60;

/** Combining marks kept on one character: enough for the stacked marks of real scripts (a
 *  Myanmar syllable carries four), not a tower. */
const MARKS_PER_CHARACTER = 8;

/** Code points of a name read at all: the absolute bound on what a page shows and on the work
 *  of reading it. Four times the shown length leaves room for marks and joined characters. */
const NAME_READ_MAX = SHOWN_PROFILE_NAME_MAX * 4;

/** Code points kept of one character as a reader counts it (a cluster can be any length). */
const CLUSTER_MAX = 16;

/**
 * Text from outside lynox (a name someone chose, an id a provider sent) as a page shows it, in
 * one line: line breaks and other control characters become a space; characters a reader cannot
 * see or that reorder what they see (format characters such as bidi controls and zero-width
 * marks, default-ignorable ones, and the blank braille pattern) are removed; combining marks on
 * one character are capped at {@link MARKS_PER_CHARACTER}; runs of space collapse. Not cut.
 */
export function shownOneLine(text: string): string {
  return text
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .replace(new RegExp(`(\\p{M}{${String(MARKS_PER_CHARACTER)}})\\p{M}+`, 'gu'), '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * A profile name as a page shows it. Only its first {@link NAME_READ_MAX} code points are read;
 * they are shown as {@link shownOneLine} gives them, each character as a reader counts it kept to
 * {@link CLUSTER_MAX} code points, and cut between characters (a flag or an accented letter stays
 * whole) to {@link SHOWN_PROFILE_NAME_MAX} including the ellipsis. A name cut in any of these ways
 * ends in one ellipsis, at its end even where a long character inside it was cut. Empty when
 * nothing visible is left (a name of nothing but ellipses keeps one).
 */
export function shownProfileName(name: string): string {
  let read = '';
  let points = 0;
  let longer = false;
  for (const point of name) {
    if (points === NAME_READ_MAX) { longer = true; break; }
    read += point;
    points += 1;
  }
  const line = shownOneLine(read);
  if (line === '') return '';
  let cut = longer;
  const chars: string[] = [];
  for (const { segment } of GRAPHEMES.segment(line)) {
    const points = Array.from(segment);
    if (points.length > CLUSTER_MAX) cut = true;
    chars.push(points.slice(0, CLUSTER_MAX).join(''));
    if (chars.length > SHOWN_PROFILE_NAME_MAX) { chars.length = SHOWN_PROFILE_NAME_MAX - 1; cut = true; break; }
  }
  // A cut name keeps room for its ellipsis within the limit.
  if (cut && chars.length === SHOWN_PROFILE_NAME_MAX) chars.length = SHOWN_PROFILE_NAME_MAX - 1;
  const shown = chars.join('');
  // One ellipsis, also when the name itself ended in one where it was cut.
  return cut ? `${shown.trimEnd().replace(/…+$/u, '').trimEnd()}…` : shown;
}

/**
 * The owner's page when the client id's name is another profile's credential, on a built-in
 * provider. There the name is fixed (the save path allows no other), so storing the client id
 * under a name of its own is not a way on; changing the other profile is. `other` is that
 * profile's name where the route found it; the page is the owner's, so it may name it. The name
 * can be one a person with access chose, so it is shown as {@link shownProfileName} gives it.
 */
export function clientIdOnFixedNameText(other: string | undefined): OAuthText {
  const shown = other === undefined ? '' : shownProfileName(other);
  const en = shown === '' ? '' : ` "${shown}"`;
  const de = shown === '' ? '' : ` „${shown}“`;
  return {
    en: `The client id of this profile is stored under a name that another profile${en} reads as a credential. On this provider the name is fixed, so change the name the other profile reads its credential from, then ask for a new link. Nothing was sent to the provider.`,
    de: `Die Client-ID dieses Profils liegt unter einem Namen, den ein anderes Profil${de} als Zugangsschlüssel liest. Bei diesem Anbieter ist der Name fest; ändere darum beim anderen Profil den Namen, unter dem es seinen Schlüssel liest, und fordere dann einen neuen Link an. An den Anbieter wurde nichts gesendet.`,
  };
}

/**
 * The page's text for an exchange that was not sent: the cause a store's exchange got no pass for,
 * else (no store, or the callback, token URL and profile are not one store) the plain failure,
 * where starting again is right.
 */
export function exchangeRefusedText(refused: StoreExchangeRefusal | undefined): OAuthText {
  switch (refused) {
    case 'switched_off': return OAUTH_RESULT_TEXTS.shopifySwitchedOff;
    case 'self_hosted': return OAUTH_RESULT_TEXTS.shopifySelfHosted;
    case 'not_set_up': return OAUTH_RESULT_TEXTS.shopifyNotSetUp;
    case 'unconfirmed': return OAUTH_RESULT_TEXTS.shopifyUnconfirmed;
    case 'not_cleared': return OAUTH_RESULT_TEXTS.shopifyNotCleared;
    case 'erasing': return OAUTH_RESULT_TEXTS.storeErasing;
    case 'not_this_store':
    case undefined: return OAUTH_RESULT_TEXTS.exchangeFailed;
  }
}

/** The 200 page's text: which provider is now connected. `provider` can be a profile's own name,
 *  so it is shown as {@link shownProfileName} gives it. */
export function connectedText(provider: string): OAuthText {
  const shown = shownProfileName(provider);
  if (shown === '') return { en: 'The profile is connected to lynox.', de: 'Das Profil ist mit lynox verbunden.' };
  return { en: `${shown} is connected to lynox.`, de: `${shown} ist mit lynox verbunden.` };
}

/**
 * The 200 page when the provider granted more than was asked: the first ten extra scopes by id,
 * then how many more (an id with nothing visible counts among those). With no visible id at all,
 * the sentence names none.
 */
export function connectedWithMoreText(grantedBeyond: readonly string[]): OAuthText {
  // Ids the provider sent: in one line, not cut (a scope can be a long address).
  const ids = grantedBeyond.map(shownOneLine).filter((id) => id !== '').slice(0, 10);
  const rest = grantedBeyond.length - ids.length;
  const en = ids.length === 0 ? '' : `: ${ids.join(', ')}${rest > 0 ? `, and ${String(rest)} more` : ''}`;
  const de = ids.length === 0 ? '' : `: ${ids.join(', ')}${rest > 0 ? ` und ${String(rest)} weitere` : ''}`;
  return {
    en: `The provider granted more access than this connection asks for${en}. The token the provider issued holds all of it. If that is not what you want, narrow the app's permissions at the provider and connect again.`,
    de: `Der Anbieter hat mehr Rechte erteilt, als diese Verbindung verlangt${de}. Das ausgestellte Token enthält alle davon. Willst du das nicht, schränke die Rechte der App beim Anbieter ein und verbinde neu.`,
  };
}

/**
 * The page an engine without engine.db shows instead of connecting an account (`connect`, the OAuth
 * start) or saving the connection (`save`, the callback). A person reads it, so it is shorter than
 * the JSON refusal. The closing paragraph is word for word the status bar's for the same mode
 * (web-ui i18n `status.boot_store_missing_selfhost` / `status.boot_store_missing_managed`), chosen
 * the same way: managed when a control plane runs the instance. The status bar shows the owner only;
 * the callback page reaches whoever started the connection, so on self-host a mandate that started it
 * on a healthy engine gets `helper`: it cannot fix the cause, the owner can. (At the start a mandate
 * is turned away earlier: without engine.db no mandate is live.) Each is its own paragraph on the page.
 */
const ENGINE_LESS_PAGE_HEADS = {
  connect: {
    de: 'lynox verbindet gerade keine Konten: Die Engine ist ohne engine.db gestartet, und eine neue Verbindung ginge verloren, sobald sie engine.db wieder öffnet. An den Anbieter wurde nichts gesendet. Verbinde das Konto erneut, wenn die Engine neu gestartet ist.',
    en: 'lynox is not connecting accounts right now: the engine started without engine.db, and a new connection would be lost once it opens engine.db again. Nothing was sent to the provider. Connect the account again once the engine has restarted.',
  },
  save: {
    de: 'lynox hat diese Verbindung nicht gespeichert: Die Engine ist ohne engine.db gestartet, und die Änderung ginge verloren, sobald sie engine.db wieder öffnet. Füge die Verbindung erneut hinzu oder ändere sie, wenn die Engine neu gestartet ist.',
    en: 'lynox did not save this connection: the engine started without engine.db, and the change would be lost once it opens engine.db again. Add or change the connection again once the engine has restarted.',
  },
} as const satisfies Record<string, OAuthText>;

export const ENGINE_LESS_PAGE_CLOSE = {
  selfhost: {
    de: 'Das bleibt so, bis die Engine neu startet und dabei wieder alle ihre Dateien öffnen kann. Den Grund nennt das Log, das die Engine beim Start schreibt; behebe ihn und starte die Engine neu.',
    en: 'This lasts until the engine restarts and can open all its files again. The log the engine writes at startup names the cause; fix it and restart the engine.',
  },
  helper: {
    de: 'Das bleibt so, bis die Engine neu startet und dabei wieder alle ihre Dateien öffnen kann. Sag dem Inhaber dieser Instanz Bescheid.',
    en: 'This lasts until the engine restarts and can open all its files again. Let the owner of this instance know.',
  },
  managed: {
    de: 'Das bleibt so, bis die Engine neu startet und dabei wieder alle ihre Dateien öffnen kann. Das lynox-Team bekommt dazu automatisch eine Meldung.',
    en: 'This lasts until the engine restarts and can open all its files again. The lynox team gets an automatic alert about it.',
  },
} as const satisfies Record<string, OAuthText>;

/** Which closing paragraph: managed for everyone, else the owner's or a helper's. */
export function engineLessPageClose(managed: boolean, owner: boolean): keyof typeof ENGINE_LESS_PAGE_CLOSE {
  if (managed) return 'managed';
  return owner ? 'selfhost' : 'helper';
}

export function engineLessPageText(kind: keyof typeof ENGINE_LESS_PAGE_HEADS, managed: boolean, owner: boolean): readonly OAuthText[] {
  return [ENGINE_LESS_PAGE_HEADS[kind], ENGINE_LESS_PAGE_CLOSE[engineLessPageClose(managed, owner)]];
}

/**
 * Where a result page's one button leads. `apis` once the page knows the
 * profile — Settings → API connections shows the connection's state; `app` where it does not. The paths are
 * fixed here and a caller names only the kind, so no request value can become the target.
 */
export type OAuthBack = 'apis' | 'app';
export const OAUTH_BACK_PATHS: Readonly<Record<OAuthBack, string>> = Object.freeze({
  apis: '/app/settings/apis',
  app: '/app',
});

/** The result page, in `lang`: a title by outcome, the text, and one button back into lynox —
 *  never "close this tab" as the only way on. A list is one paragraph per entry; a text is never
 *  split, so a value written into it (a profile name) cannot start a paragraph of its own. */
export function oauthResultHtml(lang: OAuthLang, status: number, text: OAuthText | readonly OAuthText[], back: OAuthBack): string {
  const title = status === 200
    ? (lang === 'de' ? 'Verbunden' : 'Connected')
    : (lang === 'de' ? 'Verbindung nicht abgeschlossen' : 'Connection not completed');
  const go = lang === 'de' ? 'Zu lynox' : 'Go to lynox';
  return oauthPageHtml(lang, title,
    `<h1>${escapeOAuthHtml(title)}</h1>${(Array.isArray(text) ? text : [text]).map((p: OAuthText) => `<p>${escapeOAuthHtml(p[lang])}</p>`).join('')}`
    + `<a class="go" href="${OAUTH_BACK_PATHS[back]}">${escapeOAuthHtml(go)}</a>`);
}

/**
 * A whole page in the frame. `lang` and `title` are escaped here; `body` is markup the caller has
 * already escaped, because it holds the caller's own elements (paragraphs, a list, a form).
 */
export function oauthPageHtml(lang: string, title: string, body: string): string {
  return `<!DOCTYPE html><html lang="${escapeOAuthHtml(lang)}"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>${escapeOAuthHtml(title)}</title><style>${OAUTH_PAGE_CSS}</style></head>`
    + `<body><main><p class="mark">lynox</p>${body}</main></body></html>`;
}
