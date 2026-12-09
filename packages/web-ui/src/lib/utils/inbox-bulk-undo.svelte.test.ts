import { describe, it, expect, afterEach } from 'vitest';
import { setLocale } from '../i18n.svelte.js';
import { bulkUndoMessage } from './inbox-bulk-undo.js';

// The undo toast after a bulk hide says the mails stay in the mailbox; one mail reads as the single
// confirmation.

afterEach(() => setLocale('de'));

describe('bulkUndoMessage', () => {
	it('says for several hidden mails, in both languages, that the mailbox keeps them', () => {
		setLocale('de');
		expect(bulkUndoMessage('archived', 3)).toBe('3 nur in lynox ausgeblendet. Im Postfach bleiben die Mails unverändert.');
		setLocale('en');
		expect(bulkUndoMessage('archived', 3)).toBe('3 hidden in lynox only. The emails stay as they are in your mailbox.');
	});

	it('gives one hidden mail the single confirmation, not a plural with 1', () => {
		setLocale('de');
		expect(bulkUndoMessage('archived', 1)).toBe('Nur in lynox ausgeblendet. Im Postfach bleibt die Mail unverändert.');
		setLocale('en');
		expect(bulkUndoMessage('archived', 1)).toBe('Hidden in lynox only. The email stays as it is in your mailbox.');
	});

	it('keeps the snooze text for a bulk snooze of one or several', () => {
		setLocale('de');
		expect(bulkUndoMessage('snoozed', 1)).not.toContain('ausgeblendet');
		expect(bulkUndoMessage('snoozed', 2)).not.toContain('ausgeblendet');
	});
});
