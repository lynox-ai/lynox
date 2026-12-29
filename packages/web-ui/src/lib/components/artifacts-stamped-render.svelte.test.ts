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
// Each render records whether it was told the report is stamped, which is what these tests read.
const rendered: Array<{ content: string; stamped: unknown }> = [];
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string; stamped?: unknown }) => {
		rendered.push({ content: props.content, stamped: props.stamped });
		const el = document.createElement('div');
		el.textContent = props.content;
		anchor.before(el);
	},
}));


// A stamped report reaches the renderer marked as one, so a document fence in it is shown as code
// (MarkdownRenderer `stamped`). The gallery is where a stamped report is opened.
const META = {
	description: '',
	createdAt: '2026-12-04T19:34:00.000Z',
	updatedAt: '2026-12-04T19:34:00.000Z',
	version: 1,
	threadId: 'chat-1',
};
const STAMPED_MD = { ...META, id: 'aaaaaaaa', title: 'Shop report', type: 'markdown', stamped: true };
const STAMPED_DIAGRAM = { ...META, id: 'cccccccc', title: 'Shop diagram', type: 'mermaid', stamped: true };
const CLEAN_MD = { ...META, id: 'bbbbbbbb', title: 'Notes', type: 'markdown' };
const ALL = [STAMPED_MD, STAMPED_DIAGRAM, CLEAN_MD];

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	rendered.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const one = ALL.find((a) => u.endsWith('/' + a.id));
		const body = u.endsWith('/artifacts')
			? { artifacts: ALL }
			: one
				? { ...one, content: 'graph TD; A-->B' }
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

describe('a report opened in the gallery', () => {
	it.each(['Shop report', 'Shop diagram'])('reaches the renderer marked stamped when it is: %s', async (title) => {
		await open(title);
		expect(rendered.length, 'rendered').toBeGreaterThan(0);
		expect(rendered.every((r) => r.stamped === true)).toBe(true);
	});

	it('CONTROL: a report that is not stamped is not marked', async () => {
		await open('Notes');
		expect(rendered.length, 'rendered').toBeGreaterThan(0);
		expect(rendered.every((r) => r.stamped === false)).toBe(true);
	});
});
