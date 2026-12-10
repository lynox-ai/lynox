import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { t } from '../i18n.svelte.js';
import { getToasts, dismissToast } from '../stores/toast.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';

// A page whose read goes through a helper that resolves `null` on failure, rather than
// rejecting, still says which failure it was: a 429 reads as the rate limit, every other status
// as the general sentence. Without the status the helper drops, a 429 said "Is the engine
// reachable?" again.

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

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/x') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
// The real renderer does not parse in this project's transform; nothing here reads its output.
vi.mock('./MarkdownRenderer.svelte', () => ({ default: () => {} }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What every read answers: a path ending in `failing` gets `status`, every other one `ok(path)`. */
function serve(failing: RegExp, status: number, ok: (path: string) => unknown): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const path = String(input).split('?')[0]!;
		return failing.test(path) ? json({ error: 'x' }, status) : json(ok(path));
	}));
}

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(async () => {
	target = document.createElement('div');
	document.body.appendChild(target);
	(await import('../stores/settings-viewer.svelte.js')).resetSettingsViewer();
	_resetManagedStatus();
	for (const toast of getToasts()) dismissToast(toast.id);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 15; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(load: () => Promise<{ default: unknown }>): Promise<void> {
	const { default: view } = await load();
	component = mount(view, { target });
	await settle();
}

function button(text: string): HTMLElement {
	const found = [...target.querySelectorAll<HTMLElement>('button, [role="button"]')].find((b) => b.textContent?.includes(text));
	if (!found) throw new Error(`no button with ${text}`);
	return found;
}

const errorToasts = (): string[] => getToasts().filter((x) => x.type === 'error').map((x) => x.message);

// Each status with the sentence it must give; the general one must not stand next to the rate limit.
const CASES = [
	[429, 'common.rate_limited', 'common.load_failed'],
	[503, 'common.load_failed', 'common.rate_limited'],
] as const;

describe('a failed read through a helper that resolves null keeps its status', () => {
	for (const [status, says, not] of CASES) {
		it(`the subject list says ${says} for a ${status}`, async () => {
			serve(/\/subjects$/, status, (p) => (p.endsWith('/config') ? { viewer: 'owner' } : {}));
			await render(() => import('./SubjectsView.svelte'));
			expect(target.textContent).toContain(t(says));
			expect(target.textContent).not.toContain(t(not));
		});

		it(`a subject's footprint says ${says} for a ${status}`, async () => {
			serve(/\/footprint$/, status, (p) =>
				p.endsWith('/config') ? { viewer: 'owner' } : { subjects: [{ id: 's1', kind: 'person', name: 'Subject One' }], total: 1 });
			await render(() => import('./SubjectsView.svelte'));
			button('Subject One').click();
			await settle();
			expect(target.textContent).toContain(t(says));
			expect(target.textContent).not.toContain(t(not));
		});

		it(`an entity's relations say ${says} for a ${status}`, async () => {
			serve(/\/kg\/entities\/e1$/, status, () => ({ entities: [{ id: 'e1', canonicalName: 'Entity One', entityType: 'person', aliases: [], description: '', mentionCount: 1, firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z' }] }));
			await render(() => import('./KnowledgeGraphView.svelte'));
			button('Entity One').click();
			await settle();
			expect(errorToasts()).toEqual([t(says)]);
		});

		it(`an artifact that cannot be opened says ${says} for a ${status}`, async () => {
			serve(/\/artifacts\/a1$/, status, () => ({
				artifacts: [{ id: 'a1', title: 'Artifact One', description: '', type: 'markdown', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', version: 1 }],
			}));
			await render(() => import('./ArtifactsView.svelte'));
			button('Artifact One').click();
			await settle();
			expect(errorToasts()).toEqual([t(says)]);
		});

		it(`the backup settings say ${says} for a ${status}`, async () => {
			serve(/\/config$/, status, () => ({ backups: [] }));
			await render(() => import('./BackupsView.svelte'));
			const alert = [...target.querySelectorAll('[role="alert"]')].map((e) => e.textContent?.trim());
			expect(alert).toContain(t(says));
			expect(alert).not.toContain(t(not));
		});
	}
});
