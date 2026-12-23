import { describe, it, expect } from 'vitest';
import { foldInterfacePolls } from './access-trail-fold.js';

type E =
	| { id: string; kind: 'event'; at: string; auto?: true; count?: number; until?: string; who: string; phase?: string; action?: string; target?: string | null; runId?: string }
	| { id: string; kind: 'step'; at: string; who: string };
const poll = (id: string, at: string, who = 'ida'): E => ({ id, kind: 'event', at, auto: true, who });

describe('foldInterfacePolls', () => {
	it('names the oldest and newest time of a group, also when the reads are out of order', () => {
		// A page loaded later is appended, so its reads can stand after older ones.
		const [group] = foldInterfacePolls([
			poll('a', '2026-10-28T10:05:00.000Z'),
			poll('b', '2026-10-28T10:09:00.000Z'),
			poll('c', '2026-10-28T10:01:00.000Z'),
		], (e) => e.who);
		expect(group).toMatchObject({ kind: 'polls', from: '2026-10-28T10:01:00.000Z', to: '2026-10-28T10:09:00.000Z' });
	});

	it('keeps every read, and every other entry single', () => {
		const step: E = { id: 's', kind: 'step', at: '2026-10-28T10:03:00.000Z', who: 'ida' };
		const out = foldInterfacePolls([poll('a', '2026-10-28T10:04:00.000Z'), step, poll('b', '2026-10-28T10:02:00.000Z')], (e) => e.who);
		expect(out.map((i) => (i.kind === 'entry' ? i.entry.id : i.entries.map((e) => e.id).join('')))).toEqual(['a', 's', 'b']);
	});

	it('counts a day row as the reads it stands for, and spans to its last read', () => {
		// A day row: the engine folded 40 reads of 20 October into one, after 30 days.
		const day: E = { id: 'd', kind: 'event', at: '2026-10-20T08:00:00.000Z', until: '2026-10-20T17:00:00.000Z', count: 40, auto: true, who: 'ida' };
		const [group] = foldInterfacePolls([poll('a', '2026-10-20T07:00:00.000Z'), day], (e) => e.who);
		expect(group).toMatchObject({ kind: 'polls', reads: 41, from: '2026-10-20T07:00:00.000Z', to: '2026-10-20T17:00:00.000Z' });
	});

	it('leaves one marked read as an entry, a day row too: one entry is no group (U-306 N1)', () => {
		const step: E = { id: 's', kind: 'step', at: '2026-10-28T10:03:00.000Z', who: 'ida' };
		const day: E = { id: 'd', kind: 'event', at: '2026-10-20T08:00:00.000Z', until: '2026-10-20T17:00:00.000Z', count: 40, auto: true, who: 'ida' };
		const out = foldInterfacePolls([poll('a', '2026-10-28T10:04:00.000Z'), step, day], (e) => e.who);
		expect(out.map((i) => i.kind)).toEqual(['entry', 'entry', 'entry']);
		expect(foldInterfacePolls([poll('a', '2026-10-28T10:04:00.000Z'), poll('b', '2026-10-28T10:03:00.000Z')], (e) => e.who).map((i) => i.kind)).toEqual(['polls']);
	});

	it('counts single reads one each', () => {
		const [group] = foldInterfacePolls([poll('a', '2026-10-28T10:05:00.000Z'), poll('b', '2026-10-28T10:09:00.000Z')], (e) => e.who);
		expect(group).toMatchObject({ kind: 'polls', reads: 2 });
	});
});

describe('the same read made again, one line with a count (U-306 C)', () => {
	const read = (id: string, at: string, over: Partial<Extract<E, { kind: 'event' }>> = {}): E =>
		({ id, kind: 'event', at, who: 'ida', phase: 'read', action: 'GET /api/bulk/runs/:id', target: '/api/bulk/runs/b1', ...over });
	const shape = (out: ReturnType<typeof foldInterfacePolls<E>>): string[] =>
		out.map((i) => (i.kind === 'entry' ? i.entry.id : `${i.kind}:${i.entries.map((e) => e.id).join('')}`));

	it('folds the same read of the same person, route and target, one after the other, and spans it', () => {
		const out = foldInterfacePolls([
			read('a', '2026-11-28T10:03:00.000Z'), read('b', '2026-11-28T10:02:00.000Z'), read('c', '2026-11-28T10:01:00.000Z'),
		], (e) => e.who);
		expect(shape(out)).toEqual(['repeat:abc']);
		expect(out[0]).toMatchObject({ kind: 'repeat', id: 'repeat:a', from: '2026-11-28T10:01:00.000Z', to: '2026-11-28T10:03:00.000Z' });
	});

	it('keeps a read single when the target, the route, the person or the phase differs, or another entry stands between', () => {
		const step: E = { id: 's', kind: 'step', at: '2026-11-28T10:00:30.000Z', who: 'ida' };
		expect(shape(foldInterfacePolls([read('a', '2026-11-28T10:02:00.000Z'), read('b', '2026-11-28T10:01:00.000Z', { target: '/api/bulk/runs/b2' })], (e) => e.who))).toEqual(['a', 'b']);
		expect(shape(foldInterfacePolls([read('a', '2026-11-28T10:02:00.000Z'), read('b', '2026-11-28T10:01:00.000Z', { action: 'GET /api/bulk/runs/:id/targets' })], (e) => e.who))).toEqual(['a', 'b']);
		expect(shape(foldInterfacePolls([read('a', '2026-11-28T10:02:00.000Z'), read('b', '2026-11-28T10:01:00.000Z', { who: 'eva' })], (e) => e.who))).toEqual(['a', 'b']);
		expect(shape(foldInterfacePolls([read('a', '2026-11-28T10:02:00.000Z'), read('b', '2026-11-28T10:01:00.000Z', { phase: 'refused' })], (e) => e.who))).toEqual(['a', 'b']);
		expect(shape(foldInterfacePolls([read('a', '2026-11-28T10:02:00.000Z'), step, read('b', '2026-11-28T10:00:00.000Z')], (e) => e.who))).toEqual(['a', 's', 'b']);
	});

	it('keeps the reads of one target by two bulk runs apart, and folds the repeats within each run', () => {
		const gid = 'POST shop.example.myshopify.com/admin/api/2026-10/graphql.json shopify_product_read gid://shopify/Product/7';
		const bulk = (id: string, minute: number, runId: string): E => read(id, `2026-11-28T10:0${String(minute)}:00.000Z`, { action: 'bulk:read', target: gid, runId });
		expect(shape(foldInterfacePolls([bulk('a', 4, 'run-2'), bulk('b', 3, 'run-2'), bulk('c', 2, 'run-1'), bulk('d', 1, 'run-1')], (e) => e.who)))
			.toEqual(['repeat:ab', 'repeat:cd']);
		expect(shape(foldInterfacePolls([bulk('a', 2, 'run-2'), bulk('b', 1, 'run-1')], (e) => e.who))).toEqual(['a', 'b']);
	});

	it('spans the status polls between two equal reads: one repeat line, the polls after it as their own group', () => {
		const out = foldInterfacePolls([
			read('a', '2026-11-28T10:03:00.000Z'), poll('p', '2026-11-28T10:02:30.000Z'), read('b', '2026-11-28T10:02:00.000Z'),
		], (e) => e.who);
		expect(shape(out)).toEqual(['repeat:ab', 'p']);
		expect(out[0]).toMatchObject({ id: 'repeat:a', from: '2026-11-28T10:02:00.000Z', to: '2026-11-28T10:03:00.000Z' });
	});

	it('keeps two lines when another read stands between the equal reads, polls or not', () => {
		const other = read('o', '2026-11-28T10:02:40.000Z', { target: '/api/bulk/runs/b2' });
		expect(shape(foldInterfacePolls([read('a', '2026-11-28T10:03:00.000Z'), other, read('b', '2026-11-28T10:02:00.000Z')], (e) => e.who)))
			.toEqual(['a', 'o', 'b']);
		expect(shape(foldInterfacePolls([
			read('a', '2026-11-28T10:03:00.000Z'), poll('p', '2026-11-28T10:02:50.000Z'), other, poll('q', '2026-11-28T10:02:20.000Z'), read('b', '2026-11-28T10:02:00.000Z'),
		], (e) => e.who))).toEqual(['a', 'p', 'o', 'q', 'b']);
	});

	it('keeps every poll, one group for the same person on both sides of a read the repeat took in', () => {
		const out = foldInterfacePolls([
			read('a', '2026-11-28T10:05:00.000Z'), poll('p', '2026-11-28T10:04:30.000Z'), poll('q', '2026-11-28T10:04:00.000Z'),
			read('b', '2026-11-28T10:03:00.000Z'), poll('r', '2026-11-28T10:02:30.000Z'), read('c', '2026-11-28T10:02:00.000Z'),
		], (e) => e.who);
		expect(shape(out)).toEqual(['repeat:abc', 'polls:pqr']);
		expect(out[1]).toMatchObject({ kind: 'polls', reads: 3, from: '2026-11-28T10:02:30.000Z', to: '2026-11-28T10:04:30.000Z' });
	});

	it('keeps the polls of two people apart when a repeat spans them', () => {
		const out = foldInterfacePolls([
			read('a', '2026-11-28T10:05:00.000Z'), poll('p', '2026-11-28T10:04:30.000Z', 'eva'), read('b', '2026-11-28T10:03:00.000Z'), poll('q', '2026-11-28T10:02:30.000Z'),
		], (e) => e.who);
		expect(shape(out)).toEqual(['repeat:ab', 'p', 'q']);
	});

	it('leaves a marked read to the status group, never to a repeat line', () => {
		const out = foldInterfacePolls([read('a', '2026-11-28T10:02:00.000Z', { auto: true }), read('b', '2026-11-28T10:01:00.000Z', { auto: true })], (e) => e.who);
		expect(shape(out)).toEqual(['polls:ab']);
	});
});
