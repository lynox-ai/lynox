import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// A tool row says ✓ only when the call did what was asked (U-291). A call that returned without
// doing it (a soft failure) shows a muted "unsuccessful" in place of the ✓; a hard error keeps ✗.
// Seeded as the server sends a reopened chat, so this is the state after a reload.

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
let t: (key: string) => string;

function serve(route: (url: string) => Response | undefined): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		const r = route(url);
		if (r) return r;
		if (url.endsWith('/sessions')) return json({ sessionId: 'shop' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
}

async function openThenRender(id: string): Promise<void> {
	await store.resumeThread(id);
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	t = (await import('../i18n.svelte.js')).t;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

function message(toolCalls: Array<Record<string, unknown>>): unknown {
	return {
		seq: 0, role: 'assistant', content: '', created_at: '2026-11-16T10:00:00Z',
		blocks: toolCalls.map((_, index) => ({ type: 'tool_call', index })),
		toolCalls,
	};
}

describe('ChatView tool rows after a reload', () => {
	it('shows unsuccessful for a soft failure, ✗ for an error and ✓ for a done call, each with words for a screen reader', async () => {
		serve((url) => url.endsWith('/threads/t1/messages')
			? json({ messages: [message([
				{ name: 'api_setup', input: { action: 'create', id: 'shop' }, result: 'Error: nothing was saved.', status: 'done', unsuccessful: true },
				{ name: 'bash', input: { command: 'false' }, result: 'boom', status: 'error' },
				{ name: 'read_file', input: { path: 'notes.md' }, result: 'hello', status: 'done' },
			])] })
			: undefined);
		await openThenRender('t1');
		const rows = [...target.querySelectorAll('div.border-l-2')] as HTMLElement[];
		expect(rows.length).toBe(3);
		const [soft, hard, done] = rows as [HTMLElement, HTMLElement, HTMLElement];
		// A noun says nothing either way, so the soft failure's row shows the words.
		expect(rowText(soft)).toBe(`${t('tool.api_profiles')}: shop`);
		expect([...soft.querySelectorAll('span:not(.sr-only)')].some((el) => el.textContent === t('chat.tool.unsuccessful'))).toBe(true);
		// Where the words follow the subject (md and up) a separator stands before them; on a narrow
		// screen they sit at the row's end and need none.
		const word = [...soft.querySelectorAll('span:not(.sr-only)')].find((el) => el.textContent === t('chat.tool.unsuccessful'))!;
		expect(word.previousElementSibling?.textContent).toBe('·');
		expect(word.previousElementSibling?.className).toContain('hidden md:inline');
		expect(word.previousElementSibling?.getAttribute('aria-hidden'), 'not read out').toBe('true');
		expect(hard.textContent, 'an error row has no separator').not.toContain('·');
		expect(done.textContent, 'a done row has none either').not.toContain('·');
		expect(soft.textContent).not.toContain('✓');
		expect(soft.textContent).not.toContain('✗');
		expect(soft.className).not.toContain('border-danger');
		expect(hard.textContent).toContain('✗');
		expect(hard.querySelector('.sr-only')?.textContent).toBe(t('chat.tool.status_error'));
		expect(done.textContent).toContain('✓');
		expect(done.querySelector('.sr-only')?.textContent).toBe(t('chat.tool.status_done'));
		expect(done.textContent).not.toContain(t('chat.tool.unsuccessful'));
	});

	it('keeps a call that came back without success on its own row, in its failed form', async () => {
		serve((url) => url.endsWith('/threads/t1/messages')
			? json({ messages: [message([
				{ name: 'read_file', input: { path: 'a.md' }, result: 'a', status: 'done' },
				{ name: 'read_file', input: { path: 'b.md' }, result: 'missing', status: 'done', unsuccessful: true },
			])] })
			: undefined);
		await openThenRender('t1');
		const rows = [...target.querySelectorAll('div.border-l-2')] as HTMLElement[];
		expect(rows.map(rowText)).toEqual([
			`${t('tool.file_read')}: a.md`,
			`${t('tool.file_read_failed')}: b.md`,
		]);
		expect(rows[0]!.textContent).toContain('✓');
		// The failed form says it already: the words stay for a screen reader only, so soft and hard
		// still differ there.
		expect(rows[1]!.querySelector('.sr-only')?.textContent).toBe(t('chat.tool.unsuccessful'));
		expect([...rows[1]!.querySelectorAll('span:not(.sr-only)')].some((el) => el.textContent === t('chat.tool.unsuccessful'))).toBe(false);
		// Nor a separator: it would stand alone at the row's end.
		expect(rows[1]!.textContent).not.toContain('·');
		expect(rows[1]!.textContent).not.toContain('✓');
	});

	it('shows a failed write and the write that worked after it as two rows, each with its own status', async () => {
		serve((url) => url.endsWith('/threads/t1/messages')
			? json({ messages: [message([
				{ name: 'write_file', input: { path: '/workspace/labels.txt' }, result: 'EACCES', status: 'error' },
				{ name: 'write_file', input: { path: '/workspace/labels.txt' }, result: 'Written to /workspace/labels.txt', status: 'done' },
			])] })
			: undefined);
		await openThenRender('t1');
		expectFailedThenWritten();
	});

	it('keeps a call without a subject visible next to one with a subject', async () => {
		serve((url) => url.endsWith('/threads/t1/messages')
			? json({ messages: [message([
				{ name: 'api_setup', input: { action: 'list' }, result: '[]', status: 'done' },
				{ name: 'api_setup', input: { action: 'view', id: 'shop' }, result: '{}', status: 'done' },
			])] })
			: undefined);
		await openThenRender('t1');
		const rows = [...target.querySelectorAll('div.border-l-2')] as HTMLElement[];
		expect(rows.map(rowText)).toEqual([
			t('tool.api_profiles'),
			`${t('tool.api_profiles')}: shop`,
		]);
	});
});

/** The words a tool row reads: its first plain span, without the marks and the screen-reader words. */
function rowText(row: HTMLElement): string | undefined {
	return row.querySelector('span:not(.sr-only):not([aria-hidden])')?.textContent ?? undefined;
}

function expectFailedThenWritten(): void {
	const rows = [...target.querySelectorAll('div.border-l-2')] as HTMLElement[];
	expect(rows.length).toBe(2);
	const [failed, written] = rows as [HTMLElement, HTMLElement];
	expect(rowText(failed)).toBe(`${t('tool.file_written_failed')}: labels.txt`);
	expect(failed.textContent).toContain('✗');
	expect(failed.textContent).not.toContain('✓');
	expect(rowText(written)).toBe(`${t('tool.file_written')}: labels.txt`);
	expect(written.textContent).toContain('✓');
	expect(written.textContent).not.toContain('✗');
}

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

describe('ChatView tool rows in a live turn', () => {
	it('shows a failed write and the write that worked after it as two rows, each with its own status', async () => {
		const run = sseStream();
		serve((url) => {
			if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
			if (url.endsWith('/sessions/t1/run')) return new Response(run.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			if (url.endsWith('/threads/t1')) return json({ thread: null });
			if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
			return undefined;
		});
		const { default: ChatView } = await import('./ChatView.svelte');
		component = svelte.mount(ChatView, { target });
		const turn = store.sendMessage('write the labels');
		await settle();
		run.send('tool_call', { name: 'write_file', input: { path: '/workspace/labels.txt' }, agent: 'lynox' });
		await settle();
		run.send('tool_result', { name: 'write_file', agent: 'lynox', result: 'EACCES', isError: true });
		await settle();
		run.send('tool_call', { name: 'write_file', input: { path: '/workspace/labels.txt' }, agent: 'lynox' });
		await settle();
		run.send('tool_result', { name: 'write_file', agent: 'lynox', result: 'Written to /workspace/labels.txt' });
		await settle();
		svelte.flushSync();
		expectFailedThenWritten();
		run.send('done', { agent: 'lynox' });
		run.close();
		await turn; await settle();
		svelte.flushSync();
		expectFailedThenWritten();
	});
});
