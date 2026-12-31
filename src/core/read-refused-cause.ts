import { isRefusedRead, type OriginRefusal } from './origin-notices.js';
import { normalizeHostTarget } from './send-target.js';

/** How many hosts the cause names; the rest are counted. Outside content can choose them. */
const HOSTS_MAX = 10;

/** The cause stored with a workflow run that was refused a page: where the pages were it did not read. */
export interface ReadRefusedReason {
  readonly kind: 'read_refused';
  /** Sorted, each once, at most {@link HOSTS_MAX}, as `normalizeHostTarget` writes a host. */
  readonly hosts: readonly string[];
  /** How many more there were; absent when all are named. */
  readonly more?: number;
  /** Set when the refused page is all that kept the run from its work; absent when it also failed. */
  readonly only?: true;
  /** Set for the owner's run that was not refused its pages without a question to anyone (for a workflow:
   *  one that runs for the owner when started in the chat); absent otherwise. */
  readonly asks?: true;
}

const isHost = (h: unknown): h is string => typeof h === 'string' && h.length <= 253 && normalizeHostTarget(`https://${h}`)?.value === h;

/** The cause of a workflow run that was refused a page, or null when it was refused none. `only` and
 *  `asks` are stored only when true; a cause without them reads as a run that failed and names no
 *  question in the chat. */
export function readRefusedCause(refusals: readonly OriginRefusal[] | undefined, at: { readonly only?: boolean; readonly asks?: boolean } = {}): ReadRefusedReason | null {
  const reads = (refusals ?? []).filter(isRefusedRead);
  if (reads.length === 0) return null;
  const all = [...new Set(reads.flatMap((r) => r.targets.values))].sort();
  const hosts = all.filter(isHost).slice(0, HOSTS_MAX);
  const more = all.length - hosts.length;
  return { kind: 'read_refused', hosts, ...(more > 0 ? { more } : {}), ...(at.only === true ? { only: true as const } : {}), ...(at.asks === true ? { asks: true as const } : {}) };
}

/** Every page the run was refused was refused without a question to anyone (a run for someone the owner
 *  let in): no yes would have let one through. False when it was refused no page. */
export function readsAskedNoOne(refusals: readonly OriginRefusal[] | undefined): boolean {
  const reads = (refusals ?? []).filter(isRefusedRead);
  return reads.length > 0 && reads.every((r) => r.asksNoOne === true);
}

/** Whether the release of saved connections applies to every page the run was refused: each refused read
 *  is one the agent marked `releasable`. `'one'` for a single host, `'many'` for more, null when it does
 *  not apply to every one, or the run was refused no page. */
export function readsReleasable(refusals: readonly OriginRefusal[] | undefined): 'one' | 'many' | null {
  const reads = (refusals ?? []).filter(isRefusedRead);
  if (reads.length === 0 || !reads.every((r) => r.releasable === true)) return null;
  return new Set(reads.flatMap((r) => r.targets.values)).size > 1 ? 'many' : 'one';
}

/** The stored cause read back, or null for anything {@link readRefusedCause} does not write. */
export function parseReadRefusedReason(value: unknown): ReadRefusedReason | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { kind, hosts, more, only, asks, ...rest } = value as Record<string, unknown>;
  if (kind !== 'read_refused' || Object.keys(rest).length > 0) return null;
  if ((only !== undefined && only !== true) || (asks !== undefined && asks !== true)) return null;
  if (!Array.isArray(hosts) || hosts.length > HOSTS_MAX || !hosts.every(isHost)) return null;
  if (hosts.some((h, i) => i > 0 && hosts[i - 1]! >= h)) return null;
  if (more !== undefined && (typeof more !== 'number' || !Number.isSafeInteger(more) || more < 1)) return null;
  if (more === undefined && hosts.length === 0) return null;
  return { kind, hosts, ...(more !== undefined ? { more } : {}), ...(only === true ? { only } : {}), ...(asks === true ? { asks } : {}) };
}
