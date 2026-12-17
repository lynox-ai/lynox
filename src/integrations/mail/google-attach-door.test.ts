import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Every Google mailbox provider is built, registered and attached through one door,
// `MailContext._attachGoogleMailbox`, which checks the owner's removal mark, the generation the
// caller started under and the address the current credential resolved. A second call site
// would skip those checks, so this scan fails when one appears.

const SRC = join(__dirname, '..', '..');
const CONTEXT = join(__dirname, 'context.ts');

/** The class member (two-space indent) each line of `source` belongs to. */
function memberOfLines(source: string): string[] {
  const header = /^ {2}(?:(?:private|public|protected|static|async|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*[(<]/;
  let current = '';
  return source.split('\n').map((line) => {
    const m = header.exec(line);
    if (m) current = m[1]!;
    return current;
  });
}

/** The members of `source` whose body matches `pattern`, the method's own header line excluded. */
function membersCalling(source: string, pattern: RegExp): string[] {
  const members = memberOfLines(source);
  const found = new Set<string>();
  source.split('\n').forEach((line, i) => {
    if (pattern.test(line) && !/^ {2}\S/.test(line)) found.add(members[i]!);
  });
  return [...found].sort();
}

function scanDoor(source: string): { googleProvider: string[]; registryAdd: string[]; watcherAttach: string[] } {
  return {
    googleProvider: membersCalling(source, /this\._googleProvider\(/),
    registryAdd: membersCalling(source, /this\.registry\.add\(/),
    watcherAttach: membersCalling(source, /this\.watcher\.attach\(/),
  };
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

describe('the Google mailbox has one attach door', () => {
  const source = readFileSync(CONTEXT, 'utf-8');

  it('only _attachGoogleMailbox builds a Google provider; the other attach sites are IMAP only', () => {
    const scan = scanDoor(source);
    expect(scan.googleProvider).toEqual(['_attachGoogleMailbox']);
    // `_initOnChain` attaches an IMAP row's provider from `_buildProvider`, which builds no Google one;
    // `addAccount` builds an IMAP provider.
    expect(scan.registryAdd).toEqual(['_attachGoogleMailbox', '_initOnChain', 'addAccount']);
    expect(scan.watcherAttach).toEqual(['_attachGoogleMailbox', '_initOnChain', 'addAccount']);
    expect(membersCalling(source, /new OAuthGmailProvider\(/)).toEqual(['_googleProvider']);
    const start = source.indexOf('private _buildProvider(');
    const build = source.slice(start, source.indexOf('\n  }\n', start));
    expect(build).not.toMatch(/oauth_google|OAuthGmailProvider|_googleProvider/);
  });

  it('no other module builds an OAuth Gmail provider', () => {
    const builders = sourceFiles(SRC)
      .filter((f) => /new OAuthGmailProvider\(/.test(readFileSync(f, 'utf-8')))
      .map((f) => relative(SRC, f));
    expect(builders).toEqual([join('integrations', 'mail', 'context.ts')]);
  });

  it('positive control: a second call site is found', () => {
    const extra = source.replace(
      '  private _googleAttachAllowed(',
      '  private async _sideDoor(row: MailAccountConfig): Promise<void> {\n    const p = this._googleProvider(row);\n    this.registry.add(p);\n    await this.watcher.attach(p);\n  }\n\n  private _googleAttachAllowed(',
    );
    expect(extra).not.toBe(source);
    const scan = scanDoor(extra);
    expect(scan.googleProvider).toContain('_sideDoor');
    expect(scan.registryAdd).toContain('_sideDoor');
    expect(scan.watcherAttach).toContain('_sideDoor');
  });
});

// The Google mailbox stays alive through one rule, `_reconcileGoogleLiveness`, which the chain
// runner `_runGoogleStep` calls after every step, in a `finally`. Liveness then holds for any step,
// also a new one, only while (a) nothing else sets the timer that queues the next sync, and (b) no
// step runs on the chain without the runner. This scan fails when either stops being true.

/**
 * The owner of each line of `source`: the class member it belongs to (as `memberOfLines`), except
 * that a line at class-body level that is no method header (a field and its initializer, a
 * closing brace) belongs to `<class body>`, and so do the lines after it up to the next member, so
 * code in a field initializer, also one over several lines, is not hidden in the member before it.
 */
function ownerOfLines(source: string): string[] {
  const header = /^ {2}(?:(?:private|public|protected|static|async|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*[(<]/;
  let current = '';
  return source.split('\n').map((line) => {
    const m = header.exec(line);
    if (m) { current = m[1]!; return current; }
    if (/^ {2}\S/.test(line)) { current = '<class body>'; return current; }
    return current;
  });
}

/**
 * `source` with its comments blanked out, line breaks kept, so a comment that names a member is
 * not read as code and every line keeps its owner. A `//` after a `:` (a URL in a string) stays.
 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

/** `text` without any whitespace, so a call or an assignment split across lines reads as one. */
const compact = (text: string): string => text.replace(/\s+/g, '');

/** The text of each owner's lines (see `ownerOfLines`), whitespace removed. */
function ownerTexts(source: string): Map<string, string> {
  const owners = ownerOfLines(source);
  const texts = new Map<string, string>();
  source.split('\n').forEach((line, i) => { texts.set(owners[i]!, (texts.get(owners[i]!) ?? '') + compact(line)); });
  return texts;
}

/** The owners whose whitespace-free text matches `pattern`, sorted. */
function ownersWhoseTextMatches(source: string, pattern: RegExp): string[] {
  return [...ownerTexts(source)].filter(([, text]) => pattern.test(text)).map(([owner]) => owner).sort();
}

/** `name` as a token: `this.name`, `this['name']`, a bare `name` or a string holding it. */
const token = (name: string, flags = ''): RegExp => new RegExp(`(?<![\\w$])${name}(?![\\w$])`, flags);

/** The Google timer field, written as `this._googleRetryTimer` or `this['_googleRetryTimer']`, in whitespace-free text. */
const TIMER_FIELD = String.raw`this(?:\._googleRetryTimer|\[(['"\x60])_googleRetryTimer\1\])`;

/** The owners of the lines of `source` that match `pattern`, each once, sorted. */
function ownersMatching(source: string, pattern: RegExp): string[] {
  const owners = ownerOfLines(source);
  const found = new Set<string>();
  source.split('\n').forEach((line, i) => { if (pattern.test(line)) found.add(owners[i]!); });
  return [...found].sort();
}

/** The body of the member `name` in `source` (header line to its closing brace at two spaces). */
function memberBody(source: string, name: string): string {
  const owners = ownerOfLines(source);
  const lines = source.split('\n');
  const start = owners.indexOf(name);
  if (start === -1) return '';
  const end = lines.findIndex((line, i) => i > start && line === '  }');
  return lines.slice(start, end + 1).join('\n');
}

interface LivenessScan {
  /** Members that start a timer (`setTimeout`/`setInterval` called). */
  timerStarters: string[];
  /**
   * Members that assign the Google timer field anything but null: by `=`, `??=`, `||=`, `&&=`, by
   * string index, or through `Object.assign(this, …)` that names it.
   */
  timerSetters: string[];
  /** Members that assign it null. */
  timerClearers: string[];
  /** Members that name the timer field at all (also in a string). */
  timerTouchers: string[];
  /** Members that touch the chain promise itself. */
  chainUsers: string[];
  /** The `*OnChain` steps: every such token, also one only named in a string. */
  steps: string[];
  /**
   * Steps named anywhere but in their declaration and as the step handed to the runner
   * (`this._runGoogleStep(() => this.<step>(`, read without whitespace): a direct call, a call by
   * string index, a reference handed on.
   */
  bypasses: string[];
  /** Members that call the reconcile, and whether the runner calls it in a `finally`. */
  reconcileCallers: string[];
  reconcileInFinally: boolean;
  /** Whether the reconcile's timer callback only queues a sync. */
  callbackOnlyQueues: boolean;
}

function scanLiveness(raw: string): LivenessScan {
  const source = withoutComments(raw);
  const flat = compact(source);
  // A step is any `*OnChain` token, also one only named in a string, not only a declared method.
  const steps = [...new Set([...source.matchAll(/(?<![\w$])(_[\w$]*OnChain)(?![\w$])/g)].map((m) => m[1]!))].sort();
  const declarations = (step: string): number =>
    source.split('\n').filter((line) => new RegExp(`^ {2}(?:(?:private|public|protected|static|async)\\s+)*${step}\\s*\\(`).test(line)).length;
  const bypasses: string[] = [];
  for (const step of steps) {
    const all = (source.match(token(step, 'g')) ?? []).length;
    const viaRunner = (flat.match(new RegExp(`this\\._runGoogleStep\\(\\(\\)=>this\\.${step}\\(`, 'g')) ?? []).length;
    if (all !== declarations(step) + viaRunner) bypasses.push(step);
  }
  const runner = memberBody(source, '_runGoogleStep');
  const reconcile = memberBody(source, '_reconcileGoogleLiveness');
  return {
    timerStarters: ownersMatching(source, /\bset(?:Timeout|Interval)\s*\(/),
    timerSetters: [...new Set([
      ...ownersWhoseTextMatches(source, new RegExp(`${TIMER_FIELD}(?:\\?\\?|\\|\\||&&)?=(?!=)(?!null(?![\\w$]))`)),
      ...ownersWhoseTextMatches(source, /Object\.assign\(this,[^;]*_googleRetryTimer/),
    ])].sort(),
    timerClearers: ownersWhoseTextMatches(source, new RegExp(`${TIMER_FIELD}=null(?![\\w$])`)),
    timerTouchers: ownersMatching(source, token('_googleRetryTimer')),
    chainUsers: ownersMatching(source, /this\._googleChain\b/),
    steps,
    bypasses,
    reconcileCallers: ownersMatching(source, /this\._reconcileGoogleLiveness\(/),
    reconcileInFinally: /\}\s*finally\s*\{\s*this\._reconcileGoogleLiveness\(\);\s*\}/.test(runner)
      && (runner.match(/this\._reconcileGoogleLiveness\(/g) ?? []).length === 1,
    callbackOnlyQueues: /setTimeout\(\(\) => this\._detached\(\(\) => \{ void this\._queueGoogleSync\(timer\); \}\), wait\)/.test(reconcile),
  };
}

describe('the Google mailbox has one liveness rule, run after every chain step', () => {
  const source = readFileSync(CONTEXT, 'utf-8');

  it('only the reconcile sets the Google timer, and only the runner runs chain steps and calls the reconcile, in a finally', () => {
    const scan = scanLiveness(source);
    expect(scan.timerStarters).toEqual(['_reconcileGoogleLiveness']);
    expect(scan.timerSetters).toEqual(['_reconcileGoogleLiveness']);
    expect(scan.timerClearers).toEqual(['_cancelGoogleRetry']);
    expect(scan.timerTouchers, 'the field, the runner releasing a fired timer, the reconcile and the cancel').toEqual(['<class body>', '_cancelGoogleRetry', '_reconcileGoogleLiveness', '_runGoogleStep']);
    expect(scan.chainUsers).toEqual(['_runGoogleStep']);
    expect(scan.steps, 'the scan reads the steps').toEqual(['_initOnChain', '_syncGoogleOnChain']);
    expect(scan.bypasses).toEqual([]);
    expect(scan.reconcileCallers).toEqual(['_runGoogleStep']);
    expect(scan.reconcileInFinally).toBe(true);
    expect(scan.callbackOnlyQueues).toBe(true);
  });

  it('no other module touches the Google timer or the chain', () => {
    const touching = sourceFiles(SRC)
      .filter((f) => /_googleRetryTimer|_googleChain|_reconcileGoogleLiveness|_runGoogleStep/.test(readFileSync(f, 'utf-8')))
      .map((f) => relative(SRC, f));
    expect(touching).toEqual([join('integrations', 'mail', 'context.ts')]);
  });

  /** `source` with `insert` placed before the member `before`. */
  const withMember = (insert: string, before = '  private _googleAttachAllowed('): string => {
    const out = source.replace(before, `${insert}\n\n${before}`);
    expect(out).not.toBe(source);
    return out;
  };

  it('positive control: a second setter of the timer is found, in a method and in a field initializer', () => {
    const method = scanLiveness(withMember('  private _sideTimer(): void {\n    this._googleRetryTimer = setTimeout(() => { void this.syncGoogle(); }, 1);\n  }'));
    expect(method.timerStarters).toContain('_sideTimer');
    expect(method.timerSetters).toContain('_sideTimer');
    const field = scanLiveness(withMember('  private readonly _sideField = setTimeout(() => { void this.syncGoogle(); }, 1);'));
    expect(field.timerStarters).toContain('<class body>');
    const cleared = scanLiveness(withMember('  private _sideClear(): void {\n    this._googleRetryTimer = null;\n  }'));
    expect(cleared.timerClearers).toContain('_sideClear');
    expect(cleared.timerSetters, 'clearing is not setting').not.toContain('_sideClear');
  });

  it('positive control: a step called without the runner, and the chain used beside it, are found', () => {
    const direct = scanLiveness(source.replace('return this._queueGoogleSync(null);', 'void this._syncGoogleOnChain();\n    return this._queueGoogleSync(null);'));
    expect(direct.bypasses).toEqual(['_syncGoogleOnChain']);
    const newStep = scanLiveness(withMember('  private async _otherOnChain(): Promise<void> { /* a new step */ }\n\n  private _queueOther(): Promise<void> {\n    return this._detached(() => this._otherOnChain());\n  }'));
    expect(newStep.steps).toContain('_otherOnChain');
    expect(newStep.bypasses).toEqual(['_otherOnChain']);
    const beside = scanLiveness(withMember('  private _besideRunner(): void {\n    this._googleChain = this._googleChain.then(() => this._removeAccountNow(\'x\')).then(() => undefined);\n  }'));
    expect(beside.chainUsers).toContain('_besideRunner');
  });

  it('positive control: the timer set by a logical assignment, by string index, through Object.assign or across lines is found', () => {
    const forms: Record<string, string> = {
      nullish: 'this._googleRetryTimer ??= this._sideHandle;',
      or: 'this._googleRetryTimer ||= this._sideHandle;',
      and: 'this._googleRetryTimer &&= this._sideHandle;',
      singleQuoted: "this['_googleRetryTimer'] = this._sideHandle;",
      doubleQuoted: 'this["_googleRetryTimer"] = this._sideHandle;',
      assign: 'Object.assign(this, {\n      _googleRetryTimer: this._sideHandle,\n    });',
      splitLines: 'this\n      ._googleRetryTimer\n      = this._sideHandle;',
    };
    for (const [form, statement] of Object.entries(forms)) {
      const scan = scanLiveness(withMember(`  private _sideSet(): void {\n    ${statement}\n  }`));
      expect(scan.timerSetters, form).toContain('_sideSet');
      expect(scan.timerTouchers, form).toContain('_sideSet');
      expect(scan.timerClearers, `${form}: not a clear`).not.toContain('_sideSet');
    }
    const quotedClear = scanLiveness(withMember("  private _sideClear(): void {\n    this['_googleRetryTimer'] = null;\n  }"));
    expect(quotedClear.timerClearers).toContain('_sideClear');
    expect(quotedClear.timerSetters, 'clearing by string index is not setting').not.toContain('_sideClear');
    const read = scanLiveness(withMember('  private _sideRead(): boolean {\n    return this._googleRetryTimer !== null || this._googleRetryTimer === undefined;\n  }'));
    expect(read.timerSetters, 'a comparison is not an assignment').not.toContain('_sideRead');
    expect(read.timerTouchers, 'but it is a touch').toContain('_sideRead');
  });

  it('positive control: a step called by string index, across lines or handed on is found; a runner call across lines is not a bypass', () => {
    const anchor = 'return this._queueGoogleSync(null);';
    const before = (statement: string): string => {
      const out = source.replace(anchor, `${statement}\n    ${anchor}`);
      expect(out).not.toBe(source);
      return out;
    };
    const forms: Record<string, string> = {
      singleQuoted: "void this['_syncGoogleOnChain']();",
      doubleQuoted: 'void this["_syncGoogleOnChain"]();',
      splitLines: 'void this\n      ._syncGoogleOnChain();',
      handedOn: 'const step = this._syncGoogleOnChain;\n    void step;',
      runnerOtherStep: 'void this._runGoogleStep(\n      () => this._initOnChain(),\n    ).then(() => this._syncGoogleOnChain());',
    };
    for (const [form, statement] of Object.entries(forms)) {
      expect(scanLiveness(before(statement)).bypasses, form).toEqual(['_syncGoogleOnChain']);
    }
    const onlyInString = scanLiveness(before("void (this as unknown as Record<string, () => void>)['_otherOnChain']!();"));
    expect(onlyInString.steps, 'a step named only in a string').toContain('_otherOnChain');
    expect(onlyInString.bypasses).toEqual(['_otherOnChain']);
    const runnerCall = 'return this._runGoogleStep(() => this._syncGoogleOnChain(), queuedBy)';
    expect(source).toContain(runnerCall);
    const splitRunner = scanLiveness(source.replace(runnerCall, 'return this._runGoogleStep(\n      () =>\n        this\n          ._syncGoogleOnChain(),\n      queuedBy,\n    )'));
    expect(splitRunner.bypasses, 'the runner call read as one').toEqual([]);
    const commented = scanLiveness(before('// this._syncGoogleOnChain() would skip the reconcile\n    /* so would this[\'_syncGoogleOnChain\']() */'));
    expect(commented.bypasses, 'a comment is not a call').toEqual([]);
  });

  it('positive control: a reconcile not in a finally, or one called elsewhere, is found; so is a callback that does more than queue', () => {
    const runner = memberBody(source, '_runGoogleStep');
    expect(runner).toMatch(/finally/);
    const notFinally = source.replace(runner, runner.replace(/try \{\n\s*return await step\(\);\n\s*\} finally \{\n\s*this\._reconcileGoogleLiveness\(\);\n\s*\}/, 'const out = await step();\n      this._reconcileGoogleLiveness();\n      return out;'));
    expect(notFinally).not.toBe(source);
    expect(scanLiveness(notFinally).reconcileInFinally).toBe(false);
    const elsewhere = scanLiveness(source.replace('this._googleGeneration++;\n    this._cancelGoogleRetry();\n    // A failure', 'this._googleGeneration++;\n    this._cancelGoogleRetry();\n    this._reconcileGoogleLiveness();\n    // A failure'));
    expect(elsewhere.reconcileCallers).toEqual(['_runGoogleStep', 'detachGoogle']);
    const busy = scanLiveness(source.replace('{ void this._queueGoogleSync(timer); }', '{ this._googleRetriesUsed = 0; void this._queueGoogleSync(timer); }'));
    expect(busy.callbackOnlyQueues).toBe(false);
  });
});
