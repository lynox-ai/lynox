import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';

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

// The owner's stamp says who wrote the text it shows (`planTextHeading`): lynox, a person with
// access (named on a line of its own, in a box), the owner reading it ("by you"), or no one. And the schedules page's
// consent line takes its heading from the same helper.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const before = getLocale();
let effect = 'run_agent';
let textBy: string | undefined;

const preview = () => ({
	expect: 'digest-1', by: null, workflow: null, connections: [],
	...(textBy !== undefined ? { text_by: textBy } : {}),
	subject: {
		id: 'r1', effect, source: 'cron', title: 'Monatsabschluss', description: 'jeden Monat',
		schedule_cron: '0 9 * * 1', watch: null, pipeline_id: null, pipeline_params: null, model_tier: null, wf: null,
	},
});
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	effect = 'run_agent';
	textBy = undefined;
	_resetManagedStatus();
	setLocale('de');
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		if (String(url).endsWith('/tasks/r1/stamp-preview')) return json(200, preview());
		if (String(url).endsWith('/config')) return json(200, { billing_tier_set: true });
		return json(404, {});
	}));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(before);
});

async function open(): Promise<void> {
	const { default: StampConfirm } = await import('./StampConfirm.svelte');
	component = mount(StampConfirm, { target, props: { id: 'r1', mode: 'held', cronText: (c: string) => c, onstamped: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const heading = (): string | undefined => target.querySelector('[data-stamp-text-heading]')?.textContent ?? undefined;

describe('the stamp names who wrote the text it shows', () => {
	it.each([
		['lynox', 'lynox', 'Auftrag (von lynox geschrieben):'],
		['the owner', 'owner', 'Auftrag (von dir eingegeben):'],
		['no one', undefined, 'Auftrag:'],
	])('an instruction written by %s gets its heading and no line naming a person', async (_l, by, expected) => {
		textBy = by;
		await open();
		expect(target.querySelector('[data-stamp-instruction]'), 'positive control: the instruction is shown').not.toBeNull();
		expect(heading()).toBe(expected);
		expect(target.querySelector('[data-stamp-text-by]')).toBeNull();
	});

	it('an instruction a person with access entered names them on a line of its own, the address in a box', async () => {
		textBy = 'mandate:ida@example.invalid';
		await open();
		expect(heading()).toBe('Auftrag (von einer Person mit Zugang eingegeben):');
		const line = target.querySelector('[data-stamp-instruction] [data-stamp-text-by]');
		expect(line?.textContent).toBe('Eingegeben von ida@example.invalid');
		expect(line?.querySelector('[data-foreign-value]')?.textContent).toBe('ida@example.invalid');
	});

	it('a person with access whose address is not known keeps the heading and leaves no empty line', async () => {
		textBy = 'mandate:';
		await open();
		expect(heading()).toBe('Auftrag (von einer Person mit Zugang eingegeben):');
		expect(target.querySelector('[data-stamp-text-by]')).toBeNull();
	});

	it('a reminder and a backup name their writer the same way, in English too', async () => {
		effect = 'notify';
		textBy = 'mandate:ida@example.invalid';
		setLocale('en');
		await open();
		expect(target.querySelector('[data-stamp-reminder] [data-stamp-text-heading]')?.textContent).toBe('Reminder (entered by a person with access):');
		expect(target.querySelector('[data-stamp-reminder] [data-stamp-text-by]')?.textContent).toBe('Entered by ida@example.invalid');
		unmount(component!);
		component = undefined;
		effect = 'backup';
		textBy = undefined;
		await open();
		expect(target.querySelector('[data-stamp-backup] [data-stamp-text-heading]')?.textContent).toBe('Name:');
		expect(target.querySelector('[data-stamp-text-by]')).toBeNull();
	});
});

describe('both surfaces take the heading from the helper', () => {
	const source = (file: string): string => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf-8');

	it('StampConfirm asks the helper for each of the three texts and names no fixed heading', () => {
		const stamp = source('./StampConfirm.svelte');
		for (const kind of ['instruction', 'reminder', 'backup']) expect(stamp).toContain(`planTextHeading('${kind}', preview.text_by, 'owner')`);
		expect(stamp).not.toMatch(/t\('(triggers\.instruction|stamp\.reminder|stamp\.backup_name)'\)/);
	});

	it('the schedules page asks the helper for its consent line, as the reader it has, and names no fixed heading', () => {
		const view = source('./TriggersView.svelte');
		expect(view).toContain("planTextHeading('instruction', trigger.text_by, viewerTag)");
		// Until the list says who reads, the owner's session counts as the owner, as `ownerActs` does.
		expect(view).toContain("const viewerTag = $derived(listedViewerTag ?? (isOwnerSession() ? 'owner' : null));");
		expect(view).toContain('{#if head.byLine !== null}<p class="break-words" data-consent-text-by><MarkedLine text={head.byLine} /></p>{/if}');
		expect(view).not.toMatch(/t\('(triggers\.instruction|stamp\.reminder|stamp\.backup_name)'\)/);
	});
});
