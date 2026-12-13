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

let getUserMedia: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	getUserMedia = vi.fn(async () => { throw new DOMException('no device', 'NotFoundError'); });
	vi.stubGlobal('navigator', { onLine: true, mediaDevices: { getUserMedia } });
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

	/** Two bare taps of Control, the microphone's keyboard shortcut. */
	const tapTwice = async (): Promise<void> => {
		for (let i = 0; i < 2; i++) {
			window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' }));
			window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control' }));
		}
		await settle();
	};
	/** A drag event that carries files, as the browser sends it. */
	const drag = (type: string, files: File[] = []): Event => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], dropEffect: 'none', files } });
		return ev;
	};
	const overlay = (): Element | null => target.querySelector('div[role="presentation"][class*="inset-0"]');

	it('does not start a recording from the keyboard shortcut', async () => {
		await mount('en', true);
		await tapTwice();
		expect(getUserMedia).not.toHaveBeenCalled();
	});

	it('shows no drop target for a dragged file', async () => {
		await mount('en', true);
		target.querySelector('[data-owns-scroll]')!.dispatchEvent(drag('dragover'));
		svelte.flushSync();
		expect(overlay()).toBeNull();
	});

	it('keeps the microphone button to stop a recording that runs when the access ends', async () => {
		// A device that answers: the shortcut starts a real recording.
		getUserMedia.mockImplementation(async () => ({ getTracks: () => [{ stop: () => {}, kind: 'audio', readyState: 'live', addEventListener: () => {} }], getAudioTracks: () => [] }));
		vi.stubGlobal('MediaRecorder', class {
			static isTypeSupported(): boolean { return true; }
			mimeType = 'audio/webm';
			state = 'inactive';
			ondataavailable: unknown = null;
			onstop: unknown = null;
			start(): void { this.state = 'recording'; }
			stop(): void { this.state = 'inactive'; }
			addEventListener(): void {}
		});
		await mount('en', false);
		await tapTwice();
		svelte.flushSync();
		const stop = button(i18n.t('chat.voice_stop'));
		expect(stop).not.toBeNull();
		session.markAccessEnded();
		svelte.flushSync();
		expect(button(i18n.t('chat.voice_stop')).disabled).toBe(false);
	});

	it('drops nothing when the access ends while a file is being dragged', async () => {
		await mount('en', false);
		target.querySelector('[data-owns-scroll]')!.dispatchEvent(drag('dragover'));
		svelte.flushSync();
		expect(overlay()).not.toBeNull();
		session.markAccessEnded();
		svelte.flushSync();
		overlay()!.dispatchEvent(drag('drop', [new File(['x'], 'plan.txt', { type: 'text/plain' })]));
		await settle();
		svelte.flushSync();
		expect(target.textContent).not.toContain('plan.txt');
	});

	it('leaves the shortcut, the drop and all three controls usable while the access holds (control)', async () => {
		await mount('en', false);
		await tapTwice();
		expect(getUserMedia).toHaveBeenCalled();
		target.querySelector('[data-owns-scroll]')!.dispatchEvent(drag('dragover'));
		svelte.flushSync();
		overlay()!.dispatchEvent(drag('drop', [new File(['x'], 'plan.txt', { type: 'text/plain' })]));
		await settle();
		svelte.flushSync();
		expect(target.textContent).toContain('plan.txt');
	});

	it('leaves all three usable while the access holds (control)', async () => {
		await mount('en', false);
		expect(input().disabled).toBe(false);
		expect(input().placeholder).not.toBe('Your access has ended.');
		expect(button(i18n.t('chat.attach_file')).disabled).toBe(false);
		expect(button(i18n.t('chat.voice_input')).disabled).toBe(false);
	});
});
