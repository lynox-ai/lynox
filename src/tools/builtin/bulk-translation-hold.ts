import { isHostedInstance } from '../../contract/vocab.js';
import { readEnvAlias } from '../../core/env.js';
import { poolSuppliesLLMKeys } from '../../core/llm/provider-keys.js';

/**
 * Bulk translation is held back on an instance whose model calls the control plane pays from the
 * customer's budget: such a run would spend that budget. Temporary: this file, its test, its one call
 * in `bulk.ts` and that call's line in `shopify-list-filter.test.ts` go once a translation run is paid
 * from a budget of its own.
 *
 * An instance that brings its own key, and a self-hosted one, plan as before. A managed instance
 * whose billing tier is missing or unknown is held too: the engine cannot tell who pays there.
 */
export function bulkTranslationHeld(): boolean {
  if (poolSuppliesLLMKeys()) return true;
  const tier = readEnvAlias('LYNOX_BILLING_TIER');
  if (tier !== undefined) return !isHostedInstance(tier);
  return Boolean(process.env['LYNOX_MANAGED_INSTANCE_ID']) || Boolean(process.env['LYNOX_MANAGED_CONTROL_PLANE_URL']);
}

/** What the planner is told instead, around the offer its neighbours make. No way to lift the hold is
 *  named, since no connection does. Wording U-788. */
export const bulkTranslationHeldRefusal = (byHandOffer: string): string =>
  `The bulk run cannot write translations: this is not available on this instance yet. Tell the user this in one sentence. ${byHandOffer} Do not say when it will be available. Do not offer a Shopify link, and do not suggest changing or reconnecting the Shopify connection, because that does not change it.`;
