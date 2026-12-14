import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// Writing on a run whose form became unmeasured after an approval that did not confirm it: the
// block that offers writing on asks for the same confirmation as the approval, and the resume
// sends it. A run halted on anything else is not asked, unless the engine refuses it for that.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// Halted while writing: one target written, one left.
const RUN: BulkRunDetailData = {
	id: 'r1', createdAt: '2026-12-14T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'writing', total: 2,
	changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
	kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: 'engine English', haltKey: 'writeFormUnconfirmed',
	costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: null, failureLimit: 0, resumeOpen: 1, resumeTries: 1, resumeSends: 1, deselected: 0,
	checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
	listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
};
const TARGETS: BulkTarget[] = [1, 2].map((seq) => ({
	seq, key: `gid://shopify/Product/${seq}`, change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'],
}));

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let shown: BulkRunDetailData;
/** The bodies the resume route was sent, in order. */
let resumeBodies: Record<string, unknown>[];
/** The code each resume is refused with, in order; once used up, the resume is accepted. */
let refusals: string[];
/** Every action sent, in order: the route's last segment and the body. */
let posts: { action: string; body: Record<string, unknown> }[];
/** The code each approval is refused with, in order; once used up, the approval is accepted. */
let approveRefusals: string[];
/** What the run reads as once an action of this name went through. */
let after: Record<string, BulkRunDetailData>;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	shown = RUN;
	resumeBodies = [];
	refusals = [];
	posts = [];
	approveRefusals = [];
	after = {};
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'POST') {
			const action = u.slice(u.lastIndexOf('/') + 1);
			const body = (init.body === undefined || init.body === null ? {} : JSON.parse(String(init.body))) as Record<string, unknown>;
			posts.push({ action, body });
			const code = action === 'resume' ? refusals.shift() : action === 'approve' ? approveRefusals.shift() : undefined;
			if (action === 'resume') resumeBodies.push(body);
			if (code !== undefined) return reply({ error: 'engine English', code }, 409);
			const next = after[action];
			if (next !== undefined) shown = next;
			return reply({});
		}
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: TARGETS.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(shown);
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

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

const writeOn = (): HTMLButtonElement =>
	[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('bulk.resume.write'))!;
const confirmBox = (): HTMLInputElement | null => target.querySelector<HTMLInputElement>('[data-testid="bulk-resume-unmeasured-confirm"]');
/** The block that offers writing on. */
const block = (): Element => writeOn().closest('div.space-y-3')!;

describe('writing on a run whose form became unmeasured after its approval', () => {
	it('asks for the approval\'s confirmation in the block that offers writing on, holds the button until it is given, and sends it', async () => {
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed'));
		// The approval's own note, and a statement of its own that names writing on, in the block that offers it.
		expect(block().querySelector('[data-testid="bulk-resume-unmeasured-note"]')?.textContent?.trim()).toBe(t('bulk.approve.unmeasured_note'));
		expect(confirmBox()).not.toBeNull();
		expect(block().contains(confirmBox())).toBe(true);
		expect(confirmBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm'));
		expect(writeOn().disabled).toBe(true);
		const hint = target.querySelector('[data-testid="bulk-resume-confirm-first"]');
		expect(hint?.textContent?.trim()).toBe(t('bulk.resume.confirm_first'));
		expect(writeOn().getAttribute('aria-describedby')).toBe(hint?.id);
		confirmBox()!.click();
		await settle();
		expect(writeOn().disabled).toBe(false);
		expect(target.querySelector('[data-testid="bulk-resume-confirm-first"]')).toBeNull();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1', unmeasuredConfirmed: true }]);
	});

	it('does not ask a run halted on anything else, and sends no confirmation with its resume', async () => {
		shown = { ...RUN, haltKey: 'unavailable', writeForm: 'measured' };
		await render();
		expect(confirmBox()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-resume-unmeasured-note"]')).toBeNull();
		expect(writeOn().disabled).toBe(false);
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }]);
	});

	it('asks for it once the engine refuses writing on without it, says why, and sends it with the next resume', async () => {
		shown = { ...RUN, haltKey: 'unavailable' };
		refusals = ['unmeasured_unconfirmed'];
		await render();
		expect(confirmBox()).toBeNull();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }]);
		expect([...target.querySelectorAll('[data-testid="bulk-action-error"]')].map((p) => p.textContent?.trim())).toEqual([t('bulk.resume.refused.unmeasured_unconfirmed')]);
		expect(confirmBox()).not.toBeNull();
		expect(writeOn().disabled).toBe(true);
		confirmBox()!.click();
		await settle();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }, { checksum: 'c1', unmeasuredConfirmed: true }]);
	});
});

const errorLines = (): string[] => [...target.querySelectorAll('[data-testid="bulk-action-error"]')].map((p) => p.textContent?.trim() ?? '');

describe('confirming the probe of a run whose form became unmeasured after its approval', () => {
	// Halted at its probe: one target written, waiting for the owner to check it.
	const AT_PROBE: BulkRunDetailData = {
		...RUN, haltKey: 'probeRequired', haltReason: 'probeRequired', probeConfirmed: false, maxTargets: null,
		probe: { key: 'gid://shopify/Product/1', fields: ['title'], found: true },
	};
	// The probe confirmed, halted at its maximum of one: writing on goes on under a higher maximum.
	const PROBE_CONFIRMED: BulkRunDetailData = { ...RUN, haltKey: 'maxTargets', haltReason: 'maxTargets', probeConfirmed: true, maxTargets: 1, probe: null };
	const go = (): HTMLButtonElement =>
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('bulk.probe.continue'))!;
	const probeBox = (): HTMLInputElement => target.querySelector<HTMLInputElement>('input[type=checkbox]')!;
	const probeConfirmBox = (): HTMLInputElement | null => target.querySelector<HTMLInputElement>('[data-testid="bulk-probe-unmeasured-confirm"]');

	it('asks for the confirmation where the engine refuses writing on without it, never in the engine\'s words, and a click with the tick writes on', async () => {
		shown = AT_PROBE;
		refusals = ['unmeasured_unconfirmed'];
		after = { 'confirm-probe': PROBE_CONFIRMED, resume: { ...PROBE_CONFIRMED, haltKey: null, haltReason: null, phase: 'writing' } };
		await render();
		expect(probeConfirmBox()).toBeNull();
		probeBox().click();
		await settle();
		go().click();
		await settle();
		expect(posts.map((p) => p.action)).toEqual(['confirm-probe', 'resume']);
		expect(posts[1]!.body).not.toHaveProperty('unmeasuredConfirmed');
		// The run is loaded again: the probe stands, and writing on asks for the confirmation.
		expect(errorLines()).toEqual([t('bulk.resume.refused.unmeasured_unconfirmed')]);
		expect(target.textContent).not.toContain('engine English');
		expect(confirmBox()).not.toBeNull();
		expect(block().contains(confirmBox())).toBe(true);
		expect(writeOn().disabled).toBe(true);
		confirmBox()!.click();
		await settle();
		expect(writeOn().disabled).toBe(false);
		writeOn().click();
		await settle();
		expect(posts.map((p) => p.action)).toEqual(['confirm-probe', 'resume', 'resume']);
		expect(posts[2]!.body).toMatchObject({ checksum: 'c1', unmeasuredConfirmed: true });
		expect(errorLines()).toEqual([]);
	});

	it('asks for it in the probe block where the engine says so, holds the button until it is given, and sends it with the one click', async () => {
		shown = { ...AT_PROBE, writeFormAsks: true };
		await render();
		expect(probeConfirmBox()).not.toBeNull();
		expect(probeConfirmBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm'));
		expect(target.querySelector('[data-testid="bulk-probe-unmeasured-note"]')?.textContent?.trim()).toBe(t('bulk.approve.unmeasured_note'));
		probeBox().click();
		await settle();
		expect(go().disabled).toBe(true);
		const hint = target.querySelector('[data-testid="bulk-probe-confirm-first"]');
		expect(hint?.textContent?.trim()).toBe(t('bulk.resume.confirm_first'));
		expect(go().getAttribute('aria-describedby')).toBe(hint?.id);
		probeConfirmBox()!.click();
		await settle();
		expect(go().disabled).toBe(false);
		go().click();
		await settle();
		expect(posts.map((p) => p.action)).toEqual(['confirm-probe', 'resume']);
		expect(posts[1]!.body).toMatchObject({ checksum: 'c1', unmeasuredConfirmed: true });
		expect(errorLines()).toEqual([]);
	});

	it('does not ask a probe whose run the engine does not ask, and sends no confirmation', async () => {
		shown = { ...AT_PROBE, writeFormAsks: false };
		await render();
		expect(probeConfirmBox()).toBeNull();
		probeBox().click();
		await settle();
		go().click();
		await settle();
		expect(posts[1]!.body).not.toHaveProperty('unmeasuredConfirmed');
	});
});

describe('writing on again after the confirmation went through', () => {
	it('does not ask again when the run halts on something else while the page stays open', async () => {
		shown = { ...RUN, haltKey: 'unavailable' };
		refusals = ['unmeasured_unconfirmed'];
		after = { resume: { ...RUN, haltKey: 'unavailable', haltReason: 'unavailable' } };
		await render();
		writeOn().click();
		await settle();
		expect(confirmBox()).not.toBeNull();
		confirmBox()!.click();
		await settle();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }, { checksum: 'c1', unmeasuredConfirmed: true }]);
		// Halted again on its own reason: the confirmation is recorded, and the page no longer asks.
		expect(confirmBox()).toBeNull();
		expect(writeOn().disabled).toBe(false);
		writeOn().click();
		await settle();
		expect(resumeBodies[2]).toEqual({ checksum: 'c1' });
	});
});

describe('approving an undo of a run whose form is unmeasured now', () => {
	const UNDO: BulkRunDetailData = {
		...RUN, id: 'r1', kind: 'undo', sourceRunId: 'r0', phase: 'previewed', haltKey: null, haltReason: null, applied: 0, probeConfirmed: true, maxTargets: null,
	};
	const approveButton = (): HTMLButtonElement =>
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('bulk.undo.approve'))!;
	const undoBox = (): HTMLInputElement | null => target.querySelector<HTMLInputElement>('[data-testid="bulk-undo-unmeasured-confirm"]');

	it('asks for the confirmation where no approval of its chain gave it, holds the button until it is given, and sends it', async () => {
		shown = { ...UNDO, writeFormAsks: true };
		await render();
		expect(undoBox()).not.toBeNull();
		expect(undoBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.approve.unmeasured_confirm'));
		expect(target.querySelector('[data-testid="bulk-undo-unmeasured-note"]')?.textContent?.trim()).toBe(t('bulk.approve.unmeasured_note'));
		expect(approveButton().disabled).toBe(true);
		const hint = target.querySelector('[data-testid="bulk-undo-confirm-first"]');
		expect(hint?.textContent?.trim()).toBe(t('bulk.approve.confirm_first'));
		expect(approveButton().getAttribute('aria-describedby')).toBe(hint?.id);
		undoBox()!.click();
		await settle();
		expect(approveButton().disabled).toBe(false);
		approveButton().click();
		await settle();
		expect(posts).toEqual([{ action: 'approve', body: { checksum: 'c1', unmeasuredConfirmed: true } }]);
	});

	it('does not ask an undo whose chain\'s run confirmed the form, and sends no confirmation', async () => {
		shown = { ...UNDO, writeFormAsks: false };
		await render();
		expect(undoBox()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-undo-unmeasured-note"]')).toBeNull();
		expect(approveButton().disabled).toBe(false);
		approveButton().click();
		await settle();
		expect(posts).toEqual([{ action: 'approve', body: { checksum: 'c1' } }]);
	});

	it('asks for it once the engine refuses the approval without it, in the page\'s words by the box, and approves with it', async () => {
		shown = UNDO;
		approveRefusals = ['unmeasured_unconfirmed'];
		await render();
		expect(undoBox()).toBeNull();
		approveButton().click();
		await settle();
		// The undo's own words at its approval: approve it, never write on.
		expect(errorLines()).toEqual([t('bulk.resume.refused.unmeasured_unconfirmed_undo_approve')]);
		expect(target.textContent).not.toContain('engine English');
		expect(undoBox()).not.toBeNull();
		// By the box it names ("tick the box above"), before the discard offer below the block.
		const line = target.querySelector('[data-testid="bulk-action-error"]')!;
		expect(undoBox()!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const discardOffer = target.querySelector('[data-testid="bulk-discard"]');
		if (discardOffer !== null) expect(line.compareDocumentPosition(discardOffer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(line.closest('[data-testid="bulk-discard"]')).toBeNull();
		expect(approveButton().disabled).toBe(true);
		undoBox()!.click();
		await settle();
		approveButton().click();
		await settle();
		expect(posts.map((p) => p.body)).toEqual([{ checksum: 'c1' }, { checksum: 'c1', unmeasuredConfirmed: true }]);
	});
});

describe('a run whose form became unmeasured where writing on needs a probe of its own', () => {
	// Approved wide on a probe of the form as it was measured: the probe no longer holds, so the
	// page offers no writing on (`bulkResumeKind` null).
	it('says the way there is, planning it again, and promises no confirmation', async () => {
		shown = { ...RUN, probeConfirmed: false, maxTargets: 2 };
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed_replan'));
		expect(target.textContent).not.toContain(t('bulk.halt.writeFormUnconfirmed'));
		expect(target.textContent).not.toContain('engine English');
		expect(confirmBox()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-resume-unmeasured-note"]')).toBeNull();
	});

	it('control: a run whose probe holds keeps the sentence that asks for the confirmation', async () => {
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed'));
		expect(confirmBox()).not.toBeNull();
	});

	it('says the sentence that asks for the confirmation at a run standing at its probe, whose probe block offers it', async () => {
		// The same run, halted at the one target it wrote: the probe block stands and asks.
		shown = {
			...RUN, probeConfirmed: false, maxTargets: 2, writeFormAsks: true,
			probe: { key: 'gid://shopify/Product/1', fields: ['title'], found: true },
		};
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed'));
		expect(target.textContent).not.toContain(t('bulk.halt.writeFormUnconfirmed_replan'));
		expect(target.textContent).not.toContain('engine English');
		const probeConfirm = target.querySelector<HTMLInputElement>('[data-testid="bulk-probe-unmeasured-confirm"]');
		expect(probeConfirm).not.toBeNull();
		expect(probeConfirm!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm'));
	});
});

describe('taking an undo on whose form became unmeasured after its approval', () => {
	// An undo halted while writing back: one target taken back, one left.
	const UNDO_HALTED: BulkRunDetailData = { ...RUN, kind: 'undo', sourceRunId: 'r0' };
	const undoOn = (): HTMLButtonElement =>
		[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('bulk.resume.write_undo'))!;
	const undoBlock = (): Element => undoOn().closest('div.space-y-3')!;

	it('says the undo\'s halt, asks with the undo\'s statement and hint, and never says writing on', async () => {
		shown = UNDO_HALTED;
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed_undo'));
		expect(confirmBox()).not.toBeNull();
		expect(undoBlock().contains(confirmBox())).toBe(true);
		expect(confirmBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm_undo'));
		expect(undoOn().disabled).toBe(true);
		const hint = target.querySelector('[data-testid="bulk-resume-confirm-first"]');
		expect(hint?.textContent?.trim()).toBe(t('bulk.resume.confirm_first_undo'));
		expect(undoOn().getAttribute('aria-describedby')).toBe(hint?.id);
		// None of the apply run's words that name writing on.
		for (const key of ['bulk.halt.writeFormUnconfirmed', 'bulk.resume.unmeasured_confirm', 'bulk.resume.confirm_first', 'bulk.resume.write']) {
			expect(target.textContent, key).not.toContain(t(key));
		}
		confirmBox()!.click();
		await settle();
		expect(undoOn().disabled).toBe(false);
		expect(target.querySelector('[data-testid="bulk-resume-confirm-first"]')).toBeNull();
		undoOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1', unmeasuredConfirmed: true }]);
	});

	it('refuses taking it on without the confirmation in the undo\'s words, and sends it with the next try', async () => {
		shown = { ...UNDO_HALTED, haltKey: 'unavailable' };
		refusals = ['unmeasured_unconfirmed'];
		await render();
		expect(confirmBox()).toBeNull();
		undoOn().click();
		await settle();
		expect(errorLines()).toEqual([t('bulk.resume.refused.unmeasured_unconfirmed_undo')]);
		expect(target.textContent).not.toContain('engine English');
		expect(confirmBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm_undo'));
		expect(target.querySelector('[data-testid="bulk-resume-confirm-first"]')?.textContent?.trim()).toBe(t('bulk.resume.confirm_first_undo'));
		confirmBox()!.click();
		await settle();
		undoOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }, { checksum: 'c1', unmeasuredConfirmed: true }]);
	});

	it('control: an apply run halted the same way keeps the words that name writing on', async () => {
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed'));
		expect(confirmBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm'));
		expect(target.querySelector('[data-testid="bulk-resume-confirm-first"]')?.textContent?.trim()).toBe(t('bulk.resume.confirm_first'));
		expect(target.textContent).not.toContain(t('bulk.halt.writeFormUnconfirmed_undo'));
	});
});

describe('the words of a halt on a form no approval confirmed', () => {
	it('holds the approved wording, word for word, in both languages', () => {
		const was = getLocale();
		const want: Record<string, { de: string; en: string }> = {
			'bulk.halt.writeFormUnconfirmed_replan': {
				de: 'Bei der Freigabe hatte lynox diese Art Änderung bei diesem Anbieter geprüft. Inzwischen gilt sie als ungeprüft, und weitere Ziele schreibt lynox erst nach einer neuen Probe. Diese Probe kannst du für diesen Lauf hier nicht bestätigen. Bitte lynox im Chat, den Lauf neu zu planen.',
				en: 'When the run was approved, lynox had checked this kind of change with this provider. lynox now counts it as unchecked and writes further targets only after a new probe. You cannot confirm that probe for this run here. Ask lynox in the chat to plan the run again.',
			},
			'bulk.halt.writeFormUnconfirmed_undo': {
				de: 'Bei der Freigabe hatte lynox diese Art Änderung bei diesem Anbieter geprüft. Inzwischen gilt sie als ungeprüft. Die Rücknahme geht erst weiter, wenn du das bestätigst.',
				en: 'When the undo was approved, lynox had checked this kind of change with this provider. lynox now counts it as unchecked. The undo goes on only once you confirm that.',
			},
			'bulk.resume.unmeasured_confirm_undo': {
				de: 'Ich weiss, dass lynox diese Art Änderung nicht geprüft hat, und setze die Rücknahme trotzdem fort.',
				en: 'I know lynox has not checked this kind of change, and I continue the undo anyway.',
			},
			'bulk.resume.confirm_first_undo': {
				de: 'Setz zuerst das Häkchen oben, dann kannst du die Rücknahme fortsetzen.',
				en: 'Tick the box above first, then you can continue the undo.',
			},
			'bulk.resume.refused.unmeasured_unconfirmed_undo': {
				de: 'Inzwischen gilt diese Art Änderung bei diesem Anbieter als ungeprüft. Setz das Häkchen oben, wenn du die Rücknahme trotzdem fortsetzen willst.',
				en: 'lynox now counts this kind of change with this provider as unchecked. Tick the box above if you want to continue the undo anyway.',
			},
			'bulk.resume.refused.unmeasured_unconfirmed_undo_approve': {
				de: 'Inzwischen gilt diese Art Änderung bei diesem Anbieter als ungeprüft. Setz das Häkchen oben, wenn du die Rücknahme trotzdem freigeben willst.',
				en: 'lynox now counts this kind of change with this provider as unchecked. Tick the box above if you want to approve the undo anyway.',
			},
		};
		try {
			for (const lang of ['de', 'en'] as const) {
				setLocale(lang);
				for (const [key, words] of Object.entries(want)) expect(t(key), `${key} ${lang}`).toBe(words[lang]);
			}
		} finally {
			setLocale(was);
		}
	});
});
