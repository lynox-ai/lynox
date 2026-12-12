import { t, tf } from '../i18n.svelte.js';
import { memberChangeLines, nameOfTag, personName, SHOWN, WHOLE, shownValue, wholeValue, type TakeoverMemberChange, type ValueStyle } from './plan-takeover.js';
import { parseStampPreview, type StampChanges, type StampPreview, type StampStep } from './workflow-stamp.js';

/**
 * The owner's takeover of a workflow from the library, as the view shows it: the preview of
 * `GET /api/workflows/:id/takeover-preview` read whole, the lines of the dialog in their order, and
 * what each refusal of `POST …/takeover` says. Pure, so every form of a sentence has its test (a
 * Svelte component cannot be imported in every test here, `run-notice.ts`).
 */

export interface WorkflowTakeoverMark {
	name: string;
	role: 'workflow-created' | 'workflow-edited';
	ended: boolean;
	/** A mark without a grant id: whose access it was cannot be told. */
	undetermined: boolean;
}

export interface WorkflowTakeoverConnection {
	profileId: string;
	provider: string;
	account: string | null;
	/** The address of the person who connected it. */
	by: string;
}

export interface WorkflowTakeoverStep extends StampStep {
	/** The step's call goes to a profile someone with access connected. */
	foreignConnection: boolean;
	/** That profile's id, when the engine could read it off the call. */
	connectionProfile: string | null;
	/** The call's target is set only when it runs: it may use a connection someone with access made. */
	targetAtRun: boolean;
}

export interface WorkflowTakeoverPreview extends Omit<StampPreview, 'steps'> {
	workflow: { id: string; name: string };
	steps: WorkflowTakeoverStep[];
	marks: WorkflowTakeoverMark[];
	memberChanges: TakeoverMemberChange[];
	alsoReleased: Array<{ id: string; title: string }>;
	stillPaused: Array<{ id: string; title: string }>;
	lapsing: Array<{ id: string; title: string }>;
	connections: WorkflowTakeoverConnection[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function plans(v: unknown): Array<{ id: string; title: string }> | null {
	if (!Array.isArray(v)) return null;
	const out: Array<{ id: string; title: string }> = [];
	for (const p of v) {
		if (!isRecord(p) || typeof p['id'] !== 'string' || typeof p['title'] !== 'string') return null;
		out.push({ id: p['id'], title: p['title'] });
	}
	return out;
}

/**
 * The preview as the view may show it, or null for an answer that is not one. As with the stamp
 * (`parseStampPreview`), anything it cannot read whole makes the whole preview unreadable: the
 * takeover is sent with a digest over everything shown, so nothing may be dropped silently.
 */
export function parseWorkflowTakeoverPreview(body: unknown): WorkflowTakeoverPreview | null {
	const stamp = parseStampPreview(body);
	if (stamp === null || !isRecord(body) || !Array.isArray(body['steps'])) return null;
	const wf = body['workflow'];
	if (!isRecord(wf) || typeof wf['id'] !== 'string' || typeof wf['name'] !== 'string') return null;
	const workflow = { id: wf['id'], name: wf['name'] };
	const rawSteps = body['steps'] as unknown[];
	const steps: WorkflowTakeoverStep[] = [];
	for (let i = 0; i < stamp.steps.length; i++) {
		const raw = rawSteps[i];
		if (!isRecord(raw) || typeof raw['foreignConnection'] !== 'boolean') return null;
		const profile = raw['connectionProfile'];
		if (profile !== undefined && profile !== null && typeof profile !== 'string') return null;
		const atRun = raw['targetAtRun'];
		if (atRun !== undefined && typeof atRun !== 'boolean') return null;
		// A target set only when it runs is a marked step without a profile, nothing else.
		if (atRun === true && (!raw['foreignConnection'] || typeof profile === 'string')) return null;
		steps.push({ ...stamp.steps[i]!, foreignConnection: raw['foreignConnection'], connectionProfile: typeof profile === 'string' ? profile : null, targetAtRun: atRun === true });
	}
	if (!Array.isArray(body['marks'])) return null;
	const marks: WorkflowTakeoverMark[] = [];
	for (const m of body['marks'] as unknown[]) {
		if (!isRecord(m) || typeof m['name'] !== 'string' || typeof m['ended'] !== 'boolean') return null;
		if (m['role'] !== 'workflow-created' && m['role'] !== 'workflow-edited') return null;
		marks.push({ name: m['name'], role: m['role'], ended: m['ended'], undetermined: m['undetermined'] === true });
	}
	if (!Array.isArray(body['memberChanges'])) return null;
	const memberChanges: TakeoverMemberChange[] = [];
	for (const c of body['memberChanges'] as unknown[]) {
		if (!isRecord(c) || typeof c['id'] !== 'string' || typeof c['title'] !== 'string') return null;
		const before = c['before'];
		const after = c['after'];
		if ((before !== null && typeof before !== 'string') || (after !== null && typeof after !== 'string')) return null;
		memberChanges.push({ id: c['id'], title: c['title'], before, after, runsNoMore: c['runsNoMore'] === true });
	}
	const alsoReleased = plans(body['alsoReleased']);
	const stillPaused = plans(body['stillPaused']);
	const lapsing = plans(body['lapsing']);
	if (alsoReleased === null || stillPaused === null || lapsing === null) return null;
	if (!Array.isArray(body['connections'])) return null;
	const connections: WorkflowTakeoverConnection[] = [];
	for (const c of body['connections'] as unknown[]) {
		if (!isRecord(c) || typeof c['profileId'] !== 'string' || typeof c['by'] !== 'string' || typeof c['provider'] !== 'string') return null;
		const account = c['account'];
		if (account !== null && typeof account !== 'string') return null;
		connections.push({ profileId: c['profileId'], provider: c['provider'], account, by: c['by'] });
	}
	return { ...stamp, workflow, steps, marks, memberChanges, alsoReleased, stillPaused, lapsing, connections };
}

/** The line of one mark in the dialog's head: who, in which role, and whether their access ended. */
export function markLine(m: WorkflowTakeoverMark, as: ValueStyle = SHOWN): string {
	if (m.undetermined) return t(m.role === 'workflow-created' ? 'workflow_library.takeover.undetermined.created' : 'workflow_library.takeover.undetermined.edited');
	const who = tf(m.role === 'workflow-created' ? 'takeover.role.created' : 'takeover.role.edited', { name: as.value(personName(m.name)) });
	return `${who} · ${m.ended ? t('workflow_library.takeover.access_ended') : t('workflow_library.takeover.still_access')}`;
}

/**
 * The sentence for the steps whose target is set only when they run: each by its task, the list
 * folded past five, or none when it is every step of the workflow. It names no person: such a step
 * may reach anyone's connection, not only those the preview lists, so a name would say too little;
 * and a sentence that never names one does not change when the person behind a connection does.
 * Without a sentence on a connection before it, it says where to connect the service.
 */
function atRunSentence(p: Pick<WorkflowTakeoverPreview, 'steps'>, steps: readonly WorkflowTakeoverStep[], afterConnection: boolean, as: ValueStyle): string {
	const all = steps.length === p.steps.length && steps.length > 1;
	const one = steps.length === 1 || all;
	const end = afterConnection ? t('workflow_library.takeover.at_run.end') : t(one ? 'workflow_library.takeover.at_run.end_where_one' : 'workflow_library.takeover.at_run.end_where_many');
	if (all) return tf('workflow_library.takeover.at_run.all', { end });
	if (steps.length === 1) return tf('workflow_library.takeover.at_run.one', { step: as.value(steps[0]!.task), end });
	return tf('workflow_library.takeover.at_run.many', { steps: as.list(steps.map((s) => s.task)), end });
}

/** The note at a step whose call uses a connection someone with access made; named only when that connection is one the preview names. */
export function stepConnectionNote(p: Pick<WorkflowTakeoverPreview, 'connections'>, step: WorkflowTakeoverStep): string | null {
	if (!step.foreignConnection) return null;
	// Which connection it uses shows only when it runs: the sentence below names it, not a note.
	if (step.targetAtRun) return null;
	const by = step.connectionProfile === null ? undefined : p.connections.find((c) => c.profileId === step.connectionProfile)?.by;
	return by === undefined ? t('workflow_library.takeover.step_connection_unnamed') : tf('workflow_library.takeover.step_connection', { name: shownValue(by) });
}

const ids = (plans: ReadonlyArray<{ id: string }>): string[] => plans.map((x) => x.id);

/** One sentence below the steps; `kind` names the part of the dialog it is. */
export interface WorkflowTakeoverLine {
	kind: 'connection' | 'connection_at_run' | 'member_change' | 'lapsing' | 'released' | 'paused' | 'afterwards';
	text: string;
	/**
	 * What the sentence is about, for telling two versions of it apart: the ids of the plans it
	 * names, or the connection's profile (`profile:<id>`); `at-run` for the one sentence on the
	 * steps whose target is set when they run. Empty for the closing sentence, which never changes.
	 */
	about: readonly string[];
	/** A lapsing sentence said right after the sentence that names its plans, not one of its own. */
	trailing?: true;
}

/**
 * Every sentence below the steps, in the order of the design: the connections that are no longer
 * used, the plans that then run for someone else, the plans whose allowed connections lapse, the
 * plans that run again, the plans that stay paused, and who may start the workflow afterwards.
 * A connection gets its sentence only where a marked step uses it: the sentence speaks of the
 * marked steps. Steps whose target is set only when it runs get one sentence of their own,
 * after those. A plan that stays paused runs for no one, so it is not one that runs for someone
 * else: it gets only its sentence that it stays paused. A plan that runs again and then runs under
 * the owner's name instead of a person's gets one sentence that says both. A plan that runs again
 * and then runs under another person's name is said twice: once among the plans that run again,
 * once with whom it runs for. A plan whose allowed connections lapse is said right after the
 * sentence that names it among the plans that run again; one that does not run again gets its own
 * sentence before those.
 */
export function workflowTakeoverLines(p: WorkflowTakeoverPreview, as: ValueStyle = SHOWN): WorkflowTakeoverLine[] {
	const lines: WorkflowTakeoverLine[] = [];
	const used = new Set(p.steps.filter((s) => s.foreignConnection && s.connectionProfile !== null).map((s) => s.connectionProfile));
	for (const c of p.connections) {
		if (!used.has(c.profileId)) continue;
		lines.push({
			kind: 'connection',
			about: [`profile:${c.profileId}`],
			text: tf('workflow_library.takeover.connection', {
				name: as.value(personName(c.by)),
				provider: as.value(c.provider),
				// The account in brackets, unless it is the person's own address, already named.
				account: c.account !== null && c.account !== '' && c.account.toLowerCase() !== c.by.toLowerCase() ? ` (${as.value(c.account)})` : '',
			}),
		});
	}
	// Steps whose target is set only when it runs: which connection they use shows only then. One
	// sentence names them all, after the ones above, and only when there is such a step: a step
	// without a note is either named here or reaches no one's connection.
	const atRun = p.steps.filter((s) => s.foreignConnection && s.targetAtRun);
	if (atRun.length > 0) lines.push({ kind: 'connection_at_run', about: ['at-run'], text: atRunSentence(p, atRun, lines.length > 0, as) });
	const paused = new Set(p.stillPaused.map((s) => s.id));
	const released = new Set(p.alsoReleased.map((r) => r.id));
	// Released and then run under the owner's name instead of a person's: one sentence for both.
	const toOwner = p.memberChanges.filter((c) => released.has(c.id) && !paused.has(c.id) && !c.runsNoMore && c.before !== null && c.after === null);
	const saidWithRelease = new Set(toOwner.map((c) => c.id));
	for (const line of memberChangeLines(p.memberChanges.filter((c) => !paused.has(c.id) && !saidWithRelease.has(c.id)), new Set(), as)) lines.push({ kind: 'member_change', about: line.about ?? [], text: line.text });
	// A plan that lapses and is named in a sentence of plans that run again is said right after that
	// sentence; the others in a sentence of their own, here.
	const lapsingIds = new Set(p.lapsing.map((l) => l.id));
	const lapsingAlone = p.lapsing.filter((l) => !released.has(l.id));
	if (lapsingAlone.length === 1) lines.push({ kind: 'lapsing', about: ids(lapsingAlone), text: tf('workflow_library.takeover.lapsing_one', { plan: as.value(lapsingAlone[0]!.title) }) });
	else if (lapsingAlone.length > 1) lines.push({ kind: 'lapsing', about: ids(lapsingAlone), text: tf('workflow_library.takeover.lapsing_many', { plans: as.list(lapsingAlone.map((l) => l.title)) }) });
	const saidLapsing = new Set<string>();
	// After a sentence naming `named`, the plans among them whose allowed connections lapse.
	const lapsingAfter = (named: ReadonlyArray<{ id: string; title: string }>): void => {
		const these = named.filter((n) => lapsingIds.has(n.id) && !saidLapsing.has(n.id));
		for (const n of these) saidLapsing.add(n.id);
		if (these.length === 0) return;
		const text = named.length === 1
			? t('workflow_library.takeover.lapsing_after_same')
			: these.length === 1
				? tf('workflow_library.takeover.lapsing_after_one', { plan: as.value(these[0]!.title) })
				: tf('workflow_library.takeover.lapsing_after_many', { plans: as.list(these.map((n) => n.title)) });
		lines.push({ kind: 'lapsing', about: ids(these), trailing: true, text });
	};
	const byPerson = new Map<string, Array<{ id: string; title: string }>>();
	for (const c of toOwner) byPerson.set(c.before!, [...(byPerson.get(c.before!) ?? []), { id: c.id, title: c.title }]);
	for (const [before, named] of byPerson) {
		const person = as.value(personName(nameOfTag(before)));
		lines.push({
			kind: 'released',
			about: ids(named),
			text: named.length === 1
				? tf('workflow_library.takeover.released_owner_one', { plan: as.value(named[0]!.title), person })
				: tf('workflow_library.takeover.released_owner_many', { plans: as.list(named.map((n) => n.title)), person }),
		});
		lapsingAfter(named);
	}
	const rest = p.alsoReleased.filter((r) => !saidWithRelease.has(r.id));
	if (rest.length === 1) lines.push({ kind: 'released', about: ids(rest), text: tf('takeover.f2.released_one', { plan: as.value(rest[0]!.title) }) });
	else if (rest.length > 1) lines.push({ kind: 'released', about: ids(rest), text: tf('takeover.f2.released', { plans: as.list(rest.map((r) => r.title)) }) });
	lapsingAfter(rest);
	const where = { tab: t('hub.automation.triggers'), button: t('takeover.button') };
	if (p.stillPaused.length === 1) lines.push({ kind: 'paused', about: ids(p.stillPaused), text: tf('workflow_library.takeover.paused_one', { plan: as.value(p.stillPaused[0]!.title), ...where }) });
	else if (p.stillPaused.length > 1) lines.push({ kind: 'paused', about: ids(p.stillPaused), text: tf('workflow_library.takeover.paused_many', { plans: as.list(p.stillPaused.map((s) => s.title)), ...where }) });
	lines.push({ kind: 'afterwards', about: [], text: t('workflow_library.takeover.afterwards') });
	return lines;
}

/**
 * A box of lines that were shown before and do not stand word for word any more, as they read then.
 * `at`: the position of the line in the new version it stands directly under (-1: above the first).
 */
export interface TakeoverRemovedBox {
	at: number;
	texts: readonly string[];
}

/** Which lines outside the stamp part differ from the version shown before. */
export interface TakeoverLineChanges {
	/** The workflow's name as the heading showed it before, when it reads differently now; else null. */
	nameBefore: string | null;
	/** Positions in `marks` (the lines above the stamp part) that are new or read differently. */
	marks: ReadonlySet<number>;
	/** The boxes of lines above the stamp part that are gone, by where they stand. */
	removedMarks: readonly TakeoverRemovedBox[];
	/** Positions in `workflowTakeoverLines` (the lines below it) that are new or read differently. */
	lines: ReadonlySet<number>;
	/** The boxes of lines below it that are gone, by where they stand. */
	removedLines: readonly TakeoverRemovedBox[];
}

/**
 * A line as it is compared (`key`), as it is shown (`text`), what kind of line it is (`kind`) and
 * what it is about (`about`: plan ids, a person, a connection's profile).
 * `readsOn`: set on the one line that names no plan; it means the plan of the line before it.
 */
interface Compared { key: string; text: string; kind: string; about: readonly string[]; readsOn?: boolean }

/**
 * The lines above and below the stamp part that are new, read differently or are gone, compared
 * by what they say: a line that only moved is not marked, and two lines that say the same thing
 * count twice. The one line that names no plan ("its connections allowed so far lapse") means the
 * plan of the line before it, so it is compared together with that line, and it is marked where
 * the line before it changed. Every other line says whom it means. The closing line says the same
 * in every version, so it is never marked.
 *
 * A line that is gone stands in a box directly under the line that follows it up, where that is
 * beyond doubt: it is the one line of its kind that is gone, one line of its kind is new or
 * changed, and both are about the same thing (a plan, a person or a connection they share).
 * Otherwise it stands where it stood: under the last line before it that is still there.
 *
 * Lines are compared, and gone lines shown, with every value whole and every list unfolded: two
 * values that differ only past the cut, or two lists that differ only in their folded part, would
 * otherwise read the same.
 * The line that names no plan never stands alone: with the line it read on from when that line
 * still stands, and in that line's box when that line is gone too, so "its" keeps what it means.
 */
export function takeoverLineChanges(before: WorkflowTakeoverPreview, after: WorkflowTakeoverPreview): TakeoverLineChanges {
	const compare = (was: readonly Compared[], now: readonly Compared[]): { changed: Set<number>; removed: TakeoverRemovedBox[] } => {
		const free = new Map<string, number[]>();
		was.forEach((s, j) => free.set(s.key, [...(free.get(s.key) ?? []), j]));
		const changed = new Set<number>();
		// Each line of the version shown that still stands, by its position now.
		const stands = new Map<number, number>();
		now.forEach((s, i) => {
			const j = free.get(s.key)?.shift();
			if (j === undefined) changed.add(i);
			else stands.set(j, i);
		});
		// The line that names no plan, gone with the line it read on from, stays in that line's box.
		const ownBox = (j: number): boolean => !(was[j]!.readsOn === true && j > 0 && !stands.has(j - 1));
		const count = (kinds: string[]): Map<string, number> => {
			const n = new Map<string, number>();
			for (const k of kinds) n.set(k, (n.get(k) ?? 0) + 1);
			return n;
		};
		const goneOfKind = count(was.flatMap((s, j) => (stands.has(j) || !ownBox(j) ? [] : [s.kind])));
		const newOfKind = count([...changed].map((i) => now[i]!.kind));
		const placed = new Map<number, number>();
		const boxes = new Map<number, string[]>();
		was.forEach((s, j) => {
			if (stands.has(j)) return;
			if (!ownBox(j)) {
				const at = placed.get(j - 1)!;
				boxes.get(at)!.push(s.text);
				placed.set(j, at);
				return;
			}
			// Under the line that follows it up only where that line is beyond doubt: one line of its
			// kind gone, one of its kind new or changed, and both about the same thing. Otherwise where it stood.
			let at = goneOfKind.get(s.kind) === 1 && newOfKind.get(s.kind) === 1 ? [...changed].find((i) => now[i]!.kind === s.kind) : undefined;
			if (at !== undefined && !now[at]!.about.some((x) => s.about.includes(x))) at = undefined;
			if (at === undefined) {
				at = -1;
				for (let k = j - 1; k >= 0; k--) {
					const n = stands.get(k);
					if (n !== undefined) { at = n; break; }
				}
			}
			const box = boxes.get(at) ?? [];
			// Here the line it read on from still stands (else it went into that line's box above).
			if (s.readsOn === true) box.push(was[j - 1]!.text);
			box.push(s.text);
			boxes.set(at, box);
			placed.set(j, at);
		});
		return { changed, removed: [...boxes].sort((a, b) => a[0] - b[0]).map(([at, texts]) => ({ at, texts })) };
	};
	const marksOf = (p: WorkflowTakeoverPreview): Compared[] => p.marks.map((m) => { const text = markLine(m, WHOLE); return { key: text, text, kind: m.role, about: m.undetermined ? [] : [`person:${m.name}`] }; });
	const same = t('workflow_library.takeover.lapsing_after_same');
	// The lapsing sentence said right after the one naming its plans is a kind of its own.
	const below = (p: WorkflowTakeoverPreview): Compared[] => workflowTakeoverLines(p, WHOLE).map((l, i, all) => {
		const prev = i === 0 ? undefined : all[i - 1]!.text;
		const kind = l.trailing === true ? 'lapsing_after' : l.kind;
		return l.kind === 'lapsing' && l.text === same && prev !== undefined
			? { key: `${prev}\n${l.text}`, text: l.text, kind, about: l.about, readsOn: true }
			: { key: l.text, text: l.text, kind, about: l.about };
	});
	const marks = compare(marksOf(before), marksOf(after));
	const lines = compare(below(before), below(after));
	return { nameBefore: wholeValue(before.workflow.name) !== wholeValue(after.workflow.name) ? before.workflow.name : null, marks: marks.changed, removedMarks: marks.removed, lines: lines.changed, removedLines: lines.removed };
}

/** Whether a reload after a change marks nothing anywhere: then the dialog says so in a line of its own. */
export function marksNothing(changes: StampChanges, lines: TakeoverLineChanges): boolean {
	return !changes.settings && changes.steps.size === 0 && changes.removed.length === 0 && lines.nameBefore === null
		&& lines.marks.size === 0 && lines.removedMarks.length === 0 && lines.lines.size === 0 && lines.removedLines.length === 0;
}

/** What an answer of `POST /api/workflows/:id/takeover` means for the view. */
export type WorkflowTakeoverOutcome =
	| { kind: 'taken_over'; stillOff: unknown }
	/** Something shown moved: the view loads the preview again and puts `text` above it. */
	| { kind: 'changed'; text: string }
	| { kind: 'failed'; text: string };

/** The refusals after which the dialog loads the preview again: what was shown moved. */
const RELOADS = new Set(['changed', 'stamp_refused']);
/** The refusals that do not pass by waiting or acting, and so name support where lynox hosts the instance. */
const TO_SUPPORT = new Set(['prompts', 'unrecorded', 'unreadable']);

/** Whether the sentence of `code` carries the support line where lynox hosts the instance: only then is it worth asking. */
export function refusalNamesSupport(code: string | undefined): boolean {
	return code !== undefined && TO_SUPPORT.has(code);
}

/**
 * Only a 2xx takes over. `changed` and `stamp_refused` reload; every other code has its sentence,
 * and a code the view does not know keeps the engine's text. `managed`: lynox hosts the instance,
 * so a lasting failure goes to support.
 */
export function takeoverOutcome(status: number, body: { code?: string; error?: string; stillOff?: unknown } | null, managed: boolean): WorkflowTakeoverOutcome {
	if (status >= 200 && status < 300) return { kind: 'taken_over', stillOff: body?.stillOff };
	const code = body?.code;
	const text = takeoverRefusalText(code, managed, body?.error ?? t('common.save_failed'));
	return code !== undefined && RELOADS.has(code) ? { kind: 'changed', text } : { kind: 'failed', text };
}

/** A refusal in the reader's language; `fallback` (the engine's sentence) for a code without one. */
export function takeoverRefusalText(code: string | undefined, managed: boolean, fallback: string): string {
	switch (code) {
		case 'mandate_live':
			// The answer does not say who has access again: the sentence without a name.
			return t('workflow_library.takeover.refused.mandate_live_unnamed');
		case 'changed':
		case 'stamp_refused':
		case 'running':
		case 'nothing_to_take_over':
			return t(`workflow_library.takeover.refused.${code}`);
		case 'prompts':
		case 'unrecorded':
		case 'unreadable':
			return managed ? `${t(`workflow_library.takeover.refused.${code}`)} ${t('takeover.refused.support')}` : t(`workflow_library.takeover.refused.${code}`);
		default:
			return fallback;
	}
}
