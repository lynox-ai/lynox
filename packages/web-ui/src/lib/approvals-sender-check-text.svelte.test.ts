import { describe, expect, it } from 'vitest';
import { tfIn } from './i18n.svelte.js';

// The approval card's lines about the mail a reply answers, word for word in both languages.
describe('the approval card\'s sender check and bexio contact lines', () => {
	const cases: Array<[string, Record<string, string>, string, string]> = [
		['approvals.sender_check_confirmed', {},
			'Absender der Mail: Domain bestätigt (der empfangende Server hat die Domain des Absenders bestätigt, nicht die ganze Adresse)',
			'Sender of the mail: domain confirmed (the receiving server confirmed the sender\'s domain, not the whole address)'],
		['approvals.sender_check_unconfirmed', {},
			'Absender der Mail: nicht bestätigt (der empfangende Server bestätigt die Domain des Absenders nicht)',
			'Sender of the mail: not confirmed (the receiving server does not confirm the sender\'s domain)'],
		['approvals.sender_check_uncheckable', {},
			'Absender der Mail: nicht prüfbar (zu dieser Mail liegt kein Prüfergebnis des empfangenden Servers vor)',
			'Sender of the mail: not checkable (there is no result of the receiving server\'s check for this mail)'],
		['approvals.bexio_contact_contact', { address: 'a@x.example', names: 'N' },
			'In bexio: a@x.example steht bei Kontakt N', 'In bexio: a@x.example is the address of contact N'],
		['approvals.bexio_contact_contacts', { address: 'a@x.example', names: 'N, M' },
			'In bexio: a@x.example steht bei den Kontakten N, M', 'In bexio: a@x.example is the address of contacts N, M'],
		['approvals.bexio_contact_none', { address: 'a@x.example' },
			'In bexio: a@x.example steht bei keinem Kontakt', 'In bexio: a@x.example is not the address of any contact'],
		['approvals.bexio_contact_unavailable', { address: 'a@x.example' },
			'In bexio: a@x.example konnte nicht gesucht werden', 'In bexio: a@x.example could not be looked up'],
		['approvals.bexio_contact_name', { name: 'Kunde AG' }, '„Kunde AG“', '“Kunde AG”'],
	];
	it.each(cases)('%s', (key, vars, de, en) => {
		expect(tfIn('de', key, vars)).toBe(de);
		expect(tfIn('en', key, vars)).toBe(en);
	});
});
