import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  configurePersistentBudget, checkPersistentBudget, resetPersistentBudget, budgetRefusal, budgetNoteRef,
  admissionShortfall, budgetCapIsOwn, type CostQueryProvider,
} from './session-budget.js';
import { notRunReason, WORKER_NOTICES } from './worker-notices.js';

// A cap the owner set below the ceiling is named as the owner's own, with where it changes, so a
// halt on it does not read as the end of the plan or of the credit. A ceiling's halt keeps its text.

/** Recorded spend of `today` dollars, all of it today. */
function spend(today: number): CostQueryProvider {
  return { getCostByDay: () => [{ day: new Date().toISOString().slice(0, 10), cost_usd: today, run_count: 1 }] };
}

beforeEach(() => {
  resetPersistentBudget();
});

afterEach(() => {
  resetPersistentBudget();
});

describe('a refusal on the owner\'s own cap', () => {
  it('names the daily budget set on this instance, without \'your own\' or a way, word for word, in both languages', () => {
    configurePersistentBudget({ costProvider: spend(10.5), dailyCapUSD: 10, monthlyCapUSD: 1000, setByEnv: ['daily'], ownCaps: ['daily'] });
    const check = checkPersistentBudget();
    expect(check.allowed).toBe(false);
    expect(budgetRefusal(check, 'de')).toBe('Das auf dieser Instanz gesetzte Tagesbudget von $10.00 ist erreicht, heute $10.50.');
    expect(budgetRefusal(check, 'en')).toBe('The daily budget set on this instance, $10.00, is reached; today $10.50.');
  });

  it('names the monthly budget set on this instance, word for word, in both languages', () => {
    const check = { allowed: false, todayCostUSD: 3, monthCostUSD: 50.1, dailyLimitUSD: null, monthlyLimitUSD: 50, cap: 'monthly' as const, reason: 'x' };
    configurePersistentBudget({ costProvider: null, ownCaps: ['monthly'] });
    expect(budgetRefusal(check, 'de')).toBe('Das auf dieser Instanz gesetzte Monatsbudget von $50.00 ist erreicht, diesen Monat $50.10.');
    expect(budgetRefusal(check, 'en')).toBe('The monthly budget set on this instance, $50.00, is reached; this month $50.10.');
  });

  it('keeps the ceiling\'s sentence when the ceiling, not an own value, holds', () => {
    configurePersistentBudget({ costProvider: spend(25.5), dailyCapUSD: 25, monthlyCapUSD: 1000, setByEnv: ['daily'], ownCaps: [] });
    const check = checkPersistentBudget();
    expect(budgetRefusal(check, 'de')).toBe('Tagesbudget von $25.00 erreicht, heute $25.50.');
    expect(budgetRefusal(check, 'en')).toBe('Daily budget of $25.00 reached, today $25.50.');
  });

  it('names only the cap that is own as own: a monthly ceiling next to an own daily cap keeps its sentence', () => {
    configurePersistentBudget({ costProvider: null, ownCaps: ['daily'] });
    expect(budgetCapIsOwn('daily')).toBe(true);
    expect(budgetCapIsOwn('monthly')).toBe(false);
    const monthly = { allowed: false, todayCostUSD: 3, monthCostUSD: 151, dailyLimitUSD: 15, monthlyLimitUSD: 150, cap: 'monthly' as const, reason: 'x' };
    expect(budgetRefusal(monthly, 'en')).toBe('Monthly budget of $150.00 reached, this month $151.00.');
  });

  it('forgets the own caps on reset', () => {
    configurePersistentBudget({ costProvider: null, ownCaps: ['daily', 'monthly'] });
    resetPersistentBudget();
    expect(budgetCapIsOwn('daily')).toBe(false);
    expect(budgetCapIsOwn('monthly')).toBe(false);
  });
});

describe('what a chat names about a refusal on an own cap', () => {
  it('marks the note as own only for an own cap', () => {
    configurePersistentBudget({ costProvider: spend(10.5), dailyCapUSD: 10, monthlyCapUSD: 1000, ownCaps: ['daily'] });
    expect(budgetNoteRef(checkPersistentBudget())).toEqual({ cap: 'daily', limitUSD: 10, spentUSD: 10.5, own: true });
  });

  it('leaves the mark out for a ceiling', () => {
    configurePersistentBudget({ costProvider: spend(25.5), dailyCapUSD: 25, monthlyCapUSD: 1000, setByEnv: ['daily'] });
    const ref = budgetNoteRef(checkPersistentBudget());
    expect(ref).toEqual({ cap: 'daily', limitUSD: 25, spentUSD: 25.5 });
    expect('own' in ref).toBe(false);
  });

  it('leaves the mark out when spend cannot be checked', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 10, ownCaps: ['daily'] });
    expect(budgetNoteRef(checkPersistentBudget())).toEqual({ cap: 'unknown' });
  });
});

describe('a run held back at admission by an own cap', () => {
  it('marks too little left under an own cap as own', () => {
    configurePersistentBudget({ costProvider: spend(9.9), dailyCapUSD: 10, monthlyCapUSD: 1000, ownCaps: ['daily'] });
    expect(admissionShortfall(1)).toEqual({ kind: 'too_small', cap: 'daily', limitUSD: 10, spentUSD: 9.9, own: true });
  });

  it('leaves the mark out under a ceiling', () => {
    configurePersistentBudget({ costProvider: spend(9.9), dailyCapUSD: 10, monthlyCapUSD: 1000, setByEnv: ['daily'] });
    expect(admissionShortfall(1)).toEqual({ kind: 'too_small', cap: 'daily', limitUSD: 10, spentUSD: 9.9 });
  });
});

describe('why a background run did not start on an own cap', () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const zone = 'Europe/Zurich';
  const self = { managed: false, selfHosted: true, now, timeZone: zone };
  const hosted = { managed: false, selfHosted: false, now, timeZone: zone };

  it('names the own daily budget, when a new day starts and where it changes, in both languages', () => {
    const cause = { kind: 'cap', ref: { cap: 'daily', limitUSD: 10, spentUSD: 10.5, own: true } } as const;
    expect(notRunReason('de', cause, hosted)).toBe('Dein eigenes Tagesbudget von $10.00 ist erreicht, heute $10.50. Morgen um 01:00 MEZ beginnt ein neuer Tag. Ändern lässt es sich unter Einstellungen → Limits.');
    expect(notRunReason('en', cause, hosted)).toBe('Your own daily budget of $10.00 is reached; today $10.50. A new day starts tomorrow at 01:00 AM GMT+1. You can change it under Settings → Limits.');
    // Self-hosted, the same sentence: the step is named once, not twice.
    expect(notRunReason('en', cause, self)).toBe('Your own daily budget of $10.00 is reached; today $10.50. A new day starts tomorrow at 01:00 AM GMT+1. You can change it under Settings → Limits.');
  });

  it('names the own monthly budget, when a new month starts and where it changes, in both languages', () => {
    const cause = { kind: 'cap', ref: { cap: 'monthly', limitUSD: 50, spentUSD: 50.1, own: true } } as const;
    expect(notRunReason('de', cause, hosted)).toBe('Dein eigenes Monatsbudget von $50.00 ist erreicht, diesen Monat $50.10. Am 1. Dezember um 01:00 MEZ beginnt ein neuer Monat. Ändern lässt es sich unter Einstellungen → Limits.');
    expect(notRunReason('en', cause, hosted)).toBe('Your own monthly budget of $50.00 is reached; this month $50.10. A new month starts on December 1 at 01:00 AM GMT+1. You can change it under Settings → Limits.');
  });

  it('names where an own cap changes when too little is left under it, also on a hosted instance', () => {
    const cause = { kind: 'too_small', cap: 'daily', limitUSD: 10, spentUSD: 9.98, needUSD: 0.05, atLeast: true, own: true } as const;
    expect(notRunReason('de', cause, hosted)).toBe('Vom Tagesbudget von $10.00 ist heute nur noch $0.02 übrig, zu wenig für einen Lauf dieser Art (mindestens $0.05). Morgen um 01:00 MEZ beginnt ein neuer Tag. Ändern lässt es sich unter Einstellungen → Limits.');
    expect(notRunReason('en', cause, hosted)).toBe('Only $0.02 of the daily budget of $10.00 is left today, too little for a run of this kind (at least $0.05). A new day starts tomorrow at 01:00 AM GMT+1. You can change it under Settings → Limits.');
    expect(notRunReason('en', cause, self)).toBe('Only $0.02 of the daily budget of $10.00 is left today, too little for a run of this kind (at least $0.05). A new day starts tomorrow at 01:00 AM GMT+1. You can change it under Settings → Limits.');
  });

  it('names where an own cap changes on a managed plan too, whose limits page offers the caps', () => {
    const managed = { managed: true, selfHosted: false, now, timeZone: zone };
    const cap = { kind: 'cap', ref: { cap: 'daily', limitUSD: 10, spentUSD: 10.5, own: true } } as const;
    expect(notRunReason('de', cap, managed)).toBe('Dein eigenes Tagesbudget von $10.00 ist erreicht, heute $10.50. Morgen um 01:00 MEZ beginnt ein neuer Tag. Ändern lässt es sich unter Einstellungen → Limits.');
    const small = { kind: 'too_small', cap: 'daily', limitUSD: 10, spentUSD: 9.98, needUSD: 0.05, atLeast: true, own: true } as const;
    expect(notRunReason('en', small, managed)).toBe('Only $0.02 of the daily budget of $10.00 is left today, too little for a run of this kind (at least $0.05). A new day starts tomorrow at 01:00 AM GMT+1. You can change it under Settings → Limits.');
  });

  it('names no step for the plan\'s own cap on a managed plan', () => {
    const managed = { managed: true, selfHosted: false, now, timeZone: zone };
    const cap = { kind: 'cap', ref: { cap: 'daily', limitUSD: 25, spentUSD: 25.5 } } as const;
    expect(notRunReason('de', cap, managed)).toBe('Das Tagesbudget von $25.00 ist erreicht (heute $25.50). Morgen um 01:00 MEZ beginnt ein neuer Tag.');
    const small = { kind: 'too_small', cap: 'daily', limitUSD: 25, spentUSD: 24.98, needUSD: 0.05, atLeast: true } as const;
    expect(notRunReason('en', small, managed)).toBe('Only $0.02 of the daily budget of $25.00 is left today, too little for a run of this kind (at least $0.05). A new day starts tomorrow at 01:00 AM GMT+1.');
  });

  it('keeps the ceiling\'s sentences when the cap is not own', () => {
    const cap = { kind: 'cap', ref: { cap: 'daily', limitUSD: 25, spentUSD: 25.5 } } as const;
    expect(notRunReason('de', cap, hosted)).toBe('Das Tagesbudget von $25.00 ist erreicht (heute $25.50). Morgen um 01:00 MEZ beginnt ein neuer Tag.');
    expect(notRunReason('en', cap, self)).toBe('The daily budget of $25.00 is reached (today $25.50). A new day starts tomorrow at 01:00 AM GMT+1. You can change the limit under Settings → Limits.');
    const small = { kind: 'too_small', cap: 'daily', limitUSD: 25, spentUSD: 24.98, needUSD: 0.05, atLeast: true } as const;
    expect(notRunReason('en', small, hosted)).toBe('Only $0.02 of the daily budget of $25.00 is left today, too little for a run of this kind (at least $0.05). A new day starts tomorrow at 01:00 AM GMT+1.');
  });
});

describe('a background run cut short near an own cap', () => {
  it('names the budget as the owner\'s own only when every cap that cut it is own, in both languages', () => {
    expect(WORKER_NOTICES.de.budgetCutWaitWayOut(['daily'], true, true)).toBe('Dein eigenes Tagesbudget war fast aufgebraucht. Starte den Lauf morgen neu, oder heb es unter Einstellungen → Limits an und starte ihn gleich neu.');
    expect(WORKER_NOTICES.en.budgetCutWaitWayOut(['daily'], true, true)).toBe('Your own daily budget was nearly used up. Start the run again tomorrow, or raise it under Settings → Limits and start it again now.');
    expect(WORKER_NOTICES.de.budgetCutWaitWayOut(['monthly'], true, true)).toBe('Dein eigenes Monatsbudget war fast aufgebraucht. Starte den Lauf im nächsten Monat neu, oder heb es unter Einstellungen → Limits an und starte ihn gleich neu.');
    expect(WORKER_NOTICES.en.budgetCutWaitWayOut(['monthly'], true, true)).toBe('Your own monthly budget was nearly used up. Start the run again next month, or raise it under Settings → Limits and start it again now.');
    expect(WORKER_NOTICES.en.budgetCutWaitWayOut(['daily'], false)).toBe('The daily AI budget was nearly used up. Start the run again tomorrow.');
  });
});
