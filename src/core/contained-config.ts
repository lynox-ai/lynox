import { containedStoreToolsOpen } from './containment.js';
import { containmentErasureEnabled } from './containment-erasure.js';
import { DATAFORSEO_HOST } from './dataforseo-endpoints.js';
import { keepsStoreData } from './session.js';
import { hostPolicyOf, type ToolContext } from './tool-context.js';
import { hostAdmitted, profileFits } from '../tools/builtin/keyword-lookup.js';

/**
 * What the page says about a chat that read a store, as the engine runs it right now (`GET
 * /api/config` › `contained`). Each value is read where the engine decides it, so the page cannot
 * promise what the engine then refuses:
 * - `keeps`: tables and reports are open to such a chat and can hold store data — the
 *   contained-tools switch (`containedStoreToolsOpen`) and the shell in the sidecar
 *   (`keepsStoreData`, the write rule's own check). Off, the page keeps its read-only texts.
 * - `keyword_way`: search terms approved on a card can go to DataForSEO — the keyword cards are
 *   registered (`engine.ts`, `keyword_cards_enabled` with engine.db), the DataForSEO sign-in fits
 *   (`profileFits`) and the network policy admits the host (`hostAdmitted`), the checks
 *   `keyword_lookup` makes before it sends. Not whether the sign-in's secret is there: a missing
 *   one makes the lookup refuse after this says the way is open, which names DataForSEO where
 *   nothing is sent, never the reverse.
 * - `erasure`: removing a store connection erases what its chats wrote (`containmentErasureEnabled`).
 */
export interface ContainedConfigView {
  readonly keeps: boolean;
  readonly keyword_way: boolean;
  readonly erasure: boolean;
}

/** The engine as this view reads it. */
export interface ContainedConfigEngine {
  getToolContext(): ToolContext;
}

export function containedConfigView(engine: ContainedConfigEngine): ContainedConfigView {
  const tc = engine.getToolContext();
  return {
    keeps: containedStoreToolsOpen() && keepsStoreData(engine),
    keyword_way: keywordWayOpen(tc),
    erasure: containmentErasureEnabled(),
  };
}

function keywordWayOpen(tc: ToolContext): boolean {
  if (tc.keywordCards === undefined || tc.keywordCards === null) return false;
  if (!profileFits(tc)) return false;
  return hostAdmitted(`https://${DATAFORSEO_HOST}/`, hostPolicyOf(tc));
}
