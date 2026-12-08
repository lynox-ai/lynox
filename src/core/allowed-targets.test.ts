import { describe, it, expect } from 'vitest';
import { AllowedTargets, allowedTargetsOf, conversationTargetSink, headlessRunTargets, mayHoldVaultValue, runTargetSink, targetsNamedIn, typedTargets, workflowRunOfSpawnChild, type SpawnLink } from './allowed-targets.js';

describe('AllowedTargets', () => {
  it('keeps each address in the form it is fetched in, with its source, and writes it once', () => {
    const written: string[] = [];
    const t = new AllowedTargets((source, address) => { written.push(`${source} ${address}`); });
    t.noteListed(['https://A.example/p?q=1', 'https://a.example/p?q=1']);
    t.noteRead('https://b.example');
    expect(t.entries()).toEqual([
      { address: 'https://a.example/p?q=1', source: 'listed' },
      { address: 'https://b.example/', source: 'read' },
    ]);
    expect(written).toEqual(['listed https://a.example/p?q=1', 'read https://b.example/']);
  });

  it('notes only http and https addresses', () => {
    const t = new AllowedTargets();
    t.noteListed(['javascript:alert(1)', 'mailto:a@b.example', 'data:text/html,x', 'not an address', 'ftp://f.example/']);
    expect(t.entries()).toEqual([]);
  });

  it('keeps the target when writing it fails', () => {
    const t = new AllowedTargets(() => { throw new Error('disk'); });
    t.noteRead('https://b.example/x');
    expect(t.entries()).toEqual([{ address: 'https://b.example/x', source: 'read' }]);
  });
});

describe('typedTargets', () => {
  const addresses = (text: string): string[] => typedTargets([text]).map((t) => t.address);

  it('takes an address with a scheme as written, without trailing punctuation', () => {
    expect(addresses('see https://x.example/p?q=1.')).toEqual(['https://x.example/p?q=1']);
  });

  it('gives an address without a scheme both forms an autolinker could link it as', () => {
    expect(addresses('try www.x.example/p')).toEqual(['http://www.x.example/p', 'https://www.x.example/p']);
    expect(addresses('try x.example/p')).toEqual(['http://x.example/p', 'https://x.example/p']);
  });

  it('gives a mail address as mailto only, never as a web address with user info', () => {
    expect(addresses('write to anna@x.example')).toEqual(['mailto:anna@x.example']);
  });

  it('finds nothing in words without an address', () => {
    expect(addresses('the price of gold today')).toEqual([]);
  });
});

describe('allowedTargetsOf', () => {
  it('joins what the owner typed and what was recorded, typed first', () => {
    expect(allowedTargetsOf(['see https://t.example/'], [
      { address: 'https://t.example/', source: 'read' },
      { address: 'https://r.example/', source: 'read' },
    ])).toEqual([
      { address: 'https://t.example/', source: 'typed' },
      { address: 'https://r.example/', source: 'read' },
    ]);
  });

  it('is empty for a conversation with nothing typed and nothing recorded', () => {
    expect(allowedTargetsOf([], [])).toEqual([]);
  });
});

describe('mayHoldVaultValue', () => {
  it('no vault: nothing was resolved; a vault that cannot answer or throws: it may', () => {
    expect(mayHoldVaultValue({}, 'https://x.example/?k=v')).toBe(false);
    expect(mayHoldVaultValue({ secretStore: { containsSecret: (v) => v.includes('s3') } }, 'https://x.example/?k=s3')).toBe(true);
    expect(mayHoldVaultValue({ secretStore: { containsSecret: () => false } }, 'https://x.example/')).toBe(false);
    expect(mayHoldVaultValue({ secretStore: {} }, 'https://x.example/')).toBe(true);
    expect(mayHoldVaultValue({ secretStore: { containsSecret: () => { throw new Error('locked'); } } }, 'https://x.example/')).toBe(true);
  });
});

describe('conversationTargetSink', () => {
  it('writes each target under the conversation key read at write time, and tells the live chat', async () => {
    const rows: Array<[string, string, string]> = [];
    const events: unknown[] = [];
    let key = 'thread:a';
    const targets = new AllowedTargets(conversationTargetSink(
      () => ({ addAllowedTarget: (k, s, a) => { rows.push([k, s, a]); } }),
      () => key,
      (e) => { events.push(e); },
    ));
    targets.noteRead('https://x.example/p');
    key = 'thread:b';
    targets.noteListed(['https://y.example/']);
    await Promise.resolve();
    await Promise.resolve();
    expect(rows).toEqual([['thread:a', 'read', 'https://x.example/p'], ['thread:b', 'listed', 'https://y.example/']]);
    expect(events).toEqual([
      { type: 'allowed_target', address: 'https://x.example/p', source: 'read' },
      { type: 'allowed_target', address: 'https://y.example/', source: 'listed' },
    ]);
  });

  it('a store that throws or is missing still tells the live chat; an event that fails is swallowed', async () => {
    const events: unknown[] = [];
    new AllowedTargets(conversationTargetSink(() => ({ addAllowedTarget: () => { throw new Error('locked'); } }), () => 'thread:a', (e) => { events.push(e); })).noteRead('https://x.example/');
    new AllowedTargets(conversationTargetSink(() => undefined, () => 'thread:a', (e) => { events.push(e); })).noteRead('https://y.example/');
    new AllowedTargets(conversationTargetSink(() => undefined, () => 'thread:a', () => Promise.reject(new Error('closed')))).noteRead('https://z.example/');
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(2);
  });
});

describe('the set of a run with no chat', () => {
  const RUN = '6c1d3f0e-8a2b-4c5d-9e7f-0a1b2c3d4e5f';

  it('writes what the run reads under the run\'s key, and nothing live', () => {
    const rows: Array<[string, string, string]> = [];
    const targets = new AllowedTargets(runTargetSink(() => ({ addAllowedTarget: (k, s, a) => { rows.push([k, s, a]); } }), RUN), RUN);
    targets.noteRead('https://www.gold.de/kurse/goldpreis/');
    targets.noteListed(['https://www.lbma.org.uk/']);
    expect(targets.runId).toBe(RUN);
    expect(rows).toEqual([
      [`run:${RUN}`, 'read', 'https://www.gold.de/kurse/goldpreis/'],
      [`run:${RUN}`, 'listed', 'https://www.lbma.org.uk/'],
    ]);
  });

  it('a store that throws loses only that target', () => {
    const targets = new AllowedTargets(runTargetSink(() => ({ addAllowedTarget: () => { throw new Error('locked'); } }), RUN), RUN);
    expect(() => targets.noteRead('https://www.gold.de/')).not.toThrow();
  });

  const recorded = (key: string) => (key === `run:${RUN}` ? [{ address: 'https://www.gold.de/', source: 'read' as const }] : []);

  it('is read for a run that exists and that no chat started', () => {
    expect(headlessRunTargets(RUN, () => null, recorded)).toEqual([{ address: 'https://www.gold.de/', source: 'read' }]);
    expect(headlessRunTargets(RUN, () => '', recorded)).toEqual([{ address: 'https://www.gold.de/', source: 'read' }]);
  });

  it('an unknown or empty id, or a run a chat started, reads the empty set', () => {
    const asked: string[] = [];
    const record = (key: string) => { asked.push(key); return recorded(key); };
    expect(headlessRunTargets(undefined, () => null, record)).toEqual([]);
    expect(headlessRunTargets('', () => null, record)).toEqual([]);
    expect(headlessRunTargets(RUN, () => undefined, record)).toEqual([]);
    expect(headlessRunTargets(RUN, () => 'thread-of-a-chat', record)).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('the workflow run a sub-agent ran in', () => {
  const WF = 'wf-run-1';
  // As the runner and spawn_agent record them: a step names its workflow run as parent and session;
  // a sub-agent of a step names the step as parent, and no session.
  const ROWS: Record<string, SpawnLink> = {
    'step-1': { run_type: 'pipeline_step', session_id: WF, spawn_parent_id: WF },
    'child-1': { run_type: 'single', session_id: '', spawn_parent_id: 'step-1' },
    'step-odd': { run_type: 'pipeline_step', session_id: 'other-run', spawn_parent_id: WF },
    'batch-1': { run_type: 'batch_parent', session_id: '', spawn_parent_id: null },
  };
  // A nested workflow run names the run it was started in; the outer run names none.
  const NESTED = 'wf-run-nested';
  const PARENTS: Record<string, string | null> = { [WF]: null, [NESTED]: WF, 'wf-orphan': 'wf-gone', 'wf-loop': 'wf-loop' };
  ROWS['step-nested'] = { run_type: 'pipeline_step', session_id: NESTED, spawn_parent_id: NESTED };
  ROWS['child-nested'] = { run_type: 'single', session_id: '', spawn_parent_id: 'step-nested' };
  for (const run of ['wf-unrecorded', 'wf-orphan', 'wf-loop']) {
    ROWS[`step-${run}`] = { run_type: 'pipeline_step', session_id: run, spawn_parent_id: run };
  }
  const runOf = (id: string): SpawnLink | undefined => ROWS[id];
  const parentOf = (id: string): string | null | undefined => PARENTS[id];

  it('is the run its step names, from a sub-agent of the step or of another sub-agent', () => {
    expect(workflowRunOfSpawnChild(ROWS['child-1']!, runOf, parentOf)).toBe(WF);
    expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: 'child-1' }, runOf, parentOf)).toBe(WF);
  });

  it('for a step of a nested run is the outermost run, whose set the nested run shares', () => {
    expect(workflowRunOfSpawnChild(ROWS['child-nested']!, runOf, parentOf)).toBe(WF);
  });

  it('is none when a run on the way up has no row, names a parent with none, or the climb does not end', () => {
    for (const run of ['wf-unrecorded', 'wf-orphan', 'wf-loop']) {
      expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: `step-${run}` }, runOf, parentOf)).toBeUndefined();
    }
  });

  it('is none for a row that is not a sub-agent\'s, a missing or other parent, a step whose names disagree, or a chain past the limit', () => {
    expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: null }, runOf, parentOf)).toBeUndefined();
    expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: '' }, runOf, parentOf)).toBeUndefined();
    expect(workflowRunOfSpawnChild({ run_type: 'pipeline_step', session_id: WF, spawn_parent_id: WF }, runOf, parentOf)).toBeUndefined();
    expect(workflowRunOfSpawnChild({ run_type: 'batch_item', session_id: '', spawn_parent_id: 'step-1' }, runOf, parentOf)).toBeUndefined();
    expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: 'gone' }, runOf, parentOf)).toBeUndefined();
    expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: 'batch-1' }, runOf, parentOf)).toBeUndefined();
    expect(workflowRunOfSpawnChild({ run_type: 'single', session_id: '', spawn_parent_id: 'step-odd' }, runOf, parentOf)).toBeUndefined();
    const loop = (id: string): SpawnLink => ({ run_type: 'single', session_id: '', spawn_parent_id: id });
    expect(workflowRunOfSpawnChild(loop('self'), () => loop('self'), parentOf)).toBeUndefined();
  });
});

describe('the targets an artifact\'s text names', () => {
  const set = [
    { address: 'https://www.gold.de/kurse/goldpreis/', source: 'read' as const },
    { address: 'https://www.lbma.org.uk/', source: 'listed' as const },
    { address: 'https://never-shown.example/a?q=1', source: 'read' as const },
  ];

  it('keeps an address the text holds as recorded, or without its closing slash, and drops the rest', () => {
    const text = '[Goldpreis](https://www.gold.de/kurse/goldpreis/) und [LBMA](https://www.lbma.org.uk).';
    expect(targetsNamedIn(text, set).map((t) => t.address)).toEqual(['https://www.gold.de/kurse/goldpreis/', 'https://www.lbma.org.uk/']);
  });

  it('an address in an HTML text, with `&` written as `&amp;`, is named', () => {
    const query = [{ address: 'https://x.example/p?a=1&b=2', source: 'read' as const }];
    expect(targetsNamedIn('<a href="https://x.example/p?a=1&amp;b=2">Kurs</a>', query)).toEqual(query);
  });

  it('a text that names none gets none', () => {
    expect(targetsNamedIn('no links here', set)).toEqual([]);
  });
});
