/**
 * The owner's pushes about a store connection's erasure that failed, word for word, and when they
 * do not go: not on a self-hosted instance for the backup, not once the erasure runs again or the
 * backup is gone, not twice for one day.
 */
import { describe, it, expect } from 'vitest';
import type { NotificationMessage } from './notification-router.js';
import { createErasureNotifier, erasureFailedNotice, lastBackupNotice, type ErasureNotifierDeps } from './erasure-notice.js';

const GOES = new Date('2026-02-10T23:00:00Z');
const NOW = new Date('2026-02-06T08:00:00Z');

function notifier(over: Partial<ErasureNotifierDeps> = {}): { sent: NotificationMessage[]; n: ReturnType<typeof createErasureNotifier> } {
  const sent: NotificationMessage[] = [];
  const n = createErasureNotifier({
    router: { notify: (m: NotificationMessage) => { sent.push(m); return Promise.resolve([]); } },
    language: () => 'de',
    provisioned: () => true,
    failedOpen: () => true,
    lastGoesAt: () => GOES,
    now: () => NOW,
    ...over,
  });
  return { sent, n };
}

describe('the push when an erasure ends failed', () => {
  it('reads so in German and in English, to the owner only, with nothing of the store in it', () => {
    expect(erasureFailedNotice('de')).toEqual({ title: 'lynox', body: 'Die Löschung von Shop-Daten auf dieser Instanz ist gescheitert und steht still. Bitte lynox im Chat, sie neu zu starten.', priority: 'high', taskId: 'lynox-store-erasure-failed', audience: 'owner' });
    expect(erasureFailedNotice('en').body).toBe('The erasure of store data on this instance failed and has stopped. Ask lynox in the chat to start it again.');
  });

  it('goes out in the instance\'s language, on a self-hosted instance too', () => {
    const { sent, n } = notifier({ provisioned: () => false, language: () => 'en' });
    n.failed();
    expect(sent).toEqual([erasureFailedNotice('en')]);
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
    const throwing = createErasureNotifier({ router: { notify: () => { throw new Error('down'); } }, provisioned: () => true, failedOpen: () => true, lastGoesAt: () => GOES, now: () => NOW });
    expect(() => { throwing.failed(); throwing.lastBackupGoes(GOES); }).not.toThrow();
  });
});
