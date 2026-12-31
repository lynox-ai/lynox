import { describe, it, expect } from 'vitest';
import { overwriteHeldCause, parseOverwriteHeldReason } from './overwrite-held-cause.js';

describe('the cause of a run that held an overwrite', () => {
  it('is null for a run that held nothing', () => {
    expect(overwriteHeldCause(undefined)).toBeNull();
    expect(overwriteHeldCause({ count: 300 })).toBeNull();
    expect(overwriteHeldCause({ count: 0, held: [] })).toBeNull();
  });

  it('names each table once, sorted, adds the largest call of each table, and stores only and asks only when true', () => {
    expect(overwriteHeldCause({ count: 0, held: [{ table: 'products', rows: 120 }, { table: 'orders', rows: 30 }, { table: 'products', rows: 5 }] }, { only: true, asks: false }))
      .toEqual({ kind: 'overwrite_held', tables: ['orders', 'products'], rows: 150, only: true });
  });

  it('counts an insert held again after "Blocked:" once, so the rows it names are rows the run surely would have overwritten', () => {
    // The same 200-row insert, sent again after the refusal: a sum would name 400 rows in a table of 200.
    expect(overwriteHeldCause({ count: 0, held: [{ table: 'products', rows: 200 }, { table: 'products', rows: 200 }] }))
      .toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 200 });
  });

  it('promises no question in the chat when a call was held for what the owner could not be shown', () => {
    expect(overwriteHeldCause({ count: 0, held: [{ table: 'a', rows: 101 }, { table: 'b', rows: 120, unshowable: true }] }, { asks: true }))
      .toEqual({ kind: 'overwrite_held', tables: ['a', 'b'], rows: 221 });
  });

  it('names at most ten tables and counts the rest; a name of another form is counted, not named', () => {
    const held = Array.from({ length: 12 }, (_, i) => ({ table: `t${String(i).padStart(2, '0')}`, rows: 1 }));
    expect(overwriteHeldCause({ count: 0, held: [...held, { table: 'Bad Name', rows: 2 }] })).toEqual({
      kind: 'overwrite_held', tables: held.slice(0, 10).map((h) => h.table), more: 3, rows: 14,
    });
  });

  it('reads back what it stores, and nothing else', () => {
    const stored = { kind: 'overwrite_held', tables: ['orders', 'products'], more: 2, rows: 155, only: true, asks: true };
    expect(parseOverwriteHeldReason(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    const limited = { ...stored, limitStopped: true };
    expect(parseOverwriteHeldReason(JSON.parse(JSON.stringify(limited)))).toEqual(limited);
    expect(overwriteHeldCause({ count: 0, held: [{ table: 'products', rows: 1 }] }, { limitStopped: true })).toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 1, limitStopped: true });
    expect(overwriteHeldCause({ count: 0, held: [{ table: 'products', rows: 1 }] }, { limitStopped: false })).toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 1 });
    for (const bad of [
      { ...stored, kind: 'read_refused' },
      { ...stored, extra: 1 },
      { ...stored, only: false },
      { ...stored, asks: 'yes' },
      { ...stored, limitStopped: false },
      { ...stored, tables: ['products', 'orders'] },
      { ...stored, tables: ['orders', 'orders'] },
      { ...stored, tables: ['Bad Name'] },
      { ...stored, tables: Array.from({ length: 11 }, (_, i) => `t${String(i).padStart(2, '0')}`) },
      { ...stored, more: 0 },
      { ...stored, more: 1.5 },
      { kind: 'overwrite_held', tables: [], rows: 5 },
      { kind: 'overwrite_held', tables: [], more: 1, rows: 5 },
      { ...stored, rows: 0 },
      { ...stored, rows: '155' },
      [stored], null, 'overwrite_held',
    ]) expect(parseOverwriteHeldReason(bad)).toBeNull();
  });
});
