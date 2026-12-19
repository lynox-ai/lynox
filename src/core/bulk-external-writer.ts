/**
 * The writer of an external bulk run, as the worker builds it for an apply or an undo. Apart from
 * the worker so that which client a run is handed — and under which grant — can be tested
 * without a worker.
 */
import type { TargetWriter } from './bulk-apply.js';
import { externalWriter, parseBulkContract, writeMethodOf, type ExternalClient, type ExternalImage } from './bulk-external.js';
import { droppedTagsOf, htmlFieldsOfListForm, markupAddedByHost, sameHtmlField } from './bulk-html.js';
import { externalHostOf, type BulkLedger, type BulkRunForApply } from './bulk-ledger.js';
import { SHOPIFY_TRANSLATION_LIST_FORM } from './bulk-list.js';
import { shopifyMetafieldTargetIo, shopifyTargetIo, shopifyTranslationTargetIo } from './bulk-shopify.js';
import { productTitleOf } from './shopify-saved-form.js';
import { shopifyGraphqlEndpoint } from './shopify-graphql.js';
import { withListQuery, withShopifyApply, withShopifyRead, type ListQueryConstraints, type ShopifyApplyPhase, type ShopifyReadPhase } from '../tools/permission-guard.js';
import type { CapabilityContract } from '../types/capability-contract.js';

/** The worker's client for a run: its stored contract, or — handed an apply phase — a copy granted that phase's bodies. */
export type BulkApplyClientFor = (
  run: BulkRunForApply, listQuery?: undefined, shopifyRead?: undefined, shopifyApply?: ShopifyApplyPhase,
) => ExternalClient | null;

/**
 * A Shopify run writes through its form, not a verb: its contract grants none, and the apply's
 * reads and writes are granted body by body from this run's rows (`shopifyApplyOf`). Any other
 * external run writes with its contract's one verb. Null where neither holds.
 */
export function externalRunWriter(
  run: BulkRunForApply,
  /** `metafieldTypesOf` only for a metafield run: one without it writes nothing. */
  ledger: Pick<BulkLedger, 'shopifyApplyOf' | 'startDomainsOf' | 'isStopRequested'> & Partial<Pick<BulkLedger, 'metafieldTypesOf'>>,
  clientFor: BulkApplyClientFor,
): TargetWriter | null {
  // The owner's stop, as the ledger marks it for every way of stopping: read in a rate limit's
  // pause, so a stop does not wait out a minute's refill. A stop whose mark failed is not seen
  // here; the loop reads it between targets.
  const stopped = (): boolean => ledger.isStopRequested(run.id);
  const shopifyApply = ledger.shopifyApplyOf(run.id);
  if (shopifyApply !== null) {
    const host = externalHostOf(run.targetSystem);
    const endpoint = host === null ? null : shopifyGraphqlEndpoint(host);
    const client = endpoint === null ? null : clientFor(run, undefined, undefined, shopifyApply);
    if (!client || !endpoint || host === null) return null;
    if (shopifyApply.form === 'shopify_product_metafields') {
      // Written with the types the run is bound to, from its own row, and the digests its grant holds.
      const types = ledger.metafieldTypesOf?.(run.id) ?? null;
      if (types === null || shopifyApply.metafields === undefined) return null;
      const io = shopifyMetafieldTargetIo(client, endpoint, { writes: shopifyApply.writes, fields: shopifyApply.metafields.fields, types, unguarded: shopifyApply.metafields.unguarded ?? [] });
      return externalWriter(client, { io, digestsOf: io.digestsOf, foundRemoved: io.foundRemoved, stopped });
    }
    // Each text written with the digest its grant holds; a description is read back for what the
    // store holds otherwise than sent.
    if (shopifyApply.form === 'shopify_product_translation') {
      const io = shopifyTranslationTargetIo(client, endpoint, shopifyApply.writes);
      return externalWriter(client, { io, digestsOf: io.digestsOf, foundRemoved: io.foundRemoved, readBack: translationReadBack(host, ledger.startDomainsOf(run.id)), stopped });
    }
    const io = shopifyTargetIo(client, endpoint, shopifyApply.form);
    // A product's description is read back for markup the write never sent (PRD shopify-preset
    // §21.2 item 6), on this form only (N5): an image's `alt` is plain text.
    return shopifyApply.form === 'shopify_product'
      ? externalWriter(client, { io, readBack: productReadBack(host, ledger.startDomainsOf(run.id)), titleOf: productTitleOf, stopped })
      : externalWriter(client, { io, stopped });
  }
  const client = clientFor(run);
  const contract = parseBulkContract(run.contractJson);
  const method = contract ? writeMethodOf(contract) : null;
  return client && method ? externalWriter(client, { method, stopped }) : null;
}

/**
 * The contract a run's client is built with: the one the ledger handed out for the run `runId`
 * (its reads, or its approved writes), or a copy granted one of a list page's query, a Shopify
 * run's reads, or its apply — made here, in memory, so the stored contract never carries such a
 * grant. The copies are never combined: each drops the others' grants. An apply is granted only on
 * the approved contract of this same run. Null when the phase cannot be granted (a run without a
 * host, a phase its minting refuses).
 */
export function bulkRunContract(handed: CapabilityContract, targetSystem: string, phase: {
  listQuery?: ListQueryConstraints | undefined; shopifyRead?: ShopifyReadPhase | undefined; shopifyApply?: ShopifyApplyPhase | undefined;
}, runId: string): CapabilityContract | null {
  try {
    if (phase.shopifyApply !== undefined) {
      const host = externalHostOf(targetSystem);
      return host === null ? null : withShopifyApply(handed, host, phase.shopifyApply, runId);
    }
    if (phase.shopifyRead !== undefined) {
      const host = externalHostOf(targetSystem);
      return host === null ? null : withShopifyRead(handed, host, phase.shopifyRead);
    }
    return phase.listQuery !== undefined ? withListQuery(handed, phase.listQuery) : handed;
  } catch {
    return null;
  }
}

/** Whether `back` holds a string more often than `sent` does. */
function moreDropped(sent: readonly string[], back: readonly string[]): boolean {
  const held = new Map<string, number>();
  for (const v of sent) held.set(v, (held.get(v) ?? 0) + 1);
  for (const v of back) {
    const n = held.get(v) ?? 0;
    if (n === 0) return true;
    held.set(v, n - 1);
  }
  return false;
}

/** What a translation's read-back holds in its HTML field against the value sent: the bytes sent
 *  (Shopify keeps a translation as it was registered, measured 2026-12-15), else markup the write
 *  did not send, else a rewrite. A field the write did not send as text is not read here. */
function translationReadBack(storeHost: string, startDomains: readonly string[]): (sent: ExternalImage, back: ExternalImage) => 'added' | 'rewritten' | 'kept' {
  return (sent, back) => {
    const fields = htmlFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM).filter((f) => typeof sent[f] === 'string');
    for (const f of fields) {
      const s = sent[f] as string;
      const b = back[f];
      if (b === s) continue;
      if (typeof b !== 'string') return 'rewritten';
      return !markupAddedByHost({ sent: s, back: b, storeHost, startDomains }).ok || moreDropped(droppedTagsOf(s), droppedTagsOf(b)) ? 'added' : 'rewritten';
    }
    return 'kept';
  };
}

/** What a product's read-back holds in its HTML fields against the value sent: markup the write did
 *  not send in any field, else a field stored otherwise than sent — a sent text held as no text
 *  included — else the bytes sent. A field the write did not send as text is not read here. */
function productReadBack(storeHost: string, startDomains: readonly string[]): (sent: ExternalImage, back: ExternalImage) => 'added' | 'rewritten' | 'kept' {
  return (sent, back) => {
    const fields = htmlFieldsOfListForm('shopify').filter((f) => typeof sent[f] === 'string');
    const pairs = fields.flatMap((f) => {
      const b = back[f];
      return typeof b === 'string' ? [[sent[f] as string, b] as const] : [];
    });
    // A stretch the parser drops (`<body onload>`, a stray end tag) is in no tree the check reads:
    // one the store's read-back holds beyond the value sent is markup it added, live on the page.
    if (pairs.some(([s, b]) => !markupAddedByHost({ sent: s, back: b, storeHost, startDomains }).ok
      || (s !== b && moreDropped(droppedTagsOf(s), droppedTagsOf(b))))) return 'added';
    // A sent text the store holds as no text (cleared) is a removal: counted like any other. A
    // re-serialisation the comparison explains is no rewrite (a store lays out
    // every list it keeps), so only what `sameHtmlField` does not explain is counted.
    return pairs.length < fields.length || pairs.some(([s, b]) => !sameHtmlField(s, b)) ? 'rewritten' : 'kept';
  };
}
