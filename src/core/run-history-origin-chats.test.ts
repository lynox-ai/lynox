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
