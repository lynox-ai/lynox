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
 * closing brace) belongs to `<class body>`, so code in a field initializer is not hidden in the
 * member before it.
 */
function ownerOfLines(source: string): string[] {
  const header = /^ {2}(?:(?:private|public|protected|static|async|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*[(<]/;
  let current = '';
  return source.split('\n').map((line) => {
    const m = header.exec(line);
    if (m) { current = m[1]!; return current; }
    if (/^ {2}\S/.test(line)) return '<class body>';
    return current;
  });
}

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
  /** Members that assign the Google timer field anything but null. */
  timerSetters: string[];
  /** Members that assign it null. */
  timerClearers: string[];
  /** Members that touch the chain promise itself. */
  chainUsers: string[];
  /** The `*OnChain` steps the class declares. */
  steps: string[];
  /** References to a step that are not the step handed to the runner (`this._runGoogleStep(() => this.<step>(`). */
  bypasses: string[];
  /** Members that call the reconcile, and whether the runner calls it in a `finally`. */
  reconcileCallers: string[];
  reconcileInFinally: boolean;
  /** Whether the reconcile's timer callback only queues a sync. */
  callbackOnlyQueues: boolean;
}

function scanLiveness(source: string): LivenessScan {
  const steps = [...new Set([...source.matchAll(/^ {2}(?:(?:private|public|protected|static|async)\s+)*([A-Za-z_$][\w$]*OnChain)\s*\(/gm)].map((m) => m[1]!))].sort();
  const bypasses: string[] = [];
  for (const step of steps) {
    const all = source.split('\n').filter((line) => new RegExp(`this\\.${step}\\b`).test(line));
    const viaRunner = all.filter((line) => new RegExp(`this\\._runGoogleStep\\(\\s*\\(\\)\\s*=>\\s*this\\.${step}\\(`).test(line));
    if (all.length !== viaRunner.length) bypasses.push(step);
  }
  const runner = memberBody(source, '_runGoogleStep');
  const reconcile = memberBody(source, '_reconcileGoogleLiveness');
  return {
    timerStarters: ownersMatching(source, /\bset(?:Timeout|Interval)\s*\(/),
    timerSetters: ownersMatching(source, /this\._googleRetryTimer\s*=(?!=)(?!\s*null\b)/),
    timerClearers: ownersMatching(source, /this\._googleRetryTimer\s*=(?!=)\s*null\b/),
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
