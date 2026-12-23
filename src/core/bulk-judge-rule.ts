/**
 * The rule a bulk run's judge applies (PRD bulk-loop §3.1, `bulk_judge`): a text, an output
 * schema over the fields F the run writes, and the model tier. Planned by `bulk_plan`, stored
 * encrypted with the run, shown to the owner before the start and bound by its hash into the
 * start and the approval.
 *
 * The schema is the only thing that bounds what a verdict can hold, and only as far as the plan
 * enforces it (PRD bulk-loop §3.1): `validateAgainstSchema` refuses unknown fields only under
 * `additionalProperties: false`, `required` is optional, and a `pattern` runs as a regex over
 * model output — before the length check, so `maxLength` does not bound it. So the plan does not
 * take a schema as given; it builds one from what it was given and refuses what it cannot bound:
 * scalars only, every string with `maxLength` or `enum`, no `pattern`, every field required,
 * nothing else allowed.
 */
import { BulkSourceError } from './bulk-plan.js';
import type { ExtractSchema, ExtractSchemaProperty } from './llm-helper.js';
import { normalizeTier, type ModelTier } from '../types/index.js';
import { hiddenCharAt } from './hidden-chars.js';
import { htmlFieldsOfFormName } from './bulk-html.js';
import { couldStandAsLiteral } from './bulk-literal.js';
import { createHash } from 'node:crypto';
import { isArtifactId, type ArtifactStore } from './artifact-store.js';
import { SHOPIFY_METAFIELD_PAIRS_MAX, shopifyMetafieldKeyOf } from './shopify-graphql.js';

/** A field name of F: one top-level name, as a list's id field is. */
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Fields one rule may decide. */
export const JUDGE_MAX_FIELDS = 20;
/** The longest a judged text field may be, in characters. */
export const JUDGE_MAX_STRING = 2_000;
/** The longest a judged HTML field may be, in characters: a field the run's list form declares
 *  HTML (`htmlFieldsOfListForm`). Above the longest measured shop description (20,822, PRD
 *  shopify-preset §21.4 item 10), with room for an admin value longer than the storefront's and a
 *  rewrite that grows. */
export const JUDGE_MAX_HTML = 32_000;
/** The longest rule text. */
export const JUDGE_MAX_RULE_CHARS = 4_000;
/** The most a verdict's fields that are not HTML may take together in bytes, as {@link judgeAfterBound}
 *  counts them. The HTML fields are bounded together by {@link JUDGE_MAX_HTML} characters instead. */
export const JUDGE_MAX_AFTER_BYTES = 32 * 1024;
/** Bytes a number in a verdict may take as JSON: the longest a double prints is 25
 *  (`-0.0000012345678901234567`); rounded up. */
const NUMBER_BYTES = 32;
/** Names an object literal does not hold as its own field. */
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export interface JudgeRule {
  /** What the model is told to decide, per target. Never a target's words, but not always the
   *  owner's either: the agent may draft it from third-party data (keyword data for a shop's
   *  meta texts), and the owner approves it without having written it. Nothing in the schema can
   *  bar a string's content, so a field's value check carries that load (`seo-text.ts`). */
  rule: string;
  /** The verdict's shape over F, normalised by {@link normalizeJudgeRule}. */
  schema: ExtractSchema;
  /** The tier that places the judge's call: which provider serves it, and the gate and booking.
   *  The model is set per provider (`JUDGE_MODELS`), not by the tier. Default `fast`. */
  tier: ModelTier;
  /** The verdict's shape. `envelope`: `{ keep, after }`, where `keep: true` leaves the target as it
   *  is without the model repeating it. Absent: the flat verdict over F, as every rule planned
   *  before the envelope was stored; such a rule keeps its hash, and its run its checksum. */
  verdict?: 'envelope' | 'envelope2' | undefined;
  /** The fields of F whose value must stand in the context C word for word (`bulk-literal.ts`):
   *  a fact the judge takes from the product's own data, never one it words. Only with an
   *  `envelope2` verdict, never empty, and only with a context; absent for every other rule, so
   *  a rule planned without it keeps its hash. */
  literal?: string[] | undefined;
  /** The context C (PRD shopify-preset §20.2 item 7): fields the judge reads beside the record
   *  and never writes — disjoint from F, never the id field, on a Shopify list only
   *  {@link SHOPIFY_CONTEXT_FIELDS}. Shown to the owner before the start. Absent when none is
   *  planned, never empty: a rule planned without C keeps its hash, and its run its checksum. */
  context?: string[] | undefined;
  /** Where the rule's text came from when the planner named a saved artifact instead of typing
   *  it ({@link judgeRuleFromArtifact}): the artifact, its version and the text's SHA-256 as read
   *  at planning. The text itself is `rule`, byte for byte. Absent for a typed rule, never
   *  `undefined`: a typed rule keeps its hash. */
  source?: JudgeRuleSource | undefined;
}

/** The saved text a rule was taken from: read once, at planning, and never again for the run. */
export interface JudgeRuleSource {
  artifact: string;
  version: number;
  sha256: string;
  /** The artifact's title as it was at planning, to name it to the owner later without reading it
   *  again: once it is gone there is nothing to read. An access can write a title, so it is a
   *  foreign value wherever it is shown. Absent for an artifact without a title. */
  title?: string | undefined;
}

/** Why a run whose rule came from an artifact may not start, by code: the owner's page words each
 *  code itself; `message` is the engine's English for any other reader. */
export interface JudgeRuleSourceRefusal {
  code: 'rule_source_changed' | 'rule_source_gone' | 'rule_source_unreadable';
  message: string;
  /** The title as planned ({@link JudgeRuleSource.title}); never on `rule_source_unreadable`. */
  title?: string | undefined;
}

/** The artifact types whose content is text a rule can be: not a page, a diagram or a table. */
const RULE_ARTIFACT_TYPES: ReadonlySet<string> = new Set(['markdown', 'text']);

/** The most characters of an artifact's title a run keeps to name it later: an access can write
 *  a title of any length, and the owner's page shows a few dozen. */
export const JUDGE_RULE_SOURCE_TITLE_MAX = 200;

const sha256Of = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The judge input with its rule read from a saved artifact, when the planner named one as
 * `judge.rule_artifact` instead of typing `judge.rule`; null when it typed the rule. The model
 * retypes a long rule on the way (it spelled out umlauts, dropped quoted examples, changed
 * quotes), and a rule the owner had approved word for word reached the run changed. Named, the
 * text is the artifact's content as stored, not one byte altered: no trim, no normalisation.
 *
 * The owner's only: an access (a mandate) lists and writes artifacts but does not read their
 * content, and a run's rule is shown to the owner and sent to a model. Under an access the rule
 * is typed, as before.
 */
export function judgeRuleFromArtifact(
  input: unknown,
  planner: () => { store: Pick<ArtifactStore, 'get'> | null; ownerPlans: boolean },
): { input: Record<string, unknown>; source: JudgeRuleSource } | null {
  if (!isPlainObject(input) || !Object.hasOwn(input, 'rule_artifact')) return null;
  const { rule_artifact: ref, ...rest } = input;
  const { store, ownerPlans } = planner();
  if (rest['rule'] !== undefined) throw new BulkSourceError('Give judge.rule or judge.rule_artifact, not both.');
  if (!ownerPlans) {
    throw new BulkSourceError('judge.rule_artifact is for the owner: under an access, type the rule as judge.rule.');
  }
  if (!isArtifactId(ref)) throw new BulkSourceError('judge.rule_artifact must be the id of a saved artifact, as artifact_list shows it.');
  if (store === null) throw new BulkSourceError('Saved artifacts are not available on this instance: type the rule as judge.rule.');
  // Read as a reader without a chat: a rule is never taken from a stamped report, which answers as
  // an id that does not exist, so no run gets its rule from data read through a store connection.
  const artifact = store.get(ref, { kind: 'headless' });
  if (artifact === null) throw new BulkSourceError(`There is no saved artifact ${ref}.`);
  if (artifact.lostOnSave === true) throw new BulkSourceError(`Artifact ${ref} lost its document on a save: save the rule again, then plan with its id.`);
  if (!RULE_ARTIFACT_TYPES.has(artifact.type)) {
    throw new BulkSourceError(`Artifact ${ref} is of type ${artifact.type}; a rule is taken only from a markdown or text artifact.`);
  }
  // Named by the artifact, so the planner knows which text to fix: the same checks
  // `normalizeJudgeRule` applies to a typed rule, which would name judge.rule.
  if (artifact.content.trim() === '') throw new BulkSourceError(`Artifact ${ref} is empty; a rule needs text.`);
  refuseHidden(artifact.content, `Artifact ${ref}`);
  if (artifact.content.length > JUDGE_MAX_RULE_CHARS) {
    throw new BulkSourceError(
      `Artifact ${ref} has ${String(artifact.content.length)} characters; a rule may have at most ${String(JUDGE_MAX_RULE_CHARS)}. Save the rule alone as its own artifact and plan with that id.`,
    );
  }
  return {
    input: { ...rest, rule: artifact.content },
    source: {
      artifact: artifact.id, version: artifact.version, sha256: sha256Of(artifact.content),
      ...(typeof artifact.title === 'string' && artifact.title !== ''
        ? { title: [...artifact.title].slice(0, JUDGE_RULE_SOURCE_TITLE_MAX).join('') }
        : {}),
    },
  };
}

/**
 * Why a run whose rule was taken from an artifact may not start: the artifact changed or is gone
 * since the run was planned; null when it holds the same text, or the rule was typed. The run
 * keeps the text it was planned with either way, so nothing switches to the newer version; but an
 * owner who edited the rule meant the edit, and starting on the old text would judge by a rule
 * they replaced.
 */
export function judgeRuleSourceChanged(rule: Pick<JudgeRule, 'source'>, store: Pick<ArtifactStore, 'get'> | null): JudgeRuleSourceRefusal | null {
  if (rule.source === undefined) return null;
  // Only the code: nothing the store said about why it could not be read.
  if (store === null) {
    return { code: 'rule_source_unreadable', message: "Saved artifacts cannot be read on this instance right now, so lynox cannot check this run's rule. Nothing was judged. Try again later." };
  }
  // Named by the title it had at planning, never by one read now.
  const title = rule.source.title;
  const titled = title !== undefined ? { title } : {};
  const now = store.get(rule.source.artifact, { kind: 'headless' });
  if (now === null) {
    return { code: 'rule_source_gone', message: "The artifact with this run's rule has been deleted or cannot be read. Ask lynox in the chat to plan the run again.", ...titled };
  }
  if (sha256Of(now.content) !== rule.source.sha256) {
    // Someone with access to this instance may have changed it, not only the owner.
    return { code: 'rule_source_changed', message: "This run's rule has changed since it was planned. The change may not be yours. Read the rule under Artifacts, then ask lynox in the chat to plan the run again.", ...titled };
  }
  return null;
}

/** The fields a Shopify product run may read as context C: the product's own texts and its
 *  type, vendor and tags, flat as {@link shopifyContextOf} projects them. */
export const SHOPIFY_CONTEXT_FIELDS: readonly string[] = Object.freeze([
  'title', 'descriptionHtml', 'seo_title', 'seo_description', 'productType', 'vendor', 'tags',
]);

/** The context a translation run reads, and the only one it may: the text the target translates
 *  (`source`, as the store holds it in its primary locale) and the language to translate it into
 *  (`language`, a name from {@link TRANSLATION_LANGUAGES}, never the store's or the plan's text). */
export const TRANSLATION_CONTEXT_FIELDS: readonly string[] = Object.freeze(['source', 'language']);

/** The languages a translation run writes, by the locale code the store names them with. A code
 *  not in it has no language: a target in it is not sent to a model. */
export const TRANSLATION_LANGUAGES: Readonly<Record<string, string>> = Object.freeze({ fr: 'French', it: 'Italian' });

/** The language a translation into `locale` is written in, or null for a locale outside {@link TRANSLATION_LANGUAGES}. */
export function translationLanguageOf(locale: string): string | null {
  return Object.hasOwn(TRANSLATION_LANGUAGES, locale) ? TRANSLATION_LANGUAGES[locale]! : null;
}

/** Whether a judge on a list of this form translates: it reads {@link TRANSLATION_CONTEXT_FIELDS}
 *  as its context, all of it, and writes nothing literal. */
export function judgesTranslationOfListForm(form: unknown): boolean {
  return form === 'shopify_translation';
}

/** The names a context may take on a list of this form, or undefined where the form does not
 *  bound them (a list that is not a store's: its elements' fields are the API's). A store form
 *  that takes no judge yet takes no context either. */
export function contextFieldsOfListForm(form: unknown): readonly string[] | undefined {
  if (judgesTranslationOfListForm(form)) return TRANSLATION_CONTEXT_FIELDS;
  // A filtered product list (`shopify_filtered`) reads its products with the same document.
  // A judged metafield list's preview reads its products' texts beside their metafields (`SHOPIFY_METAFIELD_READ_DOCUMENTS`).
  if (form === 'shopify' || form === 'shopify_filtered' || form === 'shopify_metafields') return SHOPIFY_CONTEXT_FIELDS;
  if (form === 'shopify_media') return [];
  return undefined;
}

/** Whether a judge on a list of this form decides metafields (`metafield:custom.<key>`), which
 *  {@link normalizeJudgeRule} holds to their own rules (`metafields`). */
export function judgesMetafieldsOfListForm(form: unknown): boolean {
  return form === 'shopify_metafields';
}

/** Targets with a verdict a write can use: not invalid (before the judge or by its answer), and
 *  not still waiting for one. The run's summary and `bulk_status` count the same way. */
export function judgedTargets(s: { total: number; changes: { invalid: number }; judge: { unjudged: number } | null }): number {
  return Math.max(0, s.total - s.changes.invalid - (s.judge?.unjudged ?? 0));
}

/** The fields F a rule decides, in the schema's order. */
export function judgeFields(rule: Pick<JudgeRule, 'schema'>): string[] {
  return Object.keys(rule.schema.properties);
}

/** What a target is planned with before its verdict: every field of F, null. Its keys are F,
 *  so reading a target's before-image over it reads exactly F. */
export function judgeTemplate(rule: Pick<JudgeRule, 'schema'>): Record<string, null> {
  return Object.fromEntries(judgeFields(rule).map((f) => [f, null]));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteOrUndefined(v: unknown, what: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new BulkSourceError(`judge.schema: ${what} must be a number.`);
  return v;
}

/**
 * Refuse a text the owner confirms and the judge reads if it carries a character the owner does
 * not see (`hiddenCharAt`): the model would follow what the page shows only as a marking. The
 * message names the rule, not the character, and where the text holds it, in characters. An enum
 * value is a choice, not running text, so it takes no hidden character in any place (`inPlace`).
 */
function refuseHidden(text: string, what: string, opts: { inPlace?: boolean } = {}): void {
  const at = hiddenCharAt(text, opts);
  if (at === -1) return;
  throw new BulkSourceError(
    `${what} holds a character a reader does not see (an invisible format, direction or control character, `
    + `or a joiner or variation selector outside the emoji or word it belongs to) at character ${String(at + 1)}. `
    + 'The owner confirms this text as shown, so it must be plain text: newline, carriage return and tab are fine.',
  );
}

function normalizeProperty(name: string, raw: unknown, maxString: number): ExtractSchemaProperty {
  if (!isPlainObject(raw)) throw new BulkSourceError(`judge.schema: field ${name} must be an object with a type.`);
  if (Object.hasOwn(raw, 'pattern')) {
    // A regex the planner writes runs over output the target's text steers, before any length
    // check: catastrophic backtracking blocks the event loop, and with it the run's lease.
    throw new BulkSourceError(`judge.schema: field ${name} uses pattern, which a judged run does not take. Use enum or maxLength.`);
  }
  switch (raw['type']) {
    case 'string': {
      const enumValues = raw['enum'];
      if (enumValues !== undefined) {
        if (!Array.isArray(enumValues) || enumValues.length === 0 || enumValues.length > 100
          || !enumValues.every((e) => typeof e === 'string' && e.length > 0 && e.length <= 200)) {
          throw new BulkSourceError(`judge.schema: field ${name}: enum must be 1–100 texts of up to 200 characters.`);
        }
        (enumValues as string[]).forEach((e, i) => { refuseHidden(e, `judge.schema: field ${name}: enum value ${String(i + 1)}`, { inPlace: false }); });
        return { type: 'string', enum: [...new Set(enumValues as string[])] };
      }
      const max = raw['maxLength'];
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > maxString) {
        throw new BulkSourceError(`judge.schema: text field ${name} needs maxLength (1–${String(maxString)}) or enum.`);
      }
      const min = raw['minLength'];
      if (min !== undefined && (typeof min !== 'number' || !Number.isInteger(min) || min < 0 || min > max)) {
        throw new BulkSourceError(`judge.schema: field ${name}: minLength must be a whole number up to maxLength.`);
      }
      return { type: 'string', maxLength: max, ...(min !== undefined ? { minLength: min } : {}) };
    }
    case 'number':
    case 'integer': {
      const minimum = finiteOrUndefined(raw['minimum'], `field ${name}: minimum`);
      const maximum = finiteOrUndefined(raw['maximum'], `field ${name}: maximum`);
      return { type: raw['type'], ...(minimum !== undefined ? { minimum } : {}), ...(maximum !== undefined ? { maximum } : {}) };
    }
    case 'boolean':
      return { type: 'boolean' };
    default:
      // A list or an object is not a field a bulk target holds: the external path writes
      // scalars only, and a data-store column holds one value.
      throw new BulkSourceError(`judge.schema: field ${name} must be text, a number, an integer or true/false.`);
  }
}

/**
 * The context C a rule plans, or undefined for none: 0 to {@link JUDGE_MAX_FIELDS} top-level
 * names under F's name rule, no duplicates, none of F, not the id field, and where `allowed` is
 * given only its names. An empty list is no context, so it is left out of the rule.
 */
function normalizeContext(
  raw: unknown, fields: readonly string[], idField: string | undefined, allowed: readonly string[] | undefined,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > JUDGE_MAX_FIELDS) {
    throw new BulkSourceError(`judge.context must be a list of 0–${String(JUDGE_MAX_FIELDS)} field names.`);
  }
  const seen = new Set<string>();
  for (const name of raw) {
    if (typeof name !== 'string' || !FIELD_RE.test(name) || RESERVED_NAMES.has(name)) {
      throw new BulkSourceError('judge.context: a field name must be one top-level name (letters, digits, _), not __proto__, constructor or prototype.');
    }
    if (seen.has(name)) throw new BulkSourceError(`judge.context names ${name} twice.`);
    if (fields.includes(name)) {
      throw new BulkSourceError(`judge.context names ${name}, which judge.schema decides: a field is either read as context or decided, not both.`);
    }
    if (idField !== undefined && name === idField) {
      throw new BulkSourceError('judge.context must not name the id field: the run reads it already, as the target.');
    }
    if (allowed !== undefined && !allowed.includes(name)) {
      throw new BulkSourceError(`judge.context names ${name}, which this form does not read. It reads: ${allowed.join(', ')}.`);
    }
    seen.add(name);
  }
  return seen.size === 0 ? undefined : [...seen];
}

/**
 * Build the rule a run stores from what `bulk_plan` was given, or refuse it. `idField`: the
 * field a list identifies its elements by — a verdict never sets it, and the context never names
 * it. `contextFields`: the names a context may take where the source's form bounds them (a
 * Shopify list: {@link SHOPIFY_CONTEXT_FIELDS}); any name of F's rule without it. `htmlFields`:
 * the fields the run's list form declares HTML, which may ask for up to {@link JUDGE_MAX_HTML}
 * characters; every other text field up to {@link JUDGE_MAX_STRING}.
 */
export function normalizeJudgeRule(
  input: unknown,
  opts: { idField?: string | undefined; contextFields?: readonly string[] | undefined; htmlFields?: readonly string[] | undefined; source?: JudgeRuleSource | undefined; metafields?: boolean | undefined; translation?: boolean | undefined } = {},
): JudgeRule {
  if (!isPlainObject(input)) throw new BulkSourceError('judge must be an object with rule and schema.');
  const rule = input['rule'];
  if (typeof rule !== 'string' || rule.trim() === '') {
    throw new BulkSourceError(`judge.rule must be a text of 1–${String(JUDGE_MAX_RULE_CHARS)} characters, or name a saved artifact as judge.rule_artifact.`);
  }
  if (rule.length > JUDGE_MAX_RULE_CHARS) {
    // The counted length, so the model shortens by a number instead of an estimate.
    throw new BulkSourceError(
      `judge.rule has ${String(rule.length)} characters; it may have at most ${String(JUDGE_MAX_RULE_CHARS)}. Shorten it by at least ${String(rule.length - JUDGE_MAX_RULE_CHARS)}.`,
    );
  }
  refuseHidden(rule, 'judge.rule');
  const rawSchema = input['schema'];
  if (!isPlainObject(rawSchema)) throw new BulkSourceError('judge.schema must be an object.');
  // Either the properties themselves or a JSON-schema object around them.
  const rawProps = isPlainObject(rawSchema['properties']) ? rawSchema['properties'] : rawSchema;
  const names = Object.keys(rawProps);
  if (names.length === 0 || names.length > JUDGE_MAX_FIELDS) {
    throw new BulkSourceError(`judge.schema must name 1–${String(JUDGE_MAX_FIELDS)} fields.`);
  }
  // A metafield run decides only metafields, by the names its fixed form takes, and no more than
  // one write of them holds.
  if (opts.metafields === true && names.length > SHOPIFY_METAFIELD_PAIRS_MAX) {
    throw new BulkSourceError(`judge.schema may decide at most ${String(SHOPIFY_METAFIELD_PAIRS_MAX)} metafields.`);
  }
  const properties: Record<string, ExtractSchemaProperty> = {};
  for (const name of names) {
    if (opts.metafields === true) {
      const key = shopifyMetafieldKeyOf(name);
      if (key === null) {
        throw new BulkSourceError('judge.schema: on form shopify_metafields each field is a metafield of the store\'s own namespace, named metafield:custom.<key> (lower-case letters, digits and _).');
      }
      // The judge sees the key alone (`judgeModelView`), so the key is a top-level name of its answer.
      if (RESERVED_NAMES.has(key)) {
        throw new BulkSourceError('judge.schema: a judged metafield\'s key must not be __proto__, constructor or prototype.');
      }
    } else if (!FIELD_RE.test(name) || RESERVED_NAMES.has(name)) {
      throw new BulkSourceError('judge.schema: a field name must be one top-level name (letters, digits, _), not __proto__, constructor or prototype.');
    }
    if (opts.idField !== undefined && name === opts.idField) {
      throw new BulkSourceError('judge.schema must not decide the id field: the run could not check it reads back the target it listed.');
    }
    properties[name] = normalizeProperty(name, rawProps[name], opts.htmlFields?.includes(name) === true ? JUDGE_MAX_HTML : JUDGE_MAX_STRING);
    // A judged metafield is written only as text (`SHOPIFY_METAFIELD_JUDGE_TYPES`).
    if (opts.metafields === true && properties[name].type !== 'string') {
      throw new BulkSourceError(`judge.schema.${name} must be type "string": a judged metafield is written as text.`);
    }
  }
  const schema: ExtractSchema = { type: 'object', properties, required: names, additionalProperties: false };
  // An HTML field is bounded by its own maxLength (JUDGE_MAX_HTML); the other fields together by
  // the byte bound, as before.
  const plain: ExtractSchema = { ...schema, properties: Object.fromEntries(Object.entries(properties).filter(([n]) => opts.htmlFields?.includes(n) !== true)) };
  // Every HTML field together: one call's output cap (JUDGE_HTML_OUTPUT_CAP) is measured for one
  // description of the longest length, not two (WooCommerce has two HTML fields).
  const html = Object.entries(properties).filter(([n]) => opts.htmlFields?.includes(n) === true)
    .reduce((sum, [, p]) => sum + (p.type !== 'string' ? 0 : p.enum ? Math.max(...p.enum.map((e) => [...e].length)) : p.maxLength ?? 0), 0);
  if (html > JUDGE_MAX_HTML) {
    throw new BulkSourceError(`judge.schema: the HTML fields together may ask for at most ${String(JUDGE_MAX_HTML)} characters; lower their maxLength values or shorten their choices.`);
  }
  if (judgeAfterBound(plain) > JUDGE_MAX_AFTER_BYTES) {
    throw new BulkSourceError('judge.schema allows a verdict larger than a bulk target may hold: lower the maxLength values.');
  }
  const tierRaw = input['tier'];
  const tier = tierRaw === undefined ? 'fast' : normalizeTier(typeof tierRaw === 'string' ? tierRaw : '');
  if (tier === undefined) throw new BulkSourceError('judge.tier must be fast, balanced or deep.');
  const context = normalizeContext(input['context'], names, opts.idField, opts.contextFields);
  const literal = normalizeLiteral(input['literal'], properties, context, opts.htmlFields ?? []);
  if (opts.metafields === true) refuseMetafieldRule(names, context, literal);
  if (opts.translation === true) refuseTranslationRule(context, literal);
  // Left out, never `undefined`: `canonicalJson` writes an undefined key as null, and the rule's
  // hash would change for every rule planned without a context.
  // The source only as the caller read it (`judgeRuleFromArtifact`), never from the input: a
  // planner that wrote one itself would claim a text it typed came from a saved artifact.
  return { rule, schema, tier, verdict: 'envelope2', ...(context !== undefined ? { context } : {}), ...(literal !== undefined ? { literal } : {}), ...(opts.source !== undefined ? { source: opts.source } : {}) };
}

/**
 * What a judge on a translation run holds to beyond any rule: it reads the whole of
 * {@link TRANSLATION_CONTEXT_FIELDS}, in that order, so the text it translates and the language
 * are always in front of it, and it writes nothing literal — a translation is never found word
 * for word in the context.
 */
function refuseTranslationRule(context: readonly string[] | undefined, literal: readonly string[] | undefined): void {
  const want = TRANSLATION_CONTEXT_FIELDS;
  if (context === undefined || context.length !== want.length || context.some((c, i) => c !== want[i])) {
    throw new BulkSourceError(`judge.context must be exactly ${JSON.stringify(want)} on form shopify_translation: the judge translates the source into the language.`);
  }
  if (literal !== undefined) {
    throw new BulkSourceError('judge.literal is not taken on form shopify_translation: a translation is not found word for word in the context.');
  }
}

/**
 * What a judge on metafields holds to beyond any rule: every field it decides is literal — a value
 * only from the product's own data, found there word for word, never one the judge words — so it
 * has a context to find it in; and no key of them is a name the context reads, so the judge, which
 * sees each metafield by its key (`judgeModelNames`), is never shown one name for two fields.
 */
function refuseMetafieldRule(fields: readonly string[], context: readonly string[] | undefined, literal: readonly string[] | undefined): void {
  const loose = fields.find((f) => literal?.includes(f) !== true);
  if (loose !== undefined) {
    throw new BulkSourceError(`judge.literal must name every metafield judge.schema decides, ${JSON.stringify(loose)} among them: a metafield is written only with a value found word for word in judge.context.`);
  }
  const keys = fields.map((f) => shopifyMetafieldKeyOf(f));
  const shared = (context ?? []).find((c) => keys.includes(c));
  if (shared !== undefined) {
    throw new BulkSourceError(`judge.context names ${shared}, which is also the key of a metafield judge.schema decides: read another field as context, or plan the run without it.`);
  }
}

/**
 * The rule as the judge's model sees it, and the way back. A metafield is decided under its key
 * (`material`), not its field (`metafield:custom.material`): a schema's property names are bounded
 * by some providers, and the key is the name the store's owner gave it. Every other rule is its
 * own view. Only the call is renamed — the rule stored, hashed and shown keeps the fields as
 * planned, and a verdict is read back into them before anything else reads it.
 */
export interface JudgeModelView {
  /** The rule with F, and its literal fields, under the names the model sees. */
  rule: JudgeRule;
  /** A record over F as the model is shown it. */
  toModel(record: Record<string, unknown>): Record<string, unknown>;
  /** A verdict's fields back under F's names. A name the view does not know stays as it came, so
   *  a verdict that names a field outside F is still refused as one. */
  fromModel(after: Record<string, unknown>): Record<string, unknown>;
  /** The field of F a model name stands for, or null. */
  fieldOf(name: string): string | null;
}

export function judgeModelView(rule: JudgeRule): JudgeModelView {
  const fields = judgeFields(rule);
  const keys = fields.map((f) => shopifyMetafieldKeyOf(f));
  if (fields.length === 0 || keys.some((k) => k === null)) {
    return { rule, toModel: (r) => r, fromModel: (a) => a, fieldOf: (n) => fields.includes(n) ? n : null };
  }
  const toKey = new Map(fields.map((f, i) => [f, keys[i]!]));
  const toField = new Map(fields.map((f, i) => [keys[i]!, f]));
  const rename = (record: Record<string, unknown>, map: ReadonlyMap<string, string>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(record).map(([n, v]) => [map.get(n) ?? n, v]));
  const schema: ExtractSchema = {
    ...rule.schema,
    properties: Object.fromEntries(Object.entries(rule.schema.properties).map(([n, p]) => [toKey.get(n) ?? n, p])),
    ...(rule.schema.required !== undefined ? { required: rule.schema.required.map((n) => toKey.get(n) ?? n) } : {}),
  };
  const view: JudgeRule = { ...rule, schema, ...(rule.literal !== undefined ? { literal: rule.literal.map((n) => toKey.get(n) ?? n) } : {}) };
  return {
    rule: view,
    toModel: (r) => rename(r, toKey),
    fromModel: (a) => rename(a, toField),
    fieldOf: (n) => toField.get(n) ?? null,
  };
}

/** Whether a rule's verdict is the envelope `{ keep, after }`, in either version. */
export function isEnvelopeRule(rule: Pick<JudgeRule, 'verdict'>): boolean {
  return rule.verdict === 'envelope' || rule.verdict === 'envelope2';
}

/** The literal fields as planned: names of F, each once, only with a context that could hold their
 *  values. Absent when none is planned, never empty. */
function normalizeLiteral(raw: unknown, properties: Readonly<Record<string, ExtractSchemaProperty>>, context: readonly string[] | undefined, htmlFields: readonly string[]): string[] | undefined {
  const fields = Object.keys(properties);
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((n) => typeof n !== 'string')) {
    throw new BulkSourceError('judge.literal must be a list of field names of judge.schema, or left out.');
  }
  const names = raw as string[];
  const unknown = names.find((n) => !fields.includes(n));
  if (unknown !== undefined) throw new BulkSourceError(`judge.literal names ${JSON.stringify(unknown)}, which judge.schema does not decide.`);
  if (new Set(names).size !== names.length) throw new BulkSourceError('judge.literal names a field twice.');
  // No number is checked word for word (`bulk-literal.ts`): a number field as literal would never
  // be written, so it is refused here, before any call is paid.
  const number = names.find((n) => properties[n]?.type === 'number' || properties[n]?.type === 'integer');
  if (number !== undefined) {
    throw new BulkSourceError(`judge.literal names ${JSON.stringify(number)}, a number field: numbers are not checked word for word, so leave it out of literal; the start view then shows it as not checked.`);
  }
  // A field of fixed choices none of which could ever be found (`couldStandAsLiteral`) would never
  // be written either: refused the same way.
  const choiceless = names.find((n) => {
    const p = properties[n];
    return p?.type === 'string' && p.enum !== undefined && !p.enum.some((c) => couldStandAsLiteral(c));
  });
  if (choiceless !== undefined) {
    throw new BulkSourceError(`judge.literal names ${JSON.stringify(choiceless)}, none of whose choices could ever be found word for word (each has a digit, markup or an ampersand, a format character, a line break or spacing other than single spaces, is not in NFC, or has no letter at its start or end), so leave it out of literal.`);
  }
  if (context === undefined || context.length === 0) {
    throw new BulkSourceError('judge.literal needs judge.context: a value is checked against the fields the judge reads, and without a context there is nothing to find it in.');
  }
  // Only plain text is a source for a literal field (`bulk-literal.ts`): a context of formatted
  // fields alone could never confirm a value, and every literal field would stay unwritten.
  if (context.every((n) => htmlFields.includes(n))) {
    throw new BulkSourceError(`judge.literal needs a plain-text field in judge.context: ${context.map((n) => JSON.stringify(n)).join(', ')} ${context.length === 1 ? 'is' : 'are'} formatted, and a formatted text is not read for a literal field.`);
  }
  return [...names];
}

/** The most characters of an `envelope2` verdict's `missing` line (`BULK_MISSING_MAX` in the ledger keeps the same). */
export const JUDGE_MISSING_MAX = 200;

/** The schema the judge's call is bound by: the rule's own over F, or around it the envelope
 *  `{ keep, after }`. `after` keeps `additionalProperties: false`, so a verdict names no field
 *  outside F. The first envelope keeps F's `required` too, so a verdict that changes a target names
 *  every field of F; `envelope2` requires none, and a field left out is not written. Only `keep` is
 *  required, because a kept target needs no `after` (a missing one on `keep: false` is refused
 *  after the call). `envelope2` also has `missing`: the judge's one line on what the data do not
 *  give, the third outcome beside keep and after. */
export function judgeCallSchema(rule: Pick<JudgeRule, 'schema' | 'verdict'>): ExtractSchema {
  if (!isEnvelopeRule(rule)) return rule.schema;
  // `envelope2`: a field left out of `after` is one the judge did not find, and it is not written
  // (PRD shopify-preset §20.2, S20-3 as revised). The first envelope keeps F required.
  const required = rule.verdict === 'envelope2' ? [] : rule.schema.required ?? [];
  return {
    type: 'object',
    properties: {
      keep: { type: 'boolean' },
      after: { type: 'object', properties: rule.schema.properties, required, additionalProperties: false },
      ...(rule.verdict === 'envelope2' ? { missing: { type: 'string' as const, maxLength: JUDGE_MISSING_MAX } } : {}),
    },
    required: ['keep'],
    additionalProperties: false,
  };
}

/**
 * The most bytes a verdict under `schema` can take as JSON — an upper bound, not a count of
 * characters (PRD bulk-loop §3.1): a character takes up to 4 bytes in UTF-8 and up to 6 as a
 * JSON escape, and the keys, quotes, colons and commas count. A run's byte cap is checked against
 * this before any call is paid, so it cannot fail on a verdict afterwards.
 */
export function judgeAfterBound(schema: ExtractSchema): number {
  let bytes = 2; // {}
  for (const [name, prop] of Object.entries(schema.properties)) {
    bytes += Buffer.byteLength(JSON.stringify(name), 'utf8') + 2; // "name": and a comma
    switch (prop.type) {
      case 'string':
        bytes += 2 + (prop.enum
          ? Math.max(...prop.enum.map((e) => Buffer.byteLength(JSON.stringify(e), 'utf8') - 2))
          : 6 * (prop.maxLength ?? JUDGE_MAX_STRING));
        break;
      case 'boolean':
        bytes += 5;
        break;
      case 'object':
        bytes += judgeAfterBound(prop as unknown as ExtractSchema);
        break;
      default:
        bytes += NUMBER_BYTES;
    }
  }
  return bytes;
}

/**
 * Output tokens a verdict call may take: the verdict's byte bound plus room for the tool call
 * around it — a token is at least one byte, so this is never too few below the cap — and at most
 * 8000, or {@link JUDGE_HTML_OUTPUT_CAP} for a schema with a text field longer than
 * {@link JUDGE_MAX_STRING}, which only an HTML field may be. A reply cut off anyway is refused (`refuseCutOff`), never recorded: the bound decides
 * how useful a large schema is, not whether a verdict is whole. A judge model that thinks before
 * it answers gets room on top (`judgeOutputBudget`); the call and the run's worst-case cost check
 * count that budget.
 */
export function judgeMaxOutputTokens(schema: ExtractSchema): number {
  return Math.min(judgeOutputCap(schema), Math.max(256, judgeAfterBound(schema) + 128));
}

/** The output cap of a verdict call: {@link JUDGE_HTML_OUTPUT_CAP} for a schema with a text field
 *  longer than {@link JUDGE_MAX_STRING} — only an HTML field may be (`normalizeJudgeRule`) — and
 *  8,000 otherwise (PRD shopify-preset §21.4 item 10). */
function judgeOutputCap(schema: ExtractSchema): number {
  const long = Object.values(schema.properties).some((p) => p.type === 'string' && (p.maxLength ?? 0) > JUDGE_MAX_STRING
    || p.type === 'object' && judgeOutputCap(p as unknown as ExtractSchema) === JUDGE_HTML_OUTPUT_CAP);
  return long ? JUDGE_HTML_OUTPUT_CAP : 8_000;
}

/** Output tokens a verdict call with an HTML field may take. */
export const JUDGE_HTML_OUTPUT_CAP = 16_000;

/** The read fields of a literal rule that are formatted on the run's list form: only plain text is
 *  a source for a literal field (`bulk-literal.ts`), so the start view says these confirm nothing. */
export function formattedContextOf(rule: Pick<JudgeRule, 'context'>, form: unknown): string[] {
  const html = htmlFieldsOfFormName(form);
  return (rule.context ?? []).filter((f) => html.includes(f));
}
