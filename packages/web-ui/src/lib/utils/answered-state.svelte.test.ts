import { describe, it, expect } from 'vitest';
import { CONSENT_KEYS, type ConsentKind } from '../contract/prompt.js';
import { ANSWERED_RUNNING_KEY, ANSWERED_STATE_KEY, DISMISSED_ANSWER, answeredState } from './answered-state.js';
import { setLocale, t } from '../i18n.svelte.js';

// Every key of every confirmation, with the state its answered bar says. A key added to a kind
// without a line here fails the completeness test below, so its state is decided, not defaulted.
const EXPECTED: Record<ConsentKind, Record<string, string | undefined>> = {
	guard: { allow: 'allowed', deny: 'denied' },
	'guard-read': { allow: 'allowed', 'allow-host': 'allowed-in-chat', deny: 'denied' },
	// The door treated like other writes from now on is the settings' to show; the answer allowed this write.
	'guard-door': { allow: 'allowed', 'allow-door': 'allowed', deny: 'denied' },
	deep: { deep: 'deep-allowed', balanced: 'balanced', cancel: 'denied' },
	send: { send: 'allowed', cancel: 'denied' },
	google: { confirm: 'allowed', cancel: 'denied' },
	merge: { merge: 'allowed', cancel: 'denied' },
	apply: { apply: 'allowed', cancel: 'denied' },
	retire: { retire: 'allowed', cancel: 'denied' },
	plan: { proceed: 'allowed', adjust: undefined, cancel: 'denied' },
	formula: { 'as-text': 'as-text', 'as-formulas': 'as-formulas', cancel: 'denied' },
	'formula-text': { 'as-text': 'as-text', cancel: 'denied' },
};

describe('the state an answered question shows', () => {
	it('names every key of every confirmation', () => {
		for (const [kind, keys] of Object.entries(CONSENT_KEYS)) {
			expect(Object.keys(EXPECTED[kind as ConsentKind]).sort(), kind).toEqual([...keys].sort());
		}
	});

	for (const [kind, keys] of Object.entries(EXPECTED)) {
		for (const [key, state] of Object.entries(keys)) {
			it(`${kind} ${key}: ${state ?? 'no state, the answer as given'}`, () => {
				expect(answeredState(kind as ConsentKind, key)).toBe(state);
			});
		}
	}

	it('a skip has a state for any question, a confirmation or not', () => {
		expect(answeredState(undefined, DISMISSED_ANSWER)).toBe('skipped');
		expect(answeredState('guard', DISMISSED_ANSWER)).toBe('skipped');
	});

	it('an answer that is no key has none: a question the model wrote, typed text, another kind\'s key', () => {
		expect(answeredState(undefined, 'allow')).toBeUndefined();
		expect(answeredState('plan', 'Bitte erst morgen')).toBeUndefined();
		expect(answeredState('guard', 'cancel')).toBeUndefined();
	});

	it('every state but a skip has its acknowledgement in German and English', () => {
		const words = { de: {} as Record<string, string>, en: {} as Record<string, string> };
		for (const locale of ['de', 'en'] as const) {
			setLocale(locale);
			for (const [state, key] of Object.entries(ANSWERED_RUNNING_KEY)) words[locale][state] = t(key);
		}
		expect(words).toEqual({
			de: { allowed: 'Erlaubt — wird ausgeführt…', 'allowed-in-chat': 'Für dieses Gespräch erlaubt — wird ausgeführt…', denied: 'Abgelehnt — wird beendet…', 'deep-allowed': 'Stufe Tief erlaubt — wird ausgeführt…', balanced: 'Mit Ausgewogen — wird ausgeführt…', 'as-text': 'Als Text — wird ausgeführt…', 'as-formulas': 'Als Formeln — wird ausgeführt…' },
			en: { allowed: 'Allowed — running…', 'allowed-in-chat': 'Allowed for this chat — running…', denied: 'Denied — finishing up…', 'deep-allowed': 'Deep allowed — running…', balanced: 'On Balanced — running…', 'as-text': 'As text — running…', 'as-formulas': 'As formulas — running…' },
		});
	});

	it('every state has its words in German and English', () => {
		const words = { de: {} as Record<string, string>, en: {} as Record<string, string> };
		for (const locale of ['de', 'en'] as const) {
			setLocale(locale);
			for (const [state, key] of Object.entries(ANSWERED_STATE_KEY)) words[locale][state] = t(key);
		}
		expect(words).toEqual({
			de: { allowed: 'Erlaubt', 'allowed-in-chat': 'Für dieses Gespräch erlaubt', denied: 'Abgelehnt', 'deep-allowed': 'Stufe Tief erlaubt', balanced: 'Mit Ausgewogen weiter', 'as-text': 'Als Text', 'as-formulas': 'Als Formeln', skipped: 'Übersprungen' },
			en: { allowed: 'Allowed', 'allowed-in-chat': 'Allowed for this chat', denied: 'Denied', 'deep-allowed': 'Deep allowed', balanced: 'Continued on Balanced', 'as-text': 'As text', 'as-formulas': 'As formulas', skipped: 'Skipped' },
		});
	});
});
