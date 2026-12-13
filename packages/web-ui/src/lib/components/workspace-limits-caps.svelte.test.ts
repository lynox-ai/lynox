import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

// The limits page against the ceilings `/api/config` sends: each spending field says the most it
// can hold, refuses a value above it before saving, and empties a stored value above it.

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

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const localeBefore = getLocale();
/** The body of every PUT the page sent. */
let puts: Array<Record<string, unknown>>;

// As the server sends them: a cap without a ceiling carries the fixed value that holds there.
const SESSION_DEFAULT = { ceiling_usd: null, source: null, variable: null, default_usd: 50 };
const MONTHLY_DEFAULT = { ceiling_usd: null, source: null, variable: null, default_usd: 500 };
const PLAN_DAILY = { session: SESSION_DEFAULT, daily: { ceiling_usd: 25, source: 'plan', variable: null, default_usd: null }, monthly: MONTHLY_DEFAULT };
const ENV_DAILY = { session: SESSION_DEFAULT, daily: { ceiling_usd: 25, source: 'env', variable: 'LYNOX_MAX_DAILY_COST_USD', default_usd: null }, monthly: MONTHLY_DEFAULT };

beforeEach(() => {
	setLocale('en');
	resetSettingsViewer();
	puts = [];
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

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(config: Record<string, unknown>): Promise<void> {
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const path = String(url).split('?')[0]!;
		if (init?.method === 'PUT') {
			puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
			return Response.json({ ok: true });
		}
		if (path.endsWith('/config')) return Response.json({ viewer: 'owner', ...config });
		return Response.json({ error: 'not found' }, { status: 404 });
	}));
	const { default: Page } = await import('./WorkspaceLimitsView.svelte');
	component = mount(Page, { target });
	await settle();
}

function dailyInput(): HTMLInputElement {
	return target.querySelector<HTMLInputElement>('input[aria-describedby="wl-cap-daily-note"]')!;
}

function dailyNote(): HTMLElement {
	return target.querySelector<HTMLElement>('#wl-cap-daily-note')!;
}

function saveButton(): HTMLButtonElement {
	return [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('cost_limits.save')) as HTMLButtonElement;
}

function type(input: HTMLInputElement, value: string): void {
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}

async function save(): Promise<void> {
	saveButton().click();
	await settle();
}

describe('a spending field with a ceiling from the plan', () => {
	it('shows the ceiling as the placeholder and in the line under the field', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY });
		expect(dailyInput().placeholder).toBe('$25.00');
		expect(dailyNote().textContent?.trim()).toBe('Your plan allows at most $25.00 here. You can set a lower value.');
		expect(dailyNote().querySelector('code')).toBeNull();
	});

	it('says the ceiling in German on a German page', async () => {
		setLocale('de');
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY });
		expect(dailyNote().textContent?.trim()).toBe('Dein Tarif erlaubt hier höchstens $25.00. Du kannst einen tieferen Wert setzen.');
	});

	it('a value above the ceiling shows why it cannot be saved and disables saving', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY });
		expect(saveButton().disabled).toBe(false);
		type(dailyInput(), '30');
		expect(dailyNote().textContent?.trim()).toBe('$30.00 is above the $25.00 your plan allows here. Enter at most $25.00, or leave the field empty to use $25.00.');
		expect(dailyInput().getAttribute('aria-invalid')).toBe('true');
		expect(saveButton().disabled).toBe(true);
		await save();
		expect(puts).toEqual([]);
	});

	it('a value above the ceiling is refused in German on a German page', async () => {
		setLocale('de');
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY });
		type(dailyInput(), '30');
		expect(dailyNote().textContent?.trim()).toBe('$30.00 liegt über den $25.00, die dein Tarif hier erlaubt. Gib höchstens $25.00 ein, oder lass das Feld leer, dann gilt $25.00.');
	});

	it('a value at the ceiling is saved as typed', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY });
		type(dailyInput(), '25');
		expect(saveButton().disabled).toBe(false);
		await save();
		expect(puts).toHaveLength(1);
		expect(puts[0]!['max_daily_cost_usd']).toBe(25);
	});
});

describe('a spending field with a ceiling from an environment variable', () => {
	it('names the variable as code in the line under the field', async () => {
		await render({ managed: 'self-host', cost_caps: ENV_DAILY });
		const note = dailyNote();
		expect(note.textContent?.trim()).toBe('The environment variable LYNOX_MAX_DAILY_COST_USD allows at most $25.00 here. You can set a lower value.');
		expect(note.querySelector('code')?.textContent).toBe('LYNOX_MAX_DAILY_COST_USD');
	});

	it('names the variable as code when a value is above its ceiling', async () => {
		await render({ managed: 'self-host', cost_caps: ENV_DAILY });
		type(dailyInput(), '30');
		const note = dailyNote();
		expect(note.textContent?.trim()).toBe('$30.00 is above the $25.00 that the environment variable LYNOX_MAX_DAILY_COST_USD allows here. Enter at most $25.00, or leave the field empty to use $25.00.');
		expect(note.querySelector('code')?.textContent).toBe('LYNOX_MAX_DAILY_COST_USD');
	});
});

describe('a stored value above its ceiling', () => {
	it('loads as an empty field with a line that says it does not apply', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY, max_daily_cost_usd: 40 });
		expect(dailyInput().value).toBe('');
		expect(dailyNote().textContent?.trim()).toBe('Your saved value of $40.00 is above the $25.00 your plan allows here, so it does not apply. $25.00 applies; you can set a lower value. Saving this page removes the old value.');
		expect(saveButton().disabled).toBe(false);
	});

	it('is said in German on a German page, with the variable that sets the ceiling', async () => {
		setLocale('de');
		await render({ managed: 'self-host', cost_caps: ENV_DAILY, max_daily_cost_usd: 40 });
		const note = dailyNote();
		expect(note.textContent?.trim()).toBe('Dein gespeicherter Wert von $40.00 liegt über den $25.00, die die Umgebungsvariable LYNOX_MAX_DAILY_COST_USD hier erlaubt, und gilt darum nicht. Es gilt $25.00; du kannst einen tieferen Wert setzen. Speicherst du die Seite, wird der alte Wert entfernt.');
		expect(note.querySelector('code')?.textContent).toBe('LYNOX_MAX_DAILY_COST_USD');
	});

	it('is removed on save: the field is sent as null', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY, max_daily_cost_usd: 40, max_monthly_cost_usd: 80 });
		await save();
		expect(puts).toHaveLength(1);
		expect(puts[0]!['max_daily_cost_usd']).toBeNull();
		expect(puts[0]!['max_monthly_cost_usd']).toBe(80);
	});

	it('gives way to the ceiling line once a value is typed', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY, max_daily_cost_usd: 40 });
		type(dailyInput(), '10');
		expect(dailyNote().textContent?.trim()).toBe('Your plan allows at most $25.00 here. You can set a lower value.');
	});

	it('says again that it does not apply once the typed value is cleared', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY, max_daily_cost_usd: 40 });
		type(dailyInput(), '10');
		type(dailyInput(), '');
		expect(dailyNote().textContent?.trim()).toBe('Your saved value of $40.00 is above the $25.00 your plan allows here, so it does not apply. $25.00 applies; you can set a lower value. Saving this page removes the old value.');
	});
});

describe('an empty spending field', () => {
	it('is sent as null, so the ceiling applies', async () => {
		await render({ managed: 'hosted', cost_caps: PLAN_DAILY, max_daily_cost_usd: 10 });
		type(dailyInput(), '');
		await save();
		expect(puts).toHaveLength(1);
		expect(puts[0]!['max_daily_cost_usd']).toBeNull();
		expect(puts[0]!['max_session_cost_usd']).toBeNull();
		expect(puts[0]!['max_monthly_cost_usd']).toBeNull();
	});
});

describe('a spending field without a ceiling', () => {
	const DEFAULTS = {
		session: { ceiling_usd: null, source: null, variable: null, default_usd: 50 },
		daily: { ceiling_usd: null, source: null, variable: null, default_usd: 100 },
		monthly: { ceiling_usd: null, source: null, variable: null, default_usd: 500 },
	};

	it('says under each field the fixed value that holds without an own one, and shows it as the placeholder', async () => {
		await render({ cost_caps: DEFAULTS });
		expect(dailyNote().textContent?.trim()).toBe('Without a value of your own, $100.00 applies here.');
		expect(dailyInput().getAttribute('placeholder')).toBe('$100.00');
		expect(target.querySelector('#wl-cap-session-note')?.textContent?.trim()).toBe('Without a value of your own, $50.00 applies here.');
		expect(target.querySelector('#wl-cap-monthly-note')?.textContent?.trim()).toBe('Without a value of your own, $500.00 applies here.');
	});

	it('says in the subtitle that an empty field takes the value below it, in both languages', async () => {
		await render({ cost_caps: DEFAULTS });
		expect(target.textContent).toContain('The most this instance may spend on AI. An empty field means the value below it applies.');
		if (component) unmount(component);
		component = undefined;
		setLocale('de');
		await render({ cost_caps: DEFAULTS });
		expect(target.textContent).toContain('Höchstbeträge für die KI-Ausgaben dieser Instanz. Ein leeres Feld heisst: Es gilt der Wert, der darunter steht.');
		expect(dailyNote().textContent?.trim()).toBe('Ohne eigenen Wert gilt hier $100.00.');
	});
});

describe('one line under each field, whatever its siblings have', () => {
	it('a field with a ceiling shows the ceiling line while the fields without one show their fixed value', async () => {
		await render({ cost_caps: PLAN_DAILY });
		expect(dailyNote().textContent?.trim()).toBe('Your plan allows at most $25.00 here. You can set a lower value.');
		expect(target.querySelector('#wl-cap-session-note')?.textContent?.trim()).toBe('Without a value of your own, $50.00 applies here.');
		expect(target.querySelector('#wl-cap-monthly-note')?.textContent?.trim()).toBe('Without a value of your own, $500.00 applies here.');
	});

	it('a value not above 0 without a ceiling shows only why it cannot be saved', async () => {
		await render({ cost_caps: PLAN_DAILY });
		const session = target.querySelector<HTMLInputElement>('input[aria-describedby="wl-cap-session-note"]')!;
		type(session, '0');
		expect(target.querySelector('#wl-cap-session-note')?.textContent?.trim()).toBe('Enter an amount above 0, or leave the field empty.');
	});

	it('an own value without a ceiling keeps the line about the fixed value, which stays true', async () => {
		await render({ max_session_cost_usd: 20, cost_caps: PLAN_DAILY });
		expect(target.querySelector<HTMLInputElement>('input[aria-describedby="wl-cap-session-note"]')!.value).toBe('20');
		expect(target.querySelector('#wl-cap-session-note')?.textContent?.trim()).toBe('Without a value of your own, $50.00 applies here.');
	});

});

describe('on a managed plan', () => {
	const PLAN_CAPS = {
		session: { ceiling_usd: 50, source: 'plan', variable: null, default_usd: null },
		daily: { ceiling_usd: 25, source: 'plan', variable: null, default_usd: null },
		monthly: { ceiling_usd: 500, source: 'plan', variable: null, default_usd: null },
	};
	const MANAGED = { managed: 'managed', cost_caps: PLAN_CAPS, max_http_requests_per_hour: 300, capabilities: { hard_limits: { tier: 'managed', contact_for_quotas: true } } };

	function httpInput(): HTMLInputElement {
		return target.querySelector<HTMLInputElement>('input[max="100000"]')!;
	}

	it('the spending fields are open, each with the plan\'s line under it, and the subtitle stands', async () => {
		await render(MANAGED);
		for (const name of ['session', 'daily', 'monthly']) {
			expect(target.querySelector<HTMLInputElement>(`input[aria-describedby="wl-cap-${name}-note"]`)!.disabled, name).toBe(false);
		}
		expect(dailyNote().textContent?.trim()).toBe('Your plan allows at most $25.00 here. You can set a lower value.');
		expect(target.querySelector('#wl-cap-session-note')?.textContent?.trim()).toBe('Your plan allows at most $50.00 here. You can set a lower value.');
		expect(target.querySelector('#wl-cap-monthly-note')?.textContent?.trim()).toBe('Your plan allows at most $500.00 here. You can set a lower value.');
		expect(target.textContent).toContain('The most this instance may spend on AI. An empty field means the value below it applies.');
	});

	it('the HTTP field stays closed, with the plan\'s tooltip', async () => {
		await render(MANAGED);
		expect(httpInput().disabled).toBe(true);
		expect(httpInput().closest('label')?.getAttribute('title')).toBe(t('settings.workspace.limits.disabled_managed_tooltip'));
		expect(dailyInput().closest('label')?.hasAttribute('title')).toBe(false);
	});

	function notice(): string {
		const link = target.querySelector('a[href="mailto:support@lynox.ai"]');
		return (link?.closest('p')?.textContent ?? '').replace(/\s+/g, ' ').trim();
	}

	it('the support notice names what lynox sets and links the address, in both languages', async () => {
		await render(MANAGED);
		expect(notice()).toBe('A higher limit than your plan allows, or a different HTTP limit, is set by lynox. Write to support@lynox.ai.');
		unmount(component!);
		component = undefined;
		setLocale('de');
		await render(MANAGED);
		expect(notice()).toBe('Eine höhere Grenze, als dein Tarif erlaubt, oder ein anderes HTTP-Limit stellt lynox ein. Schreib an support@lynox.ai.');
	});

	it('the plan pill stands alone, without a note beside it', async () => {
		await render(MANAGED);
		expect(target.textContent).toContain(`${t('settings.workspace.limits.pill_tier')}:`);
		expect(target.textContent).not.toContain('Caps managed by your plan');
		expect(target.textContent).not.toContain('Contact support@lynox.ai to adjust.');
		setLocale('de');
		await settle();
		expect(target.textContent).not.toContain('Caps werden von deinem Managed-Plan verwaltet');
	});

	it('a value above the plan\'s ceiling is refused before saving', async () => {
		await render(MANAGED);
		type(dailyInput(), '30');
		expect(dailyNote().textContent?.trim()).toBe('$30.00 is above the $25.00 your plan allows here. Enter at most $25.00, or leave the field empty to use $25.00.');
		expect(saveButton().disabled).toBe(true);
		await save();
		expect(puts).toEqual([]);
	});

	it('saves the spending caps alone: the HTTP limit, which the plan sets, is not sent', async () => {
		await render(MANAGED);
		type(dailyInput(), '10');
		await save();
		expect(puts).toHaveLength(1);
		expect(puts[0]).toEqual({ max_daily_cost_usd: 10, max_session_cost_usd: null, max_monthly_cost_usd: null });
	});

	it('a stored value above the plan\'s ceiling loads empty, with the line that says it does not apply', async () => {
		await render({ ...MANAGED, max_daily_cost_usd: 40 });
		expect(dailyInput().value).toBe('');
		expect(dailyNote().textContent?.trim()).toBe('Your saved value of $40.00 is above the $25.00 your plan allows here, so it does not apply. $25.00 applies; you can set a lower value. Saving this page removes the old value.');
	});
});
