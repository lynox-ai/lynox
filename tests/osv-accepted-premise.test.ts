/**
 * Each accepted OSV finding (ACCEPTED in scripts/osv-report-gate.mjs) rests on a claim about this
 * repo: that the vulnerable path is not reachable, or that no input it needs gets past a guard in
 * front of it. This file checks that claim against the tree for every entry, so the acceptance cannot outlive its reason. An entry without a check here fails.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — plain ESM CLI, no type declarations by design.
import { ACCEPTED } from '../scripts/osv-report-gate.mjs';
import { parse as parseYaml } from 'yaml';
import { runtimeReach, type LockDoc } from './helpers/osv-runtime-reach.js';
import * as htmlTree from '../src/core/html-tree.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.svelte-kit', 'coverage']);

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else out.push(relative(ROOT, p));
  }
  return out;
}

/**
 * What SvelteKit remote functions need, in any one of three forms: the experimental flag in a
 * svelte config, a `*.remote.ts`/`*.remote.js` module, or an import from `$app/server` (where
 * `form`, `query` and `command` come from). Returns each place found.
 */
export function remoteFunctionUse(tree: Array<[string, string]>): string[] {
  const found: string[] = [];
  for (const [path, text] of tree) {
    if (/\.remote\.(ts|js)$/.test(path)) found.push(`${path}: a remote functions module`);
    if (/(^|\/)svelte\.config\.(js|ts|mjs)$/.test(path) && /\bremoteFunctions\b/.test(text)) found.push(`${path}: the remoteFunctions flag`);
    if (/\.(ts|js|mjs|svelte)$/.test(path) && /from\s+['"]\$app\/server['"]|import\s*\(?\s*['"]\$app\/server['"]/.test(text)) found.push(`${path}: an import from $app/server`);
  }
  return found;
}

/** The one module that may hold a `parse5` parser, and what any other may import from it: the
 *  serialiser, the tree accessors and the constants, none of which reads a string as HTML. */
const PARSER_HOME = 'src/core/html-tree.ts';
const PARSE5_WITHOUT_PARSER = new Set(['serialize', 'defaultTreeAdapter', 'html', 'DefaultTreeAdapterTypes']);

/** Each place outside {@link PARSER_HOME} that takes more than that from `parse5`, in any form of
 *  import, and each way in the home has past its one guarded door. */
export function unguardedParserUse(tree: Array<[string, string]>): string[] {
  const found: string[] = [];
  for (const [path, text] of tree) {
    // Shipped code only: a script reads no store's text, and the acceptance itself names the package.
    if (!/^(?:src|packages)\//.test(path)) continue;
    const home = path === PARSER_HOME;
    for (const m of text.matchAll(/['"]parse5(?:\/[^'"]*)?['"]/g)) {
      const names = /(?:import|export)\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*$/.exec(text.slice(0, m.index));
      const taken = names?.[1]?.split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter((n) => n !== '');
      // The home alone takes the class, and under its own name: the uses below are found by it.
      const allowed = (n: string): boolean => (home && n === 'Parser') || PARSE5_WITHOUT_PARSER.has(n.split(/\s+as\s+/)[0]!.trim());
      if (m[0].includes('/') || taken === undefined || !taken.every(allowed)) found.push(`${path}: ${taken?.join(', ') ?? 'the whole module'} of parse5`);
    }
    if (!home) continue;
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // One write, whatever it is called on or through, and that one guarded.
    const doors = code.match(/\bwrite\b/g)?.length ?? 0;
    const guarded = code.match(/\.tokenizer\.write\(value\.replace\(HALF_CHARACTERS, '\\uFFFD'\), true\)/g)?.length ?? 0;
    if (doors !== 1 || guarded !== 1) found.push(`${path}: ${doors} way(s) into the parser, ${guarded} guarded`);
    // The class itself: named as a type, or asked for a fragment parser that holds no text yet.
    const beside = code.replace(/^import \{[^}]*\} from 'parse5';$/gm, '').match(/\bParser\b(?!<|\.getFragmentParser\()/g)?.length ?? 0;
    if (beside > 0) found.push(`${path}: ${beside} other use(s) of the parser class`);
    if (/\btokenizer\s*(?:\?\.)?\[|\binsertHtmlAtCurrentPos\b/.test(code)) found.push(`${path}: the tokenizer reached by another name`);
  }
  return found;
}

/** What the guard lets through of text that is not well-formed: nothing, while it is there. */
export function illFormedRead(read: (value: string) => boolean): string[] {
  return ['\uDC00', '\uD83D', '\uDC00\uDC00', '\uD83D\uD83D'].flatMap((half) => [half, `<p>${half}</p>`, `<p title="${half}">x</p>`, `<p${half}>`, `<!--${half}-->`])
    .filter((value) => read(value)).map((value) => `read: ${JSON.stringify(value)}`);
}

function tree(): Array<[string, string]> {
  // Tests are left out: they hold the planted forms below as strings, and a test is not served.
  return files(ROOT)
    .filter((p) => /\.(ts|mts|cts|js|mjs|cjs|svelte)$/.test(p) && !/\.test\.(ts|js)$/.test(p) && !p.startsWith('tests/'))
    .map((p) => [p, readFileSync(join(ROOT, p), 'utf8')] as [string, string]);
}

/** The importers whose runtime dependencies ship: the npm package and the web UI in the image. */
const SHIPPED = ['.', 'packages/web-ui'];
const lock = (path: string): LockDoc => parseYaml(readFileSync(join(ROOT, path), 'utf8')) as LockDoc;

/** One premise check per accepted advisory id. */
const PREMISES: Record<string, () => string[]> = {
  // Advisory scope: only apps that enable the experimental remote functions and use form, query or command.
  'GHSA-3r8g-jcqq-3p5j': () => remoteFunctionUse(tree()),
  // Reachability: the DOM packages stay in development and tests, out of every shipped tree.
  'GHSA-42h4-gpjh-8xhf': () => [
    ...DOM_PACKAGES.flatMap((name) => runtimeReach(lock('pnpm-lock.yaml'), name, SHIPPED)),
    ...shippedImports(tree(), DOM_PACKAGES),
  ],
};

/** The packages that bring domutils into this tree, and domutils itself. */
const DOM_PACKAGES = ['domutils', 'css-select', 'htmlparser2', 'linkedom', 'cheerio'];

/** Each shipped module (under `src/` or `packages/`, tests left out by {@link tree}) that names one of
 *  `names` as a module specifier, in quotes or backticks, whole or with a subpath. A computed specifier
 *  is not read. */
export function shippedImports(files: Array<[string, string]>, names: readonly string[]): string[] {
  const found: string[] = [];
  for (const [path, text] of files) {
    if (!/^(?:src|packages)\//.test(path)) continue;
    for (const name of names) {
      const spec = new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"\`]${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?:/[^'"\`]*)?['"\`]`);
      if (spec.test(text)) found.push(`${path}: imports ${name}`);
    }
  }
  return found;
}

/** No longer an acceptance's premise, but the step count of html-tree.ts rests on it: one module
 *  holds the parser, its one way in hands over well-formed text, and no other shipped package brings
 *  the parser along. */
describe('the HTML parser keeps one guarded way in', () => {
  it('holds in this tree', () => {
    expect([
      ...unguardedParserUse(tree()),
      ...illFormedRead(htmlTree.withinReadingBounds),
      ...runtimeReach(lock('pnpm-lock.yaml'), 'parse5', SHIPPED).filter((p) => p !== '. > parse5'),
    ]).toEqual([]);
  });
});

describe('the premise of each accepted OSV finding holds in this tree', () => {
  it('every accepted entry has a premise check', () => {
    expect(ACCEPTED.map((a: { id: string }) => a.id).filter((id: string) => !(id in PREMISES))).toEqual([]);
  });

  it('every premise check belongs to an accepted entry, so a removed acceptance takes its check along', () => {
    const ids = new Set(ACCEPTED.map((a: { id: string }) => a.id));
    expect(Object.keys(PREMISES).filter((id) => !ids.has(id))).toEqual([]);
  });

  it.each(ACCEPTED.map((a: { id: string; package: string }) => [`${a.package} ${a.id}`, a.id]))('%s: the vulnerable path is not used', (_name, id) => {
    expect(PREMISES[id as string]!()).toEqual([]);
  });

  it('the check finds each form of remote function use (positive controls)', () => {
    expect(remoteFunctionUse([['packages/web-ui/src/routes/data.remote.ts', 'export const x = 1;']])).toHaveLength(1);
    expect(remoteFunctionUse([['packages/web-ui/src/lib/a.ts', "import { form } from '$app/server';"]])).toHaveLength(1);
    expect(remoteFunctionUse([['packages/web-ui/src/lib/b.svelte', "const m = await import('$app/server');"]])).toHaveLength(1);
    expect(remoteFunctionUse([['packages/web-ui/src/lib/d.ts', "import '$app/server';"]])).toHaveLength(1);
    expect(remoteFunctionUse([['packages/web-ui/svelte.config.js', 'export default { kit: { experimental: { remoteFunctions: true } } };']])).toHaveLength(1);
    expect(remoteFunctionUse([['packages/web-ui/src/lib/c.ts', "import { browser } from '$app/environment';"]])).toEqual([]);
  });

  it('the check finds each way around the parser guard (positive controls)', () => {
    const home = tree().find(([p]) => p === PARSER_HOME)![1];
    const other = (text: string): string[] => unguardedParserUse([['src/core/a.ts', text]]);
    expect(unguardedParserUse([[PARSER_HOME, home]])).toEqual([]);
    expect(unguardedParserUse([[PARSER_HOME, home.replace("value.replace(HALF_CHARACTERS, '\\uFFFD')", 'value')]])).toHaveLength(1);
    for (const line of [
      'parser.tokenizer.write(value, true);', "parser.tokenizer['write'](value, true);", 'own.write.call(tokenizer, value, true);',
      'const { write } = parser.tokenizer;', 'parser.tokenizer.insertHtmlAtCurrentPos(value);', 'parser.tokenizer[step](value);',
      'Parser.parse(value, {});', 'export { Parser };', 'const P = Parser;',
      "import { parseFragment } from 'parse5';", "import { Parser as P } from 'parse5';", "import * as p5 from 'parse5';",
      "const p5 = await import('parse5');", "import { Tokenizer } from 'parse5/dist/tokenizer/index.js';",
    ]) expect(unguardedParserUse([[PARSER_HOME, `${home}\n${line}`]]), line).not.toEqual([]);
    expect(other("import { parseFragment } from 'parse5';")).toHaveLength(1);
    expect(other("import { serialize, Parser as P } from 'parse5';")).toHaveLength(1);
    expect(other("import * as p5 from 'parse5';")).toHaveLength(1);
    expect(other("const p5 = await import('parse5');")).toHaveLength(1);
    expect(other("export { parse } from 'parse5';")).toHaveLength(1);
    expect(other("import { Parser } from 'parse5/dist/parser/index.js';")).toHaveLength(1);
    expect(other("import { Parser } from 'parse5';")).toHaveLength(1);
    expect(other("import { serialize, html as p5, type DefaultTreeAdapterTypes } from 'parse5';")).toEqual([]);
    expect(illFormedRead(() => true).length).toBeGreaterThan(0);
  });

  it('the runtime walk finds a package the shipped code does depend on, and a planted path (positive controls)', () => {
    // A real runtime dependency is found through the same walk, and one only reached transitively
    // (rollup, through the error reporter's bundler plugins), so the snapshot lookups really walk.
    expect(runtimeReach(lock('pnpm-lock.yaml'), 'better-sqlite3', SHIPPED).length).toBeGreaterThan(0);
    expect(runtimeReach(lock('pnpm-lock.yaml'), 'rollup', SHIPPED).some((p) => p.split(' > ').length > 3)).toBe(true);
    // The web UI importer is walked too: one of its own runtime dependencies is found through it.
    expect(runtimeReach(lock('pnpm-lock.yaml'), 'dompurify', SHIPPED).some((p) => p.startsWith('packages/web-ui > '))).toBe(true);
    // An importer's optional dependencies are walked, and a listed importer the lockfile lacks is reported.
    const optional: LockDoc = { importers: { '.': { optionalDependencies: { picomatch: { version: '4.0.7' } } }, 'packages/web-ui': {} }, snapshots: { 'picomatch@4.0.7': {} } };
    expect(runtimeReach(optional, 'picomatch', SHIPPED)).toEqual(['. > picomatch']);
    expect(runtimeReach({ importers: { '.': {} }, snapshots: {} }, 'picomatch', SHIPPED)).toEqual(['missing importer: packages/web-ui']);
    // A dependency whose snapshot is missing is reported, never treated as a clean leaf.
    const unknownKey: LockDoc = { importers: { '.': { dependencies: { alias: { version: 'picomatch@4.0.7' } } }, 'packages/web-ui': {} }, snapshots: {} };
    expect(runtimeReach(unknownKey, 'picomatch', SHIPPED)).toEqual(['missing snapshot: alias@picomatch@4.0.7 (. > alias)']);
    // A planted transitive path is found; the same package as a dev dependency only is not.
    const planted: LockDoc = {
      importers: { '.': { dependencies: { a: { version: '1.0.0(p@2)' } } }, 'packages/web-ui': {} },
      snapshots: { 'a@1.0.0(p@2)': { dependencies: { '@s/b': '2.0.0' } }, '@s/b@2.0.0': { optionalDependencies: { picomatch: '4.0.7' } }, 'picomatch@4.0.7': {} },
    };
    expect(runtimeReach(planted, 'picomatch', SHIPPED)).toEqual(['. > a > @s/b > picomatch']);
    const devOnly = { importers: { '.': { devDependencies: { picomatch: { version: '4.0.7' } } }, 'packages/web-ui': {} }, snapshots: {} } as unknown as LockDoc;
    expect(runtimeReach(devOnly, 'picomatch', SHIPPED)).toEqual([]);
  });

  it('the DOM package check finds a shipped import and a runtime dependency (positive controls)', () => {
    for (const line of [
      "import { parseHTML } from 'linkedom';", "const { selectAll } = require('css-select');",
      "const d = await import('domutils');", "import { Parser } from 'htmlparser2/WritableStream';", 'import * as c from `cheerio`;',
    ]) expect(shippedImports([['packages/web-ui/src/lib/a.ts', line]], DOM_PACKAGES), line).toHaveLength(1);
    expect(shippedImports([['scripts/x.mjs', "import { parseHTML } from 'linkedom';"]], DOM_PACKAGES)).toEqual([]);
    expect(shippedImports([['src/core/a.ts', "import { parseHTML } from 'linkedomish';"]], DOM_PACKAGES)).toEqual([]);
    // linkedom moved from the web UI's dev dependencies into its dependencies is found.
    const doc = lock('pnpm-lock.yaml');
    const webUi = doc.importers!['packages/web-ui'] as { dependencies?: Record<string, { version: string }>; devDependencies?: Record<string, { version: string }> };
    const linkedom = webUi.devDependencies?.linkedom;
    expect(linkedom).toBeDefined();
    const moved: LockDoc = { ...doc, importers: { ...doc.importers, 'packages/web-ui': { ...webUi, dependencies: { ...webUi.dependencies, linkedom: linkedom! } } } };
    expect(runtimeReach(moved, 'domutils', SHIPPED).some((p) => p.startsWith('packages/web-ui > linkedom > '))).toBe(true);
  });

  it('the walk reaches the web-ui source and its svelte config', () => {
    const paths = tree().map(([p]) => p);
    expect(paths).toContain('packages/web-ui/svelte.config.js');
    // .cjs modules are read too (the package's postinstall is one).
    expect(paths).toContain('scripts/postinstall.cjs');
    expect(paths.some((p) => p.startsWith('packages/web-ui/src/') && p.endsWith('.svelte'))).toBe(true);
  });
});
