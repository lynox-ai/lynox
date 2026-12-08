import { describe, it, expect } from 'vitest';
import { isWildcardDomain, copyToolContext, createToolContext } from './tool-context.js';
import type { BulkLedger } from './bulk-ledger.js';

describe('isWildcardDomain', () => {
  it('accepts a domain with one or more non-empty labels', () => {
    expect(isWildcardDomain('example.com')).toBe(true);
    expect(isWildcardDomain('cdn.example.com')).toBe(true);
    expect(isWildcardDomain('internal')).toBe(true);
  });

  it('rejects an empty domain, an empty label, a further wildcard or whitespace', () => {
    expect(isWildcardDomain('')).toBe(false);
    expect(isWildcardDomain('.')).toBe(false);
    expect(isWildcardDomain('.example.com')).toBe(false);
    expect(isWildcardDomain('example.com.')).toBe(false);
    expect(isWildcardDomain('example..com')).toBe(false);
    expect(isWildcardDomain('*.example.com')).toBe(false);
    expect(isWildcardDomain('a*.example.com')).toBe(false);
    expect(isWildcardDomain('example .com')).toBe(false);
  });

  it('rejects a domain whose last label is all digits, and accepts digits elsewhere', () => {
    expect(isWildcardDomain('4')).toBe(false);
    expect(isWildcardDomain('3.4')).toBe(false);
    expect(isWildcardDomain('1.2.3.4')).toBe(false);
    expect(isWildcardDomain('123.example.com')).toBe(true);
    expect(isWildcardDomain('example.c0m')).toBe(true);
  });
});

describe('copyToolContext and the bulk ledger', () => {
  const ledger = { tag: 'ledger' } as unknown as BulkLedger;

  it('reads the ledger from the context it was copied from, also through a copy of a copy, as bulk runs are turned off and on', () => {
    const engine = createToolContext({});
    engine.bulkLedger = ledger;
    const child = copyToolContext(engine);
    const grandchild = copyToolContext(child);
    expect([child.bulkLedger, grandchild.bulkLedger]).toEqual([ledger, ledger]);
    engine.bulkLedger = null;
    expect([child.bulkLedger, grandchild.bulkLedger]).toEqual([null, null]);
    engine.bulkLedger = ledger;
    expect([child.bulkLedger, grandchild.bulkLedger]).toEqual([ledger, ledger]);
  });

  it('cannot turn bulk runs on through the copy, and a field set on the copy stays off its source', () => {
    const engine = createToolContext({});
    const child = copyToolContext(engine);
    expect(() => { child.bulkLedger = ledger; }).toThrow(TypeError);
    expect([engine.bulkLedger, child.bulkLedger]).toEqual([null, null]);
    child.userConfig = { language: 'de' };
    expect(engine.userConfig).toEqual({});
  });
});
