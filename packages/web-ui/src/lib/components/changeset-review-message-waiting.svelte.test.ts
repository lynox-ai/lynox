import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// A message held for an open review shows as a waiting bubble, which can sit far above the review
// card. The card says what the message waits for, and only while one does.

// `svelte` resolves to its server entry under node, where `mount` throws; mount with the client entry.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;
let t: (key: string) => string;
let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(async () => {
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	({ t } = await import('../i18n.svelte.js'));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
});

const FILES = [{ file: 'notes.md', status: 'modified', diff: '-a\n+b', added: 1, removed: 1 }];

async function render(props: Record<string, unknown>): Promise<HTMLElement> {
	const { default: ChangesetReview } = await import('./ChangesetReview.svelte');
	component = svelte.mount(ChangesetReview, { target, props: { files: FILES, onReview: () => {}, ...props } });
	svelte.flushSync();
	return target;
}

describe('the review card while a message waits for it', () => {
	it('says the message goes out once the changes are decided', async () => {
		const root = await render({ messagesWaiting: 1 });
		expect(t('changeset.message_waiting'), 'positive control: the key has a text').not.toBe('changeset.message_waiting');
		expect(root.querySelector('[data-testid="changeset-message-waiting"]')?.textContent).toBe(t('changeset.message_waiting'));
	});

	it('says the messages go out, in the plural, when two wait', async () => {
		const root = await render({ messagesWaiting: 2 });
		expect(t('changeset.messages_waiting'), 'positive control: the key has a text').not.toBe('changeset.messages_waiting');
		expect(t('changeset.messages_waiting')).not.toBe(t('changeset.message_waiting'));
		expect(root.querySelector('[data-testid="changeset-message-waiting"]')?.textContent).toBe(t('changeset.messages_waiting'));
	});

	it('says nothing of the kind when no message waits', async () => {
		const root = await render({});
		expect(root.textContent, 'positive control: the card is there').toContain('notes.md');
		expect(root.querySelector('[data-testid="changeset-message-waiting"]')).toBeNull();
	});
});

describe('the review card title', () => {
	it('is German in German and English in English', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('de');
		const de = (await render({})).querySelector('h3')?.textContent;
		svelte.unmount(component!);
		component = undefined;
		setLocale('en');
		const en = (await render({})).querySelector('h3')?.textContent;
		expect(de).toBe('Geänderte Dateien prüfen');
		expect(en).toBe('Review changed files');
	});
});

describe('the review card after a rollback stopped partway', () => {
	it('says in the card, as a warning, which files are not restored yet, each name a unit of its own', async () => {
		const root = await render({ rollbackStopped: ['preise-2027.csv', 'angebot.md'] });
		const p = root.querySelector('[data-testid="changeset-rollback-stopped"]');
		expect(t('changeset.rollback_aborted'), 'positive control: the key has a text').toContain('{files}');
		const [before, after] = t('changeset.rollback_aborted').split('{files}');
		expect(p?.textContent).toBe(`${before}preise-2027.csv, angebot.md${after}`);
		expect(p?.className).toContain('text-warning');
		expect([...(p?.querySelectorAll('span.inline-block') ?? [])].map((s) => s.textContent)).toEqual(['preise-2027.csv', 'angebot.md']);
	});

	it('names five files and counts the rest', async () => {
		const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => `${n}.md`);
		const root = await render({ rollbackStopped: names });
		const p = root.querySelector('[data-testid="changeset-rollback-stopped"]');
		expect(p?.querySelectorAll('span.inline-block').length).toBe(5);
		const { tf } = await import('../i18n.svelte.js');
		expect(p?.textContent).toContain(tf('changeset.not_restored_more', { files: '', n: '2' }));
	});

	it('renders two files of the same name without failing', async () => {
		const root = await render({ rollbackStopped: ['a.md', 'a.md'] });
		expect(root.querySelector('[data-testid="changeset-rollback-stopped"]')?.querySelectorAll('span.inline-block').length).toBe(2);
	});

	it('says nothing of the kind without a stopped rollback', async () => {
		const root = await render({});
		expect(root.textContent, 'positive control: the card is there').toContain('notes.md');
		expect(root.querySelector('[data-testid="changeset-rollback-stopped"]')).toBeNull();
	});
});

// Under a planned bulk run "Accept all" read as approving the run. The card is about files in the
// workspace only, and its buttons say so.
describe('the review card buttons', () => {
	it('keep or revert files, in German and in English', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		const labels = (root: HTMLElement): string[] => [...root.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
		setLocale('de');
		const de = labels(await render({}));
		svelte.unmount(component!);
		component = undefined;
		setLocale('en');
		const en = labels(await render({}));
		expect(de).toEqual(expect.arrayContaining(['Einzeln prüfen', 'Dateien zurücksetzen', 'Dateien behalten']));
		expect(en).toEqual(expect.arrayContaining(['Review each', 'Revert files', 'Keep files']));
		expect([...de, ...en].join(' ')).not.toMatch(/akzeptieren|accept/i);
	});
});

describe('the review card on a narrow screen', () => {
	const realMatchMedia = window.matchMedia;
	let listeners: Array<() => void>;
	let narrowNow: boolean;
	function screen(narrow: boolean): void {
		narrowNow = narrow;
		listeners = [];
		window.matchMedia = ((query: string) => ({
			get matches() { return narrowNow && query.includes('max-width'); },
			media: query,
			addEventListener: (_: string, fn: () => void) => { listeners.push(fn); },
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia;
	}
	function turn(narrow: boolean): void {
		narrowNow = narrow;
		for (const fn of listeners) fn();
		svelte.flushSync();
	}
	afterEach(() => { window.matchMedia = realMatchMedia; });
	const body = (root: HTMLElement): HTMLElement | null => root.querySelector('[data-testid="changeset-body"]');

	it('starts folded to its head line, and opens on the title', async () => {
		screen(true);
		const root = await render({ messagesWaiting: 1 });
		const fold = root.querySelector<HTMLButtonElement>('[data-testid="changeset-fold"]');
		expect(fold?.getAttribute('aria-expanded')).toBe('false');
		expect(body(root)?.hidden, 'the file list and buttons are folded away').toBe(true);
		expect(body(root)?.id, 'the fold names the folded part, which stays on the page').toBe(fold?.getAttribute('aria-controls'));
		expect(root.querySelector('[data-testid="changeset-message-waiting"]'), 'what waits for the card stays in sight').not.toBeNull();
		fold!.click();
		svelte.flushSync();
		expect(fold?.getAttribute('aria-expanded')).toBe('true');
		expect(body(root)?.hidden).toBe(false);
		expect(body(root)?.textContent).toContain('notes.md');
		fold!.click();
		svelte.flushSync();
		expect(body(root)?.hidden).toBe(true);
	});

	it('is shown whole on a wide screen, with no fold', async () => {
		screen(false);
		const root = await render({});
		expect(root.querySelector('[data-testid="changeset-fold"]')).toBeNull();
		expect(body(root)?.hidden).toBe(false);
	});

	it('stays open when a phone turns from landscape to portrait while the card is in use', async () => {
		screen(false);
		const root = await render({});
		turn(true);
		const fold = root.querySelector('[data-testid="changeset-fold"]');
		expect(fold, 'positive control: the narrow screen is seen').not.toBeNull();
		expect(fold?.getAttribute('aria-expanded')).toBe('true');
		expect(body(root)?.hidden).toBe(false);
	});

	it('shows the folded card whole when the screen gets wide', async () => {
		screen(true);
		const root = await render({});
		turn(false);
		expect(root.querySelector('[data-testid="changeset-fold"]')).toBeNull();
		expect(body(root)?.hidden).toBe(false);
	});
});

// The texts around the card name the same choice as its buttons: files are kept or reverted.
describe('the texts that point at the card', () => {
	it('say keep or revert files, never accept, in German and in English', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		for (const lang of ['de', 'en'] as const) {
			setLocale(lang);
			for (const key of ['changeset.rollback_aborted', 'changeset.review_pending_owner', 'changeset.accept', 'changeset.rollback']) {
				expect(t(key), `positive control: ${key} has a text`).not.toBe(key);
				expect(t(key)).not.toMatch(/akzeptier|accept|roll ?back/i);
			}
		}
		setLocale('de');
		expect(t('changeset.rollback_aborted')).toContain('behalte die übrigen Dateien');
		expect([t('changeset.accept'), t('changeset.rollback')], 'the buttons under each file').toEqual(['Behalten', 'Zurücksetzen']);
		setLocale('en');
		expect(t('changeset.review_pending_owner')).toContain('keep or revert the files');
		expect([t('changeset.accept'), t('changeset.rollback')], 'the buttons under each file').toEqual(['Keep', 'Revert']);
	});
});
