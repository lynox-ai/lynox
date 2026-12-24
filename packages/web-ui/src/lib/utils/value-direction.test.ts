import { describe, expect, it } from 'vitest';
import { valueDirection } from './value-breaks.js';

const ALEPH = '\u05d0';
const SHALOM_OLAM = '\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd';
const ARABIC_NAME = '\u0645\u062d\u0645\u062f \u0639\u0644\u064a';

describe('the direction of a value\'s box', () => {
	it.each([
		['a right-to-left name of two words reads right to left', SHALOM_OLAM, 'rtl'],
		['an Arabic name of two words reads right to left', ARABIC_NAME, 'rtl'],
		['a right-to-left letter, a blank and a word without a break point read right to left', `${ALEPH} foo`, 'rtl'],
		['a host led by a right-to-left letter keeps its pieces left to right', `${ALEPH}@com.paypal.attacker.io`, 'ltr'],
		['a right-to-left letter and a blank before an address keep the address left to right', `${ALEPH} @com.paypal.attacker.io`, 'ltr'],
		['a right-to-left name with a dot (an abbreviation) stays left to right, the accepted gap', `${ALEPH}. ${SHALOM_OLAM}`, 'ltr'],
		['a name with an underscore stays left to right', `${ALEPH}_${ALEPH}`, 'ltr'],
		['a path stays left to right', `${ALEPH}/b`, 'ltr'],
		['a Latin name led by a Latin letter reads left to right', `Acme ${SHALOM_OLAM}`, 'ltr'],
		['a number in groups reads left to right', '1234 5678', 'ltr'],
		['a number after an invisible right-to-left mark still reads left to right', '\u200f1234 5678', 'ltr'],
		['a phone number after an Arabic letter mark still reads left to right', '\u061c+41 79 123 45 67', 'ltr'],
		['a right-to-left mark before a Latin word reads left to right', '\u200fAcme Shop', 'ltr'],
		['an empty value reads left to right', '', 'ltr'],
		['a right-to-left letter before two Latin words keeps those words in order', `${ALEPH} paypal com`, 'ltr'],
		['a right-to-left name before a Latin name of two words keeps those words in order', `${SHALOM_OLAM.split(' ')[0]} Acme Shop`, 'ltr'],
		['a right-to-left letter before groups of digits keeps the groups in order', `${ALEPH} 1234 5678 Bank AG`, 'ltr'],
		['a right-to-left letter before an IBAN keeps its groups in order', `${ALEPH} CH93 0076 2011 6238 5295 7`, 'ltr'],
		['one number between two right-to-left words reads right to left', `${SHALOM_OLAM.split(' ')[0]} 123 ${SHALOM_OLAM.split(' ')[1]}`, 'rtl'],
		['a right-to-left name after a printed mark of direction reads right to left', `\u27e8U+200F\u27e9${SHALOM_OLAM}`, 'rtl'],
		['a right-to-left name after a printed override reads right to left', `<U+202E>${SHALOM_OLAM}`, 'rtl'],
		['a printed mark before a Latin word reads left to right', '\u27e8U+200F\u27e9Acme Shop', 'ltr'],
		['two Latin words parted by a line separator count as two words', `${ALEPH} paypal\u2028com`, 'ltr'],
	] as const)('%s', (_name, value, dir) => {
		expect(valueDirection(value)).toBe(dir);
	});

	it('a right-to-left mark before a right-to-left name does not change it: the name\'s first letter decides', () => {
		expect(valueDirection(`\u200e${SHALOM_OLAM}`)).toBe('rtl');
	});
});
