import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// After "Access ended" the banner holds the screen, and the chat's own controls must not look
// usable: the input, the attachment and the microphone are disabled, and the input says why.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app') }) }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(), afterNavigate: vi.fn(), beforeNavigate: vi.fn(), onNavigate: vi.fn(), invalidate: vi.fn(), invalidateAll: vi.fn(),
}));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let i18n: typeof import('../i18n.svelte.js');
let session: typeof import('../stores/session.svelte.js');

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	i18n = await import('../i18n.svelte.js');
	session = await import('../stores/session.svelte.js');
	target = document.createElement('div');
	document.body.appendChild(target);
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/secrets/status')) return json({ managed: null });
		if (url.endsWith('/config')) return json({ viewer: 'mandate', locks: {} });
		if (url.endsWith('/onboarding/status')) return json({ knowledgeDone: true, skipped: true, durableMemory: false, firstSessionAt: 'x' });
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function mount(locale: 'de' | 'en', ended: boolean): Promise<void> {
	i18n.setLocale(locale);
	if (ended) session.markAccessEnded();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	svelte.flushSync();
}

const input = (): HTMLTextAreaElement => target.querySelector('textarea[aria-label]')!;
const button = (label: string): HTMLButtonElement => target.querySelector(`button[aria-label="${label}"]`)!;

describe('after an ended access the chat input cannot be used', () => {
	for (const [locale, placeholder] of [['de', 'Dein Zugang ist beendet.'], ['en', 'Your access has ended.']] as const) {
		it(`disables the input, the attachment and the microphone, and the input says why (${locale})`, async () => {
			await mount(locale, true);
			expect(input().disabled).toBe(true);
			expect(input().placeholder).toBe(placeholder);
			expect(button(i18n.t('chat.attach_file')).disabled).toBe(true);
			expect(button(i18n.t('chat.voice_input')).disabled).toBe(true);
		});
	}

	it('leaves all three usable while the access holds (control)', async () => {
		await mount('en', false);
		expect(input().disabled).toBe(false);
		expect(input().placeholder).not.toBe('Your access has ended.');
		expect(button(i18n.t('chat.attach_file')).disabled).toBe(false);
		expect(button(i18n.t('chat.voice_input')).disabled).toBe(false);
	});
});
