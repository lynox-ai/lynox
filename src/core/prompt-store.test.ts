import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OWNER_PRINCIPAL, principalFromTag } from './request-principal.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { PromptStore, PromptConflictError, promptOriginOf, parseOriginJson, originWireFields, principalOfPrompt } from './prompt-store.js';
import { RunHistory } from './run-history.js';

/**
 * A fresh in-memory database carrying the REAL `pending_prompts` schema.
 *
 * This used to hand-roll the DDL, mirroring "migrations v25 + v27 + v29 + v33 +
 * v43" in a comment. That copy drifted the moment a migration added a column —
 * and it drifts SILENTLY in the safe-looking direction: the fixture keeps
 * passing against a schema production does not have, until an insert names the
 * missing column and 56 tests fail at once for one reason. `RunHistory` runs the
 * ladder in its constructor and accepts `:memory:`, so there is no second copy
 * to keep in step.
 *
 * ⚠ Five more hand-rolled copies remain, all in `src/server/http-api.test.ts`.
 * They were left alone here on purpose — that file is the known full-run-flaky
 * one, and rewriting six fixtures inside it does not belong in a change about
 * triggers.
 */
function makeDb(): { db: Database.Database; close: () => void } {
  const history = new RunHistory(':memory:');
  return { db: history.getDb(), close: () => { history.close(); } };
}

describe('PromptStore', () => {
  let db: Database.Database;
  let store: PromptStore;
  let closeDb: () => void;

  beforeEach(() => {
    ({ db, close: closeDb } = makeDb());
    store = new PromptStore(db);
  });

  afterEach(() => {
    closeDb();
  });

  describe('a mandate\'s question ends with its grant (v60)', () => {
    const GRANT = { kind: 'mandate' as const, email: 'setup@example.org', mandateId: 'grant-1' };
    const OTHER = { kind: 'mandate' as const, email: 'other@example.org', mandateId: 'grant-2' };

    it('writes the grant of the mandate that asked, on every kind of question, and none for the owner', () => {
      const stamp = { principal: GRANT };
      const ids = [
        store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, undefined, stamp),
        store.insertAskUserTabs('s-2', [{ question: 'a?' }], undefined, stamp),
        store.insertAskSecret('s-3', 'KEY', 'secret?', undefined, undefined, stamp),
        store.insertConnectMail('s-4', 'mail?', '{}', undefined, stamp),
        store.insertOnboardingBasics('s-5', [{ question: 'b?' }], ['k'], stamp),
      ];
      for (const id of ids) expect(store.getById(id)!.mandate_id).toBe('grant-1');
      expect(store.getById(store.insertAskUser('s-6', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: OWNER_PRINCIPAL }))!.mandate_id).toBeNull();
      expect(store.getById(store.insertAskUser('s-7', 'q?'))!.mandate_id).toBeNull();
    });

    it('reads the grant back with who asked', () => {
      const row = store.getById(store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: GRANT }))!;
      expect(principalOfPrompt(row)).toEqual({ kind: 'mandate', email: 'setup@example.org', mandateId: 'grant-1' });
      expect(principalOfPrompt({ created_by: 'mandate:setup@example.org', mandate_id: null })).toEqual({ kind: 'mandate', email: 'setup@example.org' });
      expect(principalOfPrompt({ created_by: 'owner', mandate_id: 'grant-1' })).toEqual(OWNER_PRINCIPAL);
    });

    it('closes the pending questions of an ended grant and of a mandate that names none, and nothing else', () => {
      const ended = store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: GRANT });
      const live = store.insertAskUser('s-2', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: OTHER });
      const owner = store.insertAskUser('s-3', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: OWNER_PRINCIPAL });
      const unstamped = store.insertAskUser('s-4', 'q?');
      const before60 = store.insertAskUser('s-5', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: GRANT });
      db.prepare('UPDATE pending_prompts SET mandate_id = NULL WHERE id = ?').run(before60);
      const answered = store.insertAskUser('s-6', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: GRANT });
      expect(store.answerUser(answered, 'yes', OWNER_PRINCIPAL)).toBe(true);

      const asked: string[] = [];
      expect(store.expireEndedMandates((id) => { asked.push(id); return id === 'grant-2'; })).toBe(2);
      for (const id of [ended, before60]) {
        const row = store.getById(id)!;
        expect(row.status).toBe('expired');
        expect(row.closed_reason).toBe('mandate_ended');
      }
      for (const id of [live, owner, unstamped]) expect(store.getById(id)!.status).toBe('pending');
      expect(store.getById(answered)!.status).toBe('answered');
      // The owner's and the unstamped question are not asked about at all.
      expect(asked.sort()).toEqual(['grant-1', 'grant-2']);
      // Once the other grant ends as well, the next pass closes its question too.
      expect(store.expireEndedMandates(() => false)).toBe(1);
      expect(store.getById(live)!.closed_reason).toBe('mandate_ended');
    });

    it('releases a run waiting on the question at once, as an expiry', async () => {
      const id = store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, undefined, { principal: GRANT });
      const wait = store.waitForSettled(id);
      store.expireEndedMandates(() => false);
      await expect(wait).resolves.toEqual({ status: 'expired' });
    });
  });

  describe('who asked (v57)', () => {
    it('records the asker and a run by hand on every kind of question', () => {
      const stamp = { principal: principalFromTag('mandate:setup@example.org'), handRun: true };
      const ids = [
        store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, 'trg-1', stamp),
        store.insertAskUserTabs('s-2', [{ question: 'a?' }], undefined, stamp),
        store.insertAskSecret('s-3', 'KEY', 'secret?', undefined, undefined, stamp),
        store.insertConnectMail('s-4', 'mail?', '{}', undefined, stamp),
        store.insertOnboardingBasics('s-5', [{ question: 'b?' }], ['k'], stamp),
      ];
      for (const id of ids) {
        const row = store.getById(id)!;
        expect(row.created_by).toBe('mandate:setup@example.org');
        expect(row.hand_run).toBe(1);
      }
      const plain = store.getById(store.insertAskUser('s-6', 'q?'))!;
      expect(plain.created_by).toBeNull();
      expect(plain.hand_run).toBe(0);
    });

    it('finds a trigger\'s newest question whatever became of it — also after the engine\'s own expiry', () => {
      const id = store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, 'trg-1', { principal: principalFromTag('owner'), handRun: true });
      db.prepare(`UPDATE pending_prompts SET expires_at = datetime('now', '-1 minute') WHERE id = ?`).run(id);
      store.expireOld();
      expect(store.getPendingForTrigger('trg-1')).toBeUndefined();
      const latest = store.getLatestForTrigger('trg-1')!;
      expect(latest.id).toBe(id);
      expect(latest.status).toBe('expired');
      expect(latest.hand_run).toBe(1);
      expect(store.getLatestForTrigger('trg-other')).toBeUndefined();
    });

    it('of two questions of one trigger, finds the newer', () => {
      const older = store.insertAskUser('s-7', 'first?', undefined, undefined, undefined, undefined, 'trg-2', { principal: principalFromTag('owner') });
      db.prepare(`UPDATE pending_prompts SET created_at = datetime('now', '-1 hour'), status = 'answered' WHERE id = ?`).run(older);
      const newer = store.insertAskUser('s-7', 'second?', undefined, undefined, undefined, undefined, 'trg-2', { principal: principalFromTag('mandate:setup@example.org'), handRun: true });
      expect(store.getLatestForTrigger('trg-2')!.id).toBe(newer);
    });
  });

  describe('single-question ask_user', () => {
    it('round-trips insert -> answer -> waitForAnswer', async () => {
      const id = store.insertAskUser('s1', 'hello?', ['yes', 'no']);
      const wait = store.waitForAnswer(id);
      // Answer asynchronously -- event bus should deliver quickly.
      setTimeout(() => { store.answerUser(id, 'yes', OWNER_PRINCIPAL); }, 10);
      const row = await wait;
      expect(row?.status).toBe('answered');
      expect(row?.answer).toBe('yes');
    });

    it('persists multi_select so a reconnect can restore it (v33)', () => {
      const multiId = store.insertAskUser('s1', 'pick some?', ['a', 'b', 'c'], true);
      expect(store.getById(multiId)?.multi_select).toBe(1);
      expect(store.getPending('s1')?.multi_select).toBe(1);
      // Default + explicit-false stay NULL (single-select), unchanged for pre-v33 callers.
      const singleId = store.insertAskUser('s2', 'pick one?', ['a', 'b']);
      expect(store.getById(singleId)?.multi_select).toBeNull();
      const falseId = store.insertAskUser('s3', 'pick one?', ['a', 'b'], false);
      expect(store.getById(falseId)?.multi_select).toBeNull();
    });

    it('resolves immediately if already answered (fast path)', async () => {
      const id = store.insertAskUser('s1', 'q');
      store.answerUser(id, 'a', OWNER_PRINCIPAL);
      const row = await store.waitForAnswer(id);
      expect(row?.answer).toBe('a');
    });

    it('answerUser is idempotent -- second call returns false', () => {
      const id = store.insertAskUser('s1', 'q');
      expect(store.answerUser(id, 'a', OWNER_PRINCIPAL)).toBe(true);
      expect(store.answerUser(id, 'a', OWNER_PRINCIPAL)).toBe(false);
    });
  });

  describe('multi-question tabs', () => {
    it('stores questions and accepts array answers', async () => {
      const id = store.insertAskUserTabs('s1', [
        { question: 'q1', header: 'H1' },
        { question: 'q2', options: ['a', 'b'] },
      ]);
      const row = store.getById(id);
      expect(row?.questions_json).toContain('q1');
      expect(row?.questions_json).toContain('q2');

      const wait = store.waitForAnswer(id);
      setTimeout(() => { store.answerUserTabs(id, ['x', 'y'], OWNER_PRINCIPAL); }, 10);
      const answered = await wait;
      expect(answered?.answer).toBe(JSON.stringify(['x', 'y']));
    });

    it('rejects empty questions', () => {
      expect(() => store.insertAskUserTabs('s1', [])).toThrow();
    });

    it('persists partial answers without settling', () => {
      const id = store.insertAskUserTabs('s1', [{ question: 'q1' }, { question: 'q2' }]);
      store.setPartialAnswers(id, ['first', null], OWNER_PRINCIPAL);
      const row = store.getById(id);
      expect(row?.status).toBe('pending'); // not settled
      expect(row?.partial_answers_json).toBe(JSON.stringify(['first', null]));
    });
  });

  describe('a credential typed as an answer is masked before it is stored', () => {
    // Built at run time: no key-shaped literal in the source.
    const body = 'q1w2e3r4t5y6'.repeat(8);
    const pem = ['-----BEGIN ', 'PRIVATE KEY-----\n', body, '\n-----END ', 'PRIVATE KEY-----'].join('');
    const vendor = ['sk', 'proj', 'Ab1Cd2Ef3Gh4Ij5_Kl6Mn7-Op8Qr9St0Uv1Wx2Yz3'].join('-');

    it('a single answer: neither the stored row nor what waitForAnswer hands on holds the key, and the note points to ask_secret', async () => {
      const id = store.insertAskUser('s1', 'q');
      store.answerUser(id, `here it is: ${pem}`, OWNER_PRINCIPAL);
      const row = await store.waitForAnswer(id);
      expect(row?.answer).not.toContain(body);
      expect(row?.answer).toContain('here it is: ***');
      expect(row?.answer).toContain('collect it with ask_secret');
    });

    it('every tab answer and a partial answer, without the note', () => {
      const id = store.insertAskUserTabs('s1', [{ question: 'q1' }, { question: 'q2' }]);
      store.setPartialAnswers(id, [vendor, null], OWNER_PRINCIPAL);
      expect(store.getById(id)?.partial_answers_json).toBe(JSON.stringify([`***${vendor.slice(-4)}`, null]));
      store.answerUserTabs(id, ['plain', `key ${vendor}`], OWNER_PRINCIPAL);
      const answers = JSON.parse(store.getById(id)!.answer!) as string[];
      expect(answers[0]).toBe('plain');
      expect(answers[1]).not.toContain(vendor);
      expect(answers[1]).toBe(`key ***${vendor.slice(-4)}`);
    });

    it('control: an answer without a credential is stored as typed', () => {
      const id = store.insertAskUser('s1', 'q');
      store.answerUser(id, 'Yes, the shop is beispiel-laden.myshopify.com', OWNER_PRINCIPAL);
      expect(store.getById(id)?.answer).toBe('Yes, the shop is beispiel-laden.myshopify.com');
    });
  });

  describe('unicity per session', () => {
    it('rejects a second pending prompt in the same session', () => {
      store.insertAskUser('s1', 'q1');
      expect(() => store.insertAskUser('s1', 'q2')).toThrow(PromptConflictError);
    });

    it('allows new prompt after previous is answered', () => {
      const id = store.insertAskUser('s1', 'q1');
      store.answerUser(id, 'a', OWNER_PRINCIPAL);
      expect(() => store.insertAskUser('s1', 'q2')).not.toThrow();
    });

    it('allows new prompt after previous is expired', () => {
      // Insert, then manually mark expired to simulate TTL elapsed.
      const id = store.insertAskUser('s1', 'q1');
      db.prepare(`UPDATE pending_prompts SET status = 'expired' WHERE id = ?`).run(id);
      expect(() => store.insertAskUser('s1', 'q2')).not.toThrow();
    });
  });

  describe('an abandoned onboarding card does not wedge the session', () => {
    // The Step-0 basics prompt is written by the UI and settled only on SAVE.
    // Its skip button and both fail-open error paths return without telling the
    // server, and a closed tab does not either — so the row sat `pending` for
    // the full 24h TTL and the per-session UNIQUE index made every later
    // ask_user / ask_secret throw. Invisible, too: the pending endpoint reports
    // onboarding_basics as `pending: false`.
    it('lets an agent prompt supersede a pending onboarding_basics row', () => {
      const orphan = store.insertOnboardingBasics('s1', [{ question: 'What is the company called?' }], ['company']);
      expect(() => store.insertAskUser('s1', 'q2')).not.toThrow();
      const row = db
        .prepare(`SELECT status, closed_reason FROM pending_prompts WHERE id = ?`)
        .get(orphan) as { status: string; closed_reason: string | null };
      // Expired, not deleted — the row still explains what happened, to a late answer as well.
      expect(row.status).toBe('expired');
      expect(row.closed_reason).toBe('superseded');
    });

    it('supersedes it for ask_secret too, not just ask_user', () => {
      store.insertOnboardingBasics('s1', [{ question: 'q' }], ['company']);
      expect(() => store.insertAskSecret('s1', 'need a key', 'STRIPE_KEY', 'api_key')).not.toThrow();
    });

    it('does NOT let an onboarding card displace a live agent prompt', () => {
      // The asymmetry is the point: a run is blocked on the agent's question,
      // so that one wins. Without this the fix would trade one wedge for a
      // worse one.
      store.insertAskUser('s1', 'q1');
      expect(() => store.insertOnboardingBasics('s1', [{ question: 'q' }], ['company'])).toThrow(PromptConflictError);
    });

    it('still conflicts when the blocker is a normal prompt', () => {
      // The retry must be scoped to the abandoned card. A second agent prompt
      // has to keep throwing, or the UNIQUE index stops meaning anything.
      store.insertAskUserTabs('s1', [{ question: 'q1' }]);
      expect(() => store.insertAskUser('s1', 'q2')).toThrow(PromptConflictError);
    });

    it('judges the payload by its kind, not by a substring', () => {
      // payload_json is caller-supplied on connect_mail, so a substring test
      // would misread any account id or folder name that happens to contain
      // those characters — and would then refuse to supersede, wedging the
      // session for the same 24h the fix exists to prevent.
      store.insertOnboardingBasics('s1', [{ question: 'q' }], ['company']);
      const decoyPayload = JSON.stringify({ kind: 'connect_mail', accountId: 'onboarding_basics@example.com' });
      expect(() => store.insertConnectMail('s1', 'connect?', decoyPayload)).not.toThrow();
    });

    it('leaves another session alone', () => {
      // s1 must have its OWN blocker, or the insert below succeeds outright and
      // the expire never runs — which is what the first version of this test
      // did. It then proved nothing: widening the WHERE to `(session_id = ? OR
      // 1=1)` passed the whole file.
      store.insertOnboardingBasics('s1', [{ question: 'q' }], ['company']);
      store.insertOnboardingBasics('s2', [{ question: 'q' }], ['company']);
      store.insertAskUser('s1', 'q1');
      const other = db
        .prepare(`SELECT status FROM pending_prompts WHERE session_id = 's2'`)
        .get() as { status: string };
      expect(other.status).toBe('pending');
    });

    it('never touches a card the user already answered', () => {
      // The `status = 'pending'` clause is what stands between a saved card and
      // silent data loss: flipping an ANSWERED row to expired makes `/promote`
      // refuse it ("Prompt not answered yet"), so the basics the user typed
      // never reach durable knowledge. Deleting that clause passed 36/36.
      const card = store.insertOnboardingBasics('s1', [{ question: 'q' }], ['company']);
      store.answerUserTabs(card, ['ACME Ltd'], OWNER_PRINCIPAL);
      store.insertAskUser('s1', 'q1');
      const row = db
        .prepare(`SELECT status FROM pending_prompts WHERE id = ?`)
        .get(card) as { status: string };
      expect(row.status).toBe('answered');
    });

    it('retries once, not until it wins', () => {
      // The retry flag is the only thing bounding a catch block that calls
      // itself; removing it passed 36/36. Simulated here by leaving a SECOND
      // pending row behind that the expire cannot clear, so an unbounded
      // version would keep going.
      store.insertOnboardingBasics('s1', [{ question: 'q' }], ['company']);
      db.prepare(
        `INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, expires_at)
         VALUES ('ghost', 's1', 'ask_user', 'q', 'answered', datetime('now', '+1 day'))`,
      ).run();
      // The expire clears the card; the retry then succeeds exactly once.
      expect(() => store.insertAskUser('s1', 'q2')).not.toThrow();
      const pending = db
        .prepare(`SELECT COUNT(*) AS c FROM pending_prompts WHERE session_id = 's1' AND status = 'pending'`)
        .get() as { c: number };
      expect(pending.c).toBe(1);
    });
  });

  describe('a wait whose first read fails', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('is refused, and afterwards reads nothing more and listens to nothing', async () => {
      vi.useFakeTimers();
      const id = store.insertAskUser('sess-a', 'q');
      const ac = new AbortController();
      const listen = vi.spyOn(ac.signal, 'addEventListener');
      const unlisten = vi.spyOn(ac.signal, 'removeEventListener');
      const read = vi.spyOn(store, 'getById').mockImplementationOnce(() => { throw new Error('database is locked'); });
      await expect(store.waitForSettled(id, ac.signal), 'the wait is refused').rejects.toThrow('database is locked');
      expect(read, 'positive control: the first read was made').toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000); // past several expiry checks
      expect(read, 'no read on the timer').toHaveBeenCalledTimes(1);
      store.answerUser(id, 'a', OWNER_PRINCIPAL); // the answer's notice reaches no listener
      expect(read, 'no read on the answer').toHaveBeenCalledTimes(1);
      expect(listen, 'positive control: an abort listener was added').toHaveBeenCalledTimes(1);
      expect(unlisten, 'the abort listener is removed').toHaveBeenCalledTimes(1);
      expect(unlisten.mock.calls[0]?.[0]).toBe('abort');
      expect(unlisten.mock.calls[0]?.[1], 'the same function that was added').toBe(listen.mock.calls[0]?.[1]);
    });
  });

  /** How many waits still listen for this question's notice. */
  const listeners = (promptId: string): number =>
    (store as unknown as { emitter: { listenerCount(name: string): number } }).emitter.listenerCount(`settled:${promptId}`);

  describe('a wait whose read on the timer fails', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('is refused with what was thrown, as thrown, and afterwards reads nothing more', async () => {
      vi.useFakeTimers();
      const id = store.insertAskUser('sess-a', 'q');
      const thrown = { code: 'SQLITE_BUSY' }; // not an Error: handed on as it is
      const original = store.getById.bind(store);
      let reads = 0;
      const read = vi.spyOn(store, 'getById').mockImplementation((promptId: string) => {
        reads += 1;
        if (reads === 2) throw thrown;
        return original(promptId);
      });
      const wait = store.waitForSettled(id);
      let refused: unknown;
      wait.catch((err: unknown) => { refused = err; });
      // A failed read that escapes the timer would throw the bare value out of the advance; catch it
      // here so the test fails on an assert that names it, not on a value without a stack.
      let escaped: unknown = 'nothing';
      try {
        await vi.advanceTimersByTimeAsync(30_000); // the first expiry check
      } catch (err: unknown) {
        escaped = err;
      }
      expect(escaped, 'the failed read does not escape the timer').toBe('nothing');
      expect(read, 'positive control: the timer read was made').toHaveBeenCalledTimes(2);
      expect(refused, 'refused with the thrown value itself').toBe(thrown);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(read, 'no read on the timer afterwards').toHaveBeenCalledTimes(2);
      expect(store.answerUser(id, 'a', OWNER_PRINCIPAL), 'positive control: the answer landed and notified').toBe(true);
      expect(read, 'no read on a notice afterwards').toHaveBeenCalledTimes(2);
    });
  });

  describe('a wait whose read fails on another wait\'s notice', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('is refused itself and reads nothing more, while the wait that saw the expiry ends as expired', async () => {
      vi.useFakeTimers();
      const id = store.insertAskUser('sess-a', 'q');
      const original = store.getById.bind(store);
      let reads = 0;
      const read = vi.spyOn(store, 'getById').mockImplementation((promptId: string) => {
        reads += 1;
        if (reads === 3) throw new Error('database is locked');
        return original(promptId);
      });
      // Read 1: the waiting wait finds the question open.
      const waiting = store.waitForSettled(id);
      expect(listeners(id), 'positive control: the waiting wait listens').toBe(1);
      let waitingError: unknown;
      waiting.catch((err: unknown) => { waitingError = err; });
      db.prepare(`UPDATE pending_prompts SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 60_000).toISOString(), id);
      // Read 2: the second wait sees the expiry, closes the row, ends and then notifies; read 3
      // is the waiting wait's read on that notice, and it fails.
      const seeing = store.waitForSettled(id);
      expect(await seeing, 'the wait that saw the expiry').toEqual({ status: 'expired' });
      await vi.advanceTimersByTimeAsync(0);
      expect(waitingError, 'the wait whose read failed is refused').toBeInstanceOf(Error);
      expect((waitingError as Error).message).toBe('database is locked');
      expect(read, 'positive control: three reads, the third failed').toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(120_000); // past several expiry checks
      expect(read, 'no read on the timer afterwards').toHaveBeenCalledTimes(3);
      expect(listeners(id), 'no read on a notice afterwards: nobody listens').toBe(0);
    });
  });

  describe('a wait that sees the expiry itself', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('ends as expired before it notifies, so a read of its own notice cannot refuse it', async () => {
      vi.useFakeTimers();
      const id = store.insertAskUser('sess-a', 'q');
      db.prepare(`UPDATE pending_prompts SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 60_000).toISOString(), id);
      const original = store.getById.bind(store);
      let reads = 0;
      const read = vi.spyOn(store, 'getById').mockImplementation((promptId: string) => {
        reads += 1;
        if (reads === 2) throw new Error('database is locked'); // a read on its own notice
        return original(promptId);
      });
      await expect(store.waitForSettled(id), 'the wait ends as expired').resolves.toEqual({ status: 'expired' });
      expect(read, 'one read: its own notice reaches no listener of its own').toHaveBeenCalledTimes(1);
      read.mockRestore();
      expect(store.getById(id)!.status, 'positive control: the row is closed').toBe('expired');
    });
  });

  describe('abort signal', () => {
    it('resolves with aborted outcome immediately when signal already aborted', async () => {
      const id = store.insertAskUser('s1', 'q');
      const ac = new AbortController();
      ac.abort();
      const outcome = await store.waitForSettled(id, ac.signal);
      expect(outcome.status).toBe('aborted');
    });

    it('resolves with aborted when signal fires during wait', async () => {
      const id = store.insertAskUser('s1', 'q');
      const ac = new AbortController();
      const promise = store.waitForSettled(id, ac.signal);
      setTimeout(() => ac.abort(), 20);
      const outcome = await promise;
      expect(outcome.status).toBe('aborted');
    });
  });

  describe('expiry', () => {
    it('expireOld transitions past-due prompts and notifies waiters', async () => {
      const id = store.insertAskUser('s1', 'q');
      // Force expires_at into the past.
      db.prepare(`UPDATE pending_prompts SET expires_at = datetime('now', '-1 minute') WHERE id = ?`).run(id);
      const wait = store.waitForSettled(id);
      store.expireOld();
      const outcome = await wait;
      expect(outcome.status).toBe('expired');
    });

    it('expirePrompt settles a single in-flight wait with expired and frees the session slot', async () => {
      const id = store.insertAskUser('s1', 'q');
      const wait = store.waitForSettled(id);
      expect(store.expirePrompt(id, 'run_stopped')).toBe(true);
      const outcome = await wait;
      expect(outcome.status).toBe('expired');
      // Slot is free again — a fresh prompt for the same session must insert.
      expect(() => store.insertAskUser('s1', 'q2')).not.toThrow();
    });

    it('expirePrompt is idempotent', () => {
      const id = store.insertAskUser('s1', 'q');
      expect(store.expirePrompt(id, 'run_stopped')).toBe(true);
      expect(store.expirePrompt(id, 'run_stopped')).toBe(false);
    });

    it('expirePrompt is a no-op for an already-answered prompt', () => {
      const id = store.insertAskUser('s1', 'q');
      store.answerUser(id, 'a', OWNER_PRINCIPAL);
      expect(store.expirePrompt(id, 'run_stopped')).toBe(false);
      expect(store.getById(id)?.status).toBe('answered');
    });
  });

  describe('getPending', () => {
    it('returns undefined when nothing pending', () => {
      expect(store.getPending('nope')).toBeUndefined();
    });

    it('returns the pending row with questions_json populated for tabs', () => {
      const id = store.insertAskUserTabs('s1', [{ question: 'q1' }]);
      const row = store.getPending('s1');
      expect(row?.id).toBe(id);
      expect(row?.questions_json).toBeTruthy();
    });
  });

  // Each SecretOutcome must hit the right column pair on the row.
  // The bug this guards against is a regression that swaps the bind order
  // of (answer_saved, answer_error) and silently produces wrong state.
  describe('answerSecret outcome → column mapping', () => {
    it('saved → answer_saved=1, answer_error=NULL', () => {
      const id = store.insertAskSecret('s1', 'API_KEY', 'enter');
      expect(store.answerSecret(id, 'saved', OWNER_PRINCIPAL)).toBe(true);
      const row = store.getById(id);
      expect(row?.answer_saved).toBe(1);
      expect(row?.answer_error).toBeNull();
      expect(row?.status).toBe('answered');
    });

    it('canceled → answer_saved=0, answer_error=NULL', () => {
      const id = store.insertAskSecret('s1', 'API_KEY', 'enter');
      expect(store.answerSecret(id, 'canceled', OWNER_PRINCIPAL)).toBe(true);
      const row = store.getById(id);
      expect(row?.answer_saved).toBe(0);
      expect(row?.answer_error).toBeNull();
    });

    it('managed_blocked → answer_saved=0, answer_error="managed_blocked"', () => {
      const id = store.insertAskSecret('s1', 'SHOPIFY_TOKEN', 'enter');
      expect(store.answerSecret(id, 'managed_blocked', OWNER_PRINCIPAL)).toBe(true);
      const row = store.getById(id);
      expect(row?.answer_saved).toBe(0);
      expect(row?.answer_error).toBe('managed_blocked');
    });

    it('vault_error → answer_saved=0, answer_error="vault_error"', () => {
      const id = store.insertAskSecret('s1', 'API_KEY', 'enter');
      expect(store.answerSecret(id, 'vault_error', OWNER_PRINCIPAL)).toBe(true);
      const row = store.getById(id);
      expect(row?.answer_saved).toBe(0);
      expect(row?.answer_error).toBe('vault_error');
    });
  });

  describe('connect_mail prompt (v43)', () => {
    const payload = JSON.stringify({ id: 'a', address: 'a@gmail.com', preset: 'gmail' });

    it('inserts a connect_mail row carrying payload_json, never a password', () => {
      const id = store.insertConnectMail('s1', 'Connect mailbox a@gmail.com', payload);
      const row = store.getById(id);
      expect(row?.prompt_type).toBe('connect_mail');
      expect(row?.payload_json).toBe(payload);
      // No secret columns are populated for a mail prompt.
      expect(row?.secret_name).toBeNull();
      // The store never holds a password — the payload carries only config.
      expect(row?.payload_json).not.toContain('pass');
    });

    it('getPending restores the connect_mail row with its payload (reconnect path)', () => {
      store.insertConnectMail('s1', 'Connect mailbox a@gmail.com', payload);
      const pending = store.getPending('s1');
      expect(pending?.prompt_type).toBe('connect_mail');
      expect(pending?.payload_json).toBe(payload);
    });

    it('answerMailConnect(true) → answer_saved=1 (connected), answer_error=NULL', () => {
      const id = store.insertConnectMail('s1', 'q', payload);
      expect(store.answerMailConnect(id, true, OWNER_PRINCIPAL)).toBe(true);
      const row = store.getById(id);
      expect(row?.answer_saved).toBe(1);
      expect(row?.answer_error).toBeNull();
      expect(row?.status).toBe('answered');
    });

    it('answerMailConnect(false) → answer_saved=0 (canceled)', () => {
      const id = store.insertConnectMail('s1', 'q', payload);
      expect(store.answerMailConnect(id, false, OWNER_PRINCIPAL)).toBe(true);
      const row = store.getById(id);
      expect(row?.answer_saved).toBe(0);
      expect(row?.answer_error).toBeNull();
    });

    it('settles a waiting turn via the event bus (connected)', async () => {
      const id = store.insertConnectMail('s1', 'q', payload);
      const wait = store.waitForAnswer(id);
      setTimeout(() => { store.answerMailConnect(id, true, OWNER_PRINCIPAL); }, 10);
      const row = await wait;
      expect(row?.status).toBe('answered');
      expect(row?.answer_saved).toBe(1);
    });

    it('shares the one-pending-prompt-per-session unicity guard', () => {
      store.insertConnectMail('s1', 'q', payload);
      expect(() => store.insertConnectMail('s1', 'q2', payload)).toThrow(PromptConflictError);
    });
  });

  describe('insertOnboardingBasics (Onboarding Wave 1 Step-0, D9v2)', () => {
    it('inserts a tabs-answerable prompt carrying the engine-only onboarding_basics marker', () => {
      const id = store.insertOnboardingBasics('s-onb', [{ question: 'Company?' }, { question: 'Role?' }], ['company', 'role']);
      const row = store.getById(id);
      expect(row?.prompt_type).toBe('ask_user');
      expect(row?.questions_json).not.toBeNull(); // tabs-shaped → the existing /reply-tabs answers it
      // The marker is the promote-path security discriminator (engine-only; a model ask_user has NULL).
      expect(JSON.parse(row!.payload_json!)).toEqual({ kind: 'onboarding_basics', keys: ['company', 'role'] });
    });

    it('throws on an empty question set', () => {
      expect(() => store.insertOnboardingBasics('s-onb2', [], [])).toThrow();
    });
  });

  // A prompt raised inside a workflow step can sit here for minutes, which is
  // exactly the window a page gets reloaded in. The live SSE event carries the
  // origin; without persisting it the restored dialog drops back to the
  // unexplained "Allow / Deny" the whole feature exists to prevent.
  describe('prompt origin (v52)', () => {
    const origin = { workflowName: 'bexio Triage Phase 1-3', stepId: 'load_contacts', stepTask: 'Paginate contacts' };

    it('persists the origin on every prompt kind that a step can raise', () => {
      const cases: Array<[string, string]> = [
        ['ask_user', store.insertAskUser('o1', 'Allow?', ['Allow', 'Deny'], false, undefined, origin)],
        ['tabs', store.insertAskUserTabs('o2', [{ question: 'Which?' }], origin)],
        ['ask_secret', store.insertAskSecret('o3', 'BEXIO_TOKEN', 'Key?', 'api_key', origin)],
        ['connect_mail', store.insertConnectMail('o4', 'Connect', '{"address":"a@b.c"}', origin)],
      ];
      for (const [kind, id] of cases) {
        const row = store.getById(id);
        expect(JSON.parse(row!.origin_json!), kind).toEqual(origin);
      }
    });

    it('stores NULL when the prompt has no origin — a main-agent prompt must render no origin line', () => {
      const id = store.insertAskUser('o5', 'Allow?', ['Allow', 'Deny']);
      expect(store.getById(id)?.origin_json).toBeNull();
    });

    it('keeps a partial origin partial instead of inventing the missing half', () => {
      const id = store.insertAskUser('o6', 'Allow?', undefined, false, undefined, { stepId: 'solo' });
      expect(JSON.parse(store.getById(id)!.origin_json!)).toEqual({ stepId: 'solo' });
    });
  });
});

/**
 * The suite above builds `pending_prompts` by hand, so it can only prove the
 * store agrees with ITSELF — a migration that added the wrong column name, or
 * none at all, would leave every test above green and every real tenant
 * throwing on the first workflow prompt. This one runs the actual migrations.
 */
describe('PromptStore against the real migrated schema', () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('writes and reads the origin on a database built by the migrations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-prompt-origin-'));
    tmpDirs.push(dir);
    const history = new RunHistory(join(dir, 'history.db'));
    try {
      const store = new PromptStore(history.getDb());
      const id = store.insertAskUser('real-1', 'Allow?', ['Allow', 'Deny'], false, undefined, {
        workflowName: 'bexio Triage Phase 1-3',
        stepId: 'load_contacts',
      });
      expect(JSON.parse(store.getById(id)!.origin_json!))
        .toEqual({ workflowName: 'bexio Triage Phase 1-3', stepId: 'load_contacts' });
    } finally {
      history.close();
    }
  });

  // Every way an answer is stored records who gave it (v68): the owner as `owner`, a mandate as
  // its tag with the grant it answered under. A call that names nobody stores nothing.
  it('records who answered, on each of the four ways an answer is stored', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-answered-by-'));
    tmpDirs.push(dir);
    const history = new RunHistory(join(dir, 'history.db'));
    try {
      const store = new PromptStore(history.getDb());
      const eva = { kind: 'mandate' as const, email: 'eva@example.invalid', mandateId: 'grant-1' };
      const who = (id: string): unknown => {
        const r = store.getById(id)!;
        return [r.status, r.answered_by, r.answered_mandate_id];
      };
      const asks: Array<[string, (sid: string) => string, (id: string, by: typeof eva | typeof OWNER_PRINCIPAL) => boolean]> = [
        ['answerUser', (sid) => store.insertAskUser(sid, 'Which?'), (id, by) => store.answerUser(id, 'B', by)],
        ['answerUserTabs', (sid) => store.insertAskUserTabs(sid, [{ question: 'Which?' }]), (id, by) => store.answerUserTabs(id, ['B'], by)],
        ['answerSecret', (sid) => store.insertAskSecret(sid, 'API_KEY', 'Paste'), (id, by) => store.answerSecret(id, 'saved', by)],
        ['answerMailConnect', (sid) => store.insertConnectMail(sid, 'Connect?', '{}'), (id, by) => store.answerMailConnect(id, true, by)],
      ];
      for (const [name, ask, answer] of asks) {
        const owners = ask(`o-${name}`);
        const evas = ask(`e-${name}`);
        const nobodys = ask(`n-${name}`);
        expect(answer(owners, OWNER_PRINCIPAL), name).toBe(true);
        expect(answer(evas, eva), name).toBe(true);
        expect(() => answer(nobodys, undefined as never), name).toThrow();
        expect([who(owners), who(evas), who(nobodys)], name).toEqual([
          ['answered', 'owner', null],
          ['answered', 'mandate:eva@example.invalid', 'grant-1'],
          ['pending', null, null],
        ]);
      }
    } finally {
      history.close();
    }
  });
});

describe('promptOriginOf', () => {
  it('narrows a full meta to the origin fields and nothing else', () => {
    expect(promptOriginOf({
      workflowName: 'W', stepId: 's', stepTask: 't',
      subagentName: 'triage', subagentTask: 'Fold dupes',
      multiSelect: true,
    })).toEqual({
      workflowName: 'W', stepId: 's', stepTask: 't',
      subagentName: 'triage', subagentTask: 'Fold dupes',
    });
  });

  it('survives on a sub-agent alone — a spawn outside any workflow has no step', () => {
    expect(promptOriginOf({ subagent: true, subagentName: 'triage', subagentTask: 'Fold dupes' }))
      .toEqual({ subagent: true, subagentName: 'triage', subagentTask: 'Fold dupes' });
  });

  it('⭐ keeps the flag when every name is empty — the disclosure is not the spec\'s to delete', () => {
    // `spec.name` of one zero-width space passes `validateSpawnInput` and cleans
    // to nothing in the client. If the flag travelled only alongside a surviving
    // name, the parent could suppress its own disclosure by choosing one.
    expect(promptOriginOf({ subagent: true, subagentName: '', subagentTask: '' }))
      .toEqual({ subagent: true });
  });

  it('⭐ only the engine\'s own `true` counts, not any truthy value off a crafted row', () => {
    // Asserted through `parseOriginJson`, because that is the path a crafted row
    // actually takes — and with values a TRUTHY check would accept. A fixture of
    // `undefined` proves nothing here: it is falsy, so `=== true` and a plain
    // truthy test agree on it, and mutating the comparison survives.
    expect(parseOriginJson('{"subagent":1,"workflowName":"W"}')).toEqual({ workflowName: 'W' });
    expect(parseOriginJson('{"subagent":"false","workflowName":"W"}')).toEqual({ workflowName: 'W' });
    expect(parseOriginJson('{"subagent":true}')).toEqual({ subagent: true });
  });

  it('⭐ bounds what a field can carry into the row and onto the wire', () => {
    // `spec.task` may be 16 KB (MAX_SPAWN_TASK_LENGTH). Unbounded here, all of
    // it was persisted per prompt and pushed through every SSE frame to render
    // 160 characters. This bound is NOT the display bound — it exists so the
    // storage and the transport are finite, and the client is free to clamp
    // tighter for layout without touching it.
    //
    // The fixture is ASTRAL on purpose. With `'x'.repeat()` a UTF-16 `slice`
    // and a code-point slice are indistinguishable, so the bound could be
    // rewritten to cut surrogate pairs in half and every assertion would hold.
    const long = '😀'.repeat(20_000);
    const o = promptOriginOf({ subagent: true, subagentTask: long, stepTask: long })!;
    expect([...o.subagentTask!]).toHaveLength(512);
    expect([...o.stepTask!]).toHaveLength(512);
    expect(o.subagentTask!.isWellFormed(), 'the cut split a surrogate pair').toBe(true);
    // A value inside the bound is untouched — no ellipsis, no trimming.
    expect(promptOriginOf({ stepTask: 'Paginate contacts' })!.stepTask).toBe('Paginate contacts');
  });

  it('is undefined when the meta carries no origin — multiSelect alone is not one', () => {
    expect(promptOriginOf({ multiSelect: true })).toBeUndefined();
    expect(promptOriginOf({})).toBeUndefined();
    expect(promptOriginOf(undefined)).toBeUndefined();
  });

  it('survives on the workflow name alone', () => {
    // The half that matters most to a non-technical user: a step id is jargon,
    // the workflow name is what they clicked. Dropping the origin because two
    // of three fields are missing would lose exactly the useful one.
    expect(promptOriginOf({ workflowName: 'bexio Triage' })).toEqual({ workflowName: 'bexio Triage' });
  });

  it('treats an empty field as absent, so the row cannot claim what the dialog denies', () => {
    // The client-side parser treats '' as absent. If this side kept it, the row
    // would persist `{"workflowName":""}` — an origin the renderer then refuses
    // to show. Two layers disagreeing about the same value is how a stored fact
    // and a displayed one drift apart.
    expect(promptOriginOf({ workflowName: '', stepId: 'load_contacts' }))
      .toEqual({ workflowName: undefined, stepId: 'load_contacts', stepTask: undefined });
    expect(promptOriginOf({ workflowName: '', stepId: '', stepTask: '' })).toBeUndefined();
  });
});

describe('parseOriginJson', () => {
  it('round-trips what promptOriginOf wrote', () => {
    const origin = { workflowName: 'bexio Triage', stepId: 'load_contacts', stepTask: 'Paginate' };
    expect(parseOriginJson(JSON.stringify(origin))).toEqual(origin);
  });

  it('degrades to undefined instead of throwing, whatever the row holds', () => {
    // The origin is a LABEL on a prompt. A bad label must cost the user their
    // provenance line, never the resume of the prompt a run is blocked on —
    // an unguarded JSON.parse here 500s `GET /pending-prompt` for that session
    // and the run stays wedged with no way to answer it.
    //
    // Only the first two of these DISCRIMINATE: they are the cases that throw
    // without the try/catch. The rest pin the contract, not a guard — they would
    // stay green with every shape check deleted, which is why the implementation
    // does not carry those checks.
    expect(() => parseOriginJson('{not json')).not.toThrow();
    expect(parseOriginJson('{not json')).toBeUndefined();
    expect(parseOriginJson('null')).toBeUndefined();
    expect(parseOriginJson('"a string"')).toBeUndefined();
    expect(parseOriginJson('[{"workflowName":"x"}]')).toBeUndefined();
    expect(parseOriginJson(null)).toBeUndefined();
  });

  it('drops non-string fields rather than rendering them', () => {
    expect(parseOriginJson('{"workflowName":42,"stepId":"load_contacts"}'))
      .toEqual({ workflowName: undefined, stepId: 'load_contacts', stepTask: undefined });
  });

  it('⭐ reads back every field the writer can write — no half-known set', () => {
    // The failure this replaces: the write side and the read side were two
    // hand-written field lists, so a field added to one and forgotten in the
    // other persists on the row and comes back as nothing. It looks like a
    // rendering bug and is a parsing one. Both derive from ORIGIN_FIELDS now,
    // and the point of asserting it here is that the DERIVATION is what holds —
    // the exhaustive `Record<keyof PromptOrigin, true>` makes forgetting a field
    // a compile error, and this proves the two agree at runtime as well.
    const full = {
      workflowName: 'W', stepId: 's', stepTask: 't',
      subagentName: 'triage', subagentTask: 'Fold dupes',
    };
    const written = promptOriginOf(full)!;
    expect(parseOriginJson(JSON.stringify(written))).toEqual(full);
  });
});

describe('originWireFields', () => {
  it('names every field on the wire, in the snake_case the client reads', () => {
    expect(originWireFields({
      workflowName: 'W', stepId: 's', stepTask: 't',
      subagentName: 'triage', subagentTask: 'Fold dupes',
    })).toEqual({
      workflow_name: 'W', step_id: 's', step_task: 't',
      subagent_name: 'triage', subagent_task: 'Fold dupes',
    });
  });

  it('agrees with the persisted row about an empty field', () => {
    // The four SSE emits used to read the meta RAW while the row went through
    // `promptOriginOf`, so `''` was absent in the database and present on the
    // wire — the live dialog and the one restored after a refresh could disagree
    // about whether a prompt had an origin at all.
    expect(originWireFields({ workflowName: '', stepId: 'load' }).workflow_name).toBeUndefined();
    expect(promptOriginOf({ workflowName: '', stepId: 'load' })?.workflowName).toBeUndefined();
  });

  it('is all-undefined when there is no origin, so the event grows no fields', () => {
    expect(Object.values(originWireFields(undefined)).every(v => v === undefined)).toBe(true);
  });
});

describe('PromptStore — expiry of a prompt stored in the form the store writes', () => {
  // The store writes `expires_at` as an ISO string. The fixtures above set it with
  // `datetime('now', …)` — SQLite's own form, the one the SQL compared against — and so
  // could not see that an ISO value read as live for the rest of its expiry day. These set
  // it to an ISO instant a few seconds ago, on the same UTC day as SQLite's `now`.
  let db: Database.Database;
  let store: PromptStore;
  let closeDb: () => void;

  beforeEach(async () => {
    // A value a few seconds before midnight lies on the previous day, where the old
    // comparison happened to be right; wait out the first seconds of a day.
    const now = new Date();
    if (now.getUTCHours() === 0 && now.getUTCMinutes() === 0 && now.getUTCSeconds() < 5) {
      await new Promise((r) => setTimeout(r, 5_000));
    }
    ({ db, close: closeDb } = makeDb());
    store = new PromptStore(db);
  });

  afterEach(() => {
    closeDb();
  });

  const setExpiry = (id: string, offsetMs: number): void => {
    db.prepare(`UPDATE pending_prompts SET expires_at = ? WHERE id = ?`)
      .run(new Date(Date.now() + offsetMs).toISOString(), id);
  };

  it('a pending question past its expiry is no longer offered or answerable', () => {
    const id = store.insertAskUser('s-1', 'q?');
    setExpiry(id, -3_000);
    expect(store.getPending('s-1')).toBeUndefined();
    expect(store.answerUser(id, 'yes', OWNER_PRINCIPAL)).toBe(false);
    const secret = store.insertAskSecret('s-2', 'KEY', 'secret?');
    setExpiry(secret, -3_000);
    expect(store.answerSecret(secret, 'saved', OWNER_PRINCIPAL)).toBe(false);
  });

  it('a question still inside its expiry stays offered, survives the sweep, and is answerable', () => {
    const id = store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, 'trg-1');
    setExpiry(id, 60_000);
    expect(store.getPending('s-1')?.id).toBe(id);
    expect(store.expireOld()).toBe(0);
    expect(store.getById(id)!.status).toBe('pending');
    expect(store.answerUser(id, 'yes', OWNER_PRINCIPAL)).toBe(true);
    // Answered and still inside its expiry: the sweep leaves the trigger attached.
    store.expireOld();
    expect(store.getById(id)!.trigger_id).toBe('trg-1');
  });

  it('the sweep closes it, and a waiter already waiting hears it at once', async () => {
    const id = store.insertAskUser('s-1', 'q?');
    setExpiry(id, 60_000);
    const waiting = store.waitForSettled(id);
    setExpiry(id, -3_000);
    expect(store.expireOld()).toBe(1);
    expect(store.getById(id)!.status).toBe('expired');
    const outcome = await Promise.race([
      waiting,
      new Promise((r) => setTimeout(() => r('still waiting'), 1_000)),
    ]);
    expect(outcome).toEqual({ status: 'expired' });
  });

  it('a waiter that sees the expiry itself leaves the row closed, not answerable', async () => {
    const id = store.insertAskUser('s-1', 'q?');
    setExpiry(id, -3_000);
    expect(await store.waitForSettled(id)).toEqual({ status: 'expired' });
    expect(store.getById(id)!.status).toBe('expired');
  });

  it('the sweep detaches a trigger from an answered question past its expiry', () => {
    const id = store.insertAskUser('s-1', 'q?', undefined, undefined, undefined, undefined, 'trg-1');
    expect(store.answerUser(id, 'yes', OWNER_PRINCIPAL)).toBe(true);
    setExpiry(id, -3_000);
    store.expireOld();
    expect(store.getById(id)!.trigger_id).toBeNull();
  });
});

describe('expireUnparked — the reason a restart leaves on the question', () => {
  let db: Database.Database;
  let store: PromptStore;
  let closeDb: () => void;
  beforeEach(() => { ({ db, close: closeDb } = makeDb()); store = new PromptStore(db); });
  afterEach(() => { closeDb(); });

  it('marks every question it closes "process_restarted", and leaves a parked one open', () => {
    const chat = store.insertAskUser('s-chat', 'Which list?');
    const parked = store.insertAskUser('s-task', 'Approve?', undefined, undefined, undefined, undefined, 'trigger-1');
    expect(store.expireUnparked()).toBe(1);
    expect(store.getById(chat)).toMatchObject({ status: 'expired', closed_reason: 'process_restarted' });
    expect(store.getById(parked)).toMatchObject({ status: 'pending', closed_reason: null });
  });

  it('a question whose TTL ran out before the sweep is closed as timed out, not by the restart', () => {
    // The boot sweep runs before the first TTL sweep: a question that timed out during the
    // downtime expired, and an answer to it must not hear that the engine restarted.
    const lapsed = store.insertAskUser('s-lapsed', 'q');
    db.prepare("UPDATE pending_prompts SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 3_000).toISOString(), lapsed);
    const live = store.insertAskUser('s-live', 'q');
    expect(store.expireUnparked()).toBe(2);
    expect(store.getById(lapsed)).toMatchObject({ status: 'expired', closed_reason: 'timed_out' });
    expect(store.getById(live)).toMatchObject({ status: 'expired', closed_reason: 'process_restarted' });
  });

  it('a question closed on its own clock says so, and a withdrawn one says why it was withdrawn', () => {
    const timedOut = store.insertAskUser('s-ttl', 'q');
    db.prepare("UPDATE pending_prompts SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 3_000).toISOString(), timedOut);
    store.expireOld();
    const withdrawn = store.insertAskUser('s-withdrawn', 'q');
    store.expirePrompt(withdrawn, 'run_stopped');
    expect(store.getById(timedOut)).toMatchObject({ status: 'expired', closed_reason: 'timed_out' });
    expect(store.getById(withdrawn)).toMatchObject({ status: 'expired', closed_reason: 'run_stopped' });
  });
});
