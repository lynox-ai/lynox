/**
 * The migration wizard's error sentence, from the code the engine (or the wizard itself) gives and
 * its parameters, in the UI's language.
 *
 * The sentence comes as segments: plain text, values (a variable name, a path, a folder) that
 * the card sets apart in a box of their own, and text that must not break across lines (an example
 * address). The target's words or this instance's error text come
 * as a separate box under the sentence, with its label. Everything is text: nothing here is HTML.
 */

import { getLocale, t, tf } from './i18n.svelte.js';

/** What the user can do after the error (the engine's `retry`, or the wizard's own for its codes). */
export type MigrationRetry = 'now' | 'later' | 'check' | 'none';

/** A part of the sentence: words, a value shown in a box, or words kept on one line. */
export type MigrationErrorSegment = { readonly text: string } | { readonly value: string } | { readonly nowrap: string };

/** A value under the sentence, with its label: the target's words, or this instance's error text. */
export interface MigrationErrorBox {
	readonly label: string;
	readonly value: string;
}

export interface MigrationErrorView {
	readonly segments: readonly MigrationErrorSegment[];
	readonly box: MigrationErrorBox | null;
}

export type MigrationErrorParams = Readonly<Record<string, string | number | boolean>>;

/**
 * The codes the wizard gives itself, and the retry each one has: the start check in the browser,
 * a stream that ends without a result, a cancel, a request that does not reach this instance, and a
 * start this instance turned down without a code (a proxy, the auth layer).
 *
 * A cancel asks to check the target first, whatever step it came at. The engine stops before its
 * next step once the stream closes, but a request already on its way (the restore too) is not
 * called back, so whether the target restored the data is not known here.
 */
export const MIGRATION_BROWSER_CODES = {
	browser_invalid_url: 'none',
	connection_lost: 'check',
	cancelled: 'check',
	connection_failed: 'now',
	start_refused: 'now',
} as const satisfies Record<string, MigrationRetry>;

/** The engine's codes of a start request it turned down: they say that the migration did not start. */
const START_CODES = new Set(['start_missing_input', 'start_not_https', 'start_invalid_url', 'start_not_public', 'start_managed', 'store_erasure_open', 'store_erasure_unreadable']);

/** Whether the error is one where the migration did not start at all. */
export function migrationNotStarted(code: string): boolean {
	return START_CODES.has(code) || code === 'browser_invalid_url' || code === 'start_refused';
}

/** The i18n key of a code's sentence. */
export function migrationStopKey(code: string): string {
	return `migration.stop.${code}`;
}

/** Whether the UI has a sentence for `code`; any other code is said as one lynox could not read. */
export function knownMigrationCode(code: string): boolean {
	return t(migrationStopKey(code)) !== migrationStopKey(code);
}

const numberLocale = (): string => (getLocale() === 'de' ? 'de-CH' : 'en-GB');

function num(n: number): string {
	return n.toLocaleString(numberLocale(), { maximumFractionDigits: 1 });
}

/** A size a person reads: bytes, KiB, MiB or GiB with at most one decimal. */
export function migrationSizeText(bytes: number): string {
	const units = ['KiB', 'MiB', 'GiB'] as const;
	if (bytes < 1024) return tf('migration.size_bytes', { n: num(bytes) });
	let value = bytes / 1024;
	let unit: (typeof units)[number] = 'KiB';
	for (const next of units.slice(1)) {
		if (value < 1024) break;
		value /= 1024;
		unit = next;
	}
	return `${num(value)} ${unit}`;
}

/** Two sizes that would read the same are said in bytes, so a refusal never reads "500 MiB, at most 500 MiB". */
function sizePair(a: number, b: number): [string, string] {
	const x = migrationSizeText(a);
	const y = migrationSizeText(b);
	return x === y && a !== b ? [tf('migration.size_bytes', { n: num(a) }), tf('migration.size_bytes', { n: num(b) })] : [x, y];
}

/** A deadline as the engine counts it (seconds below two minutes, minutes from there), in the UI's language. */
export function migrationDurationText(ms: number): string {
	return ms >= 120_000 ? tf('migration.duration_minutes', { n: num(ms / 60_000) }) : tf('migration.duration_seconds', { n: num(ms / 1000) });
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** "part n of m of the data", with the kind's word only for a kind the UI knows. */
function partText(params: MigrationErrorParams): string | null {
	const n = int(params['part']);
	const m = int(params['parts']);
	if (n === null || m === null) return null;
	const kind = str(params['kind']);
	const kindKey = kind === null ? null : `migration.kind.${kind}`;
	const word = kindKey === null ? null : t(kindKey);
	return word !== null && word !== kindKey
		? tf('migration.part_kind', { n: num(n), m: num(m), kind: word })
		: tf('migration.part', { n: num(n), m: num(m) });
}

/** The template split at its `{name}` slots, each filled with its segment; a slot without one stays as written. */
function fill(template: string, vars: Readonly<Record<string, MigrationErrorSegment>>): MigrationErrorSegment[] {
	const out: MigrationErrorSegment[] = [];
	let at = 0;
	for (const m of template.matchAll(/\{(\w+)\}/g)) {
		const slot = vars[m[1] ?? ''];
		if (slot === undefined) continue;
		if (m.index > at) out.push({ text: template.slice(at, m.index) });
		out.push(slot);
		at = m.index + m[0].length;
	}
	if (at < template.length) out.push({ text: template.slice(at) });
	return out;
}

const text = (s: string): MigrationErrorSegment => ({ text: s });
const value = (s: string): MigrationErrorSegment => ({ value: s });
const nowrap = (s: string): MigrationErrorSegment => ({ nowrap: s });

/** The view of C21, said for an unknown code too: "nothing was transferred" only where that is certain. */
function unreadable(params: MigrationErrorParams): MigrationErrorView {
	return { segments: [text(t(params['nothingSent'] === true ? 'migration.stop.unknown_nothing_sent' : 'migration.stop.unknown'))], box: null };
}

/**
 * The i18n key of the sentence for `code` with `retry`. A connection setup that did not complete where
 * the target may still hold an attempt (`later`) says why lynox waits; the same code with `now` asks to
 * check the address.
 */
export function migrationStopSentenceKey(code: string, retry = ''): string {
	return code === 'handshake_unreachable' && retry === 'later' ? 'migration.stop.handshake_no_answer' : migrationStopKey(code);
}

/**
 * The sentence for `code` filled from `params`, and the box under it. `reason` is the answer's own
 * text of a start this instance turned down without a code; `retry` picks the sentence where one code
 * has two (see `migrationStopSentenceKey`).
 */
export function migrationErrorView(code: string, params: MigrationErrorParams = {}, reason = '', retry = ''): MigrationErrorView {
	if (code === 'start_refused') {
		return { segments: [text(t('migration.error_not_started'))], box: reason === '' ? null : { label: t('migration.error_reason'), value: reason } };
	}
	// A code this UI does not know says nothing certain about what was sent.
	if (!knownMigrationCode(code)) return unreadable({});
	if (code === 'unknown') return unreadable(params);
	const count = int(params['count']);
	// The sentences about API profile files have their own form for one file.
	const one = count === 1 && (code === 'apis_not_carried' || code === 'apis_changed' || code === 'apis_no_db');
	const template = t(`${migrationStopSentenceKey(code, retry)}${one ? '_one' : ''}`);
	const vars: Record<string, MigrationErrorSegment> = {};
	switch (code) {
		case 'apis_not_carried':
		case 'apis_no_db':
			if (count === null || count < 1) return unreadable({ nothingSent: true });
			vars['n'] = text(num(count));
			break;
		case 'apis_changed': {
			const names = str(params['names']);
			if (count === null || count < 1 || names === null) return unreadable({ nothingSent: true });
			vars['n'] = text(num(count));
			vars['names'] = value(names);
			// More files than the stop names: the rest is worded here, in the UI's language.
			const more = int(params['more']);
			vars['more'] = text(more !== null && more > 0 ? ` ${tf('migration.stop.apis_names_more', { m: num(more) })}` : '');
			break;
		}
		case 'start_not_public':
			vars['example'] = nowrap(t('migration.stop.start_not_public_example'));
			break;
		case 'vault_key_missing':
			vars['env'] = value('LYNOX_VAULT_KEY');
			vars['envFile'] = value('~/.lynox/.env');
			vars['keyFile'] = value('vault.key');
			break;
		case 'data_too_large': {
			const parts = int(params['parts']);
			const maxParts = int(params['maxParts']);
			const bytes = int(params['bytes']);
			const maxBytes = int(params['maxBytes']);
			const byParts = parts !== null && maxParts !== null;
			const sizes = bytes !== null && maxBytes !== null ? sizePair(bytes, maxBytes) : null;
			// Both limits are said in a form of their own; one limit in its own.
			const over = byParts && sizes !== null
				? tf('migration.stop.data_too_large_both', { n: num(parts), m: num(maxParts), size: sizes[0], max: sizes[1] })
				: byParts
					? tf('migration.stop.data_too_large_parts', { n: num(parts), m: num(maxParts) })
					: sizes !== null
						? tf('migration.stop.data_too_large_size', { size: sizes[0], max: sizes[1] })
						: null;
			if (over === null) return unreadable({ nothingSent: true });
			vars['over'] = text(over);
			break;
		}
		case 'folder_too_large': {
			const dir = str(params['dir']);
			const entries = int(params['entries']);
			const bytes = int(params['bytes']);
			if (dir === null || entries === null || bytes === null) return unreadable({ nothingSent: true });
			vars['dir'] = value(dir);
			vars['entries'] = text(num(entries));
			vars['size'] = text(migrationSizeText(bytes));
			break;
		}
		case 'chunk_unreachable':
		case 'chunk_refused': {
			const part = partText(params);
			if (part === null) return unreadable(params);
			vars['part'] = text(part);
			break;
		}
		case 'transfer_out_of_time':
		case 'restore_out_of_time': {
			const ms = int(params['durationMs']);
			if (ms === null) return unreadable(params);
			vars['duration'] = text(migrationDurationText(ms));
			break;
		}
	}
	const targetText = str(params['targetText']);
	const detail = str(params['detail']);
	const box = targetText !== null
		? { label: t('migration.target_says'), value: targetText }
		: detail !== null && (code === 'export_failed' || code === 'restore_failed')
			? { label: t('migration.message'), value: detail }
			: null;
	return { segments: fill(template, vars), box };
}

/** The view as one plain line (for `getError`), the values in place. */
export function migrationErrorPlain(view: MigrationErrorView): string {
	return view.segments.map((s) => ('text' in s ? s.text : 'value' in s ? s.value : s.nowrap)).join('');
}
