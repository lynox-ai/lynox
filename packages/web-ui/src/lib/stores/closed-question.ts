import { isConsentKind, type ConsentKind } from '../contract/prompt.js';
// === An answer that reached a closed question (UX-064, UX-068, ux U-113) ===
//
// The server answers such an answer with 410 and, where it knows, why the question was closed
// (`code`). The page says that reason, what to do instead, and — where writing the answer again
// helps — puts the lost answer back into an empty message field.

/** Why the server closed a question (core `PromptClosedReason`). */
export type ClosedCode =
	| 'process_restarted'
	| 'timed_out'
	| 'run_stopped'
	| 'run_taken_over'
	| 'thread_deleted'
	| 'mandate_ended'
	| 'plan_paused'
	| 'plan_taken_over'
	| 'plan_ended'
	| 'run_lost_scheduled'
	| 'run_lost_one_shot'
	| 'superseded';

/** Every code, as a record so the compiler asks for each new one. */
export const CODES: Readonly<Record<ClosedCode, true>> = {
	process_restarted: true, timed_out: true, run_stopped: true, run_taken_over: true, thread_deleted: true,
	mandate_ended: true, plan_paused: true, plan_taken_over: true, plan_ended: true,
	run_lost_scheduled: true, run_lost_one_shot: true, superseded: true,
};

/** The code of a 410 body, or null for a closed question the server gave no reason for. */
export function closedCodeOf(code: unknown): ClosedCode | null {
	return typeof code === 'string' && Object.hasOwn(CODES, code) ? (code as ClosedCode) : null;
}

/** Who reads the sentence: the way out differs where only the owner can act. */
export type ClosedReader = 'owner' | 'mandate';

/** The i18n key of the sentence for `code` (null: no reason given). */
export function closedSentenceKey(code: ClosedCode | null, reader: ClosedReader): string {
	switch (code) {
		case null: return 'chat.prompt_expired';
		case 'process_restarted': return 'chat.prompt_closed_restart';
		case 'mandate_ended': return `chat.prompt_closed.mandate_ended.${reader}`;
		case 'plan_paused': return `chat.prompt_closed.plan_paused.${reader}`;
		case 'plan_taken_over': return `chat.prompt_closed.plan_taken_over.${reader}`;
		case 'run_lost_scheduled': return `chat.prompt_closed.run_lost_scheduled.${reader}`;
		case 'run_lost_one_shot': return `chat.prompt_closed.run_lost_one_shot.${reader}`;
		default: return `chat.prompt_closed.${code}`;
	}
}

/**
 * Whether the lost answer goes back into the message field. Not where writing it again in this
 * chat is no way out: the chat is gone, a newer question waits for the answer, only the owner
 * can go on (an ended access, a paused plan), or the way on is in the plan's triggers (a lost run).
 */
export function closedDraftAllowed(code: ClosedCode | null, reader: ClosedReader): boolean {
	switch (code) {
		case 'thread_deleted':
		case 'superseded':
		case 'plan_paused':
		case 'run_lost_scheduled':
		case 'run_lost_one_shot':
			return false;
		case 'mandate_ended':
		case 'plan_taken_over':
			return reader === 'owner';
		default:
			return true;
	}
}

/**
 * Whether the question is one of the engine's own confirmations: its answer is a click on the
 * card, and the word typed into the chat would approve nothing. Read from the engine's marker
 * alone, never from the option texts — a question the model writes may offer "Allow" and
 * "Deny" too, and is still an ordinary question.
 */
export function isConsentCard(consent: unknown): consent is ConsentKind {
	return isConsentKind(consent);
}

/**
 * The lost answer as text for the message field, or null when there is none to give back: a
 * question skipped (`__dismissed__`) or left empty. A multi-select answer travels as a JSON array
 * of the chosen labels; it comes back as those labels.
 */
export function draftOfAnswer(answer: string): string | null {
	if (answer === '__dismissed__') return null;
	let text = answer;
	if (answer.startsWith('[')) {
		try {
			const parsed: unknown = JSON.parse(answer);
			if (Array.isArray(parsed) && parsed.every((p): p is string => typeof p === 'string')) text = parsed.join(', ');
		} catch { /* not a list: the answer as typed */ }
	}
	return text.trim() === '' ? null : text;
}
