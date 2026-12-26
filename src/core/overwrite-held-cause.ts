import { COLLECTION_NAME_RE } from './data-store.js';
import type { OverwriteTally } from '../types/index.js';

/** How many tables the cause names; the rest are counted. */
const TABLES_MAX = 10;

/** The cause stored with a run that held an overwrite of existing table rows because no one could be
 *  asked: in which tables, and how many existing rows it would have overwritten. */
export interface OverwriteHeldReason {
  readonly kind: 'overwrite_held';
  /** Sorted, each once, at most {@link TABLES_MAX}. */
  readonly tables: readonly string[];
  /** How many more tables there were; absent when all are named. */
  readonly more?: number;
  /** The existing rows the held calls would have overwritten, summed. */
  readonly rows: number;
  /** Set when the held overwrite is all that kept the run from its work; absent when it also failed. */
  readonly only?: true;
  /** Set for the owner's run, in which lynox asks in the chat; absent otherwise. */
  readonly asks?: true;
}

/** The cause of a run whose tally holds calls it held, or null when it held none. `only` and `asks`
 *  are stored only when true; `asks` not when a call was held for what the owner could not be shown,
 *  which the chat holds the same way. */
export function overwriteHeldCause(tally: OverwriteTally | undefined, at: { readonly only?: boolean; readonly asks?: boolean } = {}): OverwriteHeldReason | null {
  const held = tally?.held ?? [];
  if (held.length === 0) return null;
  const all = [...new Set(held.map((h) => h.table))].sort();
  const tables = all.filter((t) => COLLECTION_NAME_RE.test(t)).slice(0, TABLES_MAX);
  const more = all.length - tables.length;
  const rows = held.reduce((s, h) => s + h.rows, 0);
  return { kind: 'overwrite_held', tables, ...(more > 0 ? { more } : {}), rows, ...(at.only === true ? { only: true as const } : {}), ...(at.asks === true && held.every((h) => h.unshowable !== true) ? { asks: true as const } : {}) };
}

/** The stored cause read back, or null for anything {@link overwriteHeldCause} does not write. */
export function parseOverwriteHeldReason(value: unknown): OverwriteHeldReason | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { kind, tables, more, rows, only, asks, ...rest } = value as Record<string, unknown>;
  if (kind !== 'overwrite_held' || Object.keys(rest).length > 0) return null;
  if ((only !== undefined && only !== true) || (asks !== undefined && asks !== true)) return null;
  if (!Array.isArray(tables) || tables.length > TABLES_MAX || !tables.every((t) => typeof t === 'string' && COLLECTION_NAME_RE.test(t))) return null;
  if (tables.some((t, i) => i > 0 && tables[i - 1]! >= t)) return null;
  if (more !== undefined && (typeof more !== 'number' || !Number.isSafeInteger(more) || more < 1)) return null;
  if (more === undefined && tables.length === 0) return null;
  if (typeof rows !== 'number' || !Number.isSafeInteger(rows) || rows < 1) return null;
  return { kind, tables, ...(more !== undefined ? { more } : {}), rows, ...(only === true ? { only } : {}), ...(asks === true ? { asks } : {}) };
}
