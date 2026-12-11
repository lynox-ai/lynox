/**
 * The owner texts of a store connection bound to one shop (`OAuthGrantRecord.bound_shop_host`),
 * and the refusal that uses them. Apart from `shopify-host.ts` because they depend on whether
 * lynox runs this instance ({@link isProvisionedInstance}), whose module the store host checks
 * must not load.
 */
import { normalizeHostForMatch } from './shopify-host.js';
import { isProvisionedInstance } from './wire-capture.js';

// owner text: a connection to one shop is not moved to another shop; the way there. An instance lynox
// runs names lynox support; a self-hosted one connects the other shop under a new name.
export function shopRebindText(provisioned: boolean = isProvisionedInstance()): string {
  return provisioned
    ? 'This connection already belongs to another shop, so nothing was stored. To connect another shop, first remove the connection to the current shop in lynox. That erases what lynox holds from it. Then connect the new shop. If the connection cannot be removed yet, ask lynox support to erase the current shop\'s data.'
    : 'This connection already belongs to another shop, so nothing was stored. Connect the other shop under a new name. This version cannot remove the current connection yet.';
}

// owner text: no profile is stored under this name, but chats or runs still hold what an earlier store connection under it read.
export function shopIdHeldText(provisioned: boolean = isProvisionedInstance()): string {
  const head = 'lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved.';
  return provisioned ? `${head} Use another name, or ask lynox support to erase the store's data.` : `${head} Use another name.`;
}

/**
 * Whether a connection bound to the shop host `bound` would be bound to another shop by `next`:
 * the text that refuses it, or `null`. Hosts are compared as matched everywhere else
 * ({@link normalizeHostForMatch}); no bound host, or no next host, refuses nothing.
 */
export function shopRebindRefusal(bound: string | null, next: string | null): string | null {
  if (bound === null || next === null) return null;
  return normalizeHostForMatch(bound) === normalizeHostForMatch(next) ? null : shopRebindText();
}
