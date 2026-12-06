import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// The gallery reads `$page` for its deep link and calls `goto` to strip it; neither matters here.
vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/artifacts') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
// The real renderer does not parse in this project's transform (a `<!--` inside a regex literal);
// what is rendered here is the content as text, which is all these tests read.
// Each render records the link policy it was given, which is what these tests read.
const rendered: Array<{ content: string; links: { links: string; allowed?: ReadonlySet<string> } }> = [];
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string; links: { links: string; allowed?: ReadonlySet<string> } }) => {
		rendered.push({ content: props.content, links: props.links });
		const el = document.createElement('div');
		el.textContent = props.content;
		anchor.before(el);
	},
}));


const META = {
	description: '',
	type: 'markdown',
	createdAt: '2026-12-04T19:34:00.000Z',
	updatedAt: '2026-12-04T19:34:00.000Z',
	version: 1,
};
// Saved by a step of a library run: no chat, the run's set served with it.
const FROM_RUN = { ...META, id: 'aaaaaaaa', title: 'Goldpreis', threadId: '' };
const FROM_CHAT = { ...META, id: 'bbbbbbbb', title: 'Aus dem Chat', threadId: 'chat-1' };
const GOLD = 'https://www.gold.de/kurse/goldpreis/';

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let asked: string[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	rendered.length = 0;
	asked = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		asked.push(u);
		const body = u.endsWith('/artifacts')
			? { artifacts: [FROM_RUN, FROM_CHAT] }
			: u.endsWith('/aaaaaaaa')
				? { ...FROM_RUN, content: `[Goldpreis](${GOLD})`, allowedTargets: [{ address: GOLD, source: 'read' }] }
				: u.endsWith('/bbbbbbbb')
					? { ...FROM_CHAT, content: `[Goldpreis](${GOLD})`, allowedTargets: [{ address: GOLD, source: 'read' }] }
					: { messages: [], activeRun: null, allowedTargets: [] };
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
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function open(title: string): Promise<void> {
	const { default: ArtifactsView } = await import('./ArtifactsView.svelte');
	component = mount(ArtifactsView, { target });
	await settle();
	const h = [...target.querySelectorAll('h3')].find((el) => el.textContent === title);
	if (!h) throw new Error(`no card titled ${title}`);
	(h.closest('[role="button"]') as HTMLElement).click();
	await settle();
}

const lastAllowed = (): string[] => {
	const last = rendered.at(-1);
	return last?.links.links === 'checked' ? [...(last.links.allowed ?? [])] : ['not checked'];
};

describe('the links of an artifact in the gallery', () => {
	it('one a run with no chat saved shows as a link what its run opened', async () => {
		await open('Goldpreis');
		expect(lastAllowed()).toEqual([GOLD]);
	});

	it('control: one a chat made reads its chat, not a set served with it', async () => {
		await open('Aus dem Chat');
		expect(lastAllowed()).toEqual([]);
		expect(asked.some((u) => u.includes('/threads/chat-1/messages'))).toBe(true);
	});
});
