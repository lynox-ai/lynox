/**
 * Extracted init helpers for the Lynox orchestrator.
 * Pure functions operating on explicit parameters — no class state.
 * Pattern: same as run-history-analytics.ts / run-history-persistence.ts.
 */
import { VAULT_KEY_PATTERN, keyDelivery, recordVaultKeySource, sourceOfEnvKey, vaultKeySource } from './vault-key-source.js';
import { processErrorText } from './error-egress.js';
import { existsSync, readFileSync, writeFileSync, lstatSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type Anthropic from '@anthropic-ai/sdk';
import { getErrorMessage } from './utils.js';
import { writeFileAtomicSync } from './atomic-write.js';
import { guardedCapableBootLine } from '../contract/marker.js';
import type {
  LynoxConfig,
  LynoxUserConfig,
  LynoxContext,
  MemoryScopeRef,
  MemoryNamespace,
  MemoryScopeType,
  NetworkPolicy,
} from '../types/index.js';
import type { RunHistory } from './run-history.js';
import { Memory } from './memory.js';
import { resolveProviderApiKey, migrateLegacyEndpointKey, poolSuppliesLLMKeys, configApiKeyIsAnthropicKey, storedAnthropicKeyMaySend } from './llm/provider-keys.js';
import { SecretVault, VaultKeyMismatchError, getVaultDbPath } from './secret-vault.js';
import { SecretStore, maskEngineEnvSecrets } from './secret-store.js';
import { setVaultApiKeyExists, anthropicKeyMayHoldApiKey } from './config.js';
import { anthropicKeyFitsDestination } from './llm/anthropic-key-shape.js';
import { channels, type MemoryStoreMessage } from './observability.js';
import type { AuditLog } from './audit-log.js';
import { runOutsideCallSlot } from './call-connection.js';
import { ifReturned, ifStored, InstanceWriteUnrecorded, withInstanceWriteAs, type InstanceTargetPairs } from './instance-trail.js';
import { ALL_NAMESPACES } from '../types/index.js';
import { INSTANCE_WRITE_SITES } from './mandate-tool-lock.js';
import type { KnowledgeStoreResult } from '../types/index.js';
import { configurePersistentBudget, isPersistentBudgetUnverifiable, describeSetCaps, defaultCapUSD, type BudgetCapName, type CapOriginName, type PersistentCaps } from './session-budget.js';
import { describeConnectionTokens } from './profile-secret-view.js';
import { cpSuppliesLLMKey } from '../contract/vocab.js';
import { readEnvAlias } from './env.js';
import { applyHttpRateLimits, applyEnforceHttps, applyNetworkPolicy } from './tool-context.js';
import type { ToolContext } from './tool-context.js';
import { configureMailRateLimits } from '../integrations/mail/tools/rate-limit.js';
import { resolveActiveScopes } from './scope-resolver.js';
import { createEmbeddingProvider } from './embedding.js';
import type { EmbeddingProvider, OnnxModelId } from './embedding.js';
import { KnowledgeLayer } from './knowledge-layer.js';
import type { EngineDb } from './engine-db.js';
import { getLynoxDir } from './config.js';
import { FILE_MODE_PRIVATE } from './constants.js';
import {
  generateBriefing,
  buildFileManifest,
  diffManifest,
  formatManifestDiff,
  loadManifest,
} from './project.js';
import { getWorkspaceDir, isWorkspaceActive } from './workspace.js';
import { compose, engineText, renderFence, type Part } from './data-boundary.js';
import type { Containment } from './containment.js';
// setMemoryKnowledgeLayer removed — knowledgeLayer now on ToolContext

// ── History + Budget + Subscriptions ────────────────────────────

/**
 * Apply the cost, rate and egress settings to the ToolContext at boot.
 *
 * The HTTP/mail rate limits and the daily/monthly caps count against
 * RunHistory. Without it the daily/monthly caps refuse every run (fail-closed, see
 * `configurePersistentBudget`); the rate limits are still set, and the send paths
 * refuse what they cannot count. The session cap and the egress settings
 * (`enforce_https`, `network_policy`, the operator host floor) do not, and are
 * applied whether or not RunHistory opened: an engine that boots without its
 * history must still enforce the limits it was configured with. Of these, the
 * session/daily/monthly caps (`budgetCapsFromConfig`) and the egress settings
 * (`applyEgressSettings`) are applied again when the config is reloaded; the
 * HTTP/mail rate limits are not.
 */
export function configureBudgetAndRateLimits(
  runHistory: RunHistory | null,
  userConfig: LynoxUserConfig,
  toolContext: ToolContext,
): void {
  configurePersistentBudget({ costProvider: runHistory, ...budgetCapsFromConfig(userConfig) });
  // Said at boot, not only at the first refused run: whoever reads the startup log sees
  // that nothing will run, next to the line that says why the history did not open.
  if (isPersistentBudgetUnverifiable()) {
    process.stderr.write(`[lynox] Spending caps (${describeSetCaps()}) cannot be checked without the history database: the agent does not run, not even for a chat, until lynox restarts with it open.\n`);
  }
  configureHistoryBackedLimits(runHistory, userConfig, toolContext);
  configureEgressPolicy(userConfig, toolContext);
}

/** A spending cap the owner can set, with the environment variable that sets its ceiling. */
export type CostCapName = 'session' | BudgetCapName;

export const COST_CAP_ENV: Readonly<Record<CostCapName, string>> = {
  session: 'LYNOX_MAX_SESSION_COST_USD',
  daily: 'LYNOX_MAX_DAILY_COST_USD',
  monthly: 'LYNOX_MAX_MONTHLY_COST_USD',
};

const COST_CAP_FIELD = {
  session: 'max_session_cost_usd',
  daily: 'max_daily_cost_usd',
  monthly: 'max_monthly_cost_usd',
} as const satisfies Record<CostCapName, keyof LynoxUserConfig>;

/**
 * One cap as it applies: the ceiling the environment sets (on a control-plane instance its plan,
 * on a self-hosted one its operator; on a managed plan without one, the fixed default), the
 * owner's own value from the config, and which of the two holds. The lower one holds: an own value can only take the cap down, never above the ceiling.
 * Without a ceiling the own value alone holds, as before ceilings existed.
 */
export interface CostCapState {
  ceilingUSD: number | undefined;
  ownUSD: number | undefined;
  appliesUSD: number | undefined;
  /** The own value is the one that holds (it is set, and no ceiling is lower). */
  ownHolds: boolean;
}

/** An own value as the config holds it: a number, or nothing. */
function ownValue(v: unknown): number | undefined {
  return typeof v === 'number' && !Number.isNaN(v) ? v : undefined;
}

/** Each ceiling read where it is named, so the env contract finds its read site. */
const COST_CAP_CEILING: Readonly<Record<CostCapName, () => number | undefined>> = {
  session: () => envFloat('LYNOX_MAX_SESSION_COST_USD'),
  daily: () => envFloat('LYNOX_MAX_DAILY_COST_USD'),
  monthly: () => envFloat('LYNOX_MAX_MONTHLY_COST_USD'),
};

export function costCapState(userConfig: LynoxUserConfig, cap: CostCapName): CostCapState {
  // On a managed plan the plan sets every cap: where the environment names none, the fixed default
  // is its ceiling, so an own value can take a cap down there too but never lift it above what
  // held without one. Elsewhere a cap without a ceiling is the owner's own value alone. Under a
  // ceiling, an own value not above 0 is no own value: the settings refuse it, and one carried in
  // must not stop every run. Without a ceiling it keeps its meaning.
  const ceilingUSD = COST_CAP_CEILING[cap]() ?? (cpSuppliesLLMKey(readEnvAlias('LYNOX_BILLING_TIER')) ? defaultCapUSD(cap) : undefined);
  const raw = ownValue(userConfig[COST_CAP_FIELD[cap]]);
  const ownUSD = raw !== undefined && ceilingUSD !== undefined && !(raw > 0) ? undefined : raw;
  if (ownUSD === undefined) return { ceilingUSD, ownUSD, appliesUSD: ceilingUSD, ownHolds: false };
  if (ceilingUSD === undefined || ownUSD < ceilingUSD) return { ceilingUSD, ownUSD, appliesUSD: ownUSD, ownHolds: true };
  return { ceilingUSD, ownUSD, appliesUSD: ceilingUSD, ownHolds: false };
}

/**
 * The session/daily/monthly caps for this config: per cap the lower of the environment's ceiling
 * and the owner's own value ({@link costCapState}). Recorded with it: which caps have a ceiling
 * (`setByEnv`) and where the owner's own value holds (`ownCaps`), so a stop can name the cap that
 * stopped it and whether the owner can change it.
 */
export function budgetCapsFromConfig(userConfig: LynoxUserConfig): PersistentCaps {
  const session = costCapState(userConfig, 'session');
  const daily = costCapState(userConfig, 'daily');
  const monthly = costCapState(userConfig, 'monthly');
  const setByEnv: CapOriginName[] = [];
  if (session.ceilingUSD !== undefined) setByEnv.push('session');
  if (daily.ceilingUSD !== undefined) setByEnv.push('daily');
  if (monthly.ceilingUSD !== undefined) setByEnv.push('monthly');
  const ownCaps: CapOriginName[] = [];
  if (session.ownHolds) ownCaps.push('session');
  if (daily.ownHolds) ownCaps.push('daily');
  if (monthly.ownHolds) ownCaps.push('monthly');
  return {
    sessionCapUSD: session.appliesUSD,
    dailyCapUSD: daily.appliesUSD,
    monthlyCapUSD: monthly.appliesUSD,
    setByEnv,
    ownCaps,
  };
}

/** The unreadable ceilings already named in the server log, by variable and value. */
const unreadableCeilingsLogged = new Set<string>();

/**
 * A plain decimal amount, as a person writes one (`25`, `2.5`, `.5`, `1e3`) or `String()` gives one
 * (`1e-7`, `1e+21`). The digits before a dot can match only one way, so a long string of digits
 * that is no amount is rejected in linear time.
 */
const DECIMAL_AMOUNT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * A spending ceiling as the environment sets it (managed hosting sets one per plan). Unset or
 * empty: no ceiling, as before. A decimal amount above 0: that ceiling. Anything else that is set
 * (0, a negative amount, text, a number with trailing text, a hex/binary/octal literal, Infinity)
 * cannot be read as a ceiling, and it holds as $0 rather than as no ceiling: a value the
 * environment meant to limit spend must not lift the limit. What $0 stops is what that cap
 * already bounds; the server log names the variable once per value.
 */
function envFloat(key: string): number | undefined {
  const raw = (process.env[key] ?? '').trim();
  if (raw === '') return undefined;
  const v = DECIMAL_AMOUNT.test(raw) ? Number(raw) : NaN;
  if (Number.isFinite(v) && v > 0) return v;
  const seen = `${key}=${raw}`;
  if (!unreadableCeilingsLogged.has(seen)) {
    unreadableCeilingsLogged.add(seen);
    process.stderr.write(`[lynox] ${key} is set to ${JSON.stringify(raw.slice(0, 40))}, which is not an amount above 0: this spending ceiling holds at $0 until it is set to an amount or removed, and what it bounds is refused.\n`);
  }
  return 0;
}

function envInt(key: string): number | undefined {
  const v = parseInt(process.env[key] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * The send-rate limits for HTTP and mail, counted from RunHistory's tool-call tally. Set
 * whether or not RunHistory opened: without it a set limit cannot be counted, and the
 * send paths refuse instead of sending uncounted.
 */
function configureHistoryBackedLimits(
  runHistory: RunHistory | null,
  userConfig: LynoxUserConfig,
  toolContext: ToolContext,
): void {
  applyHttpRateLimits(
    toolContext,
    runHistory,
    envInt('LYNOX_MAX_HTTP_REQUESTS_PER_HOUR') ?? userConfig.max_http_requests_per_hour,
    envInt('LYNOX_MAX_HTTP_REQUESTS_PER_DAY') ?? userConfig.max_http_requests_per_day,
  );
  // Dedup window: ENV accepts 0 to disable (envInt() rejects non-positive).
  const dedupEnv = process.env['LYNOX_MAIL_DEDUP_WINDOW_SEC'];
  const dedupEnvNum = dedupEnv !== undefined ? parseInt(dedupEnv, 10) : NaN;
  const dedupSec = Number.isFinite(dedupEnvNum) && dedupEnvNum >= 0
    ? dedupEnvNum
    : userConfig.mail_dedup_window_sec;
  if (runHistory === null) {
    process.stderr.write('[lynox] The history database did not open, so send limits cannot be counted: no mail goes out, approved mails included, and no request through the http_request tool while an HTTP limit is set. This lasts until lynox restarts and can open the history database; approved mails go out then unless they expired, 72 hours after they were submitted.\n');
  }
  configureMailRateLimits({
    provider: runHistory,
    hourlyLimit: envInt('LYNOX_MAX_MAIL_SENDS_PER_HOUR') ?? userConfig.max_mail_sends_per_hour,
    dailyLimit: envInt('LYNOX_MAX_MAIL_SENDS_PER_DAY') ?? userConfig.max_mail_sends_per_day,
    dedupWindowMs: dedupSec !== undefined ? dedupSec * 1000 : undefined,
  });
}

function configureEgressPolicy(userConfig: LynoxUserConfig, toolContext: ToolContext): void {
  const resolvedPolicy = applyEgressSettings(userConfig, toolContext);
  // Boot-log the active egress posture. The `guarded-capable build` marker is
  // present on every W1+ image regardless of the active value — the rollout-order
  // gate (Pro CP) greps the fleet boot logs for it to confirm an image can honour
  // `guarded` BEFORE emitting LYNOX_NETWORK_POLICY=guarded (a pre-W1 image would
  // silently drop the unknown value to allow-all). See PRD-EGRESS-POSTURE §3.4.
  // The line is BUILT from the wire contract (`src/contract/marker.ts`), which
  // is also where the matching pattern comes from — rewording it here is a
  // contract change, not a log tweak.
  process.stderr.write(`${guardedCapableBootLine(resolvedPolicy)}\n`);
}

/**
 * Write the egress settings of `userConfig` onto `toolContext`: `enforce_https`,
 * `network_policy` and the operator host floor. Returns the policy it applied.
 *
 * Called at boot and again by `Engine.reloadUserConfig` and
 * `Engine.reloadCredentials`, so a policy changed at runtime is the policy the
 * tools read, in both directions. Sessions share the
 * engine's ToolContext and see the change on their next call. A sub-agent copies
 * the context when it is spawned and keeps the values it started with.
 */
export function applyEgressSettings(userConfig: LynoxUserConfig, toolContext: ToolContext): NetworkPolicy {
  applyEnforceHttps(toolContext, userConfig.enforce_https === true);
  // Outbound egress policy. Default 'allow-all' = unchanged behaviour.
  // 'allow-list'/'deny-all'/'guarded' are opt-in operator/CP controls enforced
  // in the network-guard SSOT (assertHostPolicy), reached from http.ts, the
  // web-search egress gate (assertEgressAllowed) and core/connector-egress.ts.
  //
  // ⚠ Scope WIDENED by PRD Stage 1 §3.8 — this sentence used to name Google and
  // backup as out of scope and no longer can. Covered: http_request, api_setup,
  // web_research (query + content), every authenticated Google Workspace call
  // (incl. Gmail-over-OAuth and the Drive backup upload), and this instance's
  // control-plane calls. Still out of scope: the LLM provider call, push
  // notifications, error reporting, IMAP/SMTP mail, voice transcribe/TTS, and
  // a shell command outside sidecar mode (in sidecar mode with the egress
  // proxy, a shell command reaches only what src/shell-sidecar/egress.ts
  // registers: under allow-all and no policy every host, until a tool round
  // starts after the conversation took in foreign content; then, and under
  // guarded, exact host names this policy names plus hosts the owner typed,
  // and under guarded before that round a connected API's host;
  // under allow-list the list; under deny-all none). The same list is stated in
  // network-guard.ts's deny-all case and in the `network_policy` doc comment.
  // The three move together: whoever edits one and not the others leaves two
  // statements behind that claim the opposite.
  const resolvedPolicy = userConfig.network_policy ?? 'allow-all';
  applyNetworkPolicy(
    toolContext,
    resolvedPolicy,
    userConfig.network_allowed_hosts,
  );
  return resolvedPolicy;
}

/**
 * Genealogy recording for a Session.
 *
 * Tool calls used to be recorded here too, from a `lynox:tool:end` subscriber.
 * They are not any more: that channel is process-global, so every Session's
 * callback ran for every tool call in the process and each booked what arrived
 * onto its own open run. A thread-id filter narrowed it to one conversation but
 * could not separate a spawned child from its parent — they share a thread by
 * design — so a child's calls landed on the parent's run. Persistence now goes
 * through a sink the agent is given (`AgentConfig.recordToolCall`), which
 * receives the caller's own run id instead of inferring one.
 *
 * `spawn:end` stays on the channel because its payload already names both runs
 * it is relating, so a listener needs nothing from its own ambient state.
 */
export function setupHistorySubscriptions(
  history: RunHistory,
): void {
  // spawn:end → genealogy tracking
  channels.spawnEnd.subscribe((msg: unknown) => {
    const data = msg as {
      parentRunId?: string | undefined;
      depth?: number | undefined;
      spawnRecords?: Array<{
        childName: string;
        childRunId?: string | undefined;
      }> | undefined;
    };
    if (!data.parentRunId || !data.spawnRecords) return;
    const parentRunId = data.parentRunId;
    const depth = data.depth ?? 1;
    for (const rec of data.spawnRecords) {
      if (!rec.childRunId) continue;
      try {
        history.insertSpawn({
          parentRunId,
          childRunId: rec.childRunId,
          depth,
        });
      } catch {
        // Fire-and-forget
      }
    }
  });
}

// ── Briefing ────────────────────────────────────────────────────

export interface BriefingResult {
  briefing: string | undefined;
  manifest: Map<string, number> | null;
}

/** Max briefing size in chars (~2K tokens). Manifest diff is trimmed first if over budget. */
const MAX_BRIEFING_CHARS = 8_000;

export async function generateInitBriefing(
  context: LynoxContext,
  runHistory: RunHistory | null,
  _activeScopes: MemoryScopeRef[],
  containment: Containment | null,
): Promise<BriefingResult> {
  if (context.source !== 'cli' || !context.localDir) {
    return { briefing: undefined, manifest: null };
  }

  try {
    const parts: Part[] = [];

    // Run history briefing (highest priority — kept intact)
    if (runHistory) {
      const brief = generateBriefing(context.localDir, runHistory, containment);
      if (brief) parts.push(brief);
    }

    // File change awareness: diff current manifest against saved
    const prevManifest = loadManifest(getLynoxDir(), context.id);
    const manifest = buildFileManifest(context.localDir);

    let diffText: string | undefined;
    if (prevManifest) {
      const diff = diffManifest(prevManifest, manifest);
      diffText = formatManifestDiff(diff);
      if (diffText) parts.push(engineText(diffText));
    }

    // Workspace awareness
    if (isWorkspaceActive()) {
      parts.push(renderFence('workspace', `Your workspace directory is ${getWorkspaceDir()}. All file operations (read_file, write_file, batch_files) are sandboxed to this directory and /tmp. Bash commands default to this directory. The workspace persists across container restarts.`));
    }

    // NB: the `<task_overview>` summary moved OUT of this CLI-gated function to
    // Engine._initContextAndIdentity (unconditional, after scope resolution) so the
    // PWA/managed surface gets it too — see the note there (2026-07-18).

    if (parts.length === 0) {
      return { briefing: undefined, manifest };
    }

    let assembled = compose(parts, '\n\n');

    // Cap total briefing size — trim manifest diff first (most verbose, least critical)
    if (assembled.length > MAX_BRIEFING_CHARS && diffText && diffText.length > 200) {
      const suffix = '\n...[file changes truncated]';
      const nonDiffLen = assembled.length - diffText.length; // other parts + separators
      const budgetForDiff = Math.max(200, MAX_BRIEFING_CHARS - nonDiffLen - suffix.length);
      const trimmedDiff = diffText.slice(0, budgetForDiff) + suffix;
      const diffPart = parts.find(p => 'engine' in p && p.engine === diffText);
      const diffIdx = diffPart ? parts.indexOf(diffPart) : -1;
      const partsWithoutDiff = parts.filter(p => p !== diffPart);
      partsWithoutDiff.splice(diffIdx < 0 ? partsWithoutDiff.length : diffIdx, 0, engineText(trimmedDiff));
      assembled = compose(partsWithoutDiff, '\n\n');
    }

    // Hard cap if still over budget
    if (assembled.length > MAX_BRIEFING_CHARS) {
      assembled = assembled.slice(0, MAX_BRIEFING_CHARS) + '\n...[briefing truncated]';
    }

    return {
      briefing: assembled,
      manifest,
    };
  } catch {
    // Briefing is best-effort — never fail init
    return { briefing: undefined, manifest: null };
  }
}

// ── Secrets ─────────────────────────────────────────────────────

export interface SecretResult {
  vault: SecretVault | null;
  store: SecretStore | null;
  briefingParts: Part[];
  /** The `<secrets>` listing, kept out of `briefingParts`: an owner's turn gets it with the
   *  briefing, a mandate's does not (`Agent`, `secretsBriefing`). */
  secretsBriefing: string | undefined;
}

/**
 * Auto-generate and persist the engine HTTP API bearer secret if none is
 * configured. Mirrors `ensureVaultKey`'s pattern — env > persisted file >
 * generate-and-persist. Called from `LynoxHTTPApi.start()` for the Web UI
 * mode (where the server binds to 0.0.0.0); API-only mode keeps its
 * localhost-only fallback and never auto-generates.
 *
 * Priority: LYNOX_HTTP_SECRET env > ~/.lynox/http-secret file > auto-generate.
 */
export function ensureHttpSecret(): void {
  if (process.env['LYNOX_HTTP_SECRET']) return;

  const lynoxDir = getLynoxDir();
  const secretFilePath = join(lynoxDir, 'http-secret');

  if (existsSync(secretFilePath)) {
    try {
      const value = readFileSync(secretFilePath, 'utf-8').trim();
      if (value) {
        process.env['LYNOX_HTTP_SECRET'] = value;
        return;
      }
    } catch { /* fall through to regeneration */ }
  }

  const value = randomBytes(32).toString('hex');
  try {
    writeFileSync(secretFilePath, value + '\n', { mode: FILE_MODE_PRIVATE });
    process.env['LYNOX_HTTP_SECRET'] = value;
    process.stderr.write(`Generated engine HTTP secret → ${secretFilePath}\n`);
  } catch {
    // Filesystem write failed — fall back to a process-lifetime secret so
    // auth still gates the API. Restart will mint a new value, breaking
    // any persisted bearer clients, which is acceptable in the headless
    // ephemeral case where this branch fires.
    process.env['LYNOX_HTTP_SECRET'] = value;
    process.stderr.write('⚠ Could not persist engine HTTP secret. Auth is enforced for this process only.\n');
  }
}


/**
 * Load `LYNOX_VAULT_KEY` from `~/.lynox/.env` into `process.env` if not already
 * set. The Docker entrypoint persists the key to `~/.lynox/.env` (NOT vault.key)
 * and `export`s it into PID 1 only — so a process started via `docker exec` (e.g.
 * an operator running the S2 backfill) does NOT inherit it. This is the same
 * security-checked read the CLI boot does (`src/index.ts`); the S2 backfill calls
 * it before {@link ensureVaultKey} so it derives engine.db's HKDF from the SAME
 * key the engine uses, never a divergent/auto-generated one.
 *
 * ⚠ `~/.lynox/.env` on purpose, NOT the configured data dir: this file belongs to the install.
 * `docker-installer.ts` and `entrypoint-webui.sh` write it there, and the entrypoint reads it
 * there, whatever `LYNOX_DATA_DIR` says. Reading it from the data dir would miss the key it holds.
 *
 * Security: only reads LYNOX_VAULT_KEY (no eval); rejects symlinks, foreign
 * ownership, group/other-readable perms, and malformed keys.
 */
export function loadVaultKeyFromDotEnv(): void {
  if (process.env['LYNOX_VAULT_KEY']) return;
  try {
    const envPath = join(homedir(), '.lynox', '.env');
    if (!existsSync(envPath)) return;
    if (!lstatSync(envPath).isFile()) {
      process.stderr.write('⚠ ~/.lynox/.env is not a regular file — skipping\n');
      return;
    }
    const stats = statSync(envPath);
    const uid = process.getuid?.();
    if (uid !== undefined && stats.uid !== uid) {
      process.stderr.write('⚠ ~/.lynox/.env is not owned by you — skipping\n');
      return;
    }
    if ((stats.mode & 0o077) !== 0) {
      process.stderr.write(`⚠ ~/.lynox/.env has insecure permissions (${(stats.mode & 0o777).toString(8)}). Run: chmod 600 ~/.lynox/.env\n`);
      return;
    }
    for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      if (trimmed.slice(0, eqIdx).trim() !== 'LYNOX_VAULT_KEY') continue;
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!value) continue;
      if (!VAULT_KEY_PATTERN.test(value)) {
        process.stderr.write('⚠ Invalid LYNOX_VAULT_KEY format in ~/.lynox/.env — skipping\n');
        return;
      }
      process.env['LYNOX_VAULT_KEY'] = value;
      recordVaultKeySource('volume-env');
      return;
    }
  } catch {
    // Best-effort: if unreadable, vault init warns later.
  }
}

/**
 * Auto-generate and persist a vault key if none is configured, loading it into
 * `process.env['LYNOX_VAULT_KEY']`. New users get a working vault out of the box.
 *
 * Priority: LYNOX_VAULT_KEY env > ~/.lynox/vault.key file > auto-generate (if no vault.db exists)
 *
 * MUST run BEFORE the persistence stores (RunHistory, EngineDb) are constructed —
 * they capture the encryption key once, at construction. On self-hosted (key in
 * vault.key, not exported as env), running this only at initSecrets-time (after
 * _initPersistence) left those stores with no key → plaintext at rest. Exported
 * + idempotent so `Engine.init()` can hoist it ahead of persistence.
 */
export function ensureVaultKey(): void {
  if (readEnvAlias('LYNOX_BILLING_TIER')) {
    requireDeliveredVaultKey();
    return;
  }
  if (process.env['LYNOX_VAULT_KEY']) {
    recordVaultKeySource(sourceOfEnvKey());
    return;
  }

  const lynoxDir = getLynoxDir();
  const keyFilePath = join(lynoxDir, 'vault.key');
  const vaultDbPath = join(lynoxDir, 'vault.db');

  // Try loading from persisted key file
  if (existsSync(keyFilePath)) {
    try {
      const key = readFileSync(keyFilePath, 'utf-8').trim();
      if (key) {
        process.env['LYNOX_VAULT_KEY'] = key;
        recordVaultKeySource('vault-key');
        return;
      }
    } catch { /* fall through */ }
  }

  // vault.db exists but no key anywhere → user lost their key, don't overwrite
  if (existsSync(vaultDbPath)) {
    recordVaultKeySource('none');
    return;
  }

  // First run: generate key and persist
  const key = randomBytes(48).toString('base64');
  try {
    writeFileSync(keyFilePath, key + '\n', { mode: FILE_MODE_PRIVATE });
    process.env['LYNOX_VAULT_KEY'] = key;
    recordVaultKeySource('minted');
    process.stderr.write(`Generated vault key → ${keyFilePath}\n`);
  } catch {
    recordVaultKeySource('none');
    process.stderr.write('⚠ Could not write vault key file. Secrets will not be persisted.\n');
  }
}

/** Why a managed instance does not start: the sentence the operator reads in its log. */
export const MANAGED_VAULT_KEY_REFUSAL =
  'This instance is hosted by the lynox platform, and the platform did not hand it a usable vault key ' +
  '(LYNOX_VAULT_KEY in the container environment). lynox does not start: without that key, chats and ' +
  'connections would be stored unencrypted or under a key the platform does not hold. The key comes ' +
  'from the platform, not from this instance; redeliver it from the control plane and restart.';

/**
 * On an instance the control plane hosts, the vault key is the one it delivers in the environment,
 * and nothing else: a key read from the volume's `.env` or `vault.key`, or one generated here, is
 * not a key the platform holds, and no key at all leaves new rows unencrypted. Either way the start
 * stops, before anything is read or written. The rule is the one the platform measures
 * (`keyDelivery` = `env`), so delivery and acceptance agree. A self-hosted start never comes here.
 */
function requireDeliveredVaultKey(): void {
  const key = process.env['LYNOX_VAULT_KEY'];
  const source = vaultKeySource() ?? (key ? sourceOfEnvKey() : 'none');
  if (keyDelivery(source, key) !== 'env') throw new Error(MANAGED_VAULT_KEY_REFUSAL);
  recordVaultKeySource('env');
}

/**
 * Stop the start when the loaded vault key does not open the vault on disk (`SecretVault`'s key
 * check). Called right after the key is settled and before any store opens, so nothing on this
 * boot writes under a key that is not the vault's. Only that refusal stops the start: no vault yet,
 * no key, or a vault that cannot be opened for another reason leaves it to `initSecrets`, as before.
 * `strict` is for a caller that has no `initSecrets` after it, such as an operator script: there,
 * with a key loaded, a vault that is on disk but cannot be opened stops the run too, since nothing
 * has checked the key. The refusal names the file and what to do. Without a key it returns as
 * before; a caller that must not write unencrypted checks that itself.
 */
export function assertVaultKeyOpensVault(opts: { strict?: boolean } = {}): void {
  if (!process.env['LYNOX_VAULT_KEY'] || !existsSync(getVaultDbPath())) return;
  let vault: SecretVault | null = null;
  try {
    vault = new SecretVault();
  } catch (err) {
    if (err instanceof VaultKeyMismatchError) throw err;
    if (opts.strict === true) {
      throw new Error(
        `The vault at ${getVaultDbPath()} could not be opened, so the vault key is not checked and no store ` +
        `was opened. Stop the engine if it holds the file, or repair the file, then run again. ` +
        `(${getErrorMessage(err)})`, { cause: err });
    }
  } finally {
    vault?.close();
  }
}

/**
 * The `<secrets>` listing: every agent-visible name as a `secret:` reference, with its masked
 * value, except a name that holds a connection's token. Those are used through their API profile
 * and are counted per profile, not named (`describeConnectionTokens`). Left out entirely, the
 * briefing reads as if the vault had no access for the profile, and a model asks the owner for it
 * again under a new name (tests/online/ask-secret-token-slot-eval.test.ts). `tokenHolders` answers the
 * profiles that hold a name, empty for a free one. The boot renders the listing before the API
 * profiles are loaded, with no holders; the engine renders it again once they are.
 */
export function renderSecretsBriefing(
  store: Pick<SecretStore, 'listAgentVisibleNames' | 'getMasked'>,
  tokenHolders: (name: string) => readonly { id?: unknown; name: unknown }[] = () => [],
): string | undefined {
  const free: string[] = [];
  const tokens: (readonly { id?: unknown; name: unknown }[])[] = [];
  for (const n of store.listAgentVisibleNames()) {
    const holders = tokenHolders(n);
    if (holders.length === 0) free.push(`secret:${n} (${store.getMasked(n)})`);
    else tokens.push(holders);
  }
  const tokenLine = describeConnectionTokens(tokens);
  if (free.length === 0 && tokenLine === undefined) return undefined;
  const lines: string[] = [];
  if (free.length > 0) lines.push(free.join(', '));
  if (tokenLine !== undefined) lines.push(tokenLine);
  return compose([renderFence('secrets', lines.join('\n'))]);
}

const SECRETS_CLOSER = '\n</secrets>';
const SECRETS_CUT_NOTE = '\n[...truncated]';

/**
 * Bound a rendered `<secrets>` listing to `max` characters without losing its closing tag. The
 * wire capture blanks names and masks only between `<secrets>` and `</secrets>`
 * (`redactWireUserMessage`), so a plain slice that cut the closer off left every name in the
 * capture. The cut falls on an entry boundary, so no name is left half written: between two
 * `secret:` references on the line of free names, else at a line break, which drops the cut line
 * whole. The line of connection tokens is never cut inside, since a profile name it quotes may hold
 * `, `. One entry longer than the whole bound leaves the frame empty.
 */
export function capSecretsListing(text: string, max: number): string {
  if (text.length <= max) return text;
  const body = text.endsWith(SECRETS_CLOSER) ? text.slice(0, -SECRETS_CLOSER.length) : text;
  const open = body.indexOf('>') + 1;
  const budget = max - SECRETS_CLOSER.length - SECRETS_CUT_NOTE.length;
  const head = body.slice(0, Math.max(open, budget));
  const lineStart = Math.max(head.lastIndexOf('\n'), open - 1);
  const line = head.slice(lineStart + 1);
  const entry = line.startsWith('secret:') ? line.lastIndexOf(', secret:') : -1;
  const cut = entry >= 0 ? lineStart + 1 + entry : lineStart;
  const kept = body.slice(0, Math.max(cut, open));
  return `${kept}${SECRETS_CUT_NOTE}${SECRETS_CLOSER}`;
}

/**
 * The `api_key` config.json holds on disk, read as plain JSON and without a word: also from a file
 * the config schema rejects (the engine then runs without it, but the key is still on disk), and
 * without repeating the warning `loadConfig` already wrote for such a file.
 */
function configFileApiKeyOnDisk(): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(getLynoxDir(), 'config.json'), 'utf-8'));
    const value = typeof parsed === 'object' && parsed !== null ? (parsed as { api_key?: unknown }).api_key : undefined;
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Where the Brave key search runs on came from: the operator's environment, the owner's vault,
 *  or lynox's managed key. */
export type BraveKeySource = 'env' | 'vault' | 'managed';
/** The owner's own key in the vault: read, not stored, or stored but not readable right now. */
export type OwnerBraveKey = { state: 'ok'; key: string } | { state: 'missing' } | { state: 'unreadable' };

/**
 * Which Brave key search runs on, decided afresh at every start from what is there now. An
 * operator's key wins, then the owner's own; lynox's key is the last choice and never stands in
 * for an owner's key that exists but cannot be read.
 */
export function resolveBraveKey(i: { operatorEnv: string | undefined; owner: OwnerBraveKey; managed: string | undefined }): { key: string; source: BraveKeySource } | null {
  if (i.operatorEnv) return { key: i.operatorEnv, source: 'env' };
  if (i.owner.state === 'ok') return { key: i.owner.key, source: 'vault' };
  if (i.owner.state === 'unreadable' || !i.managed) return null;
  return { key: i.managed, source: 'managed' };
}

let braveResolved: { key: string; source: BraveKeySource } | null | undefined;
// The owner's key this module copied into the environment, so a later start does not read it as an operator's.
let braveVaultCopyInEnv: string | undefined;

/** The Brave key the search boot uses. Before any start resolved one: the environment's. */
export function braveSearchKey(): string | undefined {
  return braveResolved === undefined ? process.env['BRAVE_SEARCH_API_KEY'] || undefined : braveResolved?.key;
}
export function braveKeySource(): BraveKeySource | null {
  return braveResolved?.source ?? null;
}
/** True while web search runs on lynox's managed Brave key (the control plane's), not on a key of the instance's own. */
export function runsOnManagedBraveKey(): boolean {
  return braveResolved?.source === 'managed';
}

export function initSecrets(userConfig: LynoxUserConfig): SecretResult {
  const parts: Part[] = [];
  let secretsBriefing: string | undefined;
  let vault: SecretVault | null = null;
  let store: SecretStore | null = null;
  // The key config.json holds on disk, read before the move into the vault and before the
  // environment's or the vault's key replaces `userConfig.api_key`. Where the move skips it (the
  // Anthropic name is already filled), it stays in the file, so the store masks it as well.
  const configFileApiKey = configFileApiKeyOnDisk();

  // Auto-generate vault key for new users (idempotent — Engine.init() already
  // hoists this ahead of _initPersistence so the stores are encrypted; this
  // remains as the belt-and-suspenders call for any path that skips the hoist).
  ensureVaultKey();

  // lynox's own Brave key, which the control plane emits on a managed instance. It is the last
  // choice for search: an operator's BRAVE_SEARCH_API_KEY and the owner's own key in the vault
  // both win over it.
  const managedBraveKey = process.env['LYNOX_MANAGED_BRAVE_SEARCH_API_KEY'] || undefined;
  const braveEnv = process.env['BRAVE_SEARCH_API_KEY'] || undefined;
  const operatorBraveKey = braveEnv !== undefined && braveEnv === braveVaultCopyInEnv ? undefined : braveEnv;
  let ownerBrave: OwnerBraveKey | undefined;

  try {
    try {
      vault = new SecretVault();
      // The two migrations below write plaintext secrets into the vault and then delete their
      // source. Under a key the vault was not written with, the copies would not decrypt once
      // the right key is back, and the plaintext would be gone. So while any stored entry does
      // not decrypt under the loaded key, neither runs: the plaintext stays where it is, and
      // they run on the next boot whose key opens every entry. A vault with a corrupt entry
      // holds them back as well; that keeps plaintext on disk, it loses nothing.
      const undecryptable = vault.undecryptableCount();
      if (undecryptable > 0) {
        process.stderr.write(
          `⚠ Vault: ${undecryptable} stored secret(s) do not decrypt with the current LYNOX_VAULT_KEY — ` +
          `not moving secrets from secrets.json or config.json into the vault on this boot.\n`,
        );
      } else {
        const migrated = vault.migrateFromFile();
        if (migrated > 0) {
          parts.push(engineText(`Migrated ${migrated} secret(s) from secrets.json to encrypted vault.`));
        }

        // Migrate secrets from plaintext config to vault
        _migrateConfigSecretsToVault(vault, userConfig);
      }

      // Load secrets from vault — vault wins over config.json, but explicit env vars
      // always override vault (so users can fix stale vault entries without Web UI).
      // On a pool tier no vault LLM key is mirrored or copied below: the pool key in
      // the environment is the only one, and without it nothing is sent.
      const pool = poolSuppliesLLMKeys();
      const vaultApiKey = vault.get('ANTHROPIC_API_KEY');
      // A value under the Anthropic name that is not an Anthropic key (one an older boot
      // moved there from another provider's config) is not sent to api.anthropic.com: it
      // is neither mirrored nor counted as a key below. It stays in the vault untouched.
      // Checked only where the answer decides something, so the notice is not noise.
      const vaultKeyUsable = (): boolean =>
        !vaultApiKey || storedAnthropicKeyMaySend(vaultApiKey, userConfig.api_base_url);
      if (vaultApiKey && !process.env['ANTHROPIC_API_KEY']) {
        // Mirror the Anthropic-wire vault key into the legacy `api_key` field —
        // but NEVER onto a `provider:'openai'` box, whose api_base_url points at
        // Mistral / Groq / a local Ollama. The raw config.api_key consumers
        // (spawn/pipeline/plan-task/process/orchestrator) pair this field directly
        // with api_base_url, so mirroring it there is the cross-vendor leak this
        // change closes — and the vault is the SECOND door to it: loadConfig only
        // scoped the ENV path, and never sees this vault value. Same guard, shared
        // from config.ts, so the two paths cannot drift again.
        if (anthropicKeyMayHoldApiKey(userConfig.provider) && !pool && vaultKeyUsable()) {
          userConfig.api_key = vaultApiKey;
        }
      } else if (vaultApiKey && process.env['ANTHROPIC_API_KEY']) {
        process.stderr.write('[lynox] ANTHROPIC_API_KEY env var overrides vault value\n');
      }

      // The vault→userConfig copy for GOOGLE_CLIENT_SECRET was removed with the pair
      // resolver: it put a vault secret next to an env id in userConfig and produced
      // a 'config' tier holding a pair neither source ever had. The resolver reads the
      // vault directly, and the migration below now carries the ID too, so the vault
      // holds a COMPLETE pair rather than half of one.

      // Tavily backend removed 2026-05-24 — `SEARCH_API_KEY` / `TAVILY_API_KEY`
      // vault entries left behind by older installs are ignored on read. They
      // stay in the vault (untouched) so a user who reinstates Tavily later
      // doesn't lose them; the secret-store keeps the alias to avoid orphans.

      // Mistral API key — BYOK users may store it via Web UI (vault) without
      // exporting an env var. Voice (speak/transcribe) and the Mistral key
      // promotion (core/config.ts: provider=openai + Mistral endpoint) read from
      // process.env, so sync vault → env here on init. Env still wins if both set.
      if (!process.env['MISTRAL_API_KEY'] && !pool) {
        const mistralKey = vault.get('MISTRAL_API_KEY');
        if (mistralKey) {
          process.env['MISTRAL_API_KEY'] = mistralKey;
        }
      }

      // The owner's own Brave key; which key search runs on is decided below.
      const braveKey = vault.get('BRAVE_SEARCH_API_KEY');
      ownerBrave = braveKey ? { state: 'ok', key: braveKey }
        : vault.has('BRAVE_SEARCH_API_KEY') ? { state: 'unreadable' } : { state: 'missing' };

      // Inform config module about vault api_key presence. On a pool tier the vault key is
      // never used; otherwise only a value that may be sent to Anthropic counts as a key.
      setVaultApiKeyExists(
        vault.has('ANTHROPIC_API_KEY') && (pool || !vaultApiKey || anthropicKeyFitsDestination(
          vaultApiKey,
          // Off an Anthropic base the flag answers for a later switch to it: no proxy then.
          configApiKeyIsAnthropicKey(userConfig.provider) ? userConfig.api_base_url : undefined,
        )),
      );
    } catch (err) {
      // A vault the loaded key does not open stops the start: going on without it would let the
      // one-shot migration below run against an empty view and write its marker again.
      if (err instanceof VaultKeyMismatchError) throw err;
      vault = null;
      // A vault that did not open may hold an owner's key.
      if (ownerBrave === undefined && existsSync(join(getLynoxDir(), 'vault.db'))) ownerBrave = { state: 'unreadable' };
      // Warn if vault.db exists but vault key is missing
      if (!process.env['LYNOX_VAULT_KEY']) {
        const vaultDbPath = join(getLynoxDir(), 'vault.db');
        if (existsSync(vaultDbPath)) {
          process.stderr.write('⚠ Encrypted vault found but LYNOX_VAULT_KEY is not set. Set the LYNOX_VAULT_KEY env var or configure in Settings → Config → Security.\n');
        }
      }
    }
    store = new SecretStore(userConfig, vault ?? undefined);
    store.maskAlso(configFileApiKey);
    // Its registry row already masks lynox's key in tool output; this is a second hold on it.
    store.maskAlso(managedBraveKey);
    const owner = ownerBrave ?? { state: 'missing' };
    braveResolved = resolveBraveKey({ operatorEnv: operatorBraveKey, owner, managed: managedBraveKey });
    if (owner.state === 'unreadable' && !operatorBraveKey) {
      process.stderr.write('[lynox] the stored search key could not be read; web search runs without Brave\n');
    }
    // The owner's key is kept in the environment for the code that reads it there; lynox's key never is.
    if (braveResolved?.source === 'vault') {
      process.env['BRAVE_SEARCH_API_KEY'] = braveResolved.key;
      braveVaultCopyInEnv = braveResolved.key;
    } else if (braveVaultCopyInEnv !== undefined && braveEnv === braveVaultCopyInEnv) {
      delete process.env['BRAVE_SEARCH_API_KEY'];
      braveVaultCopyInEnv = undefined;
    }

    // One-shot: before endpoints had their own vault slots, every
    // OpenAI-compatible one shared MISTRAL_API_KEY. A user pointing the generic
    // tile at their own vLLM on :8000, or at Groq, stored THAT vendor's key there.
    // Now that such an endpoint has a slot of its own, the key would simply not be
    // found — and for a loopback endpoint that failure is SILENT, because those do
    // not require a key: readiness stays green while every request 401s.
    //
    // Safe because it runs exactly once: on this first boot, `api_base_url` still
    // describes where the user already was (they cannot have clicked a preset tile
    // that did not exist), so the key demonstrably belongs to that endpoint. A
    // LATER switch must never carry a key across — that is the leak itself.
    const carried = migrateLegacyEndpointKey({
      provider: userConfig.provider,
      apiBaseURL: userConfig.api_base_url,
      secretStore: store,
    });
    if (carried) {
      process.stderr.write(
        `[lynox] Moved your existing API key into the ${carried} slot — this endpoint now has one of its own.\n`,
      );
    }

    // Only advertise agent-visible secrets — infrastructure secrets (mail
    // account / OAuth / SMTP/IMAP / engine-internal) are excluded so their
    // names never enter the model context (and cannot be referenced for exfil).
    secretsBriefing = renderSecretsBriefing(store);
  } catch (err) {
    if (err instanceof VaultKeyMismatchError) throw err;
    store = null;
  }

  return { vault, store, briefingParts: parts, secretsBriefing };
}

/**
 * Migrate secrets from plaintext config.json to encrypted vault.
 * Only runs once per secret: if vault has no entry and config has one.
 * After migration, removes the field from the config file.
 */
function _migrateConfigSecretsToVault(vault: SecretVault, userConfig: LynoxUserConfig): void {
  const migrations: Array<{
    vaultName: string;
    configField: keyof LynoxUserConfig;
    envVar: string;
    /** False when the field may not be stored under `vaultName`; then it stays in config.json. */
    allowed: boolean;
  }> = [
    // `api_key` moves under the Anthropic name only where it is the Anthropic key: on an
    // `anthropic` base or the legacy default, the same rule as the resolver's fallback
    // (`configApiKeyIsAnthropicKey`). On `openai`, `custom` or `vertex` it belongs to that
    // provider, and on a pool tier the pool key in the environment is the only LLM key; in
    // those cases it stays in config.json.
    {
      vaultName: 'ANTHROPIC_API_KEY', configField: 'api_key', envVar: 'ANTHROPIC_API_KEY',
      allowed: configApiKeyIsAnthropicKey(userConfig.provider) && !poolSuppliesLLMKeys(),
    },
    // The Google pair is NOT in this list — see the paired migration below. The loop
    // is per-field and this value is a pair, and mixing those two shapes is exactly
    // the defect google-client-pair.ts exists to prevent.
    // SEARCH_API_KEY / TAVILY_API_KEY migration entry removed 2026-05-24
    // when the Tavily backend was retired.
  ];

  const fieldsToRemove: string[] = [];

  for (const m of migrations) {
    if (!m.allowed) continue;
    if (vault.has(m.vaultName)) continue;
    const value = userConfig[m.configField];
    if (typeof value !== 'string' || !value) continue;
    if (process.env[m.envVar]) continue; // Don't store env-sourced keys
    vault.set(m.vaultName, value, 'any');
    fieldsToRemove.push(m.configField);
  }

  // ── The Google client pair migrates atomically or not at all ────────────────
  //
  // The loop above decides per FIELD: it skips a name the vault already holds and
  // migrates the rest. For a pair that is wrong in a way that destroys data. With
  // an old secret in the vault and the operator's current pair in config.json, the
  // secret entry is skipped, the id is moved in beside the OLD secret, and the id
  // is then deleted from config.json — leaving a vault pair assembled from two
  // eras (PROJECT-B id with PROJECT-A secret, i.e. invalid_client) and no way back,
  // because the correct id is gone from disk.
  //
  // So: migrate both only when the vault holds NEITHER and config.json holds BOTH.
  // In every other shape, migrate neither and delete neither — a half-migrated pair
  // is worse than an unmigrated one, and config.json is the only remaining copy.
  const gId = userConfig.google_client_id;
  const gSecret = userConfig.google_client_secret;
  const vaultHasNeither = !vault.has('GOOGLE_CLIENT_ID') && !vault.has('GOOGLE_CLIENT_SECRET');
  const configHasBoth = typeof gId === 'string' && !!gId && typeof gSecret === 'string' && !!gSecret;
  const envHasNeither = !process.env['GOOGLE_CLIENT_ID'] && !process.env['GOOGLE_CLIENT_SECRET'];
  if (vaultHasNeither && configHasBoth && envHasNeither) {
    // Two writes, and a half-completed pair is the thing to avoid: a lone vault
    // half is inert today (the resolver needs both), but a later half stored
    // through the UI would complete it ACROSS ERAS — the exact two-era pair this
    // change exists to prevent. If the second write throws, undo the first and
    // leave config.json untouched, so the operator's pair stays in one piece.
    // A hard kill between the two is not reachable from here.
    try {
      vault.set('GOOGLE_CLIENT_ID', gId, 'any');
      vault.set('GOOGLE_CLIENT_SECRET', gSecret, 'any');
      fieldsToRemove.push('google_client_id', 'google_client_secret');
    } catch (err) {
      try { vault.delete('GOOGLE_CLIENT_ID'); } catch { /* nothing to undo */ }
      try { vault.delete('GOOGLE_CLIENT_SECRET'); } catch { /* nothing to undo */ }
      throw err;
    }
  }

  if (fieldsToRemove.length === 0) return;

  // Remove migrated fields from plaintext config file
  try {
    const configPath = join(getLynoxDir(), 'config.json');
    if (existsSync(configPath)) {
      const raw = readFileSync(configPath, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      let changed = false;
      for (const field of fieldsToRemove) {
        if (parsed[field]) {
          delete parsed[field];
          changed = true;
        }
      }
      if (changed) {
        writeFileAtomicSync(configPath, JSON.stringify(parsed, null, 2) + '\n');
      }
    }
  } catch {
    // Best-effort — config file removal is not critical
  }
}

// ── Scopes ──────────────────────────────────────────────────────

export interface ScopeResult {
  userId: string | null;
  scopes: MemoryScopeRef[];
}

export function initScopes(
  userConfig: LynoxUserConfig,
  context: LynoxContext | null,
  runHistory: RunHistory | null,
  _memory: Memory | null,
): ScopeResult {
  const userId = userConfig.user_id ?? null;
  const scopes = resolveActiveScopes({
    userId: userId ?? undefined,
    contextId: context?.id,
  });

  // Register scopes in SQLite (best-effort)
  if (runHistory) {
    try {
      for (const scope of scopes) {
        let name: string;
        switch (scope.type) {
          case 'global':
            name = 'Global';
            break;
          case 'context':
            name = context?.name
              ? `Context: ${context.name}`
              : `Context ${scope.id.slice(0, 8)}`;
            break;
          case 'user':
            name = `User ${scope.id}`;
            break;
        }
        runHistory.insertScope(scope.id, scope.type, name);
      }
    } catch { /* fire-and-forget */ }
  }

  // The `<memory_scopes>` briefing block was removed 2026-07-18: it surfaced the
  // internal transport scope label (`context:http-api`, a per-PWA constant, NOT a
  // project) + numeric weights to the model, which reported it as "Fokus: http-api
  // (Projekt/Kontext)" and confabulated a project around a meaningless label. Scopes
  // are still resolved and used for retrieval — they are just no longer echoed to
  // the model, for which they had zero user value.
  return { userId, scopes };
}

// ── Memory ──────────────────────────────────────────────────────

export async function initMemoryInstance(
  config: LynoxConfig,
  userConfig: LynoxUserConfig,
  activeScopes: MemoryScopeRef[],
  contextId: string | undefined,
  secretStore: SecretStore | null,
): Promise<Memory | null> {
  if (config.memory === false) return null;

  // Without a store, the engine's own env secrets: the flat file and its recall mirror are kept.
  const maskFn = secretStore
    ? (text: string) => secretStore.maskSecrets(text)
    : maskEngineEnvSecrets;
  const { isFeatureEnabled } = await import('./features.js');
  // Provider-aware key resolution — mirror Engine._recreateClient (engine.ts).
  // The pre-fix code passed userConfig.api_key unconditionally; that is the
  // ANTHROPIC vault slot (or empty), so on a Mistral / openai-compat tenant the
  // Memory auto-extract client (memory.ts maybeUpdate) authenticated against
  // api.mistral.ai with an Anthropic / empty key → 401 → extraction silently
  // dead (the catch in maybeUpdate swallows it). Resolving by provider sends
  // the MISTRAL_API_KEY slot on openai, CUSTOM_API_KEY on custom, etc.
  const memoryApiKey = resolveProviderApiKey({
    provider: userConfig.provider,
    // Endpoint-bound: the memory client is pointed at `api_base_url`, so the key
    // must come from THAT endpoint's slot — resolving on 'openai' alone would
    // send a Mistral key to whatever gateway the user actually configured.
    apiBaseURL: userConfig.api_base_url,
    secretStore,
    userConfig,
  });
  const memory = new Memory(
    undefined,
    memoryApiKey,
    userConfig.api_base_url,
    contextId,
    maskFn,
    isFeatureEnabled('flat-file-memory'),
    userConfig.provider,
    userConfig.openai_model_id,
  );

  if (activeScopes.length > 0) {
    memory.setActiveScopes(activeScopes);
  }
  const autoScopeConfig = userConfig.memory_auto_scope;
  if (autoScopeConfig !== undefined) {
    memory.setAutoScope(autoScopeConfig);
  } else {
    memory.setAutoScope(activeScopes.length > 1);
  }
  if (userConfig.memory_extraction_limit !== undefined) {
    memory.setExtractionLimit(userConfig.memory_extraction_limit);
  }

  await memory.loadAll();
  return memory;
}

// ── Embeddings + Knowledge Graph ────────────────────────────────

export function initEmbeddingProvider(
  userConfig: LynoxUserConfig,
  runHistory: RunHistory | null,
): EmbeddingProvider | null {
  if (!runHistory) return null;
  try {
    return createEmbeddingProvider(
      userConfig.embedding_provider ?? 'onnx',
      userConfig.embedding_model as OnnxModelId | undefined,
    );
  } catch {
    return null;
  }
}

/** Default filename for the unified agent memory SQLite database. */
const AGENT_MEMORY_DB_NAME = 'agent-memory.db';

export async function initKnowledgeLayer(
  userConfig: LynoxUserConfig,
  embeddingProvider: EmbeddingProvider | null,
  client: Anthropic,
  runHistory?: RunHistory | null | undefined,
  engineDb?: EngineDb | null | undefined,
): Promise<KnowledgeLayer | null> {
  if (userConfig.knowledge_graph_enabled === false || !embeddingProvider) return null;
  try {
    const lynoxDir = getLynoxDir();
    const dbPath = `${lynoxDir}/${AGENT_MEMORY_DB_NAME}`;
    // Foundation Rework v2 (S1b): pass the engine.db handle + flag so the layer
    // additively mirrors extraction into the subject-graph when enabled.
    const subjectGraphEnabled = userConfig.subject_graph_enabled === true;
    // Foundation Rework v2 (S5b): memory recall re-points onto engine.db when this
    // flag is on. Co-gated on subjectGraphEnabled inside the layer (the store is
    // only populated when the mirror is on).
    const memoryGraphReads = userConfig.memory_graph_reads === true;
    // Memory Foundation Wave 0: the self-reinforcement emergency-stop flag (drops
    // confMult/confirmDecay from scoring + halts confirmation writes) and the
    // opt-in retrieval shadow log. Both per-tenant, default off.
    const memoryScoringV2 = userConfig.memory_scoring_v2 === true;
    const retrievalShadowLog = userConfig.retrieval_shadow_log === true;
    // Memory Foundation Wave 2: the write-trust gate. Per-tenant, default off (byte-
    // identical write path until flipped after the shadow window).
    const memoryWriteTrustGate = userConfig.memory_write_trust_gate === true;
    const layer = new KnowledgeLayer(
      dbPath, embeddingProvider, client, runHistory ?? undefined,
      engineDb ?? undefined, subjectGraphEnabled, memoryGraphReads,
      memoryScoringV2, retrievalShadowLog, memoryWriteTrustGate,
    );
    await layer.init();
    return layer;
  } catch (err: unknown) {
    process.stderr.write(`[lynox:knowledge] Agent memory init failed: ${getErrorMessage(err)}\n`);
    return null;
  }
}

// ── Memory Store Subscription ───────────────────────────────────

/**
 * What the outcome row of a derived knowledge write says: how many entities, edges and subjects
 * the store created, and whether it found the text already stored. Counts only — a name the
 * extraction found is content.
 */
export function derivedStoreCounts(r: KnowledgeStoreResult): InstanceTargetPairs {
  return [
    ['new_entities', r.created.entities], ['new_relations', r.created.relations], ['new_subjects', r.created.subjects],
    ['dedup', r.deduplicated ? 1 : undefined],
  ];
}

/** The shape `newCorrelationId()` gives a row's correlation id: a lowercase uuid. */
const CORRELATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The act a derived row names, as far as it can be believed: the message comes off a process-wide
 * channel anyone in the process can publish on, untyped at the subscriber. A site that is not on
 * `INSTANCE_WRITE_SITES`, or a ref not shaped like a correlation id, is dropped — the row is still
 * written, without that pair, rather than carrying a value a publisher made up.
 */
export function derivedActPairs(trail: unknown): InstanceTargetPairs {
  const t = (typeof trail === 'object' && trail !== null ? trail : {}) as { site?: unknown; correlationId?: unknown };
  const site = typeof t.site === 'string' && (INSTANCE_WRITE_SITES as readonly string[]).includes(t.site) ? t.site : undefined;
  const ref = typeof t.correlationId === 'string' && CORRELATION_ID.test(t.correlationId) ? t.correlationId : undefined;
  return [['from', site], ['ref', ref]];
}

/** A namespace as the trail may name it: one of the fixed ones, or `other`. */
function namespaceLabel(ns: unknown): string {
  return typeof ns === 'string' && (ALL_NAMESPACES as readonly string[]).includes(ns) ? ns : 'other';
}

/**
 * The mask the flat file uses, for the graph: the store's when there is one, the engine's env
 * secrets otherwise. Read per call, so a store set later is the one used.
 */
export function knowledgeMask(storeOf: () => Pick<SecretStore, 'maskSecrets'> | null | undefined): (text: string) => string {
  return (text) => {
    const store = storeOf();
    return store ? store.maskSecrets(text) : maskEngineEnvSecrets(text);
  };
}

export function setupMemoryStoreSubscription(
  knowledgeLayer: KnowledgeLayer | null,
  _embeddingProvider: EmbeddingProvider | null,
  _runHistory: RunHistory | null,
  contextId: string,
  /**
   * Whether a thread is in private mode NOW. Asked when the write starts and again inside
   * `store` after each await: a publish from a chat that turned private while its
   * extraction was out must not land after the switch's purge.
   */
  isThreadPrivate: (threadId: string) => boolean,
  /**
   * The log a mandate's derived write is recorded in (660a-3), read per message: the engine
   * builds it after this subscription. Absent, a mandate's derived write is refused, the owner's
   * runs as before.
   */
  auditLogOf?: (() => AuditLog | null | undefined) | undefined,
  /**
   * Masks a published text before the graph stores it, as the flat file is masked: a publisher
   * hands its text as given (an agent's tool input among them). Absent, the engine's env secrets.
   */
  mask: (text: string) => string = maskEngineEnvSecrets,
): void {
  if (!knowledgeLayer) return;

  const MAX_EMBEDDING_CONCURRENCY = 3;
  const activeEmbeddings = new Set<Promise<void>>();

  channels.memoryStore.subscribe((msg: unknown) => {
    // Wave 1: publishers carry EVIDENCE. `sourceRunId` is captured by value at the publish call
    // site (§1.1 — the engine-level subscription cannot read a session's run), `sourceChannel` +
    // `sourceUntrusted` are the derivation inputs (§1.2/§3). A move (`memory_promote`) carries
    // `replaces`: the ids of the original, retired at the source scope when the move ran; once
    // this copy is stored it is named as their successor. `actor` and `trail` say who acts and
    // which act this follows from (660a-3). Typed as possibly missing: a raw publish (a test, a
    // publisher the source scan has not met yet) reaches this subscriber all the same.
    const data = msg as Omit<MemoryStoreMessage, 'actor'> & { actor?: MemoryStoreMessage['actor'] | undefined };
    const actor = data.actor ?? null;

    const run = async (): Promise<void> => {
      if (activeEmbeddings.size >= MAX_EMBEDDING_CONCURRENCY) {
        await Promise.race(activeEmbeddings);
      }

      const threadId = data.sourceThreadId;
      // A thread store that throws (closed during shutdown, busy) answers "private": the write
      // is dropped rather than risked, and nothing escapes this un-awaited function.
      const cancelled = threadId
        ? (): boolean => { try { return isThreadPrivate(threadId); } catch { return true; } }
        : undefined;
      if (cancelled?.()) return;

      const scope: MemoryScopeRef = data.scopeType && data.scopeId
        ? { type: data.scopeType as MemoryScopeType, id: data.scopeId }
        : { type: 'context', id: contextId };
      const store = (): Promise<KnowledgeStoreResult> => knowledgeLayer.store(
        mask(data.content),
        data.namespace as MemoryNamespace,
        scope,
        {
          // §1.1: the run id rides the message (captured by value at publish time),
          // not an engine-level getter that would always be null here.
          sourceRunId: data.sourceRunId,
          sourceThreadId: data.sourceThreadId,
          // §1.3: the tier is DERIVED at the store boundary from this evidence — the
          // subscriber no longer forwards a self-declared tier. A publisher that omits
          // a channel floors to external_unverified (rule 5), not a silent agent_inferred.
          sourceChannel: data.sourceChannel,
          sourceUntrusted: data.sourceUntrusted,
          sourceToolName: data.sourceToolName,
          cancelled,
        },
      );
      const moveFailed = (err: unknown): void => {
        process.stderr.write(`[lynox:embedding] Failed to link a moved memory to its copy in ${data.namespace}: ${processErrorText(err)}\n`);
      };

      const embedTask = (async () => {
        try {
          if (actor === null) {
            // No actor on the message: the entry is written as before, not refused (the cut's
            // decision), and the gap is said where an operator sees it. The source scan keeps
            // this the exception: every publisher in the engine names its actor.
            process.stderr.write(`[lynox:trail] derived knowledge write without an actor (${namespaceLabel(data.namespace)})\n`);
            const result = await store();
            if (data.replaces && result.memoryId) {
              try { knowledgeLayer.markMoved(data.replaces.ids, result.memoryId); } catch (err: unknown) { moveFailed(err); }
            }
            return;
          }
          // The row comes before `store`'s first change, and a row that cannot be written keeps
          // `store` from running. Its own trail, from the actor on the message: the call that
          // published is done or answers for itself, and this runs outside its slot (below).
          const trail = data.trail;
          await withInstanceWriteAs(actor, auditLogOf?.() ?? null, {
            site: 'derived#memory', kind: 'create', store: 'knowledge',
            target: () => derivedActPairs(trail), main: ['store'],
          }, async (w) => {
            const result = await w.run('store', () => store(), ifStored);
            w.counts(derivedStoreCounts(result));
            if (data.replaces && result.memoryId) {
              // The same block: naming the copy the successor is part of the move's derived write.
              try { w.run('moved', () => knowledgeLayer.markMoved(data.replaces!.ids, result.memoryId), ifReturned); } catch (err: unknown) { moveFailed(err); }
            }
          });
        } catch (err: unknown) {
          if (err instanceof InstanceWriteUnrecorded) {
            process.stderr.write(`[lynox:trail] derived knowledge write refused: its row could not be written (${namespaceLabel(data.namespace)})\n`);
            return;
          }
          // The store runs entity extraction over the memory; a malformed stored alias list fails its JSON.parse with a
          // SyntaxError that quotes entity names taken from run memory.
          process.stderr.write(`[lynox:embedding] Failed to store embedding for ${data.namespace}: ${processErrorText(err)}\n`);
        }
      })();

      activeEmbeddings.add(embedTask);
      void embedTask.finally(() => { activeEmbeddings.delete(embedTask); });
    };

    // `diagnostics_channel` calls this synchronously inside the publisher's call slot, and
    // `run` reaches `store` (and the row before it) before its first await. Outside the slot,
    // a refused derived row cannot poison the publishing call, whose own entry has landed.
    runOutsideCallSlot(() => { void run(); });
  });
}

// ── Seed Embeddings (removed — Knowledge Graph handles its own seeding) ──
