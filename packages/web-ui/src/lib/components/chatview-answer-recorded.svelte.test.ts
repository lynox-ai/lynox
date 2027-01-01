import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ANSWERED_RUNNING_KEY } from '../utils/answered-state.js';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// A question answered in another tab or on another device first: the reply to this page's click
// names the key the engine recorded (`idempotent`, `recorded`), and the chat shows that one, with a
// word that it was answered elsewhere, not the click.

// `svelte` resolves to its server entry under node, where `mount` throws; mount with the client entry.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
// Loaded after `vi.resetModules()` with the store and ChatView, so all share one runtime.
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

function sseStream(): { body: ReadableStream<Uint8Array>; send: (type: string, data: unknown) => void; close: () => void } {
	const enc = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return {
		body,
		send: (type, data) => ctrl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)),
		close: () => ctrl.close(),
	};
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let run: ReturnType<typeof sseStream>;
/** What the reply route answers to this page's click. */
let replyBody: Record<string, unknown>;
/** When set, the reply to that question waits until `releaseHeld` is called. */
let holdFor: string | null;
let releaseHeld: (body: Record<string, unknown>) => void;
let i18n: typeof import('../i18n.svelte.js');

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	i18n = await import('../i18n.svelte.js');
	replyBody = { ok: true };
	holdFor = null;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	run.close();
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

/** Starts a turn, has the engine ask its own yes/no, renders ChatView, returns the prompt bar. */
async function renderGuard(consent = 'guard', options = ['allow', 'deny']): Promise<HTMLElement> {
	run = sseStream();
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/sessions/t1/run')) return new Response(run.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/sessions/t1/reply')) {
			const { promptId } = JSON.parse(String(init?.body ?? '{}')) as { promptId?: string };
			if (holdFor !== null && promptId === holdFor) return new Promise<Response>((resolve) => { releaseHeld = (body) => resolve(json(body)); });
			return json(replyBody);
		}
		if (url.endsWith('/threads/t1')) return json({ thread: null });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	void store.sendMessage('clean up');
	await settle();
	run.send('prompt', { question: '⚠ Command: x', options, promptId: 'p1', agent: 'lynox', consent });
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	const bar = target.querySelector<HTMLElement>('[data-prompt-kind="permission"]');
	if (!bar) throw new Error('the prompt did not render — the fixture is wrong');
	return bar;
}

const click = async (bar: HTMLElement, text: string): Promise<void> => {
	const button = [...bar.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text);
	if (!button) throw new Error(`no button "${text}"`);
	button.click();
	await settle();
};

const running = (): HTMLElement | null => target.querySelector<HTMLElement>('[data-answered-running]');
const elsewhere = (root: ParentNode = target): string | null => root.querySelector('[data-answered-elsewhere]')?.textContent ?? null;

describe('a question answered elsewhere first', () => {
	for (const locale of ['de', 'en'] as const) {
		it(`${locale}: Deny clicked after another tab allowed: the chat says allowed, answered elsewhere`, async () => {
			i18n.setLocale(locale);
			replyBody = { ok: true, idempotent: true, recorded: 'allow' };
			const bar = await renderGuard();
			await click(bar, i18n.t('chat.deny'));
			expect(running()?.getAttribute('data-answered-running')).toBe('allowed');
			expect(running()?.textContent).toBe(i18n.t('chat.permission_running'));
			expect(elsewhere()).toBe(i18n.t('chat.answered_elsewhere'));
			// The word runs on in the status's own text, not as an item of its own beside the spinner.
			const text = running()?.parentElement;
			expect(text?.querySelector('[data-answered-elsewhere]')).not.toBeNull();
			expect(text?.querySelector('svg')).toBeNull();
			expect(text?.textContent).toBe(i18n.t('chat.permission_running') + i18n.t('chat.answered_elsewhere'));
			expect(target.textContent).not.toContain(i18n.t('chat.permission_denied_running'));
			const icon = running()?.closest('[role="status"]')?.querySelector('svg');
			expect(icon?.classList.contains('text-success')).toBe(true);

			// The next question arrives: the answered line above it names the recorded state too.
			run.send('prompt', { question: '⚠ Command: y', options: ['allow', 'deny'], promptId: 'p2', agent: 'lynox', consent: 'guard' });
			await settle();
			svelte.flushSync();
			const row = target.querySelector<HTMLElement>('[data-answered-row]');
			expect(row?.querySelector('[data-answered]')?.getAttribute('data-answered-state')).toBe('allowed');
			expect(row?.querySelector('[data-answered]')?.textContent).toBe(i18n.t('chat.answered_allowed'));
			expect(elsewhere(row ?? target)).toBe(i18n.t('chat.answered_elsewhere'));
		});

		it(`${locale}: Allow clicked after another tab denied: the chat says denied, answered elsewhere`, async () => {
			i18n.setLocale(locale);
			replyBody = { ok: true, idempotent: true, recorded: 'deny' };
			const bar = await renderGuard();
			await click(bar, i18n.t('chat.allow'));
			expect(running()?.getAttribute('data-answered-running')).toBe('denied');
			expect(running()?.textContent).toBe(i18n.t('chat.permission_denied_running'));
			expect(elsewhere()).toBe(i18n.t('chat.answered_elsewhere'));
		});
	}

	it('the first answer, and a retry of the same one, show the click without the word', async () => {
		for (const body of [{ ok: true }, { ok: true, idempotent: true, recorded: 'deny' }, { ok: true, idempotent: true }]) {
			replyBody = body;
			const bar = await renderGuard();
			await click(bar, i18n.t('chat.deny'));
			expect(running()?.getAttribute('data-answered-running'), JSON.stringify(body)).toBe('denied');
			expect(elsewhere(), JSON.stringify(body)).toBeNull();
			run.close();
			if (component) svelte.unmount(component);
			component = undefined;
			target.innerHTML = '';
			store.newChat();
		}
		run = sseStream();
	});

	it('a late reply to an earlier question leaves the line of the one answered since alone', async () => {
		holdFor = 'p1';
		replyBody = { ok: true };
		const bar = await renderGuard();
		await click(bar, i18n.t('chat.allow'));
		// The run goes on (another tab answered p1) and asks p2, which this page allows.
		run.send('prompt', { question: '⚠ Command: y', options: ['allow', 'deny'], promptId: 'p2', agent: 'lynox', consent: 'guard' });
		await settle();
		svelte.flushSync();
		const bar2 = target.querySelector<HTMLElement>('[data-prompt-kind="permission"]');
		if (!bar2) throw new Error('the second prompt did not render');
		await click(bar2, i18n.t('chat.allow'));
		expect(running()?.getAttribute('data-answered-running'), 'positive control: p2 was allowed here').toBe('allowed');
		// p1's reply arrives now and names a key other than p1's click and p2's state: p2's line stays as answered here.
		releaseHeld({ ok: true, idempotent: true, recorded: 'deny' });
		await settle();
		expect(running()?.getAttribute('data-answered-running')).toBe('allowed');
		expect(elsewhere()).toBeNull();
	});

	it('a recorded key without words (an adjust) takes the line down instead of showing the key', async () => {
		replyBody = { ok: true, idempotent: true, recorded: 'adjust' };
		const bar = await renderGuard('plan', ['proceed', 'adjust', 'cancel']);
		await click(bar, i18n.t('chat.consent.proceed'));
		expect(running()).toBeNull();
		// The run goes on after the adjust and asks what to change: the line above that question is
		// where the key would show (the answered line renders only while a question is open).
		run.send('prompt', { question: 'What should change?', promptId: 'p2', agent: 'lynox' });
		await settle();
		svelte.flushSync();
		expect(target.querySelector('[data-prompt-kind="permission"]'), 'positive control: the next question is open').not.toBeNull();
		expect(target.querySelector('[data-answered-row]')).toBeNull();
		expect(elsewhere()).toBeNull();
		expect(target.textContent).not.toContain('adjust');
	});

	it('skipped elsewhere: no running line is left that says the click', async () => {
		replyBody = { ok: true, idempotent: true, recorded: '__dismissed__' };
		const bar = await renderGuard();
		await click(bar, i18n.t('chat.allow'));
		expect(running()).toBeNull();
		expect(target.textContent).not.toContain(i18n.t('chat.permission_running'));
	});
});
