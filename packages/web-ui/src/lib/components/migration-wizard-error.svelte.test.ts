import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { reset, setTarget, startMigration, cancelMigration, getStep, getRetry, getError, getErrorReason, getErrorNotStarted, MIGRATION_HOLD_MS, REASON_READ_MS } from '../stores/migration.svelte.js';
import { getToasts, dismissToast } from '../stores/toast.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';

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

// The wizard's error state: one place for the error, the sentence for the engine's code in the UI's
// language (the engine's English sentence is not shown), the target's words in a box of their own, a
// retry that follows what the engine says, and the step marks staying where the error came.

const SENTENCE = 'The target instance could not restore the data. It says: "Cannot restore — not all chunks received.". You can start the migration again in 30 minutes at the latest.';
let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let events: string;
/** When set, how the export route answers instead of the event stream. */
let exportAnswer: (() => Response) | null;
/** When set, how the preview route answers. */
let previewAnswer: (() => Response) | null;

beforeEach(() => {
	reset();
	for (const toast of getToasts()) dismissToast(toast.id);
	target = document.createElement('div');
	document.body.appendChild(target);
	_resetManagedStatus();
	events = '';
	exportAnswer = null;
	previewAnswer = null;
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		if (u.endsWith('/migration/export') && exportAnswer) return exportAnswer();
		if (u.endsWith('/migration/preview') && previewAnswer) return previewAnswer();
		if (u.endsWith('/migration/export')) return new Response(events, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		const body = u.endsWith('/config') ? { billing_tier_set: false } : { secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true };
		return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const sse = (e: string, d: unknown): string => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;

async function failWith(error: Record<string, unknown>): Promise<void> {
	events = sse('progress', { phase: 'restoring', message: 'Restoring data on target...' }) + sse('error', error);
	const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
	component = mount(MigrationWizard, { target });
	await settle();
	setTarget('https://target.example.com', 'a'.repeat(64));
	await startMigration();
	await settle();
	expect(getStep()).toBe('error');
}

const q = (id: string): HTMLElement | null => target.querySelector(`[data-testid="${id}"]`);
const text = (id: string): string | undefined => q(id)?.textContent?.trim();
const retryButton = (): HTMLButtonElement | null => q('migration-retry') as HTMLButtonElement | null;
const marks = (): string[] => [...target.querySelectorAll('.rounded-full.transition-all')].map((m) => (m.className.includes('w-6') ? 'here' : m.className.includes('bg-accent/50') ? 'past' : 'ahead'));

describe('the migration wizard after an error', () => {
	const WORDS = 'Cannot restore — not all chunks received.';
	const SAID: Record<'de' | 'en', string> = {
		de: 'Die Zielinstanz hat die Wiederherstellung abgelehnt, bevor sie begonnen hat. Sie hat nichts wiederhergestellt.',
		en: 'The target instance refused to restore the data before it began. It has not restored anything.',
	};
	const LABEL: Record<'de' | 'en', string> = { de: 'Meldung der Zielinstanz:', en: 'Message from the target instance:' };
	for (const lang of ['de', 'en'] as const) {
		it(`says the code's sentence in the UI's language, the target's words in their own box, and never the engine's English sentence (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				await failWith({ code: 'restore_refused', params: { targetText: WORDS }, message: SENTENCE, retry: 'later' });
				expect(text('migration-error-title')).toBe(t('migration.error_title'));
				expect(text('migration-error-detail')).toBe(SAID[lang]);
				expect(q('migration-error-detail')?.getAttribute('lang')).toBeNull();
				expect(text('migration-error-reason')).toBe(`${LABEL[lang]} ${WORDS}`);
				const box = q('migration-error-reason')?.querySelector('bdi[data-foreign-value]');
				expect(box?.textContent).toBe(WORDS);
				expect(box?.getAttribute('lang')).toBe('en');
				expect(target.textContent).not.toContain('You can start the migration again');
				expect(target.textContent).not.toContain('It says');
				// The card is the one place: no toast on top of it.
				expect(getToasts()).toHaveLength(0);
			} finally {
				setLocale(before);
			}
		});
	}

	it('shows no box where the target gave no readable words, and no sentence about that either', async () => {
		await failWith({ code: 'handshake_refused', params: {}, message: 'The target instance did not accept the migration. The target instance gave no readable reason. Nothing was transferred.', retry: 'none' });
		expect(text('migration-error-detail')).toBe(t('migration.stop.handshake_refused'));
		expect(q('migration-error-reason')).toBeNull();
		expect(target.textContent).not.toContain('readable reason');
	});

	it('shows the target\'s words as text, never as markup', async () => {
		const words = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
		await failWith({ code: 'handshake_refused', params: { targetText: words }, retry: 'none' });
		const box = q('migration-error-reason')?.querySelector('bdi[data-foreign-value]');
		expect(box?.textContent).toBe(words);
		expect(box?.children.length).toBe(0);
		expect(target.querySelector('img')).toBeNull();
		expect(target.querySelector('#migration-error-detail b, [data-testid="migration-error-reason"] b')).toBeNull();
	});

	it('sets a value in the sentence apart as text in its own box', async () => {
		await failWith({ code: 'folder_too_large', params: { dir: '<i>apis</i>', entries: 20000, bytes: 64 * 1024 * 1024 }, retry: 'none' });
		const values = [...(q('migration-error-detail')?.querySelectorAll('bdi[data-foreign-value]') ?? [])];
		expect(values.map((v) => v.textContent)).toEqual(['<i>apis</i>']);
		expect(q('migration-error-detail')?.querySelector('i')).toBeNull();
		expect(q('migration-error-reason')).toBeNull();
	});

	it('lets a value box wrap as a whole and break inside only when it is longer than a line', async () => {
		await failWith({ code: 'export_failed', params: { detail: 'cannot open ~/.lynox/a.db' }, retry: 'later' });
		const boxes = [...target.querySelectorAll('[data-testid="migration-error-detail"] bdi[data-foreign-value], [data-testid="migration-error-reason"] bdi[data-foreign-value]')];
		expect(boxes.length).toBeGreaterThan(0);
		for (const box of boxes) {
			expect(box.classList.contains('inline-block')).toBe(true);
			expect(box.classList.contains('max-w-full')).toBe(true);
			expect(box.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
			expect(box.classList.contains('box-decoration-clone')).toBe(false);
		}
	});

	it('lets a value box in the sentence wrap as a whole too', async () => {
		await failWith({ code: 'folder_too_large', params: { dir: 'apis', entries: 20000, bytes: 64 * 1024 * 1024 }, retry: 'none' });
		const box = q('migration-error-detail')?.querySelector('bdi[data-foreign-value]');
		expect(box?.classList.contains('inline-block')).toBe(true);
		expect(box?.classList.contains('max-w-full')).toBe(true);
		expect(box?.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
	});

	it('holds the retry for a target still holding an earlier attempt, and says from when', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
		vi.setSystemTime(new Date('2026-11-18T13:05:00Z'));
		await failWith({ code: 'target_session_active', params: {}, retry: 'later' });
		const time = new Date(Date.now() + MIGRATION_HOLD_MS).toLocaleTimeString(getLocale() === 'de' ? 'de-CH' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
		expect(text('migration-error-detail')).toBe(t('migration.stop.target_session_active'));
		expect(text('migration-retry-from')).toBe(tf('migration.retry_from', { time }));
		expect(retryButton()?.disabled).toBe(true);
		expect(q('migration-check-target')).toBeNull();
	});

	it('says why it waits when the connection setup did not complete and the target may hold an attempt', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
		vi.setSystemTime(new Date('2026-11-18T13:05:00Z'));
		await failWith({ code: 'handshake_unreachable', params: {}, retry: 'later' });
		const time = new Date(Date.now() + MIGRATION_HOLD_MS).toLocaleTimeString(getLocale() === 'de' ? 'de-CH' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
		expect(text('migration-error-detail')).toBe(t('migration.stop.handshake_no_answer'));
		expect(getError()).toBe(t('migration.stop.handshake_no_answer'));
		expect(text('migration-retry-from')).toBe(tf('migration.retry_from', { time }));
		expect(retryButton()?.disabled).toBe(true);
	});

	it('asks to check the address when the target cannot hold an attempt, and lets it be tried now', async () => {
		await failWith({ code: 'handshake_unreachable', params: {}, retry: 'now' });
		expect(text('migration-error-detail')).toBe(t('migration.stop.handshake_unreachable'));
		expect(getError()).toBe(t('migration.stop.handshake_unreachable'));
		expect(q('migration-retry-from')).toBeNull();
		expect(retryButton()?.disabled).toBe(false);
	});

	it('sets the vault key\'s names apart in the sentence', async () => {
		await failWith({ code: 'vault_key_missing', params: {}, retry: 'none' });
		const values = [...(q('migration-error-detail')?.querySelectorAll('bdi[data-foreign-value]') ?? [])].map((v) => v.textContent);
		expect(values).toEqual(['LYNOX_VAULT_KEY', '~/.lynox/.env', 'vault.key']);
	});

	it('offers no retry where a retry would change nothing, and goes back to the inputs as they were', async () => {
		const TOKEN = 'b'.repeat(64);
		events = sse('error', { code: 'handshake_unverified', params: {}, retry: 'none' });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		const button = (label: string): HTMLButtonElement | undefined => [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
		button(t('migration.next'))!.click();
		await settle();
		const enter = (id: string, value: string): void => {
			const input = target.querySelector<HTMLInputElement>(`#${id}`)!;
			input.value = value;
			input.dispatchEvent(new Event('input', { bubbles: true }));
		};
		enter('target-url', 'https://target.example.com');
		enter('migration-token', TOKEN);
		await settle();
		button(t('migration.start'))!.click();
		await settle();
		expect(getStep()).toBe('error');
		expect(retryButton()).toBeNull();
		expect(q('migration-check-target')).toBeNull();
		expect(q('migration-retry-from')).toBeNull();
		(q('migration-back') as HTMLButtonElement).click();
		await settle();
		expect(getStep()).toBe('plan');
		// What the user sees: the fields hold what was entered before.
		expect(target.querySelector<HTMLInputElement>('#target-url')?.value).toBe('https://target.example.com');
		expect(target.querySelector<HTMLInputElement>('#migration-token')?.value).toBe(TOKEN);
		expect(button(t('migration.start'))?.disabled).toBe(false);
	});

	it('says an unknown code as a reason lynox could not read', async () => {
		await failWith({ code: 'something_new', params: { nothingSent: true }, message: 'Something new happened.', retry: 'now' });
		expect(text('migration-error-detail')).toBe(t('migration.stop.unknown'));
		expect(target.textContent).not.toContain('Something new happened');
	});

	it('offers the retry at once when the engine says now', async () => {
		await failWith({ message: SENTENCE, retry: 'now' });
		expect(retryButton()?.disabled).toBe(false);
		expect(q('migration-retry-from')).toBeNull();
		expect(q('migration-check-target')).toBeNull();
	});

	it('holds the retry until the target has released its session, and opens it then without a reload', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
		vi.setSystemTime(new Date('2026-11-18T13:05:00Z'));
		await failWith({ message: SENTENCE, retry: 'later' });
		const time = new Date(Date.now() + MIGRATION_HOLD_MS).toLocaleTimeString(getLocale() === 'de' ? 'de-CH' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
		expect(retryButton()?.disabled).toBe(true);
		expect(text('migration-retry-from')).toBe(tf('migration.retry_from', { time }));
		vi.advanceTimersByTime(MIGRATION_HOLD_MS - 60_000);
		await settle();
		expect(retryButton()?.disabled).toBe(true);
		vi.advanceTimersByTime(75_000);
		await settle();
		expect(retryButton()?.disabled).toBe(false);
		expect(q('migration-retry-from')).toBeNull();
	});

	it('asks to check the target first, with no retry, when the restore may have run', async () => {
		await failWith({ code: 'restore_failed_on_target', params: { targetText: 'x' }, message: 'The target instance could not restore the data. It says: "x". Check on the target instance whether your data arrived before you migrate again.', retry: 'check' });
		expect(text('migration-error-detail')).toBe(t('migration.stop.restore_failed_on_target'));
		expect(text('migration-check-target')).toBe(t('migration.check_target_first'));
		expect(retryButton()).toBeNull();
	});

	it('asks to check the target when the stream says done without success', async () => {
		events = sse('progress', { phase: 'transferring', message: 'Sending chunk 1/2...' }) + sse('done', { success: false });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(getStep()).toBe('error');
		expect(text('migration-error-detail')).toBe(t('migration.stop.unknown'));
		expect(getRetry()).toBe('check');
		expect(text('migration-check-target')).toBe(t('migration.check_target_first'));
		expect(retryButton()).toBeNull();
	});

	it('takes an unknown or missing retry as now', async () => {
		await failWith({ message: SENTENCE, retry: 'soon' });
		expect(getRetry()).toBe('now');
		expect(retryButton()?.disabled).toBe(false);
	});

	it('keeps the step marks at the step the error came from', async () => {
		await failWith({ message: SENTENCE, retry: 'now' });
		expect(marks()).toEqual(['past', 'past', 'here', 'ahead']);
	});

	it('shows no English phase sentence under the localized phase while transferring', async () => {
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		let release: (() => void) | undefined;
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			if (u.endsWith('/migration/export')) {
				const body = new ReadableStream<Uint8Array>({
					start(c) {
						c.enqueue(new TextEncoder().encode(sse('progress', { phase: 'restoring', message: 'Restoring data on target...' })));
						release = () => c.close();
					},
				});
				return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			return new Response(JSON.stringify(u.endsWith('/config') ? {} : { secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true }), { status: 200 });
		}));
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		const running = startMigration();
		await settle();
		expect(getStep()).toBe('transferring');
		expect(target.textContent).toContain(t('migration.restoring'));
		expect(target.textContent).not.toContain('Restoring data on target...');
		release?.();
		await running;
	});

	it('asks to keep the page open while the data goes over, the restore included, in both languages', async () => {
		const before = getLocale();
		try {
			for (const [lang, said] of [
				['de', 'Lass diese Seite offen, bis die Migration fertig ist. Schliesst du sie vorher oder bricht die Verbindung ab, überträgt lynox nichts mehr.'],
				['en', 'Keep this page open until the migration is finished. If you close it earlier or the connection breaks, lynox stops transferring.'],
			] as const) {
				setLocale(lang);
				expect(t('migration.keep_open')).toBe(said);
				reset();
				const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
				let release: (() => void) | undefined;
				vi.stubGlobal('fetch', vi.fn(async (url: string) => {
					const u = String(url);
					if (u.endsWith('/migration/export')) {
						const body = new ReadableStream<Uint8Array>({
							start(c) {
								c.enqueue(new TextEncoder().encode(sse('progress', { phase: 'restoring', message: 'Restoring data on target...' })));
								release = () => c.close();
							},
						});
						return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
					}
					return new Response(JSON.stringify(u.endsWith('/config') ? {} : { secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true }), { status: 200 });
				}));
				component = mount(MigrationWizard, { target });
				await settle();
				expect(target.textContent).not.toContain(said);
				setTarget('https://target.example.com', 'a'.repeat(64));
				const running = startMigration();
				await settle();
				expect(getStep()).toBe('transferring');
				expect(target.textContent).toContain(said);
				release?.();
				await running;
				await settle();
				unmount(component);
				component = undefined;
			}
		} finally {
			setLocale(before);
		}
	});
});

describe('the migration wizard when this instance does not start the migration', () => {
	async function refusedWith(answer: () => Response): Promise<void> {
		exportAnswer = answer;
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(getStep()).toBe('error');
	}

	const STARTS: Record<'de' | 'en', string> = {
		de: 'Unter dieser Instanz-URL ist keine öffentlich erreichbare Adresse zu finden. Es wurde nichts übertragen. Gib die Adresse deiner Zielinstanz ein, zum Beispiel https://dein-name.lynox.cloud.',
		en: 'No publicly reachable address can be found at this instance URL. Nothing was transferred. Enter the address of your target instance, for example https://your-name.lynox.cloud.',
	};
	for (const lang of ['de', 'en'] as const) {
		it(`says a start check by its code in its own words, with no reason box and no retry (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				await refusedWith(() => new Response(JSON.stringify({ error: 'targetUrl must resolve to a public host', code: 'start_not_public' }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
				expect(text('migration-error-title')).toBe(t('migration.error_title_not_started'));
				expect(text('migration-error-detail')).toBe(STARTS[lang]);
				// The example address never breaks across lines, and is plain text, not a value box.
				const example = q('migration-error-detail')?.querySelector('span.whitespace-nowrap');
				expect(example?.textContent).toBe(lang === 'de' ? 'https://dein-name.lynox.cloud' : 'https://your-name.lynox.cloud');
				expect(q('migration-error-detail')?.querySelector('bdi[data-foreign-value]')).toBeNull();
				expect(q('migration-error-reason')).toBeNull();
				expect(target.textContent).not.toContain('targetUrl');
				expect(getRetry()).toBe('none');
				expect(retryButton()).toBeNull();
			} finally {
				setLocale(before);
			}
		});
	}

	// Each code against the other's sentence too: a swap of the two keys fails here.
	const ERASURE_SENTENCES = {
		store_erasure_open: 'The erasure of store data on this instance has not finished, so nothing was exported. Start the migration once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.',
		store_erasure_unreadable: 'lynox could not read whether store data on this instance is being erased, so nothing was exported. Try again later.',
	} as const;
	for (const [code, other] of [['store_erasure_open', 'store_erasure_unreadable'], ['store_erasure_unreadable', 'store_erasure_open']] as const) {
		it(`says ${code} in its own sentence, not the one for ${other}`, async () => {
			const before = getLocale();
			setLocale('en');
			try {
				await refusedWith(() => new Response(JSON.stringify({ error: 'x', code }), { status: 409, headers: { 'Content-Type': 'application/json' } }));
				expect(text('migration-error-title')).toBe(t('migration.error_title_not_started'));
				expect(text('migration-error-detail')).toBe(ERASURE_SENTENCES[code]);
				expect(text('migration-error-detail')).not.toBe(ERASURE_SENTENCES[other]);
				expect(q('migration-error-reason')).toBeNull();
				expect(getRetry()).toBe('none');
			} finally {
				setLocale(before);
			}
		});
	}

	for (const lang of ['de', 'en'] as const) {
		it(`says a refusal without a code in its own words and shows its reason beside it in its own element (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				await refusedWith(() => new Response(JSON.stringify({ error: 'targetUrl must resolve to a public host' }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
				expect(text('migration-error-title')).toBe(t('migration.error_title_not_started'));
				expect(text('migration-error-detail')).toBe(t('migration.error_not_started'));
				expect(q('migration-error-detail')?.getAttribute('lang')).toBeNull();
				expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} targetUrl must resolve to a public host`);
				// The reason is someone else's value: in its own isolated box, not part of the sentence.
				expect(q('migration-error-reason')?.querySelector('bdi[data-foreign-value]')?.textContent).toBe('targetUrl must resolve to a public host');
				expect(q('migration-error-reason')?.getAttribute('lang')).toBeNull();
				expect(getRetry()).toBe('now');
			} finally {
				setLocale(before);
			}
		});
	}

	it('shows no reason for an answer that is not the instance\'s JSON, such as a proxy\'s error page', async () => {
		await refusedWith(() => new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
		expect(text('migration-error-title')).toBe(t('migration.error_title_not_started'));
		expect(text('migration-error-detail')).toBe(t('migration.error_not_started'));
		expect(q('migration-error-reason')).toBeNull();
		expect(target.textContent).not.toContain('Bad Gateway');
	});

	it('shows the reason on one line, without control or bidi characters, and cut', async () => {
		await refusedWith(() => new Response(JSON.stringify({ error: `bad\n\u202Eline\u0007 ${'x'.repeat(400)}` }), { status: 400 }));
		const reason = text('migration-error-reason') ?? '';
		expect(reason).not.toMatch(/[\n\u202E\u0007]/);
		expect(reason.startsWith(`${t('migration.error_reason')} bad line x`)).toBe(true);
		expect(reason.endsWith('…')).toBe(true);
		expect([...reason].length).toBe([...`${t('migration.error_reason')} `].length + 200);
	});

	for (const code of [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x2062, 0x00ad, 0xe0041]) {
		it(`shows the reason without the invisible character U+${code.toString(16).toUpperCase().padStart(4, '0')}`, async () => {
			const zw = String.fromCodePoint(code);
			await refusedWith(() => new Response(JSON.stringify({ error: `tar${zw}get${zw} refused` }), { status: 400 }));
			expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} target refused`);
		});
	}

	it('shows the reason without direction marks, inside a word as well as between words', async () => {
		const [rlo, alm] = [String.fromCodePoint(0x202e), String.fromCodePoint(0x061c)];
		await refusedWith(() => new Response(JSON.stringify({ error: `tar${rlo}get ${alm}refused${rlo}` }), { status: 400 }));
		const reason = text('migration-error-reason') ?? '';
		expect(reason).not.toContain(rlo);
		expect(reason).not.toContain(alm);
		expect(reason).toBe(`${t('migration.error_reason')} target refused`);
	});

	it('shows an emoji sequence in the reason as its single members, without joiners or variation selectors', async () => {
		const [man, woman, girl, zwj, heart, vs16] = [0x1f468, 0x1f469, 0x1f467, 0x200d, 0x2764, 0xfe0f].map((c) => String.fromCodePoint(c));
		await refusedWith(() => new Response(JSON.stringify({ error: `family ${man}${zwj}${woman}${zwj}${girl} ${heart}${vs16}` }), { status: 400 }));
		expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} family ${man}${woman}${girl} ${heart}`);
	});

	it('shows at most four stacked marks on one character of the reason', async () => {
		const [acute, ring] = [String.fromCodePoint(0x0301), String.fromCodePoint(0x20dd)];
		await refusedWith(() => new Response(JSON.stringify({ error: `ta${acute.repeat(40)}rget o${ring.repeat(12)}k` }), { status: 400 }));
		expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} ta${acute.repeat(4)}rget o${ring.repeat(4)}k`);
	});

	it('does not let a format character between two runs of marks start a new run', async () => {
		const [acute, annotation] = [String.fromCodePoint(0x0301), String.fromCodePoint(0xfff9)];
		await refusedWith(() => new Response(JSON.stringify({ error: `ta${`${acute.repeat(4)}${annotation}`.repeat(10)}rget` }), { status: 400 }));
		expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} ta${acute.repeat(4)}rget`);
	});

	it('keeps every spacing mark of the reason, since each draws beside its letter', async () => {
		const said = `ka${String.fromCodePoint(0x0915)}${String.fromCodePoint(0x093e).repeat(6)} done`;
		await refusedWith(() => new Response(JSON.stringify({ error: said }), { status: 400 }));
		expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} ${said}`);
	});

	it('keeps the marks of a reason in Vietnamese, Hindi or Thai as they are', async () => {
		// Vietnamese written with its marks apart (two on one letter), Hindi with spacing marks and one above, Thai with two above.
		const said = `Vie${String.fromCodePoint(0x0323, 0x0302)}t ${String.fromCodePoint(0x0939, 0x093f, 0x0902, 0x0926, 0x0940)} ${String.fromCodePoint(0x0e17, 0x0e35, 0x0e48)}`;
		await refusedWith(() => new Response(JSON.stringify({ error: said }), { status: 400 }));
		expect(text('migration-error-reason')).toBe(`${t('migration.error_reason')} ${said}`);
	});

	it('clears the reason, and that it did not start, once the user starts over', async () => {
		await refusedWith(() => new Response(JSON.stringify({ error: 'targetUrl must resolve to a public host' }), { status: 400 }));
		expect(q('migration-error-reason')).not.toBeNull();
		reset();
		await settle();
		expect(getErrorReason()).toBe('');
		expect(getErrorNotStarted()).toBe(false);
		expect(q('migration-error-reason')).toBeNull();
	});

	it('does not keep the reason under a later error of another kind', async () => {
		await refusedWith(() => new Response(JSON.stringify({ error: 'targetUrl must resolve to a public host' }), { status: 400 }));
		expect(q('migration-error-reason')).not.toBeNull();
		// The next attempt starts, and the engine stops it with its code.
		exportAnswer = null;
		events = sse('error', { code: 'chunk_unreachable', params: { part: 2, parts: 5, kind: 'config' }, message: SENTENCE, retry: 'later' });
		await startMigration();
		await settle();
		expect(text('migration-error-detail')).toContain(tf('migration.part_kind', { n: '2', m: '5', kind: t('migration.kind.config') }));
		expect(q('migration-error-reason')).toBeNull();
		// It started this time, so it did not finish.
		expect(text('migration-error-title')).toBe(t('migration.error_title'));
	});

	it('shows no reason from an answer longer than it reads', async () => {
		await refusedWith(() => new Response(JSON.stringify({ error: 'x'.repeat(9000) }), { status: 400 }));
		expect(text('migration-error-detail')).toBe(t('migration.error_not_started'));
		expect(q('migration-error-reason')).toBeNull();
	});

	it('keeps the user\'s cancel when the refusal arrives while its answer is still being read', async () => {
		let finish: (() => void) | undefined;
		exportAnswer = () => new Response(new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode('{"error":"targetUrl must'));
				finish = () => { c.enqueue(new TextEncoder().encode(' resolve to a public host"}')); c.close(); };
			},
		}), { status: 400 });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		const started = startMigration();
		await settle();
		cancelMigration();
		finish?.();
		await started;
		await settle();
		expect(getError()).toBe(t('migration.stop.cancelled'));
		expect(getErrorReason()).toBe('');
		expect(q('migration-error-reason')).toBeNull();
		expect(getErrorNotStarted()).toBe(false);
		expect(text('migration-error-title')).toBe(t('migration.error_title'));
	});

	it('leaves a newer attempt alone when an older attempt\'s refusal is read only after it started', async () => {
		// The first answer's body ignores the cancel, as a read that outlives it would.
		let finish: (() => void) | undefined;
		const first = (): Response => new Response(new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode('{"error":"targetUrl must'));
				finish = () => { c.enqueue(new TextEncoder().encode(' resolve to a public host"}')); c.close(); };
			},
		}), { status: 400 });
		// The second attempt is taken and keeps its stream open until the test ends it.
		let end: (() => void) | undefined;
		const second = (): Response => new Response(new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode(sse('progress', { phase: 'exporting', message: 'Exporting...' })));
				end = () => c.close();
			},
		}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		const signals: AbortSignal[] = [];
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			if (u.endsWith('/migration/export')) {
				if (init?.signal) signals.push(init.signal);
				return signals.length === 1 ? first() : second();
			}
			const body = u.endsWith('/config') ? { billing_tier_set: false } : { secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true };
			return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}));
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		const older = startMigration();
		await settle();
		cancelMigration();
		const newer = startMigration();
		await settle();
		expect(getStep()).toBe('transferring');
		// Now the older attempt's refusal arrives.
		finish?.();
		await older;
		await settle();
		expect(getStep()).toBe('transferring');
		expect(getErrorReason()).toBe('');
		// The newer attempt still owns its cancel.
		cancelMigration();
		expect(signals).toHaveLength(2);
		expect(signals[1]?.aborted).toBe(true);
		end?.();
		await newer;
		await settle();
		expect(getError()).toBe(t('migration.stop.cancelled'));
	});

	it('does not let a stream that keeps sending after its error reach the next attempt', async () => {
		// The first stream says its error and stays open; the second attempt's stream stays open too.
		let late: (() => void) | undefined;
		const first = (): Response => new Response(new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode(sse('error', { code: 'chunk_unreachable', params: { part: 2, parts: 5, kind: 'config' }, message: SENTENCE, retry: 'now' })));
				late = () => { c.enqueue(new TextEncoder().encode(sse('done', { success: true, verification: { secrets: 1, databases: 1, artifacts: 0 } }))); c.close(); };
			},
		}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		let end: (() => void) | undefined;
		const second = (): Response => new Response(new ReadableStream<Uint8Array>({
			start(c) { end = () => c.close(); },
		}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		let calls = 0;
		exportAnswer = () => (++calls === 1 ? first() : second());
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		const older = startMigration();
		await settle();
		expect(getStep()).toBe('error');
		const newer = startMigration();
		await settle();
		expect(getStep()).toBe('transferring');
		// The first stream now says it is done.
		late?.();
		await older;
		await settle();
		expect(getStep()).toBe('transferring');
		cancelMigration();
		end?.();
		await newer;
		await settle();
		expect(getError()).toBe(t('migration.stop.cancelled'));
	});

	it('shows the refusal without a reason when its answer does not end in time', async () => {
		exportAnswer = () => new Response(new ReadableStream<Uint8Array>({
			start(c) { c.enqueue(new TextEncoder().encode('{"error":"targetUrl must')); },
		}), { status: 400 });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const started = startMigration();
		await vi.advanceTimersByTimeAsync(REASON_READ_MS - 1);
		expect(getStep()).toBe('transferring');
		await vi.advanceTimersByTimeAsync(1);
		expect(getStep()).toBe('error');
		await started;
		vi.useRealTimers();
		await settle();
		expect(getErrorNotStarted()).toBe(true);
		expect(text('migration-error-detail')).toBe(t('migration.error_not_started'));
		expect(q('migration-error-reason')).toBeNull();
	});
});

describe('the migration wizard when the event stream breaks', () => {
	it('says that this instance cannot be reached when the request never got there, and keeps the browser\'s text out of the card', async () => {
		exportAnswer = () => { throw new TypeError('Failed to fetch'); };
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(getStep()).toBe('error');
		expect(getError()).toBe(t('migration.stop.connection_failed'));
		expect(text('migration-error-detail')).toBe(t('migration.stop.connection_failed'));
		expect(target.textContent).not.toContain('Failed to fetch');
		expect(getRetry()).toBe('now');
		expect(retryButton()?.disabled).toBe(false);
	});

	it('asks to check the target, with no retry, when the stream breaks after the engine took the request', async () => {
		exportAnswer = () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.error(new Error('stream broke')); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(getStep()).toBe('error');
		expect(text('migration-error-detail')).toBe(t('migration.stop.connection_lost'));
		expect(target.textContent).not.toContain('stream broke');
		expect(getRetry()).toBe('check');
		expect(text('migration-check-target')).toBe(t('migration.check_target_first'));
		expect(retryButton()).toBeNull();
	});

	it('asks to check the target when the stream ends without a result', async () => {
		events = sse('progress', { phase: 'transferring', message: 'Sending chunk 1/2...' });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(text('migration-error-detail')).toBe(t('migration.stop.connection_lost'));
		expect(getRetry()).toBe('check');
		expect(text('migration-check-target')).toBe(t('migration.check_target_first'));
		expect(retryButton()).toBeNull();
	});
});

describe('the migration wizard after a cancel', () => {
	// A cancel stops only the browser listening: the engine carries on, so the target may still
	// restore the data. The card asks to check it first at every step, the first one included.
	for (const phase of ['preview', 'transferring', 'restoring']) {
		it(`asks to check the target first, with no retry, after a cancel during ${phase}`, async () => {
			let release: (() => void) | undefined;
			exportAnswer = () => new Response(new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(new TextEncoder().encode(sse('progress', { phase, message: '...' })));
					release = () => c.close();
				},
			}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
			component = mount(MigrationWizard, { target });
			await settle();
			setTarget('https://target.example.com', 'a'.repeat(64));
			const running = startMigration();
			await settle();
			expect(getStep()).toBe('transferring');
			const cancel = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('migration.cancel'));
			expect(cancel, 'the transfer step offers its cancel button').toBeDefined();
			cancel!.click();
			await settle();
			release?.();
			await running;
			await settle();
			expect(getStep()).toBe('error');
			expect(text('migration-error-detail')).toBe(t('migration.stop.cancelled'));
			expect(getRetry()).toBe('check');
			expect(text('migration-check-target')).toBe(t('migration.check_target_first'));
			expect(retryButton()).toBeNull();
			expect(target.textContent).not.toContain(t('migration.retry'));
		});
	}
});

describe('the migration wizard when the preview cannot be loaded', () => {
	it('says so in its own words, not with the answer\'s text', async () => {
		previewAnswer = () => new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		expect(getError()).toBe(t('migration.error_preview'));
		expect(target.textContent).toContain(t('migration.error_preview'));
		expect(target.textContent).not.toContain('Bad Gateway');
	});
});

describe('the migration wizard\'s own check of the target address', () => {
	for (const url of ['http://192.168.1.5', 'https://192.168.1.5', 'https://localhost', 'https://127.0.0.1:8443', 'https://[::1]', 'https://169.254.169.254', 'https://10.0.0.5', 'ftp://example.com']) {
		it(`turns ${url} down before sending, as the engine would, with no retry`, async () => {
			const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
			component = mount(MigrationWizard, { target });
			await settle();
			setTarget(url, 'a'.repeat(64));
			await startMigration();
			await settle();
			expect(getStep()).toBe('error');
			expect(text('migration-error-title')).toBe(t('migration.error_title_not_started'));
			expect(text('migration-error-detail')).toBe(t('migration.stop.browser_invalid_url'));
			expect(retryButton()).toBeNull();
			expect((vi.mocked(fetch).mock.calls).some((c) => String(c[0]).endsWith('/migration/export'))).toBe(false);
		});
	}

	it('promises no local address any more', () => {
		for (const lang of ['de', 'en'] as const) {
			const before = getLocale();
			setLocale(lang);
			try {
				expect(t('migration.stop.browser_invalid_url')).not.toMatch(/lokal|local/i);
			} finally {
				setLocale(before);
			}
		}
	});
});
