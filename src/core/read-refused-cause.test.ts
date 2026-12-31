import { describe, expect, it } from 'vitest';
import { readsAskedNoOne, readsReleasable } from './read-refused-cause.js';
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

describe('readsReleasable', () => {
  const page = (releasable: boolean, ...values: string[]): OriginRefusal => ({ targets: { values, unreadable: false }, noun: 'page', origin: { kind: 'readContent' }, ...(releasable ? { releasable: true as const } : {}) });
  const mail: OriginRefusal = { targets: { values: ['x@other.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } };

  it('is one for a single releasable host, however often it was refused', () => {
    expect(readsReleasable([page(true, 'api.crm.example'), page(true, 'api.crm.example')])).toBe('one');
  });
  it('is many for two releasable hosts', () => {
    expect(readsReleasable([page(true, 'api.crm.example'), page(true, 'api.erp.example')])).toBe('many');
    expect(readsReleasable([page(true, 'api.crm.example', 'api.erp.example')])).toBe('many');
  });
  it('is null when one refused page is not releasable', () => {
    expect(readsReleasable([page(true, 'api.crm.example'), page(false, 'news.example.org')])).toBeNull();
  });
  it('is null when no page was refused, and a refused send does not count', () => {
    expect(readsReleasable(undefined)).toBeNull();
    expect(readsReleasable([])).toBeNull();
    expect(readsReleasable([mail])).toBe(null);
    expect(readsReleasable([mail, page(true, 'api.crm.example')])).toBe('one');
  });
});
