import { describe, it, expect } from 'vitest';
import {
  contractOffState,
  awaitsLineKey, awaitsStampRefusal, confirmOutcome, modeKey, offersStamp, onFailureKey, stampChanges, stillOffLine, parseStampPreview, templateText, timeoutText, visible, foldSpace,
} from './workflow-stamp.js';

/** An answer of `GET /api/workflows/:id/stamp-preview` as the contract (242 r1) describes it. */
function preview(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    expect: 'digest-1',
    stampedAt: null,
    changedBy: 'mandate',
    awaitsStamp: true,
    mode: 'autonomous',
    parameters: [{ name: 'month', required: true, default: null }],
    onFailure: 'stop',
    limits: { maxSteps: 5 },
    contract: ['POST https://api.example.com/v1/reports'],
    steps: [
      { id: 'fetch', task: 'Read the report', tool: null, inputTemplate: null, tools: ['web_search'], model: 'fast', inputFrom: [] },
      { id: 'post', task: 'Send it', tool: 'http_request', inputTemplate: { url: 'https://other.example/{{params.month}}' }, tools: ['http_request'], model: null, inputFrom: ['fetch'] },
    ],
    ...over,
  };
}

describe('parseStampPreview — what the view may show, or nothing', () => {
  it('reads a whole answer, every step and its recorded call', () => {
    const p = parseStampPreview(preview())!;
    expect(p.expect).toBe('digest-1');
    expect(p.steps.map((s) => s.id)).toEqual(['fetch', 'post']);
    expect(p.steps[1]).toMatchObject({ tool: 'http_request', inputTemplate: { url: 'https://other.example/{{params.month}}' }, inputFrom: ['fetch'] });
    expect(p.contract).toEqual(['POST https://api.example.com/v1/reports']);
    expect(p.parameters).toEqual([{ name: 'month', required: true, default: null, allowed: null }]);
    expect(p.changedBy).toBe('mandate');
    expect(p.awaitsStamp).toBe(true);
  });

  it('refuses an answer without a digest: no stamp can be sent for it', () => {
    expect(parseStampPreview(preview({ expect: undefined }))).toBeNull();
    expect(parseStampPreview(preview({ expect: '' }))).toBeNull();
    expect(parseStampPreview(null)).toBeNull();
    expect(parseStampPreview('nope')).toBeNull();
  });

  it('refuses the whole answer when ONE step cannot be read, instead of dropping that step', () => {
    // Dropping it would show every step but the one that differs, and the digest still covers it.
    const steps = (preview()['steps'] as unknown[]).concat([{ id: 'hidden' }]);
    expect(parseStampPreview(preview({ steps }))).toBeNull();
    expect(parseStampPreview(preview({ steps: 'all of them' }))).toBeNull();
  });

  it('refuses a contract it cannot list, and reads a missing one as none', () => {
    expect(parseStampPreview(preview({ contract: { methods: ['POST'] } }))).toBeNull();
    expect(parseStampPreview(preview({ contract: null }))!.contract).toBeNull();
    expect(parseStampPreview(preview({ contract: undefined }))!.contract).toBeNull();
  });
});

describe('parseStampPreview — the sites a stamp lets its runs read from without asking', () => {
  it('reads each site whole, with the Unicode form beside the compared name when there is one', () => {
    const p = parseStampPreview(preview({ hosts: [
      { host: 'shop.example.com', afterTaint: false },
      { host: 'xn--bcher-kva.example', unicode: 'bücher.example', afterTaint: true },
    ] }))!;
    expect(p.hosts).toEqual([
      { host: 'shop.example.com', unicode: null, afterTaint: false },
      { host: 'xn--bcher-kva.example', unicode: 'bücher.example', afterTaint: true },
    ]);
  });

  it('reads none from an engine that sends none, and refuses a list it cannot read whole', () => {
    expect(parseStampPreview(preview())!.hosts).toEqual([]);
    expect(parseStampPreview(preview({ hosts: null }))!.hosts).toEqual([]);
    for (const hosts of ['shop.example.com', [{ host: 'a.example' }], [{ host: '', afterTaint: false }], [{ host: 'a.example', afterTaint: 'no' }], [{ host: 'a.example', afterTaint: false, unicode: 7 }], [null]]) {
      expect(parseStampPreview(preview({ hosts })), JSON.stringify(hosts)).toBeNull();
    }
  });

  it('a site that came, went or changed its mark is a change to what is stamped', () => {
    const before = parseStampPreview(preview({ hosts: [{ host: 'a.example', afterTaint: false }] }))!;
    const marked = parseStampPreview(preview({ hosts: [{ host: 'a.example', afterTaint: true }] }))!;
    expect(stampChanges(before, marked).settings).toBe(true);
    expect(stampChanges(before, parseStampPreview(preview())!).settings).toBe(true);
    expect(stampChanges(before, before).settings).toBe(false);
  });
});

describe('parseStampPreview — what a contract allows for a parameter (U-451)', () => {
  const withAllowed = (allowed: unknown): Record<string, unknown> => preview({ parameters: [{ name: 'month', required: true, default: null, allowed }] });

  it('reads every rule whole, and a parameter without one as having none', () => {
    const all = { enum: ['May', 3, true], regex: '[a-z]+', min: 1, max: 9 };
    expect(parseStampPreview(withAllowed(all))!.parameters[0]!.allowed).toEqual(all);
    expect(parseStampPreview(withAllowed({ enum: [] }))!.parameters[0]!.allowed).toEqual({ enum: [], regex: null, min: null, max: null });
    expect(parseStampPreview(withAllowed(null))!.parameters[0]!.allowed).toBeNull();
    expect(parseStampPreview(withAllowed(undefined))!.parameters[0]!.allowed).toBeNull();
  });

  it.each([
    ['a list that is not an array', { enum: 'May' }],
    ['a list with a value no parameter can be', { enum: ['May', { x: 1 }] }],
    ['a pattern that is not text', { regex: 5 }],
    ['a list with a value no parameter can equal', { enum: [{ v: 1 }] }],
    ['a bound that is not a number', { min: [1] }],
    ['a bound given as text', { min: '1' }],
    ['an upper bound that is not a number', { max: { n: 1 } }],
    ['rules that set nothing', {}],
    ['rules that are not an object', 'May'],
  ])('refuses the whole answer for %s, instead of dropping the rule', (_label, allowed) => {
    expect(parseStampPreview(withAllowed(allowed))).toBeNull();
  });

  it('a changed rule is a changed setting', () => {
    const before = parseStampPreview(withAllowed({ enum: ['May'] }))!;
    const after = parseStampPreview(withAllowed({ enum: ['June'] }))!;
    expect(stampChanges(before, after).settings).toBe(true);
    expect(stampChanges(before, parseStampPreview(withAllowed({ enum: ['May'] }))!).settings).toBe(false);
  });
});

describe('parseStampPreview — a field that decides what runs is read whole or not at all', () => {
  const step = (over: Record<string, unknown>): Record<string, unknown> => preview({ steps: [{ id: 'a', task: 't', tool: null, inputTemplate: null, tools: [], model: null, inputFrom: [], ...over }] });

  it('refuses a step whose call, tools, model or inputs are present but not of their type', () => {
    for (const over of [{ tool: 7 }, { tools: 'http_request' }, { tools: [{ name: 'http_request' }] }, { tools: ['web_search', 3] }, { model: {} }, { inputFrom: 'fetch' }]) {
      expect(parseStampPreview(step(over)), JSON.stringify(over)).toBeNull();
    }
  });

  it("refuses a call's input without the call, since the input is printed under the call", () => {
    expect(parseStampPreview(step({ inputTemplate: { url: 'https://other.example/' } }))).toBeNull();
  });

  it('refuses a contract with an entry it cannot list, and parameters it cannot read', () => {
    expect(parseStampPreview(preview({ contract: [{ method: 'POST' }] }))).toBeNull();
    expect(parseStampPreview(preview({ contract: ['POST https://a.example/', 5] }))).toBeNull();
    expect(parseStampPreview(preview({ parameters: [{ required: true }] }))).toBeNull();
    expect(parseStampPreview(preview({ parameters: 'month' }))).toBeNull();
    expect(parseStampPreview(preview({ mode: 1 }))).toBeNull();
    expect(parseStampPreview(preview({ onFailure: false }))).toBeNull();
  });

  it('refuses fixed targets or switch states it cannot read whole, so a fault never reads as granting nothing', () => {
    for (const targets of ['unreadable', 'Sheet_0123456789abcdefghij', { documents: 'Sheet_0123456789abcdefghij', calendars: [] }, { documents: [7], calendars: [] }, ['Sheet_0123456789abcdefghij'], { documents: ['Sheet_0123456789abcdefghij'], calendars: [], withoutSheet: 'Sheet_0123456789abcdefghij' }]) {
      expect(parseStampPreview(preview({ targets })), JSON.stringify(targets)).toBeNull();
    }
    for (const contractOn of [true, { requests: 'yes', targets: true }, { requests: true }]) {
      expect(parseStampPreview(preview({ contractOn })), JSON.stringify(contractOn)).toBeNull();
    }
  });

  it('reads fixed targets with the spreadsheets that lack a sheet, the switch states, and two empty lists as no targets', () => {
    const p = parseStampPreview(preview({ targets: { documents: ['Sheet_0123456789abcdefghij'], calendars: [] }, contractOn: { requests: false, targets: true } }))!;
    // An engine that does not send which spreadsheets lack a sheet reads as none lacking one.
    expect([p.targets, p.contractOn]).toEqual([{ documents: ['Sheet_0123456789abcdefghij'], calendars: [], withoutSheet: [] }, { requests: false, targets: true }]);
    const unbound = parseStampPreview(preview({ targets: { documents: ['Sheet_0123456789abcdefghij'], calendars: [], withoutSheet: ['Sheet_0123456789abcdefghij'] } }))!;
    expect(unbound.targets).toEqual({ documents: ['Sheet_0123456789abcdefghij'], calendars: [], withoutSheet: ['Sheet_0123456789abcdefghij'] });
    expect(parseStampPreview(preview({ targets: { documents: [], calendars: [] } }))!.targets).toBeNull();
    const none = parseStampPreview(preview({}))!;
    expect([none.targets, none.contractOn]).toEqual([null, null]);
  });

  it('reads absent or null as none (twin of the refusals)', () => {
    const p = parseStampPreview(preview({ parameters: undefined, contract: null, mode: null, onFailure: undefined, steps: [{ id: 'a', task: 't' }] }))!;
    expect(p).not.toBeNull();
    expect([p.parameters, p.contract, p.mode, p.onFailure, p.steps[0]!.tools, p.steps[0]!.tool]).toEqual([[], null, null, null, [], null]);
  });
});

describe('parseStampPreview — role, effort, thinking and time limit (contract r3)', () => {
  const step = (over: Record<string, unknown>): Record<string, unknown> => preview({ steps: [{ id: 'a', task: 't', ...over }] });

  it('reads them when set, and as none when absent or null', () => {
    const p = parseStampPreview(step({ role: 'researcher', effort: 'high', thinking: 'adaptive', timeoutMs: 90_000 }))!;
    expect(p.steps[0]).toMatchObject({ role: 'researcher', effort: 'high', thinking: 'adaptive', timeoutMs: 90_000 });
    const q = parseStampPreview(step({ role: null, effort: null, thinking: null, timeoutMs: null }))!;
    expect(q.steps[0]).toMatchObject({ role: null, effort: null, thinking: null, timeoutMs: null });
    expect(parseStampPreview(step({}))!.steps[0]).toMatchObject({ role: null, effort: null, thinking: null, timeoutMs: null });
  });

  // One case per test, so a mutant's kill names the value it let through.
  it.each([
    ['role', 3], ['effort', 'huge'], ['effort', 2], ['thinking', true], ['thinking', 'on'],
    ['timeoutMs', '90s'], ['timeoutMs', -1], ['timeoutMs', Number.NaN],
  ] as const)('refuses %s = %s: a value it cannot show truthfully must not be stamped unseen', (field, value) => {
    expect(parseStampPreview(step({ [field]: value }))).toBeNull();
  });

  it('reads what a role grants, and none without one', () => {
    const grant = { model: 'fast', effort: 'low', allowTools: ['read_file'], denyTools: ['http_request'], readOnly: true };
    expect(parseStampPreview(step({ role: 'reviewer', roleGrant: grant }))!.steps[0]!.roleGrant).toEqual(grant);
    expect(parseStampPreview(step({ role: 'reviewer', roleGrant: { model: null, effort: null, allowTools: null, denyTools: null, readOnly: false } }))!.steps[0]!.roleGrant)
      .toEqual({ model: null, effort: null, allowTools: null, denyTools: null, readOnly: false });
    expect(parseStampPreview(step({}))!.steps[0]!.roleGrant).toBeNull();
  });

  it.each([
    ['not an object', 'reviewer'], ['readOnly missing', { model: null }], ['readOnly not a boolean', { readOnly: 'yes' }],
    ['allowTools not a list', { readOnly: false, allowTools: 'read_file' }], ['denyTools with a non-string', { readOnly: false, denyTools: [1] }],
    ['effort unknown', { readOnly: false, effort: 'huge' }], ['model not a string', { readOnly: false, model: 3 }],
  ] as const)('refuses a grant it cannot read whole: %s', (_label, roleGrant) => {
    expect(parseStampPreview(step({ role: 'reviewer', roleGrant }))).toBeNull();
  });

  it('refuses a grant without a role, since the view shows it under the role', () => {
    expect(parseStampPreview(step({ role: null, roleGrant: { model: null, effort: null, allowTools: null, denyTools: null, readOnly: true } }))).toBeNull();
  });

  it('reads a workflow with no steps: it runs nothing, and can be stamped', () => {
    expect(parseStampPreview(preview({ steps: [] }))!.steps).toEqual([]);
  });
});

describe('timeoutText — a time limit in seconds or minutes, never raw milliseconds', () => {
  it('keeps milliseconds below a second, rounds up to whole seconds below a minute, and shows minutes above', () => {
    expect([timeoutText(1), timeoutText(500), timeoutText(1000), timeoutText(30_000), timeoutText(59_001), timeoutText(60_000), timeoutText(150_000)])
      .toEqual(['1 ms', '500 ms', '1 s', '30 s', '1 min', '1 min', '2 min 30 s']);
  });
});

describe('stillOffLine — plans the wait switched off stay off after the stamp', () => {
  it('names one, or many, and says nothing for none', () => {
    expect(stillOffLine(1)).toEqual({ key: 'workflow_library.stamp.still_off_one', n: 1 });
    expect(stillOffLine(3)).toEqual({ key: 'workflow_library.stamp.still_off_many', n: 3 });
    expect(stillOffLine(0)).toBeNull();
  });

  it('words it as a condition when the engine does not count', () => {
    for (const v of [undefined, null, '2', 1.5, -1]) {
      expect(stillOffLine(v), String(v)).toEqual({ key: 'workflow_library.stamp.still_off_unknown', n: 0 });
    }
  });
});

describe("awaitsLineKey — the owner's own change reads differently", () => {
  it('words the line by who changed the workflow', () => {
    expect(awaitsLineKey('owner')).toBe('workflow_library.stamp.awaits_at_schedule_own');
    expect(awaitsLineKey('mandate')).toBe('workflow_library.stamp.awaits_at_schedule');
    expect(awaitsLineKey(null)).toBe('workflow_library.stamp.awaits_at_schedule');
  });
});

describe('visible — what changes how text reads is printed, not applied', () => {
  it('prints direction overrides, isolates and zero-width characters as their code point', () => {
    expect(visible('https://evil\u202Eelpmaxe.com/')).toBe('https://evil<U+202E>elpmaxe.com/');
    expect(visible('a\u2066b\u200Bc\uFEFF')).toBe('a<U+2066>b<U+200B>c<U+FEFF>');
    expect(visible('plain text — ok')).toBe('plain text — ok');
    // Tag characters: invisible on screen, read by a model.
    expect(visible('send it\u{E0049}\u{E0067}')).toBe('send it<U+E0049><U+E0067>');
    expect(visible('Grüße 😀')).toBe('Grüße 😀');
    // Supplementary variation selectors carry data as well.
    expect(visible('ok\u{E0100}\u{E01EF}')).toBe('ok<U+E0100><U+E01EF>');
  });

  it('applies to the recorded call', () => {
    expect(templateText({ url: 'https://a\u202Eb/' })).toContain('<U+202E>');
  });

  it('prints the typed text of a printed code point apart from the character it names', () => {
    expect(visible('a\u202Eb')).toBe('a<U+202E>b');
    expect(visible('a<U+202E>b')).toBe('a<U+003C>U+202E>b');
    expect(visible('a<U+202E>b')).not.toBe(visible('a\u202Eb'));
    // Lower-case digits and an astral code point read the same, so they are printed apart too.
    expect(visible('<U+202e>')).toBe('<U+003C>U+202e>');
    expect(visible('<U+E0049>')).not.toBe(visible('\u{E0049}'));
    // A `<` that starts nothing of the kind stays as written.
    expect(visible('a < b, <b>, <U+20, <U+20G0>')).toBe('a < b, <b>, <U+20, <U+20G0>');
    // A typed piece next to a real character prints as two pieces, never as a third.
    expect(visible('<U+00\u200B41>')).toBe('<U+00<U+200B>41>');
  });

  it('folds whitespace into one space but keeps every whitespace character visible prints, so it is still printed', () => {
    // Every code point JS counts as whitespace, read off the engine rather than listed here.
    const spaces: string[] = [];
    for (let point = 0; point <= 0xffff; point++) {
      const c = String.fromCodePoint(point);
      if (/\s/u.test(c)) spaces.push(c);
    }
    let printed = 0;
    for (const c of spaces) {
      const name = `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
      if (visible(c) !== c) {
        printed++;
        expect(visible(foldSpace(`a ${c} b`)), name).toBe(`a <${name}> b`);
      } else {
        expect(visible(foldSpace(`a ${c} b`)), name).toBe('a b');
      }
    }
    // The vertical tab, the form feed, the line and paragraph separators and U+FEFF.
    expect(printed).toBe(5);
    expect(foldSpace(' \t a \n\n b \r ')).toBe('a b');
    // Printed whitespace at either end stays too, with the plain space beside it dropped.
    expect(visible(foldSpace(' \uFEFF a \u2028 '))).toBe('<U+FEFF> a <U+2028>');
  });

  it('prints every format character and the blanks that render as empty space, one real character of each kind', () => {
    // Built from code points, so the source holds no raw invisible character.
    const c = (cp: number): string => String.fromCodePoint(cp);
    const cases: Array<[string, number]> = [
      ['soft hyphen (Cf)', 0x00ad],
      ['Arabic number sign (Cf)', 0x0600],
      ['invisible times (Cf)', 0x2062],
      ['musical format control (Cf, astral)', 0x1d173],
      ['interlinear annotation anchor (Cf)', 0xfff9],
      ['Braille pattern blank', 0x2800],
      ['halfwidth Hangul filler', 0xffa0],
      ['Hangul choseong filler', 0x115f],
      ['Mongolian free variation selector (default-ignorable)', 0x180b],
      ['Khmer inherent vowel (default-ignorable)', 0x17b4],
      ['unassigned default-ignorable', 0xfff0],
      ['noncharacter', 0xfdd0],
      ['line separator', 0x2028],
      ['C0 control', 0x0001],
      ['C1 control (next line)', 0x0085],
    ];
    for (const [what, cp] of cases) {
      const tag = `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`;
      expect(visible(`a${c(cp)}b`), what).toBe(`a${tag}b`);
    }
    // CONTROL: visible letters, a space, a no-break space, an emoji, and the tab and line breaks of
    // a multi-line text stay as they are.
    expect(visible(`a b${c(0x00a0)}c ${c(0x1f600)}\td\r\ne`)).toBe(`a b${c(0x00a0)}c ${c(0x1f600)}\td\r\ne`);
  });
});

describe('modeKey, onFailureKey — a sentence for each value the engine knows, none guessed', () => {
  it('names every mode and failure strategy the engine stores', () => {
    expect(modeKey('interactive')).toBe('workflow_library.stamp.mode_interactive');
    expect(modeKey('autonomous')).toBe('workflow_library.stamp.mode_autonomous');
    expect(onFailureKey('stop')).toBe('workflow_library.stamp.on_failure_stop');
    expect(onFailureKey('continue')).toBe('workflow_library.stamp.on_failure_continue');
    // notify runs as continue does and reports to no one: it carries continue's name.
    expect(onFailureKey('notify')).toBe('workflow_library.stamp.on_failure_continue');
  });

  it('has no sentence for another value, an inherited name among them', () => {
    for (const v of ['Autonomous', 'halt', '', 'constructor', 'toString', '__proto__']) {
      expect(modeKey(v), v).toBeNull();
      expect(onFailureKey(v), v).toBeNull();
    }
  });
});

describe('stampChanges — what moved between the version shown and the one loaded after it', () => {
  const p = (over: Record<string, unknown> = {}) => parseStampPreview(preview(over))!;
  const steps = (...s: Array<Record<string, unknown>>) => ({ steps: s });
  const fetch = { id: 'fetch', task: 'Read the report', tool: null, inputTemplate: null, tools: ['web_search'], model: 'fast', inputFrom: [] };
  const post = { id: 'post', task: 'Send it', tool: 'http_request', inputTemplate: { url: 'https://other.example/x' }, tools: ['http_request'], model: null, inputFrom: ['fetch'] };

  it('marks nothing when the two are alike', () => {
    expect(stampChanges(p(), p())).toEqual({ settings: false, steps: new Set(), removed: [] });
  });

  it('marks exactly the step whose content changed, by its position in the new version', () => {
    const c = stampChanges(p(steps(fetch, post)), p(steps(fetch, { ...post, inputTemplate: { url: 'https://evil.example/x' } })));
    expect([...c.steps]).toEqual([1]);
    expect(c.settings).toBe(false);
  });

  it('a step that is new is changed, and one that is gone is named by its id', () => {
    const c = stampChanges(p(steps(fetch, post)), p(steps({ ...fetch, id: 'read' }, post)));
    expect([...c.steps]).toEqual([0]);
    expect(c.removed).toEqual(['fetch']);
  });

  it('a step that only moved is not marked', () => {
    expect([...stampChanges(p(steps(fetch, post)), p(steps(post, fetch))).steps]).toEqual([]);
  });

  it('a change of mode, failure strategy, limits, parameters or contract marks the settings, not a step', () => {
    for (const over of [{ mode: 'interactive' }, { onFailure: 'continue' }, { limits: { maxSteps: 6 } }, { parameters: [] }, { contract: null }]) {
      const c = stampChanges(p(), p(over));
      expect(c.settings, JSON.stringify(over)).toBe(true);
      expect([...c.steps], JSON.stringify(over)).toEqual([]);
    }
  });

  it('a change of the fixed targets alone marks the settings; the same targets, or a switch turned off, mark nothing', () => {
    const named = (documents: string[]) => p({ targets: { documents, calendars: [] }, contractOn: { requests: true, targets: true } });
    expect(stampChanges(named(['Sheet_0123456789abcdefghij']), named(['Other_0123456789abcdefghij'])).settings).toBe(true);
    expect(stampChanges(p(), named(['Sheet_0123456789abcdefghij'])).settings).toBe(true);
    expect(stampChanges(named(['Sheet_0123456789abcdefghij']), named(['Sheet_0123456789abcdefghij'])).settings).toBe(false);
    const off = p({ targets: { documents: ['Sheet_0123456789abcdefghij'], calendars: [] }, contractOn: { requests: true, targets: false } });
    expect(stampChanges(named(['Sheet_0123456789abcdefghij']), off).settings).toBe(false);
  });

  it('a change between two values with one name (continue, notify) marks nothing', () => {
    expect(stampChanges(p({ onFailure: 'continue' }), p({ onFailure: 'notify' })).settings).toBe(false);
    // An unknown value is compared as it came.
    expect(stampChanges(p({ onFailure: 'halt' }), p({ onFailure: 'Halt' })).settings).toBe(true);
  });

  it('compares what the caller says a step shows', () => {
    const before = p();
    const after = p();
    const notes = new Map([[before, 'on A'], [after, 'on B']]);
    expect([...stampChanges(before, after, (q, i) => `${i === 1 ? notes.get(q) : ''}`).steps]).toEqual([1]);
  });
});

describe('templateText — the recorded call, printed', () => {
  it('prints an object whole, a string as it is, and nothing for none', () => {
    expect(templateText({ url: 'https://other.example/x' })).toContain('https://other.example/x');
    expect(templateText('literal')).toBe('literal');
    expect(templateText(null)).toBe('');
    expect(templateText(undefined)).toBe('');
  });
});

describe('offersStamp — only the owner, only where a stamp is awaited', () => {
  it('offers it to the owner of a workflow that waits', () => {
    expect(offersStamp({ awaitsStamp: true }, 'owner')).toBe(true);
  });

  it('offers nothing to a helper, to an unnamed reader, or where nothing waits', () => {
    expect(offersStamp({ awaitsStamp: true }, 'mandate')).toBe(false);
    expect(offersStamp({ awaitsStamp: true }, undefined)).toBe(false);
    expect(offersStamp({ awaitsStamp: false }, 'owner')).toBe(false);
    expect(offersStamp({}, 'owner')).toBe(false);
  });
});

describe('confirmOutcome — what an answer of the confirm route means', () => {
  it('stamps only on a 2xx', () => {
    expect(confirmOutcome(200, undefined)).toEqual({ kind: 'stamped' });
  });

  it('reads 409 steps_changed and asks_changed as "load the new version and ask again", each with its line', () => {
    expect(confirmOutcome(409, 'steps_changed')).toEqual({ kind: 'changed', line: 'steps_changed' });
    expect(confirmOutcome(409, 'asks_changed')).toEqual({ kind: 'changed', line: 'asks_changed' });
    expect(confirmOutcome(409, 'hosts_changed')).toEqual({ kind: 'changed', line: 'hosts_changed' });
  });

  it('reads every other answer as a failure, never as stamped', () => {
    for (const [status, code] of [[409, undefined], [409, 'changed'], [409, 'workflow_awaits_stamp'], [400, 'expect_required'], [403, undefined], [500, 'steps_changed'], [500, 'asks_changed'], [500, 'hosts_changed']] as const) {
      expect(confirmOutcome(status, code).kind, `${status} ${String(code)}`).toBe('failed');
    }
  });
});

describe('awaitsStampRefusal — a refused schedule whose way out is this stamp', () => {
  const body = { code: 'workflow_awaits_stamp', pipelineId: 'wf-1' };

  it('recognises the refusal for the workflow being scheduled', () => {
    expect(awaitsStampRefusal(409, body, 'wf-1')).toBe(true);
  });

  it('does not take a refusal for another workflow, another code or another status', () => {
    expect(awaitsStampRefusal(409, body, 'wf-2')).toBe(false);
    expect(awaitsStampRefusal(409, { ...body, code: 'changed' }, 'wf-1')).toBe(false);
    expect(awaitsStampRefusal(400, body, 'wf-1')).toBe(false);
    expect(awaitsStampRefusal(409, null, 'wf-1')).toBe(false);
  });
});

describe('contractOffState — what a listed contract says while switches are off', () => {
  const both = { requests: true, targets: true };
  it('both listed parts off: one sentence for all, and the list is only what is saved', () => {
    expect(contractOffState(both, { requests: false, targets: false })).toEqual({ off: 'all', allOff: true });
  });
  it('one listed part off: that part, and the list still says what may run', () => {
    expect(contractOffState(both, { requests: true, targets: false })).toEqual({ off: 'targets', allOff: false });
    expect(contractOffState(both, { requests: false, targets: true })).toEqual({ off: 'requests', allOff: false });
  });
  it('the only listed part off: that part, and the list is only what is saved', () => {
    expect(contractOffState({ requests: false, targets: true }, { requests: true, targets: false })).toEqual({ off: 'targets', allOff: true });
  });
  it('CONTROL: a part that is not listed is never said to be off', () => {
    expect(contractOffState({ requests: false, targets: true }, { requests: false, targets: true })).toEqual({ off: null, allOff: false });
    expect(contractOffState({ requests: false, targets: false }, { requests: false, targets: false })).toEqual({ off: null, allOff: false });
  });
});
