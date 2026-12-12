import type { NotRunCause } from './worker-notices.js';

/**
 * Why a trigger's run never started, as stored with the run (`last_run_cause`) for the Triggers
 * view: the cause the owner's notice was written from, in numbers and fixed words only. A cap's
 * amounts and the moment its period starts anew are kept as numbers, so the view says the same
 * sentence in its own language and can leave the moment out once it has passed. Carries no
 * string of its own: what the view words is always a cause this engine could have recorded.
 */
export type StoredNotRunCause =
  | { readonly kind: 'cap'; readonly cap: 'unknown' }
  | { readonly kind: 'cap'; readonly cap: 'daily' | 'monthly'; readonly limitUSD: number; readonly spentUSD: number; readonly own: boolean; readonly resetAtMs: number }
  | { readonly kind: 'too_small'; readonly cap: 'daily' | 'monthly'; readonly limitUSD: number; readonly spentUSD: number; readonly needUSD: number; readonly atLeast: boolean; readonly own: boolean; readonly resetAtMs: number }
  | { readonly kind: 'waiting'; readonly sinceMs: number }
  | { readonly kind: 'hook' }
  | { readonly kind: 'hold' }
  | { readonly kind: 'content'; readonly watch: boolean };

/** A run that never started, with what its sentence depends on about the instance (`NotRunContext`). */
export interface NotRunRunCause {
  readonly kind: 'not_run';
  readonly cause: StoredNotRunCause;
  /** The control plane supplies the model key. */
  readonly managed: boolean;
  /** No control plane at all. */
  readonly selfHosted: boolean;
}

/**
 * The cause to store for a run that never started. `resetAt` is when a cap's period starts anew
 * (`capResetAt`); a cap that cannot be checked, or a reference without its amounts, is stored as
 * unknown, as the notice then says.
 */
export function storedNotRunCause(cause: NotRunCause, ctx: { readonly managed: boolean; readonly selfHosted: boolean; readonly watch: boolean; readonly resetAt: (cap: 'daily' | 'monthly') => Date }): NotRunRunCause {
  const stored = ((): StoredNotRunCause => {
    switch (cause.kind) {
      case 'cap': {
        const ref = cause.ref;
        if (ref.cap === 'unknown' || ref.limitUSD === undefined || ref.spentUSD === undefined) return { kind: 'cap', cap: 'unknown' };
        return { kind: 'cap', cap: ref.cap, limitUSD: ref.limitUSD, spentUSD: ref.spentUSD, own: ref.own === true, resetAtMs: ctx.resetAt(ref.cap).getTime() };
      }
      case 'too_small':
        return { kind: 'too_small', cap: cause.cap, limitUSD: cause.limitUSD, spentUSD: cause.spentUSD, needUSD: cause.needUSD, atLeast: cause.atLeast, own: cause.own === true, resetAtMs: ctx.resetAt(cause.cap).getTime() };
      case 'waiting': return { kind: 'waiting', sinceMs: cause.since.getTime() };
      case 'hook': return { kind: 'hook' };
      case 'hold': return { kind: 'hold' };
      case 'content': return { kind: 'content', watch: ctx.watch };
    }
  })();
  return { kind: 'not_run', cause: stored, managed: ctx.managed, selfHosted: ctx.selfHosted };
}

/** The largest amount and the latest moment a stored cause may carry; one past these is no cause lynox wrote. */
const MAX_USD = 10_000_000;
const MAX_MS = 8_640_000_000_000_000;

function boundedAmount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_USD ? value : null;
}

function boundedMoment(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_MS ? value : null;
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

function capName(value: unknown): 'daily' | 'monthly' | null {
  return value === 'daily' || value === 'monthly' ? value : null;
}

/**
 * A stored cause read back, or null when it is not one lynox writes: an unknown kind, a key more
 * or less than its kind has, a value of the wrong type or outside its range. Nothing is passed
 * through as stored.
 */
export function parseStoredNotRunCause(value: unknown): StoredNotRunCause | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  switch (v['kind']) {
    case 'cap': {
      if (v['cap'] === 'unknown') return exactKeys(v, ['kind', 'cap']) ? { kind: 'cap', cap: 'unknown' } : null;
      const cap = capName(v['cap']);
      const limitUSD = boundedAmount(v['limitUSD']);
      const spentUSD = boundedAmount(v['spentUSD']);
      const resetAtMs = boundedMoment(v['resetAtMs']);
      if (cap === null || limitUSD === null || spentUSD === null || resetAtMs === null || typeof v['own'] !== 'boolean') return null;
      return exactKeys(v, ['kind', 'cap', 'limitUSD', 'spentUSD', 'own', 'resetAtMs']) ? { kind: 'cap', cap, limitUSD, spentUSD, own: v['own'], resetAtMs } : null;
    }
    case 'too_small': {
      const cap = capName(v['cap']);
      const limitUSD = boundedAmount(v['limitUSD']);
      const spentUSD = boundedAmount(v['spentUSD']);
      const needUSD = boundedAmount(v['needUSD']);
      const resetAtMs = boundedMoment(v['resetAtMs']);
      if (cap === null || limitUSD === null || spentUSD === null || needUSD === null || resetAtMs === null || typeof v['atLeast'] !== 'boolean' || typeof v['own'] !== 'boolean') return null;
      return exactKeys(v, ['kind', 'cap', 'limitUSD', 'spentUSD', 'needUSD', 'atLeast', 'own', 'resetAtMs'])
        ? { kind: 'too_small', cap, limitUSD, spentUSD, needUSD, atLeast: v['atLeast'], own: v['own'], resetAtMs }
        : null;
    }
    case 'waiting': {
      const sinceMs = boundedMoment(v['sinceMs']);
      return sinceMs !== null && exactKeys(v, ['kind', 'sinceMs']) ? { kind: 'waiting', sinceMs } : null;
    }
    case 'hook': return exactKeys(v, ['kind']) ? { kind: 'hook' } : null;
    case 'hold': return exactKeys(v, ['kind']) ? { kind: 'hold' } : null;
    case 'content': return typeof v['watch'] === 'boolean' && exactKeys(v, ['kind', 'watch']) ? { kind: 'content', watch: v['watch'] } : null;
    default: return null;
  }
}
