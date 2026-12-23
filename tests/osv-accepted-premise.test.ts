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
  // Reachability: the DOM packages stay in development, tests and the docs site build.
  'GHSA-42h4-gpjh-8xhf': () => domPackagesPremise({ root: lock('pnpm-lock.yaml'), files: tree(), docs: docsSite(), dockerfile: readFileSync(join(ROOT, 'Dockerfile'), 'utf8') }),
  // The second advisory on the same domutils version: same paths, same check.
  'GHSA-67qx-9g9r-35qr': () => domPackagesPremise({ root: lock('pnpm-lock.yaml'), files: tree(), docs: docsSite(), dockerfile: readFileSync(join(ROOT, 'Dockerfile'), 'utf8') }),
};

/** The packages that bring domutils into this tree, and domutils itself. */
const DOM_PACKAGES = ['domutils', 'css-select', 'htmlparser2', 'linkedom', 'cheerio'];

/** The package each bare module specifier in `text` names (`@s/a/b` → `@s/a`, `a/b` → `a`), in
 *  quotes or backticks after from, import or require. Relative, absolute and `$` aliases are not
 *  packages; a computed specifier is not read. */
export function importedPackages(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/(?:from|import|require)\s*\(?\s*['"`]([^'"`./$][^'"`]*)['"`]/g)) {
    const parts = m[1]!.split('/');
    names.add(m[1]!.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
  }
  return names;
}

/** Each shipped module (under `src/` or `packages/`; tests are left out by {@link tree}) that imports
 *  one of `names`. */
export function shippedImports(files: Array<[string, string]>, names: readonly string[]): string[] {
  const found: string[] = [];
  for (const [path, text] of files) {
    if (!/^(?:src|packages)\//.test(path)) continue;
    const used = importedPackages(text);
    for (const name of names) if (used.has(name)) found.push(`${path}: imports ${name}`);
  }
  return found;
}

/** What decides whether the docs site ships anything besides static files: its build config, its
 *  manifest, the root package's `files`, the image's ignore list, and Pages Functions. */
interface DocsSite { config: string; manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }; rootFiles: readonly string[]; dockerignore: string; functions: boolean }

function docsSite(): DocsSite {
  const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
  const has = (p: string): boolean => files(join(ROOT, 'docs')).some((f) => f === p || f.startsWith(`${p}/`));
  return {
    config: read('docs/astro.config.mjs'),
    manifest: JSON.parse(read('docs/package.json')) as DocsSite['manifest'],
    rootFiles: (JSON.parse(read('package.json')) as { files: string[] }).files,
    dockerignore: read('.dockerignore'),
    functions: has('docs/functions') || has('docs/public/_worker.js'),
  };
}

type DevLockDoc = LockDoc & { importers?: Record<string, { devDependencies?: Record<string, { version: string }> }> };

/**
 * The premise of the domutils acceptance, over the inputs it reads, so its positive controls run the
 * same function the premise does. Holds when: no runtime dependency of a shipped importer reaches a
 * DOM package; no dev dependency of the web UI or of the workspace root that the web UI's shipped
 * source imports (and the bundler would then pull in) reaches one; no shipped module imports one; and the docs site, whose lockfile also
 * holds domutils, stays a static build that neither the npm package nor the image carries; and the
 * image takes no dependency store from a stage that installs dev dependencies ({@link imageStores}).
 */
export function domPackagesPremise({ root, files: shipped, docs, dockerfile }: { root: DevLockDoc; files: Array<[string, string]>; docs: DocsSite; dockerfile: string }): string[] {
  const found = DOM_PACKAGES.flatMap((name) => runtimeReach(root, name, SHIPPED));
  // The web UI build installs the workspace root's dev dependencies too, so an import resolves to either.
  const webUiDev = { ...root.importers?.['.']?.devDependencies, ...root.importers?.['packages/web-ui']?.devDependencies };
  const imported = new Set(shipped.filter(([p]) => p.startsWith('packages/web-ui/')).flatMap(([, text]) => [...importedPackages(text)]));
  const bundled = Object.fromEntries(Object.entries(webUiDev).filter(([name]) => imported.has(name)));
  const bundle: LockDoc = { importers: { 'packages/web-ui (bundled dev dependencies)': { dependencies: bundled } }, snapshots: root.snapshots ?? {} };
  found.push(...DOM_PACKAGES.flatMap((name) => runtimeReach(bundle, name, ['packages/web-ui (bundled dev dependencies)'])));
  found.push(...shippedImports(shipped, DOM_PACKAGES));
  const code = docs.config.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  if (/\badapter\b/.test(code)) found.push('docs/astro.config.mjs: an adapter');
  if (/\boutput\s*:\s*['"`](?!static['"`])/.test(code)) found.push('docs/astro.config.mjs: a non-static output');
  const docsDeps = Object.keys({ ...docs.manifest.dependencies, ...docs.manifest.devDependencies });
  if (docsDeps.some((d) => /^@astrojs\/(?:node|cloudflare|vercel|netlify)$/.test(d))) found.push('docs/package.json: an SSR adapter');
  if (docs.functions) found.push('docs: Pages Functions');
  if (docs.rootFiles.some((f) => /^\.?\/?docs\b/.test(f))) found.push('package.json files: docs');
  if (!/^docs\/?$/m.test(docs.dockerignore)) found.push('.dockerignore: docs/ not ignored');
  found.push(...imageStores(dockerfile));
  return found;
}

/** The web UI's own dependency folder, copied as it is: its links are relative to where it was built
 *  (`../../../node_modules/.pnpm/…`), so one level higher in the image they point at `/node_modules`,
 *  which no stage fills, and carry nothing. */
const WEB_UI_LINKS = 'COPY --from=build-webui /app/packages/web-ui/node_modules/ /app/web-ui/node_modules/';

/** What the image takes from a stage that installs dev dependencies: build output and manifests,
 *  and {@link WEB_UI_LINKS}. Anything else from such a stage could carry its store along. */
const BUILD_STAGE_COPIES = new Set([
  'COPY --from=build-engine /app/dist/ /app/dist/',
  'COPY --from=build-engine /app/package.json /app/package.json',
  'COPY --from=build-webui /app/packages/web-ui/build/ /app/web-ui/',
  WEB_UI_LINKS,
  'COPY --from=build-webui /app/packages/web-ui/package.json /app/web-ui/package.json',
]);

/**
 * How the image could carry dev dependencies: a stage that installs them handing over more than
 * its build output, or the stage whose store the image takes no longer installing production
 * dependencies only. A stage installs dev dependencies when it runs `pnpm install` without
 * `--prod` (comment lines left out); every line that takes from such a stage (`COPY --from=`, `ADD
 * --from=`, a `RUN --mount=…,from=`) must be one of {@link BUILD_STAGE_COPIES}, every copy of
 * `node_modules` or `.pnpm` from any other stage must come from `deps`, and every `pnpm install` in
 * `deps` must carry `--prod`.
 */
export function imageStores(dockerfile: string): string[] {
  const found: string[] = [];
  const joined = dockerfile.replace(/^\s*#.*$/gm, '').replace(/\\\n/g, ' ');
  const devStages = new Set<string>();
  let depsProd = false;
  for (const section of joined.split(/^FROM\s/m).slice(1)) {
    const name = /\sAS\s+(\S+)/i.exec(section.split('\n')[0]!)?.[1];
    if (name === undefined) continue;
    const installs = [...section.matchAll(/pnpm install[^\n]*/g)].map((m) => m[0]);
    if (installs.some((i) => !/--prod\b/.test(i))) devStages.add(name);
    if (name === 'deps') depsProd = installs.length > 0 && installs.every((i) => /--prod\b/.test(i));
  }
  for (const line of joined.split('\n').map((l) => l.trim().replace(/\s+/g, ' '))) {
    const froms = [...line.matchAll(/\bfrom=([^\s,]+)/gi)].map((m) => m[1]!);
    if (froms.some((f) => devStages.has(f))) {
      if (!BUILD_STAGE_COPIES.has(line)) found.push(`Dockerfile: ${line}`);
    } else if (/^(?:COPY|ADD)\b/i.test(line) && /node_modules|\.pnpm/.test(line) && !(froms.length === 1 && froms[0] === 'deps')) found.push(`Dockerfile: ${line}`);
  }
  if (!depsProd) found.push('Dockerfile: the deps stage does not install production dependencies only');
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
    expect([...importedPackages("import a from '@s/x/y'; import b from './c'; import d from '$lib/e'; import 'f/g';")]).toEqual(['@s/x', 'f']);
  });

  it('the domutils premise fails on each way it can break, through the same function (positive controls)', () => {
    const root = lock('pnpm-lock.yaml') as DevLockDoc;
    const shipped = tree();
    const docs = docsSite();
    const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
    const run = (over: { root?: DevLockDoc; files?: Array<[string, string]>; docs?: Partial<DocsSite>; dockerfile?: string }): string[] =>
      domPackagesPremise({ root: over.root ?? root, files: over.files ?? shipped, docs: { ...docs, ...over.docs }, dockerfile: over.dockerfile ?? dockerfile });
    expect(run({})).toEqual([]);
    const webUi = root.importers!['packages/web-ui'] as { dependencies?: Record<string, { version: string }>; devDependencies?: Record<string, { version: string }> };
    const linkedom = webUi.devDependencies?.linkedom;
    expect(linkedom).toBeDefined();
    // linkedom moved from the web UI's dev dependencies into its dependencies.
    const moved = { ...root, importers: { ...root.importers, 'packages/web-ui': { ...webUi, dependencies: { ...webUi.dependencies, linkedom: linkedom! } } } } as DevLockDoc;
    expect(run({ root: moved }).some((p) => p.startsWith('packages/web-ui > linkedom > '))).toBe(true);
    // A dev dependency of the web UI that brings domutils under another name, imported by its shipped source.
    const wrapper = { ...root, importers: { ...root.importers, 'packages/web-ui': { ...webUi, devDependencies: { ...webUi.devDependencies, 'html-wrap': { version: '1.0.0' } } } }, snapshots: { ...root.snapshots, 'html-wrap@1.0.0': { dependencies: { linkedom: linkedom!.version } } } } as DevLockDoc;
    const importer: [string, string] = ['packages/web-ui/src/lib/wrap.ts', "import wrap from 'html-wrap';"];
    expect(run({ root: wrapper })).toEqual([]);
    expect(run({ root: wrapper, files: [...shipped, importer] }).some((p) => p.includes('html-wrap > linkedom'))).toBe(true);
    // A shipped import, and the docs site turning into something served.
    expect(run({ files: [...shipped, ['src/core/a.ts', "import { selectAll } from 'css-select';"]] })).toEqual(['src/core/a.ts: imports css-select']);
    expect(run({ docs: { config: `${docs.config}\nexport const x = { adapter: node() };` } })).toEqual(['docs/astro.config.mjs: an adapter']);
    expect(run({ docs: { config: `${docs.config}\nexport const y = { output: 'server' };` } })).toEqual(['docs/astro.config.mjs: a non-static output']);
    expect(run({ docs: { manifest: { dependencies: { '@astrojs/node': '9.0.0' } } } })).toEqual(['docs/package.json: an SSR adapter']);
    expect(run({ docs: { functions: true } })).toEqual(['docs: Pages Functions']);
    expect(run({ docs: { rootFiles: [...docs.rootFiles, 'docs/dist/'] } })).toEqual(['package.json files: docs']);
    expect(run({ docs: { dockerignore: docs.dockerignore.replace(/^docs\/?$/m, '') } })).toEqual(['.dockerignore: docs/ not ignored']);
    // The image taking a store from the web UI build, or the deps stage installing everything.
    expect(dockerfile).toContain(WEB_UI_LINKS);
    expect(run({ dockerfile: `${dockerfile}\nCOPY --from=build-webui /app/node_modules/ /app/node_modules/` })).toEqual(['Dockerfile: COPY --from=build-webui /app/node_modules/ /app/node_modules/']);
    expect(run({ dockerfile: dockerfile.replace(WEB_UI_LINKS, 'COPY --from=build-webui /app/node_modules/.pnpm/ /node_modules/.pnpm/') })).toHaveLength(1);
    expect(run({ dockerfile: dockerfile.replace(/(pnpm install --frozen-lockfile) --prod/, '$1') })).toContain('Dockerfile: the deps stage does not install production dependencies only');
    // A broad copy from a stage that installs dev dependencies, whatever it names.
    expect(run({ dockerfile: `${dockerfile}\nCOPY --from=build-engine /app/ /app/engine/` })).toEqual(['Dockerfile: COPY --from=build-engine /app/ /app/engine/']);
    expect(run({ dockerfile: `${dockerfile}\nCOPY --from=build-webui /app/packages/ /app/packages/` })).toEqual(['Dockerfile: COPY --from=build-webui /app/packages/ /app/packages/']);
    expect(run({ dockerfile: `${dockerfile}\nADD --from=build-webui /app/ /app/` })).toHaveLength(1);
    expect(run({ dockerfile: `${dockerfile}\nRUN --mount=type=bind,from=build-webui,source=/app,target=/b cp -r /b/node_modules /app/` })).toHaveLength(1);
    // A commented install does not stand in for a real one, and a second install without --prod counts.
    expect(run({ dockerfile: dockerfile.replace(/pnpm install --frozen-lockfile --prod/, '# pnpm install --frozen-lockfile --prod\n    true') })).toContain('Dockerfile: the deps stage does not install production dependencies only');
    const depsAt = dockerfile.indexOf(' AS deps');
    expect(depsAt).toBeGreaterThan(0);
    const secondInstall = `${dockerfile.slice(0, dockerfile.indexOf('\n', depsAt) + 1)}RUN pnpm install --frozen-lockfile\n${dockerfile.slice(dockerfile.indexOf('\n', depsAt) + 1)}`;
    expect(run({ dockerfile: secondInstall })).toContain('Dockerfile: the deps stage does not install production dependencies only');
    // A root dev dependency the web UI's shipped source imports is walked as well.
    const rootDev = { ...root, importers: { ...root.importers, '.': { ...root.importers!['.'], devDependencies: { ...root.importers!['.']!.devDependencies, 'html-wrap': { version: '1.0.0' } } } }, snapshots: { ...root.snapshots, 'html-wrap@1.0.0': { dependencies: { linkedom: linkedom!.version } } } } as DevLockDoc;
    expect(run({ root: rootDev })).toEqual([]);
    expect(run({ root: rootDev, files: [...shipped, importer] }).some((p) => p.includes('html-wrap > linkedom'))).toBe(true);
  });

  it('the walk reaches the web-ui source and its svelte config', () => {
    const paths = tree().map(([p]) => p);
    expect(paths).toContain('packages/web-ui/svelte.config.js');
    // .cjs modules are read too (the package's postinstall is one).
    expect(paths).toContain('scripts/postinstall.cjs');
    expect(paths.some((p) => p.startsWith('packages/web-ui/src/') && p.endsWith('.svelte'))).toBe(true);
  });
});
