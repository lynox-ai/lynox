// === Sealed Secrets ===

import type { MemoryScopeRef } from './memory.js';
// Wire contract (CP emits `LYNOX_NETWORK_POLICY`) — SoT in src/contract/vocab.ts.
import type { NetworkPolicy } from '../contract/vocab.js';

/**
 * WHERE a secret may be used. Not to be confused with `VaultScope` in
 * `core/secret-scope.ts`, which is WHICH secrets a given agent may see at all —
 * a different axis with a confusingly similar name.
 */
export type SecretScope = 'http_header' | 'http_body' | 'bash_env' | 'any';

export interface SecretEntry {
  name: string;
  maskedValue: string;
  scope: SecretScope;
  consentedAt?: string | undefined;
  expiresAt?: string | undefined;
}

export interface SecretStoreLike {
  getMasked(name: string): string | null;
  resolve(name: string): string | null;
  listNames(): string[];
  /** Every name with a row in the vault file, including rows written past the store's map
   *  (`SecretStore.listVaultNames`). Optional: a store without a vault has none. */
  listVaultNames?(): string[];
  /** Agent-visible names only (infra secrets excluded) — for discovery + reconciliation. */
  listAgentVisibleNames?(): string[];
  /** Agent-visible stored names that normalize-collide with `requested` (near-identical name reconciliation). */
  findNameMatches?(requested: string): string[];
  containsSecret(text: string): boolean;
  /** Whether a parsed host name holds a stored value as the host is read: compared without case. */
  containsSecretAsHost(host: string): boolean;
  maskSecrets(text: string): string;
  /** Shapes AND known values, computed over the original text. */
  maskAll(text: string, opts?: { includeGeneric?: boolean }): string;
  recordConsent(name: string): void;
  hasConsent(name: string): boolean;
  isExpired(name: string): boolean;
  extractSecretNames(input: unknown): string[];
  resolveSecretRefs(input: unknown): unknown;
  findUnresolvedSecretRefs(input: unknown): string[];
  /**
   * Why `name` came back unresolved, when the store can tell. Optional: a plain
   * store cannot distinguish, and returns nothing. A SCOPED view can — and the
   * difference decides which remedy the agent is given, because "store it with
   * ask_secret" is the wrong instruction for a key that is already stored.
   */
  explainUnresolved?(name: string): 'out-of-scope' | undefined;
  /** Whether `resolve` would hand out a value for `name`, without reading it out and without an
   *  audit event. Optional: a store without it cannot answer, and a caller then assumes nothing. */
  holds?(name: string): boolean;
  /** `hash` of the value stored under `name`, or `''` when nothing is stored: which value it is,
   *  also while `resolve` withholds it, without handing it out. Optional: a store without it (a
   *  scoped view) cannot say. */
  fingerprint?(name: string, hash: (value: string) => string): string;
  /** Whether the value under `name` came from the process environment (`LYNOX_SECRET_*` or a
   *  well-known variable) rather than the vault. A mandate's turn is refused these (PRD
   *  customer-granted-operator-access D1): they are the engine's, not something the setup
   *  stored. */
  isEnvironmentSecret?(name: string): boolean;
  set?(name: string, value: string, scope?: SecretScope, ttlMs?: number): void;
  deleteSecret?(name: string): boolean;
}

// === Pipeline Cost Estimation ===

export interface StepCostEstimate {
  stepId: string;
  model: string;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
}

export interface PipelineCostEstimate {
  steps: StepCostEstimate[];
  totalCostUsd: number;
}

// === Isolation & Tenants (Phase 3) ===

export type IsolationLevel = 'shared' | 'scoped' | 'sandboxed' | 'air-gapped';
export type { NetworkPolicy };
export type HistoryAccess = 'none' | 'own' | 'all';

// === Isolation (shared types — enforcement in lynox-pro) ===
export interface IsolationConfig {
  level: IsolationLevel;
  memoryScopes?: MemoryScopeRef[] | undefined;
  historyAccess?: HistoryAccess | undefined;
  workspaceDir?: string | undefined;
  envVars?: Record<string, string> | undefined;
  networkPolicy?: NetworkPolicy | undefined;
  allowedHosts?: string[] | undefined;
}

// === Changeset Manager ===

export interface ChangesetEntry {
  filePath: string;              // absolute path of the written file
  originalContent: string | null; // null = file didn't exist (new file)
  status: 'added' | 'modified';
}

export interface ChangesetDiff {
  file: string;                  // relative path for display
  absolutePath: string;
  status: 'added' | 'modified';
  diff: string;                  // unified diff text
  compared: boolean;             // false: `diff` holds a note, not a diff (file over the cap, diff unavailable)
  originalContent: string | null;
}

export interface ChangesetResult {
  action: 'accept' | 'rollback' | 'partial';
  acceptedFiles: string[];
  rolledBackFiles: string[];
}
