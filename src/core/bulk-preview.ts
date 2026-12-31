/**
 * The dry run of an external bulk run as a worker effect, `bulk_preview` (build plan B
 * §3): read each target of a `planned` run with one GET and record its before-image
 * over F, then move the run to `previewed` for the owner to review. Deterministic, no
 * model run. Its trigger is armed only by the owner's start or resume
 * (`BulkLedger.resumePreview`) — never by the plan, never by a task path.
 *
 * It writes only the ledger. What bounds it is the engine's host budget, consumed
 * before every request; the profile's own rate limit and a host's 429 are waited out,
 * never pushed through.
 *
 * A run whose targets come from a list (PRD bulk-loop §3.2) is read in two parts, each
 * started by the owner: first the list, page by page from where the last tick stopped, until
 * a short page ends it — then the run halts so the owner sees how many targets it holds;
 * then, once started again, each target as above, checked to be the element that was listed.
 *
 * A Shopify store's list (`bulk-shopify.ts`) is read the same way in both parts, through the
 * store's GraphQL API: each page and each before-image is one read document of the engine's,
 * granted only for the one body it sends (`withShopifyRead`). Its pages are asked for after the
 * last id recorded, so a client is minted for every page. Such a run is read only while the
 * instance has the switch on; with it off, the next tick halts the run before anything is sent.
 * The switch is read once per tick: it is an environment value, fixed for the life of a process.
 */
import { setTimeout as delay } from 'node:timers/promises';
import {
  BULK_HOST_BUDGET, beforeOverFields, isPlainObject, mintBulkContract,
  type BulkHostBudget, type ExternalClient, type ExternalImage, type ExternalRead,
} from './bulk-external.js';
import {
  BULK_LIST_FORMS, SHOPIFY_FILTERED_LIST_FORM, SHOPIFY_MEDIA_LIST_FORM, SHOPIFY_TRANSLATION_LIST_FORM, isOfferedListPath, isOfferedListSource, isSameListItem, isShopifyListForm, isShopifyListSource, listItemKey, listPageCap, listPageElements, listPageUrl, shopifyWriteFormOfList,
  listQueryParams, listReadContract, maxListPages,
} from './bulk-list.js';
import type { ListQueryConstraints, ShopifyReadPhase } from '../tools/permission-guard.js';
import { shownLinkDomain, runsShortcodesOf, translationSourceRefusal, verdictTextRefusalOf } from './bulk-judge.js';
import { translationLanguageOf } from './bulk-judge-rule.js';
import { htmlFieldsOfListForm } from './bulk-html.js';
import { bodyNamesPrice, textNamesPrice } from './bulk-translation-checks.js';
import { BULK_NOTICES, type BulkNotices } from './bulk-notices.js';
import { shopifyBulkReadEnabled, shopifyContextOf, shopifyInFilter, shopifyListPage, shopifyMetafieldBeforeImage, shopifyMetafieldDefinitionOf, shopifyNoMatchSentence, shopifyNoneLeftSentence, shopifyTitlesNotFoundSentence, shopifyMediaListPage, shopifyPairedAfter, shopifyProductHandleOf, shopifyReadWithoutHandle, shopifyTargetBeforeImage, shopifyTranslationBeforeImage, shopifyTranslationListItems } from './bulk-shopify.js';
import { shopifyLocaleStanding } from './shopify-translation-shape.js';
import { productTitleOf } from './shopify-saved-form.js';
import { SHOPIFY_LIST_PAGE_SIZE, SHOPIFY_LIST_TITLE_MAX, SHOPIFY_MEDIA_LIST_PAGE_SIZE, isShopifyMetafieldJudgeType, isShopifyStoreHostName, shopifyGraphqlEndpoint, shopifyMetafieldKeyOf, shopifyTranslationTargetOf } from './shopify-graphql.js';
import type { BulkMetafieldBinding } from './bulk-ledger.js';
import {
  BULK_HALT_REASONS, BULK_TARGET_BUDGET_MS, externalHostOf,
  isWooProductKey, isWooVariationKey, type BulkHaltReason, type BulkInvalidReason, type BulkLedger, type BulkListRun, type BulkRunForPreview,
} from './bulk-ledger.js';
import { sourceTokensOf } from './bulk-unsourced.js';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The named entities a WooCommerce name carries in practice (WordPress encodes `&` and quotes as it
 *  saves); any other name stays as written. */
const WOO_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  laquo: '\u00AB', raquo: '\u00BB', euro: '\u20AC', copy: '\u00A9', reg: '\u00AE', trade: '\u2122', times: '\u00D7', deg: '\u00B0',
  auml: '\u00E4', ouml: '\u00F6', uuml: '\u00FC', Auml: '\u00C4', Ouml: '\u00D6', Uuml: '\u00DC', szlig: '\u00DF',
  eacute: '\u00E9', egrave: '\u00E8', agrave: '\u00E0', ccedil: '\u00E7',
};

/**
 * A name's HTML entities decoded exactly once, in one pass (`&amp;amp;` becomes `&amp;`, never `&`):
 * named ones from {@link WOO_NAMED_ENTITIES} and numeric ones. A numeric entity outside Unicode, a
 * surrogate or NUL stays as written. The result is text, never markup: the page shows it as text and
 * makes control and bidi characters visible after this step, so `&#8238;` shows as U+202E.
 */
export function decodeNameEntities(name: string): string {
  return name.replace(/&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/g,
    (m, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named !== undefined) return Object.hasOwn(WOO_NAMED_ENTITIES, named) ? WOO_NAMED_ENTITIES[named]! : m;
      const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec!, 10);
      if (cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return m;
      return String.fromCodePoint(cp);
    });
}

/**
 * The name a WooCommerce product read answered, as the target's title: what the owner knows the
 * product by (the targets route serves it beside the key). Only for a key that is a
 * WooCommerce product and only the store's own answer to this read, never the plan's; its entities
 * decoded once (U-550), text, cut to its bound where it is stored (`bulkTargetTitleCell`).
 * Undefined for any other target or a read without a name, so nothing is stored for it.
 */
export function wooProductNameOf(key: string, value: unknown): string | undefined {
  if (!isWooProductKey(key) || !isRecord(value)) return undefined;
  const raw = value['name'];
  if (typeof raw !== 'string') return undefined;
  const name = decodeNameEntities(raw);
  return name.trim() !== '' ? name : undefined;
}

/**
 * The label a WooCommerce product variation's read answered, as the target's title: what tells the
 * owner which variation of a product it is („Größe M, Farbe Grün“), since a variation has no name of
 * its own that WooCommerce keeps apart from its product's. Only for a key that is a variation and only
 * the store's own answer to this read, never the plan's: each of its `attributes`, in the order the
 * store sent them, as "<name> <option>", joined by ", ". An attribute whose option is missing, blank
 * or not a string is left out, one without a name stands by its option alone; its name and option are
 * entities decoded once (as a product's name, {@link decodeNameEntities}), text, the label cut to its
 * bound where it is stored (`bulkTargetTitleCell`). A variation keeps no slug. Undefined for any other target or a read without an attribute that has a
 * value, so nothing is stored for it and the page shows the address.
 */
export function wooVariationLabelOf(key: string, value: unknown): string | undefined {
  if (!isWooVariationKey(key) || !isRecord(value)) return undefined;
  const attributes = value['attributes'];
  if (!Array.isArray(attributes)) return undefined;
  const parts: string[] = [];
  for (const attribute of attributes) {
    if (!isRecord(attribute)) continue;
    const rawOption = attribute['option'];
    if (typeof rawOption !== 'string') continue;
    const option = decodeNameEntities(rawOption);
    if (option.trim() === '') continue;
    // An attribute without a name still tells the variation apart by its value.
    const rawName = attribute['name'];
    const name = typeof rawName === 'string' ? decodeNameEntities(rawName) : '';
    parts.push(name.trim() === '' ? option : `${name} ${option}`);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/**
 * The slug a WooCommerce product read answered, beside its name ({@link wooProductNameOf}): what
 * tells two products of one name apart on the run's page. Only for a WooCommerce product key and
 * only the store's answer; a percent-encoded slug as the owner reads it in the address bar, one
 * that does not decode as it came. Undefined for any other target or a read without one.
 */
export function wooProductSlugOf(key: string, value: unknown): string | undefined {
  if (!isWooProductKey(key) || !isRecord(value) || wooProductNameOf(key, value) === undefined) return undefined;
  const raw = value['slug'];
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

/**
 * Whether a planner's after-state adds markup the owner does not read (PRD shopify-preset §20.2
 * item 5, M4): the same rule a verdict's value goes through (`verdictTextRefusal`), for the
 * after-state that did not come from a verdict — an HTML field of the list form checked as HTML,
 * every other text field as plain text, with or without a list form. A judged target's
 * after-state is its template here, every field null, so nothing of it is checked before its verdict.
 */
function planMarkupRefusal(
  after: unknown, before: unknown, list: BulkListRun | null, host: string, startDomains: readonly string[],
  holdsSecret: (text: string) => boolean, key: string,
  /** On a translation target, the texts its fields translate, as its read answered them. */
  sources?: Readonly<Record<string, string | null>>,
): { invalid: BulkInvalidReason; linkDomain?: string | undefined } | null {
  if (!isRecord(after)) return null;
  // With `new_link_domain` or `new_link_domain_unread` the refused link's domain goes with the reason (1010). The run was
  // scanned for credentials as planned, as text; the domain is checked again as the link check
  // read it, which decodes percent-escapes and folds case (`shownLinkDomain`).
  const listForm = list?.source.form ?? null;
  const refusal = verdictTextRefusalOf(after, isRecord(before) ? before : {}, { listForm, storeHost: host, startDomains, runsShortcodes: runsShortcodesOf(listForm, key), sources });
  return refusal === null ? null : { invalid: refusal.reason, linkDomain: shownLinkDomain(refusal, holdsSecret) };
}

export interface BulkPreviewOutcome {
  /** `pending`: the preview waits (budget, rate limit, a 429, a stopped tick) and is
   *  due again at `retryAt`. */
  status: 'done' | 'halted' | 'refused' | 'pending';
  /** The halt reason whose sentence opens `summary`, set with that sentence wherever one is said:
   *  the run's end is told from it, not from the row, which a resume or a purge may have changed
   *  since (`bulkHaltForReaders`). */
  haltReason?: string;
  /** Engine-authored, counts only. Recorded as the trigger's run result. */
  summary: string;
  retryAt?: number | undefined;
  /** Set on a `halted` outcome when the pass found its run no longer its own to read (gone,
   *  ended before its approval, halted by another pass, or moved on). The summary then cannot say
   *  which; the worker reads it from the ledger. */
  gone?: true | undefined;
  /** Set on a `halted` outcome when the pass's loop no longer held its trigger's run lease at the
   *  halt: another engine process took the trigger over and reads the run on. Nothing was written;
   *  the worker leaves the run to that loop. */
  displaced?: true | undefined;
}

export interface BulkPreviewDeps {
  ledger: BulkLedger;
  /** The client for the run's host, or null when the run cannot reach it. `listQuery` is
   *  given while the run's list is read: the query its pages may carry under the read
   *  contract (`withListQuery`). `shopifyRead` is given for a Shopify list: the reads its
   *  client may send (`withShopifyRead`), from this run's ledger rows. */
  clientFor: (run: BulkRunForPreview, listQuery?: ListQueryConstraints, shopifyRead?: ShopifyReadPhase) => ExternalClient | null;
  /** Whether the instance reads Shopify stores in bulk runs (`shopifyBulkReadEnabled`); asked on every tick. */
  shopifyEnabled?: () => boolean;
  budget?: BulkHostBudget | undefined;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** The worker's task signal: a stopped tick ends the loop between targets (§6 Q7). */
  signal?: AbortSignal | undefined;
  /** The host profile's price per call, when it has a per-call cost model. There is no
   *  chat to show an `api_cost` event in, so the tick's result states what it spent. */
  costPerCallUsd?: number | undefined;
  /** The sentences of the outcome's summary, in the instance's notice language; English without. */
  notices?: BulkNotices | undefined;
  /** Runs a halt's write under the trigger's run lease; false when the loop no longer holds it,
   *  and the write does not happen. Without it a halt is written as it comes. */
  underLease?: ((write: () => void) => boolean) | undefined;
}

/** A wait this short is slept through; a longer one ends the tick as `pending`. */
const SLEEP_MAX_MS = 1_000;
/** A 429 is waited out once per target within a tick; a second one ends the tick. */
const MAX_429_PER_TARGET = 1;
/** Floor of a tick's time budget, whatever the run's size. */
const MIN_PREVIEW_BUDGET_MS = 60_000;
const HALT_CONSECUTIVE = 3;
/** When the budget or a rate limit gives no time of its own. */
const DEFAULT_RETRY_MS = 30_000;

const defaultSleep = async (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  await delay(ms, undefined, signal ? { signal } : undefined).catch(() => {});
};

function summarize(ledger: BulkLedger, runId: string, lead: string, say: BulkNotices = BULK_NOTICES.en): string {
  const s = ledger.getStatus(runId);
  if (!s) return lead;
  return `${lead} ${say.previewCounts(s.total - s.changes.invalid - s.unread, s.changes.invalid, s.unread, s.total)}`;
}

/** The fixed reason a read makes a target unplannable, or null when it does not. */
function invalidFor(read: ExternalRead): BulkInvalidReason | null {
  switch (read.kind) {
    case 'not_found': return 'not_found';
    case 'redirect': return 'redirect';
    case 'too_large': return 'target_too_large';
    case 'not_json': return 'not_json';
    // A 4xx answers for the target. A 5xx or a network error may be the host's: the
    // first leaves the target unread for a later tick (`BulkLedger.recordReadFailure`).
    case 'refused': return 'read_failed';
    // The address carries what looks like a secret: a property of the target, the same on
    // every read, so the target is unplannable rather than the run stopped.
    case 'secret': return 'secret_in_target';
    // A GraphQL error the engine has no row for answers for this read, whatever data came with it.
    case 'graphql_error': return 'read_failed';
    default: return null;
  }
}

/** The answers to a metafield definition read after which the run may go on once the store answers. */
const DEFINITION_READ_PASSES: ReadonlySet<ExternalRead['kind']> = new Set(['graphql_error', 'not_found', 'not_json']);

/** The halt a read forces on the whole run, or null. Nothing past it would be sent
 *  any differently, so the first one stops the run instead of collecting N of them. */
function haltFor(read: ExternalRead): BulkHaltReason | null {
  switch (read.kind) {
    case 'no_credential': return BULK_HALT_REASONS.credential;
    case 'store_refused': return BULK_HALT_REASONS[read.reason];
    // A 403 does not say whether the access may not read or this target may not be read.
    case 'unauthorized': return read.status === 403 ? BULK_HALT_REASONS.forbiddenRead : BULK_HALT_REASONS.unauthorized;
    case 'reconnect': return read.why === 'ended' ? BULK_HALT_REASONS.storeAccessEnded : BULK_HALT_REASONS.storeClientMisnamed;
    case 'blocked': return BULK_HALT_REASONS.blocked;
    case 'store_request_refused': return BULK_HALT_REASONS.storeRequestRefused;
    case 'not_granted': return BULK_HALT_REASONS.contract;
    case 'unrecorded': return BULK_HALT_REASONS.unrecorded;
    case 'shop_inactive': return BULK_HALT_REASONS.shopInactive;
    // The engine's own document costs too much: every read would, so the run stops.
    case 'form_cost': return BULK_HALT_REASONS.formCost;
    default: return null;
  }
}

/**
 * Run the preview for one bulk run. Refuses unless the run is an external apply run in
 * `planned` and not halted (plan §6 Q2(a)) — checked again before every target, so a run
 * dropped, halted or moved on in between is not read further.
 */
export async function runBulkPreview(runId: string, deps: BulkPreviewDeps): Promise<BulkPreviewOutcome> {
  const { ledger } = deps;
  const say = deps.notices ?? BULK_NOTICES.en;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const budget = deps.budget ?? BULK_HOST_BUDGET;
  // Imported here as the other callers do: `http.ts` reaches back into core at load.
  const { detectSecretInContent } = await import('../tools/builtin/http.js');
  const holdsSecret = (text: string): boolean => detectSecretInContent(text) !== null;
  const run = ledger.getRunForPreview(runId);
  if (!run) return { status: 'refused', summary: say.noRun };
  const host = externalHostOf(run.targetSystem);
  if (host === null || run.kind !== 'apply') return { status: 'refused', summary: say.noExternalTargets };
  if (run.phase !== 'planned' || run.haltReason !== null) {
    return { status: 'refused', summary: summarize(ledger, runId, say.notReadyToRead(run.phase, run.haltReason !== null), say) };
  }
  // Declared before the first halt: `costed` reads both.
  let client: ExternalClient | null = null;
  // A Shopify list read's clients, one per page: the requests of those done, and the current one.
  let sentBefore = 0;
  let pageClient: ExternalClient | null = null;
  const list = ledger.getListRun(runId);
  // A run planned from a list form that has since been narrowed is stopped, not read: neither
  // its list nor, once listed, its targets. Halted rather than skipped, so it frees its slot
  // and says why. Before the client is built: building it reads the list's form, and a form
  // that is no longer offered has no spec to read.
  // The reason the run holds after a halt: a run that ended before its approval while this pass
  // was reading (the owner discarded it) keeps its end, and the pass tells that end, not its own.
  // Such a run is no longer this pass's own, and the worker is told so (`gone`).
  const storedHalt = (reason: BulkHaltReason): string => ledger.getStatus(runId)?.haltReason ?? reason;
  const goneIf = (held: string, reason: BulkHaltReason): { gone?: true } => (held === reason ? {} : { gone: true });
  // A contained run writes only to the store of its one connection (`runTargetLock`, containment.ts),
  // and reads nowhere else either: asked before any client is built, the list's included, so a run
  // the lock refuses sends nothing. After `storedHalt` and `goneIf`, which `halt` reads.
  const lock = ledger.targetLock(runId, run.targetSystem);
  // A connection being erased halts the run as the erasure itself would: by that name.
  if (lock.kind === 'refused') return halt(lock.cause === 'erasing' ? BULK_HALT_REASONS.connectionErasing : BULK_HALT_REASONS.containedTarget);
  if (list !== null && !isOfferedListSource(list.source)) {
    // A filtered Shopify list fails on its filters (a key or value the rule no longer takes), not on a
    // path; so does any other list whose form and path are still offered.
    const onFilters = list.source.form === SHOPIFY_FILTERED_LIST_FORM || isOfferedListPath(list.source);
    const withdrawn = onFilters ? BULK_HALT_REASONS.listFilterWithdrawn : BULK_HALT_REASONS.listFormWithdrawn;
    if (!leased(() => { ledger.halt(runId, withdrawn); })) return displaced();
    const held = storedHalt(withdrawn);
    return { status: 'halted', ...goneIf(held, withdrawn), haltReason: held, summary: summarize(ledger, runId, say.halted('preview', held), say) };
  }
  const shopify = list !== null && isShopifyListSource(list.source);
  // The form the run's targets are read and written with: a product's, or an image's.
  const shopifyForm = list !== null && isShopifyListForm(list.source.form) ? shopifyWriteFormOfList(list.source.form) : null;
  // Asked on every tick, not only when the run was planned: a run planned while the switch
  // was on sends nothing once it is off.
  if (shopify && !(deps.shopifyEnabled ?? shopifyBulkReadEnabled)()) return halt(BULK_HALT_REASONS.shopifyReadOff);
  const endpoint = shopify ? shopifyGraphqlEndpoint(host) : null;
  // No endpoint: for a store's host the preset pins no API version, a setting of lynox's which
  // resuming does not change; for any other host the store cannot be reached as one.
  if (shopify && endpoint === null) return halt(isShopifyStoreHostName(host) ? BULK_HALT_REASONS.shopifyNoApiVersion : BULK_HALT_REASONS.unavailable);
  // The metafield form writes each field as the store's own definition types it: read before
  // the list's first page, so a field without one sends no list read either.
  const metafieldFields = list !== null && shopifyForm === 'shopify_product_metafields' ? Object.keys(list.source.after).sort() : null;
  if (metafieldFields !== null && ledger.metafieldTypesOf(runId) === null) {
    const unbound = await bindMetafieldDefinitions(metafieldFields);
    if (unbound !== null) return unbound;
  }
  if (shopify && list.state === 'pending') return await readShopifyList(list);
  // Each target is read by the document of the run's form, never by the type its GID names.
  const translation = shopifyForm === 'shopify_product_translation';
  // A metafield run reads its products' texts only for a judge: a run with fixed values reads the
  // metafields and the title and handle that name the product.
  const metafieldTexts = metafieldFields !== null && ledger.isJudgedRun(runId);
  const shopifyRead: ShopifyReadPhase | null = metafieldFields !== null
    ? { phase: 'metafields', targets: ledger.externalTargetKeys(runId), fields: metafieldFields, texts: metafieldTexts }
    : translation ? { phase: 'translations', targets: ledger.externalTargetKeys(runId) }
    : shopifyForm === 'shopify_product' || shopifyForm === 'shopify_media_alt'
      ? { phase: 'read', form: shopifyForm, targets: ledger.externalTargetKeys(runId) }
      : null;
  if (shopify && shopifyRead === null) return halt(BULK_HALT_REASONS.unavailable);
  client = shopify
    ? deps.clientFor(run, undefined, shopifyRead ?? undefined)
    : deps.clientFor(run, list?.state === 'pending' ? listQueryParams(list.source) : undefined);
  if (!client) return halt(BULK_HALT_REASONS.unavailable);
  const targetClient = client;
  if (list?.state === 'pending') return await readList(list, targetClient);

  const unread = ledger.listUnread(runId);
  // A translation run writes only a locale the store has and that is not its primary one: read once
  // before its targets, so a run into a locale the store does not hold reads no product either.
  if (translation && unread.length > 0) {
    const locale = list?.source.locale;
    // A read that failed on the way (a 5xx, a timeout) is tried again within this tick, a few times
    // as a target's read would be, then halts as failures in a row: never left pending for good. The
    // host's spacing between reads is slept within the tick, as for a target's read, so a fast
    // failure does not end the tick and start the count again.
    let got: ExternalRead | null = null;
    for (let tries = 0; got === null || got.kind === 'failed';) {
      if (got !== null && tries >= HALT_CONSECUTIVE) return halt(BULK_HALT_REASONS.consecutiveFailures);
      const wait = budget.take(host, now());
      if (wait > 0) {
        if (wait > SLEEP_MAX_MS) return pending(now() + wait, 'Bulk preview waiting for the host budget.');
        await sleep(wait, deps.signal);
        if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
        continue;
      }
      tries++;
      got = await targetClient.graphqlRead(endpoint!, { form: 'shopify_shop_locales' }, deps.signal);
      if (got.kind === 'failed' && deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
      if (got.kind === 'rate_limited' || got.kind === 'retry_after') return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview waiting for the API rate limit.');
    }
    const stop = haltFor(got);
    if (stop !== null) return halt(stop);
    const standing = got.kind === 'ok' && locale !== undefined ? shopifyLocaleStanding(got.value, locale) : 'unreadable';
    if (standing !== 'published' && standing !== 'unpublished') return halt(BULK_HALT_REASONS.contract);
    // A judged run translates into a language only the code names (`translationLanguageOf`): a
    // locale without one is a defect of the plan, not of a target, so nothing is read for it.
    if (ledger.judgeContextOf(runId).length > 0 && (locale === undefined || translationLanguageOf(locale) === null)) return halt(BULK_HALT_REASONS.contract);
  }
  const deadline = now() + Math.max(MIN_PREVIEW_BUDGET_MS, unread.length * BULK_TARGET_BUDGET_MS);
  let consecutive = 0;
  // The context C a judged run reads (PRD shopify-preset §20.2 item 7): taken from the same read
  // as the before-image and stored beside it, never in it. None for a run without C.
  const contextFields = ledger.judgeContextOf(runId);
  const contextOf = (value: unknown): Record<string, unknown> | undefined => {
    if (contextFields.length === 0) return undefined;
    if (endpoint !== null) return shopifyContextOf(value, contextFields);
    const record = isPlainObject(value) ? value : {};
    return Object.fromEntries(contextFields.map((f) => [f, Object.hasOwn(record, f) ? record[f] : null]));
  };

  for (const seq of unread) {
    if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
    const current = ledger.getRunForPreview(runId);
    if (!current || current.phase !== 'planned' || current.haltReason !== null) {
      return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.previewStopped, say) };
    }
    if (now() > deadline) return halt(BULK_HALT_REASONS.timeBudget);
    const target = ledger.loadExternalTarget(runId, seq);
    if (!target) continue;
    // A translation target names its product and locale in its key: that is what is read.
    const translated = translation ? shopifyTranslationTargetOf(target.key) : null;
    if (translation && translated === null) {
      ledger.recordRead(runId, seq, { invalid: 'bad_key' });
      continue;
    }

    // Every request made for this target, a retry after a 429 included, carries the credential
    // its before-image is read under.
    const carried = targetClient.track();
    let read: ExternalRead | null = null;
    for (let tooMany = 0; read === null;) {
      const wait = budget.take(host, now());
      if (wait > 0) {
        if (wait > SLEEP_MAX_MS) return pending(now() + wait, 'Bulk preview waiting for the host budget.');
        await sleep(wait, deps.signal);
        if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
        continue;
      }
      const got = endpoint !== null
        ? await targetClient.graphqlRead(endpoint, metafieldFields !== null
          ? { form: metafieldTexts ? 'shopify_metafield_read' : 'shopify_metafield_value_read', gid: target.key, fields: metafieldFields }
          : translated !== null ? { form: 'shopify_translation_read', gid: translated.gid, locale: translated.locale }
          : shopifyForm === 'shopify_media_alt'
            ? { form: 'shopify_media_read', gid: target.key }
            : { form: 'shopify_product_read', gid: target.key }, deps.signal)
        : await targetClient.get(target.key, deps.signal);
      if (got.kind === 'rate_limited') return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview waiting for the API rate limit.');
      if (got.kind === 'retry_after') {
        if (tooMany >= MAX_429_PER_TARGET || got.ms > SLEEP_MAX_MS) return pending(now() + got.ms, 'Bulk preview waiting: the host asked to slow down.');
        tooMany++;
        await sleep(got.ms, deps.signal);
        if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
        continue;
      }
      read = got;
    }
    // A request cut short by the stopped tick is not an answer about the target.
    if (read.kind === 'failed' && deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');

    const stop = haltFor(read);
    if (stop !== null) return halt(stop);
    if (read.kind === 'ok' && endpoint !== null && translation) {
      // One text of a product in the run's locale, with the digest of the text it translates. The
      // after-state is narrowed to the target's own text: a list holds one template for all of them.
      const image = shopifyTranslationBeforeImage(read.value, target.key);
      const field = 'invalid' in image ? undefined : Object.keys(image.value)[0];
      if ('invalid' in image) ledger.recordRead(runId, seq, { invalid: image.invalid }, null, undefined, image.title ?? undefined);
      else if (field === undefined) ledger.recordRead(runId, seq, { invalid: 'before_not_object' });
      else {
        const after = { [field]: Object.hasOwn(target.after, field) ? target.after[field] : undefined };
        const markup = planMarkupRefusal(after, image.value, list, host, ledger.startDomainsOf(runId), holdsSecret, target.key, image.sources);
        // A judged run's judge reads the text it translates and the language, from this same read and
        // the code's table, as its context: the bytes `translationRefusal` later holds the verdict to.
        // Without that text, or with one longer than a judge is sent, nothing is sent: never cut.
        const source = image.sources?.[field] ?? null;
        const language = contextFields.length > 0 ? translationLanguageOf(translated!.locale) : null;
        // A target left out is named like one kept: by the title this read answered.
        if (markup !== null) ledger.recordRead(runId, seq, markup, null, undefined, image.title);
        else if (contextFields.length > 0 && language === null) return halt(BULK_HALT_REASONS.contract);
        else if (contextFields.length > 0 && (source === null || source === '')) ledger.recordRead(runId, seq, { invalid: 'translation_no_source' }, null, undefined, image.title);
        else if (contextFields.length > 0 && translationSourceRefusal(source!, language!) !== null) ledger.recordRead(runId, seq, { invalid: translationSourceRefusal(source!, language!)! }, null, undefined, image.title);
        // A text that names a price is left out before a model is asked, so nothing is paid for it;
        // a description past the reading bounds is not read for one, and refused after its verdict.
        else if (contextFields.length > 0 && (htmlFieldsOfListForm(list?.source.form ?? null).includes(field) ? bodyNamesPrice(source!) : textNamesPrice(source!))) ledger.recordRead(runId, seq, { invalid: 'translation_price' }, null, undefined, image.title);
        else {
          // The product's title from this same read names the target in the preview (beside its
          // language, which its key holds); a translation run is never compared by it.
          ledger.recordRead(runId, seq, { before: image.value, digests: image.digests, outdated: { [field]: image.outdated }, sources: image.sources, ...(image.sourceLocale === null ? {} : { sourceLocale: image.sourceLocale }) }, carried(), after,
            image.title, contextFields.length > 0 ? { source, language } : undefined);
        }
      }
      consecutive = 0;
      continue;
    }
    if (read.kind === 'ok' && endpoint !== null && metafieldFields !== null) {
      // A product's metafields, each with the digest a write of it must still find, and the
      // product's title to name it by in the preview.
      const image = shopifyMetafieldBeforeImage(read.value, target.key, metafieldFields);
      if ('invalid' in image) {
        ledger.recordRead(runId, seq, image);
      } else {
        const markup = planMarkupRefusal(target.after, image.value, list, host, ledger.startDomainsOf(runId), holdsSecret, target.key);
        if (markup !== null) ledger.recordRead(runId, seq, markup);
        else {
          const over = beforeOverFields(image.value, target.after);
          if ('invalid' in over) ledger.recordRead(runId, seq, over);
          // What the read holds is the fields' values and the title, never the raw answer: its
          // digests are hex, and their digits would carry numbers the product states nowhere. A judged
          // run's context comes from the same read, beside the before-image, never in it, and what it
          // shows the judge counts as read.
          else {
            const context = contextOf(read.value);
            ledger.recordRead(runId, seq, { before: over.before, digests: image.digests }, carried(), undefined, image.title, context,
              sourceTokensOf({ fields: image.value, title: image.title, context: context ?? null }), image.handle);
          }
        }
      }
      consecutive = 0;
      continue;
    }
    if (read.kind === 'ok' && endpoint !== null) {
      // A product or an image is read under its GID, and must answer as that target; its fields made flat.
      // A run without a form was halted before its reads; none is assumed here either.
      if (shopifyForm === null) return halt(BULK_HALT_REASONS.unavailable);
      const image = shopifyTargetBeforeImage(shopifyForm, read.value, target.key);
      // Stored beside the title only. An image's read answers neither: it keeps the title its run's
      // media list stored (`recordListPage`), and the ledger leaves that as it is (`recordRead`).
      const handleOf = (): string | undefined => shopifyForm === 'shopify_media_alt' ? undefined : shopifyProductHandleOf(read.value) ?? undefined;
      if ('invalid' in image) {
        ledger.recordRead(runId, seq, image);
      } else if (!shopifyInFilter(read.value, list?.source.filters ?? {})) {
        // Shopify's search lists a neighbour spelling too (diacritics folded, PRD shopify-preset
        // §22.4): a product the filter does not name is left out before it is judged or written.
        ledger.recordRead(runId, seq, { invalid: 'not_in_filter' }, null, undefined, shopifyForm === 'shopify_media_alt' ? undefined : productTitleOf(image.value), undefined, undefined, handleOf());
      } else {
        // The seo pair is completed before the target is classified and approved (PRD shopify-preset §16.3).
        const after = shopifyPairedAfter(target.after, image.value);
        const markup = planMarkupRefusal(after, image.value, list, host, ledger.startDomainsOf(runId), holdsSecret, target.key);
        if (markup !== null) ledger.recordRead(runId, seq, markup, null, undefined, shopifyForm === 'shopify_media_alt' ? undefined : productTitleOf(image.value), undefined, undefined, handleOf());
        // The handle is the product's address, not what it states: its digits are no source (`shopifyReadWithoutHandle`).
        else ledger.recordRead(runId, seq, beforeOverFields(image.value, after as ExternalImage), carried(), after === target.after ? undefined : after,
          shopifyForm === 'shopify_media_alt' ? undefined : productTitleOf(image.value), contextOf(read.value), sourceTokensOf(shopifyReadWithoutHandle(read.value)), handleOf());
      }
      consecutive = 0;
      continue;
    }
    if (read.kind === 'ok') {
      // A listed target must still be the element that was listed: the same id in the same
      // field. Read under its address, anything else is not what the owner reviewed.
      const listedId = list === null ? null : target.key.slice(target.key.lastIndexOf('/') + 1);
      if (list !== null && !isSameListItem(read.value, list.source.idField, listedId!)) {
        ledger.recordRead(runId, seq, { invalid: 'list_item_mismatch' });
        consecutive = 0;
        continue;
      }
      const markup = planMarkupRefusal(target.after, read.value, list, host, ledger.startDomainsOf(runId), holdsSecret, target.key);
      if (markup !== null) ledger.recordRead(runId, seq, markup);
      else ledger.recordRead(runId, seq, beforeOverFields(read.value, target.after), carried(), undefined, wooProductNameOf(target.key, read.value) ?? wooVariationLabelOf(target.key, read.value), contextOf(read.value), sourceTokensOf(read.value),
        wooProductSlugOf(target.key, read.value));
      consecutive = 0;
      continue;
    }
    if (read.kind === 'failed') {
      // A first failure leaves the target unread and last in line; a second one, on any
      // later tick, makes it invalid — so a target that always fails cannot keep the run
      // from finishing.
      ledger.recordReadFailure(runId, seq);
      // A host failing three reads in a row is down, not three bad targets.
      if (++consecutive >= HALT_CONSECUTIVE) return halt(BULK_HALT_REASONS.consecutiveFailures);
      continue;
    }
    consecutive = 0;
    const invalid = invalidFor(read);
    if (invalid !== null) ledger.recordRead(runId, seq, { invalid });
  }

  // A stopped tick closes nothing, also when it found no target left to read (another loop read
  // the last ones): it pauses as between two targets, and the worker reads why it stopped.
  if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
  if (ledger.listUnread(runId).length > 0) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview has targets left to read.');
  // A judged run is read for its judge, which goes on in the same effect (`bulk-judge.ts`): its
  // targets have no after-state yet, so reading them does not make it previewed. The judge's own
  // summary is the one the owner gets, so a filter that kept nothing is said there.
  if (ledger.getJudgeRun(runId) !== null) {
    return { status: 'done', summary: costed(summarize(ledger, runId, say.readDone, say)) };
  }
  // A filtered list whose every listed product fell out as `not_in_filter` matched nothing either
  // (PRD shopify-preset §22.2 item 7): it says so as a list that listed none does.
  const noneLeft = list === null ? null : shopifyNoneLeftSentence(list.source.filters, ledger.getStatus(runId), say);
  // Products named by title: a named title no listed product holds is said, as a count.
  const notFound = list === null ? '' : shopifyTitlesNotFoundSentence(list.source.filters, ledger.targetTitles(runId, SHOPIFY_LIST_TITLE_MAX), ledger.getStatus(runId)?.total ?? 0, say);
  // Closed under the trigger's run lease, as a halt is: the loop that reads the run on closes it.
  let finished = false;
  if (!leased(() => { finished = ledger.finishPreview(runId); })) return displaced();
  if (!finished) {
    return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.previewStopped, say) };
  }
  return { status: 'done', summary: costed(summarize(ledger, runId, `${noneLeft ?? say.previewDone}${notFound}`, say)) };

  /**
   * Read the run's list, page by page from the one after the last recorded, until a short
   * page ends it. Every outcome of a page maps to a fixed reason — nothing the provider sent
   * reaches the summary, which the model can read through `task_list`.
   */
  async function readList(listRun: BulkListRun, listClient: ExternalClient): Promise<BulkPreviewOutcome> {
    const { source } = listRun;
    if (isShopifyListForm(source.form)) throw new Error('a Shopify list is read by readShopifyList');
    const perPage = BULK_LIST_FORMS[source.form].perPage;
    const maxPages = maxListPages(source.form);
    // Each page may be tried a few times (a 5xx, a 429), never without bound.
    const maxCalls = maxPages * 3;
    const listDeadline = now() + Math.max(MIN_PREVIEW_BUDGET_MS, (maxPages - listRun.page) * BULK_TARGET_BUDGET_MS);
    let failures = 0;
    for (;;) {
      if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
      const current = ledger.getListRun(runId);
      if (!current || current.state !== 'pending' || current.phase !== 'planned' || current.haltReason !== null) {
        return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
      }
      // The progress is kept page by page, so a tick that runs out of time goes on from here.
      if (now() > listDeadline) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read has pages left to read.');
      const next = current.page + 1;
      if (next > maxPages) return halt(BULK_HALT_REASONS.listTooLarge);
      const cap = listPageCap(current.bytes);
      if (cap === 0) return halt(BULK_HALT_REASONS.listTooLarge);

      let got: ExternalRead | null = null;
      for (let tooMany = 0; got === null;) {
        const wait = budget.take(host!, now());
        if (wait > 0) {
          if (wait > SLEEP_MAX_MS) return pending(now() + wait, 'Bulk list read waiting for the host budget.');
          await sleep(wait, deps.signal);
          if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
          continue;
        }
        if (!ledger.takeListCall(runId, maxCalls)) {
          const still = ledger.getListRun(runId);
          return still?.state === 'pending' && still.phase === 'planned' && still.haltReason === null
            ? halt(BULK_HALT_REASONS.listTooLarge)
            : { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
        }
        const answer = await listClient.get(listPageUrl(host!, source, next), deps.signal, cap);
        if (answer.kind === 'rate_limited') {
          // Nothing was sent: the call is not one of the run's.
          ledger.returnListCall(runId);
          return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read waiting for the API rate limit.');
        }
        if (answer.kind === 'retry_after') {
          if (tooMany >= MAX_429_PER_TARGET || answer.ms > SLEEP_MAX_MS) return pending(now() + answer.ms, 'Bulk list read waiting: the host asked to slow down.');
          tooMany++;
          await sleep(answer.ms, deps.signal);
          if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
          continue;
        }
        got = answer;
      }
      if (got.kind === 'failed' && deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
      const stop = haltFor(got);
      if (stop !== null) return halt(stop);
      if (got.kind === 'failed') {
        // The same page again: a host failing three times in a row is down.
        if (++failures >= HALT_CONSECUTIVE) return halt(BULK_HALT_REASONS.consecutiveFailures);
        continue;
      }
      if (got.kind === 'too_large') return halt(BULK_HALT_REASONS.listTooLarge);
      if (got.kind !== 'ok') return halt(BULK_HALT_REASONS.listUnreadable);
      failures = 0;
      const elements = listPageElements(got.value);
      if (elements === null) return halt(BULK_HALT_REASONS.listNotAList);
      const recorded = ledger.recordListPage(runId, {
        page: next, items: elements.map((e) => listItemKey(host!, source, e)), bytes: got.bytes ?? 0,
      });
      if (!recorded.ok) {
        if (recorded.reason === 'too_large') return halt(BULK_HALT_REASONS.listTooLarge);
        return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
      }
      // A short page is the last one. A full page that adds nothing is a list that pages in
      // circles, or ignores the page asked for: it is not read to the page cap.
      if (elements.length < perPage) break;
      if (recorded.added === 0) return halt(BULK_HALT_REASONS.listNoProgress);
    }
    let closed = 'moved' as ReturnType<BulkLedger['finishList']>;
    if (!leased(() => { closed = ledger.finishList(runId, (keys) => mintBulkContract(host!, keys, source.method ?? undefined)); })) return displaced();
    if (closed === 'moved') {
      return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
    }
    return {
      status: 'done',
      summary: costed(summarize(ledger, runId, closed === 'empty' ? say.listEmpty : say.listWaiting, say)),
    };
  }

  /**
   * Read a Shopify store's product list, or its products' images, page by page after the last
   * product id recorded, until a short page ends it. Each page's client is minted for that page's one body; what bounds the read is
   * what bounds any list's (pages, requests, bytes, the tick's time). A page out of id order
   * stops the run (`listOrder`), and a full page that moves the cursor nowhere (its ids all
   * unusable) is a list that does not progress. The write contract it closes with grants no
   * write verb: the run only reads.
   */
  async function readShopifyList(listRun: BulkListRun): Promise<BulkPreviewOutcome> {
    const { source } = listRun;
    const media = source.form === SHOPIFY_MEDIA_LIST_FORM;
    const maxPages = maxListPages(source.form);
    const maxCalls = maxPages * 3;
    const listDeadline = now() + Math.max(MIN_PREVIEW_BUDGET_MS, (maxPages - listRun.page) * BULK_TARGET_BUDGET_MS);
    let failures = 0;
    // run-group-starter: awaited inside this tick and ended by it (the tick's deadline, a halt,
    // a pending return or the last page): it does not outlive the effect that started it.
    for (;;) {
      if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
      const current = ledger.getListRun(runId);
      if (!current || current.state !== 'pending' || current.phase !== 'planned' || current.haltReason !== null) {
        return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
      }
      if (now() > listDeadline) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read has pages left to read.');
      const next = current.page + 1;
      if (next > maxPages) return halt(BULK_HALT_REASONS.listTooLarge);
      const cap = listPageCap(current.bytes);
      if (cap === 0) return halt(BULK_HALT_REASONS.listTooLarge);
      sentBefore += pageClient?.sent ?? 0;
      // The grant and the body below take the filters from the same stored source: a page sent
      // without them would be refused, and one granted without them would read the whole store.
      // A media list has none.
      const filters = current.source.filters;
      pageClient = deps.clientFor(run!, undefined, media
        ? { phase: 'list', afterId: current.lastId, form: 'shopify_media_list' }
        : { phase: 'list', afterId: current.lastId, filters });
      if (!pageClient) return halt(BULK_HALT_REASONS.unavailable);
      const thisPage = pageClient;

      let got: ExternalRead | null = null;
      for (let tooMany = 0; got === null;) {
        const wait = budget.take(host!, now());
        if (wait > 0) {
          if (wait > SLEEP_MAX_MS) return pending(now() + wait, 'Bulk list read waiting for the host budget.');
          await sleep(wait, deps.signal);
          if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
          continue;
        }
        if (!ledger.takeListCall(runId, maxCalls)) {
          const still = ledger.getListRun(runId);
          return still?.state === 'pending' && still.phase === 'planned' && still.haltReason === null
            ? halt(BULK_HALT_REASONS.listTooLarge)
            : { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
        }
        const answer = await thisPage.graphqlRead(endpoint!, media
          ? { form: 'shopify_media_list', afterId: current.lastId }
          : { form: 'shopify_products_list', afterId: current.lastId, filters }, deps.signal, cap);
        if (answer.kind === 'rate_limited') {
          ledger.returnListCall(runId);
          return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read waiting for the API rate limit.');
        }
        if (answer.kind === 'retry_after') {
          if (tooMany >= MAX_429_PER_TARGET || answer.ms > SLEEP_MAX_MS) return pending(now() + answer.ms, 'Bulk list read waiting: the host asked to slow down.');
          tooMany++;
          await sleep(answer.ms, deps.signal);
          if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
          continue;
        }
        got = answer;
      }
      if (got.kind === 'failed' && deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk list read paused.');
      const stop = haltFor(got);
      if (stop !== null) return halt(stop);
      if (got.kind === 'failed') {
        if (++failures >= HALT_CONSECUTIVE) return halt(BULK_HALT_REASONS.consecutiveFailures);
        continue;
      }
      if (got.kind === 'too_large') return halt(BULK_HALT_REASONS.listTooLarge);
      if (got.kind === 'graphql_error') return halt(BULK_HALT_REASONS.listReadFailed);
      if (got.kind !== 'ok') return halt(BULK_HALT_REASONS.listUnreadable);
      failures = 0;
      const page = media ? shopifyMediaListPage(got.value, current.lastId) : shopifyListPage(got.value, current.lastId);
      if (page.kind === 'not_a_list') return halt(BULK_HALT_REASONS.listNotAList);
      if (page.kind === 'order') return halt(BULK_HALT_REASONS.listOrder);
      // A translation list writes one text per target: each product listed becomes a target per
      // text, in the list's one locale.
      const items = source.form === SHOPIFY_TRANSLATION_LIST_FORM
        ? (source.locale === undefined ? null : shopifyTranslationListItems(page.items, source.after, source.locale))
        : page.items;
      if (items === null) return halt(BULK_HALT_REASONS.contract);
      const recorded = ledger.recordListPage(runId, { page: next, items, bytes: got.bytes ?? 0, lastId: page.lastId });
      if (!recorded.ok) {
        if (recorded.reason === 'too_large') return halt(BULK_HALT_REASONS.listTooLarge);
        return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
      }
      // A run over products named by title reads a few products, never a group: two products may
      // share a title, so the cap is on the products listed, not only on the titles named.
      if (filters['title'] !== undefined && recorded.total > SHOPIFY_LIST_TITLE_MAX) return halt(BULK_HALT_REASONS.listTooLarge);
      if (page.count < (media ? SHOPIFY_MEDIA_LIST_PAGE_SIZE : SHOPIFY_LIST_PAGE_SIZE)) break;
      // A full page whose ids were all unusable leaves the cursor where it was: the next page
      // would be the same one.
      if (page.lastId === current.lastId) return halt(BULK_HALT_REASONS.listNoProgress);
    }
    let closed = 'moved' as ReturnType<BulkLedger['finishList']>;
    if (!leased(() => { closed = ledger.finishList(runId, () => listReadContract(host!, source)); })) return displaced();
    if (closed === 'moved') {
      return { status: 'halted', gone: true, summary: summarize(ledger, runId, say.listStopped, say) };
    }
    return {
      status: 'done',
      summary: costed(summarize(ledger, runId, closed === 'empty' ? (shopifyNoMatchSentence(source.filters, say) ?? say.listEmpty) : say.listWaiting, say)),
    };
  }

  /**
   * Read the store's definition of each metafield the run writes and bind the type each is
   * written as to the run, or halt: a field without exactly one definition of products in
   * `custom` of a type lynox writes stops the run for good (`metafieldDefinitionRefused`).
   * Null once bound; otherwise the outcome to return.
   */
  async function bindMetafieldDefinitions(fields: readonly string[]): Promise<BulkPreviewOutcome | null> {
    if (endpoint === null) return halt(BULK_HALT_REASONS.unavailable);
    const defClient = deps.clientFor(run!, undefined, { phase: 'definitions', fields });
    if (!defClient) return halt(BULK_HALT_REASONS.unavailable);
    const judged = ledger.isJudgedRun(runId);
    const bindings: BulkMetafieldBinding[] = [];
    try {
      for (const field of fields) {
        const key = shopifyMetafieldKeyOf(field);
        if (key === null) return halt(BULK_HALT_REASONS.contract);
        let read: ExternalRead | null = null;
        while (read === null) {
          const wait = budget.take(host!, now());
          if (wait > 0) {
            if (wait > SLEEP_MAX_MS) return pending(now() + wait, 'Bulk preview waiting for the host budget.');
            await sleep(wait, deps.signal);
            if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
            continue;
          }
          const got = await defClient.graphqlRead(endpoint, { form: 'shopify_metafield_definition', key }, deps.signal);
          if (got.kind === 'rate_limited') return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview waiting for the API rate limit.');
          if (got.kind === 'retry_after') return pending(now() + got.ms, 'Bulk preview waiting: the host asked to slow down.');
          read = got;
        }
        if (read.kind === 'failed') {
          if (deps.signal?.aborted) return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview paused.');
          return pending(now() + DEFAULT_RETRY_MS, 'Bulk preview could not read a metafield definition yet.');
        }
        const stop = haltFor(read);
        if (stop !== null) return halt(stop);
        // Only a clear answer without a fitting definition is final as such. An error the store may
        // answer otherwise next time halts until it does; an answer no read of a definition may take
        // (a redirect, a refusal, a value like a key, one too large) is outside the run's contract.
        if (read.kind !== 'ok') return halt(DEFINITION_READ_PASSES.has(read.kind) ? BULK_HALT_REASONS.unavailable : BULK_HALT_REASONS.contract);
        const binding = shopifyMetafieldDefinitionOf(read.value, key);
        if (binding === null) return halt(BULK_HALT_REASONS.metafieldDefinitionRefused);
        // A judged run writes text only (`SHOPIFY_METAFIELD_JUDGE_TYPES`): stopped here, before any
        // target is read or judged. The ledger refuses such a binding too.
        if (judged && !isShopifyMetafieldJudgeType(binding.type)) return halt(BULK_HALT_REASONS.metafieldJudgeType);
        bindings.push(binding);
      }
    } finally {
      sentBefore += defClient.sent;
    }
    let bound = false;
    if (!leased(() => { bound = ledger.bindMetafieldTypes(runId, bindings); })) return displaced();
    return bound ? null : halt(BULK_HALT_REASONS.contract);
  }
  function halt(reason: BulkHaltReason): BulkPreviewOutcome {
    if (!leased(() => { ledger.halt(runId, reason); })) return displaced();
    const held = storedHalt(reason);
    return { status: 'halted', ...goneIf(held, reason), haltReason: held, summary: costed(summarize(ledger, runId, say.halted('preview', held), say)) };
  }
  // A halt or a close under the trigger's run lease: a loop another engine process took the trigger
  // over from neither stops nor closes the run that loop reads.
  function leased(write: () => void): boolean {
    if (!deps.underLease) { write(); return true; }
    return deps.underLease(write);
  }
  function displaced(): BulkPreviewOutcome {
    return { status: 'halted', displaced: true, summary: summarize(ledger, runId, say.previewStopped, say) };
  }
  // A pending outcome is recorded, never pushed, and its lead is English: so is its cost.
  function pending(retryAt: number, lead: string): BulkPreviewOutcome {
    return { status: 'pending', summary: costed(summarize(ledger, runId, lead), BULK_NOTICES.en), retryAt };
  }
  function costed(text: string, sentence: BulkNotices = say): string {
    const n = sentBefore + (pageClient?.sent ?? 0) + (client?.sent ?? 0);
    if (deps.costPerCallUsd === undefined || n === 0) return text;
    return `${text} ${sentence.costs(n, deps.costPerCallUsd)}`;
  }
}
