import { consentAnswer, type ConsentKind } from '../contract/prompt.js';

/**
 * What an answered question above the next one says it decided: a state in the chat's words, not
 * the label of the button that sent it. Only an answer the engine reads as one of a confirmation's
 * keys has a state, and a skip (`__dismissed__`) has one for any question. Any other answer (a
 * question the model wrote, typed text, an adjust to a plan) has none and is shown as given.
 */
export type AnsweredState = 'allowed' | 'allowed-in-chat' | 'denied' | 'deep-allowed' | 'balanced' | 'as-text' | 'as-formulas' | 'skipped';

/** The words of each state (`i18n.svelte.ts`). */
export const ANSWERED_STATE_KEY: Readonly<Record<AnsweredState, string>> = {
	allowed: 'chat.answered_allowed',
	'allowed-in-chat': 'chat.answered_allowed_in_chat',
	denied: 'chat.answered_denied',
	'deep-allowed': 'chat.answered_deep_allowed',
	balanced: 'chat.answered_run_balanced',
	'as-text': 'chat.answered_as_text',
	'as-formulas': 'chat.answered_as_formulas',
	skipped: 'chat.skipped',
};

/** A state that was decided: every state but a skip. */
export type RunningState = Exclude<AnsweredState, 'skipped'>;

/** The acknowledgement between a click and the run's next output: the same state as the bar,
 *  with what the run does next, so the two never say different things. */
export const ANSWERED_RUNNING_KEY: Readonly<Record<RunningState, string>> = {
	allowed: 'chat.permission_running', 'allowed-in-chat': 'chat.running_allowed_in_chat', denied: 'chat.permission_denied_running',
	'deep-allowed': 'chat.running_deep_allowed', balanced: 'chat.running_balanced',
	'as-text': 'chat.running_as_text', 'as-formulas': 'chat.running_as_formulas',
};

/** The key a skip sends for any question. */
export const DISMISSED_ANSWER = '__dismissed__';

export function answeredState(consent: ConsentKind | undefined, answer: string): AnsweredState | undefined {
	if (answer === DISMISSED_ANSWER) return 'skipped';
	if (consent === undefined) return undefined;
	const key = consentAnswer(consent, answer);
	switch (key) {
		case undefined:
		// An adjust asks what to change and the run goes on: it decided nothing yet.
		case 'adjust':
			return undefined;
		// A refusal by any name: nothing was done, because the person said no.
		case 'deny':
		case 'cancel':
			return 'denied';
		// The two answers to a deep run go on differently, so each names its tier.
		case 'deep':
			return 'deep-allowed';
		case 'balanced':
			return 'balanced';
		// Writing as text allows no formula, so it is no "allowed".
		case 'as-text':
			return 'as-text';
		case 'as-formulas':
			return 'as-formulas';
		// A yes for further reads of the host in this chat says so: it holds past this one read.
		case 'allow-host':
			return 'allowed-in-chat';
		default:
			return 'allowed';
	}
}
