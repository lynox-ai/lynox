/**
 * Tells the owner of a store connection's erasure that failed, without their opening anything.
 *
 * Two pushes, to the owner's devices only, with no value in them (no store name, no id), so a lock
 * screen shows nothing of the store:
 * - when an erasure ends failed and keeps its mark ({@link erasureFailedNotice}); an erasure whose
 *   settings could not be read never gets here, it is a record, not a run that ends. One erasure
 *   pushes at most once a day ({@link ERASURE_FAILED_NOTICE_GAP_MS}); a push that found no channel
 *   is tried again a minute later, up to ten times, while the erasure is still failed, and no other
 *   push for that erasure goes out meanwhile;
 * - on an instance the hosting provisioned, from five days before the last local backup goes at its
 *   age limit while such an erasure holds the fresh one back ({@link lastBackupNotice}). The hourly
 *   backup check asks; this sends once per day the backup goes, and asks again before it sends that
 *   the erasure is still failed and the backup still there. Which days were sent lives in the engine
 *   process: a restart inside the five days sends it once more.
 *
 * Both name the chat as the way on, where the owner starts the erasure again (`api_setup`
 * `retry_erasure`). A push without an `itemId` or `threadId` opens `/`, the chat.
 *
 * The sentences follow {@link noticeLanguage}. Never throws, never waits.
 */
import { summarizeDelivery, type NotificationMessage, type NotificationRouter, type NotifyReport } from './notification-router.js';
import { noticeLanguage, type NoticeLanguage } from './notice-language.js';
import { runOutsideGroup } from './run-group.js';

/**
 * At most one push per erasure in this many milliseconds. A retry that ends failed at once (a
 * profile whose delete is refused fails without waiting) would otherwise push again at every
 * retry, and the chat can retry in a loop.
 */
export const ERASURE_FAILED_NOTICE_GAP_MS = 24 * 60 * 60_000;
/** How long a push that found no channel waits before it is tried again (the boot registers the push channel after the erasure resumes). */
export const ERASURE_FAILED_NOTICE_RETRY_MS = 60_000;
/** How often such a push is tried again before it is dropped. */
export const ERASURE_FAILED_NOTICE_RETRIES = 10;

/** A push for the owner's devices: the side it is for is part of its type. */
type OwnerNotice = NotificationMessage & { readonly audience: 'owner' };

// owner text: push when a store connection's erasure failed and stopped.
const FAILED_BODY: Readonly<Record<NoticeLanguage, string>> = {
  de: 'Die Löschung von Shop-Daten auf dieser Instanz ist gescheitert und steht still. Bitte lynox im Chat, sie neu zu starten.',
  en: 'The erasure of store data on this instance failed and has stopped. Ask lynox in the chat to start it again.',
};

// owner text: push from five days before the last local backup goes while a failed erasure holds the fresh one back.
function lastBackupBody(language: NoticeLanguage, goesAt: Date): string {
  const day = goesAt.toISOString().slice(0, 10);
  return language === 'de'
    ? `Am ${day} löscht lynox die letzte lokale Sicherung dieser Instanz. Die Löschung von Shop-Daten steht still, darum macht lynox keine neue. Bitte lynox im Chat, sie neu zu starten.`
    : `On ${day}, lynox deletes this instance's last local backup. The erasure of store data has stopped, so lynox makes no new one. Ask lynox in the chat to start it again.`;
}

/** The push for an erasure that ended failed, in the instance's language. */
export function erasureFailedNotice(language: NoticeLanguage): OwnerNotice {
  return { title: 'lynox', body: FAILED_BODY[language], priority: 'high', taskId: 'lynox-store-erasure-failed', audience: 'owner' };
}

/** The push for the last local backup that goes on `goesAt`, in the instance's language. */
export function lastBackupNotice(language: NoticeLanguage, goesAt: Date): OwnerNotice {
  return { title: 'lynox', body: lastBackupBody(language, goesAt), priority: 'high', taskId: 'lynox-store-erasure-last-backup', audience: 'owner' };
}

export interface ErasureNotifierDeps {
  readonly router: Pick<NotificationRouter, 'notify'>;
  /** The instance's configured language, read per push; see {@link noticeLanguage}. */
  readonly language?: (() => string | undefined) | undefined;
  /** Whether the hosting provisioned this instance; only there are backups bound. */
  readonly provisioned: () => boolean;
  /** Whether an erasure still holds its mark after it ended failed; asked again before the backup push. */
  readonly failedOpen: () => boolean;
  /** The day the last local backup goes, asked again before the backup push; null when none is left or it cannot be read. */
  readonly lastGoesAt: () => Date | null;
  /** Whether the erasure `id` still keeps its mark after it ended failed; asked again before a push that found no channel is tried again. */
  readonly stillFailed: (id: string) => boolean;
  readonly now?: (() => Date) | undefined;
  /** A clock that does not step back, for the gap between two pushes of one erasure; `performance.now` by default. */
  readonly ticks?: (() => number) | undefined;
  /** Schedules a push tried again; an unref'd `setTimeout` outside any run's group by default. */
  readonly schedule?: ((run: () => void, delayMs: number) => void) | undefined;
}

export interface ErasureNotifier {
  /** The erasure `id` just ended failed and keeps its mark. */
  failed(id: string): void;
  /** The hourly backup check found the last local backup going on `goesAt` while an erasure holds the fresh one back. */
  lastBackupGoes(goesAt: Date): void;
}

export function createErasureNotifier(deps: ErasureNotifierDeps): ErasureNotifier {
  const now = deps.now ?? (() => new Date());
  // The days a backup push went out for, so the hourly check sends it once per day the backup goes.
  const sent = new Set<string>();
  const ticks = deps.ticks ?? (() => performance.now());
  const schedule = deps.schedule ?? ((run: () => void, delayMs: number) => {
    // run-group-starter: a push tried again belongs to no run.
    runOutsideGroup(() => setTimeout(run, delayMs)).unref();
  });
  // When each erasure's failed push last reached a channel (or is on its way to one), so one
  // erasure pushes once per gap. A push that found no channel does not count.
  const failedAt = new Map<string, number>();
  // The erasures whose push waits for a channel: one chain each, and no other push meanwhile.
  const pending = new Set<string>();
  const notify = (msg: OwnerNotice, reached?: (report: NotifyReport) => void): void => {
    try {
      void deps.router.notify(msg).then((report) => { reached?.(report); }, () => {
        // The router reports a failed channel itself; nothing here can do more.
      });
    } catch { /* a push must not end the caller's work */ }
  };
  const language = (): NoticeLanguage => noticeLanguage(deps.language?.(), deps.provisioned());
  const sendFailed = (id: string, left: number): void => {
    try {
      if (!deps.stillFailed(id)) return;
      failedAt.set(id, ticks());
      notify(erasureFailedNotice(language()), (report) => {
        // No channel yet: the boot resumes an erasure before it registers the push channel.
        if (summarizeDelivery(report) !== 'no_channel') return;
        // Reached no one: it does not hold the next push back.
        failedAt.delete(id);
        if (left > 0) {
          schedule(() => { pending.delete(id); sendFailed(id, left - 1); }, ERASURE_FAILED_NOTICE_RETRY_MS);
          pending.add(id);
        }
      });
    } catch { /* a push must not end the caller's work */ }
  };
  return {
    failed(id: string): void {
      if (pending.has(id)) return;
      const last = failedAt.get(id);
      if (last !== undefined && ticks() - last < ERASURE_FAILED_NOTICE_GAP_MS) return;
      sendFailed(id, ERASURE_FAILED_NOTICE_RETRIES);
    },
    lastBackupGoes(goesAt: Date): void {
      try {
        if (!deps.provisioned()) return;
        if (sent.has(goesAt.toISOString().slice(0, 10))) return;
        // Asked again as it goes out: an erasure started again since, or a backup gone, says nothing.
        if (!deps.failedOpen()) return;
        const still = deps.lastGoesAt();
        if (still === null || still.getTime() <= now().getTime()) return;
        sent.add(goesAt.toISOString().slice(0, 10));
        sent.add(still.toISOString().slice(0, 10));
        notify(lastBackupNotice(language(), still));
      } catch { /* a push must not end the backup check */ }
    },
  };
}
