/**
 * The owner's pushes about a store connection's erasure that failed, word for word, and when they
 * do not go: not on a self-hosted instance for the backup, not once the erasure runs again or the
 * backup is gone, not twice for one day.
 */
import { describe, it, expect } from 'vitest';
import type { NotificationMessage } from './notification-router.js';
import { ERASURE_FAILED_NOTICE_GAP_MS, ERASURE_FAILED_NOTICE_RETRIES, ERASURE_FAILED_NOTICE_RETRY_MS, createErasureNotifier, erasureFailedNotice, lastBackupNotice, type ErasureNotifierDeps } from './erasure-notice.js';

const GOES = new Date('2026-02-10T23:00:00Z');
const NOW = new Date('2026-02-06T08:00:00Z');

interface Rig {
  sent: NotificationMessage[];
  n: ReturnType<typeof createErasureNotifier>;
  /** The pushes tried again, with their delay, as the notifier scheduled them. */
  held: Array<{ run: () => void; delayMs: number }>;
  clock: { t: number };
  /** Whether the next push finds a channel. */
  channel: { on: boolean };
}

function notifier(over: Partial<ErasureNotifierDeps> = {}): Rig {
  const sent: NotificationMessage[] = [];
  const held: Rig['held'] = [];
  const clock = { t: 0 };
  const channel = { on: true };
  const n = createErasureNotifier({
    router: { notify: (m: NotificationMessage) => { sent.push(m); return Promise.resolve(channel.on ? [{ channel: 'push', outcome: 'delivered' as const }] : []); } },
    language: () => 'de',
    provisioned: () => true,
    failedOpen: () => true,
    lastGoesAt: () => GOES,
    stillFailed: () => true,
    now: () => NOW,
    ticks: () => clock.t,
    schedule: (run, delayMs) => { held.push({ run, delayMs }); },
    ...over,
  });
  return { sent, n, held, clock, channel };
}

const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('the push when an erasure ends failed', () => {
  it('reads so in German and in English, to the owner only, with nothing of the store in it', () => {
    expect(erasureFailedNotice('de')).toEqual({ title: 'lynox', body: 'Die Löschung von Shop-Daten auf dieser Instanz ist gescheitert und steht still. Bitte lynox im Chat, sie neu zu starten.', priority: 'high', taskId: 'lynox-store-erasure-failed', audience: 'owner' });
    expect(erasureFailedNotice('en').body).toBe('The erasure of store data on this instance failed and has stopped. Ask lynox in the chat to start it again.');
  });

  it('goes out in the instance\'s language, on a self-hosted instance too', () => {
    const { sent, n } = notifier({ provisioned: () => false, language: () => 'en' });
    n.failed('e-1');
    expect(sent).toEqual([erasureFailedNotice('en')]);
  });

  it('goes out once a day per erasure, whatever the chat retries, and for another erasure on its own', () => {
    const { sent, n, clock } = notifier();
    n.failed('e-1');
    clock.t += ERASURE_FAILED_NOTICE_GAP_MS - 1;
    n.failed('e-1');
    expect(sent).toHaveLength(1);
    n.failed('e-2');
    expect(sent).toHaveLength(2);
    clock.t += 1;
    n.failed('e-1');
    expect(sent).toHaveLength(3);
  });

  it('does not go out for an erasure that is no longer failed', () => {
    const { sent, n } = notifier({ stillFailed: () => false });
    n.failed('e-1');
    expect(sent).toEqual([]);
  });

  it('is tried again a minute later when no channel was there yet, and once it reaches one nothing more is held', async () => {
    const { sent, n, held, channel } = notifier();
    channel.on = false;
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(1);
    expect(held.map((h) => h.delayMs)).toEqual([ERASURE_FAILED_NOTICE_RETRY_MS]);
    channel.on = true;
    held.shift()!.run();
    await settle();
    expect(sent).toHaveLength(2);
    expect(held).toEqual([]);
  });

  it('keeps one chain per erasure while it waits for a channel, and the push that reached one starts the day', async () => {
    const { sent, n, held, channel, clock } = notifier();
    channel.on = false;
    n.failed('e-1');
    await settle();
    // A failure while a push waits for a channel sends nothing of its own.
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(1);
    expect(held).toHaveLength(1);
    channel.on = true;
    held.shift()!.run();
    await settle();
    expect(sent).toHaveLength(2);
    // That push reached a channel: the same erasure is quiet for the day, and not after it.
    clock.t += ERASURE_FAILED_NOTICE_GAP_MS - 1;
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(2);
    clock.t += 1;
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(3);
  });

  it('is tried again at most ten times, and a push that never reached anyone holds nothing back', async () => {
    const { sent, n, held, channel } = notifier();
    channel.on = false;
    n.failed('e-1');
    await settle();
    for (let i = 0; i < 20 && held.length > 0; i++) { held.shift()!.run(); await settle(); }
    expect(held).toEqual([]);
    expect(sent).toHaveLength(1 + ERASURE_FAILED_NOTICE_RETRIES);
    // A channel now, and the erasure fails again within the day: the owner is told.
    channel.on = true;
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(2 + ERASURE_FAILED_NOTICE_RETRIES);
  });

  it('says nothing for an erasure started again while its push waited, and tells of its next failure within the day', async () => {
    let failed = true;
    const { sent, n, held, channel } = notifier({ stillFailed: () => failed });
    channel.on = false;
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(1);
    failed = false;
    held.shift()!.run();
    await settle();
    expect(sent).toHaveLength(1);
    expect(held).toEqual([]);
    // It fails again once a channel is there: no push reached anyone yet, so this one goes out.
    failed = true;
    channel.on = true;
    n.failed('e-1');
    await settle();
    expect(sent).toHaveLength(2);
  });
});

describe('the push before the last local backup goes', () => {
  it('names the UTC day in German and in English, to the owner only', () => {
    expect(lastBackupNotice('de', GOES)).toEqual({ title: 'lynox', body: 'Am 2026-02-10 löscht lynox die letzte lokale Sicherung dieser Instanz. Die Löschung von Shop-Daten steht still, darum macht lynox keine neue. Bitte lynox im Chat, sie neu zu starten.', priority: 'high', taskId: 'lynox-store-erasure-last-backup', audience: 'owner' });
    expect(lastBackupNotice('en', GOES).body).toBe("On 2026-02-10, lynox deletes this instance's last local backup. The erasure of store data has stopped, so lynox makes no new one. Ask lynox in the chat to start it again.");
    // The day is the UTC one: 23:30 on the 10th in UTC is already the 11th in Zurich.
    expect(lastBackupNotice('de', new Date('2026-02-10T23:30:00Z')).body).toContain('Am 2026-02-10 ');
  });

  it('goes out once per day the backup goes, asked again as it goes', () => {
    const { sent, n } = notifier();
    n.lastBackupGoes(GOES);
    n.lastBackupGoes(GOES);
    expect(sent).toEqual([lastBackupNotice('de', GOES)]);
  });

  it.each([
    ['a self-hosted instance', { provisioned: () => false }],
    ['an erasure that runs again or finished', { failedOpen: () => false }],
    ['a backup already gone', { lastGoesAt: () => null }],
    ['a day already past', { lastGoesAt: () => new Date('2026-02-05T00:00:00Z') }],
    ['a backup that cannot be read', { lastGoesAt: () => { throw new Error('read'); } }],
  ])('does not go out for %s', (_what, over) => {
    const { sent, n } = notifier(over as Partial<ErasureNotifierDeps>);
    n.lastBackupGoes(GOES);
    expect(sent).toEqual([]);
  });

  it('a later day is told again, and a router that throws ends nothing', () => {
    const later = new Date('2026-03-12T23:00:00Z');
    let goes = GOES;
    const { sent, n } = notifier({ lastGoesAt: () => goes });
    n.lastBackupGoes(GOES);
    goes = later;
    n.lastBackupGoes(later);
    expect(sent.map((m) => m.body.slice(0, 13))).toEqual(['Am 2026-02-10', 'Am 2026-03-12']);
    const throwing = createErasureNotifier({ router: { notify: () => { throw new Error('down'); } }, provisioned: () => true, failedOpen: () => true, lastGoesAt: () => GOES, stillFailed: () => true, now: () => NOW });
    expect(() => { throwing.failed('e-1'); throwing.lastBackupGoes(GOES); }).not.toThrow();
  });
});
