import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The line under a message whose send failed, as ChatView draws it: "no response" when no answer
// came and the server may hold the message, "not sent" only when the server answered that it did not
// take it.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app') }) }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(), afterNavigate: vi.fn(), beforeNavigate: vi.fn(), onNavigate: vi.fn(), invalidate: vi.fn(), invalidateAll: vi.fn(),
}));
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string }) => {
		const el = document.createElement('div');
		el.textContent = props.content;
		anchor.before(el);
	},
}));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let i18n: typeof import('../i18n.svelte.js');
let runPosts: number;

/** How the send that starts the turn ends: thrown before any answer, or answered with a status. */
type RunAnswer = { kind: 'network' } | { kind: 'status'; status: number; body: unknown } | { kind: 'session'; status: number };

function serve(answer: RunAnswer): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return answer.kind === 'session' ? json({ error: 'refused' }, answer.status) : json({ sessionId: 't1' });
		if (url.endsWith('/run')) {
			runPosts++;
			if (answer.kind === 'network') throw new TypeError('Failed to fetch');
			if (answer.kind === 'session') throw new Error('no run is sent after a refused session');
			return json(answer.body, answer.status);
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		if (url.endsWith('/tasks')) return json({ tasks: [] });
		if (url.endsWith('/api-profiles')) return json({ profiles: [] });
		return json({});
	}));
}

async function failedTurn(answer: RunAnswer): Promise<void> {
	serve(answer);
	await store.sendMessage('Schick Anna das Angebot', undefined, undefined, { typed: true });
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
}

const shown = (key: string): boolean => (target.textContent ?? '').includes(i18n.t(key));
const theMessage = () => store.getMessages().find((m) => m.role === 'user');

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	i18n = await import('../i18n.svelte.js');
	target = document.createElement('div');
	document.body.appendChild(target);
	runPosts = 0;
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

describe('the line under a message whose send failed', () => {
	it('says no response, not not sent, when the connection failed before any answer', async () => {
		await failedTurn({ kind: 'network' });
		expect(runPosts, 'positive control: the send was made').toBe(1);
		// The case under test: failed before the server answered, so it may hold the message.
		expect(theMessage()?.failed).toBe(true);
		expect(theMessage()?.sendUnconfirmed).toBe(true);
		expect(shown('chat.send_no_response')).toBe(true);
		expect(shown('chat.send_failed')).toBe(false);
		// The banner still names the lost connection.
		expect(store.getChatError()).toBe(i18n.t('chat.error_connection'));
	});

	it('says not sent when the server answered that it did not take the message', async () => {
		await failedTurn({ kind: 'status', status: 400, body: { error: 'Bad request' } });
		expect(runPosts, 'positive control: the send was made').toBe(1);
		expect(theMessage()?.failed).toBe(true);
		expect(theMessage()?.sendUnconfirmed).not.toBe(true);
		expect(shown('chat.send_failed')).toBe(true);
		expect(shown('chat.send_no_response')).toBe(false);
	});

	for (const status of [429, 500, 410]) {
		it(`says not sent when the server answered ${status} to the request for a session`, async () => {
			await failedTurn({ kind: 'session', status });
			// The server's answer to the session request ended the turn: no run was asked for.
			expect(runPosts).toBe(0);
			expect(theMessage()?.failed).toBe(true);
			expect(theMessage()?.sendUnconfirmed).not.toBe(true);
			expect(shown('chat.send_failed')).toBe(true);
			expect(shown('chat.send_no_response')).toBe(false);
		});
	}

	it('still says no response when the instance answered 502 without a code', async () => {
		await failedTurn({ kind: 'status', status: 502, body: { error: 'Bad gateway' } });
		expect(theMessage()?.failed).toBe(true);
		expect(theMessage()?.noResponse).toBe(true);
		expect(shown('chat.send_no_response')).toBe(true);
		expect(shown('chat.send_failed')).toBe(false);
	});
});
