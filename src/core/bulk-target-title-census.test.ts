import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// A product target's stored title (`bulk_targets.target_title`) is for people, not a model: the
// preview's read writes it, the targets route shows it to the owner and to read-only mandates, the
// owner's access log names a read by it, and a run over products named by title compares it with the
// titles its filter names, to say which of them no product holds.
// A model never reads it. That holds while the readers that feed a model (the judge's
// `loadJudgeTarget`, the tool's status) pick their columns by name; so this counts every file that names the column, and refuses a
// `SELECT *` over bulk_targets, which would carry it along without naming it. A new mention has
// to be looked at and either removed or added below with why it is not on a model's way.
const COLUMN = /\btarget_title\b/g;
const SELECT_ALL = /SELECT\s+(?:\w+\.)?\*[^`'"]*\bFROM\s+bulk_targets\b/gi;

/** Every file that names the column today, with why that is not a way to a model. */
const EXPECTED: Record<string, { count: number; why: string }> = {
  'src/core/engine-db.ts': { count: 1, why: 'the migration that adds the column' },
  'src/core/bulk-ledger.ts': { count: 29, why: 'recordDryRun writes a data-store row\'s name, a cell of the before-image it stores beside it; recordListPage writes an image target\'s product title from its run\'s own media list answer, and recordRead leaves it there for an image run; recordRead writes it from the store\'s read, on a target left out for what it holds too (and its doc names it); targetTitles reads at most five for shopifyTitlesNotFound, which compares them with the titles the filter names and hands on only those filter values, a model only their count; getPreview reads it for the targets route (the owner and read-only mandates), and sharedTitlesOf for getPreview only, to mark the targets whose title another target shares; planUndo copies it, still encrypted, from the source target to the undo target; targetTitlesOf reads it for the owner\'s access log only (`GET /api/access-trail`, owner only, through nameReads, never into a row); purgeIdleRuns sets it to NULL when a family is emptied' },
  'src/core/export-tables.ts': { count: 1, why: 'the customer\'s data export decrypts it' },
};

const ROOT = join(__dirname, '..', '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

describe('the stored target title', () => {
  it('the patterns find the shapes they are meant to find', () => {
    expect('SELECT seq, target_title FROM bulk_targets'.match(COLUMN)).toHaveLength(1);
    expect('target_titles'.match(COLUMN)).toBeNull();
    for (const q of ['SELECT * FROM bulk_targets WHERE run_id = ?', 'SELECT t.* FROM bulk_targets t', 'select *\n  from bulk_targets']) {
      expect(q.match(SELECT_ALL), q).toHaveLength(1);
    }
    for (const q of ['SELECT seq, before FROM bulk_targets', 'SELECT COUNT(*) AS n FROM bulk_targets', 'SELECT * FROM bulk_runs']) {
      expect(q.match(SELECT_ALL), q).toBeNull();
    }
  });

  it('is named only where it is written from the store\'s read, shown on the targets route, named in the access log, compared with a filter\'s titles, or exported', () => {
    const found: Record<string, number> = {};
    for (const file of sources(join(ROOT, 'src'))) {
      const n = readFileSync(file, 'utf-8').match(COLUMN)?.length ?? 0;
      if (n > 0) found[relative(ROOT, file).split('\\').join('/')] = n;
    }
    const expected = Object.fromEntries(Object.entries(EXPECTED).map(([f, { count }]) => [f, count]));
    expect(found, 'A file started or stopped naming target_title. If it hands the title to a model (a tool result, a status text, the judge), it must not; otherwise update EXPECTED with the reason.').toEqual(expected);
  });

  it('is never carried along by a SELECT * over bulk_targets', () => {
    const found: string[] = [];
    for (const file of sources(join(ROOT, 'src'))) {
      if ((readFileSync(file, 'utf-8').match(SELECT_ALL)?.length ?? 0) > 0) found.push(relative(ROOT, file).split('\\').join('/'));
    }
    expect(found, 'A SELECT * over bulk_targets would hand the stored title to whatever reads the row; name the columns.').toEqual([]);
  });
});

// A target's stored handle (`bulk_targets.target_handle`, a WooCommerce product's slug) is for people
// in the same way: it tells two targets of one title apart on the run's page and goes nowhere else.
// The same count, for the same reason: a new mention is looked at before it can reach a model.
const HANDLE = /\btarget_handle\b/g;
const HANDLE_EXPECTED: Record<string, { count: number; why: string }> = {
  'src/core/engine-db.ts': { count: 1, why: 'the migration that adds the column' },
  'src/core/bulk-ledger.ts': { count: 13, why: 'recordRead writes it beside the title from the store\'s read (and its doc names it), and leaves it as it is on an image run; getPreview reads it for the targets route only, and serves it only beside a title another target shares; planUndo copies it, still encrypted, from the source target to the undo target; purgeIdleRuns sets it to NULL when a family is emptied' },
  'src/core/export-tables.ts': { count: 1, why: 'the customer\'s data export decrypts it' },
};

describe('the stored target handle', () => {
  it('is named only where it is written from the store\'s read, shown on the targets route, copied to an undo, emptied, or exported', () => {
    const found: Record<string, number> = {};
    for (const file of sources(join(ROOT, 'src'))) {
      const n = readFileSync(file, 'utf-8').match(HANDLE)?.length ?? 0;
      if (n > 0) found[relative(ROOT, file).split('\\').join('/')] = n;
    }
    const expected = Object.fromEntries(Object.entries(HANDLE_EXPECTED).map(([f, { count }]) => [f, count]));
    expect(found, 'A file started or stopped naming target_handle. If it hands the handle to a model (a tool result, a status text, the judge), it must not; otherwise update HANDLE_EXPECTED with the reason.').toEqual(expected);
  });
});
