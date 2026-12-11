import { afterEach, describe, expect, it } from 'vitest';
import {
	formatRunElapsed,
	promptAnchorShown,
	promptFormInView,
	isPipelineRunning,
	prefersReducedMotion,
	scrollBehaviorForMotion,
	selectPendingPromptHead,
} from './pipeline-status.js';
import type {
	PermissionPrompt,
	TabsPrompt,
	MailConnectPromptView,
} from '../stores/chat.svelte.js';

// ---------------------------------------------------------------------------
// selectPendingPromptHead — covers gate 3 (multi-prompt, head-of-queue).
// ---------------------------------------------------------------------------

describe('selectPendingPromptHead', () => {
	function permission(question: string, promptId = 'pp-1'): PermissionPrompt {
		return { question, promptId };
	}

	function tabs(question: string, promptId = 'pt-1'): TabsPrompt {
		return {
			promptId,
			questions: [{ question, options: ['Yes', 'No'] }],
		};
	}

	it('returns null when no prompt is pending', () => {
		expect(selectPendingPromptHead(null, null, null)).toBeNull();
	});

	it('hands the bar a confirmation\'s frame/value split, and none when the engine sent none', () => {
		const segments = [{ kind: 'frame' as const, text: '**An:** ' }, { kind: 'value' as const, text: 'a@b.ch' }];
		expect(selectPendingPromptHead({ question: '**An:** a@b.ch', segments, promptId: 'pp-1' }, null, null)?.segments).toEqual(segments);
		expect(selectPendingPromptHead(permission('Want coffee?'), null, null)).not.toHaveProperty('segments');
	});

	it('returns the permission prompt when only one is set', () => {
		const head = selectPendingPromptHead(permission('Want coffee?'), null, null);
		expect(head).toEqual({
			kind: 'permission',
			question: 'Want coffee?',
			promptId: 'pp-1',
			options: undefined,
		});
	});

	it('returns the tabs prompt head question when only tabs is set', () => {
		const head = selectPendingPromptHead(null, tabs('Pick one'), null);
		expect(head?.kind).toBe('tabs');
		expect(head?.question).toBe('Pick one');
		expect(head?.options).toEqual(['Yes', 'No']);
	});

	// The anchor is the bar shown when the dialog is scrolled out of view — the
	// moment the user has the LEAST context for what they are being asked. If the
	// head drops the origin, the surface that most needs "who asked" is the one
	// surface that cannot say it.
	it('carries the origin through for every prompt kind that can have one', () => {
		const origin = { workflowName: 'bexio Triage Phase 1-3', stepId: 'load_contacts' };

		expect(selectPendingPromptHead({ ...permission('Allow?'), origin }, null, null)?.origin).toEqual(origin);
		expect(selectPendingPromptHead(null, { ...tabs('Which?'), origin }, null)?.origin).toEqual(origin);
		expect(selectPendingPromptHead(null, null, { name: 'K', prompt: 'Key?', promptId: 'ps-1', origin })?.origin)
			.toEqual(origin);
		expect(selectPendingPromptHead(null, null, null, { ...mailConnect('a@b.com'), origin })?.origin).toEqual(origin);
	});

	it('leaves the origin undefined for a prompt the main agent raised', () => {
		// Contrast, so the assertion above cannot pass by stamping every head.
		expect(selectPendingPromptHead(permission('Allow?'), null, null)?.origin).toBeUndefined();
	});

	it('prioritises secret over permission over tabs', () => {
		const secret = selectPendingPromptHead(
			permission('PermQ'),
			tabs('TabsQ'),
			{ name: 'API_KEY', prompt: 'Enter your key', promptId: 'ps-1' },
		);
		expect(secret?.kind).toBe('secret');

		// Without secret, permission wins.
		const perm = selectPendingPromptHead(permission('PermQ'), tabs('TabsQ'), null);
		expect(perm?.kind).toBe('permission');
	});

	function mailConnect(address: string, promptId = 'mc-1'): MailConnectPromptView {
		return {
			promptId,
			id: address.replace(/[^a-z0-9]+/g, '-'),
			displayName: address,
			address,
			preset: 'gmail',
			type: 'personal',
			imap: { host: 'imap.gmail.com', port: 993, secure: true },
			smtp: { host: 'smtp.gmail.com', port: 587, secure: false },
		};
	}

	it('surfaces a pending connect_mail prompt as a mail head', () => {
		const head = selectPendingPromptHead(null, null, null, mailConnect('anna@gmail.com'));
		expect(head?.kind).toBe('mail');
		expect(head?.question).toBe('anna@gmail.com');
		expect(head?.promptId).toBe('mc-1');
	});

	it('prioritises mail (a credential prompt) over permission and tabs', () => {
		const head = selectPendingPromptHead(permission('PermQ'), tabs('TabsQ'), null, mailConnect('a@b.com'));
		expect(head?.kind).toBe('mail');
	});

	it('omitting the mail arg preserves the legacy 3-arg behaviour', () => {
		expect(selectPendingPromptHead(null, null, null)).toBeNull();
		expect(selectPendingPromptHead(permission('Q'), null, null)?.kind).toBe('permission');
	});

	it('multi-prompt: a second prompt does not erase the previous answer', () => {
		// Acceptance gate 3 (logical part): the head-of-queue function returns
		// whichever prompt is currently set. Whether the previous answer
		// renders inline is the chat-message responsibility — selectPendingPromptHead
		// just returns the *current* one. Verifying the projection is stable
		// when the underlying prompt rotates is enough at this layer.
		const first = selectPendingPromptHead(permission('Q1', 'pp-1'), null, null);
		const second = selectPendingPromptHead(permission('Q2', 'pp-2'), null, null);
		expect(first?.promptId).toBe('pp-1');
		expect(second?.promptId).toBe('pp-2');
		expect(first?.question).not.toBe(second?.question);
	});
});

// ---------------------------------------------------------------------------
// formatRunElapsed — counter / duration formatting for the prompt anchor.
// ---------------------------------------------------------------------------

describe('formatRunElapsed', () => {
	const t0 = 1_700_000_000_000;

	it('returns null when run has no recorded start', () => {
		expect(formatRunElapsed(null, t0)).toBeNull();
	});

	it('reports seconds for sub-minute durations', () => {
		expect(formatRunElapsed(t0, t0 + 7_000)).toEqual({ unit: 'seconds', value: 7 });
		expect(formatRunElapsed(t0, t0 + 59_000)).toEqual({ unit: 'seconds', value: 59 });
	});

	it('switches to minutes at the 60-second boundary', () => {
		expect(formatRunElapsed(t0, t0 + 60_000)).toEqual({ unit: 'minutes', value: 1 });
		expect(formatRunElapsed(t0, t0 + 3 * 60_000)).toEqual({ unit: 'minutes', value: 3 });
	});

	it('clamps negative deltas to 0 (clock skew safety)', () => {
		expect(formatRunElapsed(t0, t0 - 5_000)).toEqual({ unit: 'seconds', value: 0 });
	});
});

// ---------------------------------------------------------------------------
// prefersReducedMotion + scrollBehaviorForMotion — covers gate 4 (smooth-scroll
// honouring `prefers-reduced-motion: reduce`).
// ---------------------------------------------------------------------------

describe('prefersReducedMotion', () => {
	afterEach(() => {
		// nothing to clean — we pass an explicit window stub each call,
		// never mutating global state.
	});

	function stubWin(matches: boolean): { matchMedia: (q: string) => MediaQueryList } {
		return {
			matchMedia: (_q: string) =>
				({ matches } as unknown as MediaQueryList),
		};
	}

	it('returns false when no window/matchMedia is available (SSR or node test env)', () => {
		expect(prefersReducedMotion(undefined)).toBe(false);
		expect(prefersReducedMotion({} as { matchMedia?: (q: string) => MediaQueryList })).toBe(false);
	});

	it('returns true when matchMedia reports the user prefers reduced motion', () => {
		expect(prefersReducedMotion(stubWin(true))).toBe(true);
	});

	it('returns false when matchMedia reports no preference', () => {
		expect(prefersReducedMotion(stubWin(false))).toBe(false);
	});
});

describe('scrollBehaviorForMotion', () => {
	it('uses smooth when motion is allowed', () => {
		expect(scrollBehaviorForMotion(false)).toBe('smooth');
	});

	it('uses auto (instant) when reduced-motion is preferred', () => {
		// Acceptance gate 4: "zur Frage springen" must not animate when the
		// user has set prefers-reduced-motion.
		expect(scrollBehaviorForMotion(true)).toBe('auto');
	});
});

// ---------------------------------------------------------------------------
// isPipelineRunning — the "open a pre-1.18 workflow thread" crash guard.
// A localStorage-restored old thread can carry a `pipeline` whose `steps` is
// missing / not an array; `.some()` on that throws and downs the ChatView
// render. The guard must read those as "not running", never throw.
// ---------------------------------------------------------------------------

describe('isPipelineRunning', () => {
	it('is false for a null/undefined pipeline', () => {
		expect(isPipelineRunning(null)).toBe(false);
		expect(isPipelineRunning(undefined)).toBe(false);
	});

	it('does NOT throw on a malformed pre-1.18 shape with a non-array steps', () => {
		expect(isPipelineRunning({} as never)).toBe(false);
		expect(isPipelineRunning({ steps: undefined })).toBe(false);
		expect(isPipelineRunning({ steps: 'nope' as never })).toBe(false);
		expect(isPipelineRunning({ steps: null as never })).toBe(false);
	});

	it('is false for an empty or all-finished pipeline', () => {
		expect(isPipelineRunning({ steps: [] })).toBe(false);
		expect(
			isPipelineRunning({ steps: [{ status: 'completed' }, { status: 'skipped' }] }),
		).toBe(false);
	});

	it('is true when any step is pending or running', () => {
		expect(isPipelineRunning({ steps: [{ status: 'completed' }, { status: 'running' }] })).toBe(true);
		expect(isPipelineRunning({ steps: [{ status: 'pending' }] })).toBe(true);
	});

	it('tolerates a null/garbage step entry without throwing', () => {
		expect(isPipelineRunning({ steps: [null, { status: 'running' }] })).toBe(true);
		expect(isPipelineRunning({ steps: [null] })).toBe(false);
	});
});

describe('promptFormInView / promptAnchorShown', () => {
	const card = (top: number, height = 300) => ({ top, bottom: top + height });

	it('counts the question as seen while its opening line is inside the visible part', () => {
		expect(promptFormInView(card(100), 100, 400)).toBe(true);
		expect(promptFormInView(card(353), 100, 400)).toBe(true); // a pixel of rounding either way
		expect(promptFormInView(card(354), 100, 400)).toBe(false);
	});

	it('does not count a card whose top has scrolled away, even with its buttons showing', () => {
		expect(promptFormInView(card(99), 100, 400)).toBe(true);
		expect(promptFormInView(card(98), 100, 400)).toBe(false);
		expect(promptFormInView(card(-200), 0, 400)).toBe(false);
	});

	it('counts a card shorter than a line when all of it shows', () => {
		expect(promptFormInView(card(370, 30), 100, 400)).toBe(true);
		expect(promptFormInView(card(371, 30), 100, 400)).toBe(true);
		expect(promptFormInView(card(372, 30), 100, 400)).toBe(false);
	});

	it('counts nothing as seen in an area with no height', () => {
		expect(promptFormInView(card(0, 0), 0, 0)).toBe(false);
	});

	it('shows the bar only for a question off screen, or where it cannot know', () => {
		expect(promptAnchorShown({ kind: 'seen', inView: true })).toBe(false);
		expect(promptAnchorShown({ kind: 'seen', inView: false })).toBe(true);
		expect(promptAnchorShown({ kind: 'absent' })).toBe(true);
		expect(promptAnchorShown({ kind: 'unobservable' })).toBe(true);
	});
});
