import { describe, it, expect, afterEach } from 'vitest';
import { getLocale, setLocale } from '../i18n.svelte.js';
import { VALUE_CLOSE, VALUE_OPEN } from './plan-takeover.js';
import { planTextHeading, type PlanTextKind } from './text-heading.js';

/**
 * The heading over a plan's text names who wrote it: lynox, a person with access, the reader
 * themselves, the owner (to anyone else), or no one. Every heading is pinned whole, per text and
 * form, in both languages.
 */

const before = getLocale();
afterEach(() => setLocale(before));

const MEMBER = 'mandate:ida@example.invalid';
const OTHER = 'mandate:ole@example.invalid';

const HEADINGS: Record<'de' | 'en', Record<PlanTextKind, { lynox: string; member: string; you: string; owner: string; plain: string }>> = {
	de: {
		instruction: { lynox: 'Auftrag (von lynox geschrieben)', member: 'Auftrag (von einer Person mit Zugang eingegeben)', you: 'Auftrag (von dir eingegeben)', owner: 'Auftrag (vom Inhaber eingegeben)', plain: 'Auftrag' },
		reminder: { lynox: 'Erinnerung (von lynox geschrieben)', member: 'Erinnerung (von einer Person mit Zugang eingegeben)', you: 'Erinnerung (von dir eingegeben)', owner: 'Erinnerung (vom Inhaber eingegeben)', plain: 'Erinnerung' },
		backup: { lynox: 'Name (von lynox geschrieben)', member: 'Name (von einer Person mit Zugang eingegeben)', you: 'Name (von dir eingegeben)', owner: 'Name (vom Inhaber eingegeben)', plain: 'Name' },
	},
	en: {
		instruction: { lynox: 'Instruction (written by lynox)', member: 'Instruction (entered by a person with access)', you: 'Instruction (entered by you)', owner: 'Instruction (entered by the owner)', plain: 'Instruction' },
		reminder: { lynox: 'Reminder (written by lynox)', member: 'Reminder (entered by a person with access)', you: 'Reminder (entered by you)', owner: 'Reminder (entered by the owner)', plain: 'Reminder' },
		backup: { lynox: 'Name (written by lynox)', member: 'Name (entered by a person with access)', you: 'Name (entered by you)', owner: 'Name (entered by the owner)', plain: 'Name' },
	},
};

const KINDS: PlanTextKind[] = ['instruction', 'reminder', 'backup'];

describe.each(['de', 'en'] as const)('the heading over a plan\'s text in %s', (lang) => {
	const line = lang === 'de' ? 'Eingegeben von ' : 'Entered by ';

	it.each(KINDS)('%s: lynox reads "written by lynox", with no line under it', (kind) => {
		setLocale(lang);
		for (const reader of ['owner', MEMBER, null]) {
			expect(planTextHeading(kind, 'lynox', reader), String(reader)).toEqual({ heading: HEADINGS[lang][kind].lynox, by: null, byLine: null });
		}
	});

	it.each(KINDS)('%s: another person with access reads "entered by a person with access", and the line under it names them in a box', (kind) => {
		setLocale(lang);
		for (const reader of ['owner', OTHER, null]) {
			const h = planTextHeading(kind, MEMBER, reader);
			expect(h.heading, String(reader)).toBe(HEADINGS[lang][kind].member);
			expect(h.by).toBe('ida@example.invalid');
			expect(h.byLine).toBe(`${line}${VALUE_OPEN}ida@example.invalid${VALUE_CLOSE}`);
		}
	});

	it.each(KINDS)('%s: a person with access the reader may not know keeps the heading and gets no line', (kind) => {
		setLocale(lang);
		expect(planTextHeading(kind, 'mandate:', OTHER)).toEqual({ heading: HEADINGS[lang][kind].member, by: null, byLine: null });
		expect(planTextHeading(kind, 'mandate:', 'mandate:'), 'a hidden tag is never the reader\'s own').toEqual({ heading: HEADINGS[lang][kind].member, by: null, byLine: null });
	});

	it.each(KINDS)('%s: a person a person erasure deleted keeps the member heading, and the line names a deleted person, never a value', (kind) => {
		setLocale(lang);
		const deleted = lang === 'de' ? 'gelöschte Person' : 'deleted person';
		for (const reader of ['owner', OTHER, null]) {
			expect(planTextHeading(kind, 'mandate:~', reader), String(reader)).toEqual({ heading: HEADINGS[lang][kind].member, by: null, byLine: `${line}${VALUE_OPEN}${deleted}${VALUE_CLOSE}` });
		}
		// A hidden tag still names no one.
		expect(planTextHeading(kind, 'mandate:', 'owner')).toEqual({ heading: HEADINGS[lang][kind].member, by: null, byLine: null });
	});

	it.each(KINDS)('%s: the owner reading their own text reads "entered by you"', (kind) => {
		setLocale(lang);
		expect(planTextHeading(kind, 'owner', 'owner')).toEqual({ heading: HEADINGS[lang][kind].you, by: null, byLine: null });
	});

	it.each(KINDS)('%s: a person with access reading their own text reads "entered by you", with no line naming them', (kind) => {
		setLocale(lang);
		expect(planTextHeading(kind, MEMBER, MEMBER)).toEqual({ heading: HEADINGS[lang][kind].you, by: null, byLine: null });
	});

	it.each(KINDS)('%s: anyone else reads the owner\'s text as "entered by the owner"', (kind) => {
		setLocale(lang);
		for (const reader of [MEMBER, null]) {
			expect(planTextHeading(kind, 'owner', reader), String(reader)).toEqual({ heading: HEADINGS[lang][kind].owner, by: null, byLine: null });
		}
	});

	it.each(KINDS)('%s: no writer, or one no writer produces, reads the plain heading', (kind) => {
		setLocale(lang);
		for (const textBy of [null, undefined, '', 'trigger:t-1', 'Lynox', 7]) {
			expect(planTextHeading(kind, textBy, 'owner'), String(textBy)).toEqual({ heading: HEADINGS[lang][kind].plain, by: null, byLine: null });
		}
	});
});
