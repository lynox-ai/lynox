import { describe, it, expect, afterEach } from 'vitest';
import { getLocale, setLocale, tf } from '../i18n.svelte.js';
import { plainText, segments, shownValue } from './plan-takeover.js';

// A value someone else wrote stands in a box (`shownValue`, drawn by MarkedLine). An "'s" hung on
// it would stand detached behind the box, so no English sentence puts one there: ownership reads
// "of"/"for" (U-506). German keeps its wording.

const before = getLocale();
afterEach(() => setLocale(before));

const V = { name: shownValue('a@x.ch'), after: shownValue('b@x.ch'), before: shownValue('c@x.ch'), plan: shownValue('Weekly'), plans: shownValue('Weekly'), workflow: shownValue('W'), person: shownValue('d@x.ch'), count: '2' };

/** The text right behind each box in the sentence: what the reader sees next to it. */
const afterBoxes = (line: string): string[] => {
	const s = segments(line);
	return s.flatMap((seg, i) => (seg.foreign ? [s[i + 1]?.text ?? ''] : []));
};

const CASES: Array<[string, string]> = [
	['takeover.change.member_many', 'These plans then run under the name of b@x.ch instead of c@x.ch: Weekly.'],
	['takeover.change.member_one', 'The plan “Weekly” then runs under the name of b@x.ch instead of c@x.ch.'],
	['takeover.runs_as_member.created', 'a@x.ch created the workflow W and still has access. So after you take over, the plan runs under the name of a@x.ch, not under yours. If that access ends, the plan pauses again, and you can take it over once more.'],
	['takeover.runs_as_member.changed', 'a@x.ch changed the workflow W and still has access. So after you take over, the plan runs under the name of a@x.ch, not under yours. If that access ends, the plan pauses again, and you can take it over once more.'],
	['takeover.notice.revoked_many', 'Access for a@x.ch was revoked. a@x.ch created or changed something in these 2 plans, so they are paused. Take over each plan that should keep running.'],
	['takeover.notice.revoked_one', 'Access for a@x.ch was revoked. a@x.ch created or changed something in the plan “Weekly”, so it is paused. Take it over if it should keep running.'],
	['workflow_library.takeover.step_connection', 'connection of a@x.ch'],
	['takeover.change.owner_many', 'These plans then run under your name instead of the name of c@x.ch: Weekly.'],
	['takeover.change.owner_many_listed', 'These plans then run under your name instead of the name of c@x.ch.'],
	['takeover.change.owner_one', 'The plan “Weekly” then runs under your name instead of the name of c@x.ch.'],
	['workflow_library.takeover.released_owner_one', 'The plan “Weekly” then runs again, under your name instead of the name of d@x.ch.'],
	['workflow_library.takeover.released_owner_many', 'These plans then run again, under your name instead of the name of d@x.ch: Weekly.'],
];

describe('no English sentence hangs an \'s on a value in a box', () => {
	for (const [key, text] of CASES) {
		it(`${key} reads word for word, and no box is followed by 's`, () => {
			setLocale('en');
			const line = tf(key, V);
			expect(plainText(line)).toBe(text);
			expect(afterBoxes(line).length).toBeGreaterThan(0);
			for (const next of afterBoxes(line)) expect(next.startsWith("'s")).toBe(false);
		});
	}

	it('the German sentences keep their wording', () => {
		setLocale('de');
		expect(plainText(tf('workflow_library.takeover.step_connection', V))).toBe('Verbindung von a@x.ch');
		expect(plainText(tf('takeover.change.member_one', V))).toBe('Der Plan „Weekly“ läuft danach unter dem Namen von b@x.ch statt unter dem von c@x.ch.');
	});
});
