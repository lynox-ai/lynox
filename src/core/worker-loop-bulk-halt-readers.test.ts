import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerLoop } from './worker-loop.js';
import { BULK_HALT_REASONS } from './bulk-ledger.js';
import { BULK_NOTICES, bulkHaltForModel, bulkHaltOwnerOnly, bulkPushTitle } from './bulk-notices.js';
import { WORKER_NOTICES } from './worker-notices.js';
import type { Engine } from './engine.js';
import type { NotificationMessage, NotificationRouter } from './notification-router.js';
import type { TriggerRecord } from '../types/index.js';
import { noteMemberConnection, runCollectingMemberNotes } from './member-connection-notes.js';
import { HAND_TEST_EFFECTS } from './hand-run-door.js';

// A halted bulk run's end goes to three readers: the run's history, which a mandate reads too;
// the owner's devices; and the devices of every live grant, whoever planned the run (a mandate
// gets the notices the owner gets). Where the halt's way on is the owner's alone, each reads its
// own sentence (U-383); every other halt stays one push to every device, as before.
const R = BULK_HALT_REASONS;
const HERE = dirname(fileURLToPath(import.meta.url));
const CLOSING = 'Lösen kann das nur der Inhaber.';

function harness(opts: { reason: string | null; plannedBy: 'owner' | 'mandate' | 'mandate-without-grant'; last?: Partial<TriggerRecord>; row?: 'throws' | 'gone' }) {
  const recorded: string[] = [];
  const recordedNotes: (readonly string[] | undefined)[] = [];
  const recordedStatus: string[] = [];
  const sent: NotificationMessage[] = [];
  const planner = opts.plannedBy === 'mandate' ? { kind: 'mandate', mandateId: 'grant-1' }
    // A run a mandate planned before the ledger kept its grant: the planner names no grant.
    : opts.plannedBy === 'mandate-without-grant' ? { kind: 'mandate', email: 'member@example.invalid' } : null;
  const engine = {
    config: { language: 'de' },
    getTaskManager: vi.fn(() => ({ recordTaskRun: vi.fn((_id: string, result: string, status: string, o?: { memberNotes?: readonly string[] }) => { recorded.push(result); recordedNotes.push(o?.memberNotes); recordedStatus.push(status); return true; }) })),
    // No engine.db: no erasure record, so a push about the plan goes out (`#erasedNow`).
    getEngineDb: () => null,
    getBulkLedger: vi.fn(() => ({
      getRunForApply: vi.fn(() => {
        if (opts.row === 'throws') throw new Error('SQLITE_BUSY');
        return opts.row === 'gone' ? null : { phase: 'approved', haltReason: opts.reason, targetSystem: 'api:acme.myshopify.com', delegatedPlanner: planner };
      }),
    })),
    // No chat wrote a bulk run's trigger: the people with access read it by its title (`planChatUnreadable`).
    getRunHistory: vi.fn(() => ({ getWorkflowExact: () => undefined, getWorkflowOriginChats: () => [], getPipelineRunOrigins: () => new Map(), getContentChats: () => [] })),
  } as unknown as Engine;
  const router = {
    hasChannels: vi.fn(() => true),
    notify: vi.fn(async (m: NotificationMessage) => { sent.push(m); }),
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  const task = { id: 't-1', title: 'Bulk apply run-1', effect: 'bulk_apply', bulk_run_id: 'run-1', ...opts.last } as unknown as TriggerRecord;
  const end = (summary: string, said?: string, done: boolean | 'halted' | 'interrupted' = false, told?: { haltReason: string }): void => {
    (loop as unknown as { recordAndNotify: (t: TriggerRecord, s: string, e: boolean | 'halted' | 'interrupted', said?: string, o?: { haltReason: string }) => void }).recordAndNotify(task, summary, done, said, told);
  };
  return { recorded, recordedNotes, recordedStatus, sent, end };
}

const COUNTS = ' 2 von 5 Zielen geschrieben.';

/** A halt the apply pass records (`ledger.halt` under the run lease). */
const APPLY_HALT = /ledger\.halt\(runId, ([^,]+), lease\) === 'lease'\) return displaced\(\);/g;

/**
 * The reasons of the halts in `text` whose own return does not carry them: the statement right
 * after the halt (only comments and constants may come between) is a `return {`, and the reason is
 * looked for from that `return {` to its `};`, not in what comes before it.
 */
function haltsWithoutReason(text: string): string[] {
  const missing: string[] = [];
  for (const h of text.matchAll(APPLY_HALT)) {
    const after = text.slice(h.index + h[0].length);
    const own = /^(?:\s*(?:\/\/[^\n]*|const \w+ = [^\n]+;))*\s*return \{/.exec(after);
    if (own === null) { missing.push(h[1]!); continue; }
    const from = own[0].length - 'return {'.length;
    const end = after.indexOf('};', own[0].length);
    if (!after.slice(from, end).includes(`haltReason: ${h[1]},`)) missing.push(h[1]!);
  }
  return missing;
}

describe('a halted bulk run\'s end, as each reader gets it (U-383)', () => {
  it('records only the fact, pushes the way to the owner\'s devices and the owner to every grant\'s', () => {
    const h = harness({ reason: R.storeAccessEnded, plannedBy: 'mandate' });
    const summary = `${BULK_NOTICES.de.halted('apply', R.storeAccessEnded)}${COUNTS}`;
    h.end(summary);
    expect(h.recorded).toEqual([`lynox konnte den Zugang zum Shop nicht erneuern.${COUNTS}`]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ body: summary, audience: 'owner' });
    expect(h.sent[0]!.mandateId).toBeUndefined();
    expect(h.sent[1]).toMatchObject({ body: `lynox konnte den Zugang zum Shop nicht erneuern. ${CLOSING}${COUNTS}`, audience: 'all_mandates' });
    // Every grant, not one: no grant named.
    expect(h.sent[1]!.mandateId).toBeUndefined();
    // Both name the run the same way.
    expect(h.sent[1]!.title).toBe(h.sent[0]!.title);
  });

  it('leaves the owner\'s member-connection lines out of every grant\'s push; the owner\'s push and the stored lines keep them', async () => {
    const h = harness({ reason: R.storeAccessEnded, plannedBy: 'mandate' });
    const summary = `${BULK_NOTICES.de.halted('apply', R.storeAccessEnded)}${COUNTS}`;
    // The owner's wording of a refused member connection: another member's provider and profile,
    // and the owner's way to change it.
    const NOTE = { en: 'Connection not used: CRM was connected by eva@kanzlei.example with her own login. Change it under Settings → APIs.', de: 'Verbindung nicht genutzt: CRM hat eva@kanzlei.example mit ihrem eigenen Login verbunden. Ändern unter Einstellungen → APIs.' };
    await runCollectingMemberNotes(async () => {
      noteMemberConnection('Connection not used: the model\'s line', () => NOTE);
      h.end(summary);
    }).done;
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ audience: 'owner', body: `${summary}\n• ${NOTE.de}` });
    expect(h.sent[1]).toMatchObject({ audience: 'all_mandates', body: `lynox konnte den Zugang zum Shop nicht erneuern. ${CLOSING}${COUNTS}` });
    expect(h.sent[1]!.body).not.toContain('eva@kanzlei.example');
    // The result is stored without the lines; the lines are stored beside it, for the owner's reads.
    expect(h.recorded).toEqual([`lynox konnte den Zugang zum Shop nicht erneuern.${COUNTS}`]);
    const storedLines = [NOTE.en];
    expect(h.recordedNotes).toEqual([storedLines]);
  });

  // A run that finished and noted member-connection lines is recorded as halted, so the same
  // refusal is not pushed again; but it finished and nothing waits, so no title says it halted.
  it('titles a bulk run that finished with member-connection lines as done with a note, for the owner and every grant', async () => {
    const h = harness({ reason: null, plannedBy: 'owner' });
    await runCollectingMemberNotes(async () => {
      noteMemberConnection('Connection not used: the model\'s line', () => ({ en: 'Connection not used: a note.', de: 'Verbindung nicht genutzt: eine Notiz.' }));
      h.end('Fertig.', undefined, true);
    }).done;
    const title = `\u26A0 ${bulkPushTitle('bulk_apply', 'noted', 'api:acme.myshopify.com', 'de')}`;
    expect(title).toBe('\u26A0 Massenlauf fertig, mit Hinweis');
    expect(h.sent.map((m) => [m.audience, m.title, m.priority])).toEqual([['owner', title, 'normal'], ['all_mandates', title, 'normal']]);
    // Still recorded as halted: the repeat check reads it.
    expect(h.recordedStatus).toEqual(['halted']);
    expect(h.recordedNotes).toEqual([['Connection not used: a note.']]);
  });

  // Only a run that finished reads as done with a note: a real halt and a lost run keep their look.
  it('keeps a real halt\'s ⏸ and a lost run\'s ⚠ at high priority when they carry member-connection lines', async () => {
    for (const [end, mark, word, priority] of [['halted', '\u23F8', 'angehalten', 'normal'], ['interrupted', '\u26A0', 'unterbrochen', 'high']] as const) {
      const h = harness({ reason: null, plannedBy: 'owner' });
      await runCollectingMemberNotes(async () => {
        noteMemberConnection('Connection not used: the model\'s line', () => ({ en: 'Connection not used: a note.', de: 'Verbindung nicht genutzt: eine Notiz.' }));
        h.end('Ende.', undefined, end);
      }).done;
      const title = `${mark} ${bulkPushTitle('bulk_apply', end, 'api:acme.myshopify.com', 'de')}`;
      expect(title, end).toBe(`${mark} Massenlauf ${word}`);
      expect(h.sent.map((m) => [m.title, m.priority]), end).toEqual([[title, priority], [title, priority]]);
      expect(h.sent.every((m) => !m.title.includes('Hinweis')), end).toBe(true);
    }
  });

  // No bulk run notes member lines today (it starts no agent): this passes them, for a future
  // write path that does. A real halt is told even on the same lines as the run before.
  it('pushes a halt passed with the same member lines as the run before to the owner and every grant (no caller does yet)', async () => {
    const h = harness({ reason: R.storeAccessEnded, plannedBy: 'mandate', last: { last_run_status: 'halted', last_run_member_notes: ['Connection not used: a note.'] } });
    const summary = `${BULK_NOTICES.de.halted('apply', R.storeAccessEnded)}${COUNTS}`;
    await runCollectingMemberNotes(async () => {
      noteMemberConnection('Connection not used: the model\'s line', () => ({ en: 'Connection not used: a note.', de: 'Verbindung nicht genutzt: eine Notiz.' }));
      h.end(summary, undefined, 'halted');
    }).done;
    expect(h.recordedStatus).toEqual(['halted']);
    expect(h.sent.map((m) => [m.audience, m.title.startsWith('\u23F8')])).toEqual([['owner', true], ['all_mandates', true]]);
    // The owner reads the line; a grant reads the fact and that only the owner resolves it, without the line.
    expect(h.sent[0]!.body).toContain('Verbindung nicht genutzt: eine Notiz.');
    expect(h.sent[1]).toMatchObject({ audience: 'all_mandates', body: `lynox konnte den Zugang zum Shop nicht erneuern. ${CLOSING}${COUNTS}` });
  });

  it('builds every grant\'s push from the sentence in the owner\'s language, as before the lines were left out', async () => {
    const h = harness({ reason: R.storeAccessEnded, plannedBy: 'mandate' });
    // The stored sentence in English, its version in the owner's German pushed in its place.
    const stored = `${BULK_NOTICES.en.halted('apply', R.storeAccessEnded)} 2 of 5 targets written.`;
    const said = `${BULK_NOTICES.de.halted('apply', R.storeAccessEnded)}${COUNTS}`;
    await runCollectingMemberNotes(async () => {
      noteMemberConnection('Connection not used: the model\'s line', () => ({ en: 'Connection not used: a note.', de: 'Verbindung nicht genutzt: eine Notiz.' }));
      h.end(stored, said);
    }).done;
    expect(h.sent[1]).toMatchObject({ audience: 'all_mandates', body: `lynox konnte den Zugang zum Shop nicht erneuern. ${CLOSING}${COUNTS}` });
  });

  it('pushes a product write\'s short form to the owner\'s devices as it is, records the fact, and tells every grant the owner resolves it', () => {
    const h = harness({ reason: R.productWriteNotAsked, plannedBy: 'mandate' });
    const summary = BULK_NOTICES.de.productWriteNotAsked('not_asked', true);
    const push = BULK_NOTICES.de.productWriteNotAskedPush('not_asked', true);
    h.end(summary, push);
    expect(h.recorded).toEqual(['lynox hat nichts geschrieben. Diese Shopify-Verbindung darf keine Produkte ändern.']);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ body: push, audience: 'owner' });
    expect(h.sent[1]).toMatchObject({
      body: `lynox hat nichts geschrieben. Beim Verbinden hat lynox Shopify nicht um das Recht gebeten, Produkte zu ändern. ${CLOSING}`,
      audience: 'all_mandates',
    });
  });

  // A mandate gets the notices the owner gets: whoever planned the run, every grant reads that
  // the owner resolves it, as the planning grant does.
  it('tells every grant the owner resolves it for a run the owner planned, and for one whose planning grant is not recorded', () => {
    for (const plannedBy of ['owner', 'mandate-without-grant'] as const) {
      const h = harness({ reason: R.credential, plannedBy });
      h.end(BULK_NOTICES.de.halted('apply', R.credential));
      expect(h.sent.map((m) => [m.audience, m.mandateId]), plannedBy).toEqual([['owner', undefined], ['all_mandates', undefined]]);
      expect(h.sent[1]!.body, plannedBy).toBe(`lynox findet keinen gespeicherten Zugang zum Zielsystem. ${CLOSING}`);
      expect(h.recorded, plannedBy).toEqual(['lynox findet keinen gespeicherten Zugang zum Zielsystem.']);
    }
  });

  // A halt whose way is not the owner's alone, ended with the owner's member-connection lines: the
  // lines go to the owner's devices only; every grant reads the halt without them, whoever
  // planned the run (a mandate gets the notices the owner gets).
  it('pushes another halt\'s member-connection lines to the owner\'s devices only, and a fixed sentence to every grant, whoever planned it', async () => {
    for (const plannedBy of ['mandate', 'owner', 'mandate-without-grant'] as const) {
      const h = harness({ reason: R.listTooLarge, plannedBy });
      const summary = BULK_NOTICES.de.halted('apply', R.listTooLarge);
      const NOTE = { en: 'Connection not used: CRM was connected by eva@kanzlei.example.', de: 'Verbindung nicht genutzt: CRM hat eva@kanzlei.example verbunden.' };
      await runCollectingMemberNotes(async () => {
        noteMemberConnection('Connection not used: the model\'s line', () => NOTE);
        h.end(summary);
      }).done;
      expect(h.sent.map((m) => [m.audience, m.mandateId, m.body]), plannedBy).toEqual([
        ['owner', undefined, `${summary}\n• ${NOTE.de}`],
        ['all_mandates', undefined, WORKER_NOTICES.de.memberEndForMandates('failed')],
      ]);
    }
  });

  it('tells every other halt to the owner as it is and every grant in the fixed sentence, with its sentence recorded as it is', () => {
    const h = harness({ reason: R.listTooLarge, plannedBy: 'mandate' });
    const summary = BULK_NOTICES.de.halted('apply', R.listTooLarge);
    h.end(summary);
    expect(h.recorded).toEqual([summary]);
    expect(h.sent.map((m) => [m.audience, m.mandateId, m.body])).toEqual([
      ['owner', undefined, summary],
      ['all_mandates', undefined, WORKER_NOTICES.de.runEndForMandates('failed')],
    ]);
  });

  // An owner-only halt's cause: the stored reason and every sentence of its notice in both
  // languages and both steps, less the sentences its fixed sentence shares with it.
  const causeOf = (reason: string): string[] => {
    const fixed = (['de', 'en'] as const).map((lang) => bulkHaltForModel(reason, 'history', lang) ?? '').join(' ');
    const sentences = (['de', 'en'] as const).flatMap((lang) => (['apply', 'judge'] as const)
      .flatMap((phase) => BULK_NOTICES[lang].halted(phase, reason).split(/(?<=\.) /)));
    return [reason, ...sentences].filter((part) => part.length > 0 && !fixed.includes(part));
  };

  it('records and tells every grant an owner-only halt in its fixed sentence, for every stored reason, also when the summary words it otherwise; the owner\'s push keeps the cause', () => {
    const ownerOnly = bulkHaltOwnerOnly();
    expect(ownerOnly.has(R.targetCollectionChanged)).toBe(true);
    for (const reason of Object.values(R)) {
      if (!ownerOnly.has(reason)) continue;
      const fixed = bulkHaltForModel(reason, 'history', 'de')!;
      const cause = causeOf(reason);
      expect(cause.length, reason).toBeGreaterThan(0);
      for (const summary of [`${BULK_NOTICES.de.halted('apply', reason)}${COUNTS}`, `${BULK_NOTICES.de.halted('judge', reason)}${COUNTS}`, `Halted: ${reason}.${COUNTS}`]) {
        const h = harness({ reason, plannedBy: 'mandate' });
        h.end(summary);
        expect(h.recorded[0], `${reason} | ${summary}`).toContain(fixed);
        const owner = h.sent.filter((m) => m.audience === 'owner');
        const others = h.sent.filter((m) => m.audience !== 'owner');
        expect(owner.map((m) => m.body), summary).toEqual([summary]);
        expect(others.length, summary).toBeGreaterThan(0);
        for (const part of cause) {
          expect(h.recorded[0], `${reason} | ${part}`).not.toContain(part);
          for (const m of others) expect(m.body, `${reason} | ${part}`).not.toContain(part);
        }
      }
    }
  });

  it('has no test run by hand of a bulk run, whose push to a starting mandate would carry an owner-only halt\'s cause', () => {
    // `recordAndNotify` pushes a test run's end to its starter as `told.result`, the owner's text.
    // No bulk effect may be tested by hand; one that can must first send that push through
    // `bulkHaltForReaders`, as every grant's push goes, before it is added here.
    for (const effect of HAND_TEST_EFFECTS) expect(effect, effect).not.toMatch(/bulk/);
    expect([...HAND_TEST_EFFECTS].sort()).toEqual(['run_agent', 'run_workflow']);
  });

  it('tells an owner-only halt by the reason it was said with, when the row cannot be read, is gone, or a resume cleared its reason; control: without that reason the text is recorded as it is', () => {
    const reason = R.targetCollectionChanged;
    const summary = `${BULK_NOTICES.de.halted('apply', reason)}${COUNTS}`;
    const fixed = bulkHaltForModel(reason, 'history', 'de')!;
    for (const race of [{ row: 'throws' as const, reason }, { row: 'gone' as const, reason }, { reason: null }]) {
      const h = harness({ ...race, plannedBy: 'mandate' });
      h.end(summary, undefined, false, { haltReason: reason });
      expect(h.recorded, JSON.stringify(race)).toEqual([`${fixed}${COUNTS}`]);
      expect(h.sent.map((m) => [m.audience, m.body]), JSON.stringify(race)).toEqual([['owner', summary], ['all_mandates', `${fixed}${COUNTS}`]]);
      // Control: the same race without the reason the end was said with records the text.
      const bare = harness({ ...race, plannedBy: 'mandate' });
      bare.end(summary);
      expect(bare.recorded, JSON.stringify(race)).toEqual([summary]);
    }
  });

  it('says every halt sentence of a bulk pass with its reason beside it, so its end is told by that reason', () => {
    // A pass's outcome carries `haltReason` on the same line as the sentence it says; the worker
    // hands it to `recordAndNotify`. A sentence without it would be told by the row's reason alone.
    for (const file of ['bulk-apply.ts', 'bulk-judge.ts', 'bulk-preview.ts']) {
      const lines = readFileSync(join(HERE, file), 'utf8').split('\n');
      const said = lines.filter((l) => /say\.halted\(/.test(l));
      expect(said.length, file).toBeGreaterThan(0);
      for (const l of said) {
        const m = /say\.halted\('(?:apply|judge|preview)', ([^)]+?)\)/.exec(l);
        expect(m, `${file}: ${l.trim()}`).not.toBeNull();
        expect(l, `${file}: ${l.trim()}`).toContain(`haltReason: ${m![1]}, `);
      }
    }
    const worker = readFileSync(join(HERE, 'worker-loop.ts'), 'utf8').split('\n');
    const told = worker.filter((l) => /\.halted\(/.test(l));
    expect(told.length).toBeGreaterThan(0);
    for (const l of told) {
      // The call that says it passes the reason, or the sentence is passed on the next line; the
      // sentence's own arguments do not count.
      const at = worker.indexOf(l);
      expect(`${l}\n${worker[at + 1] ?? ''}`.replace(/\.halted\([^)]*\)/g, ''), l.trim()).toMatch(/haltReason/);
    }
    // Every pass's end is handed on with the reason its outcome carries.
    const ends = worker.filter((l) => /recordAndNotify\(task, outcome\.summary|#endGonePass\(task, outcome\.summary/.test(l));
    expect(ends.length).toBe(5);
    for (const l of ends) expect(l, l.trim()).toMatch(/haltOf\(outcome\)\);|outcome\.haltReason\); return; }/);
  });

  it('returns the reason with every halt the apply pass records, its own sentences included, and the judge passes on its read\'s', () => {
    // A halt said in a sentence of its own (a product write not asked for, an outdated consent)
    // is told by its reason as well: the outcome after `ledger.halt` carries the reason it recorded.
    const text = readFileSync(join(HERE, 'bulk-apply.ts'), 'utf8');
    const halts = [...text.matchAll(APPLY_HALT)];
    expect(halts.length).toBeGreaterThan(15);
    expect(haltsWithoutReason(text)).toEqual([]);
    // No halt in the pass bypasses that form.
    expect([...text.matchAll(/ledger\.halt\(/g)].length).toBe(halts.length);
    const judge = readFileSync(join(HERE, 'bulk-judge.ts'), 'utf8').split('\n');
    const passedOn = judge.filter((l) => /if \(read\.status !== 'done'\) return /.test(l));
    expect(passedOn).toHaveLength(1);
    expect(passedOn[0]).toContain('haltReason: read.haltReason');
  });

  it('reads the reason only in the halt\'s own return: not in a comment or a constant before it, not in a later return', () => {
    const halt = "if (ledger.halt(runId, R.x, lease) === 'lease') return displaced();\n";
    expect(haltsWithoutReason(`${halt}    return { status: 'refused', haltReason: R.x, summary: s };`)).toEqual([]);
    expect(haltsWithoutReason(`${halt}    const n = 1;\n    // why\n    return {\n      status: 'refused',\n      haltReason: R.x,\n      summary: s,\n    };`)).toEqual([]);
    // The reason in a comment between the halt and its return does not count.
    expect(haltsWithoutReason(`${halt}    // haltReason: R.x, as said\n    return { status: 'refused', summary: s };`)).toEqual(['R.x']);
    expect(haltsWithoutReason(`${halt}    const said = 'haltReason: R.x, ';\n    return { status: 'refused', summary: said };`)).toEqual(['R.x']);
    // A return handed to a helper, or a reason only in a later return.
    expect(haltsWithoutReason(`${halt}    return out(R.x);\n  }\n  return { status: 'halted', haltReason: R.x, summary: s };`)).toEqual(['R.x']);
    expect(haltsWithoutReason(`${halt}    foo();\n    return { status: 'halted', haltReason: R.x, summary: s };`)).toEqual(['R.x']);
  });
});
