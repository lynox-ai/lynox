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
