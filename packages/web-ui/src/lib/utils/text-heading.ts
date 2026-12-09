import { t, tf } from '../i18n.svelte.js';
import { shownWhole } from './plan-takeover.js';

/** Which text of a plan a heading stands over: a run's instruction, a reminder, a backup's name. */
export type PlanTextKind = 'instruction' | 'reminder' | 'backup';

/** The writer of a plan's text the engine records (`text_by`) when the model wrote it. */
const MODEL_WRITER = 'lynox';
const OWNER_WRITER = 'owner';
const MANDATE_TAG = 'mandate:';
/** What the engine sends after the prefix for a person a person erasure deleted (`shownTextBy`). */
const ERASED_MARK = '~';

/** The five headings of each text, by who wrote it and who reads it. */
const KEYS: Record<PlanTextKind, { model: string; member: string; you: string; owner: string; plain: string }> = {
	instruction: {
		model: 'triggers.instruction',
		member: 'triggers.instruction_by_member',
		you: 'triggers.instruction_by_you',
		owner: 'triggers.instruction_by_owner',
		plain: 'triggers.instruction_plain',
	},
	reminder: {
		model: 'stamp.reminder',
		member: 'stamp.reminder_by_member',
		you: 'stamp.reminder_by_you',
		owner: 'stamp.reminder_by_owner',
		plain: 'stamp.reminder_plain',
	},
	backup: {
		model: 'stamp.backup_name',
		member: 'stamp.backup_name_by_member',
		you: 'stamp.backup_name_by_you',
		owner: 'stamp.backup_name_by_owner',
		plain: 'stamp.backup_name_plain',
	},
};

export interface PlanTextHeading {
	/** The heading above the text, lynox's own words only. */
	heading: string;
	/** The address of the person with access who entered the text, when the reader may know it. */
	by: string | null;
	/** The line under the heading that names that person, the address set apart; null without one. */
	byLine: string | null;
}

/**
 * The heading over a plan's text, by who wrote it (`text_by` as the route sends it) and who reads it
 * (`readerTag`: `owner`, `mandate:<own address>`, or null when the reader is not known):
 *  - the reader wrote it: "entered by you", the owner and a person with access alike.
 *  - `lynox`: the model wrote it, the heading says so.
 *  - `owner`, read by anyone else: "entered by the owner".
 *  - another person with access (`mandate:<address>`): the heading says a person with access
 *    entered it, and a line of its own under it names them. A tag the engine hid from this reader
 *    (sent as the bare prefix) names no one, and then there is no line at all. A person a person
 *    erasure deleted (sent as the prefix and the bare mark, `mandate:~`) is named as a deleted
 *    person, as plan author marks name them.
 *  - nothing, or a value no writer produces (a row from before the engine recorded it): the plain
 *    heading, which claims no writer.
 */
export function planTextHeading(kind: PlanTextKind, textBy: unknown, readerTag: string | null | undefined): PlanTextHeading {
	const keys = KEYS[kind];
	const plain = (key: string): PlanTextHeading => ({ heading: t(key), by: null, byLine: null });
	if (typeof textBy !== 'string' || textBy === '') return plain(keys.plain);
	// A bare prefix is a hidden tag, never the reader's own.
	if (textBy === readerTag && textBy !== MANDATE_TAG) return plain(keys.you);
	if (textBy === MODEL_WRITER) return plain(keys.model);
	if (textBy === OWNER_WRITER) return plain(keys.owner);
	if (textBy.startsWith(MANDATE_TAG)) {
		const address = textBy.slice(MANDATE_TAG.length).trim();
		if (address === ERASED_MARK) return { heading: t(keys.member), by: null, byLine: tf('triggers.text_entered_by', { by: shownWhole(t('mandate.deleted')) }) };
		const by = address === '' ? null : address;
		return { heading: t(keys.member), by, byLine: by === null ? null : tf('triggers.text_entered_by', { by: shownWhole(by) }) };
	}
	return plain(keys.plain);
}
