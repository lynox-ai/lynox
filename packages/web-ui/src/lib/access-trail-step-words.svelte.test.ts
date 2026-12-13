import { describe, it, expect } from 'vitest';
import { stepWord, STEP_WORD_TABLES } from './access-trail-step-words.js';
import { t, setLocale, getLocale } from './i18n.svelte.js';
import { INSTANCE_WRITE_SITES, MANDATE_INSIDE_NON_WRITERS } from '../../../../src/core/mandate-tool-lock.js';

// Every step identifier the engine can write has a word; a new one without
// a word gets its group's fallback, never the raw identifier alone.

const FALLBACKS = ['fallback', 'fallback_outward', 'fallback_route', 'fallback_instance_create', 'fallback_instance_change',
	'fallback_instance_delete', 'fallback_instance_save', 'fallback_instance_move'];
const VERBS = ['create', 'change', 'delete', 'save', 'move'];

/** The instance sites that have no word of their own, for any verb. */
function unworded(sites: readonly string[]): string[] {
	return sites.filter((site) => VERBS.every((verb) => stepWord(`instance:${site}:${verb}`, null).key.startsWith('fallback')));
}

/** The tools that write outside and record it on the outward trail, by their own declaration. */
const OUTWARD_TOOLS = Object.entries(MANDATE_INSIDE_NON_WRITERS).filter(([, why]) => why.includes('recorded by the outward trail')).map(([tool]) => tool);

describe('every step the engine can write has a word', () => {
	it('has a word for every instance write site, and names no site the engine does not have', () => {
		expect(unworded(INSTANCE_WRITE_SITES)).toEqual([]);
		const named = Object.keys(STEP_WORD_TABLES.instance).map((k) => k.split(':')[0]!);
		expect(named.filter((site) => !(INSTANCE_WRITE_SITES as readonly string[]).includes(site))).toEqual([]);
	});

	it('finds a site without a word (control)', () => {
		expect(unworded([...INSTANCE_WRITE_SITES, 'calendar_sync#create'])).toEqual(['calendar_sync#create']);
	});

	it('has a word for every tool that writes outside', () => {
		expect(OUTWARD_TOOLS.length).toBeGreaterThan(0);
		const missing = OUTWARD_TOOLS.filter((tool) => tool !== 'http_request' && !Object.keys(STEP_WORD_TABLES.outward).some((k) => k.startsWith(`${tool}:`)));
		expect(missing).toEqual([]);
		expect(stepWord('http_request:PATCH+POST', 'api.example.invalid').key).toBe('http_write');
	});

	it('has DE and EN text for every word, fallback and approver', () => {
		const before = getLocale();
		try {
			const keys = [...new Set([...Object.values(STEP_WORD_TABLES).flatMap((table) => Object.values(table)), ...FALLBACKS,
				'mail_held', 'reply_held', 'http_write', 'approved_mail_sent_one', 'approved_mail_sent_many', 'approved_reply_sent_one',
				'approved_reply_sent_many', 'by_owner', 'by_mandate'])];
			for (const lang of ['de', 'en'] as const) {
				setLocale(lang);
				expect(keys.filter((k) => t(`access_trail.step.${k}`) === `access_trail.step.${k}`), lang).toEqual([]);
			}
		} finally {
			setLocale(before);
		}
	});
});

describe('the word of a step', () => {
	it('takes the verb where the site writes more than one kind', () => {
		expect(stepWord('instance:artifact_save#save:create', null).key).toBe('artifact_created');
		expect(stepWord('instance:artifact_save#save:save', null).key).toBe('artifact_saved');
		expect(stepWord('instance:api_setup#save:create', null).key).toBe('api_created');
		expect(stepWord('instance:api_setup#save:change', null).key).toBe('api_changed');
		expect(stepWord('instance:remember#create:create', 'knowledge').key).toBe('knowledge_remembered');
	});

	it('says an approved send with its recipients and who approved it', () => {
		expect(stepWord('mail_send:send', 'approval ap-1: mail_send, 3 recipients, approved by owner'))
			.toEqual({ key: 'approved_mail_sent_many', n: '3', by: 'owner' });
		expect(stepWord('mail_reply:reply', 'approval ap-2: mail_reply, 1 recipient, approved by mandate'))
			.toEqual({ key: 'approved_reply_sent_one', n: '1', by: 'mandate' });
	});

	it('says a mail held for approval as held, and one it cannot tell as either', () => {
		expect(stepWord('mail_send:send', 'mail_send to=<address>', 'awaits-approval').key).toBe('mail_held');
		expect(stepWord('mail_send:send', 'mail_send to=<address>').key).toBe('mail_sent_or_held');
		expect(stepWord('mail_reply:reply', 'mail_reply', 'awaits-approval').key).toBe('reply_held');
	});

	it('gives each group its fallback for an identifier without a word', () => {
		expect(stepWord('instance:calendar_sync#create:create', null).key).toBe('fallback_instance_create');
		expect(stepWord('instance:calendar_sync#create:merge', null).key).toBe('fallback');
		expect(stepWord('POST /api/tasks/:id/confirm', '/api/tasks/t-1/confirm').key).toBe('fallback_route');
		expect(stepWord('google_contacts:create', null).key).toBe('fallback_outward');
		expect(stepWord('something odd', null).key).toBe('fallback');
	});

	it('gives the fixed values and the routes their word', () => {
		expect(stepWord('store:token_refresh', 'store token refresh p1 (due)').key).toBe('store_token_renewed');
		expect(stepWord('plan:answer', 'prompt:p-1').key).toBe('question_answered');
		expect(stepWord('DELETE /api/sessions/:id', '/api/sessions/s-1').key).toBe('chat_closed');
		expect(stepWord('POST /api/sessions', '/api/sessions').key).toBe('chat_started');
	});
});
