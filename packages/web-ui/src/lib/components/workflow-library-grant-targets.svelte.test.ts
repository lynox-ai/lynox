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

// Fixed spreadsheets and calendars in the grant dialog: shown with their own switch, sent only when
// typed, previewed by name and owner as the engine read them, and listed in the stored contract.

const SHEET = 'NamedSheet_0123456789abc';
const CAL = 'team-plan@group.calendar.google.com';

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const localeBefore = getLocale();
let previewBodies: Array<Record<string, unknown>> = [];

const wf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	id: 'wf-1', name: 'Numbers', description: '', step_count: 1, steps: [{ id: 'put', task: 'Put the numbers in' }],
	parameters: [], created_at: '2026-12-09', mode: 'autonomous', schedulable: true, confirmedAt: '2026-12-09T00:00:00Z',
	...over,
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function openDialog(switches: { grantEnabled: boolean; targetsEnabled: boolean }, workflow = wf()): Promise<void> {
	vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
		const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
		const method = init?.method ?? 'GET';
		if (method === 'GET' && path === '/workflows/library') return new Response(JSON.stringify({ workflows: [workflow], viewer: 'owner', ...switches }), { status: 200 });
		if (method === 'POST' && path === '/workflows/wf-1/grant-preview') {
			previewBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({
				tuples: [], boundParams: {}, binding: 'keyed', checksum: 'c1',
				targets: [
					{ kind: 'document', id: SHEET, name: 'Monthly numbers', owner: 'owner@example.invalid', sheet: 'Data' },
					{ kind: 'calendar', id: CAL, name: 'Team plan', owner: 'owner@example.invalid' },
				],
			}), { status: 200 });
		}
		return new Response('{}', { status: 404 });
	}));
	const { default: WorkflowLibraryView } = await import('./WorkflowLibraryView.svelte');
	component = mount(WorkflowLibraryView, { target });
	await settle();
	const schedule = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.schedule'));
	expect(schedule, 'the schedule button').toBeDefined();
	schedule!.click();
	await settle();
}

function toggleGrant(): void {
	const toggle = [...target.querySelectorAll<HTMLLabelElement>('label')].find((l) => l.textContent?.trim() === t('workflow_library.grant_toggle'))?.querySelector('input');
	expect(toggle, 'the grant toggle').toBeDefined();
	toggle!.click();
	flushSync();
}

function textareaLabelled(key: string): HTMLTextAreaElement {
	const label = [...target.querySelectorAll<HTMLLabelElement>('label')].find((l) => l.querySelector('span')?.textContent?.trim() === t(key));
	const area = label?.querySelector('textarea');
	expect(area, key).toBeDefined();
	return area!;
}

function type(area: HTMLTextAreaElement, value: string): void {
	area.value = value;
	area.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}

beforeEach(() => {
	setLocale('de');
	previewBodies = [];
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

describe('the fixed targets of a grant', () => {
	it('with only the targets switch on: the targets part, no address fields, and only the targets are sent', async () => {
		await openDialog({ grantEnabled: false, targetsEnabled: true });
		toggleGrant();
		await settle();
		expect(target.querySelector('[data-grant-targets]')).not.toBeNull();
		expect(target.textContent).not.toContain(t('workflow_library.grant_host'));
		type(textareaLabelled('workflow_library.grant_documents'), `${SHEET}#gid=7\n\n`);
		type(textareaLabelled('workflow_library.grant_calendars'), ` ${CAL} `);
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.grant_preview'))!.click();
		await settle();
		expect(previewBodies).toHaveLength(1);
		expect(previewBodies[0]).toEqual({ targets: { documents: [SHEET], calendars: [CAL], sheets: { [SHEET]: 7 } }, scheduleCron: '0 9 * * *' });
	});

	it('takes the link of a sheet\'s tab as the spreadsheet and its sheet, and sends a line without a sheet without one', async () => {
		const OTHER = 'OtherSheet_0123456789abc';
		await openDialog({ grantEnabled: false, targetsEnabled: true });
		toggleGrant();
		await settle();
		type(textareaLabelled('workflow_library.grant_documents'), `https://docs.google.com/spreadsheets/d/${SHEET}/edit?usp=sharing#gid=4321\n${OTHER}`);
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.grant_preview'))!.click();
		await settle();
		expect(previewBodies[0]).toEqual({ targets: { documents: [SHEET, OTHER], calendars: [], sheets: { [SHEET]: 4321 } }, scheduleCron: '0 9 * * *' });
	});

	it('shows each target by name and owner, a spreadsheet with its sheet, and the ID', async () => {
		await openDialog({ grantEnabled: false, targetsEnabled: true });
		toggleGrant();
		await settle();
		type(textareaLabelled('workflow_library.grant_documents'), SHEET);
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.grant_preview'))!.click();
		await settle();
		const rows = [...target.querySelectorAll<HTMLElement>('[data-grant-target-row]')].map((r) => r.textContent?.replace(/\s+/g, ' ').trim());
		expect(rows).toEqual([
			`${t('workflow_library.grant_target_document')}: Monthly numbers · owner@example.invalid ${t('workflow_library.grant_target_sheet')}: Data ${SHEET}`,
			`${t('workflow_library.grant_target_calendar')}: Team plan · owner@example.invalid ${CAL}`,
		]);
		// No empty request list above the targets.
		expect(target.textContent).not.toContain(t('workflow_library.grant_preview_title'));
	});

	it('with both switches on and no address typed: the request part is not sent', async () => {
		await openDialog({ grantEnabled: true, targetsEnabled: true });
		toggleGrant();
		await settle();
		type(textareaLabelled('workflow_library.grant_documents'), SHEET);
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.grant_preview'))!.click();
		await settle();
		expect(previewBodies[0]).toEqual({ targets: { documents: [SHEET], calendars: [], sheets: {} }, scheduleCron: '0 9 * * *' });
	});

	it('CONTROL: with only the grant switch on there is no targets part, and the request part is sent as before', async () => {
		await openDialog({ grantEnabled: true, targetsEnabled: false });
		toggleGrant();
		await settle();
		expect(target.querySelector('[data-grant-targets]')).toBeNull();
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.grant_preview'))!.click();
		await settle();
		expect(previewBodies[0]).toEqual({ method: 'POST', host: '', paths: [], afterUntrusted: false, scheduleCron: '0 9 * * *' });
	});

	it('lists the targets of a stored contract that grants no request, instead of saying it grants nothing', async () => {
		const contract = { version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {}, targets: { documents: [SHEET], calendars: [CAL], sheets: { [SHEET]: 7 } } };
		await openDialog({ grantEnabled: false, targetsEnabled: false }, wf({ capabilityContract: contract }));
		expect(target.querySelector('[data-testid="schedule-contract-none"]')).toBeNull();
		const listed = [...target.querySelectorAll<HTMLElement>('[data-contract-target]')].map((l) => l.textContent?.trim());
		expect(listed).toEqual([`${t('workflow_library.grant_target_document')}: ${SHEET}`, `${t('workflow_library.grant_target_calendar')}: ${CAL}`]);
		expect(target.querySelector('[data-contract-target-no-sheet]')).toBeNull();
	});

	it('says of a stored spreadsheet without a sheet that the grant does not apply to it, runs ask before writing, and it needs scheduling again with the sheet\'s link', async () => {
		const contract = { version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {}, targets: { documents: [SHEET], calendars: [CAL] } };
		await openDialog({ grantEnabled: false, targetsEnabled: true }, wf({ capabilityContract: contract }));
		const notes = [...target.querySelectorAll<HTMLElement>('[data-contract-target-no-sheet]')];
		expect(notes).toHaveLength(1);
		expect(notes[0]!.closest('[data-contract-target]')?.getAttribute('data-contract-target')).toBe('document');
		expect(notes[0]!.textContent?.trim()).toBe('Gilt für diese Tabelle nicht, weil kein Blatt genannt ist: Läufe fragen vor dem Schreiben in sie nach. Plane den Workflow neu und gib dabei den Link des Blatts an.');
	});

	const stored = { version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['POST'], hostPatterns: ['api.example.com'], pathPatterns: ['/v1/reports'], paramConstraints: {}, targets: { documents: [SHEET], calendars: [] } };
	const offLines = (): string[] => [...target.querySelectorAll<HTMLElement>('[data-contract-off]')].map((l) => `${l.getAttribute('data-contract-off')}: ${l.textContent?.trim()}`);

	it('with every stored part switched off: one sentence for all, under the title of what is saved', async () => {
		await openDialog({ grantEnabled: false, targetsEnabled: false }, wf({ capabilityContract: stored }));
		expect(offLines()).toEqual(['all: Für alle Aktionen oben ist Schreiben ohne Rückfrage auf dieser Instanz derzeit ausgeschaltet. Geplante und hier gestartete Läufe führen sie darum nicht aus.']);
		expect(target.textContent).toContain('Gespeicherte ausgehende Aktionen dieses Workflows:');
		expect(target.textContent).not.toContain('Ohne Rückfrage darf dieser Workflow');
	});

	it('with one stored part switched off: a sentence for that part, under the title of what it may do', async () => {
		await openDialog({ grantEnabled: true, targetsEnabled: false }, wf({ capabilityContract: stored }));
		expect(offLines()).toEqual(['targets: Für die Tabellen und Kalender oben ist Schreiben ohne Rückfrage auf dieser Instanz derzeit ausgeschaltet. Geplante und hier gestartete Läufe führen sie darum nicht aus.']);
		expect(target.textContent).toContain('Ohne Rückfrage darf dieser Workflow diese ausgehenden Aktionen durchführen:');
	});

	it('with the only stored part switched off: its own sentence, under the title of what is saved', async () => {
		const onlyTargets = { ...stored, grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [] };
		await openDialog({ grantEnabled: true, targetsEnabled: false }, wf({ capabilityContract: onlyTargets }));
		expect(offLines()).toEqual(['targets: Für die Tabellen und Kalender oben ist Schreiben ohne Rückfrage auf dieser Instanz derzeit ausgeschaltet. Geplante und hier gestartete Läufe führen sie darum nicht aus.']);
		expect(target.textContent).toContain('Gespeicherte ausgehende Aktionen dieses Workflows:');
	});

	it('CONTROL: with both switches on no part is said to be switched off', async () => {
		await openDialog({ grantEnabled: true, targetsEnabled: true }, wf({ capabilityContract: stored }));
		expect(offLines()).toEqual([]);
	});
});
