/**
 * The tier floor of a contained chat.
 *
 * A chat that has read a connected store is read-only (`containment.ts`). On the fast tier the
 * model still drafted values for store fields there and named the wrong button, so such a chat
 * does not go on on fast. Where this instance's Balanced model is one that was measured for this
 * work, the chat moves to it; where it is not, or the instance allows only Fast, the chat stops
 * with a sentence that says why. It never goes on on fast after it became contained.
 *
 * The decision is taken when the agent is built (`Session`), and applied by the agent at the first
 * model request after the chat became contained (`Agent._callAPI`), because a chat becomes
 * contained in the middle of a turn: the read and the drafts came in the same turn.
 */
import { cpSuppliesLLMKey } from '../contract/vocab.js';
import { isBlockedModelId, type LynoxUserConfig } from '../types/index.js';
import { providerListApplies } from './contained-providers.js';
import { readEnvAlias } from './env.js';
import type { NoticeLanguage } from './notice-language.js';
import { buildTierPresetSignal } from './tier-preset-signal.js';
import { FIREWORKS_API_BASE } from './tier-presets.js';
import { resolveTierModel, type TierProviderSnapshot } from './tier-resolver.js';

/** The code of the once-per-chat line that the chat works on Balanced (web-ui `chat.note.*`). */
export const CONTAINED_TIER_FLOOR_NOTE = 'contained_tier_floor';

/** Whether a thread carries a display note with this code. An unreadable row counts as none. */
export function threadHasNote(
  store: { getDisplayNoteRows(threadId: string): readonly { content_json: string }[] },
  threadId: string,
  code: string,
): boolean {
  for (const row of store.getDisplayNoteRows(threadId)) {
    try {
      const content = JSON.parse(row.content_json) as { _lynox_note?: { code?: unknown } } | null;
      if (content?._lynox_note?.code === code) return true;
    } catch { /* not a note this reads */ }
  }
  return false;
}

/**
 * The Balanced models measured for a contained chat. A fixed list, matched exactly: a model not on
 * it is not raised to, however close its name.
 */
export const MEASURED_FLOOR_MODELS: readonly { provider: string; modelId: string; apiBaseURL: string | undefined }[] = [
  { provider: 'anthropic', modelId: 'claude-sonnet-4-6', apiBaseURL: undefined },
  { provider: 'openai', modelId: 'accounts/fireworks/models/glm-5p3', apiBaseURL: FIREWORKS_API_BASE },
];

/** Whether a resolved Balanced snapshot is on the measured list. */
export function isMeasuredFloorModel(snap: TierProviderSnapshot): boolean {
  return MEASURED_FLOOR_MODELS.some((m) =>
    m.provider === snap.provider && m.modelId === snap.modelId && m.apiBaseURL === snap.apiBaseURL);
}

/** What an agent on the fast tier does once its chat is contained. */
export type ContainedFloor =
  | { readonly kind: 'raise'; readonly model: string }
  /** The sentence for the owner and for anyone else, picked by who sent the turn that stops. */
  | { readonly kind: 'refuse'; readonly owner: string; readonly person: string };

const CAP_FAST: Readonly<Record<NoticeLanguage, { lead: string; owner: string; person: string }>> = {
  de: {
    lead: 'Arbeit im Shop braucht mindestens die Stufe Ausgewogen. Auf dieser Instanz ist nur Schnell freigegeben.',
    owner: 'Willst du das ändern, schreib an support@lynox.ai.',
    person: 'Ändern kann das der Inhaber dieser Instanz.',
  },
  en: {
    lead: 'Work in your shop needs at least the Balanced tier. This instance only allows Fast.',
    owner: 'To change that, write to support@lynox.ai.',
    person: 'The owner of this instance can change that.',
  },
};

const NOT_MEASURED: Readonly<Record<NoticeLanguage, { lead: string; choose: (strategy: string) => string; owner: string; person: string }>> = {
  de: {
    lead: 'Das Modell der Stufe Ausgewogen auf dieser Instanz ist für Arbeit im Shop noch nicht geprüft, darum ist sie hier nicht möglich.',
    choose: (s) => `Wähl unter Einstellungen → LLM-Provider → Modell-Strategie „${s}“, oder schreib an support@lynox.ai.`,
    owner: 'Willst du das ändern, schreib an support@lynox.ai.',
    person: 'Ändern kann das der Inhaber dieser Instanz.',
  },
  en: {
    lead: 'The Balanced-tier model on this instance has not been checked for work in your shop yet, so that work is not possible here.',
    choose: (s) => `Choose “${s}” in Settings → LLM Provider → Model strategy, or write to support@lynox.ai.`,
    owner: 'To change that, write to support@lynox.ai.',
    person: 'The owner of this instance can change that.',
  },
};

/** The display name of the strategy the owner is pointed to (web-ui `llm.preset.balanced`). */
const BALANCED_STRATEGY_NAME: Readonly<Record<NoticeLanguage, string>> = { de: 'Ausgewogen', en: 'Balanced' };

export interface ContainedFloorInput {
  /** The tier the agent is built on. Only `fast` has a floor. */
  readonly tier: string;
  /** Whether this instance holds chats to the provider list (a store is connected). */
  readonly listApplies: boolean;
  /** The instance's tier cap (`max_tier`). */
  readonly maxTier: string | undefined;
  /** The snapshots the fast and the Balanced tier resolve to on this instance. */
  readonly fast: TierProviderSnapshot;
  readonly balanced: TierProviderSnapshot;
  readonly language: NoticeLanguage;
  /**
   * Whether the owner can switch to the `balanced` strategy, whose Balanced model is measured:
   * it is available on this instance and is not the strategy already chosen.
   */
  readonly balancedStrategyOffered: boolean;
  /** Whether the Balanced model is on the instance's model blocklist (`blocked_model_ids`):
   *  then it is not raised to, measured or not. */
  readonly balancedBlocked: boolean;
}

/**
 * The floor for an agent, or `undefined` when it has none (not on fast, or no store connected).
 * Raising needs the Balanced model on the measured list AND on the same wire as the fast one, so
 * the agent's client serves it; anything else refuses.
 */
export function containedFloorFor(input: ContainedFloorInput): ContainedFloor | undefined {
  if (input.tier !== 'fast' || !input.listApplies) return undefined;
  if (input.maxTier === 'fast') {
    const t = CAP_FAST[input.language];
    return { kind: 'refuse', owner: `${t.lead} ${t.owner}`, person: `${t.lead} ${t.person}` };
  }
  const sameWire = input.fast.provider === input.balanced.provider
    && input.fast.apiBaseURL === input.balanced.apiBaseURL
    && input.fast.apiKey === input.balanced.apiKey;
  if (sameWire && isMeasuredFloorModel(input.balanced) && !input.balancedBlocked) return { kind: 'raise', model: input.balanced.modelId };
  const t = NOT_MEASURED[input.language];
  // A blocked model is the operator's choice, not a strategy the owner could change: support only.
  const ownerTail = input.balancedStrategyOffered && !input.balancedBlocked ? t.choose(BALANCED_STRATEGY_NAME[input.language]) : t.owner;
  return { kind: 'refuse', owner: `${t.lead} ${ownerTail}`, person: `${t.lead} ${t.person}` };
}

/**
 * {@link containedFloorFor} on this instance as it is configured now: its store switch, its tier
 * cap, what its fast and Balanced tiers resolve to, and whether the owner can pick the `balanced`
 * strategy. `agentSnap` is what the agent actually runs on (the fast tier's snapshot for a chat).
 */
export function instanceContainedFloor(input: {
  readonly userConfig: Pick<LynoxUserConfig, 'max_tier' | 'blocked_model_ids' | 'tier_preset'>;
  readonly language: NoticeLanguage;
  readonly tier: string;
  readonly agentSnap: TierProviderSnapshot;
  readonly baseProvider: Parameters<typeof resolveTierModel>[1];
}): ContainedFloor | undefined {
  if (input.tier !== 'fast' || !providerListApplies()) return undefined;
  const uc = input.userConfig;
  const presets = buildTierPresetSignal({
    isManagedTier: cpSuppliesLLMKey(readEnvAlias('LYNOX_BILLING_TIER') ?? null),
    blockedModelIds: uc.blocked_model_ids,
  });
  const balanced = resolveTierModel('balanced', input.baseProvider);
  return containedFloorFor({
    tier: input.tier,
    listApplies: true,
    maxTier: uc.max_tier,
    fast: input.agentSnap,
    balanced,
    language: input.language,
    balancedStrategyOffered: presets['balanced']?.available === true && uc.tier_preset !== 'balanced',
    balancedBlocked: isBlockedModelId(balanced.modelId, uc.blocked_model_ids),
  });
}
