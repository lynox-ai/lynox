/**
 * Which capability contracts the engine itself vouched for in this process, and for what.
 *
 * A contract's `origin` is a stored field: anything that builds an object can write `'reviewed'`
 * into it, so the field says how a contract claims it came to be, never that it did. The grants
 * that rest on a person's acceptance or on the engine's own fixed reads ask this module instead.
 * It holds a brand per contract object, in a map no other module can reach, and only the issuers
 * below put one there, each after checking what the brand stands for:
 *
 * - `workflow`: a saved workflow's grant whose stamp was checked against the engine's own
 *   schedule, grant record and keyed hash (`saved-workflow-runner.ts`);
 * - `bulk`: a bulk run whose stored contract the ledger read back from an approved row and whose
 *   approval checksum it recomputed (`bulk-ledger.ts`);
 * - `engine_read`: a bulk run's stored contract with every write verb taken out, which carries
 *   only the reads the engine builds for that run (`bulk-ledger.ts`);
 * - `catalog_read`: the contract a chat's catalog page is read with, built inside the guard
 *   from the store host alone (`permission-guard.ts`);
 * - `webhook_subscription`: the contract the instance creates, lists or deletes one of its own
 *   webhook subscriptions with, built inside the guard from the store host and the instance's
 *   own callback address (`permission-guard.ts`).
 *
 * A brand sits on one object. A copy of it (a spread, JSON, `structuredClone`) carries none and is
 * refused wherever a brand is asked for, which fails closed. Every branded contract is a deep
 * frozen copy, so nothing can widen its hosts, paths, methods or targets after it was checked.
 * Which files may call each issuer is pinned by a source scan in `contract-proof.test.ts`.
 */
import type { CapabilityContract } from '../types/capability-contract.js';

/** What a brand stands for. A person accepted `workflow` and `bulk`; the engine built the requests of the others. */
export type ContractBrand =
  | { readonly kind: 'workflow'; readonly grantId: string }
  | { readonly kind: 'bulk'; readonly runId: string }
  | { readonly kind: 'engine_read'; readonly runId: string }
  | { readonly kind: 'catalog_read' }
  | { readonly kind: 'webhook_subscription' };

const BRANDS = new WeakMap<CapabilityContract, ContractBrand>();

/**
 * A deep frozen copy of a contract: every array and object in it is copied and frozen, its own
 * symbol keys (the grant ID, the after-content mark) included. Nested values are copied rather
 * than frozen in place, because a stored workflow's contract shares its lists with the pipeline
 * cache, which must stay the caller's own. Each key is defined as an own property, so a key named
 * `__proto__` (which `JSON.parse` yields) stays a key rather than setting the prototype; anything
 * that is not an array or a plain object throws, since a contract is JSON-shaped and a class
 * instance would come out as an empty object that means something else.
 */
function frozenCopy<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map((v: unknown) => frozenCopy(v))) as T;
  if (value === null || typeof value !== 'object') return value;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error('a contract holds only lists, plain objects and plain values');
  const out: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    Object.defineProperty(out, key, {
      value: frozenCopy((value as Record<PropertyKey, unknown>)[key]), enumerable: true, writable: false, configurable: false,
    });
  }
  return Object.freeze(out) as T;
}

function issue(contract: CapabilityContract, brand: ContractBrand): CapabilityContract {
  const copy = frozenCopy(contract);
  BRANDS.set(copy, Object.freeze(brand));
  return copy;
}

/** A workflow's contract after its stamp was checked against the engine's own records. */
export function issueWorkflowBrand(contract: CapabilityContract, grantId: string): CapabilityContract {
  return issue(contract, { kind: 'workflow', grantId });
}

/** An approved bulk run's stored contract, read back from its row after the checksum held. */
export function issueApprovedRunBrand(contract: CapabilityContract, runId: string): CapabilityContract {
  return issue(contract, { kind: 'bulk', runId });
}

/** A bulk run's stored contract with no write verb left: the run's reads only. */
export function issueEngineReadBrand(contract: CapabilityContract, runId: string): CapabilityContract {
  return issue(contract, { kind: 'engine_read', runId });
}

/** The contract a chat's catalog page is read with, built by the guard from the store host. */
export function issueCatalogReadBrand(contract: CapabilityContract): CapabilityContract {
  return issue(contract, { kind: 'catalog_read' });
}

/** The contract a webhook subscription is created, listed or deleted with, built by the guard. */
export function issueWebhookSubscriptionBrand(contract: CapabilityContract): CapabilityContract {
  return issue(contract, { kind: 'webhook_subscription' });
}

/**
 * Carries the brand of `from` onto `to`, a grant's copy the guard just made of it (a list query,
 * a Shopify read or apply). Only a frozen copy that holds exactly the source's keys, each with the
 * very same value, takes it: the guard's copies are `Object.freeze({ ...contract })`, which share
 * the source's frozen lists, so a copy with another list, another field or a key of its own was
 * not made from it. A source without a brand gives none, so a grant minted on it is refused
 * wherever a brand is asked for.
 */
export function inheritBrand(from: CapabilityContract, to: CapabilityContract): void {
  const brand = BRANDS.get(from);
  if (brand === undefined || !Object.isFrozen(to)) return;
  const fromKeys = Reflect.ownKeys(from);
  const toKeys = Reflect.ownKeys(to);
  if (fromKeys.length !== toKeys.length) return;
  for (const key of fromKeys) {
    if (!Object.prototype.hasOwnProperty.call(to, key)) return;
    if ((to as unknown as Record<PropertyKey, unknown>)[key] !== (from as unknown as Record<PropertyKey, unknown>)[key]) return;
  }
  BRANDS.set(to, brand);
}

/** The brand this exact object carries, or undefined. */
export function brandOf(contract: CapabilityContract | undefined): ContractBrand | undefined {
  return contract === undefined ? undefined : BRANDS.get(contract);
}

/** Whether a person accepted this contract: a checked workflow grant or an approved bulk run. */
export function isHumanAccepted(contract: CapabilityContract | undefined): boolean {
  const kind = brandOf(contract)?.kind;
  return kind === 'workflow' || kind === 'bulk';
}

/**
 * Whether the stricter rules of a reviewed grant apply to a request under this contract (the
 * reviewable URL, the header allowlist): when its field says reviewed, and when it carries a brand,
 * so a branded contract can never skip them by what its field says.
 */
export function followsReviewedRules(contract: CapabilityContract | undefined): contract is CapabilityContract {
  return contract !== undefined && (contract.origin === 'reviewed' || BRANDS.has(contract));
}

/**
 * A stored contract read back, or null unless its four lists are lists, the shape a bulk run's
 * contract is written with.
 */
export function parseStoredContract(json: string | null): CapabilityContract | null {
  if (json === null) return null;
  try {
    const c = JSON.parse(json) as Partial<CapabilityContract>;
    if (!Array.isArray(c.grantedTools) || !Array.isArray(c.httpMethods) || !Array.isArray(c.hostPatterns) || !Array.isArray(c.pathPatterns)) return null;
    return c as CapabilityContract;
  } catch {
    return null;
  }
}
