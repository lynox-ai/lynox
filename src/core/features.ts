/**
 * Feature flags for gating experimental functionality.
 *
 * v1.0 — all flags OFF by default (core CLI only).
 * v1.1 — flip defaults to ON as features stabilize.
 *
 * Set via environment variables: LYNOX_FEATURE_<FLAG>=1
 * Pro packages can register additional flags via registerFeature().
 */

export type FeatureFlag =
  | 'plugins'
  | 'flat-file-memory'
  | 'unified-inbox'
  | 'api-setup-v2'
  | 'api-cost-display'
  | 'proactive-deep'
  | 'proactive-deep-anthropic'
  | 'workflow-reviewed-grant'
  | 'workflow-reviewed-targets'
  | 'inbound-webhooks'
  | 'approval-queue'
  | 'inbox-read'
  | 'inbox-user-rules'
  | 'shopify-bulk-read'
  | 'bulk-runs'
  | 'bulk-retention'
  | 'contained-tools';

// Core feature flags (immutable)
const CORE_FEATURE_ENV_MAP: Record<FeatureFlag, string> = {
  'plugins': 'LYNOX_FEATURE_PLUGINS',
  'flat-file-memory': 'LYNOX_FEATURE_FLAT_FILE_MEMORY',
  'unified-inbox': 'LYNOX_FEATURE_UNIFIED_INBOX',
  'api-setup-v2': 'LYNOX_FEATURE_API_SETUP_V2',
  'api-cost-display': 'LYNOX_FEATURE_API_COST_DISPLAY',
  'proactive-deep': 'LYNOX_FEATURE_PROACTIVE_DEEP',
  'proactive-deep-anthropic': 'LYNOX_FEATURE_PROACTIVE_DEEP_ANTHROPIC',
  'workflow-reviewed-grant': 'LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT',
  'workflow-reviewed-targets': 'LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS',
  'inbound-webhooks': 'LYNOX_FEATURE_INBOUND_WEBHOOKS',
  'approval-queue': 'LYNOX_FEATURE_APPROVAL_QUEUE',
  'inbox-read': 'LYNOX_FEATURE_INBOX_READ',
  'inbox-user-rules': 'LYNOX_FEATURE_INBOX_USER_RULES',
  'shopify-bulk-read': 'LYNOX_FEATURE_SHOPIFY_BULK_READ',
  'bulk-runs': 'LYNOX_FEATURE_BULK_RUNS',
  'bulk-retention': 'LYNOX_FEATURE_BULK_RETENTION',
  'contained-tools': 'LYNOX_FEATURE_CONTAINED_TOOLS',
};

const CORE_FEATURE_DEFAULTS: Record<FeatureFlag, boolean> = {
  'plugins': true,
  'flat-file-memory': true,
  // PRD-UNIFIED-INBOX Phase 1a foundation. Off by default — flip on when the
  // /app/inbox UI ships in Phase 1b and the classifier has been piloted.
  'unified-inbox': false,
  // PRD-UNIFIED-API-PROFILE-V2 Phase B. Gates `api_setup bootstrap docs_url=…`
  // (Haiku-extracted v2 profile draft). Default-on as of the HN-launch — Smart
  // Bootstrap is the headline differentiator and self-hosters need it
  // out-of-the-box. Set LYNOX_FEATURE_API_SETUP_V2=0 to disable.
  'api-setup-v2': true,
  // PRD-UNIFIED-API-PROFILE-V2 Phase E. Surfaces per-call cost in the tool_result
  // block + a thread-footer API rollup when an ApiProfile carries a `cost` field
  // (per_call only — per_token / per_unit are deferred). Default-on as of the
  // HN-launch — the "$0.0006 cost-in-chat" surface is a headline differentiator
  // in HN-LAUNCH-POSTS.md, so self-hosters need it out-of-the-box. Set
  // LYNOX_FEATURE_API_COST_DISPLAY=0 to disable. Emission is still guarded by
  // the profile having a per_call `cost` field, so unprofiled traffic and the
  // public demo (which routes only through Meridian seed + bundled web_search,
  // never paid APIs like DataForSEO) emit no cost events and incur no charges.
  'api-cost-display': true,
  // Proactive deep escalation: when ON, the agent may proactively spawn a deep
  // sub-agent (or offer to) for deep-worthy sub-tasks instead of waiting to be
  // asked. Default OFF — deep stays a deliberate, user-initiated escalation.
  // Gated on cost via the sibling flag below: with `proactive-deep` ON, the
  // behaviour still fires ONLY when the resolved deep slot is CHEAP (non-Anthropic,
  // e.g. Fireworks/Mistral); an Anthropic (premium) deep slot additionally
  // requires `proactive-deep-anthropic`. This lets us validate the behaviour on
  // cheap deeps without inflating Anthropic spend.
  'proactive-deep': false,
  // Allow proactive deep escalation even when the resolved deep slot is Anthropic
  // (premium — Fable/Opus). Default OFF. No-op unless `proactive-deep` is also ON.
  'proactive-deep-anthropic': false,
  // A person may grant a saved workflow a `reviewed` contract in the scheduling dialog
  // (`core/workflow-grant.ts`). With it on, a granted workflow may write (POST, PUT or
  // PATCH) unattended to the one host and paths the person typed. No grant reaches a mail
  // API on the list in `core/bulk-mail-targets.ts`; a mail service outside it is a host
  // like any other, granted by the person who types it. Default OFF: a self-hosted instance
  // turns it on itself, a control plane per instance. A core flag rather than a
  // `registerFeature` one: it must exist from module load, whoever registers what, and
  // `clearDynamicFeatures` must not be able to drop it.
  'workflow-reviewed-grant': false,
  // A person may name fixed files and calendars of the connected account in the scheduling
  // dialog of a saved workflow (`CapabilityContract.targets`). In that workflow's own run, a write
  // to exactly one of them counts as going to a target the owner named, also after the run has
  // read outside content. A file is written as plain text (never a formula), an event gets no
  // guests, and nothing is formatted, shared or moved. Read at run time, so turning it off stops
  // every stored target at once. Its own switch, independent of `workflow-reviewed-grant`: a
  // targets-only contract lifts no request. Default OFF.
  'workflow-reviewed-targets': false,
  // The inbound webhook route, `POST /api/webhooks/<token>` (`server/webhook-receiver.ts`). With
  // it on, a verified delivery to a webhook trigger is recorded in `inbound_events`; nothing runs
  // the recorded events yet. Default OFF, and no control plane emits it.
  'inbound-webhooks': false,
  // The approval queue (`core/approval-store.ts`): a run nobody watches files a mail for its
  // owner to send or discard instead of asking. Default OFF, and off means today's sending
  // behaviour exactly. The store and its sweep work either way, so entries from an on-period
  // still expire and are purged after it is turned off.
  'approval-queue': false,
  // The agent's read of the inbox store, `inbox_read` (`integrations/mail/tools/inbox-read.ts`):
  // open items per bucket, a bucket's items, one item with its thread. Read-only. Default OFF,
  // and off means the tool is not registered.
  'inbox-read': false,
  // Inbox rules the agent proposes and the owner confirms (`inbox_rule_propose`): a proposal
  // applies to no mail until the owner confirms it. Also description rules
  // (`matches_description`) with their model check. Default ON: the rule view lists a waiting
  // proposal with what confirming does, counts the waiting ones next to its entry, and the reading
  // pane says when a rule was held back on a mail. Set LYNOX_FEATURE_INBOX_USER_RULES=0 to turn it
  // off: the tool is not registered, the API refuses the description kind and no description rule
  // is checked. Confirmed rules, names and the filter by rule work either way.
  'inbox-user-rules': true,
  // A bulk run may list a Shopify store's products and read their before-images through its
  // GraphQL API (`core/bulk-shopify.ts`). Such a run reads only: nothing can approve it until
  // a write form for the store exists. Default OFF; `bulk_plan` refuses the source with it off,
  // and every tick of a run planned while it was on halts the run once it is off.
  'shopify-bulk-read': false,
  // Bulk runs on a managed pool tier (managed, managed_pro, managed_max), where the owner does
  // not own the instance's budget: the control plane turns it on per instance, and only there
  // (`bulkRunsOn` in `core/engine.ts`). With it on the owner may still turn bulk runs off in the
  // config; with it off the config cannot turn them on. It has no effect on any other tier,
  // where `bulk_runs_enabled` alone decides. Default OFF.
  'bulk-runs': false,
  // Emptying a bulk run family that did nothing for 90 days (`BulkLedger.purgeIdleRuns`): its
  // before and after values, targets and rule are cleared, its counts stay, and it can no longer
  // be undone or continued. Default OFF until the privacy notice that names the period is live;
  // off, the engine's sweep does not empty anything.
  'bulk-retention': false,
  // Tables, reports and keyword lists in a chat that read a store (`CONTAINED_STORE_TOOLS` and
  // `CONTAINED_KEYWORD_TOOLS` in `core/containment.ts`): with it on such a chat may call the
  // data_store_* and artifact_* tools, propose a keyword list from the store's catalog and send a
  // list the owner approved to DataForSEO, with the further search rounds approved with it; what it
  // writes or proposes is stamped and erased with the store connection. Default OFF everywhere:
  // off, such a chat is refused them as before. To be turned on for a customer's instance only
  // once every way a store connection ends erases what it left.
  'contained-tools': false,
};

// Dynamic registry for Pro/plugin feature flags
const _dynamicEnvMap = new Map<string, string>();
const _dynamicDefaults = new Map<string, boolean>();

/**
 * Register a dynamic feature flag (for Pro or plugins).
 */
export function registerFeature(flag: string, envVar: string, defaultValue: boolean): void {
  _dynamicEnvMap.set(flag, envVar);
  _dynamicDefaults.set(flag, defaultValue);
}

/**
 * Check if a feature flag is enabled.
 * Resolution: env var > default. Accepts core flags and dynamically registered flags.
 */
export function isFeatureEnabled(flag: FeatureFlag | string): boolean {
  // Check core flags first
  const coreEnvVar = CORE_FEATURE_ENV_MAP[flag as FeatureFlag];
  const envVar = coreEnvVar ?? _dynamicEnvMap.get(flag);
  if (!envVar) return false;

  const value = process.env[envVar];
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;

  return CORE_FEATURE_DEFAULTS[flag as FeatureFlag] ?? _dynamicDefaults.get(flag) ?? false;
}

/**
 * Get all feature flags and their current state.
 */
export function getFeatureFlags(): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  for (const flag of Object.keys(CORE_FEATURE_ENV_MAP) as FeatureFlag[]) {
    flags[flag] = isFeatureEnabled(flag);
  }
  for (const flag of _dynamicEnvMap.keys()) {
    flags[flag] = isFeatureEnabled(flag);
  }
  return flags;
}

/**
 * Get the env var name for a feature flag.
 */
export function getFeatureEnvVar(flag: FeatureFlag | string): string | undefined {
  return CORE_FEATURE_ENV_MAP[flag as FeatureFlag] ?? _dynamicEnvMap.get(flag);
}

/**
 * Clear dynamic feature registry (for tests).
 */
export function clearDynamicFeatures(): void {
  _dynamicEnvMap.clear();
  _dynamicDefaults.clear();
}
