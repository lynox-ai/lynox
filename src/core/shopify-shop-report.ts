/**
 * Tells the control plane which Shopify shop each store connection of this instance holds, so
 * that an uninstall Shopify delivers to the control plane while this instance is stopped can be
 * matched to the instance that holds the shop's data.
 *
 * Only a completed grant is reported: a connection whose connect callback was verified and whose
 * code exchange succeeded (`oauth_grant.origin === 'callback'`), with the shop the callback bound
 * (`bound_shop_host`). A profile that merely points at a store host, or whose shop cannot be told,
 * is never reported. Reports go out on connect, when the connection is removed, and once at boot,
 * so connections made before this report existed are known too.
 *
 * Best effort and never in the way: no answer, a refusal or a timeout is written to stderr and
 * changes nothing here. Outside a provisioned instance (no control plane in the env) nothing is
 * sent at all.
 */

import { controlPlaneFromEnv, type ExactControlPlane } from './exact-clearance.js';
import { boundShopHost, type ApiProfile } from './api-store.js';

/** The control plane gets this long to answer. */
export const SHOP_REPORT_TIMEOUT_MS = 5_000;

/** The one shop form the control plane accepts: lower-case `<name>.myshopify.com`. */
const SHOP_FORM = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;

export type ShopReportDeps = {
  readonly fetch?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
};

/** The shop a profile holds through a completed grant, or `null` when it holds none to report. */
export function reportableShop(profile: ApiProfile | undefined): string | null {
  if (profile === undefined) return null;
  if (profile.auth?.oauth?.preset_id !== 'shopify') return null;
  if (profile.oauth_grant?.origin !== 'callback') return null;
  const host = boundShopHost(profile)?.toLowerCase() ?? null;
  return host !== null && SHOP_FORM.test(host) ? host : null;
}

async function send(
  cp: ExactControlPlane,
  body: { shop: string; connectionId: string; removed?: true },
  deps: ShopReportDeps,
): Promise<boolean> {
  try {
    const res = await (deps.fetch ?? fetch)(
      `${cp.url}/internal/instances/${encodeURIComponent(cp.instanceId)}/shopify/shops`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-instance-secret': cp.secret },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SHOP_REPORT_TIMEOUT_MS),
      },
    );
    if (res.ok) return true;
    // A refusal names no shop here: the control plane alarms on its side.
    process.stderr.write(`[lynox:shopify] the control plane did not take a shop report for connection "${body.connectionId}" (HTTP ${String(res.status)})\n`);
    return false;
  } catch {
    process.stderr.write(`[lynox:shopify] a shop report for connection "${body.connectionId}" did not reach the control plane\n`);
    return false;
  }
}

/** Report that connection `connectionId` holds `shop` after a completed connect. */
export async function reportShopifyShop(shop: string, connectionId: string, deps: ShopReportDeps = {}): Promise<boolean> {
  const cp = controlPlaneFromEnv(deps.env);
  const folded = shop.toLowerCase();
  if (cp === null || !SHOP_FORM.test(folded)) return false;
  return send(cp, { shop: folded, connectionId }, deps);
}

/** Report that a connection that held a shop was removed. */
export async function reportShopifyShopRemoved(profile: ApiProfile | undefined, deps: ShopReportDeps = {}): Promise<boolean> {
  const shop = reportableShop(profile);
  const cp = controlPlaneFromEnv(deps.env);
  if (cp === null || shop === null || profile === undefined) return false;
  return send(cp, { shop, connectionId: profile.id, removed: true }, deps);
}

/** At boot: report every connection that holds a shop. Returns how many reports were taken. */
export async function reportShopifyShops(profiles: readonly ApiProfile[], deps: ShopReportDeps = {}): Promise<number> {
  const cp = controlPlaneFromEnv(deps.env);
  if (cp === null) return 0;
  let taken = 0;
  for (const profile of profiles) {
    const shop = reportableShop(profile);
    if (shop === null) continue;
    if (await send(cp, { shop, connectionId: profile.id }, deps)) taken += 1;
  }
  return taken;
}
