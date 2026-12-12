import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildReviewedContract, targetsShapeError, validateContractAgainstSteps, MAX_REVIEWED_TARGETS } from '../orchestrator/contract-validation.js';
import { contractGrants, isDangerous } from '../tools/permission-guard.js';
import { decideRunGrant, grantPartsRefusal, prepareWorkflowGrant, type GrantHasher, type GrantTrigger } from './workflow-grant.js';
import { grantIdOf } from '../types/capability-contract.js';
import type { WorkflowGrantRow } from './workflow-store.js';
import type { WorkflowGrantLookup } from './run-history.js';
import type { CapabilityContract, ReviewedGrantStamp } from '../types/capability-contract.js';
import type { PlannedPipeline, InlinePipelineStep } from '../types/pipeline.js';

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
const targetsOnly = (documents: string[] = [SHEET], calendars: string[] = [CAL]) => ({ targets: { documents, calendars }, params: {}, cron: CRON, afterUntrusted: undefined, method: undefined, host: undefined, paths: undefined });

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
  const contract: CapabilityContract = { version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {}, targets: { documents: [SHEET], calendars: [CAL] } };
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
    expect(prepared.contract.targets).toEqual({ documents: [SHEET], calendars: [CAL] });
    expect(prepared.contract.grantedTools).toEqual([]);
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
  const both = { method: 'POST', host: 'api.example.com', paths: ['/v1/reports'], targets: { documents: [SHEET], calendars: [] }, params: {}, cron: CRON, afterUntrusted: false };

  it('with the grant switch on: the request grant, the targets and the grant ID', () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    const { wf, trigger } = granted(both);
    const d = decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded);
    expect(d.contract?.hostPatterns).toEqual(['api.example.com']);
    expect(d.contract?.targets).toEqual({ documents: [SHEET], calendars: [] });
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
    expect(d.contract!.targets).toEqual({ documents: [SHEET], calendars: [] });
    expect(grantIdOf(d.contract)).toBeDefined();
    expect(contractGrants('http_request', { method: 'POST', url: 'https://api.example.com/v1/reports' }, d.contract!)).toBe(false);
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

  it('an edited target breaks the stamp: the run hands on no contract', () => {
    const { wf, trigger } = granted(targetsOnly());
    const edited = { ...wf, capabilityContract: { ...wf.capabilityContract!, targets: { documents: ['OtherSheet_0123456789abc'], calendars: [CAL] } } };
    expect(decideRunGrant(wf, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded).contract).toBeDefined();
    expect(decideRunGrant(edited, { kind: 'schedule', triggerId: 'trig-1' }, lookup(trigger), H, recorded).contract).toBeUndefined();
  });
});
