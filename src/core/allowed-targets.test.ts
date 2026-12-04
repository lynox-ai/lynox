import { describe, it, expect } from 'vitest';
import { AllowedTargets, allowedTargetsOf, conversationTargetSink, mayHoldVaultValue, typedTargets } from './allowed-targets.js';

describe('AllowedTargets', () => {
  it('keeps each address in the form it is fetched in, with its source, and writes it once', () => {
    const written: string[] = [];
    const t = new AllowedTargets((source, address) => { written.push(`${source} ${address}`); });
    t.noteListed(['https://A.example/p?q=1', 'https://a.example/p?q=1']);
    t.noteRead('https://b.example');
    expect(t.entries()).toEqual([
      { address: 'https://a.example/p?q=1', source: 'listed' },
      { address: 'https://b.example/', source: 'read' },
    ]);
    expect(written).toEqual(['listed https://a.example/p?q=1', 'read https://b.example/']);
  });

  it('notes only http and https addresses', () => {
    const t = new AllowedTargets();
    t.noteListed(['javascript:alert(1)', 'mailto:a@b.example', 'data:text/html,x', 'not an address', 'ftp://f.example/']);
    expect(t.entries()).toEqual([]);
  });

  it('keeps the target when writing it fails', () => {
    const t = new AllowedTargets(() => { throw new Error('disk'); });
    t.noteRead('https://b.example/x');
    expect(t.entries()).toEqual([{ address: 'https://b.example/x', source: 'read' }]);
  });
});

describe('typedTargets', () => {
  const addresses = (text: string): string[] => typedTargets([text]).map((t) => t.address);

  it('takes an address with a scheme as written, without trailing punctuation', () => {
    expect(addresses('see https://x.example/p?q=1.')).toEqual(['https://x.example/p?q=1']);
  });

  it('gives an address without a scheme both forms an autolinker could link it as', () => {
    expect(addresses('try www.x.example/p')).toEqual(['http://www.x.example/p', 'https://www.x.example/p']);
    expect(addresses('try x.example/p')).toEqual(['http://x.example/p', 'https://x.example/p']);
  });

  it('gives a mail address as mailto only, never as a web address with user info', () => {
    expect(addresses('write to anna@x.example')).toEqual(['mailto:anna@x.example']);
  });

  it('finds nothing in words without an address', () => {
    expect(addresses('the price of gold today')).toEqual([]);
  });
});

describe('allowedTargetsOf', () => {
  it('joins what the owner typed and what was recorded, typed first', () => {
    expect(allowedTargetsOf(['see https://t.example/'], [
      { address: 'https://t.example/', source: 'read' },
      { address: 'https://r.example/', source: 'read' },
    ])).toEqual([
      { address: 'https://t.example/', source: 'typed' },
      { address: 'https://r.example/', source: 'read' },
    ]);
  });

  it('is empty for a conversation with nothing typed and nothing recorded', () => {
    expect(allowedTargetsOf([], [])).toEqual([]);
  });
});

describe('mayHoldVaultValue', () => {
  it('no vault: nothing was resolved; a vault that cannot answer or throws: it may', () => {
    expect(mayHoldVaultValue({}, 'https://x.example/?k=v')).toBe(false);
    expect(mayHoldVaultValue({ secretStore: { containsSecret: (v) => v.includes('s3') } }, 'https://x.example/?k=s3')).toBe(true);
    expect(mayHoldVaultValue({ secretStore: { containsSecret: () => false } }, 'https://x.example/')).toBe(false);
    expect(mayHoldVaultValue({ secretStore: {} }, 'https://x.example/')).toBe(true);
    expect(mayHoldVaultValue({ secretStore: { containsSecret: () => { throw new Error('locked'); } } }, 'https://x.example/')).toBe(true);
  });
});

describe('conversationTargetSink', () => {
  it('writes each target under the conversation key read at write time, and tells the live chat', async () => {
    const rows: Array<[string, string, string]> = [];
    const events: unknown[] = [];
    let key = 'thread:a';
    const targets = new AllowedTargets(conversationTargetSink(
      () => ({ addAllowedTarget: (k, s, a) => { rows.push([k, s, a]); } }),
      () => key,
      (e) => { events.push(e); },
    ));
    targets.noteRead('https://x.example/p');
    key = 'thread:b';
    targets.noteListed(['https://y.example/']);
    await Promise.resolve();
    await Promise.resolve();
    expect(rows).toEqual([['thread:a', 'read', 'https://x.example/p'], ['thread:b', 'listed', 'https://y.example/']]);
    expect(events).toEqual([
      { type: 'allowed_target', address: 'https://x.example/p', source: 'read' },
      { type: 'allowed_target', address: 'https://y.example/', source: 'listed' },
    ]);
  });

  it('a store that throws or is missing still tells the live chat; an event that fails is swallowed', async () => {
    const events: unknown[] = [];
    new AllowedTargets(conversationTargetSink(() => ({ addAllowedTarget: () => { throw new Error('locked'); } }), () => 'thread:a', (e) => { events.push(e); })).noteRead('https://x.example/');
    new AllowedTargets(conversationTargetSink(() => undefined, () => 'thread:a', (e) => { events.push(e); })).noteRead('https://y.example/');
    new AllowedTargets(conversationTargetSink(() => undefined, () => 'thread:a', () => Promise.reject(new Error('closed')))).noteRead('https://z.example/');
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(2);
  });
});
