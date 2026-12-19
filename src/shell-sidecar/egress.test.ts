import { describe, it, expect } from 'vitest';
import {
  computeShellSet, credentialForms, denialLines, mintCredential, openShellEgress, redactCredential,
  MAX_DENIAL_LINES, MAX_SHELL_SET, typedHostReach, type AdminCall, type ShellPolicyInput,
} from './egress.js';
import { CRED_RE, MAX_TTL_S } from '../egress-proxy/registry.js';
import { guardedBaselineHostList, isGuardedBaselineHost, GATE_MEMBERSHIP_FOR_TESTS } from '../core/llm/endpoint-allowlist.js';
import { MAX_EXEC_TIMEOUT_MS } from './protocol.js';

const input = (over: Partial<ShellPolicyInput>): ShellPolicyInput => ({
  networkPolicy: 'guarded', allowedHosts: undefined, allowedWildcards: [], ackHosts: undefined, tainted: false, ...over,
});

describe('the set a shell call may reach', () => {
  it('allow-all and no policy are every host; deny-all and an unknown value are none', () => {
    expect(computeShellSet(input({ networkPolicy: 'allow-all' }))).toEqual({ kind: 'all' });
    expect(computeShellSet(input({ networkPolicy: undefined }))).toEqual({ kind: 'all' });
    expect(computeShellSet(input({ networkPolicy: 'deny-all' })).kind).toBe('none');
    expect(computeShellSet(input({ networkPolicy: 'open-sesame' as never })).kind).toBe('none');
  });

  it('guarded is the baseline, the floor and the acks, as exact names', () => {
    const s = computeShellSet(input({ allowedHosts: new Set(['floor.example']), ackHosts: new Set(['ack.example']) }));
    if (s.kind !== 'hosts') throw new Error(s.kind);
    expect(s.hosts).toContain('api.anthropic.com');
    expect(s.hosts).toContain('floor.example');
    expect(s.hosts).toContain('ack.example');
    expect(s.hosts).not.toContain('localhost');
    expect(s.hosts.filter((h) => /^[0-9.]+$/.test(h))).toEqual([]);
    expect(s.dropped, 'the baseline\'s own loopback entries are not named as dropped').toEqual([]);
  });

  it('allow-list is the floor only, without the baseline or the acks', () => {
    const s = computeShellSet(input({ networkPolicy: 'allow-list', allowedHosts: new Set(['only.example']), ackHosts: new Set(['ack.example']) }));
    expect(s).toEqual({ kind: 'hosts', hosts: ['only.example'], dropped: [] });
  });

  it('an entry the proxy cannot take is dropped and named, never widened or lower-cased', () => {
    const s = computeShellSet(input({
      networkPolicy: 'allow-list',
      allowedHosts: new Set(['ok.example', 'Upper.Example', '203.0.113.7', 'host.example:8443', 'trail.example.']),
      allowedWildcards: ['wild.example'],
    }));
    if (s.kind !== 'hosts') throw new Error(s.kind);
    expect(s.hosts).toEqual(['ok.example']);
    expect(s.dropped.sort()).toEqual(['*.wild.example', '203.0.113.7', 'Upper.Example', 'host.example:8443', 'trail.example.'].sort());
  });

  it('no wildcard list at all is no wildcards, not an error', () => {
    expect(computeShellSet(input({ networkPolicy: 'allow-list', allowedHosts: new Set(['a.example']), allowedWildcards: undefined })))
      .toEqual({ kind: 'hosts', hosts: ['a.example'], dropped: [] });
  });

  it('more names than the proxy takes is no network, not a cut list', () => {
    const many = new Set(Array.from({ length: MAX_SHELL_SET + 1 }, (_, i) => `h${String(i)}.example`));
    expect(computeShellSet(input({ networkPolicy: 'allow-list', allowedHosts: many })).kind).toBe('none');
    const enough = new Set(Array.from({ length: MAX_SHELL_SET }, (_, i) => `h${String(i)}.example`));
    expect(computeShellSet(input({ networkPolicy: 'allow-list', allowedHosts: enough })).kind).toBe('hosts');
  });

  it('the baseline list is the one Set the baseline predicate reads', () => {
    expect([...guardedBaselineHostList()].sort()).toEqual([...GATE_MEMBERSHIP_FOR_TESTS.exactHosts]);
    for (const h of guardedBaselineHostList()) expect(isGuardedBaselineHost(`https://${h}/`), h).toBe(true);
  });
});

describe('the credential', () => {
  it('is 43 base64url characters and fresh each time', () => {
    const a = mintCredential();
    expect(a).toMatch(CRED_RE);
    expect(mintCredential()).not.toBe(a);
  });

  it('is removed from text in every form a call might print it', () => {
    const cred = mintCredential();
    for (const form of credentialForms(cred)) {
      expect(redactCredential(`before ${form} after`, cred)).toBe('before [egress credential] after');
    }
    for (const plain of [`${cred}:x`, `${cred}:`, cred]) {
      expect(credentialForms(cred)).toContain(Buffer.from(plain).toString('base64'));
      expect(credentialForms(cred)).toContain(Buffer.from(plain).toString('base64url'));
    }
  });
});

describe('the denial lines', () => {
  const d = (over: Record<string, unknown>): Record<string, unknown> => ({ host: 'evil.example', port: 443, at: 1, reason: 'not-in-set', ...over });

  /** The texts a host outside the set gets, verbatim (U-779). */
  const SHELL_ONLY = 'not reachable from shell commands under the current network policy. Do not try other spellings. Tell the user in one sentence that if the owner of this instance writes this host name in this chat, shell commands in this chat may reach it from then on, sending data to it included, so the owner should write it only if they trust that host.';
  const EVERY_TOOL = 'not reachable from shell commands under the current network policy. Do not try other spellings. Tell the user in one sentence that if the owner of this instance writes this host name in this chat, every tool in this chat may reach it from then on, sending data to it included, so the owner should write it only if they trust that host.';
  const LIST_DECIDES = 'not on the operator\'s list of allowed hosts, and only that list decides. Writing this host name in the chat does not add it. Do not try other spellings. Tell the user in one sentence that only the operator of this instance can add this host to that list.';
  const SET_FULL = 'not reachable from shell commands under the current network policy, and writing it in the chat would not change that. Do not try other spellings. Tell the user in one sentence that only the operator of this instance can make it reachable for shell commands.';
  const BY_NAME_ONLY = 'shell commands reach hosts by name only, never by an IP address, and nothing in this chat or in the settings changes that. Do not try other spellings and do not look up a name for this address. Tell the user in one sentence that shell commands reach hosts only by name, so this needs the host\'s name instead of its address.';

  /** A floor that leaves no room for a typed host under guarded. */
  const fullFloor = (): Set<string> => {
    const base = computeShellSet(input({ networkPolicy: 'guarded' }));
    const baseCount = base.kind === 'hosts' ? base.hosts.length : 0;
    return new Set(Array.from({ length: MAX_SHELL_SET - baseCount }, (_, i) => `p${String(i)}.example`));
  };

  it('names each refused host once, with the reason', () => {
    expect(denialLines(JSON.stringify([d({}), d({ at: 2 }), d({ reason: 'port', port: 8443 })]), input({ networkPolicy: 'guarded' }))).toEqual([
      `- refused "evil.example" port 443: ${SHELL_ONLY}`,
      '- refused "evil.example" port 8443: only HTTPS on port 443 is allowed.',
    ]);
  });

  // One row per case: what writing the host in the chat would do, whether the set really takes it
  // then, and the line the refusal gives. The line and the set are asked of the same inputs.
  const rows: Array<[string, string, Partial<ShellPolicyInput>, 'shell' | 'every-tool' | 'none', boolean, string]> = [
    ['guarded', 'evil.example', { networkPolicy: 'guarded' }, 'shell', true, SHELL_ONLY],
    ['guarded after taint', 'evil.example', { networkPolicy: 'guarded', tainted: true }, 'shell', true, SHELL_ONLY],
    ['allow-all after taint', 'evil.example', { networkPolicy: 'allow-all', tainted: true }, 'every-tool', true, EVERY_TOOL],
    ['no policy after taint', 'evil.example', { networkPolicy: undefined, tainted: true }, 'every-tool', true, EVERY_TOOL],
    ['allow-list', 'evil.example', { networkPolicy: 'allow-list', allowedHosts: new Set(['only.example']) }, 'none', false, LIST_DECIDES],
    ['guarded, a full set', 'evil.example', { networkPolicy: 'guarded', allowedHosts: fullFloor() }, 'none', false, SET_FULL],
    ['guarded, an IPv4 address', '203.0.113.7', { networkPolicy: 'guarded' }, 'none', false, BY_NAME_ONLY],
    ['allow-all after taint, an IPv4 address', '203.0.113.7', { networkPolicy: 'allow-all', tainted: true }, 'none', false, BY_NAME_ONLY],
    ['allow-list, an IPv4 address', '203.0.113.7', { networkPolicy: 'allow-list', allowedHosts: new Set(['only.example']) }, 'none', false, BY_NAME_ONLY],
    ['guarded, an IPv6 address', '2001:db8::7', { networkPolicy: 'guarded' }, 'none', false, BY_NAME_ONLY],
  ];

  it.each(rows)('%s: %s — typing it admits %s, the set takes it: %s, and the line says so', (_name, host, over, reach, joins, text) => {
    const at = input(over);
    expect(typedHostReach(host, at)).toBe(reach);
    const set = computeShellSet({ ...at, typedHosts: [host] });
    expect(set.kind === 'all' || (set.kind === 'hosts' && set.hosts.includes(host))).toBe(joins);
    expect(denialLines(JSON.stringify([d({ host })]), at)).toEqual([`- refused ${JSON.stringify(host)} port 443: ${text}`]);
  });

  it('keeps the right end of a long host, where the name a reader judges it by is', () => {
    const host = `${'a'.repeat(150)}.attacker.example`;
    const [line] = denialLines(JSON.stringify([d({ host })]), input({ networkPolicy: 'guarded' }));
    expect(line).toContain(`"…${host.slice(-100)}"`);
    expect(line).toContain('attacker.example"');
    expect(line).not.toContain(`"${'a'.repeat(100)}`);
  });

  it('shows only the host of a raw URL, and nothing that is not printable', () => {
    expect(denialLines(JSON.stringify([d({ host: 'http://plain.example/p?token=1', port: 0, reason: 'plain-http' })]), input({})))
      .toEqual(['- refused "plain.example": only HTTPS is allowed; use https://.']);
    const [line] = denialLines(JSON.stringify([d({ host: 'a\nb\u202Ec' })]), input({}));
    expect(line).toContain('"a?b?c"');
  });

  it('leaves out anything that is not the denial shape', () => {
    expect(denialLines(JSON.stringify([d({ reason: 'made-up' }), d({ port: 70000 }), d({ port: 1.5 }), d({ host: 5 }), null, 'x']), input({}))).toEqual([]);
    expect(denialLines('not json', input({}))[0]).toContain('could not be read');
    expect(denialLines('{"a":1}', input({}))[0]).toContain('could not be read');
  });

  it('counts what it does not show', () => {
    const many = Array.from({ length: MAX_DENIAL_LINES + 3 }, (_, i) => d({ host: `h${String(i)}.example` }));
    const lines = denialLines(JSON.stringify(many), input({}));
    expect(lines).toHaveLength(MAX_DENIAL_LINES + 1);
    expect(lines.at(-1)).toBe('- and 3 more');
  });
});

describe('one call against the registration listener', () => {
  function fakeAdmin(answers: Partial<Record<'PUT' | 'DELETE' | 'GET', { status: number; body?: string } | 'throw'>>): { admin: AdminCall; calls: string[]; bodies: string[] } {
    const calls: string[] = [];
    const bodies: string[] = [];
    const admin: AdminCall = (method, path, body) => {
      calls.push(`${method} ${path.split('/')[1]!}`);
      if (body !== undefined) bodies.push(body);
      const a = answers[method] ?? { status: 204 };
      if (a === 'throw') return Promise.reject(new Error('egress proxy: not reachable'));
      return Promise.resolve({ status: a.status, body: a.body ?? '' });
    };
    return { admin, calls, bodies };
  }
  const config = { secret: 's', adminUrl: undefined, shellProxy: undefined };

  it('registers with the capped timeout plus five seconds, the run and the session', async () => {
    const { admin, bodies } = fakeAdmin({});
    await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 5000, run: 'r1', session: 's1', config, admin });
    expect(JSON.parse(bodies[0]!)).toEqual({ set: '*', ttl_s: 10, run: 'r1', session: 's1' });
    const { admin: a2, bodies: b2 } = fakeAdmin({});
    await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 0, run: undefined, session: undefined, config, admin: a2 });
    expect(JSON.parse(b2[0]!)).toEqual({ set: '*', ttl_s: Math.ceil(MAX_EXEC_TIMEOUT_MS / 1000) + 5, run: 'none', session: 'none' });
    expect(Math.ceil(MAX_EXEC_TIMEOUT_MS / 1000) + 5).toBe(MAX_TTL_S);
  });

  it('revokes before it reads the denials', async () => {
    const { admin, calls } = fakeAdmin({ GET: { status: 200, body: '[]' } });
    const e = await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 1000, run: 'r', session: 's', config, admin });
    await e!.finish();
    expect(calls).toEqual(['PUT cred', 'DELETE cred', 'GET denials']);
  });

  it('revokes even when the registration failed here, since it may have landed there', async () => {
    const { admin, calls } = fakeAdmin({ PUT: 'throw' });
    const e = await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 1000, run: 'r', session: 's', config, admin });
    expect(e!.env).toEqual({});
    const tail = await e!.finish();
    expect(calls).toEqual(['PUT cred', 'DELETE cred']);
    expect(tail).toContain('this command had no network: the egress proxy could not be reached (not reachable)');
  });

  it('a credential the proxy no longer knows is named as lost, not as unreadable', async () => {
    const { admin } = fakeAdmin({ GET: { status: 404 } });
    const e = await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 1000, run: 'r', session: 's', config, admin });
    expect(await e!.finish()).toContain('lost this command\'s credential');
  });

  it('a call without refusals and without notes gets nothing added', async () => {
    const { admin } = fakeAdmin({ GET: { status: 200, body: '[]' } });
    const e = await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 1000, run: 'r', session: 's', config, admin });
    expect(await e!.finish()).toBe('');
  });

  it('a shell proxy that is not host:port gives no network and registers nothing', async () => {
    const { admin, calls } = fakeAdmin({});
    const e = await openShellEgress({ policy: input({ networkPolicy: 'allow-all' }), timeoutMs: 1000, run: 'r', session: 's', config: { ...config, shellProxy: 'user@evil:1/x' }, admin });
    expect(e!.env).toEqual({});
    expect(calls).toEqual([]);
  });

  it('no secret is no egress proxy at all', async () => {
    const { admin, calls } = fakeAdmin({});
    expect(await openShellEgress({ policy: input({}), timeoutMs: 1, run: 'r', session: 's', config: { ...config, secret: '' }, admin })).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('the hosts the owner typed join the set', () => {
  it('before taint they join under guarded only: allow-list keeps the operator\'s list, allow-all and deny-all are unchanged', () => {
    const typedHosts = ['news.example', 'shop.example'];
    const g = computeShellSet(input({ networkPolicy: 'guarded', typedHosts }));
    expect(g.kind === 'hosts' && g.hosts).toEqual(expect.arrayContaining(typedHosts));
    const l = computeShellSet(input({ networkPolicy: 'allow-list', allowedHosts: new Set(['only.example']), typedHosts }));
    expect(l.kind === 'hosts' && l.hosts).toEqual(['only.example']);
    expect(computeShellSet(input({ networkPolicy: 'allow-all', typedHosts }))).toEqual({ kind: 'all' });
    expect(computeShellSet(input({ networkPolicy: 'deny-all', typedHosts })).kind).toBe('none');
  });

  it('fills only the room the policy leaves, newest first, and never turns the set into none', () => {
    const base = computeShellSet(input({ networkPolicy: 'guarded' }));
    const baseCount = base.kind === 'hosts' ? base.hosts.length : 0;
    const policy = new Set(Array.from({ length: MAX_SHELL_SET - 1 - baseCount }, (_, i) => `p${String(i)}.example`));
    const s = computeShellSet(input({ networkPolicy: 'guarded', allowedHosts: policy, typedHosts: ['old.example', 'new.example'] }));
    expect(s.kind).toBe('hosts');
    if (s.kind !== 'hosts') return;
    expect(s.hosts).toHaveLength(MAX_SHELL_SET);
    expect(s.hosts).toContain('new.example');
    expect(s.hosts).not.toContain('old.example');
    expect(s.hosts).toContain('p0.example');
  });

  it('skips what the proxy cannot take, without naming it as a policy entry', () => {
    const base = computeShellSet(input({ networkPolicy: 'guarded' }));
    const s = computeShellSet(input({ networkPolicy: 'guarded', typedHosts: ['10.0.0.1', '*.wild.example', 'Upper.Example', 'ok.example'] }));
    if (base.kind !== 'hosts' || s.kind !== 'hosts') throw new Error('expected host sets');
    expect(s.hosts).toEqual([...base.hosts, 'ok.example'].sort());
    expect(s.dropped).toEqual(base.dropped);
  });
});

describe('after taint the set is what the engine counts for a read', () => {
  const floor = new Set(['floor.example']);
  const ack = new Set(['ack.example']);
  const typedHosts = ['typed.example'];
  const baseline = (): string[] => {
    const b = computeShellSet(input({ networkPolicy: 'guarded' }));
    if (b.kind !== 'hosts') throw new Error('expected a host set');
    return b.hosts;
  };

  it('guarded: baseline, floor and typed hosts, without a connected API\'s host', () => {
    const s = computeShellSet(input({ networkPolicy: 'guarded', allowedHosts: floor, ackHosts: ack, typedHosts, tainted: true }));
    expect(s).toEqual({ kind: 'hosts', hosts: [...baseline(), 'floor.example', 'typed.example'].sort(), dropped: [] });
    // Before taint the connected API's host is in.
    const clean = computeShellSet(input({ networkPolicy: 'guarded', allowedHosts: floor, ackHosts: ack, typedHosts }));
    expect(clean.kind === 'hosts' && clean.hosts).toContain('ack.example');
  });

  it('allow-all and no policy: no longer every host, but baseline, floor and typed hosts', () => {
    for (const networkPolicy of ['allow-all', undefined] as const) {
      const s = computeShellSet(input({ networkPolicy, allowedHosts: floor, ackHosts: ack, typedHosts, tainted: true }));
      expect(s).toEqual({ kind: 'hosts', hosts: [...baseline(), 'floor.example', 'typed.example'].sort(), dropped: [] });
    }
  });

  it('allow-all: a floor wildcard is dropped and named, as under guarded', () => {
    const s = computeShellSet(input({ networkPolicy: 'allow-all', allowedWildcards: ['wild.example'], tainted: true }));
    expect(s.kind === 'hosts' && s.dropped).toEqual(['*.wild.example']);
  });

  it('allow-list: the list as is, typed hosts do not join', () => {
    const s = computeShellSet(input({ networkPolicy: 'allow-list', allowedHosts: floor, ackHosts: ack, typedHosts, tainted: true }));
    expect(s).toEqual({ kind: 'hosts', hosts: ['floor.example'], dropped: [] });
  });

  it('deny-all: none', () => {
    expect(computeShellSet(input({ networkPolicy: 'deny-all', allowedHosts: floor, typedHosts, tainted: true })).kind).toBe('none');
  });
});
