/** The names a planner gives the product description, without the prefix of a translated field, letter
 *  case and `_`: the form's own (`tr_body_html`), the product form's, the store's, and the plain word.
 *  The form's rules name no field for it, so the plan may hold any of them. Never the SEO description. */
const DESCRIPTION_NAMES: ReadonlySet<string> = new Set(['bodyhtml', 'body', 'descriptionhtml', 'description', 'productdescription']);
const isDescriptionName = (field: string): boolean => DESCRIPTION_NAMES.has(field.replace(/^tr_/iu, '').replaceAll('_', '').toLowerCase());

/** Any object but an array, as `normalizeJudgeRule` takes it: whatever it would read is read here. */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Whether a plan in the translation form names the product description, alone or beside other fields:
 * in the judge's schema, read as `normalizeJudgeRule` reads it (the properties themselves or a
 * JSON-schema object around them), or in an after-state. Such a plan is held back on every instance.
 *
 * Temporary. Removed together: this file, its test, its call in `bulk.ts` with what the comments of
 * `planList` and `ShopifyAccessRefusal` say of it, and that call's line in `shopify-list-filter.test.ts`; then the form's rules in `bulk.ts` and the two refusals of
 * `parseShopifyTranslationListSource` (`bulk-list.ts`), with their assertions, name the field again.
 */
export function namesTranslatedDescription(list: unknown, judge: unknown): boolean {
  const schema = isRecord(judge) ? judge['schema'] : undefined;
  const fields = isRecord(schema) && isRecord(schema['properties']) ? schema['properties'] : schema;
  const after = isRecord(list) ? list['after'] : undefined;
  // `description` with a text is a JSON schema's note on another field, not a field of its own.
  return [fields, after].some((named) => isRecord(named)
    && Object.keys(named).some((name) => isDescriptionName(name) && !(name === 'description' && typeof named[name] === 'string')));
}

/** What the planner is told instead. Wording U-794. */
export const DESCRIPTION_TRANSLATION_HELD = 'The bulk run cannot write translations of the product description: this is not available right now. Translations of the title, the SEO title and the SEO description are not affected. Tell the user this in one sentence. You may offer to translate a few product descriptions in this chat so that they can enter them in Shopify themselves. Do not say when it will be available. Do not suggest changing or reconnecting the Shopify connection, because that does not change it.';
