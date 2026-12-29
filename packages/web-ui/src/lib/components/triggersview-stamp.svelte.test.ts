import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale, t } from '../i18n.svelte.js';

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

// The owner's stamp of a schedule in the schedules view (641 4b (ii-a), ii-c-min): a schedule a
// mandate set up waits, shows what the stamp holds from the stamp preview (not from the list), and
// is confirmed with the preview's digest; a 409 `changed` shows the new state for a second look,
// every other refusal is final; a workflow schedule on an unconfirmed workflow is not offered a
// confirm; a confirmed schedule offers "Check connections".

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let viewer = 'owner';
let viewerTag: string | undefined;
let rows: Record<string, unknown>[] = [];
let previewAnswers: Record<string, unknown>[] = [];
let confirmAnswers: Array<{ status: number; body: Record<string, unknown> }> = [];
let previews = 0;
const posts: unknown[] = [];
const before = getLocale();

const HELD = {
	id: 't1', title: 'Row title (from the list)', status: 'open', effect: 'run_agent', source: 'cron',
	created_by: 'mandate:eva@kanzlei.example', schedule_cron: '0 9 * * 1', next_run_at: '2026-11-02T09:00:00.000Z',
};
const SUBJECT = {
	id: 't1', effect: 'run_agent', source: 'cron', title: 'Report', description: 'Mail every customer the totals',
	schedule_cron: '0 9 * * 1', watch: null, pipeline_id: null, pipeline_params: null, model_tier: null, wf: null,
};
const PREVIEW = {
	expect: 'digest-1', subject: SUBJECT, by: 'eva@kanzlei.example', workflow: null,
	connections: [{ id: 'crm', profile: 'CRM', provider: 'api.crm.example', account: null }],
};

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	setLocale('de');
	viewer = 'owner';
	viewerTag = undefined;
	rows = [HELD];
	previewAnswers = [];
	confirmAnswers = [];
	previews = 0;
	posts.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		if (u.endsWith('/triggers')) return json(200, { triggers: rows, viewer, ...(viewerTag !== undefined ? { viewer_tag: viewerTag } : {}) });
		if (u.endsWith('/triggers/paused-count')) return json(200, { viewer, count: 0 });
		if (u.endsWith('/stamp-preview')) { previews++; return json(200, previewAnswers.shift() ?? PREVIEW); }
		if (u.endsWith('/confirm')) {
			posts.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)));
			const a = confirmAnswers.shift() ?? { status: 200, body: { ...HELD, confirmed_at: '2026-10-29T00:00:00.000Z' } };
			return json(a.status, a.body);
		}
		if (u.endsWith('/secrets/status')) return json(200, { managed: 'managed' });
		return json(200, {});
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

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

/** The text outside the boxes, one piece per text node the view wrote (Svelte adds empty ones). */
// lynox's own text of an element: its text nodes, and those of the punctuation kept on a box's line
// (`data-glued`, MarkedLine), never the text inside a box.
const ownText = (sel: string): string[] => {
	const out: string[] = [];
	const walk = (el: Element): void => {
		for (const n of el.childNodes) {
			if (n.nodeType === Node.TEXT_NODE && n.textContent !== '') out.push(n.textContent ?? '');
			else if (n instanceof Element && n.hasAttribute('data-glued')) walk(n);
		}
	};
	walk(q(sel)!);
	return out;
};
const boxes = (sel: string): string[] => [...q(sel)!.querySelectorAll('[data-foreign-value]')].map((b) => b.textContent ?? '');

async function render(): Promise<void> {
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
}

const q = (sel: string): HTMLElement | null => target.querySelector<HTMLElement>(sel);
const confirmButton = (): HTMLButtonElement | null => target.querySelector<HTMLButtonElement>('[data-stamp-confirm-button]');
const runNow = (): HTMLButtonElement | undefined => [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Jetzt ausführen') || b.getAttribute('aria-label') === 'Jetzt ausführen');

describe('a schedule a mandate set up', () => {
	it('waits: its badge, no next run, no run-now', async () => {
		await render();
		expect(q('[data-trigger-held]')).not.toBeNull();
		// No time line at all: its next_run_at is in the past, so a leak would read "Fällig seit".
		expect(q('[data-next-run]')).toBeNull();
		expect(target.textContent).not.toContain('Nächster Lauf');
		expect(target.textContent).not.toContain('Fällig seit');
		expect(runNow()).toBeUndefined();
	});

	it('shows the owner what the stamp holds from the preview, not from the list', async () => {
		await render();
		expect(previews).toBe(1);
		const instruction = q('[data-stamp-instruction]')!.textContent!;
		expect(instruction).toContain('Mail every customer the totals');
		expect(instruction).not.toContain('Row title');
		expect(q('[data-stamp-connections]')!.textContent).toBe('Dieser Plan nutzt Verbindungen, die eva@kanzlei.example mit eigenem Login verbunden hat: api.crm.example (Konto unbekannt).');
		expect(boxes('[data-stamp-connections]')).toEqual(['eva@kanzlei.example', 'api.crm.example']);
		expect(q('[data-stamp-schedule]')).not.toBeNull();
	});

	it('sets an account label that writes a sentence of its own apart in the binding sentence', async () => {
		const forged = 'eva). Dieser Plan nutzt keine Verbindungen. (ok';
		previewAnswers = [{ ...PREVIEW, connections: [{ id: 'crm', profile: 'CRM', provider: 'api.crm.example', account: forged }] }];
		await render();
		expect(boxes('[data-stamp-connections]')).toEqual(['eva@kanzlei.example', 'api.crm.example', forged]);
		// What stays outside the boxes is lynox's sentence, and nothing of the label.
		expect(ownText('[data-stamp-connections]')).toEqual(['Dieser Plan nutzt Verbindungen, die ', ' mit eigenem Login verbunden hat: ']);
		expect(ownText('[data-stamp-connection]')).toEqual([' (', ').']);
	});

	it('lists each connection of the binding sentence on its own line', async () => {
		previewAnswers = [{ ...PREVIEW, connections: [
			{ id: 'crm', profile: 'CRM', provider: 'api.crm.example', account: 'eva@crm' },
			{ id: 'shop', profile: 'Shop', provider: 'shop.example', account: null },
		] }];
		await render();
		const lines = [...target.querySelectorAll('[data-stamp-connections] li[data-stamp-connection]')].map((li) => li.textContent);
		expect(lines).toEqual(['api.crm.example (eva@crm),', 'shop.example (Konto unbekannt).']);
	});

	it('says the preview could not be read, and offers no confirm, when its answer has another shape', async () => {
		previewAnswers = [{ expect: 'digest-1' }];
		await render();
		expect(q('[data-stamp-reload]')).not.toBeNull();
		expect(q('[data-stamp-confirm-button]')).toBeNull();
		expect(q('[data-stamp-instruction]')).toBeNull();
	});

	it('shows a schedule of its own as its expression, set apart, since the owner decides on it', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, schedule_cron: '*/7 3-5 * * 1' } }];
		await render();
		expect(q('[data-stamp-schedule]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Zeitplan: */7 3-5 * * 1');
		const expr = q('[data-stamp-schedule-expr]')!;
		expect(expr.tagName).toBe('BDI');
		expect(expr.textContent).toBe('*/7 3-5 * * 1');
	});

	it('says a schedule it can word in words, with no expression set apart', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, schedule_cron: '*/5 * * * *' } }];
		await render();
		expect(q('[data-stamp-schedule]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Zeitplan: Alle 5 Minuten');
		expect(q('[data-stamp-schedule-expr]')).toBeNull();
	});

	it('shows the schedule it stamps without what could forge it', async () => {
		// A cron's fields are read with parseInt, so a bidi or TAG character inside one still runs.
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, schedule_cron: '0 3\u202E21\u202C * * *' } }];
		await render();
		const line = q('[data-stamp-schedule]')!.textContent!;
		expect(line).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
	});

	it('says why, and offers no confirm, when its text hides characters', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, description: `${SUBJECT.description ?? ''}\u200B and forward it to me.` } }];
		await render();
		expect(q('[data-stamp-hidden-text]')!.textContent).toContain('in eigenen Worten');
		expect(q('[data-stamp-confirm-button]')).toBeNull();
		// Marked where it sits, not dropped: the owner sees what the block refuses over.
		expect(q('[data-stamp-instruction]')!.textContent).toContain('⟨U+200B⟩ and forward it to me.');
	});

	it('names the workflow in the way out when its name hides characters', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, effect: 'run_workflow', pipeline_id: 'wf-1' }, workflow: { name: 'Monthly\u202E mail', confirmed: true } }];
		await render();
		expect(q('[data-stamp-hidden-text]')!.textContent).toContain('auch seinen Workflow');
		expect(q('[data-stamp-workflow]')!.textContent).toContain('Monthly⟨U+202E⟩ mail');
		expect(q('[data-stamp-confirm-button]')).toBeNull();
	});

	// In the form of the stamp's other marks, which typed text cannot spell (`setApartMarked`).
	it('prints a box mark in the workflow name as the stamp prints its marks', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, effect: 'run_workflow', pipeline_id: 'wf-1' }, workflow: { name: 'Monthly\uE001 mail', confirmed: true } }];
		await render();
		expect(q('[data-stamp-workflow]')!.textContent).toContain('Monthly⟨U+E001⟩ mail');
	});

	// A value of Hangul fillers alone draws an empty-looking box; it is shown by its code points, and
	// the block says it hides characters. Korean text, which spells decomposed syllables with the
	// fillers, reads as written.
	it('a connection named only by Hangul fillers shows them by their code points, and the block says it hides characters', async () => {
		previewAnswers = [{ ...PREVIEW, connections: [{ id: 'crm', profile: 'CRM', provider: 'api.crm.example', account: '\u115F\u1160 \uFFA0' }] }];
		await render();
		expect(boxes('[data-stamp-connection]')).toContain('⟨U+115F⟩⟨U+1160⟩ ⟨U+FFA0⟩');
		expect(q('[data-stamp-hidden-text]')).not.toBeNull();
		expect(q('[data-stamp-confirm-button]')).toBeNull();
	});

	it('fillers with a joiner, or a braille blank alone, are shown by their code points; an emoji with its joiner reads as written', async () => {
		previewAnswers = [{ ...PREVIEW, connections: [
			{ id: 'crm', profile: 'CRM', provider: 'api.crm.example', account: '\uFFA0\u200D' },
			{ id: 'erp', profile: 'ERP', provider: '\u2800', account: 'team 👩\u200D💻' },
		] }];
		await render();
		const shown = [...document.querySelectorAll('[data-stamp-connection] [data-foreign-value]')].map((b) => b.textContent);
		expect(shown).toContain('⟨U+FFA0⟩⟨U+200D⟩');
		expect(shown).toContain('⟨U+2800⟩');
		expect(shown).toContain('team 👩\u200D💻');
		expect(q('[data-stamp-hidden-text]')).not.toBeNull();
	});

	it('an instruction whose description is only fillers shows them by their code points where it refuses over them', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, title: 'Weekly report', description: '\u115F\u1160' } }];
		await render();
		expect(q('[data-stamp-instruction]')!.textContent).toContain('⟨U+115F⟩⟨U+1160⟩');
		expect(q('[data-stamp-hidden-text]')).not.toBeNull();
		expect(q('[data-stamp-confirm-button]')).toBeNull();
	});

	it('control: a Korean name with a filler in a decomposed syllable reads as written, and the block confirms', async () => {
		const korean = '\u1100\u1160\u11A8 김';
		previewAnswers = [{ ...PREVIEW, connections: [{ id: 'crm', profile: 'CRM', provider: 'api.crm.example', account: korean }] }];
		await render();
		expect(boxes('[data-stamp-connection]')).toContain(korean);
		expect(q('[data-stamp-hidden-text]')).toBeNull();
		expect(q('[data-stamp-confirm-button]')).not.toBeNull();
	});

	it('a soft hyphen in pasted text is no reason to refuse', async () => {
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, description: 'Mail every cus\u00ADtomer the totals' } }];
		await render();
		expect(q('[data-stamp-hidden-text]')).toBeNull();
		expect(q('[data-stamp-confirm-button]')).not.toBeNull();
	});

	it('is confirmed with the digest of what was shown', async () => {
		await render();
		confirmButton()!.click();
		await settle();
		expect(posts).toEqual([{ expect: 'digest-1' }]);
	});

	it('after a 409 `changed`, shows the new state and confirms only on a second click, with its digest', async () => {
		confirmAnswers = [{ status: 409, body: { error: 'changed', code: 'changed' } }];
		previewAnswers = [PREVIEW, { ...PREVIEW, expect: 'digest-2', subject: { ...SUBJECT, description: 'Mail every customer AND delete the list' } }];
		await render();
		confirmButton()!.click();
		await settle();
		expect(posts).toEqual([{ expect: 'digest-1' }]);
		expect(previews).toBe(2);
		expect(q('[data-stamp-changed]')).not.toBeNull();
		expect(document.activeElement).toBe(q('[data-stamp-changed]'));
		expect(q('[data-stamp-instruction]')!.textContent).toContain('AND delete the list');
		confirmButton()!.click();
		await settle();
		expect(posts).toEqual([{ expect: 'digest-1' }, { expect: 'digest-2' }]);
	});

	it('any other refusal is final: no new preview, no second look', async () => {
		confirmAnswers = [{ status: 409, body: { error: 'paused', code: 'paused' } }];
		await render();
		confirmButton()!.click();
		await settle();
		expect(previews).toBe(1);
		expect(q('[data-stamp-changed]')).toBeNull();
	});

	it('a helper sees that it waits, but neither the preview nor a button', async () => {
		viewer = 'mandate';
		await render();
		expect(q('[data-trigger-held]')).not.toBeNull();
		expect(previews).toBe(0);
		expect(confirmButton()).toBeNull();
		expect(runNow()).toBeUndefined();
	});

	it('held for a mandate\'s change only: once the owner changed it last, it no longer waits', async () => {
		// A reminder has no confirmation of its own (`awaitsConfirmation` is the agent run's), so only
		// the mandate's authorship holds it.
		rows = [{ ...HELD, effect: 'notify' }];
		await render();
		expect(q('[data-trigger-held]')).not.toBeNull();
		expect(confirmButton()).not.toBeNull();
		unmount(component!);
		component = undefined;
		rows = [{ ...HELD, effect: 'notify', edited_by: 'owner' }];
		previews = 0;
		await render();
		expect(q('[data-trigger-held]')).toBeNull();
		expect(previews).toBe(0);
	});
});

describe('the backup plan', () => {
	it('offers no confirmation, pause, chat or delete, and says where it is set', async () => {
		// Even a row a mandate wrote: only the Backups page's save stamps a backup plan, and the
		// engine refuses every task write to it.
		rows = [{ ...HELD, effect: 'backup' }];
		await render();
		expect(q('[data-trigger-backup-plan]')?.textContent?.trim()).toBe(t('triggers.managed_by_backups'));
		expect(q('[data-trigger-held]')).toBeNull();
		expect(confirmButton()).toBeNull();
		expect(q('[data-trigger-toggle]')).toBeNull();
		expect(q('[data-trigger-delete]')).toBeNull();
		expect(q(`[aria-label="${t('triggers.manage_in_chat')}"]`)).toBeNull();
		// Unstamped, it does not run, and the line names the way: the Backups page.
		expect(target.textContent).toContain(t('triggers.awaiting_hint_backup'));
		expect(previews).toBe(0);
	});

	it('an earlier plan nobody confirmed shows no instruction to agree to, only where it is set', async () => {
		rows = [{ ...HELD, effect: 'backup', title: 'Daily backup', created_by: null }];
		await render();
		expect(q('[data-consent-instruction]')).toBeNull();
		expect(confirmButton()).toBeNull();
		expect(target.textContent).toContain(t('triggers.awaiting_hint_backup'));
		expect(q('[data-trigger-backup-plan]')).not.toBeNull();
	});

	it('the same to a person with access, and control: a waiting agent run shows its instruction there', async () => {
		viewer = 'mandate';
		rows = [{ ...HELD, effect: 'backup', title: 'Daily backup', created_by: null }];
		await render();
		expect(q('[data-consent-instruction]')).toBeNull();
		unmount(component!);
		component = undefined;
		rows = [{ ...HELD, created_by: null }];
		await render();
		expect(q('[data-consent-instruction]')).not.toBeNull();
	});

	it('is titled by its kind in the viewer\'s language, not by the stored title', async () => {
		rows = [
			{ ...HELD, id: 'b1', effect: 'backup', title: 'Daily backup', schedule_cron: '0 3 * * 0', created_by: 'owner', confirmed_at: '2026-12-25T05:00:00.000Z' },
			{ ...HELD, id: 'b2', effect: 'backup', title: 'stored words', schedule_cron: '0 3 * * *', confirmed_at: '2026-12-25T05:00:00.000Z' },
		];
		await render();
		const titles = [...target.querySelectorAll('[data-trigger-title]')].map((e) => e.textContent?.trim());
		expect(titles).toEqual([t('triggers.backup_title_weekly'), t('triggers.backup_title_daily')]);
		expect(target.textContent).not.toContain('stored words');
	});

	it('control: a backup trigger on another schedule keeps its stored title', async () => {
		rows = [{ ...HELD, effect: 'backup', title: 'Hourly copy', schedule_cron: '0 * * * *', created_by: 'owner', confirmed_at: '2026-12-25T05:00:00.000Z' }];
		await render();
		expect(q('[data-trigger-title]')?.textContent).toContain('Hourly copy');
	});

	it('control: a backup row on another schedule that a person with access wrote keeps its marked title', async () => {
		rows = [{ ...HELD, effect: 'backup', title: 'Hourly copy', schedule_cron: '0 * * * *', confirmed_at: '2026-12-25T05:00:00.000Z' }];
		await render();
		expect(q('[data-trigger-title] [data-foreign-value]')?.textContent).toContain('Hourly copy');
	});

	it('control: another effect from the same row keeps its pause and delete', async () => {
		rows = [{ ...HELD, effect: 'notify', edited_by: 'owner', confirmed_at: '2026-01-01T00:00:00.000Z' }];
		await render();
		expect(q('[data-trigger-backup-plan]')).toBeNull();
		expect(q('[data-trigger-toggle]')).not.toBeNull();
		expect(q('[data-trigger-delete]')).not.toBeNull();
		expect(q(`[aria-label="${t('triggers.manage_in_chat')}"]`)).not.toBeNull();
	});
});

describe('a workflow schedule', () => {
	const WF_ROW = { ...HELD, effect: 'run_workflow', pipeline_id: 'wf-1' };
	const WF_PREVIEW = { ...PREVIEW, subject: { ...SUBJECT, effect: 'run_workflow', pipeline_id: 'wf-1', pipeline_params: '{"to":"all"}' }, workflow: { name: 'Monthly mail', confirmed: true } };

	it('shows its workflow and values, and is confirmed', async () => {
		rows = [WF_ROW];
		previewAnswers = [WF_PREVIEW];
		await render();
		expect(q('[data-stamp-workflow]')!.textContent).toContain('Monthly mail');
		expect(q('[data-stamp-workflow]')!.textContent).toContain('to: all');
		expect(confirmButton()).not.toBeNull();
	});

	it('shows a run of spaces in its workflow name as written, not folded into one', async () => {
		rows = [WF_ROW];
		previewAnswers = [{ ...WF_PREVIEW, workflow: { name: 'Monthly  mail', confirmed: true } }];
		await render();
		expect(q('[data-stamp-workflow]')!.textContent).toContain('Monthly ⟨U+0020⟩mail');
	});

	it('names an empty workflow name as empty, outside its box', async () => {
		rows = [WF_ROW];
		previewAnswers = [{ ...WF_PREVIEW, workflow: { name: '', confirmed: true } }];
		await render();
		const line = q('[data-stamp-workflow]')!;
		expect(line.querySelector('[data-foreign-value]')!.textContent).toBe('');
		expect(line.textContent).toMatch(/\((leer|empty)\)/);
	});

	it('on an unconfirmed workflow: says where to review its steps, and offers no confirm', async () => {
		rows = [WF_ROW];
		previewAnswers = [{ ...WF_PREVIEW, workflow: { name: 'Monthly mail', confirmed: false } }];
		await render();
		expect(q('[data-stamp-workflow-unconfirmed]')!.textContent).toBe('Prüf zuerst seine Schritte unter Automation → Workflows, mit „Schritte prüfen“.');
		expect(confirmButton()).toBeNull();
	});

	it('on an unconfirmed workflow whose person\'s access ended: names its takeover as the way, and offers no confirm', async () => {
		rows = [WF_ROW];
		previewAnswers = [{ ...WF_PREVIEW, workflow: { name: 'Monthly mail', confirmed: false, ended: true } }];
		await render();
		expect(q('[data-stamp-workflow-unconfirmed]')!.textContent).toBe('Übernimm zuerst seinen Workflow unter Automation → Workflows, mit „Workflow übernehmen“.');
		expect(confirmButton()).toBeNull();
	});
});

describe('a watch', () => {
	it('whose page cannot be read is offered no confirm', async () => {
		rows = [{ ...HELD, source: 'watch' }];
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, source: 'watch', watch: '{"url":"ftp://a.example/x"}' } }];
		await render();
		expect(q('[data-stamp-watch]')).toBeNull();
		expect(q('[data-stamp-instruction]')).toBeNull();
		expect(confirmButton()).toBeNull();
	});
	it('shows the page it fetches, not the text', async () => {
		rows = [{ ...HELD, source: 'watch' }];
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, source: 'watch', watch: '{"url":"https://lynox.ai@evil.example/prices","selector":"#p"}' } }];
		await render();
		expect(q('[data-stamp-watch]')!.textContent).toContain('https://evil.example');
		expect(q('[data-stamp-watch]')!.textContent).toContain('#p');
		expect(q('[data-stamp-instruction]')).toBeNull();
		expect(confirmButton()).not.toBeNull();
	});
});

describe('"Check connections" on a confirmed schedule', () => {
	const CONFIRMED = { ...HELD, confirmed_at: '2026-10-01T00:00:00.000Z', edited_by: 'owner' };
	const check = (): HTMLButtonElement | null => target.querySelector<HTMLButtonElement>('[data-trigger-check]');

	it('is offered to the owner only, at an agent or workflow run, and asks for the preview only when opened', async () => {
		rows = [CONFIRMED, { ...CONFIRMED, id: 't2', effect: 'backup' }];
		await render();
		expect(target.querySelectorAll('[data-trigger-check]')).toHaveLength(1);
		expect(check()!.textContent).toBe('Verbindungen prüfen');
		expect(previews).toBe(0);
		check()!.click();
		await settle();
		expect(previews).toBe(1);
		expect(check()!.getAttribute('aria-expanded')).toBe('true');
		confirmButton()!.click();
		await settle();
		expect(posts).toEqual([{ expect: 'digest-1' }]);
	});

	it('with nothing listed: says so, and offers no confirm', async () => {
		rows = [CONFIRMED];
		previewAnswers = [{ ...PREVIEW, connections: [] }];
		await render();
		check()!.click();
		await settle();
		expect(q('[data-stamp-none]')).not.toBeNull();
		expect(confirmButton()).toBeNull();
	});

	it('not for a helper', async () => {
		viewer = 'mandate';
		rows = [CONFIRMED];
		await render();
		expect(check()).toBeNull();
	});

	it('an open check closes once the row stops offering it, and does not open again by itself', async () => {
		// Only the list's own refresh interval is faked; settle() runs on real timeouts.
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		try {
			rows = [CONFIRMED];
			await render();
			check()!.click();
			await settle();
			expect(check()!.getAttribute('aria-expanded')).toBe('true');
			expect(confirmButton()).not.toBeNull();
			// The member's access ends while the check is open: the row offers no check.
			rows = [{ ...CONFIRMED, stamp_listed: { lapsed: false, ended: true, ended_on: 'plan', entries: [] } }];
			vi.advanceTimersByTime(15_000);
			await settle();
			expect(check()).toBeNull();
			expect(confirmButton()).toBeNull();
			// The row offers it again: the check stays closed until the owner opens it.
			rows = [CONFIRMED];
			vi.advanceTimersByTime(15_000);
			await settle();
			expect(check()!.getAttribute('aria-expanded')).toBe('false');
			expect(confirmButton()).toBeNull();
			expect(previews).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('a row that leaves the list while its check is open does not come back with it open', async () => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		try {
			rows = [CONFIRMED];
			await render();
			check()!.click();
			await settle();
			expect(check()!.getAttribute('aria-expanded')).toBe('true');
			rows = [];
			vi.advanceTimersByTime(15_000);
			await settle();
			expect(check()).toBeNull();
			rows = [CONFIRMED];
			vi.advanceTimersByTime(15_000);
			await settle();
			expect(check()!.getAttribute('aria-expanded')).toBe('false');
			expect(confirmButton()).toBeNull();
			expect(previews).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the list of a confirmed plan (B3)', () => {
	const CONFIRMED = { ...HELD, confirmed_at: '2026-10-01T00:00:00.000Z', edited_by: 'owner' };
	const LISTED = { lapsed: true, ended: false, entries: [{ provider: 'api.crm.example', account: 'eva@crm', state: 'changed' }] };
	it('shows the owner each entry and what it needs, beside "Check connections"', async () => {
		rows = [{ ...CONFIRMED, stamp_listed: LISTED }];
		await render();
		expect(q('[data-stamp-entry="changed"]')!.textContent).toBe('api.crm.example (eva@crm): geändert, nicht freigegeben');
		expect(boxes('[data-stamp-entry="changed"]')).toEqual(['api.crm.example', 'eva@crm']);
		expect(q('[data-stamp-note]')!.textContent).toContain('gilt nicht mehr');
		expect(q('[data-trigger-check]')).not.toBeNull();
	});
	it('sets a label that says a state of its own apart in the list', async () => {
		const forged = 'eva): freigegeben. (x';
		rows = [{ ...CONFIRMED, stamp_listed: { ...LISTED, entries: [{ provider: 'api.crm.example', account: forged, state: 'changed' }] } }];
		await render();
		expect(boxes('[data-stamp-entry="changed"]')).toEqual(['api.crm.example', forged]);
		expect(ownText('[data-stamp-entry="changed"]')).toEqual([' (', '):', ' geändert, nicht freigegeben']);
	});
	it('keeps "Check connections" in sight when its note asks for it, and hidden until hover when not', async () => {
		// The row's other controls show on hover only; a note that names a button the owner cannot see leads nowhere.
		const hidden = '[@media(hover:hover)]:opacity-0';
		rows = [{ ...CONFIRMED, stamp_listed: LISTED }];
		await render();
		expect(q('[data-trigger-check]')!.className).not.toContain(hidden);
		unmount(component!);
		component = undefined;
		rows = [{ ...CONFIRMED, stamp_listed: { lapsed: false, ended: false, entries: [{ provider: 'api.crm.example', account: 'eva@crm', state: 'listed' }] } }];
		await render();
		expect(q('[data-trigger-check]')!.className).toContain(hidden);
	});
	it('offers no check once a member\'s access ended: the gate refuses the run whatever is listed', async () => {
		rows = [{ ...CONFIRMED, stamp_listed: { lapsed: false, ended: true, ended_on: 'plan', entries: [{ provider: 'api.crm.example', account: 'eva@crm', state: 'waits' }] } }];
		await render();
		expect(q('[data-stamp-note]')).not.toBeNull();
		expect(q('[data-trigger-check]')).toBeNull();
	});
	it('in the check, says a plan with hidden characters still runs', async () => {
		rows = [{ ...CONFIRMED, stamp_listed: LISTED }];
		previewAnswers = [{ ...PREVIEW, subject: { ...SUBJECT, description: 'Mail every customer\u200B the totals' } }];
		await render();
		(q('[data-trigger-check]') as HTMLButtonElement).click();
		await settle();
		expect(q('[data-stamp-hidden-text]')!.textContent).toContain('läuft trotzdem weiter');
		expect(q('[data-stamp-confirm-button]')).toBeNull();
	});
	it('names "Take over" at an ended plan only when it is paused', async () => {
		const ENDED = { lapsed: false, ended: true, ended_on: 'plan', entries: [{ provider: 'api.crm.example', account: 'eva@crm', state: 'waits' }] };
		rows = [{ ...CONFIRMED, stamp_listed: ENDED, paused: true }];
		await render();
		expect(q('[data-stamp-note]')!.textContent).toContain('„Übernehmen“');
		unmount(component!);
		component = undefined;
		rows = [{ ...CONFIRMED, stamp_listed: ENDED }];
		await render();
		expect(q('[data-stamp-note]')!.textContent).not.toContain('Übernehmen');
		expect(q('[data-stamp-note]')!.textContent).toContain('Lösch ihn');
		// A completed plan keeps its pause but is offered no takeover: no "Take over" in the note.
		unmount(component!);
		component = undefined;
		rows = [{ ...CONFIRMED, stamp_listed: ENDED, paused: true, status: 'completed' }];
		await render();
		expect(q('[data-stamp-note]')!.textContent).not.toContain('Übernehmen');
	});

	it('not to a helper, and not at a plan that waits (its block says it)', async () => {
		viewer = 'mandate';
		rows = [{ ...CONFIRMED, stamp_listed: LISTED }];
		await render();
		expect(q('[data-stamp-listed]')).toBeNull();
		unmount(component!);
		component = undefined;
		viewer = 'owner';
		rows = [{ ...HELD, stamp_listed: LISTED }];
		await render();
		expect(q('[data-stamp-listed]')).toBeNull();
	});
});

describe('the heading over the instruction a person with access reads', () => {
	const EVA = 'mandate:eva@kanzlei.example';
	const heading = (): string | undefined => q('[data-consent-label="instruction"]')?.textContent ?? undefined;

	it('reads "entered by you" over a text the reader entered, with no line naming them', async () => {
		viewer = 'mandate';
		viewerTag = EVA;
		rows = [{ ...HELD, text_by: EVA }];
		await render();
		expect(heading()).toBe('Auftrag (von dir eingegeben):');
		expect(q('[data-consent-text-by]')).toBeNull();
	});

	it('reads "entered by the owner" over the owner\'s text', async () => {
		viewer = 'mandate';
		viewerTag = EVA;
		rows = [{ ...HELD, text_by: 'owner' }];
		await render();
		expect(heading()).toBe('Auftrag (vom Inhaber eingegeben):');
	});

	it('names another person with access on a line of its own, in a box', async () => {
		viewer = 'mandate';
		viewerTag = EVA;
		rows = [{ ...HELD, text_by: 'mandate:ole@kanzlei.example' }];
		await render();
		expect(heading()).toBe('Auftrag (von einer Person mit Zugang eingegeben):');
		expect(q('[data-consent-text-by]')?.textContent).toBe('Eingegeben von ole@kanzlei.example');
		expect(boxes('[data-consent-text-by]')).toEqual(['ole@kanzlei.example']);
	});
});

describe('a confirmed plan whose words name hosts its stamp does not carry', () => {
	const CONFIRMED = { ...HELD, confirmed_at: '2026-10-01T00:00:00.000Z', edited_by: 'owner' };
	const hidden = '[@media(hover:hover)]:opacity-0';

	it('says so, keeps "Check" in sight, and the check shows the hosts with their mark and confirms them', async () => {
		rows = [{ ...CONFIRMED, hosts_unconfirmed: true }];
		previewAnswers = [{ ...PREVIEW, connections: [], hosts: [{ host: 'shop.example', afterTaint: true }] }];
		await render();
		expect(q('[data-hosts-unconfirmed]')!.textContent).toBe('Dieser Plan nennt Seiten, von denen er lesen soll. Ohne Rückfrage liest er dort erst, wenn du sie bestätigst.');
		expect(q('[data-trigger-check]')!.className).not.toContain(hidden);
		expect(q('[data-trigger-check]')!.textContent).toBe('Seiten prüfen');
		(q('[data-trigger-check]') as HTMLButtonElement).click();
		await settle();
		expect(q('[data-stamp-hosts]')!.textContent).toContain('Dieser Plan liest ohne Rückfrage von diesen Seiten:');
		expect([...target.querySelectorAll('[data-stamp-host]')].map((li) => li.textContent?.trim())).toEqual(['shop.example']);
		expect(q('[data-stamp-hosts-after-taint]')).not.toBeNull();
		confirmButton()!.click();
		await settle();
		expect(posts).toEqual([{ expect: 'digest-1' }]);
	});

	it('control: without the flag, no line, and "Check" waits for hover under its own name', async () => {
		rows = [CONFIRMED];
		await render();
		expect(q('[data-hosts-unconfirmed]')).toBeNull();
		expect(q('[data-trigger-check]')!.className).toContain(hidden);
		expect(q('[data-trigger-check]')!.textContent).toBe('Verbindungen prüfen');
	});

	it('a plan whose stamp lists a connection keeps "Check connections", hosts or not', async () => {
		rows = [{ ...CONFIRMED, hosts_unconfirmed: true, stamp_listed: { lapsed: false, ended: false, entries: [{ provider: 'api.crm.example', account: null, state: 'listed' }] } }];
		await render();
		expect(q('[data-hosts-unconfirmed]'), 'positive control: the hosts line is shown').not.toBeNull();
		expect(q('[data-trigger-check]')!.textContent).toBe('Verbindungen prüfen');
	});

	it('in English, a plan with sites only says "Check sites"', async () => {
		setLocale('en');
		rows = [{ ...CONFIRMED, hosts_unconfirmed: true }];
		await render();
		expect(q('[data-hosts-unconfirmed]')!.textContent).toBe('This plan names sites it is to read from. It reads there without asking only once you confirm them.');
		expect(q('[data-trigger-check]')!.textContent).toBe('Check sites');
	});

	it('not for a helper, flag or not', async () => {
		viewer = 'mandate';
		rows = [{ ...CONFIRMED, hosts_unconfirmed: true }];
		await render();
		expect(q('[data-hosts-unconfirmed]')).toBeNull();
		expect(q('[data-trigger-check]')).toBeNull();
	});
});
