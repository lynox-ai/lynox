import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';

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

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

// A saved workflow written in a chat the reader may not read comes without its words
// (`chat_unreadable`), as a plan from such a chat does in the trigger list: the card says so, and
// offers nothing that would open or schedule it.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const localeBefore = getLocale();

const whole = {
	id: 'wf-whole', name: 'Monthly report', description: 'Sends the report', step_count: 1, steps: [{ id: 'post', task: 'Send it' }],
	parameters: [], created_at: '2026-10-29', mode: 'autonomous', schedulable: true, confirmedAt: '2026-10-29T00:00:00Z',
};
// What the library route sends for one: no name, description, steps or parameters.
const hidden = {
	id: 'wf-hidden', name: '', description: '', step_count: 2, steps: [], parameters: [], created_at: '2026-10-29',
	mode: 'autonomous', schedulable: false, askingSteps: [], awaitsStamp: false, chat_unreadable: true,
};

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function open(workflows: Array<Record<string, unknown>>): Promise<void> {
	vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
		const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
		if ((init?.method ?? 'GET') === 'GET' && path === '/workflows/library') return new Response(JSON.stringify({ workflows, viewer: 'mandate' }), { status: 200 });
		return new Response('{}', { status: 404 });
	}));
	const { default: WorkflowLibraryView } = await import('./WorkflowLibraryView.svelte');
	component = mount(WorkflowLibraryView, { target });
	await settle();
}

const cards = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('div.group')];
const buttonTexts = (c: HTMLElement): string[] => [...c.querySelectorAll<HTMLButtonElement>('button')].map((b) => b.textContent?.trim() ?? '');

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(localeBefore);
});

describe('a saved workflow from a chat the reader may not read, in the library', () => {
	for (const locale of ['de', 'en'] as const) {
		it(`says so in place of its name, and offers no way to open, edit or schedule it (${locale})`, async () => {
			setLocale(locale);
			await open([hidden, whole]);
			const [h, w] = cards();
			expect(h?.querySelector('[data-workflow-unreadable]')?.textContent?.trim()).toBe(t('workflow_library.unreadable_chat_title'));
			// The step count stays; the steps do not open.
			expect(h?.textContent).toContain(t('workflow_library.steps_many').replace('{count}', '2'));
			expect(h?.querySelector('[aria-expanded]')).toBeNull();
			expect(buttonTexts(h!)).not.toContain(t('workflow_library.edit_in_chat'));
			expect(buttonTexts(h!)).not.toContain(t('workflow_library.schedule'));
			// Control: a workflow they may read keeps its name and its buttons.
			expect(w?.querySelector('[data-workflow-unreadable]')).toBeNull();
			expect(w?.querySelector('[data-workflow-title]')?.textContent?.trim()).toBe('Monthly report');
			expect(buttonTexts(w!)).toContain(t('workflow_library.edit_in_chat'));
			expect(buttonTexts(w!)).toContain(t('workflow_library.schedule'));
		});
	}

	it('has the line in both languages', () => {
		setLocale('de');
		expect(t('workflow_library.unreadable_chat_title')).toBe('Workflow aus einem Chat, den du nicht lesen kannst');
		setLocale('en');
		expect(t('workflow_library.unreadable_chat_title')).toBe('Workflow from a chat you cannot read');
	});
});
