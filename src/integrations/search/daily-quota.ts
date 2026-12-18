/**
 * A per-instance daily bound on searches that spend a key shared by many instances.
 *
 * The count is kept in a small file, so a restart does not reset it: a crash loop or a restart
 * would otherwise reopen the bound. The day is the UTC day. Every way the file cannot be read
 * or written closes the bound for the rest of the call: a search that cannot be counted is not
 * made on the shared key, and the search falls back to the provider behind it.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/** Searches a managed instance may make on the shared Brave key per UTC day. */
export const MANAGED_BRAVE_DAILY_SEARCHES = 100;

interface QuotaState { day: string; count: number }

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

export class DailyQuota {
  #reportedDay: string | null = null;

  constructor(
    private readonly file: string,
    readonly limit: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The state on disk for today; `null` when the file exists but cannot be read as a count. */
  #read(today: string): QuotaState | null {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { day: today, count: 0 } : null;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null) return null;
      const { day, count } = parsed as Record<string, unknown>;
      if (typeof day !== 'string' || typeof count !== 'number' || !Number.isInteger(count) || count < 0) return null;
      return day === today ? { day, count } : { day: today, count: 0 };
    } catch {
      return null;
    }
  }

  /**
   * Take one search from today's bound. True: counted and allowed. False: the bound is reached,
   * or the count cannot be read or written.
   */
  take(): boolean {
    const today = utcDay(this.now());
    const state = this.#read(today);
    if (state === null || state.count >= this.limit) {
      if (this.#reportedDay !== today) {
        this.#reportedDay = today;
        process.stderr.write(state === null
          ? '[lynox] managed search count unreadable; using the fallback search today\n'
          : `[lynox] managed search limit of ${this.limit} reached for today; using the fallback search\n`);
      }
      return false;
    }
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ day: today, count: state.count + 1 }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      return false;
    }
    return true;
  }
}
