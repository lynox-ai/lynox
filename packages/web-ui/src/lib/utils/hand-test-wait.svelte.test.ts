import { describe, it, expect, afterEach } from 'vitest';
import { handTestWaitText, testerOf } from './hand-test-wait.js';
import { setLocale, getLocale } from '../i18n.svelte.js';

const before = getLocale();
afterEach(() => setLocale(before));

const WHO = 'ida@example.invalid';

describe('Run now\'s toast for a plan waiting on another person\'s test question', () => {
	it.each([
		['de', WHO, false, 'Der Testlauf von ida@example.invalid wartet auf eine Antwort, die nur ida@example.invalid geben kann. Danach kannst du den Plan wieder starten.'],
		['de', WHO, true, 'Der Testlauf von ida@example.invalid wartet auf eine Antwort, die nur ida@example.invalid geben kann. Danach kannst du den Plan wieder starten. Oder stopp den Testlauf mit „Lauf stoppen“ in der Zeile des Plans.'],
		['de', undefined, false, 'Ein Testlauf dieses Plans wartet auf eine Antwort der Person, die ihn testet. Danach kannst du den Plan wieder starten.'],
		['de', undefined, true, 'Ein Testlauf dieses Plans wartet auf eine Antwort der Person, die ihn testet. Danach kannst du den Plan wieder starten. Oder stopp den Testlauf mit „Lauf stoppen“ in der Zeile des Plans.'],
		['en', WHO, false, 'The test run by ida@example.invalid is waiting for an answer only they can give. You can start the plan again after that.'],
		['en', WHO, true, 'The test run by ida@example.invalid is waiting for an answer only they can give. You can start the plan again after that. Or stop the test run with “Stop run” in the plan\'s row.'],
		['en', undefined, false, 'A test run of this plan is waiting for an answer from the person testing it. You can start the plan again after that.'],
		['en', undefined, true, 'A test run of this plan is waiting for an answer from the person testing it. You can start the plan again after that. Or stop the test run with “Stop run” in the plan\'s row.'],
	] as const)('%s, tester %s, stop offered %s', (loc, tester, canStop, text) => {
		setLocale(loc);
		expect(handTestWaitText(tester, canStop)).toBe(text);
	});

	it('an address with only blanks reads as no address', () => {
		setLocale('de');
		expect(handTestWaitText('   ', false)).toBe('Ein Testlauf dieses Plans wartet auf eine Antwort der Person, die ihn testet. Danach kannst du den Plan wieder starten.');
	});

	it('hidden characters in the address are printed, not read', () => {
		setLocale('en');
		expect(handTestWaitText('ida\u202E@example.invalid', false)).not.toContain('\u202E');
	});

	it('takes the tester only when the body carries it as a string', () => {
		expect(testerOf({ code: 'awaiting_hand_test', tester: WHO })).toBe(WHO);
		expect(testerOf({ code: 'awaiting_hand_test', tester: 7 })).toBeUndefined();
		expect(testerOf({ code: 'awaiting_hand_test' })).toBeUndefined();
		expect(testerOf(null)).toBeUndefined();
		expect(testerOf('x')).toBeUndefined();
	});
});
