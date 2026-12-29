import { containedStoreToolsOpen } from './containment.js';
import { containmentErasureEnabled } from './containment-erasure.js';
import { providerListApplies } from './contained-providers.js';
import { DATAFORSEO_HOST } from './dataforseo-endpoints.js';
import { poolSuppliesLLMKeys } from './llm/provider-keys.js';
import { presetStoreHost } from './oauth-presets.js';
import { chatEndpoint, keepsStoreData, sessionInitialTier } from './session.js';
import { hostPolicyOf, type ToolContext } from './tool-context.js';
import { hostAdmitted, profileFits } from '../tools/builtin/keyword-lookup.js';
import { isMistralHost } from '../types/models.js';
import type { LynoxUserConfig, ModelTier } from '../types/index.js';

/**
 * What the page says about a chat that read a store, as the engine runs it right now (`GET
 * /api/config` › `contained`). Each value is read where the engine decides it, so the page cannot
 * promise what the engine then refuses:
 * - `keeps`: tables and reports are open to such a chat and can hold store data — the
 *   contained-tools switch (`containedStoreToolsOpen`) and the shell in the sidecar
 *   (`keepsStoreData`, the write rule's own check). Off, the page keeps its read-only texts.
 * - `keyword_way`: search terms approved on a card can go to DataForSEO — the keyword cards are
 *   registered (`engine.ts`, `keyword_cards_enabled` with engine.db), the DataForSEO sign-in fits
 *   (`profileFits`) and the network policy admits the host (`hostAdmitted`), as `keyword_lookup`
 *   asks before it sends.
 * - `erasure`: removing a store connection erases what its chats wrote (`containmentErasureEnabled`).
 * - `mistral_store`: the chat model runs on Mistral, which the provider list refuses
 *   (`contained-providers.ts`), on an instance with a store connection where the list applies and
 *   the pool supplies the keys, so another provider would be taken.
 */
export interface ContainedConfigView {
  readonly keeps: boolean;
  readonly keyword_way: boolean;
  readonly erasure: boolean;
  readonly mistral_store: boolean;
}

/** The engine as this view reads it. */
export interface ContainedConfigEngine {
  readonly config: { model?: ModelTier | undefined };
  getUserConfig(): LynoxUserConfig;
  getToolContext(): ToolContext;
}

export function containedConfigView(engine: ContainedConfigEngine): ContainedConfigView {
  const tc = engine.getToolContext();
  return {
    keeps: containedStoreToolsOpen() && keepsStoreData(engine),
    keyword_way: keywordWayOpen(tc),
    erasure: containmentErasureEnabled(),
    mistral_store: providerListApplies() && poolSuppliesLLMKeys() && storeConnected(tc)
      && isMistralHost(chatEndpoint(engine, sessionInitialTier(engine, undefined), null, null)),
  };
}

function keywordWayOpen(tc: ToolContext): boolean {
  if (tc.keywordCards === undefined || tc.keywordCards === null) return false;
  if (!profileFits(tc)) return false;
  return hostAdmitted(`https://${DATAFORSEO_HOST}/`, hostPolicyOf(tc));
}

function storeConnected(tc: ToolContext): boolean {
  return (tc.apiStore?.getAll() ?? []).some((p) => presetStoreHost(p) !== null);
}
