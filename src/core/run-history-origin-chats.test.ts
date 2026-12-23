import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';

/**
 * `getWorkflowsOriginChats`, the one read a list of plans makes for its workflows' run chats, against
 * the read of one workflow (`getWorkflowOriginChats`) it stands in for.
 */
describe('the origin chats of several workflows in one read', () => {
  let dir: string;
  let history: RunHistory;
  const open = (): RunHistory => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-origin-chats-'));
    history = new RunHistory(join(dir, 'h.db'));
    return history;
  };
  const run = (id: string, workflowId: string, originThreadId?: string): void => {
    history.insertPipelineRun({
      id, manifestName: 'm', status: 'completed', manifestJson: '{}', workflowId,
      ...(originThreadId !== undefined ? { originThreadId } : {}),
    });
  };
  afterEach(() => {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers each workflow as its own read does, with an empty entry where no chat started a run', () => {
    open();
    run('r1', 'wf-a', 'c-1'); run('r2', 'wf-a', 'c-2'); run('r3', 'wf-a', 'c-1'); run('r4', 'wf-b');
    const list = history.getWorkflowsOriginChats(['wf-a', 'wf-b', 'wf-none', 'wf-a']);
    expect([...list.keys()].sort()).toEqual(['wf-a', 'wf-b', 'wf-none']);
    for (const id of ['wf-a', 'wf-b', 'wf-none']) expect([...(list.get(id) ?? [])].sort()).toEqual([...history.getWorkflowOriginChats(id)].sort());
    expect([...(list.get('wf-a') ?? [])].sort()).toEqual(['c-1', 'c-2']);
  });

  it('gives no entry for an id the list could not carry byte for byte, so it is not trusted as one without runs', () => {
    open();
    const lone = 'wf-\uD800-x';
    const nul = 'wf-\u0000-x';
    run('r1', lone, 'c-lone'); run('r2', nul, 'c-nul'); run('r3', 'wf-a', 'c-1');
    const list = history.getWorkflowsOriginChats([lone, nul, 'wf-a']);
    expect(list.has(lone)).toBe(false);
    expect(list.has(nul)).toBe(false);
    expect(list.get('wf-a')).toEqual(['c-1']);
    // Read on its own, as its caller then reads it, each still finds the chat its run started from.
    expect(history.getWorkflowOriginChats(lone)).toEqual(['c-lone']);
    expect(history.getWorkflowOriginChats(nul)).toEqual(['c-nul']);
  });
});

/**
 * `getPipelineRunWorkflows`, the read that names the workflows above a run, for an id the JSON list
 * it matches through may not carry byte for byte.
 */
describe('the workflows above runs whose id the list could not carry', () => {
  let dir: string;
  let history: RunHistory;
  afterEach(() => {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers null for an id with a lone surrogate, a run no one but the owner reads, and the others as before', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-run-workflows-'));
    history = new RunHistory(join(dir, 'h.db'));
    const lone = 'run-\uD800-x';
    const nul = 'run-\u0000-x';
    for (const id of [lone, nul, 'run-a']) history.insertPipelineRun({ id, manifestName: 'm', status: 'completed', manifestJson: '{}', workflowId: 'wf-a' });
    const list = history.getPipelineRunWorkflows([lone, nul, 'run-a', 'chat-1']);
    expect(list.has(lone)).toBe(true);
    expect(list.get(lone)).toBeNull();
    // A NUL comes through the list unchanged, so its run is found by it like any other.
    expect(list.get(nul)).toEqual(['wf-a']);
    expect(list.get('run-a')).toEqual(['wf-a']);
    // A chat id, or a run under no workflow, still has no entry.
    expect(list.has('chat-1')).toBe(false);
    // Asked alone, as a run's detail asks it.
    expect(history.getPipelineRunWorkflows([lone]).get(lone)).toBeNull();
  });

  // Pins what the filter above rests on: if a later SQLite reads a NUL out of a JSON list as other
  // bytes than the row holds, these turn red instead of a NUL id slipping past the lists unseen.
  it('carries a NUL through a JSON list unchanged, both to find a row and to leave one out', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-run-workflows-'));
    history = new RunHistory(join(dir, 'h.db'));
    const nul = 'wf-\u0000-x';
    const runNul = 'run-\u0000-y';
    history.insertPipelineRun({ id: runNul, manifestName: 'Refund Jane Roe', status: 'completed', manifestJson: '{}', workflowId: nul });
    history.insertPipelineStepResult({ pipelineRunId: runNul, stepId: 'mail-jane', status: 'completed', durationMs: 5 });
    history.insertPipelineRun({ id: 'run-b', manifestName: 'Nightly', status: 'completed', manifestJson: '{}', workflowId: 'wf-b' });
    history.insertPipelineStepResult({ pipelineRunId: 'run-b', stepId: 'sync', status: 'completed', durationMs: 5 });
    // Found by a run id with a NUL, through the list.
    expect(history.getPipelineRunWorkflows([runNul]).get(runNul)).toEqual([nul]);
    // Left out by a workflow id with a NUL, through the list.
    expect(history.getPipelineStepStats(7, [], [nul]).map((s) => s.manifest_name)).toEqual(['Nightly']);
    expect(history.getPipelineCostStats(7, [], [nul]).map((s) => s.manifest_name)).toEqual(['Nightly']);
  });
});
