import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';

// The links in a run's answer in the run history. The answer of a sub-agent that ran in a step of a
// run with no chat names no chat; it shows as links what the engine serves with the run's entry,
// and every other address as text.

// The real renderer does not parse in this project's transform (a `<!--` inside a regex literal).
// This one turns Markdown links into anchors and checks them with the policy it was given, as the
// real one does as its last step (`checkedFragment`).
vi.mock('./MarkdownRenderer.svelte', async () => {
	const { checkedFragment } = await import('../utils/allowed-targets.js');
	const { UNCHECKED_WORDS } = await import('../stores/link-policy.js');
	return {
		default: (anchor: Comment, props: { content: string; links: Parameters<typeof checkedFragment>[1] }) => {
			const html = props.content.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
			const el = document.createElement('div');
			el.className = 'answer';
			el.append(checkedFragment(html, props.links, UNCHECKED_WORDS, document));
			anchor.before(el);
		},
	};
});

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

const GOLD = 'https://www.gold.de/kurse/goldpreis/';
const OTHER = 'https://other.example/page';
const ANSWER = `Siehe [Goldpreis](${GOLD}) und [Andere](${OTHER}).`;

function run(id: string, task: string, extra: Record<string, unknown>): Record<string, unknown> {
	return {
		id, session_id: '', task_text: task, response_text: ANSWER, status: 'completed', cost_usd: 0.01,
		duration_ms: 1000, model_id: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0,
		user_wait_ms: 0, created_at: '2026-12-04 10:00:00', ...extra,
	};
}

// A sub-agent spawned in a step of a run with no chat, and a run naming no chat that no step spawned.
const CHILD = run('run-child', 'Kurs suchen', { spawn_parent_id: 'step-run-1', spawn_depth: 1 });
const LONE = run('run-lone', 'Einzellauf', {});
// One whose entry cannot be read. Its own id: an entry once read is kept for the page view.
const UNREAD = run('run-unread', 'Kurs ohne Eintrag', { spawn_parent_id: 'step-run-2', spawn_depth: 1 });

let target: HTMLDivElement;
let component: Record<string, unknown> | undefined;
let asked: string[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	asked = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		asked.push(u);
		if (u.endsWith('/history/runs/run-child')) {
			return new Response(JSON.stringify({ ...CHILD, allowedTargets: [{ address: GOLD, source: 'read' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}
		if (u.endsWith('/history/runs/run-unread')) return new Response('{}', { status: 500 });
		const body = u.includes('/history/runs?') ? { runs: [CHILD, UNREAD, LONE] }
			: u.includes('/history/stats') ? { total_runs: 3, total_cost_usd: 0.03, total_tokens_in: 3, total_tokens_out: 3, avg_duration_ms: 1000 }
			: u.includes('/threads?') ? { threads: [] }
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

async function openRun(task: string): Promise<HTMLElement> {
	component = mount(HistoryView, { target });
	await settle();
	const group = [...target.querySelectorAll('button')].find((b) => b.textContent?.includes(t('history.ungrouped')));
	group!.click();
	await settle();
	const row = [...target.querySelectorAll('button')].find((b) => b.textContent?.includes(task));
	row!.click();
	await settle();
	// The mock's nodes are not removed with its block: the last one is what the settled view shows.
	const answer = [...target.querySelectorAll<HTMLElement>('.answer')].at(-1);
	if (!answer) throw new Error('no answer rendered');
	return answer;
}

describe('the links in a run\'s answer in the run history', () => {
	it('a sub-agent of a step of a run with no chat shows as a link what its entry serves, and any other address as text', async () => {
		const answer = await openRun('Kurs suchen');
		expect(answer.querySelector(`a[href="${GOLD}"]`)).not.toBeNull();
		expect(answer.querySelector(`a[href="${OTHER}"]`)).toBeNull();
		expect(answer.textContent).toContain('other.example/page');
		expect(asked.some((u) => u.endsWith('/history/runs/run-child'))).toBe(true);
	});

	it('an entry that cannot be read shows every address as text', async () => {
		const answer = await openRun('Kurs ohne Eintrag');
		expect(answer.querySelectorAll('a')).toHaveLength(0);
		expect(answer.textContent).toContain('gold.de/kurse/goldpreis/');
		expect(asked.some((u) => u.endsWith('/history/runs/run-unread'))).toBe(true);
	});

	it('control: a run naming no chat that no step spawned asks for nothing and shows every address as text', async () => {
		const answer = await openRun('Einzellauf');
		expect(answer.querySelectorAll('a')).toHaveLength(0);
		expect(asked.some((u) => u.endsWith('/history/runs/run-lone'))).toBe(false);
	});
});
