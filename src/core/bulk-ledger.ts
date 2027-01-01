/**
 * The bulk-run ledger (PRD bulk-changes-reversible §3.1): one row per run that applies
 * a rule to N targets, one row per target holding the before-image read at dry-run
 * time and the after-state the rule would produce.
 *
 * Two surfaces with a hard line between them:
 * - {@link BulkLedger.getStatus} / {@link BulkLedger.listRuns} return COUNTERS and
 *   PHASES only. They are what the model sees (`bulk_status`, the `bulk_plan` result).
 * - {@link BulkLedger.getPreview} returns decrypted before/after/diff per target. It is
 *   the owner's view of a run and must never be wired to a model-facing tool:
 *   before-images are customer data, and a target file may be externally authored.
 * - {@link BulkLedger.chatTargetOf} is the one narrow way from a target to a chat: the owner opens
 *   it on one target. The target's title is the before value where the rule writes `title`; it goes
 *   along on purpose: owner-only, on click, in the untrusted frame.
 *
 * Nothing here writes to a target system either. Approval ({@link BulkLedger.approve}),
 * the per-target claim and outcome, and planning an undo are ledger writes; the effect
 * that touches targets is `bulk-apply.ts`, run by the worker off the trigger the
 * approval arms.
 */
import { isMailProviderTarget } from './bulk-mail-targets.js';
import { createHash, randomUUID } from 'node:crypto';
import type { EngineDb } from './engine-db.js';
import type { UndoKind } from '../types/index.js';
import { TriggerStore, bulkPreviewTriggerId } from './trigger-store.js';
import { BULK_IDLE_RETENTION_DAYS } from './bulk-idle-retention.js';
import { MANDATE_TAG_PREFIX, OWNER_PRINCIPAL, isMandateTag, isOwnerPrincipal, principalFromTag, principalTag, type RequestPrincipal, grantHasEnded } from './request-principal.js';
import { AUDIT_RETENTION_MS } from './audit-retention.js';
import type { ExternalImage, ExternalPlanned } from './bulk-external.js';
import { mergeConnections, type AttachedConnection } from './bulk-connection.js';
import { SHOPIFY_TRANSLATION_LIST_FORM, isShopifyListForm, shopifyWriteFormOfList, type BulkListSource, type BulkListSourceForm } from './bulk-list.js';
import { hiddenAddsToCopy, targetHiddenAdds, type FieldHiddenAdds } from './bulk-hidden-adds.js';
import { claimExcerpts, fieldUnsourced, isHtml, placesOf, readsAsText, targetUnsourced, tokenKey, UNSOURCED_SPANS_MAX, unsourcedPlaces, type FieldPlaces, type FieldUnsourced } from './bulk-unsourced.js';
import { judgeOutliers, targetMarkers, type OutlierFieldKind, type OutlierInput, type OutlierResult, type TargetMarkers } from './bulk-outliers.js';
import { MARKUP_PARSER_RULE_VERSION, MARKUP_RULE_VERSION, canonicalWithinBounds, carriesLinkDomain, checkMarkup, checkTranslatedMarkup, sameHtmlField, shortcodeRefusalOf, htmlFieldsOfFormName, htmlFieldsOfListForm, markupChangesOf, type FieldMarkupChange, type MarkupRefusal } from './bulk-html.js';
import { shopifySavedForm } from './shopify-saved-form.js';
import { canonicalHtml, htmlEqualIgnoringLayout, htmlLayoutForm, withinReadingBounds } from './html-tree.js';
import { SHOPIFY_METAFIELD_NAMESPACE, shopifyClaimAfter, isShopifyMetafieldJudgeType, isShopifyMetafieldKey, isShopifyMetafieldType, isShopifyStoreHostName, shopifyMetafieldField, shopifyMetafieldKeyOf, mediaImageGidNumber, productGidNumber, shopifyTranslationTargetOf, type ShopifyWrite, type ShopifyWriteForm } from './shopify-graphql.js';
import { SHOPIFY_TRANSLATION_BODY_KEY, isShopifyTranslationDigest, isShopifyTranslationValue, shopifyTranslationField } from './shopify-translation-shape.js';
import { isTranslationKey, translatedBodyRefusal, translationRefusal, type TranslationRefusal } from './bulk-translation-checks.js';
import { shopifyBulkReadEnabled, shopifyPairedAfter, shopifySeoEntityFields } from './bulk-shopify.js';
import { isFeatureEnabled } from './features.js';
import { BULK_MAX_TARGETS, BULK_MAX_TOTAL_BYTES, BulkSourceError } from './bulk-plan.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { issueApprovedRunBrand, issueEngineReadBrand, parseStoredContract } from '../tools/contract-proof.js';
import { isReadMethod } from './outbound-write.js';
import { isMeasuredShopifyWrite, isMeasuredWriteForm, writeFormOf } from './bulk-write-forms.js';
import { contextFieldsOfListForm, judgesMetafieldsOfListForm, judgesTranslationOfListForm, judgeAfterBound, normalizeJudgeRule, type JudgeRule, type JudgeRuleSourceRefusal } from './bulk-judge-rule.js';
import type { ModelTier } from '../types/index.js';
import { assertRunTarget, containRunFromRun, containRunFromSource, containRunFromThread, runTargetLock, type RunTargetLock, type Stamp } from './containment.js';
import type { ContainmentMirror } from './history-markers.js';
import { isSharedSuffix } from './public-suffix.js';
import { UNKNOWN_GRANT } from './conversation-grants.js';
import { SCHEMA_REFUSAL_KINDS, type SchemaRefusalKind } from './llm-helper.js';

/** A target's stored `read_*` or `write_*` pair (engine.db v43). */
interface ConnectionColumns {
  read_connection_id: string | null;
  read_grant_id: string | null;
  write_connection_id: string | null;
  write_grant_id: string | null;
}

/** Where an image target sits, as its run's media list answered (v114): plain numbers, NULL for
 *  every other target. */
interface ImageColumns {
  target_image_n: number | null;
  target_image_of: number | null;
  target_parent: number | null;
  target_image_shared: number | null;
}

/** A stored pair as a connection: none when no connection was recorded. */
function connectionOf(id: string | null, grantId: string | null): AttachedConnection | null {
  return id === null ? null : { id, grantId };
}

/** Local target systems a run can plan and write. An external run's system is
 *  `http:<host>` ({@link BulkLedger.recordExternalPlan}); it is planned and previewed,
 *  not written yet. Memory and artifacts are not built (PRD §4 D; §3.1 lists the set). */
export type BulkTargetSystem = 'workspace' | 'data_store';

/** The run's lifecycle (PRD §3.1). A local dry run is recorded straight as `previewed`;
 *  an external one is `planned` until its preview effect has read every target. */
export type BulkPhase = 'planned' | 'previewed' | 'approved' | 'writing' | 'done' | 'aborted' | 'undone';
/** `delete` is only ever planned by an undo: taking back a created target removes it. */
export type BulkChange = 'update' | 'create' | 'delete' | 'unchanged' | 'invalid';
export type BulkRunKind = 'apply' | 'undo';

/** What was at the target before: absent (the rule would create it) or a value. */
/**
 * A target's state before a write, as read. `digests`: on a Shopify metafield target, the
 * `compareDigest` the store answered for each field (`null` for a field the product does not
 * have) — what a write of it must still find, or the store refuses it. Stored with the image, so
 * the checksum covers it; never part of the value, so no comparison, diff or view sees it.
 * `outdated`: on a Shopify translation target, whether the store marked the translation as older
 * than the text it translates — stored beside the value the same way, for the preview to show.
 * `sources`: on a Shopify translation target, the text it translates as the same read answered it
 * (`null` where the store answered none). Stored beside the value, so the checksum covers it and
 * the digest pins it; the checks of a translation against its source take it from here and from
 * nowhere else — never from the plan or a model.
 * `sourceLocale`: the locale the store named that text's language by, for the page to name it.
 * Absent where the store answered none, and on a run read before it was kept.
 */
export type BeforeImage = { absent: true } | { absent: false; value: unknown; digests?: Readonly<Record<string, string | null>>; outdated?: Readonly<Record<string, boolean>>; sources?: Readonly<Record<string, string | null>>; sourceLocale?: string };

/** A before-image as a view shows it: the digests left out. */
function shownBefore(before: BeforeImage | null): BeforeImage | null {
  return before === null || before.absent ? before : { absent: false, value: before.value };
}

/** The texts a translation target translates, as its read kept them beside the before-image. */
function originalsOf(image: BeforeImage): { field: string; text: string | null; locale?: string }[] {
  if (image.absent || image.value === null || typeof image.value !== 'object') return [];
  const { sources, sourceLocale } = image;
  return Object.keys(image.value).map((field) => ({
    field, text: sources !== undefined && Object.hasOwn(sources, field) ? sources[field] ?? null : null,
    ...(sourceLocale === undefined ? {} : { locale: sourceLocale }),
  }));
}

/** One metafield a run writes: its namespace, key and the type the store's definition holds. */
export interface BulkMetafieldBinding { readonly namespace: string; readonly key: string; readonly type: string }

/**
 * The bindings as the ledger stores and hashes them, sorted by namespace then key, or null when
 * one does not fit: a namespace other than `custom`, a key the engine does not write, a type
 * outside the closed list, a key twice, or none at all.
 */
export function canonicalMetafieldBindings(bindings: readonly BulkMetafieldBinding[]): string | null {
  if (bindings.length === 0) return null;
  const sorted = bindings.map((b) => ({ namespace: b.namespace, key: b.key, type: b.type }))
    .sort((a, b) => a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const [i, b] of sorted.entries()) {
    if (b.namespace !== SHOPIFY_METAFIELD_NAMESPACE || !isShopifyMetafieldKey(b.key) || !isShopifyMetafieldType(b.type)) return null;
    if (i > 0 && sorted[i - 1]!.key === b.key) return null;
  }
  return JSON.stringify(sorted);
}

/** The field a data-store plan could not write on a row, with the value it planned for it: the
 *  value is left out where it holds a secret. For the owner's page only, never the model's. */
export interface BulkRejectedValue {
  field: string;
  value?: unknown;
}

/** One target as planned. `invalid` targets carry an `error` category and no after. */
export type PlannedTarget =
  | {
    key: string; before: BeforeImage; after: unknown;
    /** A data-store target's `_source_grants` before the run writes it: what an undo writes back
     *  ({@link BulkLedger.planUndo}). Null or absent is unknown, and so is every absent row. */
    beforeGrants?: readonly string[] | null | undefined;
    /** What a data-store row is known by on the owner's page: a cell of its before-image. */
    title?: string | undefined;
  }
  | {
    key: string; invalid: BulkInvalidReason;
    /** A refused data-store row as it stands, and what the plan could not write on it, for the
     *  owner's page ({@link BulkLedger.getPreview}). */
    before?: BeforeImage | undefined;
    rejected?: BulkRejectedValue | undefined;
    title?: string | undefined;
  };

/**
 * Why a target could not be planned. A FIXED vocabulary on purpose: the count per
 * reason is what the model is told, and a free-text reason would carry the target's
 * own (possibly externally authored) strings into the model's context.
 */
export type BulkInvalidReason =
  | 'path_outside_workspace'
  /** exists but is not a readable regular file (a directory, a device, no permission) */
  | 'unreadable'
  | 'target_too_large'
  | 'after_not_text'
  /** the file's bytes are not UTF-8, so no text before-image would be its real content */
  | 'not_text'
  | 'unknown_column'
  /** a `subject` column: converting it would create a subject, which a dry run must not */
  | 'subject_column'
  | 'bad_value'
  | 'bad_key'
  // External targets (`http:<host>`):
  /** not an HTTPS URL on the run's host without port, user info, query or fragment */
  | 'bad_url'
  /** the after-state is not a non-empty JSON object */
  | 'after_not_object'
  /** a field of the after-state or of the target is not a JSON scalar */
  | 'field_not_scalar'
  /** the target lacks a field the run would write, so undo could not restore it */
  | 'field_missing'
  /** the target is not a JSON object */
  | 'before_not_object'
  /** the target does not exist — a PATCH cannot create it */
  | 'not_found'
  /** the target answered with a redirect, which a run never follows */
  | 'redirect'
  /** the target's body is not JSON */
  | 'not_json'
  /** the host refused to serve the target, or failed to */
  | 'read_failed'
  /** the after-state holds something shaped like a credential */
  | 'secret_in_after'
  /** The target's address looks like it carries a secret; it is never requested. */
  | 'secret_in_target'
  /** The target is a mail provider's API (`isMailProviderTarget`); a bulk run never writes one. */
  | 'mail_api'
  /** The after-state sets a field whose value sets off an effect at the provider
   *  (`OUTBOUND_EFFECT_FIELDS`); a bulk run never writes one. */
  | 'effect_field'
  /** The after-state sets a WooCommerce field whose stored value no read returns
   *  (`shownOnlyFieldOf`): an undo could not restore it. */
  | 'shown_form_only'
  // Elements of a list source (`bulk-list.ts`):
  /** the list element is not a JSON object */
  | 'list_item_not_object'
  /** the list element has no id field */
  | 'list_item_no_id'
  /** the element's id is not a whole number or a plain token, so it cannot be an address */
  | 'list_item_bad_id'
  /** the element's address would lie outside the list's path */
  | 'list_item_outside_list'
  /** the target read at the element's address is not the element that was listed */
  | 'list_item_mismatch'
  /** a product held more media than its list page reads: those past it are not listed */
  | 'list_item_truncated'
  /** a filtered Shopify list's search listed a product whose product type, vendor or status is not
   *  the filter's value up to ASCII letter case (Shopify folds diacritics; PRD shopify-preset §22.4) */
  | 'not_in_filter'
  /** An undo would write back an `actual` whose read-back held markup the write never sent
   *  (`shop_added_markup`, PRD shopify-preset §21.2 item 7 (b)): never the owner's state. */
  | 'shop_added_markup'
  /** A new run's before-image is, in an HTML field, a value an earlier write read back with markup
   *  it never sent (`shop_added_markup`, any family): writing it would take the store's
   *  addition as the owner's state, and an undo of this run would write it back. */
  | 'before_has_shop_markup'
  // A run with a judge (`bulk_judge`, PRD bulk-loop §3.1):
  /** the target's current state holds something shaped like a credential, so it is not sent to a model */
  | 'secret_in_before'
  /** a field of the context C (`JudgeRule.context`) holds something shaped like a credential, so
   *  the target is not sent to a model; which field is recorded beside it (`context_secret_field`) */
  | 'secret_in_context'
  /** the model's reply was cut off before its verdict was complete */
  | 'cut_off'
  /** the model's verdict did not fit the rule's schema */
  | 'verdict_invalid'
  /** the verdict said to change the target (`keep: false`) and gave no new values */
  | 'verdict_without_after'
  /** the canonical form of a verdict's HTML field is longer than the rule's bound for it, which the
   *  raw verdict kept (PRD shopify-preset §21.2 item 5, N6) */
  | 'html_too_long'
  // What a value may not add over the before-image (PRD shopify-preset §20.2 item 5,
  // `bulk-html.ts`). Every code of `MarkupRefusal` is one of these; the type below holds it so.
  /** a verdict for a text field that is not HTML adds `<`, `>` or a tag (S20-2) */
  | 'markup_in_text'
  /** a title or SEO value holds a link, an address or `<` (PRD shopify-preset §23, `seo-text.ts`) */
  | 'seo_text_refused'
  // A translation against the German text it translates, as the read stored it (`sources` on the
  // before-image; `translationRefusal`, bulk-translation-checks.ts). Never against the plan or a model.
  /** a translation states a link (a script scheme such as `javascript:` included), an e-mail address, a phone number or a character reference its source does not */
  | 'translation_new_mark'
  /** a translated title or SEO text holds a link, an e-mail address or a bare domain its source does not (`checkSeoText`): a link and an address are refused even where the source states them */
  | 'translation_seo_mark'
  /** a translation states a number its source does not, as often and with the same unit */
  | 'translation_new_number'
  /** the text to translate or its translation names a price (`namesPrice`): left out, before a model is called where the text to translate does */
  | 'translation_price'
  /** a translation holds a character its source does not that is outside the set any target may hold (`allowedChar`: a sign such as €, ™ or ², an emoji, a letter of another script or of Latin Extended-B), or a control, format, line or paragraph separator character, which no target holds even where its source does (`translationRefusal` and `translatedBodyRefusal`, bulk-translation-checks.ts; a translated description may hold a tab, line feed, carriage return or form feed, read as a space); or a translated description holds a hidden character more often than its source does (`hidden_char`, `checkTranslatedMarkup`) */
  | 'translation_foreign_char'
  /** a translated title or SEO text holds `<` */
  | 'translation_markup'
  /** a translated description's markup is not its source's (`checkTranslatedMarkup`) */
  | 'translation_body_markup'
  /** a translated description holds an element, an attribute, a style value or a link kind no translation may write, or a script scheme or a tag inside an `alt` or `title`, whatever its source holds */
  | 'translation_body_not_allowed'
  /** a translated description is larger or nested deeper than the markup check reads or cannot be read as HTML, leaves an element, a tag or a comment open at its end, or reads as another tree once serialised */
  | 'translation_body_unreadable'
  /** a translated description holds a tag the parser drops, such as an end tag without its start (`droppedTagsOf`) */
  | 'translation_body_dropped_tag'
  /** the source of a translated description is larger or nested deeper than the markup check reads or cannot be read as HTML, or holds what leaves a translation nothing to keep to */
  | 'translation_body_source'
  /** a translated description's Liquid placeholders are not its source's, byte for byte and in order, or the source's own read in its bytes and in its tree differ */
  | 'translation_body_placeholder'
  /** a translated description writes a `[`, which no translated description may, whatever its source holds */
  | 'translation_body_bracket'
  /** a translated description's `alt` or `title` holds a word the source does not hold, with `//`, an `@`, a dot before a letter, four dotted numbers or the start `mailto:`, `tel:` or `data:`; read also across a tab or line break, where two words join (`wordsOf`) */
  | 'translation_body_attribute_word'
  /** a translated meta title or meta description is longer than search results show */
  | 'translation_too_long'
  /** a translation is far shorter or far longer than its source */
  | 'translation_length'
  /** a translation is empty */
  | 'translation_empty'
  /** the store answered no text to translate, or an empty one */
  | 'translation_no_source'
  /** the text to translate is longer than a judge is sent one text (`translationSourceRefusal`): never cut, so not translated */
  | 'translation_source_too_long'
  /** the text to translate is within that, but its context as sent is longer than a judge is sent (`translationSourceRefusal`) */
  | 'translation_context_too_long'
  /** a value adds a hidden character its field did not hold as often (M5) */
  | 'hidden_char'
  /** an HTML value adds an element outside the allowlist */
  | 'element_not_allowed'
  /** an HTML value adds an attribute outside the allowlist */
  | 'attribute_not_allowed'
  /** an HTML value changes the content of code its field holds (a `script`, a `style`) */
  | 'content_changed'
  /** an HTML value adds or changes a comment */
  | 'comment_added'
  /** an HTML value adds an image */
  | 'new_img'
  /** an HTML value links to a domain that is neither the store's, its field's, nor on the start list */
  | 'new_link_domain'
  /** a value links to a domain that is neither the store's nor on the start list, and its field's
   *  before-image is past the reading bounds: whether the field links there is not known */
  | 'new_link_domain_unread'
  /** an HTML value holds a link whose scheme is not https, http or a checked mailto */
  | 'url_scheme'
  /** an HTML value holds a link with a control character, U+FFFD or a backslash */
  | 'url_control_char'
  /** an HTML value whose serialised form parses to another tree, or that ends open */
  | 'not_canonical'
  /** an HTML value carries a tag the fragment drops but the page reads, which its field does not hold */
  | 'markup_dropped'
  /** as `markup_dropped`, with attributes, and the field's current value carries it already: only
   *  the owner removing it in the shop lets the field be written. No longer recorded since the run
   *  sends the canonical form (1130); kept for rows recorded before. */
  | 'markup_dropped_before'
  /** an HTML value holds a shortcode whose text the canonical form the run sends would change */
  | 'shortcode_changed'
  /** an HTML value of a shop that runs shortcodes adds one its field does not hold as often */
  | 'shortcode_added';

/** The rule kinds a schema refusal names. */
const BULK_REFUSAL_KINDS: ReadonlySet<string> = new Set(SCHEMA_REFUSAL_KINDS);

/**
 * With `verdict_invalid`: the field of the run's rule the judge's answer broke, the rule's kind
 * and its bound. Every part comes from the rule's schema, never from the value the model
 * wrote; the target keeps it so the owner and support can tell a refusal from a provider fault.
 */
export interface BulkRefusalDetail {
  field: string;
  kind: SchemaRefusalKind;
  limit?: number;
}

/** `value` as a {@link BulkRefusalDetail}, or null: a field name of at most 80 characters, a known kind, a finite bound. */
function refusalDetailShape(value: unknown): BulkRefusalDetail | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { field, kind, limit } = value as Record<string, unknown>;
  if (typeof field !== 'string' || field === '' || field.length > 80) return null;
  if (typeof kind !== 'string' || !BULK_REFUSAL_KINDS.has(kind)) return null;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit))) return null;
  return { field, kind: kind as BulkRefusalDetail['kind'], ...(typeof limit === 'number' ? { limit } : {}) };
}

/** Why a field of a judged target kept its value although the verdict did not keep the target
 *  (`foundOverBefore`, bulk-judge.ts): the judge left it out, or a literal field's value was not
 *  found in the context, nowhere (`not_found`) or only in a text the check does not read.
 *  `no_data`: the judge set no field and said what the data do not give (`missing`), the third
 *  outcome of an `envelope2` verdict beside keep and after — every field of the rule keeps its
 *  value, and the target is not written, as a deselected one is not. */
export type UnwrittenReason = 'omitted' | 'not_found' | 'source_unread' | 'no_data';
const UNWRITTEN_REASONS: ReadonlySet<string> = new Set<UnwrittenReason>(['omitted', 'not_found', 'source_unread', 'no_data']);

/** A field a judged target left unwritten, with why ({@link UnwrittenReason}). `missing`: only with
 *  `no_data`, the judge's own line on what the data do not give — model text, kept as one line. */
export interface BulkUnwrittenField {
  field: string;
  reason: UnwrittenReason;
  missing?: string;
}

/** The judge's `missing` line as it is kept: one line (every control and line-separator character
 *  a space, runs of space one), trimmed; null for a value that is not a string or leaves nothing.
 *  Its length the judge's call schema bounds before it arrives here. */
export function missingLineOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Zero-width and direction-override characters go first: the line checked for a secret is then
  // the line that is kept and shown, not one a split key hides in.
  const line = value.replace(/[\u200b-\u200d\ufeff\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return line === '' ? null : line;
}

/** `value` as a {@link BulkUnwrittenField}, or null: a field name of at most 80 characters and a
 *  known reason; with `no_data` also its `missing` line, which no other reason carries. */
function unwrittenShape(value: unknown): BulkUnwrittenField | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { field, reason, missing } = value as Record<string, unknown>;
  if (typeof field !== 'string' || field === '' || field.length > 80) return null;
  if (typeof reason !== 'string' || !UNWRITTEN_REASONS.has(reason)) return null;
  if (reason !== 'no_data') return { field, reason: reason as UnwrittenReason };
  const line = missingLineOf(missing);
  return line === null ? null : { field, reason: 'no_data', missing: line };
}

/** Whether a target's unwritten fields are the third outcome: some, and every one `no_data`. */
export function isNoData(unwritten: ReadonlyArray<BulkUnwrittenField>): boolean {
  return unwritten.length > 0 && unwritten.every((u) => u.reason === 'no_data');
}


/** Every markup refusal is a reason a target can record. */
const _markupRefusalsAreReasons: MarkupRefusal extends BulkInvalidReason ? true : never = true;
void _markupRefusalsAreReasons;

/** A deselect or reselect: the run's new checksum, or why nothing moved. `not_writing`: the
 *  target does not write (deselect) or is not deselected (reselect). */
export type BulkSelectOutcome =
  | { ok: true; checksum: string }
  | { ok: false; reason: 'not_found' | 'wrong_phase' | 'atomic_undo' | 'checksum' | 'not_writing' | 'purged' };

export interface BulkRunStatus {
  id: string;
  createdAt: string;
  /** Wider than {@link BulkTargetSystem} on purpose: the column is meant to hold the
   *  systems not built yet (`http:<host>`, …), and a status read must not break on them. */
  targetSystem: string;
  /** The data-store table a `data_store` run changes, so the owner can tell two runs on two
   *  tables apart; null for every other system. */
  targetCollection: string | null;
  phase: BulkPhase;
  undo: UndoKind | 'mixed';
  total: number;
  /** Targets of a `planned` external run not read yet. Their change is not known, so
   *  {@link changes} counts them as `update` until the read decides. */
  unread: number;
  /** Per change, the targets the owner did not take out (a deselected target is counted only
   *  in {@link deselected}, so an `update` taken out does not read as one that will be written). */
  changes: Record<BulkChange, number>;
  /** Targets the owner took out of the run before approving it (PRD shopify-preset §20.2 item 4). */
  deselected: number;
  invalidReasons: Partial<Record<BulkInvalidReason, number>>;
  applied: number;
  /** Of {@link applied}, the targets found already holding their planned value with no send of
   *  this run that may have landed ({@link FOUND_SQL}): someone else set the value. Those never
   *  sent to take no place of the cap; one the host refused a send to took it with that send. */
  foundAsPlanned: number;
  /** Written targets whose read-back held markup the write never sent (`shop_added_markup`). The
   *  page loads every target while one is marked, whatever the run halted on since. */
  shopAddedMarkup: number;
  /** Written targets whose store kept an HTML field otherwise than sent, within what the run may
   *  write (`host_rewrote`): counted and named, not halted (PRD shopify-preset §21.2 item 6). */
  hostRewrote: number;
  /** Targets whose write failed and that stand failed now. A resume tries them again, except
   *  one that failed on what it would send (`secret`), which stays failed and stays counted. */
  failed: number;
  /** The most different targets the approval lets the write verb reach; null before an approval. */
  maxTargets: number | null;
  /** Targets that failed in at least one pass, whether or not a later pass wrote them. Null for a
   *  run approved before this was recorded: its earlier passes are not known, so a page says
   *  "at least {@link failed}" instead. */
  failedOnce: number | null;
  /** Targets this pass recorded as failed whose send is unclear now ({@link heads} `unclear`):
   *  a timeout counts toward the failure-rate halt, and the halt names it apart. */
  passUnclear: number;
  /** How many targets may fail in one pass without the failure-rate halt; the next failure
   *  halts it ({@link bulkFailureLimit}). */
  failureLimit: number;
  /** The targets a resume tries again: writing, not written, not taken back, and not failed on
   *  what they would send (`secret`). Every failure of the next pass is one of these, so it
   *  bounds that pass's failures — the cap does not, a target can fail before it is sent to.
   *  A bound, not a forecast: a target a dead loop claimed under {@link BULK_CLAIM_STALE_MS} ago
   *  waits for a later pass. */
  resumeOpen: number;
  /** Of {@link resumeOpen}, the most the next pass may send the write verb to under the run's
   *  current cap ({@link bulkWriteCap}); a resume with a new maximum changes it. Fewer are sent
   *  to when targets fail before the send, are found already written, or were left unclear by
   *  an earlier send ({@link sentUnknown}); a target found so and never sent to takes no place,
   *  so the pass reads on to the next one. Below
   *  {@link resumeOpen} when the cap stops the pass first. */
  resumeTries: number;
  /** Of {@link resumeTries}, the targets the next pass sends the write verb to at most: not one
   *  with an earlier send still unclear ({@link sentUnknown}, and one in conflict too), which
   *  the pass reads at the host, records as written if it holds the planned value, and never
   *  sends again. Zero with unclear targets open: writing on then only checks them. */
  resumeSends: number;
  /** Targets not written because they no longer held their expected state (§3.5). */
  conflicts: number;
  /** Targets of an external run that a send reached without a clear answer, and that are not
   *  written, taken back or a conflict: the change may have arrived, so the run does not send
   *  to them again. Counted from the halt that left them so, not only once a later pass has
   *  recorded them `sent_unknown`. */
  sentUnknown: number;
  /** An external write run whose every target of {@link sentUnknown} an undo found as before
   *  (the condition of {@link PreviewTarget.undoFoundBefore}, read on the target whether or not it
   *  carries an error), where a new undo can be planned now: a change that still arrives is taken
   *  back by another undo, not by a new plan. Set only where it holds. */
  undoFinished?: true | undefined;
  /** Targets taken back since — by an undo run, or an atomic run's rollback. Applied ones, and
   *  for a run that is not atomic also one an external undo took back after a send that was
   *  never recorded. Not one an atomic rollback found unrecorded and settled. */
  undone: number;
  /** Every target of the run in exactly one class ({@link BULK_HEADS}), from one grouped read:
   *  the classes sum to {@link total}. The counts above may overlap (a failed write whose send
   *  is also unclear, a conflict a second loop wrote); these do not. */
  heads: Record<BulkHead, number>;
  kind: BulkRunKind;
  atomic: boolean;
  sourceRunId: string | null;
  /** The run the owner started in this one's place, ending it before its approval (halt
   *  `superseded`); null for every other run, and for one superseded before the engine kept it. */
  supersededBy: string | null;
  /** An external run's write verb, from its contract; null for a local run. */
  writeMethod: string | null;
  /** An external run may be approved for more than one target (a probe is confirmed for
   *  its host and verb, or it is local). */
  probeConfirmed: boolean;
  /** An external run's write form ({@link writeFormOf}): `unmeasured` when any target is a form
   *  nobody has measured; approving it then takes an explicit confirmation, and it writes one
   *  target first in every run. Null for a local run and for a list not read yet. For the owner's surfaces only: the
   *  text the model reads (`formatStatus` in the bulk tools) does not print it. */
  writeForm: 'measured' | 'unmeasured' | null;
  /** `keyed`: the approval checksum is an HMAC under the vault key, so only the engine can
   *  produce one that matches. `unkeyed` (no vault key): plain SHA-256 — it still detects
   *  a run that changed by accident, but whoever can write the engine database can change
   *  the run and recompute it, so it does not bind the approval to what was shown. */
  checksumBinding: 'keyed' | 'unkeyed';
  /** Relayed to the model by `bulk_status`, so only ENGINE-authored text may ever be
   *  written here — a {@link BULK_HALT_REASONS} value, never an API response or error. */
  haltReason: string | null;
  /** A list run's source and how far its read got; null on any other run. Planner-authored
   *  and engine-counted only — nothing the list's provider returned. */
  list: BulkListStatus | null;
  /** Model spend booked for this run, in USD (PRD bulk-loop §3.3): what the calls were
   *  charged at, not the estimate made before each call. A model without a registered
   *  price is charged at the fallback rate, so there the booking is an estimate too.
   *  0 for a run that called no model. */
  costUsd: number;
  /** The most this run may spend on model calls, set by the owner at the start of a run
   *  with a judge; null when none was set. */
  costCapUsd: number | null;
  /** A run whose after-states a model decides (`bulk_judge`, PRD bulk-loop §3.1): its tier and
   *  how many targets have no verdict yet, and how many have one (refused by the judge included,
   *  so `judged + unjudged` is what the judge has read or still reads; a target its read step
   *  turns invalid leaves both). Null on every other run. Counts only — the
   *  rule's text is the owner's, shown by the owner's route, never in a status. */
  /** `sourceUnread`: the literal values the judge left unwritten because they stood only in a text
   *  the check does not read ({@link UnwrittenReason} `source_unread`), over the targets whose
   *  verdict stands. `noData`: the targets the judge gave no new value because the data did not
   *  give it ({@link UnwrittenReason} `no_data`), over the same targets. */
  judge: { tier: ModelTier; unjudged: number; judged: number; sourceUnread: number; noData: number } | null;
  /** The link domains the owner allowed at the start of a judged run, besides the store's own
   *  (PRD shopify-preset §20.2 item 5, S20-4); null where none were given. */
  startDomains: string[] | null;
  /** Its contents were emptied after {@link BULK_IDLE_RETENTION_DAYS} days without activity ({@link BulkLedger.purgeIdleRuns}):
   *  the counts stand, and it can no longer be undone or continued. */
  purged: boolean;
}

export interface BulkListStatus {
  state: ListState;
  path: string;
  filters: BulkListSource['filters'];
  idField: string;
  /** Null for a Shopify list, which only reads. */
  method: string | null;
  after: ExternalImage;
  pagesRead: number;
}

/** Shown wherever a run is approved or its checksum presented, when the instance has no
 *  vault key: the weaker variant runs, but it says so (the same rule as an unencrypted
 *  backup). */
export const BULK_UNKEYED_CHECKSUM_NOTE =
  'This instance has no vault key, so the approval checksum is a plain SHA-256: it catches a run that ' +
  'changed by accident, but whoever can write the engine database can change the run and recompute it. ' +
  'It does not bind your approval to what you were shown. Set a vault key for a checksum that does.';

/**
 * Why a kind of resource a run writes has no probe that holds ({@link BulkLedger.probeBlockFor}):
 * `none`, no confirmed probe for that kind; `wrong_form`, the confirmed probe for that kind does not
 * vouch for a measured write of it (its target was not one, or is gone); `filed_measured`, the run writes the kind in an unmeasured form, and its
 * own confirmation was filed under the plain kind because its probe target was a measured write;
 * `other_run`, another run confirmed an unmeasured probe of that kind, which widens only that run; `own_missing`, the run
 * writes the kind in an unmeasured form and has no probe of its own.
 */
export type BulkProbeCause = 'none' | 'wrong_form' | 'filed_measured' | 'other_run' | 'own_missing';
/** `kind`: the resource path the probe is filed under (`/products/`), or for a Shopify run its
 *  write form (`shopify_product`), which is the kind its probe is filed under; never prefixed. */
export interface BulkProbeMissing { kind: string; cause: BulkProbeCause }
/**
 * Where an approved run stands towards a probe of its own, read from its targets: `write_one`,
 * nothing applied, and writing on under a maximum of one sends a target: before any send, one a
 * resume tries again; after one, a target the host clearly refused every send to; `confirm`, its one
 * applied target is a probe the owner can confirm ({@link BulkLedger.probeKey}), and confirming it
 * would file a row this run does not hold (not confirmed yet, or another run's confirmation has
 * since taken the row); `too_many`, more
 * than one target applied, so it can no longer be a probe; `already_first`, its one applied target
 * is recorded as already holding the value and is no probe: no send of this run's to it is still
 * unclear (a run from before sends were told apart from finds, or a send the host refused), or
 * the run has not stopped yet. One this run sent to without a clear answer and then found so is
 * `confirm` once the run stopped. Null where none of these is known:
 * a run not approved yet, one whose probe is confirmed already, one whose single applied target
 * is neither, or one that applied nothing and whose writing on would send nothing: no target a
 * resume tries again (only `secret` ones left), or, after a send ({@link sentCount}), none the
 * host clearly refused (a send without a clear answer is never sent again, and that send took the
 * one place). A fact about the run, not advice: whether a step helps also depends on `missing`.
 */
export type BulkProbeStep = 'write_one' | 'confirm' | 'too_many' | 'already_first';
/**
 * The most targets a judged run may write on a host and form before an earlier judged run there
 * was approved for at most this many, each of its rows came on screen, and the owner confirmed having
 * looked through its verdicts.
 */
export const FIRST_JUDGED_RUN_MAX = 50;
/** `bulk_runs.first_approved_max` of a run approved wide (no cap, or above 50) before the first judged
 *  run rule, set by the migration that added it: the rule does not hold such a run, and it opens no
 *  host and form. */
const APPROVED_BEFORE_FIRST_RUN_RULE = -1;
/**
 * How many verdicts of a judged run the engine draws at random for the owner to read before its
 * approval, unless the run is its host and form's first ({@link FIRST_JUDGED_RUN_MAX}); all of them
 * where a run holds fewer. The verdicts marked as different from the rest come on top.
 */
export const JUDGED_SAMPLE_SIZE = 30;
/** Why a judged run may not be approved yet: the owner's page has not shown every verdict of its
 *  sample ({@link JUDGED_SAMPLE_SIZE} drawn, plus the marked ones). */
export interface BulkSampleBlock {
  /** The verdicts the page must show, in plan order. */
  seqs: number[];
  seen: number;
  total: number;
}
/** The phases in which the owner's page reports the verdict rows that came on screen, and the owner
 *  may confirm having looked through them. A run that ended before it was confirmed never counts;
 *  the next run within the first run's size is the way on. */
export const SEEN_PHASES: readonly BulkPhase[] = ['previewed', 'approved', 'writing'];
/** Why a judged run may not go past {@link FIRST_JUDGED_RUN_MAX} targets: the kinds (resource
 *  paths, or a Shopify write form) on its host without such an earlier run. */
export interface BulkFirstRunBlock {
  max: number;
  missing: string[];
}

/** Where a run writes: its host, its Shopify form if any, and the method and kinds of resource. */
export interface BulkWriteKeys { host: string | null; form: ShopifyWriteForm | null; method: string | null; kinds: string[] }

/** Why a run may not go past one target, and where it stands. */
export interface BulkProbeBlock {
  missing: BulkProbeMissing[];
  step: BulkProbeStep | null;
  /** With `step` null only: writing on sends nothing because every target it could still send
   *  failed on what it would send (`secret`); the owner takes that out before planning again.
   *  Absent where any target is held for another reason. */
  stuck?: 'secret';
}

/** What an undo is refused with when it would put back a run taken back before its earlier
 *  phase was stored ({@link BulkLedger} `phaseNotKept`). Read by whoever calls the HTTP API. */
export const BULK_PHASE_NOT_KEPT =
  'This run was undone before lynox kept the phase a run had before its undo, so it cannot be reapplied. Nothing was written. ' +
  'To write its values again, plan a new bulk run with the same targets and values; it needs its own approval.';

export { BULK_IDLE_RETENTION_DAYS };

/**
 * Why a run stopped short. FIXED texts: `halt_reason` reaches the model through
 * `bulk_status`, and anything else written there — an error message, a file's content
 * — would carry a target's strings into the model's context.
 */
export const BULK_HALT_REASONS = {
  awaitingStart: 'waiting for the owner to start reading the targets',
  failureRate: 'more than 5 % of the targets failed',
  consecutiveFailures: 'three targets in a row failed',
  timeBudget: 'the run used up its time budget',
  expired: 'the approval expired',
  // A read the retention sweep halts in a family idle for as long, in the pass that empties it
  // (`haltIdleReads`): such a run is always emptied too.
  // bulk_status does not say the run is emptied, so the reason says it cannot go on. It names what
  // holds for every such run by the sweep's clock: no start and no approval for as long.
  idle: `the run had not been started or approved in more than ${BULK_IDLE_RETENTION_DAYS} days, so lynox stopped it and cleared its contents. It cannot be continued or taken back`,
  checksum: 'the run no longer matches what was approved',
  maxTargets: 'the approved maximum number of targets is reached',
  probeRequired: 'more targets need a confirmed probe for this write form',
  atomicRolledBack: 'a target of an atomic run could not be written; the targets written before it were rolled back',
  atomicRollbackIncomplete: 'a target of an atomic run could not be written, and rolling back the ones written before it did not complete',
  atomicStoppedRolledBack: 'the owner stopped an atomic run; the targets written before the stop were rolled back',
  atomicStoppedRollbackIncomplete: 'the owner stopped an atomic run, and rolling back the targets written before the stop did not complete',
  atomicTimeRolledBack: 'an atomic run used up its time budget; the targets written before were rolled back',
  atomicTimeRollbackIncomplete: 'an atomic run used up its time budget, and rolling back the targets written before did not complete',
  // The lynox team turned bulk runs off for a pool instance (the control plane's flag, read at
  // boot), not the owner: the run ends as the owner's stop ends it, under its own reason.
  atomicOffRolledBack: 'the lynox team turned off bulk runs for this instance during an atomic run; the targets written before were rolled back',
  atomicOffRollbackIncomplete: 'the lynox team turned off bulk runs for this instance during an atomic run, and rolling back the targets written before did not complete',
  unavailable: 'the target system is not available',
  credential: 'the access credential for this host cannot be attached',
  unauthorized: 'the host did not accept the stored credential',
  // A 403: the host refused, and does not say whether the access may not or this one may not.
  // To a write only where no write of the pass was accepted before it (`bulk-external.ts`).
  forbiddenWrite: 'the host refused to let lynox write (HTTP 403) and did not say why',
  forbiddenRead: 'the host refused to let lynox read (HTTP 403) and did not say why',
  blocked: 'the network policy does not allow this host',
  contract: 'a target lies outside the run\'s contract',
  // Whether a form is measured is the engine's (`bulk-write-forms.ts`): an update can turn a form
  // measured at the approval into an unmeasured one, and a run approved without the confirmation
  // then writes no further until the owner gives it (`writeFormUnconfirmed` on the ledger).
  writeFormUnconfirmed: 'lynox counted the write form of this run as checked with this provider when it was approved and counts it as unchecked now, and the approval did not confirm it; nothing more is written until the owner confirms it',
  // A Shopify write the markup rule refuses at mint, in a run previewed under an older rule
  // (`MARKUP_RULE_VERSION`, bulk-html.ts), or a run read with an older parser
  // (`heldUnderOlderParser`): an engine update changed the check since the preview. The text is the
  // key runs halted since 2.21 hold in `halt_reason`, so it stays as it was; the owner reads the
  // forms in `bulk-notices.ts`.
  // A translation's text that names a price, refused where its write is minted: the preview leaves
  // such a text out since the price rule came in, so only a run previewed before it, or before a
  // reading of the rule that sees more, holds one (`priceRuleChanged` on the ledger).
  priceRuleChanged: 'lynox now leaves a text that names a price out of a translation, which did not apply when this run was previewed, and it found a price in a text of the run; nothing was written in this call; the run cannot be continued, only planned again',
  markupRuleChanged: 'lynox now checks the HTML in descriptions more strictly than when this run was previewed, and a value of the run does not pass; nothing was written in this call; the run cannot be continued, only planned again',
  // A WooCommerce field the run writes is one no read returns as stored (`shownOnlyFieldOf`,
  // bulk-external.ts), in a run planned before planning refused it, or an undo of one: refused
  // where the request leaves, not as `contract`, so the reason names the field's cause.
  shownFormOnly: 'WooCommerce returns a field this run writes only as a page shows it, never as stored, so lynox could not take a change of it back exactly. Nothing was sent for this target, and continuing would halt there again. For a write run, plan it again without that field. An undo stops at this target and undoes nothing more: the owner resets the values not yet undone in WordPress under Products',
  stoppedByOwner: 'the owner stopped the run',
  bulkRunsOff: 'the lynox team turned off bulk runs for this instance',
  mandateEnded: 'the access that planned this run has ended before it was approved',
  unrecorded: 'a read for this run could not be recorded in the instance\'s log, so it was not sent',
  runUnrecorded: 'this run could not be recorded in the instance\'s log, so nothing was read or written',
  // A list source (`bulk-list.ts`):
  listed: 'the list is read; waiting for the owner to review its targets and start reading them',
  listNotAList: 'a page of the list is not a JSON array',
  listUnreadable: 'a page of the list could not be read',
  listTooLarge: 'the list is longer, or larger, than a bulk run may hold',
  listNoProgress: 'a full page of the list held no target not seen before',
  listFormWithdrawn: 'the list\'s path is no longer one a bulk run may read',
  listFilterWithdrawn: 'the list\'s filter is no longer one a bulk run may read',
  // A Shopify store's list and before-images, read through its GraphQL API (`bulk-shopify.ts`):
  listOrder: 'a page of the list did not continue in id order after the last id read',
  listReadFailed: 'the store answered a page of the list with an error',
  shopInactive: 'the store is closed or frozen',
  storeAccessEnded: 'the store connection\'s access could not be renewed and it has to be connected again',
  storeClientMisnamed: 'the store connection does not keep its app\'s client under the provider\'s vault names',
  formCost: 'the store refused a read as too costly for one request',
  // A metafield run writes each field as the type of the store's own definition of it: one that has
  // none lynox writes by has nothing to bind, and planning it again is the way on.
  metafieldDefinitionRefused: 'a metafield the run writes has no definition in the store that lynox can write by: one of the store\'s own (custom), for products, of a plain type',
  // A judged run writes text metafields only (`SHOPIFY_METAFIELD_JUDGE_TYPES`): a field of another
  // type is the plan's, so planning it again, without that field or without a judge, is the way on.
  metafieldJudgeType: 'a metafield the judged run would write is not text: a judged run writes only text metafields (single or multi line)',
  shopifyReadOff: 'reading a Shopify store in a bulk run is switched off on this instance',
  shopifyWriteOff: 'writing to a Shopify store in a bulk run is switched off on this instance',
  // Why a request to a store got no pass, one reason per cause (`StoreAttachRefusal`), never
  // `credential`: the connection is there, and connecting it again changes nothing.
  shopifySelfHosted: 'lynox reaches Shopify stores only on an instance that lynox runs',
  shopifyNotSetUp: 'Shopify is not set up on this instance; lynox has to fix this',
  shopifyUnconfirmed: 'lynox could not confirm that this instance may reach Shopify; the run can be resumed in a few minutes',
  shopifyNotCleared: 'Shopify is not cleared for this instance right now; only lynox can clear it',
  containmentUnwritable: 'lynox could not record that this run reads the store, so nothing was sent',
  // The store's pass refused a request as it is formed (`StoreRequestRefusedError`): nothing was
  // sent, and the same request would be refused again, so the run has to be planned again.
  storeRequestRefused: 'lynox did not send a request of this run to the store: it does not let a request of this form through to Shopify',
  shopifyNoApiVersion: 'a setting for Shopify is missing in lynox; lynox has to fix this',
  // The store connection is being erased (`containment-erasure.ts`): nothing more goes out through it.
  connectionErasing: 'the store connection is being erased, so nothing more is sent through it',
  // A contained run writes only to the store of its one connection, at the host recorded when it was
  // contained (`runTargetLock`, containment.ts): not to the workspace, a data store or another host,
  // and not at all with two connections or a host this engine does not know. Nothing more is sent.
  containedTarget: 'this run holds data a store chat read, and such a run writes only to the store that data came from, through one connection. This run\'s target or connections do not allow that, so lynox sends nothing more for it',
  // A data-store run that may not write to its table (`bulkWriterFor`, bulk-apply.ts):
  // removed and created again (another collection id), or a table a store chat's data is in (its
  // stamp: a table created again by a store chat, or one that held such data when the run was
  // planned). Reading it would put rows a store chat read into the run's ledger, so it reads and
  // writes nothing more.
  targetCollectionChanged: 'this run may not write to its table: the table was removed and created again since the run was planned, or it holds data a store chat read, so lynox reads and writes nothing more for this run',
  // Fixed like every reason: the fields are named in the outcome's summary, not here.
  consentOutdated: 'the Shopify connection does not yet let lynox change a field this run writes; nothing was written in this call',
  // Asked is what the person confirmed when connecting (`shopifyProductWriteAccess`).
  productWriteNotAsked: 'the Shopify connection was not confirmed for changing products; nothing was written in this call',
  // Fixed like every reason: the target is named by its mark (`shop_added_markup`), not here.
  markupAddedByShop: 'the store kept a written description with markup the run did not send',
  // A run with a judge (`bulk_judge`, PRD bulk-loop §3.1):
  superseded: 'the owner started another run with a judge in its place',
  // The owner's own end of a run before approving it (`discardRun`): nothing was written.
  discarded: 'the owner discarded this run before approving it',
  costCap: 'the run reached the model spend limit set at its start',
  spendLimit: 'the daily or monthly spending limit is reached',
  creditRefused: 'the model call was refused: no credit, or the control plane could not be reached',
  judgeModel: 'the provider or endpoint that serves this run has no judge model, or the operator does not allow it',
  // Since 2026-12-10 `judgeModel` stands for the operator's refusal only; its stored words stay.
  judgeProvider: 'the provider or endpoint that serves this run has no judge model',
  // The model the judge would call is not the one the owner's start was shown: nothing was
  // sent to it.
  judgeModelChanged: 'the model for the verdicts is not the one shown at the start, so lynox sent nothing to it',
} as const;

/** How far up `source_run_id` an undo's confirmation of an unmeasured form is looked for: a chain
 *  is one run per undo, and one longer than this is unconfirmed rather than walked on. */
const UNMEASURED_CHAIN_MAX = 32;

/** A stored `approved_by` read as the JSON object the route writes; undefined for NULL, for text
 *  that is not JSON, and for JSON that is not an object. */
function approvalRecordOf(approvedBy: string | null): Record<string, unknown> | undefined {
  if (approvedBy === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(approvedBy);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a run's stored approval carries the approver's confirmation of an unmeasured form.
 *  Fails closed: NULL, text that is not JSON, and JSON that is not an object are unconfirmed. */
function approvalConfirmsUnmeasured(approvedBy: string | null): boolean {
  return approvalRecordOf(approvedBy)?.['unmeasuredConfirmed'] === true;
}

/**
 * A stored approval with the confirmation of an unmeasured form added, and `extra` beside it. What
 * was recorded stays: an object keeps its fields (the approval's `auth` among them), and text that
 * does not read as one is kept whole under `approvedBy`.
 */
function withUnmeasuredConfirmed(approvedBy: string | null, extra: Readonly<Record<string, unknown>> = {}): string {
  const record = approvalRecordOf(approvedBy);
  const kept = record !== undefined ? record : approvedBy === null ? {} : { approvedBy };
  return JSON.stringify({ ...kept, unmeasuredConfirmed: true, ...extra });
}

/** Who confirmed a resume, from the JSON the route passes (`{ auth }`): its `auth` where it has
 *  one, else the text as given, `unknown` where none was given. */
function confirmerOf(confirmedBy: string | undefined): unknown {
  if (confirmedBy === undefined) return 'unknown';
  const record = approvalRecordOf(confirmedBy);
  return record !== undefined && typeof record['auth'] === 'string' ? record['auth'] : confirmedBy;
}
export type BulkHaltReason = (typeof BULK_HALT_REASONS)[keyof typeof BULK_HALT_REASONS];

/** Per-target failure codes. Fixed for the same reason as {@link BULK_HALT_REASONS}.
 *  `redirect`: an external target answered a write with a redirect, which is never followed.
 *  `forbidden`: an external target refused a write with a 403, after a write of the same pass
 *  was accepted, or before any was, which halts the run; the host does not say why.
 *  `sent_unknown`: an external target an earlier send reached without a clear answer, and
 *  that still holds what the run expected; it is not sent to again. */
export type BulkTargetError = 'conflict' | 'write_failed' | 'forbidden' | 'path_changed' | 'redirect' | 'secret' | 'sent_unknown';

/** The target errors that are a failed write: every {@link BulkTargetError} but `conflict`,
 *  which is not a failure (§3.5), and `sent_unknown`, which records no new attempt: the send
 *  that left it unclear was counted as a failure, halted the run, or belonged to a loop that
 *  died. Not `read_failed`, a read in planning that is tried again. */
const WRITE_FAILURES = ['write_failed', 'forbidden', 'path_changed', 'redirect', 'secret'] as const satisfies readonly BulkTargetError[];
/** Target errors that are not a failure and are not counted (see {@link WRITE_FAILURES}). */
const NOT_FAILURES = ['conflict', 'sent_unknown'] as const satisfies readonly BulkTargetError[];
// A new target error must be placed in one of the two, or this does not compile.
const writeFailuresComplete: [Exclude<BulkTargetError, (typeof NOT_FAILURES)[number] | (typeof WRITE_FAILURES)[number]>] extends [never] ? true : false = true;
void writeFailuresComplete;
// Only on a target still to write: an invalid one carries its plan-time reason in the same
// column, and `redirect` is a plan-time reason too; a written one is not failed, whatever a
// loop that lost its claim recorded on it.
const WRITE_FAILED_SQL = `(change != 'invalid' AND applied_at IS NULL AND error IN (${WRITE_FAILURES.map((e) => `'${e}'`).join(', ')}))`;
// A target the next pass will not send to: a send to it ended without a clear answer, it is not
// written or taken back, and it is not a conflict, which the owner sees as one. Read off the
// count the check in the write loop reads, not off `sent_unknown`: right after the halt that
// left it unclear it still carries that send's own failure. Only an external run's targets: a
// local writer's outcome is always known, and its sends are counted all the same. Not a target a
// live loop holds: it is being sent to now, and its answer may still come. Every way a pass leaves
// a target (written, failed, halted, released) gives the claim back; past
// {@link BULK_CLAIM_STALE_MS} a second loop may take the target ({@link BulkLedger.claimTarget}),
// and from there on it counts as unclear, as it stands. A live loop renews its claim on a
// heartbeat while it writes a target, also while it waits for an answer or out a Retry-After, so
// its target stays open however long that takes; only a loop that stopped renewing (dead, or
// stalled past the bound) leaves it to count as unclear. One bound
// parameter: the time before which a claim is stale ({@link staleBefore}).
// A write run's target an undo found still holding its value from before while the run's own send
// to it has no clear answer, so the undo left it unclear (the change may still land). Read off the
// latest undo of the run that recorded this target, so a later undo, or an undo of that one, decides:
// that undo finished, and its target was not taken back since. On `bulk_targets` of the write run,
// unaliased. Whether a new undo can be planned now is asked once per run ({@link BulkLedger.undoWayOpen}).
const UNDO_FOUND_BEFORE_SQL = `(applied_at IS NULL AND undone_at IS NULL AND write_sent = 1 AND unknown_sends > 0
  AND (SELECT x.phase = 'done' AND u.undone_at IS NULL FROM bulk_targets u JOIN bulk_runs x ON x.id = u.run_id
         WHERE x.source_run_id = bulk_targets.run_id AND x.kind = 'undo' AND u.source_seq = bulk_targets.seq AND u.applied_at IS NOT NULL
         ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1) = 1)`;
const UNCLEAR_SQL = "(unknown_sends > 0 AND applied_at IS NULL AND undone_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?) AND (error IS NULL OR error != 'conflict'))";
// {@link UNCLEAR_SQL} on a run: two bound parameters, 1 for an external run, then the stale time.
// Every count that names or leaves out a run's unclear targets reads this one, so they move together.
const RUN_UNCLEAR_SQL = `(? = 1 AND ${UNCLEAR_SQL})`;

/** The time before which a target's claim is stale, so a second loop may take it: the one bound
 *  for it, shared by {@link BulkLedger.claimTarget} and {@link UNCLEAR_SQL}. */
function staleBefore(now: number): string {
  return new Date(now - BULK_CLAIM_STALE_MS).toISOString();
}

/** The bound argument of a `claimed_at = ?` fence: none without a holder's time. */
function claimArg(held: number | null): string[] {
  return held === null ? [] : [new Date(held).toISOString()];
}

/**
 * The run lease a write loop works under (`TriggerStore.claimLease`): the trigger it EXECUTES and
 * the holder id it took that lease as. Every record such a loop makes on its run and its targets
 * holds this lease in the same statement, so a loop another engine process took the run over
 * from records nothing further. No time clause: a takeover writes the new holder in the same step
 * that finds the old lease lapsed, so until then the lapsed holder is still the only loop, and a
 * process that stood still with nobody taking over writes on, as it always did.
 */
export interface BulkLease {
  readonly triggerId: string;
  readonly holder: string;
}

/**
 * What a fenced record of a write loop reports: recorded (`true`), its own condition did not hold
 * (`Miss`, the claim for a target's records), or the loop no longer holds its run lease (`lease`).
 * The lease is asked first: a loop that lost both its claim and its lease has lost the run.
 */
export type BulkFenced<Miss extends string = never> = true | Miss | 'lease';

/** The run lease as part of a write's WHERE clause; empty for a caller without one. */
const LEASE_SQL = 'EXISTS (SELECT 1 FROM triggers WHERE id = ? AND lease_holder = ?)';
function leaseWhere(lease: BulkLease | null): string {
  return lease === null ? '' : ` AND ${LEASE_SQL}`;
}
function leaseArgs(lease: BulkLease | null): string[] {
  return lease === null ? [] : [lease.triggerId, lease.holder];
}

// A target the run found already holding its planned value with no send of its own that may have
// landed ({@link BulkLedger.recordApplied}, `already`): never sent to (`found_unsent = 1`), or, on
// an external run, every send refused by the host, before the find or after it
// ({@link BulkLedger.markRefused}) (`found_unsent = 2`). It counts as applied, but the run
// changed nothing there. A send after the find (a loop that lost its
// claim) makes it written again in the heads and the external undo; under `found_unsent = 1` any
// send does, as a run from before `unknown_sends` cannot tell a refused one. A run from before
// `unsent_tracked` leaves such a target at `found_unsent = 0`, as written. A host that applies a
// write and still answers with a refusal leaves a `2` target the undo does not take back: the
// run trusts a refusal here as it does when it sends to a refused target again.
const FOUND_SQL = '((found_unsent = 1 AND write_sent = 0) OR (found_unsent = 2 AND unknown_sends = 0))';

/** The classes {@link BulkRunStatus.heads} splits a run's targets into, in rank order: a target
 *  counts in the first one it belongs to. Taken out, left out by the plan (`invalid`); judged and
 *  unchanged although a field was left unwritten for a reason of its own (`noNewValue`, the
 *  verdict did not keep the target: {@link PreviewTarget.unwritten}); unchanged
 *  (by the plan, or found already holding its value with no send that may have landed, {@link
 *  BulkRunStatus.foundAsPlanned}); written (`applied_at`, as in {@link BulkRunStatus.applied}
 *  less those found so), and of the applied ones the ones taken
 *  back since; taken back without being written (an atomic rollback settles a send it never
 *  recorded, an external undo takes back a send that failed), whatever error that send left; a
 *  conflict; a send without a clear answer (an external run only, as
 *  {@link BulkRunStatus.sentUnknown}); a failed write; and the rest, not written. The class
 *  follows the target's state, not the way it got there. */
export const BULK_HEADS = ['deselected', 'invalid', 'noNewValue', 'unchanged', 'takenBack', 'written', 'settled', 'conflict', 'unclear', 'failed', 'open'] as const;
export type BulkHead = (typeof BULK_HEADS)[number];
// Two bound parameters, as {@link RUN_UNCLEAR_SQL}.
const BULK_HEAD_SQL = `CASE
  WHEN deselected_at IS NOT NULL THEN 'deselected'
  WHEN change = 'invalid' THEN 'invalid'
  WHEN change = 'unchanged' AND unwritten_fields IS NOT NULL THEN 'noNewValue'
  WHEN change = 'unchanged' THEN 'unchanged'
  WHEN applied_at IS NOT NULL AND undone_at IS NOT NULL THEN 'takenBack'
  WHEN applied_at IS NOT NULL AND ${FOUND_SQL} THEN 'unchanged'
  WHEN applied_at IS NOT NULL THEN 'written'
  WHEN undone_at IS NOT NULL THEN 'settled'
  WHEN error = 'conflict' THEN 'conflict'
  WHEN ${RUN_UNCLEAR_SQL} THEN 'unclear'
  WHEN ${WRITE_FAILED_SQL} THEN 'failed'
  ELSE 'open' END`;

/** A target {@link BULK_HEAD_SQL} counts as `unchanged` because the write found it already holding
 *  its planned value, not because the plan left it unchanged: the page says so on its row instead
 *  of a change lynox did not make. Kept in step with the head's own branches, in their order. */
const FOUND_TARGET_SQL = `(deselected_at IS NULL AND change NOT IN ('invalid', 'unchanged') AND undone_at IS NULL AND applied_at IS NOT NULL AND ${FOUND_SQL})`;

/** The failure-rate halt (PRD §3.4): a pass halts once more than this share of the run's
 *  writing targets failed in it. */
const HALT_FAILURE_SHARE = 0.05;

/**
 * How many targets may fail in one pass before the failure-rate halt: the halt fires on the
 * next one. The one computation of it — the effect halts on it and the status shows it, so the
 * number the owner reads is the halt's own, not a second copy of the arithmetic.
 */
export function bulkFailureLimit(writing: number): number {
  return Math.floor(writing * HALT_FAILURE_SHARE);
}

/**
 * The most different targets a pass may send the write verb to, or null for no bound: the
 * approval's maximum, and one target while the run's probe does not hold. The one computation
 * of it — the effect caps on it and the status counts the targets a resume may still send to.
 */
export function bulkWriteCap(maxTargets: number | null, probeHolds: boolean): number | null {
  return probeHolds ? maxTargets : Math.min(maxTargets ?? 1, 1);
}

/** What an external target held right after the run wrote it, over the fields it wrote.
 *  `estimated`: the read-back failed and this is what was sent — an undo then finds a
 *  target the host normalised as a conflict, the safe direction. */
/** What a write left, read back (or, `estimated`, what was sent). `digests`: as on {@link BeforeImage}, the read-back's. */
export interface ActualImage { value: unknown; estimated: boolean; digests?: Readonly<Record<string, string | null>> }

/** Per target, the unit of a run's time budget and of its approval window. */
export const BULK_TARGET_BUDGET_MS = 5_000;
/** One external request's own deadline (`bulk-external.ts`). Defined here, where the claim bound
 *  is derived from it, and re-exported there. */
export const BULK_REQUEST_TIMEOUT_MS = 30_000;
/** A claim older than this is taken to belong to a loop that stopped: two request deadlines plus
 *  slack. A live loop renews its claim on a heartbeat ({@link BULK_CLAIM_HEARTBEAT_MS}) however
 *  long its requests and waits take, so it loses the claim only when it did not run, or its
 *  renewals failed, for this long. One that lost it sends no further write to that target and
 *  records nothing on it ({@link BulkLedger.renewClaim}); a write it had already sent, or a read
 *  under way, may still go out, and between targets it goes on as any loop does. */
export const BULK_CLAIM_STALE_MS = 2 * BULK_REQUEST_TIMEOUT_MS + 15_000;
/** How often a loop renews the claim on the target it is writing: four beats to the bound, so
 *  one missed beat does not lose it. */
export const BULK_CLAIM_HEARTBEAT_MS = BULK_CLAIM_STALE_MS / 4;
/** The approval window: N targets × the per-target budget, plus this, capped at a day. */
export const BULK_APPROVAL_SLACK_MS = 15 * 60_000;
export const BULK_APPROVAL_MAX_MS = 24 * 60 * 60_000;

/** Dry runs kept that were never approved. Recording another drops the oldest beyond
 *  this: a preview holds nothing to undo, and without a cap repeated calls would grow
 *  engine.db without bound. Approved runs are not touched — their retention is §3.1's.
 *  Undo previews are not touched either: only the owner's route plans one, and the
 *  model's `bulk_plan` calls must not be able to drop the undo the owner is about to
 *  approve. */
export const BULK_MAX_PREVIEWED_RUNS = 10;

/** An unapproved run a new planning dropped to stay under {@link BULK_MAX_PREVIEWED_RUNS}: what
 *  `bulk_status` shows of it, so the planner can say which plan is gone. */
export interface BulkDroppedRun {
  id: string; targetSystem: string;
  /** The table a data-store plan changed, as the run's status names it; null for any other system. */
  targetCollection: string | null;
  /** `bulk_runs.created_at`: UTC, in `datetime('now')`'s form. */
  createdAt: string;
  /** Its targets: for a list plan whose list was not read to the end, the ones read so far. */
  targets: number;
  /** A list plan whose list was not read to the end ({@link targets} then 0 when no page was). */
  listUnread: boolean;
  /** Already replaced by another run the owner started with a judge (`superseded`): nothing of it
   *  was still waiting, so there is no plan to make again. */
  replaced: boolean;
}

/** A run just recorded, with the runs its planning dropped (empty when none was). */
export type BulkRecordedRun = BulkRunStatus & { dropped: readonly BulkDroppedRun[] };

/** Of {@link PRUNABLE_RUNS}, the runs already given up: replaced by another start, or discarded. */
const GIVEN_UP_RUNS = `phase = 'aborted' AND halt_reason IN ('${BULK_HALT_REASONS.superseded}', '${BULK_HALT_REASONS.discarded}')`;

/** The runs {@link BULK_MAX_PREVIEWED_RUNS} counts and a new planning may drop: unapproved apply
 *  runs, previewed or still to be read, and ones replaced by another judged start. A run whose
 *  judge was started holds paid verdicts: not dropped for a newer plan (PRD bulk-loop §3.1) — its
 *  end is the owner's start of another one (superseded, which then joins this set) or the
 *  retention sweep. "Started" is the limit being set, not spend above zero: a run whose first call
 *  is in flight has spent nothing yet. A run the retention sweep emptied is not in it: it can no
 *  longer be approved or started, so it holds no room, and it stays as the sweep left it. */
const PRUNABLE_RUNS = `kind = 'apply' AND purged_at IS NULL AND (
     (phase IN ('previewed','planned') AND NOT (judge_rule IS NOT NULL AND cost_cap_usd IS NOT NULL))
     OR (${GIVEN_UP_RUNS}))`;

/**
 * A planning the cap of unapproved runs refuses (660b): by someone other than the owner, when the
 * runs over it are not its own to drop, or by the owner where the owner does not watch, when too
 * few runs over it are already given up. `waiting` counts the previews waiting for the owner's
 * approval, whoever planned them — a number, never which runs. The text is ux's (U-052); the model
 * reads it.
 */
export class BulkPreviewCapError extends Error {
  /** `forOwner`: the refused planning is the owner's own, so the text speaks to the owner and names
   *  discarding, which frees room for it; a mandate only frees room by the owner's approval. */
  constructor(readonly waiting: number, forOwner = false) {
    super((forOwner
      ? (waiting > 0
        ? `${String(waiting)} previews are already waiting for approval. A new one is possible once some of them are approved or discarded.`
        : 'Too many bulk runs are being prepared on this instance right now. A new one is possible once waiting runs are started, approved or discarded.')
      : (waiting > 0
        ? `${String(waiting)} previews are already waiting for approval. A new one is possible only once the owner approves some.`
        : 'Too many bulk runs are being prepared on this instance right now. A new one is possible only once the owner starts or approves waiting runs, or plans a new one. Ask the owner.'))
      + ' Tell the user that in one sentence; do not try again in this run.');
    this.name = 'BulkPreviewCapError';
  }
}

/** How long a started, unapproved judged run is kept (PRD bulk-loop §3.1): its
 *  before-images were sent to a model and are held encrypted until the owner approves the run or
 *  this runs out. */
export const BULK_JUDGED_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** How long a run family keeps its contents after its last activity ({@link BulkLedger.purgeIdleRuns}). */
export const BULK_IDLE_RETENTION_MS = BULK_IDLE_RETENTION_DAYS * 24 * 60 * 60_000;

/** The planner tag an emptied run keeps once its family did nothing for as long as the instance
 *  trail keeps a row ({@link AUDIT_RETENTION_MS}): still a mandate's, so the run never reads as the
 *  owner's, but without the person's address ({@link BulkLedger.purgeIdleRuns}). */
export const BULK_PLANNER_CLEARED = MANDATE_TAG_PREFIX;

/** Whether the engine's sweep empties idle run families ({@link BulkLedger.purgeIdleRuns}). Off by
 *  default: off, nothing is emptied and no run shows a deadline. */
export function bulkRetentionEnabled(): boolean {
  return isFeatureEnabled('bulk-retention');
}

/** What an emptied target's key holds: the column is NOT NULL, and this is never a stored key
 *  (a stored key is ciphertext, or a URL or id without a vault key). */
export const BULK_PURGED_TARGET_KEY = 'purged';

/** The digest an emptied target whose store added markup keeps of its key. */
const MARKUP_KEY_DIGEST = 'bulk-markup-key-v1';
/** The digest it keeps of each value its store kept marked, in the form the check compares. */
const MARKUP_VALUE_DIGEST = 'bulk-markup-value-v1';
/** What a fingerprint of the hash key is taken over: digests stored under another key (an
 *  instance moved to a new vault key) never match again, so a row carries the key it was made
 *  under, and a row of another key counts as {@link MARKUP_KEY_UNKNOWN}. */
const MARKUP_KEY_FINGERPRINT = 'bulk-markup-key-fingerprint-v1';
/**
 * In place of the key digest where the key did not decrypt when it was emptied, and how a row is
 * read whose digests were taken under another hash key: the target it marks may be any one of the
 * marked run's store. It counts for every product of that store (the run's `target_system`), never
 * of another — as a mark whose key does not decrypt counted before it was emptied, there for any
 * store. Its values still decide where they were digested under this key; where they were not,
 * every product of that store holding one of the run's HTML fields is refused. Fail-closed.
 */
const MARKUP_KEY_UNKNOWN = 'unknown';
/** A marked field whose kept value lay beyond the reading bounds: every value of it counts as marked. */
const MARKUP_VALUE_ANY = '*';

/** What an emptied marked target keeps of the values its store kept ({@link MARKUP_VALUE_DIGEST}):
 *  `all` where they could not be read, so any value counts as marked, as it did before. `pv` is the
 *  parser the digests were taken with ({@link MARKUP_PARSER_DIGESTS}). */
interface MarkupValues { fp: string; pv?: number; all?: true; fields?: Record<string, string> }
/**
 * The parser the value digests are taken with: a digest is of a value's tree, and another parser
 * reads some values to another tree (parse5 8.1.1 against 8.0.1: foreign content, a few misnested
 * formatting elements), so a digest taken with the older one may no longer match the value it was
 * taken of. Digests without it count as `all`: every value of the field is marked. Fail-closed.
 */
const MARKUP_PARSER_DIGESTS = 2;

/** The answer to an act on an emptied run, and its page's sentence in English. */
export const BULK_PURGED_REFUSAL = `This run did nothing for ${BULK_IDLE_RETENTION_DAYS} days, so lynox cleared its contents: the values before and after, the targets and the rule. What the run wrote stays where it is. It can no longer be taken back or continued.`;

/**
 * The last activity of the family under root `?`, as a julian day, or null without one. Every
 * time a run or target records for an act — a plan, an approval and its window, a stop, a start of
 * its read or judge, a claim, a write, a verdict, a deselection, an undo — and nothing a read sets: viewing a
 * run does not move it. `julianday` reads both forms the columns hold (`datetime('now')` and ISO).
 */
const FAMILY_ACTIVITY_SQL =
  `WITH RECURSIVE fam(id) AS (SELECT ? UNION SELECT r.id FROM bulk_runs r JOIN fam ON r.source_run_id = fam.id)
   SELECT MAX(at) AS last FROM (
     SELECT max(COALESCE(julianday(r.created_at), 0), COALESCE(julianday(r.approved_at), 0), COALESCE(julianday(r.expires_at), 0),
                COALESCE(julianday(r.stop_requested_at), 0), COALESCE(julianday(r.judge_started_at), 0),
                COALESCE(julianday(r.started_at), 0)) AS at
       FROM bulk_runs r JOIN fam ON r.id = fam.id
     UNION ALL
     SELECT max(COALESCE(julianday(bt.claimed_at), 0), COALESCE(julianday(bt.applied_at), 0), COALESCE(julianday(bt.undone_at), 0),
                COALESCE(julianday(bt.judged_at), 0), COALESCE(julianday(bt.judge_claimed_at), 0), COALESCE(julianday(bt.deselected_at), 0)) AS at
       FROM bulk_targets bt JOIN fam ON bt.run_id = fam.id)`;

/** The runs of the family under root `?`, the root included. */
const FAMILY_SQL =
  `WITH RECURSIVE fam(id) AS (SELECT ? UNION SELECT r.id FROM bulk_runs r JOIN fam ON r.source_run_id = fam.id) SELECT id FROM fam`;

/** Julian day to epoch milliseconds. */
function julianToMs(jd: number): number {
  return Math.round((jd - 2440587.5) * 86_400_000);
}
/** A run never approved: still before its approval, or ended there — replaced by another
 *  judged start, planned under an access that ended, or discarded by the owner. */
const UNAPPROVED_JUDGED = `(phase IN ('planned','previewed')
  OR (phase = 'aborted' AND halt_reason IN ('${BULK_HALT_REASONS.superseded}', '${BULK_HALT_REASONS.mandateEnded}', '${BULK_HALT_REASONS.discarded}')))`;

/** A started, unapproved judged run: it holds its family from the retention sweep, which leaves it
 *  to its own 30-day sweep ({@link BulkLedger.expireStaleJudgedRuns}). */
const JUDGED_HOLD = `(judge_rule IS NOT NULL AND cost_cap_usd IS NOT NULL AND judge_started_at IS NOT NULL AND ${UNAPPROVED_JUDGED})`;

/** The most link domains an owner gives at a judged run's start. */
export const BULK_START_DOMAINS_MAX = 20;

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * A start list as the ledger keeps it, or null: at most {@link BULK_START_DOMAINS_MAX} host
 * names, each with a dot, no wildcard, no port, no address literal, in the form a URL's
 * hostname takes (lowercase, Punycode), without duplicates and sorted. The link check matches a
 * host exactly or at a dot boundary, so `example.ch` covers its subdomains already — and for the
 * same reason a shared suffix (`co.uk`, `myshopify.com`) is refused: it would cover every name
 * under it. That refusal is a net, not a fence (see public-suffix.ts).
 */
export function normalizeStartDomains(domains: unknown): string[] | null {
  if (!Array.isArray(domains)) return null;
  const out = new Set<string>();
  for (const d of domains) {
    // A host name only: no path, query, port, credentials, wildcard or space to hide another
    // host behind.
    if (typeof d !== 'string' || d.length === 0 || d.length > 253 || /[/?#@:\\*%\s]/.test(d)) return null;
    let host: string;
    try {
      // Lowercase and Punycode, as the link check sees a URL's host.
      host = new URL(`https://${d}/`).hostname;
    } catch {
      return null;
    }
    const labels = host.split('.');
    if (host.length > 253 || labels.length < 2 || !labels.every((l) => HOST_LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1]!)) return null;
    // Allowing a shared suffix would allow every name under it (`myshopify.com`, `co.uk`).
    if (isSharedSuffix(host)) return null;
    out.add(host);
    // Counted as stored: a duplicate does not count twice.
    if (out.size > BULK_START_DOMAINS_MAX) return null;
  }
  return [...out].sort();
}

/** A spend limit as the start takes it: finite, above zero, in whole cents: spend shown
 *  rounded down beside a limit with a fraction of a cent would read an overrun limit as below it. */
export function isWholeCents(usd: number): boolean {
  if (!Number.isFinite(usd) || usd <= 0) return false;
  const cents = usd * 100;
  return Math.abs(cents - Math.round(cents)) < 1e-6;
}

/** A judged run as its judge reads it. Not model-facing. */
export interface BulkJudgeRun {
  id: string;
  kind: BulkRunKind;
  targetSystem: string;
  targetCollection: string | null;
  /** The id `targetCollection` held when a data-store run was planned, or null (see BulkRunForApply). */
  targetCollectionId: string | null;
  phase: BulkPhase;
  haltReason: string | null;
  rule: JudgeRule;
  costUsd: number;
  costCapUsd: number | null;
  /** The run's list is still to be read: the judge does not run yet. */
  listPending: boolean;
  /** The form of the run's list, or null for a run without one: it names the HTML fields. */
  listForm: BulkListSourceForm | null;
  /** The link domains the owner gave at the start (`startDomainsOf`). */
  startDomains: string[];
  /** The judge the owner's latest start was shown and may be called, provider and model
   *  (`judgeBindingOf`), '' for a run started before it was kept, null where no start bound one:
   *  the judge halts on any other. */
  judgeModel: string | null;
}

export type TargetDiff =
  | { kind: 'none' }
  /** One hunk: lines [from, from+removed.length) of before become `added`. Common
   *  prefix and suffix are trimmed, so the hunk may be wider than a minimal diff, but
   *  applying it to before always yields after. */
  | { kind: 'text'; from: number; removed: string[]; added: string[] }
  | { kind: 'fields'; fields: { field: string; before: unknown; after: unknown }[] };

/** The most code points a stored target title keeps: Shopify's own limit for a product title. */
export const BULK_TARGET_TITLE_MAX = 255;

/** A stored refused value as the page reads it; any other shape reads as none. */
function rejectedShape(value: unknown): BulkRejectedValue | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v['field'] !== 'string') return null;
  return 'value' in v ? { field: v['field'], value: v['value'] } : { field: v['field'] };
}

/** A read's title as stored: cut by code point, never inside a character, and NULL stays NULL
 *  (no empty string is stored for a title the read did not answer). */
export function bulkTargetTitleCell(title: string | null | undefined): string | null {
  if (typeof title !== 'string' || title === '') return null;
  const points = [...title];
  return points.length > BULK_TARGET_TITLE_MAX ? points.slice(0, BULK_TARGET_TITLE_MAX).join('') : title;
}

/** A title as two targets are compared by, close to what the owner reads as the same title: without
 *  the spaces around it, with a run of white space as one, regardless of letter case and of a letter
 *  written composed or decomposed ("Gift Card", "gift  card "). It folds a little more than the page
 *  does: a vertical tab, a form feed, a line or paragraph separator or a byte order mark counts as
 *  white space here, while the page marks it visibly. That errs only toward one handle too many,
 *  never toward a pair it hides. */
export function bulkSharedTitleForm(title: string): string {
  return title.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

/** Where an image target sits ({@link PreviewTarget.image}): its position among its product's
 *  images, how many there are where the list held all of them, its product's number, and whether
 *  the list showed the same image at another product too. */
export interface PreviewTargetImage {
  n: number;
  of?: number | undefined;
  parent: number;
  shared?: true | undefined;
}

/** {@link PreviewTargetImage} from its stored columns, or undefined where the row holds none. */
function imageOfColumns(r: ImageColumns): PreviewTargetImage | undefined {
  if (r.target_image_n === null || r.target_parent === null) return undefined;
  return {
    n: r.target_image_n, parent: r.target_parent,
    ...(r.target_image_of !== null ? { of: r.target_image_of } : {}),
    ...(r.target_image_shared === 1 ? { shared: true as const } : {}),
  };
}

export interface PreviewTarget {
  seq: number;
  key: string;
  /** A Shopify product target's title, or a WooCommerce product's name, as the store answered the
   *  preview's read: what people know the product by (the targets route: the owner and read-only
   *  mandates). An image target of a Shopify image run holds its product's title as its run's media
   *  list answered it. Absent for any other target, a target read or listed before titles were
   *  kept, and a product without one. Text, never markup. */
  title?: string | undefined;
  /** An image target of a Shopify image run: where it sits, as its run's media list answered
   *  ({@link ListPageImage}). Absent for every other target and for one listed before v114. */
  image?: PreviewTargetImage | undefined;
  /** Set where another target of the run holds the same title ({@link bulkSharedTitleForm}): the
   *  page tells the two apart (U-685). */
  titleShared?: true | undefined;
  /** Beside `titleShared` only: the handle (a WooCommerce product's slug) the same read answered. */
  handle?: string | undefined;
  /** External targets: fields the write sends although their value does not change —
   *  because the source named them, or the provider requires them on every edit. Shown so
   *  an owner does not read them as a mistake; the undo writes them back too. */
  sentUnchanged?: string[] | undefined;
  /** A judged target's fields that kept their value although the verdict did not keep the target,
   *  each with why ({@link UnwrittenReason}), in the order of the rule's schema. Absent where there
   *  is none, and on a target refused or still being judged. */
  unwritten?: BulkUnwrittenField[] | undefined;
  /** On a translation run's target with its after-state: per text it translates, that text as the
   *  preview read it, whole, or `null` where none was kept, and the locale the store named its
   *  language by. What the owner compares the translation with. Absent on every other target, on an
   *  undo, and on a refused target: that one writes nothing, and its text may be why (a secret). */
  originals?: { field: string; text: string | null; locale?: string }[] | undefined;
  change: BulkChange;
  undo: UndoKind | null;
  before: BeforeImage | null;
  after: unknown;
  diff: TargetDiff;
  /** How many fields the write changes — the number the owner checks a judged run by (PRD
   *  bulk-loop §4). A text value counts as one. Null for a judged run's target
   *  that has no verdict yet: its after-state is not decided. */
  changedFields: number | null;
  error: string | null;
  /** Per HTML field an `update` target changes: the elements and comments its after-state adds
   *  and removes, each with its full value (PRD shopify-preset §20.2 item 5, M3). Computed here
   *  from the parser's tree, so the view shows it and computes nothing. */
  markupChanges?: FieldMarkupChange[] | undefined;
  /** Per text field an `update` or `create` target writes: the hidden characters its after-state
   *  holds more of than its before-image, where real text may carry one and the page would not
   *  show it (`bulk-hidden-adds.ts`). The view marks every occurrence of each in that field. */
  hiddenAdds?: FieldHiddenAdds[] | undefined;
  /** HTML fields whose before-image or after-state is past the reading bounds: not checked for
   *  hidden characters, named so the page says so instead of showing no mark. */
  hiddenUnchecked?: string[] | undefined;
  /** Per changed text field an `update` or `create` target writes: the numbers and measures its
   *  after-state states that neither its before-image nor the target's read carries
   *  (`bulk-unsourced.ts`), with every place each stands. Not a refusal: the owner checks them. */
  unsourced?: FieldUnsourced[] | undefined;
  /** The chip's number: how many entries {@link unsourcedList} has, or, past
   *  {@link UNSOURCED_CLAIMS_MAX}, how many distinct claims the target states. */
  unsourcedCount?: number | undefined;
  /** Every claim without a source the target states (U-638), each with the words the text shows for
   *  it: what the approval counts, listed in full. Absent past {@link UNSOURCED_CLAIMS_MAX}. */
  unsourcedList?: { ids: string[]; excerpt: string }[] | undefined;
  /** The hash an acknowledgement of {@link unsourcedList} holds ({@link BulkLedger.ackUnsourced}). */
  unsourcedHash?: string | undefined;
  /** More than {@link UNSOURCED_CLAIMS_MAX} claims: no list, and no acknowledgement takes. */
  unsourcedOver?: true | undefined;
  /** A target refused for `new_link_domain` or `new_link_domain_unread` (1010): the domain the refused link points to, as the
   *  check read it (ASCII, lower case, Punycode). Absent on a row recorded before it was kept. */
  linkDomain?: string | undefined;
  /** A target refused for `verdict_invalid`: which field of the rule broke which rule, and
   *  the rule's bound. Absent on a row recorded before it was kept, and where the refusal named no
   *  field of the rule; the page then reads the sentence without one. */
  refusalDetail?: BulkRefusalDetail | undefined;
  /** A target refused for `shortcode_changed` (1130): each HTML field the value changes and whose
   *  shortcode the check refuses (against its before-image where the row holds one; a planned
   *  target refused at its read holds none), with its whole value as the planner or the judge
   *  wrote it. Nothing is written for the target, so the owner copies these values into the shop
   *  themselves. Set only where one holds. */
  refusedValues?: { field: string; value: string; codePoints?: number[] | undefined }[] | undefined;
  /** A data-store plan's refused target: the field it could not write and the value it planned
   *  for it, without the value where that held a secret ({@link BulkRejectedValue}). */
  rejected?: BulkRejectedValue | undefined;
  /** Written, and its read-back held markup the write never sent (PRD shopify-preset §21.2
   *  item 6): the target the halt `markupAddedByShop` is about. Set only where it holds. */
  shopAddedMarkup?: true | undefined;
  /** Written, and the store kept an HTML field otherwise than sent, within what the run may write:
   *  counted and named, not halted. Set only where it holds. */
  hostRewrote?: true | undefined;
  /** A read Shopify product's `update` in a run that is not an undo: the fields behind the page's
   *  SEO title and description whose text gains an `&` (`shopifySeoEntityFields`), which a
   *  theme may show as an entity. A note to the owner; nothing is refused. Set only where it holds. */
  seoEntityFields?: string[] | undefined;
  /** With `before_has_shop_markup`: when the earlier write whose marked read-back the
   *  before-image equals was applied, so the owner can find that run; null where it is no longer
   *  in the ledger. Set only with that reason. */
  shopMarkedAt?: string | null | undefined;
  /** With `secret_in_context`: the field of the rule's context C that held it, by its name, so the
   *  owner knows which one to clean. Never its value. */
  contextField?: string | undefined;
  /** The owner took this target out of the write before approving (`deselectTarget`). */
  deselected: boolean;
  /** This run wrote the target: recorded as applied, and not found already as planned. Or it may
   *  have: sent to and never recorded, and not settled by a rollback since. */
  written: boolean;
  /** A rollback or an undo took this run's write back (`undone_at`). After a rollback that did
   *  not complete, a target that is `written` and not `undone` is one lynox left as it was. */
  undone: boolean;
  /** The write found the target already holding its planned value and sent nothing: the head's
   *  `unchanged` for it, never `written`. Set only where it holds. */
  found?: true | undefined;
  /** An undo's target that gives a value back and takes back a source target sent to without a
   *  confirmed write: the undo reads it first and resets only where the source's value is in place.
   *  The same targets {@link BulkLedger.countUndoOpenTargets} counts, taken out or not. Set only
   *  where it holds. */
  undoOpen?: true | undefined;
  /** Beside an error on a target that is not `invalid` only: the target is recorded as applied
   *  (`applied_at`). Its error is then one a loop that lost its claim left, not this target's. */
  applied?: boolean | undefined;
  /** Beside an error on a target that is not `invalid` only: a send to it has no clear answer
   *  (`unknown_sends > 0`), so the change may have arrived. A refusal takes its send back; a
   *  redirect, a server error or no answer does not. */
  sendUnclear?: boolean | undefined;
  /** Beside an error on a target of an external write run only: a finished undo of the run found
   *  the target still holding its value from before, while this run's send to it has no clear
   *  answer, so the undo left it unclear and the change may still arrive. Set only where it holds. */
  undoFoundBefore?: true | undefined;
}

/**
 * What a chat opened on one target of a run reads of it (`chat-context.ts`, kind `bulk-target`): a
 * third surface beside the counters the model sees and the owner's preview, opened only by the owner
 * from the run's page: the target's title or key, the fields it concerns, why it is offered,
 * and the judge's own line on what the data do not give. The target's title (the before value where the rule writes `title`) goes along on purpose: owner-only, on click, in the untrusted frame.
 */
export interface BulkChatTarget {
  seq: number;
  /** The title the preview shows, else the target's key. Store text: the chat frames it as untrusted. */
  name: string;
  why: 'no_data' | 'deselected' | 'unsourced';
  /** The fields it concerns, by the rule's names. */
  fields: string[];
  /** With `no_data`: the judge's line on what the data do not give (model text, one line); else null. */
  missing: string | null;
  /** With `unsourced`: how many claims without a source; else 0. */
  claims: number;
}

interface RunRow {
  id: string; created_at: string; target_system: string; phase: BulkPhase; undo: UndoKind | 'mixed';
  targets_total: number; targets_applied: number; targets_failed: number; halt_reason: string | null;
  atomic: number; kind: BulkRunKind; source_run_id: string | null; superseded_by: string | null; target_collection: string | null;
  /** The id of the data-store collection a run was planned on (v101); NULL before that and for every other target. */
  target_collection_id: string | null;
  /** The phase an undo took this run back from (v79); NULL before that or when not undone. */
  phase_before_undo: BulkPhase | null;
  /** The markup rule's version the run was previewed under (v84); NULL before that or not previewed yet. */
  markup_rule_version: number | null;
  rule_hash: string; approval_checksum: string | null; max_targets: number | null; expires_at: string | null;
  contract_json: string | null; created_by: string | null; principal: string | null; mandate_id: string | null;
  list_source: string | null; list_state: ListState | null; list_page: number; list_calls: number; list_bytes: number;
  list_last_id: number;
  cost_usd: number; cost_cap_usd: number | null;
  judge_rule: string | null; judge_rule_hash: string | null; judge_started_at: string | null;
  /** The judge the owner's latest judged start was shown, `<provider>:<model>` (v110); '' for a
   *  run started before it. */
  judge_model: string | null;
  start_domains: string | null; planner_grants: string | null; planner_untrusted: number | null; planning_thread_id: string | null;
  /** When the run's contents were emptied (v91); NULL: never. */
  purged_at: string | null;
  /** The form its list read, kept once `list_source` is emptied (v91). */
  list_form: string | null;
  /** The owner's last start of its read or judge (v91). */
  started_at: string | null;
  /** The cap the run was first approved with (v88); a resume that widens `max_targets` leaves it. */
  first_approved_max: number | null;
  /** Who approved the run, as the route recorded it: a JSON object with the auth it came through,
   *  and `unmeasuredConfirmed` where the approver confirmed an unmeasured form; NULL when none. */
  approved_by: string | null;
  /** When the owner confirmed having looked through this run's verdicts (v88); offered once each of
   *  its rows came on screen ({@link BulkLedger.confirmSeen}). */
  seen_confirmed_at: number | null;
  /** The metafield definitions a metafield run writes by (v92), {@link canonicalMetafieldBindings}; NULL on every other run. */
  metafield_types: string | null;
}

/** Where the read of a run's list stands: `pending` while it is read, `done` once its targets
 *  and write contract stand. NULL on a run without a list source. */
export type ListState = 'pending' | 'done';

/** A list run as its read needs it. */
export interface BulkListRun {
  id: string;
  host: string;
  source: BulkListSource;
  state: ListState;
  /** The last page whose elements are recorded; the next read is this plus one. */
  page: number;
  calls: number;
  bytes: number;
  /** The last id a Shopify list read recorded (0 before its first page, and on any other list). */
  lastId: number;
  phase: BulkPhase;
  haltReason: string | null;
  contractJson: string | null;
}

/** What one page of the list adds, as the read hands it to the ledger. */
export type ListPageItem = { key: string; id: string; image?: ListPageImage } | { invalid: BulkInvalidReason };

/**
 * Where an image target of a Shopify media list sits, from that list's own answer
 * (`shopifyMediaListPage`): its product's title as the store answered it (absent where the answer
 * held no non-empty string), its position among that product's images (`n`, from 1), how many
 * images the product has (`of`, only where the answer held all of them), and the product's number
 * (`parent`). Stored beside the target so the owner reads it by its product, never by its GID.
 */
export interface ListPageImage {
  readonly title?: string;
  readonly n: number;
  readonly of?: number;
  readonly parent: number;
}

/**
 * What decides whether a run's planner still stands behind it (§3.13 B7): whether a mandate's
 * grant is live, and who a conversation belongs to. Both live outside engine.db's bulk tables
 * — the ends in `mandate_ends`, the conversations in history.db — so the engine passes them in.
 */
export interface BulkOwnership {
  isLive(mandateId: string): boolean;
  /** Who started the conversation with this id: its `created_by` (history.db v57), or
   *  undefined when there is no such conversation or it records nobody. */
  threadCreator(threadId: string): string | null | undefined;
  /** Whether the conversations can be read at all. When they cannot, a run from before v31
   *  cannot be placed: it is refused, and left for a later sweep rather than ended. */
  readonly threadsKnown: boolean;
}

/**
 * When the engine began to refuse a mandate's request in a conversation it did not start
 * (H2c, core a0bb9895, first released in v2.15.4 at 2026-10-12T09:33:19Z). From then on a
 * run planned in the owner's conversation is the owner's; before, that does not follow.
 * In `datetime('now')`'s form, which is what `bulk_runs.created_at` holds.
 */
export const BULK_OWNER_THREADS_SINCE = '2026-10-12 09:33:19';

/** The two planner columns of a new run: its tag, and the grant a mandate planned it under. */
function planner(p: RequestPrincipal): [string, string | null] {
  return [principalTag(p), p.kind === 'mandate' ? p.mandateId ?? null : null];
}

/**
 * The delegated session that planned a run, or null when the owner did: a mandate's tag, with
 * its grant when the row names one. A run from before v31 names no planner and is the owner's
 * here; whether it may still run is {@link plannerHasEnded}'s question.
 */
export function delegatedPlannerOf(row: Pick<RunRow, 'principal' | 'mandate_id'>): RequestPrincipal | null {
  if (row.principal === null || !isMandateTag(row.principal)) return null;
  const p = principalFromTag(row.principal);
  if (p.kind !== 'mandate') return null;
  return row.mandate_id === null ? p : { ...p, mandateId: row.mandate_id };
}

/**
 * Whether the planner of an unapproved run no longer stands behind it (§3.13 B7):
 * - a run a mandate planned, once its grant is not live (ended, revoked, unknown, or none named);
 * - a run from before v31, which names no planner: the owner's only when it was planned in a
 *   conversation the owner started, after {@link BULK_OWNER_THREADS_SINCE}; every other one,
 *   because who planned it cannot be shown.
 * The owner's own runs never end this way. A planner tag that is neither the owner's nor a
 * mandate's counts as ended.
 */
export function plannerHasEnded(
  row: Pick<RunRow, 'principal' | 'mandate_id' | 'created_by' | 'created_at'>,
  own: BulkOwnership,
): boolean {
  const owner = principalTag(OWNER_PRINCIPAL);
  if (row.principal !== null) {
    if (row.principal === owner) return false;
    if (!isMandateTag(row.principal)) return true;
    return grantHasEnded(row.mandate_id, (id) => own.isLive(id));
  }
  if (row.created_by === null || row.created_at <= BULK_OWNER_THREADS_SINCE) return true;
  return own.threadCreator(row.created_by) !== owner;
}

/**
 * Whether no one can be shown as the planner of an approved run (660b): not the owner's tag, no
 * mandate's tag (so no trail names anyone, {@link delegatedPlannerOf}), and not a run from before
 * v31 that {@link plannerHasEnded} places in the owner's conversation. Such a run writes without a
 * row whoever planned it, so it is not resumed. A mandate's run stays resumable even once its
 * grant ended: it names its planner, and its approval was the owner's act. The conversations
 * being unreadable counts against a run from before v31 only.
 */
export function plannerUnshown(
  row: Pick<RunRow, 'principal' | 'mandate_id' | 'created_by' | 'created_at'>,
  own: BulkOwnership,
): boolean {
  if (row.principal === principalTag(OWNER_PRINCIPAL)) return false;
  if (row.principal !== null) return delegatedPlannerOf(row) === null;
  if (!own.threadsKnown) return true;
  return plannerHasEnded(row, own);
}

/** An external run as its preview effect reads it. Not model-facing. */
export interface BulkRunForPreview {
  id: string;
  kind: BulkRunKind;
  targetSystem: string;
  phase: BulkPhase;
  haltReason: string | null;
  contractJson: string | null;
  /** The delegated session that planned the run, or null for the owner's own: its reads are
   *  recorded in the actor trail under this principal (`ExternalClientDeps.recordRead`). */
  delegatedPlanner: RequestPrincipal | null;
}

/** The write verb an external run's stored contract grants besides GET, or null. Read
 *  here rather than imported: the ledger must not depend on the writer's module. */
function parseContractMethods(json: string | null): string | null {
  if (json === null) return null;
  try {
    const methods = (JSON.parse(json) as { httpMethods?: unknown }).httpMethods;
    if (!Array.isArray(methods)) return null;
    const writes = methods.filter((m) => m !== 'GET');
    return writes.length === 1 && typeof writes[0] === 'string' ? writes[0] : null;
  } catch {
    return null;
  }
}

/** The kind of resource a target URL path names: the path without its last segment —
 *  `/2.0/article/7` → `/2.0/article/`. One host serves many kinds (bexio: articles and
 *  contacts), and a verb that keeps unsent fields on one may replace the resource on another,
 *  so a probe vouches for its kind only. */
export function resourceKindOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(0, trimmed.lastIndexOf('/') + 1);
}

/** Marks a probe written to an unmeasured target in `bulk_host_probes.kind`. A plain kind is a
 *  path and starts with `/`, so a marked one never equals a plain one; a Shopify form is always
 *  marked. */
const UNMEASURED_PROBE = 'unmeasured:';
/** The method a Shopify run's probe is filed under: its form writes with a `POST` to the store's endpoint. */
const SHOPIFY_PROBE_METHOD = 'POST';

/** The `bulk_host_probes` kind of an unmeasured probe of `kind`, filed under the run that wrote it.
 *  It widens only that run, so a later run's confirmation of the same kind gets a row of its own
 *  instead of taking this one, and the earlier run keeps its probe. A row filed before carries no
 *  run in its kind (`unmeasured:<kind>`); it is read only together with its `run_id`. */
function unmeasuredProbeKind(runId: string, kind: string): string {
  return `${UNMEASURED_PROBE}${runId}:${kind}`;
}

/** The `bulk_host_probes` kind a confirmation of this probe target files for `runId`: kept apart
 *  under {@link unmeasuredProbeKind} where the target's own path is an unmeasured write. */
function probeRowKind(probe: { host: string; method: string; key: string; form: ShopifyWriteForm | null }, runId: string): string {
  // A Shopify run's probe is filed under its write form and widens only that run, also where the
  // form is measured: the measurement covers Shopify, not an app or webhook in the customer's store.
  if (probe.form !== null) return unmeasuredProbeKind(runId, probe.form);
  const path = new URL(probe.key).pathname;
  const kind = resourceKindOf(path);
  return isMeasuredWriteForm(probe.host, path, probe.method) ? kind : unmeasuredProbeKind(runId, kind);
}

/** The before-image an external undo writes, cut to the fields its source sent to that target.
 *  A before-image is read over exactly those fields today (`beforeOverFields`); this holds it so
 *  where an image was stored wider. */
function onlySentFields(before: BeforeImage, sent: BeforeImage): BeforeImage {
  if (before.absent || sent.absent || !isPlainRecord(before.value) || !isPlainRecord(sent.value)) return before;
  const keep = new Set(Object.keys(sent.value));
  return { absent: false, value: Object.fromEntries(Object.entries(before.value).filter(([k]) => keep.has(k))) };
}

/**
 * A metafield run's after-state without the fields its write never sent: a judged field the judge
 * did not find, on a product that had none, is null on both sides and in no write of the target
 * (`shopifyMetafieldApplyOf`), so its undo has nothing of it to take back. A fixed value is text
 * that is not empty, so a fixed run loses nothing here.
 */
function withoutUnsentMetafields(before: BeforeImage, sent: BeforeImage): BeforeImage {
  if (before.absent || sent.absent || !isPlainRecord(before.value) || !isPlainRecord(sent.value)) return sent;
  const was = before.value;
  return { ...sent, value: Object.fromEntries(Object.entries(sent.value).filter(([k, v]) => !(v === null && was[k] === null))) };
}

/** `image` over the fields of `over` only, its digests with it. */
function onlyFieldsOf(image: BeforeImage, over: BeforeImage): BeforeImage {
  if (image.absent || over.absent || !isPlainRecord(image.value) || !isPlainRecord(over.value)) return image;
  const keep = new Set(Object.keys(over.value));
  const value = Object.fromEntries(Object.entries(image.value).filter(([k]) => keep.has(k)));
  return image.digests === undefined ? { absent: false, value } : { absent: false, value, digests: Object.fromEntries(Object.entries(image.digests).filter(([k]) => keep.has(k))) };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Whether the shortcode check refuses this value of one field. A value the parser cannot read
 *  is refused by `checkMarkup` for another reason, so it is not one the preview shows to copy. */
function refusesShortcode(value: string, was: string | null): boolean {
  if (!withinReadingBounds(value)) return false;
  try {
    return shortcodeRefusalOf(value, was) !== null;
  } catch {
    return false;
  }
}

/** A stored contract as an emptied run keeps it: its version, origin, tools, methods and hosts, with
 *  no paths and no parameter constraints. Any other field is left out, whatever it is: a path, a
 *  constraint or a named file or calendar can name a customer's records, and a field added to the
 *  contract later is not kept until it is listed here. Null where it does not parse. */
function contractWithoutPaths(json: string | null): string | null {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { version, origin, grantedTools, httpMethods, hostPatterns } = parsed as Record<string, unknown>;
    return JSON.stringify({ version, origin, grantedTools, httpMethods, hostPatterns, pathPatterns: [], paramConstraints: {} });
  } catch {
    return null;
  }
}

/** A row's stored {@link MarkupValues}, or null where it does not parse as one. */
function parsedMarkupValues(cell: string | null): MarkupValues | null {
  if (cell === null) return null;
  try {
    const v = JSON.parse(cell) as unknown;
    return v !== null && typeof v === 'object' && typeof (v as { fp?: unknown }).fp === 'string' ? v as MarkupValues : null;
  } catch {
    return null;
  }
}

/** A path segment that names a kind of resource: a lowercase word, joined by `_` or `-`
 *  (`products`, `wp-json`, `line_items`), or an API version (`v3`, `2.0`, `2026-10`). Anything else
 *  may name one record — an id of any shape, a slug, an address — and is not kept. */
const KIND_SEGMENT = /^(?:[a-z]+(?:[_-][a-z]+)*|v\d{1,2}(?:\.\d{1,2})?|\d{1,2}\.\d{1,2}|\d{4}-\d{2}(?:-\d{2})?)$/;

/**
 * Whether a `bulk_host_probes.kind` names kinds of resource only, so an emptied run may leave it
 * behind: every segment of its path, percent-decoded, is a {@link KIND_SEGMENT}. The marker of an
 * unmeasured probe and the run id it carries (`unmeasured:<run>:`) are lynox's own and not read;
 * a Shopify form is one word. Fail-closed: a segment that does not decode, or any other shape,
 * and the row goes with the run that confirmed it (a later run probes again).
 */
function probeKindKeepable(kind: string): boolean {
  const m = /^unmeasured:(?:[^:/]+:)?(.*)$/s.exec(kind);
  const path = m === null ? kind : m[1]!;
  return path.split('/').every((seg) => {
    if (seg === '') return true;
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { return false; }
    return KIND_SEGMENT.test(decoded);
  });
}

/** The target paths an external run's stored contract grants. */
function parseContractPaths(json: string | null): string[] {
  if (json === null) return [];
  try {
    const paths = (JSON.parse(json) as { pathPatterns?: unknown }).pathPatterns;
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * A run of the family under root `?1`, other than `?2`, that may write. Exported for the test
 * that holds the lookup to its index (`idx_bulk_runs_source`, engine.db v17).
 */
export const OPEN_IN_FAMILY_SQL =
  `WITH RECURSIVE fam(id) AS (SELECT ? UNION SELECT r.id FROM bulk_runs r JOIN fam ON r.source_run_id = fam.id)
   SELECT b.id FROM bulk_runs b JOIN fam ON b.id = fam.id
   WHERE b.phase IN ('approved','writing') AND b.halt_reason IS NULL AND b.id IS NOT ? LIMIT 1`;

/** Why a run may not start writing because of an undo — see `BulkLedger.writeBlocked`. */
export type UndoRefusal = 'undo_open' | 'source_running' | 'undo_stale' | 'phase_not_kept';

/** A run whose own loop has stopped and is not started again unless a human resumes it. */
function isStopped(r: { phase: BulkPhase; halt_reason: string | null }): boolean {
  return r.phase === 'done' || r.phase === 'aborted' || (r.phase === 'writing' && r.halt_reason !== null);
}

/** A WooCommerce product's address: `/wp-json/wc/v3/products/<id>`, under a site in a subfolder
 *  too, with or without a closing slash. The `?rest_route=` form is not named: its address stays. */
const WOO_PRODUCT_PATH = /\/wp-json\/wc\/v3\/products\/\d+\/?$/;

/** Whether a target's key is a WooCommerce product's address ({@link WOO_PRODUCT_PATH}). */
export function isWooProductKey(key: string): boolean {
  try { return WOO_PRODUCT_PATH.test(new URL(key).pathname); } catch { return false; }
}

/** A WooCommerce product variation's address: `/wp-json/wc/v3/products/<id>/variations/<id>`, by the
 *  same rule as {@link WOO_PRODUCT_PATH}: under a site in a subfolder too, with or without a closing slash. */
const WOO_VARIATION_PATH = /\/wp-json\/wc\/v3\/products\/\d+\/variations\/\d+\/?$/;

/** Whether a target's key is a WooCommerce product variation's address ({@link WOO_VARIATION_PATH}). */
export function isWooVariationKey(key: string): boolean {
  try { return WOO_VARIATION_PATH.test(new URL(key).pathname); } catch { return false; }
}

/** An external run's target system, `http:<host>`. */
export function externalHostOf(targetSystem: string): string | null {
  return targetSystem.startsWith('http:') ? targetSystem.slice('http:'.length) : null;
}

/**
 * Whether an external run's stored contract grants a write to a mail provider's API. Read
 * from the contract — its host and every target path, in clear — so it holds for a run
 * planned before mail targets were refused at planning, too.
 */
export function contractWritesMail(targetSystem: string, contractJson: string | null): boolean {
  const host = externalHostOf(targetSystem);
  if (host === null) return false;
  return parseContractPaths(contractJson).some((path) => isMailProviderTarget(`https://${host}${path}`));
}

/** A run as the effect loop reads it. Not model-facing. */
export interface BulkRunForApply {
  id: string;
  kind: BulkRunKind;
  targetSystem: string;
  targetCollection: string | null;
  /** The id of the collection the run was planned on (`DataStore.collectionIdOf`), or null for a run
   *  planned before it was kept, or whose collection had no id yet: such a run takes the id its
   *  collection holds when a pass starts (`bulkWriterFor`, bulk-apply.ts). */
  targetCollectionId: string | null;
  atomic: boolean;
  phase: BulkPhase;
  approvalChecksum: string | null;
  maxTargets: number | null;
  expiresAt: string | null;
  applied: number;
  /** Targets failed in this pass — what the failure-rate halt counts. A resume sets it back. */
  failed: number;
  haltReason: string | null;
  sourceRunId: string | null;
  /** The contract an external run was planned with; null for a local run. */
  contractJson: string | null;
  /** As {@link BulkRunForPreview.delegatedPlanner}. */
  delegatedPlanner: RequestPrincipal | null;
  /** The grant set the run's data-store writes are stamped with (`_source_grants`), since the
   *  worker that writes holds none: the planning conversation's set together with its source's —
   *  the source rows' own stamps, or `unknown` for a file (`bulk_plan`). Null is unknown, and so
   *  is every undo's — the owner plans it with no conversation; its targets carry their own. */
  plannerGrants: string[] | null;
  /** Whether the run's data-store writes are marked as written from outside content
   *  (`_written_untrusted`), since the worker holds no turn: the planning turn had read outside
   *  content, or the source carries the mark (a file always does). A run that does not record it,
   *  as one planned before the record existed, counts as marked. An undo keeps its source's, and
   *  marks each row it re-creates. */
  plannerUntrusted: boolean;
}

/** One target as the effect loop writes it: the state it must find, the state it writes. */
export interface ApplyTarget {
  seq: number;
  key: string;
  change: 'update' | 'create' | 'delete';
  /** The state the target must hold for the write to go ahead. */
  expected: BeforeImage;
  /** The state the write produces; absent for a `delete`. */
  after: BeforeImage;
  sourceSeq: number | null;
  /** The data-store stamp the target held before this run wrote it; null is unknown. What an
   *  atomic rollback writes back with {@link expected}. */
  beforeGrants: string[] | null;
  /** The stamp this target's write carries in place of the run's {@link BulkRunForApply.plannerGrants}:
   *  an undo writes back the stamp its source found. Undefined: the run's. */
  writeGrants: string[] | null | undefined;
}

/** The columns {@link BulkLedger.toApplyTarget} reads. */
const APPLY_TARGET_COLUMNS = 'seq, target_key, change, before, after_planned, source_seq, before_grants, write_grants';
type ApplyTargetRow = {
  seq: number; target_key: string; change: BulkChange; before: string | null; after_planned: string | null; source_seq: number | null;
  before_grants: string | null; write_grants: string | null;
};

/** Changes that write. `unchanged` and `invalid` targets are never touched. */
const WRITING_CHANGES = "('update','create','delete')";
/** The one definition of a target that writes: a writing change the owner did not take out
 *  before approving (PRD shopify-preset §20.2 item 4). Every query that selects or counts
 *  writing targets is built on it, so none can miss a deselected one. */
const WRITING_SQL = `change IN ${WRITING_CHANGES} AND deselected_at IS NULL`;
// The targets a resume tries again (`resume` clears every error but `secret`, `listPending`
// then takes the unwritten ones that are not taken back), a target a live claim still holds
// included. Under `WRITING_SQL`.
const RESUMABLE_SQL = "(applied_at IS NULL AND undone_at IS NULL AND (error IS NULL OR error != 'secret'))";

/** After the applied count: how many of those targets already held their value and this run did
 *  not write, so a count above the approved maximum does not read as a broken cap. */
export function bulkFoundAsPlannedNote(found: number): string {
  return found > 0 ? ` (${String(found)} already held the planned value and were not written by this run)` : '';
}

/**
 * The source targets an undo takes back: applied and not taken back since — and, for an
 * external run, a target whose write failed. A request to a host can land although its
 * answer never came back (a timeout after it went out), so such a target may hold what the
 * source wrote. The undo reads it before writing, like every target, and finds out.
 */
function undoEligible(external: boolean): string {
  // `write_sent`, not `error = 'write_failed'`: a resume clears the error, and a retry that
  // then meets a conflict leaves no error of that kind, while the first write may stand.
  // A target found already holding its value with no send that may have landed ({@link
  // FOUND_SQL}) is not taken back: the run did not change it, and its undo would overwrite
  // whoever did — also where the host refused the run's send before.
  return `undone_at IS NULL AND ${WRITING_SQL} AND ((applied_at IS NOT NULL AND found_unsent = 0)${external ? ` OR (write_sent = 1 AND NOT ${FOUND_SQL})` : ''})`;
}

/** Per-target undo class, derived from what is there: creating is compensatable,
 *  overwriting needs the before-image. */
function undoFor(before: BeforeImage): UndoKind {
  return before.absent ? 'compensatable' : 'restorable';
}

/**
 * The stamp a bulk write gives a row it RE-CREATES after a bulk write removed it (an undo of a
 * delete, the atomic rollback of one): the recorded set with `unknown` beside it. The recorded
 * set was read at planning, not when the row was removed, and a write in between may have added
 * a grant to the row that the record does not hold; `unknown` keeps every connection's erasure
 * asking about the row. Null is unknown already.
 */
export function recreatedGrants(grants: readonly string[] | null): string[] | null {
  return grants === null ? null : [...new Set([...grants, UNKNOWN_GRANT])].sort();
}

/** A grant set as a `planner_grants`, `before_grants` or `write_grants` cell: a JSON array of
 *  grant ids, sorted and without duplicates. Null (unknown) stays NULL. */
function grantsCell(grants: readonly string[] | null | undefined): string | null {
  return grants === null || grants === undefined ? null : JSON.stringify([...new Set(grants)].sort());
}

/** A grant-set cell as {@link grantsCell} wrote it. A cell that does not parse as an array of
 *  strings is unknown, as NULL is. */
function grantsOfCell(cell: string | null): string[] | null {
  if (cell === null) return null;
  try {
    const parsed = JSON.parse(cell) as unknown;
    return Array.isArray(parsed) && parsed.every((g) => typeof g === 'string') ? parsed as string[] : null;
  } catch { return null; }
}

/** Canonical JSON: object keys sorted, so equal values hash and compare equal. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/**
 * Whether two values are the same, byte for byte over canonical JSON — except a run's HTML fields
 * (`htmlFieldsOf`) of two objects, compared under `htmlEqual` where both sides are text (PRD
 * shopify-preset §21.2 item 5): a store re-serialises a description, so its reformatting is no
 * change, while one changed character, element or attribute still is. Only where both sides end
 * closed (`endsClosed`), neither holds a stretch the parser drops (`droppedTagsOf`) and neither
 * shows its whitespace (`showsWhitespace`), all in `sameHtmlField`: the tree never
 * sees a tag left open at the end, a `<body onload>` or a stray end tag, nor where it sits, nor a
 * line break a `white-space: pre` shows, while the page does, so such a value compares byte for byte. A field
 * one side holds and the other does not differs; every other field stays byte-equal. A value beyond
 * the reading bounds ({@link withinReadingBounds}) is not parsed and compares byte for byte too.
 */
export function sameValue(a: unknown, b: unknown, htmlFields: readonly string[] = []): boolean {
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (htmlFields.length === 0 || !isObject(a) || !isObject(b)) return canonicalJson(a) === canonicalJson(b);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (Object.hasOwn(a, k) !== Object.hasOwn(b, k)) return false;
    if (!sameField(k, a[k], b[k], htmlFields)) return false;
  }
  return true;
}

/** One field of {@link sameValue}: under `sameHtmlField` for a run's HTML field where both sides are
 *  text, otherwise byte for byte over canonical JSON. */
function sameField(field: string, x: unknown, y: unknown, htmlFields: readonly string[]): boolean {
  return htmlFields.includes(field) && typeof x === 'string' && typeof y === 'string'
    ? sameHtmlField(x, y) : canonicalJson(x) === canonicalJson(y);
}

/** The fields of `after` whose value equals the before-image's ({@link sameField}): sent, but
 *  no change. A description the store only re-serialised counts among them. */
export function unchangedFields(prior: Record<string, unknown>, after: Record<string, unknown>, htmlFields: readonly string[] = []): string[] {
  return Object.keys(after).sort().filter((f) => sameField(f, prior[f], after[f], htmlFields));
}

/** What the rule would do to one target; `htmlFields` compare under `htmlEqual` ({@link sameValue}). */
export function classifyChange(before: BeforeImage, after: unknown, htmlFields: readonly string[] = []): BulkChange {
  if (before.absent) return 'create';
  return sameValue(before.value, after, htmlFields) ? 'unchanged' : 'update';
}

/** A target that is one text is shown by its changed lines ({@link diffTarget}): its places are
 *  moved to count in those lines joined by a line break. A place in a line it leaves as it is
 *  cannot be one (that line's numbers stand in the before-image), and is dropped all the same. A
 *  place that reaches across the edge of the changed lines (a number at the end of the last one, its
 *  unit on the next line left as it is) stays, cut to the changed lines: the number is new. */
export function inChangedLines(fields: FieldUnsourced[], after: unknown, diff: TargetDiff, htmlFields: readonly string[] = []): FieldUnsourced[] {
  if (typeof after !== 'string' || diff.kind !== 'text') return fields;
  const lines = after.split('\n');
  const base = lines.slice(0, diff.from).reduce((n, l) => n + l.length + 1, 0);
  const end = base + diff.added.join('\n').length;
  return fields.flatMap((f) => {
    if (f.field !== '') return [f];
    const touches = ([a, b]: readonly [number, number]): boolean => a < end && b > base;
    const cut = ([a, b]: readonly [number, number]): [number, number] => [Math.max(a, base) - base, Math.min(b, end) - base];
    const kept = f.spans.filter(touches);
    const spans = kept.map(cut);
    const movedWords = (f.words ?? []).filter(touches).map(cut);
    const words = movedWords.length > 0 ? { words: movedWords } : {};
    const { words: _was, ...rest } = f;
    // Places cut at the most a field names keep its count whole, as the field's own count does.
    if (f.spans.length >= UNSOURCED_SPANS_MAX) return [{ ...rest, spans, ...words }];
    // Otherwise the claims the places that stay hold, read as the engine read them: what the marks
    // in these lines stand for. The approval and the list read every claim, not these.
    const at = new Set(kept.map(([a, b]) => `${String(a)}:${String(b)}`));
    // Only the claims the field named: a word the engine left out (no read kept) stays out here too.
    const named = new Set(f.claims);
    const claims = [...new Set(placesOf(after, isHtml('', after, htmlFields), readsAsText('', after, htmlFields)).filter((t) => at.has(`${String(t.start)}:${String(t.end)}`)).map(tokenKey))]
      .filter((k) => named.has(k)).sort();
    return claims.length === 0 ? [] : [{ ...rest, spans, ...words, claims }];
  });
}

/** The most distinct claims without a source a target's list shows. Past it the target is not shown
 *  as a list, and its approval waits until it is taken out (U-638). */
export const UNSOURCED_CLAIMS_MAX = 100;

/** The distinct claims a target states that nothing it read carries, sorted: what the approval
 *  counts and the page lists, whatever places were kept to draw marks at. */
export function claimIdsOf(found: readonly FieldUnsourced[]): string[] {
  return [...new Set(found.flatMap((f) => f.claims))].sort();
}

/** The hash an acknowledgement of a target's list holds: of exactly these claims, bound to the run
 *  and the target, so it acknowledges no other list. */
export function unsourcedHash(runId: string, seq: number, ids: readonly string[]): string {
  return createHash('sha256').update(`${runId}\u0000${String(seq)}\u0000${ids.join('\n')}`).digest('hex').slice(0, 32);
}

/** A target's list of claims without a source as the page shows it: each with the words the text
 *  shows for it, claims a text shows as the same words (a word of two stems) in one entry. Every
 *  claim of {@link claimIdsOf} is in it: one the text shows no words for stands as its key. */
export function unsourcedListOf(found: readonly FieldPlaces[], after: unknown, htmlFields: readonly string[] = []): { ids: string[]; excerpt: string }[] {
  const out: { ids: string[]; excerpt: string }[] = [];
  const at = new Map<string, number>();
  const listed = new Set<string>();
  const add = (id: string, excerpt: string): void => {
    if (listed.has(id)) return;
    listed.add(id);
    const k = at.get(excerpt);
    if (k === undefined) { at.set(excerpt, out.length); out.push({ ids: [id], excerpt }); } else out[k]!.ids.push(id);
  };
  for (const f of found) {
    const value = f.field === '' ? after : after !== null && typeof after === 'object' ? (after as Record<string, unknown>)[f.field] : undefined;
    if (typeof value === 'string') for (const e of claimExcerpts(value, isHtml(f.field, value, htmlFields), f.places, readsAsText(f.field, value, htmlFields))) add(e.id, e.excerpt);
  }
  for (const id of claimIdsOf(found.map(fieldUnsourced))) add(id, id);
  return out;
}

/** A text target's hunk widened to the whole lines its places reach, where one reaches past the
 *  changed lines: a new number whose unit stands on the next line left as it was, or a number and a
 *  unit lines a deletion joined (no changed line at all). The lines added in front and behind are the
 *  same in the before-image and the after-state (the common prefix and suffix), so the hunk still
 *  turns the one into the other; it only shows more. */
export function widenToPlaces(diff: TargetDiff, after: unknown, fields: readonly FieldUnsourced[]): TargetDiff {
  if (typeof after !== 'string' || diff.kind !== 'text') return diff;
  const lines = after.split('\n');
  const base = lines.slice(0, diff.from).reduce((n, l) => n + l.length + 1, 0);
  const end = base + diff.added.join('\n').length;
  let lo = base;
  let hi = end;
  for (const f of fields) {
    if (f.field !== '') continue;
    for (const [a, b] of [...f.spans, ...(f.words ?? [])]) {
      // With no changed line (base === end) this is a place across the point the deletion left.
      if (a < end && b > base) { lo = Math.min(lo, a); hi = Math.max(hi, b); }
    }
  }
  if (lo >= base && hi <= end) return diff;
  // The lines `lo` and `hi - 1` stand in.
  let from = 0;
  let at = 0;
  while (from < lines.length - 1 && at + lines[from]!.length < lo) { at += lines[from]!.length + 1; from++; }
  let to = from;
  let toAt = at;
  while (to < lines.length - 1 && toAt + lines[to]!.length < hi) { toAt += lines[to]!.length + 1; to++; }
  const first = Math.min(from, diff.from);
  const last = Math.max(to + 1, diff.from + diff.added.length);
  const tail = diff.from + diff.added.length;
  return {
    kind: 'text',
    from: first,
    removed: [...lines.slice(first, diff.from), ...diff.removed, ...lines.slice(tail, last)],
    added: lines.slice(first, last),
  };
}

/** The diff between a before-image and the planned after-state. Text is diffed by
 *  line; a row (plain object) by field, over the fields the after-state names. A field in
 *  `htmlFields` compares as {@link sameValue} does: a description the store only re-serialised
 *  is no changed field. */
export function diffTarget(before: BeforeImage, after: unknown, htmlFields: readonly string[] = []): TargetDiff {
  const prior = before.absent ? undefined : before.value;
  if (typeof after === 'string' && (prior === undefined || typeof prior === 'string')) {
    const a = prior === undefined ? [] : prior.split('\n');
    const b = after.split('\n');
    if (prior !== undefined && prior === after) return { kind: 'none' };
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    return { kind: 'text', from: start, removed: a.slice(start, endA), added: b.slice(start, endB) };
  }
  if (after !== null && typeof after === 'object' && !Array.isArray(after)) {
    const priorObj = prior !== null && typeof prior === 'object' && !Array.isArray(prior)
      ? prior as Record<string, unknown> : {};
    const fields = Object.keys(after as Record<string, unknown>).sort()
      .filter((f) => !sameField(f, priorObj[f], (after as Record<string, unknown>)[f], htmlFields))
      .map((f) => ({ field: f, before: priorObj[f], after: (after as Record<string, unknown>)[f] }));
    return fields.length === 0 ? { kind: 'none' } : { kind: 'fields', fields };
  }
  return canonicalJson(prior) === canonicalJson(after)
    ? { kind: 'none' }
    : { kind: 'fields', fields: [{ field: '', before: prior, after }] };
}

/** The (key, after) pairs that make up a rule as planned, in key order, so the same
 *  rule planned twice yields the same sequence. */
function* rulePairs(
  targetSystem: string, scope: string,
  targets: readonly ({ key: string; after: unknown } | { key: string; invalid: BulkInvalidReason })[],
): Generator<string> {
  yield targetSystem;
  yield scope;
  const sorted = [...targets].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  for (const t of sorted) {
    yield t.key;
    yield 'invalid' in t ? '' : canonicalJson(t.after);
  }
}

/** How much stored text, in characters, {@link BulkLedger.judgeOutliersOf} decrypts and reads before it
 *  lets other work run: tens of milliseconds on shop texts. */
export const OUTLIER_CHUNK = 256 * 1024;
/** How long, in milliseconds, it reads before it lets other work run whatever the length: a short text
 *  of deeply nested markup costs the parser far more than its characters say. */
export const OUTLIER_SLICE_MS = 20;
/** How many rows {@link BulkLedger.judgeOutliersOf} fetches at once. */
const OUTLIER_PAGE = 200;

export class BulkLedger {
  /** `mirror`: history.db's copy of the thread containment (`history-markers.ts`), read with engine.db's when a run is planned from a thread. */
  constructor(private readonly engineDb: EngineDb, private readonly mirror: ContainmentMirror | null) {}

  /**
   * Record a dry run: the run in phase `previewed` and every target with its
   * before-image, planned after-state and change class, in one transaction. Writes
   * only the ledger — never a target.
   */
  recordDryRun(params: {
    createdBy: string | undefined;
    /** The chat the run is planned from, read through `chatThreadOf` (a spawned child's or a
     *  workflow step's chat too, which `createdBy` does not carry). When it is contained, the run
     *  is contained for the same connections in the transaction that inserts it. */
    planningThread?: string | undefined;
    /** The stamps on what the run reads (its source collection, its target collection, the
     *  artifact its rule comes from), as one set, read by the caller after the rows and the rule
     *  (`containRunFromSource`). The run is contained for these connections too, in the same
     *  transaction, and the target lock judges them with the planning thread's. Absent: none. */
    sourceStamp?: Stamp | undefined;
    /** Who planned it: the request's principal. Required, so every run says (§3.13 B7). */
    principal: RequestPrincipal;
    /** True only for a planning in a run the owner's own chat started, signed in by cookie (`IAgent.ownerWatching`).
     *  Anything else the owner plans drops only given-up runs to stay under
     *  {@link BULK_MAX_PREVIEWED_RUNS}, and is refused when those are too few. */
    ownerWatching?: boolean | undefined;
    targetSystem: BulkTargetSystem;
    scope: string;
    targets: readonly PlannedTarget[];
    /** The data-store collection the run writes; null for workspace runs. */
    targetCollection?: string | null | undefined;
    /** Its id, read before its rows were (`DataStore.collectionIdOf`): a pass that finds another
     *  id under the name halts the run. */
    targetCollectionId?: string | null | undefined;
    atomic?: boolean | undefined;
    /** A rule a model applies per target (`bulk_judge`, PRD bulk-loop §3.1). The run then lands
     *  `planned` and halted until the owner starts it, every target planned with
     *  {@link judgeTemplate} as its after-state until its verdict; a data-store run only. */
    judge?: JudgeRule | undefined;
    /** The grant set the run's data-store writes are stamped with: the planning conversation's
     *  (`ConversationGrants.members()`) together with its source's — the source rows' own stamps,
     *  or `unknown` for a file. The caller forms the union. Null or absent: unknown. */
    plannerGrants?: readonly string[] | null | undefined;
    /** Whether the run's data-store writes carry the outside-content mark: the planning turn's
     *  (`deriveTurnUntrusted`) or its source's, which the caller ORs. Absent: marked. */
    plannerUntrusted?: boolean | undefined;
  }): BulkRecordedRun {
    if (params.judge !== undefined && params.targetSystem !== 'data_store') {
      // A workspace target is text, not fields: a verdict over F has nothing to replace in it.
      throw new Error('A judged bulk run needs a data-store or an external target system.');
    }
    // Key uniqueness lives here, not in the schema: `target_key` is stored encrypted
    // (see engine-db v13), so no index could enforce it.
    const seen = new Set<string>();
    for (const t of params.targets) {
      if (seen.has(t.key)) throw new Error('A bulk plan names the same target twice.');
      seen.add(t.key);
    }
    const db = this.engineDb.getDb();
    const id = randomUUID();
    const undoKinds = new Set<UndoKind>();
    for (const t of params.targets) if (!('invalid' in t)) undoKinds.add(undoFor(t.before));
    const runUndo: UndoKind | 'mixed' = undoKinds.size === 1 ? [...undoKinds][0]! : undoKinds.size === 0 ? 'none' : 'mixed';

    const judged = params.judge !== undefined;
    const insertRun = db.prepare(
      `INSERT INTO bulk_runs (id, created_by, rule_hash, target_system, undo, phase, targets_total, atomic, target_collection,
         target_collection_id, principal, mandate_id, halt_reason, judge_rule, judge_rule_hash, planner_grants, planner_untrusted, planning_thread_id,
         markup_rule_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${MARKUP_RULE_VERSION})`,
    );
    const insertTarget = db.prepare(
      `INSERT INTO bulk_targets (run_id, seq, target_key, change, undo, before, after_planned, error, before_grants, target_title)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const dropped = db.transaction((): BulkDroppedRun[] => {
      const own = this.capRoomFor(params.principal, params.ownerWatching !== true);
      // Contained before the row it governs, in the same transaction (`containment.ts`).
      containRunFromThread(db, this.mirror, params.planningThread, id);
      if (params.sourceStamp !== undefined) containRunFromSource(db, id, params.sourceStamp);
      // The target lock, before the run's own row: a contained run writes only to the store of its
      // one connection, so a plan the lock refuses leaves nothing (`assertRunTarget`).
      assertRunTarget(db, id, params.targetSystem);
      insertRun.run(
        // Keyed: a plain hash over (key, after) pairs would let a copy of the file confirm
        // guessed keys — the very values `target_key` is encrypted to protect.
        id, params.createdBy ?? null, this.engineDb.keyedHash(rulePairs(params.targetSystem, params.scope, params.targets)),
        params.targetSystem, runUndo,
        // A judged run is read as planned, and waits for the owner's start: its calls cost money.
        judged ? 'planned' : 'previewed',
        params.targets.length, params.atomic === true ? 1 : 0, params.targetCollection ?? null,
        params.targetSystem === 'data_store' ? params.targetCollectionId ?? null : null,
        ...planner(params.principal),
        judged ? BULK_HALT_REASONS.awaitingStart : null,
        ...this.judgeColumns(params.judge),
        grantsCell(params.plannerGrants),
        params.plannerUntrusted === false ? 0 : 1,
        params.planningThread ?? null,
      );
      params.targets.forEach((t, seq) => {
        const key = this.engineDb.enc(t.key);
        const title = bulkTargetTitleCell(t.title);
        const titleCell = title === null ? null : this.engineDb.enc(title);
        if ('invalid' in t) {
          // A refused data-store row keeps itself and the value refused on it for the page; nothing
          // writes from them (an invalid target is never applied or undone).
          insertTarget.run(
            id, seq, key, 'invalid', null,
            t.before === undefined ? null : this.engineDb.enc(JSON.stringify(t.before)),
            t.rejected === undefined ? null : this.engineDb.enc(JSON.stringify(t.rejected)),
            t.invalid, null, titleCell,
          );
          return;
        }
        insertTarget.run(
          // Until its verdict, a judged target's change is not known: `update`, as an unread one.
          id, seq, key, judged ? 'update' : classifyChange(t.before, t.after), undoFor(t.before),
          this.engineDb.enc(JSON.stringify(t.before)), this.engineDb.enc(JSON.stringify(t.after ?? null)), null,
          grantsCell(t.beforeGrants), titleCell,
        );
      });
      return this.pruneUnapproved(params.principal, own, id, params.ownerWatching !== true);
    })();
    return { ...this.getStatus(id)!, dropped };
  }

  /** The two judge columns of a new run: the rule encrypted, and its keyed hash. */
  private judgeColumns(judge: JudgeRule | undefined): [string | null, string | null] {
    if (judge === undefined) return [null, null];
    const text = canonicalJson(judge);
    return [this.engineDb.enc(text), this.engineDb.keyedHash(['bulk-judge-rule-v1', text])];
  }

  /**
   * Whether a new unapproved run of this planner fits under {@link BULK_MAX_PREVIEWED_RUNS}, asked
   * in the planning's transaction before its run is inserted. The owner's planning always fits: it
   * drops the oldest over the cap, whoever planned them, as before. Anyone else's (660b) may drop
   * only runs of its own planner, so it throws {@link BulkPreviewCapError} when those are too few
   * to make room — only the owner discards a preview by hand, so dropping the owner's for it would
   * leave the owner nothing to approve. Returns how many of its own the planning will drop.
   * The owner's planning that the owner does not watch (`unattended`: anything but the owner's
   * own chat — a workflow step, a task, a spawned child) drops only runs already given up
   * (superseded, discarded): a run steered by what it read must not clear a preview the owner
   * meant to check. When those are too few, it is refused like anyone else's.
   */
  private capRoomFor(principal: RequestPrincipal, unattended = true): number {
    if (isOwnerPrincipal(principal) && !unattended) return 0;
    const db = this.engineDb.getDb();
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM bulk_runs WHERE ${PRUNABLE_RUNS}`).get() as { n: number }).n;
    const over = total + 1 - BULK_MAX_PREVIEWED_RUNS;
    if (over <= 0) return 0;
    if (isOwnerPrincipal(principal)) {
      const given = (db.prepare(`SELECT COUNT(*) AS n FROM bulk_runs WHERE ${PRUNABLE_RUNS} AND ${GIVEN_UP_RUNS}`).get() as { n: number }).n;
      if (given >= over) return over;
      throw new BulkPreviewCapError(this.waitingForApproval(), true);
    }
    const [tag, mandateId] = planner(principal);
    const own = (db.prepare(`SELECT COUNT(*) AS n FROM bulk_runs WHERE ${PRUNABLE_RUNS} AND principal = ? AND mandate_id IS ?`)
      .get(tag, mandateId) as { n: number }).n;
    if (own >= over) return over;
    throw new BulkPreviewCapError(this.waitingForApproval());
  }

  /** The runs that wait on the owner's approval, not the whole set the cap counts: that also
   *  holds runs still to be started and ones replaced by another start. An emptied run waits on
   *  nothing: it can no longer be approved. */
  private waitingForApproval(): number {
    return (this.engineDb.getDb().prepare(`SELECT COUNT(*) AS n FROM bulk_runs WHERE kind = 'apply' AND phase = 'previewed' AND purged_at IS NULL`).get() as { n: number }).n;
  }

  /**
   * Drop the oldest unapproved apply runs beyond {@link BULK_MAX_PREVIEWED_RUNS}:
   * previewed ones, and `planned` external ones whose preview is still reading. A dropped
   * planned run's preview trigger goes with it, in the caller's transaction (plan §6
   * Q3(b)); an effect already running finds no run on its next target and stops.
   * The owner's planning in the owner's chat drops over all planners; one the owner does not watch
   * (`unattended`) drops `own` given-up runs, and anyone else's `own` runs of its own planner —
   * both counted by {@link capRoomFor} before the new run was inserted (never that one).
   * Returns the dropped runs, oldest first, so the planning can name them: nothing else keeps them.
   * A run the owner discarded is dropped too but not returned: it was already gone for the user.
   */
  private pruneUnapproved(principal: RequestPrincipal, own = 0, newRun: string | null = null, unattended = true): BulkDroppedRun[] {
    const db = this.engineDb.getDb();
    const [tag, mandateId] = planner(principal);
    type Doomed = { id: string; target_system: string; target_collection: string | null; created_at: string; phase: BulkPhase; halt_reason: string | null; targets_total: number; list_state: ListState | null };
    const doomed = isOwnerPrincipal(principal) && unattended
      // The owner's planning the owner does not watch: the given-up runs {@link capRoomFor} counted.
      ? own <= 0 ? [] : db.prepare(
        `SELECT id, target_system, target_collection, created_at, phase, halt_reason, targets_total, list_state FROM bulk_runs WHERE ${PRUNABLE_RUNS} AND ${GIVEN_UP_RUNS} AND id IS NOT ?
         ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      ).all(newRun, own) as Doomed[]
      : isOwnerPrincipal(principal)
      ? db.prepare(
        `SELECT id, target_system, target_collection, created_at, phase, halt_reason, targets_total, list_state FROM bulk_runs WHERE ${PRUNABLE_RUNS} AND id NOT IN (
           SELECT id FROM bulk_runs WHERE ${PRUNABLE_RUNS}
           ORDER BY created_at DESC, rowid DESC LIMIT ?)
         ORDER BY created_at ASC, rowid ASC`,
      ).all(BULK_MAX_PREVIEWED_RUNS) as Doomed[]
      : own <= 0 ? []
      : db.prepare(
        `SELECT id, target_system, target_collection, created_at, phase, halt_reason, targets_total, list_state FROM bulk_runs WHERE ${PRUNABLE_RUNS} AND principal = ? AND mandate_id IS ? AND id IS NOT ?
         ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      ).all(tag, mandateId, newRun, own) as Doomed[];
    const triggers = new TriggerStore(this.engineDb);
    const drop = db.prepare('DELETE FROM bulk_runs WHERE id = ?');
    for (const { id } of doomed) {
      triggers.remove(bulkPreviewTriggerId(id));
      drop.run(id);
    }
    // The aborted runs the set holds (PRUNABLE_RUNS) are superseded ones and ones the owner
    // discarded. A discarded run is deleted like the others but not named: the user threw it away,
    // and an answer that called it gone and offered to plan it again would say the opposite.
    return doomed.filter((d) => !(d.phase === 'aborted' && d.halt_reason === BULK_HALT_REASONS.discarded)).map((d) => ({
      id: d.id, targetSystem: d.target_system, targetCollection: d.target_system === 'data_store' ? d.target_collection : null,
      createdAt: d.created_at, targets: d.targets_total,
      listUnread: d.list_state === 'pending', replaced: d.phase === 'aborted' && d.halt_reason === BULK_HALT_REASONS.superseded,
    }));
  }

  /**
   * Record an external plan (`http:<host>`, plan B §3): the run in phase `planned`, its
   * contract, every target with its after-state and no before-image — in one transaction
   * (plan §6 Q3(a)). Sends nothing, and arms nothing: the run is halted with
   * {@link BULK_HALT_REASONS.awaitingStart} until the owner starts the read through
   * {@link resumePreview}. Every read carries the host's stored credential and may cost
   * money on a per-call profile, so its start is a human step, like an approval — the
   * host budget stays as a second line. While another external run is reading, a second
   * plan is refused: an ordering rule, not a cap.
   */
  recordExternalPlan(params: {
    createdBy: string | undefined;
    /** The chat the run is planned from, read through `chatThreadOf` (a spawned child's or a
     *  workflow step's chat too, which `createdBy` does not carry). When it is contained, the run
     *  is contained for the same connections in the transaction that inserts it. */
    planningThread?: string | undefined;
    /** The stamps on what the run reads (its source collection, its target collection, the
     *  artifact its rule comes from), as one set, read by the caller after the rows and the rule
     *  (`containRunFromSource`). The run is contained for these connections too, in the same
     *  transaction, and the target lock judges them with the planning thread's. Absent: none. */
    sourceStamp?: Stamp | undefined;
    /** Who planned it: the request's principal. Required, so every run says (§3.13 B7). */
    principal: RequestPrincipal;
    /** True only for a planning in a run the owner's own chat started, signed in by cookie (`IAgent.ownerWatching`).
     *  Anything else the owner plans drops only given-up runs to stay under
     *  {@link BULK_MAX_PREVIEWED_RUNS}, and is refused when those are too few. */
    ownerWatching?: boolean | undefined;
    host: string;
    targets: readonly ExternalPlanned[];
    contract: CapabilityContract;
    /** A rule a model applies per target; the targets are planned with its template. */
    judge?: JudgeRule | undefined;
  }): { ok: true; status: BulkRecordedRun } | { ok: false; reason: 'external_in_progress' } {
    const seen = new Set<string>();
    for (const t of params.targets) {
      if (seen.has(t.key)) throw new Error('A bulk plan names the same target twice.');
      seen.add(t.key);
    }
    const db = this.engineDb.getDb();
    const id = randomUUID();
    const targetSystem = `http:${params.host}`;
    const valid = params.targets.some((t) => !('invalid' in t));
    const insertTarget = db.prepare(
      `INSERT INTO bulk_targets (run_id, seq, target_key, change, undo, before, after_planned, error)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    );
    const recorded = db.transaction((): BulkDroppedRun[] | null => {
      this.haltDeadReads();
      const reading = db.prepare(
        `SELECT COUNT(*) AS n FROM bulk_runs WHERE phase = 'planned' AND halt_reason IS NULL AND target_system LIKE 'http:%'`,
      ).get() as { n: number };
      if (reading.n > 0) return null;
      const own = this.capRoomFor(params.principal, params.ownerWatching !== true);
      containRunFromThread(db, this.mirror, params.planningThread, id);
      if (params.sourceStamp !== undefined) containRunFromSource(db, id, params.sourceStamp);
      // The target lock, before the run's own row: a contained run writes only to the store of its
      // one connection, so a plan the lock refuses leaves nothing (`assertRunTarget`).
      assertRunTarget(db, id, targetSystem);
      db.prepare(
        `INSERT INTO bulk_runs (id, created_by, rule_hash, target_system, undo, phase, targets_total, atomic, contract_json, halt_reason,
           principal, mandate_id, judge_rule, judge_rule_hash, planning_thread_id, markup_rule_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ${MARKUP_RULE_VERSION})`,
      ).run(
        id, params.createdBy ?? null,
        this.engineDb.keyedHash(rulePairs(targetSystem, params.host, params.targets)),
        // Nothing valid to read: the run is complete as planned.
        targetSystem, valid ? 'restorable' : 'none', valid ? 'planned' : 'previewed', params.targets.length,
        JSON.stringify(params.contract),
        // The start gate: nothing is read until the owner starts it (resumePreview). A plan
        // is what the model can make; a request with the host's credential is not.
        valid ? BULK_HALT_REASONS.awaitingStart : null,
        ...planner(params.principal),
        ...this.judgeColumns(params.judge),
        params.planningThread ?? null,
      );
      params.targets.forEach((t, seq) => {
        const key = this.engineDb.enc(t.key);
        if ('invalid' in t) {
          insertTarget.run(id, seq, key, 'invalid', null, null, t.invalid);
          return;
        }
        // `update` until the preview reads the target; `unread` in the status says so.
        insertTarget.run(id, seq, key, 'update', 'restorable', this.engineDb.enc(JSON.stringify(t.after)), null);
      });
      return this.pruneUnapproved(params.principal, own, id, params.ownerWatching !== true);
    })();
    if (recorded === null) return { ok: false, reason: 'external_in_progress' };
    return { ok: true, status: { ...this.getStatus(id)!, dropped: recorded } };
  }

  /**
   * Record an external plan whose targets come from a list (PRD bulk-loop §3.2): the run in
   * `planned` with no target yet, its list source and its READ contract (GET on the list's
   * path), halted with {@link BULK_HALT_REASONS.awaitingStart} — always, though it holds no
   * target: a list plan has none until it is read, and a run that is not halted counts as
   * reading. Nothing is sent until the owner starts it ({@link resumePreview}) with the
   * checksum of what they were shown ({@link listStartChecksum}).
   */
  recordExternalListPlan(params: {
    createdBy: string | undefined;
    /** The chat the run is planned from, read through `chatThreadOf` (a spawned child's or a
     *  workflow step's chat too, which `createdBy` does not carry). When it is contained, the run
     *  is contained for the same connections in the transaction that inserts it. */
    planningThread?: string | undefined;
    /** The stamps on what the run reads (its source collection, its target collection, the
     *  artifact its rule comes from), as one set, read by the caller after the rows and the rule
     *  (`containRunFromSource`). The run is contained for these connections too, in the same
     *  transaction, and the target lock judges them with the planning thread's. Absent: none. */
    sourceStamp?: Stamp | undefined;
    principal: RequestPrincipal;
    /** True only for a planning in a run the owner's own chat started, signed in by cookie (`IAgent.ownerWatching`).
     *  Anything else the owner plans drops only given-up runs to stay under
     *  {@link BULK_MAX_PREVIEWED_RUNS}, and is refused when those are too few. */
    ownerWatching?: boolean | undefined;
    host: string;
    source: BulkListSource;
    readContract: CapabilityContract;
    /** A rule a model applies per listed target; `source.after` is then its template. */
    judge?: JudgeRule | undefined;
  }): { ok: true; status: BulkRecordedRun } | { ok: false; reason: 'external_in_progress' } {
    const db = this.engineDb.getDb();
    const id = randomUUID();
    const targetSystem = `http:${params.host}`;
    const sourceJson = canonicalJson(params.source);
    const recorded = db.transaction((): BulkDroppedRun[] | null => {
      this.haltDeadReads();
      const reading = db.prepare(
        `SELECT COUNT(*) AS n FROM bulk_runs WHERE phase = 'planned' AND halt_reason IS NULL AND target_system LIKE 'http:%'`,
      ).get() as { n: number };
      if (reading.n > 0) return null;
      const own = this.capRoomFor(params.principal, params.ownerWatching !== true);
      containRunFromThread(db, this.mirror, params.planningThread, id);
      if (params.sourceStamp !== undefined) containRunFromSource(db, id, params.sourceStamp);
      // The target lock, before the run's own row: a contained run writes only to the store of its
      // one connection, so a plan the lock refuses leaves nothing (`assertRunTarget`).
      assertRunTarget(db, id, targetSystem);
      db.prepare(
        `INSERT INTO bulk_runs (id, created_by, rule_hash, target_system, undo, phase, targets_total, atomic, contract_json, halt_reason,
           principal, mandate_id, list_source, list_state, judge_rule, judge_rule_hash, planning_thread_id, markup_rule_version)
         VALUES (?, ?, ?, ?, 'restorable', 'planned', 0, 0, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ${MARKUP_RULE_VERSION})`,
      ).run(
        id, params.createdBy ?? null,
        // Until the list is read there are no (key, after) pairs: the rule is the source itself.
        // `finishList` rewrites it over the pairs, which is what `approve` and `resume` compare.
        this.engineDb.keyedHash(['bulk-list-rule-v1', targetSystem, sourceJson]),
        targetSystem, JSON.stringify(params.readContract), BULK_HALT_REASONS.awaitingStart,
        ...planner(params.principal), this.engineDb.enc(sourceJson),
        ...this.judgeColumns(params.judge),
        params.planningThread ?? null,
      );
      return this.pruneUnapproved(params.principal, own, id, params.ownerWatching !== true);
    })();
    if (recorded === null) return { ok: false, reason: 'external_in_progress' };
    return { ok: true, status: { ...this.getStatus(id)!, dropped: recorded } };
  }

  /**
   * The checksum the owner's start of a list read must present: over the run's system, its
   * list source and its read contract — what the start sends requests for, with the host's
   * credential. Null unless the run's list is still to be read.
   */
  listStartChecksum(runId: string): string | null {
    const run = this.runRow(runId);
    if (!run || run.list_state !== 'pending' || run.list_source === null) return null;
    // A judged list's start also binds its rule: the owner who starts the list read starts the
    // run whose rule they were shown (PRD bulk-loop §3.1).
    return this.engineDb.keyedHash([
      'bulk-list-start-v1', run.target_system, this.engineDb.dec(run.list_source), run.contract_json ?? '',
      ...(run.judge_rule_hash !== null ? ['judge', run.judge_rule_hash] : []),
    ]);
  }

  /** A run whose list is being read, or null. */
  getListRun(runId: string): BulkListRun | null {
    const r = this.runRow(runId);
    if (!r || r.list_source === null || r.list_state === null) return null;
    const host = externalHostOf(r.target_system);
    if (host === null) return null;
    return {
      id: r.id, host, source: JSON.parse(this.engineDb.dec(r.list_source)) as BulkListSource, state: r.list_state,
      page: r.list_page, calls: r.list_calls, bytes: r.list_bytes, lastId: r.list_last_id, phase: r.phase, haltReason: r.halt_reason,
      contractJson: r.contract_json,
    };
  }

  /**
   * Count one request of a list read before it is sent, up to `max`. False when the run has
   * spent its requests, or is no longer reading its list — then nothing may be sent.
   */
  takeListCall(runId: string, max: number): boolean {
    return this.engineDb.getDb().prepare(
      `UPDATE bulk_runs SET list_calls = list_calls + 1
       WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL AND list_state = 'pending' AND list_calls < ?`,
    ).run(runId, max).changes === 1;
  }

  /** Give back a request {@link takeListCall} counted that was never sent: the profile's own
   *  rate limit answered before it left. Without this, a slow profile limit spends the cap. */
  returnListCall(runId: string): void {
    this.engineDb.getDb().prepare(`UPDATE bulk_runs SET list_calls = list_calls - 1 WHERE id = ?`).run(runId);
  }

  /**
   * Record one page of a run's list, in one transaction, only as the page after the last one
   * recorded and only while the run is reading its list — so two loops, or a loop after a
   * lost lease, cannot record a page twice. A key seen before (the list moved under the read)
   * is passed over. An element without a usable id becomes an `invalid` target under an
   * engine-made key, never one built from the provider's text. `too_large` when the targets,
   * or their after-states, would pass the run's caps; then nothing is recorded. `lastId`, for a
   * list read by id (Shopify), is where the next page starts; it is written with the page, under
   * the same guard, so a page and its cursor are recorded together or not at all. An image of a
   * Shopify media list is stored with where it sits ({@link ListPageImage}): its product's title
   * as this list answered it (`target_title`, encrypted, cut to {@link BULK_TARGET_TITLE_MAX}),
   * never the plan's or a filter's, and its position, count and product as plain numbers. An image
   * the list shows again, at another product, is passed over as any key seen before, and its first
   * row is marked (`target_image_shared`): the owner sees that the one image hangs on more than the
   * product it is named by.
   */
  recordListPage(runId: string, page: { page: number; items: readonly ListPageItem[]; bytes: number; lastId?: number }):
    { ok: true; added: number; total: number } | { ok: false; reason: 'moved' | 'too_large' } {
    const db = this.engineDb.getDb();
    return db.transaction((): { ok: true; added: number; total: number } | { ok: false; reason: 'moved' | 'too_large' } => {
      const run = db.prepare(
        `SELECT * FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL AND list_state = 'pending' AND list_page = ?`,
      ).get(runId, page.page - 1) as RunRow | undefined;
      if (!run || run.list_source === null) return { ok: false, reason: 'moved' };
      const source = JSON.parse(this.engineDb.dec(run.list_source)) as BulkListSource;
      const afterText = JSON.stringify(source.after);
      // Keys are stored encrypted, so no index can say which are known: read them back, each
      // with the row it is on, so an image seen again can mark that row.
      const knownSeq = new Map((db.prepare(`SELECT seq, target_key FROM bulk_targets WHERE run_id = ? AND change != 'invalid'`)
        .all(runId) as { seq: number; target_key: string }[]).map((r) => [this.engineDb.dec(r.target_key), r.seq] as const));
      const known = new Set(knownSeq.keys());
      const fresh: { key: string; error: BulkInvalidReason | null; image?: ListPageImage; shared?: boolean }[] = [];
      const freshByKey = new Map<string, (typeof fresh)[number]>();
      const sharedSeqs = new Set<number>();
      page.items.forEach((item, index) => {
        if ('invalid' in item) fresh.push({ key: `#${String(page.page)}.${String(index)}`, error: item.invalid });
        else if (!known.has(item.key)) {
          known.add(item.key);
          const t = { key: item.key, error: null, ...(item.image !== undefined ? { image: item.image } : {}) };
          fresh.push(t);
          freshByKey.set(item.key, t);
        } else if (item.image !== undefined) {
          // The same image again: on this page, or on a page recorded before.
          const first = freshByKey.get(item.key);
          if (first !== undefined) { if (first.image !== undefined) first.shared = true; }
          else {
            const seq = knownSeq.get(item.key);
            if (seq !== undefined) sharedSeqs.add(seq);
          }
        }
      });
      const total = run.targets_total + fresh.length;
      const valid = known.size;
      // A judged run's after-state is decided later: what each target may take is the verdict's
      // byte bound, not the template's size — so the cap cannot fail after calls were paid.
      const perTarget = run.judge_rule !== null
        ? judgeAfterBound(this.judgeRuleOf(run).schema)
        : Buffer.byteLength(afterText, 'utf8');
      if (total > BULK_MAX_TARGETS || valid * perTarget > BULK_MAX_TOTAL_BYTES) {
        return { ok: false, reason: 'too_large' };
      }
      const insert = db.prepare(
        `INSERT INTO bulk_targets (run_id, seq, target_key, change, undo, before, after_planned, error,
           target_title, target_image_n, target_image_of, target_parent, target_image_shared)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const encAfter = this.engineDb.enc(afterText);
      fresh.forEach((t, i) => {
        const seq = run.targets_total + i;
        if (t.error !== null) insert.run(runId, seq, this.engineDb.enc(t.key), 'invalid', null, null, t.error, null, null, null, null, null);
        else {
          const title = bulkTargetTitleCell(t.image?.title);
          insert.run(runId, seq, this.engineDb.enc(t.key), 'update', 'restorable', encAfter, null,
            title === null ? null : this.engineDb.enc(title), t.image?.n ?? null, t.image?.of ?? null, t.image?.parent ?? null,
            t.shared === true ? 1 : null);
        }
      });
      const markShared = db.prepare(`UPDATE bulk_targets SET target_image_shared = 1 WHERE run_id = ? AND seq = ? AND target_image_n IS NOT NULL`);
      for (const seq of sharedSeqs) markShared.run(runId, seq);
      db.prepare(`UPDATE bulk_runs SET list_page = ?, list_bytes = list_bytes + ?, targets_total = ?, list_last_id = COALESCE(?, list_last_id) WHERE id = ?`)
        .run(page.page, page.bytes, total, page.lastId ?? null, runId);
      return { ok: true, added: fresh.filter((t) => t.error === null).length, total };
    })();
  }

  /**
   * Close the read of a run's list: its write contract over the keys now known (`mint`, the
   * caller's — `mintBulkContract`), its rule over the (key, after) pairs, and a halt
   * ({@link BULK_HALT_REASONS.listed}) so the owner sees how many targets the list holds
   * before any of them is read. A list with no usable target ends the run as planned, with
   * nothing to read. One transaction, only while the run is reading its list.
   */
  finishList(runId: string, mint: (keys: readonly string[]) => CapabilityContract): 'listed' | 'empty' | 'moved' {
    const db = this.engineDb.getDb();
    return db.transaction((): 'listed' | 'empty' | 'moved' => {
      const run = db.prepare(
        `SELECT * FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL AND list_state = 'pending'`,
      ).get(runId) as RunRow | undefined;
      const host = run ? externalHostOf(run.target_system) : null;
      if (!run || host === null) return 'moved';
      const rows = db.prepare(`SELECT target_key, change, after_planned FROM bulk_targets WHERE run_id = ? ORDER BY seq`)
        .all(runId) as { target_key: string; change: BulkChange; after_planned: string | null }[];
      const targets = rows.map((r) => {
        const key = this.engineDb.dec(r.target_key);
        return r.change === 'invalid' || r.after_planned === null
          ? { key, invalid: 'list_item_bad_id' as BulkInvalidReason }
          : { key, after: JSON.parse(this.engineDb.dec(r.after_planned)) as unknown };
      });
      const keys = targets.filter((t) => !('invalid' in t)).map((t) => t.key);
      const empty = keys.length === 0;
      db.prepare(
        `UPDATE bulk_runs SET contract_json = ?, rule_hash = ?, list_state = 'done', phase = ?, undo = ?, halt_reason = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(mint(keys)), this.engineDb.keyedHash(rulePairs(run.target_system, host, targets)),
        empty ? 'previewed' : 'planned', empty ? 'none' : 'restorable', empty ? null : BULK_HALT_REASONS.listed, runId,
      );
      return empty ? 'empty' : 'listed';
    })();
  }

  /** The read phase's trigger (`bulkPreviewTriggerId`): `bulk_preview`, or `bulk_judge` for a
   *  judged run past its list — never both in one run at once. */
  private armPreviewTrigger(runId: string, now: number, effect: 'bulk_preview' | 'bulk_judge' = 'bulk_preview'): string {
    return new TriggerStore(this.engineDb).armBulkEffect({
      runId,
      effect,
      // Engine text only: a trigger title is listed to the model by task_list.
      title: effect === 'bulk_judge' ? `Bulk judge ${runId}` : `Bulk preview ${runId}`,
      nextRunAt: new Date(now).toISOString(),
    });
  }

  /**
   * End every unapproved run whose planner has ended ({@link plannerHasEnded}): phase
   * `aborted`, halted with {@link BULK_HALT_REASONS.mandateEnded}, and a planned run's preview
   * trigger removed with it. Approved runs are the owner's act and stay. Returns how many ended.
   */
  expireEndedPlanners(own: BulkOwnership): number {
    const rows = this.engineDb.getDb().prepare(
      `SELECT id, principal, mandate_id, created_by, created_at FROM bulk_runs WHERE phase IN ('planned','previewed')`,
    ).all() as Pick<RunRow, 'id' | 'principal' | 'mandate_id' | 'created_by' | 'created_at'>[];
    let ended = 0;
    for (const row of rows) {
      if (row.principal === null && !own.threadsKnown) continue;
      if (plannerHasEnded(row, own) && this.endRun(row.id)) ended += 1;
    }
    return ended;
  }

  /**
   * Whether this run is refused because its planner has ended. The run is then ended as
   * {@link expireEndedPlanners} ends it; a run from before v31 while the conversations cannot be
   * read is refused and left as it is.
   */
  endIfPlannerEnded(runId: string, own: BulkOwnership): boolean {
    const row = this.runRow(runId);
    if (!row || !plannerHasEnded(row, own)) return false;
    if (row.principal === null && !own.threadsKnown) return row.phase === 'planned' || row.phase === 'previewed';
    return this.endRun(runId);
  }

  /** Whether this run is refused a resume because no one can be shown as its planner ({@link plannerUnshown}).
   *  Only a run a resume could move on: any other is `resume`'s own refusal to give. Ends nothing. */
  resumeRefusedForPlanner(runId: string, own: BulkOwnership): boolean {
    const row = this.runRow(runId);
    return row !== undefined && (row.phase === 'approved' || row.phase === 'writing') && plannerUnshown(row, own);
  }

  /**
   * The owner discards a run before approving it: it ends as `aborted`, halted with
   * {@link BULK_HALT_REASONS.discarded}, and its read phase's trigger goes with it, as for a run
   * whose planner ended. Nothing was written, and an approval of it is refused from here on (its
   * phase is no longer `previewed`). `false` for a run that is not before its approval any more,
   * or not there: an approved run is the owner's act and is stopped, not discarded.
   */
  discardRun(runId: string): boolean {
    return this.endRun(runId, BULK_HALT_REASONS.discarded);
  }

  /** Ends an unapproved run; its own phase guard is what keeps an approved run, the owner's act, as it is. */
  private endRun(runId: string, reason: BulkHaltReason = BULK_HALT_REASONS.mandateEnded): boolean {
    const db = this.engineDb.getDb();
    return db.transaction((): boolean => {
      const res = db.prepare(
        `UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ? AND phase IN ('planned','previewed')`,
      ).run(reason, runId);
      if (res.changes !== 1) return false;
      new TriggerStore(this.engineDb).remove(bulkPreviewTriggerId(runId));
      return true;
    })();
  }

  /**
   * The chat a run was planned in: the chat bulk_plan ran in (`created_by`), or for a run a
   * sub-agent or a workflow step planned, which has no chat of its own, the chat it ran for
   * (`planning_thread_id`). `null` when it names neither or there is no such run.
   */
  plannedIn(runId: string): string | null {
    const row = this.engineDb.getDb().prepare('SELECT COALESCE(created_by, planning_thread_id) AS chat FROM bulk_runs WHERE id = ?').get(runId) as { chat: string | null } | undefined;
    return row?.chat ?? null;
  }

  /** Counters and phase of one run. No target key, value or diff. */
  getStatus(runId: string, now: number = Date.now()): BulkRunStatus | null {
    this.freeDeadReads(runId);
    const row = this.engineDb.getDb().prepare('SELECT * FROM bulk_runs WHERE id = ?').get(runId) as RunRow | undefined;
    return row ? this.toStatus(row, now) : null;
  }

  /**
   * {@link haltDeadReads} for a read that counts no slot: the status and list reads, and a start
   * before it reads its own run. Writes only when a dead run is there, so a read of a live
   * one stays a read; then under the write lock, IMMEDIATE, so a write from another process
   * between the check and the halt cannot fail it (the halt re-selects what it halts).
   */
  private freeDeadReads(onlyRunId?: string): void {
    if (this.deadReads(onlyRunId).length === 0) return;
    this.engineDb.getDb().transaction(() => this.haltDeadReads(onlyRunId)).immediate();
  }

  /**
   * Halt, with {@link BULK_HALT_REASONS.unavailable}, a run in its read phase (`planned`, not
   * halted) while no read trigger is left to go on with it: the trigger was deleted, or it ended
   * without moving the run — a throw before the read began, a halt that threw itself, a crash
   * between recording a pause and re-arming for it, the feature switched off under it. Such a
   * run could not be resumed, since only a halted run is, and an external one blocked every
   * other external plan. Internal runs too: a plan lands halted, and only a start lifts the halt,
   * in the same transaction that arms the trigger, so an unhalted planned run with no live
   * trigger has no one left to move it. Halted, the owner resumes it like any other halt. The
   * reason is the one the read's own catch halts with, internal runs included: what failed is
   * lynox's side of the read, and the owner's way on is the same.
   *
   * "No read trigger left" is {@link TriggerStore.isLive} on the run's
   * {@link bulkPreviewTriggerId}, the tick's own predicate: a trigger re-armed for later, or
   * one whose run holds a live lease and has not recorded yet, is live, and its run is left
   * alone. Runs in the caller's transaction, beside the read it guards, so the run it halts is
   * the one it selected as unhalted: idempotent, and a reason already set stays. `onlyRunId`
   * limits it to one run.
   */
  private haltDeadReads(onlyRunId?: string): void {
    const halt = this.engineDb.getDb().prepare('UPDATE bulk_runs SET halt_reason = ? WHERE id = ?');
    for (const id of this.deadReads(onlyRunId)) halt.run(BULK_HALT_REASONS.unavailable, id);
  }

  /** The runs in their read phase with no live read trigger, external or internal (see {@link haltDeadReads}). */
  private deadReads(onlyRunId?: string): string[] {
    const db = this.engineDb.getDb();
    const reading = `SELECT id FROM bulk_runs WHERE phase = 'planned' AND halt_reason IS NULL`;
    const rows = (onlyRunId === undefined
      ? db.prepare(reading).all()
      : db.prepare(`${reading} AND id = ?`).all(onlyRunId)) as { id: string }[];
    if (rows.length === 0) return [];
    const triggers = new TriggerStore(this.engineDb);
    const now = new Date().toISOString();
    return rows.map((r) => r.id).filter((id) => !triggers.isLive(bulkPreviewTriggerId(id), now));
  }

  /**
   * The titles a run's reads stored, by target key: what the owner's view of the actor trail
   * names a product read by (`nameReads`). Only targets with a title; a target read before titles
   * were kept has none. An image target of a Shopify image run holds its product's title as its
   * run's media list answered it, and {@link targetImagesOf} says where it sits among its images.
   * Read for the owner's answer, never stored anywhere else.
   *
   * Only the titles of `keys` are read: a run holds up to thousands of targets and its keys are
   * stored encrypted, so the rows are walked in order, a title is decrypted only for a key asked
   * for, and the walk stops once every key asked for is found. A key a run held twice gives the
   * title of its first row by seq that has one.
   */
  targetTitlesOf(runId: string, keys: ReadonlySet<string>): ReadonlyMap<string, string> {
    const found = new Map<string, string>();
    if (keys.size === 0) return found;
    const rows = this.engineDb.getDb()
      .prepare('SELECT target_key, target_title FROM bulk_targets WHERE run_id = ? AND target_title IS NOT NULL ORDER BY seq')
      .iterate(runId) as IterableIterator<{ target_key: string; target_title: string }>;
    for (const r of rows) {
      const key = this.engineDb.dec(r.target_key);
      if (!keys.has(key) || found.has(key)) continue;
      found.set(key, this.engineDb.dec(r.target_title));
      if (found.size === keys.size) break;
    }
    return found;
  }

  /**
   * Where each image target of `keys` sits ({@link PreviewTargetImage}), by target key: what the
   * owner's view of the actor trail names an image read by beside its product's title, in the same
   * words as the target list. Only rows with a position; the walk is bounded as
   * {@link targetTitlesOf}'s, and decrypts only keys. A key a run held twice gives its first row.
   */
  targetImagesOf(runId: string, keys: ReadonlySet<string>): ReadonlyMap<string, PreviewTargetImage> {
    const found = new Map<string, PreviewTargetImage>();
    if (keys.size === 0) return found;
    const rows = this.engineDb.getDb()
      .prepare('SELECT target_key, target_image_n, target_image_of, target_parent, target_image_shared FROM bulk_targets WHERE run_id = ? AND target_image_n IS NOT NULL ORDER BY seq')
      .iterate(runId) as IterableIterator<{ target_key: string } & ImageColumns>;
    for (const r of rows) {
      const key = this.engineDb.dec(r.target_key);
      if (!keys.has(key) || found.has(key)) continue;
      const image = imageOfColumns(r);
      if (image !== undefined) found.set(key, image);
      if (found.size === keys.size) break;
    }
    return found;
  }

  /**
   * The titles a run's reads stored, at most `max` of them in plan order: for a run over a few
   * products named by title, which of the named titles a product the store listed holds
   * (`shopifyTitlesNotFound`). A target left out for what it holds keeps its title where its read
   * gave one; one whose read failed has none. An image run's targets hold the titles its media list
   * answered; a media list is never named by title, so none of them is compared with a filter.
   */
  targetTitles(runId: string, max: number): string[] {
    const rows = this.engineDb.getDb()
      .prepare('SELECT target_title FROM bulk_targets WHERE run_id = ? AND target_title IS NOT NULL ORDER BY seq LIMIT ?')
      .all(runId, Math.max(0, Math.floor(max))) as { target_title: string }[];
    return rows.map((r) => this.engineDb.dec(r.target_title));
  }

  /**
   * The titles two or more of a run's targets share, as {@link bulkSharedTitleForm} folds them: the
   * page tells those targets apart by their handle (U-685). Over the whole run, not a page of it, so
   * a target whose namesake stands on another page is told apart too. Only titles are decrypted,
   * and on a translation run the keys: its texts of one product all hold that product's title, and
   * a title is shared only where two products hold it. An image target counts as its product
   * (`target_parent`): the images of one product all hold its title, and are not told apart by it.
   */
  sharedTitlesOf(runId: string): ReadonlySet<string> {
    const translations = this.writesTranslations(runId);
    const seen = new Map<string, string>();
    const shared = new Set<string>();
    const rows = this.engineDb.getDb()
      .prepare('SELECT seq, target_key, target_title, target_parent FROM bulk_targets WHERE run_id = ? AND target_title IS NOT NULL')
      .iterate(runId) as IterableIterator<{ seq: number; target_key: string; target_title: string; target_parent: number | null }>;
    for (const r of rows) {
      const form = bulkSharedTitleForm(this.engineDb.dec(r.target_title));
      // Every target is its own product, except a translation target (its product's gid) and an
      // image target (its product's number).
      const product = r.target_parent !== null ? `p${String(r.target_parent)}`
        : (translations ? shopifyTranslationTargetOf(this.engineDb.dec(r.target_key))?.gid : undefined) ?? `#${r.seq}`;
      const first = seen.get(form);
      if (first === undefined) seen.set(form, product);
      else if (first !== product) shared.add(form);
    }
    return shared;
  }

  /** The most recent runs, newest first, as counters. */
  listRuns(limit = 10, now: number = Date.now()): BulkRunStatus[] {
    this.freeDeadReads();
    const rows = this.engineDb.getDb()
      .prepare('SELECT * FROM bulk_runs ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 50))) as RunRow[];
    return rows.map((r) => this.toStatus(r, now));
  }

  /**
   * The runs a chat shows: those planned in a planner chat the server recorded as opened from it
   * (`planner_origin`, written once after its checks), newest first, as counters. Never from an id
   * the client or the model names: the planning chat is the one bulk_plan ran in, or ran for
   * (`plannedIn`).
   */
  listRunsShownIn(chatThreadId: string, limit = 10, now: number = Date.now()): BulkRunStatus[] {
    this.freeDeadReads();
    const rows = this.engineDb.getDb()
      .prepare(`SELECT r.* FROM bulk_runs r JOIN planner_origin p ON p.thread_id = COALESCE(r.created_by, r.planning_thread_id)
        WHERE p.origin_thread_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`)
      .all(chatThreadId, Math.max(1, Math.min(limit, 50))) as RunRow[];
    return rows.map((r) => this.toStatus(r, now));
  }

  /**
   * One target of a run as a chat opened on it may read it ({@link BulkChatTarget}), by its number
   * in the run: only in a run that waits for its approval (an apply run, previewed), as the run's page
   * offers it, and only a target the run has not written and did not refuse, whose verdict found the
   * data not enough for at least one field, that the owner took out, or that states claims without a source. Null for any
   * other target, a target the run does not have, any other run, and an emptied one. A target is
   * named by its title, except an image target of a Shopify image run: by its key, since its title is
   * its product's from the run's own list and stays on the owner's page.
   */
  chatTargetOf(runId: string, seq: number): BulkChatTarget | null {
    const run = this.runRow(runId);
    if (run === undefined || run.phase !== 'previewed' || run.kind !== 'apply') return null;
    const t = this.getPreview(runId, { seq, limit: 1 })[0];
    if (t === undefined || t.seq !== seq || t.change === 'invalid' || t.written) return null;
    // An image target is named by its key: the title beside it is its product's, from
    // the run's media list, and is for the owner's page only. It never goes to the chat.
    const image = mediaImageGidNumber(t.key) !== null || this.shopifyFormOfFamily(run) === 'shopify_media_alt';
    const name = !image && t.title !== undefined && t.title !== '' ? t.title : t.key;
    const unwritten = t.unwritten ?? [];
    const noData = unwritten.filter((u) => u.reason === 'no_data');
    if (noData.length > 0) {
      const lines = [...new Set(noData.map((u) => u.missing).filter((m): m is string => typeof m === 'string' && m !== ''))];
      return { seq, name, why: 'no_data', fields: noData.map((u) => u.field), missing: lines.length > 0 ? lines.join(' / ') : null, claims: 0 };
    }
    const diffFields = t.diff.kind === 'fields' ? t.diff.fields.map((f) => f.field) : [];
    if (t.deselected) return { seq, name, why: 'deselected', fields: unwritten.length > 0 ? unwritten.map((u) => u.field) : diffFields, missing: null, claims: 0 };
    const claims = t.unsourcedCount ?? 0;
    if (claims > 0) return { seq, name, why: 'unsourced', fields: [...new Set((t.unsourced ?? []).map((u) => u.field))], missing: null, claims };
    return null;
  }

  /**
   * The owner's view of a run: per target the before-image, the planned after-state and
   * their diff, in plan order; with `changed`, only the targets the plan changes (every one
   * but `unchanged`) and the unchanged ones a field was left unwritten on for a reason of its own
   * ({@link PreviewTarget.unwritten}: the page shows them, as it shows a change), the written ones first, then the ones with an error from the run (not a
   * reason the plan left a target out for, except a read that failed), so a page can name what a
   * run wrote and what failed in it without loading what it left alone or the plan before it.
   * Its caller is the human-facing route
   * `GET /api/bulk/runs/:id/targets`; {@link chatTargetOf} reads one row through it for a chat the owner
   * opens on it. NEVER wire this to a model-facing tool (see the module comment).
   */
  getPreview(runId: string, opts: { offset?: number | undefined; limit?: number | undefined; changed?: boolean | undefined; seq?: number | undefined } = {}): PreviewTarget[] {
    // An emptied run has no target left to show: its route refuses before it asks.
    if (this.isPurged(runId)) return [];
    const rows = this.engineDb.getDb().prepare(
      // `written` is the rollback's own set (`listAppliedDesc`) without the `undone_at` test, and
      // a target sent to and never recorded (`listSentUnrecordedDesc`) while the rollback has not
      // settled it: the run may have changed it, and a rollback that left it must mark it.
      `SELECT seq, target_key, change, undo, before, after_planned, error, judged_at, deselected_at,
         (((applied_at IS NOT NULL AND found_unsent = 0) OR (applied_at IS NULL AND write_sent = 1 AND undone_at IS NULL)) AND ${WRITING_SQL}) AS written,
         undone_at IS NOT NULL AS undone, applied_at IS NOT NULL AS applied, unknown_sends > 0 AS send_unclear, ${FOUND_TARGET_SQL} AS found,
         ${UNDO_FOUND_BEFORE_SQL} AS undo_found_before,
         shop_added_markup, host_rewrote, context_secret_field, link_domain, target_title, target_handle, refusal_detail, source_numbers,
         unwritten_fields, target_image_n, target_image_of, target_parent, target_image_shared
       FROM bulk_targets WHERE run_id = ?${opts.seq !== undefined ? ' AND seq = ?' : ''}${opts.changed === true ? " AND (change != 'unchanged' OR unwritten_fields IS NOT NULL) ORDER BY written DESC, (applied_at IS NULL AND error IS NOT NULL AND (change != 'invalid' OR error = 'read_failed')) DESC, seq" : ' ORDER BY seq'} LIMIT ? OFFSET ?`,
    ).all(runId, ...(opts.seq !== undefined ? [opts.seq] : []), Math.max(1, Math.min(opts.limit ?? 500, 500)), Math.max(0, opts.offset ?? 0)) as ({
      seq: number; target_key: string; change: BulkChange; undo: UndoKind | null;
      before: string | null; after_planned: string | null; error: string | null; judged_at: string | null;
      deselected_at: string | null; written: number; undone: number; applied: number; send_unclear: number; found: number; undo_found_before: number; shop_added_markup: number; host_rewrote: number;
      context_secret_field: number | null; link_domain: string | null; target_title: string | null; target_handle: string | null; refusal_detail: string | null;
      source_numbers: string | null; unwritten_fields: string | null;
    } & ImageColumns)[];
    const run = this.runRow(runId);
    const external = externalHostOf(run?.target_system ?? '') !== null;
    // The way back a marked target names, another undo, only where one can be planned now.
    const undoWay = external && run?.kind === 'apply' && this.undoWayOpen(runId);
    const judged = (run?.judge_rule ?? null) !== null;
    // The field of C a `secret_in_context` names, by its name in the rule (the owner cleans it there).
    const contextNames = judged ? this.judgeRuleOf(run!).context ?? [] : [];
    // An undo's list is what it restores: the HTML fields of the run its family started from.
    const htmlFields = this.htmlFieldsOf(runId);
    const claimTypes = this.claimTypesOf(run);
    // The fields each target's diff and its sent-unchanged fields compare as HTML, as the run's own classification does
    // (`comparedAsHtml`): a description the store only re-serialised shows as no change.
    const compared = this.comparedAsHtml(runId);
    // An undo writes back a state the product held before: the owner's, or for an undo of an undo
    // the text the apply wrote, which its own preview already named. An undo is never approved
    // from a preview, so the line that counts the marks would not show either.
    const seoNoted = run !== undefined && run.kind !== 'undo' && this.shopifyFormOfRun(run) === 'shopify_product';
    // An undo's targets that take back a write never confirmed: the page names each in its row.
    const undoOpen = run?.kind === 'undo' ? this.undoOpenSeqs(runId) : new Set<number>();
    // Titles more than one target of the run holds: those targets carry their handle (U-685).
    const shared = rows.some((r) => r.target_title !== null) ? this.sharedTitlesOf(runId) : new Set<string>();
    // A data-store plan's refused target keeps its row and the value refused on it (`recordDryRun`):
    // the page shows them as what the plan could not write, never as a change. Only a planned run's:
    // an undo's refused target holds the image it would have written back, and a judged run's its verdict.
    const refusedRows = run?.target_system === 'data_store' && run.kind === 'apply' && !judged;
    const translates = run !== undefined && run.kind === 'apply' && this.shopifyFormOfRun(run) === 'shopify_product_translation';
    return rows.map((r) => {
      const title = r.target_title === null ? null : this.engineDb.dec(r.target_title);
      const titleShared = title !== null && shared.has(bulkSharedTitleForm(title));
      const image = imageOfColumns(r);
      const beforeImage = r.before === null ? null : JSON.parse(this.engineDb.dec(r.before)) as BeforeImage;
      const before = shownBefore(beforeImage);
      const refusedRow = refusedRows && r.change === 'invalid';
      const rejected = refusedRow && r.after_planned !== null ? rejectedShape(JSON.parse(this.engineDb.dec(r.after_planned)) as unknown) : null;
      // A judged target without its verdict holds the template (every field null), not a plan:
      // shown as no after-state, never as a write that empties every field.
      const pending = judged && r.judged_at === null && r.change !== 'invalid';
      // A refused data-store row holds the refused value there, not an after-state: shown as none.
      const undecided = pending || refusedRow;
      const after: unknown = undecided || r.after_planned === null ? null : JSON.parse(this.engineDb.dec(r.after_planned));
      const prior = before !== null && !before.absent ? before.value : null;
      const sentUnchanged = external && prior !== null && typeof prior === 'object' && after !== null && typeof after === 'object'
        ? unchangedFields(prior as Record<string, unknown>, after as Record<string, unknown>, compared)
        : undefined;
      const diff: TargetDiff = before === null || undecided ? { kind: 'none' } : diffTarget(before, after, compared);
      const markupChanges = r.change === 'update' && after !== null && typeof after === 'object'
        ? htmlFields.flatMap((f) => {
          const next = (after as Record<string, unknown>)[f];
          const was = prior !== null && typeof prior === 'object' ? (prior as Record<string, unknown>)[f] : null;
          if (typeof next !== 'string' || next === was) return [];
          const c = markupChangesOf(f, typeof was === 'string' ? was : null, next);
          return c.added.length + c.removed.length > 0 || c.unread === true ? [c] : [];
        })
        : [];
      // The fields a `shortcode_changed` refusal is about, each with the whole value written for it:
      // a field the value changes and the shortcode check refuses, against its before-image where
      // the row holds one, so a shortcode a field already holds does not stand in for the one
      // refused in another. A planned target refused at its read holds no before-image: there each
      // changed field is checked against none, and may be shown although its shortcode was held.
      const refusedValues = r.change === 'invalid' && r.error === 'shortcode_changed' && after !== null && typeof after === 'object'
        ? htmlFields.flatMap((f) => {
          const value = (after as Record<string, unknown>)[f];
          const was = prior !== null && typeof prior === 'object' ? (prior as Record<string, unknown>)[f] : null;
          if (typeof value !== 'string' || value === was || !refusesShortcode(value, typeof was === 'string' ? was : null)) return [];
          // The owner pastes this value into the shop by hand: a hidden character it adds is marked
          // there as in the list, and against an empty before where the before-image was not read.
          const codePoints = hiddenAddsToCopy(typeof was === 'string' ? was : null, value);
          // A value past the reading bounds is not refused for its shortcode (`refusesShortcode`),
          // so it does not reach here. Were it to, it is not offered to copy unmarked.
          if (codePoints === null) return [];
          return [{ field: f, value, ...(codePoints.length > 0 ? { codePoints } : {}) }];
        })
        : [];
      const seoEntityFields = seoNoted && r.change === 'update' ? shopifySeoEntityFields(prior, after) : [];
      const shopMarkedAt = r.error !== 'before_has_shop_markup' ? undefined
        : run !== undefined && prior !== null && typeof prior === 'object'
          ? this.shopMarkedWriteOf(this.engineDb.dec(r.target_key), prior, runId)?.appliedAt ?? null
          : null;
      const hiddenFields = (r.change === 'update' || r.change === 'create') && after !== null ? targetHiddenAdds(prior, after, htmlFields) : [];
      const hiddenAdds = hiddenFields.filter((h) => h.unread !== true);
      const hiddenUnchecked = hiddenFields.filter((h) => h.unread === true).map((h) => h.field);
      // Marked also on a target the owner took out (the page greys it), so a row on screen showed its
      // marks whether or not it is written; the approval's sentence counts only those still written.
      // Only for a run that writes the plan: an undo writes back the before-image it read.
      const places = run?.kind === 'apply' && (r.change === 'update' || r.change === 'create') && after !== null
        ? unsourcedPlaces(prior, shopifyClaimAfter(after, claimTypes), this.sourceNumbersOf(r.source_numbers), htmlFields) : [];
      const found = places.map(fieldUnsourced);
      // A place reaching past the changed lines widens the lines shown, so its whole mark stands on
      // the page: the row is stamped seen only with the claim underlined.
      const shownDiff = widenToPlaces(diff, after, found);
      // The marks drawn in the text are a help only: what the approval counts is the list.
      const unsourced = found.length > 0 ? inChangedLines(found, after, shownDiff, htmlFields) : [];
      const claimIds = claimIdsOf(found);
      const unsourcedList = claimIds.length > 0 && claimIds.length <= UNSOURCED_CLAIMS_MAX ? unsourcedListOf(places, after, htmlFields) : [];
      return {
        seq: r.seq, key: this.engineDb.dec(r.target_key), change: r.change, undo: r.undo, before, after, diff: shownDiff,
        changedFields: pending ? null : diff.kind === 'none' ? 0 : diff.kind === 'text' ? 1 : diff.fields.length,
        error: r.error, deselected: r.deselected_at !== null, written: r.written === 1, undone: r.undone === 1,
        ...(r.found === 1 ? { found: true as const } : {}),
        // Only beside an error a target still to write can carry: what the page says about it.
        ...(r.error !== null && r.change !== 'invalid' ? { applied: r.applied === 1, sendUnclear: r.send_unclear === 1 } : {}),
        // A finished undo found it as before, and the run's own send may still land (core PR 3560):
        // the page tells the owner how to take that change back. Only where a host can be checked.
        ...(r.error !== null && r.change !== 'invalid' && undoWay && r.undo_found_before === 1 ? { undoFoundBefore: true as const } : {}),
        ...(r.shop_added_markup === 1 ? { shopAddedMarkup: true as const } : {}),
        ...(r.host_rewrote === 1 ? { hostRewrote: true as const } : {}),
        ...(r.error === 'secret_in_context' && r.context_secret_field !== null && contextNames[r.context_secret_field] !== undefined
          ? { contextField: contextNames[r.context_secret_field]! } : {}),
        ...(r.error !== null && carriesLinkDomain(r.error as BulkInvalidReason) && r.link_domain !== null ? { linkDomain: this.engineDb.dec(r.link_domain) } : {}),
        ...(title !== null ? { title } : {}),
        ...(image !== undefined ? { image } : {}),
        // The handle only beside a title another target shares: what tells the two apart, nothing more.
        ...(titleShared ? { titleShared: true as const, ...(r.target_handle !== null ? { handle: this.engineDb.dec(r.target_handle) } : {}) } : {}),
        ...(rejected !== null ? { rejected } : {}),
        ...(r.error === 'verdict_invalid' && r.refusal_detail !== null ? this.refusalDetailOf(r.refusal_detail) : {}),
        ...(sentUnchanged !== undefined ? { sentUnchanged } : {}),
        // Only on a target whose verdict stands: a refused target writes nothing, so no field of it
        // is left unwritten for a reason of its own.
        ...((r.change === 'update' || r.change === 'unchanged') && !pending && this.unwrittenOf(r.unwritten_fields).length > 0
          ? { unwritten: this.unwrittenOf(r.unwritten_fields) } : {}),
        ...(translates && r.change !== 'invalid' && !pending && beforeImage !== null ? { originals: originalsOf(beforeImage) } : {}),
        ...(markupChanges.length > 0 ? { markupChanges } : {}),
        ...(refusedValues.length > 0 ? { refusedValues } : {}),
        ...(seoEntityFields.length > 0 ? { seoEntityFields } : {}),
        ...(shopMarkedAt !== undefined ? { shopMarkedAt } : {}),
        ...(hiddenAdds.length > 0 ? { hiddenAdds } : {}),
        ...(hiddenUnchecked.length > 0 ? { hiddenUnchecked } : {}),
        ...(claimIds.length > 0 ? {
          ...(unsourced.length > 0 ? { unsourced } : {}),
          unsourcedCount: claimIds.length > UNSOURCED_CLAIMS_MAX ? claimIds.length : unsourcedList.length,
          ...(claimIds.length > UNSOURCED_CLAIMS_MAX ? { unsourcedOver: true as const } : { unsourcedList, unsourcedHash: unsourcedHash(runId, r.seq, claimIds) }),
        } : {}),
        ...(undoOpen.has(r.seq) ? { undoOpen: true as const } : {}),
      };
    });
  }

  /** How many targets the owner has not taken out add hidden characters a page would not show
   *  ({@link PreviewTarget.hiddenAdds}): the line an approval and a probe's confirmation show, so
   *  that a mark among hundreds of targets is not left to be found. Decrypts
   *  every writing target, as the checksum does, and computes only this: iterated, not loaded,
   *  for a run's images can reach 32 MB. A judged target without its verdict counts as none, as
   *  {@link getPreview} shows it. */
  hiddenAddsTargets(runId: string): number {
    return this.hiddenCounts(runId).adds;
  }

  /** {@link hiddenAddsTargets}, and beside it how many such targets hold a field that could not be
   *  checked ({@link PreviewTarget.hiddenUnchecked}); one pass over the run. A target counts in
   *  both when one field adds and another is unchecked. */
  hiddenCounts(runId: string): { adds: number; unchecked: number } {
    const judged = (this.runRow(runId)?.judge_rule ?? null) !== null;
    const htmlFields = this.htmlFieldsOf(runId);
    const rows = this.engineDb.getDb().prepare(
      `SELECT before, after_planned, judged_at FROM bulk_targets
       WHERE run_id = ? AND deselected_at IS NULL AND change IN ('update', 'create')`,
    ).iterate(runId) as IterableIterator<{ before: string | null; after_planned: string | null; judged_at: string | null }>;
    let adds = 0;
    let unchecked = 0;
    for (const r of rows) {
      if (r.after_planned === null || (judged && r.judged_at === null)) continue;
      const before = shownBefore(r.before === null ? null : JSON.parse(this.engineDb.dec(r.before)) as BeforeImage);
      const prior = before !== null && !before.absent ? before.value : null;
      const fields = targetHiddenAdds(prior, JSON.parse(this.engineDb.dec(r.after_planned)), htmlFields);
      if (fields.some((f) => f.unread !== true)) adds++;
      if (fields.some((f) => f.unread === true)) unchecked++;
    }
    return { adds, unchecked };
  }

  /** The numbers and measures a target's read held (`source_numbers`), or null where none was kept. */
  private sourceNumbersOf(cell: string | null): string[] | null {
    if (cell === null) return null;
    const v = JSON.parse(this.engineDb.dec(cell)) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;
  }

  /**
   * How many targets the owner has not taken out state a number or measure that nothing they read
   * carries ({@link PreviewTarget.unsourced}), of how many such targets the run writes: the sentence
   * of an approval, so a mark among hundreds of targets is not left to be found. `read`: whether
   * the run kept what its preview read for any target; a run read before that was kept compares
   * with the before-image alone, and the page says so for the whole run. One pass, iterated, as
   * {@link hiddenCounts}; a judged target without its verdict counts in neither number. `products`:
   * whether the run writes a shop's products (a Shopify run, or a WooCommerce product or variation
   * among its targets), so the page says "product data" there and "data" for a file or a data store.
   * `sameValue`: whether the run writes one value to every target, a list read without a rule: its
   * claims are the planner's own, so the page asks to check them, not to tighten a rule it has not.
   */
  unsourcedCounts(runId: string): { targets: number; of: number; read: boolean; products: boolean; seen: number; sameValue: boolean } {
    const { seqs, of, read, products, seen } = this.unsourcedTargets(runId);
    const run = this.runRow(runId);
    const sameValue = run !== undefined && run.list_source !== null && run.judge_rule === null;
    return { targets: seqs.length, of, read, products, seen, sameValue };
  }

  /** Whether a marked target's list was on screen as it now stands: the owner's acknowledgement holds
   *  the hash of exactly these claims, for this run and target. Never past {@link UNSOURCED_CLAIMS_MAX}. */
  private unsourcedAcked(runId: string, seq: number, ids: readonly string[], ack: string | null): boolean {
    return ack !== null && ids.length <= UNSOURCED_CLAIMS_MAX && this.engineDb.dec(ack) === unsourcedHash(runId, seq, ids);
  }

  /**
   * Record that the list of claims without a source of each named target came on screen (U-638): for
   * each, the hash the page showed beside the list. Kept only where it is the hash of the claims the
   * target states now, for this run and target, and the list was shown in full (at most
   * {@link UNSOURCED_CLAIMS_MAX}); any other is passed over. Only while the run waits for its approval.
   */
  ackUnsourced(runId: string, acks: readonly { seq: number; hash: string }[]): { ok: true; acked: number } | { ok: false; reason: 'not_found' | 'wrong_phase' } {
    const db = this.engineDb.getDb();
    return db.transaction((): { ok: true; acked: number } | { ok: false; reason: 'not_found' | 'wrong_phase' } => {
      const run = this.runRow(runId);
      if (!run) return { ok: false, reason: 'not_found' };
      if (run.phase !== 'previewed' || run.kind !== 'apply') return { ok: false, reason: 'wrong_phase' };
      const htmlFields = this.htmlFieldsOf(runId);
      const claimTypes = this.claimTypesOf(run);
      const judged = (run.judge_rule ?? null) !== null;
      const read = db.prepare(`SELECT before, after_planned, judged_at, source_numbers FROM bulk_targets WHERE run_id = ? AND seq = ? AND change IN ('update', 'create')`);
      const stamp = db.prepare(`UPDATE bulk_targets SET unsourced_ack = ? WHERE run_id = ? AND seq = ?`);
      let acked = 0;
      const done = new Set<number>();
      for (const { seq, hash } of acks) {
        if (done.has(seq)) continue;
        done.add(seq);
        const r = read.get(runId, seq) as { before: string | null; after_planned: string | null; judged_at: string | null; source_numbers: string | null } | undefined;
        if (r === undefined || r.after_planned === null || (judged && r.judged_at === null)) continue;
        const before = r.before === null ? null : JSON.parse(this.engineDb.dec(r.before)) as BeforeImage;
        const prior = before !== null && !before.absent ? before.value : null;
        const ids = claimIdsOf(targetUnsourced(prior, shopifyClaimAfter(JSON.parse(this.engineDb.dec(r.after_planned)), claimTypes), this.sourceNumbersOf(r.source_numbers), htmlFields));
        if (ids.length === 0 || ids.length > UNSOURCED_CLAIMS_MAX || hash !== unsourcedHash(runId, seq, ids)) continue;
        acked += stamp.run(this.engineDb.enc(hash), runId, seq).changes;
      }
      return { ok: true, acked };
    }).immediate();
  }

  /** The bound metafield types a target's after-state is checked by ({@link shopifyClaimAfter}): read
   *  once per call, and the one place all three readers of the claims (the preview, the
   *  acknowledgement, the approval) take them from. */
  private claimTypesOf(run: RunRow | undefined): Readonly<Record<string, string>> | null {
    return run === undefined ? null : this.metafieldTypesOfRow(run);
  }

  /** {@link unsourcedCounts} with the targets it counts, by `seq`: the marked ones the approval's
   *  sentence names, and the ones {@link deselectUnsourced} takes out. */
  private unsourcedTargets(runId: string): { seqs: number[]; of: number; read: boolean; products: boolean; seen: number } {
    const runRow = this.runRow(runId);
    // Only a run that writes its plan: an undo writes back the before-image it read.
    if (runRow?.kind !== 'apply') return { seqs: [], of: 0, read: false, products: false, seen: 0 };
    const judged = (runRow.judge_rule ?? null) !== null;
    let products = runRow !== undefined && this.isShopifyRun(runRow);
    const htmlFields = this.htmlFieldsOf(runId);
    const claimTypes = this.claimTypesOf(runRow);
    const rows = this.engineDb.getDb().prepare(
      `SELECT seq, target_key, before, after_planned, judged_at, source_numbers, unsourced_ack FROM bulk_targets
       WHERE run_id = ? AND deselected_at IS NULL AND change IN ('update', 'create') ORDER BY seq`,
    ).iterate(runId) as IterableIterator<{ seq: number; target_key: string; before: string | null; after_planned: string | null; judged_at: string | null; source_numbers: string | null; unsourced_ack: string | null }>;
    const seqs: number[] = [];
    let seen = 0;
    let of = 0;
    let read = false;
    for (const r of rows) {
      if (r.after_planned === null || (judged && r.judged_at === null)) continue;
      of++;
      if (r.source_numbers !== null) read = true;
      if (!products) {
        // A variation's fields are product data as well: its price, stock and SKU are the product's.
        const key = this.engineDb.dec(r.target_key);
        if (isWooProductKey(key) || isWooVariationKey(key)) products = true;
      }
      const before = r.before === null ? null : JSON.parse(this.engineDb.dec(r.before)) as BeforeImage;
      const prior = before !== null && !before.absent ? before.value : null;
      const after: unknown = JSON.parse(this.engineDb.dec(r.after_planned));
      // Every claim the text states that nothing it read carries, the list the page shows in full:
      // never the places a mark is drawn at.
      const ids = claimIdsOf(targetUnsourced(prior, shopifyClaimAfter(after, claimTypes), this.sourceNumbersOf(r.source_numbers), htmlFields));
      if (ids.length > 0) {
        seqs.push(r.seq);
        if (this.unsourcedAcked(runId, r.seq, ids, r.unsourced_ack)) seen++;
      }
    }
    return { seqs, of, read, products, seen };
  }

  /**
   * Take every target out of a previewed run that the approval's sentence counts as stating a claim
   * nothing it read carries ({@link unsourcedCounts}), in one write: the owner's one act for all of
   * them (U-638), each put back one by one as before ({@link reselectTarget}). Which targets is the
   * engine's own reading at this moment, never a list the page sends. A compare-and-set on the
   * checksum the owner saw, like {@link deselectTarget}; `taken` is how many it took out.
   */
  deselectUnsourced(runId: string, params: { checksum: string; now?: number | undefined }): { ok: true; checksum: string; taken: number } | { ok: false; reason: 'not_found' | 'wrong_phase' | 'atomic_undo' | 'checksum' | 'not_writing' | 'purged' } {
    const db = this.engineDb.getDb();
    return db.transaction(() => {
      const run = this.runRow(runId);
      if (!run) return { ok: false as const, reason: 'not_found' as const };
      if (run.purged_at !== null) return { ok: false as const, reason: 'purged' as const };
      if (run.phase !== 'previewed') return { ok: false as const, reason: 'wrong_phase' as const };
      if (run.kind === 'undo' && run.atomic === 1) return { ok: false as const, reason: 'atomic_undo' as const };
      if (params.checksum !== this.computeChecksum(runId)) return { ok: false as const, reason: 'checksum' as const };
      const { seqs } = this.unsourcedTargets(runId);
      if (seqs.length === 0) return { ok: false as const, reason: 'not_writing' as const };
      const at = new Date(params.now ?? Date.now()).toISOString();
      const take = db.prepare(`UPDATE bulk_targets SET deselected_at = ? WHERE run_id = ? AND seq = ? AND ${WRITING_SQL}`);
      let taken = 0;
      for (const seq of seqs) taken += take.run(at, runId, seq).changes;
      return { ok: true as const, checksum: this.computeChecksum(runId)!, taken };
    }).immediate();
  }

  /**
   * The verdicts of a judged run that differ from the rest of it (`bulk-outliers.ts`): the order the
   * approval view lists them in, never a check. Over every target whose verdict is decided, a target the
   * owner took out included: the rest of the run does not change when the owner takes one out, so the
   * marks do not move under their hand and the result is computed once per set of verdicts (held in
   * {@link outlierCache}, keyed by how many are decided; a second caller while it is computed waits for
   * the same result). The texts are read in parts of about {@link OUTLIER_CHUNK} characters or
   * {@link OUTLIER_SLICE_MS} milliseconds, whichever comes first, the process
   * free between them: the route waits for them, not every other request. Reading markup costs the parser
   * about half a millisecond per kilobyte, so 5000 targets of long HTML descriptions take minutes once.
   * Null for a run without a rule. The store host and the start domains are what the run may link to,
   * so they are not new.
   */
  judgeOutliersOf(runId: string): Promise<OutlierResult | null> {
    const run = this.runRow(runId);
    if (run === undefined || run.judge_rule === null) return Promise.resolve(null);
    const key = this.outlierKeyOf(runId, run);
    const held = this.outlierCache.get(runId);
    // A run looked at again moves to the back: the one nobody looked at longest goes first.
    this.outlierCache.delete(runId);
    if (held !== undefined && held.key === key) {
      this.outlierCache.set(runId, held);
      return held.result;
    }
    const result = this.computeJudgeOutliers(runId, run);
    const entry: { key: string; result: Promise<OutlierResult>; done?: OutlierResult } = { key, result };
    this.outlierCache.set(runId, entry);
    void result.then((out) => { entry.done = out; }, () => undefined);
    // A failed reading is not held: the next caller tries again.
    result.catch(() => { if (this.outlierCache.get(runId)?.result === result) this.outlierCache.delete(runId); });
    // A few runs at most are approved at a time; the one looked at longest ago goes first.
    if (this.outlierCache.size > 8) this.outlierCache.delete(this.outlierCache.keys().next().value!);
    return result;
  }

  /**
   * Whether every target of an external run that reads no list is a WooCommerce product or a
   * product's variation ({@link isWooProductKey}, {@link isWooVariationKey}), from the targets the run
   * stores, never from what a page has loaded: the page names the rule's fields by the shop's word only
   * then, and a variation's fields carry the same names as its product's. All or none: one target that
   * is neither, or whose key cannot be read, leaves every field raw; a run with no targets is none.
   * A data-store run is none whatever its keys look like: its fields are the owner's columns. A list run says
   * this by its list form, so the route asks only for a run that reads no list; the targets of such
   * a run are fixed when it is planned, so the answer is kept for the few runs the page asks about.
   */
  wooProductsOnly(runId: string): boolean {
    const kept = this.wooProductsCache.get(runId);
    if (kept !== undefined) return kept;
    const run = this.runRow(runId);
    if (run === undefined || externalHostOf(run.target_system) === null) return false;
    let any = false;
    let all = true;
    try {
      const rows = this.engineDb.getDb().prepare('SELECT target_key FROM bulk_targets WHERE run_id = ?').iterate(runId) as Iterable<{ target_key: string }>;
      for (const r of rows) {
        any = true;
        const key = this.engineDb.dec(r.target_key);
        if (!isWooProductKey(key) && !isWooVariationKey(key)) { all = false; break; }
      }
    } catch {
      return false;
    }
    const result = any && all;
    this.wooProductsCache.set(runId, result);
    if (this.wooProductsCache.size > 8) this.wooProductsCache.delete(this.wooProductsCache.keys().next().value!);
    return result;
  }

  private readonly wooProductsCache = new Map<string, boolean>();

  /**
   * What {@link judgeOutliersOf} holds for the run's verdicts as they stand, never computed here: a page of
   * a spread line's hosts is served from the result the view was given, and where that is gone (a restart,
   * a verdict since) the view loads the run again. Null for a run without a rule or with nothing held.
   */
  heldJudgeOutliersOf(runId: string): Promise<OutlierResult> | null {
    const run = this.runRow(runId);
    if (run === undefined || run.judge_rule === null) return null;
    const held = this.outlierCache.get(runId);
    if (held === undefined || held.key !== this.outlierKeyOf(runId, run)) return null;
    // A page read is a look at the run too: it moves to the back.
    this.outlierCache.delete(runId);
    this.outlierCache.set(runId, held);
    return held.result;
  }

  /** The key a run's outliers are held under: how many verdicts are decided, and the rule they follow. */
  private outlierKeyOf(runId: string, run: RunRow): string {
    const decided = (this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND judged_at IS NOT NULL`,
    ).get(runId) as { n: number }).n;
    return `${String(decided)}:${run.judge_rule_hash ?? ''}`;
  }

  /** The verdicts {@link judgeOutliersOf} last computed, per run, with the key they were computed for,
   *  and the result once it is in. */
  private readonly outlierCache = new Map<string, { key: string; result: Promise<OutlierResult>; done?: OutlierResult }>();

  /**
   * Drop what {@link outlierCache} holds for these runs: their verdicts name hosts in clear. For a
   * store connection's erasure, after its runs are deleted. Returns how many were held.
   */
  forgetOutliers(runIds: readonly string[]): number {
    let n = 0;
    for (const id of runIds) if (this.outlierCache.delete(id)) n++;
    return n;
  }

  /**
   * The verdicts {@link judgeOutliersOf} marked, only where they are already computed for the run's
   * verdicts as they are: none for a run without a rule, undefined while they are not in. Starts
   * nothing and waits for nothing, for a caller that must answer at once (the page's seen report).
   */
  markedVerdictsHeld(runId: string): number[] | undefined {
    const run = this.runRow(runId);
    if (run === undefined || run.judge_rule === null) return [];
    const held = this.outlierCache.get(runId);
    if (held === undefined || held.key !== this.outlierKeyOf(runId, run) || held.done === undefined) return undefined;
    return held.done.flagged.map((f) => f.seq);
  }

  private async computeJudgeOutliers(runId: string, run: RunRow): Promise<OutlierResult> {
    const kinds: Record<string, OutlierFieldKind> = {};
    for (const [field, property] of Object.entries(this.judgeRuleOf(run).schema.properties)) {
      const type = (property as { type?: unknown }).type;
      kinds[field] = type === 'number' || type === 'integer' ? 'number'
        : type === 'boolean' ? 'boolean'
        : Object.hasOwn(property as object, 'enum') ? 'enum' : 'text';
    }
    const host = externalHostOf(run.target_system);
    const own = [...(host === null ? [] : [host]), ...(this.startDomainsOfRow(run) ?? [])];
    // Read a page of rows at a time, by seq, and each target's markers as it is read: decrypting is part
    // of the work that must not hold the process, so it is done in the same parts.
    const page = this.engineDb.getDb().prepare(
      `SELECT seq, before, after_planned FROM bulk_targets
       WHERE run_id = ? AND seq > ? AND judged_at IS NOT NULL AND change IN ('update', 'create', 'unchanged')
       ORDER BY seq LIMIT ${String(OUTLIER_PAGE)}`,
    );
    const inputs: OutlierInput[] = [];
    const markers: TargetMarkers[] = [];
    let read = 0;
    let since = performance.now();
    let after = -1;
    // run-group-starter: a loop over this call's own pages; it ends when the last page is read and reports no spend.
    for (;;) {
      const rows = page.all(runId, after) as { seq: number; before: string | null; after_planned: string | null }[];
      for (const r of rows) {
        after = r.seq;
        if (r.after_planned === null) continue;
        if (read >= OUTLIER_CHUNK || performance.now() - since >= OUTLIER_SLICE_MS) {
          read = 0;
          // run-group-starter: a single yield this call awaits at once; it only resumes this call and reports no spend.
          await new Promise<void>((resolve) => { setImmediate(resolve); });
          since = performance.now();
        }
        const beforeText = r.before === null ? '' : this.engineDb.dec(r.before);
        const afterText = this.engineDb.dec(r.after_planned);
        const before = beforeText === '' ? null : JSON.parse(beforeText) as BeforeImage;
        const input: OutlierInput = { seq: r.seq, before: before !== null && !before.absent ? before.value : null, after: JSON.parse(afterText) };
        inputs.push(input);
        markers.push(targetMarkers(input, own));
        read += beforeText.length + afterText.length;
      }
      if (rows.length < OUTLIER_PAGE) break;
    }
    return judgeOutliers(inputs, own, kinds, markers);
  }

  /**
   * What {@link planUndo} refuses a run on before it reads the targets to take back: an emptied run,
   * a mail API, a run still writing, another run of its family that may write ({@link openInFamily},
   * a halted one is not), a phase not kept, an atomic run not taken back whole. Null where it plans.
   * The page's way back ({@link undoWayOpen}) asks this same function, so it never offers an undo
   * this refuses.
   */
  private undoPlanRefusal(src: RunRow): 'not_undoable' | 'atomic_partial' | 'undo_open' | 'mail_api' | 'phase_not_kept' | 'purged' | null {
    if (src.purged_at !== null) return 'purged';
    // An undo writes the same host and paths under the same contract, so it could never be
    // approved; refuse it here rather than leave a run that only waits.
    if (contractWritesMail(src.target_system, src.contract_json)) return 'mail_api';
    if (!isStopped(src)) return 'not_undoable';
    // An undo beside another run of the family that may write would write the same targets.
    if (this.openInFamily(src.id, null) !== null) return 'undo_open';
    if (this.phaseNotKept(src.id)) return 'phase_not_kept';
    if (src.atomic === 1) {
      // Form B's rule (PRD §2.2): an atomic run is taken back whole or not at all.
      const partial = this.engineDb.getDb().prepare(
        `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL}
           AND (applied_at IS NULL OR undone_at IS NOT NULL)`,
      ).get(src.id) as { n: number };
      if (src.phase !== 'done' || partial.n > 0) return 'atomic_partial';
    }
    return null;
  }

  /** Whether the page names another undo as the way back for `runId`: a finished undo of it stands,
   *  and {@link planUndo} would plan one now ({@link undoPlanRefusal}). A marked target is one it
   *  takes back ({@link undoEligible}: sent, not taken back), so it is not refused for nothing. */
  private undoWayOpen(runId: string): boolean {
    const src = this.runRow(runId);
    if (!src) return false;
    const done = this.engineDb.getDb().prepare(
      `SELECT 1 FROM bulk_runs WHERE source_run_id = ? AND kind = 'undo' AND phase = 'done' LIMIT 1`,
    ).get(runId) !== undefined;
    return done && this.undoPlanRefusal(src) === null;
  }

  /** Whether every unclear target of `runId` ({@link UNCLEAR_SQL}) is one an undo found as before
   *  ({@link UNDO_FOUND_BEFORE_SQL}), there is one, and a new undo can be planned
   *  ({@link undoWayOpen}): {@link BulkRunStatus.undoFinished}. Read only where the run has unclear
   *  targets, so the per-target lookup runs in that state alone. */
  private undoFinishedOf(runId: string, now: number): boolean {
    if (!this.undoWayOpen(runId)) return false;
    const r = this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n, SUM(${UNDO_FOUND_BEFORE_SQL}) AS found FROM bulk_targets WHERE run_id = ? AND ${UNCLEAR_SQL}`,
    ).get(runId, staleBefore(now)) as { n: number; found: number | null };
    return r.n > 0 && (r.found ?? 0) === r.n;
  }

  /** Each target in the first class of {@link BULK_HEADS} it belongs to, in one grouped read, so
   *  the counts sum to the run's targets by construction. */
  private headsOf(row: RunRow, now: number): Record<BulkHead, number> {
    const heads = Object.fromEntries(BULK_HEADS.map((h) => [h, 0])) as Record<BulkHead, number>;
    for (const r of this.engineDb.getDb().prepare(
      `SELECT ${BULK_HEAD_SQL} AS head, COUNT(*) AS n FROM bulk_targets WHERE run_id = ? GROUP BY head`,
    ).all(externalHostOf(row.target_system) === null ? 0 : 1, staleBefore(now), row.id) as { head: BulkHead; n: number }[]) heads[r.head] = r.n;
    return heads;
  }

  private toStatus(row: RunRow, now: number): BulkRunStatus {
    const db = this.engineDb.getDb();
    const changes: Record<BulkChange, number> = { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 };
    for (const c of db.prepare('SELECT change, COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND deselected_at IS NULL GROUP BY change')
      .all(row.id) as { change: BulkChange; n: number }[]) changes[c.change] = c.n;
    const deselected = (db.prepare('SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND deselected_at IS NOT NULL')
      .get(row.id) as { n: number }).n;
    const invalidReasons: Partial<Record<BulkInvalidReason, number>> = {};
    for (const e of db.prepare(
      `SELECT error, COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND change = 'invalid' GROUP BY error`,
    ).all(row.id) as { error: BulkInvalidReason; n: number }[]) invalidReasons[e.error] = e.n;
    const outcome = db.prepare(
      `SELECT SUM(error = 'conflict') AS conflicts, SUM(${WRITE_FAILED_SQL}) AS failed, SUM(undone_at IS NOT NULL AND (applied_at IS NOT NULL OR ? = 0)) AS undone, SUM(${FOUND_SQL}) AS foundAsPlanned,
         SUM(change != 'invalid' AND before IS NULL) AS unread, SUM(shop_added_markup) AS shopAddedMarkup, SUM(host_rewrote) AS hostRewrote,
         SUM(${UNCLEAR_SQL}) AS sentUnknown
       FROM bulk_targets WHERE run_id = ?`,
    // An atomic run's rollback also settles targets it sent to and never recorded
    // (`recordUnrecordedSettled`); they were never counted as applied, so not as undone either.
    // An external undo takes such a target back for real, and it counts.
    ).get(row.atomic, staleBefore(now), row.id) as { conflicts: number | null; failed: number | null; undone: number | null; foundAsPlanned: number | null; unread: number | null; shopAddedMarkup: number | null; hostRewrote: number | null; sentUnknown: number | null };
    const external = externalHostOf(row.target_system) === null ? 0 : 1;
    const pass = db.prepare(
      // In this pass and unclear: unclear, with a failure this pass recorded (a resume clears the
      // error), so the halt can say how many of the pass's failures were sends without a clear answer.
      `SELECT COUNT(*) AS writing, SUM(failed_once IS NULL) AS unknown, SUM(failed_once = 1) AS failedOnce,
         SUM(${RUN_UNCLEAR_SQL} AND ${WRITE_FAILED_SQL}) AS passUnclear,
         SUM(${RESUMABLE_SQL}) AS open, SUM(${RESUMABLE_SQL} AND write_sent = 1) AS openSent,
         SUM(${RESUMABLE_SQL} AND unknown_sends > 0) AS openUnclear
       FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL}`,
    ).get(external, staleBefore(now), row.id) as { writing: number; unknown: number | null; failedOnce: number | null; passUnclear: number | null; open: number | null; openSent: number | null; openUnclear: number | null };
    const open = pass.open ?? 0;
    const openSent = pass.openSent ?? 0;
    const cap = bulkWriteCap(row.max_targets, this.probeHolds(row));
    // A target already sent to takes nothing from the cap; one never sent to takes a place.
    const resumeTries = cap === null ? open : openSent + Math.min(open - openSent, Math.max(0, cap - this.sentCount(row.id)));
    // A target with a send still unclear was sent to by this run (`write_sent`), so it is in
    // `resumeTries`; the next pass only reads it at the host and never sends it again. Counted
    // by `unknown_sends`, not {@link UNCLEAR_SQL}: one in conflict, or one a loop holds within the
    // claim bound, is not sent again either, though the owner is not shown it as unclear.
    const resumeSends = externalHostOf(row.target_system) === null ? resumeTries : Math.max(0, resumeTries - (pass.openUnclear ?? 0));
    return {
      id: row.id, createdAt: row.created_at, targetSystem: row.target_system,
      targetCollection: row.target_system === 'data_store' ? row.target_collection ?? null : null, phase: row.phase, undo: row.undo,
      // An emptied planned run has no before-image left: none of its targets counts as unread.
      total: row.targets_total, unread: row.phase === 'planned' && row.purged_at === null ? outcome.unread ?? 0 : 0, changes, deselected, invalidReasons,
      // The targets failed now, read off the targets like the conflicts — not `targets_failed`,
      // the halt's count of this pass, which a resume sets back while a `secret` target stays failed.
      applied: row.targets_applied, foundAsPlanned: outcome.foundAsPlanned ?? 0, shopAddedMarkup: outcome.shopAddedMarkup ?? 0, hostRewrote: outcome.hostRewrote ?? 0, failed: outcome.failed ?? 0,
      conflicts: outcome.conflicts ?? 0, undone: outcome.undone ?? 0,
      sentUnknown: externalHostOf(row.target_system) === null ? 0 : outcome.sentUnknown ?? 0,
      ...(row.kind === 'apply' && externalHostOf(row.target_system) !== null && (outcome.sentUnknown ?? 0) > 0 && this.undoFinishedOf(row.id, now) ? { undoFinished: true as const } : {}),
      heads: this.headsOf(row, now),
      maxTargets: row.max_targets,
      failedOnce: (pass.unknown ?? 0) > 0 ? null : pass.failedOnce ?? 0,
      passUnclear: pass.passUnclear ?? 0,
      failureLimit: bulkFailureLimit(pass.writing), resumeOpen: open, resumeTries, resumeSends,
      kind: row.kind, atomic: row.atomic === 1, sourceRunId: row.source_run_id, supersededBy: row.superseded_by ?? null,
      writeMethod: externalHostOf(row.target_system) === null ? null : parseContractMethods(row.contract_json),
      probeConfirmed: this.probeHolds(row),
      // An emptied run keeps no path to tell its form from: it writes nothing any more, so none.
      writeForm: row.purged_at === null ? this.writeFormOfRun(row) : null,
      checksumBinding: this.engineDb.hashIsKeyed ? 'keyed' : 'unkeyed',
      haltReason: row.halt_reason,
      list: this.listStatus(row),
      costUsd: row.cost_usd,
      costCapUsd: row.cost_cap_usd,
      startDomains: this.startDomainsOfRow(row),
      purged: row.purged_at !== null,
      judge: row.judge_rule === null ? null : {
        tier: this.judgeRuleOf(row).tier,
        unjudged: (db.prepare(
          `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND change != 'invalid' AND judged_at IS NULL`,
        ).get(row.id) as { n: number }).n,
        judged: (db.prepare(
          'SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND judged_at IS NOT NULL',
        ).get(row.id) as { n: number }).n,
        sourceUnread: this.sourceUnreadOf(row.id),
        noData: this.noDataOf(row.id),
      },
    };
  }

  /** The targets of a judged run the judge gave no new value because the data did not give it
   *  (`no_data`), over the targets whose verdict stands; a refused one is counted as refused. */
  private noDataOf(runId: string): number {
    const rows = this.engineDb.getDb().prepare(
      `SELECT unwritten_fields FROM bulk_targets WHERE run_id = ? AND unwritten_fields IS NOT NULL AND change IN ('update', 'unchanged')`,
    ).all(runId) as { unwritten_fields: string }[];
    return rows.filter((r) => isNoData(this.unwrittenOf(r.unwritten_fields))).length;
  }

  /** The literal values a judged run left unwritten for `source_unread`, over the targets whose
   *  verdict stands (`update` or `unchanged`): a refused target writes nothing of its own. */
  private sourceUnreadOf(runId: string): number {
    const rows = this.engineDb.getDb().prepare(
      `SELECT unwritten_fields FROM bulk_targets WHERE run_id = ? AND unwritten_fields IS NOT NULL AND change IN ('update', 'unchanged')`,
    ).all(runId) as { unwritten_fields: string }[];
    return rows.reduce((n, r) => n + this.unwrittenOf(r.unwritten_fields).filter((u) => u.reason === 'source_unread').length, 0);
  }

  /** A judged run's rule, decrypted. Only for a row whose `judge_rule` is set. */
  private judgeRuleOf(row: Pick<RunRow, 'judge_rule'>): JudgeRule {
    return JSON.parse(this.engineDb.dec(row.judge_rule!)) as JudgeRule;
  }

  /** Why planning would refuse a judged run's stored rule today, or null. On a list run with the
   *  list's id field and form, as planning had them, so a context naming the id field or a name
   *  its form does not read is refused at the start too. */
  private judgeRuleRefusal(row: Pick<RunRow, 'judge_rule' | 'list_source'>): string | null {
    try {
      const source = row.list_source === null ? null : JSON.parse(this.engineDb.dec(row.list_source)) as BulkListSource;
      normalizeJudgeRule(this.judgeRuleOf(row), source === null ? {} : {
        idField: source.idField, contextFields: contextFieldsOfListForm(source.form), htmlFields: htmlFieldsOfFormName(source.form),
        metafields: judgesMetafieldsOfListForm(source.form), translation: judgesTranslationOfListForm(source.form),
      });
      return null;
    } catch (err: unknown) {
      if (err instanceof BulkSourceError) return err.message;
      throw err;
    }
  }

  /** What a list run's owner is shown before starting it: the source as the planner gave it. */
  private listStatus(row: RunRow): BulkListStatus | null {
    if (row.list_source === null || row.list_state === null) return null;
    const source = JSON.parse(this.engineDb.dec(row.list_source)) as BulkListSource;
    return {
      state: row.list_state, path: source.path, filters: source.filters, idField: source.idField,
      method: source.method, after: source.after, pagesRead: row.list_page,
    };
  }

  private runRow(runId: string): RunRow | undefined {
    return this.engineDb.getDb().prepare('SELECT * FROM bulk_runs WHERE id = ?').get(runId) as RunRow | undefined;
  }

  // ── The run's contract as the worker is handed it ──────────────────────────

  /** The runs this ledger already found approved, each as the approval checksum and the stored
   *  contract it checked: a run's many clients do not decrypt its targets again, and a new
   *  approval or a changed contract misses the entry and is checked afresh. */
  private readonly verifiedApprovals = new Map<string, { readonly checksum: string; readonly contractJson: string }>();

  /**
   * The contract a run's reads are granted on: the one stored on its row, with every verb that
   * writes taken out, branded as the engine's reads of this run (`contract-proof.ts`). A preview,
   * a judge's reads and a list page read through it, before any approval and after it; nothing
   * that writes is granted on it. Read from the row here, never handed in: a contract a caller
   * built carries no brand. Null for a run without a readable contract, and for one that does not
   * say it was reviewed: every run's contract is written so (`mintBulkContract`, `listReadContract`).
   */
  runReadContract(runId: string): CapabilityContract | null {
    const stored = parseStoredContract(this.runRow(runId)?.contract_json ?? null);
    if (stored === null || stored.origin !== 'reviewed') return null;
    return issueEngineReadBrand({ ...stored, httpMethods: stored.httpMethods.filter((m) => isReadMethod(m.toUpperCase())) }, runId);
  }

  /**
   * The contract a run writes under: the one stored on its row, branded as accepted by the person
   * who approved this run. Only while the run is approved or writing (an apply's later passes and
   * every resume run in `writing`), and only for a contract that says it was reviewed. The row and
   * the checksum recomputed over it are read in one transaction, and the contract branded is the
   * one parsed from that same read: it must equal the checksum the approval recorded, so a run
   * whose plan, targets or contract changed between the approval and that check gets none. A run
   * found approved is remembered with its checksum and contract; while both stay the same the
   * targets are not decrypted again, and the apply recomputes the checksum over them itself before
   * it writes (`bulk-apply.ts`). Null otherwise. The checksum binds only with a vault key, as the
   * approval itself does ({@link BulkRunStatus.checksumBinding}).
   */
  approvedRunContract(runId: string): CapabilityContract | null {
    const read = this.engineDb.getDb().transaction((): { contractJson: string; checksumHeld: boolean } | null => {
      const run = this.runRow(runId);
      if (!run || (run.phase !== 'approved' && run.phase !== 'writing') || run.approval_checksum === null || run.contract_json === null) return null;
      const seen = this.verifiedApprovals.get(runId);
      if (seen !== undefined && seen.checksum === run.approval_checksum && seen.contractJson === run.contract_json) {
        return { contractJson: run.contract_json, checksumHeld: true };
      }
      const held = this.computeChecksum(runId) === run.approval_checksum;
      if (held) this.verifiedApprovals.set(runId, { checksum: run.approval_checksum, contractJson: run.contract_json });
      return { contractJson: run.contract_json, checksumHeld: held };
    })();
    if (read === null || !read.checksumHeld) return null;
    const stored = parseStoredContract(read.contractJson);
    if (stored === null || stored.origin !== 'reviewed') return null;
    return issueApprovedRunBrand(stored, runId);
  }

  // ── Approval ────────────────────────────────────────────────────────────────

  /**
   * The approval checksum (PRD §3.1 `approval_checksum`): a digest over everything
   * an apply would do — the run's kind, system, collection, atomicity and source run,
   * and per target its key, change, before-image and planned after-state, in seq order.
   * The owner's view shows it, approving has to present it, and the effect recomputes
   * it before it writes: a ledger that changed after approval is refused, not applied.
   * It binds only with a vault key (HMAC); without one it is plain SHA-256, and the
   * status says so ({@link BulkRunStatus.checksumBinding}).
   */
  computeChecksum(runId: string): string | null {
    const run = this.runRow(runId);
    if (!run) return null;
    // Iterated, not loaded: a run's images can reach 32 MB before encryption.
    const rows = this.engineDb.getDb().prepare(
      'SELECT seq, target_key, change, before, after_planned, deselected_at FROM bulk_targets WHERE run_id = ? ORDER BY seq',
    ).iterate(runId) as IterableIterator<{ seq: number; target_key: string; change: string; before: string | null; after_planned: string | null; deselected_at: string | null }>;
    const db = this.engineDb;
    function* parts(): Generator<string> {
      yield 'bulk-approval-v1';
      yield run!.kind;
      yield run!.target_system;
      yield run!.target_collection ?? '';
      yield String(run!.atomic);
      yield run!.source_run_id ?? '';
      yield run!.rule_hash;
      // Only where there is one, so a local run's digest is what it was before contracts
      // existed — an approved run must not halt on an upgrade.
      if (run!.contract_json !== null) {
        yield 'contract';
        yield run!.contract_json;
      }
      // Only on a list run, so every other run's digest is what it was before lists existed.
      if (run!.list_source !== null) {
        yield 'list';
        yield db.dec(run!.list_source);
      }
      // Only on a judged run: the owner approves the verdicts and the rule that made them.
      if (run!.judge_rule_hash !== null) {
        yield 'judge';
        yield run!.judge_rule_hash;
      }
      // Only where the owner gave one: the link domains a verdict may add.
      if (run!.start_domains !== null) {
        yield 'start_domains';
        yield db.dec(run!.start_domains);
      }
      // Only on a metafield run: the type each field is written as, read from the store's
      // definition at the preview. Bound before the owner sees the run, so the approval holds it.
      if (run!.metafield_types !== null) {
        yield 'metafield_types';
        yield run!.metafield_types;
      }
      for (const r of rows) {
        yield String(r.seq);
        yield db.dec(r.target_key);
        yield r.change;
        yield r.before === null ? '' : db.dec(r.before);
        yield r.after_planned === null ? '' : db.dec(r.after_planned);
        // Only where there is one, so a run without a deselected target hashes as before
        // deselecting existed. Unambiguous: the next row's part is a number, never this word.
        if (r.deselected_at !== null) yield 'deselected';
      }
    }
    return this.engineDb.keyedHash(parts());
  }

  /** The key of the run's first writing target, or null. For the approval route's check
   *  that an external run can reach its host — a key only, never a value. */
  firstWritingKey(runId: string): string | null {
    const r = this.engineDb.getDb().prepare(
      `SELECT target_key FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} ORDER BY seq LIMIT 1`,
    ).get(runId) as { target_key: string } | undefined;
    return r ? this.engineDb.dec(r.target_key) : null;
  }

  /**
   * Whether this run may write more than one target: a local run always; an external one
   * only once its host and write verb have a probe the owner confirmed ({@link confirmProbe}).
   * No provider documents whether its update verb keeps the fields a write does not send.
   * If it does not, every target of a wide run loses them, and the undo cannot bring them
   * back — it knows only the fields it wrote.
   */
  private probeHolds(run: RunRow): boolean {
    return this.probeCoverage(run).holds;
  }

  /**
   * Where a run writes, as the probe and the first judged run count it: its host, and per kind of
   * resource the method and the kind. A Shopify run's kind is its form. One function for both, so
   * "the same host and form" cannot mean two things.
   */
  private writeKeysOf(run: RunRow): BulkWriteKeys {
    const host = externalHostOf(run.target_system);
    if (host === null) return { host: null, form: null, method: null, kinds: [] };
    if (this.isShopifyRun(run)) {
      const form = this.shopifyFormOfFamily(run);
      // A Shopify run whose form cannot be told writes nothing, so it covers nothing either.
      return form === null ? { host, form: null, method: null, kinds: [] } : { host, form, method: SHOPIFY_PROBE_METHOD, kinds: [form] };
    }
    return { host, form: null, method: parseContractMethods(run.contract_json), kinds: [...new Set(parseContractPaths(run.contract_json).map(resourceKindOf))] };
  }

  /** {@link writeKeysOf} of a stored run, or null when there is none. */
  writeKeysOfRun(runId: string): BulkWriteKeys | null {
    const run = this.runRow(runId);
    return run === undefined ? null : this.writeKeysOf(run);
  }

  /**
   * {@link probeHolds} with the reason: for each kind of resource whose probe does not hold, why
   * not. One walk decides both, so a refusal and the reason given for it cannot disagree. `missing`
   * is empty where the run holds, and where it cannot hold for want of a write verb or a path.
   */
  private probeCoverage(run: RunRow): { holds: boolean; missing: BulkProbeMissing[] } {
    const keys = this.writeKeysOf(run);
    const host = keys.host;
    if (host === null) return { holds: true, missing: [] };
    // A Shopify run writes through its form; the form is its kind, and the probe must be this
    // run's own (PRD shopify-preset §16.3 item 4) — also where the form is measured: the
    // measurement covers Shopify, not an app or a webhook in the customer's store.
    const form = keys.form;
    if (form !== null) {
      if (run.kind === 'undo') return { holds: true, missing: [] };
      if (this.unmeasuredProbeOf(host, SHOPIFY_PROBE_METHOD, form, run.id, 'own')) return { holds: true, missing: [] };
      const other = this.unmeasuredProbeOf(host, SHOPIFY_PROBE_METHOD, form, run.id, 'any');
      return { holds: false, missing: [{ kind: form, cause: other ? 'other_run' : 'own_missing' }] };
    }
    const { method, kinds } = keys;
    if (method === null || kinds.length === 0) return { holds: false, missing: [] };
    // An undo writes only to targets its source wrote, with the form and the verb the source
    // already used on them: whatever that verb does to unsent fields, the source did it first.
    // A probe for the undo would only block it without measuring anything, and an undo cannot
    // be a probe itself — also where the source's probe no longer holds.
    if (run.kind === 'undo') return { holds: true, missing: [] };
    const paths = parseContractPaths(run.contract_json);
    const probed = this.engineDb.getDb().prepare('SELECT run_id FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ?');
    const own = this.engineDb.getDb().prepare('SELECT 1 FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ? AND run_id = ?');
    // Every kind of resource the run writes needs its own probe. Where the run writes an
    // unmeasured form of that kind, nobody knows whether a second run acts like the first:
    // the probe must be this run's, and it must have been written to an unmeasured target.
    const missing: BulkProbeMissing[] = [];
    for (const kind of kinds) {
      if (paths.some((p) => resourceKindOf(p) === kind && !isMeasuredWriteForm(host, p, method))) {
        if (this.unmeasuredProbeOf(host, method, kind, run.id, 'own')) continue;
        // Why this run has no probe of its own: another run confirmed one of this kind, which does
        // not count here, or this run's own was filed under the plain kind because its target was a
        // measured write. A confirmation filed plain before the write forms were told apart, on an
        // unmeasured target, is not that: the run has no probe of its own under today's rule.
        const cause: BulkProbeCause = this.unmeasuredProbeOf(host, method, kind, run.id, 'any') ? 'other_run'
          : own.get(host, method, kind, run.id) !== undefined && this.probeWroteMeasuredForm(run.id, host, method, kind) ? 'filed_measured'
          : 'own_missing';
        missing.push({ kind, cause });
        continue;
      }
      const row = probed.get(host, method, kind) as { run_id: string } | undefined;
      if (row !== undefined && this.probeWroteMeasuredForm(row.run_id, host, method, kind)) continue;
      missing.push({ kind, cause: row === undefined ? 'none' : 'wrong_form' });
    }
    return { holds: missing.length === 0, missing };
  }

  /**
   * The kinds a judged run would write more than {@link FIRST_JUDGED_RUN_MAX} targets of without
   * an earlier judged run on the same host, method and kind ({@link writeKeysOf}) that was first
   * approved for at most that many, each of whose rows came on screen on the owner's page, and whose
   * verdicts the owner then confirmed having looked through ({@link confirmSeen}). A row on screen is
   * friction, not proof of reading: the owner's confirmation is what counts. Empty where nothing is
   * missing, and for a run without a verdict, an undo, a run off any host or one within the size.
   * The run itself counts once it was approved within the size: its resume may then widen it.
   * With `self` false it does not: what a later run is, the run cannot be to itself.
   */
  private firstJudgedRunMissing(run: RunRow, maxTargets: number, self = true): string[] {
    if (run.kind !== 'apply' || run.judge_rule === null || maxTargets <= FIRST_JUDGED_RUN_MAX) return [];
    // Approved wide before the rule (marked by the migration): the rule does not hold it, also when a
    // resume widens its cap; the probe gate still does.
    if (run.first_approved_max === APPROVED_BEFORE_FIRST_RUN_RULE) return [];
    const keys = this.writeKeysOf(run);
    if (keys.host === null) return [];
    if (keys.method === null || keys.kinds.length === 0) return ['*'];
    const db = this.engineDb.getDb();
    const earlier = db.prepare(
      `SELECT * FROM bulk_runs WHERE target_system = ? AND kind = 'apply' AND judge_rule IS NOT NULL AND approved_at IS NOT NULL
         AND first_approved_max BETWEEN 1 AND ?`,
    ).all(run.target_system, FIRST_JUDGED_RUN_MAX) as RunRow[];
    const allSeen = db.prepare(
      `SELECT COUNT(*) AS judged, SUM(CASE WHEN seen_at IS NULL THEN 1 ELSE 0 END) AS unseen
         FROM bulk_targets WHERE run_id = ? AND judged_at IS NOT NULL`,
    );
    const covered = new Set<string>();
    for (const other of earlier) {
      if (!self && other.id === run.id) continue;
      const theirs = this.writeKeysOf(other);
      // The same host by the query (`externalHostOf` reads it from `target_system` alone).
      if (theirs.method !== keys.method) continue;
      if (other.seen_confirmed_at === null) continue;
      // Taken back: an undone run is no proof that its verdicts held. Its undo also clears its
      // confirmation, so an undo of the undo brings the run back without it (fail-closed).
      if (other.phase === 'undone') continue;
      const seen = allSeen.get(other.id) as { judged: number; unseen: number | null };
      if (seen.judged === 0 || (seen.unseen ?? 0) !== 0) continue;
      for (const kind of theirs.kinds) covered.add(kind);
    }
    return keys.kinds.filter((kind) => !covered.has(kind));
  }

  /**
   * Record that these targets' rows came on screen on the owner's page. Only judged targets of a run that
   * is previewed, approved or writing are stamped, each once; returns how many were new. A verdict
   * is written only while its run is planned ({@link recordJudgement}), so what is stamped after
   * the approval is the verdict that was approved.
   */
  markSeen(runId: string, seqs: readonly number[], now: number = Date.now()): { ok: true; marked: number } | { ok: false; reason: 'not_found' | 'wrong_phase' } {
    const run = this.runRow(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (!SEEN_PHASES.includes(run.phase)) return { ok: false, reason: 'wrong_phase' };
    const db = this.engineDb.getDb();
    const stamp = db.prepare(`UPDATE bulk_targets SET seen_at = ? WHERE run_id = ? AND seq = ? AND judged_at IS NOT NULL AND seen_at IS NULL`);
    let marked = 0;
    db.transaction(() => { for (const seq of new Set(seqs)) marked += stamp.run(now, runId, seq).changes; })();
    return { ok: true, marked };
  }

  /**
   * Whether the owner's confirmation of this run can count: a run not yet approved, or one first
   * approved within {@link FIRST_JUDGED_RUN_MAX} ({@link firstRunCounts}), in a phase of
   * {@link SEEN_PHASES}. A run approved wide, or before the rule, never opens a host and form,
   * so it is not asked.
   */
  seenConfirmable(runId: string): boolean {
    const run = this.runRow(runId);
    if (!run || run.kind !== 'apply' || !SEEN_PHASES.includes(run.phase)) return false;
    return run.phase === 'previewed' ? run.first_approved_max === null : this.firstRunCounts(runId);
  }

  /**
   * Record that the owner confirmed having looked through this run's verdicts. Only for a run whose
   * confirmation can count ({@link seenConfirmable}), with verdicts, each of whose rows came on
   * screen ({@link markSeen}); once, the first time counts.
   */
  confirmSeen(runId: string, now: number = Date.now()): { ok: true } | { ok: false; reason: 'not_found' | 'wrong_phase' | 'not_all_seen' } {
    // One transaction: the checks and the stamp see the same run, also beside another process.
    return this.engineDb.getDb().transaction((): { ok: true } | { ok: false; reason: 'not_found' | 'wrong_phase' | 'not_all_seen' } => {
      const run = this.runRow(runId);
      if (!run) return { ok: false, reason: 'not_found' };
      if (!this.seenConfirmable(runId)) return { ok: false, reason: 'wrong_phase' };
      const { seen, judged } = this.seenOf(runId);
      if (judged === 0 || seen !== judged) return { ok: false, reason: 'not_all_seen' };
      this.engineDb.getDb().prepare(`UPDATE bulk_runs SET seen_confirmed_at = ? WHERE id = ? AND seen_confirmed_at IS NULL`).run(now, runId);
      return { ok: true };
    }).immediate();
  }

  /** Whether approving this run for all its targets would be held to {@link FIRST_JUDGED_RUN_MAX}
   *  ({@link firstJudgedRunMissing}): what the approval view offers as its most. */
  firstRunCapped(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.firstJudgedRunMissing(run, this.countWriting(runId)).length > 0;
  }

  /** Whether this run was first approved within {@link FIRST_JUDGED_RUN_MAX}, so that it counts as the
   *  first judged run on its host and form once each of its rows came on screen and the owner
   *  confirmed having looked through its verdicts ({@link firstJudgedRunMissing}). */
  firstRunCounts(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && run.first_approved_max !== null && run.first_approved_max >= 1 && run.first_approved_max <= FIRST_JUDGED_RUN_MAX;
  }

  /** Whether the owner's page holds this run to {@link FIRST_JUDGED_RUN_MAX}: in a phase that reports
   *  seen verdicts ({@link SEEN_PHASES}), and {@link firstRunCapped}. */
  seenCapped(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && SEEN_PHASES.includes(run.phase) && this.firstRunCapped(runId);
  }

  /**
   * Whether approving this run needs its sample seen ({@link sampleOf}): a judged apply run that is
   * not its host and form's first ({@link firstJudgedRunMissing} finds the kinds covered), and every
   * judged run off any host. An undo and a run without a rule never do.
   */
  sampleRequired(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.sampleRequiredOf(run);
  }

  /**
   * Whether a resume to `maxTargets` goes further than the run's approval: past its cap then, or to
   * the whole run where that cap was absent. A resume that keeps the cap asks for no sample.
   */
  private sampleWidens(run: RunRow, maxTargets: number | null): boolean {
    const approved = run.max_targets ?? this.countWriting(run.id);
    return (maxTargets ?? this.countWriting(run.id)) > approved;
  }

  /**
   * Whether a resume of this run to `maxTargets` needs its sample seen first ({@link resume}), for the
   * route, which reads the marks only where they are asked for.
   */
  sampleRequiredForResume(runId: string, maxTargets: number | undefined): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.sampleAtResume(run, maxTargets ?? run.max_targets);
  }

  /**
   * Whether a resume to `maxTargets` must find the run's sample seen: it writes further than the
   * approval, and the run needs a sample now. Not a run approved wide before the first-run rule (the
   * rule leaves it as it was), nor one whose every verdict the page has shown already: its sample and
   * its marks are among them.
   */
  private sampleAtResume(run: RunRow, maxTargets: number | null): boolean {
    if (!this.sampleWidens(run, maxTargets) || run.first_approved_max === APPROVED_BEFORE_FIRST_RUN_RULE) return false;
    if (!this.sampleRequiredOf(run)) return false;
    const { seen, judged } = this.seenOf(run.id);
    return seen < judged;
  }

  private sampleRequiredOf(run: RunRow): boolean {
    if (run.kind !== 'apply' || run.judge_rule === null) return false;
    // A run whose write the engine cannot name a form for is never covered by an earlier one: it is
    // held to the first run's size for good, and each run of it shows its sample. Covered only by
    // itself, a run is its host and form's first, and a first run shows no sample.
    const missing = this.firstJudgedRunMissing(run, FIRST_JUDGED_RUN_MAX + 1, false);
    return missing.length === 0 || (missing.length === 1 && missing[0] === '*');
  }

  /**
   * A judged run's sample: the {@link JUDGED_SAMPLE_SIZE} of its verdicts that would write with the
   * lowest rank, or all of them where there are fewer. A verdict's rank is the engine's keyed hash over
   * the run's `rule_hash` and the verdict's target: `rule_hash` is written when the judging ends, over
   * the targets and their verdicts in key order (`finishJudge`), so the sample is fixed only once they
   * are, and nothing the planner knows before (the run's id, its rule, the order of its targets) picks
   * it. The same targets with the same verdicts, in any order, draw the same targets; any other change
   * draws anew. Without a vault key the hash is plain and the rank follows from verdicts that can be
   * foreseen. Nothing the page sends chooses it either. A target the owner takes out writes nothing and
   * leaves the sample; the next in rank takes its place.
   */
  private sampleSeqs(run: RunRow, writing: readonly { seq: number; key: string }[]): Set<number> {
    const ranked = writing
      .map((t) => ({ seq: t.seq, rank: this.engineDb.keyedHash(['bulk-sample', run.rule_hash, t.key]) }))
      .sort((x, y) => (x.rank < y.rank ? -1 : x.rank > y.rank ? 1 : x.seq - y.seq));
    return new Set(ranked.slice(0, JUDGED_SAMPLE_SIZE).map((r) => r.seq));
  }

  /**
   * The verdicts the owner's page must show before this run is approved: its sample
   * ({@link sampleSeqs}) and the verdicts `marked` as different from the rest
   * ({@link judgeOutliersOf}), each only while it would still write; and how many of them the page
   * showed. `marked` is what the engine computed, never what a request names.
   */
  sampleOf(runId: string, marked: readonly number[]): BulkSampleBlock {
    const run = this.runRow(runId);
    if (run === undefined) return { seqs: [], seen: 0, total: 0 };
    const rows = this.engineDb.getDb().prepare(
      `SELECT seq, target_key, seen_at FROM bulk_targets WHERE run_id = ? AND judged_at IS NOT NULL AND ${WRITING_SQL} ORDER BY seq`,
    ).all(runId) as { seq: number; target_key: string; seen_at: number | null }[];
    const sampled = this.sampleSeqs(run, rows.map((r) => ({ seq: r.seq, key: this.engineDb.dec(r.target_key) })));
    const flagged = new Set(marked);
    const due = rows.filter((r) => sampled.has(r.seq) || flagged.has(r.seq));
    return { seqs: due.map((r) => r.seq), seen: due.filter((r) => r.seen_at !== null).length, total: due.length };
  }

  /** How many of a run's verdict rows came on screen on the owner's page, of how many there are, and
   *  whether the owner confirmed having looked through them ({@link confirmSeen}). */
  seenOf(runId: string): { seen: number; judged: number; confirmed: boolean } {
    const row = this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS judged, SUM(CASE WHEN seen_at IS NOT NULL THEN 1 ELSE 0 END) AS seen
         FROM bulk_targets WHERE run_id = ? AND judged_at IS NOT NULL`,
    ).get(runId) as { judged: number; seen: number | null };
    const at = (this.engineDb.getDb().prepare(`SELECT seen_confirmed_at FROM bulk_runs WHERE id = ?`).get(runId) as { seen_confirmed_at: number | null } | undefined)?.seen_confirmed_at;
    const confirmed = at !== undefined && at !== null;
    return { seen: row.seen ?? 0, judged: row.judged, confirmed };
  }

  /**
   * Whether an unmeasured probe of `kind` (a resource path, or a Shopify write form) is confirmed
   * on this host and verb: `own`, by run `runId`; `any`, by any run. A row belongs to its run under
   * {@link unmeasuredProbeKind}, or under the kind without a run that rows filed before carry, read
   * with their `run_id`. Callers ask `any` only after `own` found none, so it finds another run's.
   */
  private unmeasuredProbeOf(host: string, method: string, kind: string, runId: string, whose: 'own' | 'any'): boolean {
    const legacy = `${UNMEASURED_PROBE}${kind}`;
    const db = this.engineDb.getDb();
    if (whose === 'own') {
      return db.prepare('SELECT 1 FROM bulk_host_probes WHERE host = ? AND method = ? AND kind IN (?, ?) AND run_id = ?')
        .get(host, method, unmeasuredProbeKind(runId, kind), legacy, runId) !== undefined;
    }
    return db.prepare(
      `SELECT 1 FROM bulk_host_probes WHERE host = ? AND method = ? AND (kind = ? OR kind = ? || run_id || ':' || ?)`,
    ).get(host, method, legacy, UNMEASURED_PROBE, kind) !== undefined;
  }

  /**
   * Whether the probe run wrote its one target in a measured form of this kind. A probe
   * confirmed before the write forms were told apart was filed under the plain kind wherever
   * it landed, also on an unmeasured path, and must not widen a measured run. Read from the
   * target itself, not from the row's kind; a probe whose target is gone vouches for nothing.
   * The probe target is the run's first applied one: {@link confirmProbe} takes a run with
   * exactly one applied target, and the run usually goes on wide after that.
   */
  private probeWroteMeasuredForm(probeRunId: string, host: string, method: string, kind: string): boolean {
    // A probe run that was emptied: whether its target was of this kind and a measured form is read
    // from the probe row, where the emptying kept it ({@link purgeFamily}) without the target's path.
    const kept = this.engineDb.getDb().prepare(
      'SELECT target_measured FROM bulk_host_probes WHERE run_id = ? AND host = ? AND method = ? AND kind = ? AND target_measured IS NOT NULL',
    ).get(probeRunId, host, method, kind) as { target_measured: number } | undefined;
    if (kept !== undefined) return kept.target_measured === 1;
    const first = this.engineDb.getDb().prepare(
      'SELECT target_key FROM bulk_targets WHERE run_id = ? AND applied_at IS NOT NULL AND found_unsent = 0 ORDER BY applied_at, seq LIMIT 1',
    ).get(probeRunId) as { target_key: string } | undefined;
    if (!first) return false;
    let path: string;
    try {
      path = new URL(this.engineDb.dec(first.target_key)).pathname;
    } catch {
      return false;
    }
    return resourceKindOf(path) === kind && isMeasuredWriteForm(host, path, method);
  }

  /** {@link probeHolds} for the effect loop: an external run without a probe that holds writes
   *  one target at most, whatever cap it was approved or resumed with. */
  probeHoldsFor(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.probeHolds(run);
  }

  /** Why this run may not write more than one target, read now; null where its probe holds or
   *  it is not an external run. For the owner's page at a run halted for want of a probe: the
   *  effect checks the probe again when it starts, so a resume that was let through can still
   *  halt there. */
  probeBlockFor(runId: string): BulkProbeBlock | null {
    const run = this.runRow(runId);
    if (!run) return null;
    const coverage = this.probeCoverage(run);
    if (coverage.holds) return null;
    const step = this.probeStep(run);
    const block: BulkProbeBlock = { missing: coverage.missing, step };
    if (step === null && this.stuckOnSecret(run.id)) block.stuck = 'secret';
    return block;
  }

  /** Whether every target a resume could still send has failed on what it would send: the
   *  unwritten, not taken back targets to write, and once the run has sent, only those it sent to
   *  (the others wait for a place the maximum does not give, they are not stuck). */
  private stuckOnSecret(runId: string): boolean {
    const sent = this.sentCount(runId) > 0;
    const row = this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN error = 'secret' THEN 1 ELSE 0 END), 0) AS s FROM bulk_targets
        WHERE run_id = ? AND ${WRITING_SQL} AND applied_at IS NULL AND undone_at IS NULL${sent ? ' AND write_sent = 1' : ''}`,
    ).get(runId) as { n: number; s: number };
    return row.n > 0 && row.s === row.n;
  }

  /** {@link BulkProbeStep} for an approved run, from its applied targets. */
  private probeStep(run: RunRow): BulkProbeStep | null {
    if (run.phase !== 'approved' && run.phase !== 'writing') return null;
    const applied = this.engineDb.getDb().prepare(
      // As {@link probeCandidate}: a target found already holding its value was not written.
      'SELECT result FROM bulk_targets WHERE run_id = ? AND applied_at IS NOT NULL AND found_unsent = 0 LIMIT 2',
    ).all(run.id) as { result: string | null }[];
    // `write_one` only where writing on under a maximum of one sends a target: one a resume tries
    // again (`RESUMABLE_SQL`, not a `secret` one). Before any send, any such target takes the one
    // place. After a send, only a target already sent to goes again, and only one whose sends the
    // host all answered (`unknown_sends = 0`): an unclear one is only read, never sent again, and
    // a target never sent to finds the place taken.
    if (applied.length === 0) {
      const db = this.engineDb.getDb();
      if (this.sentCount(run.id) === 0) {
        const open = db.prepare(`SELECT 1 FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} AND ${RESUMABLE_SQL} LIMIT 1`).get(run.id);
        return open === undefined ? null : 'write_one';
      }
      // An applied target found holding its value after a send the host refused: counted as
      // unchanged ({@link FOUND_SQL}), and no probe either. The send took the one place.
      const found = db.prepare(
        `SELECT 1 FROM bulk_targets WHERE run_id = ? AND applied_at IS NOT NULL AND write_sent = 1 AND ${FOUND_SQL} LIMIT 1`,
      ).get(run.id);
      if (found !== undefined) return 'already_first';
      const again = db.prepare(
        // Not a target found changed at the host since (`conflict`): writing on reads it again first
        // and sends only if the host holds the old value once more, which the step does not count on.
        `SELECT 1 FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} AND ${RESUMABLE_SQL} AND write_sent = 1 AND unknown_sends = 0 AND (error IS NULL OR error != 'conflict') LIMIT 1`,
      ).get(run.id);
      return again === undefined ? null : 'write_one';
    }
    if (applied.length > 1) return 'too_many';
    const candidate = this.probeCandidate(run.id);
    if (candidate !== null && candidate !== 'not_found') return this.probeToConfirm(run.id) === null ? null : 'confirm';
    const only = applied[0]!;
    return only.result !== null && this.engineDb.dec(only.result) === 'already' ? 'already_first' : null;
  }

  /**
   * The write form of a Shopify run, or null for any other run: a run on a store host whose
   * contract does not name exactly one write verb ({@link parseContractMethods} null) — none, as
   * `bulk_plan` stores it, but also several or an unreadable list. Such a run reads and writes only
   * through the engine's GraphQL documents (`shopify-graphql.ts`); one whose contract grants any
   * write verb gets no apply grant (`withShopifyApply` refuses it), so it writes nothing. A run on a
   * store host that names one verb is an ordinary one.
   */
  private shopifyFormOfRun(run: RunRow): ShopifyWriteForm | null {
    return this.isShopifyRun(run) ? this.shopifyFormOfFamily(run) : null;
  }

  /**
   * Whether a run is a Shopify run: on a store host, and its contract names no single write verb
   * (see {@link shopifyFormOfRun}). Asked apart from its form: a Shopify run whose form cannot be
   * told is still one, so it is switched off, counted and probed as one, and writes nothing.
   */
  private isShopifyRun(run: RunRow): boolean {
    const host = externalHostOf(run.target_system);
    return host !== null && isShopifyStoreHostName(host) && parseContractMethods(run.contract_json) === null;
  }

  /**
   * The form a Shopify run's targets are written with, from the list its family was planned from:
   * the run's own list source, or for an undo the one of the run it takes back. Null where no list
   * form of a store is found: no form is assumed, so no read or write is built for such a run.
   */
  private shopifyFormOfFamily(run: RunRow): ShopifyWriteForm | null {
    const form = this.listFormOfFamily(run);
    return form !== null && isShopifyListForm(form) ? shopifyWriteFormOfList(form) : null;
  }

  /**
   * Bind the metafield definitions a metafield run writes by, as the preview read them from the
   * store. Only before the run is approved: a preview may bind again (the checksum then changes
   * with it), an approved run's binding is frozen. False for a binding that does not fit
   * ({@link canonicalMetafieldBindings}), a run that is not a metafield run, one past its preview, or
   * an emptied one.
   */
  bindMetafieldTypes(runId: string, bindings: readonly BulkMetafieldBinding[]): boolean {
    const run = this.runRow(runId);
    const canonical = canonicalMetafieldBindings(bindings);
    if (run === undefined || canonical === null || run.kind !== 'apply' || this.shopifyFormOfRun(run) !== 'shopify_product_metafields') return false;
    // A judged run writes text metafields only (`SHOPIFY_METAFIELD_JUDGE_TYPES`): no other binding is stored for it.
    if (run.judge_rule !== null && !bindings.every((b) => isShopifyMetafieldJudgeType(b.type))) return false;
    return this.engineDb.getDb().prepare(
      `UPDATE bulk_runs SET metafield_types = ? WHERE id = ? AND phase IN ('planned','previewed') AND approval_checksum IS NULL AND purged_at IS NULL`,
    ).run(canonical, runId).changes === 1;
  }

  /**
   * The type each metafield key of a metafield run is written as, from its own binding (an undo
   * carries its source's): the one place a writer takes a type from. Null for any other run, one
   * not bound yet, or a stored binding that no longer fits.
   */
  metafieldTypesOf(runId: string): Readonly<Record<string, string>> | null {
    const run = this.runRow(runId);
    return run === undefined ? null : this.metafieldTypesOfRow(run);
  }

  private metafieldTypesOfRow(run: RunRow): Readonly<Record<string, string>> | null {
    if (run.metafield_types === null) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(run.metafield_types); } catch { return null; }
    if (!Array.isArray(parsed)) return null;
    const bindings = parsed as BulkMetafieldBinding[];
    // Read back through the same check it was stored through: a cell edited since is no binding.
    if (canonicalMetafieldBindings(bindings) !== run.metafield_types) return null;
    return Object.freeze(Object.fromEntries(bindings.map((b) => [b.key, b.type])));
  }

  /** A metafield run whose binding is missing, or a judged one bound to a type other than text
   *  (`SHOPIFY_METAFIELD_JUDGE_TYPES`): it is not approved, resumed or applied (fail-closed). */
  private unboundMetafieldRun(run: RunRow): boolean {
    if (this.shopifyFormOfRun(run) !== 'shopify_product_metafields') return false;
    const types = this.metafieldTypesOfRow(run);
    return types === null || (run.judge_rule !== null && !Object.values(types).every(isShopifyMetafieldJudgeType));
  }

  /**
   * What a translation run may send: each target's read, and for each target to change, its one
   * text — registered against the digest its read found for the text translated, or, on an undo
   * only, removed where the after-state leaves no translation (the source wrote a text that had
   * none). A run that is not an undo never removes: its target is left out. A target whose key is
   * no translation target grants nothing for the run; one whose text or digest does not fit is left
   * out, so its write is refused before it is sent and the apply halts (`contract`), or, where the
   * price rule refuses the text of a target still to send, with that rule as the cause for the whole
   * run (`priceRuleChanged`): the price is the translation checks' last refusal, and for a
   * description it is asked before the markup check below.
   */
  private shopifyTranslationApplyOf(runId: string, run: RunRow): { form: ShopifyWriteForm; reads: string[]; writes: ShopifyWrite[]; markupRuleChanged: boolean; priceRuleChanged: boolean } | null {
    const rows = this.engineDb.getDb().prepare(
      `SELECT target_key, change, before, after_planned, source_seq, ${RESUMABLE_SQL} AS to_send FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} ORDER BY seq`,
    ).all(runId) as { target_key: string; change: BulkChange; before: string | null; after_planned: string | null; source_seq: number | null; to_send: number }[];
    const html = htmlFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM);
    const reads: string[] = [];
    const writes: ShopifyWrite[] = [];
    let ruleRefused = false;
    let priceRefused = false;
    for (const r of rows) {
      const key = this.engineDb.dec(r.target_key);
      const target = shopifyTranslationTargetOf(key);
      if (target === null) return null;
      reads.push(key);
      if (r.change !== 'update' || r.after_planned === null || r.before === null) continue;
      const after = this.parsedObject(r.after_planned);
      const before = JSON.parse(this.engineDb.dec(r.before)) as BeforeImage;
      const field = shopifyTranslationField(target.key);
      if (after === undefined || before.absent || Object.keys(after).length !== 1 || !Object.hasOwn(after, field)) continue;
      const value = after[field];
      const digest = before.digests?.[field];
      if (value === null) {
        if (run.kind === 'undo') writes.push({ form: 'shopify_product_translation', op: 'remove', gid: target.gid, after: { [field]: null }, locale: target.locale });
      } else if (isShopifyTranslationValue(target.key, value) && isShopifyTranslationDigest(digest)) {
        if (run.kind === 'undo') {
          // An undo of a description puts back its source run's before-image, byte for byte: the
          // store's own text as that run read it, never a model's. And `planUndo`'s check once more,
          // as for a product: the ledger may have marked that value since the undo was planned.
          if (html.includes(field) && !this.restoresUnmarkedSourceBefore(run, r.source_seq, key, field, after, value)) continue;
        } else {
          const source = before.sources?.[field];
          if (html.includes(field) && typeof source === 'string' && (!withinReadingBounds(source) || !withinReadingBounds(value))) {
            // Beyond the reading bounds: what the markup check below refuses, and counted as its refusal.
            if (r.to_send === 1) ruleRefused = true;
            continue;
          }
          const refused = this.translationRefusalOfSource(target.key, source, value);
          if (refused !== null) {
            if (refused === 'price' && r.to_send === 1) priceRefused = true;
            continue;
          }
          if (html.includes(field)) {
            // The markup check once more, against the source the read stored, on the bytes that are
            // sent: the serialisation it checked, unchanged.
            const checked = typeof source === 'string' ? checkTranslatedMarkup(source, value) : null;
            if (checked === null || !checked.ok || checked.serialized !== value) {
              if (r.to_send === 1) ruleRefused = true;
              continue;
            }
          }
        }
        writes.push({ form: 'shopify_product_translation', op: 'register', gid: target.gid, after: { [field]: value }, locale: target.locale, digests: { [field]: digest } });
      }
    }
    // As for a product run: a write the current markup rule refused, in a run previewed under an
    // older rule, halts the run with that cause before anything is sent.
    const markupRuleChanged = ruleRefused && (run.markup_rule_version === null || run.markup_rule_version < MARKUP_RULE_VERSION);
    // A text the price rule refuses here passed the preview, which leaves such a text out: the run
    // was previewed before that rule, or before a reading of it that sees more. It halts with that
    // cause, not as `contract`.
    return { form: 'shopify_product_translation', reads, writes, markupRuleChanged, priceRuleChanged: priceRefused };
  }

  /** {@link restoresSourceBefore}, and the value is not one the store kept with markup a write never
   *  sent, down the family or in another ({@link restoresShopAddedMarkup}, {@link shopMarkedWriteOf}). */
  private restoresUnmarkedSourceBefore(run: RunRow, sourceSeq: number | null, key: string, field: string, after: Record<string, unknown>, value: unknown): boolean {
    if (run.source_run_id === null || sourceSeq === null || !this.restoresSourceBefore(run, sourceSeq, field, value)) return false;
    return !this.restoresShopAddedMarkup(run.source_run_id, sourceSeq, after, [field])
      && this.shopMarkedWriteOf(key, after, run.source_run_id) === null;
  }

  /** Whether an undo's value for `field` is its source run's before-image of the same target, byte
   *  for byte: what the store held when that run read it. */
  private restoresSourceBefore(run: RunRow, sourceSeq: number | null, field: string, value: unknown): boolean {
    if (run.source_run_id === null || sourceSeq === null) return false;
    const src = this.engineDb.getDb().prepare('SELECT before FROM bulk_targets WHERE run_id = ? AND seq = ?')
      .get(run.source_run_id, sourceSeq) as { before: string | null } | undefined;
    if (!src || src.before === null) return false;
    const image = this.parsedImage(src.before);
    if (image === undefined || image.absent || !isPlainRecord(image.value)) return false;
    return Object.hasOwn(image.value, field) && image.value[field] === value;
  }

  /**
   * Why a translation a run that is not an undo registers fails the checks against the German text
   * it translates (`translationRefusal`), as the target's read stored it beside the before-image, or
   * null when it passes — checked again here, when the write is minted, as the preview and the judge
   * checked it. A target without a stored source, of a key the checks do not know, or a description
   * beyond the reading bounds is `unchecked`. An undo puts back the text that was there and is not
   * checked: it states what the store held, not what a model wrote.
   */
  private translationRefusalOfSource(key: string, source: string | null | undefined, value: string): TranslationRefusal | 'unchecked' | null {
    if (typeof source !== 'string') return 'unchecked';
    // Asked before the markup check below: only within the reading bounds.
    if (key === SHOPIFY_TRANSLATION_BODY_KEY) return withinReadingBounds(source) && withinReadingBounds(value) ? translatedBodyRefusal(source, value) : 'unchecked';
    return isTranslationKey(key) ? translationRefusal(key, source, value) : 'unchecked';
  }

  /**
   * {@link shopifyApplyOf} for a metafield run: each target read over every bound field, each
   * field's definition read again before the first write, and per target the writes its row holds
   * — a set of the fields with a value, as the bound type and with the digest the run expects
   * (the preview's read, or for an undo its source's own write), and, on an undo only, a removal
   * of the fields that were empty before. Null for a run without a binding (fail-closed). A
   * target whose row a write cannot be built from — a field not bound, a digest not known, an
   * empty value on a run that is not an undo — is left out, like a write the markup check
   * refuses: no grant is minted for it, and the apply halts at it (`contract`). The one exception
   * is an undo target whose source write was not read back: no digest guards a write there, and
   * it is listed as `unguarded`, which the apply counts as a conflict.
   */
  private shopifyMetafieldApplyOf(runId: string, run: RunRow): { form: ShopifyWriteForm; reads: string[]; writes: ShopifyWrite[]; markupRuleChanged: boolean; metafields: { fields: string[]; unguarded: string[] } } | null {
    const types = this.metafieldTypesOfRow(run);
    if (types === null) return null;
    const fields = Object.keys(types).sort().map(shopifyMetafieldField);
    const rows = this.engineDb.getDb().prepare(
      `SELECT target_key, change, before, after_planned FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} ORDER BY seq`,
    ).all(runId) as { target_key: string; change: BulkChange; before: string | null; after_planned: string | null }[];
    const reads: string[] = [];
    const writes: ShopifyWrite[] = [];
    const unguarded: string[] = [];
    for (const r of rows) {
      const key = this.engineDb.dec(r.target_key);
      if (productGidNumber(key) === null) return null;
      reads.push(key);
      if (r.change !== 'update' || r.after_planned === null || r.before === null) continue;
      const after = this.parsedObject(r.after_planned);
      const before = JSON.parse(this.engineDb.dec(r.before)) as BeforeImage;
      if (after === undefined || before.absent) continue;
      const digests = before.digests ?? {};
      const set: Record<string, unknown> = {};
      const removed: Record<string, null> = {};
      let fits = true;
      let noDigest = false;
      const was: Record<string, unknown> = typeof before.value === 'object' && before.value !== null && !Array.isArray(before.value) ? before.value as Record<string, unknown> : {};
      for (const [field, value] of Object.entries(after)) {
        const mk = shopifyMetafieldKeyOf(field);
        if (mk === null || !Object.hasOwn(types, mk)) fits = false;
        else if (value === null && run.kind === 'undo') removed[field] = null;
        // A judged field the judge did not find, on a product that has none: it stays empty, and
        // is not sent (`foundOverBefore`). Only a judge's verdict plans a null on a run that is not
        // an undo; a fixed value is text that is not empty (`isShopifyMetafieldAfter`). The field
        // still belongs to the image the target is checked against before its write, so a value
        // someone else gives it meanwhile makes the target a conflict, though it is never sent.
        else if (value === null && was[field] === null) continue;
        else if (typeof value === 'string' && value !== '' && Object.hasOwn(digests, field)) set[field] = value;
        else if (typeof value === 'string' && value !== '' && run.kind === 'undo') noDigest = true;
        else fits = false;
      }
      if (!fits) continue;
      // A write whose read-back failed left no digest (`estimated`): what holds there now is unknown,
      // so the target gets no write and counts as a conflict, as an estimated image elsewhere does.
      if (noDigest || !Object.keys(removed).every((f) => typeof digests[f] === 'string')) { unguarded.push(key); continue; }
      // The removal first: its read decides whether the field is still the run's own, and the set
      // after it is then guarded by its digest alone.
      if (Object.keys(removed).length > 0) {
        writes.push({ form: 'shopify_product_metafields', op: 'delete', gid: key, after: removed, digests: Object.fromEntries(Object.keys(removed).map((f) => [f, digests[f]!])) });
      }
      if (Object.keys(set).length > 0) {
        const setDigests = Object.fromEntries(Object.keys(set).map((f) => [f, digests[f] ?? null]));
        writes.push({ form: 'shopify_product_metafields', op: 'set', gid: key, after: set, types, digests: setDigests });
      }
    }
    return { form: 'shopify_product_metafields', reads, writes, markupRuleChanged: false, metafields: { fields, unguarded } };
  }

  /** Whether a judged run's rule decides one of its HTML fields ({@link htmlFieldsOf}): a cut-off or
   *  over-long verdict there is a description the owner may keep by hand, and is worded so. */
  judgesHtml(runId: string): boolean {
    const run = this.runRow(runId);
    if (run === undefined || run.judge_rule === null) return false;
    const html = this.htmlFieldsOf(runId);
    return Object.keys(this.judgeRuleOf(run).schema.properties).some((f) => html.includes(f));
  }

  /**
   * Whether a run halts before it writes because its values were previewed under the older HTML
   * parser (`MARKUP_PARSER_RULE_VERSION`, bulk-html.ts, or no version kept): checked against the
   * trees of another parser, they are not values this engine checked. Only a value of an HTML field
   * the run still has to write counts. A run that is not a Shopify run is checked only when
   * previewed or judged, so any such value holds it. A Shopify run is checked again before each
   * write (`mintsHtml`), so only a value that is not the canonical form this parser writes holds it
   * (an attribute value with `<` or `>`, which the serialiser now writes as references): sent as
   * stored, it would leave in other bytes than the check read. An undo restores the store's own
   * bytes and is not held back.
   */
  heldUnderOlderParser(runId: string): boolean {
    const run = this.runRow(runId);
    if (run === undefined || run.kind === 'undo') return false;
    if (run.markup_rule_version !== null && run.markup_rule_version >= MARKUP_PARSER_RULE_VERSION) return false;
    let fields: readonly string[];
    // A list form that cannot be told: held, the stricter answer.
    try { fields = this.htmlFieldsOf(runId); } catch { return true; }
    if (fields.length === 0) return false;
    const host = externalHostOf(run.target_system);
    const checkedAgain = host !== null && isShopifyStoreHostName(host);
    const rows = this.engineDb.getDb().prepare(
      `SELECT before, after_planned FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} AND ${RESUMABLE_SQL} = 1`,
    ).all(runId) as { before: string | null; after_planned: string | null }[];
    return rows.some((r) => {
      if (r.after_planned === null) return false;
      const after = this.parsedObject(r.after_planned);
      if (after === undefined) return false;
      const image = r.before === null ? undefined : this.parsedImage(r.before);
      const was = image !== undefined && !image.absent && isPlainRecord(image.value) ? image.value : {};
      return fields.some((f) => {
        const v = after[f];
        if (typeof v !== 'string' || v === was[f]) return false;
        return !checkedAgain || !withinReadingBounds(v) || canonicalHtml(v) !== v;
      });
    });
  }

  /**
   * The fields of a run whose values are HTML (PRD shopify-preset §21.2 item 2): those of the list
   * form its family was planned from — for an undo, and an undo of an undo, the run the family
   * started from (`source_run_id`, upward). A product of a Shopify run holds its description as
   * HTML whatever the list form says, and whether one is found (sec-core F6): the form may add HTML
   * fields, never take that one away. A Shopify run whose form cannot be told assumes no form for
   * its writes, but its values are still checked as a product's: the check stays the stricter one.
   */
  htmlFieldsOf(runId: string): readonly string[] {
    const run = this.runRow(runId);
    if (!run) return [];
    const fields = new Set(htmlFieldsOfListForm(this.listFormOfFamily(run)));
    const form = this.shopifyFormOfRun(run);
    if (form === 'shopify_product' || (form === null && this.isShopifyRun(run))) for (const f of htmlFieldsOfListForm('shopify')) fields.add(f);
    return [...fields];
  }

  /** Whether an HTML field a judged run's verdict changes is longer, in its canonical form, than
   *  the rule's `maxLength` for that field, counted in code points as the schema counts it
   *  (`validateAgainstSchema`). A run without a rule, or a field the rule does not bound, is not over. */
  private canonicalOverBound(run: RunRow, after: unknown, before: unknown): boolean {
    if (run.judge_rule === null || !isPlainRecord(after)) return false;
    const props = this.judgeRuleOf(run).schema.properties;
    const held = isPlainRecord(before) ? before : {};
    return this.htmlFieldsOf(run.id).some((f) => {
      const value = after[f];
      const prop = Object.hasOwn(props, f) ? props[f] : undefined;
      const max = prop?.type === 'string' ? prop.maxLength : undefined;
      return typeof value === 'string' && value !== held[f] && max !== undefined && [...value].length > max;
    });
  }

  /**
   * An after-state as the run stores, and so sends, it (1130): each HTML field of the run
   * ({@link htmlFieldsOf}) in the canonical bytes the markup check reads, not the planner's or the
   * verdict's raw bytes. The fragment parser drops what it cannot place (a `<body onload>`), so raw
   * bytes could carry to the page what the check never saw. Done where the after-state is stored,
   * so what is checked, stored, compared and sent is one value. A value whose canonical form is
   * not stable, or would leave the bounds parsed again (`canonicalWithinBounds`), is left as it is:
   * the check refuses it (`not_canonical`), and so does the send.
   * A field equal to its before-image is the store's own value and stays byte for byte: the check
   * skips it, and rewriting it would turn an unchanged field into a write.
   * Comments and text keep their characters (a block comment, a shortcode); text is re-escaped.
   * A translation's HTML field is stored as {@link checkTranslatedMarkup} serialised it against the
   * field's source, the text the read stored beside the before-image: comments dropped, nothing else
   * changed. Without a source, or where the check refuses, it is left as it is and refused.
   */
  private canonicalAfterOf(runId: string, after: unknown, before: unknown, sources?: Readonly<Record<string, string | null>>): unknown {
    if (!isPlainRecord(after)) return after;
    const held = isPlainRecord(before) ? before : {};
    const fields = this.htmlFieldsOf(runId).filter((f) => typeof after[f] === 'string' && after[f] !== held[f]);
    if (fields.length === 0) return after;
    const out: Record<string, unknown> = { ...after };
    const translation = this.writesTranslations(runId);
    for (const f of fields) {
      if (translation) {
        const source = sources !== undefined && Object.hasOwn(sources, f) ? sources[f] : null;
        const checked = typeof source === 'string' ? checkTranslatedMarkup(source, after[f] as string) : null;
        if (checked?.ok === true) out[f] = checked.serialized;
        continue;
      }
      // A value beyond the reading bounds is left as it is: the markup check refuses it.
      if (!withinReadingBounds(after[f] as string)) continue;
      const canonical = canonicalWithinBounds(after[f] as string);
      if (canonical !== null && canonicalHtml(canonical) === canonical) out[f] = canonical;
    }
    return out;
  }

  /**
   * The fields a run compares under `htmlEqual` rather than byte for byte (PRD shopify-preset §21.2
   * item 5): the HTML fields of a Shopify product run, its undos included. A WooCommerce run keeps
   * today's comparison (§21.4, N5): its store's rewriting is not measured.
   */
  comparedAsHtml(runId: string): readonly string[] {
    const run = this.runRow(runId);
    return run !== undefined && this.shopifyFormOfRun(run) === 'shopify_product' ? this.htmlFieldsOf(runId) : [];
  }

  /**
   * Whether a run also compares a value in the form its store saves it in (`shopifySavedForm`):
   * a Shopify product run and its undos, the one form whose saving is measured. Every other run
   * compares as it did.
   */
  comparedInSavedForm(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.shopifyFormOfRun(run) === 'shopify_product';
  }

  /** Whether a run writes translations to a store: a Shopify run whose family was planned from a
   *  translation list, an undo of one included (`translationWriteAccess` holds it, bulk-apply.ts). */
  writesTranslations(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.shopifyFormOfFamily(run) === 'shopify_product_translation';
  }

  /** The list source form of a run, or of the first run up its `source_run_id` chain that has one; null without. */
  private listFormOfFamily(run: RunRow): BulkListSourceForm | null {
    let current: RunRow | undefined = run;
    // Bounded: a chain is one run per undo or redo, and a cycle must not hang the caller.
    for (let depth = 0; current !== undefined && depth < 64; depth++) {
      if (current.list_source !== null) return (JSON.parse(this.engineDb.dec(current.list_source)) as BulkListSource).form;
      // An emptied run keeps its list's form alone.
      if (current.list_form !== null) return current.list_form as BulkListSourceForm;
      current = current.source_run_id === null ? undefined : this.runRow(current.source_run_id);
    }
    return null;
  }

  /** A Shopify apply run while this instance does not read stores in bulk runs: it is not
   *  approved or resumed, and its apply halts before it writes, so that switching the reads off
   *  stops its writes as well. An undo is exempt: it only takes back what an approved run wrote. */
  private isShopifyRunSwitchedOff(run: RunRow): boolean {
    return run.kind === 'apply' && this.isShopifyRun(run) && !shopifyBulkReadEnabled();
  }

  /** {@link isShopifyRunSwitchedOff} by id, for the apply effect: asked on every pass. */
  isWriteSwitchedOff(runId: string): boolean {
    const run = this.runRow(runId);
    return run !== undefined && this.isShopifyRunSwitchedOff(run);
  }

  /** {@link writeFormOf} over the run's stored contract; null for a local run, and for a list
   *  not read yet (its contract only reads, so its write form is not known), and for a run that
   *  only reads. */
  private writeFormOfRun(run: RunRow): 'measured' | 'unmeasured' | null {
    const host = externalHostOf(run.target_system);
    if (host === null || run.list_state === 'pending') return null;
    if (this.isShopifyRun(run)) {
      const form = this.shopifyFormOfFamily(run);
      return form !== null && this.shopifyRunMeasured(run, form) ? 'measured' : 'unmeasured';
    }
    return writeFormOf(host, parseContractPaths(run.contract_json), parseContractMethods(run.contract_json));
  }

  /**
   * Whether the owner confirmed the unmeasured form a run writes. An apply run: its own approval
   * carries the confirmation. An undo writes with its source's host and contract, but its form is
   * measured on its own rows ({@link writeFormOfRun}): a Shopify undo writes back the source's
   * before-state, which can be unmeasured where the source's write was measured (an empty
   * description written back, say). Such an undo asks for the confirmation where no approval of its
   * chain gave it. Its own approval carries it, or the approval of the apply run its chain starts
   * from (followed up by `source_run_id`): a root that confirmed an unmeasured form counts as the
   * confirmation for the undo, even where the undo's own form differs from the root's. Not an
   * intermediate undo's: only the chain's apply run and the undo itself count. Fails closed: a
   * source not found, a cycle, a chain longer than {@link UNMEASURED_CHAIN_MAX}, and an approval
   * that does not read as one are unconfirmed.
   */
  private unmeasuredConfirmedFor(run: RunRow): boolean {
    if (approvalConfirmsUnmeasured(run.approved_by)) return true;
    if (run.kind !== 'undo') return false;
    const seen = new Set<string>([run.id]);
    let up = run.source_run_id;
    for (let depth = 0; depth < UNMEASURED_CHAIN_MAX; depth++) {
      if (up === null || seen.has(up)) return false;
      seen.add(up);
      const source = this.runRow(up);
      if (source === undefined) return false;
      if (source.kind === 'apply') return approvalConfirmsUnmeasured(source.approved_by);
      up = source.source_run_id;
    }
    return false;
  }

  /**
   * Whether a run writes an unmeasured form ({@link writeFormOfRun}) that the owner has not
   * confirmed ({@link unmeasuredConfirmedFor}). An apply run approved on a measured form that an
   * engine update has since made unmeasured, and an undo whose own approval and whose chain's
   * apply run both lack the confirmation: such a run writes no further until the owner confirms it
   * on a resume. A run not approved yet has no approval to carry it, so an unmeasured apply run is
   * unconfirmed until its approval gives it. False for a run not found.
   */
  writeFormUnconfirmed(runId: string): boolean {
    const run = this.runRow(runId);
    if (run === undefined) return false;
    return this.writeFormOfRun(run) === 'unmeasured' && !this.unmeasuredConfirmedFor(run);
  }

  /**
   * Whether a Shopify run writes only measured forms: it has a target to write, and every one is an
   * update whose approved after-state is a measured write ({@link isMeasuredShopifyWrite}) — the
   * same after-state its apply sends ({@link shopifyApplyOf}). The form knows only `productUpdate`,
   * so a target to create leaves the run unmeasured. Its probe is not widened by this: a Shopify
   * run still writes its own probe first ({@link probeCoverage}).
   */
  private shopifyRunMeasured(run: RunRow, form: ShopifyWriteForm): boolean {
    const rows = this.engineDb.getDb().prepare(
      `SELECT change, after_planned FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL}`,
    ).all(run.id) as { change: BulkChange; after_planned: string | null }[];
    if (rows.length === 0) return false;
    return rows.every((r) => {
      if (r.change !== 'update' || r.after_planned === null) return false;
      // A row that does not decrypt or parse is no measured write: unmeasured, not a throw.
      const after = this.parsedObject(r.after_planned);
      return after !== undefined && isMeasuredShopifyWrite(form, after);
    });
  }

  /**
   * The owner confirms a probe: an external apply run wrote exactly one target with its
   * verb, and the owner checked on the provider's side that the target kept the fields the
   * write did not send. From then on runs of a measured form ({@link writeFormOf}) to that host
   * with that verb, over targets of that kind ({@link resourceKindOf}), may be approved or
   * resumed for more than one target. A probe written to an unmeasured target is kept apart
   * ({@link UNMEASURED_PROBE}): it widens only the run that wrote it, and never a measured run.
   * A target found already holding its value counts only where this run's send to it is still
   * unclear ({@link probeCandidate}): it may be that send that landed. Found so and never sent
   * to, or after a send the host refused, it proves nothing and does not count.
   */
  confirmProbe(runId: string, params: { confirmedBy?: string | undefined; now?: number | undefined } = {}):
    { ok: true } | { ok: false; reason: 'not_found' | 'not_a_probe' | 'purged' } {
    if (this.isPurged(runId)) return { ok: false, reason: 'purged' };
    const probe = this.probeCandidate(runId);
    if (probe === 'not_found') return { ok: false, reason: 'not_found' };
    if (probe === null) return { ok: false, reason: 'not_a_probe' };
    const { host, method } = probe;
    // A target key that is not a URL has no path to file the probe under: not a probe, as
    // `probeToConfirm` already reads it, rather than a throw the route answers with 500.
    let kind: string;
    try {
      kind = probeRowKind(probe, runId);
    } catch {
      return { ok: false, reason: 'not_a_probe' };
    }
    const db = this.engineDb.getDb();
    // IMMEDIATE, and checked again under its lock: another process may have emptied the run since
    // the check above, after its key was read. Filed then, the probe would hold a kind taken from
    // that key's path under a run the sweep no longer visits.
    const filed = db.transaction((): boolean => {
      if (this.isPurged(runId)) return false;
      db.prepare(
        `INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (host, method, kind) DO UPDATE SET run_id = excluded.run_id, confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at,
           target_measured = NULL`,
      ).run(host, method, kind, runId, params.confirmedBy ?? null, new Date(params.now ?? Date.now()).toISOString());
      return true;
    }).immediate();
    if (!filed) return { ok: false, reason: 'purged' };
    return { ok: true };
  }

  /** Whether this run confirmed a probe of its own ({@link confirmProbe} files it under its id).
   *  A measured kind's row is shared by host, verb and kind: a later run that confirms the same
   *  kind takes it over, and this run then reads false. */
  probeOwn(runId: string): boolean {
    return this.engineDb.getDb().prepare('SELECT 1 FROM bulk_host_probes WHERE run_id = ? LIMIT 1').get(runId) !== undefined;
  }

  /** The target {@link confirmProbe} would accept as this run's probe, with its host and
   *  verb: an external apply run that stopped with exactly one applied target, and that one
   *  written — or sent to by this run without a clear answer and then found holding the planned
   *  value, which is this run's send having arrived as far as anyone can read it (the owner
   *  checks it at the host before confirming, like a written one). 'not_found' for no such
   *  run; null for a run that holds no probe. */
  private probeCandidate(runId: string): { host: string; method: string; key: string; form: ShopifyWriteForm | null; found: boolean } | 'not_found' | null {
    const run = this.runRow(runId);
    if (!run) return 'not_found';
    const host = externalHostOf(run.target_system);
    const form = this.shopifyFormOfRun(run);
    const method = form !== null ? SHOPIFY_PROBE_METHOD : parseContractMethods(run.contract_json);
    if (host === null || method === null || run.kind !== 'apply') return null;
    const stopped = run.phase === 'done' || (run.phase === 'writing' && run.halt_reason !== null);
    const applied = (this.engineDb.getDb().prepare(
      'SELECT target_key, result, unknown_sends FROM bulk_targets WHERE run_id = ? AND applied_at IS NOT NULL AND found_unsent = 0',
    ).all(runId) as { target_key: string; result: string | null; unknown_sends: number }[]);
    const only = applied[0];
    if (!stopped || applied.length !== 1 || !only || only.result === null) return null;
    const result = this.engineDb.dec(only.result);
    // `unknown_sends`, not `write_sent`: a send the host clearly refused keeps `write_sent` and
    // proves the write form does not work there, so a value found after it was set by someone
    // else. Not `found_unsent = 0` alone either: a run from before `unsent_tracked` leaves a
    // target found so and never sent to at 0 as well. A send from before refusals were counted
    // (v54) reads as unclear: the backfill could not tell the two apart, so it takes the side of
    // a send that may have landed.
    if (result !== 'written' && !(result === 'already' && only.unknown_sends > 0)) return null;
    return { host, method, key: this.engineDb.dec(only.target_key), form, found: result === 'already' };
  }

  /** Whether the probe {@link probeKey} names was found holding its value after a send without
   *  a clear answer, rather than written with one: lynox cannot say it wrote it, since someone
   *  else may have set the same value. False where there is no probe to confirm. */
  probeFound(runId: string): boolean {
    return this.probeToConfirm(runId)?.found ?? false;
  }

  /** The key of the target {@link confirmProbe} would accept for this run, or null. For the
   *  owner's page: it offers the confirmation only where the confirmation can succeed and would
   *  file something new. */
  probeKey(runId: string): string | null {
    return this.probeToConfirm(runId)?.key ?? null;
  }

  /** Whether confirming the probe {@link probeKey} names would also cover later runs: true where
   *  {@link confirmProbe} files it under the shared row of a measured kind (host, verb, kind), false
   *  where it is filed for this run alone — every unmeasured kind, and every Shopify run, measured
   *  form or not ({@link probeCoverage}). False where there is no probe to confirm. For the owner's
   *  page: it says a confirmation reaches later runs only where it does. */
  probeWidens(runId: string): boolean {
    return this.probeToConfirm(runId)?.widens ?? false;
  }

  /** {@link probeCandidate} while confirming it would file a row this run does not hold: once its
   *  probe is confirmed, confirming again changes nothing. Where another run's confirmation has
   *  since taken a measured row, confirming files it again; an unmeasured row is the run's own and
   *  stays so. Null for a key that is not a URL, which {@link confirmProbe} could not file either. */
  private probeToConfirm(runId: string): { host: string; method: string; key: string; found: boolean; widens: boolean } | null {
    const candidate = this.probeCandidate(runId);
    if (candidate === null || candidate === 'not_found') return null;
    let kind: string;
    try {
      kind = probeRowKind(candidate, runId);
    } catch {
      return null;
    }
    const db = this.engineDb.getDb();
    // An unmeasured probe this run confirmed before rows carried the run counts as filed: the
    // run's coverage reads it, so confirming again would change nothing it reads.
    const unmeasured = kind.startsWith(`${UNMEASURED_PROBE}${runId}:`) ? kind.slice(`${UNMEASURED_PROBE}${runId}:`.length) : null;
    const filed = unmeasured !== null
      ? this.unmeasuredProbeOf(candidate.host, candidate.method, unmeasured, runId, 'own')
      : db.prepare('SELECT 1 FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ? AND run_id = ?')
        .get(candidate.host, candidate.method, kind, runId) !== undefined;
    return filed ? null : { ...candidate, widens: unmeasured === null };
  }

  /** How many of the run's targets an undo would take back now — for an external run that
   *  includes a failed write, which may have landed ({@link undoEligible}). */
  countUndoable(runId: string): number {
    const run = this.runRow(runId);
    if (!run || run.purged_at !== null) return 0;
    return (this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND ${undoEligible(externalHostOf(run.target_system) !== null)}`,
    ).get(runId) as { n: number }).n;
  }

  /** What {@link countUndoable} takes back, in the parts the owner's page names: the written
   *  targets (applied, as the run's head counts them as written), and, for an external run, those
   *  sent to without a confirmed write of which a send got no clear answer (`unknown_sends`), so
   *  it is open whether the change reached the host. A target whose every send the host refused
   *  is in neither: the host said it changed nothing, and the head counts it as failed. The undo
   *  still reads it (it takes back what {@link undoEligible} names) and finds it unchanged. One an
   *  external run found holding its planned value after such a refusal is in neither as well,
   *  but the head counts it as unchanged and the undo does not read it at all. */
  countUndoableParts(runId: string): { written: number; open: number } {
    const run = this.runRow(runId);
    if (!run || run.purged_at !== null) return { written: 0, open: 0 };
    const external = externalHostOf(run.target_system) !== null;
    const row = this.engineDb.getDb().prepare(
      `SELECT COALESCE(SUM(applied_at IS NOT NULL), 0) AS written,
         COALESCE(SUM(applied_at IS NULL AND unknown_sends > 0), 0) AS open
       FROM bulk_targets WHERE run_id = ? AND ${undoEligible(external)}`,
    ).get(runId) as { written: number; open: number };
    return { written: row.written, open: external ? row.open : 0 };
  }

  /** For an undo: how many of the targets it gives a value back (not those it removes) take back
   *  a source target sent to without a confirmed write — one with an unclear send or one the host
   *  refused. None is a target the source wrote; the undo reads each first and resets only where
   *  the source's value is in place. 0 for any other run. */
  countUndoOpenTargets(runId: string): number {
    return (this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n FROM bulk_targets u
         JOIN bulk_runs r ON r.id = u.run_id AND r.kind = 'undo'
         JOIN bulk_targets s ON s.run_id = r.source_run_id AND s.seq = u.source_seq
       WHERE u.run_id = ? AND u.change IN ('update','create') AND u.deselected_at IS NULL
         AND s.applied_at IS NULL AND s.write_sent = 1`,
    ).get(runId) as { n: number }).n;
  }

  /** The seqs of the targets {@link countUndoOpenTargets} counts, those the owner took out
   *  included: a row says what the undo does with it once it is put back. */
  private undoOpenSeqs(runId: string): Set<number> {
    return new Set((this.engineDb.getDb().prepare(
      `SELECT u.seq FROM bulk_targets u
         JOIN bulk_runs r ON r.id = u.run_id AND r.kind = 'undo'
         JOIN bulk_targets s ON s.run_id = r.source_run_id AND s.seq = u.source_seq
       WHERE u.run_id = ? AND u.change IN ('update','create')
         AND s.applied_at IS NULL AND s.write_sent = 1`,
    ).all(runId) as { seq: number }[]).map((x) => x.seq));
  }

  /** The undo that took an undone run back, for the owner's page: the last finished undo started
   *  from it, and when its last target was taken back. Null for a run that is not `undone`.
   *  Only an undo carries a `source_run_id` ({@link planUndo}), so the source link alone finds it.
   *  Only a finished one counts: a second undo planned beside it stays previewed for good. Two
   *  planned in the same second are told apart by insertion order, as the prune does. */
  undoneBy(runId: string): { runId: string; at: string } | null {
    const run = this.runRow(runId);
    if (!run || run.phase !== 'undone') return null;
    const db = this.engineDb.getDb();
    const undo = db.prepare(
      `SELECT id FROM bulk_runs WHERE source_run_id = ? AND phase = 'done' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(runId) as { id: string } | undefined;
    const at = (db.prepare('SELECT MAX(undone_at) AS at FROM bulk_targets WHERE run_id = ?').get(runId) as { at: string | null }).at;
    return undo === undefined || at === null ? null : { runId: undo.id, at };
  }

  /** Targets the run writes: `update`, `create`, `delete`. */
  countWriting(runId: string): number {
    return (this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL}`,
    ).get(runId) as { n: number }).n;
  }

  private approvalWindow(writing: number, now: number): string {
    return new Date(now + Math.min(writing * BULK_TARGET_BUDGET_MS + BULK_APPROVAL_SLACK_MS, BULK_APPROVAL_MAX_MS)).toISOString();
  }

  private armTrigger(run: RunRow, now: number): string {
    return new TriggerStore(this.engineDb).armBulkEffect({
      runId: run.id,
      effect: run.kind === 'undo' ? 'bulk_undo' : 'bulk_apply',
      // Engine text only: a trigger title is listed to the model by task_list.
      title: run.kind === 'undo' ? `Bulk undo ${run.id}` : `Bulk run ${run.id}`,
      nextRunAt: new Date(now).toISOString(),
    });
  }

  /**
   * Take one target out of a previewed run before approving it, or put it back (PRD
   * shopify-preset §20.2 item 4). The target keeps its after-state; only its mark changes, and
   * every query on {@link WRITING_SQL} then leaves it out, the write and the undo included.
   * A compare-and-set on the checksum the owner saw: a change since then refuses, so two views
   * cannot deselect against different states. Not on the undo of an atomic run, which restores
   * all of its targets or none. The caller is the owner-only route; nothing model-facing reaches it.
   */
  deselectTarget(runId: string, seq: number, params: { checksum: string; now?: number | undefined }): BulkSelectOutcome {
    return this.setSelected(runId, seq, false, params);
  }

  /** Put a deselected target back into the run; see {@link deselectTarget}. */
  reselectTarget(runId: string, seq: number, params: { checksum: string; now?: number | undefined }): BulkSelectOutcome {
    return this.setSelected(runId, seq, true, params);
  }

  private setSelected(runId: string, seq: number, selected: boolean, params: { checksum: string; now?: number | undefined }): BulkSelectOutcome {
    const db = this.engineDb.getDb();
    // Under the write lock: the compare (the checksum the owner saw against the run as it is), the
    // write, and the checksum of the run as the write left it. The approval is the owner's consent
    // to a set of targets, so the checksum the page goes on must be the set this write made, also
    // when another process writes the same database: hashed after the lock, a toggle of that
    // process could land in between. A run holds up to BULK_MAX_TARGETS targets, and each checksum
    // decrypts and hashes all of them, so the lock holds two of them.
    return db.transaction((): BulkSelectOutcome => {
      const run = this.runRow(runId);
      if (!run) return { ok: false, reason: 'not_found' };
      if (run.purged_at !== null) return { ok: false, reason: 'purged' };
      if (run.phase !== 'previewed') return { ok: false, reason: 'wrong_phase' };
      if (run.kind === 'undo' && run.atomic === 1) return { ok: false, reason: 'atomic_undo' };
      if (params.checksum !== this.computeChecksum(runId)) return { ok: false, reason: 'checksum' };
      const at = new Date(params.now ?? Date.now()).toISOString();
      const changed = selected
        ? db.prepare(`UPDATE bulk_targets SET deselected_at = NULL WHERE run_id = ? AND seq = ? AND change IN ${WRITING_CHANGES} AND deselected_at IS NOT NULL`).run(runId, seq)
        : db.prepare(`UPDATE bulk_targets SET deselected_at = ? WHERE run_id = ? AND seq = ? AND ${WRITING_SQL}`).run(at, runId, seq);
      if (changed.changes !== 1) return { ok: false, reason: 'not_writing' };
      return { ok: true, checksum: this.computeChecksum(runId)! };
    }).immediate();
  }

  /**
   * Approve a previewed run (PRD §3.4): phase `approved`, the checksum the approver was
   * shown, a target cap and an expiry, and — in the same transaction — the trigger whose
   * effect writes it, due at once. The caller is the human-facing route; nothing
   * model-facing reaches this.
   */
  approve(runId: string, params: {
    checksum: string;
    approvedBy?: string | undefined;
    maxTargets?: number | undefined;
    /** The approver's explicit confirmation that the run writes an unmeasured form. */
    unmeasuredConfirmed?: boolean | undefined;
    /** The verdicts the engine marked as different from the rest ({@link judgeOutliersOf}), for a run
     *  whose sample must be seen ({@link sampleRequired}); absent when they could not be computed. */
    marked?: readonly number[] | undefined;
    now?: number | undefined;
  }): { ok: true; status: BulkRunStatus; triggerId: string }
    | { ok: false; reason: 'probe_required'; probe: BulkProbeBlock }
    | { ok: false; reason: 'first_judged_run'; firstRun: BulkFirstRunBlock }
    | { ok: false; reason: 'sample_unseen'; sample: BulkSampleBlock }
    | { ok: false; reason: 'unsourced_unseen'; unsourced: { seen: number; targets: number } }
    | { ok: false; reason: 'not_found' | 'wrong_phase' | 'checksum' | 'nothing_to_apply' | 'bad_max_targets' | 'unmeasured_unconfirmed' | 'mail_api' | 'shopify_off' | 'outliers_unknown' | 'purged' | UndoRefusal } {
    const run = this.runRow(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (run.purged_at !== null) return { ok: false, reason: 'purged' };
    if (run.phase !== 'previewed' || run.list_state === 'pending') return { ok: false, reason: 'wrong_phase' };
    // Not through with its preview until its definitions are bound: a checksum without them would
    // approve values without the types they are written as.
    if (this.unboundMetafieldRun(run)) return { ok: false, reason: 'wrong_phase' };
    if (this.isShopifyRunSwitchedOff(run)) return { ok: false, reason: 'shopify_off' };
    if (contractWritesMail(run.target_system, run.contract_json)) return { ok: false, reason: 'mail_api' };
    if (params.checksum !== this.computeChecksum(runId)) return { ok: false, reason: 'checksum' };
    // An unmeasured apply run is approved only with the confirmation. An undo's form is measured on
    // its own rows, so it can be unmeasured where its source's was not (a Shopify undo writing back
    // an empty description), or the form may have become unmeasured after its chain's apply run was
    // approved: it needs the confirmation only where neither that apply run nor an earlier approval
    // of its own gave it. It is never refused for good: with the confirmation it is approved.
    if (this.writeFormOfRun(run) === 'unmeasured' && params.unmeasuredConfirmed !== true
      && (run.kind === 'apply' || !this.unmeasuredConfirmedFor(run))) {
      return { ok: false, reason: 'unmeasured_unconfirmed' };
    }
    const writing = this.countWriting(runId);
    if (writing === 0) return { ok: false, reason: 'nothing_to_apply' };
    const maxTargets = params.maxTargets ?? writing;
    if (!Number.isInteger(maxTargets) || maxTargets < 1 || maxTargets > writing) return { ok: false, reason: 'bad_max_targets' };
    if (maxTargets > 1) {
      const coverage = this.probeCoverage(run);
      if (!coverage.holds) return { ok: false, reason: 'probe_required', probe: { missing: coverage.missing, step: null } };
    }
    // Before the atomic check: an atomic judged run past the first run's size is held for want of
    // that run, which is the reason the owner can act on.
    const firstRun = this.firstJudgedRunMissing(run, maxTargets);
    if (firstRun.length > 0) return { ok: false, reason: 'first_judged_run', firstRun: { max: FIRST_JUDGED_RUN_MAX, missing: firstRun } };
    // Past its host's first run, a judged run is approved only once the owner's page showed its
    // sample and every verdict marked as different. Without the marks the approval waits for them.
    if (this.sampleRequiredOf(run)) {
      if (params.marked === undefined) return { ok: false, reason: 'outliers_unknown' };
      const sample = this.sampleOf(runId, params.marked);
      if (sample.seen < sample.total) return { ok: false, reason: 'sample_unseen', sample };
    }
    // Nothing marked goes out unseen (U-638): every target the approval's sentence counts as stating
    // a claim nothing it read carries came on screen on the owner's page, or the owner took it out.
    if (run.kind === 'apply') {
      const marked = this.unsourcedTargets(runId);
      if (marked.seen < marked.seqs.length) return { ok: false, reason: 'unsourced_unseen', unsourced: { seen: marked.seen, targets: marked.seqs.length } };
    }
    // An atomic run capped below its size could only ever stop half written.
    if (run.atomic === 1 && maxTargets !== writing) return { ok: false, reason: 'bad_max_targets' };
    // The confirmation is kept with the approval, which is what the effect and a resume read it from
    // ({@link writeFormUnconfirmed}): a caller that did not record it there gets it recorded.
    const recorded = params.approvedBy ?? null;
    const approvedBy = params.unmeasuredConfirmed === true && !approvalConfirmsUnmeasured(recorded) ? withUnmeasuredConfirmed(recorded) : recorded;
    const now = params.now ?? Date.now();
    const db = this.engineDb.getDb();
    let triggerId = '';
    // The first judged run checked again under the write lock: an undo of the earlier run that
    // finished since the check above leaves it no proof (it is undone, its confirmation cleared).
    let lateFirstRun: string[] = [];
    const moved = db.transaction((): UndoRefusal | 'purged' | boolean => {
      // In the same transaction as the arming, and an IMMEDIATE one: it takes the write lock
      // before the check, so an approve or resume of another run of the family in another
      // process waits for this one and then sees it, instead of checking a state this one is
      // about to change. (A deferred transaction would let both check, and fail the one that
      // checked first and writes last with SQLITE_BUSY_SNAPSHOT instead of a refusal.)
      const fresh = this.runRow(runId);
      // Emptied by another process since the check above: refused as emptied, before anything
      // else, so the run is not armed again with nothing left to approve.
      if (fresh !== undefined && fresh.purged_at !== null) return 'purged';
      const blocked = this.writeBlocked(run);
      if (blocked !== null) return blocked;
      // A run moved on meanwhile is refused for that (`wrong_phase`), before the first judged run.
      if (fresh?.phase !== 'previewed') return false;
      lateFirstRun = this.firstJudgedRunMissing(run, maxTargets);
      if (lateFirstRun.length > 0) return false;
      const res = db.prepare(
        `UPDATE bulk_runs SET phase = 'approved', approved_by = ?, approved_at = ?, approval_checksum = ?,
           max_targets = ?, first_approved_max = ?, expires_at = ?, halt_reason = NULL
         WHERE id = ? AND phase = 'previewed'`,
      ).run(approvedBy, new Date(now).toISOString(), params.checksum, maxTargets, maxTargets,
        this.approvalWindow(writing, now), runId);
      if (res.changes !== 1) return false;
      // An external run's preview is over once it is approved; its trigger must not fire
      // again into a run that is no longer planned.
      new TriggerStore(this.engineDb).remove(bulkPreviewTriggerId(runId));
      triggerId = this.armTrigger(run, now);
      return true;
    }).immediate();
    if (typeof moved === 'string') return { ok: false, reason: moved };
    if (lateFirstRun.length > 0) return { ok: false, reason: 'first_judged_run', firstRun: { max: FIRST_JUDGED_RUN_MAX, missing: lateFirstRun } };
    if (!moved) return { ok: false, reason: 'wrong_phase' };
    return { ok: true, status: this.getStatus(runId)!, triggerId };
  }

  /**
   * Resume an approved run that stopped (a halt, an expired window, a loop that died):
   * a fresh human confirmation of the same approval. The checksum must still match the
   * one approved; the window restarts, the halt clears, failed and conflicting targets
   * are retried, and the trigger is due again.
   */
  resume(runId: string, params: {
    checksum: string; maxTargets?: number | undefined;
    /** As at {@link approve}: the engine's marks, for a resume that widens a run that needs its sample seen. */
    marked?: readonly number[] | undefined;
    /** The owner's confirmation that the run writes an unmeasured form no approval confirmed
     *  ({@link writeFormUnconfirmed}); asked only of such a run. */
    unmeasuredConfirmed?: boolean | undefined;
    /** Who confirmed it, as the route records an approval (`{ auth }` as JSON). */
    confirmedBy?: string | undefined;
    now?: number | undefined;
  }):
    { ok: true; status: BulkRunStatus; triggerId: string }
    | { ok: false; reason: 'probe_required'; probe: BulkProbeBlock }
    | { ok: false; reason: 'first_judged_run'; firstRun: BulkFirstRunBlock }
    | { ok: false; reason: 'sample_unseen'; sample: BulkSampleBlock }
    | { ok: false; reason: 'not_found' | 'wrong_phase' | 'checksum' | 'bad_max_targets' | 'unmeasured_unconfirmed' | 'mail_api' | 'shopify_off' | 'outliers_unknown' | 'purged' | 'source_undone' | UndoRefusal } {
    const run = this.runRow(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (run.purged_at !== null) return { ok: false, reason: 'purged' };
    if (run.phase !== 'approved' && run.phase !== 'writing') return { ok: false, reason: 'wrong_phase' };
    if (this.unboundMetafieldRun(run)) return { ok: false, reason: 'wrong_phase' };
    // Final, as in the preview: a definition gone or changed since the approval is the plan's.
    if (run.halt_reason === BULK_HALT_REASONS.metafieldDefinitionRefused) return { ok: false, reason: 'wrong_phase' };
    if (this.isShopifyRunSwitchedOff(run)) return { ok: false, reason: 'shopify_off' };
    if (contractWritesMail(run.target_system, run.contract_json)) return { ok: false, reason: 'mail_api' };
    if (params.checksum !== run.approval_checksum || params.checksum !== this.computeChecksum(runId)) {
      return { ok: false, reason: 'checksum' };
    }
    // An unmeasured form no approval confirmed (measured when the run, or an undo's chain, was
    // approved, and unmeasured now): the owner confirms it here. Whatever the run halted on, it goes
    // on only with that, and with it, it goes on: an undo is not left stuck for want of it.
    const confirming = this.writeFormUnconfirmed(runId);
    if (confirming && params.unmeasuredConfirmed !== true) return { ok: false, reason: 'unmeasured_unconfirmed' };
    // A resume may widen the cap — after a confirmed probe, the way from one target to N.
    let maxTargets = run.max_targets;
    if (params.maxTargets !== undefined) {
      const writing = this.countWriting(runId);
      maxTargets = params.maxTargets;
      if (!Number.isInteger(maxTargets) || maxTargets < 1 || maxTargets > writing) return { ok: false, reason: 'bad_max_targets' };
    }
    // Also when the cap stays: a run approved for more than one target under an earlier rule,
    // or before its probe stopped holding, must not go on wide.
    if ((maxTargets ?? this.countWriting(runId)) > 1) {
      const coverage = this.probeCoverage(run);
      if (!coverage.holds) return { ok: false, reason: 'probe_required', probe: { missing: coverage.missing, step: this.probeStep(run) } };
    }
    // Also when the cap stays, like the probe: a run approved wide before this rule must not go on.
    // Before the atomic check, as in the approval: the reason the owner can act on comes first.
    const firstRun = this.firstJudgedRunMissing(run, maxTargets ?? this.countWriting(runId));
    if (firstRun.length > 0) return { ok: false, reason: 'first_judged_run', firstRun: { max: FIRST_JUDGED_RUN_MAX, missing: firstRun } };
    // A resume that writes further than the approval did, on a run that needs its sample seen now:
    // as at the approval. Whether it needs one can change after the approval (the owner confirmed an
    // earlier run on the host and form since), so it is asked here, not taken from then.
    if (this.sampleAtResume(run, maxTargets)) {
      if (params.marked === undefined) return { ok: false, reason: 'outliers_unknown' };
      const sample = this.sampleOf(runId, params.marked);
      if (sample.seen < sample.total) return { ok: false, reason: 'sample_unseen', sample };
    }
    if (params.maxTargets !== undefined && run.atomic === 1 && params.maxTargets !== this.countWriting(runId)) return { ok: false, reason: 'bad_max_targets' };
    const now = params.now ?? Date.now();
    const db = this.engineDb.getDb();
    let triggerId = '';
    // Checked again under the write lock, as in the approval.
    let lateFirstRun: string[] = [];
    const moved = db.transaction((): UndoRefusal | 'source_undone' | 'purged' | boolean => {
      const fresh = this.runRow(runId);
      // As in the approval: emptied by another process since the check above is refused as such.
      if (fresh !== undefined && fresh.purged_at !== null) return 'purged';
      const blocked = this.writeBlocked(run);
      if (blocked !== null) return blocked;
      if (this.undoStands(runId)) return 'source_undone';
      // As in the approval: a run moved on meanwhile is refused for that first.
      const phaseNow = fresh?.phase;
      if (phaseNow !== 'approved' && phaseNow !== 'writing') return false;
      lateFirstRun = this.firstJudgedRunMissing(run, maxTargets ?? this.countWriting(runId));
      if (lateFirstRun.length > 0) return false;
      const res = db.prepare(
        `UPDATE bulk_runs SET halt_reason = NULL, stop_requested_at = NULL, expires_at = ?, targets_failed = 0, max_targets = ?
         WHERE id = ? AND phase IN ('approved','writing')`,
      ).run(this.approvalWindow(this.countWriting(runId), now), maxTargets, runId);
      if (res.changes !== 1) return false;
      // The confirmation joins the approval, which keeps what it recorded: read under the lock, so
      // a confirmation another resume added meanwhile is not lost.
      if (confirming && fresh !== undefined && !approvalConfirmsUnmeasured(fresh.approved_by)) {
        db.prepare('UPDATE bulk_runs SET approved_by = ? WHERE id = ?')
          .run(withUnmeasuredConfirmed(fresh.approved_by, { resumeConfirmedBy: confirmerOf(params.confirmedBy) }), runId);
      }
      // Not a target that failed on what it would send (`secret`): that fails the same way every
      // time, so retrying it first would halt a small run again at the same place and the rest
      // would never be written. It stays failed; the resume carries on with the others.
      // Nor a target left out when it was planned (`invalid`): it is never written, so there is
      // nothing to retry, and its error is the reason the run page shows for it.
      db.prepare(`UPDATE bulk_targets SET error = NULL, claimed_at = NULL WHERE run_id = ? AND applied_at IS NULL AND error IS NOT NULL AND error != 'secret' AND change != 'invalid'`)
        .run(runId);
      triggerId = this.armTrigger(run, now);
      return true;
    }).immediate();
    if (typeof moved === 'string') return { ok: false, reason: moved };
    if (lateFirstRun.length > 0) return { ok: false, reason: 'first_judged_run', firstRun: { max: FIRST_JUDGED_RUN_MAX, missing: lateFirstRun } };
    if (!moved) return { ok: false, reason: 'wrong_phase' };
    return { ok: true, status: this.getStatus(runId)!, triggerId };
  }

  /**
   * Why a run may not be approved or resumed now, or null. A run, its undos, their undos and
   * so on — one family, linked by `source_run_id` — write the same targets in opposite
   * directions, so no run is started while another of its family may write:
   *  - an undo waits while its source may write (`source_running`), any run while another
   *    run of its family may (`undo_open`);
   *  - an undo whose plan misses a target its source has applied since the planning would
   *    finish, report the source undone, and leave that target written (`undo_stale`). An undo
   *    of a source already undone is refused the same way: there is nothing left for it in the
   *    source's rows, and taking back what an undo of the later undo wrote again is that undo's
   *    job. (A source only partly taken back by another undo is not refused: each target is
   *    still checked against the state the source wrote, so nothing is overwritten unseen.)
   *    And an undo planned before an undo of another undo of its source wrote the source's
   *    values back: those are that run's writes now.
   *
   * "May write" means approved or writing and NOT halted. Two states are left out
   * on purpose, and each would look like a gap to a reader who does not know why:
   *  - A previewed undo holds nothing. No route discards a previewed run and the prune takes
   *    only apply runs (and, planned by anyone but the owner, only that planner's own), so an
   *    undo that is never approved would hold its source for good.
   *    The window it leaves closes at its approval: this check runs there, and `undo_stale`
   *    refuses a plan the source has written past.
   *  - A halted undo holds nothing either, for the same reason: it may never be resumed (an
   *    expired window, a checksum halt), and nothing withdraws it. When it is resumed, this
   *    check runs again.
   *
   * A guard whose precondition fails together with the thing it guards against would hold the
   * family still for good after a crash — a live claim left by a dead loop, say. So it reads
   * only states a human can move on (approve, resume), never one only a lost process could.
   *
   * What it does not cover: a second loop on the same run. The product runs one loop per run
   * (one trigger, and a lease across engine processes); a second one exists only when two
   * engines share one data directory, and a halt set by one loop does not stop the other's
   * write in flight.
   */
  /**
   * An undo of `sourceRunId` may put back a run further up its chain that an undo took back before
   * the phase it stood in was stored (v79), with a halt reason: it stood halted or aborted, and
   * which one is not known. Refused for any such run above the source, not only one this undo
   * would put back (an even distance up): such chains predate v79, and refusing is the safe side.
   * Bounded like `listFormOfFamily`: a cycle or an overlong chain ends the walk instead of hanging
   * the caller; a chain no run of the product writes, so nothing past that point is refused here.
   */
  private phaseNotKept(sourceRunId: string): boolean {
    const seen = new Set<string>([sourceRunId]);
    let up = this.runRow(sourceRunId)?.source_run_id ?? null;
    for (let depth = 0; up !== null && !seen.has(up) && depth < 64; depth++) {
      seen.add(up);
      const r = this.runRow(up);
      if (!r) return false;
      if (r.phase === 'undone' && r.phase_before_undo === null && r.halt_reason !== null) return true;
      up = r.source_run_id;
    }
    return false;
  }

  /**
   * Whether a finished undo of `runId` stands (`source_undone`): a run the owner took back is not
   * written on, though a target its undo left unclear or in conflict keeps it from reading as
   * undone. Going on would send the targets it never sent. Asked only at a resume, after
   * {@link writeBlocked}: a run up for approval has no undo yet, and an undo refused as stale is
   * told that first. Only one still standing: an undo itself taken back (an undo of it finished)
   * gave the run's changes back, and with them the way on. A halted undo does not count, as it
   * holds nothing in {@link writeBlocked}: it may never be resumed, and nothing withdraws it.
   */
  private undoStands(runId: string): boolean {
    return this.engineDb.getDb().prepare(
      `SELECT 1 FROM bulk_runs WHERE source_run_id = ? AND kind = 'undo' AND phase = 'done' LIMIT 1`,
    ).get(runId) !== undefined;
  }

  private writeBlocked(run: RunRow): UndoRefusal | null {
    const open = this.openInFamily(run.id, run.id);
    if (open !== null) return open === run.source_run_id ? 'source_running' : 'undo_open';
    if (run.kind !== 'undo' || run.source_run_id === null) return null;
    if (this.phaseNotKept(run.source_run_id)) return 'phase_not_kept';
    const src = this.runRow(run.source_run_id);
    if (!src) return null;
    if (src.phase === 'undone') return 'undo_stale';
    // The same once an undo of an undo of the source (another one, or this one halted) wrote the
    // source's values back after this undo was planned ({@link flipChain}): what this one would
    // take back is that run's write now, and taking it back is the job of an undo of that run.
    // A send of that run without a clear answer (not refused) counts too: it may have landed.
    const rewritten = this.engineDb.getDb().prepare(
      `SELECT 1 FROM bulk_runs s JOIN bulk_runs x ON x.source_run_id = s.id
         WHERE s.source_run_id = ?
           AND (x.created_at > ? OR (x.created_at = ? AND x.rowid > (SELECT rowid FROM bulk_runs WHERE id = ?)))
           AND EXISTS (SELECT 1 FROM bulk_targets t WHERE t.run_id = x.id AND (t.applied_at IS NOT NULL OR t.unknown_sends > 0))
         LIMIT 1`,
    ).get(src.id, run.created_at, run.created_at, run.id);
    if (rewritten !== undefined) return 'undo_stale';
    const missing = this.engineDb.getDb().prepare(
      `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND ${undoEligible(externalHostOf(src.target_system) !== null)}
         AND seq NOT IN (SELECT source_seq FROM bulk_targets WHERE run_id = ? AND source_seq IS NOT NULL)`,
    ).get(src.id, run.id) as { n: number };
    return missing.n > 0 ? 'undo_stale' : null;
  }

  /**
   * A run of `runId`'s family, other than `exceptRunId`, that is approved or writing and not
   * halted — its id, or null. The family is every run reached from the first one of the chain
   * (followed up by `source_run_id`) by following `source_run_id` down.
   */
  private openInFamily(runId: string, exceptRunId: string | null): string | null {
    let root = runId;
    const seen = new Set<string>();
    for (;;) {
      seen.add(root);
      const up = this.runRow(root)?.source_run_id ?? null;
      if (up === null || seen.has(up)) break;
      root = up;
    }
    const row = this.engineDb.getDb().prepare(OPEN_IN_FAMILY_SQL).get(root, exceptRunId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * Plan the undo of a run (PRD §3.5): a NEW run, previewed, over the targets the source
   * applied and nobody took back since — for an external run also those whose write failed,
   * see {@link undoEligible} — in reverse order. Each undo target expects the
   * state the source wrote and writes the source's before-image back — or removes what
   * the source created. It is approved like any run (a second approval), and its effect
   * finds a target someone else changed in between by that expectation: a conflict,
   * shown, not overwritten. An undo of an undo is the same mechanism.
   */
  planUndo(sourceRunId: string, params: { createdBy?: string | undefined; ownerWatching?: boolean } = {}):
    { ok: true; status: BulkRunStatus; dropped: readonly BulkDroppedRun[] } | { ok: false; reason: 'not_found' | 'not_undoable' | 'nothing_to_undo' | 'atomic_partial' | 'undo_open' | 'mail_api' | 'phase_not_kept' | 'purged' } {
    const src = this.runRow(sourceRunId);
    if (!src) return { ok: false, reason: 'not_found' };
    const refused = this.undoPlanRefusal(src);
    if (refused !== null) return { ok: false, reason: refused };
    const db = this.engineDb.getDb();
    const external = externalHostOf(src.target_system) !== null;
    const rows = db.prepare(
      `SELECT seq, target_key, change, before, after_planned, after_actual, target_title, target_handle, before_grants, write_grants,
         read_connection_id, read_grant_id, write_connection_id, write_grant_id,
         target_image_n, target_image_of, target_parent, target_image_shared FROM bulk_targets
       WHERE run_id = ? AND ${undoEligible(external)}
       ORDER BY seq DESC`,
    ).all(sourceRunId) as ({ seq: number; target_key: string; change: BulkChange; before: string | null; after_planned: string | null; after_actual: string | null; target_title: string | null; target_handle: string | null; before_grants: string | null; write_grants: string | null } & ConnectionColumns & ImageColumns)[];
    if (rows.length === 0) return { ok: false, reason: 'nothing_to_undo' };

    const htmlFields = this.htmlFieldsOf(sourceRunId);
    const metafields = external && this.shopifyFormOfRun(src) === 'shopify_product_metafields';
    const planned = rows.map((r) => {
      const t = this.toApplyTarget({ ...r, source_seq: null });
      // An external target is expected to hold what the host kept of the write, read back
      // after it — not what was sent (build plan B §2.4). Local targets hold what was sent.
      const actual = r.after_actual === null ? null : JSON.parse(this.engineDb.dec(r.after_actual)) as ActualImage;
      // A metafield write's own digests go along: the undo's write must find exactly them.
      const expected: BeforeImage = actual === null ? t.after
        : actual.digests === undefined ? { absent: false, value: actual.value } : { absent: false, value: actual.value, digests: actual.digests };
      // An external undo sends, per target, only fields its source sent there: the probe its
      // source wrote under (or, for an undo, none at all — `probeHolds`) tells what the verb does
      // to fields a write leaves out, and that carries over only to the same set of fields.
      const after = external ? onlySentFields(t.expected, metafields ? withoutUnsentMetafields(t.expected, t.after) : t.after) : t.expected;
      // A metafield undo reads back, and expects, only the fields it writes: its source's write
      // was read back over every bound field, one the judge left empty among them.
      const held = metafields ? onlyFieldsOf(expected, after) : expected;
      const change: ApplyTarget['change'] = after.absent ? 'delete' : expected.absent ? 'create' : 'update';
      // Both images an undo target holds come from its source: what the source read before it
      // wrote (the undo's after-state) and what the write left (its before-image). So its read
      // side is the source's two sides merged; its own write records itself when it is sent.
      // An external target's side is recorded whenever a request was sent for it, so a side left
      // NULL there is one from before v43: unknown, not absent. Merged with a recorded side it
      // leaves the grant unknown rather than letting the other side name it.
      const sides = [connectionOf(r.read_connection_id, r.read_grant_id), connectionOf(r.write_connection_id, r.write_grant_id)];
      const merged = mergeConnections(sides);
      const read = external && merged !== null && sides.includes(null) ? { id: merged.id, grantId: null } : merged;
      // Condition (b): a value the store kept with markup the run never sent was never the
      // owner's state, so it is not written back — wherever down the family it comes from.
      // And a value an earlier write of another family left marked, read as the source's
      // before-image while that write was still unmarked or before the refusal existed.
      const tainted = !after.absent && ((htmlFields.length > 0 && this.restoresShopAddedMarkup(sourceRunId, r.seq, after.value, htmlFields))
        || this.shopMarkedWriteOf(t.key, after.value, sourceRunId) !== null);
      // The data-store stamps (`_source_grants`): the undo writes back the stamp the row held
      // before its source wrote it, and expects the one that write carried — so an undo of this
      // undo writes that one back in turn. The source's own target stamp is set only on an undo.
      // Where the source deleted the row, the undo re-creates it: {@link recreatedGrants}.
      const writeGrants = r.change === 'delete' ? recreatedGrants(t.beforeGrants) : t.beforeGrants;
      const beforeGrants = t.writeGrants !== undefined ? t.writeGrants : grantsOfCell(src.planner_grants);
      // The title the source's read stored goes along as it is (the same key encrypts both rows), so
      // the owner taking a run back sees each product by its name; NULL stays NULL. Its handle too,
      // which tells two products of one title apart there as in the source. An image's position,
      // count, product and shared mark go along with its title.
      const image: readonly (number | null)[] = [r.target_image_n, r.target_image_of, r.target_parent, r.target_image_shared];
      return { key: t.key, sourceSeq: r.seq, expected: held, after, change, read, tainted, title: r.target_title, handle: r.target_handle, image, writeGrants, beforeGrants };
    });
    const id = randomUUID();
    const undoKinds = new Set(planned.map((t) => undoFor(t.expected)));
    const runUndo: UndoKind | 'mixed' = undoKinds.size === 1 ? [...undoKinds][0]! : 'mixed';
    function* hashParts(): Generator<string> {
      yield 'undo';
      yield sourceRunId;
      for (const t of planned) { yield String(t.sourceSeq); yield t.key; }
    }
    const insertTarget = db.prepare(
      `INSERT INTO bulk_targets (run_id, seq, target_key, change, undo, before, after_planned, source_seq, read_connection_id, read_grant_id, target_title,
         target_handle, before_grants, write_grants, target_image_n, target_image_of, target_parent, target_image_shared)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInvalid = db.prepare(
      `INSERT INTO bulk_targets (run_id, seq, target_key, change, source_seq, error, target_title, target_handle,
         target_image_n, target_image_of, target_parent, target_image_shared) VALUES (?, ?, ?, 'invalid', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let dropped: readonly BulkDroppedRun[] = [];
    // IMMEDIATE, and the source checked again under its lock: another process may have emptied the
    // source since the check above, after this one read its keys and before-images. An undo written
    // from them would hold them again, under a root the sweep no longer visits, and could still be
    // approved and written: an undo of a run whose page says it can no longer be undone.
    const inserted = db.transaction((): boolean => {
      if (this.isPurged(sourceRunId)) return false;
      // An undo reads and writes what its source did: it is contained wherever its source is,
      // before its row, in the same transaction (`containment.ts`).
      containRunFromRun(db, sourceRunId, id);
      // The undo writes the same host and paths as its source, under the same contract.
      db.prepare(
        `INSERT INTO bulk_runs (id, created_by, rule_hash, target_system, undo, phase, targets_total, atomic, kind,
           source_run_id, target_collection, target_collection_id, contract_json, principal, mandate_id, planner_untrusted, metafield_types)
         VALUES (?, ?, ?, ?, ?, 'previewed', ?, ?, 'undo', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, params.createdBy ?? null, this.engineDb.keyedHash(hashParts()), src.target_system, runUndo,
        // Only the owner's route plans an undo (§3.13 E6), so the undo is the owner's.
        // It writes the collection its source wrote: another one under the name halts it too.
        planned.length, src.atomic, sourceRunId, src.target_collection, src.target_collection_id, src.contract_json, ...planner(OWNER_PRINCIPAL),
        // It writes back what its source found, into rows that keep any mark they hold: it keeps
        // the source's mark. A row it re-creates is marked by the writer (`dataStoreWriter`).
        src.planner_untrusted === 0 ? 0 : 1,
        // It writes its source's metafields back as the types its source wrote them as.
        src.metafield_types);
      planned.forEach((t, seq) => {
        if (t.tainted) {
          insertInvalid.run(id, seq, this.engineDb.enc(t.key), t.sourceSeq, 'shop_added_markup' satisfies BulkInvalidReason, t.title, t.handle, ...t.image);
          return;
        }
        insertTarget.run(
          id, seq, this.engineDb.enc(t.key), t.change, undoFor(t.expected),
          this.engineDb.enc(JSON.stringify(t.expected)),
          t.after.absent ? null : this.engineDb.enc(JSON.stringify(t.after.value ?? null)),
          t.sourceSeq,
          t.read?.id ?? null, t.read?.grantId ?? null,
          t.title, t.handle,
          grantsCell(t.beforeGrants), grantsCell(t.writeGrants),
          ...t.image,
        );
      });
      // An undo is the owner's, planned on the owner's own route. Where the owner plans it
      // signed in by cookie (the web UI), the owner's rule, over all planners; otherwise (a token) only
      // runs already given up go, and runs over the cap stay rather than lose a preview nobody
      // gave up. The undo itself is not an apply run and does not count.
      // The plans it drops go back to the owner's page, the one place left that can say which are gone.
      if (params.ownerWatching === true) dropped = this.pruneUnapproved(OWNER_PRINCIPAL, 0, null, false);
      else {
        const total = (db.prepare(`SELECT COUNT(*) AS n FROM bulk_runs WHERE ${PRUNABLE_RUNS}`).get() as { n: number }).n;
        dropped = this.pruneUnapproved(OWNER_PRINCIPAL, Math.max(0, total - BULK_MAX_PREVIEWED_RUNS), null, true);
      }
      return true;
    }).immediate();
    if (!inserted) return { ok: false, reason: 'purged' };
    return { ok: true, status: this.getStatus(id)!, dropped };
  }

  /**
   * Whether an undo's after-state for one target restores, in an HTML field, a value that a write of
   * this family read back with markup it never sent (`shop_added_markup`). The after-state is the
   * undone target's before-image, which for an undo is its own source's `actual`: the chain is read
   * from there up through `source_run_id` and `source_seq`, whole (N3) — an intermediate undo whose
   * read-back held the same markup, sent by it and so unmarked, would otherwise launder it. The
   * undone target's own mark is not read: its `actual` is not what the undo writes, and its
   * before-image may hold the same markup from before the run, which restoring is.
   * Compared under `htmlEqualIgnoringLayout`, the loose direction: a reformatted copy of the value,
   * or one a store laid out with a line break more or less, still counts.
   */
  private restoresShopAddedMarkup(runId: string, seq: number, after: unknown, htmlFields: readonly string[]): boolean {
    if (after === null || typeof after !== 'object') return false;
    const restored = after as Record<string, unknown>;
    const step = this.engineDb.getDb().prepare(
      `SELECT t.after_actual, t.shop_added_markup, t.source_seq, r.source_run_id FROM bulk_targets t
         JOIN bulk_runs r ON r.id = t.run_id WHERE t.run_id = ? AND t.seq = ?`,
    );
    let at: { runId: string; seq: number } | null = { runId, seq };
    // Bounded like `listFormOfFamily`: one run per undo, and a cycle must not hang the planner. A
    // chain the walk cannot finish — past the bound, or broken — counts as restoring the mark: the
    // safe direction, since the value's origin is then not known.
    for (let depth = 0; at !== null; depth++) {
      if (depth > 64) return true;
      const row = step.get(at.runId, at.seq) as { after_actual: string | null; shop_added_markup: number; source_seq: number | null; source_run_id: string | null } | undefined;
      if (!row) return true;
      if (depth > 0 && row.shop_added_markup === 1 && row.after_actual !== null) {
        // A read-back that does not parse counts as restoring the mark: its value is not known.
        let kept: unknown;
        try { kept = (JSON.parse(this.engineDb.dec(row.after_actual)) as ActualImage).value; } catch { return true; }
        if (kept !== null && typeof kept === 'object') {
          const held = kept as Record<string, unknown>;
          if (htmlFields.some((f) => {
            const a = restored[f];
            const k = held[f];
            // Beyond the reading bounds the two are not parsed: counted as the same, the strict direction.
            return typeof a === 'string' && typeof k === 'string' && (!withinReadingBounds(a) || !withinReadingBounds(k) || htmlEqualIgnoringLayout(a, k));
          })) return true;
        }
      }
      at = row.source_run_id === null || row.source_seq === null ? null : { runId: row.source_run_id, seq: row.source_seq };
    }
    return false;
  }

  // ── The preview effect's reads and writes (bulk-preview.ts) ─────────────────

  getRunForPreview(runId: string): BulkRunForPreview | null {
    const r = this.runRow(runId);
    if (!r) return null;
    return { id: r.id, kind: r.kind, targetSystem: r.target_system, phase: r.phase, haltReason: r.halt_reason, contractJson: r.contract_json, delegatedPlanner: delegatedPlannerOf(r) };
  }

  /** Targets the preview has still to read, in seq order. A target read before — by an
   *  earlier tick, or another loop — is not read again (plan §6 Q7). */
  listUnread(runId: string): number[] {
    // A target whose read failed once comes last, so it cannot hold up the others.
    return (this.engineDb.getDb().prepare(
      `SELECT seq FROM bulk_targets WHERE run_id = ? AND change != 'invalid' AND before IS NULL
       ORDER BY error IS NOT NULL, seq`,
    ).all(runId) as { seq: number }[]).map((r) => r.seq);
  }

  /** The keys of a run's targets that are not invalid, in seq order: what a Shopify run's read
   *  grant is minted for on each tick (`bulk-shopify.ts`), from this table and nothing else. */
  externalTargetKeys(runId: string): string[] {
    return (this.engineDb.getDb().prepare(
      `SELECT target_key FROM bulk_targets WHERE run_id = ? AND change != 'invalid' ORDER BY seq`,
    ).all(runId) as { target_key: string }[]).map((r) => this.engineDb.dec(r.target_key));
  }

  /**
   * What an approved Shopify run's apply may send, from this run's rows and nothing else: its form,
   * the read of each writing target, and the write of the after-state each holds
   * (`withShopifyApply`). Null for a run that is not a Shopify run — one whose target system is not
   * a store host, or one with a writing target whose GID is not of its form's type (a product's, or
   * an image's), or one whose form cannot be told (no store list form in its family): no form is
   * assumed for it, so nothing is granted and its apply halts. An undo's rows hold the source's
   * before-images as their after-states, and its form is its source's, so the same holds for it.
   */
  shopifyApplyOf(runId: string): { form: ShopifyWriteForm; reads: string[]; writes: ShopifyWrite[]; markupRuleChanged: boolean; priceRuleChanged?: boolean; metafields?: { fields: string[]; unguarded: string[] } } | null {
    const run = this.runRow(runId);
    const host = run === undefined ? null : externalHostOf(run.target_system);
    if (run === undefined || host === null || !isShopifyStoreHostName(host)) return null;
    const form = this.shopifyFormOfFamily(run);
    // One case per form and none for anything else: a form added to the union is a type error here.
    let gidNumber: (gid: string) => number | null;
    switch (form) {
      case null: return null;
      case 'shopify_product_metafields': return this.shopifyMetafieldApplyOf(runId, run);
      // Its writes are granted here; its apply still halts before them (`translationWriteAccess`, bulk-apply.ts).
      case 'shopify_product_translation': return this.shopifyTranslationApplyOf(runId, run);
      case 'shopify_media_alt': gidNumber = mediaImageGidNumber; break;
      case 'shopify_product': gidNumber = productGidNumber; break;
    }
    const rows = this.engineDb.getDb().prepare(
      `SELECT seq, target_key, change, before, after_planned, source_seq, ${RESUMABLE_SQL} AS to_send FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL} ORDER BY seq`,
    ).all(runId) as { seq: number; target_key: string; change: BulkChange; before: string | null; after_planned: string | null; source_seq: number | null; to_send: number }[];
    // `descriptionHtml` always on the product form, whatever list form is found (fail-closed).
    const html = form === 'shopify_product' ? [...new Set([...this.htmlFieldsOf(runId), 'descriptionHtml'])] : [];
    const reads: string[] = [];
    const writes: ShopifyWrite[] = [];
    let ruleRefused = false;
    for (const r of rows) {
      const key = this.engineDb.dec(r.target_key);
      if (gidNumber(key) === null) return null;
      reads.push(key);
      if (r.change === 'update' && r.after_planned !== null) {
        // An after-state that does not parse is left out like a write the check refuses.
        const after = this.parsedObject(r.after_planned);
        if (after === undefined) continue;
        // Left out, not refused: no grant is minted for it, so its request is refused before it is
        // sent and the apply halts (`contract`). Nothing else changes here — this is also what the
        // approve and resume routes ask whether a run is a Shopify run.
        if (html.length > 0) {
          const minted = this.mintsHtml(run, key, r, after, html, host);
          if (minted !== 'minted') {
            // Only a target still to be written names the cause: one already written is not sent again,
            // and its refusal leaves it out as before, without halting the rest of the run.
            if (minted === 'rule' && r.to_send === 1) ruleRefused = true;
            continue;
          }
        }
        writes.push({ form, gid: key, after });
      }
    }
    // A write the current rule refused, in a run previewed under an older rule or before the
    // version was kept: the run halts with that cause before anything is sent
    // (`BULK_HALT_REASONS.markupRuleChanged`, bulk-apply.ts). In a run previewed under the current
    // rule the same refusal stays `contract`: the rule did not change, the ledger did.
    const markupRuleChanged = ruleRefused && (run.markup_rule_version === null || run.markup_rule_version < MARKUP_RULE_VERSION);
    return { form, reads, writes, markupRuleChanged };
  }

  /**
   * The markup check once more before a Shopify product write is minted (PRD shopify-preset §21.2
   * item 3): where the run's list form names the field HTML, the preview or the settle step passed
   * the same check on the same two values, so a failure here means the ledger changed after that,
   * the call sites disagree, or the rule changed in an engine upgrade. A product run whose list form
   * is not found still has `descriptionHtml` checked here as HTML ({@link htmlFieldsOf}, fail-closed),
   * so it may leave out a write the preview passed as text: the run halts, it never writes more.
   * A field the after-state leaves as its before-image is not checked, as at
   * the settle step. An undo is not checked against the rule: its after-state is its source's
   * before-image, which the rule would read as added. In its place each HTML field must be that
   * before-image byte for byte — the ledger checked against itself, not a security bound.
   * `rule` where the rule's check is the one reason a write is left out, `refused` for any other.
   */
  private mintsHtml(
    run: RunRow, key: string, row: { before: string | null; source_seq: number | null }, after: Record<string, unknown>,
    html: readonly string[], host: string,
  ): 'minted' | 'rule' | 'refused' {
    const fields = html.filter((f) => Object.hasOwn(after, f));
    if (fields.length === 0) return 'minted';
    if (run.kind === 'undo') {
      if (run.source_run_id === null || row.source_seq === null) return 'refused';
      const src = this.engineDb.getDb().prepare('SELECT before FROM bulk_targets WHERE run_id = ? AND seq = ?')
        .get(run.source_run_id, row.source_seq) as { before: string | null } | undefined;
      if (!src || src.before === null) return 'refused';
      const image = this.parsedImage(src.before);
      if (image === undefined || image.absent || image.value === null || typeof image.value !== 'object') return 'refused';
      const held = image.value as Record<string, unknown>;
      if (!fields.every((f) => Object.hasOwn(held, f) && canonicalJson(held[f]) === canonicalJson(after[f]))) return 'refused';
      // The planning check once more, both terms of it: the ledger may have changed since `planUndo`
      // read the chain or the marks of other families, and an after-state equal to the source's
      // before-image passes the check above.
      return !this.restoresShopAddedMarkup(run.source_run_id, row.source_seq, after, fields)
        && this.shopMarkedWriteOf(key, after, run.source_run_id) === null ? 'minted' : 'refused';
    }
    const image = row.before === null ? null : this.parsedImage(row.before);
    // A before-image that does not parse: the write is left out, so the apply halts
    // before it sends (`contract`), rather than this read throwing out of the grant.
    if (image === undefined) return 'refused';
    const prior = image === null || image.absent || image.value === null || typeof image.value !== 'object'
      ? {} : image.value as Record<string, unknown>;
    const startDomains = this.startDomainsOfRow(run) ?? [];
    // `rule` only where the rule's check is the one reason: a field left out for anything else
    // (not text, not in its canonical bytes) is the ledger's own, and stays `refused`.
    let byRule = false;
    for (const f of fields) {
      const value = after[f];
      const was = prior[f];
      if (value === was) continue;
      // Canonical bytes: the parser drops what it cannot place (a `<body onload>`), so a value the
      // check passes must also be the bytes it reads.
      // The check first: it reads the value only within the reading bounds, and the canonical
      // form is parsed only for a value it passed.
      if (typeof value !== 'string') return 'refused';
      // Minted for a Shopify run only (`shopifyApplyOf`), whose shop runs no shortcodes.
      if (!checkMarkup({ before: typeof was === 'string' ? was : null, after: value, storeHost: host, startDomains, runsShortcodes: false }).ok) {
        byRule = true;
        continue;
      }
      if (canonicalHtml(value) !== value) return 'refused';
    }
    return byRule ? 'rule' : 'minted';
  }

  /**
   * The latest write, in any run but `exceptRun` and in any family, whose read-back of the target
   * `key` was marked (`shop_added_markup`) and equals `value` under `htmlEqualIgnoringLayout` — the
   * loose direction: a reformatted copy, or one laid out with a line break more or less, still counts —
   * in a field that could hold the markup:
   * one of the marked run's HTML fields that the write sent as text and the store kept otherwise
   * than `sameHtmlField` explains. A field the write did not send, or that came back as sent, is
   * the store's or lynox's own and marks nothing. The fields come from the marked write, not from
   * the run asking, so a run of another form reads the same marks. Its `applied_at`, or null when
   * there is none. A marked row whose key does not decrypt is read for every target, its value
   * deciding; one whose value does not decrypt or parse counts as equal: its value is not known.
   * Marked rows are few, and the key is stored encrypted, so they are read and compared here.
   */
  private shopMarkedWriteOf(key: string, value: unknown, exceptRun: string): { appliedAt: string | null } | null {
    if (value === null || typeof value !== 'object') return null;
    const now = value as Record<string, unknown>;
    const rows = this.engineDb.getDb().prepare(
      `SELECT run_id, target_key, after_planned, after_actual, applied_at FROM bulk_targets
        WHERE shop_added_markup = 1 AND after_actual IS NOT NULL AND run_id != ? ORDER BY applied_at DESC`,
    ).all(exceptRun) as { run_id: string; target_key: string; after_planned: string | null; after_actual: string; applied_at: string | null }[];
    for (const r of rows) {
      // `dec` hands back the stored text where it cannot decrypt, which never equals a key: the mark
      // would be skipped. A key that does not decrypt could be this target's, so the row is read as
      // one: its value decides, and only a target holding the marked value is refused.
      const rowKey = this.engineDb.decStrict(r.target_key);
      if (rowKey.ok && rowKey.text !== key) continue;
      const kept = (() => { try { return (JSON.parse(this.engineDb.dec(r.after_actual)) as ActualImage).value; } catch { return undefined; } })();
      const sent = r.after_planned === null ? undefined : this.parsedObject(r.after_planned);
      if (kept === undefined || sent === undefined) return { appliedAt: r.applied_at };
      if (kept === null || typeof kept !== 'object') continue;
      const held = kept as Record<string, unknown>;
      // Which fields the marked run sent as HTML is read from its list form; one that does not decrypt
      // or parse leaves them unknown, so the row counts as equal, like a value that cannot be read.
      let fields: readonly string[];
      try { fields = this.htmlFieldsOf(r.run_id); } catch { return { appliedAt: r.applied_at }; }
      const marked = fields.filter((f) => typeof sent[f] === 'string' && typeof held[f] === 'string'
        && !sameHtmlField(sent[f] as string, held[f] as string));
      // A value beyond the reading bounds is not parsed: it counts as the marked value, as down an
      // undo chain.
      if (marked.some((f) => typeof now[f] === 'string' && (!withinReadingBounds(now[f] as string)
        || !withinReadingBounds(held[f] as string) || htmlEqualIgnoringLayout(now[f] as string, held[f] as string)))) {
        return { appliedAt: r.applied_at };
      }
    }
    // A marked write whose run was emptied ({@link purgeIdleRuns}) keeps digests of its key and of
    // the values the store kept marked, taken where the check above reads them: the same check, on
    // digests. Only of the asking run's store: `exceptRun` is the run that asks, or the source an
    // undo asks for, which writes the same store.
    const purged = this.engineDb.getDb().prepare(
      `SELECT t.run_id, t.markup_key_hmac, t.markup_values, t.applied_at FROM bulk_targets t JOIN bulk_runs r ON r.id = t.run_id
        WHERE t.shop_added_markup = 1 AND t.markup_key_hmac IS NOT NULL AND t.run_id != ?
          AND r.target_system = (SELECT target_system FROM bulk_runs WHERE id = ?) ORDER BY t.applied_at DESC`,
    ).all(exceptRun, exceptRun) as { run_id: string; markup_key_hmac: string; markup_values: string | null; applied_at: string | null }[];
    if (purged.length === 0) return null;
    const fingerprint = this.markupKeyFingerprint();
    const digest = this.engineDb.keyedHash([MARKUP_KEY_DIGEST, key]);
    for (const r of purged) {
      const values = parsedMarkupValues(r.markup_values);
      const thisKey = values !== null && values.fp === fingerprint;
      if (thisKey && r.markup_key_hmac !== digest && r.markup_key_hmac !== MARKUP_KEY_UNKNOWN) continue;
      if (!thisKey) {
        // Digests of another key, or none that parse: neither key nor value can be told, so any
        // product of this store holding one of the run's HTML fields counts as marked.
        let fields: readonly string[];
        try { fields = this.htmlFieldsOf(r.run_id); } catch { return { appliedAt: r.applied_at }; }
        if (fields.some((f) => typeof now[f] === 'string')) return { appliedAt: r.applied_at };
        continue;
      }
      if (values.all === true || values.pv !== MARKUP_PARSER_DIGESTS) return { appliedAt: r.applied_at };
      for (const [f, kept] of Object.entries(values.fields ?? {})) {
        const v = now[f];
        if (typeof v !== 'string') continue;
        if (kept === MARKUP_VALUE_ANY || !withinReadingBounds(v)
          || this.engineDb.keyedHash([MARKUP_VALUE_DIGEST, f, htmlLayoutForm(v)]) === kept) return { appliedAt: r.applied_at };
      }
    }
    return null;
  }

  /** A fingerprint of the hash key the markup digests are taken under ({@link MARKUP_KEY_FINGERPRINT}). */
  private markupKeyFingerprint(): string {
    return this.engineDb.keyedHash([MARKUP_KEY_FINGERPRINT]);
  }

  /**
   * What an emptied marked target keeps of the values its store kept, read as
   * {@link shopMarkedWriteOf} reads them before it is emptied: a value that does not parse, or
   * fields that cannot be told, counts as `all`; a field the write did not send, or that came back
   * as sent, marks nothing; a kept value past the reading bounds marks every value of its field.
   * Null where the row marks nothing (no kept object, or no field the store changed).
   */
  private markupValuesOf(runId: string, row: { after_planned: string | null; after_actual: string | null }): MarkupValues | null {
    const fp = this.markupKeyFingerprint();
    if (row.after_actual === null) return null;
    const kept = (() => { try { return (JSON.parse(this.engineDb.dec(row.after_actual!)) as ActualImage).value; } catch { return undefined; } })();
    const sent = row.after_planned === null ? undefined : this.parsedObject(row.after_planned);
    if (kept === undefined || sent === undefined) return { fp, all: true };
    if (kept === null || typeof kept !== 'object') return null;
    const held = kept as Record<string, unknown>;
    let fields: readonly string[];
    try { fields = this.htmlFieldsOf(runId); } catch { return { fp, all: true }; }
    const marked = fields.filter((f) => typeof sent[f] === 'string' && typeof held[f] === 'string'
      && !sameHtmlField(sent[f] as string, held[f] as string));
    if (marked.length === 0) return null;
    return {
      fp,
      pv: MARKUP_PARSER_DIGESTS,
      fields: Object.fromEntries(marked.map((f) => [f, withinReadingBounds(held[f] as string)
        ? this.engineDb.keyedHash([MARKUP_VALUE_DIGEST, f, htmlLayoutForm(held[f] as string)]) : MARKUP_VALUE_ANY])),
    };
  }

  /** A stored before-image, or undefined where the row does not decrypt or parse as one. */
  private parsedImage(stored: string): BeforeImage | undefined {
    try {
      const image = JSON.parse(this.engineDb.dec(stored)) as unknown;
      return image !== null && typeof image === 'object' && typeof (image as { absent?: unknown }).absent === 'boolean' ? image as BeforeImage : undefined;
    } catch { return undefined; }
  }

  /** A stored after-state as an object, or undefined where the row does not decrypt or parse as one. */
  private parsedObject(stored: string): Record<string, unknown> | undefined {
    try {
      const value = JSON.parse(this.engineDb.dec(stored)) as unknown;
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch { return undefined; }
  }

  /** An unread external target: its URL and planned after-state. */
  loadExternalTarget(runId: string, seq: number): { key: string; after: ExternalImage } | null {
    const r = this.engineDb.getDb().prepare(
      `SELECT target_key, after_planned FROM bulk_targets WHERE run_id = ? AND seq = ? AND change != 'invalid' AND before IS NULL`,
    ).get(runId, seq) as { target_key: string; after_planned: string | null } | undefined;
    if (!r || r.after_planned === null) return null;
    return { key: this.engineDb.dec(r.target_key), after: JSON.parse(this.engineDb.dec(r.after_planned)) as ExternalImage };
  }

  /**
   * Record what the preview read for one target: its before-image over F and the change
   * that follows, or why it cannot be planned. Only while the run is still `planned` and
   * the target unread, so a run that was dropped, or a target another loop read, is not
   * written twice.
   */
  recordRead(
    runId: string, seq: number,
    /** `linkDomain`: with `new_link_domain` or `new_link_domain_unread`, the domain the refused link points to (1010). */
    read: { before: Record<string, unknown>; digests?: Readonly<Record<string, string | null>>; outdated?: Readonly<Record<string, boolean>>; sources?: Readonly<Record<string, string | null>>; sourceLocale?: string } | { invalid: BulkInvalidReason; linkDomain?: string | undefined },
    /** The connection the before-image was read under; recorded with the image, never without it. */
    via: AttachedConnection | null = null,
    /** The after-state the read completed (a Shopify target's seo pair): stored with the image, in one transaction, and classified against. */
    completedAfter?: Readonly<Record<string, unknown>>,
    /** The title the same read answered: on a run compared in its store's saved form
     *  ({@link comparedInSavedForm}) classified with, and stored for the targets route to show the target
     *  by (`target_title`, at most {@link BULK_TARGET_TITLE_MAX} code points). Never the plan's
     *  title and never a model's: only the store's answer to this read comes in here. An image
     *  target of a Shopify image run (`shopify_media_alt`) is the one exception: its read answers
     *  no title, and the title its run's own media list answered (`recordListPage`) stays, with its
     *  position, count, product and shared mark; this parameter is not read for it. */
    titleNow?: string | null,
    /** The context C the same read answered (PRD shopify-preset §20.2 item 7): stored beside the
     *  image for the judge, never part of it — not compared, not diffed, not undone. */
    context?: Readonly<Record<string, unknown>>,
    /** The numbers and measures the same read holds, in any field (`sourceTokensOf`,
     *  bulk-unsourced.ts): stored beside the image as what the preview read, never as text, so the
     *  preview can mark a number the new text states that the read carries nowhere. */
    sourceNumbers?: readonly string[],
    /** The handle (a WooCommerce product's slug) the same read answered, beside its title: stored
     *  (`target_handle`, at most {@link BULK_TARGET_TITLE_MAX} code points) so the targets route can
     *  tell two targets of one title apart. Only the store's answer, never the plan's; never sent
     *  to a model. Written wherever the title is. */
    handleNow?: string | null,
  ): boolean {
    const db = this.engineDb.getDb();
    const handle = bulkTargetTitleCell(handleNow);
    const handleCell = handle === null ? null : this.engineDb.enc(handle);
    const guard = `run_id = ? AND seq = ? AND change != 'invalid' AND before IS NULL
      AND EXISTS (SELECT 1 FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL)`;
    // An image of a Shopify image run is named by what its run's media list answered: its read
    // leaves the title and the handle as they are. Decided by the run's form, never by the title.
    const runOfRead = this.runRow(runId);
    const keepsListName = runOfRead !== undefined && this.shopifyFormOfFamily(runOfRead) === 'shopify_media_alt';
    const nameSet = keepsListName ? '' : ', target_title = ?, target_handle = ?';
    const nameCells = (title: string | null): (string | null)[] => keepsListName ? [] : [title === null ? null : this.engineDb.enc(title), handleCell];
    if ('invalid' in read) {
      // A target left out for what its read held keeps the title that read answered, where given:
      // the owner sees which product was left out, and a run over products named by title sees
      // that the store has one of that title (`shopifyTitlesNotFound`).
      if (typeof titleNow === 'string' && !keepsListName) {
        const title = bulkTargetTitleCell(titleNow);
        return db.prepare(`UPDATE bulk_targets SET change = 'invalid', undo = NULL, error = ?, link_domain = ?, target_title = ?, target_handle = ? WHERE ${guard}`)
          .run(read.invalid, this.linkDomainCell(read.invalid, read.linkDomain), title === null ? null : this.engineDb.enc(title), handleCell, runId, seq, runId).changes === 1;
      }
      return db.prepare(`UPDATE bulk_targets SET change = 'invalid', undo = NULL, error = ?, link_domain = ? WHERE ${guard}`)
        .run(read.invalid, this.linkDomainCell(read.invalid, read.linkDomain), runId, seq, runId).changes === 1;
    }
    const row = db.prepare('SELECT target_key, after_planned FROM bulk_targets WHERE run_id = ? AND seq = ?').get(runId, seq) as { target_key: string; after_planned: string | null } | undefined;
    if (!row || row.after_planned === null) return false;
    const before: BeforeImage = {
      absent: false, value: read.before,
      ...(read.digests === undefined ? {} : { digests: read.digests }),
      ...(read.outdated === undefined ? {} : { outdated: read.outdated }),
      ...(read.sources === undefined ? {} : { sources: read.sources }),
      ...(read.sourceLocale === undefined ? {} : { sourceLocale: read.sourceLocale }),
    };
    // A before-image an earlier write left marked is the store's addition, not the
    // owner's state. Refused with the image kept, so the preview can name that write.
    const run = this.runRow(runId);
    if (run !== undefined && run.kind !== 'undo'
      && this.shopMarkedWriteOf(this.engineDb.dec(row.target_key), read.before, runId) !== null) {
      // The title this read answered goes along, so the owner sees which product was left out; an
      // image keeps the one its run's media list answered.
      return db.prepare(`UPDATE bulk_targets SET before = ?, change = 'invalid', undo = NULL, error = ?${nameSet} WHERE ${guard}`)
        .run(this.engineDb.enc(JSON.stringify(before)), 'before_has_shop_markup' satisfies BulkInvalidReason,
          ...nameCells(bulkTargetTitleCell(titleNow)), runId, seq, runId).changes === 1;
    }
    // Stored canonical in its HTML fields (1130): the preview checked this after-state against this
    // before-image just now, and the write sends what is stored.
    const after = this.canonicalAfterOf(runId, completedAfter ?? JSON.parse(this.engineDb.dec(row.after_planned)) as unknown, read.before, read.sources);
    // The before-image holds exactly F, so comparing whole images compares over F (§6 P4). A
    // judged target's after-state is its template until the verdict: its change is not known.
    const html = this.comparedAsHtml(runId);
    // A plan the store would save as the product already holds it is no change either (a SEO
    // title equal to the title it keeps): only with the title this read answered.
    const saved = titleNow !== undefined && this.comparedInSavedForm(runId)
      && sameValue(read.before, shopifySavedForm(after, titleNow), html);
    const change = (this.runRow(runId)?.judge_rule ?? null) !== null ? 'update' : saved ? 'unchanged' : classifyChange(before, after, html);
    return db.transaction((): boolean => {
      const stored = db.prepare(`UPDATE bulk_targets SET before = ?, change = ?, error = NULL, after_planned = ?, context = ?${nameSet}, source_numbers = ? WHERE ${guard}`)
        .run(
          this.engineDb.enc(JSON.stringify(before)), change, this.engineDb.enc(JSON.stringify(after)),
          context === undefined ? null : this.engineDb.enc(JSON.stringify(context)),
          ...nameCells(bulkTargetTitleCell(titleNow)),
          sourceNumbers === undefined ? null : this.engineDb.enc(JSON.stringify(sourceNumbers)), runId, seq, runId,
        ).changes === 1;
      if (stored) this.noteConnection(runId, seq, 'read', via);
      return stored;
    })();
  }

  /**
   * Merge `via` into a target's `read_*` or `write_*` pair, as {@link mergeConnections} merges
   * the requests of one stage: the first connection recorded sets both; a later one keeps the
   * grant only when it carries that same grant under that same id, and otherwise leaves it NULL
   * for good. A NULL grant is never filled in afterwards: a target that held data of two grants
   * does not come to name one of them. Also the run's summary, once: its first connection.
   * Nothing for `via === null` (a local target, or a stage that sent nothing).
   */
  private noteConnection(runId: string, seq: number, side: 'read' | 'write', via: AttachedConnection | null): void {
    if (via === null) return;
    const db = this.engineDb.getDb();
    const id = side === 'read' ? 'read_connection_id' : 'write_connection_id';
    const grant = side === 'read' ? 'read_grant_id' : 'write_grant_id';
    // Every right-hand side reads the row as it was before this statement (SQLite). A write side
    // first recorded on a target already marked sent: that earlier write left before v43 recorded
    // anything (`markSent` notes before it marks), under a grant nobody knows, so the grant stays
    // unknown rather than becoming this one.
    const unrecordedSend = side === 'write' ? 'write_sent = 1' : '0';
    db.prepare(
      `UPDATE bulk_targets SET ${id} = COALESCE(${id}, ?),
         ${grant} = CASE WHEN ${id} IS NULL THEN (CASE WHEN ${unrecordedSend} THEN NULL ELSE ? END)
           WHEN ${id} = ? AND ${grant} IS ? THEN ${grant} ELSE NULL END
       WHERE run_id = ? AND seq = ?`,
    ).run(via.id, via.grantId, via.id, via.grantId, runId, seq);
    db.prepare('UPDATE bulk_runs SET first_connection_id = ?, first_grant_id = ? WHERE id = ? AND first_connection_id IS NULL')
      .run(via.id, via.grantId, runId);
  }

  /**
   * A read that failed on the host's side (5xx, a timeout, a broken connection). The first
   * leaves the target unread, marked, to be read again after the others; the second makes
   * it `invalid` (`read_failed`). Returns what it did, or null when the run or target has
   * moved on.
   */
  recordReadFailure(runId: string, seq: number): 'retry' | 'invalid' | null {
    const db = this.engineDb.getDb();
    return db.transaction((): 'retry' | 'invalid' | null => {
      const row = db.prepare(
        `SELECT error FROM bulk_targets WHERE run_id = ? AND seq = ? AND change != 'invalid' AND before IS NULL
           AND EXISTS (SELECT 1 FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL)`,
      ).get(runId, seq, runId) as { error: string | null } | undefined;
      if (!row) return null;
      if (row.error === null) {
        db.prepare(`UPDATE bulk_targets SET error = 'read_failed' WHERE run_id = ? AND seq = ?`).run(runId, seq);
        return 'retry';
      }
      db.prepare(`UPDATE bulk_targets SET change = 'invalid', undo = NULL, error = 'read_failed' WHERE run_id = ? AND seq = ?`).run(runId, seq);
      return 'invalid';
    })();
  }

  /** Halt a preview that is still reading, keeping a reason already set. */
  haltPreview(runId: string, reason: BulkHaltReason): void {
    this.engineDb.getDb().prepare(
      `UPDATE bulk_runs SET halt_reason = ? WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL`,
    ).run(reason, runId);
  }

  /**
   * Close a preview: `planned` → `previewed`, and only when every target that is not
   * invalid holds a before-image (plan §6 Q4). A run approved with a target it never read
   * would compare that target against nothing. False when the run is not ready.
   */
  finishPreview(runId: string): boolean {
    const db = this.engineDb.getDb();
    return db.transaction((): boolean => {
      const unread = db.prepare(
        `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND change != 'invalid' AND before IS NULL`,
      ).get(runId) as { n: number };
      if (unread.n > 0) return false;
      const valid = db.prepare(`SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND change != 'invalid'`).get(runId) as { n: number };
      return db.prepare(
        // A run whose list is still being read has none of its targets yet: an empty unread set
        // says nothing about it.
        // A judged run is previewed by its verdicts (`finishJudge`), not by its reads.
        // The markup rule's version is the one the owner sees the values under (`MARKUP_RULE_VERSION`):
        // the oldest that read any of them. A run is stamped when it is planned, and a preview may
        // pause across an engine update, so this keeps the older stamp, and none where the run was
        // planned by an engine that stamped none (`heldUnderOlderParser`).
        `UPDATE bulk_runs SET phase = 'previewed', undo = ?, markup_rule_version = CASE WHEN markup_rule_version IS NULL THEN NULL ELSE MIN(markup_rule_version, ?) END WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL
           AND (list_state IS NULL OR list_state = 'done') AND judge_rule IS NULL`,
      ).run(valid.n > 0 ? 'restorable' : 'none', MARKUP_RULE_VERSION, runId).changes === 1;
    })();
  }

  /** The link domains the owner allowed at the start; empty where none were given. */
  startDomainsOf(runId: string): string[] {
    const run = this.runRow(runId);
    return run ? this.startDomainsOfRow(run) ?? [] : [];
  }

  /** The `unwritten_fields` cell: the list as JSON, encrypted as `refusal_detail` is (the rule's
   *  field names are kept as the rule is), or NULL for none. Only well-formed entries, so the cell
   *  never holds more than a field name of the rule and a known reason. */
  private unwrittenCellOf(unwritten: ReadonlyArray<BulkUnwrittenField> | undefined): string | null {
    const list = (unwritten ?? []).map(unwrittenShape).filter((u): u is BulkUnwrittenField => u !== null);
    return list.length === 0 ? null : this.engineDb.enc(JSON.stringify(list));
  }

  /** A stored `unwritten_fields` cell as the page reads it; a cell that does not decode reads as none. */
  private unwrittenOf(cell: string | null): BulkUnwrittenField[] {
    if (cell === null) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(this.engineDb.dec(cell)); } catch { return []; }
    return Array.isArray(parsed) ? parsed.map(unwrittenShape).filter((u): u is BulkUnwrittenField => u !== null) : [];
  }

  /** The `refusal_detail` cell of a refused target: the field, rule and bound, encrypted, only with
   *  `verdict_invalid` and only in the shape {@link BulkRefusalDetail} has. */
  private refusalDetailCell(reason: BulkInvalidReason, refusal: BulkRefusalDetail | undefined): string | null {
    if (reason !== 'verdict_invalid' || refusal === undefined) return null;
    const detail = refusalDetailShape(refusal);
    return detail === null ? null : this.engineDb.enc(JSON.stringify(detail));
  }

  /** A stored `refusal_detail` as the page reads it; a cell that does not decode to the shape reads as none. */
  private refusalDetailOf(cell: string): { refusalDetail: BulkRefusalDetail } | Record<string, never> {
    try {
      const detail = refusalDetailShape(JSON.parse(this.engineDb.dec(cell)) as unknown);
      return detail === null ? {} : { refusalDetail: detail };
    } catch {
      return {};
    }
  }

  /** The `link_domain` cell of a refused target: the domain, encrypted, only with a reason of a
   *  refused link ({@link carriesLinkDomain}; another reason's detail is the model's raw value and stays out). */
  private linkDomainCell(reason: BulkInvalidReason, domain: string | undefined): string | null {
    return carriesLinkDomain(reason) && domain !== undefined && domain !== '' ? this.engineDb.enc(domain) : null;
  }

  private startDomainsOfRow(row: Pick<RunRow, 'start_domains'>): string[] | null {
    return row.start_domains === null ? null : JSON.parse(this.engineDb.dec(row.start_domains)) as string[];
  }

  /**
   * Start a planned run's read, or start it again after a halt (plan §6 Q5): the owner's
   * route clears the halt — the start gate included — and the preview trigger is due at
   * once. Targets already read stay read.
   *
   * A judged run (PRD bulk-loop §3.1) is started with the hash of the rule the owner was
   * shown and a spend limit in whole cents, and arms `bulk_judge`. A list's first start reads
   * only the list and takes neither: a list can end empty, and an empty run must not have
   * replaced anything. Starting a judged run ends the instance's other started, unapproved judged
   * run — only when the start names it (`supersedes`), so nothing paid is replaced silently.
   */
  resumePreview(runId: string, now: number = Date.now(), opts: {
    listChecksum?: string | undefined;
    judgeRuleHash?: string | undefined;
    costCapUsd?: number | undefined;
    supersedes?: string | undefined;
    /** The link domains the owner allows a judged list run's verdicts to add, besides the
     *  store's own (PRD shopify-preset §20.2 item 5, S20-4). Taken only by the start that begins
     *  the judge on a list, and written in the transaction that starts it, so a start refused
     *  anywhere leaves none behind. Left out before the judge first started, the run has none;
     *  from then on the list is frozen: the same one, or none given, passes. */
    startDomains?: unknown;
    /** Why the rule's saved source no longer holds the text it was planned with, or null
     *  (`judgeRuleSourceChanged`). Asked only before the judge first starts: the start that
     *  begins it is the one the owner approves the text with, and from then on the run judges by
     *  the stored text alone, a resume after a halt included. */
    ruleSourceChanged?: ((rule: JudgeRule) => JudgeRuleSourceRefusal | null) | undefined;
    /** The judge the owner was shown, provider and model (`judgeBindingOf`), checked by the route
     *  against the one the judge would call now: a start that begins or resumes judging keeps it,
     *  and the judge halts as `judgeModelChanged` rather than call another. */
    judgeModel?: string | undefined;
  } = {}):
    { ok: true; status: BulkRunStatus; triggerId: string }
    | { ok: false; reason: 'not_found' | 'wrong_phase' | 'external_in_progress' | 'checksum' | 'cost_cap' | 'not_at_this_start' | 'start_domains_not_here' | 'start_domains_invalid' | 'start_domains_frozen' | 'purged' }
    | { ok: false; reason: 'supersede_required'; supersedable: { id: string; costUsd: number } }
    | { ok: false; reason: 'rule_refused'; message: string }
    | { ok: false; reason: 'rule_source'; refusal: JudgeRuleSourceRefusal } {
    // A run left reading with no trigger is halted first, so the owner can start it again.
    this.freeDeadReads(runId);
    const run = this.runRow(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (run.purged_at !== null) return { ok: false, reason: 'purged' };
    if (run.phase !== 'planned' || run.halt_reason === null) return { ok: false, reason: 'wrong_phase' };
    // Final: a field without a definition lynox writes by is the plan's, not a passing state, and
    // so is a judged run's field that is not text.
    if (run.halt_reason === BULK_HALT_REASONS.metafieldDefinitionRefused || run.halt_reason === BULK_HALT_REASONS.metafieldJudgeType) return { ok: false, reason: 'wrong_phase' };
    const listPending = run.list_state === 'pending';
    // Starting a list read sends requests with the host's credential to an address the planner
    // chose: the owner presents the checksum of the list they were shown (PRD bulk-loop §3.2).
    if (listPending && (opts.listChecksum === undefined || opts.listChecksum !== this.listStartChecksum(runId))) {
      return { ok: false, reason: 'checksum' };
    }
    const judging = run.judge_rule !== null && !listPending;
    if (run.judge_rule !== null && listPending && (opts.costCapUsd !== undefined || opts.supersedes !== undefined)) {
      return { ok: false, reason: 'not_at_this_start' };
    }
    // Only where a judge starts on a list: a run without a judge writes its one planned
    // after-state, shown in full; only a list form declares HTML fields; and a list's first
    // start reads the list only, like the cost cap.
    const listJudging = judging && run.list_source !== null;
    let startList: string[] | null = null;
    if (opts.startDomains !== undefined) {
      if (!listJudging) return { ok: false, reason: 'start_domains_not_here' };
      startList = normalizeStartDomains(opts.startDomains);
      if (startList === null) return { ok: false, reason: 'start_domains_invalid' };
    }
    if (judging) {
      // The rule was checked when it was planned, by the checks of that day. A run planned before
      // a check was added waits with a rule the check would refuse, and the hash only says it is
      // unchanged: the start applies today's checks to what is stored.
      const refused = this.judgeRuleRefusal(run);
      if (refused !== null) return { ok: false, reason: 'rule_refused', message: refused };
      if (opts.judgeRuleHash === undefined || opts.judgeRuleHash !== run.judge_rule_hash) return { ok: false, reason: 'checksum' };
      if (run.judge_started_at === null && opts.ruleSourceChanged !== undefined) {
        const changed = opts.ruleSourceChanged(this.judgeRuleOf(run));
        if (changed !== null) return { ok: false, reason: 'rule_source', refusal: changed };
      }
      if (opts.costCapUsd === undefined ? run.cost_cap_usd === null : !isWholeCents(opts.costCapUsd)) return { ok: false, reason: 'cost_cap' };
    }
    const db = this.engineDb.getDb();
    let triggerId = '';
    let supersedable: { id: string; costUsd: number } | null = null;
    const moved = db.transaction((): 'moved' | 'busy' | 'gone' | 'supersede' | 'frozen' | 'purged' => {
      // Emptied by another process since the check above: refused as emptied, before anything here
      // is written, so the emptied run does not start reading again or get its start list back.
      if (this.isPurged(runId)) return 'purged';
      // Frozen from the judge's first start or the first target read: decided before anything
      // here is written, so a refused list ends no other run.
      let frozen = false;
      if (listJudging) {
        const row = this.runRow(runId);
        if (!row) return 'gone';
        frozen = row.judge_started_at !== null || db.prepare(
          'SELECT 1 FROM bulk_targets WHERE run_id = ? AND before IS NOT NULL LIMIT 1',
        ).get(runId) !== undefined;
        if (frozen && startList !== null && JSON.stringify(this.startDomainsOfRow(row) ?? []) !== JSON.stringify(startList)) return 'frozen';
      }
      // The ordering rule is decided here, where a read starts — plans land halted, so
      // at plan time nothing is reading yet.
      this.haltDeadReads();
      const reading = db.prepare(
        `SELECT COUNT(*) AS n FROM bulk_runs WHERE phase = 'planned' AND halt_reason IS NULL
           AND target_system LIKE 'http:%' AND id != ?`,
      ).get(runId) as { n: number };
      if (run.target_system.startsWith('http:') && reading.n > 0) return 'busy';
      // A start that finds its run moved on since it was read ends no other run and links none:
      // returning commits this transaction, so the check comes before anything is written for it.
      const startable = db.prepare(
        `SELECT 1 FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NOT NULL`,
      ).get(runId) !== undefined;
      if (!startable) return 'gone';
      if (judging) {
        // At most one started, unapproved judged run per instance (PRD bulk-loop §3.1).
        const other = db.prepare(
          `SELECT id, cost_usd FROM bulk_runs WHERE judge_rule IS NOT NULL AND cost_cap_usd IS NOT NULL
             AND phase IN ('planned','previewed') AND id != ? ORDER BY created_at LIMIT 1`,
        ).get(runId) as { id: string; cost_usd: number } | undefined;
        if (other !== undefined) {
          if (opts.supersedes !== other.id) {
            supersedable = { id: other.id, costUsd: other.cost_usd };
            return 'supersede';
          }
          const ended = db.prepare(
            `UPDATE bulk_runs SET phase = 'aborted', halt_reason = ?, superseded_by = ? WHERE id = ? AND phase IN ('planned','previewed')`,
          ).run(BULK_HALT_REASONS.superseded, runId, other.id);
          // Its read phase's trigger goes with it: it would fire into an aborted run, maybe with a
          // paid call in flight.
          if (ended.changes === 1) new TriggerStore(this.engineDb).remove(bulkPreviewTriggerId(other.id));
        }
      }
      const res = db.prepare(
        `UPDATE bulk_runs SET halt_reason = NULL, cost_cap_usd = COALESCE(?, cost_cap_usd),
           judge_started_at = CASE WHEN ? = 1 THEN COALESCE(judge_started_at, ?) ELSE judge_started_at END, started_at = ?,
           judge_model = CASE WHEN ? = 1 THEN ? ELSE judge_model END
         WHERE id = ? AND phase = 'planned' AND halt_reason IS NOT NULL`,
      ).run(
        judging ? opts.costCapUsd ?? null : null, judging ? 1 : 0, new Date(now).toISOString(), new Date(now).toISOString(),
        judging && opts.judgeModel !== undefined ? 1 : 0, opts.judgeModel ?? null, runId,
      );
      // Held by the check above under the write lock; kept so a later change to either condition
      // still cannot report a start that moved nothing.
      if (res.changes !== 1) return 'gone';
      if (listJudging && !frozen) {
        // The first judge start sets the list the run is approved with, or none.
        db.prepare('UPDATE bulk_runs SET start_domains = ? WHERE id = ?')
          .run(startList !== null && startList.length > 0 ? this.engineDb.enc(JSON.stringify(startList)) : null, runId);
      }
      triggerId = this.armPreviewTrigger(runId, now, judging ? 'bulk_judge' : 'bulk_preview');
      return 'moved';
    // IMMEDIATE: the write lock before the check, so two starts at once cannot both see no other
    // judged run and both start.
    }).immediate();
    if (moved === 'busy') return { ok: false, reason: 'external_in_progress' };
    if (moved === 'supersede') return { ok: false, reason: 'supersede_required', supersedable: supersedable! };
    if (moved === 'frozen') return { ok: false, reason: 'start_domains_frozen' };
    if (moved === 'purged') return { ok: false, reason: 'purged' };
    if (moved !== 'moved') return { ok: false, reason: 'wrong_phase' };
    return { ok: true, status: this.getStatus(runId)!, triggerId };
  }

  // ── The judge's reads and writes (bulk-judge.ts) ────────────────────────────

  /** A judged run as its judge reads it, or null. Not model-facing: it holds the rule. */
  getJudgeRun(runId: string): BulkJudgeRun | null {
    const r = this.runRow(runId);
    if (!r || r.judge_rule === null) return null;
    return {
      id: r.id, kind: r.kind, targetSystem: r.target_system, targetCollection: r.target_collection,
      targetCollectionId: r.target_system === 'data_store' ? r.target_collection_id : null, phase: r.phase,
      haltReason: r.halt_reason, rule: this.judgeRuleOf(r), costUsd: r.cost_usd, costCapUsd: r.cost_cap_usd,
      listPending: r.list_state === 'pending',
      listForm: r.list_source === null ? null : (JSON.parse(this.engineDb.dec(r.list_source)) as BulkListSource).form,
      startDomains: this.startDomainsOfRow(r) ?? [],
      judgeModel: r.judge_model,
    };
  }

  /** The rule of a judged run as its owner is shown it before the start, or null. Owner-only:
   *  the text and schema are the planner's words, the hash is what the start presents. */
  getJudgeRuleForOwner(runId: string): (JudgeRule & { hash: string }) | null {
    const r = this.runRow(runId);
    if (!r || r.judge_rule === null || r.judge_rule_hash === null) return null;
    return { ...this.judgeRuleOf(r), hash: r.judge_rule_hash };
  }

  /** The judge the owner's latest judged start was shown, as kept (`judgeBindingOf`), or null where
   *  none was kept: a run never started, one started before it was kept (''), or one without a judge. */
  judgeModelAtStart(runId: string): string | null {
    const m = this.runRow(runId)?.judge_model ?? null;
    return m === null || m === '' ? null : m;
  }

  /** Targets read and without a verdict, in seq order. */
  listUnjudged(runId: string): number[] {
    return (this.engineDb.getDb().prepare(
      `SELECT seq FROM bulk_targets WHERE run_id = ? AND change != 'invalid' AND before IS NOT NULL AND judged_at IS NULL ORDER BY seq`,
    ).all(runId) as { seq: number }[]).map((r) => r.seq);
  }

  /**
   * Take the claim on one target before its call is paid for: atomically, only when the target
   * has no verdict and no live claim, and only while the run is planned and not halted. A claim
   * older than `staleMs` belongs to a loop that died. Two loops after a lost lease thus pay for
   * a target at most once per expired claim (PRD bulk-loop §3.1).
   */
  claimJudge(runId: string, seq: number, token: string, now: number, staleMs: number): boolean {
    return this.engineDb.getDb().prepare(
      `UPDATE bulk_targets SET judge_claimed_at = ?, judge_claim_token = ?
       WHERE run_id = ? AND seq = ? AND change != 'invalid' AND before IS NOT NULL AND judged_at IS NULL
         AND (judge_claimed_at IS NULL OR judge_claimed_at < ?)
         AND EXISTS (SELECT 1 FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL)`,
    ).run(new Date(now).toISOString(), token, runId, seq, new Date(now - staleMs).toISOString(), runId).changes === 1;
  }

  /** Give a claim back, when the call ends without a verdict (a halt, a wait): the next tick
   *  tries the target again at once instead of after the claim expires. */
  releaseJudgeClaim(runId: string, seq: number, token: string): void {
    this.engineDb.getDb().prepare(
      `UPDATE bulk_targets SET judge_claimed_at = NULL, judge_claim_token = NULL
       WHERE run_id = ? AND seq = ? AND judge_claim_token = ? AND judged_at IS NULL`,
    ).run(runId, seq, token);
  }

  /** A target the judge is to decide: its key, before-image, and the context its read stored
   *  (null where none was: a run without C, a data-store run, a target read before C). */
  loadJudgeTarget(runId: string, seq: number): { key: string; before: BeforeImage; context: Record<string, unknown> | null } | null {
    const r = this.engineDb.getDb().prepare(
      `SELECT target_key, before, context FROM bulk_targets WHERE run_id = ? AND seq = ? AND change != 'invalid' AND before IS NOT NULL`,
    ).get(runId, seq) as { target_key: string; before: string; context: string | null } | undefined;
    if (!r) return null;
    return {
      key: this.engineDb.dec(r.target_key), before: JSON.parse(this.engineDb.dec(r.before)) as BeforeImage,
      context: r.context === null ? null : JSON.parse(this.engineDb.dec(r.context)) as Record<string, unknown>,
    };
  }

  /** Whether a run is judged: its targets' after-states come from its rule's verdicts. */
  isJudgedRun(runId: string): boolean {
    const r = this.runRow(runId);
    return r !== undefined && r.judge_rule !== null;
  }

  /** The fields of context C a judged run reads (its rule's `context`), or none. */
  judgeContextOf(runId: string): readonly string[] {
    const r = this.runRow(runId);
    return r === undefined || r.judge_rule === null ? [] : this.judgeRuleOf(r).context ?? [];
  }

  /** Book a paid call into the run's spend. No phase guard: what was paid stays counted,
   *  whether its verdict is recorded or not. */
  addJudgeCost(runId: string, usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.engineDb.getDb().prepare('UPDATE bulk_runs SET cost_usd = cost_usd + ? WHERE id = ?').run(usd, runId);
  }

  /** Replace a call's provisional booking (its worst case, booked with `addJudgeCost` before the
   *  call) by what it cost: `usd` 0 takes it back. Never below zero. */
  settleJudgeCost(runId: string, provisionalUsd: number, usd: number): void {
    if (!Number.isFinite(provisionalUsd) || !Number.isFinite(usd) || provisionalUsd < 0 || usd < 0) return;
    this.engineDb.getDb().prepare('UPDATE bulk_runs SET cost_usd = MAX(0, cost_usd - ? + ?) WHERE id = ?').run(provisionalUsd, usd, runId);
  }

  /**
   * Record one target's verdict — its after-state and the change that follows — or why it has
   * none. Only under the claim's own token (compare-and-set), only while the target has no
   * verdict, and only while the run is `planned`: a loop whose claim expired cannot overwrite
   * the verdict of the loop that took it over, and a verdict in flight does not write into a run
   * that was superseded (PRD bulk-loop §3.1). A halted run still takes a verdict in flight (it was
   * paid for); an emptied one does not, so nothing is written back into a run the retention sweep
   * cleared ({@link purgeIdleRuns}).
   *
   * A verdict refused for `shortcode_changed` keeps the values the judge wrote (`refused`), as
   * the plan's own refusal keeps the plan: the preview shows them to the owner to copy into the
   * shop (1130). Nothing reads them as a write, since the target is invalid.
   */
  recordJudgement(
    runId: string, seq: number, token: string,
    /** `contextField`: with `secret_in_context`, the index in the rule's `context` of the field that held it.
     *  `linkDomain`: with `new_link_domain` or `new_link_domain_unread`, the domain the refused link points to (1010). */
    verdict: { after: unknown; unwritten?: ReadonlyArray<BulkUnwrittenField> | undefined } | { invalid: BulkInvalidReason; refused?: Record<string, unknown> | undefined; contextField?: number | undefined; linkDomain?: string | undefined; refusal?: BulkRefusalDetail | undefined },
    now: number = Date.now(),
  ): boolean {
    const db = this.engineDb.getDb();
    const guard = `run_id = ? AND seq = ? AND judge_claim_token = ? AND judged_at IS NULL AND change != 'invalid'
      AND EXISTS (SELECT 1 FROM bulk_runs WHERE id = ? AND phase = 'planned' AND purged_at IS NULL)`;
    const at = new Date(now).toISOString();
    return db.transaction((): boolean => {
      if ('invalid' in verdict) {
        const kept = verdict.invalid === 'shortcode_changed' && verdict.refused !== undefined
          ? this.engineDb.enc(JSON.stringify(verdict.refused)) : null;
        return db.prepare(
          `UPDATE bulk_targets SET change = 'invalid', undo = NULL, error = ?, after_planned = COALESCE(?, after_planned), context_secret_field = ?, link_domain = ?, refusal_detail = ?, judged_at = ?, judge_claimed_at = NULL, judge_claim_token = NULL WHERE ${guard}`,
        ).run(verdict.invalid, kept, verdict.contextField ?? null, this.linkDomainCell(verdict.invalid, verdict.linkDomain), this.refusalDetailCell(verdict.invalid, verdict.refusal), at, runId, seq, token, runId).changes === 1;
      }
      const row = db.prepare('SELECT before FROM bulk_targets WHERE run_id = ? AND seq = ?').get(runId, seq) as { before: string | null } | undefined;
      if (!row || row.before === null) return false;
      const before = JSON.parse(this.engineDb.dec(row.before)) as BeforeImage;
      // A verdict on a Shopify run is completed as a planned after-state is (`shopifyPairedAfter`):
      // a write never sends one seo field without the other.
      const run = this.runRow(runId);
      // Stored canonical in its HTML fields (1130), as the markup check read it.
      const after = this.canonicalAfterOf(runId, run !== undefined && this.isShopifyRun(run) && !before.absent && isPlainRecord(before.value) && isPlainRecord(verdict.after)
        ? shopifyPairedAfter(verdict.after, before.value)
        : verdict.after, before.absent ? null : before.value, before.absent ? undefined : before.sources);
      // The rule bounds the verdict as the model wrote it; the canonical form, which is what is
      // stored, checked and sent, re-escapes text and can be longer (N6). Bounded again here.
      if (run !== undefined && this.canonicalOverBound(run, after, before.absent ? null : before.value)) {
        return db.prepare(
          `UPDATE bulk_targets SET change = 'invalid', undo = NULL, error = 'html_too_long', judged_at = ?, judge_claimed_at = NULL, judge_claim_token = NULL WHERE ${guard}`,
        ).run(at, runId, seq, token, runId).changes === 1;
      }
      return db.prepare(
        `UPDATE bulk_targets SET after_planned = ?, change = ?, error = NULL, unwritten_fields = ?, judged_at = ?, judge_claimed_at = NULL, judge_claim_token = NULL WHERE ${guard}`,
      ).run(this.engineDb.enc(JSON.stringify(after)), classifyChange(before, after, this.comparedAsHtml(runId)), this.unwrittenCellOf(verdict.unwritten), at, runId, seq, token, runId).changes === 1;
    })();
  }

  /**
   * Close a judged run: `planned` → `previewed` once every target is read and has a verdict, and
   * its `rule_hash` rewritten over the verdicts — what `approve` and `resume` compare. False when
   * the run is not ready, or moved on.
   */
  finishJudge(runId: string): boolean {
    const db = this.engineDb.getDb();
    return db.transaction((): boolean => {
      const run = db.prepare(
        `SELECT * FROM bulk_runs WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL AND judge_rule IS NOT NULL
           AND (list_state IS NULL OR list_state = 'done')`,
      ).get(runId) as RunRow | undefined;
      if (!run) return false;
      const open = db.prepare(
        `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND change != 'invalid' AND (before IS NULL OR judged_at IS NULL)`,
      ).get(runId) as { n: number };
      if (open.n > 0) return false;
      const rows = db.prepare(`SELECT target_key, change, after_planned, error FROM bulk_targets WHERE run_id = ? ORDER BY seq`)
        .all(runId) as { target_key: string; change: BulkChange; after_planned: string | null; error: string | null }[];
      const targets = rows.map((r) => {
        const key = this.engineDb.dec(r.target_key);
        return r.change === 'invalid' || r.after_planned === null
          ? { key, invalid: (r.error ?? 'verdict_invalid') as BulkInvalidReason }
          : { key, after: JSON.parse(this.engineDb.dec(r.after_planned)) as unknown };
      });
      const host = externalHostOf(run.target_system);
      const scope = host ?? `data_store:${run.target_collection ?? ''}`;
      const valid = targets.some((t) => !('invalid' in t));
      return db.prepare(
        // As at the read phase's end: the oldest rule's version the verdicts were checked under.
        `UPDATE bulk_runs SET phase = 'previewed', undo = ?, rule_hash = ?, markup_rule_version = CASE WHEN markup_rule_version IS NULL THEN NULL ELSE MIN(markup_rule_version, ?) END WHERE id = ? AND phase = 'planned' AND halt_reason IS NULL`,
      ).run(valid ? run.undo === 'none' ? 'restorable' : run.undo : 'none', this.engineDb.keyedHash(rulePairs(run.target_system, scope, targets)), MARKUP_RULE_VERSION, runId).changes === 1;
    })();
  }

  /**
   * Delete every started, unapproved judged run whose start is more than `maxAgeMs` ago, with
   * its read phase's trigger and its encrypted before-images (PRD bulk-loop §3.1).
   * A started judged run is kept from the prune; this is what bounds how long it is kept. That
   * includes a run ended before approval — replaced by another start, or planned under an access
   * that has ended — whose before-images went to a model all the same; never a run that was
   * approved (an atomic run aborted while writing keeps its own reason). Run at boot and every 5
   * minutes by the engine's bulk sweep, not only when a plan is recorded. Returns how many went.
   */
  expireStaleJudgedRuns(now: number = Date.now(), maxAgeMs: number = BULK_JUDGED_RETENTION_MS): number {
    const db = this.engineDb.getDb();
    const doomed = db.prepare(
      `SELECT id FROM bulk_runs WHERE judge_rule IS NOT NULL AND cost_cap_usd IS NOT NULL AND ${UNAPPROVED_JUDGED}
         AND judge_started_at IS NOT NULL AND judge_started_at < ?`,
    ).all(new Date(now - maxAgeMs).toISOString()) as { id: string }[];
    if (doomed.length === 0) return 0;
    const triggers = new TriggerStore(this.engineDb);
    const drop = db.prepare(`DELETE FROM bulk_runs WHERE id = ? AND ${UNAPPROVED_JUDGED}`);
    let n = 0;
    db.transaction(() => {
      for (const { id } of doomed) {
        triggers.remove(bulkPreviewTriggerId(id));
        n += drop.run(id).changes;
      }
    })();
    return n;
  }

  /** Whether the run's contents were emptied ({@link purgeIdleRuns}). False for a run not there. */
  isPurged(runId: string): boolean {
    return (this.runRow(runId)?.purged_at ?? null) !== null;
  }

  /** The first run of `runId`'s chain, followed up by `source_run_id`; a cycle ends the walk. */
  private familyRoot(runId: string): string {
    let root = runId;
    const seen = new Set<string>();
    // run-group-starter: a synchronous walk up this ledger's own rows; it ends within this call and reports no spend.
    for (;;) {
      seen.add(root);
      const up = this.runRow(root)?.source_run_id ?? null;
      if (up === null || seen.has(up)) return root;
      root = up;
    }
  }

  /** The family's last activity in epoch milliseconds ({@link FAMILY_ACTIVITY_SQL}), or null. */
  private familyLastActivity(root: string): number | null {
    const row = this.engineDb.getDb().prepare(FAMILY_ACTIVITY_SQL).get(root) as { last: number | null } | undefined;
    return row?.last === null || row?.last === undefined || row.last <= 0 ? null : julianToMs(row.last);
  }

  /**
   * Why emptying idle runs does not take effect although it is switched on, or null. Without a
   * vault key the digests an emptied run keeps would be plain SHA-256 of a key that can be guessed,
   * so nothing is emptied until a key is set; the next sweep after that catches up.
   */
  retentionBlocked(): 'no_vault_key' | null {
    return bulkRetentionEnabled() && !this.engineDb.hashIsKeyed ? 'no_vault_key' : null;
  }

  /** Whether the family under `root` is not emptied now: a run of it reads (planned and not
   *  halted), or is a started, unapproved judged run (its own 30-day sweep deletes that, so this
   *  one holds whatever its age). Both can only be the root: an undo is never planned, and such a
   *  root has written nothing, so a held family has no undo and no run that may write. A run that
   *  may write does not hold a family: once it is idle, the sweep halts that run
   *  ({@link haltOpenRuns}); nor, in the sweep, does a read: it halts that one too
   *  ({@link haltIdleReads}). */
  private familyHeld(family: readonly string[]): boolean {
    const marks = family.map(() => '?').join(',');
    return this.engineDb.getDb().prepare(
      `SELECT 1 FROM bulk_runs WHERE id IN (${marks}) AND ((phase = 'planned' AND halt_reason IS NULL) OR ${JUDGED_HOLD}) LIMIT 1`,
    ).get(...family) !== undefined;
  }

  /** Whether the family is held by a started, unapproved judged run ({@link familyHeld}): the hold
   *  the sweep does not lift, checked before it halts anything, so it never halts a run it then
   *  leaves as it is. */
  private familyHeldByJudge(family: readonly string[]): boolean {
    return this.engineDb.getDb().prepare(
      `SELECT 1 FROM bulk_runs WHERE id IN (${family.map(() => '?').join(',')}) AND ${JUDGED_HOLD} LIMIT 1`,
    ).get(...family) !== undefined;
  }

  /**
   * Until when the run can still be undone, as ISO: its family's last activity plus `maxAgeMs`.
   * Null where nothing empties it (the switch is off, or no vault key), where the family is held
   * ({@link familyHeld}), where it was emptied, or where there is nothing to undo. Any later act in
   * the family moves it; viewing the run does not.
   */
  undoDeadline(runId: string, maxAgeMs: number = BULK_IDLE_RETENTION_MS): string | null {
    if (!bulkRetentionEnabled() || this.retentionBlocked() !== null || this.isPurged(runId) || this.countUndoable(runId) === 0) return null;
    const root = this.familyRoot(runId);
    const family = (this.engineDb.getDb().prepare(FAMILY_SQL).all(root) as { id: string }[]).map((r) => r.id);
    if (this.familyHeld(family)) return null;
    const last = this.familyLastActivity(root);
    return last === null ? null : new Date(last + maxAgeMs).toISOString();
  }

  /**
   * Empty every run family whose last activity ({@link FAMILY_ACTIVITY_SQL}) is more than `maxAgeMs`
   * before `now`: per target the key, the values before and after, the host's answer, the context,
   * the link domain, the title and the refusal's detail; per run the rule, its hash, the approval
   * checksum, the collection, the list's source and the start domains, the metafield definitions it
   * writes by, and the paths and parameters of its contract. What stays is the run with its host,
   * principals (a delegated planner's address only until {@link clearPlanners}), phase and counts,
   * and, for a target whose store added markup, the mark with keyed digests of its key and of the
   * values the store kept marked, so a later run on the same product holding such a value is still
   * refused. The family is a run with its undos and theirs (`source_run_id`), a preview's undo
   * included, emptied whole.
   *
   * Never a held family ({@link familyHeld}). A halted approved run is emptied like a finished
   * one. A run that may still write in an idle family is halted as expired first
   * ({@link haltOpenRuns}): nothing else ends such a run, so without this it would hold its family
   * for good. Nothing without a vault key ({@link retentionBlocked}). Freed pages are overwritten
   * (`secure_delete`, for this pass only). A family that fails is logged by its root and left for
   * the next pass; the others go on. Only while {@link bulkRetentionEnabled}: the engine's bulk
   * sweep calls it. Returns how many runs were emptied.
   *
   * The same pass, under the same `secure_delete`, clears a delegated planner's address from an
   * emptied family whose last activity is older than the instance trail keeps a row
   * ({@link clearPlanners}).
   */
  purgeIdleRuns(now: number = Date.now(), maxAgeMs: number = BULK_IDLE_RETENTION_MS): number {
    const db = this.engineDb.getDb();
    // Per connection: set for this pass and put back exactly as it was (0, 1 or 2 = FAST), whatever
    // happens in between.
    const before = Number(db.pragma('secure_delete', { simple: true }));
    db.pragma('secure_delete = ON');
    try {
      const n = this.purgeIdleFamilies(now, maxAgeMs);
      this.clearPlanners(now);
      return n;
    } finally {
      // FAST is set by its name: the pragma reads a number as a boolean.
      db.pragma(`secure_delete = ${before === 2 ? 'FAST' : before === 1 ? 'ON' : 'OFF'}`);
    }
  }

  /** {@link purgeIdleRuns} without the planner step, inside its `secure_delete`. */
  private purgeIdleFamilies(now: number, maxAgeMs: number): number {
    if (!this.engineDb.hashIsKeyed) return 0;
    const db = this.engineDb.getDb();
    const cutoff = now - maxAgeMs;
    // A family's last activity is never before its first run's plan, so only roots planned before
    // the cutoff can qualify; an emptied family's root is emptied too.
    const roots = db.prepare(
      `SELECT id FROM bulk_runs WHERE source_run_id IS NULL AND purged_at IS NULL AND julianday(created_at) < julianday(?) ORDER BY created_at, id`,
    ).all(new Date(cutoff).toISOString()) as { id: string }[];
    let n = 0;
    for (const { id: root } of roots) {
      try {
        // IMMEDIATE: an approve or resume in another process waits, and then finds the run emptied.
        n += db.transaction((): number => {
          const family = (db.prepare(FAMILY_SQL).all(root) as { id: string }[]).map((r) => r.id);
          // A read whose trigger is gone (a process that died) holds nothing: halted here, as the
          // run pages halt it, so an owner who never opens them does not keep it for good.
          for (const id of family) this.haltDeadReads(id);
          const last = this.familyLastActivity(root);
          if (last === null || last >= cutoff) return 0;
          if (this.familyHeldByJudge(family)) return 0;
          this.haltOpenRuns(family);
          this.haltIdleReads(family);
          if (this.familyHeld(family)) return 0;
          return this.purgeFamily(family, now);
        }).immediate();
      } catch (err: unknown) {
        process.stderr.write(`[lynox] emptying the bulk run family ${root} failed, it is tried again on the next pass: ${err instanceof Error ? err.name : 'error'}\n`);
      }
    }
    return n;
  }

  /**
   * Halt as expired ({@link BULK_HALT_REASONS.expired}) each run of an idle family that may still
   * write (approved or writing, not halted), inside its {@link purgeIdleRuns} transaction. Its
   * approval has expired: `expires_at` counts as the family's activity, so it lies before the
   * cutoff; one with none (a row from before approvals named an end) counts as expired, as the
   * apply loop counts it. A live loop claims and writes targets, which is activity too, so no run
   * halted here has had any for as long.
   */
  private haltOpenRuns(family: readonly string[]): void {
    this.engineDb.getDb().prepare(
      `UPDATE bulk_runs SET halt_reason = ? WHERE id IN (${family.map(() => '?').join(',')})
         AND phase IN ('approved','writing') AND halt_reason IS NULL`,
    ).run(BULK_HALT_REASONS.expired, ...family);
  }

  /**
   * Halt each run of an idle family that still reads (planned, not halted), inside its
   * {@link purgeIdleRuns} transaction, so the family is no longer held ({@link familyHeld}) and is
   * emptied in the same pass. Such a run holds a live read trigger (one without is halted by
   * {@link haltDeadReads}), re-armed for later, and has recorded no activity for as long as the
   * cutoff: its plan and its start count, its reads do not. Halted, a read tick that is still
   * running records nothing more: it writes a before-image only into a run planned and not halted.
   */
  private haltIdleReads(family: readonly string[]): void {
    this.engineDb.getDb().prepare(
      `UPDATE bulk_runs SET halt_reason = ? WHERE id IN (${family.map(() => '?').join(',')})
         AND phase = 'planned' AND halt_reason IS NULL`,
    ).run(BULK_HALT_REASONS.idle, ...family);
  }

  /**
   * Replace a delegated planner's address on the runs of every emptied family whose last activity
   * is more than {@link AUDIT_RETENTION_MS} before `now` with {@link BULK_PLANNER_CLEARED}, and drop
   * the grant it planned under and the conversation it planned in (that conversation names who
   * started it): the instance trail deletes its rows of the same person after as long. The owner's
   * runs are not touched; nor is a family not emptied. A family that fails is logged by its root
   * and left for the next pass.
   */
  private clearPlanners(now: number): void {
    const db = this.engineDb.getDb();
    const cutoff = now - AUDIT_RETENTION_MS;
    // A family's last activity is never before a run's plan, so only runs planned before the
    // cutoff can qualify; a cleared run no longer matches, so the set does not grow with time.
    const named = db.prepare(
      `SELECT id FROM bulk_runs WHERE purged_at IS NOT NULL AND substr(principal, 1, ?) = ? AND length(principal) > ?
         AND julianday(created_at) < julianday(?)`,
    ).all(MANDATE_TAG_PREFIX.length, MANDATE_TAG_PREFIX, MANDATE_TAG_PREFIX.length, new Date(cutoff).toISOString()) as { id: string }[];
    const idle = (root: string): boolean => {
      const last = this.familyLastActivity(root);
      return last !== null && last < cutoff;
    };
    const done = new Set<string>();
    for (const { id } of named) {
      // Until its root is read, a family is named by this run.
      let root = id;
      try {
        root = this.familyRoot(id);
        if (done.has(root)) continue;
        done.add(root);
        // Read first without a lock: a family still inside the time is passed over without one.
        if (!idle(root)) continue;
        db.transaction((): void => {
          if (!idle(root)) return;
          const family = (db.prepare(FAMILY_SQL).all(root) as { id: string }[]).map((r) => r.id);
          db.prepare(
            `UPDATE bulk_runs SET principal = ?, mandate_id = NULL, created_by = NULL, planning_thread_id = NULL WHERE id IN (${family.map(() => '?').join(',')})
               AND purged_at IS NOT NULL AND substr(principal, 1, ?) = ?`,
          ).run(BULK_PLANNER_CLEARED, ...family, MANDATE_TAG_PREFIX.length, MANDATE_TAG_PREFIX);
        }).immediate();
      } catch (err: unknown) {
        process.stderr.write(`[lynox] clearing the planner of the bulk run family ${root} failed, it is tried again on the next pass: ${err instanceof Error ? err.name : 'error'}\n`);
      }
    }
  }

  /** {@link purgeIdleRuns} for one family, inside its transaction. */
  private purgeFamily(family: readonly string[], now: number): number {
    const db = this.engineDb.getDb();
    const at = new Date(now).toISOString();
    const triggers = new TriggerStore(this.engineDb);
    // What a probe this family confirmed vouches for is read from its one target, which is about
    // to be emptied: whether it was of the row's kind and a measured form goes to the probe row,
    // never its path. A row whose kind names one record (an id in the path) goes with the run.
    for (const probe of db.prepare(
      `SELECT host, method, kind, run_id FROM bulk_host_probes WHERE run_id IN (${family.map(() => '?').join(',')})`,
    ).all(...family) as { host: string; method: string; kind: string; run_id: string }[]) {
      if (!probeKindKeepable(probe.kind)) {
        db.prepare('DELETE FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ?').run(probe.host, probe.method, probe.kind);
        continue;
      }
      db.prepare('UPDATE bulk_host_probes SET target_measured = ? WHERE host = ? AND method = ? AND kind = ? AND target_measured IS NULL')
        .run(this.probeWroteMeasuredForm(probe.run_id, probe.host, probe.method, probe.kind) ? 1 : 0, probe.host, probe.method, probe.kind);
    }
    const marked = db.prepare(`SELECT seq, target_key, after_planned, after_actual FROM bulk_targets WHERE run_id = ? AND shop_added_markup = 1`);
    const digestOf = db.prepare('UPDATE bulk_targets SET markup_key_hmac = ?, markup_values = ? WHERE run_id = ? AND seq = ?');
    const emptyTargets = db.prepare(
      `UPDATE bulk_targets SET target_key = ?, before = NULL, after_planned = NULL, after_actual = NULL, result = NULL,
         context = NULL, link_domain = NULL, target_title = NULL, target_handle = NULL, target_image_n = NULL, target_image_of = NULL, target_parent = NULL, target_image_shared = NULL, refusal_detail = NULL, source_numbers = NULL, unsourced_ack = NULL, unwritten_fields = NULL WHERE run_id = ?`,
    );
    // `rule_hash` is NOT NULL: emptied to ''. A digest over the emptied run's keys and values is
    // gone with them, and nothing compares against it any more: every act on the run is refused.
    const emptyRun = db.prepare(
      `UPDATE bulk_runs SET purged_at = ?, list_form = ?, list_source = NULL, judge_rule = NULL, start_domains = NULL, contract_json = ?,
         rule_hash = '', approval_checksum = NULL, target_collection = NULL, target_collection_id = NULL, metafield_types = NULL
       WHERE id = ? AND purged_at IS NULL`,
    );
    let n = 0;
    for (const id of family) {
      const run = this.runRow(id);
      if (!run || run.purged_at !== null) continue;
      for (const t of marked.all(id) as { seq: number; target_key: string; after_planned: string | null; after_actual: string | null }[]) {
        const values = this.markupValuesOf(id, t);
        if (values === null) continue;
        const key = this.engineDb.decStrict(t.target_key);
        digestOf.run(key.ok ? this.engineDb.keyedHash([MARKUP_KEY_DIGEST, key.text]) : MARKUP_KEY_UNKNOWN, JSON.stringify(values), id, t.seq);
      }
      emptyTargets.run(BULK_PURGED_TARGET_KEY, id);
      // A list source that does not decrypt or parse leaves the form unknown; the run is emptied all the same.
      let listForm = run.list_form;
      if (run.list_source !== null) {
        const source = this.engineDb.decStrict(run.list_source);
        try {
          listForm = source.ok ? (JSON.parse(source.text) as BulkListSource).form ?? null : null;
        } catch {
          listForm = null;
        }
      }
      n += emptyRun.run(at, listForm, contractWithoutPaths(run.contract_json), id).changes;
      // The outliers read from its verdicts hold its hosts in clear: they go with the run, not with a restart.
      this.outlierCache.delete(id);
      triggers.remove(bulkPreviewTriggerId(id));
      triggers.remove(`bulk-${id}`);
    }
    return n;
  }

  // ── The effect loop's reads and writes (bulk-apply.ts) ──────────────────────

  getRunForApply(runId: string): BulkRunForApply | null {
    const r = this.runRow(runId);
    if (!r) return null;
    return {
      id: r.id, kind: r.kind, targetSystem: r.target_system, targetCollection: r.target_collection,
      targetCollectionId: r.target_system === 'data_store' ? r.target_collection_id ?? null : null,
      atomic: r.atomic === 1, phase: r.phase, approvalChecksum: r.approval_checksum, maxTargets: r.max_targets,
      expiresAt: r.expires_at, applied: r.targets_applied, failed: r.targets_failed, haltReason: r.halt_reason,
      sourceRunId: r.source_run_id, contractJson: r.contract_json, delegatedPlanner: delegatedPlannerOf(r),
      plannerGrants: grantsOfCell(r.planner_grants),
      plannerUntrusted: r.planner_untrusted !== 0,
    };
  }

  /**
   * How many different targets of the run may have received its write verb: written, or
   * sent to whatever came back. What an approval for N targets bounds. A target found already
   * holding its value that this run never sent to (`found_unsent`) is not one of them.
   */
  sentCount(runId: string): number {
    return (this.engineDb.getDb().prepare(
      'SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND ((applied_at IS NOT NULL AND found_unsent = 0) OR write_sent = 1)',
    ).get(runId) as { n: number }).n;
  }

  /** Whether this target may already have received the run's write verb — a retry of it
   *  sends the verb to no new target. */
  wasSent(runId: string, seq: number): boolean {
    return this.engineDb.getDb().prepare(
      'SELECT 1 FROM bulk_targets WHERE run_id = ? AND seq = ? AND (applied_at IS NOT NULL OR write_sent = 1)',
    ).get(runId, seq) !== undefined;
  }

  /** Whether a send to this target ever ended without a clear answer: a timeout, a server
   *  error, a broken connection, or a loop that died while sending. Any one of them is
   *  enough; a later refusal does not make it known. */
  hasUnknownSend(runId: string, seq: number): boolean {
    return this.engineDb.getDb().prepare(
      'SELECT 1 FROM bulk_targets WHERE run_id = ? AND seq = ? AND unknown_sends > 0',
    ).get(runId, seq) !== undefined;
  }

  /** Writing targets not yet applied, failed or taken back, in seq order. */
  listPending(runId: string): number[] {
    return (this.engineDb.getDb().prepare(
      `SELECT seq FROM bulk_targets WHERE run_id = ? AND ${WRITING_SQL}
         AND applied_at IS NULL AND error IS NULL AND undone_at IS NULL ORDER BY seq`,
    ).all(runId) as { seq: number }[]).map((r) => r.seq);
  }

  /**
   * Claim one target for writing (PRD §3.4). A single conditional UPDATE,
   * so test and set are one step: it succeeds only while the target is unapplied,
   * unfailed and unclaimed — or claimed longer ago than {@link BULK_CLAIM_STALE_MS}. Two
   * loops on one ledger (a restart, a retry, a second trigger) never both hold a fresh claim;
   * a live loop slower than the bound can lose its claim to a second one.
   */
  claimTarget(runId: string, seq: number, now?: number): boolean;
  /** With the loop's run lease ({@link BulkLease}): `claim` when the target is not to be had. */
  claimTarget(runId: string, seq: number, now: number, lease: BulkLease): BulkFenced<'claim'>;
  claimTarget(runId: string, seq: number, now: number, lease: BulkLease | null): boolean | BulkFenced<'claim'>;
  claimTarget(runId: string, seq: number, now: number = Date.now(), lease: BulkLease | null = null): boolean | BulkFenced<'claim'> {
    const hit = this.engineDb.getDb().prepare(
      `UPDATE bulk_targets SET claimed_at = ?
       WHERE run_id = ? AND seq = ? AND applied_at IS NULL AND error IS NULL AND undone_at IS NULL
         AND deselected_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)${leaseWhere(lease)}`,
    ).run(new Date(now).toISOString(), runId, seq, staleBefore(now), ...leaseArgs(lease)).changes === 1;
    return this.fenced(hit, lease, 'claim');
  }

  /**
   * Whether this loop still holds its run lease. Read on its own only where a loop reports
   * what it READ (the run ended or halted by another loop): every write holds it in its own
   * statement.
   */
  holdsLease(lease: BulkLease): boolean {
    return this.engineDb.getDb().prepare(`SELECT 1 FROM triggers WHERE id = ? AND lease_holder = ?`)
      .get(lease.triggerId, lease.holder) !== undefined;
  }

  /** The answer of a fenced write that did or did not land: without a lease the plain boolean,
   *  with one the reason it missed, the lease asked first. */
  private fenced<Miss extends string>(hit: boolean, lease: BulkLease | null, miss: Miss): boolean | BulkFenced<Miss> {
    if (lease === null) return hit;
    if (hit) return true;
    return this.holdsLease(lease) ? miss : 'lease';
  }

  /** The answer of a fenced write whose own miss is no reason (main ignores it): only a lost lease. */
  private leaseOnly(hit: boolean, lease: BulkLease | null): BulkFenced {
    return hit || lease === null || this.holdsLease(lease) ? true : 'lease';
  }

  // ── The owner's stop, as a fact in the ledger ───────────────────────────────

  /**
   * Record the owner's stop of a run that may still write: approved or writing, not halted, not
   * stopped already. One conditional UPDATE, written by the stop wherever it is given — a loop
   * of this run in another process, or in none, reads it between two targets as the loop in this
   * one does. `arm`: make the run's trigger due now in the same step, for a stop that found no
   * loop of the run in this process, so a loop takes the stop up and ends the run by it. False
   * when nothing was recorded.
   */
  requestStop(runId: string, opts: { now?: number | undefined; arm?: boolean | undefined } = {}): boolean {
    const now = opts.now ?? Date.now();
    const db = this.engineDb.getDb();
    return db.transaction((): boolean => {
      const hit = db.prepare(
        `UPDATE bulk_runs SET stop_requested_at = ?
           WHERE id = ? AND phase IN ('approved','writing') AND halt_reason IS NULL AND stop_requested_at IS NULL`,
      ).run(new Date(now).toISOString(), runId).changes === 1;
      if (hit && opts.arm === true) {
        const run = this.runRow(runId);
        if (run) this.armTrigger(run, now);
      }
      return hit;
    })();
  }

  /** Whether the owner's stop of the run is recorded ({@link requestStop}); a resume clears it. */
  isStopRequested(runId: string): boolean {
    return this.engineDb.getDb().prepare('SELECT 1 FROM bulk_runs WHERE id = ? AND stop_requested_at IS NOT NULL')
      .get(runId) !== undefined;
  }

  /**
   * Whether the run ended short of done and left a write in the target that nothing took back: a
   * target written, or sent and never recorded, whose `undone_at` is empty. Judged by the targets,
   * not by the halt reason, so an atomic run whose rollback did not complete and an external run
   * stopped part-way count alike. A target found already holding its value with no send that may
   * have landed ({@link FOUND_SQL}) was not written by the run: the rollback leaves it, and so does
   * this. The written set is the `written` head of {@link BULK_HEAD_SQL} with the targets sent and
   * never recorded; a found target a send may have landed on stays in it. `false` for no such run.
   */
  leftWrites(runId: string): boolean {
    return this.engineDb.getDb().prepare(
      `SELECT 1 FROM bulk_runs r WHERE r.id = ? AND r.phase NOT IN ('done','undone') AND EXISTS (
         SELECT 1 FROM bulk_targets t WHERE t.run_id = r.id AND t.undone_at IS NULL AND ${WRITING_SQL}
           AND ((t.applied_at IS NOT NULL AND NOT ${FOUND_SQL}) OR (t.applied_at IS NULL AND t.write_sent = 1)))`,
    ).get(runId) !== undefined;
  }

  loadTarget(runId: string, seq: number): ApplyTarget | null {
    const r = this.engineDb.getDb().prepare(
      `SELECT ${APPLY_TARGET_COLUMNS} FROM bulk_targets WHERE run_id = ? AND seq = ?`,
    ).get(runId, seq) as ApplyTargetRow | undefined;
    return r ? this.toApplyTarget(r) : null;
  }

  private toApplyTarget(r: ApplyTargetRow): ApplyTarget {
    if (r.change !== 'update' && r.change !== 'create' && r.change !== 'delete') throw new Error('not a writing target');
    const expected = r.before === null ? { absent: true as const } : JSON.parse(this.engineDb.dec(r.before)) as BeforeImage;
    const after: BeforeImage = r.change === 'delete' || r.after_planned === null
      ? { absent: true }
      : { absent: false, value: JSON.parse(this.engineDb.dec(r.after_planned)) as unknown };
    return {
      seq: r.seq, key: this.engineDb.dec(r.target_key), change: r.change, expected, after, sourceSeq: r.source_seq,
      beforeGrants: grantsOfCell(r.before_grants),
      // NULL is the run's stamp: an undo, the only run that sets the column, plans with none.
      writeGrants: r.write_grants === null ? undefined : grantsOfCell(r.write_grants),
    };
  }

  /**
   * Set `undone_at` up an undo chain after an undo's write to target `seq` (`written`) or its
   * rollback. Each undo writes back what its source overwrote, so the values alternate: after
   * a write the source's target is taken back, the target that source took back stands again,
   * and so on; after a rollback it is the other way round. Called inside the caller's transaction.
   * Bounded at 64 steps like `listFormOfFamily`: a cycle in the links must not hang the write.
   * On a cycle the walk meets a target at several distances; the nearest one decides, so the
   * marks do not hang on the order SQLite returns the rows in.
   */
  private flipChain(undoRunId: string, seq: number, at: string, written: boolean): void {
    this.engineDb.getDb().prepare(
      `WITH RECURSIVE up(run_id, seq, depth) AS (
         SELECT r.source_run_id, t.source_seq, 1 FROM bulk_targets t JOIN bulk_runs r ON r.id = t.run_id
           WHERE t.run_id = ? AND t.seq = ? AND r.source_run_id IS NOT NULL AND t.source_seq IS NOT NULL
         UNION ALL
         SELECT r.source_run_id, t.source_seq, up.depth + 1 FROM up
           JOIN bulk_targets t ON t.run_id = up.run_id AND t.seq = up.seq JOIN bulk_runs r ON r.id = t.run_id
           WHERE r.source_run_id IS NOT NULL AND t.source_seq IS NOT NULL AND up.depth < 64
       )
       UPDATE bulk_targets SET undone_at = CASE
           WHEN (SELECT MIN(depth) FROM up WHERE up.run_id = bulk_targets.run_id AND up.seq = bulk_targets.seq) % 2 = ? THEN ?
           ELSE NULL END
         WHERE (run_id, seq) IN (SELECT run_id, seq FROM up)`,
    ).run(undoRunId, seq, written ? 1 : 0, at);
  }

  /**
   * Record a written target, releasing its claim, in one transaction with the run's
   * counter — and, for an undo target, the source target it took back.
   */
  recordApplied(
    run: Pick<BulkRunForApply, 'id' | 'kind' | 'sourceRunId'>, seq: number, result: string, now?: number,
    actual?: ActualImage | null, via?: AttachedConnection | null, shopAddedMarkup?: boolean, hostRewrote?: boolean, held?: number | null,
  ): boolean;
  /** With the loop's run lease ({@link BulkLease}): `claim` when another loop holds the target. */
  recordApplied(
    run: Pick<BulkRunForApply, 'id' | 'kind' | 'sourceRunId'>, seq: number, result: string, now: number,
    actual: ActualImage | null, via: AttachedConnection | null, shopAddedMarkup: boolean, hostRewrote: boolean, held: number | null,
    lease: BulkLease,
  ): BulkFenced<'claim'>;
  recordApplied(
    run: Pick<BulkRunForApply, 'id' | 'kind' | 'sourceRunId'>, seq: number, result: string, now: number,
    actual: ActualImage | null, via: AttachedConnection | null, shopAddedMarkup: boolean, hostRewrote: boolean, held: number | null,
    lease: BulkLease | null,
  ): boolean | BulkFenced<'claim'>;
  recordApplied(
    run: Pick<BulkRunForApply, 'id' | 'kind' | 'sourceRunId'>, seq: number, result: string, now: number = Date.now(),
    actual: ActualImage | null = null,
    /** The connection the target's write stage sent under ({@link noteConnection}, `write_*`). */
    via: AttachedConnection | null = null,
    /** The read-back holds markup the write never sent (PRD shopify-preset §21.2 item 6): marked
     *  in the same transaction as the record, so no halt after it can leave the target unmarked. */
    shopAddedMarkup = false,
    /** The host stored an HTML field otherwise than sent, within what the run may write: counted. */
    hostRewrote = false,
    /** The time the writing loop claimed or last renewed its claim at: recorded only while the
     *  claim is still that loop's, false when another loop holds the target ({@link renewClaim}). */
    held: number | null = null,
    lease: BulkLease | null = null,
  ): boolean | BulkFenced<'claim'> {
    const db = this.engineDb.getDb();
    const at = new Date(now).toISOString();
    return db.transaction((): boolean | BulkFenced<'claim'> => {
      // `result` through enc() too: for an external target it is the host's own answer
      // class, and nothing about a target is stored in clear.
      const res = db.prepare(
        `UPDATE bulk_targets SET applied_at = ?, result = ?, after_actual = ?, claimed_at = NULL, shop_added_markup = ?, host_rewrote = ?
           WHERE run_id = ? AND seq = ? AND applied_at IS NULL${held === null ? '' : ' AND claimed_at = ?'}${leaseWhere(lease)}`,
      ).run(at, this.engineDb.enc(result), actual === null ? null : this.engineDb.enc(JSON.stringify(actual)), shopAddedMarkup ? 1 : 0, hostRewrote ? 1 : 0, run.id, seq, ...claimArg(held), ...leaseArgs(lease));
      if (res.changes !== 1) return this.fenced(false, lease, 'claim');
      this.noteConnection(run.id, seq, 'write', via);
      // Found as planned with no send of this run that may have landed — never sent to, or on an
      // external run every send refused by the host ({@link markRefused}): someone else set the
      // value, so the run changed nothing there ({@link FOUND_SQL}, {@link undoEligible}). Not on
      // a local run: its writer may throw after the write, which counts as refused.
      if (result === 'already') {
        const system = db.prepare('SELECT target_system FROM bulk_runs WHERE id = ?').get(run.id) as { target_system: string } | undefined;
        const external = system !== undefined && externalHostOf(system.target_system) !== null;
        db.prepare(
          `UPDATE bulk_targets SET found_unsent = CASE WHEN write_sent = 0 THEN 1 ELSE 2 END
             WHERE run_id = ? AND seq = ? AND unknown_sends = 0 AND (write_sent = 0 OR ? = 1)
             AND EXISTS (SELECT 1 FROM bulk_runs WHERE id = ? AND unsent_tracked = 1)`,
        ).run(run.id, seq, external ? 1 : 0, run.id);
      }
      db.prepare('UPDATE bulk_runs SET targets_applied = targets_applied + 1 WHERE id = ?').run(run.id);
      if (run.kind === 'undo' && run.sourceRunId !== null) {
        // Found already holding the value to give back, where a send of the source to it has no
        // clear answer (sent, never recorded, not refused): that send may still land, so the source
        // target is not taken back. It stays unclear and keeps its source run from reading as undone.
        const sourceUnclear = result === 'already' && db.prepare(
          `SELECT 1 FROM bulk_targets u JOIN bulk_targets s ON s.run_id = ? AND s.seq = u.source_seq
             WHERE u.run_id = ? AND u.seq = ? AND s.applied_at IS NULL AND s.write_sent = 1 AND s.unknown_sends > 0`,
        ).get(run.sourceRunId, run.id, seq) !== undefined;
        if (!sourceUnclear) this.flipChain(run.id, seq, at, true);
        this.settleChainAbove(run.id, run.sourceRunId);
      }
      return true;
    })();
  }

  /**
   * Mark that the run's write verb is about to go out to this target. Set before the request,
   * never cleared: whatever the answer — a failure, a redirect, none because the loop died —
   * the target may hold the write from here on. `via` is the connection the write leaves under,
   * recorded with the mark (`write_*`), so a loop that dies before the target is recorded still
   * leaves whose credential reached the host.
   */
  markSent(runId: string, seq: number, via?: AttachedConnection | null, held?: { since: number; now: number } | null): boolean;
  /** With the loop's run lease ({@link BulkLease}): `claim` when another loop holds the target. */
  markSent(runId: string, seq: number, via: AttachedConnection | null, held: { since: number; now: number } | null, lease: BulkLease): BulkFenced<'claim'>;
  markSent(runId: string, seq: number, via: AttachedConnection | null, held: { since: number; now: number } | null, lease: BulkLease | null): boolean | BulkFenced<'claim'>;
  markSent(
    runId: string, seq: number, via: AttachedConnection | null = null,
    /** The claim this loop holds (the time it claimed or last renewed at), renewed to `now` in
     *  the same step. When the claim is no longer this loop's, nothing is marked and this
     *  returns false: the caller must not send. */
    held: { since: number; now: number } | null = null,
    lease: BulkLease | null = null,
  ): boolean | BulkFenced<'claim'> {
    const db = this.engineDb.getDb();
    return db.transaction((): boolean | BulkFenced<'claim'> => {
      if (held !== null) {
        const renewed = lease === null ? this.renewClaim(runId, seq, held.since, held.now) : this.renewClaim(runId, seq, held.since, held.now, lease);
        if (renewed !== true) return renewed;
      } else if (lease !== null && !this.holdsLease(lease)) {
        return 'lease';
      }
      // Noted first: `noteConnection` reads a target already marked sent with no write recorded as
      // one sent before v43, and this mark is not that.
      this.noteConnection(runId, seq, 'write', via);
      // Each send also counts as one whose answer is not known yet; only that send's own
      // refusal takes it back ({@link markRefused}), so no later answer can make an earlier
      // unclear one known.
      db.prepare('UPDATE bulk_targets SET write_sent = 1, unknown_sends = unknown_sends + 1 WHERE run_id = ? AND seq = ?').run(runId, seq);
      return true;
    })();
  }

  /** The send just marked was refused by the host (a 4xx other than a timeout, a 429
   *  included), or never left (a blocked address): it did not change the target. Not a
   *  redirect. Called at most once per send. */
  markRefused(runId: string, seq: number, lease: BulkLease | null = null): BulkFenced {
    const db = this.engineDb.getDb();
    return db.transaction((): BulkFenced => {
      const hit = db.prepare(`UPDATE bulk_targets SET unknown_sends = unknown_sends - 1 WHERE run_id = ? AND seq = ? AND unknown_sends > 0${leaseWhere(lease)}`)
        .run(runId, seq, ...leaseArgs(lease)).changes === 1;
      // A target another loop already recorded, while this send was still open, is one the run
      // found as planned once every send to it is refused: a successful send stays counted in
      // `unknown_sends`, so none of the run's sends landed there. The same mark the find sets
      // ({@link recordApplied}, `already`), external runs only, as there.
      if (hit) {
        const system = db.prepare('SELECT target_system FROM bulk_runs WHERE id = ?').get(runId) as { target_system: string } | undefined;
        if (system !== undefined && externalHostOf(system.target_system) !== null) {
          db.prepare(
            `UPDATE bulk_targets SET found_unsent = 2
               WHERE run_id = ? AND seq = ? AND applied_at IS NOT NULL AND undone_at IS NULL AND write_sent = 1 AND unknown_sends = 0 AND found_unsent = 0
               AND EXISTS (SELECT 1 FROM bulk_runs WHERE id = ? AND unsent_tracked = 1)`,
          ).run(runId, seq, runId);
        }
      }
      return this.leaseOnly(hit, lease);
    })();
  }

  /** Give a claimed target back unwritten, for a loop that stops before writing it. With `held`
   *  (the time the loop claimed or last renewed at), only while the claim is still that loop's;
   *  false when it is not. */
  releaseClaim(runId: string, seq: number, held?: number | null): boolean;
  /** With the loop's run lease ({@link BulkLease}): `claim` when another loop holds the target. */
  releaseClaim(runId: string, seq: number, held: number | null, lease: BulkLease): BulkFenced<'claim'>;
  releaseClaim(runId: string, seq: number, held: number | null, lease: BulkLease | null): boolean | BulkFenced<'claim'>;
  releaseClaim(runId: string, seq: number, held: number | null = null, lease: BulkLease | null = null): boolean | BulkFenced<'claim'> {
    const hit = this.engineDb.getDb().prepare(`UPDATE bulk_targets SET claimed_at = NULL WHERE run_id = ? AND seq = ? AND applied_at IS NULL${held === null ? '' : ' AND claimed_at = ?'}${leaseWhere(lease)}`)
      .run(runId, seq, ...claimArg(held), ...leaseArgs(lease)).changes === 1;
    return this.fenced(hit, lease, 'claim');
  }

  /**
   * Renew a loop's claim on the target it is writing: from `since` (the time it claimed or last
   * renewed at) to `now`. False when the claim is no longer that loop's — another loop took it
   * over, or it was given back — and the loop must then send and record nothing more there.
   */
  renewClaim(runId: string, seq: number, since: number, now: number): boolean;
  /** With the loop's run lease ({@link BulkLease}): `claim` when the claim is no longer this loop's. */
  renewClaim(runId: string, seq: number, since: number, now: number, lease: BulkLease): BulkFenced<'claim'>;
  renewClaim(runId: string, seq: number, since: number, now: number, lease: BulkLease | null): boolean | BulkFenced<'claim'>;
  renewClaim(runId: string, seq: number, since: number, now: number, lease: BulkLease | null = null): boolean | BulkFenced<'claim'> {
    const hit = this.engineDb.getDb().prepare(`UPDATE bulk_targets SET claimed_at = ? WHERE run_id = ? AND seq = ? AND claimed_at = ? AND applied_at IS NULL${leaseWhere(lease)}`)
      .run(new Date(now).toISOString(), runId, seq, new Date(since).toISOString(), ...leaseArgs(lease)).changes === 1;
    return this.fenced(hit, lease, 'claim');
  }

  /** Record a target that was not written. A conflict is not counted as a failure: the
   *  target is fine, it just no longer holds the state the run expected. Nor is
   *  `sent_unknown`, which records no new attempt (see {@link WRITE_FAILURES}). */
  recordFailed(runId: string, seq: number, error: BulkTargetError, via?: AttachedConnection | null, held?: number | null): boolean;
  /** With the loop's run lease ({@link BulkLease}): `claim` when another loop holds the target. */
  recordFailed(runId: string, seq: number, error: BulkTargetError, via: AttachedConnection | null, held: number | null, lease: BulkLease): BulkFenced<'claim'>;
  recordFailed(runId: string, seq: number, error: BulkTargetError, via: AttachedConnection | null, held: number | null, lease: BulkLease | null): boolean | BulkFenced<'claim'>;
  recordFailed(
    runId: string, seq: number, error: BulkTargetError,
    /** The connection of what the target's write stage sent, if anything ({@link noteConnection}). */
    via: AttachedConnection | null = null,
    /** As {@link recordApplied}: only while the claim is still that loop's. */
    held: number | null = null,
    lease: BulkLease | null = null,
  ): boolean | BulkFenced<'claim'> {
    const db = this.engineDb.getDb();
    const counted = !(NOT_FAILURES as readonly BulkTargetError[]).includes(error);
    return db.transaction((): boolean | BulkFenced<'claim'> => {
      const res = db.prepare(
        // `failed_once` stays NULL on a run approved before it was recorded: one known failure
        // does not make its earlier passes known.
        `UPDATE bulk_targets SET error = ?, claimed_at = NULL,
           failed_once = CASE WHEN ? = 0 OR failed_once IS NULL THEN failed_once ELSE 1 END
         WHERE run_id = ? AND seq = ? AND applied_at IS NULL${held === null ? '' : ' AND claimed_at = ?'}${leaseWhere(lease)}`,
      ).run(error, counted ? 1 : 0, runId, seq, ...claimArg(held), ...leaseArgs(lease));
      if (res.changes !== 1) return this.fenced(false, lease, 'claim');
      this.noteConnection(runId, seq, 'write', via);
      if (counted) db.prepare('UPDATE bulk_runs SET targets_failed = targets_failed + 1 WHERE id = ?').run(runId);
      return true;
    })();
  }

  /**
   * Mark a target the run sent to but never recorded ({@link listSentUnrecordedDesc}) as settled
   * by the rollback: written back, or found as before the run, so nothing of the run is left on
   * it. One left `undone_at` NULL is what the owner's view marks ({@link getPreview} `written`).
   * Not counted as undone: it was never counted as applied either.
   */
  recordUnrecordedSettled(runId: string, seq: number, now: number = Date.now(), lease: BulkLease | null = null): BulkFenced {
    const hit = this.engineDb.getDb().prepare(`UPDATE bulk_targets SET undone_at = ? WHERE run_id = ? AND seq = ? AND applied_at IS NULL AND write_sent = 1${leaseWhere(lease)}`)
      .run(new Date(now).toISOString(), runId, seq, ...leaseArgs(lease)).changes === 1;
    return this.leaseOnly(hit, lease);
  }

  /**
   * Mark a target written by this run as taken back (an atomic run's rollback). For an
   * undo run the rollback restores what the source wrote, so the source target stands
   * again, and further up the chain each target is as the source's write left it
   * ({@link flipChain}), in the same transaction.
   */
  recordRolledBack(run: Pick<BulkRunForApply, 'id' | 'kind' | 'sourceRunId'>, seq: number, now: number = Date.now(), lease: BulkLease | null = null): BulkFenced {
    const db = this.engineDb.getDb();
    return db.transaction((): BulkFenced => {
      const at = new Date(now).toISOString();
      const hit = db.prepare(`UPDATE bulk_targets SET undone_at = ? WHERE run_id = ? AND seq = ? AND applied_at IS NOT NULL${leaseWhere(lease)}`)
        .run(at, run.id, seq, ...leaseArgs(lease)).changes === 1;
      // A loop that lost its lease records nothing, the source's target included.
      if (this.leaseOnly(hit, lease) === 'lease') return 'lease';
      if (run.kind === 'undo' && run.sourceRunId !== null) {
        this.flipChain(run.id, seq, at, false);
        this.settleChainAbove(run.id, run.sourceRunId);
      }
      return true;
    })();
  }

  /** Targets this run applied and has not taken back, newest first — a rollback's order. Not a
   *  target found already holding its value (`found_unsent`, {@link FOUND_SQL}), also where a
   *  send reached it after the find: the run did not change it when it found it, and rolling it
   *  back would overwrite whoever did. */
  listAppliedDesc(runId: string): ApplyTarget[] {
    const rows = this.engineDb.getDb().prepare(
      `SELECT ${APPLY_TARGET_COLUMNS} FROM bulk_targets
       WHERE run_id = ? AND applied_at IS NOT NULL AND found_unsent = 0 AND undone_at IS NULL AND ${WRITING_SQL}
       ORDER BY seq DESC`,
    ).all(runId) as ApplyTargetRow[];
    return rows.map((r) => this.toApplyTarget(r));
  }

  /** Targets this run sent its write to but never recorded as written, newest first: a loop
   *  marked the send and died before {@link recordApplied}, or the write failed after it may
   *  have landed. Whether it holds on the target only a read can tell. Not one a rollback
   *  settled already ({@link recordUnrecordedSettled}). For an atomic run's rollback, beside
   *  {@link listAppliedDesc}. */
  listSentUnrecordedDesc(runId: string): ApplyTarget[] {
    const rows = this.engineDb.getDb().prepare(
      `SELECT ${APPLY_TARGET_COLUMNS} FROM bulk_targets
       WHERE run_id = ? AND write_sent = 1 AND applied_at IS NULL AND undone_at IS NULL AND ${WRITING_SQL}
       ORDER BY seq DESC`,
    ).all(runId) as ApplyTargetRow[];
    return rows.map((r) => this.toApplyTarget(r));
  }

  /** Move the run's phase, only from one of `from`. */
  setPhase(runId: string, from: readonly BulkPhase[], to: BulkPhase, haltReason?: BulkHaltReason | null): boolean;
  /** With the loop's run lease ({@link BulkLease}): `phase` when the run is in none of `from`. */
  setPhase(runId: string, from: readonly BulkPhase[], to: BulkPhase, haltReason: BulkHaltReason | null, lease: BulkLease): BulkFenced<'phase'>;
  setPhase(runId: string, from: readonly BulkPhase[], to: BulkPhase, haltReason: BulkHaltReason | null, lease: BulkLease | null): boolean | BulkFenced<'phase'>;
  setPhase(runId: string, from: readonly BulkPhase[], to: BulkPhase, haltReason: BulkHaltReason | null = null, lease: BulkLease | null = null): boolean | BulkFenced<'phase'> {
    const hit = this.engineDb.getDb().prepare(
      `UPDATE bulk_runs SET phase = ?, halt_reason = COALESCE(?, halt_reason)
       WHERE id = ? AND phase IN (${from.map(() => '?').join(',')})${leaseWhere(lease)}`,
    ).run(to, haltReason, runId, ...from, ...leaseArgs(lease)).changes === 1;
    return this.fenced(hit, lease, 'phase');
  }

  /**
   * What the run may write to by its containment (`runTargetLock`, containment.ts). The cause of a
   * refusal goes to the log, with the run's id: the owner's sentence (`containedTarget`) does not
   * name it, and without it a refusal could not be told apart in operation.
   */
  targetLock(runId: string, targetSystem: string): RunTargetLock {
    const lock = runTargetLock(this.engineDb.getDb(), runId, targetSystem);
    if (lock.kind === 'refused') process.stderr.write(`[lynox] bulk: run ${runId} may not write to its target: it is contained, and the target lock refuses it (cause: ${lock.cause})\n`);
    return lock;
  }

  /** Stop the run where it is: the phase stays, the reason is set. With the loop's run lease
   *  ({@link BulkLease}), only while the loop holds it. */
  halt(runId: string, reason: BulkHaltReason, lease: BulkLease | null = null): BulkFenced {
    // A run that ended before its approval keeps the reason it ended with: a pass still reading
    // when the owner discarded it, or a later plan superseded it, must not write its own halt over
    // that end — the end decides how the run is shown, pruned and swept.
    const hit = this.engineDb.getDb().prepare(`UPDATE bulk_runs SET halt_reason = ? WHERE id = ? AND phase <> 'aborted'${leaseWhere(lease)}`)
      .run(reason, runId, ...leaseArgs(lease)).changes === 1;
    return this.leaseOnly(hit, lease);
  }

  /** Halt a run only while it still writes and nothing halted it yet: for a loop whose target
   *  another loop took over, which must not overwrite the end that loop gave the run. */
  haltIfWriting(runId: string, reason: BulkHaltReason): boolean;
  /** With the loop's run lease ({@link BulkLease}): `ended` when the run no longer writes or is halted. */
  haltIfWriting(runId: string, reason: BulkHaltReason, lease: BulkLease): BulkFenced<'ended'>;
  haltIfWriting(runId: string, reason: BulkHaltReason, lease: BulkLease | null): boolean | BulkFenced<'ended'>;
  haltIfWriting(runId: string, reason: BulkHaltReason, lease: BulkLease | null = null): boolean | BulkFenced<'ended'> {
    const hit = this.engineDb.getDb().prepare(`UPDATE bulk_runs SET halt_reason = ? WHERE id = ? AND phase = 'writing' AND halt_reason IS NULL${leaseWhere(lease)}`)
      .run(reason, runId, ...leaseArgs(lease)).changes === 1;
    return this.fenced(hit, lease, 'ended');
  }

  /**
   * Set the phase of each run above an undo's source by what of it stands, in the caller's
   * transaction: taken back when nothing an undo takes back ({@link undoEligible}) is left, back
   * in the phase the undo took it from when something is. Called with every write and rollback
   * of the undo ({@link flipChain}) and at its end, so a halt, a write recorded after it, or a
   * rollback that leaves a target standing all leave the phases as the targets stand. At the end
   * it settles once more: an undo whose writes an older engine recorded without this reaches its
   * end with nothing left to write. The source itself is set only at the end ({@link finish}):
   * while the undo is on its way, what it has not taken back stands there, and a resume goes on
   * from it.
   * Bounded like `listFormOfFamily`: a cycle or an overlong chain ends the walk, it must not
   * hang the write. Depths 2..64, the same runs `flipChain` reaches (it counts the source as
   * depth 1); past them a run keeps its phase.
   */
  private settleChainAbove(undoRunId: string, sourceRunId: string): void {
    const db = this.engineDb.getDb();
    const seen = new Set<string>([undoRunId, sourceRunId]);
    let up = this.runRow(sourceRunId)?.source_run_id ?? null, depth = 2;
    while (up !== null && !seen.has(up) && depth <= 64) {
      seen.add(up);
      const r = this.runRow(up);
      if (!r) return;
      // Only whether anything stands decides: EXISTS stops at the first, mid-run the common case.
      const stands = (db.prepare(
        `SELECT EXISTS (SELECT 1 FROM bulk_targets WHERE run_id = ? AND ${undoEligible(externalHostOf(r.target_system) !== null)}) AS n`,
      ).get(r.id) as { n: number }).n === 1;
      if (!stands) {
        db.prepare(`UPDATE bulk_runs SET phase_before_undo = phase, phase = 'undone', seen_confirmed_at = NULL WHERE id = ? AND phase IN ('done','aborted','writing')`).run(r.id);
      } else {
        // Back in the phase the undo took it from. Taken back before that was stored (v79), a run
        // without a halt reason stood done. One with a reason stays undone: the undo that would
        // put it back is refused at plan, approval and resume ({@link phaseNotKept}), and only one
        // approved before v79 and started after it reaches this point.
        db.prepare(
          `UPDATE bulk_runs SET phase = CASE WHEN phase_before_undo IS NOT NULL THEN phase_before_undo
               WHEN halt_reason IS NULL THEN 'done' ELSE phase END,
             phase_before_undo = NULL
             WHERE id = ? AND phase = 'undone'`,
        ).run(r.id);
      }
      up = r.source_run_id;
      depth++;
    }
  }

  /**
   * Close a run whose loop found nothing left to write: `done`. For an undo run, the
   * source becomes `undone` once none of what an undo takes back ({@link undoEligible}) is
   * left standing.
   */
  finish(run: Pick<BulkRunForApply, 'id' | 'kind' | 'sourceRunId'>, lease: BulkLease | null = null): BulkFenced {
    const db = this.engineDb.getDb();
    return db.transaction((): BulkFenced => {
      const hit = db.prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ? AND phase = 'writing'${leaseWhere(lease)}`)
        .run(run.id, ...leaseArgs(lease)).changes === 1;
      // A loop that lost its lease closes nothing, the source run included.
      if (this.leaseOnly(hit, lease) === 'lease') return 'lease';
      if (run.kind !== 'undo' || run.sourceRunId === null) return true;
      const src = this.runRow(run.sourceRunId);
      if (!src) return true;
      // Standing is what an undo takes back and has not: for an external source that includes
      // a failed write the undo could not restore (a conflict, or a failed write of its own) —
      // it may hold what the source wrote, so the source is not reported undone.
      const standing = db.prepare(
        `SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND ${undoEligible(externalHostOf(src.target_system) !== null)}`,
      ).get(run.sourceRunId) as { n: number };
      if (standing.n === 0) {
        db.prepare(`UPDATE bulk_runs SET phase_before_undo = phase, phase = 'undone', seen_confirmed_at = NULL WHERE id = ? AND phase IN ('done','aborted','writing')`).run(run.sourceRunId);
      }
      this.settleChainAbove(run.id, src.id);
      return true;
    })();
  }
}
