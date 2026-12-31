import { describe, it, expect } from 'vitest';
import { BULK_RUN_MANDATE_NESTED_NEUTRAL, BULK_RUN_MANDATE_NEUTRAL, BULK_RUN_MANDATE_SEES, bulkRunForReader } from './bulk-run-reader.js';

describe('a bulk run as a reader other than the owner reads it', () => {
  it('gives the owner the run as it is', () => {
    const run = { id: 'r', writeFormAsks: true, checksum: 'c', unnamed: 1 };
    expect(bulkRunForReader(run, true)).toBe(run);
  });

  it('gives any other reader each owner-only field as its neutral value, whatever the owner reads', () => {
    const owners: Record<string, unknown> = {};
    for (const field of Object.keys(BULK_RUN_MANDATE_NEUTRAL)) owners[field] = field === 'wooProductsOnly' || field === 'writeFormAsks' ? true : { owner: field };
    expect(bulkRunForReader(owners, false)).toEqual(BULK_RUN_MANDATE_NEUTRAL);
  });

  it('gives any other reader a named field as the owner reads it, and leaves out a field named nowhere', () => {
    expect(bulkRunForReader({ id: 'r', haltKey: 'x', addedLater: 'secret' }, false)).toEqual({ id: 'r', haltKey: 'x' });
  });

  // Named here, not read off the table: a field taken out of it must fail here, not pass unchecked.
  it('gives any other reader no confirmation of an unmeasured write form, no checksum and no rule', () => {
    const owners = { writeFormAsks: true, writeFormNote: 'note', writeFormConfirmation: 'confirm', checksum: 'c', judgeRule: { rule: 'r' }, judgeRuleHash: 'h', judgeSample: [1], ruleFromArtifact: {}, connectedBy: 'someone', wooProductsOnly: true };
    expect(bulkRunForReader(owners, false)).toEqual({ writeFormAsks: false, writeFormNote: null, writeFormConfirmation: null, checksum: null, judgeRule: null, judgeRuleHash: null, judgeSample: null, ruleFromArtifact: null, connectedBy: null, wooProductsOnly: false });
  });

  it('gives any other reader neither the checksum a list\'s start presents nor the owner\'s reading of the verdicts', () => {
    expect(bulkRunForReader({ listStartChecksum: 'l', judgeSeen: { shown: 3, confirmed: true } }, false)).toEqual({ listStartChecksum: null, judgeSeen: null });
  });

  it('gives any other reader the counts of the targets marked for claims without a source, but not how many of them the owner went through', () => {
    const unsourced = { targets: 4, of: 10, read: true, products: true, seen: 3 };
    expect(bulkRunForReader({ unsourced }, false)).toEqual({ unsourced: { targets: 4, of: 10, read: true, products: true, seen: 0 } });
    expect(bulkRunForReader({ unsourced: null }, false)).toEqual({ unsourced: null });
    expect(bulkRunForReader({ unsourced }, true)).toEqual({ unsourced });
  });

  // A mandate reads the box over a run after an undo as the owner does, with the owner as the one who undoes it again.
  it('gives any other reader whether an undo found the run\'s unclear targets as before', () => {
    expect(bulkRunForReader({ sentUnknown: 1, undoFinished: true }, false)).toEqual({ sentUnknown: 1, undoFinished: true });
  });

  it('names a field inside another only where that other is one the reader reads', () => {
    for (const field of Object.keys(BULK_RUN_MANDATE_NESTED_NEUTRAL)) expect(BULK_RUN_MANDATE_SEES.has(field), field).toBe(true);
  });

  it('names no field both ways', () => {
    for (const field of Object.keys(BULK_RUN_MANDATE_NEUTRAL)) expect(BULK_RUN_MANDATE_SEES.has(field), field).toBe(false);
  });
});
