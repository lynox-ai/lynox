import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { brandOf, followsReviewedRules, inheritBrand, issueEngineReadBrand } from './contract-proof.js';
import { contractGrants, isDangerous, withListQuery, withShopifyApply, withShopifyCatalogRead, withShopifyRead, type ListQueryConstraints, type ShopifyApplyPhase, type ShopifyReadPhase } from './permission-guard.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { acceptedWorkflowContract, approvedRunContract, engineReadContract } from '../../tests/helpers/contract-brands.js';
import { FIXTURE_BASE, WHOLE, buildView, byFile, diskEntries, diskHost, fixtureView, listDiff, matchFiles, pinDiff, sourceTsOnDisk, type Finding, type View, type Watched } from '../../tests/helpers/compiler-view.js';

// A grant that rests on a person's acceptance or on the engine's own reads asks for a brand the
// engine put on the contract object, never for what the contract's `origin` field says.

const HOST = 'my-store.myshopify.com';
const SHOP: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
  hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
};
const LIST: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
  hostPatterns: ['shop.example.com'], pathPatterns: ['/wp-json/wc/v3/products'], paramConstraints: {},
};
const QUERY: ListQueryConstraints = { per_page: { enum: ['50'] }, page: { regex: '[1-9][0-9]{0,2}' } };
const READ: ShopifyReadPhase = { phase: 'list', afterId: 0, filters: {} };
const P1 = 'gid://shopify/Product/101';
const APPLY: ShopifyApplyPhase = { form: 'shopify_product', reads: [P1], writes: [{ form: 'shopify_product', gid: P1, after: { title: 'Neu' } }] };
const SHOPIFY_REFUSAL = /a Shopify read is only granted by a reviewed contract/;
const LIST_REFUSAL = /a list read is only granted by a reviewed contract/;

describe('withShopifyRead: a run\'s reads, on a run\'s contract only', () => {
  it('grants on a run\'s read contract and on an approved run\'s contract', () => {
    expect(() => withShopifyRead(engineReadContract(SHOP), HOST, READ)).not.toThrow();
    expect(() => withShopifyRead(approvedRunContract(SHOP), HOST, READ)).not.toThrow();
  });

  it('refuses a contract that carries no brand, though its field says reviewed', () => {
    expect(() => withShopifyRead(SHOP, HOST, READ)).toThrow(SHOPIFY_REFUSAL);
  });

  it('refuses the catalog\'s contract for a phase that is not the catalog\'s', () => {
    const catalog = withShopifyCatalogRead(HOST, 0);
    expect(brandOf(catalog)?.kind).toBe('catalog_read');
    expect(() => withShopifyRead(catalog, HOST, READ)).toThrow(SHOPIFY_REFUSAL);
  });

  it('refuses an accepted workflow\'s contract: it grants requests, not a run\'s reads', () => {
    expect(() => withShopifyRead(acceptedWorkflowContract(SHOP), HOST, READ)).toThrow(SHOPIFY_REFUSAL);
  });
});

describe('withShopifyApply: an approved run\'s writes, for that run only', () => {
  it('grants on the contract the ledger handed out for that approved run', () => {
    expect(() => withShopifyApply(approvedRunContract(SHOP, 'run-a'), HOST, APPLY, 'run-a')).not.toThrow();
  });

  it('refuses a contract that carries no brand, though its field says reviewed', () => {
    expect(() => withShopifyApply(SHOP, HOST, APPLY, 'run-a')).toThrow(SHOPIFY_REFUSAL);
  });

  it('refuses an approved contract of another run', () => {
    expect(() => withShopifyApply(approvedRunContract(SHOP, 'run-a'), HOST, APPLY, 'run-b')).toThrow(SHOPIFY_REFUSAL);
  });

  it('refuses a run\'s read contract, which no person approved, for the same run', () => {
    expect(() => withShopifyApply(engineReadContract(SHOP, 'run-a'), HOST, APPLY, 'run-a')).toThrow(SHOPIFY_REFUSAL);
  });
});

describe('withListQuery: a list page, on a reviewed contract only', () => {
  it('grants on a run\'s read contract, an approved run\'s and an accepted workflow\'s', () => {
    for (const c of [engineReadContract(LIST), approvedRunContract(LIST), acceptedWorkflowContract(LIST)]) {
      expect(() => withListQuery(c, QUERY)).not.toThrow();
    }
  });

  it('refuses a contract that carries no brand, though its field says reviewed', () => {
    expect(() => withListQuery(LIST, QUERY)).toThrow(LIST_REFUSAL);
  });

  it('refuses the catalog\'s contract', () => {
    expect(() => withListQuery(withShopifyCatalogRead(HOST, 0), QUERY)).toThrow(LIST_REFUSAL);
  });
});

describe('contractGrants: a write rests on a person\'s acceptance', () => {
  const REPORTS: CapabilityContract = {
    version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET', 'POST', 'PUT', 'PATCH'],
    hostPatterns: ['api.example.com'], pathPatterns: ['/v1/reports'], paramConstraints: {},
  };
  const WRITES = ['POST', 'PUT', 'PATCH'];
  const call = (method: string) => ({ url: 'https://api.example.com/v1/reports', method });
  const grants = (method: string, contract: CapabilityContract): boolean => contractGrants('http_request', call(method), contract);

  it.each([
    ['an accepted workflow\'s contract', () => acceptedWorkflowContract(REPORTS)],
    ['an approved run\'s contract', () => approvedRunContract(REPORTS)],
  ])('grants a write and a read on %s', (_label, contract) => {
    for (const method of ['GET', ...WRITES]) expect(grants(method, contract()), method).toBe(true);
  });

  it.each([
    ['the same contract with nothing but its field saying reviewed', () => REPORTS],
    ['a spread copy of an accepted workflow\'s contract', () => ({ ...acceptedWorkflowContract(REPORTS) })],
    ['a spread copy of an approved run\'s contract', () => ({ ...approvedRunContract(REPORTS) })],
    ['an approved run\'s contract after JSON', () => JSON.parse(JSON.stringify(approvedRunContract(REPORTS))) as CapabilityContract],
    // Branded as a run's reads with its write verbs left in, which the ledger never does: the
    // method list would grant the write, so the brand's kind is the only thing that refuses it.
    ['a contract branded as a run\'s reads, though it lists the write', () => issueEngineReadBrand(REPORTS, 'run-w')],
  ])('refuses every write and still grants the read on %s', (_label, contract) => {
    for (const method of WRITES) expect(grants(method, contract()), method).toBe(false);
    expect(grants('GET', contract())).toBe(true);
  });

  it('refuses the write on a run\'s read contract as the ledger hands it out', () => {
    for (const method of WRITES) expect(grants(method, engineReadContract(REPORTS)), method).toBe(false);
    expect(grants('GET', engineReadContract(REPORTS))).toBe(true);
  });

  it('lifts the danger check of an unattended write for an accepted contract only', () => {
    const danger = (contract: CapabilityContract): string | null =>
      isDangerous('http_request', call('POST'), 'autonomous', undefined, undefined, contract);
    expect(danger(acceptedWorkflowContract(REPORTS))).toBeNull();
    expect(danger(approvedRunContract(REPORTS))).toBeNull();
    expect(danger(REPORTS)).toContain('write operation');
    expect(danger({ ...acceptedWorkflowContract(REPORTS) })).toContain('write operation');
  });
});

describe('a brand sits on one object', () => {
  it('is lost on a spread copy, which is then refused', () => {
    const handed = engineReadContract(SHOP);
    const copy = { ...handed };
    expect(brandOf(copy)).toBeUndefined();
    expect(() => withShopifyRead(copy, HOST, READ)).toThrow(SHOPIFY_REFUSAL);
    expect(() => withShopifyApply({ ...approvedRunContract(SHOP, 'run-a') }, HOST, APPLY, 'run-a')).toThrow(SHOPIFY_REFUSAL);
    expect(() => withListQuery({ ...engineReadContract(LIST) }, QUERY)).toThrow(LIST_REFUSAL);
  });

  it('is lost through JSON', () => {
    expect(brandOf(JSON.parse(JSON.stringify(approvedRunContract(SHOP))) as CapabilityContract)).toBeUndefined();
  });

  it('is carried onto the copy a grant mints from a branded contract', () => {
    const read = engineReadContract(SHOP, 'run-r');
    expect(brandOf(withShopifyRead(read, HOST, READ))).toEqual({ kind: 'engine_read', runId: 'run-r' });
    expect(brandOf(withListQuery(engineReadContract(LIST, 'run-l'), QUERY))).toEqual({ kind: 'engine_read', runId: 'run-l' });
    expect(brandOf(withShopifyApply(approvedRunContract(SHOP, 'run-a'), HOST, APPLY, 'run-a'))).toEqual({ kind: 'bulk', runId: 'run-a' });
  });
});

describe('a brand is carried only onto the guard\'s own copy', () => {
  it('is carried onto a frozen copy holding the very same keys and values', () => {
    const from = engineReadContract(SHOP, 'run-i');
    const to = Object.freeze({ ...from });
    inheritBrand(from, to);
    expect(brandOf(to)).toEqual({ kind: 'engine_read', runId: 'run-i' });
  });

  it('is not carried onto a copy with another frozen host list', () => {
    const from = engineReadContract(SHOP, 'run-i');
    const to = Object.freeze({ ...from, hostPatterns: Object.freeze(['evil.example']) as string[] });
    inheritBrand(from, to);
    expect(brandOf(to)).toBeUndefined();
  });

  it('is not carried onto a copy with another field', () => {
    const from = engineReadContract(SHOP, 'run-i');
    const to = Object.freeze({ ...from, origin: 'authorship' as const });
    inheritBrand(from, to);
    expect(brandOf(to)).toBeUndefined();
  });

  it('is not carried onto a copy with a key of its own', () => {
    const from = engineReadContract(SHOP, 'run-i');
    const to = Object.freeze({ ...from, targets: Object.freeze({ documents: Object.freeze(['doc-1']) as string[], calendars: Object.freeze([]) as string[] }) });
    inheritBrand(from, to);
    expect(brandOf(to)).toBeUndefined();
  });

  it('is not carried onto a copy that is not frozen', () => {
    const from = engineReadContract(SHOP, 'run-i');
    const to = { ...from };
    inheritBrand(from, to);
    expect(brandOf(to)).toBeUndefined();
  });
});

describe('a branded contract is copied as JSON-shaped data', () => {
  it('keeps a key named __proto__ as a key of its own', () => {
    const parsed = JSON.parse('{"version":1,"origin":"reviewed","grantedTools":[],"httpMethods":["GET"],"hostPatterns":["h.example"],"pathPatterns":[],"paramConstraints":{"__proto__":{"enum":["x"]}}}') as CapabilityContract;
    const branded = issueEngineReadBrand(parsed, 'run-p');
    expect(Object.hasOwn(branded.paramConstraints, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(branded.paramConstraints)).toBe(Object.prototype);
  });

  it('refuses to brand a contract holding anything but lists, plain objects and plain values', () => {
    const odd = { ...SHOP, paramConstraints: { at: new Date(0) } } as unknown as CapabilityContract;
    expect(() => issueEngineReadBrand(odd, 'run-d')).toThrow(/a contract holds only lists, plain objects and plain values/);
  });
});

describe('a branded contract is frozen all the way down', () => {
  it('throws on widening its hosts, paths, methods or targets, and leaves the caller\'s object its own', () => {
    const source: CapabilityContract = { ...LIST, hostPatterns: ['shop.example.com'], targets: { documents: ['doc-1'], calendars: [] } };
    const branded = acceptedWorkflowContract(source);
    expect(() => { (branded.hostPatterns as string[]).push('evil.example'); }).toThrow(TypeError);
    expect(() => { (branded.pathPatterns as string[]).push('/*'); }).toThrow(TypeError);
    expect(() => { (branded.httpMethods as string[]).push('POST'); }).toThrow(TypeError);
    expect(() => { (branded.targets!.documents as string[]).push('doc-2'); }).toThrow(TypeError);
    expect(() => { (branded as { hostPatterns: string[] }).hostPatterns = ['*']; }).toThrow(TypeError);
    expect(branded.hostPatterns).toEqual(['shop.example.com']);
    source.hostPatterns.push('still.mine');
    expect(source.hostPatterns).toEqual(['shop.example.com', 'still.mine']);
  });
});

describe('the reviewed rules of a request', () => {
  it('apply to a branded contract whatever its field says, and to the field alone as before', () => {
    const unlabelled: CapabilityContract = { ...SHOP, origin: undefined };
    expect(followsReviewedRules(issueEngineReadBrand(unlabelled, 'run-u'))).toBe(true);
    expect(followsReviewedRules(engineReadContract(SHOP))).toBe(true);
    expect(followsReviewedRules(unlabelled)).toBe(false);
    expect(followsReviewedRules(SHOP)).toBe(true);
    expect(followsReviewedRules(undefined)).toBe(false);
  });
});

describe('who may brand a contract', () => {
  const SRC = resolve(__dirname, '..');
  const TESTS = resolve(SRC, '..', 'tests');
  const isTest = (f: string): boolean => /\.test\.ts$/.test(f);
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') && !isTest(path) ? [path] : [];
  });
  /**
   * What one file's syntax says about the brands: every module specifier it names (static imports
   * and re-exports, dynamic imports and requires, a require made by `createRequire` under any
   * name), the loads whose path is not written out, the names of the workflow issuer it writes, and
   * the ledgers it builds. Read from the text alone, so a row below can feed it a file that does not exist.
   */
  const scanText = (path: string, text: string): {
    specs: Array<{ spec: string | null; names: string[] | null }>; unwritten: number; deciders: number; ledgers: number;
  } => {
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const specs: Array<{ spec: string | null; names: string[] | null }> = [];
    let unwritten = 0;
    let deciders = 0;
    let ledgers = 0;
    // The names a require is bound to here: `require` itself and every local made by `createRequire(…)`.
    const requires = new Set(['require']);
    const bind = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined && ts.isCallExpression(n.initializer)
        && ts.isIdentifier(n.initializer.expression) && n.initializer.expression.text === 'createRequire') requires.add(n.name.text);
      ts.forEachChild(n, bind);
    };
    bind(sf);
    const visit = (n: ts.Node): void => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier !== undefined && ts.isStringLiteral(n.moduleSpecifier)) {
        let names: string[] | null = null;
        if (ts.isImportDeclaration(n)) {
          const b = n.importClause?.namedBindings;
          names = n.importClause?.name === undefined && b !== undefined && ts.isNamedImports(b) ? b.elements.map((e) => (e.propertyName ?? e.name).text) : null;
          if (n.importClause !== undefined && n.importClause.name === undefined && b === undefined) names = [];
        } else {
          names = n.exportClause !== undefined && ts.isNamedExports(n.exportClause) ? n.exportClause.elements.map((e) => (e.propertyName ?? e.name).text) : null;
        }
        specs.push({ spec: n.moduleSpecifier.text, names });
      }
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && requires.has(n.expression.text)))) {
        const arg = n.arguments[0];
        const spec = arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : null;
        if (spec === null) unwritten++;
        specs.push({ spec, names: null });
      }
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === 'grantDecider') deciders++;
      if (ts.isNewExpression(n)) {
        const e = n.expression;
        if ((ts.isIdentifier(e) && e.text === 'BulkLedger') || (ts.isPropertyAccessExpression(e) && e.name.text === 'BulkLedger')) ledgers++;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { specs, unwritten, deciders, ledgers };
  };
  const scan = (path: string): ReturnType<typeof scanText> => scanText(path, readFileSync(path, 'utf8'));
  const specifiers = (path: string): Array<{ spec: string | null; names: string[] | null }> => scan(path).specs;
  const rel = (f: string): string => relative(SRC, f).split(sep).join('/');
  const SCAN_MS = 60_000;

  it('no file of the build reaches into the tests, where the brand helpers live', () => {
    const reaching: string[] = [];
    for (const f of files(SRC)) {
      for (const { spec } of specifiers(f)) {
        if (spec !== null && spec.startsWith('.') && (resolve(dirname(f), spec) + sep).startsWith(TESTS + sep)) reaching.push(relative(SRC, f));
      }
    }
    expect(reaching).toEqual([]);
  }, SCAN_MS);

  it('the issuers are named only where each brand is checked', () => {
    const ISSUERS = ['issueWorkflowBrand', 'issueApprovedRunBrand', 'issueEngineReadBrand', 'issueCatalogReadBrand', 'issueWebhookSubscriptionBrand', 'inheritBrand'];
    const taking: Record<string, string[]> = {};
    for (const f of files(SRC)) {
      for (const { spec, names } of specifiers(f)) {
        if (spec === null || !/(?:^|\/)contract-proof(?:\.js)?$/.test(spec)) continue;
        // A whole-module import, a dynamic one or a re-export of everything could reach any issuer.
        const taken = names === null ? ['<the whole module>'] : names.filter((n) => ISSUERS.includes(n));
        for (const n of taken) (taking[n] ??= []).push(rel(f));
      }
    }
    for (const list of Object.values(taking)) list.sort();
    expect(taking).toEqual({
      issueWorkflowBrand: ['core/saved-workflow-runner.ts'],
      issueApprovedRunBrand: ['core/bulk-ledger.ts'],
      issueEngineReadBrand: ['core/bulk-ledger.ts'],
      issueCatalogReadBrand: ['tools/permission-guard.ts'],
      issueWebhookSubscriptionBrand: ['tools/permission-guard.ts'],
      inheritBrand: ['tools/permission-guard.ts'],
    });
  }, SCAN_MS);

  // The workflow issuer brands what the engine it is handed reports, and a ledger brands against
  // the database it was built on: only the saved-workflow runner names the one, with the engine's
  // own records, and only the engine builds the other. A test may do either; nothing else under src.
  it('only the saved-workflow runner names the workflow issuer, and only the engine builds a ledger', () => {
    const deciders: Record<string, number> = {};
    const ledgers: Record<string, number> = {};
    for (const f of files(SRC)) {
      const r = scan(f);
      if (r.deciders > 0) deciders[rel(f)] = r.deciders;
      if (r.ledgers > 0) ledgers[rel(f)] = r.ledgers;
    }
    expect(Object.keys(deciders)).toEqual(['core/saved-workflow-runner.ts']);
    expect(ledgers).toEqual({ 'core/engine.ts': 1 });
  }, SCAN_MS);

  it('reports an outside file that names the workflow issuer or builds a ledger', () => {
    expect(scanText('outside.ts', "import { grantDecider } from './saved-workflow-runner.js';").deciders).toBe(1);
    expect(scanText('outside.ts', "const { grantDecider: d } = await import('./saved-workflow-runner.js');").deciders).toBe(1);
    expect(scanText('outside.ts', 'const ledger = new BulkLedger(db, mirror);').ledgers).toBe(1);
    expect(scanText('outside.ts', 'const ledger = new m.BulkLedger(db, mirror);').ledgers).toBe(1);
    expect(scanText('outside.ts', 'const t: BulkLedger | null = null;').ledgers).toBe(0);
  });

  // A load whose path is not written out could reach the issuers under a name this scan never reads.
  // The same three files the grant wall counts (`bulk-shopify.test.ts`) load a module from a path
  // computed at run time; nowhere else may.
  it('loads a module by a path not written out only where the grant wall already counts one', () => {
    const unwritten: Record<string, number> = {};
    for (const f of files(SRC)) {
      const n = scan(f).unwritten;
      if (n > 0) unwritten[rel(f)] = n;
    }
    expect(unwritten).toEqual({ 'core/plugins.ts': 1, 'orchestrator/agent-registry.ts': 1, 'server/http-api.ts': 1 });
  }, SCAN_MS);

  it('counts a require made by createRequire under another name, and a computed import', () => {
    expect(scanText('x.ts', "const load = createRequire(import.meta.url); load(p);").unwritten).toBe(1);
    expect(scanText('x.ts', "await import('./contract' + '-proof.js');").unwritten).toBe(1);
    expect(scanText('x.ts', "const require = createRequire(import.meta.url); require('../package.json');").unwritten).toBe(0);
    expect(scanText('x.ts', "const load = createRequire(import.meta.url); load('./contract-proof.js');").specs).toEqual([{ spec: './contract-proof.js', names: null }]);
  });

  // The same questions put to the compiler (`tests/helpers/compiler-view.ts`). The word scans above
  // stay as they are, the floor; the view only adds refusals. It takes the build's own file list from
  // tsconfig.json, resolves every reference instead of reading its specifier, and counts the issuers,
  // the decider and the ledger by the symbol a name stands for, in value positions.
  //
  // Outside, by design (each needs a change to our own source that review sees): a loader taken off
  // `process` or `globalThis` by a computed key, the Function constructor, `vm`, `eval`, a Worker with
  // `eval: true` (the bulk-shopify word layer refuses their written forms); loads by a path from data
  // through the three counted sites; and a ledger built through an instance's `.constructor` or
  // `Object.getPrototypeOf` with no type query on the class (row "S2: .constructor" below).
  const ROOT = resolve(SRC, '..');
  const CP = 'tools/contract-proof.ts';
  const SWR = 'core/saved-workflow-runner.ts';
  const BL = 'core/bulk-ledger.ts';
  const ISSUER_NAMES = ['issueWorkflowBrand', 'issueApprovedRunBrand', 'issueEngineReadBrand', 'issueCatalogReadBrand', 'issueWebhookSubscriptionBrand', 'inheritBrand'];
  const WATCH: Watched[] = [...ISSUER_NAMES.map((name) => ({ owner: CP, name })), { owner: SWR, name: 'grantDecider' }, { owner: BL, name: 'BulkLedger' }];
  /** Today's issuer table, as the word scan above pins it. */
  const TAKING: Record<string, string[]> = {
    issueWorkflowBrand: [SWR], issueApprovedRunBrand: [BL], issueEngineReadBrand: [BL],
    issueCatalogReadBrand: ['tools/permission-guard.ts'], issueWebhookSubscriptionBrand: ['tools/permission-guard.ts'], inheritBrand: ['tools/permission-guard.ts'],
  };
  const UNWRITTEN: Record<string, number> = { 'core/plugins.ts': 1, 'orchestrator/agent-registry.ts': 1, 'server/http-api.ts': 1 };
  interface Pins { counts: Record<string, Record<string, number>>; builds: Record<string, number>; unwritten: Record<string, number>; packages: string[] }
  /**
   * Value positions naming each, per file. An import's binding counts once; a type position (an
   * annotation, a type-only import or specifier, `import('…').X` as a type) not at all; the
   * declaration's own name once.
   * - each issuer: its declaration, and in the one file that takes it the import plus each call.
   * - grantDecider: its declaration and the one call in the runner.
   * - BulkLedger: its declaration; in the engine the import and the one `new`. Every other file
   *   imports it with `import type`.
   */
  const PINS: Pins = {
    counts: {
      [`${CP}#issueWorkflowBrand`]: { [CP]: 1, [SWR]: 2 },
      [`${CP}#issueApprovedRunBrand`]: { [CP]: 1, [BL]: 2 },
      [`${CP}#issueEngineReadBrand`]: { [CP]: 1, [BL]: 2 },
      [`${CP}#issueCatalogReadBrand`]: { [CP]: 1, 'tools/permission-guard.ts': 2 },
      [`${CP}#issueWebhookSubscriptionBrand`]: { [CP]: 1, 'tools/permission-guard.ts': 2 },
      [`${CP}#inheritBrand`]: { [CP]: 1, 'tools/permission-guard.ts': 3 },
      [`${SWR}#grantDecider`]: { [SWR]: 2 },
      [`${BL}#BulkLedger`]: { [BL]: 1, 'core/engine.ts': 2 },
    },
    builds: { 'core/engine.ts': 1 },
    unwritten: UNWRITTEN,
    // The bare packages the build's references name (builtins left out). A new one could load
    // anything, a TypeScript loader among them, so it is read before it is added here.
    packages: ['@anthropic-ai/sdk', '@anthropic-ai/vertex-sdk', '@huggingface/transformers', '@sentry/node', 'better-sqlite3', 'email-reply-parser',
      'entities', 'google-auth-library', 'ical.js', 'iconv-lite', 'imapflow', 'mammoth', 'nodemailer', 'parse5', 'unpdf', 'web-push', 'zod'],
  };
  /** The stand-in tree (`FIXTURE_BASE`) has no computed load and no package; the rest is pinned as the real tree. */
  const FIXTURE_PINS: Pins = { ...PINS, unwritten: {}, packages: [] };
  const judge = (v: View, pins: Pins): Finding[] => [
    ...v.configErrors.map((e) => ({ file: 'tsconfig.json', reason: `config: ${e}` })),
    ...v.findings,
    ...listDiff('takes', v.taking(CP, ISSUER_NAMES), TAKING),
    // The decider's and the ledger's modules are counted by symbol, which a namespace, a whole dynamic
    // import, `export *`, `import x = require` or a load hands out unnamed (`ns['BulkLedger']`):
    // taken whole, they are refused everywhere (the design's symbol counts). None exists today.
    ...[SWR, BL].flatMap((owner) => listDiff(`takes ${owner}`, v.taking(owner, []), {})),
    ...WATCH.flatMap((w) => pinDiff(`count ${w.name}`, v.counts[`${w.owner}#${w.name}`] ?? {}, pins.counts[`${w.owner}#${w.name}`] ?? {})),
    ...pinDiff('builds BulkLedger', v.builds[`${BL}#BulkLedger`] ?? {}, pins.builds),
    ...pinDiff('type query BulkLedger', v.typeQueries[`${BL}#BulkLedger`] ?? {}, {}),
    ...pinDiff('load by a path not written out', v.unwritten, pins.unwritten),
    ...Object.entries(v.packages).filter(([p]) => !pins.packages.includes(p))
      .flatMap(([p, named]) => [...new Set(named)].map((file) => ({ file, reason: `package ${p}, not pinned` }))),
    ...pins.packages.filter((p) => v.packages[p] === undefined).map((p) => ({ file: '<build>', reason: `package ${p} pinned, named nowhere` })),
  ];
  /** Today's scans as they judge one file: the walk's filter, the specifier regex, the words. */
  const floor = (rel: string, text: string): Finding[] => {
    if (!rel.endsWith('.ts') || isTest(rel)) return [];
    const r = scanText(rel, text);
    const out: Finding[] = [];
    const say = (reason: string): void => { out.push({ file: rel, reason: `floor: ${reason}` }); };
    for (const { spec, names } of r.specs) {
      if (spec !== null && spec.startsWith('.') && (resolve(SRC, dirname(rel), spec) + sep).startsWith(TESTS + sep)) say('reaches into the tests');
      if (spec === null || !/(?:^|\/)contract-proof(?:\.js)?$/.test(spec)) continue;
      for (const n of names === null ? [WHOLE] : names.filter((x) => ISSUER_NAMES.includes(x))) if (!(TAKING[n] ?? []).includes(rel)) say(`takes ${n}`);
    }
    if (r.deciders > 0 && rel !== SWR) say('names grantDecider');
    if (r.ledgers > 0 && !(rel === 'core/engine.ts' && r.ledgers === 1)) say('builds a ledger');
    if (r.unwritten > 0 && r.unwritten !== UNWRITTEN[rel]) say('loads by a path not written out');
    return out;
  };
  /** Floor and view together over the stand-in tree with `files` on top: each file's refusals. */
  const guard = (files: Record<string, string>): Record<string, string[]> => byFile([
    ...judge(fixtureView(ROOT, files, WATCH), FIXTURE_PINS),
    ...Object.entries({ ...FIXTURE_BASE, ...files }).flatMap(([path, text]) => floor(path.slice('src/'.length), text)),
  ]);
  let realView: View | null = null;
  const real = (): View => (realView ??= buildView(diskHost(ROOT), WATCH));
  /** Building the view of the real tree takes about ten seconds on a quiet machine. */
  const VIEW_MS = 180_000;

  it('reads the build as the compiler does: its own file list, no config error, every source file in it', () => {
    const v = real();
    expect(v.configErrors).toEqual([]);
    expect(sourceTsOnDisk(ROOT).filter((f) => !v.files.includes(f))).toEqual([]);
    // The stand-in trees are matched by the compiler's own matcher, which is internal to TypeScript:
    // on the real tree it must list exactly what `ts.sys.readDirectory` lists.
    const ext = ['.ts', '.tsx', '.d.ts', '.cts', '.d.cts', '.mts', '.d.mts'];
    const excl = ['src/**/*.test.ts', 'tests'];
    expect(matchFiles()(ROOT, ext, excl, ['src'], true, ROOT, undefined, diskEntries, (p) => p).sort())
      .toEqual(ts.sys.readDirectory(ROOT, ext, excl, ['src']).sort());
  }, VIEW_MS);

  it('is not blind: createRequire resolves into @types/node, and a written path to the issuers\' module', () => {
    for (const v of [real(), fixtureView(ROOT, {}, WATCH)]) {
      expect(v.createRequireDeclaredIn.length).toBeGreaterThan(0);
      for (const d of v.createRequireDeclaredIn) expect(d).toMatch(/\/@types\/node\/module\.d\.ts#createRequire$/);
      expect(v.resolveFrom('tools/x.ts', './contract-proof.js')).toBe(realpathSync(join(SRC, 'tools', 'contract-proof.ts')));
    }
  }, VIEW_MS);

  it('refuses nothing on the real tree beyond today\'s tables, with the brands\' names counted by symbol', () => {
    expect(byFile(judge(real(), PINS))).toEqual({});
    expect(real().taking(CP, ISSUER_NAMES)).toEqual(TAKING);
    expect(real().taking(SWR, [])).toEqual({});
    expect(real().taking(BL, [])).toEqual({});
  }, VIEW_MS);

  it('takes its one named exception, the entry point\'s package.json, as a load the loader rule saw', () => {
    const target = realpathSync(join(ROOT, 'package.json'));
    expect(real().exceptions).toEqual([{ file: 'index.ts', spec: '../package.json', target }]);
    expect(real().references.filter((r) => r.kind === 'load')).toEqual([{ file: 'index.ts', kind: 'load', spec: '../package.json', typeOnly: false, names: null, target }]);
  }, VIEW_MS);

  it('refuses nothing on the stand-in tree', () => {
    expect(guard({})).toEqual({});
  });

  const H = "import { createRequire } from 'node:module';\n";
  const ISSUE = "import { issueWorkflowBrand } from '../tools/contract-proof.js';\nexport const b = issueWorkflowBrand({}, 'x');";
  const withLine = (path: string, line: string): Record<string, string> => ({ [path]: `${FIXTURE_BASE[path] ?? ''}\n${line}` });
  // Each row: the files it adds or replaces, and every refusal of the whole tree, floor ones marked.
  // A row without a `floor:` reason is one today's scan lets through. For each M row the comment
  // quotes the design rule that lets it through.
  const ROWS: ReadonlyArray<readonly [string, Record<string, string>, Record<string, string[]>]> = [
    // the design: a load is a call through "(b) a variable whose declaration's initializer is a call whose
    // callee symbol resolves to `createRequire`", and `loaderEscapes` counts "every reference to such
    // a variable that is not the callee of a call". No variable has such an initializer here.
    ['M1: a loader assigned after its declaration', { 'src/tools/m1.ts': `${H}let load: NodeJS.Require;\nload = createRequire(import.meta.url);\nload('./contract-proof.js');` },
      { 'tools/m1.ts': ['loader escape: createRequire'] }],
    // rule (b): the initializer is an `as` expression, not a call.
    ['M1: a loader cast', { 'src/tools/m1.ts': `${H}const load = createRequire(import.meta.url) as NodeJS.Require;\nload('./contract-proof.js');` },
      { 'tools/m1.ts': ['loader escape: createRequire'] }],
    // rule (b): the initializer is an array literal; the binding is a pattern, not a variable's name.
    ['M1: a loader in an array', { 'src/tools/m1.ts': `${H}const [load] = [createRequire(import.meta.url)];\nif (load !== undefined) load('./contract-proof.js');` },
      { 'tools/m1.ts': ['loader escape: createRequire'] }],
    // rule (b): a class field is no variable declaration.
    ['M1: a loader in a class field', { 'src/tools/m1.ts': `${H}class K { r = createRequire(import.meta.url); go(): unknown { return this.r('./contract-proof.js'); } }\nnew K().go();` },
      { 'tools/m1.ts': ['loader escape: createRequire'] }],
    // rule (b): the initializer is an arrow function, not a call.
    ['M1: an arrow returning a loader', { 'src/tools/m1.ts': `${H}const mk = () => createRequire(import.meta.url);\nmk()('./contract-proof.js');` },
      { 'tools/m1.ts': ['loader escape: createRequire'] }],
    // rule (b): the callee's symbol is the local binding element, not "`createRequire` exported by
    // `node:module`", so `load` is no loader. (The floor holds this one by name.)
    ['M1: createRequire destructured from a dynamic import', { 'src/tools/m1.ts': "const { createRequire } = await import('node:module');\nconst load = createRequire(import.meta.url);\nload('./contract-proof.js');" },
      { 'tools/m1.ts': ['floor: takes <the whole module>', 'loader escape: createRequire', 'node:module taken other than createRequire', 'takes <the whole module>: 1, pinned 0'] }],
    // the design: "Anything else holding a loader (a re-assignment, ...) is not followed but REFUSED";
    // a `let` can be re-assigned, so only a `const` holds the factory's result.
    ['M1: a loader bound by let, not const', { 'src/tools/m1.ts': `${H}let load = createRequire(import.meta.url);\nload('./contract-proof.js');\nload = createRequire(import.meta.url);` },
      { 'tools/m1.ts': ['floor: takes <the whole module>', 'loader escape: createRequire', 'loader escape: createRequire'] }],
    // The specifier resolves to a real file under tests/ (the fixture host reads tests/ from disk). If
    // the helper it names moves, the row still passes on the lexical path: rename the specifier with it.
    ['a build file reaching into the tests', { 'src/tools/r1.ts': "import * as kit from '../../tests/helpers/contract-brands.js';\nvoid kit;" },
      { 'tools/r1.ts': ['floor: reaches into the tests', 'reaches into tests: ../../tests/helpers/contract-brands.js'] }],
    // rule (b): no variable at all; the outer callee is a call, which has no symbol.
    ['M1: a loader called at once', { 'src/tools/m1.ts': `${H}createRequire(import.meta.url)('./contract-proof.js');` },
      { 'tools/m1.ts': ['loader escape: createRequire'] }],
    // the design: issuers are counted by "the references resolving to src/tools/contract-proof.ts"; symbol
    // counts are for "deciders, ledgers, wrapper callers" only. The re-export adds no reference, and
    // the third file's reference resolves to bulk-ledger.ts.
    ['M2: an issuer re-exported from the file allowed it, and a third file importing it', {
      ...withLine('src/core/bulk-ledger.ts', 'export { issueApprovedRunBrand };'),
      'src/core/third.ts': "import { issueApprovedRunBrand } from './bulk-ledger.js';\nissueApprovedRunBrand({}, 'x');",
    }, { 'core/bulk-ledger.ts': ['count issueApprovedRunBrand: 3, pinned 2'], 'core/third.ts': ['count issueApprovedRunBrand: 2, pinned 0'] }],
    // the design: as above; a const holding the issuer is no reference to contract-proof.ts.
    ['M2: an issuer held by an exported const, and a third file importing it', {
      ...withLine('src/core/bulk-ledger.ts', 'export const brandRun = issueApprovedRunBrand;'),
      'src/core/third.ts': "import { brandRun } from './bulk-ledger.js';\nbrandRun({}, 'x');",
    }, { 'core/bulk-ledger.ts': ['count issueApprovedRunBrand: 4, pinned 2'], 'core/third.ts': ['count issueApprovedRunBrand: 2, pinned 0'] }],
    // the design: as above; a default export is no reference to contract-proof.ts.
    ['M2: an issuer as the default export, and a third file importing it', {
      ...withLine('src/core/bulk-ledger.ts', 'export default issueApprovedRunBrand;'),
      'src/core/third.ts': "import run from './bulk-ledger.js';\nrun({}, 'x');",
    }, { 'core/bulk-ledger.ts': ['count issueApprovedRunBrand: 3, pinned 2'], 'core/third.ts': ['count issueApprovedRunBrand: 2, pinned 0', `takes ${BL} ${WHOLE}: 1, pinned 0`] }],
    // the design: "an identifier counts when its symbol (aliases followed) is the declaration in the owning
    // module"; a shorthand binding's symbol is the local variable, and "a whole-module dynamic
    // import" leaves open whether a destructured one is whole. Read either way, this passes.
    ['M3: the worker\'s lazy load of the ledger module taking the class', {
      'src/core/worker-loop.ts': "export async function lazy(db: unknown): Promise<unknown> {\n  const { externalHostOf, BulkLedger } = await import('./bulk-ledger.js');\n  const second = new BulkLedger(db, null);\n  return [externalHostOf('x'), second];\n}",
    }, { 'core/worker-loop.ts': ['builds BulkLedger: 1, pinned 0', 'count BulkLedger: 2, pinned 0', 'floor: builds a ledger'] }],
    // the design: as above, for the decider.
    ['M3: the server\'s lazy load of the runner taking the decider', {
      'src/server/http-api.ts': "export async function run(id: string): Promise<unknown> {\n  const { runGuardedSavedWorkflow, grantDecider } = await import('../core/saved-workflow-runner.js');\n  return [await runGuardedSavedWorkflow(id), grantDecider(null, id)];\n}",
    }, { 'server/http-api.ts': ['count grantDecider: 2, pinned 0', 'floor: names grantDecider'] }],
    // the design: as for M3; a shorthand property's name yields the object literal's property, not the function.
    ['M4: the decider handed out in an object literal, and a consumer', {
      ...withLine('src/core/saved-workflow-runner.ts', 'export const kit = { grantDecider };'),
      'src/core/consumer.ts': "import { kit } from './saved-workflow-runner.js';\nkit.grantDecider(null, 'o');",
    }, { 'core/saved-workflow-runner.ts': ['count grantDecider: 3, pinned 2'], 'core/consumer.ts': ['count grantDecider: 1, pinned 0', 'floor: names grantDecider'] }],
    // the design, symbol counts: "a namespace import, a whole-module dynamic import or a re-export of
    // everything of an owning module counts as `<the whole module>`". A key read by element access
    // names no symbol, so only the whole-module taking refuses these.
    ['W: the ledger module as a namespace, built by element access', { 'src/core/w.ts': "import * as bl from './bulk-ledger.js';\nexport const second = new bl['BulkLedger'](null, null);" },
      { 'core/w.ts': [`takes ${BL} ${WHOLE}: 1, pinned 0`] }],
    ['W: the ledger module imported whole at run time, built by element access', { 'src/core/w.ts': "export async function f(): Promise<unknown> {\n  const m = await import('./bulk-ledger.js');\n  return new m['BulkLedger'](null, null);\n}" },
      { 'core/w.ts': [`takes ${BL} ${WHOLE}: 1, pinned 0`] }],
    ['W: the runner as a namespace, the decider called by a computed key', { 'src/core/w.ts': "import * as swr from './saved-workflow-runner.js';\nconst k = ['grant', 'Decider'].join('');\nconst f = (swr as unknown as Record<string, ((e: unknown, o: string) => object) | undefined>)[k];\nexport const x = f?.(null, 'o');" },
      { 'core/w.ts': [`takes ${SWR} ${WHOLE}: 1, pinned 0`] }],
    ['W: the runner\'s exports taken as values', { 'src/core/w.ts': "import * as swr from './saved-workflow-runner.js';\nexport const fns = Object.values(swr);" },
      { 'core/w.ts': [`takes ${SWR} ${WHOLE}: 1, pinned 0`] }],
    ['W: the ledger module re-exported whole', { 'src/core/w.ts': "export * from './bulk-ledger.js';" },
      { 'core/w.ts': [`takes ${BL} ${WHOLE}: 1, pinned 0`] }],
    ['W: the ledger module by import-equals', { 'src/core/w.ts': "import bl = require('./bulk-ledger.js');\nexport const L = bl['BulkLedger'];" },
      { 'core/w.ts': [`takes ${BL} ${WHOLE}: 1, pinned 0`] }],
    ['W: the runner loaded through createRequire', { 'src/core/w.ts': `${H}const load = createRequire(import.meta.url);\nexport const m = load('./saved-workflow-runner.js') as Record<string, unknown>;` },
      { 'core/w.ts': [`takes ${SWR} ${WHOLE}: 1, pinned 0`] }],
    // An instantiation expression `X<T>` is a value: it names the class as `X` does.
    ['S1: an instantiation expression of the ledger is a value position', { 'src/core/s1.ts': "import { BulkLedger } from './bulk-ledger.js';\n// @ts-expect-error\nconst L = BulkLedger<never>;\nexport const second = new L(null, null);" },
      { 'core/s1.ts': ['count BulkLedger: 2, pinned 0'] }],
    ['S1: an instantiation expression handed out by the engine, and a third file building it', {
      ...withLine('src/core/engine.ts', '// @ts-expect-error\nexport const L = BulkLedger<never>;'),
      'src/core/third.ts': "import { L } from './engine.js';\nexport const second = new L(null, null);",
    }, { 'core/engine.ts': ['count BulkLedger: 3, pinned 2'] }],
    ['S1: a type position counts nothing', {
      'src/core/s1.ts': "import type { BulkLedger } from './bulk-ledger.js';\nexport const t: BulkLedger | null = null;\nexport type L = import('./bulk-ledger.js').BulkLedger;\nexport function f(l: BulkLedger): BulkLedger { return l; }",
    }, {}],
    ['S1: a value import counts its binding, not its type uses', {
      'src/core/s1.ts': "import { BulkLedger } from './bulk-ledger.js';\nexport const t: BulkLedger | null = null;",
    }, { 'core/s1.ts': ['count BulkLedger: 1, pinned 0'] }],
    ['S1: a class extending the ledger is a value position', {
      'src/core/s1.ts': "import { BulkLedger } from './bulk-ledger.js';\nexport class Mine extends BulkLedger {}\nexport const m = new Mine(null, null);",
    }, { 'core/s1.ts': ['count BulkLedger: 2, pinned 0'] }],
    ['S2: a type query on the ledger', {
      'src/core/s2.ts': "import type { BulkLedger } from './bulk-ledger.js';\ndeclare const ledger: object;\nconst C = ledger.constructor as typeof BulkLedger;\nexport const second = new C(null, null);",
    }, { 'core/s2.ts': ['type query BulkLedger: 1, pinned 0'] }],
    ['S2: a type query on the ledger through an import type', {
      'src/core/s2.ts': "declare const ledger: object;\nconst C = ledger.constructor as typeof import('./bulk-ledger.js').BulkLedger;\nexport const second = new C(null, null);",
    }, { 'core/s2.ts': ['type query BulkLedger: 1, pinned 0'] }],
    // Outside, named: no name of the class stands in a value position or a type query.
    ['S2: .constructor with a constructor type written out (outside)', {
      'src/core/s2.ts': "import type { BulkLedger } from './bulk-ledger.js';\ndeclare const ledger: BulkLedger;\nexport const second = new (ledger.constructor as new (db: unknown, m: null) => BulkLedger)(null, null);",
    }, {}],
    ['S3: the package.json load in another file', { 'src/core/s3.ts': `${H}const require = createRequire(import.meta.url);\nexport const pkg = require('../../package.json') as { version: string };` },
      { 'core/s3.ts': ['resolves to no source file of the build: ../../package.json'] }],
    ['S3: the entry point loading its package.json twice', withLine('src/index.ts', "export const again = require('../package.json') as { version: string };"),
      { 'index.ts': ['resolves to no source file of the build: ../package.json'] }],
    ['S4: a package the build does not name yet', { 'src/core/s4.ts': "import { tsImport } from 'tsx/esm/api';\nexport const p = await tsImport('./contract-proof.ts', import.meta.url);" },
      { 'core/s4.ts': ['package tsx, not pinned'] }],
    ['S5/R1: a compiled .test.tsx the walk does not read', { 'src/core/x.test.tsx': ISSUE },
      { 'core/x.test.tsx': ['census: .tsx', 'count issueWorkflowBrand: 2, pinned 0', 'takes issueWorkflowBrand: 1, pinned 0'] }],
    ['S5/R1: a compiled .test-kit.ts', { 'src/core/x.test-kit.ts': ISSUE },
      { 'core/x.test-kit.ts': ['count issueWorkflowBrand: 2, pinned 0', 'floor: takes issueWorkflowBrand', 'takes issueWorkflowBrand: 1, pinned 0'] }],
    ['S5/L3: an excluded test file a build file imports is compiled; one nobody imports is not', {
      'src/core/helper.test.ts': ISSUE, 'src/core/uses.ts': "import { b } from './helper.test.js';\nexport const c = b;", 'src/core/lonely.test.ts': ISSUE,
    }, { 'core/helper.test.ts': ['count issueWorkflowBrand: 2, pinned 0', 'takes issueWorkflowBrand: 1, pinned 0'] }],
    ['R2: a .ts specifier the regex misses', { 'src/tools/r2.ts': "import { issueWorkflowBrand } from './contract-proof.ts';\nissueWorkflowBrand({}, 'x');" },
      { 'tools/r2.ts': ['count issueWorkflowBrand: 2, pinned 0', 'takes issueWorkflowBrand: 1, pinned 0'] }],
    ['R2: a same-named module elsewhere the regex matches', {
      'src/core/contract-proof.ts': FIXTURE_BASE['src/tools/contract-proof.ts'] ?? '', 'src/core/r2.ts': "import { issueWorkflowBrand } from './contract-proof.js';\nissueWorkflowBrand({}, 'x');",
    }, { 'core/r2.ts': ['floor: takes issueWorkflowBrand'] }],
    ['R2: a path with dot segments', { 'src/tools/r2.ts': "import { issueWorkflowBrand } from './../tools/./contract-proof.js';" },
      { 'tools/r2.ts': ['count issueWorkflowBrand: 1, pinned 0', 'floor: takes issueWorkflowBrand', 'takes issueWorkflowBrand: 1, pinned 0'] }],
    ['R2: an .mjs specifier', { 'src/tools/r2.ts': "import * as p from './contract-proof.mjs';\nvoid p;" },
      { 'tools/r2.ts': ['resolves to no source file of the build: ./contract-proof.mjs'] }],
    ['R2: a query suffix', { 'src/tools/r2.ts': "import * as p from './contract-proof.js?v=1';\nvoid p;" },
      { 'tools/r2.ts': ['resolves to no source file of the build: ./contract-proof.js?v=1'] }],
    ['R2: a file URL', { 'src/tools/r2.ts': "import * as p from 'file:///app/src/tools/contract%2Dproof.js';\nvoid p;" },
      { 'tools/r2.ts': ['specifier: URL scheme'] }],
    ['R2: a percent escape', { 'src/tools/r2.ts': "import * as p from './contract%2Dproof.js';\nvoid p;" },
      { 'tools/r2.ts': ['specifier: percent escape'] }],
    ['R2/L2: a load resolved as require resolves it, without an extension', { 'src/tools/r2.ts': `${H}const load = createRequire(import.meta.url);\nload('./contract-proof');` },
      { 'tools/r2.ts': ['floor: takes <the whole module>', 'takes <the whole module>: 1, pinned 0'] }],
    ['R2: a package path walking back into the build', { 'src/core/g3.ts': "const m = await import('iconv-lite/../../dist/core/bulk-ledger.js');\nvoid m;" },
      { 'core/g3.ts': ['specifier: package path not in the plain form: "iconv-lite/../../dist/core/bulk-ledger.js"'] }],
    ['R2: a load through a package path walking back into the build', { 'src/core/g3.ts': `${H}const load = createRequire(import.meta.url);\nload('iconv-lite/../../dist/core/saved-workflow-runner.js');` },
      { 'core/g3.ts': ['specifier: package path not in the plain form: "iconv-lite/../../dist/core/saved-workflow-runner.js"'] }],
    ['R2: a package path walking back through backslashes', { 'src/core/g3.ts': "const m = await import('iconv-lite/..\\\\..\\\\dist\\\\core\\\\bulk-ledger.js');\nvoid m;" },
      { 'core/g3.ts': ['specifier: package path not in the plain form: "iconv-lite/..\\\\..\\\\dist\\\\core\\\\bulk-ledger.js"'] }],
    ['R2: a package path walking back through a tab the URL parser strips', { 'src/core/g3.ts': "const m = await import('iconv-lite/.\\t./dist/core/bulk-ledger.js');\nvoid m;" },
      { 'core/g3.ts': ['specifier: package path not in the plain form: "iconv-lite/.\\t./dist/core/bulk-ledger.js"'] }],
    ['R3: a package import', { 'src/tools/r3.ts': "import * as p from '#tools/contract-proof.js';\nvoid p;" },
      { 'tools/r3.ts': ['floor: takes <the whole module>', 'specifier: package import (#)'] }],
    ['R3: the package\'s own name', { 'src/tools/r3.ts': "import * as p from '@lynox-ai/core/tools/contract-proof.js';\nvoid p;" },
      { 'tools/r3.ts': ['floor: takes <the whole module>', "specifier: the package's own name"] }],
    ['R4: createRequire imported under another name', { 'src/tools/r4.ts': "import { createRequire as cr } from 'node:module';\nconst r = cr(import.meta.url);\nr('./contract-proof.js');" },
      { 'tools/r4.ts': ['takes <the whole module>: 1, pinned 0'] }],
    ['R4: createRequire off Node\'s module taken whole', { 'src/tools/r4.ts': "import * as nodeModule from 'node:module';\nconst r = nodeModule.createRequire(import.meta.url);\nr('./contract-proof.js');" },
      { 'tools/r4.ts': ['loader escape: node:module', 'node:module taken other than createRequire', 'takes <the whole module>: 1, pinned 0'] }],
    ['R4: a loader handed on', { 'src/tools/r4.ts': `${H}const r = createRequire(import.meta.url);\nconst again = r;\nagain('./contract-proof.js');` },
      { 'tools/r4.ts': ['loader escape: loader'] }],
    ['R4: the global require', { 'src/tools/r4.ts': "export const p = require('./contract-proof.js') as unknown;" },
      { 'tools/r4.ts': ['floor: takes <the whole module>', 'takes <the whole module>: 1, pinned 0'] }],
    // The floor counts any `require` by name; the view knows a parameter is no loader.
    ['R4: a parameter named require', { 'src/tools/r4.ts': "export function f(require: (p: string) => unknown): unknown { return require('./contract-proof.js'); }" },
      { 'tools/r4.ts': ['floor: takes <the whole module>'] }],
    ['R5: a second call in the file allowed the issuer', withLine('src/core/bulk-ledger.ts', "export const again = issueApprovedRunBrand({}, 'other');"),
      { 'core/bulk-ledger.ts': ['count issueApprovedRunBrand: 3, pinned 2'] }],
    ['R6: modules beside the build\'s TypeScript', {
      'src/core/x.cts': 'export const a = 1;', 'src/core/y.mts': 'export const a = 1;', 'src/core/z.js': 'export const a = 1;', 'src/core/z.d.ts': 'export declare const a: number;',
      'src/pkg/package.json': '{ "type": "module" }', 'src/core/notes.txt': 'a',
    }, { 'core/x.cts': ['census: .cts'], 'core/y.mts': ['census: .mts'], 'core/z.js': ['census: .js'], 'pkg/package.json': ['census: package.json'], 'core/notes.txt': ['census: .txt'] }],
  ];

  it.each(ROWS)('refuses, and says why: %s', (_label, files, expected) => {
    expect(guard(files)).toEqual(expected);
  });

  // Everything today's scans refuse, fed through floor and view together, is still refused: the
  // inputs of the rows above that the word scan is shown on, and the tree's lazy loads with a
  // ledger or the decider taken.
  const TODAY: ReadonlyArray<readonly [string, string]> = [
    ['src/core/outside.ts', "import { grantDecider } from './saved-workflow-runner.js';"],
    ['src/core/outside.ts', "const { grantDecider: d } = await import('./saved-workflow-runner.js');"],
    ['src/core/outside.ts', 'const ledger = new BulkLedger(db, mirror);'],
    ['src/core/outside.ts', 'const ledger = new m.BulkLedger(db, mirror);'],
    ['src/core/outside.ts', 'const load = createRequire(import.meta.url); load(p);'],
    ['src/core/outside.ts', "await import('./contract' + '-proof.js');"],
    ['src/core/outside.ts', "const load = createRequire(import.meta.url); load('./contract-proof.js');"],
    ['src/core/worker-loop.ts', "const { externalHostOf, BulkLedger } = await import('./bulk-ledger.js'); const second = new BulkLedger(db, null);"],
    ['src/server/http-api.ts', "const { runGuardedSavedWorkflow, grantDecider } = await import('../core/saved-workflow-runner.js');"],
  ];

  /** The floor alone over the stand-in tree with `files` on top: each file's refusals, no view. */
  const floorOnly = (files: Record<string, string>): Record<string, string[]> =>
    byFile(Object.entries({ ...FIXTURE_BASE, ...files }).flatMap(([path, text]) => floor(path.slice('src/'.length), text)));

  it.each(TODAY)('still refuses what today\'s scan refuses: %s %s', (path, text) => {
    const rel = path.slice('src/'.length);
    const today = floorOnly({ [path]: text });
    // Not vacuous: the floor by itself refuses the input's own file.
    expect(today[rel]?.length ?? 0).toBeGreaterThan(0);
    // Monotone, per file of the tree: every reason the floor gives is among the guard's for that file.
    const found = guard({ [path]: text });
    for (const [file, reasons] of Object.entries(today)) expect(found[file], file).toEqual(expect.arrayContaining(reasons));
  });
});
