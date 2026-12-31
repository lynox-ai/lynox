# Contract fixtures — golden wire bytes (source-only, never in `dist/`)

One JSON file per wire shape (`http.ts` + `shapes.ts`). Never hand-edit a
fixture; change the serializer (a wire-contract change) and let the pair tests
tell you the new golden bytes. Verification is split by who owns the
serializer: shapes the ENGINE emits are captured/shape-verified against the
real serializer in this repo's CI; shapes the control plane emits are the
private repo's responsibility — its pair tests drive them against its real
route handlers. Independently of either side's pair tests, this repo's CI
pins every fixture's exact key tree + types via the typed mirrors in
`fixtures/mirrors.ts`.

`mirrors.ts` carries the `satisfies`-typed mirror of every fixture — the
compile-checked weld between fixture bytes and the `http.ts`/`shapes.ts`
types (it lives in the contract, not in a test, because test files are
outside the root tsc scope). It ships compiled in `dist/`; the JSON + MD
files here stay source-only.

Value rules (PRD-CORE-PRO-CONTRACT S4): canonical obviously-fake values only
(short `TEST-…` tokens, `*.invalid` hosts, repeated-pattern SHAs) — no
entropy-realistic tokens, no real subdomains or customer names, no
production-mirroring secret lengths. `tests/contract-http.test.ts` enforces
this mechanically for every string leaf.

One golden value is deliberately NOT here: `BROKER_START_GOLDEN` in
`../broker-start.ts`, a computed HMAC signature, which no obviously-fake rule
can hold. It sits outside these rules rather than satisfying them, and its
comment says so.

| Fixture | Shape (`http.ts`/`shapes.ts`) | Serializer (generator) | Parser (pair side) |
|---|---|---|---|
| `usage-flush-request.json` | `UsageFlushRequest` | engine `src/core/managed-hook.ts` `flush()` — captured in `src/core/managed-hook.test.ts` | control plane (pair test in the private repo) |
| `usage-flush-request.grouped.json` | `UsageFlushRequest` (reports carrying `run_group_id`) | engine `src/core/managed-hook.ts` `flush()` — captured in `src/core/managed-hook.test.ts` | control plane (pair test in the private repo) |
| `setup-pot-flush-request.json` | `SetupPotFlushRequest` (POST `…/setup-pot`) | engine `src/core/managed-hook.ts` `flushPot()` — captured in `src/core/managed-hook.test.ts` | control plane (pair test in the private repo) |
| `setup-pot-flush-response.json` | `SetupPotFlushResponse` | control plane (pair test in the private repo) | engine `managed-hook.ts` `flushPot()` — driven in `src/core/managed-hook.test.ts` |
| `usage-flush-response.json` | `UsageFlushResponse` | control plane (pair test in the private repo) | engine `managed-hook.ts` `flush()` — driven in `src/core/managed-hook.test.ts` |
| `usage-status-request-headers.json` | `UsageStatusRequestHeaders` (a key from the environment, 64 characters) | engine `src/core/vault-key-source.ts` `keyDeliveryHeaders()`, sent by `managed-hook.ts` `syncStatus()` — captured in `src/core/vault-key-source.test.ts` | control plane (pair test in the private repo) |
| `usage-status-request-headers.none.json` | `UsageStatusRequestHeaders` (no key: no length header) | same serializer — captured in `src/core/vault-key-source.test.ts` | control plane (pair test in the private repo) |
| `usage-status-response.managed.json` | `UsageStatusResponse` | control plane (pair test in the private repo) | engine `managed-hook.ts` `syncStatus()` — driven in `src/core/managed-hook.test.ts` |
| `usage-status-response.hosted.json` | `UsageStatusResponse` | control plane, non-managed branch (pair test in the private repo) | engine `managed-hook.ts` `syncStatus()` |
| `usage-status-response.comp.json` | `UsageStatusResponse` (comp account: metered balance, `spend_gate: none`) | control plane, comp branch (pair test in the private repo) | engine `managed-hook.ts` `syncStatus()` — driven in `src/core/managed-hook.test.ts` (clears the mirror) |
| `usage-summary-response.managed.json` | `UsageSummaryResponse` | control plane (pair test in the private repo) | engine `src/core/managed-usage-summary.ts` — driven in its test |
| `usage-summary-response.managed.plan-switch.json` | `UsageSummaryResponse` | control plane, rest of a period after a mid-period upgrade (pair test in the private repo) | engine `src/core/managed-usage-summary.ts` — driven in its test |
| `usage-summary-response.not-managed.json` | `UsageSummaryResponse` | control plane, non-managed branch (pair test in the private repo) | engine `src/core/managed-usage-summary.ts` |
| `health-body.json` | `HealthBody` | engine `src/server/http-api.ts` `_collectHealthMetrics()` — shape-verified in `src/server/http-api.test.ts` | control plane (pair test in the private repo) |
| `health-body.with-sha.json` | `HealthBody` (non-null `build_sha` variant) | same serializer, `BUILD_SHA` build-arg set | control plane (pair test in the private repo) |
| `magic-link-verify-request.json` | `MagicLinkVerifyRequest` | HAND-WRITTEN, not captured — `decideMagicLinkOutcome()` rejects tokens under 100 chars, so it cannot emit an obviously-fake one; the emitted KEY SET is pinned in its test instead | control plane (pair test in the private repo) |
| `auth-login-success.mandate.json` | `AuthLoginSuccessBody` (mandate login) | control plane `/internal/auth/verify`, `/verify-magic` (pair test in the private repo) | web-ui `readLoginPrincipal()` — driven in `packages/web-ui/src/lib/server/auth.test.ts` |
| `mandate-renew-request.json` | `MandateRenewRequest` | web-ui `renewMandateSession()` — the emitted body is pinned in `packages/web-ui/src/lib/server/mandate-renew.test.ts` | control plane (pair test in the private repo) |
| `oauth-claim-response.json` | `OAuthClaimResponse` | control plane (pair test in the private repo) | engine `src/integrations/google/google-auth.ts` `setTokens()` — driven in its test, incl. drop-a-field probes |
| `store-erasure-files-status.json` | `StoreErasureFilesStatus` (GET `/api/admin/store-erasure/files`) | engine `src/core/containment-erasure.ts` `storeErasureFilesStatus()` through its route — captured in `src/server/flat-files-routes.test.ts` | control plane (pair test in the private repo) |
| `model-profile.json` | `shapes.ts` `ModelProfile` | control plane config generator (pair test in the private repo); guarded here by `isModelProfile` in `tests/contract-http.test.ts` | engine `src/core/config.ts` via `isModelProfile` |
| `chat-run-conflict.turn-in-progress.json` | `ChatRunConflictBody` (`turn_in_progress` with the run to attach to; `error` is a stand-in, copy is not contract) | engine `src/server/http-api.ts` `chatTurnConflict()` through `buildClientErrorBody()`, as `errorResponse` sends it — captured in `src/server/chat-turn-key.test.ts` | web-ui chat store (browser) |
| `chat-run-conflict.turn-in-progress.reserved.json` | `ChatRunConflictBody` (`turn_in_progress` still being prepared: `retryAfterMs`, no run id) | same serializer — captured in `src/server/chat-turn-key.test.ts` | web-ui chat store (browser) |
| `chat-run-conflict.turn-already-ran.json` | `ChatRunConflictBody` (`turn_already_ran`: no id, nothing started) | same serializer — captured in `src/server/chat-turn-key.test.ts` | web-ui chat store (browser) |
| `chat-run-conflict.turn-unknown.json` | `ChatRunConflictBody` (`turn_unknown`, sent with 503: whether the turn ran could not be read; `retryAfterMs`, nothing started) | same serializer — captured in `src/server/chat-turn-key.test.ts` | web-ui chat store (browser) |
| `chat-run-conflict.turn-stopped.json` | `ChatRunConflictBody` (`turn_stopped`: stopped while it was being prepared; no id, nothing started) | same serializer — captured in `src/server/chat-turn-key.test.ts` | web-ui chat store (browser) |
