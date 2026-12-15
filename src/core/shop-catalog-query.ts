/**
 * The fixed product search a shop chat's catalog read uses: active products that are published to
 * the online store, without gift cards. It is a constant; no part of it comes from a caller.
 *
 * Syntax per the Admin GraphQL `products` query and the search syntax page on shopify.dev
 * (API 2026-10, read 2026-12-14): `status:active` (values active, archived, draft, unlisted) and
 * `published_status:published` (published to the online store) are documented filters. `gift_card`
 * is documented as a boolean filter with the example `gift_card:true`; its negation `-gift_card:true`
 * follows the page's general rule that `-` may precede a field, and is not shown for this field. A
 * space joins terms with AND.
 *
 * The search syntax page says an invalid field makes Shopify ignore the query and return all
 * results, which would widen the read to every product. The catalog read therefore sends the debug
 * header the page names (`Shopify-Search-Query-Debug=1`) and checks that the parse report under
 * `extensions.search` (`parsed.and[].field`) names each field of `SHOP_CATALOG_QUERY_FIELDS` and
 * carries no warning, before it trusts the result.
 */
export const SHOP_CATALOG_QUERY = 'status:active published_status:published -gift_card:true';

/** The three filters `SHOP_CATALOG_QUERY` must keep, as the parse report names them. */
export const SHOP_CATALOG_QUERY_FIELDS: readonly string[] = Object.freeze(['status', 'published_status', 'gift_card']);
