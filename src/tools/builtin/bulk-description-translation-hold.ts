import { SHOPIFY_TRANSLATION_BODY_KEY, shopifyTranslationField } from '../../core/shopify-translation-shape.js';

const DESCRIPTION_FIELD = shopifyTranslationField(SHOPIFY_TRANSLATION_BODY_KEY);

/** Any object but an array, as `normalizeJudgeRule` takes it: whatever it would read is read here. */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Whether a plan in the translation form names the product description, alone or beside other fields:
 * in the judge's schema, read as `normalizeJudgeRule` reads it (the properties themselves or a
 * JSON-schema object around them), or in an after-state. Such a plan is held back on every instance.
 *
 * Temporary: this file, its test, its one call in `bulk.ts` and that call's line in
 * `shopify-list-filter.test.ts` go together, and the form's rules then name the field again.
 */
export function namesTranslatedDescription(list: unknown, judge: unknown): boolean {
  const schema = isRecord(judge) ? judge['schema'] : undefined;
  const fields = isRecord(schema) && isRecord(schema['properties']) ? schema['properties'] : schema;
  const after = isRecord(list) ? list['after'] : undefined;
  return [fields, after].some((named) => isRecord(named) && Object.hasOwn(named, DESCRIPTION_FIELD));
}

/** What the planner is told instead. Wording U-794. */
export const DESCRIPTION_TRANSLATION_HELD = 'The bulk run cannot write translations of the product description: this is not available right now. Translations of the title, the SEO title and the SEO description are not affected. Tell the user this in one sentence. You may offer to translate a few product descriptions in this chat so that they can enter them in Shopify themselves. Do not say when it will be available. Do not suggest changing or reconnecting the Shopify connection, because that does not change it.';
