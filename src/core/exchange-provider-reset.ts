import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomicSync } from './atomic-write.js';
import { getLynoxDir, loadConfig, readUserConfig, saveUserConfig, userConfigUnreadable } from './config.js';
import { processErrorText } from './error-egress.js';
import { providerListApplies } from './contained-providers.js';
import { poolSuppliesLLMKeys } from './llm/provider-keys.js';
import { expandTierPreset } from './tier-presets.js';
import { isMistralHost } from '../types/index.js';
import type { LynoxUserConfig, ModelTier, TierSet } from '../types/index.js';

/**
 * Turning the Shopify exchange on for a running instance whose owner picked Mistral.
 *
 * The control plane then stops supplying the Mistral key, and the provider list refuses Mistral
 * anyway (`contained-providers.ts`). Left alone, `config.json` still names the Mistral endpoint:
 * no model call goes out and the page asks a managed customer for an Anthropic key of their own.
 * So the engine puts the pick back on Anthropic at boot, the one place that can write `config.json`
 * (the control plane cannot), and keeps a notice of it for the line the page shows ("lynox switched
 * to Anthropic because …").
 *
 * Only where it helps: the exchange is on, the control plane supplies this instance's keys and an
 * Anthropic key is there to run on. A self-hosted or BYOK instance keeps its pick and its refusal.
 */

/** What the page reads to say why the provider changed. */
export interface ProviderResetNotice {
  /** The provider's display name, as the line names it. */
  readonly from: string;
  /** When the engine changed the pick (ISO). */
  readonly at: string;
}

const NOTICE_FILENAME = 'provider-reset.json';

function noticePath(): string {
  return join(getLynoxDir(), NOTICE_FILENAME);
}

/** The fields of a configuration that pick a provider, as stored or as a request merges them. */
interface PickFields {
  readonly provider?: unknown;
  readonly api_base_url?: unknown;
  readonly tier_set?: unknown;
  readonly tier_preset?: unknown;
}

/** The pick the store exchange cannot run: the Mistral preset (`openai` on a Mistral host). */
function picksMistral(config: PickFields): boolean {
  return config.provider === 'openai' && typeof config.api_base_url === 'string' && isMistralHost(config.api_base_url);
}

/** A tier slot the store exchange cannot run: the registry's `mistral`, or a slot on a Mistral host. */
function slotPicksMistral(slot: unknown): boolean {
  if (typeof slot !== 'object' || slot === null) return false;
  const v = slot as Record<string, unknown>;
  return v['provider'] === 'mistral' || (typeof v['api_base_url'] === 'string' && isMistralHost(v['api_base_url']));
}

/** The tiers of `tierSet` whose slot picks Mistral. */
function mistralTiers(tierSet: unknown): ModelTier[] {
  if (typeof tierSet !== 'object' || tierSet === null) return [];
  return Object.entries(tierSet).filter(([, slot]) => slotPicksMistral(slot)).map(([tier]) => tier as ModelTier);
}

/**
 * Whether the named preset puts a tier on Mistral: a slot of the preset on Mistral that no slot of
 * `tierSet` overrides with one that is not (the loader lets a stored slot win over the preset's,
 * band by band). An unknown name pins nothing.
 */
function presetPicksMistral(name: unknown, tierSet: unknown): boolean {
  if (typeof name !== 'string') return false;
  const expanded = expandTierPreset(name);
  if (expanded === undefined) return false;
  const own = typeof tierSet === 'object' && tierSet !== null ? tierSet as Record<string, unknown> : {};
  return mistralTiers(expanded.tier_set).some((tier) => !Object.hasOwn(own, tier) || slotPicksMistral(own[tier]));
}

/**
 * Whether a configuration picks Mistral anywhere the store exchange cannot run it: its provider,
 * a slot of its `tier_set`, or a `tier_preset` that pins one. The save refusal reads this.
 */
export function configPicksMistral(config: PickFields): boolean {
  return picksMistral(config) || mistralTiers(config.tier_set).length > 0 || presetPicksMistral(config.tier_preset, config.tier_set);
}

/**
 * At boot, before the engine loads the configuration: puts a Mistral pick back on Anthropic and records
 * the notice. A tier slot on Mistral goes, and a preset that puts a tier on Mistral goes too; the
 * tier then runs where the loaded configuration puts it. The notice says the switch to Anthropic,
 * so it is written only when the provider moved there, or every tier this changed now runs there
 * as loaded; otherwise a notice from an earlier boot is cleared. Returns the notice it
 * wrote, or `null` when it wrote none.
 */
export function resetProviderOffList(now: Date = new Date()): ProviderResetNotice | null {
  // The exchange is off (again): a notice from an earlier boot would say Mistral is unavailable
  // while its tile works, so it goes. So does the owner's consent: it was given for this turn-on,
  // and a Mistral pick made while the exchange is off is asked about again when it comes back on.
  if (!providerListApplies()) {
    clearProviderResetNotice();
    clearProviderSwitchConsent();
    return null;
  }
  const anthropicKey = process.env['ANTHROPIC_API_KEY'];
  if (!poolSuppliesLLMKeys() || anthropicKey === undefined || anthropicKey === '') return null;
  const file = readUserConfig();
  if (!configPicksMistral(file)) return null;
  // The pick moves only once the owner has agreed (`providerSwitchHeld`): until then it stays, and
  // every model client is built as one that sends nothing (llm-client.ts).
  if (!providerSwitchConsented()) return null;

  const next: LynoxUserConfig = { ...file };
  const baseReset = picksMistral(file);
  if (baseReset) {
    // The fields the Mistral preset staged go with it: its endpoint, its model and a key stored for
    // it. On Anthropic the loader fills the key from the control plane's.
    next.provider = 'anthropic';
    delete next.api_base_url;
    delete next.openai_model_id;
    // The Mistral tile also staged the retired residency switch; nothing reads it, and Anthropic is not it.
    if (next.llm_mode === 'eu-sovereign') delete next.llm_mode;
    if (next.api_key !== undefined && next.api_key !== anthropicKey) delete next.api_key;
  }
  const tiers = mistralTiers(file.tier_set);
  if (tiers.length > 0) {
    const kept: TierSet = { ...file.tier_set };
    for (const tier of tiers) delete kept[tier];
    if (Object.keys(kept).length > 0) next.tier_set = kept;
    else delete next.tier_set;
  }
  // Read against the slots that stay: a Mistral slot dropped above no longer overrides the preset's.
  // The preset's Mistral tiers no staying slot overrides: these are the ones that move.
  const presetTiers = presetPicksMistral(file.tier_preset, next.tier_set)
    ? mistralTiers(expandTierPreset(file.tier_preset as string)?.tier_set)
      .filter((tier) => next.tier_set === undefined || !Object.hasOwn(next.tier_set, tier))
    : [];
  if (presetTiers.length > 0) delete next.tier_preset;
  saveUserConfig(next);
  // The line says lynox switched to Anthropic: true where the provider moved, or where every tier
  // this changed now runs on Anthropic. Where a tier runs is the loader's answer, not the file's:
  // a staying preset's slot, the control plane's tier set, managed hardening and the model
  // blocklist all decide it, so the configuration is loaded as the engine will load it. Otherwise
  // no line, and a line from an earlier boot goes on purpose, even one that was true then: the
  // page shows one line, and it would describe a configuration this boot changed again.
  let allOnAnthropic = false;
  try {
    const loaded = loadConfig();
    // A changed tier keeps no stored slot, so a loaded slot for it comes from a preset or the
    // control plane's tier set, and both load as hybrid routing: the slot is what runs.
    const runsOnAnthropic = (tier: ModelTier): boolean =>
      (loaded.tier_set?.[tier]?.provider ?? loaded.provider ?? 'anthropic') === 'anthropic';
    allOnAnthropic = [...tiers, ...presetTiers].every(runsOnAnthropic);
  } catch {
    // The engine's own load reports what is wrong; without a load there is no claim to make.
  }
  if (!baseReset && !allOnAnthropic) {
    clearProviderResetNotice();
    return null;
  }

  const notice: ProviderResetNotice = { from: 'Mistral', at: now.toISOString() };
  try {
    writeFileAtomicSync(noticePath(), JSON.stringify(notice) + '\n');
  } catch (err: unknown) {
    // The pick did move; only the line about it is missing.
    process.stderr.write(`[lynox] The provider pick went from Mistral back to Anthropic, but the notice could not be written: ${processErrorText(err)}\n`);
  }
  return notice;
}

/** The notice, while nobody has dismissed it or picked a provider since. Anything else reads as none. */
export function readProviderResetNotice(): ProviderResetNotice | null {
  const path = noticePath();
  if (!existsSync(path)) return null;
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    if (typeof o['from'] !== 'string' || o['from'] === '' || typeof o['at'] !== 'string') return null;
    return { from: o['from'], at: o['at'] };
  } catch {
    return null;
  }
}

/** Ends the notice: the owner clicked "Got it", or picked a provider themselves. */
export function clearProviderResetNotice(): void {
  rmSync(noticePath(), { force: true });
}

const CONSENT_FILENAME = 'provider-consent.json';

function consentPath(): string {
  return join(getLynoxDir(), CONSENT_FILENAME);
}

/**
 * Whether the owner instructed the engine to move a Mistral pick to Anthropic for the Shopify
 * exchange. Only a stamp with a time and an actor counts: a missing, unreadable or malformed file
 * is none, so the instance stays held.
 */
export function providerSwitchConsented(): boolean {
  const path = consentPath();
  if (!existsSync(path)) return false;
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (typeof v !== 'object' || v === null) return false;
    const o = v as Record<string, unknown>;
    return typeof o['at'] === 'string' && o['at'] !== '' && typeof o['by'] === 'string' && o['by'] !== '';
  } catch {
    return false;
  }
}

/**
 * Stamps the owner's instruction to switch, with when and by whom (`by`: the principal who clicked).
 * A stamp already there is kept as it is, with its first time and actor.
 */
export function recordProviderSwitchConsent(by: string, now: Date = new Date()): void {
  if (providerSwitchConsented()) return;
  writeFileAtomicSync(consentPath(), JSON.stringify({ at: now.toISOString(), by }) + '\n');
}

/** Ends the consent: the exchange is off, so a later turn-on asks again. */
export function clearProviderSwitchConsent(): void {
  rmSync(consentPath(), { force: true });
}

/**
 * Whether this instance is held: the exchange is on, the control plane supplies its keys, an
 * Anthropic key is there to run on, the owner's configuration picks Mistral somewhere the exchange
 * cannot run it, and the owner has not agreed to the switch. While held, every model client is
 * built as one that sends nothing (llm-client.ts), the boot leaves the pick as it is, and
 * `/api/health` answers `degraded`, which is the operator's alert.
 *
 * A `config.json` that exists and cannot be read counts as a Mistral pick: the engine loads it as
 * `{}` and would run on Anthropic, which is the switch the owner has not agreed to.
 */
export function providerSwitchHeld(): boolean {
  if (!providerListApplies() || !poolSuppliesLLMKeys()) return false;
  const anthropicKey = process.env['ANTHROPIC_API_KEY'];
  if (anthropicKey === undefined || anthropicKey === '') return false;
  if (!configPicksMistral(readUserConfig()) && !userConfigUnreadable()) return false;
  return !providerSwitchConsented();
}

/** What a model request says while the instance is held. */
export const PROVIDER_SWITCH_HELD =
  'Nothing was sent to a model: Shopify is set up on this instance, which needs everything lynox has been '
  + 'sending to Mistral to go to Anthropic, and the owner of this instance has not decided yet.';
