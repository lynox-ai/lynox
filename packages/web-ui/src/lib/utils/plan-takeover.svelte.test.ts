import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { takeoverLines as markedLines, refusalText as markedRefusal, endedNotices as markedNotices, pausedWhoText, planList, plainText, segments, shownValue, shownWhole, wholeValue, nameOfTag, type TakeoverPreview, type TakeoverMember } from './plan-takeover.js';
import { setLocale, getLocale } from '../i18n.svelte.js';

const before = getLocale();
beforeEach(() => setLocale('de'));
afterEach(() => setLocale(before));

// Total, so a date where none belongs shows in the text (`[null]`) instead of throwing.
const fmt = (iso: string | null): string => `[${String(iso).slice(0, 10)}]`;
// The lines as their text reads, without the marks around values someone else wrote.
const takeoverLines = (...a: Parameters<typeof markedLines>): ReturnType<typeof markedLines> => markedLines(...a).map((l) => ({ ...l, text: plainText(l.text) }));
const refusalText = (...a: Parameters<typeof markedRefusal>): string => plainText(markedRefusal(...a));
const endedNotices = (...a: Parameters<typeof markedNotices>): string[] => markedNotices(...a).map(plainText);

function preview(over: Partial<TakeoverPreview> = {}): TakeoverPreview {
	return {
		expect: 'digest',
		members: [{ name: 'ida@x.ch', roles: ['created'], ended: true, reason: 'expired' }],
		runsAs: 'owner',
		workflow: null,
		memberChanges: [],
		alsoReleased: [],
		connections: [],
		schedule: 'kept',
		dueAt: null,
		...over,
	};
}

const texts = (p: TakeoverPreview): string[] => takeoverLines(p, fmt).map((l) => l.text);
const kinds = (p: TakeoverPreview): string[] => takeoverLines(p, fmt).map((l) => l.kind);
const wfMember = (roles: TakeoverMember['roles'], name = 'ida@x.ch'): TakeoverMember => ({ name, roles, ended: true, reason: 'expired' });

describe('the role lines (T-1, Fassung 4)', () => {
	it('says every role that applies, in DE and EN', () => {
		const wf = { id: 'w', name: 'Rechnungen', takenOver: false };
		const roleTexts = (roles: TakeoverMember['roles']): string[] => takeoverLines(preview({ members: [wfMember(roles)], workflow: wf }), fmt).filter((l) => l.kind === 'role').map((l) => l.text);
		expect(roleTexts(['created', 'edited', 'workflow-created'])).toEqual([
			'Angelegt von ida@x.ch',
			'Bearbeitet von ida@x.ch',
			'Nutzt den Workflow „Rechnungen“, den ida@x.ch angelegt hat',
		]);
		expect(roleTexts(['workflow-edited'])).toEqual(['Nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat']);
		setLocale('en');
		expect(roleTexts(['created', 'edited', 'workflow-created'])).toEqual([
			'Created by ida@x.ch',
			'Edited by ida@x.ch',
			'Uses the workflow “Rechnungen”, which ida@x.ch created',
		]);
		expect(roleTexts(['workflow-edited'])).toEqual(['Uses the workflow “Rechnungen”, which ida@x.ch changed']);
	});
	it('says one line per person for the workflow, also over two accesses, in DE and EN', () => {
		const wf = { id: 'w', name: 'Rechnungen', takenOver: false };
		const roleTexts = (members: TakeoverMember[]): string[] => takeoverLines(preview({ members, workflow: wf }), fmt).filter((l) => l.kind === 'role').map((l) => l.text);
		const both = 'Nutzt den Workflow „Rechnungen“, den ida@x.ch angelegt und geändert hat';
		expect(roleTexts([wfMember(['created', 'edited', 'workflow-created', 'workflow-edited'])])).toEqual(['Angelegt von ida@x.ch', 'Bearbeitet von ida@x.ch', both]);
		// The same person under an ended and a live access: one line, at the first access.
		expect(roleTexts([wfMember(['workflow-created']), { name: 'ida@x.ch', roles: ['workflow-edited'], ended: false, reason: null }])).toEqual([both]);
		// Two people: each keeps their own line.
		expect(roleTexts([wfMember(['workflow-created'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')])).toEqual([
			'Nutzt den Workflow „Rechnungen“, den a@x.ch angelegt hat',
			'Nutzt den Workflow „Rechnungen“, den b@x.ch geändert hat',
		]);
		setLocale('en');
		const bothEn = 'Uses the workflow “Rechnungen”, which ida@x.ch created and changed';
		expect(roleTexts([wfMember(['workflow-created', 'workflow-edited'])])).toEqual([bothEn]);
		expect(roleTexts([wfMember(['workflow-created']), { name: 'ida@x.ch', roles: ['workflow-edited'], ended: false, reason: null }])).toEqual([bothEn]);
		expect(roleTexts([wfMember(['workflow-created'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')])).toEqual([
			'Uses the workflow “Rechnungen”, which a@x.ch created',
			'Uses the workflow “Rechnungen”, which b@x.ch changed',
		]);
	});
	it('says the workflow line at the access that has a workflow role, after that access\'s plan roles', () => {
		// The first access has a plan role only: the workflow line waits for the access that brings it.
		const p = preview({
			members: [wfMember(['created']), { name: 'ida@x.ch', roles: ['edited', 'workflow-edited'], ended: false, reason: null }],
			workflow: { id: 'w', name: 'Rechnungen', takenOver: false },
		});
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'role').map((l) => l.text)).toEqual([
			'Angelegt von ida@x.ch',
			'Bearbeitet von ida@x.ch',
			'Nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat',
		]);
	});
});

describe('a workflow role without a workflow to name', () => {
	// The engine sends no workflow role without a workflow in the preview; should one come, its line is not said.
	// U-290: a workflow plan without its workflow says so, and what follows, in place of the workflow roles.
	it('a missing workflow is said once, after the plan roles, in DE and EN', () => {
		const p = preview({ members: [wfMember(['created', 'workflow-created'])], workflow: null, workflowGone: true });
		expect(texts(p).slice(0, 2)).toEqual(['Angelegt von ida@x.ch', 'Der Workflow dieses Plans fehlt. So führt der Plan nichts aus.']);
		expect(kinds(p).filter((k) => k === 'workflow_gone')).toHaveLength(1);
		setLocale('en');
		expect(texts(p).slice(0, 2)).toEqual(['Created by ida@x.ch', 'This plan\'s workflow is missing. As it is, the plan does nothing.']);
	});
	it('without a workflow in the preview, says the plan roles and no line that quotes nothing', () => {
		const p = preview({ members: [wfMember(['created', 'workflow-created', 'workflow-edited'])], workflow: null });
		expect(texts(p).filter((t) => t.includes('Workflow'))).toEqual([]);
		expect(texts(p)).toContain('Angelegt von ida@x.ch');
		expect(texts(p).join('\n')).not.toContain('„“');
		expect(kinds(p)).not.toContain('workflow_gone');
	});
});

describe('F2: the workflow is taken over with the plan', () => {
	const wf = { id: 'w', name: 'Rechnungen', takenOver: true };
	it('names the change before the creation, and the plans released', () => {
		const p = preview({ members: [wfMember(['workflow-created', 'workflow-edited'])], workflow: wf, alsoReleased: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] });
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'f2')?.text).toBe(
			'Dieser Plan nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat. Übernimmst du den Plan, übernimmst du auch den Workflow. Dann laufen auch diese Pläne wieder: A, B.',
		);
	});
	it('a person is who the owner reads: names that differ only in whitespace or a hidden mark are one person', () => {
		// Built from a code point, so the source holds no raw invisible character.
		const zw = String.fromCodePoint(0x200b);
		const spaced = { name: ' ida@x.ch ', roles: ['workflow-edited'] as TakeoverMember['roles'], ended: false, reason: null };
		const zwsp = { name: `ida@x.ch${zw}`, roles: ['workflow-edited'] as TakeoverMember['roles'], ended: false, reason: null };
		// Whitespace folds away in what the owner reads: F2's person, so no second workflow line.
		expect(kinds(preview({ members: [wfMember(['workflow-edited']), spaced], workflow: wf })).filter((k) => k === 'role' || k === 'f2')).toEqual(['f2']);
		// A hidden character is printed, so the owner reads a different name: that one is a person of its own.
		expect(kinds(preview({ members: [wfMember(['workflow-edited']), zwsp], workflow: wf })).filter((k) => k === 'role' || k === 'f2')).toEqual(['role', 'f2']);
	});
	it('two long names alike up to the cut are still two people', () => {
		const stem = `${'a'.repeat(90)}`;
		const other = { name: `${stem}-b@example.invalid`, roles: ['workflow-edited'] as TakeoverMember['roles'], ended: false, reason: null };
		// F2 names the first; the second, whose address differs only past the cut, keeps its own line.
		expect(kinds(preview({ members: [wfMember(['workflow-edited'], `${stem}-a@example.invalid`), other], workflow: wf })).filter((k) => k === 'role' || k === 'f2')).toEqual(['role', 'f2']);
	});
	it('the role F2 says is not said again for the same person\'s other access', () => {
		// Paused for two accesses of one person, the second renewed: both entries carry the copy of the role.
		const p = preview({ members: [wfMember(['workflow-edited']), { name: 'ida@x.ch', roles: ['workflow-edited'], ended: false, reason: null }], workflow: wf });
		expect(kinds(p).filter((k) => k === 'role' || k === 'f2')).toEqual(['f2']);
	});
	it('with two members, it names the one who changed the workflow, not the one who created it', () => {
		const p = preview({ members: [wfMember(['workflow-created'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')], workflow: wf });
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'f2')?.text).toBe(
			'Dieser Plan nutzt den Workflow „Rechnungen“, den b@x.ch geändert hat. Übernimmst du den Plan, übernimmst du auch den Workflow.',
		);
	});
	it('names the member whose mark the takeover reads, wherever the list has it', () => {
		const f2 = (p: TakeoverPreview): string | undefined => takeoverLines(p, fmt).find((l) => l.kind === 'f2')?.text;
		const changedBy = (name: string): string => `Dieser Plan nutzt den Workflow „Rechnungen“, den ${name} geändert hat. Übernimmst du den Plan, übernimmst du auch den Workflow.`;
		// Both paused with a change to the workflow; the workflow's mark is a@x.ch's now.
		const members = [wfMember(['workflow-edited'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')];
		const from = { name: 'a@x.ch', role: 'workflow-edited' as const };
		expect(f2(preview({ members, workflow: { ...wf, from } }))).toBe(changedBy('a@x.ch'));
		expect(f2(preview({ members: [...members].reverse(), workflow: { ...wf, from } }))).toBe(changedBy('a@x.ch'));
		expect(f2(preview({ members, workflow: { ...wf, from: { name: 'b@x.ch', role: 'workflow-edited' } } }))).toBe(changedBy('b@x.ch'));
		// The person the mark names has no workflow line under any access; the other person keeps theirs.
		const twice = [...members, { name: 'b@x.ch', roles: ['workflow-created' as const], ended: false, reason: null }];
		expect(takeoverLines(preview({ members: twice, workflow: { ...wf, from: { name: 'b@x.ch', role: 'workflow-edited' } } }), fmt).filter((l) => l.kind === 'role').map((l) => l.text)).toEqual([
			'Nutzt den Workflow „Rechnungen“, den a@x.ch geändert hat',
		]);
		// The role is the mark's, not the member's: a member who also changed it is said to have created it when the
		// mark is the creation. (Not a state the engine makes today: a covered editor's mark is covered with the creator's.)
		const both = [wfMember(['workflow-created'], 'b@x.ch'), wfMember(['workflow-created', 'workflow-edited'], 'a@x.ch')];
		expect(f2(preview({ members: both, workflow: { ...wf, from: { name: 'a@x.ch', role: 'workflow-created' } } }))).toBe(
			'Dieser Plan nutzt den Workflow „Rechnungen“, den a@x.ch angelegt hat. Übernimmst du den Plan, übernimmst du auch den Workflow.',
		);
		// The mark's address alone is not enough: a member under it without the mark's role is not named for it.
		// (Guards the fallback; the engine always lists a member with the mark's address and role.)
		const other = [wfMember(['workflow-created'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')];
		expect(f2(preview({ members: other, workflow: { ...wf, from: { name: 'a@x.ch', role: 'workflow-edited' } } }))).toBe(changedBy('b@x.ch'));
		// The member named takes the place of its role line; the other member's line stays.
		const lines = takeoverLines(preview({ members, workflow: { ...wf, from: { name: 'b@x.ch', role: 'workflow-edited' } } }), fmt);
		expect(lines.filter((l) => l.kind === 'role').map((l) => l.text)).toEqual(['Nutzt den Workflow „Rechnungen“, den a@x.ch geändert hat']);
		// No member under the mark's address with its role: the change first, then the creation, in the list's order.
		expect(f2(preview({ members, workflow: { ...wf, from: { name: 'z@x.ch', role: 'workflow-edited' } } }))).toBe(changedBy('a@x.ch'));
	});
	it('without plans released, the last sentence goes', () => {
		const p = preview({ members: [wfMember(['workflow-created'])], workflow: wf });
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'f2')?.text).toBe(
			'Dieser Plan nutzt den Workflow „Rechnungen“, den ida@x.ch angelegt hat. Übernimmst du den Plan, übernimmst du auch den Workflow.',
		);
	});
	it('takes the place of the role line it says, for that member only (ux)', () => {
		// The person F2 names has no workflow line of their own: F2 names the person and the workflow.
		const one = preview({ members: [wfMember(['created', 'workflow-created', 'workflow-edited'])], workflow: wf });
		expect(texts(one)[0]).toBe('Angelegt von ida@x.ch');
		expect(kinds(one).slice(0, 2)).toEqual(['role', 'f2']);
		expect(texts(one)[1]?.startsWith('Dieser Plan nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat.')).toBe(true);
		// Also not under that person's other access.
		const twoAccesses = preview({ members: [wfMember(['workflow-edited']), { name: 'ida@x.ch', roles: ['workflow-created'], ended: false, reason: null }], workflow: wf });
		expect(kinds(twoAccesses).filter((k) => k === 'role' || k === 'f2')).toEqual(['f2']);
		const two = preview({ members: [wfMember(['workflow-created'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')], workflow: wf });
		expect(texts(two)[0]).toBe('Nutzt den Workflow „Rechnungen“, den a@x.ch angelegt hat');
		expect(kinds(two).slice(0, 2)).toEqual(['role', 'f2']);
		// Another member with the same role keeps its line: F2 names one member.
		const same = preview({ members: [wfMember(['workflow-edited'], 'a@x.ch'), wfMember(['workflow-edited'], 'b@x.ch')], workflow: wf });
		expect(texts(same)[0]).toBe('Nutzt den Workflow „Rechnungen“, den b@x.ch geändert hat');
		expect(kinds(same).slice(0, 2)).toEqual(['role', 'f2']);
		// Not taken over: no F2, every role line stays.
		expect(kinds(preview({ members: [wfMember(['workflow-created'])], workflow: { ...wf, takenOver: false } })).slice(0, 1)).toEqual(['role']);
	});
	it('is not said when the workflow is not taken over, or no member is one of the workflow', () => {
		expect(kinds(preview({ members: [wfMember(['workflow-created'])], workflow: { ...wf, takenOver: false } }))).not.toContain('f2');
		expect(kinds(preview({ members: [wfMember(['created'])], workflow: wf }))).not.toContain('f2');
	});
});

describe('T-2: plans that then run for someone else', () => {
	const change = (id: string, beforeTag: string | null, after: string | null, runsNoMore = false) => ({ id, title: `P${id}`, before: beforeTag, after, runsNoMore });
	it('groups by before and after: to the owner, to another member, one plan alone', () => {
		const p = preview({
			memberChanges: [
				change('1', 'mandate:ida@x.ch', null),
				change('2', 'mandate:ida@x.ch', null),
				change('3', 'mandate:ida@x.ch', 'mandate:bo@x.ch'),
			],
		});
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'member_change').map((l) => l.text)).toEqual([
			'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2.',
			'Der Plan „P3“ läuft danach unter dem Namen von bo@x.ch statt unter dem von ida@x.ch.',
		]);
		setLocale('en');
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'member_change').map((l) => l.text)).toEqual([
			'These plans then run under your name instead of the name of ida@x.ch: P1, P2.',
			'The plan “P3” then runs under the name of bo@x.ch instead of ida@x.ch.',
		]);
	});
	it('the other forms: one plan to the owner, several to another member', () => {
		const p = preview({ memberChanges: [change('1', 'mandate:ida@x.ch', null), change('2', 'mandate:ida@x.ch', 'mandate:bo@x.ch'), change('3', 'mandate:ida@x.ch', 'mandate:bo@x.ch')] });
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'member_change').map((l) => l.text)).toEqual([
			'Der Plan „P1“ läuft danach unter deinem Namen statt unter dem von ida@x.ch.',
			'Diese Pläne laufen danach unter dem Namen von bo@x.ch statt unter dem von ida@x.ch: P2, P3.',
		]);
	});
	it('names five plans and counts the rest, without a plan that runs no more (N7)', () => {
		const p = preview({ memberChanges: ['1', '2', '3', '4', '5', '6', '7'].map((i) => change(i, 'mandate:ida@x.ch', null, i === '7')) });
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'member_change').map((l) => l.text)).toEqual([
			'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2, P3, P4, P5 und 1 weiterer.',
		]);
	});
	describe('after F2 lists the plans that run again', () => {
		const wf = { id: 'w', name: 'Rechnungen', takenOver: true };
		const released = [{ id: '1', title: 'P1' }, { id: '2', title: 'P2' }];
		const lines = (memberChanges: ReturnType<typeof change>[], over: Partial<TakeoverPreview> = {}) =>
			takeoverLines(preview({ members: [wfMember(['workflow-edited'])], workflow: wf, alsoReleased: released, memberChanges, ...over }), fmt)
				.filter((l) => l.kind === 'f2' || l.kind === 'member_change').map((l) => l.text);
		const f2 = 'Dieser Plan nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat. Übernimmst du den Plan, übernimmst du auch den Workflow. Dann laufen auch diese Pläne wieder: P1, P2.';
		it('the same plans to the owner: one sentence with the list, then one that points back to it, in DE and EN', () => {
			// In another order than F2's: the same plans are the same list.
			const same = [change('2', 'mandate:ida@x.ch', null), change('1', 'mandate:ida@x.ch', null)];
			expect(lines(same)).toEqual([f2, 'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch.']);
			setLocale('en');
			expect(lines(same)).toEqual([
				'This plan uses the workflow “Rechnungen”, which ida@x.ch changed. If you take over the plan, you also take over the workflow. These plans then run again too: P1, P2.',
				'These plans then run under your name instead of the name of ida@x.ch.',
			]);
		});
		it('other plans than F2 lists keep their own list: one more, one other, part of it', () => {
			const own = (ids: string[]) => lines(ids.map((id) => change(id, 'mandate:ida@x.ch', null)));
			expect(own(['1', '2', '3'])).toEqual([f2, 'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2, P3.']);
			expect(own(['1', '3'])).toEqual([f2, 'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P3.']);
			// Part of F2's list: F2 names three plans, two of them then run under the owner's name.
			const three = [...released, { id: '3', title: 'P3' }];
			expect(lines([change('1', 'mandate:ida@x.ch', null), change('2', 'mandate:ida@x.ch', null)], { alsoReleased: three })).toEqual([
				'Dieser Plan nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat. Übernimmst du den Plan, übernimmst du auch den Workflow. Dann laufen auch diese Pläne wieder: P1, P2, P3.',
				'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2.',
			]);
		});
		it('points back only right below F2: after another sentence, the list stays', () => {
			// Another member's plans come first: "these plans" right below that sentence would read as its plans.
			expect(lines([change('3', 'mandate:ida@x.ch', 'mandate:bo@x.ch'), change('4', 'mandate:ida@x.ch', 'mandate:bo@x.ch'), change('1', 'mandate:ida@x.ch', null), change('2', 'mandate:ida@x.ch', null)])).toEqual([
				f2,
				'Diese Pläne laufen danach unter dem Namen von bo@x.ch statt unter dem von ida@x.ch: P3, P4.',
				'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2.',
			]);
			// Two groups to the owner, from different people: the second one is not right below F2 either.
			expect(lines([change('5', 'mandate:bo@x.ch', null), change('6', 'mandate:bo@x.ch', null), change('1', 'mandate:ida@x.ch', null), change('2', 'mandate:ida@x.ch', null)])).toEqual([
				f2,
				'Diese Pläne laufen danach unter deinem Namen statt unter dem von bo@x.ch: P5, P6.',
				'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2.',
			]);
		});
		it('only the sentence to the owner points back; to another member, or without F2\'s list, the list stays', () => {
			expect(lines([change('1', 'mandate:ida@x.ch', 'mandate:bo@x.ch'), change('2', 'mandate:ida@x.ch', 'mandate:bo@x.ch')]))
				.toEqual([f2, 'Diese Pläne laufen danach unter dem Namen von bo@x.ch statt unter dem von ida@x.ch: P1, P2.']);
			// F2 without plans that run again lists none, so this one does.
			expect(lines([change('1', 'mandate:ida@x.ch', null), change('2', 'mandate:ida@x.ch', null)], { alsoReleased: [] }))
				.toEqual([f2.replace(' Dann laufen auch diese Pläne wieder: P1, P2.', ''), 'Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2.']);
			// The workflow is not taken over: no F2 sentence lists the plans, so this one does.
			expect(lines([change('1', 'mandate:ida@x.ch', null), change('2', 'mandate:ida@x.ch', null)], { workflow: { ...wf, takenOver: false } }))
				.toEqual(['Diese Pläne laufen danach unter deinem Namen statt unter dem von ida@x.ch: P1, P2.']);
		});
	});
	it('says nothing where whom the plan runs for does not change (N3), or it runs for the owner already', () => {
		const p = preview({ memberChanges: [change('1', 'mandate:ida@x.ch', 'mandate:ida@x.ch'), change('2', null, null), change('3', 'mandate:ida@x.ch', null, true)] });
		expect(kinds(p)).not.toContain('member_change');
	});
});

describe('T-3: a helper\'s own connection', () => {
	it('names the service, the account and whose it is, verbatim in DE and EN', () => {
		const p = preview({ connections: [{ id: 'c', profile: 'apf_1', provider: 'Shopify', account: 'laden.myshopify.com', by: 'ida@x.ch' }] });
		const de = takeoverLines(p, fmt).find((l) => l.kind === 'connection')?.text;
		expect(de).toBe('ida@x.ch hat Shopify mit einem eigenen Konto verbunden (laden.myshopify.com). Nach dem Übernehmen nutzt der Plan diese Verbindung nicht mehr. Braucht er sie, verbinde das Programm selbst mit deinem Konto: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“. Sonst kann der Plan diesen Schritt nicht ausführen.');
		setLocale('en');
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'connection')?.text).toBe('ida@x.ch connected Shopify with an account of their own (laden.myshopify.com). After you take over, the plan no longer uses this connection. If it needs it, connect the service yourself with your own account: in Settings under “API connections”, via “New connection”. Otherwise the plan cannot run this step.');
	});
	it('without an account says the service alone, and without an owner someone with access', () => {
		const p = preview({ connections: [{ id: 'c', profile: 'apf_1', provider: 'bexio', account: null, by: null }] });
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'connection')?.text.startsWith('Jemand mit Zugang hat bexio mit einem eigenen Konto verbunden. Nach')).toBe(true);
		const empty = preview({ connections: [{ id: 'c', profile: 'apf_1', provider: 'bexio', account: '', by: 'ida@x.ch' }] });
		expect(takeoverLines(empty, fmt).find((l) => l.kind === 'connection')?.text.startsWith('ida@x.ch hat bexio mit einem eigenen Konto verbunden. Nach')).toBe(true);
	});
	it('leaves the account out when it is the helper\'s own address, already named (ux)', () => {
		const p = preview({ connections: [{ id: 'c', profile: 'apf_1', provider: 'Google Sheets', account: 'ida@x.ch', by: 'ida@x.ch' }] });
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'connection')?.text.startsWith('ida@x.ch hat Google Sheets mit einem eigenen Konto verbunden. Nach')).toBe(true);
		const cased = preview({ connections: [{ id: 'c', profile: 'apf_1', provider: 'Google Sheets', account: 'Ida@X.ch', by: 'ida@x.ch' }] });
		expect(takeoverLines(cased, fmt).find((l) => l.kind === 'connection')?.text.startsWith('ida@x.ch hat Google Sheets mit einem eigenen Konto verbunden. Nach')).toBe(true);
		setLocale('en');
		const unknown = preview({ connections: [{ id: 'c', profile: 'apf_1', provider: 'Google Sheets', account: 'ida@x.ch', by: null }] });
		expect(takeoverLines(unknown, fmt).find((l) => l.kind === 'connection')?.text.startsWith('Someone with access connected Google Sheets with an account of their own (ida@x.ch). After')).toBe(true);
	});
});

describe('T-4 or T-5: whom the plan runs for afterwards', () => {
	it('T-4 for the owner, and not T-5', () => {
		const k = kinds(preview());
		expect([k.includes('runs_as_owner'), k.includes('runs_as_member')]).toEqual([true, false]);
		expect(takeoverLines(preview(), fmt).find((l) => l.kind === 'runs_as_owner')?.text).toBe('Der Plan läuft danach unter deinem Namen.');
		setLocale('en');
		expect(takeoverLines(preview(), fmt).find((l) => l.kind === 'runs_as_owner')?.text).toBe('The plan then runs under your name.');
	});
	it('T-5 for the workflow\'s member that stays, created or changed, and not T-4', () => {
		const stays = (roles: TakeoverMember['roles']) => preview({
			members: [wfMember(['created']), { name: 'bo@x.ch', roles, ended: false, reason: null }],
			runsAs: 'mandate:bo@x.ch',
			workflow: { id: 'w', name: 'Rechnungen', takenOver: false },
		});
		const k = kinds(stays(['workflow-created']));
		expect([k.includes('runs_as_owner'), k.includes('runs_as_member')]).toEqual([false, true]);
		expect(takeoverLines(stays(['workflow-created']), fmt).find((l) => l.kind === 'runs_as_member')?.text).toBe(
			'Den Workflow Rechnungen hat bo@x.ch angelegt, und bo@x.ch hat weiter Zugang. Darum läuft der Plan danach unter dem Namen von bo@x.ch, nicht unter deinem. Endet dieser Zugang, pausiert der Plan wieder, und du kannst ihn dann noch einmal übernehmen.',
		);
		setLocale('en');
		expect(takeoverLines(stays(['workflow-created', 'workflow-edited']), fmt).find((l) => l.kind === 'runs_as_member')?.text).toBe(
			'bo@x.ch changed the workflow Rechnungen and still has access. So after you take over, the plan runs under the name of bo@x.ch, not under yours. If that access ends, the plan pauses again, and you can take it over once more.',
		);
	});
});

describe('one person under two grants (1029)', () => {
	it('T-5 reads the live grant\'s roles, not the ended one\'s listed first, and each grant keeps its own line', () => {
		const p = preview({
			// The plan was made under an ended grant; the workflow was changed under the person's live one.
			members: [{ name: 'ida@x.ch', roles: ['created'], ended: true, reason: 'expired' }, { name: 'ida@x.ch', roles: ['workflow-edited'], ended: false, reason: null }],
			runsAs: 'mandate:ida@x.ch',
			workflow: { id: 'w', name: 'Rechnungen', takenOver: false },
		});
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'runs_as_member')?.text).toBe(
			'Den Workflow Rechnungen hat ida@x.ch geändert, und ida@x.ch hat weiter Zugang. Darum läuft der Plan danach unter dem Namen von ida@x.ch, nicht unter deinem. Endet dieser Zugang, pausiert der Plan wieder, und du kannst ihn dann noch einmal übernehmen.',
		);
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'role').map((l) => l.text)).toEqual(['Angelegt von ida@x.ch', 'Nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat']);
	});
	it('T-5 reads the live grant also when it is listed first, before an ended one that changed the workflow', () => {
		const p = preview({
			members: [{ name: 'ida@x.ch', roles: ['workflow-created'], ended: false, reason: null }, { name: 'ida@x.ch', roles: ['workflow-edited'], ended: true, reason: 'expired' }],
			runsAs: 'mandate:ida@x.ch',
			workflow: { id: 'w', name: 'Rechnungen', takenOver: false },
		});
		expect(takeoverLines(p, fmt).find((l) => l.kind === 'runs_as_member')?.text.startsWith('Den Workflow Rechnungen hat ida@x.ch angelegt,')).toBe(true);
	});
	it('the same role under both grants is said once', () => {
		// The ended grant's roles are the copy the pause took; the live grant changed the workflow again.
		const p = preview({
			members: [{ name: 'ida@x.ch', roles: ['workflow-edited'], ended: true, reason: 'expired' }, { name: 'ida@x.ch', roles: ['workflow-edited'], ended: false, reason: null }],
			runsAs: 'mandate:ida@x.ch',
			workflow: { id: 'w', name: 'Rechnungen', takenOver: false },
		});
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'role').map((l) => l.text)).toEqual(['Nutzt den Workflow „Rechnungen“, den ida@x.ch geändert hat']);
	});
});

describe('T-6: a one-shot that runs only on "Run now"', () => {
	it('(a) the date was missed', () => {
		const lines = takeoverLines(preview({ schedule: 'run_now_only_missed', dueAt: '2026-11-02T08:00:00.000Z' }), fmt);
		expect(lines.filter((l) => l.kind === 'missed' || l.kind === 'partial').map((l) => l.text)).toEqual([
			'Der Termin am [2026-11-02] ist während der Pause verstrichen. Nach dem Übernehmen läuft der Plan erst, wenn du auf „Jetzt ausführen“ tippst.',
		]);
	});
	it('(b) a run had started, in DE and EN', () => {
		const p = preview({ schedule: 'run_now_only_partial', dueAt: '2026-11-02T08:00:00.000Z' });
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'missed' || l.kind === 'partial').map((l) => l.text)).toEqual([
			'Der Termin am [2026-11-02] ist während der Pause verstrichen. Nach dem Übernehmen läuft der Plan erst, wenn du auf „Jetzt ausführen“ tippst.',
			'Ein Lauf hatte schon begonnen, als der Zugang endete. „Jetzt ausführen“ startet ihn von vorn; prüf vorher, was davon schon erledigt ist.',
		]);
		setLocale('en');
		expect(takeoverLines(p, fmt).filter((l) => l.kind === 'missed' || l.kind === 'partial').map((l) => l.text)).toEqual([
			'The run due on [2026-11-02] was missed during the pause. After you take over, the plan runs only once you tap “Run now”.',
			'A run had already started when the access ended. “Run now” starts it from the beginning; check first what it already did.',
		]);
	});
	it('(a) without a date says only what the owner does, never an empty date', () => {
		const lines = takeoverLines(preview({ schedule: 'run_now_only_missed', dueAt: null }), fmt).filter((l) => l.kind === 'missed');
		expect(lines.map((l) => l.text)).toEqual(['Nach dem Übernehmen läuft der Plan erst, wenn du auf „Jetzt ausführen“ tippst.']);
		setLocale('en');
		expect(takeoverLines(preview({ schedule: 'run_now_only_partial', dueAt: null }), fmt)[2]?.text).toBe('After you take over, the plan runs only once you tap “Run now”.');
	});
	it('a kept schedule and the next cron run say nothing', () => {
		for (const schedule of ['kept', 'next_cron'] as const) {
			const k = kinds(preview({ schedule, dueAt: '2026-11-02T08:00:00.000Z' }));
			expect(k.some((x) => x === 'missed' || x === 'partial')).toBe(false);
		}
	});
});

describe('the order of the confirmation', () => {
	it('is T-1, F2, T-2, T-3, T-4|T-5, T-6', () => {
		const p = preview({
			members: [wfMember(['created', 'workflow-created'])],
			workflow: { id: 'w', name: 'W', takenOver: true },
			memberChanges: [{ id: '1', title: 'P1', before: 'mandate:ida@x.ch', after: null, runsNoMore: false }],
			connections: [{ id: 'c', profile: 'apf_1', provider: 'S', account: 'a', by: 'ida@x.ch' }],
			schedule: 'run_now_only_partial',
			dueAt: '2026-11-02T08:00:00.000Z',
		});
		// The member's workflow role is said by F2, so its own line goes (ux).
		expect(kinds(p)).toEqual(['role', 'f2', 'member_change', 'connection', 'runs_as_owner', 'missed', 'partial']);
	});
});

describe('helpers', () => {
	it('a mandate tag reads as its address', () => {
		expect([nameOfTag('mandate:ida@x.ch'), nameOfTag('owner')]).toEqual(['ida@x.ch', 'owner']);
	});
	it('five plans are named in full, six are cut', () => {
		expect(plainText(planList(['1', '2', '3', '4', '5']))).toBe('1, 2, 3, 4, 5');
		setLocale('en');
		expect(plainText(planList(['1', '2', '3', '4', '5', '6', '7']))).toBe('1, 2, 3, 4, 5 and 2 more');
	});
	it('past five, the rest is folded as one piece that carries every remaining title in its own box', () => {
		const folded = segments(planList(['1', '2', '3', '4', '5', '6', '7'])).filter((p) => p.more !== undefined);
		expect(folded.length).toBe(1);
		expect(folded[0]!.more!.n).toBe(2);
		expect(folded[0]!.more!.pieces).toEqual([{ text: ', ', foreign: false }, { text: '6', foreign: true }, { text: ', ', foreign: false }, { text: '7', foreign: true }]);
		// Five or fewer fold nothing.
		expect(segments(planList(['1', '2', '3', '4', '5'])).some((p) => p.more !== undefined)).toBe(false);
	});
	it('a title cannot open or close a fold of its own: its fold marks are printed as their code points', () => {
		const c = (cp: number): string => String.fromCodePoint(cp);
		const line = planList([`a${c(0xe002)}b${c(0xe003)}`]);
		expect(segments(line)).toEqual([{ text: 'a<U+E002>b<U+E003>', foreign: true }]);
	});
	it('fold marks around text that names no plan fold nothing, and a lone mark is dropped', () => {
		const c = (cp: number): string => String.fromCodePoint(cp);
		expect(segments(`a${c(0xe002)}x${c(0xe003)}b`)).toEqual([{ text: 'a', foreign: false }, { text: 'x', foreign: false }, { text: 'b', foreign: false }]);
		expect(segments(`a${c(0xe002)}b`)).toEqual([{ text: 'ab', foreign: false }]);
	});
	it('a fold with no title in it folds nothing, even one that holds only the commas a list has', () => {
		const c = (cp: number): string => String.fromCodePoint(cp);
		expect(segments(`a${c(0xe002)}${c(0xe003)}b`).some((p) => p.more !== undefined)).toBe(false);
		expect(segments(`a${c(0xe002)}, ${c(0xe003)}b`).some((p) => p.more !== undefined)).toBe(false);
	});
	it('fold marks around lynox words fold nothing, even with a value among them', () => {
		const c = (cp: number): string => String.fromCodePoint(cp);
		const line = `a${c(0xe002)} was not run, ${shownValue('P6')}${c(0xe003)}`;
		expect(segments(line).some((p) => p.more !== undefined)).toBe(false);
		expect(plainText(line)).toBe('a was not run, P6');
	});
});

describe('the refusals at the button', () => {
	const opts = { workflow: null, managed: false, fallback: 'engine text' };
	it('each code has its sentence; the plan stays paused where it is paused', () => {
		expect(refusalText('changed', opts)).toBe('Der Plan hat sich geändert, während du ihn angesehen hast. Unten steht der neue Stand. Prüf ihn und übernimm ihn dann.');
		expect(refusalText('running', opts)).toBe('Ein Lauf dieses Plans oder eines anderen Plans auf demselben Workflow ist noch nicht zu Ende. Versuch es in ein paar Minuten noch einmal. Der Plan bleibt pausiert.');
		expect(refusalText('nothing_to_take_over', opts)).toBe('Dieser Plan muss nicht mehr übernommen werden. Die Liste ist aktualisiert.');
		expect(refusalText('bulk', opts)).toBe('Einen Massenlauf musst du nicht übernehmen: Ihn hat kein Helfer eingerichtet.');
	});
	it('unreadable names the workflow when the preview had one', () => {
		expect(refusalText('unreadable', { ...opts, workflow: 'Rechnungen' })).toBe('lynox kann nicht lesen, wer den Workflow Rechnungen eingerichtet hat, und kann den Plan darum nicht übernehmen. Du kannst ihn abschliessen oder löschen. Der Plan bleibt pausiert.');
		expect(refusalText('unreadable', opts)).toBe('lynox kann nicht lesen, wer den Workflow dieses Plans eingerichtet hat, und kann den Plan darum nicht übernehmen. Du kannst ihn abschliessen oder löschen. Der Plan bleibt pausiert.');
	});
	it('a lasting failure points to support only on a managed instance', () => {
		const self = refusalText('unrecorded', opts);
		expect(self).toBe('Die Übernahme lässt sich gerade nicht im Instanz-Protokoll festhalten. Darum hat lynox den Plan nicht übernommen; er bleibt pausiert. Versuch es in ein paar Minuten noch einmal.');
		expect(refusalText('unrecorded', { ...opts, managed: true })).toBe(`${self} Bleibt es so, schreib an support@lynox.ai.`);
		expect(refusalText('prompts', opts)).not.toContain('support@');
		expect(refusalText('prompts', { ...opts, managed: true }).endsWith('Bleibt es so, schreib an support@lynox.ai.')).toBe(true);
	});
	it('a code the view does not know keeps the engine\'s text', () => {
		expect(refusalText('not_available', opts)).toBe('engine text');
		expect(refusalText('something_new', opts)).toBe('engine text');
	});
});

describe('the notices above the plans, with the full address', () => {
	const end = (email: string, reason: 'expired' | 'revoked', warned = false) => ({ email, reason, ends_at: '2026-10-31T00:00:00.000Z', warned });
	it('one per ended access, counted over the paused plans', () => {
		const plans = [{ title: 'A', paused_ended: [end('ida@example.invalid', 'expired')] }, { title: 'B', paused_ended: [end('ida@example.invalid', 'expired'), end('bo@x.ch', 'revoked')] }, { title: 'C' }];
		expect(endedNotices(plans, fmt)).toEqual([
			'Für ida@example.invalid war ein Zugang bis zum [2026-10-31] eingetragen. Seitdem sind 2 Pläne pausiert, an denen ida@example.invalid etwas angelegt oder geändert hat. Übernimm jeden Plan, der weiterlaufen soll. Das gilt auch, wenn der Zugang inzwischen verlängert wurde: Die Pläne laufen erst wieder, wenn du sie übernimmst. Eine Vorwarnung gab es nicht.',
			'Der Zugang von bo@x.ch wurde widerrufen. Am Plan „B“ hat bo@x.ch etwas angelegt oder geändert, er ist darum pausiert. Übernimm ihn, wenn er weiterlaufen soll.',
		]);
	});
	it('an expiry says there was no advance notice only when none came; a revocation never', () => {
		setLocale('en');
		const [unwarned, warned, revoked] = [end('a@x.ch', 'expired'), end('b@x.ch', 'expired', true), end('c@x.ch', 'revoked')].map((e) => endedNotices([{ title: 'Wochenreport', paused_ended: [e] }], fmt)[0]!);
		expect(unwarned.endsWith(' There was no advance notice.')).toBe(true);
		expect(warned).toBe('b@x.ch had access until [2026-10-31]. Since then, the plan “Wochenreport” in which b@x.ch created or changed something is paused. Take it over if it should keep running. This also applies if the access has since been extended: the plan only runs again once you take it over.');
		expect(revoked).not.toContain('advance notice');
	});
});

describe('the marks around a value someone else wrote', () => {
	it('splits a sentence at a whole pair only; a mark without its partner is dropped and stays text', () => {
		expect(segments('a b c')).toEqual([{ text: 'a ', foreign: false }, { text: 'b', foreign: true }, { text: ' c', foreign: false }]);
		expect(segments('a b c')).toEqual([{ text: 'a b c', foreign: false }]);
		expect(segments('a b c')).toEqual([{ text: 'a b c', foreign: false }]);
		expect(plainText(`x ${shownValue('y')} z`)).toBe('x y z');
	});
});

describe('a value that holds the typed text of a printed code point', () => {
	// Built from code points, so the source holds no raw invisible character.
	const c = (point: number): string => String.fromCodePoint(point);
	it('shows it apart from a value with the character itself, in every form a value is shown', () => {
		const typed = 'Ended<U+202E>one';
		const real = `Ended${c(0x202e)}one`;
		for (const show of [shownValue, wholeValue, shownWhole]) {
			expect(show(typed), show.name).not.toBe(show(real));
			expect(plainText(show(typed)), show.name).toBe('Ended<U+003C>U+202E>one');
			expect(plainText(show(real)), show.name).toBe('Ended<U+202E>one');
		}
	});

	it('shows a value with whitespace that is printed apart from one with a plain space, in every form a value is shown', () => {
		for (const point of [0x000b, 0x000c, 0x2028, 0x2029, 0xfeff]) {
			const hidden = `Ended${c(point)}one`;
			for (const show of [shownValue, wholeValue, shownWhole]) {
				expect(show(hidden), `${show.name} ${point}`).not.toBe(show('Ended one'));
				expect(plainText(show(hidden)), `${show.name} ${point}`).toBe(`Ended<U+${point.toString(16).toUpperCase().padStart(4, '0')}>one`);
			}
		}
	});

	it('shows the typed text of a printed mark apart from the mark itself', () => {
		const typed = 'a<U+E000>b';
		const real = `a${c(0xe000)}b`;
		expect(shownValue(typed)).not.toBe(shownValue(real));
		expect(plainText(shownValue(real))).toBe('a<U+E000>b');
		expect(plainText(shownValue(typed))).toBe('a<U+003C>U+E000>b');
	});
});

describe('Run now\'s toast: whose access ended, where no box can be drawn', () => {
	// Built from code points, so the source holds no raw invisible character.
	const c = (cp: number): string => String.fromCodePoint(cp);
	it('prints each name\'s hidden characters instead of reading them, and folds its whitespace', () => {
		expect(pausedWhoText([`ida${c(0x202e)}moc.example.invalid`, `  max@example.invalid${c(0x00ad)} `]))
			.toBe('ida<U+202E>moc.example.invalid, max@example.invalid<U+00AD>');
	});
	it('names no one for an empty or missing list, so the toast says it without a name', () => {
		expect(pausedWhoText(undefined)).toBe('');
		expect(pausedWhoText([])).toBe('');
		expect(pausedWhoText(['   '])).toBe('');
	});
	it('leaves out a blank name beside a real one, so the list has no empty place', () => {
		expect(pausedWhoText(['ida@example.invalid', '  ', 'max@example.invalid'])).toBe('ida@example.invalid, max@example.invalid');
	});
	it('CONTROL: a plain address stays as it is', () => {
		expect(pausedWhoText(['ida@example.invalid'])).toBe('ida@example.invalid');
	});
});

describe('a person a person erasure took the address of (engine sends no address)', () => {
	it('is named "gelöschte Person" in the box where the address stood, in the notice, the dialog and the toast', () => {
		const notice = markedNotices([{ title: 'Wochenreport', paused_ended: [{ email: '', reason: 'revoked', ends_at: '2026-01-01T00:00:00.000Z', warned: false }] }], fmt)[0]!;
		expect(notice).toContain(shownValue('gelöschte Person'));
		const lines = markedLines(preview({ members: [{ name: '', roles: ['created'], ended: true, reason: 'revoked' }], connections: [{ id: 'c', profile: 'CRM', provider: 'crm.example', account: 'x', by: '' }] }), fmt);
		const text = lines.map((l) => l.text).join('\n');
		expect(text).toContain(shownValue('gelöschte Person'));
		expect(text).not.toContain('~');
		expect(pausedWhoText([''])).toBe('gelöschte Person');
		setLocale('en');
		expect(pausedWhoText(['', 'ida@x.ch'])).toBe('deleted person, ida@x.ch');
	});
});
