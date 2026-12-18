import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createManagedHook, MAX_POT_PENDING, POT_BINDING_TTL_MS, POT_REPORT_MAX_AGE_MS, POT_RESERVATION_TTL_MS, SETUP_POT_REFUSED, SHUTDOWN_FLUSH_BUDGET_MS } from './managed-hook.js';
import { RunAdmissionRefusedError } from './run-admission.js';
import type { RunContext } from './engine.js';

const CTX = { modelTier: 'balanced' } as unknown as RunContext;

/**
 * Regression coverage for the idle-tenant staleness oscillation: flush() only
 * refreshes lastSyncedAtMs when there are pending usage reports, so an idle
 * managed tenant relies entirely on the resync heartbeat to stay fresh. A
 * previous `if (!allowed || isStale())` guard meant the clock was only reset
 * AFTER staleness, so a healthy idle tenant oscillated fresh->stale and any
 * run in the stale window was wrongly fail-closed with "control plane
 * unreachable". The heartbeat must fire unconditionally.
 */
describe('managed-hook credit heartbeat', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS']; // default 30s -> stale 300s, resync 150s
    vi.useFakeTimers();
    fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ allowed: true }),
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  function statusCalls(): number {
    return fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('/status')).length;
  }

  it('re-syncs on the heartbeat cadence even while allowed=true and idle', async () => {
    const hook = createManagedHook();
    await hook.onInit?.();
    // onInit performs one status sync.
    expect(statusCalls()).toBe(1);

    // Advance two full resync intervals (~150s each). With the old guard this
    // would NOT re-sync (allowed=true, not yet stale), drifting toward stale.
    await vi.advanceTimersByTimeAsync(150_000);
    expect(statusCalls()).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(statusCalls()).toBeGreaterThanOrEqual(3);

    await hook.onShutdown?.();
  });

  it('does not fail-closed a healthy idle tenant past the staleness threshold', async () => {
    const hook = createManagedHook();
    await hook.onInit?.();

    // Idle past the 300s staleness threshold — no usage reports, so flush()
    // never refreshes the clock; only the heartbeat keeps it fresh.
    await vi.advanceTimersByTimeAsync(305_000);

    // CP is healthy (fetch resolves ok), so a run must NOT be blocked.
    // onBeforeRun is async now (the mirror refuse path awaits a resync) — assert
    // on the promise, not a sync throw (A2/RD-GAP5).
    await expect(hook.onBeforeRun!('run-1', CTX)).resolves.toBeUndefined();

    await hook.onShutdown?.();
  });

  it('fails closed when the control plane is genuinely unreachable past the threshold', async () => {
    const hook = createManagedHook();
    await hook.onInit?.();
    // First sync succeeded; now the CP goes down — every heartbeat rejects.
    fetchSpy.mockRejectedValue(new Error('network down'));

    await vi.advanceTimersByTimeAsync(305_000);

    await expect(hook.onBeforeRun!('run-2', CTX)).rejects.toThrow('lynox cannot reach its billing service right now, so it could not confirm your credit and holds new runs for safety. '
      + 'This usually clears within a minute; runs start again on their own.');

    await hook.onShutdown?.();
  });

  it('says the unreachable billing service in German on a German instance', async () => {
    const hook = createManagedHook({ language: () => 'de' });
    await hook.onInit?.();
    fetchSpy.mockRejectedValue(new Error('network down'));
    await vi.advanceTimersByTimeAsync(305_000);
    await expect(hook.onBeforeRun!('run-2', CTX)).rejects.toThrow('lynox erreicht gerade seinen Abrechnungsdienst nicht und konnte darum dein Guthaben nicht bestätigen. '
      + 'Neue Läufe hält lynox zur Sicherheit an. Meist ist das nach einer Minute vorbei, danach starten sie von selbst wieder.');
    await hook.onShutdown?.();
  });
});

/**
 * M1 — a dropped usage report is un-debited spend (money owed to lynox that the
 * tenant used but was never billed for). The in-memory queue is best-effort, so
 * when a drop is unavoidable it must be LOUD (stderr marker + Bugsink capture +
 * a cumulative counter), not silently erode margin. These prove the drop paths
 * surface the loss instead of swallowing it.
 */
describe('managed-hook usage-drop is loud (M1)', () => {
  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  function dropLogs(spy: ReturnType<typeof vi.spyOn>, reason: string): string[] {
    return spy.mock.calls.map(c => String(c[0])).filter(s => s.includes('DROP') && s.includes(reason));
  }

  it('logs overflow evictions instead of silently dropping them', () => {
    // fetch hangs → the auto-flush at batch size gets stuck (flushing stays
    // true), so the queue can only grow and eventually evict past MAX_PENDING.
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => { /* never resolves */ })));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    const hook = createManagedHook(); // no onInit → no timers
    for (let i = 0; i < 600; i++) hook.onAfterRun?.(`run-${i}`, 0.01, CTX); // 1c each, > MAX_PENDING (500)

    const logs = dropLogs(stderrSpy, 'overflow-evict');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]).toContain('un-debited');
    stderrSpy.mockRestore();
  });

  it('reports spend lost at shutdown after all retries fail', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('cp down')));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    const hook = createManagedHook();
    hook.onAfterRun?.('run-lost', 0.25, CTX); // 25c queued, never flushable

    // Shutdown retries flush 3× (1s apart) then gives up — drive the timers.
    const shutdown = hook.onShutdown?.();
    await vi.advanceTimersByTimeAsync(3_000);
    await shutdown;

    const logs = dropLogs(stderrSpy, 'shutdown-unflushed');
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain('25c'); // the exact un-debited amount surfaced
    stderrSpy.mockRestore();
  });

  /**
   * A shutdown that starts while a flush is sending. `flush()` returns at once while
   * another one runs, so before this the shutdown neither waited for that batch nor
   * counted it: with `pending` empty its retry loop did not run at all, the process
   * exited, and a batch that failed was lost without a word.
   */
  describe('a flush still in flight at shutdown', () => {
    const usagePosts = (spy: ReturnType<typeof vi.fn>): Array<Array<{ run_id: string }>> =>
      spy.mock.calls
        .filter(([url]) => String(url).includes('/internal/usage/') && !String(url).endsWith('/status'))
        .map(([, opts]) => (JSON.parse(String((opts as { body: string }).body)) as { runs: Array<{ run_id: string }> }).runs);

    /** Ten 1c runs: the tenth starts a flush (batch size 10) that is still sending. */
    function queueTenAndStartFlush(hook: ReturnType<typeof createManagedHook>): void {
      for (let i = 0; i < 10; i++) hook.onAfterRun?.(`run-${i}`, 0.01, CTX);
    }

    beforeEach(() => {
      vi.useFakeTimers();
      // `AbortSignal.timeout` runs on a timer the fake clock does not drive; this one does.
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        const c = new AbortController();
        setTimeout(() => { c.abort(new Error(`timed out after ${String(ms)} ms`)); }, ms);
        return c.signal;
      });
    });

    afterEach(() => { vi.restoreAllMocks(); });

    it('waits for it, and retries its batch when it fails', async () => {
      let failFirst!: (err: Error) => void;
      const fetchSpy = vi.fn()
        .mockReturnValueOnce(new Promise((_, reject) => { failFirst = reject; }))
        .mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) });
      vi.stubGlobal('fetch', fetchSpy);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      const hook = createManagedHook();
      queueTenAndStartFlush(hook);
      expect(usagePosts(fetchSpy)).toHaveLength(1);

      let done = false;
      const shutdown = hook.onShutdown!().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toBe(false); // still waiting for the flush in flight
      failFirst(new Error('cp hiccup'));
      await vi.advanceTimersByTimeAsync(0);
      await shutdown;

      const posts = usagePosts(fetchSpy);
      expect(posts).toHaveLength(2);
      expect(posts[1]!.map(r => r.run_id)).toEqual(posts[0]!.map(r => r.run_id));
      expect(dropLogs(stderrSpy, 'DROP')).toHaveLength(0);
    });

    // The next two take the fallback: a real request ends at its own 15 s timeout, so only
    // one that ignores its abort signal is still sending when the budget runs out.
    it('counts it as lost when it is still sending at the end of the budget', async () => {
      // A request that never settles, also not on its abort signal.
      vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => { /* never */ })));
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      const hook = createManagedHook();
      queueTenAndStartFlush(hook);

      let done = false;
      const shutdown = hook.onShutdown!().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FLUSH_BUDGET_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      await shutdown;

      const logs = dropLogs(stderrSpy, 'shutdown-unflushed');
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('10 report(s), 10c');
    });

    it('takes the wait out of the budget: the retries get only what is left', async () => {
      // The flush in flight fails after 40 s; every retry hangs until its own timeout.
      let failFirst!: (err: Error) => void;
      const fetchSpy = vi.fn()
        .mockReturnValueOnce(new Promise((_, reject) => { failFirst = reject; }))
        .mockImplementation((_url: string, opts: { signal: AbortSignal }) => new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => { reject(opts.signal.reason as Error); });
        }));
      vi.stubGlobal('fetch', fetchSpy);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      const hook = createManagedHook();
      queueTenAndStartFlush(hook);

      let done = false;
      const shutdown = hook.onShutdown!().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(40_000);
      failFirst(new Error('cp hiccup'));
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FLUSH_BUDGET_MS - 40_000);
      expect(done).toBe(true); // 48 s in all, not 40 s plus three full attempts
      await shutdown;

      expect(vi.mocked(AbortSignal.timeout).mock.calls.at(-1)![0]).toBeLessThanOrEqual(8_000);
      const logs = dropLogs(stderrSpy, 'shutdown-unflushed');
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('10 report(s), 10c');
    });

    it('waits for a flush that a run finishing during the shutdown starts', async () => {
      // The first attempt fails at once. During the pause after it, a run finishes and
      // its tenth report starts a flush of its own; that one fails a few seconds later.
      let failSecond!: (err: Error) => void;
      const fetchSpy = vi.fn()
        .mockRejectedValueOnce(new Error('cp down'))
        .mockReturnValueOnce(new Promise((_, reject) => { failSecond = reject; }))
        .mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) });
      vi.stubGlobal('fetch', fetchSpy);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      const hook = createManagedHook();
      for (let i = 0; i < 3; i++) hook.onAfterRun?.(`early-${i}`, 0.01, CTX);

      let done = false;
      const shutdown = hook.onShutdown!().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(usagePosts(fetchSpy)).toHaveLength(1); // first attempt, failed, batch back in `pending`
      for (let i = 0; i < 7; i++) hook.onAfterRun?.(`late-${i}`, 0.01, CTX);
      expect(usagePosts(fetchSpy)).toHaveLength(2); // the run's own flush, now sending

      await vi.advanceTimersByTimeAsync(3_000);
      expect(done).toBe(false); // still waiting for that flush
      failSecond(new Error('cp hiccup'));
      await vi.advanceTimersByTimeAsync(0);
      await shutdown;

      const posts = usagePosts(fetchSpy);
      expect(posts).toHaveLength(3);
      expect(posts[2]!.map(r => r.run_id).sort()).toEqual(posts[1]!.map(r => r.run_id).sort());
      expect(posts[2]).toHaveLength(10);
      expect(dropLogs(stderrSpy, 'DROP')).toHaveLength(0);
    });
  });
});

/**
 * L-LE-3 — bill exact whole cents with a carried sub-cent remainder. The old
 * `Math.max(1, Math.round(costUsd * 100))` floored every run to >= 1 cent, so a
 * $0.001 run was billed 1c (10x) and per-helper debits multiplied the overcharge.
 */
describe('managed-hook sub-cent billing (L-LE-3)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
    fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  // Every cost_cents actually reported to the CP across all flush POSTs.
  function flushedRuns(): Array<{ run_id: string; cost_cents: number }> {
    const runs: Array<{ run_id: string; cost_cents: number }> = [];
    for (const [url, opts] of fetchSpy.mock.calls) {
      const u = String(url);
      const body = (opts as { body?: string } | undefined)?.body;
      if (u.includes('/internal/usage/') && !u.endsWith('/status') && body) {
        const parsed = JSON.parse(body) as { runs?: Array<{ run_id: string; cost_cents: number }> };
        if (Array.isArray(parsed.runs)) runs.push(...parsed.runs);
      }
    }
    return runs;
  }

  it('does not bill a lone sub-cent run — it carries to the next', async () => {
    const hook = createManagedHook();
    hook.onAfterRun?.('r1', 0.001, CTX); // 0.1c — the old floor billed this as 1c
    await hook.onShutdown?.();
    expect(flushedRuns()).toHaveLength(0);
  });

  it('accumulates sub-cent runs into one exact cent (no per-helper amplification)', async () => {
    const hook = createManagedHook();
    // Ten $0.001 runs = $0.01 of real spend. The old floor billed 10 x 1c = 10c.
    for (let i = 0; i < 10; i++) hook.onAfterRun?.(`r${i}`, 0.001, CTX);
    await hook.onShutdown?.();
    const total = flushedRuns().reduce((n, r) => n + r.cost_cents, 0);
    expect(total).toBe(1);
  });

  it('carries the fractional remainder across runs', async () => {
    const hook = createManagedHook();
    hook.onAfterRun?.('a', 0.006, CTX); // 0.6c → carried, no report
    hook.onAfterRun?.('b', 0.006, CTX); // 1.2c → 1c reported, 0.2c carried
    await hook.onShutdown?.();
    const runs = flushedRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cost_cents).toBe(1);
  });

  it('bills a whole-cent run exactly (normal case unchanged)', async () => {
    const hook = createManagedHook();
    hook.onAfterRun?.('x', 0.03, CTX); // 3c exactly
    await hook.onShutdown?.();
    const runs = flushedRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cost_cents).toBe(3);
  });

  it('never over-bills a large batch of sub-cent runs vs the real spend', async () => {
    const hook = createManagedHook();
    // 250 runs at $0.004 = $1.00 real. Old floor: 250c. Exact: 100c.
    for (let i = 0; i < 250; i++) hook.onAfterRun?.(`r${i}`, 0.004, CTX);
    await hook.onShutdown?.();
    const total = flushedRuns().reduce((n, r) => n + r.cost_cents, 0);
    expect(total).toBe(100);
  });

  it('ignores non-finite costs (NaN / Infinity) without polluting the carry', async () => {
    const hook = createManagedHook();
    hook.onAfterRun?.('nan', Number.NaN, CTX);
    hook.onAfterRun?.('inf', Number.POSITIVE_INFINITY, CTX);
    hook.onAfterRun?.('ok', 0.02, CTX); // a real 2c run still bills correctly
    await hook.onShutdown?.();
    const runs = flushedRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cost_cents).toBe(2);
  });

  it('does not double-count a run fired twice with the same id (failed-run double-fire)', async () => {
    const hook = createManagedHook();
    // The failed-run path can re-fire onAfterRun with the SAME run_id after the
    // success path already fired it. The CP dedups whole-cent reports by run_id,
    // but a sub-cent fire emits no report — so without the accumulator's own
    // dedup the re-fire would add this run's 0.6c into the carry a second time.
    hook.onAfterRun?.('run-x', 0.006, CTX);
    hook.onAfterRun?.('run-x', 0.006, CTX); // duplicate — must be ignored
    // Three more distinct 0.6c runs. Deduped: 0.6 x 4 = 2.4c → 2c billed.
    // WITHOUT the dedup the duplicate adds 0.6c → 3.0c → 3c (an over-bill).
    for (const id of ['a', 'b', 'c']) hook.onAfterRun?.(id, 0.006, CTX);
    await hook.onShutdown?.();
    const total = flushedRuns().reduce((n, r) => n + r.cost_cents, 0);
    expect(total).toBe(2);
  });
});

/**
 * The local balance mirror. A best-effort bounded local
 * tightening of the coarse ≤5-min allow-boolean: it can only REFUSE more, never
 * admit what `!isStale() && allowed` already refuses. Each test pins one of the
 * §7 build invariants (i–iv) or a §4.2 verify-done clause. The CP stays the exact
 * authority; the mirror closes the burst window between syncs.
 */
describe('managed-hook balance mirror', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let statusBalance: number | null;
  let statusAllowed: boolean;
  // What the CP states about the gate. `'balance'` is the current control
  // plane; `undefined` omits the key entirely (a control plane from before the
  // field existed); anything else is what a broken reply would carry.
  let statusGate: unknown;

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
    statusBalance = 50; // 50c default entitlement
    statusAllowed = true;
    statusGate = 'balance';
    fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (String(url).endsWith('/status')) {
        const body: Record<string, unknown> = { allowed: statusAllowed, balance_cents: statusBalance };
        if (statusGate !== undefined) body['spend_gate'] = statusGate;
        return Promise.resolve({ ok: true, json: async () => body });
      }
      // flush POST — its balance is deliberately unreliable and the mirror ignores it.
      return Promise.resolve({ ok: true, json: async () => ({ allowed: statusAllowed, balance_cents: 0 }) });
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  const statusCalls = (): number =>
    fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('/status')).length;

  it('refuses a run when a burst drains the mirror ≤0 between CP syncs (verify-done)', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // one /status → mirror = 50c
    // A $0.60 run debits 60c locally with no intervening /status: mirror 50 → -10.
    hook.onAfterRun?.('r1', 0.60, CTX);
    statusBalance = -10; // what the CP holds once the refuse path's flush has been debited
    await expect(hook.onBeforeRun!('run-x', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });

  it('says the refusal in the instance\'s language, read at each refusal', async () => {
    let language: 'de' | 'en' = 'de';
    const hook = createManagedHook({ language: () => language });
    await hook.onInit?.();
    hook.onAfterRun?.('r1', 0.60, CTX);
    statusBalance = -10;
    const refused = async (id: string): Promise<string> => {
      try { await hook.onBeforeRun!(id, CTX); } catch (err: unknown) { return (err as Error).message; }
      return 'admitted';
    };
    expect(await refused('run-x')).toBe('Das KI-Budget für diesen Zeitraum ist aufgebraucht. Kauf ein Guthaben-Paket, um gleich weiterzumachen, '
      + 'oder warte auf deinen nächsten Abrechnungszeitraum.\nDein Konto: https://lynox.ai/managed/account');
    language = 'en';
    expect(await refused('run-y')).toBe('AI budget for this period reached. Buy a credit pack to continue now, or wait for your next billing cycle.\n'
      + 'Manage your account at https://lynox.ai/managed/account');
    await hook.onShutdown?.();
  });

  it('the first run after a credit-pack purchase is admitted once the resync re-anchors the mirror above 0', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10
    statusBalance = 200; // customer buys a credit pack; the CP now reports 200c
    fetchSpy.mockClear();
    // Refused on the cached mirror, the run forces one flush→/status; the same predicate
    // over the re-anchored mirror (200 − 0 pending) admits it.
    await expect(hook.onBeforeRun!('run-1', CTX)).resolves.toBeUndefined();
    expect(statusCalls()).toBe(1);
    await hook.onShutdown?.();
  });

  it('a resync that leaves the mirror at or below 0 refuses the run', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10, one 60c report pending
    // The resync flushes that report and the CP debits it: its fresh answer is `allowed`
    // with 50 − 60 = −10 left. Only the mirror term refuses here.
    statusBalance = -10;
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls()).toBe(1);
    await hook.onShutdown?.();
  });

  it('a fresh /status with credit left still refuses when what is not yet debited spends it', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10, one 60c report pending
    // The CP is up and still reports 50c, but the refuse path's flush fails, so the 60c
    // report stays pending and the re-anchor subtracts it: 50 − 60 = −10.
    fetchSpy.mockImplementation((url: string) => {
      if (String(url).endsWith('/status')) {
        return Promise.resolve({ ok: true, json: async () => ({ allowed: true, balance_cents: 50, spend_gate: 'balance' }) });
      }
      return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
    });
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls(), 'positive control: the fresh /status was read').toBe(1);
    await hook.onShutdown?.();
  });

  it('is a no-op for BYOK/hosted (null balance never mints a mirror)', async () => {
    statusBalance = null; // BYOK/hosted — no CP entitlement
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror stays undefined
    hook.onAfterRun?.('r1', 5.00, CTX); // huge cost, but no mirror to decrement
    await expect(hook.onBeforeRun!('run-x', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });

  // ── An ALREADY-ANCHORED mirror meeting the CP's gate statement ──────────────
  //
  // The case above starts cold. These do not, and that is the whole difference:
  // the mirror can only ever go DOWN once anchored (`onAfterRun` decrements,
  // `onBeforeRun` refuses), and the re-anchor is the only thing that can raise
  // it. So what the re-anchor does on a non-numeric balance decides whether an
  // account that stops being balance-gated is released (comp) or stays frozen
  // — and whether a container that should NOT be released can be released by
  // accident. The two signals are kept apart on purpose:
  //
  //   `spend_gate: 'none'`        → a POSITIVE statement → clear
  //   `balance_cents: null` alone → a provider-type fact  → keep
  //
  // #1102 cleared on the bare null and was reversed here: the null also reaches
  // a container that holds the pooled key while its instance row says
  // otherwise, and clearing left that container with no bound at all.

  it('clears an anchored mirror on `spend_gate: "none"` — a comp is metered but never refused', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c, anchored from a number
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c: gated

    // The CP now states the account is not balance-gated. The balance it sends
    // is the REAL one — negative — so anchoring on it would refuse: this is the
    // case that proves the gate statement is read BEFORE the number.
    statusBalance = -250;
    statusGate = 'none';
    await hook.onShutdown?.(); // stop the first timer pair before re-init
    await hook.onInit?.();

    // MUTATION THIS KILLS (a): dropping the `spend_gate === 'none'` branch —
    // the -250 anchors, run-b is refused.
    // MUTATION THIS KILLS (b): swapping the order (number first, then gate) —
    // same outcome, the number wins and refuses.
    await expect(hook.onBeforeRun!('run-b', CTX)).resolves.toBeUndefined();

    // And it stays ungated: further spend must not re-arm a mirror that is gone.
    hook.onAfterRun?.('r2', 5.00, CTX);
    await expect(hook.onBeforeRun!('run-c', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });

  it('a bare null balance does NOT clear an anchored mirror — it is a provider-type fact, not a release', async () => {
    // A control plane from before `spend_gate` existed (the key is absent), or
    // a current one answering its non-managed branch for a container that
    // still holds the pooled key. Either way: no positive statement, no clear.
    // The freeze is bounded (the mirror keeps decrementing to its floor and a
    // restart re-anchors); a clear would have been unbounded.
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c

    statusBalance = null;
    statusGate = undefined; // legacy reply: `{ allowed, balance_cents: null }`
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c

    // The refuse fires a forced flush→/status; that /status now carries the
    // null. Under #1102's branch it would clear the mirror right there, and
    // run-b below would be admitted. Under the current code it keeps -10c.
    await expect(hook.onBeforeRun!('run-a', CTX)).rejects.toThrow(/budget for this period reached/i);
    // MUTATION THIS KILLS: re-adding `else if (data.balance_cents === null) mirror = undefined`.
    await expect(hook.onBeforeRun!('run-b', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });

  it('only the exact token `"none"` releases — `"unfunded"` and every near-miss keep the guard armed', async () => {
    // `'unfunded'` is the CP's "no statement" token and must behave like an
    // absent key. `'NONE'`, `'None'`, `'none '`, `'balance'`-with-a-null-balance,
    // a boolean: each is what a careless emitter or a loosened comparison would
    // produce. A `typeof data.spend_gate === 'string'` rewrite, or a
    // `.toLowerCase()` "tolerance", passes the comp test above and admits these.
    for (const junk of ['unfunded', 'NONE', 'None', 'none ', 'balance', true, 1, {}]) {
      const hook = createManagedHook();
      statusBalance = 50;
      statusGate = 'balance';
      await hook.onInit?.(); // mirror = 50c
      hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c

      statusBalance = null;
      statusGate = junk;
      await hook.onShutdown?.();
      await hook.onInit?.();

      // MUTATION THIS KILLS: loosening the `=== 'none'` comparison in any
      // direction (case-folding, trimming, truthiness, typeof-string), or
      // treating `'unfunded'` as a release.
      await expect(hook.onBeforeRun!('run-x', CTX), JSON.stringify(junk))
        .rejects.toThrow(/budget for this period reached/i);
      await hook.onShutdown?.();
    }
  });

  it('a body WITHOUT `spend_gate` still anchors on a numeric balance — an older control plane keeps gating', async () => {
    // The window in which an older control plane omits the field: every numeric
    // balance arrives without a token and must gate exactly as before.
    // MUTATION THIS KILLS: `else if (data.spend_gate === 'balance' &&
    // typeof data.balance_cents === 'number')` — every other test in this
    // block sends `'balance'`, so only this one sees the difference.
    const hook = createManagedHook();
    statusGate = undefined;
    statusBalance = 50;
    await hook.onInit?.(); // anchored at 50c from a legacy body
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c
    statusBalance = -10; // the CP after debiting the flushed report, still without a token
    await expect(hook.onBeforeRun!('run-x', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });

  it('`"none"` releases on the token alone — a null balance beside it changes nothing', async () => {
    // The token is the statement; `balance_cents` is not consulted once it is
    // read. MUTATION THIS KILLS: `spend_gate === 'none' && typeof
    // data.balance_cents === 'number'` — which would turn a comp reply with a
    // null balance back into a frozen mirror.
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c

    statusBalance = null;
    statusGate = 'none';
    await hook.onShutdown?.();
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('run-x', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });

  it('`"none"` does not override `allowed: false` — the two terms stay independent', async () => {
    // `allowed` can go false for reasons other than money (a suspended
    // account); the gate token must not be read as "allowed". This pins the
    // independence only — both refuse paths throw the same message, so it does
    // not distinguish WHICH term refused.
    const hook = createManagedHook();
    statusBalance = -250;
    statusGate = 'none';
    statusAllowed = false;
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('run-x', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });

  it('a malformed /status does NOT clear the mirror — the guard stays armed', async () => {
    // The other half of the branch, and the one a careless fix loses. An absent
    // or non-null non-numeric `balance_cents` is a broken response, not a signal.
    // Treating it as "not balance-gated" would let ONE degraded CP reply switch
    // the local overspend guard off, which is strictly worse than the freeze.
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c

    // /status starts answering 200 OK with the field missing entirely.
    fetchSpy.mockImplementation((url: string) => {
      if (String(url).endsWith('/status')) {
        return Promise.resolve({ ok: true, json: async () => ({ allowed: true }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ allowed: true, balance_cents: 0 }) });
    });
    await hook.onInit?.();

    // MUTATION THIS KILLS: widening the branch to a bare `else { mirror = undefined; }`.
    // That reads as a simplification and silently disarms the spend guard.
    await expect(hook.onBeforeRun!('run-x', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });

  it('a non-null NON-NUMBER does not clear it either — `typeof x === "object"` is not the test', async () => {
    // The gap the ABSENT case above leaves open, and it is not academic:
    // `typeof null === 'object'`, so `else if (typeof data.balance_cents ===
    // 'object')` looks like a faithful rewrite of the null check, passes every
    // other test in this file, and additionally clears the mirror on `{}` or
    // `[]` — a malformed reply disarming the guard, which is the one outcome the
    // branch comment rules out. Found by mutating the line, not by reading it.
    // Driven through the harness's own `statusBalance` seam rather than by
    // replacing the fetch mock: a replacement survives the loop iteration and
    // silently stops the NEXT case from anchoring at all, so every later
    // assertion passes for the wrong reason. (It did, on the first draft.)
    for (const junk of [{}, [], 'none', true]) {
      const hook = createManagedHook();
      statusBalance = 50;
      await hook.onInit?.(); // mirror = 50c
      hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10c

      statusBalance = junk as unknown as number; // a broken reply, not a signal
      await hook.onInit?.();

      await expect(hook.onBeforeRun!('run-x', CTX), JSON.stringify(junk))
        .rejects.toThrow(/budget for this period reached/i);
      await hook.onShutdown?.();
    }
  });

  it('refuse path resyncs flush→status, /status the last writer, and touches only those endpoints (§7 iii/iv)', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c
    statusBalance = -10; // the CP after debiting the flushed report
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10, pending has one 60c report
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-x', CTX)).rejects.toThrow(/budget for this period reached/i);
    const calls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]!.endsWith('/status')).toBe(false); // flush POST FIRST
    expect(calls[1]!.endsWith('/status')).toBe(true); // then authoritative /status
    // No endpoint other than the flush POST + /status GET is hit on the refuse path.
    expect(calls.every(u => u.endsWith('/status') || u.includes(`/internal/usage/inst-1`))).toBe(true);
    await hook.onShutdown?.();
  });

  it('coalesces forced resyncs so repeated refuses can not fetch-storm the CP (verify-done, S2)', async () => {
    statusBalance = 0; // depleted — every run refuses
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 0
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    await expect(hook.onBeforeRun!('run-2', CTX)).rejects.toThrow(/budget for this period reached/i);
    // Two refuses in the same coalesce window → exactly ONE forced /status.
    expect(statusCalls()).toBe(1);
    await hook.onShutdown?.();
  });

  it('checks staleness BEFORE the mirror (§7 i) — a stale CP refuses with the unreachable message, not budget', async () => {
    vi.useFakeTimers();
    const hook = createManagedHook();
    await hook.onInit?.(); // mirror = 50c, clock fresh, timers started
    hook.onAfterRun?.('r1', 0.60, CTX); // mirror → -10 (would trip the budget refuse)
    await hook.onShutdown?.(); // stop the heartbeat timers so advancing the clock cannot resync
    fetchSpy.mockRejectedValue(new Error('network down')); // CP now unreachable
    vi.advanceTimersByTime(305_000); // clock past the 300s staleness threshold; nothing resyncs it
    // isStale() is evaluated first, so the message is the staleness one — the mirror
    // term (mirror ≤ 0) is never reached even though it would refuse.
    await expect(hook.onBeforeRun!('run-x', CTX)).rejects.toThrow(/cannot reach its billing service/i);
  });
});

describe('managed-hook refused by the CP (`allowed: false`)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let statusAllowed: boolean;
  let statusBalance: number;
  let statusOk: boolean;
  // What the flush POST answers. The gate must not decide on it: its `allowed` is not the
  // /status answer, and the flush's balance is not read at all.
  let flushAllowed: boolean;

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
    statusAllowed = false;
    statusBalance = 0;
    statusOk = true;
    flushAllowed = false;
    fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (String(url).endsWith('/status')) {
        if (!statusOk) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
        return Promise.resolve({ ok: true, json: async () => ({ allowed: statusAllowed, balance_cents: statusBalance, spend_gate: 'balance' }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ allowed: flushAllowed, balance_cents: 0 }) });
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  const statusCalls = (): number =>
    fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('/status')).length;

  it('the first run after a credit-pack purchase is admitted on the CP\'s fresh answer', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // allowed: false, cached
    statusAllowed = true; // the customer buys a pack; the CP now allows
    statusBalance = 500;
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).resolves.toBeUndefined();
    expect(statusCalls()).toBe(1);
    await hook.onShutdown?.();
  });

  it('refuses when the fresh answer is still `allowed: false`, and resyncs at most once per 30 s', async () => {
    vi.useFakeTimers();
    const hook = createManagedHook();
    await hook.onInit?.();
    await hook.onShutdown?.(); // stop the heartbeat, so only the refuse path fetches
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    await expect(hook.onBeforeRun!('run-2', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls()).toBe(1);
    // Still inside the window: no new resync, so a pack bought now is not seen yet.
    statusAllowed = true;
    statusBalance = 500;
    vi.advanceTimersByTime(29_000);
    await expect(hook.onBeforeRun!('run-3', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls()).toBe(1);
    // Past it: the next refused run asks again and is admitted on the answer.
    vi.advanceTimersByTime(1_000);
    await expect(hook.onBeforeRun!('run-4', CTX)).resolves.toBeUndefined();
    expect(statusCalls()).toBe(2);
  });

  // On the refuse path /status is the last writer of `allowed`. Both cases keep the mirror
  // well above 0, so only `allowed` decides, and the flush is the one writer saying `true`.
  it('a flush that answers `allowed: true` admits nothing when the /status read fails', async () => {
    statusBalance = 500;
    const hook = createManagedHook();
    await hook.onInit?.(); // allowed: false, mirror 500
    hook.onAfterRun?.('r1', 0.05, CTX); // something pending, so the refuse path's flush posts
    flushAllowed = true;
    statusOk = false;
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    // Positive control: the flush did post and did answer `allowed: true`.
    expect(fetchSpy.mock.calls.some(([url]) => !String(url).endsWith('/status'))).toBe(true);
    expect(statusCalls()).toBe(1);
    await hook.onShutdown?.();
  });

  it('a flush that answers `allowed: true` admits nothing when the /status read after it says `false`', async () => {
    statusBalance = 500;
    const hook = createManagedHook();
    await hook.onInit?.(); // allowed: false, mirror 500
    hook.onAfterRun?.('r1', 0.05, CTX);
    flushAllowed = true; // the flush says yes, the /status read after it still says no
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    const calls = fetchSpy.mock.calls.map(([url]) => String(url).endsWith('/status') ? 'status' : 'flush');
    expect(calls).toEqual(['flush', 'status']);
    await hook.onShutdown?.();
  });

  it('a /status whose `allowed` is not the boolean `true` admits nothing', async () => {
    statusBalance = 500;
    const hook = createManagedHook();
    await hook.onInit?.(); // allowed: false, mirror 500
    statusAllowed = 'yes' as unknown as boolean; // a malformed answer: truthy, not `true`
    fetchSpy.mockClear();
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls(), 'positive control: the malformed /status was read').toBe(1);
    // Nor is it kept as an open gate: the next run, inside the window and so without a
    // resync, is refused on the cached state too.
    await expect(hook.onBeforeRun!('run-2', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls()).toBe(1);
    await hook.onShutdown?.();
  });

  it('a flush whose `allowed` is not the boolean `true` does not open the gate either', async () => {
    statusBalance = 500;
    const hook = createManagedHook();
    await hook.onInit?.(); // allowed: false, mirror 500
    hook.onAfterRun?.('r1', 0.05, CTX); // pending, so the refuse path's flush posts
    flushAllowed = 'yes' as unknown as boolean;
    statusOk = false; // only the flush answers
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    await expect(hook.onBeforeRun!('run-2', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(fetchSpy.mock.calls.some(([url]) => !String(url).endsWith('/status')), 'positive control: the flush posted').toBe(true);
    await hook.onShutdown?.();
  });

  it('a run admitted on a fresh `allowed: true` still faces the balance mirror', async () => {
    const hook = createManagedHook();
    await hook.onInit?.(); // allowed: false
    statusAllowed = true; // the CP allows, but reports no balance left
    statusBalance = 0;
    await expect(hook.onBeforeRun!('run-1', CTX)).rejects.toThrow(/budget for this period reached/i);
    expect(statusCalls(), 'positive control: the refusal came after a fresh /status').toBeGreaterThanOrEqual(2);
    await hook.onShutdown?.();
  });
});

/**
 * Contract fixture pair (K-W2, PRD-CORE-PRO-CONTRACT §2.3 #1/#2).
 *
 * The golden fixtures in `src/contract/fixtures/` are shared bytes: the control
 * plane's pair tests assert its REAL route handlers accept/produce them, and
 * these tests drive the engine's REAL serializer/parser against the same files.
 * A field rename on either side fails one of the two suites before it ships.
 */
describe('managed-hook contract fixtures (K-W2)', () => {
  const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../contract/fixtures');
  const load = (name: string): unknown =>
    JSON.parse(readFileSync(resolve(fixturesDir, name), 'utf8'));

  let fetchSpy: ReturnType<typeof vi.fn>;
  // Hooks whose onInit started real intervals — shut down in afterEach even
  // when an assertion rejects mid-test, so no live timer pins the worker.
  let liveHooks: Array<ReturnType<typeof createManagedHook>> = [];
  const mkHook = (opts: Parameters<typeof createManagedHook>[0] = {}): ReturnType<typeof createManagedHook> => {
    const hook = createManagedHook(opts);
    liveHooks.push(hook);
    return hook;
  };

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
  });

  afterEach(async () => {
    for (const hook of liveHooks) await hook.onShutdown?.();
    liveHooks = [];
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  it('the REAL flush serializer produces exactly the usage-flush-request fixture (generator test)', async () => {
    fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    // Seed the two runs the fixture describes: 3c on `balanced`, 12c on `deep`.
    hook.onAfterRun?.('TEST-RUN-0001', 0.03, { modelTier: 'balanced' } as unknown as RunContext);
    hook.onAfterRun?.('TEST-RUN-0002', 0.12, { modelTier: 'deep' } as unknown as RunContext);
    await hook.onShutdown?.(); // final flush
    const flushCall = fetchSpy.mock.calls.find(([url]) => {
      const u = String(url);
      return u.includes('/internal/usage/') && !u.endsWith('/status');
    });
    expect(flushCall).toBeDefined();
    const body = JSON.parse(String((flushCall![1] as { body: string }).body)) as unknown;
    expect(body).toEqual(load('usage-flush-request.json'));
  });

  it('the REAL flush serializer produces exactly the usage-flush-request.grouped fixture (generator test)', async () => {
    fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    // A run reporting in its own group, a helper of that run, and a report with no group.
    hook.onAfterRun?.('TEST-RUN-0001', 0.03, { modelTier: 'balanced', runGroupId: 'TEST-RUN-0001' } as unknown as RunContext);
    hook.onAfterRun?.('TEST-RUN-0002', 0.05, { modelTier: 'fast', runGroupId: 'TEST-RUN-0001' } as unknown as RunContext);
    hook.onAfterRun?.('TEST-RUN-0003', 0.12, { modelTier: 'deep' } as unknown as RunContext);
    await hook.onShutdown?.(); // final flush
    const flushCall = fetchSpy.mock.calls.find(([url]) => {
      const u = String(url);
      return u.includes('/internal/usage/') && !u.endsWith('/status');
    });
    expect(flushCall).toBeDefined();
    const body = JSON.parse(String((flushCall![1] as { body: string }).body)) as unknown;
    // The field appears only where the group differs from the report's own id: a run in its
    // own group reports exactly the bytes it reported before groups existed.
    expect(body).toEqual(load('usage-flush-request.grouped.json'));
  });

  it('the REAL pot serializer produces exactly the setup-pot-flush-request fixture, on the pot route (generator test)', async () => {
    fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true, balance_cents: 500, spend_gate: 'balance', setup_pot_remaining_cents: 100 }) });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.();
    // Two calls lynox pays for; the second a helper of the first run's group.
    const first = { modelTier: 'fast', pot: 'setup', maxCostCents: 10 } as unknown as RunContext;
    const helper = { modelTier: 'fast', pot: 'setup', maxCostCents: 10, runGroupId: 'TEST-RUN-0001' } as unknown as RunContext;
    await hook.onBeforeRun!('TEST-RUN-0001', first);
    hook.onAfterRun?.('TEST-RUN-0001', 0.07, first);
    await hook.onBeforeRun!('TEST-RUN-0002', helper);
    hook.onAfterRun?.('TEST-RUN-0002', 0.04, helper);
    await hook.onShutdown?.();
    const potCall = fetchSpy.mock.calls.find(([url]) => String(url) === 'https://cp.test/internal/usage/inst-1/setup-pot');
    expect(potCall).toBeDefined();
    expect(JSON.parse(String((potCall![1] as { body: string }).body)) as unknown).toEqual(load('setup-pot-flush-request.json'));
    expect(fetchSpy.mock.calls.filter(([url]) => String(url) === 'https://cp.test/internal/usage/inst-1'), 'nothing on the usage route').toEqual([]);
  });

  it('the REAL /status parser reads the setup pot off the managed fixture: a call up to what is left is admitted', async () => {
    fetchSpy = vi.fn().mockImplementation((url: unknown) => Promise.resolve({
      ok: true,
      json: async () => load(String(url).endsWith('/status') ? 'usage-status-response.managed.json' : 'usage-flush-response.json'),
    }));
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.();
    const pot = (maxCostCents: number) => ({ modelTier: 'fast', pot: 'setup', maxCostCents }) as unknown as RunContext;
    // The fixture states 7650c left: one cent more is not admitted, exactly that is. The refusal
    // comes first, on a pot nothing holds yet, so a parser that reads more than 7650 fails it.
    await expect(hook.onBeforeRun!('TEST-RUN-0002', pot(7651))).rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('TEST-RUN-0001', pot(7650))).resolves.toBeDefined();
    await hook.onShutdown?.();
  });

  it('the REAL pot parser reads what is left off the setup-pot-flush-response fixture', async () => {
    // The status answer states no pot, so only the pot route's answer can make the call admissible.
    // To get a pot report out at all, the pot must be stated once: the first status states it, the
    // second does not.
    let statusPot: number | undefined = 100;
    fetchSpy = vi.fn().mockImplementation((url: unknown) => Promise.resolve({
      ok: true,
      json: async () => (String(url).endsWith('/status')
        ? { allowed: true, balance_cents: 100, spend_gate: 'balance', ...(statusPot !== undefined ? { setup_pot_remaining_cents: statusPot } : {}) }
        : load('setup-pot-flush-response.json')),
    }));
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.();
    const ctx = { modelTier: 'fast', pot: 'setup', maxCostCents: 10 } as unknown as RunContext;
    await hook.onBeforeRun!('TEST-RUN-0001', ctx);
    hook.onAfterRun?.('TEST-RUN-0001', 0.07, ctx);
    statusPot = undefined;
    await hook.onInit?.();
    const big = { modelTier: 'fast', pot: 'setup', maxCostCents: 7000 } as unknown as RunContext;
    await expect(hook.onBeforeRun!('TEST-RUN-0002', big), 'positive control: no statement').rejects.toThrow(SETUP_POT_REFUSED);
    await hook.onShutdown?.(); // the pot route answers 7639c left
    await expect(hook.onBeforeRun!('TEST-RUN-0003', big)).resolves.toBeDefined();
  });

  it('the group is taken when the run reports, not when the batch is flushed', async () => {
    fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    const ctx = { modelTier: 'fast', runGroupId: 'TEST-RUN-0001' } as unknown as RunContext;
    hook.onAfterRun?.('TEST-RUN-0002', 0.05, ctx);
    (ctx as { runGroupId?: string }).runGroupId = 'TEST-RUN-0009';
    await hook.onShutdown?.();
    const flushCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/internal/usage/') && !String(url).endsWith('/status'));
    const body = JSON.parse(String((flushCall![1] as { body: string }).body)) as { runs: Array<{ run_group_id?: string }> };
    expect(body.runs[0]!.run_group_id).toBe('TEST-RUN-0001');
  });

  it('the REAL flush parser dereferences `allowed` off the usage-flush-response fixture', async () => {
    // No onInit: the hook starts allowed=false + stale. The ONLY state writer
    // in this test is flush() parsing the fixture — if the fixture's `allowed`
    // key were renamed, `data.allowed` would be undefined, the run below would
    // be refused, and this test would fail (the rename-fails-both-sides probe).
    fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => load('usage-flush-response.json') });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    hook.onAfterRun?.('TEST-RUN-0001', 0.03, CTX);
    await hook.onShutdown?.(); // flushes through the fixture response → allowed=true, fresh
    await expect(hook.onBeforeRun!('TEST-RUN-0002', CTX)).resolves.toBeUndefined();
  });

  it('the REAL /status parser consumes the managed fixture: allowed + balance anchor the mirror', async () => {
    // The fixture's balance is fixed bytes and cannot fall when a flush is debited, so
    // after the anchor the CP stops answering /status: the refuse below is decided by the
    // mirror anchored from the fixture, not by a re-read of it.
    let statusUp = true;
    fetchSpy = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url);
      if (u.endsWith('/status')) {
        if (!statusUp) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
        return Promise.resolve({ ok: true, json: async () => load('usage-status-response.managed.json') });
      }
      return Promise.resolve({ ok: true, json: async () => load('usage-flush-response.json') });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.();
    // Fixture says allowed:true, balance 2985c → a run is admitted.
    await expect(hook.onBeforeRun!('TEST-RUN-0001', CTX)).resolves.toBeUndefined();
    // The mirror anchored on the fixture's balance_cents: spending past it
    // (2985c = $29.85 → $30 spend drives the mirror ≤ 0) refuses the next run.
    hook.onAfterRun?.('TEST-RUN-0002', 30, CTX);
    statusUp = false;
    await expect(hook.onBeforeRun!('TEST-RUN-0003', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });

  it('the REAL /status parser hands exact_held on to the re-assert: false from the fixture, null when absent', async () => {
    let body: unknown = load('usage-status-response.managed.json');
    fetchSpy = vi.fn().mockImplementation(() => Promise.resolve({ ok: true, json: async () => body }));
    vi.stubGlobal('fetch', fetchSpy);
    const seen: (boolean | null)[] = [];
    const hook = mkHook({ onExactHeld: (held) => { seen.push(held); } });
    await hook.onInit?.();
    const { exact_held: _dropped, ...withoutField } = load('usage-status-response.managed.json') as Record<string, unknown>;
    body = withoutField;
    await hook.onInit?.();
    body = { ...withoutField, exact_held: 'false' };
    await hook.onInit?.();
    expect(seen).toEqual([false, null, null]);
    await hook.onShutdown?.();
  });

  it('the REAL /status parser consumes the hosted fixture: null balance leaves the mirror inert', async () => {
    fetchSpy = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url);
      if (u.endsWith('/status')) {
        return Promise.resolve({ ok: true, json: async () => load('usage-status-response.hosted.json') });
      }
      return Promise.resolve({ ok: true, json: async () => load('usage-flush-response.json') });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.();
    // allowed:true + balance null (BYOK/hosted): no mirror, spend never refuses.
    hook.onAfterRun?.('TEST-RUN-0001', 100, CTX);
    await expect(hook.onBeforeRun!('TEST-RUN-0002', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });

  it('the REAL /status parser consumes the comp fixture: a negative balance with `spend_gate: none` clears the mirror', async () => {
    // The fixture carries balance_cents -250 — the number the engine would
    // have anchored on and refused. The gate token is what stops that, and it
    // is read off the same golden bytes the control plane's pair test emits.
    let status = 'usage-status-response.managed.json';
    // As in the managed-fixture test: fixed bytes cannot reflect a debit, so /status is
    // down for the refuse and the anchored mirror decides it.
    let statusUp = true;
    fetchSpy = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url);
      if (u.endsWith('/status')) {
        if (!statusUp) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
        return Promise.resolve({ ok: true, json: async () => load(status) });
      }
      return Promise.resolve({ ok: true, json: async () => load('usage-flush-response.json') });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.(); // anchored at 2985c from the managed fixture
    hook.onAfterRun?.('TEST-RUN-0001', 30, CTX); // mirror → ≤ 0
    statusUp = false;
    await expect(hook.onBeforeRun!('TEST-RUN-0002', CTX)).rejects.toThrow(/budget for this period reached/i);
    statusUp = true;

    // The kill below exists only because the comp fixture's balance is ≤ 0 — a
    // positive comp balance would admit the run with or without the token.
    expect((load('usage-status-response.comp.json') as { balance_cents: number }).balance_cents).toBeLessThanOrEqual(0);
    status = 'usage-status-response.comp.json'; // the account is comped
    await hook.onShutdown?.();
    await hook.onInit?.();
    // Renaming `spend_gate` in the fixture (or the parser) re-anchors on -250
    // and this run is refused — the rename-fails-both-sides probe for the field.
    await expect(hook.onBeforeRun!('TEST-RUN-0003', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });

  it('the REAL /status parser consumes the hosted fixture WARM: `unfunded` keeps an anchored mirror', async () => {
    // Cold, the hosted fixture leaves the mirror inert (above). Warm — a
    // container anchored from a funded reply that then meets the unfunded
    // branch — it must NOT be released: the CP made no statement about a gate.
    let status = 'usage-status-response.managed.json';
    fetchSpy = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url);
      if (u.endsWith('/status')) {
        return Promise.resolve({ ok: true, json: async () => load(status) });
      }
      return Promise.resolve({ ok: true, json: async () => load('usage-flush-response.json') });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const hook = mkHook();
    await hook.onInit?.(); // anchored at 2985c
    status = 'usage-status-response.hosted.json';
    hook.onAfterRun?.('TEST-RUN-0001', 30, CTX); // mirror → ≤ 0
    // The refuse path resyncs against the hosted fixture; `unfunded` keeps the
    // mirror, so this and the next run stay refused.
    await expect(hook.onBeforeRun!('TEST-RUN-0002', CTX)).rejects.toThrow(/budget for this period reached/i);
    await expect(hook.onBeforeRun!('TEST-RUN-0003', CTX)).rejects.toThrow(/budget for this period reached/i);
    await hook.onShutdown?.();
  });
});
/**
 * A provider billing/quota stop must reach the CP as
 * an incident even though it spent 0 tokens — the failure class that otherwise
 * stays invisible (a per-request error the CP never sees, /api/health green).
 * Emission is gated on the CP FUNDING this instance (spend_gate balance/none),
 * so a BYOK tenant's own-account failure never raises a pooled-provider alert.
 */
describe('managed-hook provider incident', () => {
  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  /** A fetch mock that routes by URL: /status returns the given spend_gate (so
   *  onInit sets cpFunded), /incident returns `incidentOk` (false → reject),
   *  everything else returns a benign ok. */
  function routingFetch(spendGate: string, incidentOk = true): ReturnType<typeof vi.fn> {
    return vi.fn().mockImplementation((url: string) => {
      if (String(url).endsWith('/status')) {
        return Promise.resolve({ ok: true, json: async () => ({ allowed: true, spend_gate: spendGate, balance_cents: 5000 }) });
      }
      if (String(url).endsWith('/incident')) {
        return incidentOk ? Promise.resolve({ ok: true }) : Promise.reject(new Error('cp down'));
      }
      return Promise.resolve({ ok: true, json: async () => ({ allowed: true }) });
    });
  }

  function incidentCalls(spy: ReturnType<typeof vi.fn>): Array<[string, RequestInit]> {
    return spy.mock.calls.filter(([url]) => String(url).endsWith('/incident')) as Array<[string, RequestInit]>;
  }

  const billing = (providerHost: string, status = 412): RunContext =>
    ({ modelTier: 'balanced', failure: { kind: 'provider_billing', providerHost, status } } as unknown as RunContext);

  /** A CP-FUNDED hook (spend_gate balance), onInit'd so cpFunded is set. */
  async function fundedHook(spy: ReturnType<typeof vi.fn>) {
    vi.stubGlobal('fetch', spy);
    const hook = createManagedHook();
    await hook.onInit?.();
    return hook;
  }

  const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

  it('reports the incident with cost 0 — the cost skip must NOT drop it', async () => {
    const spy = routingFetch('balance');
    const hook = await fundedHook(spy);
    // costUsd = 0: a billing failure spends no tokens. The usage-report path skips
    // it; the incident path must not.
    hook.onAfterRun?.('run-1', 0, billing('api.fireworks.ai', 412));
    await hook.onShutdown?.();

    const calls = incidentCalls(spy);
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0]!;
    expect(url).toBe('https://cp.test/internal/usage/inst-1/incident');
    expect((init.headers as Record<string, string>)['x-instance-secret']).toBe('secret');
    expect(JSON.parse(String(init.body))).toEqual({
      kind: 'provider_billing', provider_host: 'api.fireworks.ai', status: 412,
    });
  });

  it('coalesces repeated failures on the SAME host into one report', async () => {
    const spy = routingFetch('balance');
    const hook = await fundedHook(spy);
    for (let i = 0; i < 5; i++) hook.onAfterRun?.(`run-${i}`, 0, billing('api.fireworks.ai'));
    await hook.onShutdown?.();
    expect(incidentCalls(spy)).toHaveLength(1);
  });

  it('reports each distinct provider host separately', async () => {
    const spy = routingFetch('balance');
    const hook = await fundedHook(spy);
    hook.onAfterRun?.('run-a', 0, billing('api.fireworks.ai'));
    hook.onAfterRun?.('run-b', 0, billing('api.anthropic.com', 400));
    await hook.onShutdown?.();
    const hosts = incidentCalls(spy).map(([, init]) => JSON.parse(String(init.body)).provider_host).sort();
    expect(hosts).toEqual(['api.anthropic.com', 'api.fireworks.ai']);
  });

  it('does NOT report an incident for a normal (non-failure) run', async () => {
    const spy = routingFetch('balance');
    const hook = await fundedHook(spy);
    hook.onAfterRun?.('run-ok', 0.01, { modelTier: 'balanced' } as unknown as RunContext);
    await hook.onShutdown?.();
    expect(incidentCalls(spy)).toHaveLength(0);
  });

  it('does NOT emit for a BYOK/unfunded instance — even on a real billing failure', async () => {
    // The source-side gate: spend_gate 'unfunded' → the tenant runs on their own
    // key, so a 402/credit-balance is theirs, not the CP's pooled account. This is
    // also the forge defence: a tenant who owns their endpoint cannot raise a
    // pooled-provider alert.
    const spy = routingFetch('unfunded');
    const hook = await fundedHook(spy); // onInit runs, but cpFunded stays false
    hook.onAfterRun?.('run-byok', 0, billing('api.fireworks.ai', 402));
    await hook.onShutdown?.();
    expect(incidentCalls(spy)).toHaveLength(0);
  });

  it('a failed incident POST is handled and clears the coalesce stamp so the next failure retries', async () => {
    // Replaces a weak "never throws" assertion: `void fetch().catch()` cannot
    // throw synchronously regardless. The real contract is that a rejected POST
    // (a) does not crash and (b) does not suppress the host for the whole window.
    const spy = routingFetch('balance', /* incidentOk */ false);
    const hook = await fundedHook(spy);
    expect(() => hook.onAfterRun?.('run-1', 0, billing('api.fireworks.ai'))).not.toThrow();
    await flushMicrotasks(); // let the .then/.catch clear the stamp
    // Second failure on the same host: the stamp was cleared, so it re-POSTs
    // instead of being coalesced away.
    hook.onAfterRun?.('run-2', 0, billing('api.fireworks.ai'));
    await hook.onShutdown?.();
    expect(incidentCalls(spy)).toHaveLength(2);
  });
})

/**
 * An escalation whose push reached nobody is reported to the control plane, which may mail the
 * owner. The report carries the class and nothing else, it goes
 * out for every CP-provisioned instance whatever its tier (hosted included, so NOT gated on the
 * spend gate), and a burst is held to one POST per window — also when the POST fails, so a CP
 * without the route is not hit on every escalation.
 */
describe('managed-hook escalation notice', () => {
  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  /** /status answers `spendGate`; /escalation answers ok, rejects when `escalationOk` is false, or
   *  answers with that status when it is a number. */
  function routingFetch(spendGate: string, escalationOk: boolean | number = true): ReturnType<typeof vi.fn> {
    return vi.fn().mockImplementation((url: string) => {
      if (String(url).endsWith('/status')) {
        return Promise.resolve({ ok: true, json: async () => ({ allowed: true, spend_gate: spendGate, balance_cents: 0 }) });
      }
      if (String(url).endsWith('/escalation')) {
        if (typeof escalationOk === 'number') return Promise.resolve({ ok: false, status: escalationOk });
        return escalationOk ? Promise.resolve({ ok: true }) : Promise.reject(new Error('cp down'));
      }
      return Promise.resolve({ ok: true, json: async () => ({ allowed: true }) });
    });
  }

  function noticeCalls(spy: ReturnType<typeof vi.fn>): Array<[string, RequestInit]> {
    return spy.mock.calls.filter(([url]) => String(url).endsWith('/escalation')) as Array<[string, RequestInit]>;
  }

  async function hookOn(spy: ReturnType<typeof vi.fn>) {
    vi.stubGlobal('fetch', spy);
    const hook = createManagedHook();
    await hook.onInit?.();
    return hook;
  }

  const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

  it('reports an escalation that reached nobody: one POST, the class and nothing else', async () => {
    const spy = routingFetch('balance');
    const hook = await hookOn(spy);
    hook.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();

    const calls = noticeCalls(spy);
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0]!;
    expect(url).toBe('https://cp.test/internal/usage/inst-1/escalation');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-instance-secret']).toBe('secret');
    expect(JSON.parse(String(init.body))).toEqual({ kind: 'escalation' });
  });

  it('reports a run waiting for an answer as a question, so the CP mails that text', async () => {
    const spy = routingFetch('balance');
    const hook = await hookOn(spy);
    hook.onEscalationReported?.('not_delivered', 'question');
    await flushMicrotasks();
    const calls = noticeCalls(spy);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({ kind: 'question' });
  });

  it('says in the log when the control plane refuses a notice, and is quiet when it takes one', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const refused = await hookOn(routingFetch('balance', 400));
    refused.onEscalationReported?.('not_delivered', 'question');
    await flushMicrotasks();
    const lines = () => err.mock.calls.map(([s]) => String(s)).filter((s) => s.includes('escalation notice'));
    expect(lines()).toEqual(['[lynox] escalation notice (question) refused by the control plane: HTTP 400\n']);

    err.mockClear();
    const taken = await hookOn(routingFetch('balance'));
    taken.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();
    expect(lines()).toEqual([]);
  });

  it('reports `no_channel` too, and never a delivered one', async () => {
    const spy = routingFetch('balance');
    const hook = await hookOn(spy);
    hook.onEscalationReported?.('delivered', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(0);
    hook.onEscalationReported?.('no_channel', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(1);
  });

  it('reports on a hosted instance too: the gate is the hook, not the spend gate', async () => {
    const spy = routingFetch('unfunded');
    const hook = await hookOn(spy);
    hook.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(1);
  });

  it('holds each kind on its own: a failure a minute ago does not hold back a waiting question', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spy = routingFetch('balance');
    const hook = await hookOn(spy);

    hook.onEscalationReported?.('not_delivered', 'escalation');
    now += 60_000;
    hook.onEscalationReported?.('not_delivered', 'question');
    await flushMicrotasks();
    expect(noticeCalls(spy).map(([, init]) => JSON.parse(String(init.body)) as unknown)).toEqual([
      { kind: 'escalation' }, { kind: 'question' },
    ]);

    // Each kind still holds its own burst.
    now += 60_000;
    hook.onEscalationReported?.('not_delivered', 'question');
    hook.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(2);
  });

  it('holds a burst to one POST per ten minutes, and keeps the hold when the POST failed', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spy = routingFetch('balance', false);
    const hook = await hookOn(spy);

    hook.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(1);

    // Failed, and still held: a CP without the route must not get a POST per escalation.
    now += 10 * 60_000 - 1;
    hook.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(1);

    now += 1;
    hook.onEscalationReported?.('not_delivered', 'escalation');
    await flushMicrotasks();
    expect(noticeCalls(spy)).toHaveLength(2);
  });
});

describe('managed-hook admission within the balance (`overrun_hold`)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let statusBody: Record<string, unknown>;
  let flushBody: Record<string, unknown>;

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
    statusBody = { allowed: true, balance_cents: 50, spend_gate: 'balance', overrun_hold: true };
    flushBody = { accepted: 1, allowed: true, balance_cents: 0 };
    fetchSpy = vi.fn().mockImplementation((url: string) => {
      const body = String(url).endsWith('/status') ? statusBody : flushBody;
      return Promise.resolve({ ok: true, json: async () => ({ ...body }) });
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  type Admission = { maxCostCents?: number; release?: () => void };
  const admit = async (hook: ReturnType<typeof createManagedHook>, ctx: RunContext = CTX): Promise<Admission | undefined> =>
    (await hook.onBeforeRun!('run', ctx)) ?? undefined;

  it('without a hold the hook admits with nothing, exactly as before', async () => {
    // Kills: a mutant that reserves (returns an admission) whatever the hold says.
    statusBody = { allowed: true, balance_cents: 50, spend_gate: 'balance', overrun_hold: false };
    const hook = createManagedHook();
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('r1', CTX)).resolves.toBeUndefined();
    await expect(hook.onBeforeRun!('r2', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });

  it('a hosted/BYOK instance (unfunded) is never held, even with a stray `overrun_hold: true`', async () => {
    // Kills: holding on `overrun_hold` alone, without the balance gate (an unfunded instance has
    // no mirror, so every one of its runs would be refused).
    for (const hold of [undefined, true]) {
      statusBody = { allowed: true, balance_cents: null, spend_gate: 'unfunded', tier: 'hosted' };
      if (hold !== undefined) statusBody['overrun_hold'] = hold;
      const hook = createManagedHook();
      await hook.onInit?.();
      await expect(hook.onBeforeRun!('r1', CTX)).resolves.toBeUndefined();
      await expect(hook.onBeforeRun!('r2', CTX)).resolves.toBeUndefined();
      await hook.onShutdown?.();
    }
  });

  it('a hold stated by /status bounds the run to all that is free', async () => {
    // Kills: dropping the /status read of `overrun_hold` (the run is admitted unbounded).
    const hook = createManagedHook();
    await hook.onInit?.();
    const a = await admit(hook);
    expect(a?.maxCostCents).toBe(50);
    expect(typeof a?.release).toBe('function');
    a?.release?.();
    await hook.onShutdown?.();
  });

  it('a concurrent second run is refused while the first holds everything, and admitted after its release', async () => {
    // Kills: a mutant that does not subtract live reservations from the mirror.
    const hook = createManagedHook();
    await hook.onInit?.();
    const first = await admit(hook);
    await expect(hook.onBeforeRun!('r2', CTX)).rejects.toThrow(/budget for this period reached/i);
    await expect(hook.onBeforeRun!('r2', CTX)).rejects.toBeInstanceOf(RunAdmissionRefusedError);
    first?.release?.();
    // Kills: a release that does not give the reservation back.
    expect((await admit(hook))?.maxCostCents).toBe(50);
    await hook.onShutdown?.();
  });

  it('a release gives the whole reservation back: the next run is admitted on all that is free', async () => {
    // Kills: a release that keeps the reservation (the next admission would be refused, in the
    // test body rather than in a hook outside it).
    const hook = createManagedHook();
    await hook.onInit?.();
    const first = await admit(hook);
    expect(first?.maxCostCents).toBe(50);
    first?.release?.();
    let second: Admission | undefined;
    let refused: unknown;
    try { second = await admit(hook); } catch (err: unknown) { refused = err; }
    expect(refused).toBeUndefined();
    expect(second?.maxCostCents).toBe(50);
    second?.release?.();
    await hook.onShutdown?.();
  });

  it('release is idempotent: a second call does not free another run\'s reservation', async () => {
    // Kills: a release that subtracts its cents from a shared total each time it is called.
    const hook = createManagedHook();
    await hook.onInit?.();
    const first = await admit(hook);
    first?.release?.();
    const second = await admit(hook);
    expect(second?.maxCostCents).toBe(50);
    first?.release?.();
    await expect(hook.onBeforeRun!('r3', CTX)).rejects.toThrow(/budget for this period reached/i);
    second?.release?.();
    await hook.onShutdown?.();
  });

  it('a reservation still counts after an hour: there is no expiry', async () => {
    // Kills: an age-based expiry (a long held run, e.g. waiting on its owner, would let a second run in).
    vi.useFakeTimers();
    const hook = createManagedHook();
    await hook.onInit?.();
    const first = await admit(hook);
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    await expect(hook.onBeforeRun!('r2', CTX)).rejects.toBeInstanceOf(RunAdmissionRefusedError);
    first?.release?.();
    expect((await admit(hook))?.maxCostCents).toBe(50);
    await hook.onShutdown?.();
  });

  it('a stated worst case that is negative or not finite-and-positive is refused', async () => {
    // Kills: admitting a negative/NaN worst case (it would reserve nothing or a negative amount).
    const hook = createManagedHook();
    await hook.onInit?.();
    for (const bad of [-1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      await expect(hook.onBeforeRun!('r', { ...CTX, maxCostCents: bad } as RunContext)).rejects.toBeInstanceOf(RunAdmissionRefusedError);
    }
    // Nothing was set aside by the refusals: a run still gets all 50.
    expect((await admit(hook))?.maxCostCents).toBe(50);
    await hook.onShutdown?.();
  });

  it('a call with a stated worst case is admitted only when that much is free, and takes only that much', async () => {
    // Kills: ignoring `maxCostCents` (the call would take all 50 and the next call be refused).
    const hook = createManagedHook();
    await hook.onInit?.();
    const small = { ...CTX, maxCostCents: 10 } as RunContext;
    const a = await admit(hook, small);
    expect(a?.maxCostCents).toBe(10);
    // 40 still free: a 40c call fits, a 41c one does not.
    await expect(hook.onBeforeRun!('r2', { ...CTX, maxCostCents: 41 } as RunContext)).rejects.toBeInstanceOf(RunAdmissionRefusedError);
    const b = await admit(hook, { ...CTX, maxCostCents: 40 } as RunContext);
    expect(b?.maxCostCents).toBe(40);
    a?.release?.();
    b?.release?.();
    // An unbounded call (a batch) is never covered.
    await expect(hook.onBeforeRun!('r3', { ...CTX, maxCostCents: Number.POSITIVE_INFINITY } as RunContext)).rejects.toBeInstanceOf(RunAdmissionRefusedError);
    await hook.onShutdown?.();
  });

  it('an unknown balance under a hold admits nothing', async () => {
    // Kills: falling back to "no bound" when the mirror is unknown (fail open). A balance-gated
    // answer with no number leaves the mirror unknown.
    statusBody = { allowed: true, balance_cents: null, spend_gate: 'balance', overrun_hold: true };
    const hook = createManagedHook();
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('r1', CTX)).rejects.toBeInstanceOf(RunAdmissionRefusedError);
    await hook.onShutdown?.();
  });

  it('a hold stated by a flush answer holds; a flush answer without the field keeps it; /status without it clears it', async () => {
    // Kills: dropping the flush read of `overrun_hold`, and a flush that treats absent as "no hold".
    vi.useFakeTimers();
    statusBody = { allowed: true, balance_cents: 500, spend_gate: 'balance' };
    const hook = createManagedHook();
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('r0', CTX)).resolves.toBeUndefined();

    flushBody = { accepted: 1, allowed: true, balance_cents: 0, overrun_hold: true };
    hook.onAfterRun?.('cost-1', 0.05, CTX);
    await vi.advanceTimersByTimeAsync(30_000); // the flush timer
    const held = await admit(hook);
    expect(held?.maxCostCents).toBe(495);
    held?.release?.();

    flushBody = { accepted: 1, allowed: true, balance_cents: 0 };
    hook.onAfterRun?.('cost-2', 0.05, CTX);
    await vi.advanceTimersByTimeAsync(30_000);
    const stillHeld = await admit(hook);
    expect(stillHeld?.maxCostCents).toBe(490);
    stillHeld?.release?.();

    // The heartbeat /status (150 s cadence) says nothing about the hold: no hold.
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(hook.onBeforeRun!('r3', CTX)).resolves.toBeUndefined();
    await hook.onShutdown?.();
  });
});

/**
 * The setup pot: calls lynox pays for (setup and translation runs). They are admitted on what
 * the control plane states is left of the pot, never on the customer's credit, and reported on
 * the pot's own route, never on the usage route where the customer's balance is debited.
 */
describe('managed-hook setup pot', () => {
  const USAGE = 'https://cp.test/internal/usage/inst-1';
  const POT = 'https://cp.test/internal/usage/inst-1/setup-pot';
  let statusBody: Record<string, unknown>;
  let potAnswer: { status: number; body: Record<string, unknown> };
  let sent: Array<{ url: string; runs: Array<Record<string, unknown>> }>;
  // /status reads too: a forced resync re-anchors the mirror, so a test that decides on the
  // mirror must see that none happened (`sent` holds only the posted batches).
  let statusReads: number;
  // When set, a pot request waits for this before it is answered (a batch in flight).
  let potGate: Promise<void> | null;

  beforeEach(() => {
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst-1';
    process.env['LYNOX_HTTP_SECRET'] = 'secret';
    delete process.env['LYNOX_MANAGED_FLUSH_INTERVAL_MS'];
    statusBody = { allowed: true, balance_cents: 500, spend_gate: 'balance', setup_pot_remaining_cents: 100 };
    potAnswer = { status: 200, body: { accepted: 1, setup_pot_remaining_cents: 100 } };
    sent = [];
    statusReads = 0;
    potGate = null;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string, init?: { body?: string }) => {
      const u = String(url);
      if (u.endsWith('/status')) statusReads += 1;
      if (u.endsWith('/status')) return { ok: true, status: 200, json: async () => ({ ...statusBody }) };
      sent.push({ url: u, runs: (JSON.parse(String(init?.body)) as { runs: Array<Record<string, unknown>> }).runs });
      if (u === POT) {
        const answer = { ...potAnswer }; // as it stood when the request went out
        if (potGate) await potGate;
        return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
      }
      return { ok: true, status: 200, json: async () => ({ accepted: 1, allowed: true, balance_cents: 0 }) };
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_HTTP_SECRET'];
  });

  type Hook = ReturnType<typeof createManagedHook>;
  const potCtx = (maxCostCents?: number): RunContext =>
    ({ modelTier: 'fast', pot: 'setup', ...(maxCostCents !== undefined ? { maxCostCents } : {}) }) as unknown as RunContext;
  const ready = async (): Promise<Hook> => {
    const hook = createManagedHook();
    await hook.onInit?.();
    return hook;
  };
  /** A call admitted on the pot (worst case `max` cents) that then reports `usd`. */
  const potCall = async (hook: Hook, id: string, usd: number, max = 1): Promise<void> => {
    await hook.onBeforeRun!(id, potCtx(max));
    hook.onAfterRun?.(id, usd, potCtx());
  };
  const on = (url: string): Array<Record<string, unknown>> => sent.filter((x) => x.url === url).flatMap((x) => x.runs);
  const quiet = (): ReturnType<typeof vi.spyOn> => vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  it('admits a pot call while the customer has no credit left', async () => {
    // Kills: a pot call that still faces `allowed` or the balance mirror (the customer's money).
    statusBody = { allowed: false, balance_cents: 0, spend_gate: 'balance', overrun_hold: true, setup_pot_remaining_cents: 100 };
    const hook = await ready();
    await expect(hook.onBeforeRun!('r1', CTX), 'positive control: a call on the balance is refused').rejects.toThrow(/budget for this period reached/i);
    await expect(hook.onBeforeRun!('r2', potCtx(40))).resolves.toBeDefined();
    await hook.onShutdown?.();
  });

  it('refuses a pot call when the control plane states no pot, and never falls back to the balance', async () => {
    // Kills: reading an absent statement as "unlimited", or admitting the call on the customer's credit.
    statusBody = { allowed: true, balance_cents: 500, spend_gate: 'balance' };
    const hook = await ready();
    await expect(hook.onBeforeRun!('r1', CTX), 'positive control: the balance admits').resolves.toBeUndefined();
    await expect(hook.onBeforeRun!('r2', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    await hook.onShutdown?.();
  });

  it('a status answer without the pot takes back the earlier statement', async () => {
    const hook = await ready();
    await expect(hook.onBeforeRun!('r1', potCtx(50))).resolves.toBeDefined();
    statusBody = { allowed: true, balance_cents: 500, spend_gate: 'balance' };
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('r2', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    await hook.onShutdown?.();
  });

  it('refuses a pot call that states no worst case, a malformed one, or more than is left', async () => {
    // Kills: admitting an unbounded call on the pot, and a `<` that refuses exactly what is left.
    const hook = await ready();
    for (const bad of [undefined, -1, Number.NaN, 101]) {
      await expect(hook.onBeforeRun!('r1', potCtx(bad)), String(bad)).rejects.toThrow(SETUP_POT_REFUSED);
    }
    await expect(hook.onBeforeRun!('r2', { ...potCtx(10), maxCostCents: '10' } as unknown as RunContext)).rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('r0', potCtx(100))).resolves.toBeDefined();
    await hook.onShutdown?.();
  });

  it('a spent pot admits nothing, and no call is admitted with a worst case of zero', async () => {
    // Kills: admitting on a pot at 0 (spent), and a zero worst case, which holds nothing and so
    // lets any number of calls run side by side on the same remainder.
    statusBody = { ...statusBody, setup_pot_remaining_cents: 0 };
    const hook = await ready();
    await expect(hook.onBeforeRun!('r1', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    statusBody = { ...statusBody, setup_pot_remaining_cents: 1 };
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('r2', potCtx(0)), 'zero, though 1c is left').rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('r3', potCtx(1)), 'positive control').resolves.toBeDefined();
    await hook.onShutdown?.();
  });

  it('calls admitted side by side each hold their worst case until they report', async () => {
    // Kills: an admission that reserves nothing (both would run on the same 100c), and one never given back.
    const hook = await ready();
    await expect(hook.onBeforeRun!('a', potCtx(60))).resolves.toBeDefined();
    await expect(hook.onBeforeRun!('b', potCtx(60)), 'a holds 60 of 100').rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('c', potCtx(40))).resolves.toBeDefined();
    hook.onAfterRun?.('a', 0.1, potCtx()); // a cost 10c: its 60c hold goes, 10c is spent
    await expect(hook.onBeforeRun!('d', potCtx(50)), '100 - 10 spent - 40 held by c').resolves.toBeDefined();
    await expect(hook.onBeforeRun!('e', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    await hook.onShutdown?.();
  });

  it('a call that never reports gives its hold back after the time a call may take', async () => {
    // Kills: a hold kept forever (a failed call would close the pot until a restart).
    vi.useFakeTimers();
    const hook = await ready();
    await expect(hook.onBeforeRun!('a', potCtx(100))).resolves.toBeDefined();
    await vi.advanceTimersByTimeAsync(POT_RESERVATION_TTL_MS - 1_000);
    await expect(hook.onBeforeRun!('b', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(hook.onBeforeRun!('c', potCtx(100))).resolves.toBeDefined();
    await hook.onShutdown?.();
  });

  it('refuses a pot call on a stale state, as any other', async () => {
    // Kills: a pot path checked before the staleness backstop.
    vi.useFakeTimers();
    const hook = await ready();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    await vi.advanceTimersByTimeAsync(305_000);
    await expect(hook.onBeforeRun!('r1', potCtx(1))).rejects.toThrow(/cannot reach its billing service/);
    await hook.onShutdown?.();
  });

  it('a pot report moves the pot and leaves the balance mirror where it was', async () => {
    // Kills: decrementing the balance mirror for a pot report, and not decrementing the pot.
    statusBody = { allowed: true, balance_cents: 50, spend_gate: 'balance', setup_pot_remaining_cents: 100 };
    const hook = await ready();
    const readsBefore = statusReads;
    await potCall(hook, 'p1', 0.6); // 60c on the pot: more than the whole balance
    await expect(hook.onBeforeRun!('r1', CTX), 'the balance still has its 50c').resolves.toBeUndefined();
    expect(sent, 'decided on the mirror, not on a forced resync').toEqual([]);
    expect(statusReads, 'no /status read re-anchored the balance in between').toBe(readsBefore);
    await expect(hook.onBeforeRun!('r2', potCtx(41)), '40c left of the pot').rejects.toThrow(SETUP_POT_REFUSED);
    hook.onAfterRun?.('b1', 0.3, CTX); // the balance side does not touch the pot either
    await expect(hook.onBeforeRun!('r3', potCtx(40))).resolves.toBeDefined();
    await hook.onShutdown?.();
  });

  it('a /status re-anchor subtracts the pot reports not booked yet, and only from the pot', async () => {
    // Kills: re-anchoring the pot without its queued reports, or the balance with them.
    statusBody = { allowed: true, balance_cents: 50, spend_gate: 'balance', setup_pot_remaining_cents: 100 };
    const hook = await ready();
    await potCall(hook, 'p1', 0.6); // queued, not sent
    await hook.onInit?.(); // the CP has not booked it: still states 100c
    await expect(hook.onBeforeRun!('r1', potCtx(41))).rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('r2', CTX), 'the balance mirror is still 50c').resolves.toBeUndefined();
    expect(sent, 'decided on the mirror, not on a forced resync').toEqual([]);
    await hook.onShutdown?.();
  });

  it('a /status re-anchor while a pot batch is in flight subtracts it from the pot', async () => {
    // Kills: dropping the in-flight pot term from the status re-anchor.
    let open!: () => void;
    potGate = new Promise<void>((r) => { open = r; });
    const hook = await ready();
    await potCall(hook, 'p1', 0.6);
    const sending = hook.onShutdown!(); // the pot batch is in flight, not yet answered
    await vi.waitFor(() => { expect(on(POT)).toHaveLength(1); });
    await hook.onInit?.(); // the CP has not booked it yet: still states 100c
    await expect(hook.onBeforeRun!('r1', potCtx(41))).rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('r2', potCtx(40))).resolves.toBeDefined();
    open();
    await sending;
    await hook.onShutdown?.(); // onInit above started the timers again
  });

  it('a pot answer re-anchors minus the pot reports queued since the batch left', async () => {
    // Kills: dropping the queued term from the pot answer's re-anchor.
    let open!: () => void;
    potGate = new Promise<void>((r) => { open = r; });
    potAnswer = { status: 200, body: { accepted: 1, setup_pot_remaining_cents: 90 } };
    const hook = await ready();
    await potCall(hook, 'p1', 0.1, 10);
    const sending = hook.onShutdown!();
    await vi.waitFor(() => { expect(sent.filter((x) => x.url === POT)).toHaveLength(1); });
    await potCall(hook, 'p2', 0.3, 30); // queued while the batch is out
    // The next batch (p2) is held in flight, so only the first answer has re-anchored.
    let openNext!: () => void;
    potGate = new Promise<void>((r) => { openNext = r; });
    potAnswer = { status: 200, body: { accepted: 1, setup_pot_remaining_cents: 60 } };
    open();
    // The shutdown pauses 1 s between tries.
    await vi.waitFor(() => { expect(sent.filter((x) => x.url === POT)).toHaveLength(2); }, { timeout: 4_000 });
    // The answer says 90c after p1; p2's 30c is not in it yet: 60c left.
    await expect(hook.onBeforeRun!('r1', potCtx(61))).rejects.toThrow(SETUP_POT_REFUSED);
    await expect(hook.onBeforeRun!('r2', potCtx(60))).resolves.toBeDefined();
    openNext();
    await sending;
  });

  it('a pot answer without what is left closes the pot', async () => {
    // Kills: keeping the last statement on an answer that states none.
    potAnswer = { status: 200, body: { accepted: 1 } };
    const hook = await ready();
    await potCall(hook, 'p1', 0.1, 10);
    for (let i = 2; i <= 10; i++) await potCall(hook, `p${String(i)}`, 0.01); // a full batch goes out
    await vi.waitFor(() => { expect(sent.filter((x) => x.url === POT)).toHaveLength(1); });
    await vi.waitFor(async () => { await expect(hook.onBeforeRun!('x', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED); });
    await hook.onShutdown?.();
  });

  it('reports a pot call on the pot route and a balance call on the usage route, each with its own carry', async () => {
    // Kills: a shared carry (two half cents would make one whole cent on one side), and a pot
    // report on the usage route.
    const hook = await ready();
    await potCall(hook, 'p1', 0.005);
    hook.onAfterRun?.('b1', 0.005, CTX);
    await potCall(hook, 'p2', 0.005);
    hook.onAfterRun?.('b2', 0.02, CTX);
    await hook.onShutdown?.();
    expect(on(POT)).toEqual([{ run_id: 'p2', model: 'fast', cost_cents: 1 }]);
    expect(on(USAGE)).toEqual([{ run_id: 'b2', model: 'balanced', cost_cents: 2 }]);
  });

  it('books by the admission, not by what the report says', async () => {
    // Kills: trusting the caller — a pot admission reported without the pot would land on the
    // balance, and a report naming the pot without an admission would land on lynox's pot.
    const hook = await ready();
    await hook.onBeforeRun!('p1', potCtx(10));
    hook.onAfterRun?.('p1', 0.04, CTX); // the pot got lost on the way
    const stderr = quiet();
    hook.onAfterRun?.('x1', 0.05, potCtx()); // never admitted on the pot
    hook.onAfterRun?.('x2', 0.5, { modelTier: 'fast', pot: 'other' } as unknown as RunContext);
    hook.onAfterRun?.('b1', 0.02, CTX);
    await hook.onShutdown?.();
    const lines = stderr.mock.calls.map((c) => String(c[0]));
    stderr.mockRestore();
    expect(lines.filter((l) => l.includes('setup-pot report DROP (pot-named-without-admission)')), 'x1 and x2, counted').toHaveLength(2);
    expect(on(POT)).toEqual([{ run_id: 'p1', model: 'balanced', cost_cents: 4 }]);
    expect(on(USAGE)).toEqual([{ run_id: 'b1', model: 'balanced', cost_cents: 2 }]);
  });

  it('a pot call keeps its binding until a report with a cost is taken', async () => {
    // Kills: freeing the binding on a report that is then skipped (a zero cost, a re-fire), after
    // which the real report — with the pot lost on the way — would land on the balance.
    const hook = await ready();
    await hook.onBeforeRun!('p1', potCtx(10));
    hook.onAfterRun?.('p1', 0, potCtx()); // nothing to book yet
    hook.onAfterRun?.('p1', 0.04, CTX); // the cost, the pot lost on the way
    await hook.onShutdown?.();
    expect(on(POT)).toEqual([{ run_id: 'p1', model: 'balanced', cost_cents: 4 }]);
    expect(on(USAGE)).toEqual([]);
  });

  it('a call still running keeps its binding however many calls report around it', async () => {
    // Kills: a binding kept after its report (the FIFO cap would push out the call still running).
    const hook = await ready();
    await hook.onBeforeRun!('long', potCtx(1));
    for (let i = 0; i < 10_001; i++) {
      const id = `s${String(i)}`;
      await hook.onBeforeRun!(id, potCtx(1));
      hook.onAfterRun?.(id, 0.00001, potCtx()); // a cost, though less than a cent
    }
    hook.onAfterRun?.('long', 0.07, CTX); // even with the pot lost on the way
    await hook.onShutdown?.();
    expect(on(USAGE)).toEqual([]);
    expect(on(POT).map((r) => r['run_id'])).toContain('long');
  });

  for (const status of [404, 503]) {
    it(`a pot report the control plane does not take (${String(status)}) never goes to the usage route`, async () => {
      // An older control plane does not know the pot route and answers 404; a down one 503. Either
      // way the report must not reach the usage route, where it would be booked on the customer's
      // balance. Kills: any fallback of a pot report onto the usage route.
      potAnswer = { status, body: {} };
      const hook = await ready();
      await potCall(hook, 'p1', 0.07, 10);
      hook.onAfterRun?.('b1', 0.02, CTX);
      const stderr = quiet();
      await hook.onShutdown?.();
      const lines = stderr.mock.calls.map((c) => String(c[0]));
      stderr.mockRestore();
      expect(on(POT).map((r) => r['run_id'])).toEqual(['p1', 'p1', 'p1']); // tried, three times
      expect(on(USAGE)).toEqual([{ run_id: 'b1', model: 'balanced', cost_cents: 2 }]);
      expect(lines.some((l) => l.includes('setup-pot report DROP (shutdown-unflushed): 1 report(s), 7c'))).toBe(true);
      expect(lines.some((l) => l.includes('Managed usage DROP')), 'not counted as un-debited customer spend').toBe(false);
    });
  }

  it('a pot route that does not take a batch keeps the pot closed, even when a status answer states it', async () => {
    // Kills: a status answer reopening the pot while its reports cannot be booked — the queue's
    // bounds would then drop them and give their cents back as room. A pot answer reopens it.
    potAnswer = { status: 503, body: {} };
    const hook = await ready();
    await potCall(hook, 'p1', 0.1, 10);
    const stderr = quiet();
    await hook.onShutdown?.(); // three tries, all refused; p1 is dropped
    await hook.onInit?.(); // states 100c left
    await expect(hook.onBeforeRun!('x', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    stderr.mockRestore();
    await hook.onShutdown?.();
  });

  it('a pot route back after a refusal opens the pot again', async () => {
    // Kills: a pot that stays closed for good after one refused batch.
    potAnswer = { status: 503, body: {} };
    const hook = await ready();
    await potCall(hook, 'p1', 0.1, 10);
    for (let i = 2; i <= 10; i++) await potCall(hook, `p${String(i)}`, 0.01); // a full batch goes out
    const stderr = quiet();
    await vi.waitFor(() => { expect(sent.filter((x) => x.url === POT)).toHaveLength(1); });
    await vi.waitFor(async () => { await expect(hook.onBeforeRun!('x', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED); });
    potAnswer = { status: 200, body: { accepted: 10, setup_pot_remaining_cents: 70 } };
    await hook.onShutdown?.(); // the queued batch is taken now
    await hook.onInit?.(); // a status answer after the pot answer must not close it again
    await expect(hook.onBeforeRun!('y', potCtx(70))).resolves.toBeDefined();
    stderr.mockRestore();
    await hook.onShutdown?.();
  });

  it('a queue emptied only by drops keeps the pot closed; an empty probe the route takes opens it', async () => {
    // Kills: reopening the pot because the queue ran empty (its reports were dropped, unbooked),
    // and a pot that never opens again once nothing is left to send.
    vi.useFakeTimers();
    potAnswer = { status: 503, body: {} };
    const hook = await ready();
    const stderr = quiet();
    await potCall(hook, 'p1', 0.07, 10);
    await vi.advanceTimersByTimeAsync(POT_REPORT_MAX_AGE_MS + 120_000); // ticks fail, p1 expires
    expect(stderr.mock.calls.map((c) => String(c[0])).some((l) => l.includes('DROP (pot-report-expired)'))).toBe(true);
    await hook.onInit?.(); // states 100c left
    await expect(hook.onBeforeRun!('x', potCtx(1)), 'dropped, not booked: still closed').rejects.toThrow(SETUP_POT_REFUSED);
    const probes = (): number => sent.filter((x) => x.url === POT && x.runs.length === 0).length;
    expect(probes(), 'empty batches ask while the route is down').toBeGreaterThan(0);
    potAnswer = { status: 200, body: { accepted: 0, setup_pot_remaining_cents: 80 } };
    await vi.advanceTimersByTimeAsync(120_000); // the next tick's probe is taken
    await expect(hook.onBeforeRun!('y', potCtx(80))).resolves.toBeDefined();
    stderr.mockRestore();
    expect(on(USAGE)).toEqual([]);
    await hook.onShutdown?.();
  });

  it('an empty probe answered 404 keeps the pot closed', async () => {
    // Kills: a probe whose refusal is read as the route being back.
    vi.useFakeTimers();
    potAnswer = { status: 404, body: {} };
    const hook = await ready();
    const stderr = quiet();
    await potCall(hook, 'p1', 0.07, 10);
    await vi.advanceTimersByTimeAsync(POT_REPORT_MAX_AGE_MS + 120_000);
    const before = sent.filter((x) => x.url === POT && x.runs.length === 0).length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent.filter((x) => x.url === POT && x.runs.length === 0).length, 'probed again').toBeGreaterThan(before);
    await hook.onInit?.();
    await expect(hook.onBeforeRun!('x', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED);
    stderr.mockRestore();
    expect(on(USAGE)).toEqual([]);
    await hook.onShutdown?.();
  });

  it('a binding ages out, and a late report of it is a pot drop, never a debit on the balance', async () => {
    // Kills: bindings of calls that never reported kept for good (they would crowd out live ones
    // under the FIFO cap), and a late report — its pot lost on the way — booked on the customer.
    vi.useFakeTimers();
    const hook = await ready();
    await hook.onBeforeRun!('dead', potCtx(1));
    await hook.onBeforeRun!('dead2', potCtx(1));
    await vi.advanceTimersByTimeAsync(POT_BINDING_TTL_MS + 60_000);
    await hook.onBeforeRun!('next', potCtx(1)); // admissions sweep the old bindings
    const stderr = quiet();
    hook.onAfterRun?.('dead', 0.07, CTX); // the pot lost on the way
    hook.onAfterRun?.('dead2', 0.03, potCtx());
    const lines = stderr.mock.calls.map((c) => String(c[0]));
    stderr.mockRestore();
    expect(lines.some((l) => l.includes('setup-pot report DROP (pot-binding-expired): 1 report(s), 7c'))).toBe(true);
    expect(lines.some((l) => l.includes('setup-pot report DROP (pot-binding-expired): 1 report(s), 3c'))).toBe(true);
    await hook.onShutdown?.();
    expect(on(POT)).toEqual([]);
    expect(on(USAGE)).toEqual([]);
  });

  it('a binding pushed out by the cap is kept off the balance too', async () => {
    // Kills: a FIFO eviction that forgets the run id, so its report lands on the customer.
    const hook = await ready();
    await hook.onBeforeRun!('first', potCtx(1));
    for (let i = 0; i < 10_000; i++) await hook.onBeforeRun!(`s${String(i)}`, potCtx(0.0001));
    const stderr = quiet();
    hook.onAfterRun?.('first', 0.05, CTX);
    const lines = stderr.mock.calls.map((c) => String(c[0]));
    stderr.mockRestore();
    expect(lines.some((l) => l.includes('DROP (pot-binding-expired)'))).toBe(true);
    await hook.onShutdown?.();
    expect(on(USAGE)).toEqual([]);
  });

  it('a later hook refusing the call gives back the pot hold and the binding', async () => {
    // Kills: a release that keeps the reservation (the pot would stay held for the TTL) or the binding.
    const hook = await ready();
    const admission = await hook.onBeforeRun!('a', potCtx(100));
    await expect(hook.onBeforeRun!('b', potCtx(1)), 'a holds all of it').rejects.toThrow(SETUP_POT_REFUSED);
    (admission as { release: () => void }).release();
    await expect(hook.onBeforeRun!('c', potCtx(100))).resolves.toBeDefined();
    const stderr = quiet();
    hook.onAfterRun?.('a', 0.05, potCtx()); // a never ran: no binding is left to book it on the pot
    stderr.mockRestore();
    await hook.onShutdown?.();
    expect(on(POT).map((r) => r['run_id'])).not.toContain('a');
  });

  it('a 404 from the pot route closes the pot: no call is admitted on it', async () => {
    // Kills: a pot kept open by a control plane that does not know it.
    potAnswer = { status: 404, body: {} };
    const hook = await ready();
    await potCall(hook, 'p1', 0.1, 10);
    for (let i = 2; i <= 10; i++) await potCall(hook, `p${String(i)}`, 0.01);
    const stderr = quiet();
    await vi.waitFor(() => { expect(on(POT).length).toBeGreaterThan(0); });
    await vi.waitFor(async () => { await expect(hook.onBeforeRun!('x', potCtx(1))).rejects.toThrow(SETUP_POT_REFUSED); });
    await hook.onShutdown?.();
    stderr.mockRestore();
  });

  it('the pot queue is bounded: past its size the oldest reports are dropped as lynox\'s own cost', async () => {
    // Kills: an unbounded queue while the control plane does not take the reports. The first
    // refused batch closes the pot, so every call is admitted before any reports.
    potAnswer = { status: 503, body: {} };
    statusBody = { ...statusBody, setup_pot_remaining_cents: 1_000_000 };
    const hook = await ready();
    const stderr = quiet();
    const ids = Array.from({ length: MAX_POT_PENDING + 5 }, (_, i) => `p${String(i)}`);
    for (const id of ids) await hook.onBeforeRun!(id, potCtx(1));
    for (const id of ids) hook.onAfterRun?.(id, 0.01, potCtx());
    await vi.waitFor(() => {
      expect(stderr.mock.calls.map((c) => String(c[0])).some((l) => l.includes('setup-pot report DROP (pot-queue-full)'))).toBe(true);
    });
    await hook.onShutdown?.();
    stderr.mockRestore();
    expect(on(USAGE)).toEqual([]);
  });

  it('the pot queue is bounded in age: a report older than the bound is dropped, not sent', async () => {
    // Kills: a report kept forever while the control plane does not take it.
    vi.useFakeTimers();
    potAnswer = { status: 404, body: {} };
    const hook = await ready();
    const stderr = quiet();
    await potCall(hook, 'old', 0.07, 10);
    await vi.advanceTimersByTimeAsync(POT_REPORT_MAX_AGE_MS + 60_000); // the flush timer keeps trying
    potAnswer = { status: 200, body: { accepted: 1, setup_pot_remaining_cents: 100 } };
    const before = on(POT).length;
    await vi.advanceTimersByTimeAsync(60_000);
    const lines = stderr.mock.calls.map((c) => String(c[0]));
    stderr.mockRestore();
    expect(lines.some((l) => l.includes('setup-pot report DROP (pot-report-expired): 1 report(s), 7c'))).toBe(true);
    expect(on(POT).length, 'not sent after it expired').toBe(before);
    expect(on(USAGE)).toEqual([]);
    await hook.onShutdown?.();
  });

  it('funds the pot on an instance lynox funds, and not on an own-key one or before the first answer', async () => {
    // Kills: a hook that funds the pot everywhere (an own-key customer's call would skip their caps).
    const unsynced = createManagedHook();
    expect(unsynced.fundsPot?.('setup')).toBe(false);
    for (const [gate, funds] of [['balance', true], ['none', true], ['unfunded', false]] as const) {
      statusBody = { allowed: true, balance_cents: gate === 'unfunded' ? null : 500, spend_gate: gate, setup_pot_remaining_cents: 100 };
      const hook = await ready();
      expect(hook.fundsPot?.('setup'), gate).toBe(funds);
      expect(hook.fundsPot?.('other' as 'setup'), `${gate}, unknown pot`).toBe(false);
      await hook.onShutdown?.();
    }
  });
});
