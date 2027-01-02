import { describe, it, expect, vi, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The quiet state after a restore. Its one reader, the one value that counts, and every
 * place in src that starts something running on its own, each placed: kept off while quiet (and
 * why that holds), run anyway (and why that is allowed), or only inside a run or a request (which a
 * quiet engine refuses). The boot test (`server/restore-quiet-http.test.ts`) checks the first
 * group on a real engine; this scan makes a new start site fail until someone places it.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push([relative(SRC, p), readFileSync(p, 'utf8')]);
    }
  };
  walk(SRC);
  return out;
}

/** What starts something on its own: an interval, the worker loop, a mailbox watch, a poller, a runner's start. */
const START = /setInterval\(|startWorkerLoop\(|watcher\.attach\(|\.startFollowupCheck\(|start[A-Za-z]*Poller\(|\.start\(/;

/** Every start site in `text`, as the trimmed line, comments left out. */
function startSites(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => START.test(l) && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'));
}

type Place = 'quiet' | 'runs' | 'in-run' | 'not-engine';
/** `file | trimmed line` → how many such lines, where they stand, and why. */
const PLACED: Record<string, { n: number; place: Place; why: string }> = {
  'integrations/mail/mail-scheduled-poller.ts | export function startScheduledSendPoller(opts: ScheduledSendPollerOptions): ScheduledSendPoller {': { n: 1, place: 'quiet', why: 'started only from the engine\'s mail block, which a quiet engine skips' },
  'integrations/mail/mail-scheduled-poller.ts | const handle = setInterval(() => { void runTick(); }, interval);': { n: 1, place: 'quiet', why: 'inside startScheduledSendPoller' },
  'integrations/mail/context.ts | await this.watcher.attach(provider);': { n: 3, place: 'quiet', why: 'a quiet engine builds no MailContext' },
  'integrations/mail/context.ts | this.watcher.startFollowupCheck(() => this.checkDueFollowups().then(() => { /* void */ }));': { n: 1, place: 'quiet', why: 'a quiet engine builds no MailContext' },
  'integrations/mail/watch.ts | this.followupTimer = setInterval(() => {': { n: 1, place: 'quiet', why: 'the MailContext\'s watcher' },
  'integrations/mail/providers/oauth-gmail.ts | const timer = setInterval(() => { void tick(); }, intervalMs);': { n: 1, place: 'quiet', why: 'a mailbox watch, started by watcher.attach' },
  'integrations/mail/providers/oauth-graph.ts | const timer = setInterval(() => { void tick(); }, intervalMs);': { n: 1, place: 'quiet', why: 'a mailbox watch, started by watcher.attach' },
  'integrations/mail/providers/imap-smtp.ts | const timer = setInterval(() => { void tick(); }, intervalMs);': { n: 1, place: 'quiet', why: 'a mailbox watch, started by watcher.attach' },
  'integrations/inbox/bootstrap.ts | reminderPoller = startReminderPoller(pollerOpts);': { n: 1, place: 'quiet', why: 'a quiet engine does not bootstrap the inbox, and a rebootstrap needs a runtime' },
  'integrations/inbox/inbox-reminder-poller.ts | export function startReminderPoller(opts: ReminderPollerOptions): ReminderPoller {': { n: 1, place: 'quiet', why: 'started only by bootstrapInbox' },
  'integrations/inbox/inbox-reminder-poller.ts | const handle = setInterval(() => { void tick(); }, interval);': { n: 1, place: 'quiet', why: 'inside startReminderPoller' },
  'core/worker-loop.ts | this.timer = setInterval(() => void this.tick(), this.intervalMs);': { n: 1, place: 'quiet', why: 'the worker loop, which startWorkerLoop does not start while quiet' },
  'core/engine.ts | startWorkerLoop(intervalMs?: number | undefined): void {': { n: 1, place: 'quiet', why: 'returns while quiet' },
  'core/engine.ts | this._workerLoop.start();': { n: 1, place: 'quiet', why: 'inside startWorkerLoop' },
  'server/http-api.ts | this.engine.startWorkerLoop();': { n: 1, place: 'quiet', why: 'startWorkerLoop returns while quiet' },
  'core/engine.ts | this._bulkSweepTimer = setInterval(sweep, 5 * 60_000);': { n: 1, place: 'quiet', why: 'guarded by restoreQuiet() with the approval queue' },
  'core/engine.ts | this._approvalSweepTimer = runOutsideGroup(() => setInterval(sweep, 5 * 60_000));': { n: 1, place: 'quiet', why: '_startApprovalQueue, not called while quiet' },
  'core/engine.ts | this._approvalExecutorTimer = runOutsideGroup(() => setInterval(tick, 30_000));': { n: 1, place: 'quiet', why: '_startApprovalQueue, not called while quiet' },
  'core/engine.ts | this._searchProbe.start();': { n: 1, place: 'quiet', why: 'guarded by restoreQuiet(): the probe sends a query out' },
  'core/engine.ts | const scheduledPoller = startScheduledSendPoller({': { n: 1, place: 'quiet', why: 'inside the mail block a quiet engine skips' },
  'core/engine.ts | this._erasureSweepTimer = setInterval(() => this.sweepConnectionErasures(), ERASURE_SWEEP_INTERVAL_MS);': { n: 1, place: 'runs', why: 'the erasure sweep: without it the erasure run again cannot finish' },
  'core/engine.ts | this._wireRetentionTimer = setInterval(() => this._pruneWireCaptures(), 60 * 60_000);': { n: 1, place: 'runs', why: 'deletes local wire captures; reads and sends nothing' },
  'core/engine.ts | this._auditRetentionTimer = setInterval(() => this._sweepAuditLog(), 60 * 60_000);': { n: 1, place: 'runs', why: 'prunes the local audit log' },
  'core/engine.ts | this._promptCleanupTimer = setInterval(() => {': { n: 1, place: 'runs', why: 'expires pending questions locally' },
  'core/engine.ts | this._runSweepTimer = setInterval(() => this.endEndedMandateRuns(), 5 * 60_000);': { n: 1, place: 'runs', why: 'ends runs of ended mandates: stops work, starts none' },
  'core/engine.ts | this._backupAgeTimer = setInterval(() => void this._sweepBackupAge(), BACKUP_AGE_SWEEP_MS);': { n: 1, place: 'runs', why: 'deletes local backups past their age; uploads nothing' },
  'core/session-store.ts | this.evictTimer = setInterval(() => {': { n: 1, place: 'runs', why: 'evicts idle in-memory sessions' },
  'core/prompt-store.ts | timer = setInterval(read, EXPIRY_CHECK_MS);': { n: 1, place: 'runs', why: 'expires pending questions locally' },
  'core/managed-hook.ts | flushTimer = setInterval(() => { void flush(); void flushPot(); }, flushIntervalMs);': { n: 1, place: 'runs', why: 'usage reports to the control plane: counts, no store data' },
  'core/managed-hook.ts | resyncTimer = setInterval(() => { void syncStatus(); }, resyncIntervalMs);': { n: 1, place: 'runs', why: 'status from the control plane' },
  'server/http-api.ts | this.rateGcTimer = setInterval(() => {': { n: 1, place: 'runs', why: 'clears the limiter\'s map' },
  'server/http-api.ts | setInterval(() => {': { n: 1, place: 'runs', why: 'clears the key-test limiter\'s map' },
  'egress-proxy/main.ts | setInterval(() => { registry.sweep(); }, 1000).unref();': { n: 1, place: 'not-engine', why: 'the egress proxy, its own process' },
  'core/worker-loop.ts | const heartbeat = setInterval(() => {': { n: 1, place: 'in-run', why: 'inside a task the worker loop runs' },
  'tools/builtin/spawn.ts | heartbeat = setInterval(() => {': { n: 1, place: 'in-run', why: 'inside an agent run' },
  'tools/builtin/pipeline.ts | const timer = setInterval(() => {': { n: 1, place: 'in-run', why: 'inside a workflow run' },
  'core/export-archive.ts | const beat = setInterval(() => {': { n: 1, place: 'in-run', why: 'inside an export request, which a quiet engine refuses' },
  'core/document-extract.ts | ? setInterval(() => {': { n: 1, place: 'in-run', why: 'inside a document read of a run or request' },
  'core/bulk-apply.ts | const beat = setInterval(() => {': { n: 1, place: 'in-run', why: 'inside a bulk run' },
  'server/http-api.ts | const keepaliveTimer = setInterval(() => {': { n: 1, place: 'in-run', why: 'a stream of a request' },
  'server/http-api.ts | const keepalive = setInterval(() => {': { n: 1, place: 'in-run', why: 'a stream of a request' },
  'server/http-api.ts | const heartbeat = setInterval(() => {': { n: 1, place: 'in-run', why: 'a stream of a request' },
  'server/http-api.ts | const keepAlive = setInterval(() => { res.write(\': keep-alive\\n\\n\'); }, 15_000);': { n: 1, place: 'in-run', why: 'a stream of a request' },
  'cli/stream-handler.ts | pipelineHeartbeat = setInterval(() => redrawPipelineBlock(stdout), 500);': { n: 1, place: 'not-engine', why: 'the terminal client' },
  'cli/spinner.ts | this.timer = setInterval(() => {': { n: 2, place: 'not-engine', why: 'the terminal client' },
  'index.ts | await api.start(port);': { n: 1, place: 'runs', why: 'starts the HTTP server, whose first check is the quiet gate' },
  'integrations/inbox/cold-start-adapter.ts | opts.tracker.start(accountId);': { n: 1, place: 'quiet', why: 'the inbox cold start, which a quiet engine never bootstraps' },
  'server/http-api.ts | runRegistry?.start(sessionId, runId, principalTag(askStamp.principal));': { n: 1, place: 'in-run', why: 'registers a run a request started' },
  'orchestrator/runtime-adapter.ts | stepTimeout.start(() => { agent.abort(); });': { n: 2, place: 'in-run', why: 'a workflow step\'s timeout' },
  'cli/stream-handler.ts | spinner.start(\'Running...\');': { n: 1, place: 'not-engine', why: 'the terminal client' },
};

describe('the quiet state after a restore', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it('counts only the exact value true, read once when the module loads', async () => {
    for (const [value, quiet] of [['true', true], ['1', false], ['TRUE', false], ['yes', false], ['', false], [' true', false]] as const) {
      vi.stubEnv('LYNOX_RESTORE_QUIET', value);
      vi.resetModules();
      const m = await import('./restore-quiet.js');
      expect(m.restoreQuiet(), JSON.stringify(value)).toBe(quiet);
      // Fixed for the process: a later change of the variable changes nothing.
      vi.stubEnv('LYNOX_RESTORE_QUIET', quiet ? 'false' : 'true');
      expect(m.restoreQuiet()).toBe(quiet);
    }
  });

  it('has one reader of the variable', () => {
    const readers = sourceFiles().filter(([f, t]) => t.includes('LYNOX_RESTORE_QUIET') && f !== 'core/restore-quiet.ts' && f !== 'contract/env-registry.ts').map(([f]) => f);
    expect(readers).toEqual([]);
  });

  it('places every start site in src, and no placed one is gone', () => {
    const found = new Map<string, number>();
    for (const [f, t] of sourceFiles()) for (const l of startSites(t)) found.set(`${f} | ${l}`, (found.get(`${f} | ${l}`) ?? 0) + 1);
    const unplaced = [...found].filter(([k, n]) => PLACED[k]?.n !== n).map(([k, n]) => `${k} (x${String(n)})`);
    expect(unplaced, 'a new or changed start site: place it in PLACED, and guard it with restoreQuiet() if it reads or sends store data').toEqual([]);
    expect(Object.keys(PLACED).filter((k) => !found.has(k)), 'a placed start site is gone: remove its entry').toEqual([]);
  });

  it('the scan sees a start site (control)', () => {
    expect(startSites('const x = 1;\n  this.t = setInterval(() => go(), 5);\n  // setInterval(commented)\n  runner.start();\n')).toEqual(['this.t = setInterval(() => go(), 5);', 'runner.start();']);
  });
});
