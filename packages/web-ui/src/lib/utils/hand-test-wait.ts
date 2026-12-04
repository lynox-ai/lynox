import { t, tf } from '../i18n.svelte.js';
import { pausedWhoText } from './plan-takeover.js';

/**
 * Run now's toast when the plan waits for an answer from a test run another person started by
 * hand (the route's `awaiting_hand_test`). Only that person can answer it, so the toast says
 * whose answer the start waits for instead of asking the owner to answer. `tester` is the
 * address the route sends, the grant's address and still untrusted text: shown with its hidden
 * characters printed and its whitespace folded, like every name in this toast. `canStop`: the
 * plan's row offers "Stop run" right now; only then does the toast point to it.
 */
export function handTestWaitText(tester: string | undefined, canStop: boolean): string {
	const who = pausedWhoText(tester !== undefined ? [tester] : undefined);
	const wait = who !== '' ? tf('triggers.run_awaiting_hand_test', { who }) : t('triggers.run_awaiting_hand_test_anon');
	// The button's own label, so the sentence names the button the row shows.
	return canStop ? `${wait} ${tf('triggers.run_awaiting_hand_test_stop', { button: t('triggers.stop_run') })}` : wait;
}

/** The `tester` field of a refusal body, when it is a string. */
export function testerOf(body: unknown): string | undefined {
	if (body === null || typeof body !== 'object') return undefined;
	const tester = (body as { tester?: unknown }).tester;
	return typeof tester === 'string' ? tester : undefined;
}
