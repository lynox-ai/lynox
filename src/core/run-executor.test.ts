import { describe, it, expect, vi } from 'vitest';
import { RunExecutor, DEFAULT_MAX_CONCURRENT_RUNS, MAX_PARKED_RUNS_PER_SLOT } from './run-executor.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';

describe('RunExecutor', () => {
  it('defaults the cap to DEFAULT_MAX_CONCURRENT_RUNS and floors invalid caps to 1', () => {
    expect(new RunExecutor().capacity).toBe(DEFAULT_MAX_CONCURRENT_RUNS);
    expect(new RunExecutor(3).capacity).toBe(3);
    expect(new RunExecutor(0).capacity).toBe(1); // floored
    expect(new RunExecutor(-5).capacity).toBe(1);
    expect(new RunExecutor(2.9).capacity).toBe(2); // floored to int
  });

  it('reports atCapacity only once the cap is reached', () => {
    const ex = new RunExecutor(2);
    expect(ex.atCapacity()).toBe(false);
    ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL);
    expect(ex.atCapacity()).toBe(false);
    expect(ex.activeCount).toBe(1);
    ex.acquire('r2', 't2', () => {}, OWNER_PRINCIPAL);
    expect(ex.atCapacity()).toBe(true);
    expect(ex.activeCount).toBe(2);
  });

  it('release frees a slot so a new run can be acquired', () => {
    const ex = new RunExecutor(1);
    ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL);
    expect(ex.atCapacity()).toBe(true);
    ex.release('r1');
    expect(ex.atCapacity()).toBe(false);
    expect(ex.activeCount).toBe(0);
  });

  it('re-acquiring the same runId replaces the handle without tripping the cap', () => {
    const ex = new RunExecutor(1);
    const first = vi.fn();
    const second = vi.fn();
    ex.acquire('r1', 't1', first, OWNER_PRINCIPAL);
    ex.acquire('r1', 't1', second, OWNER_PRINCIPAL); // takeover rewiring abort — must not count as a 2nd run
    expect(ex.activeCount).toBe(1);
    expect(ex.abort('r1')).toBe(true);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  it('abort invokes the stored handle and returns true; unknown runId returns false', () => {
    const ex = new RunExecutor();
    const abortFn = vi.fn();
    ex.acquire('r1', 't1', abortFn, OWNER_PRINCIPAL);
    expect(ex.abort('r1')).toBe(true);
    expect(abortFn).toHaveBeenCalledOnce();
    // A question the run left open tells a late answer that the run was stopped.
    expect(abortFn).toHaveBeenCalledWith('run_stopped');
    expect(ex.abort('does-not-exist')).toBe(false);
  });

  it('abort swallows a throwing handle (best-effort) and still returns true', () => {
    const ex = new RunExecutor();
    ex.acquire('r1', 't1', () => { throw new Error('boom'); }, OWNER_PRINCIPAL);
    expect(() => ex.abort('r1')).not.toThrow();
    expect(ex.abort('r1')).toBe(true); // still active until released
  });

  it('isActive + activeRunIds reflect the live set', () => {
    const ex = new RunExecutor();
    ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL);
    ex.acquire('r2', 't2', () => {}, OWNER_PRINCIPAL);
    expect(ex.isActive('r1')).toBe(true);
    expect(ex.isActive('rX')).toBe(false);
    expect(ex.activeRunIds().sort()).toEqual(['r1', 'r2']);
    ex.release('r1');
    expect(ex.isActive('r1')).toBe(false);
    expect(ex.activeRunIds()).toEqual(['r2']);
  });

  it('release is idempotent', () => {
    const ex = new RunExecutor();
    ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL);
    ex.release('r1');
    expect(() => ex.release('r1')).not.toThrow();
    expect(ex.activeCount).toBe(0);
  });

  // PRD customer-granted-operator-access §3.13 B8.
  describe('abortEnded — a run ends with its starter\'s grant', () => {
    const grant = (mandateId: string): RequestPrincipal => ({ kind: 'mandate', email: 'eva@example.invalid', mandateId });
    it('aborts a run whose starter\'s grant has ended, and only that', () => {
      const ex = new RunExecutor();
      const ended = vi.fn(); const renewed = vi.fn(); const owners = vi.fn();
      ex.acquire('r-ended', 't1', ended, grant('grant-1'));
      // The same address under a newer, live grant: a different starter.
      ex.acquire('r-renewed', 't1', renewed, grant('grant-2'));
      // The owner's run, in the thread the mandate started.
      ex.acquire('r-owner', 't1', owners, OWNER_PRINCIPAL);
      expect(ex.abortEnded((id) => id === 'grant-2')).toBe(1);
      expect(ended).toHaveBeenCalledOnce();
      // ...and that the access it was asked under ended.
      expect(ended).toHaveBeenCalledWith('mandate_ended');
      expect(renewed).not.toHaveBeenCalled();
      expect(owners).not.toHaveBeenCalled();
    });
    it('counts a run whose abort throws, and goes on to the next', () => {
      const ex = new RunExecutor();
      const next = vi.fn();
      ex.acquire('r1', 't1', () => { throw new Error('boom'); }, grant('grant-1'));
      ex.acquire('r2', 't2', next, grant('grant-1'));
      expect(ex.abortEnded(() => false)).toBe(2);
      expect(next).toHaveBeenCalledOnce();
    });
  });

  describe('runs that wait on their own questions', () => {
    const mandate = { kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' } as unknown as RequestPrincipal;
    const state = (parked: boolean, idle: boolean) => ({ parked: () => parked, idle: () => idle });

    it('does not count an idle run against the cap, and reads it anew on every check', () => {
      const ex = new RunExecutor(1);
      let idle = true;
      ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL, { parked: () => true, idle: () => idle });
      expect(ex.atCapacity()).toBe(false);
      idle = false;
      expect(ex.atCapacity(), 'it calls a model again: it counts').toBe(true);
    });

    it('counts a run acquired without a state, as every run did before', () => {
      const ex = new RunExecutor(1);
      ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL);
      expect(ex.atCapacity()).toBe(true);
    });

    it('is full at the hard bound on held runs, even when every held run is idle', () => {
      const ex = new RunExecutor(2);
      expect(ex.maxHeld).toBe(2 * (1 + MAX_PARKED_RUNS_PER_SLOT));
      for (let i = 0; i < ex.maxHeld - 1; i++) ex.acquire(`r${String(i)}`, `t${String(i)}`, () => {}, OWNER_PRINCIPAL, state(true, true));
      expect(ex.atCapacity()).toBe(false);
      ex.acquire('last', 'tl', () => {}, OWNER_PRINCIPAL, state(true, true));
      expect(ex.atCapacity()).toBe(true);
    });

    it('names only the parked runs of the same starter', () => {
      const ex = new RunExecutor(5);
      ex.acquire('o1', 't1', () => {}, OWNER_PRINCIPAL, state(true, true));
      ex.acquire('o2', 't2', () => {}, OWNER_PRINCIPAL, state(false, false));
      ex.acquire('m1', 't3', () => {}, mandate, state(true, false));
      expect(ex.parkedOf(OWNER_PRINCIPAL)).toBe(1);
      expect(ex.parkedOf(mandate)).toBe(1);
    });

    it('lets a re-acquire of a held run through at the hard bound', () => {
      const ex = new RunExecutor(1);
      ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL, state(true, true));
      ex.acquire('r2', 't2', () => {}, OWNER_PRINCIPAL, state(true, true));
      expect(ex.atCapacity()).toBe(true);
      ex.acquire('r1', 't1', () => {}, OWNER_PRINCIPAL, state(true, true));
      expect(ex.activeCount).toBe(2);
      expect(ex.isActive('r1')).toBe(true);
    });
  });
});

