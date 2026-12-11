import { afterEach, describe, expect, it, vi } from 'vitest';

// The name lookup of the network guard, replaced by one that does not answer until the test lets
// it go. Its own file, because the mock replaces the module for every test in the file.
const { pending, lookup } = vi.hoisted(() => {
  const held: Array<(err: Error) => void> = [];
  return { pending: held, lookup: vi.fn(() => new Promise<never>((_, reject) => { held.push(reject); })) };
});
vi.mock('node:dns/promises', () => ({ default: { lookup } }));

import { fetchPinned } from './network-guard.js';
import { TargetDidNotAnswer, askTarget } from './migration-target-reply.js';

afterEach(() => {
  // Let every held lookup end, so nothing a test started is left waiting after it.
  for (const release of pending.splice(0)) release(new Error('released by the test'));
  lookup.mockClear();
});

describe('the source cuts a target request whose name lookup does not answer', () => {
  it('at the request\'s deadline, long before the guard gives the lookup up itself', async () => {
    const t0 = Date.now();
    await expect(askTarget(fetchPinned, 'https://target.example/api/migration/handshake', { method: 'POST' }, 150))
      .rejects.toBeInstanceOf(TargetDidNotAnswer);
    // The guard ends a lookup after 5 s; the request's deadline came first, and not before it was due.
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(100);
    expect(took).toBeLessThan(2000);
    expect(lookup).toHaveBeenCalledWith('target.example', { all: true, verbatim: true });
    // The lookup was still unanswered when the request was cut.
    expect(pending).toHaveLength(1);
  });

  it('when the whole transfer runs out of time while the lookup is still open', async () => {
    const t0 = Date.now();
    const asked = askTarget(fetchPinned, 'https://target.example/api/migration/chunk', { method: 'POST' }, 60_000, AbortSignal.timeout(150));
    await expect(asked).rejects.toMatchObject({ name: 'TransferOutOfTime', asked: true });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(lookup).toHaveBeenCalledTimes(1);
    // The lookup was still unanswered when the transfer ran out of time.
    expect(pending).toHaveLength(1);
  });
});
