/**
 * Pure helpers for the pipeline-status-v2 layers (PRD pro #93).
 *
 * Kept as plain TS so they can be unit-tested without a Svelte runtime —
 * the .svelte.ts store is a thin wrapper around these.
 */

import type {
	PendingPromptHead,
	PermissionPrompt,
	PromptKind,
	TabsPrompt,
	MailConnectPromptView,
} from '../stores/chat.svelte.js';
import type { PromptOrigin } from './prompt-origin.js';

/**
 * Collapse the legacy pendingX vars into the unified head shape the
 * PromptAnchor renders. Priority: mail > secret > permission > tabs. Mail and
 * secret take precedence because both collect credentials — blocking them with
 * a permission UI would risk leaking the credential-prompt context.
 */
export function selectPendingPromptHead(
	pendingPermission: PermissionPrompt | null,
	pendingTabsPrompt: TabsPrompt | null,
	pendingSecretPrompt:
		| { name: string; prompt: string; keyType?: string; promptId?: string; origin?: PromptOrigin }
		| null,
	pendingMailConnect?: MailConnectPromptView | null,
): PendingPromptHead | null {
	if (pendingMailConnect) {
		return {
			kind: 'mail',
			question: pendingMailConnect.address,
			promptId: pendingMailConnect.promptId,
			origin: pendingMailConnect.origin,
		};
	}
	if (pendingSecretPrompt) {
		return {
			kind: 'secret',
			question: pendingSecretPrompt.prompt,
			promptId: pendingSecretPrompt.promptId,
			origin: pendingSecretPrompt.origin,
		};
	}
	if (pendingPermission) {
		return {
			kind: 'permission',
			question: pendingPermission.question,
			...(pendingPermission.segments ? { segments: pendingPermission.segments } : {}),
			promptId: pendingPermission.promptId,
			options: pendingPermission.options,
			origin: pendingPermission.origin,
		};
	}
	if (pendingTabsPrompt) {
		const head = pendingTabsPrompt.questions[0];
		return {
			kind: 'tabs',
			question: head?.question ?? '',
			promptId: pendingTabsPrompt.promptId,
			options: head?.options,
			origin: pendingTabsPrompt.origin,
		};
	}
	return null;
}

/**
 * Render the run-duration text for the prompt anchor. Returns null when
 * the run has no recorded start. Sub-minute → seconds, else minutes.
 *
 * The localized prefix ("Run läuft seit …") is composed in the component;
 * this helper is locale-free so tests stay deterministic.
 */
export function formatRunElapsed(
	startedAt: number | null,
	nowMs: number,
): { unit: 'seconds' | 'minutes'; value: number } | null {
	if (startedAt === null) return null;
	const seconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
	if (seconds < 60) return { unit: 'seconds', value: seconds };
	return { unit: 'minutes', value: Math.floor(seconds / 60) };
}

/**
 * `prefers-reduced-motion` query — extracted so PromptAnchor's
 * scrollIntoView can be unit-tested without spinning up a real browser.
 */
export function prefersReducedMotion(win: { matchMedia?: (q: string) => MediaQueryList } | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
	if (!win?.matchMedia) return false;
	return win.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** ScrollBehavior the components should use given the current motion preference. */
export function scrollBehaviorForMotion(reduced: boolean): ScrollBehavior {
	return reduced ? 'auto' : 'smooth';
}

/**
 * True when a pipeline still has a step pending or running.
 *
 * Defensive against malformed PERSISTED shapes: a pre-1.18 workflow thread
 * restored from localStorage can carry a `pipeline` whose `steps` is missing
 * or not an array (its shape predates the current `PipelineInfo`). Calling
 * `.some()` on a non-array there throws inside the `pipelineRunning` $derived
 * and takes the whole ChatView render down — the "can't open an old workflow
 * thread" crash. We guard the array before iterating, and tolerate a
 * null/garbage step entry, so an old shape simply reads as "not running"
 * instead of crashing. The param is intentionally loose (not `PipelineInfo`)
 * because the danger is exactly the data that violates that type at runtime.
 */
export function isPipelineRunning(
	pipeline: { steps?: ReadonlyArray<{ status?: string } | null> } | null | undefined,
): boolean {
	if (!pipeline || !Array.isArray(pipeline.steps)) return false;
	return pipeline.steps.some((s) => s?.status === 'pending' || s?.status === 'running');
}

/**
 * Resolve the inline prompt form to scroll to. Permission and secret prompts
 * can be visible simultaneously (independent SSE events / state vars), so
 * the bare `[data-pending-prompt]` first-match would race the kind that
 * `selectPendingPromptHead` prioritises (secret > permission > tabs).
 * PromptAnchor's [Antworten] jump uses this so the scroll target matches.
 *
 * Looked up only inside the chat's prompt stack (`[data-chat-stack]`), never in the whole page: a chat
 * message is rendered markdown that keeps `data-*` attributes, so a message could carry an element
 * that matches the selector and would come first in the document — taking the jump, and the bar's
 * reading of whether the question is on screen. No stack, no form.
 */
export function findPromptFormByKind(
	doc: Document | undefined,
	kind: PromptKind | null,
): HTMLElement | null {
	const stack = doc?.querySelector<HTMLElement>('[data-chat-stack]');
	if (!stack) return null;
	if (kind) {
		const el = stack.querySelector<HTMLElement>(`[data-pending-prompt][data-prompt-kind="${kind}"]`);
		if (el) return el;
	}
	return stack.querySelector<HTMLElement>('[data-pending-prompt]');
}

/**
 * Where the question opens inside its form: the element marked `data-prompt-question`, else the form's
 * own top. The form starts with padding and, for a workflow's question, a line naming the workflow —
 * neither says what is asked.
 */
export function promptQuestionElement(form: HTMLElement): HTMLElement {
	return form.querySelector<HTMLElement>('[data-prompt-question]') ?? form;
}

/**
 * How much of the inline question's top must be on screen for it to count as seen: about its first
 * line. The question text opens the card; below it come the value block and the buttons.
 */
export const PROMPT_FORM_SEEN_PX = 48;

/** What the anchor bar knows about the inline question it points to. */
export type PromptFormSight =
	/** This browser cannot be watched (no layout APIs): the bar shows, as it always did. */
	| { kind: 'unobservable' }
	/** The question's form is not in the page: nothing to point to beside the bar itself. */
	| { kind: 'absent' }
	/** Measured: whether the question's opening line is on screen. */
	| { kind: 'seen'; inView: boolean };

/**
 * Whether the opening line of the question is on screen: the card's top lies inside the visible part
 * of the area that scrolls it (`viewTop`..`viewBottom`, already cut to the window), with room for a
 * line below it — or the whole card when it is shorter than a line. A card whose top has scrolled
 * away does not count, even when its buttons still show: the user would see the buttons and not what
 * they answer.
 */
export function promptFormInView(card: { top: number; bottom: number }, viewTop: number, viewBottom: number): boolean {
	if (viewBottom <= viewTop) return false;
	const line = Math.min(PROMPT_FORM_SEEN_PX, card.bottom - card.top);
	return card.top >= viewTop - 1 && card.top + line <= viewBottom + 1;
}

/**
 * Whether the anchor bar shows. It is a locator for a question that is off screen; while the question
 * is on screen the bar would only say the same text a second time. Where the bar cannot know (no
 * layout APIs, no form found), it shows — a question nobody finds is worse than one shown twice.
 */
export function promptAnchorShown(sight: PromptFormSight): boolean {
	switch (sight.kind) {
		case 'unobservable':
		case 'absent':
			return true;
		case 'seen':
			return !sight.inView;
	}
}
