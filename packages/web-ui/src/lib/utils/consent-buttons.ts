import type { ConsentAction, ConsentKey, ConsentKind } from '../contract/prompt.js';

/**
 * The buttons of a tool's confirmation card (mail, Google, memory, plan): each sends its key,
 * and only the label is in the page's language. The guard and the deep consent keep their own
 * cards. How a button looks says what it does: the action itself, in red when it deletes or
 * retires, and cancelling as the quiet one.
 */
export type ConsentTone = 'primary' | 'danger' | 'secondary';

export interface ConsentButton {
	readonly key: ConsentKey;
	/** The i18n key of its label. */
	readonly label: string;
	readonly tone: ConsentTone;
}

/** The kinds drawn by this card: a tool's own confirmation, its question rendered as markdown. */
export type ToolConsentKind = Exclude<ConsentKind, 'guard' | 'guard-read' | 'guard-door' | 'deep'>;

export function isToolConsent(kind: ConsentKind | undefined): kind is ToolConsentKind {
	return kind !== undefined && !isGuardConsent(kind) && kind !== 'deep';
}

/** The guard's own yes/no card: its plain question, its read question that also offers a yes
 *  for further reads of the host in this chat (`guard-read`), and its question at a plugin's door
 *  that also offers to treat that door on that shop like other writes (`guard-door`). */
export function isGuardConsent(kind: ConsentKind | undefined): kind is 'guard' | 'guard-read' | 'guard-door' {
	return kind === 'guard' || kind === 'guard-read' || kind === 'guard-door';
}

const CANCEL: ConsentButton = { key: 'cancel', label: 'chat.consent_cancel', tone: 'secondary' };
const WRITE_AS_TEXT: ConsentButton = { key: 'as-text', label: 'chat.consent.write_text', tone: 'primary' };
const DONT_WRITE: ConsentButton = { key: 'cancel', label: 'chat.consent.dont_write', tone: 'secondary' };

export function consentButtons(kind: ToolConsentKind, action?: ConsentAction): ConsentButton[] {
	switch (kind) {
		case 'send': return [{ key: 'send', label: 'chat.consent.send', tone: 'primary' }, CANCEL];
		case 'google': return [{
			key: 'confirm',
			label: action !== undefined ? `chat.consent.action.${action}` : 'chat.consent.confirm',
			tone: action === 'delete' ? 'danger' : 'primary',
		}, CANCEL];
		case 'merge': return [{ key: 'merge', label: 'chat.consent.merge', tone: 'primary' }, CANCEL];
		case 'apply': return [{ key: 'apply', label: 'chat.consent.apply', tone: 'primary' }, CANCEL];
		case 'retire': return [{ key: 'retire', label: 'chat.consent.retire', tone: 'danger' }, CANCEL];
		case 'plan': return [
			{ key: 'proceed', label: 'chat.consent.proceed', tone: 'primary' },
			{ key: 'adjust', label: 'chat.consent.adjust', tone: 'secondary' },
			CANCEL,
		];
		// Cells from content outside the chat: writing them as text is the choice that runs no
		// formula, so it leads as the primary one. Writing formulas is not red: red is kept for
		// deleting, and the question's text carries the warning. The way out says that nothing is written.
		case 'formula': return [WRITE_AS_TEXT, { key: 'as-formulas', label: 'chat.consent.write_formulas', tone: 'secondary' }, DONT_WRITE];
		case 'formula-text': return [WRITE_AS_TEXT, DONT_WRITE];
	}
}
