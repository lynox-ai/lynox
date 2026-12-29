// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { it, expect, vi, beforeEach, afterEach } from 'vitest';

// The engine marks the code block it sets around a request's body (`onBoxBlock`) as shown on the
// instance only. The card needs that mark to show the block as one block (`splitPromptHead`), so the
// store keeps it when it reads the segments off the wire, and only as `true`.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let store: Store;
let pending: unknown;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	pending = { pending: false };
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json(pending);
		if (url.endsWith('/run')) return new Response(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		return json({ messages: [], activeRun: null });
	}));
	await store.sendMessage('first');
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('keeps the mark of the engine\'s code block on the segments, and only when it is true', async () => {
	pending = {
		pending: true, promptId: 'p1', promptType: 'ask_user', question: 'Q', options: ['allow', 'deny'],
		segments: [
			{ kind: 'frame', text: 'Allow?' },
			{ kind: 'frame', text: '\n\n```\n', onBoxOnly: true },
			{ kind: 'value', text: '{"a":1}', onBoxOnly: true },
			{ kind: 'frame', text: '\n```', onBoxOnly: 'yes' },
		],
	};
	await store.checkPendingPrompt();
	expect(store.getPendingPermission()?.segments).toEqual([
		{ kind: 'frame', text: 'Allow?' },
		{ kind: 'frame', text: '\n\n```\n', onBoxOnly: true },
		{ kind: 'value', text: '{"a":1}', onBoxOnly: true },
		{ kind: 'frame', text: '\n```' },
	]);
});

it('keeps the mark of a sentence the folded line keeps, and only when it is true', async () => {
	pending = {
		pending: true, promptId: 'p1', promptType: 'ask_user', question: 'Q', options: ['allow', 'deny'],
		segments: [
			{ kind: 'frame', text: 'Read the page on ' },
			{ kind: 'value', text: 'a.ch', shortLine: true },
			{ kind: 'frame', text: ' This address carries another address.', shortLine: true },
			{ kind: 'frame', text: ' Rest.', shortLine: 1 },
		],
	};
	await store.checkPendingPrompt();
	expect(store.getPendingPermission()?.segments).toEqual([
		{ kind: 'frame', text: 'Read the page on ' },
		{ kind: 'value', text: 'a.ch', shortLine: true },
		{ kind: 'frame', text: ' This address carries another address.', shortLine: true },
		{ kind: 'frame', text: ' Rest.' },
	]);
});
