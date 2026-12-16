import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The way back from a chat opened with "Plan in a new chat", as ChatView draws it: after the new
// chat's first answer, a strip offers to remember the results for the shop chat and to go back to
// it. Going back opens the old chat with a fixed sentence in the input, unsent; the strip shows
// only while the thread list holds the old chat as one that only reads.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app') }) }));
/** What ChatView handed to `afterNavigate`: a test calls it where a navigation would. */
const nav = vi.hoisted(() => ({ after: [] as Array<() => void> }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(), afterNavigate: vi.fn((cb: () => void) => { nav.after.push(cb); }), beforeNavigate: vi.fn(), onNavigate: vi.fn(), invalidate: vi.fn(), invalidateAll: vi.fn(),
}));
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string }) => {
		const el = document.createElement('div');
		el.className = 'md-probe';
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
let runBodies: Array<Record<string, unknown>>;
/** Whether the server says a thread only reads. */
let contained: Record<string, boolean>;
/** What the thread list holds. */
let listed: Array<Record<string, unknown>>;
let sessionCount: number;
/** While set, the next run streams its text and ends only once it resolves. */
let holdRun: Promise<void> | null;

function serve(): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) {
			const body = init?.body ? (JSON.parse(String(init.body)) as { threadId?: unknown }) : {};
			if (typeof body.threadId === 'string') return json({ sessionId: body.threadId });
			sessionCount++;
			return json({ sessionId: `t${sessionCount}` });
		}
		if (url.endsWith('/run')) {
			runBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			const enc = new TextEncoder();
			const hold = holdRun;
			holdRun = null;
			const body = new ReadableStream<Uint8Array>({
				async start(c) {
					c.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ agent: 'lynox', text: 'Antwort.' })}\n\n`));
					if (hold) await hold;
					c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ agent: 'lynox' })}\n\n`));
					c.close();
				},
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.includes('/threads?')) return json({ threads: listed });
		const thread = /\/threads\/([^/?]+)$/.exec(url);
		if (thread && (init?.method ?? 'GET') === 'GET') {
			const on = contained[thread[1]!] === true;
			return json({ thread: { skip_extraction: on ? 1 : 0, contained: on } });
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
}

const row = (id: string, on: boolean): Record<string, unknown> => ({
	id, title: id, model_tier: 'balanced', message_count: 2, total_cost_usd: 0, is_archived: 0, is_favorite: 0,
	skip_extraction: on ? 1 : 0, contained: on, is_unread: 0, created_at: '2026-12-16 10:00:00', updated_at: '2026-12-16 10:00:00',
});

/** A chat that only reads (t1), "Plan in a new chat", the new chat's first run (t2), then ChatView. */
async function newChatFromShopChat(shopListedAsContained = true, newChatContained = false): Promise<void> {
	contained = { t1: true, t2: newChatContained };
	await store.sendMessage('Zeig mir Produkte mit schwachen Beschreibungen', undefined, undefined, { typed: true });
	await settle();
	store.planInNewChat();
	await store.sendMessage(store.getContainedPrefill() ?? '', undefined, undefined, { typed: true });
	await settle();
	expect(store.getSessionId(), 'positive control: the new chat is t2').toBe('t2');
	listed = [row('t2', newChatContained), row('t1', shopListedAsContained)];
	await (await import('../stores/threads.svelte.js')).loadThreads();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
}

const strip = (): Element | null => target.querySelector('[data-way-back]');
const click = (sel: string): void => { (target.querySelector(sel) as HTMLButtonElement).click(); };

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	target = document.createElement('div');
	document.body.appendChild(target);
	runBodies = [];
	nav.after.length = 0;
	contained = {};
	listed = [];
	sessionCount = 0;
	holdRun = null;
	serve();
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

describe('ChatView in a chat opened with "Plan in a new chat"', () => {
	it('offers to remember the results and to go back, after the first answer', async () => {
		await newChatFromShopChat();
		expect(strip()).not.toBeNull();
		expect(target.querySelector('[data-way-back-remember]')).not.toBeNull();
		expect(target.querySelector('[data-way-back-open]')).not.toBeNull();
	});

	it('hides the strip while a run goes, and shows it again once it ended', async () => {
		await newChatFromShopChat();
		expect(strip(), 'positive control: shown after the first answer').not.toBeNull();
		let end!: () => void;
		holdRun = new Promise<void>((r) => { end = r; });
		const sending = store.sendMessage('Und die Titel?', undefined, undefined, { typed: true });
		await settle();
		svelte.flushSync();
		expect(store.getIsStreaming(), 'positive control: the run goes').toBe(true);
		expect(strip()).toBeNull();
		end();
		await sending;
		await settle();
		svelte.flushSync();
		expect(store.getIsStreaming()).toBe(false);
		expect(strip()).not.toBeNull();
	});

	it('goes back to the shop chat with the sentence in the input, and sends nothing', async () => {
		await newChatFromShopChat();
		const { t } = await import('../i18n.svelte.js');
		const sent = runBodies.length;
		click('[data-way-back-open]');
		svelte.flushSync();
		await settle();
		expect(store.getSessionId()).toBe('t1');
		expect((target.querySelector('textarea') as HTMLTextAreaElement).value).toBe(t('contained.way_back_prefill'));
		expect(runBodies.length).toBe(sent);
		// In the shop chat there is no way back of its own.
		expect(strip()).toBeNull();
	});

	it('does not carry the sentence into the next chat opened from the sidebar', async () => {
		await newChatFromShopChat();
		const { t } = await import('../i18n.svelte.js');
		click('[data-way-back-open]');
		svelte.flushSync();
		await settle();
		const input = (): string => (target.querySelector('textarea') as HTMLTextAreaElement).value;
		expect(input(), 'positive control: the sentence is in the shop chat\'s input').toBe(t('contained.way_back_prefill'));
		// The sidebar navigates first, then opens the chat: the navigation copies what the store
		// still holds into the composer.
		expect(nav.after.length, 'positive control: ChatView listens for navigations').toBeGreaterThan(0);
		for (const cb of nav.after) cb();
		svelte.flushSync();
		expect(input(), 'positive control: the navigation put the sentence back').toBe(t('contained.way_back_prefill'));
		void store.resumeThread('t3');
		svelte.flushSync();
		await settle();
		expect(store.getSessionId()).toBe('t3');
		expect(input()).toBe('');
	});

	it('keeps what the user wrote over the sentence when another chat opens', async () => {
		await newChatFromShopChat();
		click('[data-way-back-open]');
		svelte.flushSync();
		await settle();
		const area = target.querySelector('textarea') as HTMLTextAreaElement;
		area.value = 'Meine eigenen Worte';
		area.dispatchEvent(new Event('input', { bubbles: true }));
		svelte.flushSync();
		void store.resumeThread('t3');
		svelte.flushSync();
		await settle();
		expect(area.value).toBe('Meine eigenen Worte');
	});

	it('in a new chat that read store data itself: only the way back, no promise to remember', async () => {
		await newChatFromShopChat(true, true);
		expect(store.getThreadContained(), 'positive control: the new chat only reads').toBe(true);
		expect(strip()).not.toBeNull();
		expect(target.querySelector('[data-way-back-open]')).not.toBeNull();
		expect(target.querySelector('[data-way-back-remember]')).toBeNull();
		const { t } = await import('../i18n.svelte.js');
		expect(strip()?.textContent).not.toContain(t('contained.way_back_note'));
	});

	it('sends the fixed request to remember, as the app\'s text and without a context', async () => {
		await newChatFromShopChat();
		const { t } = await import('../i18n.svelte.js');
		click('[data-way-back-remember]');
		await settle();
		const last = runBodies[runBodies.length - 1]!;
		expect(last['task']).toBe(t('contained.way_back_remember_task'));
		expect(last['typed']).toBeUndefined();
		expect(last['context']).toBeUndefined();
		expect(store.getSessionId()).toBe('t2');
	});

	it('shows no strip when the list no longer holds the old chat as one that only reads', async () => {
		await newChatFromShopChat(false);
		expect(store.getWayBackOrigin(), 'positive control: the way back is kept').toBe('t1');
		expect(strip()).toBeNull();
	});

	it('shows no strip in a chat that was not opened from one that only reads', async () => {
		contained = { t1: false };
		await store.sendMessage('Hallo', undefined, undefined, { typed: true });
		await settle();
		listed = [row('t1', false)];
		await (await import('../stores/threads.svelte.js')).loadThreads();
		const { default: ChatView } = await import('./ChatView.svelte');
		component = svelte.mount(ChatView, { target });
		svelte.flushSync();
		await settle();
		expect(target.querySelector('.md-probe'), 'positive control: the answer is shown').not.toBeNull();
		expect(strip()).toBeNull();
	});
});
