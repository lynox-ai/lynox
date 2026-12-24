import { describe, expect, it } from 'vitest';
import { valueDirection } from './value-breaks.js';

const ALEPH = '\u05d0';
const SHALOM = '\u05e9\u05dc\u05d5\u05dd';
const OLAM = '\u05e2\u05d5\u05dc\u05dd';
const ARABIC_NAME = '\u0645\u062d\u0645\u062f \u0639\u0644\u064a';

describe('the direction of a value\'s box', () => {
	it.each([
		['a right-to-left name of two words reads right to left', `${SHALOM} ${OLAM}`],
		['an Arabic name of two words reads right to left', ARABIC_NAME],
		['a right-to-left name with its vowel marks reads right to left', `${SHALOM}\u05b8 ${OLAM}`],
		['a right-to-left name over several lines reads right to left', `${SHALOM}\n${OLAM}`],
	] as const)('%s', (_name, value) => {
		expect(valueDirection(value)).toBe('rtl');
	});

	it.each([
		['an address led by a right-to-left letter stays left to right', `${ALEPH}@com.paypal.attacker.io`],
		['a right-to-left letter before an address stays left to right', `${ALEPH} @com.paypal.attacker.io`],
		['a right-to-left name with a dot stays left to right', `${ALEPH}. ${SHALOM}`],
		['a value with a Latin word stays left to right', `${SHALOM} paypal com`],
		['a value with a Latin word inside a right-to-left word stays left to right', `${ALEPH}paypal com${ALEPH}`],
		['a value with digits stays left to right', `${ALEPH} 1234 5678`],
		['a value with digits of a right-to-left script stays left to right', `${ALEPH} \u0661\u0662\u0663 \u0664\u0665\u0666`],
		['a value with one number between right-to-left words stays left to right', `${SHALOM} 123 ${OLAM}`],
		['a value with a mark of direction stays left to right', `\u200f${SHALOM} ${OLAM}`],
		['a value with a printed code point stays left to right', `\u27e8U+200F\u27e9${SHALOM}`],
		['a value with a punctuation sign of a right-to-left script stays left to right', `${SHALOM}\u05be${OLAM}`],
		['a value with a combining mark of no right-to-left script stays left to right', `${SHALOM}\u0301 ${OLAM}`],
		['a value parted by a line separator stays left to right', `${SHALOM}\u2028${OLAM}`],
		['a value parted by a no-break space stays left to right', `${SHALOM}\u00a0${OLAM}`],
		['a value of marks alone stays left to right', '\u05b8\u05b0'],
		['a number in groups reads left to right', '1234 5678'],
		['a number after a mark of direction reads left to right', '\u200f1234 5678'],
		['a Latin name reads left to right', 'Acme Shop'],
		['an empty value reads left to right', ''],
		['white space alone reads left to right', '   '],
	] as const)('%s', (_name, value) => {
		expect(valueDirection(value)).toBe('ltr');
	});
});
