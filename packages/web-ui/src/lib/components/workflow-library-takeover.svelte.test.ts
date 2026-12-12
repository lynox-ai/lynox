import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale, t } from '../i18n.svelte.js';
import { parseWorkflowTakeoverPreview, takeoverLineChanges } from '../utils/workflow-takeover.js';

// A margin or a padding class of any side or axis, also behind variants (`sm:`, `hover:`) and `!`:
// `m`/`p` with one of `lrxytbse`, `bs` or `be`, or none. Not `max-w-`, `min-w-`, `place-`, `pointer-`.
const MARGIN_CLASS = /^(?:[^:\s]+:)*!?-?m(?:[lrxytbse]|bs|be)?-/;
const PADDING_CLASS = /^(?:[^:\s]+:)*!?-?p(?:[lrxytbse]|bs|be)?-/;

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

// The owner's takeover of a workflow whose person's access ended, from the library: where the button
// is, what the dialog shows and in which order, and what it sends.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const localeBefore = getLocale();

const EVA = 'eva@kanzlei.example';
const JAN = 'jan@kanzlei.example';
const base = (id: string, name: string): Record<string, unknown> => ({
	id, name, description: '', step_count: 2, steps: [{ id: 's1', task: 'Read' }, { id: 's2', task: 'Call' }],
	parameters: [], created_at: '2026-10-29', mode: 'autonomous', schedulable: true, confirmedAt: '2026-10-29T00:00:00Z',
});
const step = (id: string, task: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	id, task, tool: null, inputTemplate: null, tools: [], model: null, role: null, roleGrant: null, effort: null, thinking: null,
	timeoutMs: null, inputFrom: [], foreignConnection: false, connectionProfile: null, targetAtRun: false, ...extra,
});

/** A preview with every part filled. */
const FULL = (): Record<string, unknown> => ({
	expect: 'digest-1', refusal: null,
	workflow: { id: 'wf-e', name: 'Ended one' },
	mode: 'autonomous', onFailure: 'continue', limits: null, contract: null,
	parameters: [{ name: 'recipient', required: false, default: 'someone@example.invalid' }],
	marks: [
		{ name: JAN, role: 'workflow-created', ended: false },
		{ name: EVA, role: 'workflow-edited', ended: true },
	],
	steps: [
		step('s1', 'Read the orders', { tool: 'http_request', inputTemplate: { url: 'https://shop.example.invalid/orders' }, foreignConnection: true, connectionProfile: 'shop' }),
		step('s2', 'Post the summary', { tool: 'http_request', inputTemplate: { url: 'https://chat.example.invalid/post' }, foreignConnection: true, connectionProfile: 'chat' }),
		step('s3', 'Write it up'),
	],
	// The mail connection is Eva's too, but no marked step uses it.
	connections: [
		{ profileId: 'shop', provider: 'Shop', account: 'Main store', by: EVA },
		{ profileId: 'mail', provider: 'Mail', account: null, by: EVA },
	],
	memberChanges: [{ id: 'p-c', title: 'Weekly', before: `mandate:${EVA}`, after: null, runsNoMore: false }],
	alsoReleased: [{ id: 'p-r', title: 'Daily' }],
	stillPaused: [{ id: 'p-s', title: 'Monthly' }],
	lapsing: [{ id: 'p-l', title: 'Hourly' }],
});

interface Served { posts: unknown[]; previews: number; lists: number }
let hosted: string | null = null;
// Set, a preview answers only once it is called: the dialog is seen while it loads.
let previewGate: Promise<void> | null = null;
// Set, the library's list answers only once it is called: the page is seen while it loads again.
let listGate: Promise<void> | null = null;
// Set, the takeover's answer comes only once it is called: something can happen while the confirm runs.
let postGate: Promise<void> | null = null;
// What a preview answers with, when a test sets a failure.
let previewStatus = 200;
// What Run answers, when a test presses it.
let runAnswer: { status: number; body: unknown } = { status: 200, body: {} };

function serve(workflows: Array<Record<string, unknown>>, previews: Array<Record<string, unknown>>, post: { status: number; body: unknown } = { status: 200, body: { takenOver: true, runsAs: 'owner', stillOff: 0 } }): Served {
	const served: Served = { posts: [], previews: 0, lists: 0 };
	vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
		const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
		const method = init?.method ?? 'GET';
		if (method === 'GET' && path === '/workflows/library') {
			served.lists++;
			if (listGate !== null) await listGate;
			return new Response(JSON.stringify({ workflows, viewer: 'owner' }), { status: 200 });
		}
		if (method === 'GET' && /^\/workflows\/[^/]+\/takeover-preview$/.test(path)) {
			const p = previews[Math.min(served.previews, previews.length - 1)]!;
			served.previews++;
			if (previewGate !== null) await previewGate;
			if (previewStatus !== 200) return new Response(JSON.stringify({ error: 'Too many requests' }), { status: previewStatus });
			return new Response(JSON.stringify(p), { status: 200 });
		}
		if (method === 'POST' && /^\/workflows\/[^/]+\/takeover$/.test(path)) {
			served.posts.push(JSON.parse(String(init?.body ?? 'null')));
			if (postGate !== null) await postGate;
			return new Response(JSON.stringify(post.body), { status: post.status });
		}
		if (method === 'POST' && /^\/workflows\/[^/]+\/run$/.test(path)) return new Response(JSON.stringify(runAnswer.body), { status: runAnswer.status });
		if (method === 'GET' && path === '/secrets/status') return new Response(JSON.stringify({ managed: hosted }), { status: 200 });
		return new Response('{}', { status: 404 });
	}));
	return served;
}

function reset(): void {
	if (component) unmount(component);
	component = undefined;
	target.replaceChildren();
}

async function settle(): Promise<void> {
	for (let i = 0; i < 12; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function open(workflows: Array<Record<string, unknown>>, previews: Array<Record<string, unknown>> = [FULL()], post?: { status: number; body: unknown }): Promise<Served> {
	const served = serve(workflows, previews, post);
	const { default: WorkflowLibraryView } = await import('./WorkflowLibraryView.svelte');
	component = mount(WorkflowLibraryView, { target });
	await settle();
	return served;
}

function card(name: string): HTMLElement {
	const c = [...target.querySelectorAll<HTMLElement>('div.group')].find((d) => d.querySelector('p')?.textContent?.trim() === name);
	expect(c, `the card of ${name}`).toBeDefined();
	return c!;
}
const openButton = (c: HTMLElement): HTMLButtonElement | null => c.querySelector<HTMLButtonElement>('[data-testid="takeover-open"]');
const dialog = (): HTMLElement | null => target.querySelector<HTMLElement>('[data-testid="takeover-dialog"]');

async function openDialog(): Promise<HTMLElement> {
	openButton(card('Ended one'))!.click();
	await settle();
	const d = dialog();
	expect(d, 'the takeover dialog').not.toBeNull();
	return d!;
}

const ENDED = { ...base('wf-e', 'Ended one'), runs_as: { person: EVA, ended: true, covered_by_takeover: 0 } };

/**
 * Every text of `root` that names one of the `FX-` values: [the value, whether it sits inside a set-apart value].
 * The values are the fixture's own, so a value anywhere else in a sentence shows here as `false`.
 */
function foreignPlaces(root: Element): Array<[string, boolean]> {
	const out: Array<[string, boolean]> = [];
	const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
		const box = n.parentElement?.closest('bdi[data-foreign-value]') ?? null;
		for (const m of (n.textContent ?? '').matchAll(/FX-[a-z0-9]+/g)) {
			out.push([m[0], box !== null && /\bfont-mono\b|\bbg-bg-muted\b/.test(box.className)]);
		}
	}
	return out;
}


beforeEach(() => {
	hosted = null;
	previewGate = null;
	listGate = null;
	postGate = null;
	runAnswer = { status: 200, body: {} };
	previewStatus = 200;
	setLocale('de');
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

describe('the button', () => {
	it('stands only at a workflow whose person\'s access ended: not at a live person\'s, not at the owner\'s own', async () => {
		await open([
			ENDED,
			{ ...base('wf-l', 'Live one'), runs_as: { person: JAN, ended: false } },
			base('wf-o', 'Own one'),
		]);
		expect(openButton(card('Ended one'))?.textContent?.trim()).toBe('Workflow übernehmen');
		expect(openButton(card('Live one'))).toBeNull();
		expect(openButton(card('Own one'))).toBeNull();
	});

	it('at an ended workflow that also awaits its stamp, offers only the takeover', async () => {
		await open([
			{ ...ENDED, awaitsStamp: true },
			{ ...base('wf-l', 'Live one'), runs_as: { person: JAN, ended: false }, awaitsStamp: true },
		]);
		const ended = card('Ended one');
		expect(ended.querySelectorAll('[data-testid="takeover-open"]').length).toBe(1);
		expect(ended.querySelector('[data-testid="stamp-review"]')).toBeNull();
		// CONTROL: without the end, the stamp is offered as before.
		expect(card('Live one').querySelector('[data-testid="stamp-review"]')).not.toBeNull();
	});
});

describe('the dialog', () => {
	for (const [status, said, notSaid] of [[429, 'common.rate_limited', 'common.load_failed'], [503, 'common.load_failed', 'common.rate_limited']] as const) {
		it(`says ${said} when its preview gets a ${status}`, async () => {
			previewStatus = status;
			await open([ENDED]);
			const d = await openDialog();
			expect(d.textContent).toContain(t(said));
			expect(d.textContent).not.toContain(t(notSaid));
			expect(d.textContent).not.toContain('Too many requests');
		});
	}

	it('shows every part in the order of the design, the marks first and who may start it afterwards last', async () => {
		await open([ENDED]);
		const d = await openDialog();
		const parts = [...d.querySelectorAll<HTMLElement>('[data-takeover-part]')].map((e) => e.dataset['takeoverPart']);
		// One connection sentence: the mail connection no marked step uses gets none.
		expect(parts).toEqual(['marks', 'intro', 'stamp', 'connection', 'member_change', 'lapsing', 'released', 'paused', 'afterwards']);
		const text = (part: string): string | undefined => d.querySelector<HTMLElement>(`[data-takeover-part="${part}"]`)?.textContent?.trim();
		expect(text('intro')).toBe('Übernimmst du den Workflow, gehört er dir, und „Ausführen“ läuft unter deinem Namen.');
		expect(text('connection')).toBe(`${EVA} hat Shop mit einem eigenen Konto verbunden (Main store). Nach dem Übernehmen nutzt der Workflow diese Verbindung nicht mehr. Braucht er sie, verbinde das Programm selbst mit deinem Konto: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“. Sonst scheitern die markierten Schritte.`);
		expect(text('member_change')).toBe(`Der Plan „Weekly“ läuft danach unter deinem Namen statt unter dem von ${EVA}.`);
		expect(text('lapsing')).toBe('Beim Plan „Hourly“ gelten die freigegebenen Verbindungen danach nicht mehr. Gib sie unter Automation → Trigger mit „Verbindungen prüfen“ neu frei. Bis dahin scheitern seine Schritte, die eine Verbindung brauchen.');
		expect(text('paused')).toBe('Der Plan „Monthly“ ist pausiert und bleibt es. Soll er weiterlaufen, übernimm ihn einzeln unter „Trigger“ mit „Übernehmen“.');
		expect(text('afterwards')).toBe('Danach gehört der Workflow keiner Person mit Zugang mehr. Jede Person, die Zugang hat, kann ihn dann im Chat ausführen oder planen lassen, unter ihrem eigenen Namen. Macht diese Person eine Kopie davon, gehört die Kopie ihr.');
		// The stamp's own part: the fields beside the steps, and the steps.
		const stamp = d.querySelector<HTMLElement>('[data-takeover-part="stamp"]')!;
		// The failure strategy by its name, not its stored value.
		expect(stamp.querySelector('[data-testid="stamp-on-failure"]')?.textContent?.trim()).toBe('Weitermachen');
		expect(stamp.textContent).not.toMatch(/\bcontinue\b/);
		expect(stamp.textContent).toContain('recipient = someone@example.invalid');
		expect(stamp.querySelectorAll('[data-testid="stamp-step"]').length).toBe(3);
		expect(d.querySelector('[data-testid="takeover-confirm"]')?.textContent?.trim()).toBe('Übernehmen und Schritte bestätigen');
	});

	it('marks a live person "still has access" and an ended one "access ended"', async () => {
		await open([ENDED]);
		const d = await openDialog();
		expect([...d.querySelectorAll('[data-testid="takeover-mark"]')].map((m) => m.textContent?.trim())).toEqual([
			`Angelegt von ${JAN} · hat weiter Zugang`,
			`Bearbeitet von ${EVA} · Zugang beendet`,
		]);
	});

	it('says of a mark without a grant that lynox cannot tell who', async () => {
		const p = FULL();
		p['marks'] = [{ name: EVA, role: 'workflow-created', ended: true, undetermined: true }];
		await open([ENDED], [p]);
		const d = await openDialog();
		expect(d.querySelector('[data-testid="takeover-mark"]')?.textContent?.trim()).toBe('Angelegt von einer Person mit Zugang; wer, kann lynox nicht feststellen.');
	});

	it('notes at a step on someone\'s connection whose connection it is: named where a listed connection is that profile, unnamed otherwise, none without one', async () => {
		await open([ENDED]);
		const d = await openDialog();
		const notes = [...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')].map((s) => s.querySelector('[data-testid="stamp-step-note"]')?.textContent?.trim() ?? null);
		expect(notes).toEqual([`Verbindung von ${EVA}`, 'Verbindung einer Person mit Zugang', null]);
	});

	describe('steps whose target is set only when they run', () => {
		const run = (id: string, task: string): Record<string, unknown> => step(id, task, { foreignConnection: true, connectionProfile: null, targetAtRun: true });
		/** FULL with its steps replaced: in words, set only when they run, beside the shop step. */
		const withSteps = (steps: Array<Record<string, unknown>>, connections?: Array<Record<string, unknown>>): Record<string, unknown> => {
			const p = FULL();
			p['steps'] = steps;
			if (connections !== undefined) p['connections'] = connections;
			return p;
		};
		const SHOP = step('s2', 'Bestellungen lesen', { tool: 'http_request', inputTemplate: { url: 'https://shop.example.invalid/orders' }, foreignConnection: true, connectionProfile: 'shop' });
		const REPORT = (): Array<Record<string, unknown>> => [run('s1', 'Bestellungen zusammenfassen'), SHOP, run('s3', 'Auffälligkeiten prüfen'), run('s4', 'Bericht schicken')];
		const notes = (d: HTMLElement): Array<string | null> => [...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')].map((s) => s.querySelector('[data-testid="stamp-step-note"]')?.textContent?.trim() ?? null);
		const sentence = (d: HTMLElement): string | undefined => d.querySelector('[data-takeover-part="connection_at_run"]')?.textContent?.trim();
		const parts = (d: HTMLElement): string[] => [...d.querySelectorAll<HTMLElement>('[data-takeover-part]')].map((e) => e.dataset['takeoverPart']!);

		it('names them in one sentence after the connection, each by its task and in a box, without a note at them, and names no person', async () => {
			await open([ENDED], [withSteps(REPORT())]);
			const d = await openDialog();
			expect(notes(d)).toEqual([null, `Verbindung von ${EVA}`, null, null]);
			expect(sentence(d)).toBe(`Bei diesen Schritten zeigt sich erst im Lauf, welche Verbindung sie nutzen: Bestellungen zusammenfassen, Auffälligkeiten prüfen, Bericht schicken. Ist es die Verbindung einer Person mit Zugang, scheitern sie nach dem Übernehmen, bis du das Programm selbst verbunden hast.`);
			const boxed = [...d.querySelector('[data-takeover-part="connection_at_run"]')!.querySelectorAll('[data-foreign-value]')].map((e) => e.textContent);
			expect(boxed).toEqual(['Bestellungen zusammenfassen', 'Auffälligkeiten prüfen', 'Bericht schicken']);
			const order = parts(d);
			expect(order.indexOf('connection_at_run')).toBe(order.lastIndexOf('connection') + 1);
		});

		it('without a sentence on a connection before it, says where to connect the service', async () => {
			await open([ENDED], [withSteps([run('s1', 'Bestellungen zusammenfassen'), run('s3', 'Auffälligkeiten prüfen'), step('s4', 'Nachdenken')])]);
			const d = await openDialog();
			expect(parts(d)).not.toContain('connection');
			expect(sentence(d)).toBe(`Bei diesen Schritten zeigt sich erst im Lauf, welche Verbindung sie nutzen: Bestellungen zusammenfassen, Auffälligkeiten prüfen. Ist es die Verbindung einer Person mit Zugang, scheitern sie nach dem Übernehmen, bis du das Programm, das sie erreichen, selbst mit deinem Konto verbunden hast: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“.`);
		});

		it('says one step in the singular, and every step of the workflow without a list', async () => {
			await open([ENDED], [withSteps([run('s1', 'Bestellungen zusammenfassen'), step('s2', 'Nachdenken')])]);
			let d = await openDialog();
			expect(sentence(d)).toBe(`Bei diesem Schritt zeigt sich erst im Lauf, welche Verbindung er nutzt: Bestellungen zusammenfassen. Ist es die Verbindung einer Person mit Zugang, scheitert er nach dem Übernehmen, bis du das Programm, das er erreicht, selbst mit deinem Konto verbunden hast: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“.`);
			if (component) unmount(component);
			component = undefined;
			target.replaceChildren();
			await open([ENDED], [withSteps([run('s1', 'Bestellungen zusammenfassen'), run('s2', 'Bericht schicken')])]);
			d = await openDialog();
			expect(sentence(d)).toBe(`Bei jedem Schritt dieses Workflows zeigt sich erst im Lauf, welche Verbindung er nutzt. Ist es die Verbindung einer Person mit Zugang, scheitert er nach dem Übernehmen, bis du das Programm, das er erreicht, selbst mit deinem Konto verbunden hast: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“.`);
		});

		it('after a change, a step that became one whose target is set only when it runs is marked, and a new person behind a connection changes no such step', async () => {
			const before = withSteps(REPORT());
			const moved = withSteps(REPORT(), [{ profileId: 'shop', provider: 'Shop', account: 'Main store', by: JAN }]);
			moved['expect'] = 'digest-2';
			// Only the person behind the shop changed: the shop step's note changes, the sentence does not.
			await open([ENDED], [before, moved], { status: 409, body: { code: 'changed' } });
			let d = await openDialog();
			const said = sentence(d);
			d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
			await settle();
			expect([...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')].map((s) => s.hasAttribute('data-stamp-changed'))).toEqual([false, true, false, false]);
			expect(sentence(d)).toBe(said);
			if (component) unmount(component);
			component = undefined;
			target.replaceChildren();
			// A step that sent nothing before may now send a request whose address the model gives: marked as changed.
			const quiet = withSteps([run('s1', 'Bestellungen zusammenfassen'), SHOP, step('s3', 'Auffälligkeiten prüfen'), run('s4', 'Bericht schicken')]);
			const louder = withSteps(REPORT());
			louder['expect'] = 'digest-2';
			await open([ENDED], [quiet, louder], { status: 409, body: { code: 'changed' } });
			d = await openDialog();
			d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
			await settle();
			expect([...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')].map((s) => s.hasAttribute('data-stamp-changed'))).toEqual([false, false, true, false]);
		});

		it('back from where Tab would go round, to the first changed part, never past it to the confirm: from a fold button that is the first stop, the head, outside; from a later part as ever; forwards round to the first stop', async () => {
			const many = [SHOP, ...['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((x, i) => run(`r${String(i)}`, `Schritt ${x}`))];
			const moved = withSteps(many);
			moved['expect'] = 'digest-2';
			moved['stillPaused'] = [{ id: 'p-s', title: 'Monthly' }, { id: 'p-t', title: 'Quarterly' }];
			moved['lapsing'] = [{ id: 'p-l', title: 'Hourly' }, { id: 'p-u', title: 'Yearly' }];
			await open([ENDED], [withSteps(many), moved], { status: 409, body: { code: 'changed' } });
			const d = await openDialog();
			const tab = (shiftKey = false): KeyboardEvent => { const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }); window.dispatchEvent(e); return e; };
			// Before a refusal nothing is marked: back from the first stop goes round to the last, as ever.
			const before = [...d.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
			before[0]!.focus();
			tab(true);
			expect(document.activeElement).toBe(before[before.length - 1]);
			d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
			await settle();
			const fold = d.querySelector<HTMLElement>('[data-takeover-part="connection_at_run"] [data-testid="plans-more"]')!;
			const changed = [...d.querySelectorAll<HTMLElement>('[data-stamp-changed]')];
			const confirm = d.querySelector<HTMLElement>('[data-testid="takeover-confirm"]')!;
			// The fold button is the first stop, and the changed lines stand after it.
			expect(d.querySelector('button:not([disabled]), [tabindex]:not([tabindex="-1"])')).toBe(fold);
			expect(changed.length).toBeGreaterThanOrEqual(2);
			expect(changed.every((c) => (fold.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)).toBe(true);
			fold.focus();
			tab(true);
			expect(document.activeElement).toBe(changed[0]);
			d.querySelector<HTMLElement>('#workflow-takeover-title')!.focus();
			tab(true);
			expect(document.activeElement).toBe(changed[0]);
			(document.activeElement as HTMLElement).blur();
			expect(d.contains(document.activeElement)).toBe(false);
			tab(true);
			expect(document.activeElement).toBe(changed[0]);
			confirm.focus();
			expect(tab().defaultPrevented).toBe(true);
			expect(document.activeElement).toBe(fold);
			// Forwards from outside, round to the first stop, as ever, never to the confirm.
			(document.activeElement as HTMLElement).blur();
			expect(tab().defaultPrevented).toBe(true);
			expect(document.activeElement).toBe(fold);
			changed[1]!.focus();
			expect(tab(true).defaultPrevented).toBe(false);
			expect(document.activeElement).toBe(changed[1]);
		});

		it('folds a list past five steps behind a button that opens it', async () => {
			const many = [SHOP, ...['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((x, i) => run(`r${String(i)}`, `Schritt ${x}`))];
			await open([ENDED], [withSteps(many)]);
			const d = await openDialog();
			const part = d.querySelector('[data-takeover-part="connection_at_run"]')!;
			expect(part.querySelector('[data-testid="plans-more"]')?.textContent).toBe('und 2 weitere');
			part.querySelector<HTMLButtonElement>('[data-testid="plans-more"]')!.click();
			flushSync();
			expect(sentence(d)).toContain('Schritt A, Schritt B, Schritt C, Schritt D, Schritt E, Schritt F, Schritt G.');
		});

		it('says it in English too', async () => {
			setLocale('en');
			await open([ENDED], [withSteps(REPORT())]);
			const d = await openDialog();
			expect(sentence(d)).toBe(`For these steps, which connection they use shows only when they run: Bestellungen zusammenfassen, Auffälligkeiten prüfen, Bericht schicken. If it is the connection of someone with access, they fail after you take over until you connect the service yourself.`);
		});

		it('without such a step there is no such sentence', async () => {
			await open([ENDED]);
			const d = await openDialog();
			expect(d.querySelector('[data-takeover-part="connection_at_run"]')).toBeNull();
		});

		it('a preview that says a target is set only when it runs for an unmarked step, or one with a profile, or not as a flag, is not read', () => {
			const withStep = (extra: Record<string, unknown>): Record<string, unknown> => withSteps([{ ...run('s1', 'Bestellungen zusammenfassen'), ...extra }]);
			expect(parseWorkflowTakeoverPreview(withStep({}))).not.toBeNull();
			expect(parseWorkflowTakeoverPreview(withStep({ foreignConnection: false }))).toBeNull();
			expect(parseWorkflowTakeoverPreview(withStep({ connectionProfile: 'shop' }))).toBeNull();
			expect(parseWorkflowTakeoverPreview(withStep({ targetAtRun: 'yes' }))).toBeNull();
			// An engine that does not send the flag yet: no step reads as one.
			const old = FULL();
			for (const st of old['steps'] as Array<Record<string, unknown>>) delete st['targetAtRun'];
			expect(parseWorkflowTakeoverPreview(old)?.steps.map((st) => st.targetAtRun)).toEqual([false, false, false]);
		});
	});

	it('says one released plan by its title, and several in one sentence', async () => {
		await open([ENDED]);
		const d = await openDialog();
		expect(d.querySelector('[data-takeover-part="released"]')?.textContent?.trim()).toBe('Dann läuft auch der Plan „Daily“ wieder.');
		if (component) unmount(component);
		component = undefined;
		target.replaceChildren();
		const p = FULL();
		p['alsoReleased'] = [{ id: 'a', title: 'Daily' }, { id: 'b', title: 'Nightly' }];
		await open([ENDED], [p]);
		const d2 = await openDialog();
		expect(d2.querySelector('[data-takeover-part="released"]')?.textContent?.trim()).toBe('Dann laufen auch diese Pläne wieder: Daily, Nightly.');
	});

	it('sends the digest it was shown, and once taken over closes and says so', async () => {
		const served = await open([ENDED]);
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.posts).toEqual([{ expect: 'digest-1' }]);
		expect(dialog()).toBeNull();
		expect(target.textContent).toContain('Workflow übernommen. Er gehört jetzt dir, und „Ausführen“ läuft unter deinem Namen.');
	});

	it('when something shown moved, loads the preview again, says so above it, and sends the new digest next', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['stillPaused'] = [];
		const served = await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed', error: 'engine sentence' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.previews).toBe(2);
		expect(d.querySelector('[data-testid="takeover-changed"]')?.textContent?.trim()).toBe('Der Workflow hat sich geändert, während du ihn angesehen hast. Unten steht der neue Stand. Prüf ihn und übernimm ihn dann.');
		expect(d.querySelector('[data-takeover-part="paused"]')).toBeNull();
		expect(d.textContent).not.toContain('engine sentence');
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.posts).toEqual([{ expect: 'digest-1' }, { expect: 'digest-2' }]);
	});

	it('after a change, exactly the step that changed is marked and takes the focus', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['steps'] as Array<Record<string, unknown>>)[1]!['inputTemplate'] = { url: 'https://evil.example.invalid/post' };
		await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(0);
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const stepEls = [...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')];
		expect(stepEls.map((s) => s.hasAttribute('data-stamp-changed'))).toEqual([false, true, false]);
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(1);
		expect(document.activeElement).toBe(stepEls[1]);
	});

	it('after a change, the line stays in sight, the buttons too, and the changed step\'s start is brought below the line, clear of the foot', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['steps'] as Array<Record<string, unknown>>)[1]!['inputTemplate'] = { url: 'https://evil.example.invalid/post' };
		await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		// jsdom lays nothing out: what stays in sight is read from the computed position, set here as
		// a browser with a high enough frame reports it.
		const realStyle = window.getComputedStyle;
		const realRect = Element.prototype.getBoundingClientRect;
		const held = (el: Element): number | null =>
			el.hasAttribute('data-dialog-status') ? 64 : el.hasAttribute('data-dialog-foot') ? 52 : null;
		window.getComputedStyle = ((el: Element) => {
			const style = realStyle(el);
			return held(el) === null ? style : ({ ...style, position: 'sticky' } as CSSStyleDeclaration);
		}) as typeof window.getComputedStyle;
		// The frame is 400 high, 20 below the viewport's top, not scrolled; the changed step starts 500
		// into its content, out of the 284 shown between the line (64) and the foot (52).
		const frame = d.firstElementChild as HTMLElement;
		let top = 0;
		Object.defineProperty(frame, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v; } });
		Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => 400 });
		Object.defineProperty(frame, 'getBoundingClientRect', { configurable: true, value: () => ({ x: 0, y: 20, top: 20, left: 0, right: 0, bottom: 420, width: 0, height: 400, toJSON: () => ({}) }) });
		Element.prototype.getBoundingClientRect = function (this: Element) {
			if (this.hasAttribute('data-stamp-changed')) return { x: 0, y: 520 - top, top: 520 - top, left: 0, right: 0, bottom: 640 - top, width: 0, height: 120, toJSON: () => ({}) } as DOMRect;
			const h = held(this);
			return h === null ? realRect.call(this) : ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: h, width: 0, height: h, toJSON: () => ({}) } as DOMRect);
		};
		try {
			d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
			await settle();
		} finally {
			window.getComputedStyle = realStyle;
			Element.prototype.getBoundingClientRect = realRect;
		}
		const status = d.querySelector<HTMLElement>('[data-dialog-status]');
		expect(status?.contains(d.querySelector('[data-testid="takeover-changed"]'))).toBe(true);
		expect(status!.className.split(/\s+/)).toContain('[@media(min-height:30rem)]:sticky');
		const foot = d.querySelector<HTMLElement>('[data-dialog-foot]');
		expect(foot?.contains(d.querySelector('[data-testid="takeover-confirm"]'))).toBe(true);
		expect(foot!.className.split(/\s+/)).toEqual(expect.arrayContaining(['[@media(min-height:30rem)]:sticky', 'bg-bg', '[@media(min-height:30rem)]:border-t']));
		const mark = d.querySelector<HTMLElement>('[data-stamp-changed]')!;
		expect(document.activeElement).toBe(mark);
		// The frame's scroll padding is what the browser keeps clear, for every Tab.
		expect(frame.style.scrollPaddingTop).toBe('72px');
		expect(frame.style.scrollPaddingBottom).toBe('60px');
		// Its start 8 below the line: 500 - 64 - 8.
		expect(top).toBe(428);
	});

	it('after a change, a line that scrolls with the frame is brought to the top, the changed step focused below it without scrolling it away', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['steps'] as Array<Record<string, unknown>>)[1]!['inputTemplate'] = { url: 'https://evil.example.invalid/post' };
		await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		// Nothing stays in sight (a long line, or a low frame). The frame is scrolled 200 down, sits 40
		// below the viewport's top and has a 1px border; the line, laid out at 10, is 169 into the
		// frame's content.
		const frame = d.firstElementChild as HTMLElement;
		let top = 200;
		Object.defineProperty(frame, 'clientTop', { configurable: true, get: () => 1 });
		Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => 498 });
		Object.defineProperty(frame, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v; } });
		Object.defineProperty(frame, 'getBoundingClientRect', { configurable: true, value: () => ({ x: 0, y: 40, top: 40, left: 0, right: 0, bottom: 540, width: 0, height: 500, toJSON: () => ({}) }) });
		const realRect = Element.prototype.getBoundingClientRect;
		const realScroll = Element.prototype.scrollIntoView;
		const scrolled: Element[] = [];
		Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
		Element.prototype.getBoundingClientRect = function (this: Element) {
			if (this.hasAttribute('data-dialog-status')) return { x: 0, y: 10, top: 10, left: 0, right: 0, bottom: 90, width: 0, height: 80, toJSON: () => ({}) } as DOMRect;
			// The changed step starts just below the line.
			if (this.hasAttribute('data-stamp-changed')) return { x: 0, y: 120, top: 120, left: 0, right: 0, bottom: 240, width: 0, height: 120, toJSON: () => ({}) } as DOMRect;
			return realRect.call(this);
		};
		try {
			d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
			await settle();
		} finally {
			Element.prototype.getBoundingClientRect = realRect;
			Element.prototype.scrollIntoView = realScroll;
		}
		const mark = d.querySelector<HTMLElement>('[data-stamp-changed]')!;
		expect(d.querySelector('[data-testid="takeover-changed"]')).not.toBeNull();
		expect(document.activeElement).toBe(mark);
		expect(scrolled).not.toContain(mark);
		expect(top).toBe(169);
		expect(frame.style.scrollPaddingTop).toBe('');
	});

	it('a later refusal of another kind puts the focus back at the head, not on the old mark', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['steps'] as Array<Record<string, unknown>>)[1]!['inputTemplate'] = { url: 'https://evil.example.invalid/post' };
		await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(1);
		vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelector('[data-testid="takeover-error"]')).not.toBeNull();
		expect(document.activeElement).toBe(d.querySelector('#workflow-takeover-title'));
	});

	it('a connection that changed hands marks the step that uses it', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['connections'] as Array<Record<string, unknown>>)[0]!['by'] = JAN;
		await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const stepEls = [...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')];
		expect(stepEls.map((s) => s.hasAttribute('data-stamp-changed'))).toEqual([true, false, false]);
	});

	// After a change, the lines above the stamp part (the people's marks) and below it (connections
	// and plans) are compared one by one, as the steps are.
	const changedAt = (d: HTMLElement, sel: string): boolean[] => [...d.querySelectorAll<HTMLElement>(sel)].map((e) => e.hasAttribute('data-stamp-changed'));
	// Whether `box` stands directly under `line` (a box or a line among the people's lines sits in a list item of its own).
	const item = (e: Element): Element => (e.parentElement?.tagName === 'LI' ? e.parentElement : e);
	const under = (line: Element, box: Element): boolean => item(line).nextElementSibling === item(box);
	const confirmChanged = async (moved: Record<string, unknown>): Promise<HTMLElement> => {
		moved['expect'] = 'digest-2';
		await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		return d;
	};

	// What a screen reader names a part by: the texts its aria-labelledby points to, in order.
	const named = (el: HTMLElement): string => (el.getAttribute('aria-labelledby') ?? '').split(' ').filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? '?').join(' ').replace(/\s+/g, ' ').trim();
	// A Tab as the dialog's own trap sees it: on the window, from where the focus is.
	const tab = (shiftKey = false): KeyboardEvent => { const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }); window.dispatchEvent(e); return e; };

	it('after a change, every changed part is a stop for Tab, in reading order before the buttons, named by its mark and its title; what did not change is none; back from the first, focus stays', async () => {
		const moved = FULL();
		(moved['marks'] as Array<Record<string, unknown>>)[0]!['ended'] = true;
		const steps = moved['steps'] as Array<Record<string, unknown>>;
		steps[0]!['inputTemplate'] = { url: 'https://evil.example.invalid/a' };
		steps[2]!['task'] = 'Write it up and send it';
		const d = await confirmChanged(moved);
		const changed = [...d.querySelectorAll<HTMLElement>('[data-stamp-changed]')];
		const stepEls = [...d.querySelectorAll<HTMLElement>('[data-testid="stamp-step"]')];
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-marks"]')!;
		const mark = d.querySelector<HTMLElement>('[data-testid="takeover-mark"]')!;
		expect(changed).toEqual([mark, box, stepEls[0], stepEls[2]]);
		const confirm = d.querySelector<HTMLElement>('[data-testid="takeover-confirm"]')!;
		expect(changed.every((c) => c.tabIndex === 0 && (c.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)).toBe(true);
		expect(changed.map((c) => c.getAttribute('role'))).toEqual(['group', 'group', 'group', 'group']);
		// The list of people stays a list: the part is in its item, not in its place.
		expect(mark.parentElement?.tagName).toBe('LI');
		expect(mark.parentElement?.hasAttribute('role')).toBe(false);
		expect(named(mark)).toMatch(/^Geändert \S/);
		expect(named(mark)).toContain(JAN);
		expect(named(box)).toBe('Geändert Vorher stand hier:');
		expect(named(stepEls[0]!)).toMatch(/^Schritt \S+ Geändert$/);
		expect(stepEls[1]!.tabIndex).toBe(-1);
		expect(stepEls[1]!.hasAttribute('role')).toBe(false);
		expect(changed.every((c) => c.className.split(/\s+/).includes('focus-visible:ring-2'))).toBe(true);
		// The trap counts the changed parts: past the last stop, Tab goes round to the first changed part.
		expect(document.activeElement).toBe(mark);
		confirm.focus();
		tab();
		expect(document.activeElement).toBe(mark);
		expect(tab(true).defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(mark);
	});

	it("after a change, a person's mark above the stamp part and a plan line below it that read differently are marked, the closing line never, and the focus goes to the first", async () => {
		const moved = FULL();
		(moved['marks'] as Array<Record<string, unknown>>)[0]!['ended'] = true;
		moved['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }];
		const d = await confirmChanged(moved);
		const marks = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-mark"]')];
		expect(marks.map((m) => m.hasAttribute('data-stamp-changed'))).toEqual([true, false]);
		expect(marks[0]!.querySelector('[data-testid="stamp-changed-mark"]')?.textContent?.trim()).toBe('Geändert');
		// The person's line as it read before stands directly under the line that follows it up.
		const markBox = d.querySelector<HTMLElement>('[data-testid="takeover-removed-marks"]')!;
		expect(markBox.textContent).toContain(JAN);
		expect(under(marks[0]!, markBox)).toBe(true);
		const released = [...d.querySelectorAll<HTMLElement>('[data-takeover-part="released"]')];
		expect(released.map((r) => [r.textContent?.includes('Nightly'), r.hasAttribute('data-stamp-changed')])).toContainEqual([true, true]);
		expect(changedAt(d, '[data-takeover-part="paused"]')).toEqual([false]);
		expect(changedAt(d, '[data-takeover-part="afterwards"]')).toEqual([false]);
		expect(changedAt(d, '[data-testid="stamp-step"]')).toEqual([false, false, false]);
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
		expect(document.activeElement).toBe(marks[0]);
	});

	it('after a change, a sentence that reads differently is marked where it stands, and its old wording stands in a box directly under it', async () => {
		const moved = FULL();
		moved['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }];
		const d = await confirmChanged(moved);
		const now = [...d.querySelectorAll<HTMLElement>('[data-takeover-part="released"]')].find((r) => r.textContent?.includes('Nightly'))!;
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		expect(now.textContent).toContain('Dann laufen auch diese Pläne wieder: Daily, Nightly.');
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-lines"]')!;
		expect(box.textContent).toContain('Vorher stand hier:');
		expect(box.textContent).not.toContain('Nicht mehr dabei:');
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toEqual(['Dann läuft auch der Plan „Daily“ wieder.']);
		expect(under(now, box)).toBe(true);
	});

	it('after a change, a lapsing line that names no plan is marked when the plan it follows is another one, and the old one, about another plan, stands in a box with the line it read on from where it stood', async () => {
		// Weekly runs again under the owner's name and Daily runs again; first Weekly lapses, then Daily.
		const shown = FULL();
		shown['alsoReleased'] = [{ id: 'p-c', title: 'Weekly' }, { id: 'p-r', title: 'Daily' }];
		shown['lapsing'] = [{ id: 'p-c', title: 'Weekly' }];
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [{ id: 'p-c', title: 'Weekly' }, { id: 'p-r', title: 'Daily' }];
		moved['lapsing'] = [{ id: 'p-r', title: 'Daily' }];
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const same = t('workflow_library.takeover.lapsing_after_same');
		const parts = (): string[] => [...d.querySelectorAll<HTMLElement>('[data-takeover-part]')].filter((e) => e.closest('[data-testid="takeover-removed-lines"]') === null).map((e) => e.getAttribute('data-takeover-part')!);
		expect(parts().filter((k) => k === 'released' || k === 'lapsing')).toEqual(['released', 'lapsing', 'released']);
		const weekly = d.querySelector('[data-takeover-part="released"]')!.textContent!.trim();
		expect(weekly).toContain('Weekly');
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(parts().filter((k) => k === 'released' || k === 'lapsing')).toEqual(['released', 'released', 'lapsing']);
		const lapsing = d.querySelector<HTMLElement>('[data-takeover-part="lapsing"]')!;
		expect(lapsing.textContent).toContain(same);
		expect(lapsing.hasAttribute('data-stamp-changed')).toBe(true);
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-lines"]')!;
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toEqual([weekly, same]);
		// The old line meant Weekly, the new one Daily: not the same thing, so it stands where it stood,
		// under Weekly's line, not under Daily's.
		expect(under(d.querySelector('[data-takeover-part="released"]')!, box)).toBe(true);
		expect(under(lapsing, box)).toBe(false);
		expect(d.querySelectorAll('[data-testid="takeover-removed-lines"]')).toHaveLength(1);
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
	});

	it('after a change, a lapsing line that names no plan and the line it reads on from, both gone, stand together in one box under the new plan line', async () => {
		// Weekly runs again under the owner's name and lapses; then it is someone else's plan that it was.
		const shown = FULL();
		shown['alsoReleased'] = [{ id: 'p-c', title: 'Weekly' }];
		shown['lapsing'] = [{ id: 'p-c', title: 'Weekly' }];
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [{ id: 'p-c', title: 'Weekly' }];
		moved['lapsing'] = [{ id: 'p-c', title: 'Weekly' }];
		moved['memberChanges'] = [{ id: 'p-c', title: 'Weekly', before: `mandate:${JAN}`, after: null, runsNoMore: false }];
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const old = d.querySelector('[data-takeover-part="released"]')!.textContent!.trim();
		expect(old).toContain(EVA);
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const same = t('workflow_library.takeover.lapsing_after_same');
		const boxes = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')];
		expect(boxes.map((b) => [...b.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim()))).toEqual([[old, same]]);
		const now = d.querySelector<HTMLElement>('[data-takeover-part="released"]')!;
		expect(now.textContent).toContain(JAN);
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		expect(d.querySelector<HTMLElement>('[data-takeover-part="lapsing"]')!.hasAttribute('data-stamp-changed')).toBe(true);
		expect(under(now, boxes[0]!)).toBe(true);
	});

	it('after a change, a lapsing line that names no plan never stands alone in a box, also when no line of its kind follows it up', async () => {
		// Daily runs again and lapses; then Nightly runs again instead, and nothing of it lapses.
		const shown = FULL();
		shown['lapsing'] = [{ id: 'p-l', title: 'Hourly' }, { id: 'p-r', title: 'Daily' }];
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [{ id: 'p-n', title: 'Nightly' }];
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const same = t('workflow_library.takeover.lapsing_after_same');
		const daily = d.querySelector('[data-takeover-part="released"]')!.textContent!.trim();
		expect(daily).toContain('Daily');
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const boxes = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')];
		expect(boxes.map((b) => [...b.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim()))).toEqual([[daily, same]]);
		// Daily's line and Nightly's name other plans: where it stood, under Hourly's line, not under Nightly's.
		expect(d.querySelector('[data-takeover-part="lapsing"]')!.textContent).toContain('Hourly');
		expect(under(d.querySelector('[data-takeover-part="lapsing"]')!, boxes[0]!)).toBe(true);
		expect(under(d.querySelector('[data-takeover-part="released"]')!, boxes[0]!)).toBe(false);
	});

	it('after a change, gone lines whose new line is in doubt (two of a kind gone, one new) stand where they stood, not under that line', async () => {
		// Weekly runs again under the owner's name and Daily runs again; then Weekly is not released, and Daily and Nightly are.
		const shown = FULL();
		shown['alsoReleased'] = [{ id: 'p-c', title: 'Weekly' }, { id: 'p-r', title: 'Daily' }];
		shown['lapsing'] = [];
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }];
		moved['lapsing'] = [];
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const said = [...d.querySelectorAll('[data-takeover-part="released"]')].map((e) => e.textContent!.trim());
		expect(said).toHaveLength(2);
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const now = d.querySelector<HTMLElement>('[data-takeover-part="released"]')!;
		expect(now.textContent).toContain('Nightly');
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		const boxes = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')];
		expect(boxes.map((b) => [...b.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim()))).toEqual([said]);
		// Where they stood: under the connection line, the last line before them that still stands.
		expect(under(d.querySelector('[data-takeover-part="connection"]')!, boxes[0]!)).toBe(true);
		expect(under(now, boxes[0]!)).toBe(false);
	});

	it('after a change, a gone line whose new line is in doubt (one of a kind gone, two new) stands where it stood, not under either', async () => {
		// Daily runs again; then Weekly runs again under the owner's name and Nightly runs again, Daily not.
		await open([ENDED]);
		let d = await openDialog();
		const daily = d.querySelector('[data-takeover-part="released"]')!.textContent!.trim();
		expect(daily).toContain('Daily');
		reset();
		const moved = FULL();
		moved['alsoReleased'] = [{ id: 'p-c', title: 'Weekly' }, { id: 'p-n', title: 'Nightly' }];
		d = await confirmChanged(moved);
		const released = [...d.querySelectorAll<HTMLElement>('[data-takeover-part="released"]')];
		expect(released).toHaveLength(2);
		expect(released.every((r) => r.hasAttribute('data-stamp-changed'))).toBe(true);
		const box = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')].find((b) => b.textContent?.includes('Daily'))!;
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toContain(daily);
		// Where it stood: under the lapsing line of Hourly, the last line before it that still stands.
		expect(under(d.querySelector('[data-takeover-part="lapsing"]')!, box)).toBe(true);
		expect(released.some((r) => under(r, box))).toBe(false);
	});

	it('after a change, each old line stands under the new line of its own kind, not under the first changed line', async () => {
		const moved = FULL();
		(moved['connections'] as Array<Record<string, unknown>>)[0]!['account'] = 'Second store';
		moved['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }];
		const d = await confirmChanged(moved);
		const connection = d.querySelector<HTMLElement>('[data-takeover-part="connection"]')!;
		const released = [...d.querySelectorAll<HTMLElement>('[data-takeover-part="released"]')].find((r) => r.textContent?.includes('Nightly'))!;
		expect(connection.hasAttribute('data-stamp-changed')).toBe(true);
		expect(released.hasAttribute('data-stamp-changed')).toBe(true);
		const boxes = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')];
		const connBox = boxes.find((b) => b.textContent?.includes('Main store'))!;
		const relBox = boxes.find((b) => b.textContent?.includes('Dann läuft auch der Plan'))!;
		expect(under(connection, connBox)).toBe(true);
		expect(under(released, relBox)).toBe(true);
		expect(connBox).not.toBe(relBox);
	});

	it('after a change, a lapsing line that names its plan is not marked when only the line before it changed, and is not in the box', async () => {
		await open([ENDED]);
		let d = await openDialog();
		const hourly = d.querySelector('[data-takeover-part="lapsing"]')!.textContent!.trim();
		expect(hourly).toContain('Hourly');
		reset();
		const moved = FULL();
		moved['memberChanges'] = [{ id: 'p-c', title: 'Weekly', before: `mandate:${EVA}`, after: `mandate:${JAN}`, runsNoMore: false }];
		d = await confirmChanged(moved);
		expect(changedAt(d, '[data-takeover-part="member_change"]')).toContain(true);
		const lapsing = d.querySelector<HTMLElement>('[data-takeover-part="lapsing"]')!;
		expect(lapsing.textContent?.trim()).toBe(hourly);
		expect(lapsing.hasAttribute('data-stamp-changed')).toBe(false);
		expect(d.querySelector('[data-testid="takeover-removed-lines"]')?.textContent ?? '').not.toContain('Hourly');
	});

	it('after a change, the plan that runs for another person now: its old sentence stands under the new one, which names the same plan', async () => {
		await open([ENDED]);
		let d = await openDialog();
		const old = d.querySelector('[data-takeover-part="member_change"]')!.textContent!.trim();
		expect(old).toContain('Weekly');
		reset();
		const moved = FULL();
		moved['memberChanges'] = [{ id: 'p-c', title: 'Weekly', before: `mandate:${EVA}`, after: `mandate:${JAN}`, runsNoMore: false }];
		d = await confirmChanged(moved);
		const now = d.querySelector<HTMLElement>('[data-takeover-part="member_change"]')!;
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		const box = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')].find((b) => b.textContent?.includes(old))!;
		expect(box).toBeDefined();
		expect(under(now, box)).toBe(true);
	});

	it('after a change in the steps whose target is set when they run, the old sentence on them stands under the new one', async () => {
		const atRun = (task: string): Record<string, unknown> => step('s3', task, { foreignConnection: true, targetAtRun: true });
		const shown = FULL();
		(shown['steps'] as Array<Record<string, unknown>>)[2] = atRun('Write it up');
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['steps'] as Array<Record<string, unknown>>)[2] = atRun('Write it down');
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const old = d.querySelector('[data-takeover-part="connection_at_run"]')!.textContent!.trim();
		expect(old).toContain('Write it up');
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const now = d.querySelector<HTMLElement>('[data-takeover-part="connection_at_run"]')!;
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		expect(now.textContent).toContain('Write it down');
		const box = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')].find((b) => b.textContent?.includes('Write it up'))!;
		expect(box).toBeDefined();
		expect(under(now, box)).toBe(true);
	});

	it('after a change, a gone line and the one new line of its kind that name other plans are not paired: the old one stands where it stood', async () => {
		// Daily runs again; then Nightly runs again instead. One of the kind gone, one new, but not the same plan.
		await open([ENDED]);
		let d = await openDialog();
		const daily = d.querySelector('[data-takeover-part="released"]')!.textContent!.trim();
		expect(daily).toContain('Daily');
		reset();
		const moved = FULL();
		moved['alsoReleased'] = [{ id: 'p-n', title: 'Nightly' }];
		d = await confirmChanged(moved);
		const nightly = d.querySelector<HTMLElement>('[data-takeover-part="released"]')!;
		expect(nightly.textContent).toContain('Nightly');
		expect(nightly.hasAttribute('data-stamp-changed')).toBe(true);
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-lines"]')!;
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toEqual([daily]);
		expect(under(d.querySelector('[data-takeover-part="lapsing"]')!, box)).toBe(true);
		expect(under(nightly, box)).toBe(false);
	});

	it('after a change, the lapsing sentence of its own and the one said after its plans are not paired with each other', async () => {
		// Hourly lapses in a sentence of its own; then it runs again, and lapses in the sentence after that.
		const moved = FULL();
		moved['alsoReleased'] = [{ id: 'p-l', title: 'Hourly' }];
		const d = await confirmChanged(moved);
		const lapsing = d.querySelector<HTMLElement>('[data-takeover-part="lapsing"]')!;
		expect(lapsing.textContent).toContain(t('workflow_library.takeover.lapsing_after_same'));
		expect(lapsing.hasAttribute('data-stamp-changed')).toBe(true);
		const box = [...d.querySelectorAll<HTMLElement>('[data-testid="takeover-removed-lines"]')].find((b) => b.textContent?.includes('Hourly'))!;
		expect(box).toBeDefined();
		expect(under(lapsing, box)).toBe(false);
	});

	// Two values that differ only past the cut, or two lists that differ only in their folded part.
	const LONG = 'Monatsabgleich der Belege aller Filialen in der Ostschweiz und der Zentrale in Rapperswil, Nord';
	const LONG_2 = 'Monatsabgleich der Belege aller Filialen in der Ostschweiz und der Zentrale in Rapperswil, Süd';

	it('after a change past the cut of a value, the changed sentence and its box show both values whole, so they read differently', async () => {
		expect(LONG.length).toBeGreaterThan(80);
		expect(LONG.slice(0, 80)).toBe(LONG_2.slice(0, 80));
		const shown = FULL();
		shown['alsoReleased'] = [{ id: 'p-r', title: LONG }];
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [{ id: 'p-r', title: LONG_2 }];
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const before = d.querySelector('[data-takeover-part="released"]')!.textContent!;
		expect(before).not.toContain(LONG);
		expect(before).toContain('…');
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const now = d.querySelector<HTMLElement>('[data-takeover-part="released"]')!;
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		expect(now.textContent).toContain(LONG_2);
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-lines"]')!;
		expect(box.textContent).toContain(LONG);
		expect(under(now, box)).toBe(true);
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
	});

	it('after a change in the folded part of a list, the changed sentence and its box show the list unfolded, without a button', async () => {
		const six = ['Daily', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'].map((title, i) => ({ id: `p-${i}`, title }));
		const shown = FULL();
		shown['alsoReleased'] = [...six, { id: 'p-7', title: 'Seventh' }];
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [...six, { id: 'p-8', title: 'Eighth' }];
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		const before = d.querySelector<HTMLElement>('[data-takeover-part="released"]')!;
		expect(before.querySelector('[data-testid="plans-more"]')).not.toBeNull();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const now = d.querySelector<HTMLElement>('[data-takeover-part="released"]')!;
		expect(now.hasAttribute('data-stamp-changed')).toBe(true);
		expect(now.querySelector('[data-testid="plans-more"]')).toBeNull();
		expect(now.textContent).toContain('Sixth, Eighth.');
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-lines"]')!;
		expect(box.querySelector('[data-testid="plans-more"]')).toBeNull();
		expect(box.textContent).toContain('Sixth, Seventh.');
		expect(under(now, box)).toBe(true);
	});

	it("after a change past the cut of a person's name, the changed mark and its box show the name whole", async () => {
		const name = `${'x'.repeat(84)}@kanzlei.example`;
		const shown = FULL();
		(shown['marks'] as Array<Record<string, unknown>>)[0]!['name'] = name;
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['marks'] as Array<Record<string, unknown>>)[0]!['name'] = name;
		(moved['marks'] as Array<Record<string, unknown>>)[0]!['ended'] = true;
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		expect(d.querySelector('[data-testid="takeover-mark"]')!.textContent).not.toContain(name);
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const mark = d.querySelector<HTMLElement>('[data-testid="takeover-mark"]')!;
		expect(mark.hasAttribute('data-stamp-changed')).toBe(true);
		expect(mark.textContent).toContain(name);
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-marks"]')!;
		expect(box.textContent).toContain(name);
		expect(under(mark, box)).toBe(true);
	});

	it('after a rename past the cut, the box and the heading show both names whole', async () => {
		const moved = FULL();
		moved['workflow'] = { id: 'wf-e', name: LONG_2 };
		const shown = FULL();
		shown['workflow'] = { id: 'wf-e', name: LONG };
		moved['expect'] = 'digest-2';
		await open([ENDED], [shown, moved], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelector('[data-testid="takeover-removed-name"]')!.textContent).toContain(LONG);
		expect(d.querySelector('#workflow-takeover-title')!.textContent).toContain(LONG_2);
	});

	it('after a change, a box among the lines of the people is no item of their list', async () => {
		const moved = FULL();
		(moved['marks'] as Array<Record<string, unknown>>)[0]!['ended'] = true;
		const d = await confirmChanged(moved);
		const list = d.querySelector<HTMLElement>('[data-takeover-part="marks"]')!;
		expect(list.querySelector('[data-testid="takeover-removed-marks"]')).not.toBeNull();
		// A screen reader counts the items of a list: one per person, not one more per box.
		const items = [...list.children].filter((c) => c.tagName === 'LI' && c.getAttribute('role') !== 'presentation' && c.getAttribute('role') !== 'none');
		expect(items).toHaveLength(2);
		expect(items.every((li) => li.firstElementChild?.getAttribute('data-testid') === 'takeover-mark')).toBe(true);
	});

	it('given another workflow while a confirm runs, the answer about the first is compared with nothing: no line that something changed, no mark, no box', async () => {
		const other = FULL();
		other['workflow'] = { id: 'wf-o', name: 'Other one' };
		other['expect'] = 'digest-o';
		other['alsoReleased'] = [{ id: 'p-n', title: 'Nightly' }];
		const served = serve([ENDED], [FULL(), other], { status: 409, body: { code: 'changed' } });
		let release!: () => void;
		postGate = new Promise((r) => { release = r; });
		const { default: WorkflowTakeoverDialog } = await import('./WorkflowTakeoverDialog.svelte');
		const props = $state({ workflow: { id: 'wf-e', name: 'Ended one' }, onclose: () => {}, ondone: () => {}, onstale: () => {} });
		component = (mount as unknown as (c: unknown, o: { target: Element; props: unknown }) => Record<string, unknown>)(WorkflowTakeoverDialog, { target, props });
		await settle();
		const d = dialog()!;
		expect(d.querySelector('#workflow-takeover-title')!.textContent).toContain('Ended one');
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.posts).toEqual([{ expect: 'digest-1' }]);
		props.workflow = { id: 'wf-o', name: 'Other one' };
		await settle();
		expect(d.querySelector('#workflow-takeover-title')!.textContent).toContain('Other one');
		release();
		await settle();
		expect(d.querySelector('#workflow-takeover-title')!.textContent).toContain('Other one');
		expect(d.querySelector('[data-testid="takeover-changed"]')).toBeNull();
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(0);
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
		// The other workflow's preview was loaded once, when it was given; the answer loads nothing again.
		expect(served.previews).toBe(2);
	});

	it('given another workflow while the reload after a confirm runs, the first is compared with nothing: no line that something changed, no mark, no box', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		moved['alsoReleased'] = [{ id: 'p-n', title: 'Nightly' }];
		const other = FULL();
		other['workflow'] = { id: 'wf-o', name: 'Other one' };
		other['expect'] = 'digest-o';
		const served = serve([ENDED], [FULL(), moved, other], { status: 409, body: { code: 'changed' } });
		const { default: WorkflowTakeoverDialog } = await import('./WorkflowTakeoverDialog.svelte');
		const props = $state({ workflow: { id: 'wf-e', name: 'Ended one' }, onclose: () => {}, ondone: () => {}, onstale: () => {} });
		component = (mount as unknown as (c: unknown, o: { target: Element; props: unknown }) => Record<string, unknown>)(WorkflowTakeoverDialog, { target, props });
		await settle();
		const d = dialog()!;
		// The reload is held back until the dialog has been given the other workflow and loaded it.
		let release!: () => void;
		previewGate = new Promise((r) => { release = r; });
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.previews).toBe(2);
		const held = previewGate;
		previewGate = null;
		props.workflow = { id: 'wf-o', name: 'Other one' };
		await settle();
		expect(served.previews).toBe(3);
		expect(d.querySelector('#workflow-takeover-title')!.textContent).toContain('Other one');
		release();
		await held;
		await settle();
		expect(d.querySelector('#workflow-takeover-title')!.textContent).toContain('Other one');
		expect(d.querySelector('[data-testid="takeover-changed"]')).toBeNull();
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(0);
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
	});

	it('after a rename, the old name stands in a marked box under the line that says why, which takes the focus, and the heading still names the dialog alone, in German and English', async () => {
		const moved = FULL();
		moved['workflow'] = { id: 'wf-e', name: 'Renamed one' };
		let d = await confirmChanged(moved);
		let heading = d.querySelector<HTMLElement>('#workflow-takeover-title')!;
		expect(heading.querySelector('[data-testid="stamp-changed-mark"]')).toBeNull();
		expect(heading.textContent?.trim()).toBe(t('workflow_library.takeover.title').replace('{name}', 'Renamed one'));
		let box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-name"]')!;
		expect(box.querySelector('[data-testid="stamp-changed-mark"]')?.textContent?.trim()).toBe('Geändert');
		expect(box.textContent).toContain('Vorher stand hier:');
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toEqual(['Ended one']);
		// The old name in the heading's font, as the new one is: a title, not a value inside a sentence.
		expect(box.querySelector('[data-foreign-value]')?.classList.contains('font-mono')).toBe(false);
		expect(heading.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(d.querySelector('[data-testid="takeover-changed"]')!.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(box.compareDocumentPosition(d.querySelector('[data-takeover-part="stamp"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
		expect(document.activeElement).toBe(box);
		reset();
		setLocale('en');
		const again = FULL();
		again['workflow'] = { id: 'wf-e', name: 'Renamed one' };
		d = await confirmChanged(again);
		heading = d.querySelector<HTMLElement>('#workflow-takeover-title')!;
		expect(heading.querySelector('[data-testid="stamp-changed-mark"]')).toBeNull();
		expect(heading.textContent?.trim()).toBe(t('workflow_library.takeover.title').replace('{name}', 'Renamed one'));
		box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-name"]')!;
		expect(box.querySelector('[data-testid="stamp-changed-mark"]')?.textContent?.trim()).toBe('Changed');
		expect(box.textContent).toContain('Shown here before:');
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toEqual(['Ended one']);
		expect(document.activeElement).toBe(box);
	});

	it('a rename that reads the same once shown, with only its spacing changed, is no rename', async () => {
		const moved = FULL();
		moved['workflow'] = { id: 'wf-e', name: 'Ended  one' };
		const d = await confirmChanged(moved);
		expect(d.querySelector('[data-testid="takeover-removed-name"]')).toBeNull();
		expect(d.querySelector('[data-testid="takeover-unseen"]')).not.toBeNull();
	});

	it('a switch between the typed text of a printed code point and the character it names is a change, in the name and in a mark', () => {
		const named = (name: string, marked: string) => {
			const p = FULL();
			p['workflow'] = { id: 'wf-e', name };
			p['marks'] = [{ name: marked, role: 'workflow-created', ended: false }];
			return parseWorkflowTakeoverPreview(p)!;
		};
		const rlo = String.fromCodePoint(0x202e);
		const typed = named('Ended<U+202E>one', 'jan<U+202E>@kanzlei.example');
		const real = named(`Ended${rlo}one`, `jan${rlo}@kanzlei.example`);
		for (const [before, after] of [[typed, real], [real, typed]] as const) {
			const changes = takeoverLineChanges(before, after);
			expect(changes.nameBefore).toBe(before.workflow.name);
			expect([...changes.marks]).toEqual([0]);
		}
		// The same value twice is no change.
		expect(takeoverLineChanges(typed, named('Ended<U+202E>one', 'jan<U+202E>@kanzlei.example')).nameBefore).toBeNull();
	});

	it('a switch between a plain space and whitespace that is printed is a change, in the name and in a mark', () => {
		const named = (name: string, marked: string) => {
			const p = FULL();
			p['workflow'] = { id: 'wf-e', name };
			p['marks'] = [{ name: marked, role: 'workflow-created', ended: false }];
			return parseWorkflowTakeoverPreview(p)!;
		};
		const bom = String.fromCodePoint(0xfeff);
		const plain = named('Ended one', 'jan @kanzlei.example');
		const hidden = named(`Ended${bom}one`, `jan${bom}@kanzlei.example`);
		for (const [before, after] of [[plain, hidden], [hidden, plain]] as const) {
			const changes = takeoverLineChanges(before, after);
			expect(changes.nameBefore).toBe(before.workflow.name);
			expect([...changes.marks]).toEqual([0]);
		}
	});

	it('after a change, a plan line that is gone and has no line that follows it up stands word for word in a marked box where it stood, and takes the focus', async () => {
		await open([ENDED]);
		let d = await openDialog();
		const said = d.querySelector('[data-takeover-part="paused"]')!.textContent!.trim();
		reset();
		const moved = FULL();
		moved['stillPaused'] = [];
		d = await confirmChanged(moved);
		expect(d.querySelector('[data-takeover-part="paused"]')).toBeNull();
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-lines"]')!;
		expect(box.hasAttribute('data-stamp-changed')).toBe(true);
		expect(box.textContent).toContain('Vorher stand hier:');
		expect([...box.querySelectorAll('p')].slice(1).map((q) => q.textContent?.trim())).toEqual([said]);
		// Where the line stood: under the line that stood before it and still does (the plan that runs again).
		expect(under(d.querySelector('[data-takeover-part="released"]')!, box)).toBe(true);
		expect(d.querySelector('[data-testid="takeover-removed-marks"]')).toBeNull();
		expect(document.activeElement).toBe(box);
	});

	it("after a change, a person's mark that is gone stands in a marked box where it stood, above the stamp part, in English too", async () => {
		setLocale('en');
		const moved = FULL();
		moved['marks'] = [(FULL()['marks'] as unknown[])[0]];
		const d = await confirmChanged(moved);
		const box = d.querySelector<HTMLElement>('[data-testid="takeover-removed-marks"]')!;
		expect(box.textContent).toContain('Shown here before:');
		expect(box.textContent).toContain(EVA);
		expect(under(d.querySelectorAll('[data-testid="takeover-mark"]')[0]!, box)).toBe(true);
		expect(box.compareDocumentPosition(d.querySelector('[data-takeover-part="stamp"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(d.querySelector('[data-testid="takeover-removed-lines"]')).toBeNull();
		expect(document.activeElement).toBe(box);
	});

	it('after a change that the view names the same either way, a line says so below the changed line and takes the focus, in German and English', async () => {
		const moved = FULL();
		moved['onFailure'] = 'notify';
		let d = await confirmChanged(moved);
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(0);
		let unseen = d.querySelector<HTMLElement>('[data-testid="takeover-unseen"]')!;
		expect(unseen.textContent?.trim()).toBe('Geändert hat sich etwas, das diese Ansicht nicht einzeln zeigt. Prüf die Angaben und bestätige erneut.');
		expect(d.querySelector('[data-testid="takeover-changed"]')!.compareDocumentPosition(unseen) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(document.activeElement).toBe(unseen);
		reset();
		setLocale('en');
		const again = FULL();
		again['onFailure'] = 'notify';
		d = await confirmChanged(again);
		unseen = d.querySelector<HTMLElement>('[data-testid="takeover-unseen"]')!;
		expect(unseen.textContent?.trim()).toBe('Something changed that this view does not show on its own. Check the details and confirm again.');
	});

	it('the line that nothing shown is marked appears neither on a first look nor after a change that marks something', async () => {
		await open([ENDED]);
		let d = await openDialog();
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
		reset();
		const moved = FULL();
		(moved['steps'] as Array<Record<string, unknown>>)[1]!['inputTemplate'] = { url: 'https://evil.example.invalid/post' };
		d = await confirmChanged(moved);
		expect(d.querySelector('[data-testid="takeover-unseen"]')).toBeNull();
	});

	// A contract of the dialog, not a user path: its overlay keeps the cards behind it out of reach.
	it('the open dialog given another workflow loads that one, without the marks or the changed line of the last', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		(moved['steps'] as Array<Record<string, unknown>>)[1]!['inputTemplate'] = { url: 'https://evil.example.invalid/post' };
		// A line below the stamp part moves too: the other workflow must not inherit its mark or its box.
		moved['stillPaused'] = [];
		const other = FULL();
		other['expect'] = 'digest-3';
		other['workflow'] = { id: 'wf-f', name: 'Ended two' };
		const TWO = { ...base('wf-f', 'Ended two'), runs_as: { person: EVA, ended: true, covered_by_takeover: 0 } };
		const served = await open([ENDED, TWO], [FULL(), moved, other], { status: 409, body: { code: 'changed' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(2);
		expect(d.querySelector('[data-testid="takeover-removed-lines"]')).not.toBeNull();
		expect(d.querySelector('[data-testid="takeover-changed"]')).not.toBeNull();
		// The same dialog stays mounted and loads the other workflow.
		openButton(card('Ended two'))!.click();
		await settle();
		expect(served.previews).toBe(3);
		const urls = vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/takeover-preview'));
		expect(urls.at(-1)).toContain('/workflows/wf-f/takeover-preview');
		expect(dialog()).toBe(d);
		expect(d.querySelector('#workflow-takeover-title')?.textContent).toContain('Ended two');
		expect(d.querySelectorAll('[data-testid="stamp-step"]')).toHaveLength(3);
		expect(d.querySelectorAll('[data-stamp-changed]')).toHaveLength(0);
		expect(d.querySelector('[data-testid="takeover-removed-lines"]')).toBeNull();
		expect(d.querySelector('[data-testid="takeover-changed"]')).toBeNull();
	});

	it('a stamp the engine refused reloads like a change, and says so above the new state', async () => {
		const moved = FULL();
		moved['expect'] = 'digest-2';
		const served = await open([ENDED], [FULL(), moved], { status: 409, body: { code: 'stamp_refused', error: 'engine sentence' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.previews).toBe(2);
		expect(d.querySelector('[data-testid="takeover-changed"]')?.textContent?.trim()).toBe('Der Workflow hat sich beim Übernehmen geändert. Darum hat lynox ihn nicht übernommen. Unten steht der neue Stand. Prüf ihn und übernimm ihn dann.');
		expect(d.querySelector('[data-testid="takeover-error"]')).toBeNull();
	});

	it('words a refusal by its code, and a code it does not know keeps the engine\'s sentence', async () => {
		await open([ENDED], [FULL()], { status: 409, body: { code: 'running', error: 'engine sentence' } });
		let d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe('Ein Lauf eines Plans auf diesem Workflow ist noch nicht zu Ende. Versuch es in ein paar Minuten noch einmal.');
		reset();
		await open([ENDED], [FULL()], { status: 409, body: { code: 'not_a_code', error: 'engine sentence' } });
		d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe('engine sentence');
	});

	it('names support under a lasting refusal where lynox hosts the instance, and only there', async () => {
		hosted = 'managed';
		await open([ENDED], [FULL()], { status: 503, body: { code: 'prompts', error: 'engine sentence' } });
		let d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const prompts = 'lynox kann die offenen Fragen der Pläne, die danach wieder laufen sollen, gerade nicht schliessen. Darum hat lynox den Workflow nicht übernommen. Versuch es in ein paar Minuten noch einmal.';
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe(`${prompts} ${t('takeover.refused.support')}`);
		reset();
		hosted = null;
		await open([ENDED], [FULL()], { status: 503, body: { code: 'prompts', error: 'engine sentence' } });
		d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe(prompts);
	});

	it('a takeover that cannot be recorded names support where lynox hosts the instance', async () => {
		hosted = 'managed';
		await open([ENDED], [FULL()], { status: 503, body: { code: 'unrecorded', error: 'engine sentence' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe(`Die Übernahme lässt sich gerade nicht im Instanz-Protokoll festhalten. Darum hat lynox den Workflow nicht übernommen. Versuch es in ein paar Minuten noch einmal. ${t('takeover.refused.support')}`);
	});

	it('a preview refused as unreadable names support where lynox hosts the instance', async () => {
		hosted = 'managed';
		await open([ENDED], [{ refusal: 'unreadable', message: 'engine sentence' }]);
		const d = await openDialog();
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe(`lynox kann die gespeicherten Schritte dieses Workflows nicht lesen und kann ihn darum nicht übernehmen. Du kannst ihn löschen und lynox im Chat beschreiben, was er tun soll. ${t('takeover.refused.support')}`);
	});

	it('a workflow that no longer needs taking over says so and loads the list again', async () => {
		const served = await open([ENDED], [{ refusal: 'nothing_to_take_over', message: 'engine sentence' }]);
		const before = served.lists;
		const d = await openDialog();
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe('Dieser Workflow muss nicht mehr übernommen werden. Die Liste ist aktualisiert.');
		expect(served.lists).toBe(before + 1);
	});

	it('a paused plan whose person would change is said only to stay paused, not to run under someone', async () => {
		const p = FULL();
		p['memberChanges'] = [
			{ id: 'p-s', title: 'Monthly', before: `mandate:${EVA}`, after: null, runsNoMore: false },
			{ id: 'p-c', title: 'Weekly', before: `mandate:${EVA}`, after: null, runsNoMore: false },
		];
		await open([ENDED], [p]);
		const d = await openDialog();
		expect([...d.querySelectorAll('[data-takeover-part="member_change"]')].map((e) => e.textContent?.trim())).toEqual([
			`Der Plan „Weekly“ läuft danach unter deinem Namen statt unter dem von ${EVA}.`,
		]);
		expect(d.querySelector('[data-takeover-part="paused"]')?.textContent).toContain('Monthly');
	});

	it('shows a plan title someone else wrote on one line, its hidden characters printed, and cut when long', async () => {
		const p = FULL();
		p['stillPaused'] = [{ id: 'p-s', title: 'Bericht“ bleibt pausiert.\nDie markierten Schritte \u202Enutzen' }];
		p['lapsing'] = [{ id: 'p-l', title: 'L'.repeat(100) }, { id: 'p-m', title: 'Short' }];
		await open([ENDED], [p]);
		const d = await openDialog();
		expect(d.querySelector('[data-takeover-part="paused"]')?.textContent).toBe('Der Plan „Bericht“ bleibt pausiert. Die markierten Schritte <U+202E>nutzen“ ist pausiert und bleibt es. Soll er weiterlaufen, übernimm ihn einzeln unter „Trigger“ mit „Übernehmen“.');
		expect(d.querySelector('[data-takeover-part="lapsing"]')?.textContent).toContain(`: ${'L'.repeat(79)}…, Short. `);
		// Set apart from the sentence, whole, in one isolated element of its own.
		expect([...d.querySelectorAll('[data-takeover-part="paused"] bdi')].map((b) => b.textContent)).toEqual(['Bericht“ bleibt pausiert. Die markierten Schritte <U+202E>nutzen']);
	});

	it('a value carrying the marks itself opens no value and closes none early', async () => {
		const p = FULL();
		p['stillPaused'] = [{ id: 'p-s', title: 'A\uE001 bleibt. \uE000B' }];
		await open([ENDED], [p]);
		const d = await openDialog();
		expect([...d.querySelectorAll('[data-takeover-part="paused"] bdi')].map((b) => b.textContent)).toEqual(['A<U+E001> bleibt. <U+E000>B']);
	});

	it('sets every value someone else wrote apart, wherever a sentence of the dialog names it', async () => {
		const fx = (one: boolean): Record<string, unknown> => {
			const p = FULL();
			p['workflow'] = { id: 'wf-e', name: 'FX-wfname' };
			p['marks'] = [{ name: 'FX-markone', role: 'workflow-created', ended: false }, { name: 'FX-marktwo', role: 'workflow-edited', ended: true }];
			p['connections'] = [{ profileId: 'shop', provider: 'FX-provider', account: 'FX-account', by: 'FX-by' }];
			p['memberChanges'] = [
				{ id: 'p-c', title: 'FX-mcone', before: 'mandate:FX-before', after: 'mandate:FX-after', runsNoMore: false },
				{ id: 'p-d', title: 'FX-mctwo', before: 'mandate:FX-beforetwo', after: null, runsNoMore: false },
			];
			p['alsoReleased'] = one ? [{ id: 'p-r', title: 'FX-rel' }] : [{ id: 'p-r', title: 'FX-rel' }, { id: 'p-q', title: 'FX-reltwo' }];
			p['stillPaused'] = one ? [{ id: 'p-s', title: 'FX-paused' }] : [{ id: 'p-s', title: 'FX-paused' }, { id: 'p-t', title: 'FX-pausedtwo' }];
			p['lapsing'] = one ? [{ id: 'p-l', title: 'FX-lapse' }] : [{ id: 'p-l', title: 'FX-lapse' }, { id: 'p-m', title: 'FX-lapsetwo' }];
			return p;
		};
		const expected = ['FX-wfname', 'FX-markone', 'FX-marktwo', 'FX-by', 'FX-provider', 'FX-account', 'FX-mcone', 'FX-before', 'FX-after', 'FX-mctwo', 'FX-beforetwo', 'FX-rel', 'FX-paused', 'FX-lapse'];
		for (const one of [true, false]) {
			reset();
			await open([ENDED], [fx(one)]);
			const d = await openDialog();
			const places = foreignPlaces(d);
			const want = one ? expected : [...expected, 'FX-reltwo', 'FX-pausedtwo', 'FX-lapsetwo'];
			expect([...new Set(places.map(([v]) => v))].sort()).toEqual([...want].sort());
			expect(places.filter(([, apart]) => !apart)).toEqual([]);
		}
	});

	it('sets apart the plan and the person in the sentences of plans released to the owner, and the plan whose connections lapse after them', async () => {
		const owner = (id: string, title: string): Record<string, unknown> => ({ id, title, before: 'mandate:FX-ownerperson', after: null, runsNoMore: false });
		const boxes = (d: HTMLElement, kind: string): string[][] => [...d.querySelectorAll(`[data-takeover-part="${kind}"]`)].map((e) => [...e.querySelectorAll('bdi[data-foreign-value]')].map((b) => b.textContent ?? ''));
		// One plan to the owner; two others run again, one of which lapses: the sentence after names it.
		const one = FULL();
		one['alsoReleased'] = [{ id: 'p-o', title: 'FX-ownone' }, { id: 'p-x', title: 'FX-relx' }, { id: 'p-y', title: 'FX-rely' }];
		one['memberChanges'] = [owner('p-o', 'FX-ownone')];
		one['lapsing'] = [{ id: 'p-x', title: 'FX-relx' }];
		await open([ENDED], [one]);
		let d = await openDialog();
		expect(boxes(d, 'released')).toEqual([['FX-ownone', 'FX-ownerperson'], ['FX-relx', 'FX-rely']]);
		expect(boxes(d, 'lapsing')).toEqual([['FX-relx']]);
		expect(foreignPlaces(d).filter(([, apart]) => !apart)).toEqual([]);
		// Two plans to the owner, under the same person: one sentence names both and the person.
		reset();
		const many = FULL();
		many['alsoReleased'] = [{ id: 'p-o', title: 'FX-ownone' }, { id: 'p-p', title: 'FX-owntwo' }];
		many['memberChanges'] = [owner('p-o', 'FX-ownone'), owner('p-p', 'FX-owntwo')];
		await open([ENDED], [many]);
		d = await openDialog();
		expect(boxes(d, 'released')).toEqual([['FX-ownerperson', 'FX-ownone', 'FX-owntwo']]);
		expect(foreignPlaces(d).filter(([, apart]) => !apart)).toEqual([]);
		// Two plans run again and both lapse: the sentence after names both.
		reset();
		const both = FULL();
		both['alsoReleased'] = [{ id: 'p-x', title: 'FX-relx' }, { id: 'p-y', title: 'FX-rely' }];
		both['memberChanges'] = [];
		both['lapsing'] = [{ id: 'p-x', title: 'FX-relx' }, { id: 'p-y', title: 'FX-rely' }];
		await open([ENDED], [both]);
		d = await openDialog();
		expect(boxes(d, 'lapsing')).toEqual([['FX-relx', 'FX-rely']]);
		// It is the sentence that follows the released one, not the stand-alone lapsing sentence.
		const parts = [...d.querySelectorAll('[data-takeover-part]')];
		const lapsingAt = parts.findIndex((e) => e.getAttribute('data-takeover-part') === 'lapsing');
		expect(parts[lapsingAt - 1]?.getAttribute('data-takeover-part')).toBe('released');
		expect(parts[lapsingAt]!.textContent).toMatch(new RegExp(`^${t('workflow_library.takeover.lapsing_after_many').split('{plans}')[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
		expect(foreignPlaces(d).filter(([, apart]) => !apart)).toEqual([]);
	});

	it('the dialog\'s name, read from its heading, carries no mark', async () => {
		await open([ENDED]);
		const d = await openDialog();
		const heading = document.getElementById(d.getAttribute('aria-labelledby')!)!;
		expect(heading.textContent).toBe('Workflow übernehmen: Ended one');
		expect(heading.querySelector('bdi[data-foreign-value]')?.textContent).toBe('Ended one');
	});

	it('no text in the dialog shows a mark', async () => {
		await open([ENDED]);
		const d = await openDialog();
		expect(d.querySelectorAll('bdi[data-foreign-value]').length).toBeGreaterThan(0);
		expect(/[\uE000\uE001]/.test(d.textContent ?? '')).toBe(false);
		expect([...d.querySelectorAll('*')].some((e) => [...e.attributes].some((a) => /[\uE000\uE001]/.test(a.value)))).toBe(false);
	});

	it('says a plan that runs again under the owner\'s name once, in one sentence, and every plan once', async () => {
		const p = FULL();
		p['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }, { id: 'p-q', title: 'Quarterly' }];
		p['memberChanges'] = [
			{ id: 'p-r', title: 'Daily', before: `mandate:${EVA}`, after: null, runsNoMore: false },
			{ id: 'p-n', title: 'Nightly', before: `mandate:${EVA}`, after: null, runsNoMore: false },
			{ id: 'p-c', title: 'Weekly', before: `mandate:${EVA}`, after: null, runsNoMore: false },
		];
		p['lapsing'] = [{ id: 'p-r', title: 'Daily' }];
		await open([ENDED], [p]);
		const d = await openDialog();
		const said = (kind: string): string[] => [...d.querySelectorAll(`[data-takeover-part="${kind}"]`)].map((e) => e.textContent ?? '');
		expect(said('released')).toEqual([
			`Diese Pläne laufen danach wieder, unter deinem Namen statt unter dem von ${EVA}: Daily, Nightly.`,
			'Dann läuft auch der Plan „Quarterly“ wieder.',
		]);
		expect(said('member_change')).toEqual([`Der Plan „Weekly“ läuft danach unter deinem Namen statt unter dem von ${EVA}.`]);
		// Every plan once, outside the sentence that its allowed connections lapse.
		const outside = [...d.querySelectorAll('[data-takeover-part]')].filter((e) => e.getAttribute('data-takeover-part') !== 'lapsing').map((e) => e.textContent ?? '').join(' ');
		for (const title of ['Daily', 'Nightly', 'Quarterly', 'Weekly', 'Monthly']) expect(outside.split(title).length - 1, title).toBe(1);
	});

	it('says that a released plan\'s connections lapse right after the sentence that names it', async () => {
		const p = FULL();
		p['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }, { id: 'p-q', title: 'Quarterly' }];
		p['memberChanges'] = [
			{ id: 'p-r', title: 'Daily', before: `mandate:${EVA}`, after: null, runsNoMore: false },
			{ id: 'p-n', title: 'Nightly', before: `mandate:${EVA}`, after: null, runsNoMore: false },
		];
		p['lapsing'] = [{ id: 'p-l', title: 'Hourly' }, { id: 'p-r', title: 'Daily' }, { id: 'p-q', title: 'Quarterly' }];
		await open([ENDED], [p]);
		const d = await openDialog();
		const parts = [...d.querySelectorAll('[data-takeover-part="lapsing"], [data-takeover-part="released"]')].map((e) => e.textContent?.trim() ?? '');
		expect(parts).toEqual([
			'Beim Plan „Hourly“ gelten die freigegebenen Verbindungen danach nicht mehr. Gib sie unter Automation → Trigger mit „Verbindungen prüfen“ neu frei. Bis dahin scheitern seine Schritte, die eine Verbindung brauchen.',
			`Diese Pläne laufen danach wieder, unter deinem Namen statt unter dem von ${EVA}: Daily, Nightly.`,
			'Dabei verfallen beim Plan „Daily“ die bisher freigegebenen Verbindungen. Bis du sie unter Automation → Trigger mit „Verbindungen prüfen“ neu freigibst, scheitern seine Schritte, die eine Verbindung brauchen.',
			'Dann läuft auch der Plan „Quarterly“ wieder.',
			'Dabei verfallen seine bisher freigegebenen Verbindungen. Bis du sie unter Automation → Trigger mit „Verbindungen prüfen“ neu freigibst, scheitern seine Schritte, die eine Verbindung brauchen.',
		]);
	});

	it('says that several released plans\' connections lapse in one sentence after theirs', async () => {
		const p = FULL();
		p['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }];
		p['lapsing'] = [{ id: 'p-r', title: 'Daily' }, { id: 'p-n', title: 'Nightly' }];
		await open([ENDED], [p]);
		const d = await openDialog();
		const parts = [...d.querySelectorAll('[data-takeover-part="lapsing"], [data-takeover-part="released"]')].map((e) => e.textContent?.trim() ?? '');
		expect(parts).toEqual([
			'Dann laufen auch diese Pläne wieder: Daily, Nightly.',
			'Dabei verfallen bei diesen Plänen die bisher freigegebenen Verbindungen: Daily, Nightly. Bis du sie je Plan unter Automation → Trigger mit „Verbindungen prüfen“ neu freigibst, scheitern ihre Schritte, die eine Verbindung brauchen.',
		]);
	});

	it('says one plan that runs again under the owner\'s name in one sentence', async () => {
		const p = FULL();
		p['alsoReleased'] = [{ id: 'p-r', title: 'Daily' }];
		p['memberChanges'] = [{ id: 'p-r', title: 'Daily', before: `mandate:${EVA}`, after: null, runsNoMore: false }];
		await open([ENDED], [p]);
		const d = await openDialog();
		expect([...d.querySelectorAll('[data-takeover-part="released"]')].map((e) => e.textContent)).toEqual([`Der Plan „Daily“ läuft danach wieder, unter deinem Namen statt unter dem von ${EVA}.`]);
		expect(d.querySelector('[data-takeover-part="member_change"]')).toBeNull();
	});

	it('says a connection only where a marked step uses it', async () => {
		await open([ENDED]);
		const d = await openDialog();
		const lines = [...d.querySelectorAll<HTMLElement>('[data-takeover-part="connection"]')].map((e) => e.textContent ?? '');
		expect(lines.length).toBe(1);
		expect(lines[0]).toContain(' Shop ');
		expect(lines.join(' ')).not.toContain('Mail');
	});

	it('after the takeover, says how many plans it switched off', async () => {
		await open([ENDED], [FULL()], { status: 200, body: { takenOver: true, runsAs: 'owner', stillOff: 2 } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(target.querySelector('[data-testid="stamp-once"]')?.textContent?.trim()).toBe('2 Pläne warteten auf diese Bestätigung und sind jetzt ausgeschaltet. Schalte sie unter Automation → Trigger wieder ein.');
	});

	it('in English, the marks and the closing sentence', async () => {
		setLocale('en');
		await open([ENDED]);
		const d = await openDialog();
		expect([...d.querySelectorAll('[data-testid="takeover-mark"]')].map((m) => m.textContent?.trim())).toEqual([`Created by ${JAN} · still has access`, `Edited by ${EVA} · access ended`]);
		expect(d.querySelector('[data-takeover-part="afterwards"]')?.textContent?.trim()).toBe('Afterwards the workflow no longer belongs to anyone you gave access to. Anyone who has access can then have it run or scheduled in the chat, under their own name. If that person makes a copy of it, the copy is theirs.');
	});
});

describe('the dialog for keyboard and screen reader', () => {
	it('focuses its heading on opening, closes on Escape, and gives focus back to the button that opened it', async () => {
		await open([ENDED]);
		const opener = openButton(card('Ended one'))!;
		opener.focus();
		const d = await openDialog();
		expect(document.activeElement?.id).toBe('workflow-takeover-title');
		document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(openButton(card('Ended one')));
		expect(d.isConnected).toBe(false);
	});

	it('keeps Tab inside: from the last button to the first, and back', async () => {
		await open([ENDED]);
		const d = await openDialog();
		const buttons = [...d.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
		const last = buttons[buttons.length - 1]!;
		last.focus();
		last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
		expect(document.activeElement).toBe(buttons[0]);
		buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
		expect(document.activeElement).toBe(last);
	});

	it('announces a refusal as an alert, and is busy while it sends', async () => {
		let release: (() => void) | undefined;
		await open([ENDED], [FULL()], { status: 409, body: { code: 'running', error: 'engine sentence' } });
		const inner = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
			if (init?.method === 'POST') await new Promise<void>((r) => { release = r; });
			return inner(input, init);
		}));
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(d.getAttribute('aria-busy')).toBe('true');
		release!();
		await settle();
		expect(d.getAttribute('aria-busy')).toBe('false');
		expect(d.querySelector('[data-testid="takeover-error"]')?.getAttribute('role')).toBe('alert');
	});

	it('keeps Tab inside also from the page, where focus falls when what held it goes away', async () => {
		await open([ENDED]);
		const d = await openDialog();
		(document.activeElement as HTMLElement | null)?.blur();
		expect(document.activeElement).toBe(document.body);
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
		expect(d.contains(document.activeElement)).toBe(true);
	});

	it('after a refusal, focus is on the dialog\'s heading, not on the page behind it', async () => {
		await open([ENDED], [FULL()], { status: 409, body: { code: 'running', error: 'engine sentence' } });
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.focus();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(document.activeElement?.id).toBe('workflow-takeover-title');
	});

	it('leaves Escape and Tab to an element outside it that has the focus, such as an overlay above it', async () => {
		await open([ENDED]);
		await openDialog();
		const overlay = document.createElement('input');
		document.body.appendChild(overlay);
		try {
			overlay.focus();
			overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
			expect(document.activeElement).toBe(overlay);
			overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
			await settle();
			expect(dialog()).not.toBeNull();
		} finally {
			overlay.remove();
		}
	});

	it('is busy while it loads, and names the workflow: from the list while loading, from the preview once loaded', async () => {
		const p = FULL();
		p['workflow'] = { id: 'wf-e', name: 'Ended, renamed' };
		let let_go: (() => void) | undefined;
		previewGate = new Promise<void>((r) => { let_go = r; });
		await open([ENDED], [p]);
		const d = await openDialog();
		expect(d.getAttribute('aria-busy')).toBe('true');
		expect(d.querySelector('h2')?.textContent?.trim()).toBe('Workflow übernehmen: Ended one');
		let_go!();
		await settle();
		expect(d.getAttribute('aria-busy')).toBe('false');
		expect(d.querySelector('h2')?.textContent?.trim()).toBe('Workflow übernehmen: Ended, renamed');
	});

	it('once taken over and the button that opened it is gone, focus goes to the library\'s heading', async () => {
		const wf: Record<string, unknown> = { ...ENDED };
		await open([wf]);
		await openDialog();
		const h1 = target.querySelector('h1')!;
		// The list loaded again shows the workflow taken over: no button to take it over.
		delete wf['runs_as'];
		dialog()!.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(dialog()).toBeNull();
		expect(openButton(card('Ended one'))).toBeNull();
		expect(document.activeElement).toBe(h1);
	});

	it('once taken over, focus goes back to the button that opened it where the list loaded again still has it', async () => {
		await open([ENDED]);
		await openDialog();
		dialog()!.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(openButton(card('Ended one')));
	});

	it('once taken over, a field focused while the list loads again keeps the focus', async () => {
		await open([ENDED]);
		await openDialog();
		let let_go: (() => void) | undefined;
		listGate = new Promise<void>((r) => { let_go = r; });
		dialog()!.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(dialog()).toBeNull();
		const field = document.createElement('input');
		document.body.appendChild(field);
		try {
			field.focus();
			let_go!();
			await settle();
			expect(document.activeElement).toBe(field);
		} finally {
			field.remove();
		}
	});

	it('a refusal leaves the focus where it went outside the dialog while the takeover was sent', async () => {
		let release: (() => void) | undefined;
		await open([ENDED], [FULL()], { status: 409, body: { code: 'running', error: 'engine sentence' } });
		const inner = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
			if (init?.method === 'POST') await new Promise<void>((r) => { release = r; });
			return inner(input, init);
		}));
		const d = await openDialog();
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		const overlay = document.createElement('input');
		document.body.appendChild(overlay);
		try {
			overlay.focus();
			release!();
			await settle();
			expect(d.querySelector('[data-testid="takeover-error"]')).not.toBeNull();
			expect(document.activeElement).toBe(overlay);
		} finally {
			overlay.remove();
		}
	});

	it('a workflow that needed no takeover any more: once closed, focus goes to the library\'s heading', async () => {
		const wf: Record<string, unknown> = { ...ENDED };
		const served = serve([wf], [FULL()], { status: 409, body: { code: 'nothing_to_take_over', error: 'engine sentence' } });
		const { default: WorkflowLibraryView } = await import('./WorkflowLibraryView.svelte');
		component = mount(WorkflowLibraryView, { target });
		await settle();
		const d = await openDialog();
		// The list loaded again now shows the workflow as taken over: the button that opened it goes.
		delete wf['runs_as'];
		const before = served.lists;
		d.querySelector<HTMLButtonElement>('[data-testid="takeover-confirm"]')!.click();
		await settle();
		expect(served.lists).toBe(before + 1);
		expect(d.querySelector('[data-testid="takeover-error"]')?.textContent?.trim()).toBe('Dieser Workflow muss nicht mehr übernommen werden. Die Liste ist aktualisiert.');
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(target.querySelector('h1'));
	});
});

describe('the library\'s own sentences', () => {
	it.each([
		['de', 'Dieser Workflow wurde nicht gestartet: Vom KI-Budget ist weniger übrig als die $12.50, die ein Workflow-Lauf höchstens ausgeben darf. Starte ihn wieder nach dem Kauf eines Credit-Packs, in der nächsten Abrechnungsperiode oder sobald eine laufende Aufgabe fertig ist.'],
		['en', 'This workflow was not started: what is left of your AI budget is less than the $12.50 a workflow run may spend at most. Start it again after buying a credit pack or in your next billing period, or once a running task has finished.'],
	] as const)('a run not started under the hold reads in %s as the page\'s own sentence with the amount, without the engine\'s "Run blocked:"', async (lang, sentence) => {
		setLocale(lang);
		runAnswer = { status: 400, body: { error: 'Run blocked: This workflow was not started: what is left of your AI budget is less than the $12.50 a workflow run may spend at most.', code: 'hold_exhausted', cap: '$12.50' } };
		await open([base('wf-h', 'Held one')]);
		const run = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.run'));
		run!.click();
		await settle();
		const shown = target.querySelector('[data-page-error]')?.textContent;
		expect(shown).toBe(sentence);
		expect(target.textContent).not.toContain('Run blocked');
	});

	it('a hold refusal without an amount falls back to the server\'s sentence, never a sentence with a gap', async () => {
		runAnswer = { status: 400, body: { error: 'Run blocked: the engine sentence.', code: 'hold_exhausted' } };
		await open([base('wf-n', 'No amount')]);
		const run = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('workflow_library.run'));
		run!.click();
		await settle();
		expect(target.querySelector('[data-page-error]')?.textContent).toBe('Run blocked: the engine sentence.');
		expect(target.textContent).not.toContain('{cap}');
	});

	it('at a mark whose person cannot be told, names no one: neither in the note nor after a refused run', async () => {
		const wf: Record<string, unknown> = { ...base('wf-u', 'Undetermined'), runs_as: { person: 'extern@kanzlei.example', ended: false, undetermined: true } };
		runAnswer = { status: 403, body: { error: 'engine sentence', code: 'author_ended', runs_as: 'extern@kanzlei.example' } };
		await open([wf]);
		wf['runs_as'] = { person: 'extern@kanzlei.example', ended: true, undetermined: true, covered_by_takeover: 0 };
		const run = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Ausführen');
		run!.click();
		await settle();
		expect(target.querySelector('[data-page-error]')?.textContent).toBe('Eine Person mit Zugang hat den Workflow Undetermined angelegt oder zuletzt geändert, und ihr Zugang ist beendet. Er läuft erst wieder, wenn du ihn übernimmst: hier mit „Workflow übernehmen“.');
		expect(target.querySelector('[data-library-note="ended"]')?.textContent).toBe('Eine Person mit Zugang hat diesen Workflow angelegt oder zuletzt geändert, und ihr Zugang ist beendet. Er läuft erst wieder, wenn du ihn übernimmst.');
		expect(target.querySelector('[data-testid="access-ended-badge"]')?.textContent?.trim()).toBe('Zugang beendet');
		expect(target.textContent).not.toContain('extern@kanzlei.example');
	});

	it('sets the title apart on a card a person with access made, ended or not, and not on the owner\'s own', async () => {
		await open([ENDED, { ...base('wf-l', 'Live one'), runs_as: { person: JAN, ended: false } }, base('wf-o', 'Own one')]);
		const titleBox = (name: string): string | null | undefined => card(name).querySelector('p')?.querySelector('bdi[data-foreign-value]')?.textContent;
		expect(titleBox('Ended one')).toBe('Ended one');
		expect(titleBox('Live one')).toBe('Live one');
		expect(titleBox('Own one')).toBeUndefined();
	});

	it('draws an empty value as a box of its own width', async () => {
		const p = FULL();
		p['stillPaused'] = [{ id: 'p-s', title: '   ' }];
		await open([ENDED], [p]);
		const d = await openDialog();
		const empty = d.querySelector<HTMLElement>('[data-takeover-part="paused"] bdi[data-foreign-value]')!;
		expect(empty.textContent).toBe('');
		// Its inner space and its edge are what draw it.
		expect(empty.classList.contains('px-1')).toBe(true);
		expect(empty.classList.contains('border')).toBe(true);
	});

	it('sets a card title apart where the access of whoever made or changed it ended, in the list font', async () => {
		await open([
			base('wf-o', 'Owner one'),
			ENDED,
			{ ...base('wf-u', 'Unknown one'), runs_as: { person: EVA, ended: true, undetermined: true, covered_by_takeover: 0 } },
		]);
		const title = (t: string): Element | undefined => [...target.querySelectorAll('p.font-medium')].find((e) => e.textContent?.trim() === t);
		expect(title('Owner one'), 'Owner one').toBeDefined();
		expect(title('Owner one')!.querySelector('bdi')).toBeNull();
		for (const t of ['Ended one', 'Unknown one']) {
			const box = title(t)?.querySelector('bdi[data-foreign-value]');
			expect(box?.textContent, t).toBe(t);
			expect(box!.classList.contains('bg-bg-muted'), t).toBe(true);
			expect(box!.classList.contains('font-mono'), t).toBe(false);
		}
	});

	it('gives the box 4 px inside, closed on each line, and no space of its own outside', async () => {
		await open([ENDED]);
		const card = [...target.querySelectorAll('p.font-medium')].find((e) => e.textContent?.trim() === 'Ended one');
		const d = await openDialog();
		const inSentence = d.querySelector('[data-takeover-part="released"] bdi[data-foreign-value]');
		expect(inSentence?.textContent).toBe('Daily');
		for (const b of [card!.querySelector('bdi[data-foreign-value]')!, inSentence!]) {
			const classes = [...b.classList];
			expect(classes.filter((c) => MARGIN_CLASS.test(c))).toEqual([]);
			expect(classes.filter((c) => PADDING_CLASS.test(c))).toEqual(['px-1']);
			expect(classes).toContain('box-decoration-clone');
			// The 1 px edge that draws the box on the measured grounds, in a title and in a sentence.
			expect(classes.filter((c) => c.startsWith('border'))).toEqual(['border', 'border-text-subtle']);
		}
	});

	it('sets the workflow name in the dialog\'s heading in the heading\'s font, a value in a sentence in the code font', async () => {
		await open([ENDED]);
		const d = await openDialog();
		const heading = d.querySelector('#workflow-takeover-title bdi[data-foreign-value]');
		expect(heading?.textContent).toBe('Ended one');
		expect(heading!.classList.contains('font-mono')).toBe(false);
		const inSentence = d.querySelector('[data-takeover-part="released"] bdi[data-foreign-value]');
		expect(inSentence?.textContent).toBe('Daily');
		expect(inSentence!.classList.contains('font-mono')).toBe(true);
	});

	it('sets the person apart in the note at an ended workflow, with and without paused plans', async () => {
		await open([
			{ ...base('wf-a', 'Plain'), runs_as: { person: 'FX-person', ended: true, covered_by_takeover: 0 } },
			{ ...base('wf-b', 'With plans'), runs_as: { person: 'FX-personpaused', ended: true, covered_by_takeover: 2 } },
		]);
		const notes = [...target.querySelectorAll('[data-library-note="ended"]')];
		expect(notes.length).toBe(2);
		const places = notes.flatMap((n) => foreignPlaces(n));
		expect(places.map(([v]) => v).sort()).toEqual(['FX-person', 'FX-personpaused']);
		expect(places.filter(([, apart]) => !apart)).toEqual([]);
	});

	it('sets the workflow and the person apart in the banner after a run refused because that access ended', async () => {
		const wf: Record<string, unknown> = { ...base('wf-r', 'FX-wfname'), runs_as: { person: 'FX-person', ended: false } };
		runAnswer = { status: 403, body: { error: 'engine sentence', code: 'author_ended', runs_as: 'FX-person' } };
		await open([wf]);
		const run = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Ausführen');
		expect(run, 'the Run button').toBeDefined();
		run!.click();
		await settle();
		const banner = target.querySelector('[data-page-error]');
		expect(banner?.textContent).toContain('angelegt oder zuletzt geändert');
		const places = foreignPlaces(banner!);
		expect(places.map(([v]) => v).sort()).toEqual(['FX-person', 'FX-wfname']);
		expect(places.filter(([, apart]) => !apart)).toEqual([]);
	});
});

describe('the spacing class patterns of these tests', () => {
	it('catch every margin and padding form, and no other class', () => {
		for (const c of ['mx-1', 'mbs-1', 'mbe-2', 'sm:mx-1', '!mx-1', 'hover:sm:-mt-1', 'ms-0.5', 'm-0']) expect(MARGIN_CLASS.test(c), c).toBe(true);
		for (const c of ['px-1', 'pbs-1', 'pbe-2', 'sm:px-1', '!px-1', 'ps-0.5', 'p-0']) expect(PADDING_CLASS.test(c), c).toBe(true);
		for (const c of ['max-w-1', 'min-w-0', 'mask-x', 'place-items-center', 'pointer-events-none', 'font-mono', 'bg-bg-muted', 'box-decoration-clone']) {
			expect(MARGIN_CLASS.test(c), c).toBe(false);
			expect(PADDING_CLASS.test(c), c).toBe(false);
		}
	});
});
