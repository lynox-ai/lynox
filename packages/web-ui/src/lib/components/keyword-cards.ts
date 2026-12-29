// === Search term lists (keyword cards) as the chat shows them ===
//
// `GET /api/threads/:id/keyword-cards` answers `{cards: [view…]}`; the view never carries the stamp,
// the checksum or the run that used a card. Each accepted term carries the form the model named
// (`input`) and the catalog form built from the store's catalog (`term`): the card shows, the
// checksum covers and the request carries the catalog form only, so `input` is read and never shown.

export type KeywordCardState = 'proposed' | 'decided' | 'consumed';

export interface KeywordCardView {
	id: string;
	state: KeywordCardState;
	version: number;
	/** The catalog forms the card accepted, in the server's canonical order. */
	accepted: { term: string }[];
	notInCatalog: string[];
	truncatedProducts: number | null;
	nothingPublic: boolean;
	/** The approved catalog forms, once decided. */
	decided: string[] | null;
	createdAt: string;
	decidedAt: string | null;
	consumedAt: string | null;
}

/** The owner's location and language for keyword searches (`GET /api/keyword-settings`). */
export interface KeywordSettingsView {
	locationCode: number;
	languageCode: string;
}

const STATES: ReadonlySet<string> = new Set(['proposed', 'decided', 'consumed']);
const isString = (v: unknown): v is string => typeof v === 'string';
const stringOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** One card from the answer, or null when it does not have the shape a card is shown from. */
function readCard(v: unknown): KeywordCardView | null {
	if (typeof v !== 'object' || v === null) return null;
	const o = v as Record<string, unknown>;
	if (!isString(o['id']) || !isString(o['state']) || !STATES.has(o['state'])) return null;
	if (typeof o['version'] !== 'number' || !Number.isInteger(o['version'])) return null;
	if (!Array.isArray(o['accepted'])) return null;
	const accepted: { term: string }[] = [];
	for (const a of o['accepted']) {
		const term = typeof a === 'object' && a !== null ? (a as Record<string, unknown>)['term'] : undefined;
		// A term without its catalog form is not shown: the card shows only what would be sent.
		if (!isString(term) || term === '') return null;
		accepted.push({ term });
	}
	const notInCatalog = Array.isArray(o['notInCatalog']) ? o['notInCatalog'].filter(isString) : [];
	const decided = Array.isArray(o['decided']) && o['decided'].every(isString) ? (o['decided'] as string[]) : null;
	const truncated = o['truncatedProducts'];
	return {
		id: o['id'],
		state: o['state'] as KeywordCardState,
		version: o['version'],
		accepted,
		notInCatalog,
		truncatedProducts: typeof truncated === 'number' && Number.isInteger(truncated) && truncated >= 0 ? truncated : null,
		nothingPublic: o['nothingPublic'] === true,
		decided,
		createdAt: isString(o['createdAt']) ? o['createdAt'] : '',
		decidedAt: stringOrNull(o['decidedAt']),
		consumedAt: stringOrNull(o['consumedAt']),
	};
}

/** The cards of an answer; an answer without a list is none, and a card of another shape is left out. */
export function readKeywordCards(body: unknown): KeywordCardView[] {
	const list = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['cards'] : undefined;
	if (!Array.isArray(list)) return [];
	return list.map(readCard).filter((c): c is KeywordCardView => c !== null);
}

/** The location and language from `{settings: {...} | null}`, or null when they are not set. */
export function readKeywordSettings(body: unknown): KeywordSettingsView | null {
	const s = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['settings'] : undefined;
	if (typeof s !== 'object' || s === null) return null;
	const o = s as Record<string, unknown>;
	const locationCode = o['locationCode'];
	const languageCode = o['languageCode'];
	if (typeof locationCode !== 'number' || !Number.isInteger(locationCode) || typeof languageCode !== 'string' || !/^[a-z]{2}$/.test(languageCode)) return null;
	return { locationCode, languageCode };
}

/**
 * What is known about the owner's country and language: not yet read, read and set, read and not
 * set, or a read that failed before anything was known. Only `loaded` shows the line and only
 * `absent` says they are not set; the other two say nothing.
 */
export type KeywordSettingsRead =
	| { kind: 'unknown' }
	| { kind: 'loaded'; settings: KeywordSettingsView }
	| { kind: 'absent' }
	| { kind: 'error' };

/** One answer of `GET /api/keyword-settings`, or `null` when none came (a dropped connection). */
export type KeywordSettingsAnswer = { status: number; body: unknown } | null;

/**
 * The state after an answer. `{ settings: null }` and a route that is not there yet (404) mean
 * "not set"; settings of the expected shape mean "set". Anything else (another status, a body that
 * cannot be read, no answer at all) is a failure, and a failure keeps what was known before: the
 * line shown stays, and only a state that knew nothing becomes `error`.
 */
export function nextKeywordSettingsRead(prev: KeywordSettingsRead, answer: KeywordSettingsAnswer): KeywordSettingsRead {
	if (answer !== null && answer.status === 404) return { kind: 'absent' };
	if (answer !== null && answer.status >= 200 && answer.status < 300) {
		const body = answer.body;
		if (typeof body === 'object' && body !== null && Object.hasOwn(body, 'settings') && (body as Record<string, unknown>)['settings'] === null) return { kind: 'absent' };
		const settings = readKeywordSettings(body);
		if (settings !== null) return { kind: 'loaded', settings };
	}
	return prev.kind === 'loaded' || prev.kind === 'absent' ? prev : { kind: 'error' };
}

/** Whether a state came from an answer that said what the settings are. */
export function keywordSettingsKnown(read: KeywordSettingsRead): boolean {
	return read.kind === 'loaded' || read.kind === 'absent';
}

/** The refusal codes of `POST …/decide`, each with its own words. */
const REFUSAL_KEYS: Readonly<Record<string, string>> = {
	not_found: 'keyword_card.refusal.not_found',
	stale: 'keyword_card.refusal.stale',
	checksum: 'keyword_card.refusal.stale',
	not_accepted: 'keyword_card.refusal.not_accepted',
	settings_missing: 'keyword_card.refusal.settings_missing',
	settings_changed: 'keyword_card.refusal.settings_changed',
	owner_absent: 'keyword_card.refusal.other',
	too_many: 'keyword_card.refusal.too_many',
	bad_request: 'keyword_card.refusal.other',
};

/** The i18n key for a refused decision: by its code, a mandate's 403 as owner only, else a general line. */
export function keywordCardRefusalKey(status: number, code: unknown): string {
	if (typeof code === 'string' && Object.hasOwn(REFUSAL_KEYS, code)) return REFUSAL_KEYS[code]!;
	if (status === 403) return 'keyword_card.owner_only';
	return 'keyword_card.refusal.other';
}

/** Most terms one check takes; the server holds the same limit. */
export const TYPED_TERMS_MAX = 200;

/**
 * The terms the owner typed: one per line, or separated by commas. Blanks around a term are dropped,
 * empty ones left out, and a term typed twice in the same spelling is sent once.
 */
export function splitTypedTerms(text: string): string[] {
	const out: string[] = [];
	for (const part of text.split(/[\n,]/)) {
		const term = part.trim();
		if (term !== '' && !out.includes(term)) out.push(term);
	}
	return out;
}

/** What one check added, as the server counted it: each term once. */
export interface TypedAdded {
	/** Catalog forms new on the card. */
	found: number;
	/** Terms new on the not-in-catalog list. */
	missing: number;
	/** Found terms whose catalog form the card had already. */
	alreadyFound: number;
	/** Misses the card listed already. */
	alreadyMissing: number;
	/** New misses not listed, because the card's not-in-catalog list was full. */
	dropped: number;
}

/** The answer to a check of typed terms: the card as it is now and what this check added to it. */
export interface TypedTermsResult {
	card: KeywordCardView;
	added: TypedAdded;
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** `{card, added: {found, missing, alreadyFound, alreadyMissing, dropped}}`, or null when the answer has another shape. */
export function readTypedTermsResult(body: unknown): TypedTermsResult | null {
	if (typeof body !== 'object' || body === null) return null;
	const o = body as Record<string, unknown>;
	const card = readCard(o['card']);
	const added = typeof o['added'] === 'object' && o['added'] !== null ? (o['added'] as Record<string, unknown>) : null;
	const found = count(added?.['found']);
	const missing = count(added?.['missing']);
	const alreadyFound = count(added?.['alreadyFound']);
	const alreadyMissing = count(added?.['alreadyMissing']);
	const dropped = count(added?.['dropped']);
	if (card === null || found === null || missing === null || alreadyFound === null || alreadyMissing === null || dropped === null) return null;
	return { card, added: { found, missing, alreadyFound, alreadyMissing, dropped } };
}

/**
 * The i18n keys of the result line: the line for what was added, and, when some typed terms were
 * already there and something was added too, the sentence that says so. Nothing added: all of them
 * were there. Only misses added: "none found" only when no typed term was a catalog form the card
 * had; otherwise just the misses, since some were found.
 * A miss a full list did not take is still a new miss: it counts with the listed ones, and the
 * rest sentence is left out then, since the card does not show every term this check met.
 */
export function typedResultKeys(added: TypedAdded): { line: string; rest: string | null } {
	const { found } = added;
	const missing = typedMissCount(added);
	const already = added.alreadyFound + added.alreadyMissing;
	let line: string;
	if (found === 0 && missing === 0) line = 'keyword_card.typed.result_already';
	else if (found === 0) line = added.alreadyFound > 0 ? 'keyword_card.typed.result_missing' : 'keyword_card.typed.result_none';
	else line = missing === 0 ? 'keyword_card.typed.result_found' : 'keyword_card.typed.result_both';
	const rest = added.dropped === 0 && already > 0 && (found > 0 || missing > 0) ? 'keyword_card.typed.result_rest' : null;
	return { line, rest };
}

/** The new misses of a check, the listed ones and those a full list did not take: the `{missing}` of the result line. */
export function typedMissCount(added: TypedAdded): number {
	return added.missing + added.dropped;
}

/** The refusal codes of `POST …/typed`, each with its own words. */
const TYPED_REFUSAL_KEYS: Readonly<Record<string, string>> = {
	not_found: 'keyword_card.refusal.not_found',
	stale: 'keyword_card.typed.refusal.stale',
	terms_invalid: 'keyword_card.typed.refusal.terms_invalid',
	bad_request: 'keyword_card.typed.refusal.terms_invalid',
	too_many: 'keyword_card.refusal.too_many',
	no_isolation: 'keyword_card.typed.refusal.unavailable',
	unavailable: 'keyword_card.typed.refusal.unavailable',
	not_one_connection: 'keyword_card.typed.refusal.other_store',
	host_unknown: 'keyword_card.typed.refusal.other_store',
	store_changed: 'keyword_card.typed.refusal.other_store',
	erasing: 'keyword_card.typed.refusal.erasing',
	chat_deleted: 'keyword_card.typed.refusal.chat_deleted',
	busy: 'keyword_card.typed.refusal.busy',
	rate_limited: 'keyword_card.typed.refusal.rate_limited',
	connection_refused: 'keyword_card.typed.refusal.connection_refused',
	connection_scopes: 'keyword_card.typed.refusal.scopes_unknown',
	store_unavailable: 'keyword_card.typed.refusal.store_unavailable',
	read_failed: 'keyword_card.typed.refusal.read_failed',
	timeout: 'keyword_card.typed.refusal.read_failed',
	aborted: 'keyword_card.typed.refusal.read_failed',
};

/** The i18n key for a refused check of typed terms: by its code, a mandate's 403 as owner only, else a general line. */
export function typedTermsRefusalKey(status: number, code: unknown): string {
	if (typeof code === 'string' && Object.hasOwn(TYPED_REFUSAL_KEYS, code)) return TYPED_REFUSAL_KEYS[code]!;
	if (status === 403) return 'keyword_card.typed.owner_only';
	return 'keyword_card.typed.refusal.other';
}

/** How many scopes a refusal names on the card; any more are said as "and more". */
export const TYPED_SCOPES_NAMED_MAX = 3;
/** A scope as Shopify spells one; anything else is not shown, only counted as more. */
const SCOPE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** A refused check of typed terms as the card says it: the key, and for a connection's scopes the ones it names. */
export interface TypedRefusal {
	readonly key: string;
	/** Set for `connection_scopes` when the connection records its scopes: at most {@link TYPED_SCOPES_NAMED_MAX}, and whether there are more. */
	readonly scopes?: { readonly named: readonly string[]; readonly more: boolean };
}

/**
 * The refusal of `POST …/typed` from its status and body. Beyond the code: the scopes a connection
 * holds beyond the list (`scopes`), and whether the catalog was read in part before the refusal
 * (`partly`), so the card does not say nothing was read.
 */
export function typedTermsRefusal(status: number, body: unknown): TypedRefusal {
	const b = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
	const code = b['code'];
	const partly = b['partly'] === true;
	if (code === 'erasing') return { key: partly ? 'keyword_card.typed.refusal.erasing_partly' : 'keyword_card.typed.refusal.erasing' };
	if (code === 'connection_scopes') {
		const sc = b['scopes'];
		const listed = typeof sc === 'object' && sc !== null ? (sc as Record<string, unknown>)['named'] : undefined;
		if (!Array.isArray(listed)) return { key: partly ? 'keyword_card.typed.refusal.scopes_unknown_partly' : 'keyword_card.typed.refusal.scopes_unknown' };
		const spelled = listed.filter((s): s is string => typeof s === 'string' && SCOPE_NAME.test(s));
		const others = (sc as Record<string, unknown>)['others'] === true || spelled.length < listed.length;
		const named = spelled.slice(0, TYPED_SCOPES_NAMED_MAX);
		return {
			key: partly ? 'keyword_card.typed.refusal.scopes_partly' : 'keyword_card.typed.refusal.scopes',
			scopes: { named, more: others || named.length < spelled.length },
		};
	}
	return { key: typedTermsRefusalKey(status, code) };
}

/** The card's sentence for a refusal, with `t`/`tf` of the i18n store: the scopes in brackets, or none where none is named. */
export function typedRefusalText(r: TypedRefusal, t: (key: string) => string, tf: (key: string, vars: Record<string, string>) => string): string {
	if (r.scopes === undefined) return t(r.key);
	const list = r.scopes.named.join(', ');
	const shown = r.scopes.named.length === 0 ? '' : tf('keyword_card.typed.refusal.scopes_list', { list: r.scopes.more ? tf('keyword_card.typed.refusal.scopes_more', { list }) : list });
	return tf(r.key, { scopes: shown });
}

/**
 * The ISO 3166 numeric code of the countries a DataForSEO country location names (its location code
 * is 2000 plus that number), mapped to the two-letter code the browser names a region by.
 */
const COUNTRY_BY_NUMERIC: Readonly<Record<number, string>> = {
	40: 'AT', 56: 'BE', 250: 'FR', 276: 'DE', 380: 'IT', 438: 'LI', 442: 'LU', 528: 'NL', 724: 'ES',
	756: 'CH', 826: 'GB', 840: 'US',
};

/** The location codes an owner may choose for keyword searches: the server's closed list. */
export const KEYWORD_LOCATION_CODES: readonly number[] = Object.keys(COUNTRY_BY_NUMERIC).map((n) => 2000 + Number(n));
/** The languages an owner may choose for keyword searches: the server's closed list. */
export const KEYWORD_LANGUAGE_CODES: readonly string[] = ['de', 'en', 'es', 'fr', 'it', 'nl'];

/** The choices of one picker, named in `locale` and sorted by that name. */
export function keywordChoices<T extends number | string>(codes: readonly T[], name: (code: T) => string, locale: string): { value: T; label: string }[] {
	return codes.map((value) => ({ value, label: name(value) })).sort((a, b) => a.label.localeCompare(b.label, locale));
}

/** The accessible name of a term's show-whole/show-less button: its text without the arrow a screen reader would read out, then the term. */
export function keywordToggleLabel(text: string, term: string): string {
	return `${text.replace(/\s*[\u2191\u2193]\s*$/u, '')}: ${term}`;
}

/** The name of a location in `locale`: a country by its name, any other location by its code. */
export function keywordLocationName(code: number, locale: string): string {
	const alpha2 = COUNTRY_BY_NUMERIC[code - 2000];
	if (alpha2 !== undefined) {
		try {
			const name = new Intl.DisplayNames([locale], { type: 'region' }).of(alpha2);
			if (name !== undefined && name !== alpha2) return name;
		} catch { /* the browser has no region names: the code below */ }
	}
	return String(code);
}

/** The name of a language in `locale`, or its code when the browser has no name for it. */
export function keywordLanguageName(code: string, locale: string): string {
	try {
		const name = new Intl.DisplayNames([locale], { type: 'language' }).of(code);
		if (name !== undefined && name !== code) return name;
	} catch { /* below */ }
	return code;
}
