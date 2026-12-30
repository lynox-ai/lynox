/**
 * The build as the compiler sees it, for the scans that take stock of who reaches a module: the
 * build's own file list (tsconfig.json through the compiler's config parser), every module
 * reference with the file it resolves to, and identifiers by the symbol they name, aliases
 * followed. Binder and module resolution only: no body is type checked, except where a property
 * name a scan watches has to be resolved through its object.
 *
 * It only ever adds refusals to the word scans beside it (`contract-proof.test.ts`,
 * `bulk-shopify.test.ts`); those stay as they are.
 *
 * The rules, each named by the case it holds:
 * - census: under src only `.ts` (`.d.ts` included), `.json` other than a package.json, and `.md`.
 * - a specifier starting with `#`, naming the package itself, carrying a URL scheme (`node:` only
 *   for a builtin) or a `%` is refused before it is resolved.
 * - a relative or absolute specifier must resolve to a `.ts` source file of the build under src
 *   (fail closed); the one exception is `src/index.ts` loading `../package.json`, once.
 * - `createRequire` (and Node's module taken whole) may stand only as the callee of a call that is
 *   by itself the initializer of a `const` declaring one name; that name is then a loader, and a
 *   loader (or the global `require`) may stand only as the callee of a call. Every other position
 *   of the factory, its call or its result is an escape. A call through a loader with a written
 *   path is a load, resolved as Node's require resolves it (CommonJS, JSON included).
 * - names taken from a module: a named import or export by its names, `const { a, b: c } = await
 *   import(p)` by the names of its pattern, everything else (a namespace, a default, `export *`,
 *   a load, a dynamic import of another shape) as the whole module.
 */
import ts from 'typescript';
import { builtinModules } from 'node:module';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';

/** What the view reads the tree through: the disk, or virtual files under src over the disk. */
export interface ViewHost {
  readonly root: string;
  readonly useCaseSensitiveFileNames: boolean;
  fileExists(path: string): boolean;
  readFile(path: string): string | undefined;
  directoryExists(path: string): boolean;
  getDirectories(path: string): string[];
  realpath(path: string): string;
  readDirectory(rootDir: string, extensions: readonly string[], excludes: readonly string[] | undefined, includes: readonly string[], depth?: number): string[];
  /** Every file under src, any extension, absolute. */
  srcEntries(): string[];
}

const slash = (p: string): string => p.split(sep).join('/');
const under = (dir: string, p: string): boolean => p === dir || p.startsWith(`${dir}/`);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [slash(p)];
  });
}

export function diskHost(root: string): ViewHost {
  const sys = ts.sys;
  return {
    root: slash(root),
    useCaseSensitiveFileNames: sys.useCaseSensitiveFileNames,
    fileExists: (p) => sys.fileExists(p),
    readFile: (p) => sys.readFile(p),
    directoryExists: (p) => sys.directoryExists(p),
    getDirectories: (p) => sys.getDirectories(p),
    realpath: (p) => (sys.realpath === undefined ? p : sys.realpath(p)),
    readDirectory: (d, ext, excl, incl, depth) => sys.readDirectory(d, ext, excl, incl, depth),
    srcEntries: () => walk(join(root, 'src')),
  };
}

type Entries = { files: readonly string[]; directories: readonly string[] };
type MatchFiles = (path: string, extensions: readonly string[] | undefined, excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined, useCaseSensitiveFileNames: boolean, currentDirectory: string, depth: number | undefined,
  getFileSystemEntries: (path: string) => Entries, realpath: (path: string) => string) => string[];

/** The compiler's own matcher behind `ts.sys.readDirectory`, so a virtual tree is matched against
 *  the include and exclude of tsconfig.json exactly as the disk is. Internal to TypeScript: the
 *  controls compare it against `ts.sys.readDirectory` on the real tree. */
export function matchFiles(): MatchFiles {
  const internal: unknown = Reflect.get(ts, 'matchFiles');
  if (typeof internal !== 'function') throw new Error('typescript no longer carries matchFiles');
  return internal as MatchFiles;
}

export function diskEntries(path: string): Entries {
  const files: string[] = [];
  const directories: string[] = [];
  let names: string[];
  try { names = readdirSync(path); } catch { return { files, directories }; }
  for (const name of names) {
    try {
      const s = statSync(join(path, name));
      if (s.isFile()) files.push(name);
      else if (s.isDirectory()) directories.push(name);
    } catch { /* a dangling link is no entry */ }
  }
  return { files, directories };
}

/** The real repo outside src (tsconfig.json, package.json, node_modules) with `files` as the
 *  whole of src. Keys are paths relative to the repo root, `src/...`. */
export function overlayHost(root: string, files: Readonly<Record<string, string>>): ViewHost {
  const disk = diskHost(root);
  const r = slash(root);
  const src = `${r}/src`;
  const map = new Map(Object.entries(files).map(([k, v]) => [`${r}/${k}`, v]));
  for (const k of map.keys()) if (!under(src, k)) throw new Error(`a virtual file lies outside src: ${k}`);
  const entries = (path: string): Entries => {
    const p = slash(path).replace(/\/$/, '');
    if (!under(src, p)) return diskEntries(p);
    const f = new Set<string>();
    const d = new Set<string>();
    for (const k of map.keys()) {
      if (!k.startsWith(`${p}/`)) continue;
      const rest = k.slice(p.length + 1);
      const i = rest.indexOf('/');
      if (i < 0) f.add(rest); else d.add(rest.slice(0, i));
    }
    return { files: [...f], directories: [...d] };
  };
  const match = matchFiles();
  return {
    root: r,
    useCaseSensitiveFileNames: true,
    fileExists: (p) => (under(src, slash(p)) ? map.has(slash(p)) : disk.fileExists(p)),
    readFile: (p) => (under(src, slash(p)) ? map.get(slash(p)) : disk.readFile(p)),
    directoryExists: (p) => (under(src, slash(p)) ? slash(p) === src || [...map.keys()].some((k) => k.startsWith(`${slash(p)}/`)) : disk.directoryExists(p)),
    getDirectories: (p) => (under(src, slash(p)) ? [...entries(p).directories] : disk.getDirectories(p)),
    realpath: (p) => (under(src, slash(p)) ? slash(p) : disk.realpath(p)),
    readDirectory: (d, ext, excl, incl, depth) => match(d, ext, excl, incl, true, r, depth, entries, (p) => p),
    srcEntries: () => [...map.keys()],
  };
}

/** A module reference as written, and what it reaches. */
export interface Reference {
  readonly file: string;
  readonly kind: 'import' | 'export' | 'import-equals' | 'dynamic' | 'load' | 'import-type';
  /** The path written, or null when it is computed. */
  readonly spec: string | null;
  readonly typeOnly: boolean;
  /** The names taken; null for the whole module. */
  readonly names: readonly string[] | null;
  /** The file it resolves to, by real path; null when it resolves to none or was refused. */
  readonly target: string | null;
}

export interface Finding { readonly file: string; readonly reason: string }

export interface Watched { readonly owner: string; readonly name: string }

export interface View {
  readonly root: string;
  readonly src: string;
  readonly configErrors: readonly string[];
  /** The build's source files under src, relative to src, sorted. */
  readonly files: readonly string[];
  readonly references: readonly Reference[];
  /** Census, specifier, resolution and loader refusals. */
  readonly findings: readonly Finding[];
  /** Loads and dynamic imports whose path is not written out, per file. */
  readonly unwritten: Readonly<Record<string, number>>;
  /** The named exception taken, with how often. */
  readonly exceptions: ReadonlyArray<{ file: string; spec: string; target: string }>;
  /** The bare package names the build's references name, builtins left out, with the files naming each. */
  readonly packages: Readonly<Record<string, readonly string[]>>;
  /** Per watched `owner#name`: value positions naming it, per file. */
  readonly counts: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Per watched `owner#name`: `new` expressions building it, per file. */
  readonly builds: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Per watched `owner#name`: type queries on it (`typeof X`, `typeof import(m).X`, `typeof import(m)`), per file. */
  readonly typeQueries: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** For C-blind: where `createRequire` of Node's module is declared (file#name). */
  readonly createRequireDeclaredIn: readonly string[];
  /** The module a written specifier from a src file resolves to, ESM mode. */
  resolveFrom(fromRel: string, spec: string): string | null;
  /** Per owner (relative to src): the names taken from it, or `<the whole module>`, with the files. */
  taking(owner: string, names: readonly string[]): Record<string, string[]>;
}

export const WHOLE = '<the whole module>';

const REFUSED_EXT = ['.js', '.mjs', '.cjs', '.mts', '.cts', '.tsx', '.jsx'];
const ALLOWED_EXT = ['.ts', '.json', '.md'];

/** One parsed lib or package file serves every view: the fixtures build many small programs. */
const shared = new Map<string, ts.SourceFile>();

const isBuiltin = (name: string): boolean => builtinModules.includes(name);
const packageName = (spec: string): string => {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? spec);
};
const isRelative = (spec: string): boolean => spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');

export function buildView(vh: ViewHost, watch: readonly Watched[]): View {
  const root = vh.root;
  const src = `${root}/src`;
  const tests = `${root}/tests`;
  const configPath = `${root}/tsconfig.json`;
  const configErrors: string[] = [];
  const flat = (d: ts.Diagnostic): string => ts.flattenDiagnosticMessageText(d.messageText, '\n');
  const configText = vh.readFile(configPath);
  if (configText === undefined) throw new Error(`no ${configPath}`);
  const json = ts.parseConfigFileTextToJson(configPath, configText);
  if (json.error !== undefined) configErrors.push(flat(json.error));
  const parsed = ts.parseJsonConfigFileContent(json.config, {
    useCaseSensitiveFileNames: vh.useCaseSensitiveFileNames,
    readDirectory: (d, ext, excl, incl, depth) => vh.readDirectory(d, ext, excl, incl, depth),
    fileExists: (p) => vh.fileExists(p),
    readFile: (p) => vh.readFile(p),
  }, root, undefined, configPath);
  configErrors.push(...parsed.errors.map(flat));
  const options = parsed.options;
  const pkgText = vh.readFile(`${root}/package.json`);
  const pkgJson: unknown = pkgText === undefined ? undefined : JSON.parse(pkgText);
  const ownName = typeof pkgJson === 'object' && pkgJson !== null && 'name' in pkgJson && typeof pkgJson.name === 'string' ? pkgJson.name : null;
  if (ownName === null) throw new Error('package.json names no package');

  const base = ts.createCompilerHost(options, true);
  const host: ts.CompilerHost = {
    ...base,
    getCurrentDirectory: () => root,
    fileExists: (p) => vh.fileExists(p),
    readFile: (p) => vh.readFile(p),
    directoryExists: (p) => vh.directoryExists(p),
    getDirectories: (p) => vh.getDirectories(p),
    realpath: (p) => vh.realpath(p),
    getSourceFile: (fileName, version) => {
      const own = under(src, slash(fileName));
      const key = `${fileName}\0${JSON.stringify(version)}`;
      const hit = own ? undefined : shared.get(key);
      if (hit !== undefined) return hit;
      const text = vh.readFile(fileName);
      if (text === undefined) return undefined;
      const sf = ts.createSourceFile(fileName, text, version, true);
      if (!own) shared.set(key, sf);
      return sf;
    },
  };
  const program = ts.createProgram({ rootNames: parsed.fileNames, options, host });
  const checker = program.getTypeChecker();
  const real = (p: string): string => slash(vh.realpath(p));
  const rel = (p: string): string => posix.relative(src, slash(p));

  const sources = program.getSourceFiles().filter((sf) => under(src, slash(sf.fileName)) && !sf.isDeclarationFile);
  const files = sources.map((sf) => rel(sf.fileName)).sort();
  const fileSet = new Set(sources.map((sf) => real(sf.fileName)));
  const findings: Finding[] = [];
  const refuse = (file: string, reason: string): void => { findings.push({ file, reason }); };

  // Census: by extension, not by membership of the program.
  for (const p of vh.srcEntries()) {
    const name = posix.basename(p);
    const ext = REFUSED_EXT.find((e) => name.endsWith(e)) ?? (ALLOWED_EXT.some((e) => name.endsWith(e)) ? null : posix.extname(name) || name);
    if (name === 'package.json') refuse(rel(p), 'census: package.json');
    else if (ext !== null) refuse(rel(p), `census: ${ext}`);
  }

  /** Locals that stand for a watched export: `const { a } = await import(p)` (any export), `const x = y` (y watched). */
  const bound = new Map<ts.Symbol, ts.Symbol>();
  const resolveFollow = (s: ts.Symbol | undefined, depth = 0): ts.Symbol | undefined => {
    if (s === undefined || depth > 8) return s;
    let cur = s;
    if ((cur.flags & ts.SymbolFlags.Alias) !== 0) cur = checker.getAliasedSymbol(cur);
    const d = cur.valueDeclaration;
    if (d !== undefined && ts.isShorthandPropertyAssignment(d)) {
      const v = checker.getShorthandAssignmentValueSymbol(d);
      if (v !== undefined && v !== cur) return resolveFollow(v, depth + 1);
    }
    return bound.get(cur) ?? cur;
  };

  const moduleSymbolOf = (absPath: string): ts.Symbol | undefined => {
    const sf = program.getSourceFile(absPath);
    return sf === undefined ? undefined : checker.getSymbolAtLocation(sf);
  };
  const exportOf = (moduleSym: ts.Symbol | undefined, name: string): ts.Symbol | undefined => {
    if (moduleSym === undefined) return undefined;
    const e = checker.getExportsOfModule(moduleSym).find((x) => x.name === name);
    return e === undefined ? undefined : resolveFollow(e);
  };

  // Node's module: the ambient modules, what their `export =` stands for, and createRequire in them.
  const nodeModules = checker.getAmbientModules().filter((m) => m.name === '"module"' || m.name === '"node:module"');
  const moduleSyms = new Set<ts.Symbol>();
  const createRequires = new Set<ts.Symbol>();
  for (const m of nodeModules) {
    moduleSyms.add(m);
    const eq = m.exports?.get(ts.InternalSymbolName.ExportEquals);
    const target = resolveFollow(eq);
    if (target !== undefined) moduleSyms.add(target);
    const cr = exportOf(m, 'createRequire');
    if (cr !== undefined) createRequires.add(cr);
  }
  // A namespace import of an `export =` module is a fresh symbol over the same declarations.
  const moduleDecls = new Set([...moduleSyms].flatMap((m) => m.declarations ?? []));
  const isNodeModule = (s: ts.Symbol): boolean => moduleSyms.has(s) || (s.declarations ?? []).some((d) => moduleDecls.has(d));
  const createRequireDeclaredIn = [...createRequires].flatMap((s) => (s.declarations ?? []).map((d) => `${slash(d.getSourceFile().fileName)}#${s.name}`));
  const isGlobalRequire = (s: ts.Symbol): boolean => s.name === 'require' && (s.flags & ts.SymbolFlags.Variable) !== 0
    && (s.declarations ?? []).some((d) => d.getSourceFile().isDeclarationFile && /\/@types\/node\//.test(slash(d.getSourceFile().fileName)));

  const targets = new Map<ts.Symbol, string>();
  const watchedNames = new Set<string>();
  const counts: Record<string, Record<string, number>> = {};
  const builds: Record<string, Record<string, number>> = {};
  const typeQueries: Record<string, Record<string, number>> = {};
  for (const w of watch) {
    const key = `${w.owner}#${w.name}`;
    const t = exportOf(moduleSymbolOf(`${src}/${w.owner}`), w.name);
    if (t === undefined) throw new Error(`${key} is not an export the view resolves`);
    targets.set(t, key);
    watchedNames.add(w.name);
    counts[key] = {};
    builds[key] = {};
    typeQueries[key] = {};
  }
  const bump = (table: Record<string, Record<string, number>>, key: string, file: string): void => {
    const t = table[key];
    if (t !== undefined) t[file] = (t[file] ?? 0) + 1;
  };

  const cache = ts.createModuleResolutionCache(root, (f) => f, options);
  const loaderOptions: ts.CompilerOptions = { ...options, resolveJsonModule: true };
  const loaderCache = ts.createModuleResolutionCache(root, (f) => f, loaderOptions);
  const resolveSpec = (spec: string, from: string, mode: ts.ResolutionMode, load: boolean): string | null => {
    const r = ts.resolveModuleName(spec, from, load ? loaderOptions : options, host, load ? loaderCache : cache, undefined, mode);
    const f = r.resolvedModule?.resolvedFileName;
    return f === undefined ? null : real(f);
  };

  /** A type position: inside a type node (the expression of a class's `extends` and of an
   *  instantiation expression `X<T>` excepted), or a type-only import or export. */
  const inType = (n: ts.Node): boolean => {
    let c: ts.Node = n;
    for (let p = n.parent; p !== undefined; c = p, p = p.parent) {
      if (ts.isExpressionWithTypeArguments(p)) {
        const h = p.parent;
        if (ts.isHeritageClause(h) && h.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(h.parent) && p.expression === c) continue;
        // Outside a heritage clause and JSDoc, `X<T>` is an instantiation expression: X is a value.
        if (!ts.isHeritageClause(h) && !ts.isJSDocAugmentsTag(h) && !ts.isJSDocImplementsTag(h) && p.expression === c) continue;
        return true;
      }
      if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) return true;
      if ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isExportDeclaration(p) || ts.isImportEqualsDeclaration(p)) && p.isTypeOnly) return true;
    }
    return false;
  };
  const inTypeQuery = (n: ts.Node): boolean => {
    for (let p = n.parent; p !== undefined; p = p.parent) {
      if (ts.isTypeQueryNode(p)) return true;
    }
    return false;
  };
  /** `const x = <call>`: the call, unwrapped of nothing, as the whole initializer of a const naming one identifier. */
  const constInit = (call: ts.CallExpression): ts.VariableDeclaration | null => {
    const d = call.parent;
    return ts.isVariableDeclaration(d) && d.initializer === call && ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent)
      && (d.parent.flags & ts.NodeFlags.Const) !== 0 ? d : null;
  };
  /** An import's own binding of a name: not a use of it. */
  const importBinding = (id: ts.Identifier): boolean => {
    const p = id.parent;
    return ts.isImportSpecifier(p) || (ts.isImportClause(p) && p.name === id) || ts.isNamespaceImport(p) || (ts.isImportEqualsDeclaration(p) && p.name === id);
  };
  const seen = new Map<ts.Identifier, ts.Symbol | undefined>();
  const symbolAt = (id: ts.Identifier): ts.Symbol | undefined => {
    if (seen.has(id)) return seen.get(id);
    const s = symbolOf(id);
    seen.set(id, s);
    return s;
  };
  const symbolOf = (id: ts.Identifier): ts.Symbol | undefined => {
    const p = id.parent;
    // A member read is resolved only for a watched name: resolving it type-checks its object.
    if ((ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) && (ts.isPropertyAccessExpression(p) ? p.name : p.right) === id
      && !watchedNames.has(id.text) && id.text !== 'createRequire') return undefined;
    if (ts.isShorthandPropertyAssignment(p) && p.name === id) return resolveFollow(checker.getShorthandAssignmentValueSymbol(p));
    return resolveFollow(checker.getSymbolAtLocation(id));
  };

  // The locals of `const { a, b: c } = await import(p)`, bound to what they take.
  const pattern = (call: ts.CallExpression): ts.ObjectBindingPattern | null => {
    const aw = call.parent;
    const d = ts.isAwaitExpression(aw) ? aw.parent : undefined;
    if (d === undefined || !ts.isVariableDeclaration(d) || d.initializer !== aw || !ts.isObjectBindingPattern(d.name)) return null;
    const ok = d.name.elements.every((e) => e.dotDotDotToken === undefined && ts.isIdentifier(e.name)
      && (e.propertyName === undefined || ts.isIdentifier(e.propertyName) || ts.isStringLiteral(e.propertyName)));
    return ok ? d.name : null;
  };
  const patternNames = (p: ts.ObjectBindingPattern): string[] => p.elements.map((e) => {
    const k = e.propertyName ?? e.name;
    return ts.isIdentifier(k) || ts.isStringLiteral(k) ? k.text : '';
  });


  // Pass 0: the locals of every `const { a, b: c } = await import(p)`, bound to the exports they take,
  // before any identifier is resolved.
  for (const sf of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const p = pattern(n);
        const arg = n.arguments[0];
        const spec = p !== null && arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : null;
        const target = spec === null || spec === 'module' || spec === 'node:module' ? null
          : resolveSpec(spec, sf.fileName, arg !== undefined && ts.isStringLiteralLike(arg) ? program.getModeForUsageLocation(sf, arg) : undefined, false);
        const mod = spec === 'module' || spec === 'node:module' ? nodeModules.find((m) => m.name === `"${spec}"`)
          : target === null ? undefined : moduleSymbolOf(target);
        for (const e of p === null || mod === undefined ? [] : p.elements) {
          const k = e.propertyName ?? e.name;
          const name = ts.isIdentifier(k) || ts.isStringLiteral(k) ? k.text : null;
          const local = ts.isIdentifier(e.name) ? checker.getSymbolAtLocation(e.name) : undefined;
          const exported = name === null ? undefined : exportOf(mod, name);
          if (local !== undefined && exported !== undefined) bound.set(local, exported);
        }
      }
      // `const x = y` of a watched name: x stands for it, in this file and wherever x is imported.
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined && ts.isIdentifier(n.initializer)) {
        const t = resolveFollow(checker.getSymbolAtLocation(n.initializer));
        const local = checker.getSymbolAtLocation(n.name);
        if (t !== undefined && targets.has(t) && local !== undefined) bound.set(local, t);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // Pass 1: where createRequire and Node's module stand; the loaders they make.
  const loaders = new Set<ts.Symbol>();
  for (const sf of sources) {
    const file = rel(sf.fileName);
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && !importBinding(n) && !inType(n)) {
        const s = symbolAt(n);
        const factory = s !== undefined && createRequires.has(s);
        const whole = s !== undefined && isNodeModule(s);
        if (factory || whole) {
          const at: ts.Node = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
          const call = at.parent;
          const decl = ts.isCallExpression(call) && call.expression === at ? constInit(call) : null;
          if (decl !== null && factory) {
            const l = checker.getSymbolAtLocation(decl.name);
            if (l !== undefined) loaders.add(l);
          } else {
            refuse(file, `loader escape: ${factory ? 'createRequire' : 'node:module'}`);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const references: Reference[] = [];
  const unwritten: Record<string, number> = {};
  const exceptions: Array<{ file: string; spec: string; target: string }> = [];
  const packages: Record<string, string[]> = {};

  const PLAIN_PACKAGE_PATH = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
  /** A written specifier: refused by its spelling, or resolved. */
  const judge = (file: string, sf: ts.SourceFile, spec: string, mode: ts.ResolutionMode, load: boolean): string | null => {
    if (spec.startsWith('#')) { refuse(file, 'specifier: package import (#)'); return null; }
    if (spec === ownName || spec.startsWith(`${ownName}/`)) { refuse(file, "specifier: the package's own name"); return null; }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)) {
      if (spec.startsWith('node:') && isBuiltin(spec.slice(5))) return null;
      refuse(file, 'specifier: URL scheme');
      return null;
    }
    if (spec.includes('%')) { refuse(file, 'specifier: percent escape'); return null; }
    if (!isRelative(spec)) {
      // Only the plain form passes: an optional scope, a name, and `/`-separated segments that do not
      // start with a dot. For a package without an `exports` map Node resolves the subpath as a URL,
      // where `.`/`..`, a backslash and a stripped tab or newline can walk back into the build's own
      // files; an allowlist by spelling holds every such form, not only the ones a round named.
      if (!PLAIN_PACKAGE_PATH.test(spec)) { refuse(file, `specifier: package path not in the plain form: ${JSON.stringify(spec)}`); return null; }
      if (!isBuiltin(spec)) (packages[packageName(spec)] ??= []).push(file);
      return resolveSpec(spec, sf.fileName, mode, load);
    }
    const target = resolveSpec(spec, sf.fileName, mode, load);
    if (target !== null && fileSet.has(target) && target.endsWith('.ts') && !target.endsWith('.d.ts')) return target;
    const lexical = target ?? slash(resolve(dirname(sf.fileName), spec));
    if (under(tests, lexical)) { refuse(file, `reaches into tests: ${spec}`); return null; }
    if (load && file === 'index.ts' && spec === '../package.json' && target === real(`${root}/package.json`)
      && !exceptions.some((e) => e.file === file && e.spec === spec)) {
      exceptions.push({ file, spec, target });
      return target;
    }
    refuse(file, `resolves to no source file of the build: ${spec}`);
    return null;
  };

  const ownerKey = (target: string | null): string | null => (target !== null && under(src, target) ? rel(target) : null);

  // Pass 2: references, loads, escapes of a loader, and the watched names.
  for (const sf of sources) {
    const file = rel(sf.fileName);
    const add = (kind: Reference['kind'], specNode: ts.Expression | undefined, typeOnly: boolean, names: readonly string[] | null, load = false): void => {
      const lit = specNode !== undefined && ts.isStringLiteralLike(specNode) ? specNode : null;
      if (lit === null) {
        unwritten[file] = (unwritten[file] ?? 0) + 1;
        references.push({ file, kind, spec: null, typeOnly, names, target: null });
        return;
      }
      const spec = lit.text;
      const mode = load ? ts.ModuleKind.CommonJS : program.getModeForUsageLocation(sf, lit);
      const target = judge(file, sf, spec, mode, load);
      references.push({ file, kind, spec, typeOnly, names, target });
      // Node's module may be imported only for `createRequire`, by name.
      if (spec === 'module' || spec === 'node:module') {
        const onlyFactory = kind === 'import' && names !== null && names.length > 0 && ts.isImportDeclaration(lit.parent)
          && lit.parent.importClause?.name === undefined
          && lit.parent.importClause?.namedBindings !== undefined && ts.isNamedImports(lit.parent.importClause.namedBindings)
          && lit.parent.importClause.namedBindings.elements.every((e) => {
            const s = resolveFollow(checker.getSymbolAtLocation(e.name));
            return s !== undefined && createRequires.has(s);
          });
        if (!typeOnly && !onlyFactory) refuse(file, 'node:module taken other than createRequire');
      }
    };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) {
        const c = n.importClause;
        let names: string[] | null = [];
        if (c !== undefined) {
          const b = c.namedBindings;
          if (c.name !== undefined || (b !== undefined && ts.isNamespaceImport(b))) names = null;
          else if (b !== undefined) names = b.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text);
        }
        add('import', n.moduleSpecifier, c?.isTypeOnly === true, names);
      } else if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined) {
        const names = n.exportClause !== undefined && ts.isNamedExports(n.exportClause)
          ? n.exportClause.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text) : null;
        add('export', n.moduleSpecifier, n.isTypeOnly, names);
      } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
        add('import-equals', n.moduleReference.expression, n.isTypeOnly, null);
      } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
        add('import-type', n.argument.literal, true, null);
        const target = references[references.length - 1]?.target ?? null;
        const owner = ownerKey(target);
        if (n.isTypeOf && owner !== null) {
          // `typeof import(m)` hands out every export's type, a class's constructor among them.
          let first: ts.EntityName | undefined = n.qualifier;
          while (first !== undefined && ts.isQualifiedName(first)) first = first.left;
          for (const [, key] of targets) {
            if (!key.startsWith(`${owner}#`)) continue;
            if (first === undefined || `${owner}#${first.text}` === key) bump(typeQueries, key, file);
          }
        }
      } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const p = pattern(n);
        add('dynamic', n.arguments[0], false, p === null ? null : patternNames(p));
      }
      if (ts.isIdentifier(n) && !importBinding(n)) {
        const typed = inType(n);
        const s = symbolAt(n);
        if (s !== undefined) {
          const key = targets.get(s);
          if (key !== undefined) {
            if (!typed && !(ts.isExportSpecifier(n.parent) && n.parent.propertyName === n)) bump(counts, key, file);
            if (typed && inTypeQuery(n)) bump(typeQueries, key, file);
            const at: ts.Node = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
            if (!typed && ts.isNewExpression(at.parent) && at.parent.expression === at) bump(builds, key, file);
          }
          if (!typed && (loaders.has(s) || isGlobalRequire(s)) && !(ts.isVariableDeclaration(n.parent) && n.parent.name === n)) {
            const call = n.parent;
            if (ts.isCallExpression(call) && call.expression === n) add('load', call.arguments[0], false, null, true);
            else refuse(file, `loader escape: ${loaders.has(s) ? 'loader' : 'require'}`);
          }
        }
      }
      if ((ts.isImportSpecifier(n) && !n.isTypeOnly && !n.parent.parent.isTypeOnly) || (ts.isImportClause(n) && !n.isTypeOnly && n.name !== undefined)) {
        // The import's own binding, named or default, names the export once.
        const name = n.name;
        const s = name === undefined ? undefined : resolveFollow(checker.getSymbolAtLocation(name));
        const key = s === undefined ? undefined : targets.get(s);
        if (key !== undefined) bump(counts, key, file);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const taking = (owner: string, names: readonly string[]): Record<string, string[]> => {
    const ownerPath = real(`${src}/${owner}`);
    const out: Record<string, string[]> = {};
    for (const r of references) {
      if (r.target !== ownerPath || r.typeOnly) continue;
      const taken = r.names === null ? [WHOLE] : r.names.filter((n) => names.includes(n));
      for (const n of taken) (out[n] ??= []).push(r.file);
    }
    for (const list of Object.values(out)) list.sort();
    return out;
  };

  return {
    root, src, configErrors, files, references, findings, unwritten, exceptions,
    packages, counts, builds, typeQueries, createRequireDeclaredIn,
    resolveFrom: (fromRel, spec) => resolveSpec(spec, `${src}/${fromRel}`, ts.ModuleKind.ESNext, false),
    taking,
  };
}

/** The repo root, from a file under it. */
export function repoRoot(fromDir: string): string {
  let d = slash(fromDir);
  while (!ts.sys.fileExists(`${d}/tsconfig.json`) || !ts.sys.fileExists(`${d}/package.json`)) {
    const up = posix.dirname(d);
    if (up === d) throw new Error(`no repo root above ${fromDir}`);
    d = up;
  }
  return d;
}

/** Findings grouped per file, reasons sorted: the form the rows compare. */
export function byFile(findings: readonly Finding[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const f of findings) (out[f.file] ??= []).push(f.reason);
  for (const list of Object.values(out)) list.sort();
  return out;
}

/** Every `.ts` file under src other than a test or a declaration, relative to src, sorted. */
export function sourceTsOnDisk(root: string): string[] {
  const src = `${slash(root)}/src`;
  return walk(src).filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')).map((p) => slash(relative(src, p))).sort();
}

/** Every file whose count differs from its pin, either way. */
export function pinDiff(label: string, actual: Readonly<Record<string, number>>, pinned: Readonly<Record<string, number>>): Finding[] {
  const out: Finding[] = [];
  for (const file of new Set([...Object.keys(actual), ...Object.keys(pinned)])) {
    const a = actual[file] ?? 0;
    const p = pinned[file] ?? 0;
    if (a !== p) out.push({ file, reason: `${label}: ${String(a)}, pinned ${String(p)}` });
  }
  return out;
}

/** Per name, every file whose number of entries differs from its pin, either way. */
export function listDiff(label: string, actual: Readonly<Record<string, readonly string[]>>, pinned: Readonly<Record<string, readonly string[]>>): Finding[] {
  const tally = (list: readonly string[] | undefined): Record<string, number> => {
    const t: Record<string, number> = {};
    for (const f of list ?? []) t[f] = (t[f] ?? 0) + 1;
    return t;
  };
  return [...new Set([...Object.keys(actual), ...Object.keys(pinned)])].sort()
    .flatMap((name) => pinDiff(`${label} ${name}`, tally(actual[name]), tally(pinned[name])));
}

/**
 * The owners as small stand-ins, for rows that need a tree: the six issuers, the workflow issuer's
 * decider, the ledger, the catalog grant and the one caller each is allowed, and the entry point's
 * load of its package.json. Each name is used as often as in the real tree, so the real tree's
 * pinned counts hold here too. The rows add or replace files on top.
 */
export const FIXTURE_BASE: Readonly<Record<string, string>> = {
  'src/tools/contract-proof.ts': [
    'export function issueWorkflowBrand(c: object, id: string): object { return { c, id }; }',
    'export function issueApprovedRunBrand(c: object, id: string): object { return { c, id }; }',
    'export function issueEngineReadBrand(c: object, id: string): object { return { c, id }; }',
    'export function issueCatalogReadBrand(c: object, id: string): object { return { c, id }; }',
    'export function issueWebhookSubscriptionBrand(c: object): object { return { c }; }',
    'export function inheritBrand(from: object, to: object): void { void from; void to; }',
  ].join('\n'),
  'src/core/saved-workflow-runner.ts': [
    "import { issueWorkflowBrand } from '../tools/contract-proof.js';",
    'export function grantDecider(engine: unknown, origin: string): object { void engine; return issueWorkflowBrand({}, origin); }',
    'export async function runGuardedSavedWorkflow(id: string): Promise<object> { return grantDecider(null, id); }',
  ].join('\n'),
  'src/core/bulk-ledger.ts': [
    "import { issueApprovedRunBrand, issueEngineReadBrand } from '../tools/contract-proof.js';",
    'export class BulkLedger {',
    '  constructor(readonly db: unknown, readonly mirror: unknown) {}',
    "  approved(): object { return issueApprovedRunBrand({}, 'run'); }",
    "  reads(): object { return issueEngineReadBrand({}, 'run'); }",
    '}',
    'export function externalHostOf(url: string): string { return url; }',
  ].join('\n'),
  'src/tools/permission-guard.ts': [
    "import { issueCatalogReadBrand, issueWebhookSubscriptionBrand, inheritBrand } from './contract-proof.js';",
    'export function withShopifyWebhookSubscription(host: string): object { return issueWebhookSubscriptionBrand({ host }); }',
    "export function withShopifyCatalogRead(host: string, after: number): object { const c = issueCatalogReadBrand({ host, after }, 'catalog'); inheritBrand(c, {}); return c; }",
    'export function carry(from: object, to: object): object { inheritBrand(from, to); return to; }',
  ].join('\n'),
  'src/core/engine.ts': [
    "import { BulkLedger } from './bulk-ledger.js';",
    'export const ledger = new BulkLedger(null, null);',
  ].join('\n'),
  'src/core/shop-catalog-terms.ts': [
    "import { withShopifyCatalogRead } from '../tools/permission-guard.js';",
    'export const catalogPageReader = (host: string): object => withShopifyCatalogRead(host, 0);',
  ].join('\n'),
  'src/index.ts': [
    "import { createRequire } from 'node:module';",
    'const require = createRequire(import.meta.url);',
    "export const pkg = require('../package.json') as { version: string };",
  ].join('\n'),
};

/** A view of FIXTURE_BASE with `files` on top. */
export function fixtureView(root: string, files: Readonly<Record<string, string>>, watch: readonly Watched[]): View {
  return buildView(overlayHost(root, { ...FIXTURE_BASE, ...files }), watch);
}
