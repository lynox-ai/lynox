import { t, tf } from '../i18n.svelte.js';
import { pausedWhoText } from './plan-takeover.js';
import { handTestWaitText, testerOf } from './hand-test-wait.js';

/** What the view knows about the plan's row when Run now is refused with a 409. */
export interface RunNowRow {
	/** The names the row shows for a paused plan. */
	pausedWho: readonly string[] | undefined;
	/** The row offers "Stop run" right now. */
	stoppable: boolean;
	/** The reader is the owner, who confirms plans; anyone else is told who does. */
	ownerActs: boolean;
	/** A bulk run's trigger: approved in the run's preview, the row has no confirm button for it. */
	bulk: boolean;
}

/**
 * The 409 codes of `POST /api/triggers/:id/run` that have a line of their own below. A test
 * binds this list to the codes the route sends: a code the route adds must land here or on
 * `RUN_NOW_409_FALLBACK`, or the test fails.
 */
export const RUN_NOW_409_LINES = ['already_running', 'awaiting_answer', 'awaiting_hand_test', 'paused', 'awaits_owner_stamp', 'runs_on_events', 'provider_switch_held'] as const;

/** Codes the route sends that are left on the neutral line on purpose. None today. */
export const RUN_NOW_409_FALLBACK: readonly string[] = [];

/**
 * Run now's toast for a 409. Each code the route sends has its own line; any other code, or
 * none, gets a line that claims nothing about why. "Already running" only for the run that is.
 */
export function runNowRefusalText(body: unknown, row: RunNowRow): string {
	const code = body !== null && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
	switch (code) {
		case 'already_running':
			return t('triggers.run_already');
		case 'awaiting_answer':
			return t('triggers.run_awaiting_answer');
		case 'awaiting_hand_test':
			return handTestWaitText(testerOf(body), row.stoppable);
		case 'paused': {
			const who = pausedWhoText(row.pausedWho);
			return who !== '' ? tf('triggers.run_paused', { who }) : t('triggers.run_paused_anon');
		}
		case 'awaits_owner_stamp':
			// The owner confirms it with the row's own button, or a bulk run's trigger in the run's
			// preview; anyone else is told who confirms.
			if (!row.ownerActs) return t('triggers.confirm_owner_only_notice');
			return row.bulk ? t('triggers.awaiting_hint_bulk') : tf('triggers.run_awaits_stamp', { button: t('triggers.confirm') });
		case 'runs_on_events':
			return t('triggers.run_on_events');
		case 'provider_switch_held':
			// Held until the owner decides on the switch to Anthropic: the owner reads where to decide,
			// anyone else that the owner decides first.
			return row.ownerActs ? t('triggers.run_provider_switch_held') : t('llm.provider_switch.member');
		default:
			return t('triggers.run_not_started');
	}
}
