import { t } from '../i18n.svelte.js';

/**
 * The text of the undo toast after a bulk action. Hiding changes nothing in the mailbox and the
 * text says so; one hidden mail reads as the single confirmation, not "1 … the emails".
 */
export function bulkUndoMessage(action: 'archived' | 'snoozed' | 'unhandled', count: number): string {
	const key = action === 'snoozed' ? 'inbox.bulk_undo_toast_snoozed'
		: count === 1 ? 'inbox.hide_mailbox_note' : 'inbox.bulk_undo_toast';
	return t(key).replace('{count}', String(count));
}
