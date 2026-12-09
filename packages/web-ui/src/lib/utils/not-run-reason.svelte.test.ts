import { describe, it, expect, afterEach } from 'vitest';
import { notRunReason as engineReason, capResetAt, type NotRunCause as EngineCause } from '../../../../../src/core/worker-notices.js';
import { storedNotRunCause } from '../../../../../src/core/not-run-cause.js';
import { setLocale, getLocale, t } from '../i18n.svelte.js';
import { blockedReasonParts, holdsNextRun, notRunReason, type BlockedReason, type BlockedReasonKey, type NotRunCause } from './blocked-reason.js';

/**
 * The card says why a trigger's run never started in the sentence the engine wrote for the owner's
 * notice, from the cause the engine stored with the run. Two copies of one sentence, one per side
 * of the wire: this pins them together for every cause, in both languages and on every kind of
 * instance, through the stored form. A node test, so importing the engine here is fine.
 */

const before = getLocale();
afterEach(() => { setLocale(before); });

const NOW = new Date('2026-06-15T14:30:00Z');
const ZONE = 'Europe/Zurich';
const tr = (key: BlockedReasonKey): string => t(key);

const CAUSES: readonly EngineCause[] = [
  { kind: 'cap', ref: { cap: 'daily', limitUSD: 5, spentUSD: 5.12 } },
  { kind: 'cap', ref: { cap: 'monthly', limitUSD: 100, spentUSD: 100.4 } },
  { kind: 'cap', ref: { cap: 'daily', limitUSD: 2, spentUSD: 2, own: true } },
  { kind: 'cap', ref: { cap: 'monthly', limitUSD: 20, spentUSD: 21.5, own: true } },
  { kind: 'cap', ref: { cap: 'unknown' } },
  { kind: 'cap', ref: { cap: 'daily' } },
  { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 4.9, needUSD: 0.25, atLeast: false },
  { kind: 'too_small', cap: 'monthly', limitUSD: 50, spentUSD: 49.5, needUSD: 1, atLeast: true, own: true },
  { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 6, needUSD: 0.25, atLeast: true },
  { kind: 'waiting', since: new Date('2026-06-15T13:00:00Z') },
  { kind: 'waiting', since: new Date('2026-06-12T08:05:00Z') },
  { kind: 'hook' },
  { kind: 'hold' },
  { kind: 'content' },
];

const INSTANCES = [
  { name: 'self-hosted', managed: false, selfHosted: true },
  { name: 'hosted, own key', managed: false, selfHosted: false },
  { name: 'managed', managed: true, selfHosted: false },
] as const;

describe('the card says why a run never started as the engine\'s notice does', () => {
  for (const lang of ['de', 'en'] as const) {
    for (const inst of INSTANCES) {
      for (const watch of [false, true]) {
        it.each(CAUSES)(`${lang}, ${inst.name}${watch ? ', a watch' : ''}: %j`, (cause) => {
          setLocale(lang);
          const engine = engineReason(lang, cause, { managed: inst.managed, selfHosted: inst.selfHosted, now: NOW, timeZone: ZONE, watch });
          const stored = storedNotRunCause(cause, { managed: inst.managed, selfHosted: inst.selfHosted, watch, resetAt: (c) => capResetAt(c, NOW) });
          const view = JSON.parse(JSON.stringify(stored)) as Extract<BlockedReason, { kind: 'not_run' }>;
          const clock = { now: NOW, lang, timeZone: ZONE };
          expect(notRunReason(view, tr, clock)).toBe(engine);
          expect(blockedReasonParts(view, tr, clock)).toEqual({ before: engine, host: null, after: '' });
        });
      }
    }
  }
});

describe('the moment a cap\'s period starts anew', () => {
  const reached: NotRunCause = { kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5, own: false, resetAtMs: Date.parse('2026-06-16T00:00:00Z') };
  const small: NotRunCause = { kind: 'too_small', cap: 'monthly', limitUSD: 50, spentUSD: 49.5, needUSD: 1, atLeast: true, own: false, resetAtMs: Date.parse('2026-07-01T00:00:00Z') };

  it('is said in the reader\'s zone while it is ahead', () => {
    setLocale('de');
    expect(notRunReason({ cause: reached, managed: false, selfHosted: false }, tr, { now: NOW, lang: 'de', timeZone: ZONE }))
      .toBe('Das Tagesbudget von $5.00 ist erreicht (heute $5.00). Morgen um 02:00 MESZ beginnt ein neuer Tag.');
    setLocale('en');
    expect(notRunReason({ cause: reached, managed: false, selfHosted: false }, tr, { now: NOW, lang: 'en', timeZone: 'America/New_York' }))
      .toBe('The daily budget of $5.00 is reached (today $5.00). A new day starts today at 08:00 PM EDT.');
  });

  it('is left out once it has passed, and the way out stays', () => {
    const later = { now: new Date('2026-07-02T09:00:00Z'), timeZone: ZONE };
    setLocale('de');
    expect(notRunReason({ cause: reached, managed: false, selfHosted: true }, tr, { ...later, lang: 'de' }))
      .toBe('Das Tagesbudget von $5.00 ist erreicht (heute $5.00). Du kannst das Limit unter Einstellungen → Limits ändern.');
    setLocale('en');
    expect(notRunReason({ cause: small, managed: false, selfHosted: false }, tr, { ...later, lang: 'en' }))
      .toBe('Only $0.50 of the monthly budget of $50.00 is left this month, too little for a run of this kind (at least $1.00).');
  });

  it('at the very moment it starts, is left out', () => {
    setLocale('en');
    const at = { now: new Date(Date.parse('2026-06-16T00:00:00Z')), lang: 'en' as const, timeZone: ZONE };
    expect(notRunReason({ cause: reached, managed: false, selfHosted: false }, tr, at)).toBe('The daily budget of $5.00 is reached (today $5.00).');
  });
});

describe('a stored cause on the card', () => {
  it('does not hold the next run: "Run now" stays', () => {
    expect(holdsNextRun({ kind: 'not_run', cause: { kind: 'hook' }, managed: false, selfHosted: true })).toBe(false);
    expect(holdsNextRun({ kind: 'watch_deny_all' })).toBe(true);
  });

  it('of a kind this view does not know says nothing', () => {
    const unknown = { kind: 'not_run', cause: { kind: 'later' }, managed: false, selfHosted: false } as unknown as BlockedReason;
    expect(blockedReasonParts(unknown, tr, { now: NOW, lang: 'en' })).toEqual({ before: '', host: null, after: '' });
  });
});
