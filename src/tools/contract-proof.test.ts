import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { brandOf, followsReviewedRules, inheritBrand, issueEngineReadBrand } from './contract-proof.js';
import { contractGrants, isDangerous, withListQuery, withShopifyApply, withShopifyCatalogRead, withShopifyRead, type ListQueryConstraints, type ShopifyApplyPhase, type ShopifyReadPhase } from './permission-guard.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { acceptedWorkflowContract, approvedRunContract, engineReadContract } from '../../tests/helpers/contract-brands.js';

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
    const ISSUERS = ['issueWorkflowBrand', 'issueApprovedRunBrand', 'issueEngineReadBrand', 'issueCatalogReadBrand', 'inheritBrand'];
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
});
