import { describe, it, expect, afterEach } from 'vitest';
import { notRunReason as engineReason, notRunNextSentence, capResetAt, limitStopCard, WORKER_NOTICES, type NotRunCause as EngineCause } from '../../../../../src/core/worker-notices.js';
import type { LimitStopRunCause } from '../../../../../src/core/not-run-cause.js';
import { storedNotRunCause } from '../../../../../src/core/not-run-cause.js';
import { setLocale, getLocale, t } from '../i18n.svelte.js';
import { blockedReasonParts, holdsNextRun, limitStopReason, notRunNext, notRunReason, type BlockedReason, type BlockedReasonKey, type LimitStopCause, type NotRunCause } from './blocked-reason.js';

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
  { kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12 },
  // Below a cent, said as such and not as $0.00.
  { kind: 'too_small', cap: 'daily', limitUSD: 0.001, spentUSD: 0, needUSD: 50, atLeast: false },
  { kind: 'run_limit', limitUSD: 0.004, needUSD: 0.12 },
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
          expect(blockedReasonParts(view, tr, clock)).toEqual({ before: engine, hosts: [], after: '' });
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

  it('once it has passed, the cause is said in the past, with no way out and no promise', () => {
    const later = { now: new Date('2026-07-02T09:00:00Z'), timeZone: ZONE };
    setLocale('de');
    expect(notRunReason({ cause: reached, managed: false, selfHosted: true }, tr, { ...later, lang: 'de' }))
      .toBe('Das Tagesbudget von $5.00 war erreicht ($5.00). Seither hat ein neuer Tag begonnen.');
    setLocale('en');
    expect(notRunReason({ cause: small, managed: false, selfHosted: false }, tr, { ...later, lang: 'en' }))
      .toBe('Only $0.50 of the monthly budget of $50.00 was left, too little for a run of this kind (at least $1.00). A new month has started since.');
    const own: NotRunCause = { kind: 'cap', cap: 'monthly', limitUSD: 20, spentUSD: 21.5, own: true, resetAtMs: Date.parse('2026-07-01T00:00:00Z') };
    expect(notRunReason({ cause: own, managed: false, selfHosted: true }, tr, { ...later, lang: 'en' }))
      .toBe('Your own monthly budget of $20.00 was reached ($21.50). A new month has started since.');
  });

  it('says each remaining past form: the monthly cap, the own daily cap, too little left of the day', () => {
    const later = { now: new Date('2026-07-02T09:00:00Z'), timeZone: ZONE, lang: 'de' as const };
    setLocale('de');
    const past = Date.parse('2026-06-16T00:00:00Z');
    expect(notRunReason({ cause: { kind: 'cap', cap: 'monthly', limitUSD: 50, spentUSD: 51.3, own: false, resetAtMs: past }, managed: true, selfHosted: false }, tr, later))
      .toBe('Das Monatsbudget von $50.00 war erreicht ($51.30). Seither hat ein neuer Monat begonnen.');
    expect(notRunReason({ cause: { kind: 'cap', cap: 'daily', limitUSD: 2, spentUSD: 2.4, own: true, resetAtMs: past }, managed: false, selfHosted: true }, tr, later))
      .toBe('Dein eigenes Tagesbudget von $2.00 war erreicht ($2.40). Seither hat ein neuer Tag begonnen.');
    expect(notRunReason({ cause: { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 4.9, needUSD: 0.5, atLeast: false, own: false, resetAtMs: past }, managed: false, selfHosted: false }, tr, later))
      .toBe('Vom Tagesbudget von $5.00 war nur noch $0.10 übrig, zu wenig für einen Lauf dieser Art (bis zu $0.50). Seither hat ein neuer Tag begonnen.');
  });

  it('at the very moment it starts, is past', () => {
    setLocale('en');
    const at = { now: new Date(Date.parse('2026-06-16T00:00:00Z')), lang: 'en' as const, timeZone: ZONE };
    expect(notRunReason({ cause: reached, managed: false, selfHosted: false }, tr, at)).toBe('The daily budget of $5.00 was reached ($5.00). A new day has started since.');
  });

  it('is compared as an instant, not by the reader\'s calendar day', () => {
    // The cap resets at midnight UTC; in Zurich that is 02:00 the next day. A minute before it the
    // reader's day has already turned, and the cap has not.
    setLocale('de');
    const before = { now: new Date('2026-06-15T23:59:00Z'), lang: 'de' as const, timeZone: ZONE };
    expect(notRunReason({ cause: reached, managed: false, selfHosted: false }, tr, before))
      .toBe('Das Tagesbudget von $5.00 ist erreicht (heute $5.00). Heute um 02:00 MESZ beginnt ein neuer Tag.');
  });
});

describe('a wait since a moment', () => {
  const waiting = (sinceMs: number) => ({ cause: { kind: 'waiting', sinceMs } as NotRunCause, managed: false, selfHosted: false });
  it('says a date after "since" with no "on" in English, and as the engine does', () => {
    const now = new Date('2026-06-15T14:30:00Z');
    const since = Date.parse('2026-06-12T08:05:00Z');
    setLocale('en');
    const en = notRunReason(waiting(since), tr, { now, lang: 'en', timeZone: ZONE });
    expect(en).toBe('Waiting since June 12 at 10:05 AM GMT+2 for other runs, which hold the rest of the budget. Runs once the other runs end.');
    expect(en).toBe(engineReason('en', { kind: 'waiting', since: new Date(since) }, { managed: false, selfHosted: false, now, timeZone: ZONE }));
    setLocale('de');
    expect(notRunReason(waiting(since), tr, { now, lang: 'de', timeZone: ZONE })).toBe('Wartet seit dem 12. Juni um 10:05 MESZ auf andere Läufe, die den Rest des Budgets belegen. Läuft, sobald die anderen Läufe enden.');
  });

  it('says today after "since" as "today at", in English and German', () => {
    const now = new Date('2026-06-15T14:30:00Z');
    setLocale('en');
    expect(notRunReason(waiting(Date.parse('2026-06-15T13:00:00Z')), tr, { now, lang: 'en', timeZone: ZONE })).toMatch(/^Waiting since today at 03:00 PM GMT\+2 for other runs/);
    setLocale('de');
    expect(notRunReason(waiting(Date.parse('2026-06-15T13:00:00Z')), tr, { now, lang: 'de', timeZone: ZONE })).toMatch(/^Wartet seit heute um 15:00 MESZ auf andere Läufe/);
  });
});

// A one-shot's next step after the reason: a new try today, tomorrow or later, or its end.
const NEXT = [
  { kind: 'retry', atMs: Date.parse('2026-06-15T15:30:00Z') },
  { kind: 'retry', atMs: Date.parse('2026-06-16T00:00:00Z') },
  { kind: 'retry', atMs: Date.parse('2026-06-19T09:00:00Z') },
  { kind: 'ends', why: 'answer' },
  { kind: 'ends', why: 'content' },
] as const;

describe('the card says a one-shot\'s next step as the engine\'s notice does', () => {
  for (const lang of ['de', 'en'] as const) {
    for (const inst of INSTANCES) {
      it.each(NEXT)(`${lang}, ${inst.name}: %j`, (next) => {
        setLocale(lang);
        for (const cause of [{ kind: 'hook' }, { kind: 'hold' }, { kind: 'content' }, { kind: 'cap', ref: { cap: 'daily', limitUSD: 5, spentUSD: 5 } }] as const satisfies readonly EngineCause[]) {
          const engine = `${engineReason(lang, cause, { managed: inst.managed, selfHosted: inst.selfHosted, now: NOW, timeZone: ZONE, watch: false })} ${notRunNextSentence(lang, next, NOW, ZONE)}`;
          const stored = { ...storedNotRunCause(cause, { managed: inst.managed, selfHosted: inst.selfHosted, watch: false, resetAt: (c) => capResetAt(c, NOW) }), next };
          const view = JSON.parse(JSON.stringify(stored)) as Extract<BlockedReason, { kind: 'not_run' }>;
          expect(blockedReasonParts(view, tr, { now: NOW, lang, timeZone: ZONE })).toEqual({ before: engine, hosts: [], after: '' });
        }
      });
    }
  }

  it.each([
    ['de', 'Die Aufgabe endet hier, weil die Antwort auf ihre Frage nicht mehr in den Lauf kam. Tippe auf „Jetzt ausführen“, sobald der Grund oben nicht mehr gilt. Die Aufgabe beginnt dann von vorn und stellt ihre Frage noch einmal.', 'lynox versucht es nicht noch einmal, weil derselbe Text wieder abgelehnt würde. Hast du ihn geändert, tippe auf „Jetzt ausführen“.', 'Neuer Versuch ab heute um 17:30 MESZ.'],
    ['en', 'The task ends here because the answer to its question no longer reached the run. Tap “Run now” once the reason above no longer applies. The task then starts from the beginning and asks its question again.', 'lynox does not try again, because the same text would be refused again. Once you have changed it, tap “Run now”.', 'Next try today at 05:30 PM GMT+2.'],
  ] as const)('%s: each sentence word for word', (lang, answer, content, retry) => {
    setLocale(lang);
    const clock = { now: NOW, lang, timeZone: ZONE };
    expect(notRunNext({ kind: 'ends', why: 'answer' }, tr, clock)).toBe(answer);
    expect(notRunNext({ kind: 'ends', why: 'content' }, tr, clock)).toBe(content);
    expect(notRunNext({ kind: 'retry', atMs: Date.parse('2026-06-15T15:30:00Z') }, tr, clock)).toBe(retry);
  });

  it('says nothing for a new try whose moment has passed, a step it does not know, or none', () => {
    setLocale('en');
    const clock = { now: NOW, lang: 'en' as const, timeZone: ZONE };
    const hook = { kind: 'not_run', cause: { kind: 'hook' }, managed: false, selfHosted: true } as const;
    const plain = blockedReasonParts(hook, tr, clock);
    expect(blockedReasonParts({ ...hook, next: { kind: 'retry', atMs: NOW.getTime() - 1 } }, tr, clock)).toEqual(plain);
    expect(blockedReasonParts({ ...hook, next: { kind: 'later' } } as unknown as BlockedReason, tr, clock)).toEqual(plain);
    expect(blockedReasonParts({ ...hook, next: { kind: 'ends', why: 'later' } } as unknown as BlockedReason, tr, clock)).toEqual(plain);
    expect(plain.before.endsWith('names the reason.')).toBe(true);
  });

  it('adds no step to a reason it cannot say', () => {
    const unknown = { kind: 'not_run', cause: { kind: 'later' }, managed: false, selfHosted: false, next: { kind: 'ends', why: 'answer' } } as unknown as BlockedReason;
    expect(blockedReasonParts(unknown, tr, { now: NOW, lang: 'en' })).toEqual({ before: '', hosts: [], after: '' });
  });
});

describe('a stored cause on the card', () => {
  it('does not hold the next run: "Run now" stays', () => {
    expect(holdsNextRun({ kind: 'not_run', cause: { kind: 'hook' }, managed: false, selfHosted: true })).toBe(false);
    expect(holdsNextRun({ kind: 'watch_deny_all' })).toBe(true);
  });

  it('of a known kind without the fields its sentence needs says nothing, and does not throw', () => {
    for (const cause of [
      { kind: 'cap', cap: 'daily', spentUSD: 5, own: false, resetAtMs: 0 },
      { kind: 'too_small', cap: 'weekly', limitUSD: 5, spentUSD: 5, needUSD: 1, atLeast: true, own: false, resetAtMs: 0 },
      { kind: 'waiting' },
    ]) {
      const reason = { kind: 'not_run', cause, managed: false, selfHosted: false } as unknown as BlockedReason;
      expect(blockedReasonParts(reason, tr, { now: NOW, lang: 'en' })).toEqual({ before: '', hosts: [], after: '' });
    }
  });

  it('of a kind this view does not know says nothing', () => {
    const unknown = { kind: 'not_run', cause: { kind: 'later' }, managed: false, selfHosted: false } as unknown as BlockedReason;
    expect(blockedReasonParts(unknown, tr, { now: NOW, lang: 'en' })).toEqual({ before: '', hosts: [], after: '' });
  });
});

describe('a run held until the owner decides on the switch to Anthropic', () => {
  // The card's line is the engine's sentence for the owner, after "Not started:" (or "Not started
  // yet:" for a one-shot, which stays due); a person with access reads that the owner decides.
  const LEAD = { de: { missed: 'Nicht gestartet: ', once: 'Noch nicht gestartet: ' }, en: { missed: 'Not started: ', once: 'Not started yet: ' } } as const;
  const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

  for (const lang of ['de', 'en'] as const) {
    for (const once of [false, true]) {
      const which = once ? 'once' : 'missed';
      it(`${lang}, ${which}: the owner reads the engine's sentence, through the stored form`, () => {
        setLocale(lang);
        const cause: EngineCause = { kind: 'provider_switch', once };
        const stored = storedNotRunCause(cause, { managed: true, selfHosted: false, watch: false, resetAt: (c) => capResetAt(c, NOW) });
        const reason: BlockedReason = { kind: 'not_run', cause: stored.cause as NotRunCause, managed: stored.managed, selfHosted: stored.selfHosted };
        const engine = engineReason(lang, cause, { managed: true, selfHosted: false, now: NOW });
        const n = WORKER_NOTICES[lang];
        const tail = once ? n.providerSwitchOnce : n.providerSwitchMissed;
        const body = lang === 'en' ? lower(engine) : engine;
        expect(blockedReasonParts(reason, tr, { now: NOW, lang, timeZone: ZONE, owner: true }).before).toBe(`${LEAD[lang][which]}${body} ${tail}`);
      });

      it(`${lang}, ${which}: a person with access, and a reader not known yet, read that the owner decides`, () => {
        setLocale(lang);
        const reason: BlockedReason = { kind: 'not_run', cause: { kind: 'provider_switch', once }, managed: true, selfHosted: false };
        const person = blockedReasonParts(reason, tr, { now: NOW, lang, timeZone: ZONE, owner: false }).before;
        expect(person.startsWith(LEAD[lang][which])).toBe(true);
        expect(person).toContain(lang === 'de' ? 'Der Inhaber dieser Instanz hat noch nicht entschieden' : 'the owner of this instance has not yet decided');
        expect(person).not.toContain(lang === 'de' ? 'Karte' : 'card');
        expect(person.endsWith(once ? WORKER_NOTICES[lang].providerSwitchOnce : WORKER_NOTICES[lang].providerSwitchMissed)).toBe(true);
        expect(blockedReasonParts(reason, tr, { now: NOW, lang, timeZone: ZONE }).before).toBe(person);
      });
    }
  }

  it('a stored cause without its flag says nothing rather than a key', () => {
    const reason = { kind: 'not_run', cause: { kind: 'provider_switch' }, managed: true, selfHosted: false } as unknown as BlockedReason;
    expect(blockedReasonParts(reason, tr, { now: NOW, lang: 'en', owner: true }).before).toBe('');
  });

  it('does not hold the next run: the card says it of the last one', () => {
    expect(holdsNextRun({ kind: 'not_run', cause: { kind: 'provider_switch', once: false }, managed: true, selfHosted: false })).toBe(false);
  });
});

describe('the card says a run a spending limit stopped as the engine\'s card does', () => {
  const STOPS: readonly LimitStopRunCause[] = [
    { kind: 'limit_stop', limit: 'run', capUSD: 0.1205, spentUSD: 0.0035, stepsDone: 1, stepsTotal: 2, own: false, selfHosted: true },
    { kind: 'limit_stop', limit: 'run', capUSD: 12.5, spentUSD: 3.2, stepsDone: 3, stepsTotal: 7, own: false, selfHosted: false },
    { kind: 'limit_stop', limit: 'daily', capUSD: 5, spentUSD: 0.42, stepsDone: 2, stepsTotal: 4, own: true, selfHosted: false, resetAtMs: capResetAt('daily', NOW).getTime() },
    { kind: 'limit_stop', limit: 'daily', capUSD: 5, spentUSD: 0.42, stepsDone: 2, stepsTotal: 4, own: false, selfHosted: true, resetAtMs: capResetAt('daily', NOW).getTime() },
    { kind: 'limit_stop', limit: 'monthly', capUSD: 100, spentUSD: 1.5, stepsDone: 1, stepsTotal: 3, own: false, selfHosted: false, resetAtMs: capResetAt('monthly', NOW).getTime() },
    { kind: 'limit_stop', limit: 'monthly', capUSD: 0.004, spentUSD: 0.003, stepsDone: 1, stepsTotal: 2, own: true, selfHosted: true, resetAtMs: capResetAt('monthly', NOW).getTime() },
  ];
  for (const lang of ['de', 'en'] as const) {
    it.each(STOPS)(`${lang}: %j`, (stop) => {
      setLocale(lang);
      const view = JSON.parse(JSON.stringify(stop)) as LimitStopCause;
      const clock = { now: NOW, lang, timeZone: ZONE };
      const engine = limitStopCard(lang, stop, NOW, ZONE);
      expect(limitStopReason(view, tr, clock)).toBe(engine);
      expect(blockedReasonParts(view, tr, clock)).toEqual({ before: engine, hosts: [], after: '' });
    });
  }

  it('says the wording the owner reads, verbatim', () => {
    setLocale('de');
    const run = STOPS[0]!;
    expect(limitStopReason(run as LimitStopCause, tr, { now: NOW, lang: 'de', timeZone: ZONE })).toBe('Nach Schritt 1 von 2 angehalten: Der nächste Schritt hätte die Grenze pro Lauf von $0.12 überschritten. Bis dahin hat der Lauf unter $0.01 gekostet. Das Ergebnis von Schritt 1 bleibt erhalten, die übrigen Schritte holt lynox nicht nach. Ändern lässt sie sich unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.');
    setLocale('en');
    expect(limitStopReason(run as LimitStopCause, tr, { now: NOW, lang: 'en', timeZone: ZONE })).toBe('Stopped after step 1 of 2: the next step would have gone over the limit per run of $0.12. Up to then the run cost less than $0.01. The result of step 1 is kept, lynox does not catch up on the other steps. You can change it under Settings → Limits, in the field “Per conversation or run”.');
  });

  it('leaves the moment a budget starts anew out once it has passed, and holds no next run', () => {
    setLocale('en');
    const daily = STOPS[2]! as LimitStopCause;
    const later = { now: new Date('2026-06-17T09:00:00Z'), lang: 'en' as const, timeZone: ZONE };
    expect(limitStopReason(daily, tr, later)).toBe('Stopped after step 2 of 4: the next step would have gone over the daily budget of $5.00. Up to then the run cost $0.42. The result of step 2 is kept, lynox does not catch up on the other steps. You can change it under Settings → Limits.');
    expect(holdsNextRun(daily)).toBe(false);
  });

  it('says nothing for a stop that lacks its numbers', () => {
    setLocale('en');
    const broken = { kind: 'limit_stop', limit: 'run', capUSD: 1, stepsDone: 1, stepsTotal: 2, own: false, selfHosted: true } as unknown as LimitStopCause;
    expect(limitStopReason(broken, tr, { now: NOW, lang: 'en', timeZone: ZONE })).toBe('');
  });
});
