import { describe, it, expect, afterEach } from 'vitest';
import { RUN_NOW_409_LINES, runNowRefusalText, type RunNowRow } from './run-now-refusal.js';
import { setLocale, getLocale } from '../i18n.svelte.js';

const before = getLocale();
afterEach(() => setLocale(before));

const OWNER: RunNowRow = { pausedWho: undefined, stoppable: false, ownerActs: true, bulk: false };
const HELPER: RunNowRow = { ...OWNER, ownerActs: false };
// A bulk run's trigger: the row has no confirm button, its approval is in the run's preview.
const BULK: RunNowRow = { ...OWNER, bulk: true };

describe('Run now\'s toast for a 409', () => {
	it.each([
		['de', 'already_running', OWNER, 'Der Plan läuft bereits.'],
		['en', 'already_running', OWNER, 'The plan is already running.'],
		['de', 'awaits_owner_stamp', OWNER, 'Diesen Plan hat jemand, dem du Zugang gegeben hast, eingerichtet oder geändert. Er startet erst, wenn du ihn mit „Bestätigen“ in seiner Zeile bestätigt hast.'],
		['en', 'awaits_owner_stamp', OWNER, 'Someone you gave access set up or changed this plan. It starts only once you confirm it with “Confirm” in its row.'],
		['de', 'awaits_owner_stamp', HELPER, 'Läuft erst, wenn der Inhaber diesen Plan bestätigt.'],
		['en', 'awaits_owner_stamp', HELPER, 'Runs only once the owner confirms this plan.'],
		['de', 'awaits_owner_stamp', BULK, 'Gehört zu einem Bulk-Lauf. Freigeben kannst du ihn in der Vorschau des Laufs.'],
		['en', 'awaits_owner_stamp', BULK, "Belongs to a bulk run. You approve it in the run's preview."],
		['de', 'awaits_owner_stamp', { ...BULK, ownerActs: false }, 'Läuft erst, wenn der Inhaber diesen Plan bestätigt.'],
		['de', 'runs_on_events', OWNER, 'Dieser Plan startet, wenn sein Dienst ein Ereignis schickt. Von Hand lässt er sich nicht starten.'],
		['en', 'runs_on_events', OWNER, 'This plan starts when its service sends an event. It cannot be started by hand.'],
		['de', 'awaiting_answer', OWNER, 'Diese Aufgabe wartet auf deine Antwort — beantworte ihre Frage, statt sie neu zu starten.'],
		['en', 'awaiting_answer', OWNER, 'This task is waiting for your answer — answer its question instead of starting it again.'],
		['de', 'provider_switch_held', OWNER, 'Nicht gestartet: Du hast noch nicht entschieden, ob lynox für Shopify zu Anthropic wechselt. Die Karte dazu steht im Chat über dem Eingabefeld.'],
		['en', 'provider_switch_held', OWNER, 'Not started: you have not yet decided whether lynox switches to Anthropic for Shopify. The card for it is in the chat above the input field.'],
		['de', 'provider_switch_held', HELPER, 'Auf dieser Instanz ist Shopify eingerichtet. Dafür muss alles, was lynox bisher an Mistral geschickt hat, an Anthropic gehen, und darüber entscheidet zuerst der Inhaber dieser Instanz. Bis dahin antwortet lynox nicht, und geplante Läufe laufen nicht.'],
	] as const)('%s, %s', (loc, code, row, text) => {
		setLocale(loc);
		expect(runNowRefusalText({ code }, row)).toBe(text);
	});

	it.each([
		['de', 'Der Plan wurde nicht gestartet.'],
		['en', 'The plan was not started.'],
	] as const)('%s: a code the view does not know, or none, claims nothing', (loc, text) => {
		setLocale(loc);
		for (const body of [{ code: 'some_new_code' }, { code: 7 }, {}, null, undefined, 'x']) {
			expect(runNowRefusalText(body, OWNER), JSON.stringify(body)).toBe(text);
		}
	});

	it('an unknown code never reads as "already running"', () => {
		setLocale('de');
		const already = runNowRefusalText({ code: 'already_running' }, OWNER);
		expect(runNowRefusalText({ code: 'some_new_code' }, OWNER)).not.toBe(already);
		expect(runNowRefusalText({}, OWNER)).not.toBe(already);
	});

	it('every code with a line of its own gets one, not the neutral line', () => {
		setLocale('de');
		const neutral = runNowRefusalText({}, OWNER);
		for (const code of RUN_NOW_409_LINES) expect(runNowRefusalText({ code }, OWNER), code).not.toBe(neutral);
	});

	it('a paused plan names who set it up, from the row', () => {
		setLocale('de');
		expect(runNowRefusalText({ code: 'paused' }, { ...OWNER, pausedWho: ['ida@example.invalid'] })).toBe('Pausiert: Der Zugang von ida@example.invalid ist beendet. Der Plan läuft erst wieder, wenn du ihn übernimmst.');
		expect(runNowRefusalText({ code: 'paused' }, OWNER)).toBe('Pausiert: Der Zugang der Person, die ihn eingerichtet hat, ist beendet. Der Plan läuft erst wieder, wenn du ihn übernimmst.');
	});

	it('a wait on another person\'s test names the tester from the body and offers the stop from the row', () => {
		setLocale('en');
		expect(runNowRefusalText({ code: 'awaiting_hand_test', tester: 'ida@example.invalid' }, { ...OWNER, stoppable: true })).toBe('The test run by ida@example.invalid is waiting for an answer only they can give. You can start the plan again after that. Or stop the test run with “Stop run” in the plan\'s row.');
	});
});
