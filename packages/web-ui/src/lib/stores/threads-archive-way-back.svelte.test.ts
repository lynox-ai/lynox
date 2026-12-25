import { describe, it, expect, vi, afterEach } from 'vitest';

// Archiving a chat keeps its way back to the chat it was opened from (restoring it brings the way
// back again); deleting a chat drops it with the chat's saved copy.

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));
const dropped: Array<[string, { keepOrigin?: boolean } | undefined]> = [];
vi.mock('./chat.svelte.js', () => ({
	dropPersistedThread: (id: string, opts?: { keepOrigin?: boolean }) => { dropped.push([id, opts]); },
	forgetDroppedThread: () => {},
}));

describe('the way back when a chat is archived or deleted', () => {
	afterEach(() => { vi.unstubAllGlobals(); dropped.length = 0; });

	it('an archived chat keeps it', async () => {
		const store = await import('./threads.svelte.js');
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
		await store.archiveThread('t2');
		expect(dropped).toEqual([['t2', { keepOrigin: true }]]);
	});

	it('a deleted chat does not', async () => {
		const store = await import('./threads.svelte.js');
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
		await store.deleteThread('t2');
		expect(dropped).toHaveLength(1);
		expect(dropped[0]?.[0]).toBe('t2');
		expect(dropped[0]?.[1]?.keepOrigin).not.toBe(true);
	});
});
