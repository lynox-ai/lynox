import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// A run's answer in the run history shows its documents as code. The runs list does not say whether
// the run's chat read a store, so the history holds every run's frames, a clean chat's included.
// How the renderer shows a text with `framesHeld: 'history'` is pinned in
// markdown-renderer-frames.svelte.test.ts; this file pins that the history always passes it.

// The real renderer does not parse in this project's transform (a `<!--` inside a regex literal).
// This one records what it was given.
type Render = { content: string; framesHeld: unknown; links: unknown; source?: unknown };
const rendered: Render[] = [];
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string; framesHeld?: unknown; links: unknown; sourceThreadId?: unknown }) => {
		rendered.push({ content: props.content, framesHeld: props.framesHeld, links: props.links, source: props.sourceThreadId });
		const el = document.createElement('div');
		el.className = 'answer';
		el.textContent = props.content;
		anchor.before(el);
	},
}));

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const HistoryView = (await import('./HistoryView.svelte')).default;
const { NO_KNOWN_TARGETS } = await import('../stores/link-policy.js');

const DOC = '```html\n<!DOCTYPE html><html><body><p>Bericht</p></body></html>\n```';

function run(id: string, task: string, sessionId: string): Record<string, unknown> {
	return {
		id, session_id: sessionId, task_text: task, response_text: `${task}\n\n${DOC}`, status: 'completed', cost_usd: 0.01,
		duration_ms: 1000, model_id: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0,
		user_wait_ms: 0, created_at: '2026-12-27 10:00:00',
	};
}

// One run of a chat that read a store, one of a clean chat. The list carries no mark for either.
const STORE_RUN = run('run-store', 'Shopbericht', 'chat-store');
const CLEAN_RUN = run('run-clean', 'Wetterbericht', 'chat-clean');
const THREADS = [
	{ id: 'chat-store', title: 'Chat Shop', is_archived: 0 },
	{ id: 'chat-clean', title: 'Chat Wetter', is_archived: 0 },
];

let target: HTMLDivElement;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
	rendered.length = 0;
	target = document.createElement('div');
	document.body.appendChild(target);
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const body = u.includes('/history/runs?') ? { runs: [STORE_RUN, CLEAN_RUN] }
			: u.includes('/history/stats') ? { total_runs: 2, total_cost_usd: 0.02, total_tokens_in: 2, total_tokens_out: 2, avg_duration_ms: 1000 }
			: u.includes('/threads?') ? { threads: THREADS }
			: u.includes('/tool-calls') ? { toolCalls: [] }
			: {};
		return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
}

/** Opens the run and returns what the renderer was given for its answer. */
async function openRun(chat: string, task: string): Promise<Render[]> {
	component = mount(HistoryView, { target });
	await settle();
	const group = [...target.querySelectorAll('button')].find((b) => b.textContent?.includes(chat));
	group!.click();
	await settle();
	const row = [...target.querySelectorAll('button')].find((b) => b.textContent?.includes(task));
	row!.click();
	await settle();
	const answer = rendered.filter((r) => r.content.startsWith(task));
	if (answer.length === 0) throw new Error('no answer rendered');
	return answer;
}

/** Both renders of the answer, while its link policy loads and after: each is passed the history's hold. */
function expectBothRendersHeld(answer: Render[]): void {
	const pending = answer.filter((r) => r.links === NO_KNOWN_TARGETS);
	const settled = answer.filter((r) => r.links !== NO_KNOWN_TARGETS);
	expect(pending.length).toBeGreaterThan(0);
	expect(settled.length).toBeGreaterThan(0);
	expect(answer.map((r) => r.framesHeld)).toEqual(answer.map(() => 'history'));
}

describe('a run\'s answer in the run history', () => {
	it('of a chat that read a store passes the run history hold to every render of the answer', async () => {
		expectBothRendersHeld(await openRun('Chat Shop', 'Shopbericht'));
	});

	it('names its chat to every render of the answer, so a save from it is stamped as that chat\'s', async () => {
		const answer = await openRun('Chat Shop', 'Shopbericht');
		expect(answer.map((r) => r.source)).toEqual(answer.map(() => 'chat-store'));
	});

	it('of a clean chat passes the same hold, since the runs list carries no mark', async () => {
		expectBothRendersHeld(await openRun('Chat Wetter', 'Wetterbericht'));
	});
});
