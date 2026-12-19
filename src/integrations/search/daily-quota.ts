/**
 * A per-instance daily bound on searches that spend a key shared by many instances.
 *
 * The count is kept in a small file, so a restart does not reset it: a crash loop or a restart
 * would otherwise reopen the bound. The day is the UTC day. A search that cannot be counted is
 * not made on the shared key: when the file cannot be read as a count, it is set to today's
 * full count, which closes the bound for the rest of the day and opens it again on the next.
 */
import { readFileSync } from 'node:fs';
import { writeFileAtomicSync } from '../../core/atomic-write.js';

/** Searches a managed instance may make on the shared Brave key per UTC day. */
export const MANAGED_BRAVE_DAILY_SEARCHES = 100;

/** `ok`: counted and allowed. `limit`: today's bound is reached. `unavailable`: the count could not be read or written. */
export type QuotaAnswer = 'ok' | 'limit' | 'unavailable';

interface QuotaState { day: string; count: number }

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

const NOTICE: Record<Exclude<QuotaAnswer, 'ok'>, (limit: number) => string> = {
  limit: (limit) => `[lynox] managed search limit of ${String(limit)} reached for today; using the fallback search\n`,
  unavailable: () => '[lynox] managed search count unavailable; using the fallback search for the rest of today\n',
};

export class DailyQuota {
  readonly #reported = new Set<string>();

  constructor(
    private readonly file: string,
    readonly limit: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Today's count on disk; `null` when the file exists but cannot be read as a count. */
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

  #write(day: string, count: number): boolean {
    try {
      writeFileAtomicSync(this.file, JSON.stringify({ day, count }));
      return true;
    } catch {
      return false;
    }
  }

  #refuse(answer: Exclude<QuotaAnswer, 'ok'>, today: string): QuotaAnswer {
    const key = `${today}:${answer}`;
    if (!this.#reported.has(key)) {
      this.#reported.add(key);
      process.stderr.write(NOTICE[answer](this.limit));
    }
    return answer;
  }

  /** Take one search from today's bound. */
  take(): QuotaAnswer {
    const today = utcDay(this.now());
    const state = this.#read(today);
    if (state === null) {
      // Closed for today, open again tomorrow: an unreadable count never shuts the key off for good.
      this.#write(today, this.limit);
      return this.#refuse('unavailable', today);
    }
    if (state.count >= this.limit) return this.#refuse('limit', today);
    if (!this.#write(today, state.count + 1)) return this.#refuse('unavailable', today);
    return 'ok';
  }
}
