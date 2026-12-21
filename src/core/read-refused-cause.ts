import { createHash } from 'node:crypto';
import { STEP_READ_REFUSED_ERROR } from '../types/orchestration.js';
import type { TriggerRecord } from '../types/pipeline.js';
import { isRefusedRead, type OriginRefusal } from './origin-notices.js';
import { stampSubject } from './plan-stamp.js';
import { normalizeHostTarget } from './send-target.js';

/** How many hosts the cause names; the rest are counted. Outside content can choose them. */
const HOSTS_MAX = 10;
const DIGEST = /^[0-9a-f]{64}$/;

/** What the Triggers view reads of the cause: where the pages were that the last run did not read. */
export interface ReadRefusedReason {
  readonly kind: 'read_refused';
  /** Sorted, each once, at most {@link HOSTS_MAX}, as `normalizeHostTarget` writes a host. */
  readonly hosts: readonly string[];
  /** How many more there were; absent when all are named. */
  readonly more?: number;
}

/** The cause as stored with a workflow run that was refused a page. */
interface ReadRefusedCause extends ReadRefusedReason {
  /** Digest of what the run was refused and of the plan, stamp, workflow and person it ran for. Only
   *  where that is all it has to say (`readRefusedCause`): the next run that ends the same way is not
   *  told again. Read by {@link readRefusedRepeats} alone; it never leaves the engine. */
  readonly repeat?: string;
}
export type { ReadRefusedCause };

interface EndedRun {
  readonly originRefusals?: readonly OriginRefusal[] | undefined;
  readonly error?: string | undefined;
  readonly stepErrors?: ReadonlyArray<{ readonly error?: string | undefined }> | undefined;
}

const isHost = (h: unknown): h is string => typeof h === 'string' && h.length <= 253 && normalizeHostTarget(`https://${h}`)?.value === h;

function readOrNull(read: () => string | null): string | null {
  try { return read(); } catch { return null; }
}

/** Whether pages it was refused are all a run failed on: no step failed for another reason, nor
 *  the run itself (its budget, say). */
export function failedOnlyOnRefusedReads(run: EndedRun): boolean {
  const errors = [run.error, ...(run.stepErrors ?? []).map((s) => s.error)].filter((e) => e !== undefined && e !== '');
  return errors.length > 0 && errors.every((e) => e === STEP_READ_REFUSED_ERROR);
}

/**
 * The cause of a workflow run that was refused a page, or null when it was refused none.
 * `at.otherLines`: what else the run has to say (a refused send, a write note). `at.workflow`: the
 * digest of the workflow's steps, null where it cannot be read. With either, or with a host the
 * cause does not name, nothing says the next run ends the same way, and each one is told.
 */
export function readRefusedCause(task: TriggerRecord, run: EndedRun, at: { readonly otherLines: readonly string[]; readonly workflow: () => string | null; readonly runFor: string }): ReadRefusedCause | null {
  const reads = (run.originRefusals ?? []).filter(isRefusedRead);
  if (reads.length === 0) return null;
  const all = [...new Set(reads.flatMap((r) => r.targets.values))].sort();
  const hosts = all.filter(isHost).slice(0, HOSTS_MAX);
  const more = all.length - hosts.length;
  const workflow = more === 0 && at.otherLines.length === 0 && failedOnlyOnRefusedReads(run) ? readOrNull(at.workflow) : null;
  return {
    kind: 'read_refused', hosts,
    ...(more > 0 ? { more } : {}),
    ...(workflow !== null ? { repeat: createHash('sha256').update(JSON.stringify(['read-refused-v1', hosts, stampSubject(task, workflow), task.confirmed_at ?? null, at.runFor])).digest('hex') } : {}),
  };
}

/** The stored cause read back, or null for anything {@link readRefusedCause} does not write. */
function parse(value: unknown): ReadRefusedCause | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { kind, hosts, more, repeat, ...rest } = value as Record<string, unknown>;
  if (kind !== 'read_refused' || Object.keys(rest).length > 0) return null;
  if (!Array.isArray(hosts) || hosts.length > HOSTS_MAX || !hosts.every(isHost)) return null;
  if (hosts.some((h, i) => i > 0 && hosts[i - 1]! >= h)) return null;
  if (more !== undefined && (typeof more !== 'number' || !Number.isSafeInteger(more) || more < 1)) return null;
  if (more === undefined && hosts.length === 0) return null;
  if (repeat !== undefined && (typeof repeat !== 'string' || !DIGEST.test(repeat))) return null;
  return { kind, hosts, ...(more !== undefined ? { more } : {}), ...(repeat !== undefined ? { repeat } : {}) };
}

/** The stored cause as the Triggers view reads it: without the digest runs are compared by. */
export function parseReadRefusedReason(value: unknown): ReadRefusedReason | null {
  const cause = parse(value);
  return cause === null ? null : { kind: cause.kind, hosts: cause.hosts, ...(cause.more !== undefined ? { more: cause.more } : {}) };
}

/**
 * Whether a run ends exactly as the plan's last one did and the owner was told of that: refused the
 * same pages, with nothing else to say, and the plan, its stamp and its workflow as they were. It is
 * recorded, and not told again. Told means a report the owner's devices took or a chat that holds it:
 * a report starts by writing both fields anew, so they are the last report's, and a run between that
 * report and this one was either silent for the same reason or changed the stored cause.
 */
export function readRefusedRepeats(last: Pick<TriggerRecord, 'last_run_status' | 'last_run_cause' | 'last_escalation_outcome' | 'last_escalation_chat'>, now: ReadRefusedCause): boolean {
  if (now.repeat === undefined || last.last_run_status !== 'failed' || last.last_run_cause === undefined) return false;
  if (last.last_escalation_outcome !== 'delivered' && last.last_escalation_chat?.kind !== 'alert') return false;
  try {
    return parse(JSON.parse(last.last_run_cause))?.repeat === now.repeat;
  } catch {
    return false;
  }
}
