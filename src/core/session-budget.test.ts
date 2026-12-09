import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  checkSessionBudget, recordSessionCost, getSessionCost,
  configurePersistentBudget, checkPersistentBudget, resetPersistentBudget,
  reservePersistentBudget, releasePersistentBudget, getReservedInFlight,
  persistentBudgetHeadroom, budgetCapsToWaitFor, setPersistentCaps, budgetCapSetByEnv, reachedCap,
  type CostQueryProvider,
  budgetRefusal,
} from './session-budget.js';
import type { SessionCounters } from '../types/index.js';

function makeCounters(): SessionCounters {
  return {
    httpRequests: 0,
    writeBytes: 0,
    costUSD: 0,
  };
}

describe('session-budget', () => {
  let counters: SessionCounters;

  beforeEach(() => {
    counters = makeCounters();
    resetPersistentBudget();
  });

  it('starts at zero', () => {
    expect(getSessionCost(counters)).toBe(0);
  });

  it('recordSessionCost increments', () => {
    recordSessionCost(counters, 5);
    expect(getSessionCost(counters)).toBe(5);
    recordSessionCost(counters, 3);
    expect(getSessionCost(counters)).toBe(8);
  });

  it('checkSessionBudget passes under ceiling', () => {
    recordSessionCost(counters, 10);
    expect(() => checkSessionBudget(counters, 30)).not.toThrow();
  });

  it('checkSessionBudget throws when over ceiling', () => {
    recordSessionCost(counters, 45);
    expect(() => checkSessionBudget(counters, 10)).toThrow(/Session cost ceiling/);
  });

  it('checkSessionBudget throws at exact boundary', () => {
    recordSessionCost(counters, 50);
    expect(() => checkSessionBudget(counters, 0.01)).toThrow(/Session cost ceiling/);
  });

  it('checkSessionBudget fails closed on a non-finite estimate without poisoning the counter', () => {
    recordSessionCost(counters, 5);
    // NaN slipping through would make `NaN > cap` false (ceiling skipped) AND
    // `costUSD += NaN` poison the counter permanently.
    expect(() => checkSessionBudget(counters, NaN)).toThrow(/non-finite/);
    expect(getSessionCost(counters)).toBe(5);
  });

  it('recordSessionCost adds nothing that is not a finite amount above zero, so the cap keeps holding', () => {
    recordSessionCost(counters, 45);
    for (const bad of [NaN, -10, Infinity, 0]) recordSessionCost(counters, bad);
    expect(getSessionCost(counters)).toBe(45);
    expect(() => checkSessionBudget(counters, 10)).toThrow(/Session cost ceiling/);
  });

  it('fresh counters object starts at zero (replaces process-wide reset)', () => {
    recordSessionCost(counters, 25);
    counters = makeCounters();
    expect(getSessionCost(counters)).toBe(0);
    expect(() => checkSessionBudget(counters, 40)).not.toThrow();
  });

  it('counters are isolated per Session — two counters do not see each other', () => {
    const sessionA = makeCounters();
    const sessionB = makeCounters();
    recordSessionCost(sessionA, 45);
    // Session A is near its cap; Session B is fresh
    expect(() => checkSessionBudget(sessionA, 10)).toThrow();
    expect(() => checkSessionBudget(sessionB, 10)).not.toThrow();
  });
});

describe('persistent budget', () => {
  const today = new Date().toISOString().slice(0, 10);

  function mockProvider(rows: Array<{ day: string; cost_usd: number; run_count: number }>): CostQueryProvider {
    return { getCostByDay: () => rows };
  }

  beforeEach(() => {
    resetPersistentBudget();
  });

  it('returns allowed when no provider configured', () => {
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(true);
  });

  it('returns allowed when no caps set', () => {
    configurePersistentBudget({ costProvider: mockProvider([]) });
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(true);
  });

  it('returns allowed when under daily cap', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 0.50, run_count: 5 }]),
      dailyCapUSD: 1.00,
    });
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(true);
    expect(result.todayCostUSD).toBe(0.50);
    expect(result.dailyLimitUSD).toBe(1.00);
  });

  it('blocks when daily cap exceeded', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 1.50, run_count: 10 }]),
      dailyCapUSD: 1.00,
    });
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Daily budget of');
    expect(result.cap).toBe('daily');
  });

  it('blocks when monthly cap exceeded', () => {
    const monthStart = today.slice(0, 7) + '-01'; // a different day in the SAME month
    configurePersistentBudget({
      costProvider: mockProvider([
        { day: today, cost_usd: 5.00, run_count: 5 },
        { day: monthStart, cost_usd: 20.00, run_count: 50 },
      ]),
      monthlyCapUSD: 20.00,
    });
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Monthly budget of');
    expect(result.cap).toBe('monthly');
    expect(result.monthCostUSD).toBeCloseTo(25.00, 2);
  });

  it('monthly cap counts only the current calendar month — a prior-month row is excluded', () => {
    // Last day of the previous month — getCostByDay(31) can still return it near
    // a month boundary, but a calendar-month cap must NOT count it.
    const d = new Date();
    const prevMonthLastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0))
      .toISOString().slice(0, 10);
    configurePersistentBudget({
      costProvider: mockProvider([
        { day: today, cost_usd: 5.00, run_count: 5 },
        { day: prevMonthLastDay, cost_usd: 100.00, run_count: 200 },
      ]),
      monthlyCapUSD: 20.00,
    });
    const result = checkPersistentBudget();
    // Only this month's $5 counts → under the $20 cap (the old rolling 31-day
    // window summed $105 and wrongly blocked, never resetting on the 1st).
    expect(result.allowed).toBe(true);
    expect(result.monthCostUSD).toBeCloseTo(5.00, 2);
  });

  it('daily cap checked before monthly cap', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 5.00, run_count: 10 }]),
      dailyCapUSD: 1.00,
      monthlyCapUSD: 100.00,
    });
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Daily');
    expect(result.cap).toBe('daily');
  });

  it('uses default monthly cap when not explicitly set', () => {
    configurePersistentBudget({
      costProvider: mockProvider([]),
      dailyCapUSD: 5.00,
    });
    const result = checkPersistentBudget();
    expect(result.dailyLimitUSD).toBe(5.00);
    expect(result.monthlyLimitUSD).toBe(500); // default cap
  });

  it('allows Infinity to disable caps', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 999, run_count: 1 }]),
      dailyCapUSD: Infinity,
      monthlyCapUSD: Infinity,
    });
    const result = checkPersistentBudget();
    expect(result.allowed).toBe(true);
    expect(result.dailyLimitUSD).toBeNull();
    expect(result.monthlyLimitUSD).toBeNull();
  });

  it('resetPersistentBudget clears config', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 100, run_count: 1 }]),
      dailyCapUSD: 1.00,
    });
    expect(checkPersistentBudget().allowed).toBe(false);
    resetPersistentBudget();
    expect(checkPersistentBudget().allowed).toBe(true);
  });
});

describe('persistent budget — in-flight reservation (parallel-fire admission control)', () => {
  const today = new Date().toISOString().slice(0, 10);

  function mockProvider(rows: Array<{ day: string; cost_usd: number; run_count: number }>): CostQueryProvider {
    return { getCostByDay: () => rows };
  }

  beforeEach(() => {
    resetPersistentBudget();
  });

  it('no-op before the engine configured the budget (module load, tests)', () => {
    const r = reservePersistentBudget(15);
    expect(r.allowed).toBe(true);
    expect(r.reservedUSD).toBe(0);
    expect(getReservedInFlight()).toBe(0);
  });

  it('nothing is held for a zero/negative estimate (non-money tasks)', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 10, run_count: 5 }]),
      dailyCapUSD: 100,
    });
    const r = reservePersistentBudget(0);
    expect(r.allowed).toBe(true);
    expect(r.reservedUSD).toBe(0);
    expect(getReservedInFlight()).toBe(0);
  });

  it('admits and HOLDS the estimate when the projection stays within the cap', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 70, run_count: 5 }]),
      dailyCapUSD: 100,
    });
    const r = reservePersistentBudget(15);
    expect(r.allowed).toBe(true);
    expect(r.reservedUSD).toBe(15);
    expect(getReservedInFlight()).toBe(15);
  });

  it('closes the parallel-fire race: sequential reservations accumulate and the cap holds', () => {
    // Recorded $70, cap $100 — the exact race SEC-LC-2 describes: three $15
    // tasks firing in ONE synchronous tick. Without reservation all three read
    // $70 < $100 and run → up to $115 recorded. With reservation the third is
    // refused because 70 + 30 (held) + 15 > 100.
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 70, run_count: 5 }]),
      dailyCapUSD: 100,
    });
    const a = reservePersistentBudget(15); // 70 + 0 + 15 = 85 <= 100
    const b = reservePersistentBudget(15); // 70 + 15 + 15 = 100 <= 100 (reaching the ceiling is allowed)
    const c = reservePersistentBudget(15); // 70 + 30 + 15 = 115 > 100 → BLOCKED
    expect(a.allowed).toBe(true);
    expect(b.allowed).toBe(true);
    expect(c.allowed).toBe(false);
    expect(c.reason).toContain('Daily spending cap');
    expect(getReservedInFlight()).toBe(30); // only the two admitted are held
  });

  it('blocks against the monthly cap too', () => {
    const monthStart = today.slice(0, 7) + '-01';
    configurePersistentBudget({
      costProvider: mockProvider([
        { day: today, cost_usd: 1, run_count: 1 },
        { day: monthStart, cost_usd: 495, run_count: 100 },
      ]),
      monthlyCapUSD: 500,
    });
    const r = reservePersistentBudget(15); // month 496 + 15 = 511 > 500
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('Monthly spending cap');
    expect(getReservedInFlight()).toBe(0);
  });

  it('release frees the accumulator so recorded spend (not the estimate) governs next', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 70, run_count: 5 }]),
      dailyCapUSD: 100,
    });
    const a = reservePersistentBudget(15);
    const b = reservePersistentBudget(15);
    expect(getReservedInFlight()).toBe(30);
    releasePersistentBudget(a.reservedUSD);
    releasePersistentBudget(b.reservedUSD);
    expect(getReservedInFlight()).toBe(0);
    // Headroom restored → a fresh task admits again.
    expect(reservePersistentBudget(15).allowed).toBe(true);
  });

  it('release never drives the accumulator below zero', () => {
    releasePersistentBudget(999);
    expect(getReservedInFlight()).toBe(0);
  });

  it('reservations do NOT affect checkPersistentBudget — it reads recorded spend only (no self-block)', () => {
    // A worker task reserves its estimate, then session-entry checkPersistentBudget
    // runs for that same task. It must see recorded spend ($70) — NOT the $15
    // reservation — or the task would block itself at its own entry gate.
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 70, run_count: 5 }]),
      dailyCapUSD: 100,
    });
    reservePersistentBudget(15);
    expect(getReservedInFlight()).toBe(15);
    const check = checkPersistentBudget();
    expect(check.allowed).toBe(true);
    expect(check.todayCostUSD).toBe(70);
  });

  // ── persistentBudgetHeadroom: what the WorkerLoop grants a run instead of
  // demanding its worst case. Its own four properties, pinned here rather than through
  // the worker, so each one dies on its own line.

  it('headroom is null when nothing is enforced', () => {
    // No provider configured at all — the caller must be able to tell "no limit" from
    // "no room", because those are opposite decisions. Zero would mean the second.
    expect(persistentBudgetHeadroom()).toBeNull();
  });

  it('headroom is what the TIGHTER of the two caps has left', () => {
    // Daily leaves $5, monthly leaves $2 → $2. A mutant taking the daily cap alone, or
    // Math.max instead of Math.min, hands out money the monthly cap does not have.
    configurePersistentBudget({
      costProvider: mockProvider([
        { day: today, cost_usd: 95, run_count: 1 },
        { day: `${today.slice(0, 8)}01`, cost_usd: 403, run_count: 9 },
      ]),
      dailyCapUSD: 100,
      monthlyCapUSD: 500,
    });
    // today 95 of 100 → 5 · month 498 of 500 → 2
    expect(persistentBudgetHeadroom()).toBeCloseTo(2, 6);
  });

  it('headroom subtracts what is already reserved in flight', () => {
    // The tick dispatches every due task synchronously, so without this two tasks are
    // both granted the same headroom and together overshoot the cap — the exact race
    // the reservation accumulator exists for.
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 10, run_count: 1 }]),
      dailyCapUSD: 100,
    });
    expect(persistentBudgetHeadroom()).toBe(90);
    reservePersistentBudget(40);
    expect(persistentBudgetHeadroom(), 'the second task sees the first one\'s hold').toBe(50);
  });

  it('headroom never goes negative', () => {
    // A cap lowered below what was already spent. Negative would read as "owes money" to
    // a caller that compares it against a minimum, and `min(estimate, -3)` would travel
    // into a run's cost ceiling as a negative dollar amount.
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 13, run_count: 1 }]),
      dailyCapUSD: 10,
    });
    expect(persistentBudgetHeadroom()).toBe(0);
  });

  it('resetPersistentBudget clears the in-flight accumulator', () => {
    configurePersistentBudget({
      costProvider: mockProvider([{ day: today, cost_usd: 10, run_count: 1 }]),
      dailyCapUSD: 100,
    });
    reservePersistentBudget(15);
    expect(getReservedInFlight()).toBe(15);
    resetPersistentBudget();
    expect(getReservedInFlight()).toBe(0);
  });
});

describe('persistent budget — what a stop can say to wait for', () => {
  const today = new Date().toISOString().slice(0, 10);
  const spentToday = (usd: number): CostQueryProvider => ({ getCostByDay: () => [{ day: today, cost_usd: usd, run_count: 1 }] });
  beforeEach(() => { resetPersistentBudget(); });

  it('names the cap that spend made short, and only that one', () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 15, monthlyCapUSD: 500 });
    expect(budgetCapsToWaitFor(15)).toEqual(['daily']);
    expect(budgetCapsToWaitFor(10), 'room for the run: nothing to wait for').toEqual([]);
  });

  it('names both when both are short', () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 15, monthlyCapUSD: 18 });
    expect(budgetCapsToWaitFor(15)).toEqual(['daily', 'monthly']);
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 15, monthlyCapUSD: 20 });
    expect(budgetCapsToWaitFor(15), 'a month with exactly the room left is not short').toEqual(['daily']);
  });

  it('names none when a short cap is itself below the run: waiting does not help', () => {
    configurePersistentBudget({ costProvider: spentToday(0), dailyCapUSD: 10 });
    expect(budgetCapsToWaitFor(15)).toEqual([]);
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 15, monthlyCapUSD: 12 });
    expect(budgetCapsToWaitFor(15), 'also when only the other short cap is too small').toEqual([]);
  });

  it('counts recorded spend, not runs in flight: their room comes back when they settle', () => {
    configurePersistentBudget({ costProvider: spentToday(0), dailyCapUSD: 25 });
    reservePersistentBudget(15);
    expect(persistentBudgetHeadroom(), 'FIXTURE GUARD: the reservation took the room').toBe(10);
    expect(budgetCapsToWaitFor(15)).toEqual([]);
  });

  it('the monthly budget counts the whole month, not only today', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-13T12:00:00Z'));
    try {
      configurePersistentBudget({
        costProvider: { getCostByDay: () => [{ day: '2026-11-13', cost_usd: 1, run_count: 1 }, { day: '2026-11-02', cost_usd: 290, run_count: 1 }] },
        dailyCapUSD: 100, monthlyCapUSD: 300,
      });
      expect(budgetCapsToWaitFor(15), '$9 left in the month, $99 today').toEqual(['monthly']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names none without recorded spend to read', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 1 });
    expect(budgetCapsToWaitFor(15)).toEqual([]);
  });

  it('setting the caps again keeps the cost provider and the runs in flight', () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 15 });
    reservePersistentBudget(4);
    setPersistentCaps({ dailyCapUSD: 30, setByEnv: ['monthly'] });
    expect(persistentBudgetHeadroom(), 'new cap, same spend, same reservation').toBe(21);
    expect(getReservedInFlight()).toBe(4);
    expect(budgetCapSetByEnv('monthly')).toBe(true);
    expect(budgetCapSetByEnv('daily')).toBe(false);
    resetPersistentBudget();
    expect(budgetCapSetByEnv('monthly'), 'a reset forgets it').toBe(false);
  });
});

describe('persistent budget — a cap that cannot be checked refuses (no cost provider)', () => {
  const today = new Date().toISOString().slice(0, 10);

  beforeEach(() => {
    resetPersistentBudget();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The texts word for word, in both languages: one for a self-hoster, who reads the server
  // log and repairs the file, one for a managed tenant, who can do neither.
  const selfHost = { en: (budgets: string): string =>
    `lynox cannot check ${budgets}: the history database (history.db) did not open at startup, `
    + "so today's and this month's spend are unknown. Until lynox opens it again at a restart, the agent does not run, not even for a chat. "
    + 'The lynox server log names the reason ("RunHistory init failed"). Fix it, for example '
    + 'a full disk, missing file permissions or a damaged file, and restart lynox.',
  de: (budgets: string): string =>
    `lynox kann ${budgets} nicht prüfen: Die Verlaufsdatenbank (history.db) hat sich beim Start nicht geöffnet, `
    + 'darum sind die Ausgaben von heute und diesem Monat unbekannt. Bis lynox sie bei einem Neustart wieder öffnet, läuft der Agent nicht, auch nicht für einen Chat. '
    + 'Den Grund nennt das lynox-Server-Log („RunHistory init failed“). Behebe ihn, zum Beispiel '
    + 'eine volle Festplatte, fehlende Dateirechte oder eine beschädigte Datei, und starte lynox neu.' };
  const managed = { en: (budgets: string): string =>
    `lynox cannot check ${budgets}: the history database (history.db) did not open at startup, `
    + "so today's and this month's spend are unknown. Until lynox opens it again at a restart, the agent does not run, not even for a chat. "
    + 'The lynox team gets an automatic alert about it.',
  de: (budgets: string): string =>
    `lynox kann ${budgets} nicht prüfen: Die Verlaufsdatenbank (history.db) hat sich beim Start nicht geöffnet, `
    + 'darum sind die Ausgaben von heute und diesem Monat unbekannt. Bis lynox sie bei einem Neustart wieder öffnet, läuft der Agent nicht, auch nicht für einen Chat. '
    + 'Das lynox-Team bekommt dazu automatisch eine Meldung.' };

  const capVariants: Array<[string, { dailyCapUSD?: number; monthlyCapUSD?: number }, { en: string; de: string }]> = [
    ['both caps set', { dailyCapUSD: 15, monthlyCapUSD: 150 },
      { en: 'the daily budget of $15.00 and the monthly budget of $150.00', de: 'das Tagesbudget von $15.00 und das Monatsbudget von $150.00' }],
    ['both caps at their defaults', {},
      { en: 'the daily budget of $100.00 and the monthly budget of $500.00', de: 'das Tagesbudget von $100.00 und das Monatsbudget von $500.00' }],
    ['only the daily cap set', { dailyCapUSD: 15, monthlyCapUSD: Infinity }, { en: 'the daily budget of $15.00', de: 'das Tagesbudget von $15.00' }],
    ['only the monthly cap set', { dailyCapUSD: Infinity, monthlyCapUSD: 150 }, { en: 'the monthly budget of $150.00', de: 'das Monatsbudget von $150.00' }],
  ];
  for (const [what, caps, named] of capVariants) {
    it(`self-host, ${what}: refuses with the self-host text, word for word, in both languages`, () => {
      vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', undefined);
      configurePersistentBudget({ costProvider: null, ...caps });
      const r = checkPersistentBudget();
      expect(r.allowed).toBe(false);
      expect(r.reason).toBe(selfHost.en(named.en));
      expect(budgetRefusal(r, 'en')).toBe(selfHost.en(named.en));
      expect(budgetRefusal(r, 'de')).toBe(selfHost.de(named.de));
    });
    it(`managed, ${what}: refuses with the managed text, word for word, in both languages`, () => {
      vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test');
      configurePersistentBudget({ costProvider: null, ...caps });
      const r = checkPersistentBudget();
      expect(r.allowed).toBe(false);
      expect(r.reason).toBe(managed.en(named.en));
      expect(budgetRefusal(r, 'en')).toBe(managed.en(named.en));
      expect(budgetRefusal(r, 'de')).toBe(managed.de(named.de));
    });
  }

  it('a reached budget, word for word, in both languages: amounts with two decimals', () => {
    const daily = { allowed: false, todayCostUSD: 15.2, monthCostUSD: 40, dailyLimitUSD: 15, monthlyLimitUSD: 150, cap: 'daily' as const, reason: 'x' };
    expect(budgetRefusal(daily, 'en')).toBe('Daily budget of $15.00 reached, today $15.20.');
    expect(budgetRefusal(daily, 'de')).toBe('Tagesbudget von $15.00 erreicht, heute $15.20.');
    const monthly = { allowed: false, todayCostUSD: 3, monthCostUSD: 151, dailyLimitUSD: 15, monthlyLimitUSD: 150, cap: 'monthly' as const, reason: 'x' };
    expect(budgetRefusal(monthly, 'en')).toBe('Monthly budget of $150.00 reached, this month $151.00.');
    expect(budgetRefusal(monthly, 'de')).toBe('Monatsbudget von $150.00 erreicht, diesen Monat $151.00.');
  });

  it('names the refusal as unknown, also with a cap of $0 that zero spend would "reach"', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 0, monthlyCapUSD: Infinity });
    const r = checkPersistentBudget();
    expect(r.allowed).toBe(false);
    expect(r.cap).toBe('unknown');
    expect(reachedCap(r)).toBe('unknown');
  });

  it('reports the caps it refuses on', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 15, monthlyCapUSD: 150 });
    const r = checkPersistentBudget();
    expect(r.dailyLimitUSD).toBe(15);
    expect(r.monthlyLimitUSD).toBe(150);
  });

  it('refuses a reservation, also for a zero estimate, and holds nothing', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 15 });
    for (const estimate of [5, 0]) {
      const r = reservePersistentBudget(estimate);
      expect(r.allowed).toBe(false);
      expect(r.reservedUSD).toBe(0);
      expect(r.reason).toContain('lynox cannot check');
    }
    expect(getReservedInFlight()).toBe(0);
  });

  it('reports no headroom, not "nothing enforced"', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 15 });
    expect(persistentBudgetHeadroom()).toBe(0);
  });

  it('treats a provider without getCostByDay as no provider', () => {
    configurePersistentBudget({ costProvider: {} as CostQueryProvider, dailyCapUSD: 15 });
    expect(checkPersistentBudget().allowed).toBe(false);
  });

  it('allows when no cap is set: nothing to check, nothing refused', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: Infinity, monthlyCapUSD: Infinity });
    expect(checkPersistentBudget().allowed).toBe(true);
    expect(reservePersistentBudget(5).allowed).toBe(true);
    expect(persistentBudgetHeadroom()).toBeNull();
  });

  it('allows with a provider and spend under the cap (the control for the refusals above)', () => {
    configurePersistentBudget({
      costProvider: { getCostByDay: () => [{ day: today, cost_usd: 1, run_count: 1 }] },
      dailyCapUSD: 15,
    });
    expect(checkPersistentBudget().allowed).toBe(true);
  });

  it('resetPersistentBudget returns to the unconfigured state', () => {
    configurePersistentBudget({ costProvider: null, dailyCapUSD: 15 });
    expect(checkPersistentBudget().allowed).toBe(false);
    resetPersistentBudget();
    expect(checkPersistentBudget().allowed).toBe(true);
  });
});
