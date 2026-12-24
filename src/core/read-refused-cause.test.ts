import { describe, expect, it } from 'vitest';
import { readsAskedNoOne } from './read-refused-cause.js';
import type { OriginRefusal } from './origin-notices.js';

const page = (asksNoOne?: true): OriginRefusal => ({
  targets: { values: ['source.example.net'], unreadable: false }, noun: 'page', origin: { kind: 'readContent' }, ...(asksNoOne ? { asksNoOne } : {}),
});
const send: OriginRefusal = { targets: { values: ['x@evil.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } };

describe('readsAskedNoOne', () => {
  it('is true only when every page refused was refused without a question to anyone', () => {
    expect(readsAskedNoOne([page(true), page(true)])).toBe(true);
    expect(readsAskedNoOne([page(true), page()]), 'one page that waited for a yes').toBe(false);
    expect(readsAskedNoOne([page()])).toBe(false);
  });

  it('reads pages only: a refused send neither makes it true nor false', () => {
    expect(readsAskedNoOne([page(true), send])).toBe(true);
    expect(readsAskedNoOne([send])).toBe(false);
  });

  it('is false when no page was refused', () => {
    expect(readsAskedNoOne([])).toBe(false);
    expect(readsAskedNoOne(undefined)).toBe(false);
  });
});
