import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildReviewedContract, targetsShapeError, validateContractAgainstSteps, MAX_REVIEWED_TARGETS } from '../orchestrator/contract-validation.js';
import { contractGrants, isDangerous } from '../tools/permission-guard.js';
import { decideRunGrant, grantChecksum, grantPartsRefusal, prepareWorkflowGrant, type GrantHasher, type GrantTrigger } from './workflow-grant.js';
import { grantIdOf } from '../types/capability-contract.js';
import type { WorkflowGrantRow } from './workflow-store.js';
import type { WorkflowGrantLookup } from './run-history.js';
import type { CapabilityContract, ReviewedGrantStamp } from '../types/capability-contract.js';
import type { PlannedPipeline, InlinePipelineStep } from '../types/pipeline.js';
import { acceptedWorkflowContract, approvedRunContract } from '../../tests/helpers/contract-brands.js';

/**
 * Fixed files and calendars in the reviewed grant of a saved workflow (`CapabilityContract.targets`):
 * the shape the dialog may write, the switches each part needs, the checksum that covers them, and
 * what a run hands on.
 */

const H: GrantHasher = {
  hashIsKeyed: true,
  keyedHash(parts: Iterable<string>): string {
    const h = createHmac('sha256', 'test-key');
    for (const p of parts) h.update(`${String(Buffer.byteLength(p))}:`).update(p);
    return h.digest('hex');
  },
};

const SHEET = 'NamedSheet_0123456789abc';
const CAL = 'team-plan@group.calendar.google.com';
const STEP: InlinePipelineStep = { id: 's1', task: 'put the numbers into the sheet' } as InlinePipelineStep;

function planned(over: Partial<PlannedPipeline> = {}): PlannedPipeline {
  return {
    id: 'wf-1', name: 'Report', goal: 'g', steps: [STEP], reasoning: 'r', estimatedCost: 0,
    createdAt: '2026-10-01T00:00:00.000Z', executed: false, template: true, mode: 'autonomous', parameters: [],
    ...over,
  } as PlannedPipeline;
}
const CRON = '0 9 1 * *';
/** The sheet ID the dialog sends for each spreadsheet (the `gid` of the sheet's link). */
const GID = 7;
const sheetsOf = (documents: string[], gid = GID): Record<string, number> => Object.fromEntries(documents.map((d) => [d, gid]));
const targetsOnly = (documents: string[] = [SHEET], calendars: string[] = [CAL], gid = GID) => ({ targets: { documents, calendars, sheets: sheetsOf(documents, gid) }, params: {}, cron: CRON, afterUntrusted: undefined, method: undefined, host: undefined, paths: undefined });

afterEach(() => { vi.unstubAllEnvs(); });

describe('the fixed targets a grant may name', () => {
  it('takes literal IDs in their one form', () => {
    expect(targetsShapeError({ documents: [SHEET], calendars: [CAL] })).toBeNull();
  });

  it.each([
    ['a placeholder for a file', { documents: ['{{params.sheet}}'], calendars: [] }, 'file #1 is not a literal file ID.'],
    ['a link for a file', { documents: ['https://docs.google.com/spreadsheets/d/x'], calendars: [] }, 'file #1 is not a literal file ID.'],
    ['a calendar not in its normal form', { documents: [], calendars: ['Team-Plan@group.calendar.google.com'] }, 'calendar #1 is not a literal calendar ID in its normal form.'],
    ['the account\'s own calendar', { documents: [], calendars: ['primary'] }, 'calendar #1 is not a literal calendar ID in its normal form.'],
    ['no calendar ID at all', { documents: [], calendars: [undefined as unknown as string] }, 'calendar #1 is not a literal calendar ID in its normal form.'],
    ['no file ID at all', { documents: [undefined as unknown as string], calendars: [] }, 'file #1 is not a literal file ID.'],
    ['a file named twice', { documents: [SHEET, SHEET], calendars: [] }, 'file #2 is named twice.'],
    ['nothing', { documents: [], calendars: [] }, 'a grant with fixed targets names at least one.'],
    ['too many files', { documents: Array.from({ length: MAX_REVIEWED_TARGETS + 1 }, (_, i) => `File_${String(i).padStart(12, '0')}`), calendars: [] }, `a grant names at most ${String(MAX_REVIEWED_TARGETS)} files and ${String(MAX_REVIEWED_TARGETS)} calendars.`],
  ])('refuses %s', (_label, targets, error) => {
    expect(targetsShapeError(targets)).toBe(error);
  });

  it('takes a sheet ID for each named file, and a contract from before sheets were bound', () => {
    expect(targetsShapeError({ documents: [SHEET], calendars: [CAL], sheets: { [SHEET]: 0 } })).toBeNull();
    expect(targetsShapeError({ documents: [SHEET], calendars: [CAL], sheets: { [SHEET]: 1_234_567_890 } })).toBeNull();
    expect(targetsShapeError({ documents: [SHEET], calendars: [CAL] })).toBeNull();
  });

  it.each([
    ['a sheet for a file the grant does not name', { [SHEET]: 1, OtherSheet_0123456789abc: 2 }, 'a sheet is bound to a file the grant does not name.'],
    ['a negative sheet ID', { [SHEET]: -1 }, 'the sheet of file #1 is not a sheet ID.'],
    ['a sheet ID that is not a whole number', { [SHEET]: 1.5 }, 'the sheet of file #1 is not a sheet ID.'],
    ['a sheet ID beyond a safe integer', { [SHEET]: 2 ** 53 }, 'the sheet of file #1 is not a sheet ID.'],
    ['a sheet ID as text', { [SHEET]: '7' } as unknown as Record<string, number>, 'the sheet of file #1 is not a sheet ID.'],
    ['an own __proto__ key', JSON.parse(`{"${SHEET}": 1, "__proto__": 2}`) as Record<string, number>, 'a sheet is bound to a file the grant does not name.'],
    ['a list instead of an object', [1] as unknown as Record<string, number>, 'the sheets of the fixed targets are not a list by file.'],
    ['null', null as unknown as Record<string, number>, 'the sheets of the fixed targets are not a list by file.'],
    ['an object with another prototype', Object.assign(Object.create({ inherited: 1 }) as object, { [SHEET]: 1 }) as Record<string, number>, 'the sheets of the fixed targets are not a list by file.'],
  ])('refuses sheets with %s, naming the file by its place and quoting no ID', (_label, sheets, error) => {
    const refusal = targetsShapeError({ documents: [SHEET], calendars: [], sheets });
    expect(refusal).toBe(error);
    expect(refusal).not.toContain(SHEET);
  });

  it('refuses a prototype key even when the grant names a file of that name', () => {
    const named = 'constructor';
    expect(targetsShapeError({ documents: [named], calendars: [], sheets: JSON.parse(`{"${named}": 1}`) as Record<string, number> })).toBe('a sheet is bound to a file the grant does not name.');
  });

  it('builds a contract that grants no request when the entry names only targets', () => {
    const built = buildReviewedContract({ targets: { documents: [SHEET], calendars: [] } }, [STEP], {});
    expect(built).toEqual({ contract: { version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {}, targets: { documents: [SHEET], calendars: [] } } });
  });

  it('refuses an entry with neither a request nor a target', () => {
    expect(buildReviewedContract({}, [STEP], {})).toEqual({ error: 'A grant needs a request to grant or a file or calendar to name.' });
  });

  it('refuses targets on a contract that is not reviewed (only the grant dialog writes them)', () => {
    const contract: CapabilityContract = { version: 1, origin: 'authorship', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {}, targets: { documents: [SHEET], calendars: [] } };
    expect(validateContractAgainstSteps({ capabilityContract: contract, steps: [STEP] })).toBe('Capability-contract is invalid: only a reviewed grant names fixed targets.');
    const { origin: _o, ...unmarked } = contract;
    expect(validateContractAgainstSteps({ capabilityContract: unmarked, steps: [STEP] })).toBe('Capability-contract is invalid: only a reviewed grant names fixed targets.');
  });

  it('a reviewed contract with neither part is refused at the save', () => {
    const contract: CapabilityContract = { version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {} };
    expect(validateContractAgainstSteps({ capabilityContract: contract, steps: [STEP] })).toBe('Capability-contract is invalid: a reviewed grant grants a request, names fixed targets, or both.');
  });
});

describe('a grant that names only targets lifts no request', () => {
  // Accepted, so what refuses is that it grants no request.
  const contract = acceptedWorkflowContract({ version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {}, targets: { documents: [SHEET], calendars: [CAL] } });
  it('grants no http write, and the guard still blocks one unattended', () => {
    const post = { method: 'POST', url: 'https://sheets.googleapis.com/v4/spreadsheets/x' };
    expect(contractGrants('http_request', post, contract)).toBe(false);
    expect(isDangerous('http_request', post, 'autonomous', undefined, undefined, contract)).not.toBeNull();
  });
});

describe('the switch each part of a grant needs', () => {
  it('refuses the request part while the grant switch is off, and the targets while theirs is', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '0');
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '1');
    expect(grantPartsRefusal({ method: 'POST', host: 'api.example.com', paths: ['/x'], targets: undefined })).toBe('Granting a workflow unattended requests is not enabled on this instance.');
    expect(grantPartsRefusal({ method: undefined, host: 'api.example.com', paths: undefined, targets: undefined })).not.toBeNull();
    expect(grantPartsRefusal({ method: undefined, host: undefined, paths: undefined, targets: { documents: [SHEET] } })).toBeNull();
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '0');
    expect(grantPartsRefusal({ method: undefined, host: undefined, paths: undefined, targets: { documents: [SHEET] } })).toBe('Naming fixed files and calendars for a workflow is not enabled on this instance.');
    expect(grantPartsRefusal({ method: 'POST', host: 'api.example.com', paths: ['/x'], targets: undefined })).toBeNull();
  });

  it('two empty lists name no targets, so they need no switch; a malformed list is still refused there', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '0');
    expect(grantPartsRefusal({ method: 'POST', host: 'api.example.com', paths: ['/x'], targets: { documents: [], calendars: [] } })).toBeNull();
    expect(grantPartsRefusal({ method: 'POST', host: 'api.example.com', paths: ['/x'], targets: {} })).toBeNull();
    expect(grantPartsRefusal({ method: 'POST', host: 'api.example.com', paths: ['/x'], targets: { documents: 'x' } })).toBe('Naming fixed files and calendars for a workflow is not enabled on this instance.');
  });
});

describe('preparing a targets-only grant', () => {
  it('lists no request lines and carries the targets in the contract', () => {
    const prepared = prepareWorkflowGrant(planned(), targetsOnly(), H);
    if (!prepared.ok) throw new Error(prepared.error);
    expect(prepared.tuples).toEqual([]);
    expect(prepared.contract.targets).toEqual({ documents: [SHEET], calendars: [CAL], sheets: { [SHEET]: GID } });
    expect(prepared.contract.grantedTools).toEqual([]);
  });

  it('refuses a spreadsheet without a sheet, by its place and without quoting its ID', () => {
    const missing = prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: { documents: ['OtherSheet_0123456789abc', SHEET], calendars: [], sheets: { [SHEET]: 1 } } }, H);
    expect(missing).toEqual({ ok: false, error: 'File #1 names no sheet. Paste the link of the sheet a run may write to, as the browser shows it on that sheet\'s tab (it ends in #gid= and a number).' });
    const bare = prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: { documents: [SHEET], calendars: [] } }, H);
    expect(bare.ok).toBe(false);
    expect(bare.ok ? '' : bare.error).toMatch(/^File #1 names no sheet\./);
  });

  it('refuses sheets that are not an object, and a sheet ID that is not one, through the contract check', () => {
    expect(prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: { documents: [SHEET], calendars: [], sheets: [7] } }, H)).toEqual({ ok: false, error: 'Invalid "targets": "sheets" is an object of file ID to sheet ID.' });
    expect(prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: { documents: [SHEET], calendars: [], sheets: { [SHEET]: -2 } } }, H)).toEqual({ ok: false, error: 'The sheet of file #1 is not a sheet ID.' });
    expect(prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: { documents: [], calendars: [CAL], sheets: { [SHEET]: 1 } } }, H)).toEqual({ ok: false, error: 'A sheet is bound to a file the grant does not name.' });
  });

  it('a calendar-only grant needs no sheet', () => {
    const prepared = prepareWorkflowGrant(planned(), targetsOnly([], [CAL]), H);
    if (!prepared.ok) throw new Error(prepared.error);
    expect(prepared.contract.targets).toEqual({ documents: [], calendars: [CAL] });
  });

  it('refuses afterUntrusted on a grant without a request part', () => {
    expect(prepareWorkflowGrant(planned(), { ...targetsOnly(), afterUntrusted: true }, H)).toEqual({ ok: false, error: 'afterUntrusted widens a request grant, and this grant has none.' });
  });

  it('refuses targets that are not two lists of IDs', () => {
    expect(prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: { documents: SHEET } }, H)).toEqual({ ok: false, error: 'Invalid "targets": "documents" and "calendars" are lists of IDs.' });
    expect(prepareWorkflowGrant(planned(), { ...targetsOnly(), targets: [SHEET] }, H)).toEqual({ ok: false, error: 'Invalid "targets": expected an object with "documents" and "calendars".' });
  });

  it('the checksum changes when a target changes, so an accepted grant does not hold for another file', () => {
    const a = prepareWorkflowGrant(planned(), targetsOnly([SHEET]), H);
    const b = prepareWorkflowGrant(planned(), targetsOnly(['OtherSheet_0123456789abc']), H);
    const c = prepareWorkflowGrant(planned(), targetsOnly([SHEET], []), H);
    if (!a.ok || !b.ok || !c.ok) throw new Error('prepare failed');
    expect(a.checksum).not.toBe(b.checksum);
    expect(a.checksum).not.toBe(c.checksum);
  });

  it('the checksum changes when the sheet changes, so an accepted grant does not hold for another sheet', () => {
    const a = prepareWorkflowGrant(planned(), targetsOnly([SHEET], [], 7), H);
    const b = prepareWorkflowGrant(planned(), targetsOnly([SHEET], [], 8), H);
    if (!a.ok || !b.ok) throw new Error('prepare failed');
    expect(a.checksum).not.toBe(b.checksum);
  });
});

describe('what a run hands on', () => {
  // A grant names targets only once their switch was on; a test that turns it off says so.
  beforeEach(() => { vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '1'); });
  const rows = new Map<string, WorkflowGrantRow>();
  const recorded = (grantId: string): WorkflowGrantLookup => {
    const grant = rows.get(grantId);
    return grant === undefined ? { state: 'missing', grantId } : { state: 'found', grant };
  };
  function granted(req: Parameters<typeof prepareWorkflowGrant>[1]): { wf: PlannedPipeline; trigger: GrantTrigger } {
    const base = planned();
    const prepared = prepareWorkflowGrant(base, req, H);
    if (!prepared.ok) throw new Error(prepared.error);
    const grantId = `grant-${String(rows.size + 1)}`;
    const stamp: ReviewedGrantStamp = { by: 'local', at: '2026-10-07T00:00:00.000Z', checksum: prepared.checksum, binding: prepared.binding, triggerId: 'trig-1', afterUntrusted: false, grantId };
    rows.set(grantId, {
      grantId, workflowId: base.id, contractJson: JSON.stringify(prepared.contract), by: 'local', name: null, at: stamp.at,
      checksum: prepared.checksum, binding: prepared.binding, triggerId: 'trig-1', cron: CRON, boundParamsJson: JSON.stringify(prepared.boundParams), afterUntrusted: false,
    });
    return { wf: { ...base, capabilityContract: prepared.contract, reviewedGrant: stamp, confirmedAt: stamp.at }, trigger: { workflowId: base.id, cron: CRON, paramsJson: JSON.stringify(prepared.boundParams) } };
  }
  const lookup = (t: GrantTrigger) => (id: string) => (id === 'trig-1' ? t : undefined);
  const both = { method: 'POST', host: 'api.example.com', paths: ['/v1/reports'], targets: { documents: [SHEET], calendars: [], sheets: { [SHEET]: GID } }, params: {}, cron: CRON, afterUntrusted: false };

  it('with the grant switch on: the request grant, the targets and the grant ID', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    const { wf, trigger } = granted(both);
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.contract?.hostPatterns).toEqual(['api.example.com']);
    expect(d.contract?.targets).toEqual({ documents: [SHEET], calendars: [], sheets: { [SHEET]: GID } });
    expect(grantIdOf(d.contract)).toBeDefined();
  });

  it('with the grant switch off at run time: no request grant, the targets kept', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    const { wf, trigger } = granted(both);
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '0');
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.contract).toBeDefined();
    expect(d.contract!.grantedTools).toEqual([]);
    expect(d.contract!.hostPatterns).toEqual([]);
    expect(d.contract!.httpMethods).toEqual([]);
    expect(d.contract!.pathPatterns).toEqual([]);
    expect(d.contract!.targets).toEqual({ documents: [SHEET], calendars: [], sheets: { [SHEET]: GID } });
    expect(grantIdOf(d.contract)).toBeDefined();
    expect(contractGrants('http_request', { method: 'POST', url: 'https://api.example.com/v1/reports' }, approvedRunContract(d.contract!))).toBe(false);
    // The owner's run report says why, as for every other withdrawal.
    expect(d.note).toBe('Ran without its request grant: granting unattended requests is switched off on this instance.');
  });

  it('CONTROL: a targets-only grant with the grant switch off withholds nothing, and says nothing', () => {
    const { wf, trigger } = granted(targetsOnly());
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '0');
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.contract).toBeDefined();
    expect(d.note).toBeNull();
  });

  it('with the targets switch off at run time: the run says the fixed targets were not used', () => {
    const { wf, trigger } = granted(targetsOnly());
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '0');
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.contract).toBeDefined();
    expect(d.note).toBe('Ran without its fixed targets: writing to named files and calendars without asking is switched off on this instance.');
  });

  it('with both switches off at run time: the run names both parts', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    const { wf, trigger } = granted(both);
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '0');
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '0');
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.note).toBe('Ran without its request grant: granting unattended requests is switched off on this instance. Ran without its fixed targets: writing to named files and calendars without asking is switched off on this instance.');
  });

  it('CONTROL: with the grant switch on the run says nothing', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    const { wf, trigger } = granted(both);
    expect(decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded).note).toBeNull();
  });

  /** A grant accepted before sheets were bound: the same stamp, over a contract without `sheets`. */
  function grantedWithoutSheets(): { wf: PlannedPipeline; trigger: GrantTrigger } {
    const { wf, trigger } = granted(targetsOnly());
    const { sheets: _sheets, ...targets } = wf.capabilityContract!.targets!;
    const contract = { ...wf.capabilityContract!, targets };
    const stamp = wf.reviewedGrant!;
    const { checksum } = grantChecksum(H, { contract, steps: wf.steps, mode: wf.mode, parameters: wf.parameters ?? [], boundParams: {}, cron: CRON, afterUntrusted: false });
    rows.set(stamp.grantId!, { ...rows.get(stamp.grantId!)!, contractJson: JSON.stringify(contract), checksum });
    return { wf: { ...wf, capabilityContract: contract, reviewedGrant: { ...stamp, checksum } }, trigger };
  }

  it('a grant whose spreadsheet has no sheet: the run keeps the contract and says it wrote to none of those without asking', () => {
    const { wf, trigger } = grantedWithoutSheets();
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.contract?.targets).toEqual({ documents: [SHEET], calendars: [CAL] });
    expect(d.note).toBe('Ran without writing unasked to the spreadsheets whose grant names no sheet. Schedule the workflow again from the library and give the link of each sheet.');
  });

  it('CONTROL: the same grant with its sheet bound says nothing; with the targets switch off it gives only the switch note', () => {
    const { wf, trigger } = granted(targetsOnly());
    expect(decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded).note).toBeNull();
    const old = grantedWithoutSheets();
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '0');
    expect(decideRunGrant(old.wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(old.trigger), H, recorded).note).toBe('Ran without its fixed targets: writing to named files and calendars without asking is switched off on this instance.');
  });

  it('an edited target breaks the stamp: the run hands on no contract', () => {
    const { wf, trigger } = granted(targetsOnly());
    const edited = { ...wf, capabilityContract: { ...wf.capabilityContract!, targets: { documents: ['OtherSheet_0123456789abc'], calendars: [CAL] } } };
    expect(decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded).contract).toBeDefined();
    expect(decideRunGrant(edited, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded).contract).toBeUndefined();
  });
});
