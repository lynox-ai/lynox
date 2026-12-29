import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, getLocale } from '../i18n.svelte.js';
import { planConfirmVars } from '../backup-plan.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { getToasts, dismissToast } from '../stores/toast.svelte.js';

// The backup plan on the Backups page: a control only for the owner and only from an answer the
// page read, a save that asks once more before it sends, and no plan on a hosted instance.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let config: Record<string, unknown>;
let plan: unknown;
let planStatus: number;
/** Bodies of every PUT /backups/schedule, in order. */
let puts: unknown[];
let putAnswer: { status: number; body: unknown };

/** The page's own choice of date locale (BackupsView.svelte `dateLocale`). */
const dateLocale = (): string => (getLocale() === 'de' ? 'de-CH' : 'en-US');
const clearToasts = (): void => { for (const toast of [...getToasts()]) dismissToast(toast.id); };

beforeEach(() => {
	_resetManagedStatus();
	resetSettingsViewer();
	clearToasts();
	target = document.createElement('div');
	document.body.appendChild(target);
	config = { backup_retention_days: 30, backup_encrypt: false, billing_tier_set: false, viewer: 'owner' };
	plan = { managed: false, plan: 'daily', confirmed: true, nextRunAt: '2026-12-26T03:00:00.000Z' };
	planStatus = 200;
	puts = [];
	putAnswer = { status: 200, body: { managed: false, plan: 'weekly', confirmed: true, nextRunAt: '2026-12-27T03:00:00.000Z' } };
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		if (u.endsWith('/backups/schedule')) {
			if (init?.method === 'PUT') {
				puts.push(JSON.parse(String(init.body)));
				return Response.json(putAnswer.body, { status: putAnswer.status });
			}
			return Response.json(plan, { status: planStatus });
		}
		return Response.json(u.endsWith('/config') ? config : { backups: [] });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	clearToasts();
	vi.unstubAllGlobals();
	_resetManagedStatus();
	resetSettingsViewer();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(): Promise<void> {
	const { default: BackupsView } = await import('./BackupsView.svelte');
	component = mount(BackupsView, { target });
	await settle();
}

const card = (): HTMLElement | null => target.querySelector('[data-testid="backup-plan"]');
function button(label: string): HTMLButtonElement | undefined {
	return [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}
const radio = (label: string): HTMLButtonElement => [...target.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.trim() === label)!;
const statusText = (): string => card()?.querySelector('[role="status"]')?.textContent?.trim() ?? '';

describe('the backup plan on the Backups page', () => {
	it('shows the stored plan and its next run, with nothing to save', async () => {
		await render();
		expect(card()).not.toBeNull();
		expect(radio(t('backups.plan_daily')).getAttribute('aria-checked')).toBe('true');
		expect(radio(t('backups.plan_weekly')).getAttribute('aria-checked')).toBe('false');
		expect(target.querySelector('[data-testid="backup-plan-next"]')?.textContent).toContain('2026');
		expect(button(t('backups.plan_save'))?.disabled).toBe(true);
	});

	it('asks before it saves, and sends only after the yes', async () => {
		await render();
		radio(t('backups.plan_weekly')).click();
		await settle();
		button(t('backups.plan_save'))!.click();
		await settle();
		// The sentence names the day and time where the browser is, filled in.
		const vars = planConfirmVars('weekly', new Date(), dateLocale());
		expect(statusText()).toBe(tf('backups.plan_confirm_weekly', vars));
		expect(statusText()).toContain(vars.weekday);
		expect(statusText()).not.toContain('{');
		// Neutral, since backups go on; the warning colour is for switching off.
		expect(card()!.querySelector('[role="status"]')!.className).not.toContain('text-warning');
		expect(puts).toEqual([]);
		button(t('backups.retention_apply'))!.click();
		await settle();
		expect(puts).toEqual([{ plan: 'weekly' }]);
		expect(radio(t('backups.plan_weekly')).getAttribute('aria-checked')).toBe('true');
		expect(statusText()).toBe('');
		expect(getToasts().map((x) => x.message)).toContain(t('backups.plan_saved'));
	});

	it('switching off asks with its own sentence', async () => {
		await render();
		radio(t('backups.plan_off')).click();
		await settle();
		button(t('backups.plan_save'))!.click();
		await settle();
		expect(statusText()).toBe(t('backups.plan_confirm_off'));
		expect(card()!.querySelector('[role="status"]')!.className).toContain('text-warning');
	});

	it('names the time of a daily plan, filled in', async () => {
		plan = { managed: false, plan: 'weekly', confirmed: true, nextRunAt: null };
		await render();
		radio(t('backups.plan_daily')).click();
		await settle();
		button(t('backups.plan_save'))!.click();
		await settle();
		expect(statusText()).toBe(tf('backups.plan_confirm_daily', planConfirmVars('daily', new Date(), dateLocale())));
		expect(statusText()).not.toContain('{');
	});

	it('cancel sends nothing, and choosing again withdraws the question', async () => {
		await render();
		radio(t('backups.plan_weekly')).click();
		await settle();
		button(t('backups.plan_save'))!.click();
		await settle();
		button(t('backups.cancel'))!.click();
		await settle();
		expect(statusText()).toBe('');
		button(t('backups.plan_save'))!.click();
		await settle();
		radio(t('backups.plan_off')).click();
		await settle();
		expect(statusText()).toBe('');
		expect(puts).toEqual([]);
	});

	it('a refused save says so and keeps the stored plan', async () => {
		putAnswer = { status: 403, body: { error: 'The backup plan is set only in the owner\'s browser session, not with a token.' } };
		await render();
		radio(t('backups.plan_weekly')).click();
		await settle();
		button(t('backups.plan_save'))!.click();
		await settle();
		button(t('backups.retention_apply'))!.click();
		await settle();
		expect(getToasts().some((x) => x.type === 'error')).toBe(true);
		expect(getToasts().map((x) => x.message)).not.toContain(t('backups.plan_saved'));
		// The question stays open to try again or cancel, and the stored plan is still daily.
		expect(button(t('backups.retention_apply'))).toBeDefined();
		expect(target.querySelector('[data-testid="backup-plan-next"]')?.textContent).toContain('26');
		button(t('backups.cancel'))!.click();
		await settle();
		expect(button(t('backups.plan_save'))?.disabled).toBe(false);
	});

	it('an earlier plan nobody confirmed: says it does not run, and Off can be saved to remove it', async () => {
		plan = { managed: false, plan: 'off', confirmed: false, nextRunAt: null };
		await render();
		expect(target.querySelector('[data-testid="backup-plan-unconfirmed"]')?.textContent?.trim()).toBe(t('backups.plan_unconfirmed'));
		expect(radio(t('backups.plan_off')).getAttribute('aria-checked')).toBe('true');
		button(t('backups.plan_save'))!.click();
		await settle();
		expect(statusText()).toBe(t('backups.plan_confirm_off'));
	});

	it('control: a confirmed plan shows no such line', async () => {
		await render();
		expect(target.querySelector('[data-testid="backup-plan-unconfirmed"]')).toBeNull();
	});

	it('shows no plan on a hosted instance', async () => {
		plan = { managed: true };
		await render();
		expect(card()).toBeNull();
	});

	it('shows no control when the answer cannot be read', async () => {
		for (const [status, body] of [[500, { error: 'x' }], [200, { backups: [] }], [200, { managed: false, plan: 'hourly' }]] as const) {
			planStatus = status;
			plan = body;
			await render();
			expect(card()).toBeNull();
			unmount(component!);
			component = undefined;
		}
	});

	it('a helper sees the plan as text, without a control', async () => {
		config = { ...config, viewer: 'mandate' };
		await render();
		expect(card()).toBeNull();
		expect(target.textContent).toContain(t('backups.plan'));
		expect(target.textContent).toContain(t('backups.plan_daily'));
		expect(button(t('backups.plan_save'))).toBeUndefined();
	});
});
