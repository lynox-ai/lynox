import { test, expect, type APIResponse, type Page, type Route } from '@playwright/test';
import { mintOwnerSessionCookie } from './session-cookie.js';

/**
 * The toast layer rule: inside the app, a standing toast stands above every overlay; of the app's
 * own layers, only the command palette and the menus that open under the header stand above it.
 * And the palette does not open over a modal.
 *
 * Measured in a browser, because it is a matter of stacking: the app shell's root is
 * `position: fixed`, a stacking context of its own, and a test of class strings stayed green
 * while a toast drawn outside it stood over the palette. `elementFromPoint` answers what a click
 * at a point would hit. Every measurement checks in the same breath that the toast still covers
 * the point, so an expired toast cannot pass for a covered one.
 *
 * The toast: the status bar shows one for 30 seconds when the engine reports another version than
 * the page was built with; here the engine's health answer carries another version. Once it
 * stands, the page's clock is paused; later steps let the clock run on in short steps only
 * (`runUntil`), since SvelteKit waits on a frame before it navigates and a paused clock would hold
 * every navigation.
 *
 * Not here: the model picker and the thread actions menu, which stand on the same layer as the
 * palette and the language menu. Each needs a chat session or the model tiers, which this stack's
 * rate limit makes unreliable within a run; they are measured in the shots of this change.
 */

const SMOKE_SECRET = process.env['SMOKE_HTTP_SECRET'] ?? 'smoke-test-http-secret-ephemeral';

async function authenticate(page: Page): Promise<void> {
	await page.goto('/login');
	const origin = new URL(page.url()).origin;
	await page.context().addCookies([{
		name: 'lynox_session',
		value: mintOwnerSessionCookie(SMOKE_SECRET),
		url: origin,
		httpOnly: true,
		secure: origin.startsWith('https'),
		sameSite: 'Lax',
	}]);
}

const TOAST = '[data-testid="toast-container"] > div';

/** Lets the paused clock run on in short steps until `done` holds: work that waits on a frame or a
 *  timer goes on, while the toast's own time barely moves. The clock goes on by at most `budgetMs`;
 *  real time is given more freely, for what the clock does not drive: the engine's answers, which
 *  can wait out its rate limit. */
async function runUntil(page: Page, done: () => Promise<boolean>, budgetMs = 2000): Promise<void> {
	let clock = 0;
	for (let real = 0; real < 70_000; real += 50) {
		if (await done()) return;
		if (clock < budgetMs) {
			await page.clock.runFor(100);
			clock += 100;
		}
		await page.waitForTimeout(50);
	}
	throw new Error(`not reached within ${budgetMs} ms on the clock and 70 s of real time`);
}

/** Client-side navigation inside the app, so the toast stays: SvelteKit takes over a link click.
 *  Waits, on the paused clock, until the page is at `lands` (where `href` forwards to, if it does). */
async function go(page: Page, href: string, lands = href): Promise<void> {
	await page.evaluate((h) => {
		const a = document.createElement('a');
		a.href = h;
		document.body.appendChild(a);
		a.click();
		a.remove();
	}, href);
	const there = (): Promise<boolean> => Promise.resolve(new URL(page.url()).pathname === lands);
	await runUntil(page, there);
}

/** Brings up a standing toast on /app/hub and pauses the clock; returns the toast's centre. */
async function withToast(page: Page): Promise<{ x: number; y: number }> {
	await page.route('**/api/health', async (route) => {
		const res = await politeFetch(route);
		const body = (await res.json()) as Record<string, unknown>;
		await route.fulfill({ response: res, json: { ...body, version: '0.0.0-another-build' } });
	});
	await page.goto('/app/hub');
	await expect(page.locator(TOAST).first()).toBeVisible();
	// A link must be taken over by the app, not loaded by the browser, so the toast stays.
	await page.waitForLoadState('networkidle');
	await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
	const box = await page.locator(TOAST).first().boundingBox();
	if (!box) throw new Error('toast has no box');
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Every item of an open menu is clicked, not the toast, and at least one lies on the toast's place. */
async function menuOverToast(page: Page, items: string, menu: string): Promise<void> {
	const found = page.locator(items);
	await runUntil(page, () => found.first().isVisible());
	let overToast = 0;
	for (const item of await found.all()) {
		const box = await item.boundingBox();
		if (!box) throw new Error('menu item has no box');
		const h = await hit(page, box.x + box.width / 2, box.y + box.height / 2, menu);
		if (h.toastCovers) overToast++;
		expect(h.onToast, 'the item is not under the toast').toBe(false);
		expect(h.inside, 'the click lands in the menu').toBe(true);
	}
	expect(overToast, 'at least one item lies on the toast\'s place').toBeGreaterThan(0);
}

/** A chat with one message in it: the engine has no key, so here the key counts as set and the run
 *  is refused; the message fails and stays, and the chat has a session. */
async function chatWithAMessage(page: Page): Promise<void> {
	await page.route('**/api/secrets/status', async (r) => {
		const res = await politeFetch(r);
		const body = res.ok() ? ((await res.json()) as { configured?: Record<string, boolean> }) : {};
		await r.fulfill({ status: 200, json: { ...body, configured: { ...(body.configured ?? {}), api_key: true } } });
	});
	await page.route('**/api/sessions/*/run', (r) => r.fulfill({ status: 503, json: { error: 'refused for the test' } }));
}

/** Sends a message from the chat, by the send button: on a narrow screen Enter is a new line. */
async function sendFromChat(page: Page): Promise<void> {
	await go(page, '/app');
	const field = page.locator('textarea').first();
	await runUntil(page, () => field.isEditable(), 3000);
	await field.fill('hello');
	await page.locator('button[aria-label="Send"], button[aria-label="Senden"]').last().click();
}

/** What a click on the toast's middle hits, the toast measured now: another toast that came up
 *  meanwhile stands first and moves it down. */
async function hitAtToast(page: Page): Promise<Hit> {
	const box = await page.locator(TOAST).first().boundingBox();
	if (!box) throw new Error('toast has no box');
	return hit(page, box.x + box.width / 2, box.y + box.height / 2, TOAST);
}

const PALETTE = 'input[role="combobox"]';
const ARTIFACT_TITLE = `Layer check ${Date.now()}`;

/** The engine's answer to a page's request, asked again after its rate limit as it says to: this
 *  file loads many app pages in a short time, and the engine allows 120 requests a minute. */
async function politeFetch(route: Route): Promise<APIResponse> {
	let res = await route.fetch();
	for (let i = 0; i < 3 && res.status() === 429; i++) {
		await new Promise((r) => setTimeout(r, 1000 * Math.min(60, Number(res.headers()['retry-after'] ?? '10'))));
		res = await route.fetch();
	}
	return res;
}

/** Sends a request again after the engine's rate limit, as it asks, up to three times. */
async function politely(send: () => Promise<APIResponse>): Promise<APIResponse> {
	let res = await send();
	for (let i = 0; i < 3 && res.status() === 429; i++) {
		await new Promise((r) => setTimeout(r, 1000 * Math.min(60, Number(res.headers()['retry-after'] ?? '10'))));
		res = await send();
	}
	return res;
}

/** Ctrl+K over an open modal: the palette does not open. */
async function paletteStaysShut(page: Page): Promise<void> {
	// The key must reach the app's own document, where the palette listens, or the palette stays
	// shut without the lock. A listener of the test's own, on the same document, sees whether it did.
	await page.evaluate(() => {
		const w = window as unknown as { ctrlKSeen?: boolean };
		w.ctrlKSeen = false;
		// Not `once`: the press sends a keydown for Control before the one for k.
		const listen = (e: KeyboardEvent): void => {
			if (!((e.ctrlKey || e.metaKey) && e.key === 'k')) return;
			w.ctrlKSeen = true;
			document.removeEventListener('keydown', listen);
		};
		document.addEventListener('keydown', listen);
	});
	await page.keyboard.press('Control+k');
	const seen = await page.evaluate(() => (window as unknown as { ctrlKSeen?: boolean }).ctrlKSeen === true);
	expect(seen, 'Ctrl+K reached the app document, where the palette listens').toBe(true);
	await page.clock.runFor(200);
	await expect(page.locator(PALETTE), 'no palette over the modal').toHaveCount(0);
}

interface Hit { toastCovers: boolean; onToast: boolean; inside: boolean }

/** What a click at (x, y) hits: the toast, or something inside `selector`. `toastCovers`: a toast's box still contains the point. */
function hit(page: Page, x: number, y: number, selector: string): Promise<Hit> {
	return page.evaluate(({ x, y, selector, toast }) => {
		const el = document.elementFromPoint(x, y);
		const toastCovers = [...document.querySelectorAll(toast)].some((t) => {
			const r = t.getBoundingClientRect();
			return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
		});
		return {
			toastCovers,
			onToast: !!el?.closest('[data-testid="toast-container"]'),
			inside: !!el && [...document.querySelectorAll(selector)].some((s) => s.contains(el)),
		};
	}, { x, y, selector, toast: TOAST });
}

for (const width of [1280, 390]) {
	test.describe(`a standing toast at ${width}px`, () => {
		// Waiting out the engine's rate limit for the artifact can take up to a minute.
		test.describe.configure({ timeout: 150_000 });
		test.beforeEach(async ({ page }, info) => {
			await page.setViewportSize({ width, height: width > 500 ? 900 : 844 });
			// The setup wizard (an engine without a key) and the vault checkpoint open on their own;
			// they stay closed here except in the tests about them.
			const keep = info.title.includes('setup wizard') ? 'setup' : info.title.includes('vault') ? 'vault' : '';
			await page.addInitScript((k) => {
				try {
					if (k !== 'setup') localStorage.setItem('lynox-setup-dismissed', '1');
					if (k !== 'vault') localStorage.setItem('lynox-vault-checkpoint', '1');
				} catch { /* no storage: nothing to keep closed */ }
			}, keep);
			await page.clock.install();
			await authenticate(page);
		});

		test('one toast container inside the app, one on a page outside it', async ({ page }) => {
			await withToast(page);
			expect(await page.locator('[data-testid="toast-container"]').count()).toBe(1);
			await page.context().clearCookies();
			await page.goto('/login');
			await expect(page).toHaveURL(/\/login/);
			expect(await page.locator('[data-testid="toast-container"]').count()).toBe(1);
		});

		test('the command palette stands above it', async ({ page }) => {
			const at = await withToast(page);
			await page.keyboard.press('Control+k');
			await page.clock.runFor(200);
			await expect(page.locator(PALETTE), 'control: with no modal open, the palette opens').toBeVisible();
			await expect(page.locator('div.fixed.max-w-lg')).toBeVisible();
			const h = await hit(page, at.x, at.y, 'button.fixed.inset-0[aria-label="Close"], div.fixed.max-w-lg');
			expect(h.toastCovers, 'the toast still stands there').toBe(true);
			expect(h.onToast, 'a click on its place does not hit the toast').toBe(false);
			expect(h.inside, 'it hits the palette or its backdrop').toBe(true);
		});

		test('the language menu stands above it', async ({ page }) => {
			await withToast(page);
			await page.locator('header button[aria-expanded]').filter({ hasText: /\b(DE|EN)\b/ }).first().click();
			await menuOverToast(page, 'header div.absolute button', 'header div.absolute');
		});

		test('it stands above an artifact shown full screen, and above the delete dialog', async ({ page }) => {
			// One artifact for the whole file, and the engine's rate limit waited out: the smoke suite
			// before this file has spent requests in the same minute.
			const title = ARTIFACT_TITLE;
			const known = await politely(() => page.request.get('/api/artifacts'));
			const listed = ((await known.json()) as { artifacts?: { title?: string }[] }).artifacts ?? [];
			if (!listed.some((a) => a.title === title)) {
				const res = await politely(() => page.request.post('/api/artifacts', { data: { title, content: '# Layer check', type: 'markdown' } }));
				expect(res.status()).toBe(201);
			}
			await withToast(page);
			await go(page, '/app/artifacts');
			const card = page.getByRole('heading', { name: title });
			await runUntil(page, () => card.isVisible(), 3000);
			await card.click();
			await expect(page.locator('div.fixed.inset-0[role="dialog"][aria-modal="true"]').last()).toBeVisible();
			let h = await hitAtToast(page);
			expect(h.toastCovers).toBe(true);
			expect(h.onToast, 'the toast over the full-screen preview').toBe(true);
			await paletteStaysShut(page);

			await page.getByRole('button', { name: /^←/ }).click();
			await page.locator('button[title="Delete"], button[title="Löschen"]').first().click();
			await expect(page.locator('div.fixed.inset-0[role="dialog"]')).toBeVisible();
			h = await hitAtToast(page);
			expect(h.toastCovers).toBe(true);
			expect(h.onToast, 'the toast over the delete dialog').toBe(true);
			await paletteStaysShut(page);
		});

		test('it stands above the setup wizard', async ({ page }) => {
			// The wizard opens on an engine without a key. This one has none; the answer is given here
			// all the same, so the engine's rate limit cannot keep the wizard shut.
			await page.route('**/api/secrets/status', async (r) => {
				const res = await politeFetch(r);
				const body = res.ok() ? ((await res.json()) as Record<string, unknown>) : {};
				const configured = { ...((body['configured'] as Record<string, boolean> | undefined) ?? {}), api_key: false };
				await r.fulfill({ status: 200, json: { ...body, configured } });
			});
			await withToast(page);
			const wizard = page.locator('div.fixed.inset-0.backdrop-blur-sm > [role="dialog"]');
			await runUntil(page, () => wizard.isVisible(), 3000);
			const h = await hitAtToast(page);
			expect(h.toastCovers).toBe(true);
			expect(h.onToast, 'the toast over the setup wizard').toBe(true);
			await paletteStaysShut(page);
		});

		test('it stands above the vault checkpoint', async ({ page }) => {
			// The checkpoint opens once a chat has a message and the introduction is done or skipped,
			// and shows the vault key. This engine has no key to run with, and a chat without one takes
			// no message, so here the key counts as set and the run is refused: the message fails and
			// stays. The introduction's state and the vault key are answered here too.
			await chatWithAMessage(page);
			await page.route('**/api/onboarding/status', (r) => r.fulfill({ json: { skipped: true } }));
			await page.route('**/api/vault/key**', (r) => r.fulfill({ json: { configured: true, key: 'smoke-vault-key-not-a-secret' } }));
			await withToast(page);
			await sendFromChat(page);
			const vault = page.locator('div.fixed.inset-0[role="dialog"][aria-modal="true"]');
			await runUntil(page, () => vault.isVisible(), 3000);
			const h = await hitAtToast(page);
			expect(h.toastCovers).toBe(true);
			expect(h.onToast, 'the toast over the vault checkpoint').toBe(true);
			await paletteStaysShut(page);
		});

		test('it stands above a z-50 dialog, which the palette does not open over either', async ({ page }) => {
			await withToast(page);
			await go(page, '/app/inbox');
			const help = page.locator('[role="dialog"][aria-labelledby="shortcuts-help-title"]');
			await runUntil(page, async () => {
				if (await help.isVisible()) return true;
				await page.keyboard.press('?');
				return false;
			});
			const h = await hitAtToast(page);
			expect(h.toastCovers).toBe(true);
			expect(h.onToast, 'the toast over the shortcuts dialog').toBe(true);
			await paletteStaysShut(page);
		});

		test('control: it stands above the status panel, as before', async ({ page }) => {
			await withToast(page);
			await page.locator('button[aria-label*="Engine"]').filter({ visible: true }).first().click();
			await expect(page.locator('button.fixed.inset-0[aria-label="Close"]')).toBeVisible();
			const h = await hitAtToast(page);
			expect(h.toastCovers).toBe(true);
			expect(h.onToast, 'the toast over the status panel').toBe(true);
		});
	});
}
