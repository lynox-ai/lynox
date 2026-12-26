import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from '../i18n.svelte.js';
import { clearContext, setContext } from '../stores/context-panel.svelte.js';

// Sub-agents whose every tool call was refused (the chat read shop data) did none of their
// work. The side panel counts them apart instead of reporting the batch as done.

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
const { mount, unmount, flushSync } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const localeBefore = getLocale();
let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	clearContext();
	setLocale(localeBefore);
});

const names = Array.from({ length: 9 }, (_, i) => `researcher-${i + 1}`);

async function render(done: Array<{ name: string; ok: boolean; refused?: boolean; elapsedS: number }>): Promise<void> {
	setContext({
		type: 'spawn',
		title: 'spawn_agent',
		spawnAgents: names,
		spawnRunning: [],
		spawnDone: done,
		spawnLastTool: {},
		spawnElapsedS: 20,
	});
	const ContextPanel = (await import('./ContextPanel.svelte')).default;
	component = mount(ContextPanel, { target });
	flushSync();
}

describe('ContextPanel sum for refused sub-agents', () => {
	it.each([
		['de', '0 von 9 fertig, 9 abgewiesen', 'abgewiesen'],
		['en', '0 of 9 done, 9 refused', 'refused'],
	] as const)('reads %s: %s', async (locale, sum, word) => {
		setLocale(locale);
		await render(names.map((name) => ({ name, ok: false, refused: true, elapsedS: 2 })));
		expect(target.querySelector('[data-testid="spawn-refused-sum"]')?.textContent).toBe(sum);
		// No bare "9/9" next to it, and no check mark for a refused child.
		expect(target.textContent).not.toContain('9/9');
		expect(target.textContent).not.toContain('✓');
		// Refused is not failed: no child is announced as failed.
		expect(target.querySelector('[aria-label="fehlgeschlagen"], [aria-label="failed"]')).toBeNull();
		// Every one of the nine rows carries the label (the sum above also contains the word,
		// so the rows are counted one by one).
		const labelled = Array.from(target.querySelectorAll('li')).filter((li) => li.textContent?.includes(word));
		expect(labelled).toHaveLength(9);
	});

	it('keeps the plain done sum when nothing was refused', async () => {
		setLocale('en');
		await render(names.map((name) => ({ name, ok: true, elapsedS: 2 })));
		expect(target.querySelector('[data-testid="spawn-refused-sum"]')).toBeNull();
		expect(target.textContent).toContain('9/9');
	});
});
