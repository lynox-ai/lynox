import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stepWord, STEP_WORD_TABLES } from './access-trail-step-words.js';
import { t, setLocale, getLocale } from './i18n.svelte.js';
import { INSTANCE_WRITE_SITES, MANDATE_INSIDE_NON_WRITERS } from '../../../../src/core/mandate-tool-lock.js';

// The step identifiers the engine writes have a word: every instance site, every write action of a
// tool on the outward trail, and the approval form, each read from the engine's own code. A route
// has no central list, so a route without a word gets its group's fallback; no identifier is ever
// shown as its raw form alone.

const FALLBACKS = ['fallback', 'fallback_outward', 'fallback_route', 'fallback_instance_create', 'fallback_instance_change',
	'fallback_instance_delete', 'fallback_instance_save', 'fallback_instance_move'];
const VERBS = ['create', 'change', 'delete', 'save', 'move'];

/** The instance sites that have no word of their own, for any verb. */
function unworded(sites: readonly string[]): string[] {
	return sites.filter((site) => VERBS.every((verb) => stepWord(`instance:${site}:${verb}`, null).key.startsWith('fallback')));
}

/** The tools that write outside and record it on the outward trail, by their own declaration. */
const OUTWARD_TOOLS = Object.entries(MANDATE_INSIDE_NON_WRITERS).filter(([, why]) => why.includes('recorded by the outward trail')).map(([tool]) => tool);

/** An engine source file, as text. */
const source = (path: string): string => readFileSync(join(__dirname, '../../../../', path), 'utf8');

/** The actions a Google tool writes outside, from the `Set` its `outwardWrite` reads. */
function googleWrites(file: string, set: string): string[] {
	const text = source(`src/integrations/google/${file}`);
	const body = new RegExp(`const ${set} = new Set<[^>]+>\\(\\[([^\\]]*)\\]\\)`).exec(text)?.[1] ?? '';
	return [...body.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('the step identifiers the engine writes have a word', () => {
	it('has a word for every instance write site, and names no site the engine does not have', () => {
		expect(unworded(INSTANCE_WRITE_SITES)).toEqual([]);
		const named = Object.keys(STEP_WORD_TABLES.instance).map((k) => k.split(':')[0]!);
		expect(named.filter((site) => !(INSTANCE_WRITE_SITES as readonly string[]).includes(site))).toEqual([]);
	});

	it('finds a site without a word (control)', () => {
		expect(unworded([...INSTANCE_WRITE_SITES, 'calendar_sync#create'])).toEqual(['calendar_sync#create']);
	});

	it('has a word for every write action a Google tool records on the outward trail', () => {
		const writes = [
			...googleWrites('google-calendar.ts', 'CALENDAR_WRITE_ACTIONS').map((a) => `google_calendar:${a}`),
			...googleWrites('google-docs.ts', 'DOCS_WRITE_ACTIONS').map((a) => `google_docs:${a}`),
			...googleWrites('google-drive.ts', 'DRIVE_WRITE_ACTIONS').map((a) => `google_drive:${a}`),
			...googleWrites('google-sheets.ts', 'SHEETS_WRITE_ACTIONS').map((a) => `google_sheets:${a}`),
			'google_sheets:create',
		];
		expect(writes.length).toBe(14);
		expect(writes.filter((a) => stepWord(a, null).key.startsWith('fallback'))).toEqual([]);
		// `create` is added to the sheets set on its own line; the test names it, so a rename there shows.
		expect(source('src/integrations/google/google-sheets.ts')).toContain("new Set<string>([...SHEETS_WRITE_ACTIONS, 'create'])");
	});

	it('reads the approval form the send row is written in, for each kind of approver', () => {
		const text = source('src/core/approval-executor.ts');
		expect(text).toContain("target: `approval ${entry.id}: ${entry.kind}, ${String(recipients)} recipient${recipients === 1 ? '' : 's'}, approved by ${deciderKind(entry.decidedBy)}`,");
		expect(text).toContain("export function deciderKind(decidedBy: string | null): 'owner' | 'mandate' | 'unknown' {");
		for (const [recipients, by] of [[1, 'owner'], [2, 'mandate'], [5, 'unknown']] as const) {
			const target = `approval ap-1: mail_send, ${String(recipients)} recipient${recipients === 1 ? '' : 's'}, approved by ${by}`;
			expect(stepWord('mail_send:send', target)).toEqual({ key: recipients === 1 ? 'approved_mail_sent_one' : 'approved_mail_sent_many', n: String(recipients), by });
		}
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
				'approved_reply_sent_many', 'by_owner', 'by_mandate', 'by_unknown'])];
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
		for (const note of ['approval-expired', 'approval-rejected', 'send-unknown']) {
			expect(stepWord('mail_send:send', 'mail_send to=<address>', note).key, note).toBe('mail_held');
		}
		expect(stepWord('mail_send:send', 'mail_send to=<address>', 'no-result').key).toBe('mail_sent_or_held');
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
		expect(stepWord('plugin-door:allow', 'shop.example.com rest acme-pay/v1').key).toBe('plugin_door_allowed');
		expect(stepWord('plugin-door:take-back', 'shop.example.com rest acme-pay/v1').key).toBe('plugin_door_taken_back');
		expect(stepWord('DELETE /api/plugin-door-allows/:host/:door/:name', '/api/plugin-door-allows/shop.example.com/rest/acme-pay%2Fv1').key).toBe('plugin_door_removed');
	});
});
