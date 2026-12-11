import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { getLocale, setLocale, t } from '../i18n.svelte.js';

// Bulk runs are a section of Automation; Activity & Cost keeps the run lists of chats and workflows.
// The former address of the Bulk runs tab leads to the new place, the run carried along, with a note
// once per browser tab.

const RUN = '0b6f4c3e-1d2a-4b5c-8d9e-0f1a2b3c4d5e';
const state = vi.hoisted(() => ({ url: 'http://localhost/app/activity' }));
vi.mock('$app/stores', () => ({ page: { subscribe: (fn: (v: { url: URL }) => void) => readable({ url: new URL(state.url) }).subscribe(fn) } }));
const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
const addToast = vi.hoisted(() => vi.fn());
vi.mock('../stores/toast.svelte.js', () => ({ addToast }));
vi.mock('./MarkdownRenderer.svelte', () => ({ default: () => {} }));
const views = vi.hoisted(() => ({ bulk: vi.fn(), tasks: vi.fn(), triggers: vi.fn(), library: vi.fn(), history: vi.fn() }));
vi.mock('./BulkRunsView.svelte', () => ({ default: views.bulk }));
vi.mock('./TasksView.svelte', () => ({ default: views.tasks }));
vi.mock('./TriggersView.svelte', () => ({ default: views.triggers }));
vi.mock('./WorkflowLibraryView.svelte', () => ({ default: views.library }));
vi.mock('./HistoryView.svelte', () => ({ default: views.history }));

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	sessionStorage.clear();
	goto.mockClear();
	addToast.mockClear();
	for (const v of Object.values(views)) v.mockClear();
	// The section bar fades its edges with a ResizeObserver, which the test DOM does not have.
	vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
	// The workflow run list renders for real, so it gets a list in its own shape; anything else an empty object.
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const body = String(url).includes('/workflows') ? '{"runs":[]}' : '{}';
		return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function render(file: 'ActivityOverview' | 'AutomationHub', url: string): Promise<void> {
	state.url = url;
	const mod = (await import(file === 'ActivityOverview' ? './ActivityOverview.svelte' : './AutomationHub.svelte')) as { default: unknown };
	component = mount(mod.default, { target });
	for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
}

function tabLabels(): string[] {
	return Array.from(target.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim()).filter((s) => s !== '');
}

describe('Activity & Cost', () => {
	it('heads the workflow run list like its tab', async () => {
		await render('ActivityOverview', 'http://localhost/app/activity?tab=workflows');
		const heading = target.querySelector('h1')?.textContent?.trim();
		expect(heading).toBe(t('activity.tab.workflows'));
		expect(heading).not.toBe(t('hub.automation.workflows'));
	});

	it('names the workflow run list as such and has no Bulk runs tab', async () => {
		await render('ActivityOverview', 'http://localhost/app/activity');
		const labels = tabLabels();
		expect(labels).toContain(t('activity.tab.workflows'));
		expect(t('activity.tab.workflows')).not.toBe(t('hub.automation.workflows'));
		expect(labels).not.toContain(t('hub.automation.bulk'));
		expect(goto).not.toHaveBeenCalled();
		expect(addToast).not.toHaveBeenCalled();
	});
});

async function loadAt(query: string): Promise<string | null> {
	const { load } = await import('../../routes/app/activity/+page.js');
	try {
		await (load as (e: { url: URL }) => unknown)({ url: new URL(`http://localhost/app/activity${query}`) });
		return null;
	} catch (thrown) {
		const location = (thrown as { location?: unknown }).location;
		if (typeof location !== 'string') throw thrown;
		return location;
	}
}

describe('the former address of the Bulk runs tab', () => {
	it('leads to Automation before the page renders, with the open run, and marks the note once per tab', async () => {
		expect(await loadAt(`?tab=bulk&run=${RUN}`)).toBe(`/app/hub?section=bulk&run=${RUN}`);
		expect(sessionStorage.getItem('moved_bulk_runs_to_automation')).toBe('pending');
		await render('AutomationHub', `http://localhost/app/hub?section=bulk&run=${RUN}`);
		expect(addToast).toHaveBeenCalledTimes(1);
		expect(addToast).toHaveBeenCalledWith(t('hub.bulk_moved_toast'), 'info', 6000);

		unmount(component!);
		component = undefined;
		expect(await loadAt('?tab=bulk')).toBe('/app/hub?section=bulk');
		await render('AutomationHub', 'http://localhost/app/hub?section=bulk');
		expect(addToast).toHaveBeenCalledTimes(1);
	});

	it('says it in the language the interface has once Automation renders, not the one before', async () => {
		const before = getLocale();
		setLocale('de');
		try {
			expect(await loadAt('?tab=bulk')).toBe('/app/hub?section=bulk');
			setLocale('en');
			await render('AutomationHub', 'http://localhost/app/hub?section=bulk');
			expect(addToast).toHaveBeenCalledWith('Bulk runs are now under Automation.', 'info', 6000);
		} finally {
			setLocale(before);
		}
	});

	it('shows no note on Automation reached any other way', async () => {
		await render('AutomationHub', 'http://localhost/app/hub?section=bulk');
		expect(addToast).not.toHaveBeenCalled();
	});

	it('carries nothing but a run id along', async () => {
		expect(await loadAt('?tab=bulk&run=%2F%2Fexample.com')).toBe('/app/hub?section=bulk');
	});

	it('leaves every other Activity address to the page, without a note', async () => {
		for (const q of ['', '?tab=history', '?tab=workflows', `?run=${RUN}`]) expect(await loadAt(q)).toBeNull();
		expect(addToast).not.toHaveBeenCalled();
	});
});

describe('Automation', () => {
	it('has Bulk runs as its fourth section and shows the runs there', async () => {
		await render('AutomationHub', `http://localhost/app/hub?section=bulk&run=${RUN}`);
		expect(tabLabels()).toEqual([t('hub.automation.workflows'), t('hub.automation.triggers'), t('hub.automation.tasks'), t('hub.automation.bulk')]);
		expect(views.bulk).toHaveBeenCalled();
		expect(views.tasks).not.toHaveBeenCalled();
	});

	it('drops the open run when another section is chosen', async () => {
		await render('AutomationHub', `http://localhost/app/hub?section=bulk&run=${RUN}`);
		const tasks = Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.trim() === t('hub.automation.tasks'))!;
		tasks.click();
		expect(goto).toHaveBeenCalledWith('/app/hub?section=tasks', { replaceState: true, keepFocus: true, noScroll: true });
	});
});
