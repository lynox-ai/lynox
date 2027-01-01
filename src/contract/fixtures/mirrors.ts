/**
 * Typed mirrors of the golden fixtures — SINGLE SOURCE OF TRUTH, part of the
 * vendored contract. Each literal is `satisfies`-welded to its `http.ts` /
 * `shapes.ts` shape and must deep-equal its JSON fixture byte-for-byte
 * (asserted in `tests/contract-http.test.ts`).
 *
 * This file exists so the fixture↔type weld is COMPILE-CHECKED: test files are
 * outside the root tsc scope (vitest strips types without checking), so a
 * `satisfies` living in a test would never run. Here, renaming a field in
 * `http.ts`/`shapes.ts` without updating the mirror (and thus the fixture)
 * fails `tsc` in both repos. Downstream pair tests may deep-equal real
 * serializer output against these mirrors directly.
 *
 * VENDORED DOWNSTREAM — edit ONLY here; values follow the fixture rules in
 * `fixtures/README.md` (obviously-fake only). Ships compiled in `dist/` —
 * acceptable: the values are the same public fixture bytes.
 */
import type {
  UsageFlushRequest,
  UsageFlushResponse,
  UsageStatusResponse,
  UsageStatusRequestHeaders,
  UsageSummaryResponse,
  SetupPotFlushRequest,
  SetupPotFlushResponse,
  HealthBody,
  MagicLinkVerifyRequest,
  MandateRenewRequest,
  AuthLoginSuccessBody,
  OAuthClaimResponse,
  ChatRunConflictBody,
  StoreErasureFilesStatus,
} from '../http.js';
import type { ModelProfile } from '../shapes.js';

const HEALTH_BASE = {
  status: 'ok',
  version: '0.0.0-test',
  uptime_s: 123,
  process: { memory_used_mb: 100, memory_rss_mb: 200, cpu_user_ms: 1000, cpu_system_ms: 500 },
  system: {
    memory_total_mb: 16384,
    memory_free_mb: 8192,
    load_avg_1m: 0.5,
    load_avg_5m: 0.25,
    disk_total_gb: 100,
    disk_used_gb: 50,
  },
  engine: { active_sessions: 0, total_threads: 0, durable_memory: 'on' as const, audit_retention: 'ok' as const, backup_retention: 'ok' as const, search: 'ok' as const },
  migration: { import_limit_mb: 1536, baseline_mb: 191, k: 7.1, rest_factor: 1.944 },
};

/** Fixture file name (relative to `fixtures/`) → its typed mirror. */
export const TYPED_MIRRORS: Record<string, unknown> = {
  'usage-flush-request.json': {
    runs: [
      { run_id: 'TEST-RUN-0001', model: 'balanced', cost_cents: 3 },
      { run_id: 'TEST-RUN-0002', model: 'deep', cost_cents: 12 },
    ],
  } satisfies UsageFlushRequest,
  'usage-flush-request.grouped.json': {
    runs: [
      { run_id: 'TEST-RUN-0001', model: 'balanced', cost_cents: 3 },
      { run_id: 'TEST-RUN-0002', model: 'fast', cost_cents: 5, run_group_id: 'TEST-RUN-0001' },
      { run_id: 'TEST-RUN-0003', model: 'deep', cost_cents: 12 },
    ],
  } satisfies UsageFlushRequest,
  // Calls lynox pays for, on the setup pot's own route; a helper of the first run in its group.
  'setup-pot-flush-request.json': {
    runs: [
      { run_id: 'TEST-RUN-0001', model: 'fast', cost_cents: 7 },
      { run_id: 'TEST-RUN-0002', model: 'fast', cost_cents: 4, run_group_id: 'TEST-RUN-0001' },
    ],
  } satisfies SetupPotFlushRequest,
  'setup-pot-flush-response.json': {
    accepted: 2,
    setup_pot_remaining_cents: 7639,
  } satisfies SetupPotFlushResponse,
  'usage-flush-response.json': {
    accepted: 2,
    balance_cents: 2985,
    allowed: true,
  } satisfies UsageFlushResponse,
  'usage-status-request-headers.json': {
    'x-key-delivery': 'env',
    'x-key-len64': '1',
  } satisfies UsageStatusRequestHeaders,
  'usage-status-request-headers.none.json': {
    'x-key-delivery': 'none',
  } satisfies UsageStatusRequestHeaders,
  'usage-status-response.managed.json': {
    balance_cents: 2985,
    included_budget_cents: 3000,
    allowed: true,
    spend_gate: 'balance',
    tier: 'managed',
    exact_held: false,
    setup_pot_remaining_cents: 7650,
  } satisfies UsageStatusResponse,
  // A comp account: metered (the balance is a real, here negative, number) but
  // never refused for money — `spend_gate: 'none'` is what tells the engine
  // to clear its mirror instead of anchoring on -250.
  'usage-status-response.comp.json': {
    balance_cents: -250,
    included_budget_cents: 3000,
    allowed: true,
    spend_gate: 'none',
    tier: 'managed',
    exact_held: false,
    setup_pot_remaining_cents: 7650,
  } satisfies UsageStatusResponse,
  'usage-status-response.hosted.json': {
    balance_cents: null,
    allowed: true,
    spend_gate: 'unfunded',
    tier: 'hosted',
    exact_held: false,
  } satisfies UsageStatusResponse,
  'usage-summary-response.managed.json': {
    managed: true,
    tier: 'managed',
    budget_cents: 3000,
    topup_cents: 500,
    available_cents: 3500,
    used_cents: 515,
    balance_cents: 2985,
    period: {
      start_iso: '2026-01-01T00:00:00.000Z',
      end_iso: '2026-02-01T00:00:00.000Z',
      source: 'stripe-billing',
    },
  } satisfies UsageSummaryResponse,
  'usage-summary-response.managed.plan-switch.json': {
    managed: true,
    tier: 'managed_pro',
    budget_cents: 3000,
    topup_cents: 500,
    available_cents: 7000,
    used_cents: 1800,
    balance_cents: 5200,
    period: {
      start_iso: '2026-01-01T00:00:00.000Z',
      end_iso: '2026-02-01T00:00:00.000Z',
      source: 'stripe-billing',
    },
    plan_switch_credit: {
      credit_cents: 3500,
      tier: 'managed_pro',
      full_budget_cents: 10000,
      full_from_iso: '2026-02-01T00:00:00.000Z',
    },
  } satisfies UsageSummaryResponse,
  'usage-summary-response.not-managed.json': {
    managed: false,
  } satisfies UsageSummaryResponse,
  'health-body.json': { ...HEALTH_BASE, build_sha: null } satisfies HealthBody,
  'health-body.with-sha.json': {
    ...HEALTH_BASE,
    build_sha: 'aaaaaaaaaabbbbbbbbbbccccccccccdddddddddd',
  } satisfies HealthBody,
  'magic-link-verify-request.json': {
    token: 'TEST-MAGIC-TOKEN',
    instanceId: 'TEST-INSTANCE-1',
  } satisfies MagicLinkVerifyRequest,
  'mandate-renew-request.json': {
    instanceId: 'TEST-INSTANCE-1',
    mandate_id: 'TEST-MANDATE-1',
    email: 'recipient@example.invalid',
    principal_version: 2,
  } satisfies MandateRenewRequest,
  'auth-login-success.mandate.json': {
    valid: true,
    principal: {
      kind: 'mandate',
      email: 'recipient@example.invalid',
      display: 'TEST-DISPLAY',
      mandate_id: 'TEST-MANDATE-1',
      mandate_expires_at: '2100-01-01T00:00:00.000Z',
    },
  } satisfies AuthLoginSuccessBody,
  'store-erasure-files-status.json': {
    held: true,
    since: '2026-01-01',
    runs: 1,
    open_runs: 1,
    open_since: '2026-01-01',
    open_set: '0000000000000abc',
    left_count: 1,
    left_code: 'unrecognised',
    done: [{ id: 'TEST-ERASURE-1', conn: '000000000000000d', day: '2026-01-01' }],
  } satisfies StoreErasureFilesStatus,
  'oauth-claim-response.json': {
    access_token: 'TEST-ACCESS-TOKEN',
    refresh_token: 'TEST-REFRESH-TOK',
    // Epoch MILLISECONDS (2100-01-01T00:00:00Z) — the unit is the field's
    // contract; a seconds-valued emit would land decades in the past and the
    // engine's token guard would reject it as already expired. Far future on
    // purpose: the engine-side parser rejects stale timestamps, so a fixture
    // pinned near today would start failing its own pair test with time.
    expires_at: 4102444800000,
    scopes: [
      'https://scopes.example.invalid/auth/test-read',
      'https://scopes.example.invalid/auth/test-write',
    ],
  } satisfies OAuthClaimResponse,
  'model-profile.json': {
    provider: 'openai',
    api_base_url: 'https://llm.example.invalid/v1',
    api_key: 'TEST-API-KEY',
    model_id: 'test-model-1',
    context_window: 128000,
    max_tokens: 16000,
  } satisfies ModelProfile,
  // `error` is copy, not contract: the generator passes a stand-in sentence through the real
  // serializer, so the fixture pins the keys and the codes, never the wording.
  'chat-run-conflict.turn-in-progress.json': {
    runId: 'TEST-RUN-0001',
    error: 'TEST-ERROR',
    code: 'turn_in_progress',
  } satisfies ChatRunConflictBody,
  'chat-run-conflict.turn-in-progress.reserved.json': {
    retryAfterMs: 1000,
    error: 'TEST-ERROR',
    code: 'turn_in_progress',
  } satisfies ChatRunConflictBody,
  'chat-run-conflict.turn-already-ran.json': {
    error: 'TEST-ERROR',
    code: 'turn_already_ran',
  } satisfies ChatRunConflictBody,
  'chat-run-conflict.turn-unknown.json': {
    retryAfterMs: 2000,
    error: 'TEST-ERROR',
    code: 'turn_unknown',
  } satisfies ChatRunConflictBody,
  'chat-run-conflict.turn-stopped.json': {
    error: 'TEST-ERROR',
    code: 'turn_stopped',
  } satisfies ChatRunConflictBody,
};
