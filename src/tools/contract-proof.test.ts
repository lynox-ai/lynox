import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { brandOf, followsReviewedRules } from './contract-proof.js';
import { withListQuery, withShopifyApply, withShopifyCatalogRead, withShopifyRead, type ListQueryConstraints, type ShopifyApplyPhase, type ShopifyReadPhase } from './permission-guard.js';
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
    expect(followsReviewedRules(engineReadContract(unlabelled))).toBe(true);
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
  /** Every module specifier a file names: static imports and re-exports, dynamic imports and requires. */
  const specifiers = (path: string): Array<{ spec: string | null; names: string[] | null }> => {
    const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out: Array<{ spec: string | null; names: string[] | null }> = [];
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
        out.push({ spec: n.moduleSpecifier.text, names });
      }
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) {
        const arg = n.arguments[0];
        out.push({ spec: arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : null, names: null });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  };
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
        for (const n of taken) (taking[n] ??= []).push(relative(SRC, f).split(sep).join('/'));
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
});
