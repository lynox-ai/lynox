import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PERSON_ERASURE_NOT_COVERED, type PersonErasureResult } from '../api/person-erasure.js';

// The person erasure panel after it has answered: once the erasure is done the panel says so
// and offers to close; it no longer reads as an open action. A partial answer is not done and
// keeps the erase heading and the cancel button.

// The client entry stands in for `svelte`, so mounting and the component's effects share one instance.
const CLIENT_ENTRY = vi.hoisted(() => {
	const { createRequire: req } = require('node:module') as typeof import('node:module');
	const { dirname: dir, join: jn } = require('node:path') as typeof import('node:path');
	return jn(dir(req(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
});
vi.mock('svelte', async () => import(/* @vite-ignore */ CLIENT_ENTRY));
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); };

const RESULT: PersonErasureResult = {
	erased: true,
	done: ['durable_knowledge', 'memories_legacy', 'memories_engine', 'subject'],
	failed: null,
	subjectId: 's1',
	scrubbed: true,
	counts: { entries: 1, memories: 0, legacyEntities: 0, subjects: 1 },
	left: { entries: 0, memories: 0, legacyEntities: 0, blocks: [] },
	notCovered: [...PERSON_ERASURE_NOT_COVERED],
};
const PARTIAL: PersonErasureResult = { ...RESULT, erased: false, done: ['durable_knowledge'], failed: 'memories_legacy' };
const PREVIEW = {
	subject: { id: 's1', name: 'Anna Muster', aliases: [] },
	entries: [{ id: 'e1', text: 'Anna Muster prefers mail', matchedBy: 'subject' }],
	memories: [],
	legacyEntities: [],
	blocksMentioning: [],
	plan: 'p1',
	notCovered: [...PERSON_ERASURE_NOT_COVERED],
};

/** What the preview call answers; a test that needs another preview sets it before mounting. */
let previewBody: Record<string, unknown> = PREVIEW;

let svelte: SvelteClient;
let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let t: (key: string) => string;

/** Mounts the panel, the erase call answering with `answer`, and returns once the preview shows. */
let closed = 0;

async function mountPanel(answer: Response): Promise<void> {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const path = String(input).split('?')[0]!;
		if (path.endsWith('/privacy/person-erasure/preview')) return json(previewBody);
		if (path.endsWith('/privacy/person-erasure')) return answer;
		return json({});
	}));
	const { default: PersonErasurePanel } = await import('./PersonErasurePanel.svelte');
	component = svelte.mount(PersonErasurePanel, { target, props: { subjectId: 's1', onclose: () => { closed++; }, onerased: () => {} } });
	svelte.flushSync();
	await settle();
	svelte.flushSync();
}

const heading = (): string | null | undefined => target.querySelector('h3')?.textContent;
const region = (): string | null | undefined => target.querySelector('[role="region"]')?.getAttribute('aria-label');
const topButton = (): string | null | undefined => target.querySelector('h3')?.parentElement?.querySelector('button')?.textContent;
/** Box border, box fill and heading: true where each carries the warning colour, false where neutral. */
const warns = (): Array<boolean | null> => {
	const box = target.querySelector('[role="region"]')?.classList;
	const head = target.querySelector('h3')?.classList;
	const pick = (list: DOMTokenList | undefined, warn: string, calm: string): boolean | null =>
		list?.contains(warn) && !list.contains(calm) ? true : list?.contains(calm) && !list.contains(warn) ? false : null;
	return [pick(box, 'border-danger/30', 'border-border'), pick(box, 'bg-danger/10', 'bg-bg-subtle'), pick(head, 'text-danger', 'text-text')];
};

async function confirmErasure(): Promise<void> {
	const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.includes(t('erasure.confirm')));
	expect(button, 'positive control: the preview offers to erase').toBeDefined();
	button!.click();
	await settle();
	svelte.flushSync();
}

beforeEach(async () => {
	svelte = (await import('svelte')) as unknown as SvelteClient;
	({ t } = await import('../i18n.svelte.js'));
	(await import('../i18n.svelte.js')).setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	previewBody = PREVIEW;
});

describe('PersonErasurePanel once the erasure has answered', () => {
	it('says it is finished and offers to close, in heading, region label and button, without the warning colour', async () => {
		await mountPanel(json(RESULT));
		expect([heading(), region(), topButton()], 'before: an open action').toEqual(['Diese Person aus dem Gedächtnis löschen', 'Diese Person aus dem Gedächtnis löschen', 'Abbrechen']);
		expect(warns(), 'before: in the warning colour').toEqual([true, true, true]);
		await confirmErasure();
		expect(target.querySelector('[role="status"]'), 'positive control: the done answer is shown').not.toBeNull();
		expect([heading(), region(), topButton()]).toEqual(['Löschung abgeschlossen', 'Löschung abgeschlossen', 'Schliessen']);
		expect(warns(), 'neutral once finished').toEqual([false, false, false]);
		const before = closed;
		target.querySelector('h3')?.parentElement?.querySelector('button')?.click();
		expect(closed - before, 'the button closes the panel').toBe(1);
	});

	it('keeps the erase heading, the cancel button and the warning colour after a partial answer', async () => {
		await mountPanel(json(PARTIAL, 500));
		await confirmErasure();
		expect(target.querySelector('[role="alert"]')?.textContent, 'positive control: the partial answer is shown').toContain(t('erasure.step.memories_legacy'));
		expect([heading(), region(), topButton()]).toEqual(['Diese Person aus dem Gedächtnis löschen', 'Diese Person aus dem Gedächtnis löschen', 'Abbrechen']);
		expect(warns()).toEqual([true, true, true]);
	});

	it('names the open and the finished state in English too', async () => {
		(await import('../i18n.svelte.js')).setLocale('en');
		await mountPanel(json(RESULT));
		expect([heading(), region(), topButton()], 'before').toEqual(['Erase this person from memory', 'Erase this person from memory', 'Cancel']);
		await confirmErasure();
		expect([heading(), region(), topButton()]).toEqual(['Erasure finished', 'Erasure finished', 'Close']);
	});
});

describe('PersonErasurePanel before the erasure, on plans of a person with access', () => {
	const plans = (): string | null | undefined => target.querySelector('[data-testid="erasure-plans"]')?.textContent;

	it('says the person\'s access ends when the erasure ends a grant of theirs', async () => {
		previewBody = { ...PREVIEW, plans: 2, accessEnds: 1 };
		await mountPanel(json(RESULT));
		expect(plans()).toBe('2 Pläne nennen die Person, weil sie daran etwas angelegt oder geändert hat. Dort steht danach „gelöschte Person“ statt ihrer Adresse. Die Zugänge, über die sie an diesen Plänen gearbeitet hat, enden damit, auch für einen späteren Login. Hat sie noch einen anderen Zugang, findet die Löschung ihn nicht: Beende ihn vorher in deinem lynox-Konto unter „Access to your instances“ mit „Revoke“.');
	});

	it('says in English too that the access they worked through ends', async () => {
		(await import('../i18n.svelte.js')).setLocale('en');
		previewBody = { ...PREVIEW, plans: 1, accessEnds: 1 };
		await mountPanel(json(RESULT));
		expect(plans()).toBe('One plan names the person because they created or changed something in it. It will then show “deleted person” instead of their address. The access they used to work on these plans ends with it, also for a later sign-in. If they have any other access, the erasure does not find it: end it first in your lynox account under “Access to your instances” with “Revoke”.');
	});

	it('says nothing of access when no grant of theirs ends', async () => {
		previewBody = { ...PREVIEW, plans: 1, accessEnds: 0 };
		await mountPanel(json(RESULT));
		expect(plans()).toBe('Ein Plan nennt die Person, weil sie daran etwas angelegt oder geändert hat. Dort steht danach „gelöschte Person“ statt ihrer Adresse.');
	});
});
