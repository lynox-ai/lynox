import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
	bulkHiddenSegments, bulkHiddenCountText, bulkRawText, bulkUncheckedCountText, bulkHiddenUnchecked,
	bulkAtProbe, bulkCanUndo, bulkCostCap, bulkHaltCause, bulkHaltHeadKey, bulkHaltSuffixKey, bulkPhaseKey, bulkPhaseHasSuffix, bulkStepLabelKey, bulkHaltText, bulkHostOf, bulkJudgeProviderName, bulkLabel, bulkManagedOf, bulkMergeAnswer, bulkMergeLinkedText, bulkMergeState, bulkMergeTakeable, bulkRestartCap, bulkRestartKind, bulkSentUnknownText, bulkSentUnknownParts, bulkConflictsText, bulkFirstSendWay, bulkResumeKind, bulkResumeMax, bulkResumeText, bulkResumeWords, bulkRollbackIncomplete, bulkRollbackLeft, bulkRollbackText, bulkSeoEntityCount, bulkStartButtonKey, bulkStartKind, bulkStateText, bulkStep, bulkSteps, bulkSupportMailto, bulkUsd, bulkVisibleText, bulkSystemName, bulkValueText, bulkWaitsForStart, bulkWriting, bulkLabelParts, bulkUndoApproveText, bulkUndoExplainText, bulkTime, bulkWhen, bulkListReadPaged, bulkUndoneText,
	type BulkI18n, type BulkRunDetailData, type BulkMarkupItem, bulkMarkupItemText, bulkMarkupItemParts, bulkMarkupList, bulkMandateI18n, bulkUndoFailedParts,
	bulkFieldLabelKey, bulkMetafieldName, bulkFieldNamesText, bulkIsWooRun, bulkFieldIsAmount, bulkFieldPartWhole, BULK_FIELD_PART_WHOLE_MAX, bulkLinkDomainShown, BULK_LINK_DOMAIN_SHOWN_MAX, bulkIsShopifyHost, bulkListFilterText, bulkListStatusText, bulkInvalidText, bulkEffectApp, bulkSkippedHead, bulkRowsAdvise, bulkReplanIdle, bulkSharedInvalid, bulkSharedInvalidText, bulkOne, bulkIsolatedName,
	bulkSentenceParts, bulkSecretInContextKey, bulkListUnread, bulkFieldShapeText,
	bulkRestartNoneNote, bulkResumeNoneShown, bulkReachRefusalKey, bulkReachHopeless, bulkArtifactTitle, bulkRuleSourceKey, bulkRuleFromArtifactKey, BULK_RULE_SOURCE_CODES,
	bulkRefusalText, bulkRefusalSentence, BULK_REFUSAL_KINDS,
	bulkKeyParts, BULK_KEY_PARTS_MAX, bulkHostGlued, bulkOutlierSpreadAll, BULK_SPREAD_ALL_FIRST,
	bulkSampleLeadText, bulkSampleRestText, bulkSampleBlockText, bulkSampleFirstText, bulkSampleRefusedText,
} from './bulk-runs.js';
import { bulkFieldNameParts, bulkVisibleName, bulkWooProductId, bulkWooVariationIds, BULK_METAFIELD_NAMESPACE, bulkEveryPhaseCause, bulkFieldSourceCheck, bulkOutlierSpreadParts } from './bulk-runs.js';
import type { BulkTarget } from './bulk-runs.js';
import { SPREAD_PAGE } from '../../../../../src/core/bulk-outliers.js';
import { BULK_UNMEASURED_CONFIRMATION, BULK_UNMEASURED_NOTE } from '../../../../../src/core/bulk-write-forms.js';
import { BULK_LIST_NOTE } from '../../../../../src/core/bulk-list.js';
import { BULK_HALT_REASONS } from '../../../../../src/core/bulk-ledger.js';
import { BULK_HALT_OWNER_ONLY_KEY, BULK_HALT_OWNER_ONLY_SHOWN } from '../../../../../src/core/bulk-notices.js';
import { MERGE_REFUSAL_CODES } from '../../../../../src/core/subject-merge-runner.js';

/** A sentence's isolated names (FSI … PDI) read without the two marks, for the word-for-word cases. */
const unisolated = (text: string): string => text.replace(/[\u2068\u2069]/g, '');
/** Shows a text as it is: for the cases that only test how a key or name is cut. */
const same = (text: string): string => text;

const TABLE: Record<string, string> = {
	'bulk.label': '{n} Ziele · {target}',
	'bulk.label_undo': 'Rücknahme · {n} Ziele · {target}',
	'bulk.label_one': '1 Ziel · {target}',
	'bulk.label_undo_one': 'Rücknahme · 1 Ziel · {target}',
	'bulk.system.data_store': 'Datenspeicher',
	'bulk.head.counts_pending': '–',
	'bulk.label_list_unread': 'Liste noch nicht gelesen · {target}',
	'bulk.label_list_not_read': 'Liste nicht gelesen · {target}',
};
const i18n: BulkI18n = {
	t: (k) => TABLE[k] ?? k,
	tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.replace(`{${name}}`, v), TABLE[k] ?? k),
};
const probeState = (o: Partial<Pick<BulkRunDetailData, 'probe' | 'haltReason' | 'phase'>>): Pick<BulkRunDetailData, 'probe' | 'haltReason' | 'phase'> =>
	({ probe: null, haltReason: null, phase: 'previewed', ...o });
type StepState = Parameters<typeof bulkSteps>[0];
const stepState = (writing: number, o: Partial<StepState> = {}): StepState => ({
	probe: null, haltReason: null, phase: 'previewed', targetSystem: 'http:api.example.com', probeConfirmed: false, probeOwn: false,
	changes: { update: writing, create: 0, delete: 0, unchanged: 0, invalid: 0 }, ...o,
});

describe('bulk run helpers', () => {
	it('names a run by its size and where it writes, an undo as such', () => {
		expect(bulkLabel({ kind: 'apply', total: 220, targetSystem: 'http:shop.example.invalid' }, i18n)).toBe('220 Ziele · shop.example.invalid');
		expect(bulkLabel({ kind: 'undo', total: 14, targetSystem: 'data_store' }, i18n)).toBe('Rücknahme · 14 Ziele · Datenspeicher');
		// One target is named in the singular.
		expect(bulkLabel({ kind: 'apply', total: 1, targetSystem: 'http:shop.example.invalid' }, i18n)).toBe('1 Ziel · shop.example.invalid');
		expect(bulkLabel({ kind: 'undo', total: 1, targetSystem: 'data_store' }, i18n)).toBe('Rücknahme · 1 Ziel · Datenspeicher');
		// While the counts are still pending the size reads "–", never the singular, as text and in parts.
		expect(bulkLabel({ kind: 'apply', total: 3, targetSystem: 'data_store' }, i18n, true)).toBe('– Ziele · Datenspeicher');
		expect(bulkLabel({ kind: 'undo', total: 1, targetSystem: 'data_store' }, i18n, true)).toBe('Rücknahme · – Ziele · Datenspeicher');
		expect(bulkLabelParts({ kind: 'apply', total: 1, targetSystem: 'data_store' }, i18n, true)).toEqual([{ text: '– Ziele · Datenspeicher' }]);
		// A run whose list was not read says so, whatever its size, as text and in parts with the host as the slot:
		// not read yet where it can still read it, not read where it has to be planned again.
		expect(bulkLabel({ kind: 'apply', total: 0, targetSystem: 'http:shop.example.invalid' }, i18n, false, 'later')).toBe('Liste noch nicht gelesen · shop.example.invalid');
		expect(bulkLabelParts({ kind: 'apply', total: 0, targetSystem: 'http:shop.example.invalid' }, i18n, false, 'later')).toEqual([{ text: 'Liste noch nicht gelesen · ' }, { slot: true }]);
		expect(bulkLabelParts({ kind: 'apply', total: 0, targetSystem: 'data_store' }, i18n, false, 'later')).toEqual([{ text: 'Liste noch nicht gelesen · Datenspeicher' }]);
		expect(bulkLabel({ kind: 'apply', total: 0, targetSystem: 'http:shop.example.invalid' }, i18n, false, 'never')).toBe('Liste nicht gelesen · shop.example.invalid');
		expect(bulkLabelParts({ kind: 'apply', total: 0, targetSystem: 'http:shop.example.invalid' }, i18n, false, 'never')).toEqual([{ text: 'Liste nicht gelesen · ' }, { slot: true }]);
		expect(bulkLabelParts({ kind: 'apply', total: 1, targetSystem: 'http:shop.example.invalid' }, i18n, true)[0]).toEqual({ text: '– Ziele · ' });
	});

	it('takes a list as not read only while a planned run knows no target and the engine is not reading it', () => {
		const run = { phase: 'planned', total: 0, list: { state: 'pending' }, haltKey: 'awaitingStart', haltReason: 'awaitingStart' } as const;
		expect(bulkListUnread(run)).toBe('later');
		expect(bulkListUnread({ ...run, haltKey: 'unavailable', haltReason: 'engine English' })).toBe('later');
		expect(bulkListUnread({ ...run, haltKey: 'listTooLarge', haltReason: 'engine English' })).toBe('never');
		// The engine reads it now: that is the dash, not this.
		expect(bulkListUnread({ ...run, haltKey: null, haltReason: null })).toBeNull();
		// A read that halted part-way has targets to count.
		expect(bulkListUnread({ ...run, total: 40 })).toBeNull();
		expect(bulkListUnread({ ...run, total: 40, haltKey: 'listTooLarge', haltReason: 'engine English' })).toBeNull();
		// The list is read, the run has none, or an older engine sends no list state.
		expect(bulkListUnread({ ...run, list: { state: 'done' } })).toBeNull();
		expect(bulkListUnread({ ...run, list: null })).toBeNull();
		expect(bulkListUnread({ ...run, list: undefined })).toBeNull();
		// A run that ended before it read its list never reads it.
		expect(bulkListUnread({ ...run, phase: 'aborted', haltKey: 'mandateEnded', haltReason: 'mandateEnded' })).toBeNull();
	});

	it('names every halt whose way on is planning again as not read, and every other halt as not read yet', () => {
		// Over every halt the engine knows, so a halt added later falls on the side its restart says.
		const keys = Object.keys(BULK_HALT_REASONS);
		expect(keys.length).toBeGreaterThan(20);
		let never = 0;
		for (const haltKey of keys) {
			const run = { phase: 'planned', total: 0, list: { state: 'pending' }, haltKey, haltReason: 'engine English' } as const;
			const replan = bulkRestartKind({ ...run, listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false }) === 'none';
			if (replan) never++;
			expect(bulkListUnread(run), haltKey).toBe(replan ? 'never' : 'later');
		}
		// The control: both sides hold halts, so the loop compares something.
		expect(never).toBeGreaterThan(3);
		expect(never).toBeLessThan(keys.length);
	});

	it('shows the host of an external run and the raw name of a system it has no word for', () => {
		expect(bulkHostOf('http:api.bexio.com')).toBe('api.bexio.com');
		expect(bulkHostOf('data_store')).toBeNull();
		expect(bulkSystemName('memory', i18n)).toBe('memory');
	});

	it('counts the targets a run writes, not the unchanged or invalid ones', () => {
		expect(bulkWriting({ changes: { update: 3, create: 2, delete: 1, unchanged: 7, invalid: 5 } })).toBe(6);
	});

	it('stands at the probe only with a probe target and a halt', () => {
		const probe = { key: 'https://api.bexio.com/2.0/contact/1', fields: ['name_1'] };
		expect(bulkAtProbe(probeState({ probe, haltReason: 'x', phase: 'writing' }))).toBe(true);
		expect(bulkAtProbe(probeState({ probe, haltReason: null, phase: 'writing' }))).toBe(false);
		expect(bulkAtProbe(probeState({ probe: null, haltReason: 'x', phase: 'writing' }))).toBe(false);
		expect(bulkAtProbe(probeState({ probe, haltReason: 'x', phase: 'previewed' }))).toBe(false);
		// A run that finished has nothing left to write after its probe.
		expect(bulkAtProbe(probeState({ probe, haltReason: 'x', phase: 'done' }))).toBe(false);
	});

	it('waits for a start only on the halts that wait for one, not on a failed read', () => {
		expect(bulkWaitsForStart({ phase: 'planned', haltKey: 'awaitingStart' })).toBe(true);
		expect(bulkWaitsForStart({ phase: 'planned', haltKey: 'listed' })).toBe(true);
		expect(bulkWaitsForStart({ phase: 'planned', haltKey: 'listUnreadable' })).toBe(false);
		expect(bulkWaitsForStart({ phase: 'writing', haltKey: 'awaitingStart' })).toBe(false);
	});

	it('offers an undo for what an undo would take back, a failed external write included', () => {
		const stopped = { kind: 'apply' as const, phase: 'writing' as const, haltReason: 'x', probe: null, atomic: false };
		// Nothing applied, but a write that went out and failed may have landed.
		expect(bulkCanUndo({ ...stopped, undoable: 1 })).toBe(true);
		expect(bulkCanUndo({ ...stopped, undoable: 0 })).toBe(false);
		expect(bulkCanUndo({ ...stopped, phase: 'writing', haltReason: null, undoable: 1 })).toBe(false);
		expect(bulkCanUndo({ ...stopped, phase: 'done', haltReason: null, undoable: 1 })).toBe(true);
		expect(bulkCanUndo({ ...stopped, phase: 'aborted', haltReason: null, undoable: 1 })).toBe(true);
		expect(bulkCanUndo({ ...stopped, kind: 'undo', undoable: 1 })).toBe(false);
		// Approved but not started: nothing is stopped yet, and the engine refuses to plan an undo.
		expect(bulkCanUndo({ ...stopped, phase: 'approved', undoable: 1 })).toBe(false);
		// At its probe the run has its own way back.
		expect(bulkCanUndo({ ...stopped, probe: { key: 'k', fields: [] }, undoable: 1 })).toBe(false);
		// An atomic run is taken back whole or not at all: only once it finished. One that aborted
		// rolled back what it could, and the engine refuses its undo (`atomic_partial`).
		expect(bulkCanUndo({ ...stopped, atomic: true, phase: 'aborted', undoable: 2 })).toBe(false);
		expect(bulkCanUndo({ ...stopped, atomic: true, phase: 'writing', undoable: 2 })).toBe(false);
		expect(bulkCanUndo({ ...stopped, atomic: true, phase: 'done', haltReason: null, undoable: 2 })).toBe(true);
	});

	it('places a run on its step, and shows the probe only where the run has one', () => {
		const probe = { key: 'k', fields: [] };
		const all = ['planned', 'preview', 'approval', 'probe', 'run', 'done'];
		const noProbe = ['planned', 'preview', 'approval', 'run', 'done'];
		// [state, steps shown, step at]
		const table: [string, StepState, string[], string][] = [
			['n=1 planned', stepState(1, { phase: 'planned' }), noProbe, 'planned'],
			['n=1 approval', stepState(1), noProbe, 'approval'],
			['n=1 writing', stepState(1, { phase: 'writing' }), noProbe, 'run'],
			// The engine may hold the one write as at a probe: still the run, no probe step.
			['n=1 held as at a probe', stepState(1, { phase: 'writing', probe, haltReason: 'x' }), noProbe, 'run'],
			['n=1 done, its probe confirmed', stepState(1, { phase: 'done', probeConfirmed: true, probeOwn: true }), noProbe, 'done'],
			['n=2 planned', stepState(2, { phase: 'planned' }), all, 'planned'],
			['n=2 approval', stepState(2), all, 'approval'],
			['n=2 at its probe', stepState(2, { phase: 'writing', probe, haltReason: 'x' }), all, 'probe'],
			['n=2 writing after its own probe', stepState(2, { phase: 'writing', probeConfirmed: true, probeOwn: true }), all, 'run'],
			['n=2 done after its own probe', stepState(2, { phase: 'done', probeConfirmed: true, probeOwn: true }), all, 'done'],
			['n=2 on a host whose probe already held', stepState(2, { probeConfirmed: true }), noProbe, 'approval'],
			['n=2 writing on that host', stepState(2, { phase: 'writing', probeConfirmed: true }), noProbe, 'run'],
			['n=2 local', stepState(2, { targetSystem: 'workspace' }), noProbe, 'approval'],
			['n=1 update + 1 create', stepState(1, { changes: { update: 1, create: 1, delete: 0, unchanged: 0, invalid: 0 } }), all, 'approval'],
			['n=1 update + 1 delete', stepState(1, { changes: { update: 1, create: 0, delete: 1, unchanged: 0, invalid: 0 } }), all, 'approval'],
		];
		for (const [name, state, steps, at] of table) {
			expect([...bulkSteps(state)], name).toEqual(steps);
			expect(bulkStep(state), name).toBe(at);
		}
		// Without `probeOwn` (an engine that does not send it), a run at its probe still reads as the probe step.
		expect(bulkStep({ ...probeState({ phase: 'writing', probe, haltReason: 'x' }), targetSystem: 'http:h', probeConfirmed: false, changes: stepState(3).changes })).toBe('probe');
	});

	it('starts a waiting run the way it waits: its list first, then its judging or its read', () => {
		const waiting = { phase: 'planned' as const, haltKey: 'awaitingStart', listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false };
		const judge = { tier: 'fast', unjudged: 3 };
		const servedBy = { provider: 'mistral', label: 'Mistral Medium 3.5' };
		expect(bulkStartKind(waiting)).toBe('read');
		// A list's first start reads only the list, judged or not.
		expect(bulkStartKind({ ...waiting, listFirstPage: 'https://shop.example.invalid/items?page=1', judge, judgeServedBy: servedBy })).toBe('list');
		expect(bulkStartKind({ ...waiting, haltKey: 'listed', judge, judgeServedBy: servedBy })).toBe('judge');
		expect(bulkStartKind({ ...waiting, haltKey: 'listed' })).toBe('read');
		// No model can judge it now: no start offered — not even the read of its list.
		expect(bulkStartKind({ ...waiting, judge })).toBe('no_judge');
		expect(bulkStartKind({ ...waiting, judge, listFirstPage: 'https://shop.example.invalid/items?page=1' })).toBe('no_judge');
		// An instance with its own model key starts no judged run, its list included; a plain run starts.
		expect(bulkStartKind({ ...waiting, judge, judgeServedBy: servedBy, judgeOwnKey: true })).toBe('judge_own_key');
		expect(bulkStartKind({ ...waiting, judge, judgeServedBy: servedBy, judgeOwnKey: true, listFirstPage: 'https://shop.example.invalid/items?page=1' })).toBe('judge_own_key');
		expect(bulkStartKind({ ...waiting, judgeOwnKey: true })).toBe('read');
		// Halted on a failure, or not planned: not a start.
		expect(bulkStartKind({ ...waiting, haltKey: 'unavailable' })).toBeNull();
		expect(bulkStartKind({ ...waiting, phase: 'previewed' })).toBeNull();
	});

	it('takes a spend limit above zero to the cent, exactly as typed', () => {
		expect(bulkCostCap('5')).toBe(5);
		expect(bulkCostCap('0.30')).toBe(0.3);
		expect(bulkCostCap('2,50')).toBe(2.5);
		expect(bulkCostCap(' 12.5 ')).toBe(12.5);
		for (const bad of ['', '0', '0.00', '-1', '1.005', '1e2', 'abc', '1.', '.5', null, undefined]) expect(bulkCostCap(bad), String(bad)).toBeNull();
	});

	it('shows every hidden character of a text the run acts on as its code point, and keeps what a language needs', () => {
		const tag = String.fromCodePoint(0xe0041);
		expect(bulkVisibleText(`Kürze den Titel${tag}`)).toBe('Kürze den Titel⟨U+E0041⟩');
		expect(bulkVisibleText('a\u202Eb\u200Bc\u0007d')).toBe('a⟨U+202E⟩b⟨U+200B⟩c⟨U+0007⟩d');
		// Every class in the set, one witness each.
		for (const [hidden, code] of [['\u000B', '000B'], ['\u000C', '000C'], ['\u000E', '000E'], ['\u001F', '001F'], ['\u3164', '3164'], ['\u0085', '0085'], ['\uFEFF', 'FEFF'], ['\u2066', '2066'], ['\u2069', '2069'], ['\u2060', '2060'], ['\uFFF9', 'FFF9'], ['\u180E', '180E'], ['\u2028', '2028'], [String.fromCodePoint(0xe0100), 'E0100'], [String.fromCodePoint(0xe01ef), 'E01EF'], [String.fromCodePoint(0xe007f), 'E007F']] as const) {
			expect(bulkVisibleText(`x${hidden}y`), code).toBe(`x⟨U+${code}⟩y`);
		}
		// Line breaks (also CRLF), tabs, ZWJ in an emoji, ZWNJ in Persian, the direction marks, a soft
		// hyphen and an emoji's variation selector are content.
		for (const kept of ['zwei\nZeilen\tmit Tab', 'Zeile\r\nZeile', '👨\u200D👩\u200D👧', 'می\u200Cروم', 'abc\u200Fdef', 'عربي\u061Cنص', 'Massen\u00ADlauf', '❤\uFE0F']) expect(bulkVisibleText(kept)).toBe(kept);
		// A preview value carries them visibly too, a structured one included.
		expect(bulkValueText(`neu${tag}`)).toBe('neu⟨U+E0041⟩');
		expect(bulkValueText({ status: `aktiv${tag}` })).toBe('{"status":"aktiv⟨U+E0041⟩"}');
	});

	it('names the provider that serves a judge call', () => {
		expect(bulkJudgeProviderName('vertex')).toBe('Google Vertex');
		expect(bulkJudgeProviderName('fireworks')).toBe('Fireworks');
		expect(bulkJudgeProviderName('somewhere')).toBe('somewhere');
	});

	it('shows text as it is and anything else as JSON; empty as nothing', () => {
		expect(bulkValueText('a')).toBe('a');
		expect(bulkValueText(3)).toBe('3');
		expect(bulkValueText({ a: 1 })).toBe('{"a":1}');
		expect(bulkValueText('')).toBe('');
		expect(bulkValueText(null)).toBe('');
	});
});

// The note on an unchecked kind of change and its confirmation are approved customer texts:
// German word for word, English the engine's own constants. Compared as whole
// lines of the table — i18n is a Svelte module and cannot be imported here.
describe('a Shopify run\'s field names and note', () => {
	it('names the fields a store run writes or its judge reads readably, and any other field or host by its own name', () => {
		expect(bulkFieldLabelKey('acme.myshopify.com', 'seo_title')).toBe('bulk.field.shopify.seo_title');
		expect(bulkFieldLabelKey('acme.myshopify.com', 'descriptionHtml')).toBe('bulk.field.shopify.descriptionHtml');
		// The context's fields (U-140): read, never written, named as the Shopify admin names them.
		expect(bulkFieldLabelKey('acme.myshopify.com', 'vendor')).toBe('bulk.field.shopify.vendor');
		expect(bulkFieldLabelKey('acme.myshopify.com', 'productType')).toBe('bulk.field.shopify.productType');
		expect(bulkFieldLabelKey('acme.myshopify.com', 'tags')).toBe('bulk.field.shopify.tags');
		// An image run's one field, not its raw name.
		expect(bulkFieldLabelKey('acme.myshopify.com', 'alt')).toBe('bulk.field.shopify.alt');
		expect(bulkFieldLabelKey('shop.example.com', 'alt', true)).toBeNull();
		for (const f of ['tr_title', 'tr_meta_title', 'tr_meta_description', 'tr_body_html']) expect(bulkFieldLabelKey('acme.myshopify.com', f), f).toBe(`bulk.field.shopify.${f}`);
		expect(bulkFieldLabelKey('acme.myshopify.com', 'tr_handle')).toBeNull();
		expect(bulkFieldLabelKey('shop.example.com', 'tr_title', true)).toBeNull();
		expect(bulkFieldLabelKey('acme.myshopify.com', 'handle')).toBeNull();
		expect(bulkFieldLabelKey('acme.myshopify.com', 'constructor')).toBeNull();
		expect(bulkFieldLabelKey('shop.example.com', 'title')).toBeNull();
		expect(bulkFieldLabelKey(null, 'title')).toBeNull();
	});

	it('names a WooCommerce run\'s fields by the shop\'s admin, and never another host\'s or a Shopify store\'s by them', () => {
		expect(bulkFieldLabelKey('shop.example.com', 'regular_price', true)).toBe('bulk.field.woocommerce.regular_price');
		expect(bulkFieldLabelKey('shop.example.com', 'short_description', true)).toBe('bulk.field.woocommerce.short_description');
		expect(bulkFieldLabelKey('shop.example.com', 'categories', true)).toBe('bulk.field.woocommerce.categories');
		// The stock fields are not written by a run: they keep their own name.
		expect(bulkFieldLabelKey('shop.example.com', 'stock_quantity', true)).toBeNull();
		expect(bulkFieldLabelKey('shop.example.com', 'constructor', true)).toBeNull();
		expect(bulkFieldLabelKey('shop.example.com', 'regular_price')).toBeNull();
		// A Shopify store's field is named as Shopify names it, whatever else the page thinks.
		expect(bulkFieldLabelKey('acme.myshopify.com', 'tags', true)).toBe('bulk.field.shopify.tags');
		expect(bulkFieldLabelKey('acme.myshopify.com', 'regular_price', true)).toBeNull();
		const label = (key: string): string => `<${key}>`;
		expect(bulkFieldNamesText('shop.example.com', ['name', 'meta_data'], label, true)).toBe('<bulk.field.woocommerce.name>, meta_data');
	});

	it('knows a WooCommerce product by its own address, a list without one by the list form, not by its host', () => {
		const W = 'http:shop.example.com';
		const P = (n: number): string => `https://shop.example.com/wp-json/wc/v3/products/${String(n)}`;
		expect(bulkIsWooRun(W, 'woocommerce', undefined)).toBe(true);
		// With an address, the address alone decides: a list run stored before its form read products only can hold an order.
		expect(bulkIsWooRun(W, 'woocommerce', 'https://shop.example.com/wp-json/wc/v3/orders/7')).toBe(false);
		expect(bulkIsWooRun(W, 'woocommerce', 'https://shop.example.com/wp-json/wc/v3/products/categories/3')).toBe(false);
		expect(bulkIsWooRun(W, null, P(11))).toBe(true);
		expect(bulkIsWooRun(W, undefined, 'https://shop.example.com/sub/wp-json/wc/v3/products/12/')).toBe(true);
		expect(bulkIsWooRun(W, null, 'https://shop.example.com/wp-json/wc/v3/products/categories/3')).toBe(false);
		// A product's variation carries its product's field names.
		expect(bulkIsWooRun(W, null, P(11) + '/variations/3')).toBe(true);
		expect(bulkIsWooRun(W, null, P(11) + '/variations/3/')).toBe(true);
		expect(bulkIsWooRun(W, null, P(11) + '/variations')).toBe(false);
		expect(bulkIsWooRun(W, 'shopify', 'gid://shopify/Product/1')).toBe(false);
		expect(bulkIsWooRun(W, null, undefined)).toBe(false);
		expect(bulkIsWooRun(W, null, 'not a url')).toBe(false);
		// Without an address, a run given its targets one by one goes by the engine's word that all are products.
		expect(bulkIsWooRun(W, null, undefined, true)).toBe(true);
		expect(bulkIsWooRun(W, null, undefined, false)).toBe(false);
		expect(bulkIsWooRun(W, null, undefined, undefined)).toBe(false);
		// An address still decides on its own.
		expect(bulkIsWooRun(W, null, 'https://shop.example.com/wp-json/wc/v3/orders/7', true)).toBe(false);
	});

	it('reads a WooCommerce variation\'s ids from its address only, without leading zeros', () => {
		const W = 'http:shop.example.com';
		const H = 'https://shop.example.com';
		expect(bulkWooVariationIds(W, `${H}/wp-json/wc/v3/products/239/variations/240`)).toEqual({ product: '239', variation: '240' });
		expect(bulkWooVariationIds(W, `${H}/shop/wp-json/wc/v3/products/0239/variations/0240/`)).toEqual({ product: '239', variation: '240' });
		expect(bulkWooVariationIds(W, `${H}/wp-json/wc/v3/products/0/variations/00`)).toEqual({ product: '0', variation: '0' });
		for (const key of [`${H}/wp-json/wc/v3/products/239`, `${H}/wp-json/wc/v3/products/239/variations`, `${H}/wp-json/wc/v3/products/239/variations/batch`, `${H}/wp-json/wc/v3/products/239/variations/240/x`, `${H}/?rest_route=/wc/v3/products/239/variations/240`, 'not a url']) {
			expect(bulkWooVariationIds(W, key), key).toBeNull();
		}
	});

	it('reads no key of a workspace or data-store run as a WooCommerce address, however it looks', () => {
		const P = 'https://shop.example.com/wp-json/wc/v3/products/11';
		const V = `${P}/variations/3`;
		for (const system of ['workspace', 'data_store']) {
			expect(bulkWooProductId(system, P), system).toBeNull();
			expect(bulkWooVariationIds(system, V), system).toBeNull();
			expect(bulkIsWooRun(system, null, P), system).toBe(false);
			expect(bulkIsWooRun(system, null, V), system).toBe(false);
			// Not by the list form or the engine's word either: neither is ever said of a local run.
			expect(bulkIsWooRun(system, 'woocommerce', undefined), system).toBe(false);
			expect(bulkIsWooRun(system, null, undefined, true), system).toBe(false);
		}
		// The same keys on an external run are a product and a variation.
		expect(bulkWooProductId('http:shop.example.com', P)).toBe('11');
		expect(bulkWooVariationIds('http:shop.example.com', V)).toEqual({ product: '11', variation: '3' });
		expect(bulkIsWooRun('http:shop.example.com', null, V)).toBe(true);
	});

	it('reads a price of a WooCommerce product as an amount, never by the field\'s name alone', () => {
		expect(bulkFieldIsAmount('shop.example.com', 'regular_price', true)).toBe(true);
		expect(bulkFieldIsAmount('shop.example.com', 'sale_price', true)).toBe(true);
		expect(bulkFieldIsAmount('shop.example.com', 'price', true)).toBe(false);
		expect(bulkFieldIsAmount('shop.example.com', 'sku', true)).toBe(false);
		expect(bulkFieldIsAmount('shop.example.com', 'regular_price', false)).toBe(false);
		expect(bulkFieldIsAmount('acme.myshopify.com', 'regular_price', true)).toBe(false);
		expect(bulkFieldIsAmount(null, 'regular_price', true)).toBe(true);
	});

	it('keeps a field name\'s part whole up to the cap in monospace columns, a wide character counted twice', () => {
		expect(bulkFieldPartWhole('a'.repeat(BULK_FIELD_PART_WHOLE_MAX))).toBe(true);
		expect(bulkFieldPartWhole('a'.repeat(BULK_FIELD_PART_WHOLE_MAX + 1))).toBe(false);
		expect(bulkFieldPartWhole('\u5024'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2))).toBe(true);
		expect(bulkFieldPartWhole('\u5024'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1))).toBe(false);
		expect(bulkFieldPartWhole('\uFF21'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1))).toBe(false);
		// Emoji outside the faces block, and the symbols around them, count twice as well.
		expect(bulkFieldPartWhole('\u{1F680}'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1))).toBe(false);
		expect(bulkFieldPartWhole('\u{1FA70}'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1))).toBe(false);
		expect(bulkFieldPartWhole('\u2705'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1))).toBe(false);
	});

	it('names a metafield of the store\'s own by the word for it and the name the Shopify admin shows', () => {
		expect(bulkMetafieldName('acme.myshopify.com', 'metafield:custom.material')).toBe('custom.material');
		expect(bulkFieldLabelKey('acme.myshopify.com', 'metafield:custom.material')).toBeNull();
		expect(bulkFieldNamesText('acme.myshopify.com', ['metafield:custom.material', 'tags'], (k) => ({ 'bulk.field.shopify.metafield': 'Metafeld', 'bulk.field.shopify.tags': 'Tags' })[k] ?? k))
			.toBe('Metafeld custom.material, Tags');
		// Only the engine's own form of a key, and only on a store.
		for (const field of ['metafield:custom.Material', 'metafield:custom.a', 'metafield:global.material', 'metafield:custom.ma terial', 'metafield:custom.material ', 'custom.material']) {
			expect(bulkMetafieldName('acme.myshopify.com', field)).toBeNull();
		}
		expect(bulkMetafieldName('shop.example.com', 'metafield:custom.material')).toBeNull();
		expect(bulkMetafieldName(null, 'metafield:custom.material')).toBeNull();
	});

	it('joins readable names, and shows a field of its own name with its hidden characters', () => {
		const label = (key: string): string => `<${key}>`;
		expect(bulkFieldNamesText('acme.myshopify.com', ['title', 'seo_title'], label)).toBe('<bulk.field.shopify.title>, <bulk.field.shopify.seo_title>');
		expect(bulkFieldNamesText('shop.example.com', ['ti\u200btle'], label)).toBe('ti⟨U+200B⟩tle');
	});

	it('names a filtered list\'s group by its product type, vendor or both, with hidden characters shown', () => {
		const t: BulkI18n = { t: (k) => `<${k}>`, tf: (k, vars) => (k === 'bulk.list.value' ? `[${unisolated(vars['value']!)}]` : `${k}${JSON.stringify(vars)}`) };
		expect(bulkListFilterText({ product_type: 'Tee' }, t)).toBe('bulk.list.filter_type{"type":"[Tee]"}');
		expect(bulkListFilterText({ vendor: 'Acme' }, t)).toBe('bulk.list.filter_vendor{"vendor":"[Acme]"}');
		expect(bulkListFilterText({ product_type: 'Tee', vendor: 'Acme' }, t)).toBe('bulk.list.filter_both{"type":"[Tee]","vendor":"[Acme]"}');
		expect(bulkListFilterText({ product_type: 'T\u200Bee', vendor: 'Ac\u202Eme' }, t)).toBe('bulk.list.filter_both{"type":"[T⟨U+200B⟩ee]","vendor":"[Ac⟨U+202E⟩me]"}');
		expect(bulkListFilterText({ product_type: 'T\u200Bee' }, t)).toBe('bulk.list.filter_type{"type":"[T⟨U+200B⟩ee]"}');
		expect(bulkListFilterText({ vendor: 'Ac\u202Eme' }, t)).toBe('bulk.list.filter_vendor{"vendor":"[Ac⟨U+202E⟩me]"}');
		expect(bulkListFilterText(null, t)).toBeNull();
		expect(bulkListFilterText({}, t)).toBeNull();
		expect(bulkListFilterText({ status: 'active' }, t)).toBeNull();
	});

	it('names the statuses a store\'s product list reads, on a line of its own: every one without a status filter, else the ones it names', () => {
		const t: BulkI18n = { t: (k) => `<${k}>`, tf: (k, vars) => (k === 'bulk.list.value' ? `[${unisolated(vars['value']!)}]` : `${k}${JSON.stringify(vars)}`) };
		expect(bulkListStatusText(null, t)).toBeNull();
		expect(bulkListStatusText({}, t)).toBe('<bulk.list.all_status>');
		expect(bulkListStatusText({ product_type: 'Tee' }, t)).toBe('<bulk.list.any_status>');
		expect(bulkListStatusText({ vendor: 'Acme' }, t)).toBe('<bulk.list.any_status>');
		expect(bulkListStatusText({ status: 'active' }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.active>]"}');
		expect(bulkListStatusText({ product_type: 'Tee', status: ['draft', 'archived'] }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.draft>] <bulk.list.or> [<bulk.list.status.archived>]"}');
		// A status no store has stays as it came, its hidden characters shown.
		expect(bulkListStatusText({ status: 'pub\u200Blished' }, t)).toBe('bulk.list.filter_status{"status":"[pub⟨U+200B⟩lished]"}');
		expect(bulkListStatusText({ status: 'unlisted' }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.unlisted>]"}');
	});

	it('reads a status filter naming every status as none: no "only" beside the whole set', () => {
		const t: BulkI18n = { t: (k) => `<${k}>`, tf: (k, vars) => (k === 'bulk.list.value' ? `[${unisolated(vars['value']!)}]` : `${k}${JSON.stringify(vars)}`) };
		const every = ['active', 'draft', 'archived', 'unlisted'];
		expect(bulkListStatusText({ status: every }, t)).toBe('<bulk.list.all_status>');
		expect(bulkListStatusText({ status: [...every].reverse() }, t)).toBe('<bulk.list.all_status>');
		expect(bulkListStatusText({ product_type: 'Tee', status: every }, t)).toBe('<bulk.list.any_status>');
		expect(bulkListStatusText({ vendor: 'Acme', status: every }, t)).toBe('<bulk.list.any_status>');
		// A stored list the engine reads nothing for (another value, or one twice) is named as it came.
		expect(bulkListStatusText({ status: [...every, 'published'] }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.active>], [<bulk.list.status.draft>], [<bulk.list.status.archived>], [<bulk.list.status.unlisted>] <bulk.list.or> [published]"}');
		expect(bulkListStatusText({ status: ['active', ...every] }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.active>], [<bulk.list.status.active>], [<bulk.list.status.draft>], [<bulk.list.status.archived>] <bulk.list.or> [<bulk.list.status.unlisted>]"}');
		// Four entries that are not the four: one unknown, or one twice.
		expect(bulkListStatusText({ status: ['active', 'draft', 'archived', 'published'] }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.active>], [<bulk.list.status.draft>], [<bulk.list.status.archived>] <bulk.list.or> [published]"}');
		expect(bulkListStatusText({ status: ['active', 'active', 'draft', 'archived'] }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.active>], [<bulk.list.status.active>], [<bulk.list.status.draft>] <bulk.list.or> [<bulk.list.status.archived>]"}');
		// Three of the four still narrow: the line names them.
		expect(bulkListStatusText({ status: ['active', 'draft', 'archived'] }, t)).toBe('bulk.list.filter_status{"status":"[<bulk.list.status.active>], [<bulk.list.status.draft>] <bulk.list.or> [<bulk.list.status.archived>]"}');
	});

	it('names every value of a list, each in its own quotes and with its hidden characters shown, the last after "or"', () => {
		const t: BulkI18n = { t: (k) => `<${k}>`, tf: (k, vars) => (k === 'bulk.list.value' ? `[${unisolated(vars['value']!)}]` : `${k}${JSON.stringify(vars)}`) };
		expect(bulkListFilterText({ product_type: ['Tee', 'Kaffee'] }, t)).toBe('bulk.list.filter_type{"type":"[Tee] <bulk.list.or> [Kaffee]"}');
		expect(bulkListFilterText({ product_type: ['A', 'B\u200B', 'C'] }, t)).toBe('bulk.list.filter_type{"type":"[A], [B⟨U+200B⟩] <bulk.list.or> [C]"}');
		expect(bulkListFilterText({ product_type: ['A', 'B'], vendor: ['X', 'Y', 'Z'] }, t)).toBe('bulk.list.filter_both{"type":"[A] <bulk.list.or> [B]","vendor":"[X], [Y] <bulk.list.or> [Z]"}');
		const fifty = Array.from({ length: 50 }, (_, i) => `G${String(i)}`);
		const text = bulkListFilterText({ vendor: fifty }, t)!;
		for (const v of fifty) expect(text).toContain(`[${v}]`);
	});

	it('knows a store host exactly, not by a suffix', () => {
		expect(bulkIsShopifyHost('acme.myshopify.com')).toBe(true);
		expect(bulkIsShopifyHost(`${'a'.repeat(63)}.myshopify.com`)).toBe(true);
		expect(bulkIsShopifyHost(`${'a'.repeat(64)}.myshopify.com`)).toBe(false);
		for (const host of ['myshopify.com', 'a.b.myshopify.com', 'acme.myshopify.com.evil.io', 'admin.shopify.com', null]) expect(bulkIsShopifyHost(host), String(host)).toBe(false);
	});
});

describe('the approved unchecked-change texts', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const line = (key: string): string => {
		const hits = source.split('\n').filter((l) => l.trimStart().startsWith(`'${key}':`));
		expect(hits, key).toHaveLength(1);
		return hits[0]!.trim();
	};
	const entry = (key: string, de: string, en: string): string => `'${key}': { de: ${JSON.stringify(de).replace(/^"|"$/g, "'")}, en: ${JSON.stringify(en).replace(/^"|"$/g, "'")} },`;

	it('holds the five check-case sentences word for word', () => {
		expect(line('bulk.halt.unauthorized_before_check')).toBe(entry('bulk.halt.unauthorized_before_check',
			'Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für {provider} auf „Im Chat verwalten“, um den Zugang neu zu verbinden. Danach kannst du nachprüfen.',
			'Open Settings → API connections and tap “Manage in chat” on the connection for {provider} to reconnect the access. Then you can check again.'));
		expect(line('bulk.halt.blocked_before_check_managed')).toBe(entry('bulk.halt.blocked_before_check_managed',
			'Soll lynox {host} erreichen, schreib an support@lynox.ai. Danach kannst du nachprüfen.',
			'If lynox should reach {host}, write to support@lynox.ai. Then you can check again.'));
		// The English sentence holds an escaped apostrophe, which `entry` would escape twice.
		expect(line('bulk.halt.blocked_before_check_selfhost')).toBe(`'bulk.halt.blocked_before_check_selfhost': { de: 'Trag {host} in der Konfiguration deiner Instanz ein. Danach kannst du nachprüfen.', en: 'Add {host} to your instance\\'s configuration. Then you can check again.' },`);
		expect(line('bulk.halt.unavailable_before_check')).toBe(entry('bulk.halt.unavailable_before_check',
			'Hält das Nachprüfen gleich wieder an, ist {provider} noch nicht erreichbar; versuch es später noch einmal.',
			'If checking halts again right away, {provider} is not reachable yet; try again later.'));
		expect(line('bulk.halt.shopifyWriteOff_check')).toBe(entry('bulk.halt.shopifyWriteOff_check',
			'Bulk-Änderungen an Shopify-Shops sind auf dieser Instanz nicht freigeschaltet. Der Lauf ist angehalten.',
			'Bulk changes to Shopify stores are not enabled on this instance. The run is stopped.'));
		expect(line('bulk.halt.shopifyWriteOff_before_check_managed')).toBe(entry('bulk.halt.shopifyWriteOff_before_check_managed',
			'Soll lynox in Shopify-Shops nachprüfen und schreiben, schreib an support@lynox.ai. Sobald Bulk-Änderungen freigeschaltet sind, kannst du nachprüfen.',
			'If lynox should check and write in Shopify stores, write to support@lynox.ai. Once bulk changes are enabled, you can check again.'));
	});


	it('holds the note, without what is written first: the approval says that in its own line', () => {
		expect(BULK_UNMEASURED_NOTE).toBe('lynox has not checked this kind of change with this provider. It can trigger something else there, such as emails to your customers, a payment or an invoice.');
		expect(line('bulk.approve.unmeasured_note')).toBe(entry('bulk.approve.unmeasured_note',
			'lynox hat diese Art Änderung bei diesem Anbieter nicht geprüft. Beim Anbieter kann sie zusätzlich etwas auslösen, etwa E-Mails an deine Kunden, eine Zahlung oder eine Rechnung.',
			BULK_UNMEASURED_NOTE));
	});

	it('names a run whose list was not read, word for word', () => {
		expect(line('bulk.label_list_unread')).toBe(entry('bulk.label_list_unread', 'Liste noch nicht gelesen · {target}', 'List not read yet · {target}'));
		expect(line('bulk.label_list_not_read')).toBe(entry('bulk.label_list_not_read', 'Liste nicht gelesen · {target}', 'List not read · {target}'));
	});

	it('holds the note on a list read page by page', () => {
		expect(line('bulk.start.list_note')).toBe(entry('bulk.start.list_note',
			'Die Liste wurde Seite für Seite gelesen, nicht auf einen Schlag. Kam beim Anbieter während des Lesens etwas dazu, fiel etwas weg oder wurde umsortiert, kann es bei den Zielen fehlen oder nur einmal stehen, obwohl es sich verschoben hat.',
			BULK_LIST_NOTE));
	});

	it('holds the Shopify note and the readable field names (ux 2026-10-26)', () => {
		expect(line('bulk.approve.shopify_visible')).toBe(entry('bulk.approve.shopify_visible',
			'Bei veröffentlichten Produkten ist alles, was dieser Lauf schreibt, sofort live in deinem Shop.',
			'For published products, everything this run writes is live in your shop right away.'));
		// It names no field: an image-alt run gets it as well, and is not told about titles.
		expect(line('bulk.approve.shopify_visible')).not.toMatch(/Titel|SEO|title/);
		for (const [key, de, en] of [['title', 'Titel', 'Title'], ['descriptionHtml', 'Beschreibung', 'Description'], ['seo_title', 'SEO-Titel', 'SEO title'], ['seo_description', 'SEO-Beschreibung', 'SEO description'],
			// A translation run's texts (U-772).
			['tr_title', 'Titel (Übersetzung)', 'Title (translation)'], ['tr_meta_title', 'SEO-Titel (Übersetzung)', 'SEO title (translation)'],
			['tr_meta_description', 'SEO-Beschreibung (Übersetzung)', 'SEO description (translation)'], ['tr_body_html', 'Beschreibung (Übersetzung)', 'Description (translation)']] as const) {
			expect(line(`bulk.field.shopify.${key}`)).toBe(entry(`bulk.field.shopify.${key}`, de, en));
		}
	});

	it('holds the reason beside a disabled approve, tied to the button for a screen reader (ux 2026-10-26)', () => {
		expect(line('bulk.approve.confirm_first')).toBe(entry('bulk.approve.confirm_first',
			'Setz zuerst das Häkchen oben, dann kannst du freigeben.', 'Tick the box above first, then you can approve.'));
		const page = readFileSync(fileURLToPath(new URL('./BulkRunDetail.svelte', import.meta.url)), 'utf8');
		// A start check that can never pass names its cause first: ticking the box would not help.
		// Then the sample still to see and the tick, each named where it holds the button.
		expect(page).toContain(`aria-describedby={hopelessReason !== null ? 'bulk-approve-hopeless' : [shopDataCheck !== null ? 'bulk-approve-shop-data' : '', sampleOpen || sampleRefusal ? 'bulk-approve-sample-first' : '', run.writeForm === 'unmeasured' && !unmeasuredOk ? 'bulk-approve-confirm-first' : ''].filter((x) => x !== '').join(' ') || undefined}`);
		expect(page).toContain(`<p id="bulk-approve-confirm-first" `);
		expect(page).toContain(`<p id="bulk-approve-sample-first" `);
	});

	it('holds the sentence and the button for a run of one target to write', () => {
		expect(line('bulk.approve.only_one')).toBe(entry('bulk.approve.only_one',
			'Nur ein Ziel wird geschrieben, deshalb kommt vorher keine Probe: Du gibst gleich den ganzen Lauf frei.', 'Only one target will be written, so there is no probe first: you approve the whole run now.'));
		expect(line('bulk.approve.write_only')).toBe(entry('bulk.approve.write_only', 'Das Ziel schreiben', 'Write the target'));
	});

	it('gives the marked-before sentence the date and the session\'s wording', () => {
		const page = readFileSync(fileURLToPath(new URL('./BulkRunDetail.svelte', import.meta.url)), 'utf8');
		// The mandate's wording (`view`), not the owner's (`i18n`), and the date from the target.
		expect(page).toContain('bulkInvalidText(target.error, shopify, managed, view, {');
		expect(page).toContain('markedDate: target.shopMarkedAt ? markedDateText(target.shopMarkedAt) : null');
	});

	it('holds the confirmation', () => {
		expect(line('bulk.approve.unmeasured_confirm')).toBe(entry('bulk.approve.unmeasured_confirm',
			'Ich weiss, dass lynox diese Art Änderung nicht geprüft hat, und gebe sie trotzdem frei.',
			BULK_UNMEASURED_CONFIRMATION));
	});
});

// Every value the run's pages show that a provider, the planner or a contact supplied passes
// through bulkVisibleText (or bulkValueText, which uses it): a hidden character in it must be
// visible to the owner who acts on it. Checked over the templates rather than per site, so a new
// site that forgets it fails here. Engine-authored text (halt reasons, the host from a parsed URL,
// catalog labels) is not in the list.
describe('the bulk pages show supplied text only through bulkVisibleText', () => {
	const SUPPLIED = /target\.key|target\.error|target\.sentUnchanged|\bf\.field\b|\bline\b|markupLine\.code|markupPart\.text|\bfield\b|\bc\.key\b|run\.probe\.key|run\.probe\.fields|run\.listFirstPage|run\.listFilters|run\.judgeRule\.rule|merge\.dupName|merge\.canonicalName/g;
	const unwrapped = (svelte: string): string[] => {
		const markup = svelte.split('</script>').slice(1).join('</script>');
		// Every top-level {…} of the markup, braces counted, so an object literal inside a call
		// stays part of its expression. Blocks ({#…}, {:…}, {/…}, {@…}) are not displays.
		const exprs: string[] = [];
		let depth = 0;
		let start = -1;
		for (let i = 0; i < markup.length; i++) {
			if (markup[i] === '{') { if (depth === 0) start = i + 1; depth++; }
			else if (markup[i] === '}' && depth > 0) { depth--; if (depth === 0) exprs.push(markup.slice(start, i)); }
		}
		const out: string[] = [];
		for (const expr of exprs.filter((e) => !/^[#:/@]/.test(e))) {
			for (const hit of expr.matchAll(SUPPLIED)) {
				const before = expr.slice(0, hit.index);
				const after = expr.slice(hit.index! + hit[0].length);
				// A name goes through visibleText too, with every hidden character marked (U-610).
				if (/(bulkVisibleText|bulkValueText|bulkVisibleName|bulkIsolatedName)\($/.test(before)) continue;
				// Cut into parts by its stored length, shown through the function it is handed.
				if (/(bulkKeyParts|bulkFieldNameParts)\($/.test(before) && /^\s*,\s*(bulkVisibleText|bulkVisibleName)\s*\)/.test(after)) continue;
				// Its second argument goes through bulkVisibleText inside (tested below).
				if (/bulkFieldNamesText\(host, \[?$/.test(before)) continue;
				// A reason is a lookup key; one without a sentence is shown through bulkVisibleText (tested).
				if (/bulkInvalidText\($/.test(before)) continue;
				// The target's address names the program the sentence names (bulkEffectApp); nothing of it is shown.
				if (hit[0] === 'target.key' && /^bulkInvalidText\(target\.error, [^{}()]*\{[^{}]*, target: $/.test(before)) continue;
				// A markup line is set whole or in its parts: bulkMarkupItemParts marks every hidden
				// character in them itself, and a second pass would mark the marks (tested in the approval view).
				if ((hit[0] === 'markupLine.code' || hit[0] === 'markupPart.text') && before.trim() === '' && after.trim() === '') continue;
				// A key of an object literal names a placeholder; it shows nothing.
				if (/^\s*:(?!:)/.test(after) && /[{,]\s*$/.test(before)) continue;
				// A test of the value, not a display of it: a length or a comparison.
				if (/^\s*\.length\b|^\s*(===|!==)/.test(after)) continue;
				out.push(expr.trim());
			}
		}
		return out;
	};
	const read = (name: string): string => readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');

	it('finds no supplied value shown raw', () => {
		expect(unwrapped(read('BulkRunDetail.svelte'))).toEqual([]);
		expect(unwrapped(read('BulkRunsView.svelte'))).toEqual([]);
	});

	it('would find one (the detector is not blind)', () => {
		const raw = '<script></script><p>{run.probe.key}</p><p>{tf(\'k\', { dup: merge.dupName })}</p><p>{bulkVisibleText(target.key)}</p><p>{run.probe.fields.length > 0 ? 1 : 0}</p>';
		expect(unwrapped(raw)).toEqual(['run.probe.key', "tf('k', { dup: merge.dupName })"]);
		// A placeholder named like a supplied value is not one.
		expect(unwrapped("<script></script><p>{tf('k', { field: bulkVisibleText(f.field) })}</p>")).toEqual([]);
		// The target's address passed to name the program is read, not shown; anything else in that place is shown.
		expect(unwrapped('<script></script><p>{bulkInvalidText(target.error, s, m, v, { field: x, target: target.key })}</p>')).toEqual([]);
		expect(unwrapped('<script></script><p>{bulkInvalidText(target.error, s, m, v, { field: x, target: merge.dupName })}</p>')).toHaveLength(1);
		expect(unwrapped("<script></script><p>{bulkInvalidText(target.error, s, m, v, { field: x }) + tf('k', { a: y, target: target.key })}</p>")).toHaveLength(1);
		// A markup line or one of its parts is free only on its own; joined with anything, it is shown raw.
		expect(unwrapped('<script></script><code>{markupLine.code}</code><code>{markupPart.text}</code>')).toEqual([]);
		expect(unwrapped("<script></script><code>{markupLine.code + ' ' + x}</code><code>{tf('k', { a: markupPart.text })}</code>"))
			.toEqual(["markupLine.code + ' ' + x", "tf('k', { a: markupPart.text })"]);
	});
});

// A run that halted goes on from its page, with its own sentence for each halt: a planned run
// restarts, an approved one writes on. Read from the i18n source, both languages, so a key
// the page asks for and the table lacks fails here instead of showing no sentence.
describe('going on from a run that halted', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		// The source's escapes as the page reads them: a no-break space is one character, not six.
		const read = (v: string): string => v.replace(/\\'/g, "'").replace(/\\u([0-9a-fA-F]{4})/g, (_, x: string) => String.fromCharCode(parseInt(x, 16)));
		if (m) { de[m[1]!] = read(m[2]!); en[m[1]!] = read(m[3]!); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from({ ...de, 'bulk.system.data_store': 'Datenspeicher' });
	const EN = from(en);

	// A run no restart moves on is to be planned again, except where that does not help either
	// (U-232): a self-hosted instance gets its own note, a missing setting none at all.
	it('notes beside a run no restart moves on what does help, by its halt', () => {
		expect(bulkRestartNoneNote('shopifySelfHosted')).toBe('bulk.restart.none_self_hosted');
		expect(bulkRestartNoneNote('shopifyNoApiVersion')).toBeNull();
		expect(bulkRestartNoneNote('containedTarget')).toBeNull();
		for (const k of ['contract', 'listOrder', 'formCost', 'shopifyReadOff', null]) expect(bulkRestartNoneNote(k), String(k)).toBe('bulk.restart.none');
		expect([DE.t('bulk.restart.none_self_hosted'), EN.t('bulk.restart.none_self_hosted')])
			.toEqual(['Weder neu starten noch neu planen hilft hier.', 'Neither restarting nor planning the run again helps here.']);
	});

	// Over the engine's own halts: the note asks to plan again in the chat only where no sentence of
	// the halt already does (U-685), so the page never says it twice.
	it('leaves the note out where a halt no restart moves on already asks to plan it again in the chat, and only there', () => {
		const none = Object.keys(BULK_HALT_REASONS).filter((k) => bulkRestartKind({ phase: 'planned', haltKey: k, listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false }) === 'none');
		// Over the source lines, not the table above: an English text in double quotes is no entry there.
		const asksInChat = (k: string): boolean => source.split('\n').some((l) => (l.trimStart().startsWith(`'bulk.halt.${k}':`) || l.trimStart().startsWith(`'bulk.halt.${k}_`)) && l.includes('im Chat'));
		expect(none).toContain('listTooLarge');
		for (const k of none.filter((key) => key !== 'shopifySelfHosted' && key !== 'shopifyNoApiVersion' && key !== 'connectionErasing' && key !== 'containedTarget')) {
			expect(bulkRestartNoneNote(k), k).toBe(asksInChat(k) ? null : 'bulk.restart.none');
		}
		expect(none.filter(asksInChat)).toEqual(['idle', 'listTooLarge']);
	});

	// Over the engine's own set, not a list: every halt an atomic run ends in has its sentence.
	const ATOMIC = Object.keys(BULK_HALT_REASONS).filter((k) => k.startsWith('atomic'));

	it('says in both languages why an atomic run rolled back, for every reason it can roll back with', () => {
		expect(ATOMIC.length).toBe(8);
		for (const haltKey of ATOMIC) {
			for (const [lang, i] of [['de', DE], ['en', EN]] as const) {
				const said = bulkRollbackText({ phase: 'aborted', haltKey }, i);
				expect(said, `${lang} ${haltKey}`).not.toBeNull();
				expect(said!.cause, `${lang} ${haltKey}`).not.toMatch(/bulk\.|\{/);
				expect(said!.cause, `${lang} ${haltKey}`).not.toBe(BULK_HALT_REASONS[haltKey as keyof typeof BULK_HALT_REASONS]);
				expect(said!.incomplete, haltKey).toBe(haltKey.endsWith('Incomplete'));
				// A run out of time says so first, or an incomplete rollback reads like a failed write.
				const lead = lang === 'de' ? 'Die Zeit für diesen Lauf ist abgelaufen. ' : 'The time for this run ran out. ';
				expect(said!.cause.startsWith(lead), `${lang} ${haltKey}`).toBe(haltKey.startsWith('atomicTime'));
				// No rolled-back run can be started again, only planned again: none promises a restart.
				expect(said!.cause, `${lang} ${haltKey}`).not.toMatch(/neu starten|start the run again/);
			}
		}
		// The words decided for the page, one of each kind.
		expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicRollbackIncomplete' }, DE)!.cause)
			.toBe('lynox konnte nicht alles zurücknehmen. Bei den Zielen mit der Marke „nicht zurückgenommen“ hat lynox die Änderung nicht zurückgenommen. Prüf sie und korrigiere sie falls nötig von Hand.');
		expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicTimeRollbackIncomplete' }, EN)!.cause)
			.toBe('The time for this run ran out. lynox could not take everything back. On the targets marked “not taken back”, lynox did not take the change back. Check them and correct them by hand if needed.');
		// The sentence points at the mark „not taken back“ by its name, in every form: a target taken back carries a mark too.
		for (const haltKey of ['atomicRollbackIncomplete', 'atomicStoppedRollbackIncomplete', 'atomicTimeRollbackIncomplete', 'atomicOffRollbackIncomplete']) {
			expect(bulkRollbackText({ phase: 'aborted', haltKey }, DE)!.cause, haltKey).toContain('Bei den Zielen mit der Marke „nicht zurückgenommen“ hat lynox die Änderung nicht zurückgenommen.');
			expect(bulkRollbackText({ phase: 'aborted', haltKey }, EN)!.cause, haltKey).toContain('On the targets marked “not taken back”, lynox did not take the change back.');
		}
		expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicTimeRolledBack' }, DE)!.cause.startsWith('Die Zeit für diesen Lauf ist abgelaufen. ')).toBe(true);
		expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicStoppedRolledBack' }, EN)!.cause)
			.toBe('The run was stopped. Because it is meant to apply completely or not at all, lynox took everything back. Nothing is changed.');
		// Any other halt, or a run that did not abort, keeps its own sentence or the engine's reason.
		expect(bulkRollbackText({ phase: 'aborted', haltKey: 'failureRate' }, DE)).toBeNull();
		expect(bulkRollbackText({ phase: 'writing', haltKey: 'atomicRolledBack' }, DE)).toBeNull();
		expect(bulkRollbackText({ phase: 'aborted', haltKey: null }, DE)).toBeNull();
	});

	it('offers no way on from a run that rolled back', () => {
		for (const haltKey of ATOMIC) {
			const run = { phase: 'aborted' as const, haltKey, probe: null, haltReason: 'x', probeConfirmed: true, maxTargets: null, changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 }, sentUnknown: 0, resumeSends: 0, resumeTries: 0, resumeOpen: 0, conflicts: 0 };
			expect(bulkResumeKind(run), haltKey).toBeNull();
			expect(bulkRestartKind({ ...run, listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false }), haltKey).toBeNull();
			expect(bulkCanUndo({ ...run, kind: 'apply', undoable: 2, atomic: true }), haltKey).toBe(false);
		}
	});

	it('marks exactly the targets an incomplete rollback left as they were', () => {
		const left = { phase: 'aborted' as const, haltKey: 'atomicRollbackIncomplete' };
		expect(bulkRollbackLeft(left, { written: true, undone: false })).toBe(true);
		// Taken back, never written by the run, or sent by an engine that does not say: not marked.
		expect(bulkRollbackLeft(left, { written: true, undone: true })).toBe(false);
		expect(bulkRollbackLeft(left, { written: false, undone: false })).toBe(false);
		expect(bulkRollbackLeft(left, {})).toBe(false);
		for (const haltKey of ATOMIC.filter((k) => k.endsWith('Incomplete'))) expect(bulkRollbackLeft({ phase: 'aborted', haltKey }, { written: true, undone: false }), haltKey).toBe(true);
		// A rollback that completed leaves nothing to mark, and neither does any other halt.
		for (const haltKey of ['atomicRolledBack', 'atomicStoppedRolledBack', 'atomicTimeRolledBack', 'failureRate']) {
			expect(bulkRollbackLeft({ phase: 'aborted', haltKey }, { written: true, undone: false }), haltKey).toBe(false);
		}
		expect(bulkRollbackLeft({ phase: 'writing', haltKey: 'atomicRollbackIncomplete' }, { written: true, undone: false })).toBe(false);
		expect(ATOMIC.filter((haltKey) => bulkRollbackIncomplete({ phase: 'aborted', haltKey }))).toEqual(ATOMIC.filter((k) => k.endsWith('Incomplete')));
	});

	it('says an undo\'s unclear sends in its own words, the start again from the run it undoes, never the chat', () => {
		// A stopped undo: halted, or finished.
		const halted = { phase: 'writing', haltKey: 'unavailable', haltReason: 'unavailable', kind: 'undo' } as const;
		const done = { phase: 'done', haltKey: null, haltReason: null, kind: 'undo' } as const;
		const running = { phase: 'writing', haltKey: null, haltReason: null, kind: 'undo' } as const;
		const one = 'Bei einem Ziel ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnte sie doppelt ankommen. Starte die Rücknahme neu, auf der Seite des Massenlaufs, den sie zurücknimmt: lynox liest dann jedes Ziel zuerst und sendet nur dorthin, wo die Änderung des Laufs noch steht.';
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 1 }, DE)).toBe(one);
		expect(bulkSentUnknownText({ ...done, sentUnknown: 1 }, DE)).toBe(one);
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 3 }, DE)).toBe('Bei 3 Zielen ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendungen blieben ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnten sie doppelt ankommen. Starte die Rücknahme neu, auf der Seite des Massenlaufs, den sie zurücknimmt: lynox liest dann jedes Ziel zuerst und sendet nur dorthin, wo die Änderung des Laufs noch steht.');
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 3 }, EN)).toBe('For 3 targets it is unclear whether the undo reached the provider. The sends got no clear answer, and lynox does not send them again, or they could arrive twice. Start the undo again from the page of the bulk run it undoes: lynox then reads each target first and sends only where the run\'s change is still there.');
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 0 }, DE)).toBeNull();
		// A mandate reads that only the owner starts it again, and where.
		const mandate = bulkMandateI18n(DE);
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 1 }, mandate)).toBe('Bei einem Ziel ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnte sie doppelt ankommen. Neu starten kann die Rücknahme nur der Inhaber dieser Instanz, auf der Seite des Massenlaufs, den sie zurücknimmt; bitte den Inhaber darum. lynox liest dann jedes Ziel zuerst und sendet nur dorthin, wo die Änderung des Laufs noch steht.');
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 3 }, bulkMandateI18n(EN))).toBe('For 3 targets it is unclear whether the undo reached the provider. The sends got no clear answer, and lynox does not send them again, or they could arrive twice. Only the owner of this instance can start the undo again, from the page of the bulk run it undoes; ask the owner to do so. lynox then reads each target first and sends only where the run\'s change is still there.');
		// An undo that still runs cannot be started again: its sentence says the way on follows, for owner and mandate alike.
		const runningOne = 'Bei einem Ziel ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnte sie doppelt ankommen. Sobald diese Rücknahme angehalten oder fertig ist, steht hier, wie es weitergeht.';
		expect(bulkSentUnknownText({ ...running, sentUnknown: 1 }, DE)).toBe(runningOne);
		expect(bulkSentUnknownText({ ...running, sentUnknown: 1 }, mandate)).toBe(runningOne);
		expect(bulkSentUnknownText({ ...running, phase: 'approved', sentUnknown: 1 }, DE)).toBe(runningOne);
		expect(bulkSentUnknownText({ ...running, sentUnknown: 3 }, EN)).toBe('For 3 targets it is unclear whether the undo reached the provider. The sends got no clear answer, and lynox does not send them again, or they could arrive twice. Once this undo has stopped or finished, this box says how to go on.');
		// The page links the words to the run the undo takes back, split around them.
		expect(bulkSentUnknownParts({ ...halted, sentUnknown: 1, sourceRunId: 'src' }, DE)).toEqual({
			before: 'Bei einem Ziel ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnte sie doppelt ankommen. Starte die Rücknahme neu, auf der ',
			link: 'Seite des Massenlaufs',
			after: ', den sie zurücknimmt: lynox liest dann jedes Ziel zuerst und sendet nur dorthin, wo die Änderung des Laufs noch steht.',
		});
		expect(bulkSentUnknownParts({ ...done, sentUnknown: 3, sourceRunId: 'src' }, DE)?.before).toMatch(/^Bei 3 Zielen /);
		expect(bulkSentUnknownParts({ ...halted, sentUnknown: 1, sourceRunId: 'src' }, mandate)?.before).toMatch(/nur der Inhaber dieser Instanz, auf der $/);
		// No parts for a write, for no unclear send, for an undo that still runs, or for one that names no run.
		expect(bulkSentUnknownParts({ ...done, kind: 'apply', sentUnknown: 1, sourceRunId: null }, DE)).toBeNull();
		expect(bulkSentUnknownParts({ ...done, kind: 'apply', sentUnknown: 1, sourceRunId: 'src' }, DE)).toBeNull();
		expect(bulkSentUnknownParts({ ...halted, sentUnknown: 0, sourceRunId: 'src' }, DE)).toBeNull();
		expect(bulkSentUnknownParts({ ...running, sentUnknown: 1, sourceRunId: 'src' }, DE)).toBeNull();
		expect(bulkSentUnknownParts({ ...halted, sentUnknown: 1, sourceRunId: null }, DE)).toBeNull();
		// The plural forms in German, for a mandate and while the undo runs.
		expect(bulkSentUnknownText({ ...halted, sentUnknown: 3 }, mandate)).toBe('Bei 3 Zielen ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendungen blieben ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnten sie doppelt ankommen. Neu starten kann die Rücknahme nur der Inhaber dieser Instanz, auf der Seite des Massenlaufs, den sie zurücknimmt; bitte den Inhaber darum. lynox liest dann jedes Ziel zuerst und sendet nur dorthin, wo die Änderung des Laufs noch steht.');
		expect(bulkSentUnknownText({ ...running, sentUnknown: 3 }, DE)).toBe('Bei 3 Zielen ist offen, ob die Rücknahme beim Anbieter angekommen ist. Die Sendungen blieben ohne klare Antwort, und lynox sendet sie nicht noch einmal, sonst könnten sie doppelt ankommen. Sobald diese Rücknahme angehalten oder fertig ist, steht hier, wie es weitergeht.');
		expect(bulkSentUnknownText({ ...running, sentUnknown: 3 }, mandate)).toBe(bulkSentUnknownText({ ...running, sentUnknown: 3 }, DE));
		// A mandate reads a write's sentence as the owner does.
		expect(bulkSentUnknownText({ ...done, kind: 'apply', sentUnknown: 1 }, mandate)).toBe(DE.t('bulk.sent_unknown.one'));
		expect(bulkSentUnknownText({ ...done, kind: 'apply', sentUnknown: 3 }, mandate)).toBe(DE.tf('bulk.sent_unknown.many', { count: '3' }));
		// A write keeps its words, with the chat, and so does a run whose kind is not given.
		expect(bulkSentUnknownText({ ...done, kind: 'apply', sentUnknown: 1 }, DE)).toBe(DE.t('bulk.sent_unknown.one'));
		expect(bulkSentUnknownText({ ...done, kind: 'apply', sentUnknown: 1 }, DE)).toMatch(/im Chat/);
		expect(bulkSentUnknownText({ phase: 'done', haltKey: null, haltReason: null, sentUnknown: 1 }, DE)).toBe(DE.t('bulk.sent_unknown.one'));
	});

	it('says a write\'s unclear sends after a finished undo with the way back, another undo, never a new plan', () => {
		const undone = { phase: 'done', haltKey: null, haltReason: null, kind: 'apply', undoFinished: true } as const;
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 1 }, DE)).toBe('Bei einem Ziel ist offen, ob die Änderung beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort. lynox sendet sie nicht noch einmal, sonst könnte die Änderung doppelt ankommen. Die Rücknahme dieses Laufs ist fertig, die Änderung kann aber noch ankommen. Sieh beim Anbieter nach. Steht sie dort, nimm den Lauf noch einmal zurück.');
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 3 }, DE)).toBe('Bei 3 Zielen ist offen, ob die Änderung beim Anbieter angekommen ist. Die Sendungen blieben ohne klare Antwort. lynox sendet sie nicht noch einmal, sonst könnten Änderungen doppelt ankommen. Die Rücknahme dieses Laufs ist fertig, die Änderungen können aber noch ankommen. Sieh beim Anbieter nach. Steht eine dort, nimm den Lauf noch einmal zurück.');
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 1 }, EN)).toBe('For one target it is unclear whether the change reached the provider. The send got no clear answer. lynox does not send it again, or the change could arrive twice. The undo of this run has finished, but the change may still arrive. Check at the provider. If it is there, undo the run again.');
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 3 }, EN)).toBe('For 3 targets it is unclear whether the change reached the provider. The sends got no clear answer. lynox does not send them again, or changes could arrive twice. The undo of this run has finished, but the changes may still arrive. Check at the provider. If one is there, undo the run again.');
		// A mandate reads that only the owner undoes the run again.
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 1 }, bulkMandateI18n(DE))).toMatch(/Steht sie dort, kann nur der Inhaber dieser Instanz den Lauf noch einmal zurücknehmen\. Bitte den Inhaber darum\.$/);
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 3 }, bulkMandateI18n(EN))).toMatch(/If one is there, only the owner of this instance can undo the run again\. Ask the owner to do so\.$/);
		// Every new mandate sentence of this way back ends on its own sentence, no semicolon.
		for (const tr of [bulkMandateI18n(DE), bulkMandateI18n(EN)]) {
			for (const k of ['bulk.sent_unknown.one_after_undo', 'bulk.sent_unknown.many_after_undo', 'bulk.target_error.write_failed_undo_unchanged', 'bulk.target_error.redirect_undo_unchanged', 'bulk.target_error.sent_unknown_undo_unchanged']) {
				const text = tr.t(k);
				expect(text).not.toContain(';');
				expect(text).toMatch(/(?:zurücknehmen\. Bitte den Inhaber darum|undo the run again\. Ask the owner to do so)\.$/);
			}
		}
		for (const s of [bulkSentUnknownText({ ...undone, sentUnknown: 1 }, DE)!, bulkSentUnknownText({ ...undone, sentUnknown: 3 }, bulkMandateI18n(DE))!]) expect(s).not.toMatch(/im Chat/);
		// An undo has its own words, the mark or not; no undo finished keeps the chat.
		expect(bulkSentUnknownText({ ...undone, kind: 'undo', sentUnknown: 1 }, DE)).toBe(bulkSentUnknownText({ ...undone, kind: 'undo', undoFinished: undefined, sentUnknown: 1 }, DE));
		expect(bulkSentUnknownText({ ...undone, undoFinished: undefined, sentUnknown: 1 }, DE)).toBe(DE.t('bulk.sent_unknown.one'));
		expect(bulkSentUnknownText({ ...undone, sentUnknown: 0 }, DE)).toBeNull();
	});

	it('says the same about targets an earlier send left unclear on every halt, a finished run and every size', () => {
		const one = 'Bei einem Ziel ist offen, ob die Änderung beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort. lynox sendet sie nicht noch einmal, sonst könnte die Änderung doppelt ankommen. Sieh beim Anbieter nach. Fehlt die Änderung dort, bitte lynox im Chat, den Lauf neu zu planen.';
		const states = [
			{ phase: 'writing', haltKey: 'failureRate', total: 5 }, { phase: 'writing', haltKey: 'failureRate', total: 60 },
			{ phase: 'writing', haltKey: 'consecutiveFailures', total: 20 }, { phase: 'writing', haltKey: 'maxTargets', total: 19 },
			{ phase: 'writing', haltKey: 'timeBudget', total: 200 }, { phase: 'done', haltKey: null, total: 5 },
		];
		for (const s0 of states) {
			const s = { ...s0, haltReason: s0.haltKey };
			expect(bulkSentUnknownText({ ...s, sentUnknown: 1 } as Pick<BulkRunDetailData, 'sentUnknown' | 'phase' | 'haltKey' | 'haltReason'>, DE), JSON.stringify(s)).toBe(one);
			expect(bulkSentUnknownText({ ...s, sentUnknown: 3 } as Pick<BulkRunDetailData, 'sentUnknown' | 'phase' | 'haltKey' | 'haltReason'>, EN), JSON.stringify(s))
				.toBe('For 3 targets it is unclear whether the change reached the provider. The sends got no clear answer. lynox does not send them again, or changes could arrive twice. Check at the provider. If a change is missing there, ask lynox in the chat to plan the run again.');
			expect(bulkSentUnknownText({ ...s, sentUnknown: 0 } as Pick<BulkRunDetailData, 'sentUnknown' | 'phase' | 'haltKey' | 'haltReason'>, DE), JSON.stringify(s)).toBeNull();
		}
	});

	const AS_IS = ['unavailable', 'timeBudget', 'consecutiveFailures', 'stoppedByOwner', 'listUnreadable', 'credential', 'unauthorized', 'forbiddenRead', 'blocked', 'creditRefused', 'spendLimit', 'judgeModel', 'judgeProvider', 'unrecorded', 'listReadFailed', 'shopInactive', 'storeAccessEnded', 'storeClientMisnamed', 'bulkRunsOff'];
	const NONE = ['contract', 'listFormWithdrawn', 'listFilterWithdrawn', 'listNotAList', 'listTooLarge', 'listNoProgress', 'listOrder', 'formCost', 'shopifyReadOff'];
	const base = { phase: 'planned' as const, listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false };
	const judged = { judge: { tier: 'fast', unjudged: 3 }, judgeServedBy: { provider: 'mistral', label: 'Mistral Medium' } } as unknown as Pick<BulkRunDetailData, 'judge' | 'judgeServedBy'>;

	// U-232: a store's pass refused a request as it is formed. Its own cause in every phase, the
	// content case before planning anew where the owner can take something out, and for a write or
	// an undo what stays as it is. Planning anew itself is the note no restart moves on (`none`).
	it('words a pass\'s refusal of a request: its cause, what to take out first, and what stays', () => {
		const planned = { ...base, haltKey: 'storeRequestRefused', targetSystem: 'http:shop.example.invalid', costUsd: 0, costCapUsd: null };
		expect(bulkRestartKind(planned)).toBe('none');
		expect(bulkRestartNoneNote('storeRequestRefused')).toBe('bulk.restart.none');
		expect(bulkHaltText(planned, true, DE, false)).toEqual({
			cause: 'lynox hat eine Anfrage dieses Laufs nicht an den Shop gesendet: Ihre Form lässt lynox nicht zu Shopify durch.',
			before: 'Steht in der Regel oder einem Wert etwas wie ein Zugangsschlüssel oder Token, nimm es heraus, bevor lynox den Lauf neu plant.',
		});
		expect(bulkResumeKind(w('storeRequestRefused'))).toBe('none');
		expect(bulkResumeText(w('storeRequestRefused'), true, DE, false)).toEqual({
			cause: 'lynox hat eine Anfrage dieses Laufs nicht an den Shop gesendet: Ihre Form lässt lynox nicht zu Shopify durch.',
			before: 'Steht in der Regel oder einem Wert etwas wie ein Zugangsschlüssel oder Token, nimm es heraus, bevor lynox den Lauf neu plant.',
			check: null, after: null,
			kept: 'Was lynox vor dem Halt geschrieben hat, bleibt geschrieben. Ab dieser Anfrage hat lynox nichts mehr gesendet.',
			soFar: null, allows: null,
		});
		// An undo writes back what the store held: nothing to take out, and what it took back stays.
		expect(bulkResumeText(w('storeRequestRefused', { kind: 'undo' }), true, EN, false)).toEqual({
			cause: 'lynox did not send a request of this undo to the store: lynox does not let a request of this form through to Shopify.',
			before: null, check: null, after: null,
			kept: 'What lynox took back before the halt stays taken back. From this request on, lynox sent nothing more.',
			soFar: null, allows: null,
		});
		// Nothing written yet: nothing is said to stay. Another way to no write on says nothing of it either.
		expect(bulkResumeText(w('storeRequestRefused', { applied: 0 }), true, DE, false)?.kept).toBeNull();
		expect(bulkResumeText(w('storeRequestRefused', { kind: 'undo', applied: 0 }), true, EN, false)?.kept).toBeNull();
		expect(bulkResumeText(w('contract'), true, DE, false)?.kept).toBeNull();
		// The refused request records no error on its own target, but earlier targets can carry one
		// (this fixture has failed ones), so both values are checked. Whether one is marked does not
		// change any of these sentences: they name no failed target.
		expect(bulkHaltText(planned, true, DE, true)).toEqual(bulkHaltText(planned, true, DE, false));
		for (const run of [w('storeRequestRefused'), w('storeRequestRefused', { kind: 'undo' }), w('storeRequestRefused', { applied: 0 })]) {
			expect(bulkResumeText(run, true, DE, true)).toEqual(bulkResumeText(run, true, DE, false));
		}
		for (const [lang, i] of [['de', DE], ['en', EN]] as const) {
			for (const run of [w('storeRequestRefused'), w('storeRequestRefused', { kind: 'undo' })]) {
				for (const [part, text] of Object.entries(bulkResumeText(run, true, i, false)!)) if (text !== null) expect(text, `${lang} ${part}`).not.toMatch(/bulk\.|\{/);
			}
			for (const text of Object.values(bulkHaltText(planned, true, i, false)!)) if (text !== null) expect(text, lang).not.toMatch(/bulk\.|\{/);
		}
	});

	// A run planned before a WooCommerce field was refused, or its undo: the send refuses that field
	// on a reason of its own, never as outside the contract. Going on halts at the same target.
	it('words a halt on a WooCommerce field lynox cannot read as stored, for a run and an undo, and offers no going on', () => {
		expect(bulkResumeKind(w('shownFormOnly'))).toBe('none');
		expect(bulkResumeKind(w('shownFormOnly', { kind: 'undo' }))).toBe('none');
		// No box that continuing does not help: the sentence says it, and the undo's box would name a way that halts again.
		expect(bulkResumeNoneShown('shownFormOnly')).toBe(false);
		expect(bulkResumeNoneShown('contract')).toBe(true);
		expect(bulkResumeNoneShown('storeRequestRefused')).toBe(true);
		expect(bulkResumeText(w('shownFormOnly'), true, DE, false)?.cause).toBe('lynox hat für dieses Ziel nichts gesendet. Der Lauf ändert hier ein Feld, das WooCommerce nur so herausgibt, wie es auf der Seite erscheint, nicht so, wie es gespeichert ist. lynox könnte die Änderung darum nicht genau zurücknehmen. Weiterschreiben hilft hier nicht, der Lauf hielte wieder an diesem Ziel. Was der Lauf schon geschrieben hat, bleibt. Bitte lynox im Chat, den Lauf ohne dieses Feld neu zu planen.');
		expect(bulkResumeText(w('shownFormOnly'), true, EN, false)?.cause).toBe('lynox sent nothing for this target. Here the run changes a field that WooCommerce only returns as the page shows it, not as it is stored. So lynox could not take the change back exactly. Writing on does not help here: the run would stop at this target again. What the run already wrote stays. Ask lynox in the chat to plan the run again without this field.');
		expect(bulkResumeText(w('shownFormOnly', { kind: 'undo' }), true, DE, false)?.cause).toBe('lynox hat dieses Ziel nicht zurückgenommen, auch nicht seine übrigen Werte, und nimmt in dieser Rücknahme nichts mehr zurück. Ein Feld davon gibt WooCommerce nur so heraus, wie es auf der Seite erscheint. lynox kennt den Wert von vorher nur in dieser Form und könnte ihn nicht so zurücksetzen, wie er gespeichert war. Fortsetzen hilft hier nicht, und eine neu gestartete Rücknahme hält wieder an diesem Ziel. Was schon zurückgenommen ist, bleibt so. Setz die noch nicht zurückgenommenen Werte selbst in WordPress unter Produkte zurück. Die Werte von vorher stehen auf dieser Seite, beim betroffenen Feld aber so, wie die Seite es zeigte, nicht so, wie es gespeichert war.');
		expect(bulkResumeText(w('shownFormOnly', { kind: 'undo' }), true, EN, false)?.cause).toBe('lynox did not undo this target, nor its other values, and undoes nothing more in this undo. WooCommerce only returns one of its fields as the page shows it. lynox knows the earlier value only in that form and could not reset it the way it was stored. Continuing does not help here, and an undo started again stops at this target again. What is already undone stays so. Reset the values not yet undone yourself in WordPress under Products. The earlier values are shown on this page, but for the affected field as the page showed it, not as it was stored.');
		// Not the contract's sentence: the target lies inside what the run may write.
		expect(bulkResumeText(w('shownFormOnly'), true, DE, false)?.cause).not.toBe(bulkResumeText(w('contract'), true, DE, false)?.cause);
	});

	it('moves a run on by what it does next, and refuses where a restart would halt again', () => {
		for (const haltKey of AS_IS) expect(bulkRestartKind({ ...base, haltKey }), haltKey).toBe('read');
		for (const haltKey of NONE) expect(bulkRestartKind({ ...base, haltKey }), haltKey).toBe('none');
		expect(bulkRestartKind({ ...base, haltKey: 'listUnreadable', listFirstPage: 'https://shop.example.invalid/items?page=1' })).toBe('list');
		expect(bulkRestartKind({ ...base, ...judged, haltKey: 'unavailable' })).toBe('judge');
		expect(bulkRestartKind({ ...base, ...judged, haltKey: 'costCap' })).toBe('judge_cap');
		// A judged run whose list is still read reads its list on first.
		expect(bulkRestartKind({ ...base, ...judged, haltKey: 'costCap', listFirstPage: 'https://shop.example.invalid/items?page=1' })).toBe('list');
		expect(bulkRestartKind({ ...base, ...judged, haltKey: 'unavailable', judgeServedBy: null })).toBe('no_judge');
		expect(bulkRestartKind({ ...base, ...judged, haltKey: 'unavailable', judgeOwnKey: true })).toBe('judge_own_key');
		// A judged run that cannot be judged does not read its list on either.
		const list = { listFirstPage: 'https://shop.example.invalid/items?page=1' };
		expect(bulkRestartKind({ ...base, ...judged, ...list, haltKey: 'unavailable', judgeOwnKey: true })).toBe('judge_own_key');
		expect(bulkRestartKind({ ...base, ...judged, ...list, haltKey: 'unavailable', judgeServedBy: null })).toBe('no_judge');
		// Not a restart: the waiting halts are starts, a halt with no sentence here offers nothing,
		// and a run past its plan resumes elsewhere.
		expect(bulkRestartKind({ ...base, haltKey: 'awaitingStart' })).toBeNull();
		expect(bulkRestartKind({ ...base, haltKey: 'listed' })).toBeNull();
		expect(bulkRestartKind({ ...base, haltKey: 'expired' })).toBeNull();
		expect(bulkRestartKind({ ...base, haltKey: null })).toBeNull();
		expect(bulkRestartKind({ ...base, phase: 'approved', haltKey: 'unavailable' })).toBeNull();
		expect(bulkRestartKind({ ...base, phase: 'aborted', haltKey: 'contract' })).toBeNull();
	});

	// Every halt the engine can name is placed: restarted, refused, or left to the engine's reason
	// for a stated cause. A new halt reason fails here until it is placed.
	it('places every halt the engine names', () => {
		const STARTS = ['awaitingStart', 'listed'];
		const ENDS_THE_RUN = ['superseded', 'mandateEnded', 'discarded'];
		const WRITE_RUNS_ONLY = ['failureRate', 'expired', 'checksum', 'maxTargets', 'probeRequired', 'atomicRolledBack', 'atomicRollbackIncomplete', 'atomicStoppedRolledBack', 'atomicStoppedRollbackIncomplete', 'atomicTimeRolledBack', 'atomicTimeRollbackIncomplete', 'atomicOffRolledBack', 'atomicOffRollbackIncomplete', 'runUnrecorded', 'shopifyWriteOff', 'markupAddedByShop', 'consentOutdated', 'productWriteNotAsked', 'markupRuleChanged', 'priceRuleChanged', 'forbiddenWrite', 'writeFormUnconfirmed', 'shownFormOnly'];
		const left = [...STARTS, ...ENDS_THE_RUN, ...WRITE_RUNS_ONLY];
		for (const haltKey of Object.keys(BULK_HALT_REASONS)) {
			const kind = bulkRestartKind({ ...base, haltKey });
			expect(kind === null ? left.includes(haltKey) : !left.includes(haltKey), haltKey).toBe(true);
		}
		expect(left.every((k) => k in BULK_HALT_REASONS)).toBe(true);
	});

	const at = (haltKey: string, o: Partial<Pick<BulkRunDetailData, 'phase' | 'targetSystem' | 'costUsd' | 'costCapUsd' | 'judge' | 'listFirstPage' | 'judgeServedBy' | 'judgeOwnKey'>> = {}) =>
		({ phase: 'planned' as BulkRunDetailData['phase'], haltKey, targetSystem: 'http:shop.example.invalid', costUsd: 0, costCapUsd: null, judge: null, listFirstPage: null, judgeServedBy: null, judgeOwnKey: false, ...o });

	it('has a sentence in both languages for every halt it restarts or refuses', () => {
		for (const key of [...AS_IS.filter((k) => k !== 'judgeModel' && k !== 'judgeProvider'), 'costCap', ...NONE]) {
			for (const [lang, table] of [['de', de], ['en', en]] as const) expect(table[`bulk.halt.${key}`], `${lang} ${key}`).toBeTruthy();
		}
		for (const key of ['read', 'list', 'judge', 'kept', 'kept_list', 'cap_low', 'cap_whole', 'none']) {
			expect(de[`bulk.restart.${key}`], key).toBeTruthy();
			expect(en[`bulk.restart.${key}`], key).toBeTruthy();
		}
		for (const key of [...AS_IS, 'costCap', ...NONE]) {
			expect(bulkHaltText(at(key), true, DE, true)?.cause, key).not.toMatch(/^bulk\./);
			expect(bulkHaltText(at(key), false, EN, true)?.cause, key).not.toMatch(/^bulk\./);
		}
	});

	it('words the halt with the run\'s provider, host and amounts', () => {
		// The way on: continue, and if it halts again right away the host is not reachable yet (ux U-105).
		const tryLater = 'Du kannst fortsetzen. Hält der Lauf gleich wieder an, ist shop.example.invalid noch nicht erreichbar; versuch es später noch einmal.';
		expect(bulkHaltText(at('unavailable'), true, DE, true)).toEqual({ cause: 'Der Lauf kam nicht weiter. shop.example.invalid hat nicht geantwortet, oder in lynox ist ein Fehler aufgetreten.', before: tryLater });
		// A judged run may also have stopped on its model, and its way on names both (ux U-105 M1).
		expect(bulkHaltText(at('unavailable', judged), true, DE, true)).toEqual({
			cause: 'Der Lauf kam nicht weiter. shop.example.invalid oder das KI-Modell hat nicht geantwortet, oder in lynox ist ein Fehler aufgetreten.',
			before: 'Du kannst fortsetzen. Hält der Lauf gleich wieder an, antworten shop.example.invalid oder das KI-Modell noch nicht; versuch es später noch einmal.',
		});
		expect(bulkHaltText(at('unavailable', judged), true, EN, true)?.before)
			.toBe('You can continue. If the run halts again right away, shop.example.invalid or the AI model is not answering yet; try again later.');
		expect(bulkHaltText(at('unrecorded'), true, EN, true)).toEqual({ cause: 'lynox could not record a read in this instance\'s log. So lynox stopped reading at that point.', before: null });
		expect(bulkHaltText(at('costCap', { costUsd: 0.0034, costCapUsd: 2 }), true, DE, true)?.cause)
			.toBe('Der Lauf hat die KI-Kostengrenze erreicht, die du beim Start gesetzt hast: 2.00\u00a0USD, angerechnet sind 0.0034\u00a0USD.');
		// What counts toward the limit, not what was paid: a judge call without an answer counts at
		// its worst case (ux U-174).
		expect([de['bulk.halt.costCap'], en['bulk.halt.costCap'], de['bulk.halt.costCap_mandate'], en['bulk.halt.costCap_mandate']]).toEqual([
			'Der Lauf hat die KI-Kostengrenze erreicht, die du beim Start gesetzt hast: {cap}\u00a0USD, angerechnet sind {spent}\u00a0USD.',
			'The run reached the AI cost limit you set at its start: {cap}\u00a0USD, with {spent}\u00a0USD counted toward it.',
			'Der Lauf hat die KI-Kostengrenze erreicht, die der Inhaber beim Start gesetzt hat: {cap}\u00a0USD, angerechnet sind {spent}\u00a0USD.',
			'The run reached the AI cost limit the owner set at its start: {cap}\u00a0USD, with {spent}\u00a0USD counted toward it.',
		]);
		expect(bulkHaltText(at('blocked'), true, DE, true)).toEqual({
			cause: 'Deine Instanz darf shop.example.invalid nicht erreichen.',
			before: 'Soll lynox shop.example.invalid erreichen, schreib an support@lynox.ai. Danach kannst du fortsetzen.',
		});
		expect(bulkHaltText(at('consecutiveFailures', { targetSystem: 'data_store' }), true, DE, true)?.cause)
			.toBe('Dreimal hintereinander liess sich ein Ziel oder eine Seite der Liste nicht lesen.');
		// The step points to the preview the page shows above it (U-573).
		expect(bulkHaltText(at('consecutiveFailures'), true, DE, true)?.before).toBe('Prüfe in der Vorschau die Ziele mit Fehler, bevor du weitermachst.');
		expect(bulkHaltText(at('consecutiveFailures'), true, EN, true)?.before).toBe('Check the targets with an error in the preview before you continue.');
	});

	it('keeps the engine\'s reason on a run past its plan, which halts on the same keys for writes', () => {
		for (const phase of ['writing', 'aborted', 'approved'] as const) {
			expect(bulkHaltText(at('consecutiveFailures', { phase }), true, DE, true), phase).toBeNull();
		}
	});

	it('reads the instance as managed only from a config, unknown otherwise', () => {
		expect(bulkManagedOf(true, { provider: 'anthropic', managed: 'managed_pro' })).toBe(true);
		// A self-hosted instance's config has no `managed` field at all (GET /api/config sets it
		// only when a billing tier is set).
		expect(bulkManagedOf(true, { provider: 'anthropic' })).toBe(false);
		// A refused or failed request carries an error body: no tier in it, and none to read.
		expect(bulkManagedOf(false, { error: 'Unauthorized' })).toBeNull();
		expect(bulkManagedOf(false, { error: 'Service unavailable', managed: null })).toBeNull();
		expect(bulkManagedOf(true, null)).toBeNull();
	});

	it('names the next step by where the instance runs, managed when unknown', () => {
		expect(bulkHaltText(at('blocked'), false, DE, true)?.before).toBe('Trag shop.example.invalid in der Konfiguration deiner Instanz ein. Danach kannst du fortsetzen.');
		expect(bulkHaltText(at('blocked'), null, DE, true)?.before).toBe(bulkHaltText(at('blocked'), true, DE, true)?.before);
		expect(bulkHaltText(at('spendLimit'), true, DE, true)?.before).not.toMatch(/Limits/);
		expect(bulkHaltText(at('spendLimit'), false, DE, true)?.before).toMatch(/oder wenn du es unter Einstellungen → Limits anhebst\.$/);
		expect(bulkHaltText(at('spendLimit'), false, EN, true)?.before).toMatch(/or once you raise it under Settings → Limits\.$/);
	});

	it('promises going on only where the page offers to go on (ux U-105 L1)', () => {
		const noModel = { judge: judged.judge, judgeServedBy: null };
		const ownKey = { ...judged, judgeOwnKey: true };
		const cases: readonly [string, boolean | null, Partial<Pick<BulkRunDetailData, 'judge' | 'judgeServedBy' | 'judgeOwnKey'>>][] = [
			['unavailable', true, {}], ['unavailable', true, judged], ['unauthorized', true, {}], ['blocked', true, {}],
			['blocked', false, {}], ['creditRefused', true, {}], ['spendLimit', true, {}], ['spendLimit', false, {}],
			['consecutiveFailures', true, {}],
		];
		for (const [key, managed, o] of cases) {
			// With a button: the step stands.
			expect([key, managed, bulkRestartKind(at(key, o)), bulkHaltText(at(key, o), managed, DE, true)?.before]).toEqual([key, managed, expect.stringMatching(/^(read|judge)$/), expect.any(String)]);
			// Without one: a judged run with no model, or one on its own key, gets no promise.
			for (const without of [{ ...o, ...noModel }, { ...o, ...ownKey }]) {
				expect([key, managed, without.judgeOwnKey === true, bulkHaltText(at(key, without), managed, DE, true)?.before]).toEqual([key, managed, without.judgeOwnKey === true, null]);
			}
		}
		// A step that does not promise going on still stands without a button.
		expect(bulkHaltText(at('credential', noModel), true, DE, true)?.before).toContain('Einstellungen → API-Verbindungen');
	});

	it('gives a refused access the step to reconnect it, and a missing model the start\'s own sentence', () => {
		const reconnect = 'Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für shop.example.invalid auf „Im Chat verwalten“, um den Zugang neu zu verbinden.';
		expect(bulkHaltText(at('credential'), true, DE, true)?.before).toBe(`${reconnect} Gibt es dort keine, bitte lynox im Chat, den Zugang einzurichten.`);
		// A refused access has a stored one, so no "no profile" clause, and the run continues after (ux U-105).
		expect(bulkHaltText(at('unauthorized'), true, DE, true)?.before).toBe(`${reconnect} Danach kannst du fortsetzen.`);
		expect(bulkHaltText(at('judgeModel'), true, DE, true)).toEqual({ cause: de['bulk.start.no_judge_model'], before: null });
		expect(bulkHaltText(at('judgeProvider'), true, DE, true)).toEqual({ cause: de['bulk.start.no_judge_model'], before: null });
		expect(bulkHaltText(at('expired'), true, DE, true)).toBeNull();
		expect(bulkHaltText(at('awaitingStart'), true, DE, true)).toBeNull();
	});

	// U-826: both models, as the start names them.
	it('names the model at the start and the model now on a halt for a changed model, and the start\'s own sentence where none judges now', () => {
		const now = { judgeServedBy: { provider: 'fireworks', label: 'Nemotron 3 Ultra' } };
		const atStart = { judgeServedAtStart: { provider: 'anthropic', label: 'Claude Haiku 4.5' } };
		expect(bulkHaltText({ ...at('judgeModelChanged', now), ...atStart }, true, DE, true)).toEqual({
			cause: 'lynox hat den Lauf angehalten, weil sich das Modell für die Urteile geändert hat: Beim Start war es Anthropic · Claude Haiku 4.5, jetzt ist es Fireworks · Nemotron 3 Ultra. Die bisherigen Urteile bleiben. Setzt du fort, beurteilt Fireworks · Nemotron 3 Ultra die übrigen Ziele.',
			before: null,
		});
		expect(bulkHaltText({ ...at('judgeModelChanged', now), ...atStart }, true, EN, true)?.cause).toBe(
			'lynox stopped the run because the model for the verdicts has changed: at the start it was Anthropic · Claude Haiku 4.5, now it is Fireworks · Nemotron 3 Ultra. The verdicts so far are kept. If you go on, Fireworks · Nemotron 3 Ultra judges the remaining targets.',
		);
		// Started before the model was kept: the page does not name one it does not know.
		const unknown = bulkHaltText(at('judgeModelChanged', now), true, DE, true)!.cause;
		expect(unknown).toContain('Jetzt ist es Fireworks · Nemotron 3 Ultra.');
		expect(unknown).not.toMatch(/Beim Start war es|geändert|\{/);
		expect(unknown.startsWith('lynox hat den Lauf angehalten, weil es nicht prüfen kann,')).toBe(true);
		expect(bulkHaltText({ ...at('judgeModelChanged'), ...atStart }, true, DE, true)).toEqual({ cause: de['bulk.start.no_judge_model'], before: null });
		// A mandate reads that the owner goes on, never that it can.
		const forMandate = bulkHaltText({ ...at('judgeModelChanged', now), ...atStart }, true, bulkMandateI18n(DE), true)!.cause;
		expect(forMandate).toContain('Setzt der Inhaber fort, beurteilt Fireworks · Nemotron 3 Ultra die übrigen Ziele.');
		expect(bulkHaltText(at('judgeModelChanged', now), true, bulkMandateI18n(EN), true)!.cause).toContain('If the owner goes on,');
	});

	it('shows a small spend, not nothing', () => {
		expect(bulkUsd(0)).toBe('0.00');
		expect(bulkUsd(0.0034)).toBe('0.0034');
		expect(bulkUsd(0.01)).toBe('0.01');
		expect(bulkUsd(1.5)).toBe('1.50');
	});

	it('restarts at the spend limit only with a higher limit', () => {
		expect(bulkRestartCap('3', 2)).toBe(3);
		expect(bulkRestartCap('2,01', 2)).toBe(2.01);
		expect(bulkRestartCap('2', 2)).toBeNull();
		expect(bulkRestartCap('1.50', 2)).toBeNull();
		expect(bulkRestartCap('abc', 2)).toBeNull();
		expect(bulkRestartCap('5', null)).toBe(5);
	});

	// Writing on a run that halted while writing: the halts it moves on from, the ones it cannot,
	// and every sentence the page shows read from the i18n source, both languages.
	const w = (haltKey: string, o: Partial<BulkRunDetailData> = {}) => ({
		phase: 'writing' as BulkRunDetailData['phase'], haltKey, haltReason: 'x', probe: null, targetSystem: 'http:shop.example.invalid',
		probeConfirmed: true, changes: { update: 1000, create: 0, delete: 0, unchanged: 0, invalid: 0 },
		maxTargets: 1000, applied: 550, failed: 51, failedOnce: 70, failureLimit: 50, resumeOpen: 398, resumeTries: 398, resumeSends: 398, sentUnknown: 0, conflicts: 0, ...o,
	});
	const WRITE_ON = ['runUnrecorded', 'unavailable', 'timeBudget', 'stoppedByOwner', 'unrecorded', 'unauthorized', 'forbiddenWrite', 'forbiddenRead', 'credential', 'blocked', 'expired', 'failureRate', 'consecutiveFailures', 'shopifyWriteOff', 'bulkRunsOff', 'writeFormUnconfirmed'];

	// U-551 N1/N2: a 403 says the host refused, never why. A refused write points to the target first,
	// then to the access; a refused read to the access. Word for word, both languages.
	it('words a 403 to a write and to a read as the host\'s refusal, with the target first for a write, in both languages', () => {
		const W = { de: 'shop.example.invalid hat das Schreiben dieses Ziels abgelehnt (HTTP 403) und sagt nicht, warum. Es kann an diesem Ziel liegen oder an den Rechten des Zugangs.', en: 'shop.example.invalid refused to let lynox write this target (HTTP 403) and does not say why. The cause may be this target or the permissions of the access.' };
		const WB = { de: 'Sieh dir dieses Ziel bei shop.example.invalid an. Findest du dort keinen Grund, öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für shop.example.invalid auf das Chat-Symbol, um den Zugang mit Schreibrechten neu zu verbinden. Danach kannst du fortsetzen.', en: 'Look at this target in shop.example.invalid. If you find no reason there, open Settings → API connections and tap the chat icon next to the connection for shop.example.invalid to reconnect the access with write permissions. Then you can continue.' };
		const R = { de: 'shop.example.invalid hat das Lesen abgelehnt (HTTP 403) und sagt nicht, warum. Es kann an den Rechten des Zugangs liegen oder an dem, was lynox lesen wollte.', en: 'shop.example.invalid refused to let lynox read (HTTP 403) and does not say why. The cause may be the permissions of the access or what lynox tried to read.' };
		const RB = { de: 'Fehlen dem Zugang Rechte, öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für shop.example.invalid auf das Chat-Symbol, um ihn neu zu verbinden. Danach kannst du fortsetzen.', en: 'If the access lacks permissions, open Settings → API connections and tap the chat icon next to the connection for shop.example.invalid to reconnect it. Then you can continue.' };
		const RC = { de: 'Fehlen dem Zugang Rechte, öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für shop.example.invalid auf das Chat-Symbol, um ihn neu zu verbinden. Danach kannst du nachprüfen.', en: 'If the access lacks permissions, open Settings → API connections and tap the chat icon next to the connection for shop.example.invalid to reconnect it. Then you can check again.' };
		const unclear = { probeConfirmed: false, maxTargets: 1, applied: 0, sentUnknown: 1, resumeOpen: 3, resumeTries: 1, resumeSends: 0 };
		for (const [lang, i18n] of [['de', DE], ['en', EN]] as const) {
			// A write run: the cause, then its step, and writing on is offered.
			expect(bulkResumeKind(w('forbiddenWrite'))).toBe('write');
			const write = bulkResumeText(w('forbiddenWrite'), true, i18n, true);
			expect([write?.cause, write?.before]).toEqual([W[lang], WB[lang]]);
			const read = bulkResumeText(w('forbiddenRead'), true, i18n, true);
			expect([read?.cause, read?.before]).toEqual([R[lang], RB[lang]]);
			// Checking reads too: a refused read needs the access first; a refused write needs nothing before it.
			const checkRead = bulkResumeText(w('forbiddenRead', unclear), true, i18n, true);
			expect([checkRead?.cause, checkRead?.before]).toEqual([R[lang], RC[lang]]);
			const checkWrite = bulkResumeText(w('forbiddenWrite', unclear), true, i18n, true);
			expect([checkWrite?.cause, checkWrite?.before]).toEqual([W[lang], null]);
			// A planned run reads only: a refused read with its step, which it can be read again after.
			expect(bulkRestartKind(at('forbiddenRead'))).toBe('read');
			expect(bulkHaltText(at('forbiddenRead'), true, i18n, true)).toEqual({ cause: R[lang], before: RB[lang] });
		}
	});

	// The failed and unclear targets of this pass are counted in a write's cause only: an undo keeps
	// its own words, whatever the pass left unclear (U-335).
	it('keeps an undo\'s failure-rate cause when its pass left sends unclear', () => {
		const heads = { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 1, failed: 1, settled: 0, open: 2 };
		expect(bulkResumeText(w('failureRate', { kind: 'undo', failureLimit: 0, heads, passUnclear: 1 }), true, DE, true)?.cause).toBe(DE.t('bulk.halt.failureRate_undo0'));
		expect(bulkResumeText(w('failureRate', { kind: 'undo', failureLimit: 2, heads, passUnclear: 1 }), true, DE, true)?.cause).toBe(DE.tf('bulk.halt.failureRate_undo', { limit: '2' }));
		// Control: the same pass of a write names its failed and unclear targets.
		expect(bulkResumeText(w('failureRate', { failureLimit: 0, heads, passUnclear: 1 }), true, DE, true)?.cause).toBe(DE.tf('bulk.halt.failureRate_mixed_f1_u1', { f: '1', u: '1' }));
	});

	it('sorts the halts of a write run into writing on, writing on under a higher maximum, and no way on', () => {
		for (const k of WRITE_ON) expect(bulkResumeKind(w(k)), k).toBe('write');
		expect(bulkResumeKind(w('maxTargets'))).toBe('max');
		expect(bulkResumeKind(w('checksum'))).toBe('none');
		expect(bulkResumeKind(w('contract'))).toBe('none');
		// Writing on would halt again until the connection is confirmed again; the sentence says to plan anew.
		expect(bulkResumeKind(w('consentOutdated'))).toBe('none');
		// A run halted before its first write (approved, here on an expired approval) writes on too.
		expect(bulkResumeKind(w('expired', { phase: 'approved' }))).toBe('write');
		// Not writing on: a run at its probe has its own way on, a planned run restarts, an ended run does neither.
		expect(bulkResumeKind(w('maxTargets', { probe: { key: 'k', fields: [] } }))).toBeNull();
		expect(bulkResumeKind(w('unavailable', { phase: 'planned' }))).toBeNull();
		expect(bulkResumeKind(w('unavailable', { phase: 'previewed' }))).toBeNull();
		expect(bulkResumeKind(w('atomicRolledBack', { phase: 'aborted' }))).toBeNull();
		expect(bulkResumeKind(w('unavailable', { haltKey: null }))).toBeNull();
	});

	it('names the step before writing on for a store whose access lynox could not renew', () => {
		// Writing on alone would meet the same refusal: the page names the step first, in both languages.
		expect(bulkResumeKind(w('storeAccessEnded'))).toBe('write');
		expect(bulkResumeText(w('storeAccessEnded'), true, DE, true)?.before).toBe('Bitte lynox im Chat, den Shop neu zu verbinden. Danach kannst du den Lauf hier fortsetzen.');
		expect(bulkResumeText(w('storeAccessEnded'), true, EN, true)?.before).toBe('Ask lynox in the chat to connect the store again. Then you can continue the run here.');
		expect(bulkResumeText(w('storeClientMisnamed'), true, DE, true)?.before).toBe('Bitte lynox im Chat, die Verbindung für shop.example.invalid anzupassen. Danach kannst du den Lauf hier fortsetzen.');
		expect(bulkResumeText(w('storeClientMisnamed'), true, EN, true)?.before).toBe('Ask lynox in the chat to fix the connection for shop.example.invalid. Then you can continue the run here.');
	});

	it('names the step first, then checking, for a store whose access ended or whose profile is misnamed, when the run goes on by checking', () => {
		// Without the access the check cannot read the store either: the step comes first and ends with checking.
		const unclear = { probeConfirmed: false, maxTargets: 1, applied: 0, sentUnknown: 1, resumeOpen: 3, resumeTries: 1, resumeSends: 0 };
		expect(bulkResumeKind(w('storeAccessEnded', unclear))).toBe('check');
		expect(bulkResumeText(w('storeAccessEnded', unclear), true, DE, true)?.before).toBe('Bitte lynox im Chat, den Shop neu zu verbinden. Danach kannst du nachprüfen.');
		expect(bulkResumeText(w('storeAccessEnded', unclear), true, EN, true)?.before).toBe('Ask lynox in the chat to connect the store again. Then you can check again.');
		expect(bulkResumeText(w('storeClientMisnamed', unclear), false, DE, true)?.before).toBe('Bitte lynox im Chat, die Verbindung für shop.example.invalid anzupassen. Danach kannst du nachprüfen.');
		expect(bulkResumeText(w('storeClientMisnamed', unclear), false, EN, true)?.before).toBe('Ask lynox in the chat to fix the connection for shop.example.invalid. Then you can check again.');
		for (const key of ['storeAccessEnded', 'storeClientMisnamed']) {
			// The step comes first, the check sentence after it, and nothing follows the check.
			expect(bulkResumeText(w(key, unclear), true, DE, true)?.check, key).toBe(DE.tf('bulk.resume.check_before', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
			expect(bulkResumeText(w(key, unclear), true, DE, true)?.after, key).toBeNull();
		}
		// A step that follows the check stays where it was.
		const markup = bulkResumeText(w('markupAddedByShop', unclear), true, DE, true);
		expect(markup?.before).toBeNull();
		expect(markup?.after).toBe(DE.tf('bulk.halt.markupAddedByShop_before', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
	});

	it('offers no way on that the engine refuses for want of a probe', () => {
		// Without a probe a run writes on only under a maximum of one: a higher one is refused.
		expect(bulkResumeKind(w('maxTargets', { probeConfirmed: false, maxTargets: 1 }))).toBeNull();
		// Nor does it write on under a maximum above one, or under none at all.
		expect(bulkResumeKind(w('unavailable', { probeConfirmed: false, maxTargets: 2 }))).toBeNull();
		expect(bulkResumeKind(w('unavailable', { probeConfirmed: false, maxTargets: null }))).toBeNull();
		expect(bulkResumeText(w('failureRate', { probeConfirmed: false }), true, DE, true)).toBeNull();
		// Under a maximum of one it writes on; with a probe, at any maximum.
		expect(bulkResumeKind(w('unavailable', { probeConfirmed: false, maxTargets: 1 }))).toBe('write');
		expect(bulkResumeKind(w('unavailable', { probeConfirmed: false, maxTargets: null, changes: { update: 1, create: 0, delete: 0, unchanged: 4, invalid: 0 } }))).toBe('write');
		expect(bulkResumeKind(w('unavailable', { maxTargets: null }))).toBe('write');
		// A changed run is past every way on, probe or not.
		expect(bulkResumeKind(w('checksum', { probeConfirmed: false }))).toBe('none');
	});

	it("follows the engine's step after the one send of a run without a probe was answered (U-520)", () => {
		// Halted at its maximum of one, nothing written, nothing unclear. Whether writing on sends a
		// target is the engine's answer (`probeBlock.step`), judged per target; the page counts nothing.
		const block = (step: 'write_one' | 'confirm' | 'too_many' | 'already_first' | null) => ({ probeBlock: { missing: [{ kind: '/products/', cause: 'none' }], step } });
		const answered = { probeConfirmed: false, maxTargets: 1, applied: 0, failed: 1, sentUnknown: 0, conflicts: 1, resumeOpen: 999, resumeTries: 1, resumeSends: 1 };
		const refused = { ...answered, ...block('write_one') };
		expect(bulkFirstSendWay(w('maxTargets', refused))).toBe('write');
		expect(bulkResumeKind(w('maxTargets', refused))).toBe('write');
		const de = bulkResumeText(w('maxTargets', refused), true, DE, true)!;
		expect(de.cause).toBe('shop.example.invalid hat die eine Änderung abgelehnt, die dieser Lauf schreiben durfte. Den Grund siehst du unten beim Ziel. Liegt er beim Anbieter, behebe ihn dort und schreib weiter: Der Lauf schickt dieselbe Änderung noch einmal und sonst nichts. Liegt er am Wert, bitte lynox im Chat, den Lauf neu zu planen.');
		// "lynox now tries the remaining targets" would contradict "nothing else".
		expect(de.kept).toBeNull();
		expect(bulkResumeText(w('maxTargets', refused), true, EN, true)!.cause).toBe('shop.example.invalid refused the one change this run was allowed to write. You can see why below, at the target. If the cause is with the provider, fix it there and continue writing: the run sends the same change again and nothing else. If the cause is the value, ask lynox in the chat to plan the run again.');
		// Writing on would send nothing: the page says so, not an empty end.
		const none = { ...answered, ...block(null) };
		expect(bulkResumeKind(w('maxTargets', none))).toBe('nothing');
		expect(bulkResumeText(w('maxTargets', none), true, DE, true)!.check).toBe(DE.tf('bulk.resume.nothing_left', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		expect(bulkResumeText(w('maxTargets', none), true, DE, true)!.cause).toBe(DE.t('bulk.halt.maxTargets_one'));
		// Every target it could still send failed on what it would send: that reason, not the change at the provider (U-520 N1).
		const stuck = { ...none, probeBlock: { ...none.probeBlock, stuck: 'secret' as const } };
		expect(bulkResumeKind(w('maxTargets', stuck))).toBe('nothing');
		expect(bulkResumeText(w('maxTargets', stuck), true, DE, true)!.check).toBe('Dieser Lauf schickt nichts mehr. Steht in der Regel oder einem Wert etwas wie ein Passwort oder Schlüssel, nimm es heraus und bitte lynox dann im Chat, den Lauf neu zu planen.');
		expect(bulkResumeText(w('maxTargets', stuck), true, EN, true)!.check).toBe('This run sends nothing more. If the rule or a value contains something like a password or key, take it out, then ask lynox in the chat to plan the run again.');
		// Only where the page follows the engine's step: elsewhere the sentence stays.
		expect(bulkResumeText(w('maxTargets', { ...stuck, maxTargets: 2 }), true, DE, true)?.check ?? null).not.toBe(DE.t('bulk.resume.nothing_left_secret'));
		expect(bulkResumeText(w('maxTargets', { ...stuck, kind: 'undo' }), true, DE, true)?.check ?? null).not.toBe(DE.t('bulk.resume.nothing_left_secret'));
		// Any other step, or no answer from the engine, keeps the old answer: nothing offered.
		for (const step of ['confirm', 'too_many', 'already_first'] as const) expect(bulkResumeKind(w('maxTargets', { ...answered, ...block(step) })), step).toBeNull();
		expect(bulkResumeKind(w('maxTargets', { ...answered, probeBlock: null }))).toBeNull();
		expect(bulkResumeKind(w('maxTargets', answered))).toBeNull();
		// Each condition on the run keeps it too.
		expect(bulkResumeKind(w('maxTargets', { ...refused, applied: 1 }))).toBeNull();
		expect(bulkResumeKind(w('maxTargets', { ...refused, maxTargets: 2 }))).toBeNull();
		expect(bulkResumeKind(w('maxTargets', { ...refused, kind: 'undo' }))).toBeNull();
		expect(bulkResumeKind(w('maxTargets', { ...refused, applied: undefined }))).toBeNull();
		expect(bulkFirstSendWay(w('unavailable', refused))).toBeNull();
		// A target found already holding its value counts as applied but was not written by the run.
		expect(bulkResumeKind(w('maxTargets', { ...refused, applied: 1, heads: { deselected: 0, invalid: 0, unchanged: 1, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 3 } }))).toBe('write');
		// With an unclear send the page offers the check, as before.
		expect(bulkResumeKind(w('maxTargets', { ...refused, sentUnknown: 1, resumeSends: 0 }))).toBe('check');
		expect(bulkFirstSendWay(w('maxTargets', { ...refused, sentUnknown: 1 }))).toBeNull();
		// With a probe, the maximum's own way on stays.
		expect(bulkResumeKind(w('maxTargets', { ...refused, probeConfirmed: true }))).toBe('max');
		expect(bulkResumeText(w('maxTargets', { ...refused, probeConfirmed: true }), true, DE, true)!.cause).toBe(DE.t('bulk.halt.maxTargets_one'));
	});

	it('offers to check, not to write on, where the next pass would only read targets an earlier send left unclear', () => {
		// The measured case: one target, its send unclear, the failure halt. Writing on sends nothing.
		const unclear = { probeConfirmed: false, maxTargets: 1, applied: 0, sentUnknown: 1, resumeOpen: 3, resumeTries: 1, resumeSends: 0 };
		expect(bulkResumeKind(w('failureRate', unclear))).toBe('check');
		const one = 'Nachprüfen liest bei shop.example.invalid nach, ob die Änderung da ist; geschickt wird dabei nichts.';
		const text = bulkResumeText(w('failureRate', unclear), true, DE, true);
		// Checking sends nothing: no "before you continue writing", nothing said to be tried.
		expect([text?.check, text?.before, text?.kept, text?.soFar, text?.allows]).toEqual([one, null, null, null, null]);
		// After a check that did not find it, the run is at its maximum and still only checks.
		expect(bulkResumeKind(w('maxTargets', unclear))).toBe('check');
		expect(bulkResumeText(w('maxTargets', unclear), true, DE, true)?.check).toBe(one);
		expect(bulkResumeText(w('unavailable', { ...unclear, sentUnknown: 3 }), true, EN, true)?.check).toBe('Check again looks in shop.example.invalid whether the changes are there; nothing is sent.');
		// A halt's own step still comes first.
		const reconnect = 'Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für shop.example.invalid auf „Im Chat verwalten“, um den Zugang neu zu verbinden. Gibt es dort keine, bitte lynox im Chat, den Zugang einzurichten.';
		expect(bulkResumeText(w('credential', unclear), true, DE, true)?.before).toBe(reconnect);
		// Anything left to send: writing on, as before.
		expect(bulkResumeKind(w('failureRate', { ...unclear, resumeSends: 1 }))).toBe('write');
		expect(bulkResumeKind(w('failureRate', { ...unclear, sentUnknown: 0 }))).toBe('write');
		expect(bulkResumeText(w('failureRate', { ...unclear, resumeSends: 1 }), true, DE, true)?.check).toBeNull();
		// With a probe, a run at its maximum is offered a higher one, which checks them too.
		expect(bulkResumeKind(w('maxTargets', { ...unclear, probeConfirmed: true }))).toBe('max');
		expect(bulkResumeKind(w('unavailable', { ...unclear, probeConfirmed: true, maxTargets: 10 }))).toBe('check');
		// Without one, the engine refuses any resume above one target: nothing is offered.
		expect(bulkResumeKind(w('unavailable', { ...unclear, maxTargets: 2 }))).toBeNull();
		// A halt the page cannot write on from, and a changed run, stay as they were.
		expect(bulkResumeKind(w('superseded', unclear))).toBeNull();
		expect(bulkResumeKind(w('checksum', unclear))).toBe('none');
	});

	it('puts the step to check first where an earlier send is unclear, and says nowhere to continue', () => {
		const unclear = { probeConfirmed: false, maxTargets: 1, applied: 0, sentUnknown: 1, resumeOpen: 3, resumeTries: 1, resumeSends: 0 };
		const check = 'Nachprüfen liest bei shop.example.invalid nach, ob die Änderung da ist; geschickt wird dabei nichts.';
		// (a) Not reachable: the check comes first, the hint about another halt after it.
		const a = bulkResumeText(w('unavailable', unclear), true, DE, true);
		expect([a?.before, a?.check, a?.after]).toEqual([null, check, 'Hält das Nachprüfen gleich wieder an, ist shop.example.invalid noch nicht erreichbar; versuch es später noch einmal.']);
		// (b) No access: reconnecting comes first, as the check needs it too, and ends with checking.
		const b = bulkResumeText(w('unauthorized', unclear), true, DE, true);
		expect([b?.before, b?.check, b?.after]).toEqual(['Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für shop.example.invalid auf „Im Chat verwalten“, um den Zugang neu zu verbinden. Danach kannst du nachprüfen.', check, null]);
		// (c) A blocked host: allowing it comes first, managed and self-hosted.
		expect(bulkResumeText(w('blocked', unclear), true, DE, true)?.before).toBe('Soll lynox shop.example.invalid erreichen, schreib an support@lynox.ai. Danach kannst du nachprüfen.');
		expect(bulkResumeText(w('blocked', unclear), false, DE, true)?.before).toBe('Trag shop.example.invalid in der Konfiguration deiner Instanz ein. Danach kannst du nachprüfen.');
		// Writing switched off stops the check too: enabling it comes first, managed and self-hosted.
		const off = bulkResumeText(w('shopifyWriteOff', unclear), true, DE, true);
		expect([off?.before, off?.after]).toEqual(['Soll lynox in Shopify-Shops nachprüfen und schreiben, schreib an support@lynox.ai. Sobald Bulk-Änderungen freigeschaltet sind, kannst du nachprüfen.', null]);
		const offSelf = bulkResumeText(w('shopifyWriteOff', unclear), false, DE, true);
		expect([offSelf?.before, offSelf?.after]).toEqual(['Du schaltest Bulk-Änderungen in der Konfiguration deiner Instanz frei (`LYNOX_FEATURE_SHOPIFY_BULK_READ`). Danach kannst du nachprüfen.', null]);
		expect(bulkResumeText(w('shopifyWriteOff', unclear), false, EN, true)?.before).toBe('You enable bulk changes in your instance\'s configuration (`LYNOX_FEATURE_SHOPIFY_BULK_READ`). Then you can check again.');
		expect(bulkResumeText(w('markupAddedByShop', unclear), true, DE, true)?.after).toBe(DE.tf('bulk.halt.markupAddedByShop_before', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		// An undo that reaches the check after markup the store added reads the undo's words, cause and step after.
		const undoMarkup = bulkResumeText(w('markupAddedByShop', { ...unclear, kind: 'undo' }), true, DE, true);
		expect(undoMarkup?.after).toBe(DE.tf('bulk.halt.markupAddedByShop_before_undo', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		expect(undoMarkup?.cause).toBe(DE.tf('bulk.halt.markupAddedByShop_undo', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		expect(undoMarkup?.check).toBe(check);
		// A lost access stays first, as before.
		expect(bulkResumeText(w('credential', unclear), true, DE, true)?.before).toBe(DE.tf('bulk.halt.credential_before', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		// No sentence around the check names continuing as the next step, for any halt that can come
		// to it; a way to write on later (Shopify markup) may follow the check.
		for (const key of ['unavailable', 'unauthorized', 'forbiddenWrite', 'forbiddenRead', 'blocked', 'shopifyWriteOff', 'markupAddedByShop', 'credential', 'failureRate', 'consecutiveFailures', 'maxTargets', 'storeAccessEnded', 'storeClientMisnamed']) {
			for (const managed of [true, false]) {
				const text = bulkResumeText(w(key, unclear), managed, DE, true);
				expect(bulkResumeKind(w(key, unclear)), key).toBe('check');
				expect([text?.cause, text?.before, text?.check, text?.after].join(' '), `${key} ${String(managed)}`).not.toMatch(/fortsetzen/);
				const en = bulkResumeText(w(key, unclear), managed, EN, true);
				expect([en?.cause, en?.before, en?.check, en?.after].join(' '), `${key} ${String(managed)} en`).not.toMatch(/can continue\.|continue it/);
				expect(text?.check, key).toBe(check);
			}
		}
		// Written on without an unclear send, the sentences stay as they were.
		expect(bulkResumeText(w('unavailable', { ...unclear, sentUnknown: 0 }), true, DE, true)?.before).toBe(DE.tf('bulk.halt.unavailable_before', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		expect(bulkResumeText(w('unavailable', { ...unclear, sentUnknown: 0 }), true, DE, true)?.after).toBeNull();
	});

	it('says a conflict looked different than expected at the last read, one or several, and nothing at none', () => {
		// True after an unclear send, for an undo, after a later resume and for a local run alike.
		expect(bulkConflictsText({ conflicts: 1 }, DE)).toBe('Ein Ziel stand beim letzten Nachsehen anders da als erwartet; lynox hat es so gelassen.');
		expect(bulkConflictsText({ conflicts: 3 }, DE)).toBe('3 Ziele standen beim letzten Nachsehen anders da als erwartet; lynox hat sie so gelassen.');
		expect(bulkConflictsText({ conflicts: 1 }, EN)).toBe('One target looked different than expected when lynox last checked it; lynox left it as it was.');
		expect(bulkConflictsText({ conflicts: 3 }, EN)).toBe('3 targets looked different than expected when lynox last checked them; lynox left them as they were.');
		expect(bulkConflictsText({ conflicts: 0 }, DE)).toBeNull();
		// The run title names one target in the singular, read from the real table.
		expect(bulkLabel({ kind: 'apply', total: 1, targetSystem: 'http:shop.example.invalid' }, DE)).toBe('1 Ziel · shop.example.invalid');
		expect(bulkLabel({ kind: 'undo', total: 1, targetSystem: 'http:shop.example.invalid' }, EN)).toBe('Undo · 1 target · shop.example.invalid');
		expect(bulkLabel({ kind: 'apply', total: 2, targetSystem: 'http:shop.example.invalid' }, EN)).toBe('2 targets · shop.example.invalid');
	});

	it('offers nothing where every target left had changed at the provider after its unclear send', () => {
		// The check found a third value: a conflict, never sent again, and no longer unclear.
		const changed = { probeConfirmed: false, maxTargets: 1, applied: 0, sentUnknown: 0, conflicts: 1, resumeOpen: 1, resumeTries: 1, resumeSends: 0 };
		expect(bulkResumeKind(w('failureRate', changed))).toBe('nothing');
		// The sentence for a run held only by the password check belongs to the answered first send;
		// a conflict 'nothing' keeps its own, whatever the engine says beside it.
		expect(bulkResumeText(w('failureRate', { ...changed, probeBlock: { missing: [], step: null, stuck: 'secret' as const } }), true, DE, true)!.check).toBe(DE.tf('bulk.resume.nothing_left', { provider: 'shop.example.invalid', host: 'shop.example.invalid' }));
		const text = bulkResumeText(w('blocked', changed), true, DE, true);
		expect([text?.check, text?.before, text?.kept, text?.soFar, text?.allows]).toEqual([
			'Dieser Lauf schickt nichts mehr. Für Ziele, die sich bei shop.example.invalid inzwischen geändert hatten, bitte lynox im Chat, einen neuen Lauf zu planen; er liest den aktuellen Stand.', null, null, null, null]);
		expect(bulkResumeText(w('failureRate', changed), true, EN, true)?.check).toBe('This run sends nothing more. For targets that had changed in shop.example.invalid in the meantime, ask lynox in a chat to plan a new run; it reads the current state.');
		// No support link without the halt's own sentence.
		expect(bulkSupportMailto({ ...w('blocked', changed), id: 'run-7', listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false }, true, DE)).toBeNull();
		// Each part of the rule holds it: something left to send, no conflict, nothing left at all,
		// a target still unclear, or a halt the run cannot write on from.
		expect(bulkResumeKind(w('failureRate', { ...changed, resumeSends: 1 }))).toBe('write');
		expect(bulkResumeKind(w('failureRate', { ...changed, conflicts: 0 }))).toBe('write');
		expect(bulkResumeKind(w('failureRate', { ...changed, resumeTries: 0 }))).toBe('write');
		// Nothing left at all (only targets whose content lynox may not send): no conflict, not this sentence.
		expect(bulkResumeKind(w('failureRate', { ...changed, conflicts: 0, resumeOpen: 0, resumeTries: 0 }))).toBe('write');
		// A target a loop that died still holds is neither unclear here nor a conflict: not 'nothing'.
		expect(bulkResumeKind(w('failureRate', { ...changed, resumeOpen: 2, resumeTries: 2 }))).toBe('write');
		// Targets the maximum holds back never changed: writing on, then a higher maximum, sends them.
		expect(bulkResumeKind(w('stoppedByOwner', { ...changed, probeConfirmed: true, maxTargets: 2, resumeOpen: 3 }))).toBe('write');
		expect(bulkResumeKind(w('failureRate', { ...changed, sentUnknown: 1 }))).toBe('check');
		// At the maximum of one without a probe, the page follows the engine's step there (see the
		// test on the answered first send); without it, nothing is offered, as before.
		expect(bulkResumeKind(w('maxTargets', changed))).toBeNull();
		expect(bulkResumeKind(w('maxTargets', { ...changed, probeConfirmed: true }))).toBe('max');
	});

	it('places every halt the engine names for a write run', () => {
		const PLANNING_ONLY = ['awaitingStart', 'idle', 'listed', 'listNotAList', 'listUnreadable', 'listTooLarge', 'listNoProgress', 'listFormWithdrawn', 'listFilterWithdrawn', 'listOrder', 'listReadFailed', 'shopInactive', 'formCost', 'metafieldDefinitionRefused', 'metafieldJudgeType', 'shopifyReadOff', 'costCap', 'spendLimit', 'creditRefused', 'judgeModel', 'judgeProvider', 'judgeModelChanged',
			// Neither clears by going on, so a write run halted on one is offered no resume: an
			// instance that lost its control plane after approval is not set up again by resuming.
			'shopifySelfHosted', 'shopifyNoApiVersion'];
		const NO_WRITE_ON = ['superseded', 'mandateEnded', 'discarded', 'probeRequired', 'atomicRolledBack', 'atomicRollbackIncomplete', 'atomicStoppedRolledBack', 'atomicStoppedRollbackIncomplete', 'atomicTimeRolledBack', 'atomicTimeRollbackIncomplete', 'atomicOffRolledBack', 'atomicOffRollbackIncomplete'];
		const left = [...PLANNING_ONLY, ...NO_WRITE_ON];
		for (const haltKey of Object.keys(BULK_HALT_REASONS)) {
			const kind = bulkResumeKind(w(haltKey));
			expect(kind === null ? left.includes(haltKey) : !left.includes(haltKey), haltKey).toBe(true);
		}
		expect(left.every((k) => k in BULK_HALT_REASONS)).toBe(true);
	});

	it('has every sentence in both languages for every halt it writes on from or refuses', () => {
		for (const k of [...WRITE_ON, 'maxTargets', 'checksum', 'contract', 'consentOutdated', 'productWriteNotAsked']) {
			for (const [lang, i] of [['de', DE], ['en', EN]] as const) {
				const said = bulkResumeText(w(k), true, i, true)!;
				for (const [part, text] of Object.entries(said)) if (text !== null) expect(text, `${lang} ${k} ${part}`).not.toMatch(/bulk\.|\{/);
			}
		}
	});

	// U-374: the way on goes through the chat; a mandate reads that only the owner can connect.
	it('words a halt for a connection that may not change products, for the owner and for a mandate', () => {
		const none = { applied: 0, sentUnknown: 0 };
		expect(bulkResumeKind(w('productWriteNotAsked'))).toBe('none');
		expect(bulkResumeText(w('productWriteNotAsked', none), true, DE, false)).toEqual({
			cause: 'lynox hat nichts geschrieben. Diese Shopify-Verbindung darf keine Produkte ändern. Prüfe in den App-Einstellungen in Shopify, dass die App Produkte ändern darf, und bitte lynox dann im Chat, Shopify mit dieser Erlaubnis neu zu verbinden.',
			before: null, check: null, after: null, kept: null, soFar: null, allows: null,
		});
		expect(bulkResumeText(w('productWriteNotAsked', none), true, EN, false)?.cause)
			.toBe('lynox wrote nothing. This Shopify connection may not change products. Check in the app settings in Shopify that the app may change products, then ask lynox in the chat to connect Shopify again with that permission.');
		for (const o of [{ applied: 1, sentUnknown: 0 }, { applied: 0, sentUnknown: 1 }]) {
			expect(bulkResumeText(w('productWriteNotAsked', o), true, DE, false)!.cause).toBe('lynox schreibt in diesem Lauf nichts mehr; was schon geschrieben ist, bleibt. Diese Shopify-Verbindung darf keine Produkte ändern. Prüfe in den App-Einstellungen in Shopify, dass die App Produkte ändern darf, und bitte lynox dann im Chat, Shopify mit dieser Erlaubnis neu zu verbinden.');
			expect(bulkResumeText(w('productWriteNotAsked', o), true, EN, false)!.cause).toBe('lynox writes nothing more in this run; what it already wrote stays. This Shopify connection may not change products. Check in the app settings in Shopify that the app may change products, then ask lynox in the chat to connect Shopify again with that permission.');
			expect(bulkResumeText(w('productWriteNotAsked', o), true, bulkMandateI18n(EN), false)!.cause.startsWith('lynox writes nothing more in this run; what it already wrote stays.')).toBe(true);
		}
		expect(bulkResumeText(w('productWriteNotAsked', none), true, bulkMandateI18n(DE), false)?.cause)
			.toBe('lynox hat nichts geschrieben. Diese Shopify-Verbindung darf keine Produkte ändern. Das ändert sich nur, wenn der Inhaber dieser Instanz Shopify mit dieser Erlaubnis neu verbindet; bitte den Inhaber darum und lass den Lauf danach im Chat neu planen.');
		expect(bulkResumeText(w('productWriteNotAsked', none), true, bulkMandateI18n(EN), false)?.cause)
			.toBe('lynox wrote nothing. This Shopify connection may not change products. This only changes when the owner of this instance connects Shopify again with that permission; ask the owner to do so, then ask lynox in the chat to plan the run again.');
	});

	// U-281: the fields with their article, the way on, and "wrote nothing" only where it is true.
	it('words a halt for a connection that does not cover the run\'s fields', () => {
		const none = { applied: 0, sentUnknown: 0 };
		expect(bulkResumeText(w('consentOutdated', { ...none, consentFields: ['descriptionHtml'] }), true, DE, false)).toEqual({
			cause: 'lynox hat nichts geschrieben. Diese Shopify-Verbindung erlaubt lynox noch nicht, die Beschreibung zu ändern. Verbinde Shopify neu (Einstellungen → API-Verbindungen).',
			before: null, check: null, after: null, kept: null, soFar: null, allows: null,
		});
		expect(bulkResumeText(w('consentOutdated', { ...none, consentFields: ['descriptionHtml'] }), true, EN, false)?.cause)
			.toBe('lynox wrote nothing. This Shopify connection does not yet let lynox change the description. Reconnect Shopify (Settings → API connections).');
		expect(bulkResumeText(w('consentOutdated', { ...none, consentFields: ['alt', 'descriptionHtml', 'title'] }), true, DE, false)?.cause)
			.toContain('noch nicht, die Alt-Texte der Bilder, die Beschreibung und den Titel zu ändern.');
		// A field this page has no name for, or none given: "these fields".
		expect(bulkResumeText(w('consentOutdated', { ...none, consentFields: ['descriptionHtml', 'vendor'] }), true, DE, false)?.cause).toContain('noch nicht, diese Felder zu ändern.');
		expect(bulkResumeText(w('consentOutdated', { ...none, consentFields: null }), true, EN, false)?.cause).toContain('does not yet let lynox change these fields.');
		// Something of the run was written, or sent without a clear answer: not "wrote nothing".
		for (const o of [{ applied: 1, sentUnknown: 0 }, { applied: 0, sentUnknown: 1 }]) {
			const de = bulkResumeText(w('consentOutdated', { ...o, consentFields: ['descriptionHtml'] }), true, DE, false)!.cause;
			expect(de).not.toContain('nichts geschrieben');
			expect(de.startsWith('lynox schreibt in diesem Lauf nichts mehr; was schon geschrieben ist, bleibt. Diese Shopify-Verbindung erlaubt lynox noch nicht, die Beschreibung zu ändern.')).toBe(true);
		}
		expect(bulkResumeText(w('consentOutdated', { ...none, consentFields: ['descriptionHtml'] }), true, bulkMandateI18n(DE), false)?.cause)
			.toBe('lynox hat nichts geschrieben. Diese Shopify-Verbindung erlaubt lynox noch nicht, die Beschreibung zu ändern. Das ändert sich nur, wenn der Inhaber dieser Instanz Shopify neu verbindet; bitte den Inhaber darum und lass den Lauf danach im Chat neu planen.');
		// A mandate's session is not sent to a connection only the owner's reconnect sets right.
		for (const [i, lang] of [[DE, 'de'], [EN, 'en']] as const) {
			const mandate = bulkResumeText(w('consentOutdated', { ...none, consentFields: ['descriptionHtml'] }), true, bulkMandateI18n(i), false)!.cause;
			const owner = bulkResumeText(w('consentOutdated', { ...none, consentFields: ['descriptionHtml'] }), true, i, false)!.cause;
			expect(mandate, lang).not.toBe(owner);
			expect(mandate, lang).toMatch(lang === 'de' ? /Inhaber/ : /owner/);
			const more = bulkResumeText(w('consentOutdated', { applied: 1, sentUnknown: 0, consentFields: ['descriptionHtml'] }), true, bulkMandateI18n(i), false)!.cause;
			expect(more, lang).toMatch(lang === 'de' ? /^lynox schreibt in diesem Lauf nichts mehr; .*Inhaber/ : /^lynox writes nothing more in this run; .*owner/);
		}
	});

	it('words why a write run halted, and what to do first', () => {
		expect(bulkResumeText(w('failureRate'), true, DE, true)).toMatchObject({
			cause: 'In diesem Durchgang liessen sich mehr als 50 Ziele nicht schreiben.',
			before: 'Prüfe in der Vorschau die Ziele mit Fehler, bevor du weiterschreibst.',
		});
		// Under twenty targets the halt comes at the first failure.
		expect(bulkResumeText(w('failureRate', { failureLimit: 0 }), true, EN, true)?.cause).toBe('In this pass, a target could not be written.');
		expect(bulkResumeText(w('consecutiveFailures'), true, DE, true)?.cause).toBe('Dreimal hintereinander liess sich ein Ziel nicht schreiben.');
		expect(bulkResumeText(w('unrecorded'), true, DE, true)?.cause).toBe('lynox konnte einen Zugriff auf shop.example.invalid nicht im Protokoll dieser Instanz festhalten. Deshalb hat lynox an dieser Stelle nicht weitergeschrieben.');
		expect(bulkResumeText(w('maxTargets', { maxTargets: 40 }), true, EN, true)?.cause).toBe('The run reached the approved maximum: 40 targets.');
		expect(bulkResumeText(w('maxTargets', { maxTargets: 1 }), true, DE, true)?.cause).toBe('Der Lauf hat die freigegebene Höchstzahl erreicht: ein Ziel.');
		expect(bulkResumeText(w('unauthorized'), true, EN, true)?.before).toBe('Open Settings → API connections and tap “Manage in chat” on the connection for shop.example.invalid to reconnect the access. Then you can continue.');
		expect(bulkResumeText(w('credential'), true, EN, true)?.before).toBe('Open Settings → API connections and tap “Manage in chat” on the connection for shop.example.invalid to reconnect the access. If there is no connection, ask lynox in the chat to set up the access.');
		expect(bulkResumeText(w('unavailable'), true, EN, true)?.before).toBe('You can continue. If the run halts again right away, shop.example.invalid is not reachable yet; try again later.');
		expect(bulkResumeText(w('blocked'), false, DE, true)?.before).toBe('Trag shop.example.invalid in der Konfiguration deiner Instanz ein. Danach kannst du fortsetzen.');
		expect(bulkResumeText(w('blocked'), null, DE, true)?.before).toBe(bulkHaltText(at('blocked'), true, DE, true)?.before);
		expect(bulkResumeText(w('timeBudget'), true, DE, true)).toMatchObject({ before: null, soFar: null, allows: null });
		// Shopify's own switch: who turns it back on depends on who runs the instance.
		expect(bulkResumeText(w('shopifyWriteOff'), true, DE, true)).toMatchObject({
			cause: 'Änderungen per Massenlauf an Shopify-Shops sind auf dieser Instanz ausgeschaltet. Der Lauf ist angehalten. Sobald sie wieder eingeschaltet sind, kannst du ihn hier fortsetzen.',
			before: 'Soll lynox in Shopify-Shops schreiben, schreib an support@lynox.ai. Danach kannst du fortsetzen.',
		});
		expect(bulkResumeText(w('shopifyWriteOff'), false, EN, true)?.before).toBe('You enable bulk changes in your instance\'s configuration (`LYNOX_FEATURE_SHOPIFY_BULK_READ`).');
		// No way on past a changed run: no promise of what writing on keeps.
		expect(bulkResumeText(w('checksum'), true, DE, true)).toEqual({ cause: 'Der Lauf hat sich seit deiner Freigabe geändert.', before: null, check: null, after: null, kept: null, soFar: null, allows: null });
	});

	it('counts as written only what the run wrote: a target found already holding its value is not', () => {
		const heads = (written: number, takenBack: number, unchanged: number) => ({
			deselected: 0, invalid: 0, unchanged, takenBack, written, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 0,
		});
		const TAIL = ' Ausgenommen sind Ziele, deren Inhalt lynox nicht senden darf, und Ziele, bei denen offen ist, ob eine frühere Sendung angekommen ist.';
		const STAYS = `Was schon geschrieben ist, bleibt. lynox versucht alle übrigen Ziele noch einmal.${TAIL}`;
		const NONE = `Bisher ist kein Ziel als geschrieben bestätigt. lynox versucht jetzt die übrigen Ziele.${TAIL}`;
		// Only found ones: applied 2, none written by the run. The found ones are done, so the rest
		// is tried, not all targets; the head counts them as unchanged.
		expect(bulkResumeText(w('timeBudget', { applied: 2, heads: heads(0, 0, 2) }), true, DE, true)?.kept).toBe(NONE);
		expect(bulkResumeText(w('timeBudget', { applied: 2, heads: heads(0, 0, 2), resumeTries: 4 }), true, EN, true)?.kept)
			.toBe('No target is confirmed as written yet. lynox now tries the remaining targets up to the approved maximum. Targets whose content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		// Found and written mixed: something the run wrote stays, as before.
		expect(bulkResumeText(w('timeBudget', { applied: 3, heads: heads(1, 0, 2) }), true, DE, true)?.kept).toBe(STAYS);
		// Written and taken back since counts as applied, as before.
		expect(bulkResumeText(w('timeBudget', { applied: 1, heads: heads(0, 1, 0) }), true, DE, true)?.kept).toBe(STAYS);
		// An engine without heads: applied, as before.
		expect(bulkResumeText(w('timeBudget', { applied: 2 }), true, DE, true)?.kept).toBe(STAYS);
		// An undo counts the same way: a target it found already back on the old value was not taken
		// back by it, so it says none is confirmed and that it undoes the remaining ones (U-364).
		const UNDO_TAIL = ' Ausgenommen sind Ziele, deren früheren Inhalt lynox nicht senden darf, und Ziele, bei denen offen ist, ob eine frühere Sendung angekommen ist.';
		expect(bulkResumeText(w('timeBudget', { kind: 'undo', applied: 2, heads: heads(0, 0, 2) }), true, DE, true)?.kept)
			.toBe(`Bisher ist kein Ziel als zurückgenommen bestätigt. lynox nimmt jetzt die übrigen Ziele zurück.${UNDO_TAIL}`);
		expect(bulkResumeText(w('timeBudget', { kind: 'undo', applied: 3, heads: heads(1, 0, 2) }), true, DE, true)?.kept)
			.toBe(`Was schon zurückgenommen ist, bleibt so. lynox nimmt alle übrigen Ziele zurück.${UNDO_TAIL}`);
	});

	// The halt sentences that say what the run wrote stays count the same way (U-364): a run that
	// only found its targets already holding their values wrote nothing.
	it('says a run that only found its targets wrote nothing, on a refused request, an outdated consent and a missing product write', () => {
		const found = { deselected: 0, invalid: 0, unchanged: 2, takenBack: 0, written: 0, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 1 };
		const wrote = { ...found, unchanged: 1, written: 1 };
		const head = (key: string): string => DE.t(key).split('. ')[0]!;
		expect(bulkResumeText(w('storeRequestRefused', { applied: 2, heads: found }), true, DE, false)?.kept ?? null).toBeNull();
		expect(bulkResumeText(w('storeRequestRefused', { applied: 2, heads: wrote }), true, DE, false)?.kept).toBe(DE.t('bulk.halt.storeRequestRefused_kept'));
		expect(bulkResumeText(w('consentOutdated', { applied: 2, heads: found }), true, DE, false)?.cause.startsWith(head('bulk.halt.consentOutdated'))).toBe(true);
		expect(bulkResumeText(w('consentOutdated', { applied: 2, heads: wrote }), true, DE, false)?.cause.startsWith(head('bulk.halt.consentOutdated_more'))).toBe(true);
		expect(bulkResumeText(w('productWriteNotAsked', { applied: 2, heads: found }), true, DE, false)?.cause.startsWith(head('bulk.halt.productWriteNotAsked'))).toBe(true);
		expect(bulkResumeText(w('productWriteNotAsked', { applied: 2, heads: wrote }), true, DE, false)?.cause.startsWith(head('bulk.halt.productWriteNotAsked_more'))).toBe(true);
	});

	// U-516: a run the stricter HTML check halts is planned again, never continued, and says whether
	// anything of it was written.
	it('offers no way on for a run the HTML check now refuses, and says whether it wrote anything, in DE and EN', () => {
		const found = { deselected: 0, invalid: 0, unchanged: 2, takenBack: 0, written: 0, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 1 };
		const wrote = { ...found, unchanged: 1, written: 1 };
		expect(bulkResumeKind(w('markupRuleChanged'))).toBe('none');
		for (const lang of [DE, EN]) {
			expect(bulkResumeText(w('markupRuleChanged', { applied: 0, heads: found }), true, lang, false)?.cause).toBe(lang.t('bulk.halt.markupRuleChanged'));
			expect(bulkResumeText(w('markupRuleChanged', { applied: 1, heads: wrote }), true, lang, false)?.cause).toBe(lang.t('bulk.halt.markupRuleChanged_more'));
		}
		expect(DE.t('bulk.halt.markupRuleChanged')).toBe('lynox hat nichts geschrieben. lynox prüft das HTML in Produktbeschreibungen inzwischen anders als bei der Vorschau dieses Laufs. Ein Wert des Laufs besteht die neue Prüfung nicht, oder lynox hat ihn nicht so geprüft, wie es ihn jetzt schreiben würde.');
		expect(EN.t('bulk.halt.markupRuleChanged_more')).toBe('lynox writes nothing more in this run. What it already wrote stays. lynox now checks the HTML in product descriptions differently than at this run\'s preview. A value of the run does not pass the new check, or lynox did not check it in the form it would now write.');
		// The way stands once, in the note every halt without going on carries.
		expect(bulkResumeWords({ kind: 'apply', haltKey: 'markupRuleChanged' }, DE)?.none.before).toBe(DE.t('bulk.resume.none'));
	});

	// A translation run the price rule halts is planned again, never continued, and says whether
	// anything of it was written.
	it('offers no way on for a translation run the price rule now halts, and says whether it wrote anything, in DE and EN', () => {
		const found = { deselected: 0, invalid: 0, unchanged: 2, takenBack: 0, written: 0, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 1 };
		const wrote = { ...found, unchanged: 1, written: 1 };
		expect(bulkResumeKind(w('priceRuleChanged'))).toBe('none');
		for (const lang of [DE, EN]) {
			expect(bulkResumeText(w('priceRuleChanged', { applied: 0, heads: found }), true, lang, false)?.cause).toBe(lang.t('bulk.halt.priceRuleChanged'));
			expect(bulkResumeText(w('priceRuleChanged', { applied: 1, heads: wrote }), true, lang, false)?.cause).toBe(lang.t('bulk.halt.priceRuleChanged_more'));
		}
		expect(DE.t('bulk.halt.priceRuleChanged')).toBe('lynox hat nichts geschrieben. lynox lässt Texte, die einen Preis nennen, inzwischen aus Übersetzungen heraus. Bei der Vorschau dieses Laufs galt das noch nicht, und in einem Text des Laufs hat lynox einen Preis erkannt.');
		expect(DE.t('bulk.halt.priceRuleChanged_more')).toBe('lynox schreibt in diesem Lauf nichts mehr. Was schon geschrieben ist, bleibt. lynox lässt Texte, die einen Preis nennen, inzwischen aus Übersetzungen heraus. Bei der Vorschau dieses Laufs galt das noch nicht, und in einem Text des Laufs hat lynox einen Preis erkannt.');
		expect(EN.t('bulk.halt.priceRuleChanged')).toBe('lynox wrote nothing. lynox now leaves texts that name a price out of translations. At this run\'s preview that did not apply yet, and lynox found a price in a text of the run.');
		expect(EN.t('bulk.halt.priceRuleChanged_more')).toBe('lynox writes nothing more in this run. What it already wrote stays. lynox now leaves texts that name a price out of translations. At this run\'s preview that did not apply yet, and lynox found a price in a text of the run.');
		// The way stands once, in the note every halt without going on carries.
		expect(bulkResumeWords({ kind: 'apply', haltKey: 'priceRuleChanged' }, DE)?.none.before).toBe(DE.t('bulk.resume.none'));
	});

	it('says all the rest is tried only when the maximum does not stop the pass first', () => {
		expect(bulkResumeText(w('timeBudget'), true, DE, true)?.kept).toBe('Was schon geschrieben ist, bleibt. lynox versucht alle übrigen Ziele noch einmal. Ausgenommen sind Ziele, deren Inhalt lynox nicht senden darf, und Ziele, bei denen offen ist, ob eine frühere Sendung angekommen ist.');
		expect(bulkResumeText(w('timeBudget', { resumeTries: 4 }), true, DE, true)?.kept).toBe('Was schon geschrieben ist, bleibt. lynox versucht die übrigen Ziele bis zur freigegebenen Höchstzahl. Ausgenommen sind Ziele, deren Inhalt lynox nicht senden darf, und Ziele, bei denen offen ist, ob eine frühere Sendung angekommen ist.');
		// At its maximum the run writes on under the new one the owner types.
		expect(bulkResumeText(w('maxTargets'), true, EN, true)?.kept).toBe('What is already written stays. lynox tries the remaining targets up to the approved maximum. Targets whose content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		// With no target confirmed as written, nothing is said to stay — also where targets failed.
		expect(bulkResumeText(w('expired', { phase: 'approved', applied: 0, failed: 0, failedOnce: 0 }), true, DE, true)?.kept).toBe('Bisher ist kein Ziel als geschrieben bestätigt. lynox versucht jetzt die übrigen Ziele. Ausgenommen sind Ziele, deren Inhalt lynox nicht senden darf, und Ziele, bei denen offen ist, ob eine frühere Sendung angekommen ist.');
		expect(bulkResumeText(w('consecutiveFailures', { applied: 0, failed: 3, failedOnce: 3 }), true, EN, true)?.kept).toBe('No target is confirmed as written yet. lynox now tries the remaining targets. Targets whose content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		expect(bulkResumeText(w('unavailable', { applied: 0, resumeTries: 4 }), true, DE, true)?.kept).toBe('Bisher ist kein Ziel als geschrieben bestätigt. lynox versucht jetzt die übrigen Ziele bis zur freigegebenen Höchstzahl. Ausgenommen sind Ziele, deren Inhalt lynox nicht senden darf, und Ziele, bei denen offen ist, ob eine frühere Sendung angekommen ist.');
		expect(bulkResumeText(w('unavailable', { applied: 0, resumeTries: 4 }), true, EN, true)?.kept).toBe('No target is confirmed as written yet. lynox now tries the remaining targets up to the approved maximum. Targets whose content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
	});

	it('counts the targets failed so far, as at least the ones failed now on a run from before the count', () => {
		expect(bulkResumeText(w('failureRate'), true, DE, true)?.soFar).toBe('70 Ziele sind bisher mindestens einmal gescheitert.');
		expect(bulkResumeText(w('consecutiveFailures', { failedOnce: 1 }), true, EN, true)?.soFar).toBe('1 target has failed at least once so far.');
		expect(bulkResumeText(w('failureRate', { failedOnce: null }), true, DE, true)?.soFar).toBe('Bisher sind mindestens 51 Ziele ohne Bestätigung.');
		expect(bulkResumeText(w('failureRate', { failedOnce: null, failed: 1 }), true, EN, true)?.soFar).toBe('So far, at least 1 target has no confirmation.');
	});

	const HEADS0 = { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 0 };
	it('leaves the counting sentence out where the cause already counts every target failed so far, and keeps it where it adds a number (U-573)', () => {
		const soFar = (o: Partial<BulkRunDetailData>, i: BulkI18n = DE) => bulkResumeText(w('failureRate', o), true, i, true)?.soFar;
		// "In this pass, a target could not be written": the one target failed so far is that one.
		expect(soFar({ failureLimit: 0, failedOnce: 1 })).toBeNull();
		expect(soFar({ failureLimit: 0, failedOnce: 1 }, EN)).toBeNull();
		// An undo's cause counts it the same way.
		expect(bulkResumeText(w('failureRate', { kind: 'undo', failureLimit: 0, failedOnce: 1 }), true, DE, true)?.soFar).toBeNull();
		// It stays where it counts more: earlier passes failed too.
		expect(soFar({ failureLimit: 0, failedOnce: 3 })).toBe('3 Ziele sind bisher mindestens einmal gescheitert.');
		expect(soFar({ heads: { ...HEADS0, failed: 2 }, passUnclear: 1, failedOnce: 4 }, EN)).toBe('4 targets have failed at least once so far.');
		// It stays where the cause names no number of failed targets: a limit, or only unclear sends.
		expect(soFar({ failureLimit: 5, failedOnce: 6 })).toBe('6 Ziele sind bisher mindestens einmal gescheitert.');
		expect(soFar({ failureLimit: 0, heads: { ...HEADS0, failed: 0, unclear: 1 }, passUnclear: 1, failedOnce: 1 })).toBe('1 Ziel ist bisher mindestens einmal gescheitert.');
		expect(bulkResumeText(w('consecutiveFailures', { failedOnce: 3 }), true, DE, true)?.soFar).toBe('3 Ziele sind bisher mindestens einmal gescheitert.');
		// A run from before the count keeps its "at least" sentence.
		expect(soFar({ failureLimit: 0, failedOnce: null, failed: 1 })).toBe('Bisher ist mindestens 1 Ziel ohne Bestätigung.');
		// Without the counting sentence the page still says what the next pass may fail.
		expect(bulkResumeText(w('failureRate', { failureLimit: 0, failedOnce: 1 }), true, DE, true)?.allows).not.toBeNull();
	});

	it('keeps the counting sentence for a pass of 2 failed and 1 unclear target with 3 failed so far, the engine counting the unclear one too (U-573)', () => {
		const run = w('failureRate', { failureLimit: 0, heads: { ...HEADS0, failed: 2, unclear: 1 }, passUnclear: 1, failedOnce: 3 });
		expect(bulkResumeText(run, true, DE, true)?.cause).toBe('In diesem Durchgang liessen sich 2 Ziele nicht schreiben, und bei 1 Ziel blieb offen, ob die Änderung angekommen ist.');
		expect(bulkResumeText(run, true, DE, true)?.soFar).toBe('3 Ziele sind bisher mindestens einmal gescheitert.');
		expect(bulkResumeText(run, true, EN, true)?.soFar).toBe('3 targets have failed at least once so far.');
	});

	it('tells the owner to check the one target with an error in the singular, and more of them in the plural (U-573)', () => {
		const before = (marked: boolean | number, i: BulkI18n = DE, o: Partial<BulkRunDetailData> = {}) => bulkResumeText(w('failureRate', o), true, i, marked)?.before;
		expect(before(1)).toBe('Prüfe in der Vorschau das Ziel mit Fehler, bevor du weiterschreibst.');
		expect(before(1, EN)).toBe('Check the target with an error in the preview before you continue writing.');
		expect(before(2)).toBe('Prüfe in der Vorschau die Ziele mit Fehler, bevor du weiterschreibst.');
		expect(before(true, EN)).toBe('Check the targets with an error in the preview before you continue writing.');
		expect(before(1, DE, { kind: 'undo' })).toBe('Prüfe in der Vorschau das Ziel mit Fehler, bevor du die Rücknahme fortsetzt.');
		expect(before(1, EN, { kind: 'undo' })).toBe('Check the target with an error in the preview before you continue the undo.');
		expect(before(0)).toBeNull();
		expect(before(false)).toBeNull();
	});

	it('says in the undo offer that targets found already holding their value stay as they are', () => {
		const ex = (found: number | undefined, open: number, i: BulkI18n) => bulkUndoExplainText({ undoableParts: { written: 4, open }, ...(found === undefined ? {} : { foundAsPlanned: found }) }, i);
		expect(ex(1, 0, DE)).toBe(`${DE.t('bulk.undo.explain')} 1\u00a0Ziel hatte den geplanten Wert schon und bleibt, wie es ist.`);
		expect(ex(2, 0, DE)).toBe(`${DE.t('bulk.undo.explain')} 2\u00a0Ziele hatten den geplanten Wert schon und bleiben, wie sie sind.`);
		expect(ex(1, 0, EN)).toBe(`${EN.t('bulk.undo.explain')} 1\u00a0target already held the planned value and stays as it is.`);
		expect(ex(3, 0, EN)).toBe(`${EN.t('bulk.undo.explain')} 3\u00a0targets already held the planned value and stay as they are.`);
		// After the sentence about targets of which it is open, too.
		expect(ex(1, 2, DE)).toMatch(/Bei 2\u00a0weiteren Zielen ist offen.* 1\u00a0Ziel hatte den geplanten Wert schon und bleibt, wie es ist\.$/);
		// None found, or an engine that sends no count: the sentence as before.
		expect(ex(0, 0, DE)).toBe(DE.t('bulk.undo.explain'));
		expect(ex(undefined, 0, EN)).toBe(EN.t('bulk.undo.explain'));
	});

	it('says found targets were already as planned in a run with an entry to delete, not that they held the planned value', () => {
		const ex = (found: number, deletes: number, i: BulkI18n) => bulkUndoExplainText({ undoableParts: { written: 4, open: 0 }, foundAsPlanned: found, changes: { delete: deletes } }, i);
		expect(ex(2, 1, DE)).toBe(`${DE.t('bulk.undo.explain')} 2\u00a0Ziele waren schon im geplanten Stand und bleiben, wie sie sind.`);
		expect(ex(1, 1, DE)).toBe(`${DE.t('bulk.undo.explain')} 1\u00a0Ziel war schon im geplanten Stand und bleibt, wie es ist.`);
		expect(ex(3, 2, EN)).toBe(`${EN.t('bulk.undo.explain')} 3\u00a0targets were already as planned and stay as they are.`);
		expect(ex(1, 1, EN)).toBe(`${EN.t('bulk.undo.explain')} 1\u00a0target was already as planned and stays as it is.`);
		// No entry to delete in the run: the sentence as before.
		expect(ex(2, 0, DE)).toBe(`${DE.t('bulk.undo.explain')} 2\u00a0Ziele hatten den geplanten Wert schon und bleiben, wie sie sind.`);
	});

	it('names targets of which it is open whether the change arrived apart from the written ones, in the undo offer', () => {
		const ex = (written: number, open: number | null, i: BulkI18n) => bulkUndoExplainText(open === null ? {} : { undoableParts: { written, open } }, i);
		// Only written targets, or an engine without the parts: the sentence as before.
		expect(ex(2, 0, DE)).toBe(DE.t('bulk.undo.explain'));
		expect(ex(0, null, EN)).toBe(EN.t('bulk.undo.explain'));
		// Written and open.
		expect(ex(2, 3, DE)).toContain('Bei 3\u00a0weiteren Zielen ist offen, ob die Änderung beim Anbieter angekommen ist.');
		expect(ex(2, 1, DE)).toContain('Bei einem weiteren Ziel ist offen, ob');
		expect(ex(2, 1, EN)).toContain('For one more target it is unclear whether');
		// The singular forms in full: one target, never "those".
		expect(ex(2, 1, EN)).toBe('Taking back restores the previous value of every written target. For one more target it is unclear whether the change reached the provider. For that target, it checks first and only resets where the value from this run is in place. If someone has changed a target since, it leaves that target as it is and shows it to you. Before writing, it tells you how many targets it will work on, and needs a second approval.');
		expect(ex(0, 1, EN)).toBe('No target is confirmed as written. For one target it is unclear whether the change reached the provider. Taking back checks that target and restores the previous value only where the value from this run is in place. Before writing, it tells you how many targets it will work on, and needs a second approval.');
		expect(ex(2, 3, DE)).toMatch(/^Die Rücknahme stellt bei jedem geschriebenen Ziel/);
		// None written: it does not say "every written target".
		expect(ex(0, 1, DE)).toMatch(/^Kein Ziel ist als geschrieben bestätigt\. Bei einem Ziel ist offen, ob/);
		expect(ex(0, 2, EN)).toMatch(/^No target is confirmed as written\. For 2\u00a0targets it is unclear/);
		expect(ex(0, 2, DE)).not.toContain('jedem geschriebenen Ziel');
		// No number promised before writing that the undo cannot know.
		for (const [w, o] of [[2, 3], [0, 1]] as const) {
			expect(ex(w, o, DE)).toContain('Vor dem Schreiben sagt sie dir, wie viele Ziele sie sich vornimmt');
			expect(ex(w, o, DE)).not.toContain('zurückbekommen');
			expect(ex(w, o, EN)).toContain('Before writing, it tells you how many targets it will work on');
		}
	});

	it('does not count a target whose write was never confirmed as getting its value back, in the undo approval', () => {
		const ap = (update: number, create: number, undoOpen: number | undefined, i: BulkI18n) =>
			bulkUndoApproveText({ changes: { update, create, delete: 0, unchanged: 0, invalid: 0 }, ...(undoOpen === undefined ? {} : { undoOpen }) }, i);
		expect(ap(3, 0, undefined, DE)).toBe('3\u00a0Ziele bekommen ihren Wert von vorher zurück. Ziele, die seither jemand geändert hat, bleiben, wie sie sind.');
		// One target with none open: the singular sentence, never "1 Ziele".
		expect(ap(1, 0, undefined, DE)).toBe('1\u00a0Ziel bekommt seinen Wert von vorher zurück. Hat es seither jemand geändert, bleibt es, wie es ist.');
		expect(ap(0, 1, 0, EN)).toBe('1\u00a0target gets its previous value back. If someone has changed it since then, it stays as it is.');
		expect(ap(3, 0, 0, EN)).toBe('3\u00a0targets get their previous value back. Targets that someone has changed since then stay as they are.');
		expect(ap(2, 1, 1, DE)).toBe('2\u00a0geschriebene Ziele bekommen ihren Wert von vorher zurück. Bei einem weiteren Ziel sieht die Rücknahme zuerst nach und setzt nur zurück, wo der Wert aus dem ursprünglichen Lauf steht. Ziele, die seither jemand geändert hat, bleiben, wie sie sind.');
		expect(ap(3, 0, 2, DE)).toBe('1\u00a0geschriebenes Ziel bekommt seinen Wert von vorher zurück. Bei 2\u00a0weiteren Zielen sieht die Rücknahme zuerst nach und setzt nur zurück, wo der Wert aus dem ursprünglichen Lauf steht. Ziele, die seither jemand geändert hat, bleiben, wie sie sind.');
		expect(ap(4, 0, 1, EN)).toBe('3\u00a0written targets get their previous value back. For one more target, taking back checks first and only resets where the value from the original run is in place. Targets that someone has changed since then stay as they are.');
		expect(ap(2, 0, 2, DE)).toBe('Bei 2\u00a0Zielen sieht die Rücknahme zuerst nach und setzt nur zurück, wo der Wert aus dem ursprünglichen Lauf steht.');
		expect(ap(1, 0, 1, EN)).toBe('For one target, taking back checks first and only resets where the value from the original run is in place.');
		// An older or out-of-step count above the targets is held to them: never a negative written count.
		expect(ap(1, 0, 2, DE)).toBe('Bei einem Ziel sieht die Rücknahme zuerst nach und setzt nur zurück, wo der Wert aus dem ursprünglichen Lauf steht.');
	});

	it('says in the undo approval, where no target gets a value back, that the owner took every target out, that only the deletes are left after a take-out, or that the source only created entries', () => {
		const ap = (update: number, deletes: number, tookOut: boolean, i: BulkI18n, listed = tookOut) =>
			bulkUndoApproveText({ changes: { update, create: 0, delete: deletes, unchanged: 0, invalid: 0 }, undoOpen: 0 }, i, { tookOut, listed });
		expect(ap(0, 0, true, DE)).toBe('Du hast alle Ziele herausgenommen, die einen Wert zurückbekämen; darum schreibt diese Rücknahme nichts. Nimm eines wieder auf, oder lass sie mit „Nicht jetzt“ liegen.');
		expect(ap(0, 0, true, EN)).toBe('You took out every target that would get a value back, so this undo writes nothing. Put one back, or leave it with “Not now”.');
		expect(ap(0, 1, true, DE)).toBe('Du hast alle Ziele herausgenommen, die einen Wert zurückbekämen; die Rücknahme löscht nur noch den Eintrag unten.');
		expect(ap(0, 1, true, EN)).toBe('You took out every target that would get a value back; the undo now only deletes the entry below.');
		expect(ap(0, 3, true, DE)).toBe('Du hast alle Ziele herausgenommen, die einen Wert zurückbekämen; die Rücknahme löscht nur noch die 3\u00a0Einträge unten.');
		expect(ap(0, 3, true, EN)).toBe('You took out every target that would get a value back; the undo now only deletes the 3\u00a0entries below.');
		// Nothing taken out and no target listed: the source only created entries, and the sentence does not say the owner took any out.
		expect(ap(0, 1, false, DE)).toBe('Diese Rücknahme schreibt keine Werte zurück; sie löscht nur den Eintrag unten.');
		expect(ap(0, 1, false, EN)).toBe('This undo writes no value back; it only deletes the entry below.');
		expect(ap(0, 3, false, DE)).toBe('Diese Rücknahme schreibt keine Werte zurück; sie löscht nur die 3\u00a0Einträge unten.');
		expect(ap(0, 3, false, EN)).toBe('This undo writes no value back; it only deletes the 3\u00a0entries below.');
		// A target left that gets a value back: the family as before, taken out or not.
		expect(ap(1, 2, true, DE)).toBe('1\u00a0Ziel bekommt seinen Wert von vorher zurück. Hat es seither jemand geändert, bleibt es, wie es ist.');
		// Without options it reads as nothing taken out and nothing listed.
		expect(bulkUndoApproveText({ changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 }, undoOpen: 0 }, DE)).toBe('Diese Rücknahme schreibt keine Werte zurück; sie löscht nur den Eintrag unten.');
	});

	it('says in the undo approval, where every listed target is refused and none taken out, that nothing comes back and why, not that anyone took a target out', () => {
		const ap = (deletes: number, i: BulkI18n) =>
			bulkUndoApproveText({ changes: { update: 0, create: 0, delete: deletes, unchanged: 0, invalid: 2 }, undoOpen: 0 }, i, { tookOut: false, listed: true });
		expect(ap(0, DE)).toBe('Diese Rücknahme schreibt nichts: Kein Ziel bekommt seinen Wert von vorher zurück. Der Grund steht bei jedem Ziel. Verwirf sie, oder lass sie mit „Nicht jetzt“ liegen.');
		expect(ap(0, EN)).toBe('This undo writes nothing: no target gets its previous value back. The reason is shown by each target. Discard it, or leave it with “Not now”.');
		// Not listed either (no target at all): still nothing back, never "you took out".
		expect(bulkUndoApproveText({ changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 }, undoOpen: 0 }, DE)).toBe(ap(0, DE));
		expect(ap(1, DE)).toBe('Kein Ziel bekommt seinen Wert von vorher zurück; die Rücknahme löscht nur noch den Eintrag unten.');
		expect(ap(1, EN)).toBe('No target gets its previous value back; the undo now only deletes the entry below.');
		expect(ap(3, DE)).toBe('Kein Ziel bekommt seinen Wert von vorher zurück; die Rücknahme löscht nur noch die 3\u00a0Einträge unten.');
		expect(ap(3, EN)).toBe('No target gets its previous value back; the undo now only deletes the 3\u00a0entries below.');
		for (const d of [0, 1, 3]) {
			expect(ap(d, DE)).not.toContain('Du hast');
			expect(ap(d, EN)).not.toContain('You took');
		}
	});

	it('says what writing on lets fail, by the limit against the open targets', () => {
		const allows = (o: Partial<BulkRunDetailData>, i: BulkI18n) => bulkResumeText(w('failureRate', o), true, i, true)?.allows;
		// The limit below the open targets.
		expect(allows({}, DE)).toBe('Dabei dürfen noch einmal bis zu 50 Ziele scheitern, oder drei in Folge, bevor der Lauf wieder anhält.');
		expect(allows({}, EN)).toBe('Up to 50 more targets may then fail, or three in a row, before the run stops again.');
		expect(allows({ failureLimit: 2 }, EN)).toBe('Up to 2 more targets may then fail before the run stops again.');
		expect(allows({ failureLimit: 1 }, DE)).toBe('Dabei darf noch einmal ein Ziel scheitern, bevor der Lauf wieder anhält.');
		expect(allows({ failureLimit: 1 }, EN)).toBe('One more target may then fail before the run stops again.');
		expect(allows({ failureLimit: 0 }, EN)).toBe('The run then stops at the next target that cannot be written.');
		// The limit at or above the open targets: the share cannot be passed.
		expect(allows({ resumeOpen: 38, resumeTries: 38 }, DE)).toBe('Wegen Fehlschlägen hält der Lauf dann nur noch an, wenn drei Ziele in Folge scheitern.');
		expect(allows({ resumeOpen: 50, resumeTries: 50 }, EN)).toBe('The run then only stops for failures if three targets in a row fail.');
		expect(allows({ resumeOpen: 3, resumeTries: 3, failureLimit: 3 }, DE)).toBe('Wegen Fehlschlägen hält der Lauf dann nur noch an, wenn drei Ziele in Folge scheitern.');
		expect(allows({ resumeOpen: 2, resumeTries: 2 }, DE)).toBe('Wegen Fehlschlägen hält der Lauf dann nicht mehr an. Es sind nur noch 2 Ziele übrig.');
		expect(allows({ resumeOpen: 1, resumeTries: 1 }, EN)).toBe('The run then no longer stops because of failures. Only one target is left.');
		expect(allows({ resumeOpen: 1, resumeTries: 1 }, DE)).toBe('Wegen Fehlschlägen hält der Lauf dann nicht mehr an. Es ist nur noch ein Ziel übrig.');
		// Bounded by the open targets, never by the maximum: a target can fail before it is sent to.
		expect(allows({ resumeTries: 1 }, DE)).toBe(allows({}, DE));
		expect(allows({ resumeOpen: 0, resumeTries: 0 }, DE)).toBeNull();
		// Only on a halt on failures.
		expect(bulkResumeText(w('timeBudget'), true, DE, true)?.allows).toBeNull();
	});

	it('takes a maximum above the current one and at most every target, as a whole number', () => {
		expect(bulkResumeMax(41, 40, 100)).toBe(41);
		expect(bulkResumeMax('100', 40, 100)).toBe(100);
		expect(bulkResumeMax(40, 40, 100)).toBeNull();
		expect(bulkResumeMax(101, 40, 100)).toBeNull();
		expect(bulkResumeMax(41.5, 40, 100)).toBeNull();
		expect(bulkResumeMax(0, null, 100)).toBeNull();
		expect(bulkResumeMax('', 40, 100)).toBeNull();
	});

	// The halts neither a restart nor writing on moves past: a run waiting for its start, one at
	// a probe it may not write past yet, one ended before it was approved.
	const any = (haltKey: string, o: Partial<BulkRunDetailData> = {}) => ({
		...w(haltKey), id: 'run-7', costUsd: 0, costCapUsd: null, judge: null, listFirstPage: null, judgeServedBy: null, judgeOwnKey: false, ...o,
	}) as unknown as BulkRunDetailData;
	const PROBE = { key: 'p-1', fields: ['title'] };

	it('says for every halt the engine has a sentence of its own, never the engine\'s reason', () => {
		// Over the engine's own set: a halt shows in the phase it halts in, so each key needs a
		// sentence in at least one of them; the keys of this page's own sets are held to theirs below.
		for (const haltKey of Object.keys(BULK_HALT_REASONS)) {
			const engine = BULK_HALT_REASONS[haltKey as keyof typeof BULK_HALT_REASONS];
			const said = (['planned', 'writing', 'aborted'] as const).map((phase) =>
				bulkHaltCause(any(haltKey, { phase, haltReason: engine, probe: haltKey === 'probeRequired' ? PROBE : null }), true, 'Ziele lesen', DE));
			expect(said.some((x) => x !== engine && !/bulk\.|\{/.test(x)), haltKey).toBe(true);
		}
	});

	// A halt whose cause is the owner's alone reaches any other reader under one key (U-752): the page
	// says the owner sees why, in every phase, whatever reason text came with it.
	it('says for the owner-only key that only the owner sees why, in the server\'s words in English', () => {
		for (const phase of ['planned', 'approved', 'writing', 'aborted'] as const) {
			for (const [lang, i] of [['de', DE], ['en', EN]] as const) {
				const run = any(BULK_HALT_OWNER_ONLY_KEY, { phase, haltReason: BULK_HALT_OWNER_ONLY_SHOWN });
				expect(bulkHaltCause(run, true, null, i, true), `${phase} ${lang}`).toBe(i.t('bulk.halt.ownerOnly'));
				expect(bulkHaltCause(run, true, 'Ziele lesen', i, false), `${phase} ${lang}`).toBe(i.t('bulk.halt.ownerOnly'));
			}
		}
		expect(EN.t('bulk.halt.ownerOnly')).toBe(BULK_HALT_OWNER_ONLY_SHOWN);
		expect(DE.t('bulk.halt.ownerOnly')).toBe('Dieser Lauf kann vorerst nicht weitergehen. Den Grund sehen und beheben kann nur der Inhaber dieser Instanz. Brauchst du den Lauf, wende dich an den Inhaber.');
	});

	// Bulk runs turned off by the lynox team, not the owner: the page opens only once they are on
	// again, so each step says they work here again. No support link: the push named support.
	describe('a run halted because the lynox team turned bulk runs off', () => {
		const WROTE_DE = 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet, darum ist der Lauf angehalten.';
		const WROTE_EN = 'The lynox team turned off bulk runs for this instance, so the run is halted.';
		// An undo that is not atomic says it is the undo that halted.
		const UNDO_DE = 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet, darum ist die Rücknahme angehalten.';
		const UNDO_EN = 'The lynox team turned off bulk runs for this instance, so the undo is halted.';

		it('a write run: its cause, the step to continue, writing on offered, no support link', () => {
			const run = w('bulkRunsOff', { failed: 0, failedOnce: 0 });
			expect(bulkResumeKind(run)).toBe('write');
			const de = bulkResumeText(run, true, DE, false)!;
			const en = bulkResumeText(run, true, EN, false)!;
			expect([de.cause, de.before]).toEqual([`${WROTE_DE} Was er schon geschrieben hat, bleibt so.`, 'Massenläufe laufen hier wieder. Du kannst fortsetzen.']);
			expect([en.cause, en.before]).toEqual([`${WROTE_EN} What it already wrote stays as it is.`, 'Bulk runs work here again. You can continue.']);
			expect(bulkSupportMailto({ ...run, id: 'run-7', listFirstPage: null, judge: null, judgeServedBy: null, judgeOwnKey: false }, true, DE)).toBeNull();
			expect(bulkHaltHeadKey({ haltKey: 'bulkRunsOff', phase: 'writing' })).toBe('bulk.head.halted');
			expect(bulkHaltSuffixKey({ haltKey: 'bulkRunsOff' })).toBe('bulk.halted_suffix');
		});

		it('a write run whose way on is to check, or that has nothing left to send, still says bulk runs work here again', () => {
			const check = w('bulkRunsOff', { sentUnknown: 1, resumeSends: 0, failed: 0, failedOnce: 0 });
			expect(bulkResumeKind(check)).toBe('check');
			expect(bulkResumeText(check, true, DE, false)).toMatchObject({ cause: `${WROTE_DE} Was er schon geschrieben hat, bleibt so.`, before: 'Massenläufe laufen hier wieder.' });
			expect(bulkResumeText(check, true, DE, false)!.check).toMatch(/^Nachprüfen liest bei /);
			expect(bulkResumeText(check, true, EN, false)).toMatchObject({ cause: `${WROTE_EN} What it already wrote stays as it is.`, before: 'Bulk runs work here again.' });
			const nothing = w('bulkRunsOff', { resumeOpen: 2, resumeTries: 2, resumeSends: 0, sentUnknown: 0, conflicts: 2, failed: 0, failedOnce: 0 });
			expect(bulkResumeKind(nothing)).toBe('nothing');
			expect(bulkResumeText(nothing, true, DE, false)).toMatchObject({ cause: `${WROTE_DE} Was er schon geschrieben hat, bleibt so.`, before: 'Massenläufe laufen hier wieder.' });
			expect(bulkResumeText(nothing, true, EN, false)).toMatchObject({ cause: `${WROTE_EN} What it already wrote stays as it is.`, before: 'Bulk runs work here again.' });
			// Neither promises continuing: there is nothing to continue with as it is.
			for (const run of [check, nothing]) for (const i of [DE, EN]) expect(bulkResumeText(run, true, i, false)!.before).not.toMatch(/fortsetzen|continue/);
		});

		it('an undo: its own second line', () => {
			const run = w('bulkRunsOff', { kind: 'undo', failed: 0, failedOnce: 0 });
			expect(bulkResumeText(run, true, DE, false)!.cause).toBe(`${UNDO_DE} Was die Rücknahme schon zurückgenommen hat, bleibt so.`);
			expect(bulkResumeText(run, true, EN, false)!.cause).toBe(`${UNDO_EN} What the undo already took back stays as it is.`);
			expect(bulkResumeText(run, true, DE, false)!.before).toBe('Massenläufe laufen hier wieder. Du kannst fortsetzen.');
		});

		it('a read or judging run: it wrote nothing, and the step to continue goes with the restart', () => {
			for (const o of [{}, judged]) {
				const run = { ...base, ...o, haltKey: 'bulkRunsOff', targetSystem: 'http:shop.example.invalid', costUsd: 0, costCapUsd: null };
				expect(bulkRestartKind(run), JSON.stringify(o)).not.toBeNull();
				expect(bulkHaltText(run, true, DE, false), JSON.stringify(o)).toEqual({ cause: `${WROTE_DE} Geschrieben hat er nichts.`, before: 'Massenläufe laufen hier wieder. Du kannst fortsetzen.' });
				expect(bulkHaltText(run, true, EN, false), JSON.stringify(o)).toEqual({ cause: `${WROTE_EN} It has not written anything.`, before: 'Bulk runs work here again. You can continue.' });
				expect(bulkSupportMailto({ ...run, id: 'run-7', probe: null, haltReason: 'x', probeConfirmed: true, maxTargets: null, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, sentUnknown: 0, resumeSends: 0, resumeTries: 0, resumeOpen: 0, conflicts: 0 }, true, DE)).toBeNull();
			}
		});

		it('an atomic run: its cause with the step after it, rolled back or not completely', () => {
			expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicOffRolledBack' }, DE)).toEqual({
				cause: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil dieser Lauf nur ganz oder gar nicht gelten soll, hat lynox alles zurückgenommen. Geändert ist nichts. Massenläufe laufen hier wieder. Bitte lynox im Chat, den Lauf neu zu planen.',
				incomplete: false,
			});
			expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicOffRolledBack' }, EN)!.cause)
				.toBe('The lynox team turned off bulk runs for this instance. Because this run is meant to apply completely or not at all, lynox took everything back. Nothing is changed. Bulk runs work here again. Ask lynox in the chat to plan the run again.');
			expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicOffRollbackIncomplete' }, DE)).toEqual({
				cause: `Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. ${DE.t('bulk.halt.atomicRollbackIncomplete')} Massenläufe laufen hier wieder. Bitte lynox im Chat, den Lauf neu zu planen.`,
				incomplete: true,
			});
			expect(bulkRollbackText({ phase: 'aborted', haltKey: 'atomicOffRollbackIncomplete' }, EN)!.cause)
				.toBe(`The lynox team turned off bulk runs for this instance. ${EN.t('bulk.halt.atomicRollbackIncomplete')} Bulk runs work here again. Ask lynox in the chat to plan the run again.`);
			expect(bulkHaltHeadKey({ haltKey: 'atomicOffRolledBack', phase: 'aborted' })).toBe('bulk.head.aborted');
		});

		it('an atomic undo: its own cause and step, rolled back or not completely, and the mandate\'s step', () => {
			const UNDO_DE = 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil diese Rücknahme nur ganz oder gar nicht gelten soll, hat lynox wiederhergestellt, was sie schon zurückgenommen hatte. Geändert ist nichts.';
			const UNDO_EN = 'The lynox team turned off bulk runs for this instance. Because this undo is meant to apply completely or not at all, lynox restored what it had already taken back. Nothing is changed.';
			const rolled = { phase: 'aborted' as const, haltKey: 'atomicOffRolledBack', kind: 'undo' as const };
			expect(bulkRollbackText(rolled, DE)).toEqual({ cause: `${UNDO_DE} Massenläufe laufen hier wieder. Bitte lynox im Chat, die Rücknahme neu zu planen.`, incomplete: false });
			expect(bulkRollbackText(rolled, EN)).toEqual({ cause: `${UNDO_EN} Bulk runs work here again. Ask lynox in the chat to plan the undo again.`, incomplete: false });
			// Not completely: the cause's first sentence and the marks' sentence, then the undo's step.
			const left = { phase: 'aborted' as const, haltKey: 'atomicOffRollbackIncomplete', kind: 'undo' as const };
			expect(bulkRollbackText(left, DE)).toEqual({
				cause: `Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. ${DE.t('bulk.halt.atomicRollbackIncomplete')} Massenläufe laufen hier wieder. Bitte lynox im Chat, die Rücknahme neu zu planen.`,
				incomplete: true,
			});
			expect(bulkRollbackText(left, EN)!.cause)
				.toBe(`The lynox team turned off bulk runs for this instance. ${EN.t('bulk.halt.atomicRollbackIncomplete')} Bulk runs work here again. Ask lynox in the chat to plan the undo again.`);
			expect(bulkRollbackText(rolled, bulkMandateI18n(DE))!.cause).toBe(`${UNDO_DE} Massenläufe laufen hier wieder.`);
			expect(bulkRollbackText(rolled, bulkMandateI18n(EN))!.cause).toBe(`${UNDO_EN} Bulk runs work here again.`);
		});

		// Said once: where the owner's block to write on says what stays, the cause leaves it out.
		it('leaves out what stays where the block below says it (writing on, or a stale undo\'s refusal), and keeps it everywhere else', () => {
			const KEPT = { de: 'Was er schon geschrieben hat, bleibt so.', en: 'What it already wrote stays as it is.' } as const;
			const UNDO_KEPT = { de: 'Was die Rücknahme schon zurückgenommen hat, bleibt so.', en: 'What the undo already took back stays as it is.' } as const;
			const wrote = { failed: 0, failedOnce: 0, applied: 3, heads: undefined };
			const none = { failed: 0, failedOnce: 0, applied: 0, heads: undefined };
			for (const [lang, i, first, undoFirst] of [['de', DE, WROTE_DE, UNDO_DE], ['en', EN, WROTE_EN, UNDO_EN]] as const) {
				// A write run with something written: the block says „Was schon geschrieben ist, bleibt.“
				const written = any('bulkRunsOff', wrote);
				expect(bulkResumeText(written, true, i, false)!.kept, lang).toBe(i.t('bulk.resume.kept_write'));
				expect(bulkHaltCause(written, true, null, i), lang).toBe(first);
				// Under its maximum, capped: the same.
				const capped = any('bulkRunsOff', { ...wrote, resumeTries: 2, resumeOpen: 5 });
				expect(bulkResumeText(capped, true, i, false)!.kept, lang).toBe(i.t('bulk.resume.kept_write_capped'));
				expect(bulkHaltCause(capped, true, null, i), lang).toBe(first);
				// Nothing confirmed as written: the block says no target is, so the cause keeps its sentence.
				const nothingYet = any('bulkRunsOff', none);
				expect(bulkResumeText(nothingYet, true, i, false)!.kept, lang).toBe(i.t('bulk.resume.kept_write_none'));
				expect(bulkHaltCause(nothingYet, true, null, i), lang).toBe(`${first} ${KEPT[lang]}`);
				// A mandate sees no block: the sentence stays, and the step after it.
				expect(bulkHaltCause(written, true, null, bulkMandateI18n(i), true), lang).toBe(`${first} ${KEPT[lang]} ${i.t('bulk.halt.bulkRunsOff_before_mandate')}`);
				// Checking first: no line of what stays below, so the sentence stays.
				const check = any('bulkRunsOff', { ...wrote, sentUnknown: 1, resumeSends: 0 });
				expect(bulkResumeKind(check), lang).toBe('check');
				expect(bulkHaltCause(check, true, null, i), lang).toBe(`${first} ${KEPT[lang]}`);
				// Nothing left to send: likewise.
				const nothing = any('bulkRunsOff', { ...wrote, resumeOpen: 2, resumeTries: 2, resumeSends: 0, sentUnknown: 0, conflicts: 2 });
				expect(bulkResumeKind(nothing), lang).toBe('nothing');
				expect(bulkHaltCause(nothing, true, null, i), lang).toBe(`${first} ${KEPT[lang]}`);
				// A page that refuses writing on for good shows no block either.
				expect(bulkHaltCause(written, true, null, i, false, true), lang).toBe(`${first} ${KEPT[lang]}`);
				// An undo with something taken back: its block says „Was schon zurückgenommen ist, bleibt so.“
				const undo = any('bulkRunsOff', { ...wrote, kind: 'undo' });
				expect(bulkResumeText(undo, true, i, false)!.kept, lang).toBe(i.t('bulk.resume.kept_undo'));
				expect(bulkHaltCause(undo, true, null, i), lang).toBe(undoFirst);
				// A mandate sees no block: the undo's sentence stays, and the step after it.
				expect(bulkHaltCause(undo, true, null, bulkMandateI18n(i), true), lang).toBe(`${undoFirst} ${UNDO_KEPT[lang]} ${i.t('bulk.halt.bulkRunsOff_before_mandate')}`);
				const undoNone = any('bulkRunsOff', { ...none, kind: 'undo' });
				// Under its maximum, capped: the same for an undo.
				const undoCapped = any('bulkRunsOff', { ...wrote, kind: 'undo', resumeTries: 2, resumeOpen: 5 });
				expect(bulkResumeText(undoCapped, true, i, false)!.kept, lang).toBe(i.t('bulk.resume.kept_undo_capped'));
				expect(bulkHaltCause(undoCapped, true, null, i), lang).toBe(undoFirst);
				// Refused as stale, the page says what the undo took back under the refusal: the cause leaves it out;
				// refused otherwise, or with nothing taken back, the cause keeps it.
				expect(bulkHaltCause(undo, true, null, i, false, true, true), lang).toBe(undoFirst);
				expect(bulkHaltCause(undo, true, null, i, false, true, false), lang).toBe(`${undoFirst} ${UNDO_KEPT[lang]}`);
				expect(bulkHaltCause(undoNone, true, null, i, false, true, true), lang).toBe(`${undoFirst} ${UNDO_KEPT[lang]}`);
				// An undo with nothing taken back yet: the sentence stays.
				expect(bulkResumeText(undoNone, true, i, false)!.kept, lang).toBe(i.t('bulk.resume.kept_undo_none'));
				expect(bulkHaltCause(undoNone, true, null, i), lang).toBe(`${undoFirst} ${UNDO_KEPT[lang]}`);
			}
		});

		// A session whose owner is not known yet reads the plain sentences (no mandate's wording), and no
		// one is asked to plan: only that bulk runs work again, as for a mandate.
		it('asks no one whose owner is not known to plan an atomic run or undo again, only that bulk runs work here again', () => {
			const RUN = {
				de: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil dieser Lauf nur ganz oder gar nicht gelten soll, hat lynox alles zurückgenommen. Geändert ist nichts.',
				en: 'The lynox team turned off bulk runs for this instance. Because this run is meant to apply completely or not at all, lynox took everything back. Nothing is changed.',
			} as const;
			const UNDO = {
				de: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil diese Rücknahme nur ganz oder gar nicht gelten soll, hat lynox wiederhergestellt, was sie schon zurückgenommen hatte. Geändert ist nichts.',
				en: 'The lynox team turned off bulk runs for this instance. Because this undo is meant to apply completely or not at all, lynox restored what it had already taken back. Nothing is changed.',
			} as const;
			const AGAIN = { de: 'Massenläufe laufen hier wieder.', en: 'Bulk runs work here again.' } as const;
			for (const [lang, i] of [['de', DE], ['en', EN]] as const) {
				const atomic = any('atomicOffRolledBack', { phase: 'aborted' });
				expect(bulkHaltCause(atomic, true, null, i, true), lang).toBe(`${RUN[lang]} ${AGAIN[lang]}`);
				const atomicUndo = any('atomicOffRolledBack', { phase: 'aborted', kind: 'undo' });
				expect(bulkHaltCause(atomicUndo, true, null, i, true), lang).toBe(`${UNDO[lang]} ${AGAIN[lang]}`);
				const left = any('atomicOffRollbackIncomplete', { phase: 'aborted' });
				expect(bulkHaltCause(left, true, null, i, true), lang).toBe(`${RUN[lang].split('. ')[0]}. ${i.t('bulk.halt.atomicRollbackIncomplete')} ${AGAIN[lang]}`);
				const leftUndo = any('atomicOffRollbackIncomplete', { phase: 'aborted', kind: 'undo' });
				expect(bulkHaltCause(leftUndo, true, null, i, true), lang).toBe(`${RUN[lang].split('. ')[0]}. ${i.t('bulk.halt.atomicRollbackIncomplete')} ${AGAIN[lang]}`);
				for (const run of [atomic, atomicUndo, left, leftUndo]) expect(bulkHaltCause(run, true, null, i, true), lang).not.toMatch(/neu zu planen|plan the (run|undo) again/);
				// The owner, known, is asked to plan again.
				expect(bulkHaltCause(atomic, true, null, i), lang).toMatch(/neu zu planen|plan the run again/);
			}
		});

		it('a mandate reads only that bulk runs work here again, as the step', () => {
			const write = any('bulkRunsOff', { failed: 0, failedOnce: 0 });
			expect(bulkHaltCause(write, true, null, bulkMandateI18n(DE), true)).toBe(`${WROTE_DE} Was er schon geschrieben hat, bleibt so. Massenläufe laufen hier wieder.`);
			expect(bulkHaltCause(write, true, null, bulkMandateI18n(EN), true)).toBe(`${WROTE_EN} What it already wrote stays as it is. Bulk runs work here again.`);
			const planned = any('bulkRunsOff', { phase: 'planned' });
			expect(bulkHaltCause(planned, true, null, bulkMandateI18n(DE), true)).toBe(`${WROTE_DE} Geschrieben hat er nichts. Massenläufe laufen hier wieder.`);
			const atomic = any('atomicOffRolledBack', { phase: 'aborted' });
			expect(bulkHaltCause(atomic, true, null, bulkMandateI18n(DE), true))
				.toBe('Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil dieser Lauf nur ganz oder gar nicht gelten soll, hat lynox alles zurückgenommen. Geändert ist nichts. Massenläufe laufen hier wieder.');
			expect(bulkHaltCause(atomic, true, null, bulkMandateI18n(EN), true))
				.toBe('The lynox team turned off bulk runs for this instance. Because this run is meant to apply completely or not at all, lynox took everything back. Nothing is changed. Bulk runs work here again.');
			// The owner's page reads the cause alone there: the step stands with the button, and the line
			// of what stays below it says what the cause's second sentence would.
			expect(bulkHaltCause(write, true, null, DE)).toBe(WROTE_DE);
		});
	});

	it('says a store\'s own cause with the page\'s sentence in every phase, and promises going on only where the page offers it (U-232)', () => {
		const causes = ['shopifySelfHosted', 'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable', 'shopifyNoApiVersion'];
		const goingOn = ['shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable'];
		for (const [lang, i, t] of [['de', DE, de], ['en', EN, en]] as const) {
			for (const k of causes) {
				const engine = BULK_HALT_REASONS[k as keyof typeof BULK_HALT_REASONS];
				// Every phase, exactly the page's cause: never the engine's reason, and no promise in it.
				for (const phase of ['planned', 'approved', 'writing', 'aborted'] as const) {
					expect([lang, k, phase, bulkHaltCause(any(k, { phase, haltReason: engine }), true, null, i)]).toEqual([lang, k, phase, t[`bulk.halt.${k}`]]);
				}
				const ways = goingOn.includes(k);
				// A planned run with its restart button: the promise as its step; without one, none.
				expect([lang, k, bulkHaltText(any(k, { phase: 'planned' }), true, i, true)?.before ?? null]).toEqual([lang, k, ways ? t[`bulk.halt.${k}_before`] : null]);
				expect([lang, k, bulkHaltText(any(k, { phase: 'planned', judge: { rule: 'r' } as never, judgeServedBy: null }), true, i, true)?.before ?? null]).toEqual([lang, k, null]);
				if (!ways) {
					// No way on: no sentence offers writing on, so the page offers none.
					expect([k, bulkResumeKind(w(k))]).toEqual([k, null]);
					continue;
				}
				// A write run: the promise with writing on, and its own form with checking.
				expect([lang, k, bulkResumeText(w(k), true, i, true)?.before]).toEqual([lang, k, t[`bulk.halt.${k}_before`]]);
				expect([lang, k, bulkResumeText(w(k, { sentUnknown: 1, resumeSends: 0 }), true, i, true)?.before]).toEqual([lang, k, t[`bulk.halt.${k}_before_check`]]);
				// A mandate sees no step: it reads that the owner can go on, only where the owner is offered it.
				const mandate = bulkMandateI18n(i);
				expect([lang, k, bulkHaltCause(any(k, { haltReason: engine }), true, null, mandate, true)]).toEqual([lang, k, `${t[`bulk.halt.${k}`]} ${t[`bulk.halt.${k}_before_mandate`]}`]);
				expect([lang, k, bulkHaltCause(any(k, { phase: 'planned', judge: { rule: 'r' } as never, judgeServedBy: null }), true, null, mandate, true)]).toEqual([lang, k, t[`bulk.halt.${k}`]]);
				expect([lang, k, bulkHaltCause(any(k, { resumeOpen: 2, resumeTries: 2, resumeSends: 0, sentUnknown: 0, conflicts: 2 }), true, null, mandate, true)]).toEqual([lang, k, t[`bulk.halt.${k}`]]);
				// Checking is not continuing: the owner is offered a check, so the mandate reads the cause alone.
				const checked = any(k, { haltReason: engine, sentUnknown: 1, resumeSends: 0 });
				expect(bulkResumeKind(checked)).toBe('check');
				expect([lang, k, bulkHaltCause(checked, true, null, mandate, true)]).toEqual([lang, k, t[`bulk.halt.${k}`]]);
			}
		}
	});

	// A metafield's definition is checked when the run is planned and again before each pass writes:
	// both halts read the page's sentence, with the namespace filled in, and offer no writing on.
	it('says a metafield definition\'s halt with the page\'s sentence and its namespace in every phase, and offers no writing on', () => {
		const k = 'metafieldDefinitionRefused';
		for (const [lang, i, t] of [['de', DE, de], ['en', EN, en]] as const) {
			const said = t[`bulk.halt.${k}`]!.replace('{namespace}', 'custom');
			for (const phase of ['planned', 'previewed', 'approved', 'writing', 'aborted', 'done', 'undone'] as const) {
				expect([lang, phase, bulkHaltCause(any(k, { phase, haltReason: BULK_HALT_REASONS[k] }), true, null, i)]).toEqual([lang, phase, said]);
			}
		}
		expect(BULK_METAFIELD_NAMESPACE).toBe('custom');
		expect(bulkResumeKind(w(k))).toBeNull();
	});

	// A judged metafield run halts before it reads when a field it decides is not text: the same
	// sentence in every phase, no slot to fill, no writing on.
	it('says a judged run\'s halt on a metafield that is not text in the page\'s own words in every phase, and offers no writing on', () => {
		const k = 'metafieldJudgeType';
		const words = {
			de: 'Ein Metafeld dieses Laufs ist kein Textfeld. Ein Lauf, dessen Werte lynox aus den Produktdaten festlegt, schreibt nur Text-Metafelder (ein- oder mehrzeilig). Der Lauf ist beendet, bevor etwas gelesen oder geschrieben wurde. Plane ihn ohne dieses Metafeld neu, oder gib seinen Wert selbst vor.',
			en: 'A metafield of this run is not a text field. A run whose values lynox decides from the product data writes only text metafields (single-line or multi-line). The run ended before anything was read or written. Plan it again without this metafield, or give its value yourself.',
		};
		for (const [lang, i, t] of [['de', DE, de], ['en', EN, en]] as const) {
			expect(t[`bulk.halt.${k}`]).toBe(words[lang]);
			for (const phase of ['planned', 'previewed', 'approved', 'writing', 'aborted', 'done'] as const) {
				expect([lang, phase, bulkHaltCause(any(k, { phase, haltReason: BULK_HALT_REASONS[k] }), true, null, i)]).toEqual([lang, phase, words[lang]]);
			}
		}
		expect(bulkResumeKind(w(k))).toBeNull();
	});

	// An undo halts on the same check before its passes: it is started again from the run it undoes,
	// so it reads its own sentence, a mandate the one that names the owner (U-618).
	it('says a metafield definition\'s halt on an undo in the undo\'s own words, the owner\'s and a mandate\'s, with the namespace and the link as slots', () => {
		const k = 'metafieldDefinitionRefused';
		for (const [lang, i, t] of [['de', DE, de], ['en', EN, en]] as const) {
			const fill = (s: string) => s.replace('{namespace}', 'custom').replace('{link}', t['bulk.resume.none_undo_link']!);
			for (const phase of ['approved', 'writing'] as const) {
				const undo = any(k, { phase, kind: 'undo', sourceRunId: 'r0', haltReason: BULK_HALT_REASONS[k] });
				expect([lang, phase, bulkHaltCause(undo, true, null, i)]).toEqual([lang, phase, fill(t[`bulk.halt.${k}_undo`]!)]);
				expect([lang, phase, bulkHaltCause(undo, true, null, bulkMandateI18n(i), true)]).toEqual([lang, phase, fill(t[`bulk.halt.${k}_undo_mandate`]!)]);
				const slots = bulkEveryPhaseCause(undo, i)!.parts.flatMap((p) => ('slot' in p ? [p.slot] : []));
				expect([lang, phase, slots]).toEqual([lang, phase, ['namespace', 'link']]);
			}
		}
	});

	it('says a start check\'s refusal on a store\'s own cause by its code, approving and writing on (U-232)', () => {
		for (const k of ['shopifySelfHosted', 'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable', 'shopifyNoApiVersion']) {
			expect([k, bulkReachRefusalKey(`reach_approve_${k}`)]).toEqual([k, `bulk.reach.approve.${k}`]);
			expect([k, bulkReachRefusalKey(`reach_resume_${k}`)]).toEqual([k, `bulk.halt.${k}`]);
			for (const lang of [de, en]) expect([k, typeof lang[`bulk.reach.approve.${k}`]]).toEqual([k, 'string']);
		}
		// Any other code, or a cause that is not a store's, keeps the engine's sentence.
		for (const code of ['reach_approve_credential', 'reach_later_shopifyNotCleared', 'planner_unknown', 'reach_approve_constructor']) expect([code, bulkReachRefusalKey(code)]).toEqual([code, null]);
	});

	it('takes approving and writing on away only where they can never pass: self-hosted, no API version', () => {
		const hopeless = ['shopifySelfHosted', 'shopifyNoApiVersion'];
		for (const k of ['shopifySelfHosted', 'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable', 'shopifyNoApiVersion']) {
			expect([k, bulkReachHopeless(`reach_approve_${k}`)]).toEqual([k, hopeless.includes(k)]);
			// Writing on meets the same start check: the same causes take it away.
			expect([k, bulkReachHopeless(`reach_resume_${k}`)]).toEqual([k, hopeless.includes(k)]);
		}
		for (const code of [undefined, 'reach_approve_credential', 'reach_resume_credential', 'planner_unknown', 'reach_approve_constructor', 'reach_undo_shopifySelfHosted', 'reach_resumex_shopifySelfHosted', 'xreach_approve_shopifySelfHosted', 'xreach_resume_shopifySelfHosted']) expect([code, bulkReachHopeless(code)]).toEqual([code, false]);
	});

	it('words the five halts that had only the engine\'s reason, in both languages', () => {
		for (const [lang, i] of [['de', DE], ['en', EN]] as const) {
			for (const haltKey of ['superseded', 'mandateEnded']) {
				const said = bulkStateText(any(haltKey, { phase: 'aborted' }), null, i);
				expect(said?.cause, `${lang} ${haltKey}`).toBe((lang === 'de' ? de : en)[`bulk.halt.${haltKey}`]);
				expect(said?.step, `${lang} ${haltKey}`).toBeNull();
			}
		}
		// Ended before approval: nothing was written, and the page says so.
		expect(bulkHaltCause(any('superseded', { phase: 'aborted' }), true, null, DE)).toContain('Dieser Lauf hat nichts geschrieben.');
		expect(bulkHaltCause(any('mandateEnded', { phase: 'aborted' }), true, null, EN)).toContain('It wrote nothing.');
	});

	it('at a probe it may not write past, names the panel\'s button only where the panel stands', () => {
		const offered = bulkStateText(any('probeRequired', { probe: PROBE }), null, DE);
		expect(offered).toEqual({ cause: de['bulk.halt.probeRequired'], step: de['bulk.halt.probeRequired_confirm'] });
		// The step names the button exactly as the panel labels it.
		expect(offered!.step).toContain(`„${de['bulk.probe.continue']}“`);
		expect(bulkStateText(any('probeRequired', { probe: PROBE }), null, EN)!.step).toContain(`“${en['bulk.probe.continue']}”`);
		// No probe offered (another run's, or one confirming cannot file): no button to point to.
		const none = bulkStateText(any('probeRequired', { probe: null }), null, DE);
		expect(none).toEqual({ cause: de['bulk.halt.probeRequired'], step: de['bulk.halt.probeRequired_replan'] });
		expect(bulkHaltCause(any('probeRequired', { probe: null }), true, null, EN)).toBe(`${en['bulk.halt.probeRequired']} ${en['bulk.halt.probeRequired_replan']}`);
	});

	it('names the start button a waiting run shows, and says so when it shows none', () => {
		const planned = { phase: 'planned' as const };
		const read = bulkStartButtonKey({ listFirstPage: null, judgeServedBy: null, judgeRule: null }, 'read', false);
		expect(read).toBe('bulk.start.read');
		expect(bulkStateText(any('awaitingStart', planned), DE.t(read!), DE)).toEqual({ cause: 'Starte den Lauf mit „Ziele lesen“.', step: null });
		expect(bulkStateText(any('listed', planned), EN.t('bulk.start.list'), EN)).toEqual({ cause: 'Review the targets, then start with “Read the list”.', step: null });
		for (const haltKey of ['awaitingStart', 'listed']) {
			// No button because the judge cannot be used: the page shows a note saying why.
			expect(bulkStateText(any(haltKey, { ...planned, judge: {} as BulkRunDetailData['judge'], judgeServedBy: null }), null, DE), haltKey).toEqual({ cause: de['bulk.halt.wait_no_start'], step: null });
			expect(bulkStateText(any(haltKey, { ...planned, judge: {} as BulkRunDetailData['judge'], judgeOwnKey: true }), null, DE), haltKey).toEqual({ cause: de['bulk.halt.wait_no_start'], step: null });
			// A usable judge and still no button: its rule went to the owner only, and no note stands.
			expect(bulkStateText(any(haltKey, { ...planned, judge: {} as BulkRunDetailData['judge'], judgeServedBy: { provider: 'anthropic', label: 'm' } as unknown as BulkRunDetailData['judgeServedBy'] }), null, EN), haltKey)
				.toEqual({ cause: en['bulk.halt.wait_owner_only'], step: null });
		}
		// The label is the button's: none where the page shows none.
		const served = { provider: 'anthropic', label: 'm' } as unknown as BulkRunDetailData['judgeServedBy'];
		const rule = {} as BulkRunDetailData['judgeRule'];
		expect(bulkStartButtonKey({ listFirstPage: 'https://x.invalid/l', judgeServedBy: null, judgeRule: null }, 'list', false)).toBe('bulk.start.list');
		expect(bulkStartButtonKey({ listFirstPage: null, judgeServedBy: null, judgeRule: null }, 'list', false)).toBeNull();
		expect(bulkStartButtonKey({ listFirstPage: null, judgeServedBy: served, judgeRule: rule }, 'judge', false)).toBe('bulk.start.judge');
		expect(bulkStartButtonKey({ listFirstPage: null, judgeServedBy: served, judgeRule: rule }, 'judge', true)).toBe('bulk.start.supersede_yes');
		expect(bulkStartButtonKey({ listFirstPage: null, judgeServedBy: served, judgeRule: null }, 'judge', false)).toBeNull();
		for (const kind of ['judge_own_key', 'no_judge', null] as const) expect(bulkStartButtonKey({ listFirstPage: null, judgeServedBy: served, judgeRule: rule }, kind, false), String(kind)).toBeNull();
		// The probe sentence belongs to a run halted while writing; one that ended there is not asked to confirm.
		expect(bulkStateText(any('probeRequired', { phase: 'aborted', probe: PROBE }), null, DE)).toBeNull();
		// A run that waits for nothing has none of these sentences.
		expect(bulkStateText(any('awaitingStart', { phase: 'writing' }), 'x', DE)).toBeNull();
	});

	it('links to support with the run and host in the subject, only where the sentence names support', () => {
		const planned = any('blocked', { phase: 'planned' });
		const link = bulkSupportMailto(planned, true, DE);
		expect(link).toBe(`mailto:support@lynox.ai?subject=${encodeURIComponent('lynox: Massenlauf run-7 auf shop.example.invalid angehalten')}`);
		expect(bulkSupportMailto(any('shopifyWriteOff'), null, EN)).toBe(`mailto:support@lynox.ai?subject=${encodeURIComponent('lynox: bulk run run-7 on shop.example.invalid halted')}`);
		// The sentence it stands next to names support, and keeps the address readable.
		expect(bulkHaltText(planned, true, DE, true)?.before).toContain('support@lynox.ai');
		expect(bulkResumeText(any('shopifyWriteOff'), true, DE, true)?.before).toContain('support@lynox.ai');
		// Self-hosted: the sentence sends the owner to their configuration, not to support.
		expect(bulkSupportMailto(planned, false, DE)).toBeNull();
		expect(bulkHaltText(planned, false, DE, true)?.before).not.toContain('support@');
		// A halt whose sentence does not name support has no link.
		for (const haltKey of ['unavailable', 'spendLimit', 'credential', 'probeRequired']) {
			expect(bulkSupportMailto(any(haltKey, { phase: 'planned' }), true, DE), haltKey).toBeNull();
			expect(bulkSupportMailto(any(haltKey), true, DE), haltKey).toBeNull();
		}
		// Where the page shows no way on, it shows neither the sentence nor the link.
		expect(bulkSupportMailto(any('blocked', { probeConfirmed: false, maxTargets: 2 }), true, DE)).toBeNull();
		// A judged run that cannot be judged on gets no restart, so neither sentence nor link; with its model it gets both.
		const judgedPlanned = any('blocked', { phase: 'planned', judge: judged.judge, judgeServedBy: judged.judgeServedBy });
		expect(bulkSupportMailto(judgedPlanned, true, DE)).toBe(link);
		expect(bulkHaltText(judgedPlanned, true, DE, true)?.before).toContain('support@lynox.ai');
		for (const without of [{ ...judgedPlanned, judgeServedBy: null }, { ...judgedPlanned, judgeOwnKey: true }]) {
			expect([without.judgeOwnKey, bulkSupportMailto(without, true, DE), bulkHaltText(without, true, DE, true)?.before]).toEqual([without.judgeOwnKey, null, null]);
		}
		expect(bulkSupportMailto(any('blocked', { phase: 'aborted' }), true, DE)).toBeNull();
	});
});

describe('the switched-off sentence a mandate reads (U-383)', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) de[m[1]!] = m[2]!;
	}

	it('pins the switched-off sentence a mandate reads, word for word (U-383)', () => {
		expect(de['bulk.halt.shopifyWriteOff_mandate']).toBe('Änderungen per Massenlauf an Shopify-Shops sind auf dieser Instanz ausgeschaltet. Der Lauf ist angehalten. Sobald sie wieder eingeschaltet sind, kann der Inhaber ihn hier fortsetzen.');
	});
});

// Taking a merge back: the page says what came of it by the route's status and code, in the
// owner's language, never the route's English sentence.
describe('a name inside a sentence (U-610)', () => {
	const raw: BulkI18n = { t: (k) => k, tf: (k, vars) => `${k}${JSON.stringify(vars)}` };
	it('stands isolated, every hidden character marked, the ones running text keeps in place too', () => {
		expect(bulkIsolatedName('pri\u200Cce')).toBe('\u2068pri\u27E8U+200C\u27E9ce\u2069');
		expect(bulkIsolatedName('Acme')).toBe('\u2068Acme\u2069');
	});

	it('isolates each status the status line names, its own word as well as one no store has', () => {
		expect(bulkListStatusText({ status: ['active', 'pub\u200Clished'] }, raw)).toBe(
			'bulk.list.filter_status{"status":"bulk.list.value{\\"value\\":\\"\u2068bulk.list.status.active\u2069\\"} bulk.list.or bulk.list.value{\\"value\\":\\"\u2068pub\u27E8U+200C\u27E9lished\u2069\\"}"}');
	});

	it('isolates each value of a list filter and marks a joiner between letters', () => {
		expect(bulkListFilterText({ vendor: ['Ac\u200Cme', 'Acme'] }, raw)).toBe(
			'bulk.list.filter_vendor{"vendor":"bulk.list.value{\\"value\\":\\"\u2068Ac\u27E8U+200C\u27E9me\u2069\\"} bulk.list.or bulk.list.value{\\"value\\":\\"\u2068Acme\u2069\\"}"}');
	});

	it('isolates both names of a merge in what the page says after a take-back, and the merge in the way', () => {
		const merge = { id: 'm1', dupName: '\u05D0\u200C\u05D1', canonicalName: '\u05D2-2', applied: true, inEffect: true };
		const blocking = { id: 'm2', dupName: '\u05D3', canonicalName: '\u05D4', applied: true, inEffect: true };
		expect(bulkMergeAnswer(200, {}, merge, [merge], raw).text).toBe('bulk.merges.done{"dup":"\u2068\u05D0\u27E8U+200C\u27E9\u05D1\u2069","canonical":"\u2068\u05D2-2\u2069"}');
		expect(bulkMergeAnswer(409, { code: 'merge_chained', blocking: 'm2' }, merge, [merge, blocking], raw).text)
			.toBe('bulk.merges.refused.chained_named{"dup2":"\u2068\u05D3\u2069","canonical2":"\u2068\u05D4\u2069"}');
	});
});

describe('taking a merge of two contacts back', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = m[2]!.replace(/\\'/g, "'"); en[m[1]!] = m[3]!.replace(/\\'/g, "'"); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(unisolated(v)), table[k] ?? k),
	});
	const DE = from(de);
	const EN = from(en);
	const merge = { id: 'm-older', dupName: 'Northwind GmbH', canonicalName: 'Northwind', applied: true, inEffect: true };
	const blocker = { id: 'm-newer', dupName: 'Northwind', canonicalName: 'Northwind Holding', applied: true, inEffect: true };
	const list = [blocker, merge];

	it('names what a merge moved over, one row or conversation in the singular, any other count in the plural', () => {
		expect(bulkMergeLinkedText({ dataStoreRows: 1, threadRows: 1 }, DE)).toBe('1 Datenzeile, 1 Gespräch');
		expect(bulkMergeLinkedText({ dataStoreRows: 2, threadRows: 0 }, DE)).toBe('2 Datenzeilen, 0 Gespräche');
		expect(bulkMergeLinkedText({ dataStoreRows: 0, threadRows: 3 }, DE)).toBe('0 Datenzeilen, 3 Gespräche');
		expect(bulkMergeLinkedText({ dataStoreRows: 1, threadRows: 1 }, EN)).toBe('1 data row, 1 conversation');
		expect(bulkMergeLinkedText({ dataStoreRows: 2, threadRows: 0 }, EN)).toBe('2 data rows, 0 conversations');
		expect(bulkMergeLinkedText({ dataStoreRows: 0, threadRows: 3 }, EN)).toBe('0 data rows, 3 conversations');
	});

	it('shows a merge that never completed as not completed, not as no longer in effect', () => {
		expect(bulkMergeState({ applied: false, inEffect: false, superseded: false })).toBe('not_completed');
		expect(bulkMergeState({ applied: false, inEffect: false, superseded: true })).toBe('not_completed');
		expect(bulkMergeState({ applied: true, inEffect: true, superseded: false })).toBe('in_effect');
		expect(bulkMergeState({ applied: true, inEffect: false, superseded: true })).toBe('superseded');
		expect(bulkMergeState({ applied: true, inEffect: false, superseded: false })).toBe('not_in_effect');
		// Offered for taking back only when completed AND in effect: a merge that crashed after the
		// contact graph is in effect there and still not completed, and the route refuses it.
		expect(bulkMergeTakeable({ applied: true, inEffect: true })).toBe(true);
		expect(bulkMergeTakeable({ applied: false, inEffect: true })).toBe(false);
		expect(bulkMergeTakeable({ applied: true, inEffect: false })).toBe(false);
		for (const state of ['not_completed', 'in_effect', 'superseded', 'not_in_effect']) {
			expect(de[`bulk.merges.${state}`], state).toBeTruthy();
			expect(en[`bulk.merges.${state}`], state).toBeTruthy();
		}
	});

	it('gives every code the engine sends its own sentence, in both languages', () => {
		const codes = Object.values(MERGE_REFUSAL_CODES);
		expect(new Set(codes).size, 'two reasons share a code').toBe(codes.length);
		for (const [reason, code] of Object.entries(MERGE_REFUSAL_CODES)) {
			if (code === 'merge_chained') continue;
			for (const [lang, i18n, table] of [['de', DE, de], ['en', EN, en]] as const) {
				const said = bulkMergeAnswer(409, { error: 'English.', code }, merge, list, i18n);
				expect(said.text, `${lang} ${code}`).toBe((table[`bulk.merges.refused.${reason}`] ?? `missing ${reason}`).split('{canonical}').join('Northwind').split('{dup}').join('Northwind GmbH'));
				expect([said.ok, said.goTo], code).toEqual([false, null]);
			}
		}
	});

	it('names the merge in the way when the route names one the list holds, and goes there', () => {
		const said = bulkMergeAnswer(409, { error: 'Take merge m-newer back first: …', code: 'merge_chained', blocking: 'm-newer' }, merge, list, DE);
		expect(said).toEqual({
			text: 'Der Kontakt, in den diese Zusammenführung geführt hat, wurde seither weiter zusammengeführt. Nimm zuerst die Zusammenführung „Northwind“ → „Northwind Holding“ zurück. Danach versuch es hier noch einmal.',
			ok: false,
			goTo: 'm-newer',
		});
	});

	it('says the dead end only when the route names no merge in the way', () => {
		const unnamed = de['bulk.merges.refused.chained_unnamed'];
		expect(unnamed).toBeTruthy();
		for (const body of [{ code: 'merge_chained' }, { code: 'merge_chained', blocking: null }]) {
			expect(bulkMergeAnswer(409, body, merge, list, DE), JSON.stringify(body)).toEqual({ text: unnamed, ok: false, goTo: null });
		}
	});

	it('says the list changed when the merge the route names is no longer one to take back there', () => {
		const changed = de['bulk.merges.refused.chained_changed'];
		expect(changed).toBeTruthy();
		// Gone from the list since, named as this merge itself, or still listed but taken back or
		// never completed: the step the route named is not there now. Not the dead end.
		const cases: [string, typeof list][] = [
			['m-gone', list],
			['m-older', list],
			['m-newer', [{ ...blocker, inEffect: false }, merge]],
			['m-newer', [{ ...blocker, applied: false }, merge]],
			['m-newer', []],
		];
		for (const [blocking, merges] of cases) {
			expect(bulkMergeAnswer(409, { code: 'merge_chained', blocking }, merge, merges, DE), `${blocking} ${JSON.stringify(merges)}`)
				.toEqual({ text: changed, ok: false, goTo: null });
		}
	});

	it('says who may take a merge back, what came of a take-back, and nothing it cannot read', () => {
		// The owner-only refusal carries no code; an access that has ended does.
		expect(bulkMergeAnswer(403, { error: 'Only the owner of this instance can take back a merge.' }, merge, list, DE).text)
			.toBe('Nur der Inhaber dieser Instanz kann eine Zusammenführung zurücknehmen.');
		expect(bulkMergeAnswer(403, { error: 'This access has ended.', code: 'mandate_revoked' }, merge, list, DE).text)
			.toBe(de['bulk.merges.refused.failed']);
		expect(bulkMergeAnswer(200, null, merge, list, DE)).toEqual({ text: '„Northwind GmbH“ ist wieder von „Northwind“ getrennt.', ok: true, goTo: null });
		const unclear = { text: de['bulk.merges.refused.unclear'], ok: false, goTo: null };
		expect(unclear.text).toBeTruthy();
		for (const body of [null, {}, { error: 'Subject merges are not available on this instance.' }, { code: '__proto__' }, { code: 'toString' }, 'text']) {
			expect(bulkMergeAnswer(404, body, merge, list, DE), JSON.stringify(body)).toEqual(unclear);
			expect(bulkMergeAnswer(500, body, merge, list, DE), JSON.stringify(body)).toEqual(unclear);
		}
		// No answer at all (the request failed on the way): status 0.
		expect(bulkMergeAnswer(0, null, merge, list, DE)).toEqual(unclear);
	});

	it('shows supplied names with their hidden characters marked', () => {
		const said = bulkMergeAnswer(200, null, { id: 'x', dupName: 'A\u202Eb', canonicalName: 'C' }, [], DE);
		expect(said.text).toContain('A⟨U+202E⟩b');
	});
});

describe('an owner\'s stop is called a stop, not a halt', () => {
	// „angehalten“ is the word of a run that ended where its approval, a failure or a limit told
	// it to; the owner's stop has its own, so the head above its cause does not read
	// „Angehalten: Der Lauf wurde von Hand gestoppt.“
	const HERE = fileURLToPath(new URL('.', import.meta.url));
	it('the owner\'s stop gets the stop words, every other halt keeps the halt words', () => {
		expect(bulkHaltHeadKey({ haltKey: 'stoppedByOwner' })).toBe('bulk.head.stopped');
		// A discarded run is named as discarded, next to its chip and sentence (U-324).
		expect(bulkHaltHeadKey({ haltKey: 'discarded' })).toBe('bulk.head.discarded');
		// Only a planned run waits for its start; the same key on a run past it stays a halt (U-437).
		// It reads "Next step" only where its sentence names the viewer's start, else "Waiting".
		expect(bulkHaltHeadKey({ phase: 'planned', haltKey: 'awaitingStart' }, true)).toBe('bulk.head.next');
		expect(bulkHaltHeadKey({ phase: 'planned', haltKey: 'listed' }, true)).toBe('bulk.head.next');
		expect(bulkHaltHeadKey({ phase: 'planned', haltKey: 'awaitingStart' })).toBe('bulk.head.waiting');
		expect(bulkHaltHeadKey({ phase: 'planned', haltKey: 'listed' }, false)).toBe('bulk.head.waiting');
		expect(bulkHaltHeadKey({ phase: 'writing', haltKey: 'awaitingStart' }, true)).toBe('bulk.head.halted');
		expect(bulkHaltHeadKey({ phase: 'writing', haltKey: 'listed' }, true)).toBe('bulk.head.halted');
		expect(bulkHaltHeadKey({ phase: 'planned', haltKey: 'unavailable' }, true)).toBe('bulk.head.halted');
		expect(bulkHaltSuffixKey({ haltKey: 'stoppedByOwner' })).toBe('bulk.stopped_suffix');
		for (const haltKey of ['maxTargets', 'costCap', 'consecutiveFailures', null]) {
			expect(bulkHaltHeadKey({ haltKey })).toBe('bulk.head.halted');
			expect(bulkHaltSuffixKey({ haltKey })).toBe('bulk.halted_suffix');
		}
		// the key is the engine's own name for the owner's stop
		expect(Object.keys(BULK_HALT_REASONS)).toContain('stoppedByOwner');
	});
	it('both views ask the helpers, not a fixed key', () => {
		expect(readFileSync(`${HERE}BulkRunDetail.svelte`, 'utf8')).toContain("{t(bulkHaltHeadKey(run, startButton !== null && ownerActs))}");
		expect(readFileSync(`${HERE}BulkRunsView.svelte`, 'utf8')).toContain("t(bulkHaltSuffixKey(run))");
		const i18n = readFileSync(`${HERE}../i18n.svelte.ts`, 'utf8');
		expect(i18n).toContain("'bulk.head.stopped': { de: 'Gestoppt', en: 'Stopped' }");
		expect(i18n).toContain("'bulk.stopped_suffix': { de: '· gestoppt', en: '· stopped' }");
	});
});

describe('what the preview says about a target lynox leaves out', () => {
	const HERE = fileURLToPath(new URL('.', import.meta.url));
	// Every reason core can record, read from its union: a reason added there without a decision
	// here turns this red, instead of reaching a Shopify owner as a bare code.
	const ledger = readFileSync(`${HERE}../../../../../src/core/bulk-ledger.ts`, 'utf8');
	const code = ledger.slice(ledger.indexOf('export type BulkInvalidReason =')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
	const union = /^export type BulkInvalidReason =([^;]*);/.exec(code)![1]!;
	const reasons = [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
	// Reasons a workspace, data-store or WooCommerce/bexio run records: worded on every run.
	const LOCAL = ['path_outside_workspace', 'unreadable', 'target_too_large', 'after_not_text', 'not_text',
		'unknown_column', 'subject_column', 'bad_value', 'bad_key'];
	const i18nSource = readFileSync(`${HERE}../i18n.svelte.ts`, 'utf8');

	it('has a sentence of its own for every reason a Shopify run can record, in both languages', () => {
		expect(reasons.length).toBeGreaterThan(25);
		for (const reason of reasons) {
			const key = bulkInvalidText(reason, true, false, i18n);
			expect(key, reason).toMatch(/^bulk\.invalid\.[a-z_]+$/);
			expect(key, reason).not.toBe('bulk.invalid.other');
			expect(i18nSource, reason).toMatch(new RegExp(`'${key.replace(/\./g, '\\.')}': \\{ de: .+, en: .+ \\}`));
		}
	});

	it('gives every translation reason the sentence of its own name, not a neighbour\'s', () => {
		const translation = reasons.filter((r) => r.startsWith('translation_'));
		expect(translation).toContain('translation_seo_mark');
		for (const reason of translation) expect(bulkInvalidText(reason, true, false, i18n), reason).toBe(`bulk.invalid.${reason}`);
	});
	it('has a sentence for every workspace and data-store reason on any run, in both languages', () => {
		for (const reason of LOCAL) {
			expect(reasons, reason).toContain(reason);
			for (const shopify of [false, true]) {
				const key = bulkInvalidText(reason, shopify, true, i18n, { field: undefined, host: null, dataStore: true });
				expect(key, reason).toBe(`bulk.invalid.${reason}`);
			}
			expect(i18nSource, reason).toMatch(new RegExp(`'bulk\\.invalid\\.${reason}': \\{ de: .+, en: .+ \\}`));
		}
	});
	it('names the program an effect field belongs to by host and path, and says "the app" where neither names one', () => {
		const table: Record<string, string> = {
			'bulk.invalid.effect_field': 'more {in_app}; do it {in_app}', 'bulk.invalid.in_app_bexio': 'in bexio',
			'bulk.invalid.in_app_woocommerce': 'in WooCommerce', 'bulk.invalid.in_app_unknown': 'in the app',
		};
		const own: BulkI18n = { t: (k) => table[k] ?? k, tf: (k, v) => Object.entries(v).reduce((x, [n, w]) => x.replaceAll(`{${n}}`, w), table[k] ?? k) };
		const at = (host: string | null, target?: string): string => bulkInvalidText('effect_field', false, true, own, { field: undefined, host, dataStore: false, target });
		expect(at('api.bexio.com', 'https://api.bexio.com/2.0/kb_invoice/1')).toBe('more in bexio; do it in bexio');
		expect(at('API.bexio.com', 'https://API.bexio.com/4.0/banking/payments/1')).toBe('more in bexio; do it in bexio');
		// A path bexio does not serve is not bexio's, on its host either.
		expect(at('api.bexio.com', 'https://api.bexio.com/batch/v1')).toBe('more in the app; do it in the app');
		expect(at('api.bexio.com')).toBe('more in the app; do it in the app');
		// WooCommerce by its own path: its REST namespace, and its legacy API.
		expect(at('shop.example.com', 'https://shop.example.com/wp-json/wc/v3/orders/5')).toBe('more in WooCommerce; do it in WooCommerce');
		expect(at('shop.example.com', 'https://shop.example.com/wc-api/v3/orders/5')).toBe('more in WooCommerce; do it in WooCommerce');
		expect(at('shop.example.com', 'https://shop.example.com/WC-API')).toBe('more in WooCommerce; do it in WooCommerce');
		// Any other path is the app: a WordPress route, a batch, a route named in the query.
		expect(at('shop.example.com', 'https://shop.example.com/wp-json/wp/v2/users/5')).toBe('more in the app; do it in the app');
		expect(at('api.example.com', 'https://api.example.com/batch/v1')).toBe('more in the app; do it in the app');
		expect(at('shop.example.com', 'https://shop.example.com/?rest_route=/wc/v3/orders/5')).toBe('more in the app; do it in the app');
		expect(at('shop.example.com', 'https://shop.example.com/wcx/v3/orders/5')).toBe('more in the app; do it in the app');
		expect(at('shop.example.com', 'https://shop.example.com/foo-wc/v3/orders/5')).toBe('more in the app; do it in the app');
		// A site may serve its REST routes under a prefix of that name: a WordPress route after it is WordPress's.
		expect(at('shop.example.com', 'https://shop.example.com/wc/wp/v2/users/5')).toBe('more in the app; do it in the app');
		expect(at('shop.example.com', 'https://shop.example.com/wc/batch/v1')).toBe('more in the app; do it in the app');
		expect(at('shop.example.com')).toBe('more in the app; do it in the app');
		expect(at(null, 'https://shop.example.com/wp-json/wc/v3/orders/5')).toBe('more in the app; do it in the app');
		for (const key of ['effect_field', 'in_app_bexio', 'in_app_woocommerce', 'in_app_unknown']) {
			expect(i18nSource, key).toMatch(new RegExp(`'bulk\\.invalid\\.${key}': \\{ de: .+, en: .+ \\}`));
		}
		// The program twice in each language: where it reacts, and where to make the change.
		const line = i18nSource.split('\n').find((l) => l.trimStart().startsWith("'bulk.invalid.effect_field':"))!;
		const [de, en] = line.split(", en: ");
		expect(de!.split('{in_app}').length - 1).toBe(2);
		expect(en!.split('{in_app}').length - 1).toBe(2);
	});
	it('reads the program from the host as core\'s effect fields are bound: bexio by its host, the rest WooCommerce paths', () => {
		// A new provider added to the table turns this red, instead of being named WooCommerce.
		const outbound = readFileSync(`${HERE}../../../../../src/core/outbound-write.ts`, 'utf8');
		const table = outbound.slice(outbound.indexOf('export const OUTBOUND_EFFECT_FIELDS'));
		const body = table.slice(0, table.indexOf('\n];'));
		const entries = body.split('\n').filter((l) => /^\s*\{ /.test(l));
		expect(entries.length).toBeGreaterThan(5);
		// Every entry is one line here: one written over several would not be read, so it fails.
		expect(entries.length, 'an entry over several lines').toBe(body.split('effect:').length - 1);
		// Every entry is one of three classes, each named as the page names it: bexio by its host,
		// WooCommerce by its own path, and the app for the rest, which the list below names one by one.
		const theApp = ["path: WP_USERS, fields: ['email'", "path: WP_USERS, fields: 'any', deleteOnly: true,", 'path: WP_APPLICATION_PASSWORDS,', 'path: WP_PLUGINS,', 'path: WCCOM_SITE,', 'path: WC_EMAIL_EDITOR,', 'path: WP_WOO_EMAIL,', "path: WP_TEMPLATES, fields: ['woocommerce_data'],", "path: WP_TEMPLATES, fields: 'any',", 'path: WP_XMLRPC,', 'path: WP_ABILITIES,', 'path: WP_MCP,', 'path: WP_JETPACK,','path: /\\/batch\\/v\\d+$/,', "path: /\\/wp\\/v2\\/settings$/, fields: ['email'],", "path: /\\/wp\\/v2\\/settings$/, fields: ['url'],", 'path: /\\/wc-admin-test-helper(?:\\/.*)?$/,'];
		for (const e of entries) {
			if (e.includes('host:')) expect(e, e).toContain("host: 'api.bexio.com'");
			else if (/path: WOO\(|path: \/\\\/wc-api\(/.test(e)) continue;
			else expect(theApp.some((p) => e.includes(p)), e).toBe(true);
		}
		expect(entries.filter((e) => theApp.some((p) => e.includes(p)))).toHaveLength(theApp.length);
		expect(bulkEffectApp('api.bexio.com', 'https://api.bexio.com/4.0/banking/payments/1')).toBe('bexio');
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wc-api/v3/orders/5')).toBe('woocommerce');
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wp/v2/users/5')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wp/v2/settings')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wp/v2/plugins')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wccom-site/v3/installer')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/woocommerce-email-editor/v1/send_preview_email')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wp/v2/woo_email/5')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wp/v2/templates/twentytwentyfive//wooemailtemplate')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/xmlrpc.php')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wp-abilities/v1/abilities/woocommerce/order-update-status/run')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/mcp/mcp-adapter-default-server')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/jetpack/v4/connection/register')).toBeNull();
		expect(bulkEffectApp('shop.example.com', 'https://shop.example.com/wp-json/wc-admin-test-helper/options')).toBeNull();
	});
	it('names the reason by its code with the next step on a run that is not Shopify', () => {
		expect(bulkInvalidText('not_found', false, true, i18n)).toBe('bulk.invalid.other');
		const table = { 'bulk.invalid.other': 'skip ({code})' };
		const own: BulkI18n = { t: (k) => table[k as keyof typeof table] ?? k, tf: (k, v) => (table[k as keyof typeof table] ?? k).replace('{code}', v['code']!) };
		expect(bulkInvalidText('read_failed', false, true, own)).toBe('skip (read_failed)');
		// A code is the engine's, but it is shown as text: through bulkVisibleText, as every supplied value.
		const odd = 'read\u202efailed';
		expect(bulkVisibleText(odd)).not.toBe(odd);
		expect(bulkInvalidText(odd, true, true, own)).toBe(`skip (${bulkVisibleText(odd)})`);
	});
	it('words the HTML check\'s refusals of dropped tags on every run, with where to remove them (U-103)', () => {
		const table: Record<string, string> = {
			'bulk.invalid.markup_dropped': 'plan again', 'bulk.invalid.markup_dropped_before': 'remove them {where}',
			'bulk.invalid.where_shopify': 'in Shopify', 'bulk.invalid.where_other': 'where you manage them', 'bulk.invalid.other': 'skip ({code})',
		};
		const own: BulkI18n = { t: (k) => table[k] ?? k, tf: (k, v) => (table[k] ?? k).replace(/\{(\w+)\}/g, (_, n: string) => v[n] ?? '') };
		for (const shopify of [true, false]) {
			expect(bulkInvalidText('markup_dropped', shopify, true, own)).toBe('plan again');
		}
		expect(bulkInvalidText('markup_dropped_before', true, true, own)).toBe('remove them in Shopify');
		expect(bulkInvalidText('markup_dropped_before', false, true, own)).toBe('remove them where you manage them');
		expect(i18nSource).toMatch(/'bulk\.invalid\.markup_dropped_before': \{ de: '[^']*\{where\}[^']*', en: "[^"]*\{where\}[^"]*" \}/);
	});
	it('words a shortcode the write would change on every run, with where to change it (1130)', () => {
		const table: Record<string, string> = {
			'bulk.invalid.shortcode_changed': 'change it {where}',
			'bulk.invalid.where_shopify': 'in Shopify', 'bulk.invalid.where_other': 'where you manage them', 'bulk.invalid.other': 'skip ({code})',
		};
		const own: BulkI18n = { t: (k) => table[k] ?? k, tf: (k, v) => (table[k] ?? k).replace(/\{(\w+)\}/g, (_, n: string) => v[n] ?? '') };
		expect(bulkInvalidText('shortcode_changed', true, true, own)).toBe('change it in Shopify');
		expect(bulkInvalidText('shortcode_changed', false, true, own)).toBe('change it where you manage them');
		expect(i18nSource).toMatch(/'bulk\.invalid\.shortcode_changed': \{ de: '(?:[^'\\]|\\.)*\{where\}(?:[^'\\]|\\.)*', en: '(?:[^'\\]|\\.)*\{where\}(?:[^'\\]|\\.)*' \}/);
		// The way out ux released (U-103): the text below, to paste in the editor's HTML view.
		expect(i18nSource).toContain('lynox schreibt diesen Text deshalb nicht. Den neuen Text siehst du unten. Kopier ihn und füge ihn {where} in der HTML- oder Text-Ansicht des Editors ein, nicht in der formatierten Ansicht, sonst wandelt der Editor die Zeichen selbst um. Oder bitte lynox im Chat, den Lauf ohne diese Beschreibung neu zu planen.');
		expect(i18nSource).toContain("lynox does not write this text. You see the new text below. Copy it and paste it {where} in the editor\\'s HTML or text view, not the formatted view, or the editor converts the characters itself. Or ask lynox in the chat to plan the run again without this description.");
	});
	it('words a link the check refuses on every run, and names the allowed link domains only for a run that takes them', () => {
		const table: Record<string, string> = {
			'bulk.invalid.new_link_domain': 'drop it, or by hand {where}',
			'bulk.invalid.url_scheme': 'not a link, by hand {where}', 'bulk.invalid.url_control_char': 'odd characters',
			'bulk.invalid.where_shopify': 'in Shopify', 'bulk.invalid.where_other': 'where you manage them', 'bulk.invalid.other': 'skip ({code})',
		};
		const own: BulkI18n = { t: (k) => table[k] ?? k, tf: (k, v) => (table[k] ?? k).replace(/\{(\w+)\}/g, (_, n: string) => v[n] ?? '') };
		const ctx = { field: undefined, host: null, dataStore: false };
		expect(bulkInvalidText('new_link_domain', false, true, own, ctx)).toBe('drop it, or by hand where you manage them');
		expect(bulkInvalidText('new_link_domain', true, true, own)).toBe('drop it, or by hand in Shopify');
		expect(bulkInvalidText('url_scheme', false, true, own, ctx)).toBe('not a link, by hand where you manage them');
		expect(bulkInvalidText('url_control_char', true, true, own, ctx)).toBe('odd characters');
		// A run that takes allowed link domains at the start of judging names that field; no other
		// reason does, and no other run.
		table['bulk.invalid.new_link_domain_judged'] = 'add it to the allowed domains, or by hand {where}';
		table['bulk.invalid.new_link_domain_named'] = 'drop {domain}, or by hand {where}';
		table['bulk.invalid.new_link_domain_judged_named'] = 'add {domain} to the allowed domains, or by hand {where}';
		const judged = { ...ctx, startDomains: true, linkDomain: 'video.example' };
		expect(bulkInvalidText('new_link_domain', true, true, own, judged)).toBe('add video.example to the allowed domains, or by hand in Shopify');
		expect(bulkInvalidText('new_link_domain', true, true, own, { ...judged, startDomains: false })).toBe('drop video.example, or by hand in Shopify');
		// A domain the field does not take is not offered there, but still named (U-311).
		for (const linkDomain of ['192.0.2.1', 'intranet', 'myshopify.com']) {
			expect(bulkInvalidText('new_link_domain', true, true, own, { ...judged, linkDomain }), linkDomain).toBe(`drop ${linkDomain}, or by hand in Shopify`);
		}
		// One the page was not told: the sentence that names none.
		expect(bulkInvalidText('new_link_domain', true, true, own, { ...judged, linkDomain: undefined })).toBe('drop it, or by hand in Shopify');
		expect(bulkInvalidText('url_scheme', true, true, own, judged)).toBe('not a link, by hand in Shopify');
		// A field lynox could not read says so, by name where it may, on a judged run as on any (U-807).
		table['bulk.invalid.new_link_domain_unread'] = 'not checked, by hand {where}';
		table['bulk.invalid.new_link_domain_unread_named'] = 'not checked {domain}, by hand {where}';
		expect(bulkInvalidText('new_link_domain_unread', true, true, own, judged)).toBe('not checked video.example, by hand in Shopify');
		expect(bulkInvalidText('new_link_domain_unread', false, true, own, { ...ctx, linkDomain: undefined })).toBe('not checked, by hand where you manage them');
	});
	it('holds the released link sentences word for word, in both languages', () => {
		const released: [string, string, string][] = [
			["new_link_domain", "Der neue Text verweist auf eine Domain, auf die dieses Produkt bisher nicht verweist: als Link, als Adresse allein auf einer Zeile oder in einem Shortcode, etwa für ein Video. Auch ein Dateiname wie „video.mp4“ in einem Shortcode zählt als Domain. lynox schreibt den Text nicht. Bitte lynox im Chat, den Lauf ohne diesen Verweis neu zu planen. Gehört er so hinein, schreib den Text von Hand {where}.", "The new text points to a domain this product did not point to before: in a link, as an address on a line of its own or in a shortcode, such as a video. A file name like “video.mp4” in a shortcode also counts as a domain. lynox does not write the text. Ask lynox in the chat to plan the run again without it. If it belongs there as it is, write the text by hand {where}."],
			["new_link_domain_judged", "Der neue Text verweist auf eine Domain, auf die dieses Produkt bisher nicht verweist und die nicht unter den erlaubten Link-Domains des Laufs steht: als Link, als Adresse allein auf einer Zeile oder in einem Shortcode, etwa für ein Video. Auch ein Dateiname wie „video.mp4“ in einem Shortcode zählt als Domain. lynox schreibt den Text nicht. Bitte lynox im Chat, den Lauf neu zu planen: ohne diesen Verweis, oder, wenn er so hineingehört, mit der Domain unter „Erlaubte Link-Domains“, die du beim Start der Beurteilung einträgst. Du kannst den Text auch von Hand schreiben {where}.", "The new text points to a domain this product did not point to before and that is not among the run's allowed link domains: in a link, as an address on a line of its own or in a shortcode, such as a video. A file name like “video.mp4” in a shortcode also counts as a domain. lynox does not write the text. Ask lynox in the chat to plan the run again: without it, or, if it belongs there as it is, with the domain added under “Allowed link domains” when you start judging. You can also write the text by hand {where}."],
			["new_link_domain_unread", "Der neue Text verweist auf eine Domain. Ob dieses Produkt schon darauf verweist, konnte lynox nicht prüfen, weil es den bisherigen Text nicht ganz lesen konnte. lynox schreibt den Text nicht. Bitte lynox im Chat, den Lauf ohne diesen Verweis neu zu planen. Gehört er so hinein, schreib den Text von Hand {where}.", "The new text points to a domain. lynox could not check whether this product already points to it, because it could not read all of the current text. lynox does not write the text. Ask lynox in the chat to plan the run again without this reference. If it belongs there, write the text by hand {where}."],
			["new_link_domain_unread_named", "Der neue Text verweist auf „{domain}“. Ob dieses Produkt schon darauf verweist, konnte lynox nicht prüfen, weil es den bisherigen Text nicht ganz lesen konnte. lynox schreibt den Text nicht. Bitte lynox im Chat, den Lauf ohne diesen Verweis neu zu planen. Gehört er so hinein, schreib den Text von Hand {where}.", "The new text points to “{domain}”. lynox could not check whether this product already points to it, because it could not read all of the current text. lynox does not write the text. Ask lynox in the chat to plan the run again without this reference. If it belongs there, write the text by hand {where}."],
			["url_scheme", "Der neue Text enthält eine Adresse, die kein gewöhnlicher Web- oder Mail-Link ist, etwa „javascript:“, oder in einem Shortcode einen Wert mit Doppelpunkt wie „a:b“. lynox schreibt ihn nicht. Bitte lynox im Chat, den Lauf ohne diese Adresse neu zu planen. Gehört der Wert so in den Shortcode, schreib den Text von Hand {where}.", "The new text contains an address that is not a plain web or mail link, such as “javascript:”, or a value with a colon in a shortcode, such as “a:b”. lynox does not write it. Ask lynox in the chat to plan the run again without this address. If the value belongs in the shortcode as it is, write the text by hand {where}."],
			["url_control_char", "Der neue Text enthält in einer Adresse oder einem Shortcode-Wert unsichtbare Steuerzeichen, das Ersatzzeichen � oder einen Backslash \\, oder eine Mail-Adresse mit Leerzeichen. lynox schreibt ihn nicht. Bitte lynox im Chat, den Lauf neu zu planen, und sag dazu, dass Adressen und Shortcode-Werte keine solchen Zeichen und Mail-Adressen keine Leerzeichen enthalten sollen.", "The new text contains invisible control characters, the replacement character � or a backslash \\ in an address or a shortcode value, or a mail address with a space. lynox does not write it. Ask lynox in the chat to plan the run again and say that addresses and shortcode values must not contain such characters, and mail addresses no spaces."],
		];
		for (const [key, de, en] of released) {
			// As the source writes it: a backslash and a quote escaped.
			const esc = (x: string) => x.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
			expect(i18nSource, key).toContain(`'bulk.invalid.${key}': { de: '${esc(de)}', en: '${esc(en)}' }`);
		}
	});
	it('adds the way to support on a managed instance only, and an unknown one reads as managed', () => {
		expect(bulkInvalidText('read_failed', true, true, i18n)).toBe('bulk.invalid.read_failed bulk.invalid.persists_support');
		expect(bulkInvalidText('read_failed', true, null, i18n)).toBe('bulk.invalid.read_failed bulk.invalid.persists_support');
		expect(bulkInvalidText('read_failed', true, false, i18n)).toBe('bulk.invalid.read_failed');
		expect(bulkInvalidText('field_not_scalar', true, true, i18n)).toBe('bulk.invalid.shape bulk.invalid.many_support');
		expect(bulkInvalidText('not_found', true, true, i18n)).toBe('bulk.invalid.not_found');
	});

	const counts = (o: Partial<Record<'update' | 'create' | 'delete' | 'unchanged' | 'invalid', number>>, deselected = 0, judge: { tier: string; unjudged: number } | null = null) =>
		({ changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0, ...o }, deselected, judge });
	const vars = (k: string, v: Record<string, string>): string => `${k}${Object.entries(v).map(([a, b]) => ` ${a}=${b}`).join('')}`;
	const echo: BulkI18n = { t: (k) => k, tf: vars };

	it('counts what lynox leaves out and the owner took out in one line, and leaves the approval open', () => {
		expect(bulkSkippedHead(counts({ update: 3, invalid: 2 }), true, echo)).toEqual({ text: 'bulk.skipped.products n=2', nothing: false });
		expect(bulkSkippedHead(counts({ update: 3, invalid: 2 }, 1), true, echo)).toEqual({ text: 'bulk.skipped.both_products n=2 m=1', nothing: false });
		expect(bulkSkippedHead(counts({ update: 3 }, 1), false, echo)).toEqual({ text: 'bulk.skipped.taken_out m=1', nothing: false });
		expect(bulkSkippedHead(counts({ update: 3, unchanged: 4 }), true, echo)).toEqual({ text: null, nothing: false });
		expect(bulkSkippedHead(counts({ create: 1, invalid: 1 }), false, echo).text).toBe('bulk.skipped.targets_one n=1');
	});
	it('says on a judged run that planning again judges all of it again, only where something was left out', () => {
		const judge = { tier: 'standard', unjudged: 0 };
		expect(bulkSkippedHead(counts({ update: 1, invalid: 1 }, 0, judge), true, echo).text).toBe('bulk.skipped.products_one n=1 bulk.skipped.judged');
		expect(bulkSkippedHead(counts({ update: 1 }, 2, judge), true, echo).text).toBe('bulk.skipped.taken_out m=2');
		// Nothing left out, nothing to write: no planning again is suggested, so no cost of it is named.
		expect(bulkSkippedHead(counts({ unchanged: 2 }, 0, judge), true, echo).text).toBe('bulk.nothing.products');
	});
	it('advises no new plan where every target is left out for a reason a new plan meets again', () => {
		const left = (...errors: (string | null)[]) => errors.map((error) => ({ change: 'invalid' as const, error }));
		const two = { changes: counts({ invalid: 2 }).changes };
		expect(bulkReplanIdle(two, left('translation_price', 'translation_price'))).toBe(true);
		expect(bulkReplanIdle(two, left('translation_price', 'translation_source_too_long'))).toBe(true);
		expect(bulkReplanIdle(two, left('translation_context_too_long', 'translation_price'))).toBe(true);
		// One a new plan may settle keeps the advice, and so does a target not loaded or without a reason.
		expect(bulkReplanIdle(two, left('translation_price', 'translation_new_number'))).toBe(false);
		expect(bulkReplanIdle(two, left('translation_price'))).toBe(false);
		expect(bulkReplanIdle(two, left('translation_price', null))).toBe(false);
		expect(bulkReplanIdle({ changes: counts({}).changes }, [])).toBe(false);
	});
	it('names neither a new plan nor its cost where one meets the same causes again', () => {
		const judge = { tier: 'standard', unjudged: 0 };
		expect(bulkSkippedHead(counts({ invalid: 5 }, 0, judge), true, echo, false, false, true).text).toBe('bulk.nothing.all_skipped_products n=5');
		expect(bulkSkippedHead(counts({ invalid: 5 }, 0, judge), true, echo, false, false, false).text).toBe('bulk.nothing.all_skipped_products n=5 bulk.nothing.replan bulk.skipped.judged');
		// Something else is left to write, or was taken out: a new plan is a real choice, so its cost stays.
		expect(bulkSkippedHead(counts({ update: 1, invalid: 1 }, 0, judge), true, echo, false, false, true).text).toContain('bulk.skipped.judged');
		expect(bulkSkippedHead(counts({ invalid: 1 }, 1, judge), true, echo, false, false, true).text).toBe('bulk.nothing.products bulk.skipped.judged');
	});
	it('says once for all that every text may name a price, in both languages with the count', () => {
		const all = { total: 2, changes: counts({ invalid: 2 }).changes };
		const priced = [{ change: 'invalid' as const, error: 'translation_price' }, { change: 'invalid' as const, error: 'translation_price' }];
		expect(bulkSharedInvalid(all, priced)).toBe('translation_price');
		expect(bulkSharedInvalidText('translation_price', 2, echo, true)).toBe('bulk.invalid_all.translation_price n=2');
		expect(bulkInvalidText('translation_price', true, true, echo)).toBe('bulk.invalid.translation_price');
	});
	it('shuts the approval when nothing is left to write, and says "all" only where every target is left out', () => {
		expect(bulkSkippedHead(counts({ invalid: 5 }), true, echo)).toEqual({ text: 'bulk.nothing.all_skipped_products n=5 bulk.nothing.replan', nothing: true });
		// A note on the cause that asks to plan again already: the line does not ask as well (U-685).
		expect(bulkSkippedHead(counts({ invalid: 5 }), true, echo, true)).toEqual({ text: 'bulk.nothing.all_skipped_products n=5', nothing: true });
		// A reason every target shares, over the table: the line does not send the owner to each target.
		expect(bulkSkippedHead(counts({ invalid: 5 }), false, echo, true, true)).toEqual({ text: 'bulk.nothing.all_skipped_targets_shared n=5', nothing: true });
		expect(bulkSkippedHead(counts({ invalid: 5 }), true, echo, true, true)).toEqual({ text: 'bulk.nothing.all_skipped_products_shared n=5', nothing: true });
		expect(bulkSkippedHead(counts({ invalid: 5 }), false, echo, false, false)).toEqual({ text: 'bulk.nothing.all_skipped_targets n=5 bulk.nothing.replan', nothing: true });
		expect(bulkSkippedHead(counts({ invalid: 5, unchanged: 1 }), true, echo)).toEqual({ text: 'bulk.nothing.products', nothing: true });
		expect(bulkSkippedHead(counts({ unchanged: 2 }, 3), false, echo)).toEqual({ text: 'bulk.nothing.targets', nothing: true });
		expect(bulkSkippedHead(counts({ delete: 1 }), false, echo).nothing).toBe(false);
	});
});

describe('bulkRowsAdvise: every target left out carries its own advice', () => {
	type Row = Pick<BulkTarget, 'change' | 'error'>;
	const left = (error: string): Row => ({ change: 'invalid', error });
	const written: Row = { change: 'update', error: null };
	const invalid = (n: number) => ({ changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: n } });
	it('holds on a Shopify run over named titles where every target left out is one listed under another spelling, all of them loaded', () => {
		expect(bulkRowsAdvise(invalid(2), [left('not_in_filter'), written, left('not_in_filter')], true, true)).toBe(true);
	});
	it('does not hold where one is left out for another reason, where not all are loaded, or off such a run', () => {
		expect(bulkRowsAdvise(invalid(2), [left('not_in_filter'), left('not_found')], true, true)).toBe(false);
		expect(bulkRowsAdvise(invalid(3), [left('not_in_filter'), left('not_in_filter')], true, true)).toBe(false);
		expect(bulkRowsAdvise(invalid(2), [left('not_in_filter'), left('not_in_filter')], true, false)).toBe(false);
		expect(bulkRowsAdvise(invalid(2), [left('not_in_filter'), left('not_in_filter')], false, true)).toBe(false);
		expect(bulkRowsAdvise(invalid(0), [], true, true)).toBe(false);
	});
});

describe('the context C the judge only reads (U-140)', () => {
	const HERE = fileURLToPath(new URL('.', import.meta.url));
	const source = readFileSync(`${HERE}../i18n.svelte.ts`, 'utf8');
	const table: Record<string, string> = {
		'bulk.invalid.secret_in_context': 'field {field} holds a key', 'bulk.invalid.secret_in_context_column': 'column {field} holds a key',
		'bulk.invalid.secret_in_context_field': 'entry field {field} holds a key',
		'bulk.field.shopify.vendor': 'Vendor', 'bulk.field.shopify.tags': 'Tags', 'bulk.invalid.other': 'skip ({code})',
	};
	const own: BulkI18n = { t: (k) => table[k] ?? k, tf: (k, v) => (table[k] ?? k).replace(/\{(\w+)\}/g, (_, n: string) => v[n] ?? '') };

	it('names the field that held a credential: on Shopify by its readable name, in the data store by the column', () => {
		expect(bulkInvalidText('secret_in_context', true, true, own, { field: 'vendor', host: 'acme.myshopify.com', dataStore: false }))
			.toBe('field Vendor holds a key');
		expect(bulkInvalidText('secret_in_context', true, true, own, { field: 'tags', host: 'acme.myshopify.com', dataStore: false }))
			.toBe('field Tags holds a key');
		expect(bulkInvalidText('secret_in_context', false, true, own, { field: 'note', host: null, dataStore: true }))
			.toBe('column note holds a key');
		// A column name is the owner's text: shown through bulkVisibleText, as every supplied value.
		const odd = 'no\u202Ete';
		expect(bulkInvalidText('secret_in_context', false, true, own, { field: odd, host: null, dataStore: true }))
			.toBe(`column ${bulkVisibleText(odd)} holds a key`);
		// Neither a store nor the data store: by the field's name as the list has it.
		expect(bulkInvalidText('secret_in_context', false, true, own, { field: 'x', host: 'api.example.com', dataStore: false }))
			.toBe('entry field x holds a key');
		expect(bulkInvalidText('secret_in_context', false, true, own, { field: odd, host: 'api.example.com', dataStore: false }))
			.toBe(`entry field ${bulkVisibleText(odd)} holds a key`);
	});

	it('words every new text as ux decided it, in both languages', () => {
		for (const line of [
			"'bulk.field.shopify.productType': { de: 'Produkttyp', en: 'Product type' }",
			"'bulk.field.shopify.vendor': { de: 'Anbieter', en: 'Vendor' }",
			"'bulk.field.shopify.tags': { de: 'Tags', en: 'Tags' }",
			"'bulk.start.context_fields': { de: 'Felder, die das Modell nur liest', en: 'Fields the model only reads' }",
			"'bulk.start.context_explain': { de: 'Ihre Werte gehen zusammen mit den Feldern oben an {provider}, damit das Modell besser urteilen kann. lynox schreibt sie nie.', en: 'Their values go to {provider} together with the fields above, so the model can judge better. lynox never writes them.' }",
			"'bulk.invalid.secret_in_context': { de: 'Das Feld {field} dieses Produkts enthält etwas, das wie ein Passwort oder Schlüssel aussieht. lynox beurteilt das Produkt deshalb nicht und schickt nichts davon an das KI-Modell. Entfern es in Shopify, oder bitte lynox im Chat, den Lauf ohne {field} bei den gelesenen Feldern neu zu planen.', en: 'The field {field} of this product contains something that looks like a password or key. lynox does not judge this product and sends nothing of it to the AI model. Remove it in Shopify, or ask lynox in the chat to plan the run again without {field} among the fields it reads.' }",
			"'bulk.invalid.secret_in_context_column': { de: 'Die Spalte {field} dieser Zeile enthält etwas, das wie ein Passwort oder Schlüssel aussieht. lynox beurteilt die Zeile deshalb nicht und schickt nichts davon an das KI-Modell. Entfern es in der Tabelle, oder bitte lynox im Chat, den Lauf ohne {field} bei den gelesenen Spalten neu zu planen.', en: 'The column {field} of this row contains something that looks like a password or key. lynox does not judge this row and sends nothing of it to the AI model. Remove it in the table, or ask lynox in the chat to plan the run again without {field} among the columns it reads.' }",
			"'bulk.invalid.secret_in_context_field': { de: 'Das Feld {field} dieses Eintrags enthält etwas, das wie ein Passwort oder Schlüssel aussieht. lynox beurteilt den Eintrag deshalb nicht und schickt nichts davon an das KI-Modell. Entfern es dort, wo du diesen Eintrag pflegst, oder bitte lynox im Chat, den Lauf ohne {field} bei den gelesenen Feldern neu zu planen.', en: 'The field {field} of this entry contains something that looks like a password or key. lynox does not judge this entry and sends nothing of it to the AI model. Remove it where you keep this entry, or ask lynox in the chat to plan the run again without {field} among the fields it reads.' }",
			// U-142: the way out holds in both directions, whichever spelling is the typo.
			"'bulk.invalid.not_in_filter': { de: 'Die Shopify-Suche hat dieses Produkt mitgeliefert, aber sein Produkttyp oder Anbieter ist anders geschrieben als im Filter (etwa ü statt u), oder es hat einen anderen Status als im Filter. lynox ändert es nicht. Liegt es am Status, gehört es nicht in diesen Lauf. Gehört es in die Gruppe, schreib den Wert in Shopify bei allen Produkten der Gruppe gleich und bitte lynox dann im Chat, den Lauf mit genau dieser Schreibweise neu zu planen.', en: 'Shopify\\'s search returned this product, but its product type or vendor is spelled differently from the filter (for example ü instead of u), or its status is not the filter\\'s. lynox does not change it. If the status is the reason, it does not belong in this run. If it belongs to the group, spell the value the same way on every product of the group in Shopify, then ask lynox in the chat to plan the run again with exactly that spelling.' }",
			// U-146: the mark and its line name only &, which is all the engine counts.
			"'bulk.target.seo_entity': { de: '& neu in Titel oder SEO-Text', en: 'New & in title or SEO text' }",
			"'bulk.preview.seo_entity': { de: 'Bei {n} Produkten kommt ein & neu in den Titel, den Browser-Tab und Suchergebnisse zeigen, oder in die Beschreibung im Suchergebnis. Manche Shop-Themes zeigen es dort als &amp;. Willst du das vermeiden, bitte lynox im Chat, den Lauf mit „und“ statt & neu zu planen, oder wähl bei diesen Produkten vor dem Freigeben „Nicht schreiben“. Sonst prüf nach dem Schreiben im Browser-Tab einer Produktseite, ob das & richtig erscheint.', en: 'In {n} products, an & is added to the title that the browser tab and search results show, or to the description in search results. Some store themes show it there as &amp;. To avoid this, ask lynox in a chat to plan the run again with \"and\" instead of &, or choose \"Don\\'t write\" on these products before you approve. Otherwise, after the write, check in the browser tab of a product page that the & shows correctly.' }",
			"'bulk.preview.seo_entity_one': { de: 'Bei einem Produkt kommt ein & neu in den Titel, den Browser-Tab und Suchergebnisse zeigen, oder in die Beschreibung im Suchergebnis. Manche Shop-Themes zeigen es dort als &amp;. Willst du das vermeiden, bitte lynox im Chat, den Lauf mit „und“ statt & neu zu planen, oder wähl bei diesem Produkt vor dem Freigeben „Nicht schreiben“. Sonst prüf nach dem Schreiben im Browser-Tab seiner Produktseite, ob das & richtig erscheint.', en: 'In one product, an & is added to the title that the browser tab and search results show, or to the description in search results. Some store themes show it there as &amp;. To avoid this, ask lynox in a chat to plan the run again with \"and\" instead of &, or choose \"Don\\'t write\" on this product before you approve. Otherwise, after the write, check in the browser tab of its product page that the & shows correctly.' }",
		]) expect(source).toContain(line);
	});
});

describe('bulkSeoEntityCount', () => {
	it('counts the targets the owner still writes whose SEO text gains an &', () => {
		expect(bulkSeoEntityCount([
			{ seoEntityFields: ['seo_title'], deselected: false },
			{ seoEntityFields: ['seo_title', 'seo_description'], deselected: false },
			{ seoEntityFields: ['seo_description'], deselected: true },
			{ seoEntityFields: [], deselected: false },
			{ deselected: false },
		])).toBe(2);
	});
});

// The markup a target's new value adds and removes in an HTML field, as the approval view lists it
// (1010, ux U-151 and U-092). Read from the i18n source, both languages, word for word.
describe('the markup list of a target (1010)', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = m[2]!.replace(/\\'/g, "'"); en[m[1]!] = m[3]!.replace(/\\'/g, "'"); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from(de);
	const EN = from(en);
	const link: BulkMarkupItem = { kind: 'element', namespace: 'html', element: 'a', attributes: [['href', 'https://partner.example/p?q=1&r=2']], text: null, inTemplate: false };
	const image: BulkMarkupItem = { kind: 'element', namespace: 'html', element: 'img', attributes: [['src', '/a.jpg'], ['alt', 'Rot']], text: null, inTemplate: false };
	const script: BulkMarkupItem = { kind: 'element', namespace: 'html', element: 'script', attributes: [], text: 'steal()', inTemplate: false };
	const comment: BulkMarkupItem = { kind: 'comment', namespace: '', element: '', attributes: [], text: ' c ', inTemplate: false };
	const templated: BulkMarkupItem = { kind: 'element', namespace: 'html', element: 'p', attributes: [], text: null, inTemplate: true };

	it('sets an item as code text with every attribute whole', () => {
		expect(bulkMarkupItemText(link)).toBe('<a href="https://partner.example/p?q=1&amp;r=2">');
		expect(bulkMarkupItemText(image)).toBe('<img src="/a.jpg" alt="Rot">');
		expect(bulkMarkupItemText(script)).toBe('<script>steal()</script>');
		expect(bulkMarkupItemText(comment)).toBe('<!-- c -->');
		// A quote in a value cannot close it and seem to set a second attribute.
		expect(bulkMarkupItemText({ ...link, attributes: [['title', '" href="https://shop.example/'], ['href', 'https://evil.example/']] }))
			.toBe('<a title="&quot; href=&quot;https://shop.example/" href="https://evil.example/">');
		// A typed entity is not read as the character it names: a real quote and the typed text differ.
		expect(bulkMarkupItemText({ ...link, attributes: [['title', 'a"b']] })).toBe('<a title="a&quot;b">');
		expect(bulkMarkupItemText({ ...link, attributes: [['title', 'a&quot;b']] })).toBe('<a title="a&amp;quot;b">');
		// An element outside HTML carries its namespace: an SVG link does not read as an HTML one.
		expect(bulkMarkupItemText({ ...link, namespace: 'svg' })).toBe('<svg:a href="https://partner.example/p?q=1&amp;r=2">');
		expect(bulkMarkupItemText({ ...script, namespace: 'svg' })).toBe('<svg:script>steal()</svg:script>');
		// A hidden character in a value shows as its mark, never as nothing.
		expect(bulkMarkupItemText({ ...link, attributes: [['href', 'https://a.example/\u200B']] })).toBe(`<a href="https://a.example/${bulkVisibleText('\u200B')}">`);
	});

	it('shows a name with a quote replaced, so it does not read as an attribute with a value', () => {
		const named = bulkMarkupItemText({ ...link, attributes: [['x="https://evil.example/', 'y']] });
		expect(named).toBe('<a x=&quot;https://evil.example/="y">');
		expect(named).not.toBe(bulkMarkupItemText({ ...link, attributes: [['x', 'https://evil.example/'], ['', 'y']] }));
		expect(bulkMarkupItemText({ ...link, attributes: [['<b', '1']] })).toBe('<a &lt;b="1">');
		expect(bulkMarkupItemText({ ...link, element: 'x"y', attributes: [] })).toBe('<x&quot;y>');
	});

	it('shows a colon in an HTML element name replaced, so it does not read as a namespace', () => {
		expect(bulkMarkupItemText({ ...link, element: 'svg:a' })).toBe('<svg&colon;a href="https://partner.example/p?q=1&amp;r=2">');
		expect(bulkMarkupItemText({ ...link, element: 'svg:a' })).not.toBe(bulkMarkupItemText({ ...link, namespace: 'svg' }));
	});

	it('marks a soft hyphen between letters in a link target, where running text would keep it in place', () => {
		const shy = String.fromCodePoint(0xad);
		const target = bulkMarkupItemText({ ...link, attributes: [['href', `https://pay${shy}pal.example/`]] });
		expect(target).toBe('<a href="https://pay\u27E8U+00AD\u27E9pal.example/">');
		expect(target).not.toBe(bulkMarkupItemText({ ...link, attributes: [['href', 'https://paypal.example/']] }));
		// A title's text is running text: a soft hyphen between its letters stays in place.
		expect(bulkMarkupItemText({ ...templated, element: 'title', text: `Was${shy}ser` })).toBe(`<title>Was${shy}ser</title>`);
	});

	it('marks a no-break space in an attribute name, so one name does not read as two attributes', () => {
		const nbsp = String.fromCodePoint(0xa0);
		const line = bulkMarkupItemText({ ...link, attributes: [[`a${nbsp}href`, 'https://good.example/'], ['href', 'https://evil.example/']] });
		expect(line).toBe('<a a⟨U+00A0⟩href="https://good.example/" href="https://evil.example/">');
		expect(line).not.toBe(bulkMarkupItemText({ ...link, attributes: [['a', ''], ['href', 'https://good.example/'], ['href', 'https://evil.example/']] }));
		// Every space other than the plain one, in an element name too; a value keeps its spaces.
		expect(bulkMarkupItemText({ ...link, element: `a${String.fromCodePoint(0x3000)}b`, attributes: [] })).toBe('<a⟨U+3000⟩b>');
		expect(bulkMarkupItemText({ ...link, attributes: [['alt', `10${nbsp}cm`]] })).toBe(`<a alt="10${nbsp}cm">`);
	});

	it('marks a tab or line break in a name or value instead of showing it as layout', () => {
		expect(bulkMarkupItemText({ ...link, attributes: [['href', 'https://good.example\n\n.evil.example/']] }))
			.toBe('<a href="https://good.example⟨U+000A⟩⟨U+000A⟩.evil.example/">');
		expect(bulkMarkupItemText({ ...link, attributes: [['title', 'a\tb\rc']] })).toBe('<a title="a⟨U+0009⟩b⟨U+000D⟩c">');
		expect(bulkMarkupItemText({ ...link, attributes: [['x\ny', '1']] })).toBe('<a x⟨U+000A⟩y="1">');
	});

	it('marks a joiner between letters in script and style text, where a name the code uses could hide it', () => {
		const zwnj = String.fromCodePoint(0x200c);
		const zwj = String.fromCodePoint(0x200d);
		expect(bulkMarkupItemText({ ...script, text: `location=a${zwnj}b` })).toBe('<script>location=a⟨U+200C⟩b</script>');
		expect(bulkMarkupItemText({ ...script, text: `location=a${zwnj}b` })).not.toBe(bulkMarkupItemText({ ...script, text: 'location=ab' }));
		expect(bulkMarkupItemText({ ...script, element: 'style', text: `.a${zwnj}b{}` })).toBe('<style>.a⟨U+200C⟩b{}</style>');
		// A ZWJ between letters is marked in any text; the case above is the one only code text marks.
		expect(bulkMarkupItemText({ ...script, element: 'style', text: `.a${zwj}b{}` })).toBe('<style>.a⟨U+200D⟩b{}</style>');
		// A mark the value already carries is not marked a second time.
		expect(bulkMarkupItemText({ ...link, attributes: [['href', 'https://a.example/\u200B\n']] })).toBe('<a href="https://a.example/⟨U+200B⟩⟨U+000A⟩">');
	});

	it('lists a write under a head naming the field, added and removed, and says plain formatting is left out', () => {
		const list = bulkMarkupList({ field: 'description', added: [link, templated], removed: [image], addsOutsideAllowlist: true }, false, 'Beschreibung', DE);
		expect(list.head).toBe('Geändertes Markup (Beschreibung):');
		expect(list.restoresNote).toBeNull();
		expect(list.lines.map(({ label, code, template }) => ({ label, code, template }))).toEqual([
			{ label: 'neu:', code: '<a href="https://partner.example/p?q=1&amp;r=2">', template: null },
			{ label: 'neu:', code: '<p>', template: '(in einem <template>-Block)' },
			{ label: 'entfernt:', code: '<img src="/a.jpg" alt="Rot">', template: null },
		]);
		// The parts are the item's, cut for the page; joined, they are the line.
		expect(list.lines.map((l) => l.parts)).toEqual([link, templated, image].map(bulkMarkupItemParts));
		expect(list.lines.map((l) => l.parts.map((p) => p.text).join(''))).toEqual(list.lines.map((l) => l.code));
		expect(list.note).toBe('Einfache Formatierung wie Absätze, Fettschrift oder Listen ist nicht aufgeführt.');
		const en = bulkMarkupList({ field: 'description', added: [templated], removed: [image] }, false, 'Description', EN);
		expect([en.head, en.lines.map((l) => [l.label, l.template]), en.note]).toEqual([
			'Changed markup (Description):', [['added:', '(inside a <template> block)'], ['removed:', null]],
			'Plain formatting such as paragraphs, bold text or lists is not listed.',
		]);
	});

	it('says a field it could not read was not listed, instead of calling the list complete', () => {
		const de = bulkMarkupList({ field: 'description', added: [], removed: [], addsOutsideAllowlist: false, unread: true }, false, 'Beschreibung', DE);
		expect([de.head, de.lines, de.note]).toEqual([
			'Geändertes Markup (Beschreibung):', [],
			'Das Markup dieses Felds ist zu gross oder zu tief verschachtelt, um hier aufgelistet zu werden.',
		]);
		// On an undo the engine sets addsOutsideAllowlist with it and never addsOnlyPassive, so the undo
		// still says it may write back markup lynox cannot confirm is harmless.
		const en = bulkMarkupList({ field: 'description', added: [], removed: [], addsOutsideAllowlist: true, addsOnlyPassive: false, unread: true }, true, 'Description', EN);
		expect([en.head, en.restoresNote, en.note]).toEqual([
			null, 'This markup was in your shop before the run. It includes markup that lynox cannot confirm is harmless, such as a script or an embedded page. The undo writes it back as it was.',
			'The markup of this field is too large or nested too deeply to be listed here.',
		]);
	});

	it('lists an undo without a head, as what it restores and takes out', () => {
		const de = bulkMarkupList({ field: 'description', added: [link], removed: [image], addsOutsideAllowlist: false }, true, 'Beschreibung', DE);
		expect([de.head, de.restoresNote, de.lines.map((l) => l.label), de.note]).toEqual([
			null, null, ['Stellt wieder her:', 'Nimmt wieder heraus:'], 'Einfache Formatierung wie Absätze, Fettschrift oder Listen ist nicht aufgeführt.',
		]);
		expect(bulkMarkupList({ field: 'd', added: [link], removed: [image] }, true, 'd', EN).lines.map((l) => l.label)).toEqual(['Restores:', 'Takes out again:']);
	});

	it('says an undo writes back markup from before the run only where it lies outside the allowlist, in a mandate\'s words in a mandate', () => {
		const change = { field: 'description', added: [script], removed: [], addsOutsideAllowlist: true, addsOnlyPassive: false };
		const active = 'Es enthält Markup, bei dem lynox nicht feststellen kann, dass es harmlos ist, etwa ein Skript oder eine eingebettete Seite.';
		const activeEn = 'It includes markup that lynox cannot confirm is harmless, such as a script or an embedded page.';
		expect(bulkMarkupList(change, true, 'Beschreibung', DE).restoresNote).toBe(`Dieses Markup war vor dem Lauf schon in deinem Shop. ${active} Die Rücknahme schreibt es so wieder hinein, wie es war.`);
		expect(bulkMarkupList(change, true, 'Description', EN).restoresNote).toBe(`This markup was in your shop before the run. ${activeEn} The undo writes it back as it was.`);
		expect(bulkMarkupList(change, true, 'Beschreibung', bulkMandateI18n(DE)).restoresNote).toBe(`Dieses Markup war vor dem Lauf schon im Shop. ${active} Die Rücknahme schreibt es so wieder hinein, wie es war.`);
		expect(bulkMarkupList(change, true, 'Description', bulkMandateI18n(EN)).restoresNote).toBe(`This markup was in the shop before the run. ${activeEn} The undo writes it back as it was.`);
		// Twins: within the allowlist, and on a write, no such sentence.
		expect(bulkMarkupList({ ...change, addsOutsideAllowlist: false }, true, 'd', DE).restoresNote).toBeNull();
		expect(bulkMarkupList(change, false, 'd', DE).restoresNote).toBeNull();
	});

	it('says of an undo that restores only harmless markup, a table, that it was there before, and nothing about a script', () => {
		const table = { kind: 'element' as const, namespace: 'html', element: 'table', attributes: [['width', '100%']] as [string, string][], text: null, inTemplate: false };
		const change = { field: 'description', added: [table], removed: [], addsOutsideAllowlist: true, addsOnlyPassive: true };
		expect(bulkMarkupList(change, true, 'Beschreibung', DE).restoresNote).toBe('Dieses Markup war vor dem Lauf schon in deinem Shop. Die Rücknahme schreibt es so wieder hinein, wie es war.');
		expect(bulkMarkupList(change, true, 'Description', EN).restoresNote).toBe('This markup was in your shop before the run. The undo writes it back as it was.');
		expect(bulkMarkupList(change, true, 'Beschreibung', bulkMandateI18n(DE)).restoresNote).toBe('Dieses Markup war vor dem Lauf schon im Shop. Die Rücknahme schreibt es so wieder hinein, wie es war.');
		expect(bulkMarkupList(change, true, 'Description', bulkMandateI18n(EN)).restoresNote).toBe('This markup was in the shop before the run. The undo writes it back as it was.');
		// An engine that does not say (older) reads as active: the sentence that warns.
		expect(bulkMarkupList({ ...change, addsOnlyPassive: undefined }, true, 'd', DE).restoresNote).toContain('nicht feststellen kann');
	});
});

// A count of one reads in the singular: "1 Produkt", never "1 Produkte". Read
// from the i18n source, both languages, word for word, at one and at two.
describe('the singular of a count of one', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = m[2]!.replace(/\\'/g, "'"); en[m[1]!] = m[3]!.replace(/\\'/g, "'"); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from(de);
	const EN = from(en);
	const counts = (invalid: number, deselected: number) =>
		({ changes: { update: 5, create: 0, delete: 0, unchanged: 0, invalid }, deselected, judge: null });

	// [shopify, deselected, mandate, n, DE, EN]
	const cases: [boolean, number, boolean, number, string, string][] = [
		[true, 0, false, 1, '1 Produkt lässt lynox aus. Die übrigen kannst du trotzdem freigeben.', 'lynox skips 1 product. You can still approve the rest.'],
		[true, 0, false, 2, '2 Produkte lässt lynox aus. Die übrigen kannst du trotzdem freigeben.', 'lynox skips 2 products. You can still approve the rest.'],
		[false, 0, false, 1, '1 Ziel lässt lynox aus. Die übrigen kannst du trotzdem freigeben.', 'lynox skips 1 target. You can still approve the rest.'],
		[false, 0, false, 2, '2 Ziele lässt lynox aus. Die übrigen kannst du trotzdem freigeben.', 'lynox skips 2 targets. You can still approve the rest.'],
		[true, 3, false, 1, '1 Produkt lässt lynox aus, 3 hast du herausgenommen. Die übrigen kannst du freigeben.', 'lynox skips 1 product and you took out 3. You can approve the rest.'],
		[true, 3, false, 2, '2 Produkte lässt lynox aus, 3 hast du herausgenommen. Die übrigen kannst du freigeben.', 'lynox skips 2 products and you took out 3. You can approve the rest.'],
		[false, 3, false, 1, '1 Ziel lässt lynox aus, 3 hast du herausgenommen. Die übrigen kannst du freigeben.', 'lynox skips 1 target and you took out 3. You can approve the rest.'],
		[false, 3, false, 2, '2 Ziele lässt lynox aus, 3 hast du herausgenommen. Die übrigen kannst du freigeben.', 'lynox skips 2 targets and you took out 3. You can approve the rest.'],
		[true, 0, true, 1, '1 Produkt lässt lynox aus.', 'lynox skips 1 product.'],
		[true, 0, true, 2, '2 Produkte lässt lynox aus.', 'lynox skips 2 products.'],
		[false, 0, true, 1, '1 Ziel lässt lynox aus.', 'lynox skips 1 target.'],
		[false, 0, true, 2, '2 Ziele lässt lynox aus.', 'lynox skips 2 targets.'],
		[true, 3, true, 1, '1 Produkt lässt lynox aus, 3 hat der Inhaber herausgenommen.', 'lynox skips 1 product and the owner took out 3.'],
		[true, 3, true, 2, '2 Produkte lässt lynox aus, 3 hat der Inhaber herausgenommen.', 'lynox skips 2 products and the owner took out 3.'],
		[false, 3, true, 1, '1 Ziel lässt lynox aus, 3 hat der Inhaber herausgenommen.', 'lynox skips 1 target and the owner took out 3.'],
		[false, 3, true, 2, '2 Ziele lässt lynox aus, 3 hat der Inhaber herausgenommen.', 'lynox skips 2 targets and the owner took out 3.'],
	];
	for (const [shopify, m, mandate, n, deText, enText] of cases) {
		it(`says ${String(n)} left out${m > 0 ? ' and some taken out' : ''} of ${shopify ? 'products' : 'targets'}${mandate ? ' to a mandate' : ''} word for word`, () => {
			const view = (i: BulkI18n): BulkI18n => (mandate ? bulkMandateI18n(i) : i);
			expect(bulkSkippedHead(counts(n, m), shopify, view(DE)).text).toBe(deText);
			expect(bulkSkippedHead(counts(n, m), shopify, view(EN)).text).toBe(enText);
		});
	}

	it('offers the unchanged products and targets to show in the singular at one', () => {
		const show = (key: string, i: BulkI18n, n: number): string => i.tf(bulkOne(key, n), { n: String(n) });
		expect(show('bulk.preview.show_unchanged', DE, 1)).toBe('1 unverändertes Produkt anzeigen');
		expect(show('bulk.preview.show_unchanged', EN, 1)).toBe('Show 1 unchanged product');
		expect(show('bulk.preview.show_unchanged', DE, 2)).toBe('2 unveränderte Produkte anzeigen');
		expect(show('bulk.preview.show_unchanged', EN, 2)).toBe('Show 2 unchanged products');
		expect(show('bulk.preview.show_unchanged_targets', DE, 1)).toBe('1 unverändertes Ziel anzeigen');
		expect(show('bulk.preview.show_unchanged_targets', EN, 1)).toBe('Show 1 unchanged target');
		expect(show('bulk.preview.show_unchanged_targets', DE, 2)).toBe('2 unveränderte Ziele anzeigen');
		expect(show('bulk.preview.show_unchanged_targets', EN, 2)).toBe('Show 2 unchanged targets');
	});

	// [shopify, n, DE, EN]: every target one lynox leaves out, nothing left to approve.
	const none: [boolean, number, string, string][] = [
		[true, 1, 'lynox lässt das einzige Produkt aus. Der Grund steht beim Produkt. Bitte lynox im Chat, den Lauf neu zu planen, wenn du die Ursache behoben hast.',
			'lynox skips the only product. The reason is shown on the product. Ask lynox in the chat to plan the run again once you have fixed the cause.'],
		[true, 2, 'lynox lässt alle 2 Produkte aus. Die Gründe stehen bei jedem Produkt. Bitte lynox im Chat, den Lauf neu zu planen, wenn du die Ursache behoben hast.',
			'lynox skips all 2 products. The reason is shown on each product. Ask lynox in the chat to plan the run again once you have fixed the cause.'],
		[false, 1, 'lynox lässt das einzige Ziel aus. Der Grund steht beim Ziel. Bitte lynox im Chat, den Lauf neu zu planen, wenn du die Ursache behoben hast.',
			'lynox skips the only target. The reason is shown on the target. Ask lynox in the chat to plan the run again once you have fixed the cause.'],
		[false, 2, 'lynox lässt alle 2 Ziele aus. Die Gründe stehen bei jedem Ziel. Bitte lynox im Chat, den Lauf neu zu planen, wenn du die Ursache behoben hast.',
			'lynox skips all 2 targets. The reason is shown on each target. Ask lynox in the chat to plan the run again once you have fixed the cause.'],
	];
	for (const [shopify, n, deText, enText] of none) {
		it(`says all ${String(n)} ${shopify ? 'products' : 'targets'} left out word for word`, () => {
			const run = { changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: n }, deselected: 0, judge: null };
			expect(bulkSkippedHead(run, shopify, DE)).toEqual({ text: deText, nothing: true });
			expect(bulkSkippedHead(run, shopify, EN)).toEqual({ text: enText, nothing: true });
		});
	}
});

describe('the times the engine sends and the pages its list took', () => {
	it('reads a time without a zone as UTC, and one with a zone as it says', () => {
		expect(bulkTime('2026-11-12 07:53:09')?.getTime()).toBe(Date.UTC(2026, 10, 12, 7, 53, 9));
		expect(bulkTime('2026-11-12T07:53:09.250')?.getTime()).toBe(Date.UTC(2026, 10, 12, 7, 53, 9, 250));
		expect(bulkTime('2026-11-12T07:53:09Z')?.getTime()).toBe(Date.UTC(2026, 10, 12, 7, 53, 9));
		expect(bulkTime('2026-11-12T07:53:09+01:00')?.getTime()).toBe(Date.UTC(2026, 10, 12, 6, 53, 9));
		expect(bulkTime('soon')).toBeNull();
	});

	describe('in a zone at UTC+1', () => {
		const tz = process.env['TZ'];
		beforeEach(() => { process.env['TZ'] = 'Europe/Zurich'; });
		afterEach(() => { if (tz === undefined) delete process.env['TZ']; else process.env['TZ'] = tz; });

		it('shows the engine\'s 07:53 UTC as 08:53, with the year where asked for', () => {
			expect(bulkWhen('2026-11-12 07:53:09', 'de', true)).toBe('12.11.2026, 08:53');
			expect(bulkWhen('2026-11-12 07:53:09', 'de', false)).toBe('12.11., 08:53');
			expect(bulkWhen('soon', 'de', true)).toBe('soon');
		});

		it('says when an undone run was taken back in the viewer\'s time', () => {
			const i18n: BulkI18n = { t: (k) => k, tf: (k, v) => `${k} ${v['date'] ?? ''} ${v['time'] ?? ''}` };
			expect(bulkUndoneText({ phase: 'undone', undone: 1, undoneBy: { runId: 'u1', at: '2026-11-12 07:53:09' } }, 'de', i18n))
				.toBe('bulk.undone.sentence_one 12.11.2026 08:53');
		});
	});

	it('keeps the page-by-page note only for a list that took more than one page, or an engine that does not say', () => {
		expect(bulkListReadPaged({ list: { state: 'done', pagesRead: 1 } })).toBe(false);
		expect(bulkListReadPaged({ list: { state: 'done', pagesRead: 2 } })).toBe(true);
		expect(bulkListReadPaged({ list: undefined })).toBe(true);
		expect(bulkListReadPaged({ list: null })).toBe(true);
	});
});

// A Shopify run writes descriptions, so the HTML check's refusals reach its owner. Each sentence is
// chosen by the list's form, the run's judge and who reads it (U-186).
describe('the sentences the page words by the list\'s form, the judge and the reader', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	// The English text is quoted either way: in single quotes, or in double ones where it holds an apostrophe.
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: (?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)") \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = m[2]!.replace(/\\'/g, "'"); en[m[1]!] = (m[3] ?? m[4]!).replace(/\\(['"])/g, '$1'); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from(de);
	const EN = from(en);
	const ctx = (o: Record<string, unknown> = {}) => ({ field: undefined, host: 'acme.myshopify.com', dataStore: false, listForm: 'shopify', ...o });

	it('words a comment by the list\'s form: a hidden HTML comment on Shopify, a new block on WooCommerce', () => {
		for (const listForm of ['shopify', 'shopify_filtered']) {
			expect(bulkInvalidText('comment_added', true, true, DE, ctx({ listForm }))).toBe('Der neue Text fügt einen versteckten Kommentar im HTML (<!-- … -->) hinzu oder ändert einen. lynox schreibt ihn nicht. Bitte lynox im Chat, den Lauf neu zu planen und dabei keine solchen Kommentare hinzuzufügen oder zu ändern.');
		}
		expect(bulkInvalidText('comment_added', false, true, DE, ctx({ listForm: 'woocommerce', host: 'shop.example.com' }))).toBe('Der neue Text legt in der Beschreibung einen neuen Block an, etwa einen neuen Absatz. lynox schreibt das in WooCommerce nicht, weil solche Blöcke beim Anzeigen eigenen Inhalt erzeugen können. Bitte lynox im Chat, den Lauf neu zu planen, und dabei nur die bestehenden Absätze zu ändern.');
	});

	it('words a new bracketed text on a WooCommerce run with both ways out, writing it by hand in WordPress under Products (U-697)', () => {
		const woo = ctx({ listForm: 'woocommerce', host: 'shop.example.com' });
		expect(bulkInvalidText('shortcode_added', false, true, DE, woo)).toBe('Der neue Text setzt etwas Neues in eckige Klammern, etwa [Neu]. Je nach installierten Plugins kann die Website das beim Anzeigen als Shortcode ausführen und an dieser Stelle etwas anderes zeigen. lynox schreibt diesen Text nicht. Bitte lynox im Chat, den Lauf neu zu planen und dabei keine eckigen Klammern hinzuzufügen. Willst du dort einen Shortcode, schreib den Text von Hand in WordPress unter Produkte.');
		expect(bulkInvalidText('shortcode_added', false, true, EN, woo)).toBe('The new text puts something new in square brackets, such as [New]. Depending on the plugins installed, the site may run it as a shortcode when the page is shown and show something else in its place. lynox does not write this text. Ask lynox in the chat to plan the run again without adding square brackets. If you want a shortcode there, write the text by hand in WordPress under Products.');
	});

	it('words a new bracketed text on a run without a WooCommerce list, a WordPress post or page among them, as written by hand in WordPress (U-697)', () => {
		for (const listForm of [null, undefined]) {
			const site = ctx({ listForm, host: 'blog.example.com' });
			expect(bulkInvalidText('shortcode_added', false, true, DE, site)).toBe('Der neue Text setzt etwas Neues in eckige Klammern, etwa [Neu]. Je nach installierten Plugins kann die Website das beim Anzeigen als Shortcode ausführen und an dieser Stelle etwas anderes zeigen. lynox schreibt diesen Text nicht. Bitte lynox im Chat, den Lauf neu zu planen und dabei keine eckigen Klammern hinzuzufügen. Willst du dort einen Shortcode, schreib den Text von Hand in WordPress.');
			expect(bulkInvalidText('shortcode_added', false, true, EN, site)).toBe('The new text puts something new in square brackets, such as [New]. Depending on the plugins installed, the site may run it as a shortcode when the page is shown and show something else in its place. lynox does not write this text. Ask lynox in the chat to plan the run again without adding square brackets. If you want a shortcode there, write the text by hand in WordPress.');
		}
	});

	it('words a value whose shortcodes nest past what lynox checks the same on Shopify and WooCommerce, asking to plan without that nesting', () => {
		for (const [shopify, listForm] of [[true, 'shopify'], [false, 'woocommerce']] as const) {
			const run = ctx({ listForm, host: shopify ? 'acme.myshopify.com' : 'shop.example.com' });
			expect(bulkInvalidText('shortcode_unreadable', shopify, true, DE, run)).toBe('Der neue Text verschachtelt so viele Shortcodes, dass lynox nicht prüfen kann, was die Website daraus macht. lynox schreibt ihn nicht. Bitte lynox im Chat, den Lauf ohne diese Verschachtelung neu zu planen.');
			expect(bulkInvalidText('shortcode_unreadable', shopify, true, EN, run)).toBe('The new text nests so many shortcodes that lynox cannot check what the website makes of them. lynox does not write it. Ask lynox in the chat to plan the run again without this nesting.');
		}
	});

	it('words a WooCommerce field lynox cannot read as stored, with or without a list, never as a code', () => {
		for (const listForm of ['woocommerce', null]) {
			const site = ctx({ listForm, host: 'shop.example.com' });
			expect(bulkInvalidText('shown_form_only', false, true, DE, site)).toBe('WooCommerce gibt dieses Feld nur so heraus, wie es auf der Seite erscheint, nicht so, wie es gespeichert ist. lynox könnte die Änderung darum nicht genau zurücknehmen und ändert dieses Ziel in einem Bulk-Lauf nicht. Bitte lynox im Chat, den Lauf ohne dieses Feld neu zu planen, oder ändere das Feld selbst in WordPress unter Produkte.');
			expect(bulkInvalidText('shown_form_only', false, true, EN, site)).toBe('WooCommerce only returns this field as the page shows it, not as it is stored. So lynox could not take the change back exactly, and a bulk run does not change this target. Ask lynox in the chat to plan the run again without this field, or change the field yourself in WordPress under Products.');
		}
	});

	it('words the HTML check\'s refusals on a WooCommerce run as on Shopify, without the code (U-539)', () => {
		const woo = ctx({ listForm: 'woocommerce', host: 'shop.example.com' });
		const sentences: Record<string, { de: string; en: string }> = {
			markup_not_allowed: { de: 'Der neue Text enthält Formatierung, die lynox nicht schreibt. Darum ändert lynox dieses Produkt nicht. Bitte lynox im Chat, den Lauf neu zu planen; die Formatierung fällt dann weg.', en: 'The new text contains formatting that lynox does not write, so lynox leaves this product unchanged. Ask lynox in the chat to plan the run again; the formatting is then left out.' },
			content_changed: { de: 'Der neue Text verändert Code, der in der bisherigen Beschreibung steht. lynox schreibt ihn nicht. Bitte lynox im Chat, den Lauf neu zu planen; das Modell lässt den Code dann unverändert.', en: 'The new text changes code that is in the current description. lynox does not write it. Ask lynox in the chat to plan the run again; the model then leaves the code unchanged.' },
			new_img: { de: 'Der neue Text fügt ein Bild ein, das vorher nicht drin war. lynox schreibt ihn nicht. Bitte lynox im Chat, den Lauf neu zu planen; das Modell lässt das Bild dann weg.', en: 'The new text adds an image that was not there before. lynox does not write it. Ask lynox in the chat to plan the run again; the model then leaves the image out.' },
		};
		const reasons: [string, string][] = [['element_not_allowed', 'markup_not_allowed'], ['attribute_not_allowed', 'markup_not_allowed'], ['content_changed', 'content_changed'], ['new_img', 'new_img']];
		for (const [reason, key] of reasons) {
			expect(bulkInvalidText(reason, false, true, DE, woo)).toBe(sentences[key]!.de);
			expect(bulkInvalidText(reason, false, true, EN, woo)).toBe(sentences[key]!.en);
			expect(bulkInvalidText(reason, false, true, DE, woo)).not.toContain(reason);
			// The same sentence as on Shopify.
			expect(bulkInvalidText(reason, false, true, DE, woo)).toBe(bulkInvalidText(reason, true, true, DE, ctx()));
			// A run of another form keeps the sentence with the code: these sentences name a product.
			expect(bulkInvalidText(reason, false, true, DE, ctx({ listForm: undefined, host: 'api.example.com' }))).toContain(reason);
		}
	});

	it('names a refused link\'s domain in both sentences and languages, and falls back to the sentence without it (U-311)', () => {
		const named = { de: 'Der neue Text verweist auf „fremd.example“, eine Domain, auf die dieses Produkt bisher nicht verweist: als Link, als Adresse allein auf einer Zeile oder in einem Shortcode, etwa für ein Video. Auch ein Dateiname wie „video.mp4“ in einem Shortcode zählt als Domain. Gibt es weitere solche Verweise, nennt lynox sie erst, wenn du den Lauf neu planen lässt. lynox schreibt den Text nicht. Bitte lynox im Chat, den Lauf ohne diesen Verweis neu zu planen. Gehört er so hinein, schreib den Text von Hand im Shopify-Admin.',
			en: 'The new text points to “fremd.example”, a domain this product did not point to before: in a link, as an address on a line of its own or in a shortcode, such as a video. A file name like “video.mp4” in a shortcode also counts as a domain. If there are more such references, lynox names them only once you have the run planned again. lynox does not write the text. Ask lynox in the chat to plan the run again without it. If it belongs there as it is, write the text by hand in the Shopify admin.' };
		const judgedNamed = { de: 'Der neue Text verweist auf „fremd.example“, eine Domain, auf die dieses Produkt bisher nicht verweist und die nicht unter den erlaubten Link-Domains des Laufs steht: als Link, als Adresse allein auf einer Zeile oder in einem Shortcode, etwa für ein Video. Auch ein Dateiname wie „video.mp4“ in einem Shortcode zählt als Domain. Gibt es weitere solche Verweise, nennt lynox sie erst, wenn du den Lauf neu planen lässt. lynox schreibt den Text nicht. Bitte lynox im Chat, den Lauf neu zu planen: ohne diesen Verweis, oder, wenn er so hineingehört, mit „fremd.example“ unter „Erlaubte Link-Domains“, die du beim Start der Beurteilung einträgst. Du kannst den Text auch von Hand schreiben im Shopify-Admin.',
			en: 'The new text points to “fremd.example”, a domain this product did not point to before and that is not among the run\'s allowed link domains: in a link, as an address on a line of its own or in a shortcode, such as a video. A file name like “video.mp4” in a shortcode also counts as a domain. If there are more such references, lynox names them only once you have the run planned again. lynox does not write the text. Ask lynox in the chat to plan the run again: without it, or, if it belongs there as it is, with “fremd.example” added under “Allowed link domains” when you start judging. You can also write the text by hand in the Shopify admin.' };
		const linkDomain = 'fremd.example';
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain }))).toBe(named.de);
		expect(bulkInvalidText('new_link_domain', true, true, EN, ctx({ linkDomain }))).toBe(named.en);
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain, startDomains: true }))).toBe(judgedNamed.de);
		expect(bulkInvalidText('new_link_domain', true, true, EN, ctx({ linkDomain, startDomains: true }))).toBe(judgedNamed.en);
		// Without a domain the engine may show: the released sentence that names none, without the hint on more.
		const unnamed = bulkInvalidText('new_link_domain', true, true, DE, ctx());
		expect(unnamed).toBe(de['bulk.invalid.new_link_domain']!.replace('{where}', 'im Shopify-Admin'));
		expect(unnamed).not.toContain('Gibt es weitere');
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain: '' }))).toBe(unnamed);
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ startDomains: true }))).toBe(de['bulk.invalid.new_link_domain']!.replace('{where}', 'im Shopify-Admin'));
	});

	it('cuts a long domain to 64 characters with „…“, and shows a direction override as text', () => {
		const sixtyFour = `${'a'.repeat(56)}.example`;
		expect(sixtyFour).toHaveLength(BULK_LINK_DOMAIN_SHOWN_MAX);
		expect(bulkLinkDomainShown(sixtyFour)).toBe(sixtyFour);
		const long = `${'b'.repeat(70)}.example`;
		const shown = bulkLinkDomainShown(long);
		expect(shown).toBe(`${'b'.repeat(63)}…`);
		expect([...shown]).toHaveLength(64);
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain: long }))).toContain(`„${'b'.repeat(63)}…“`);
		// The judged sentence asks to enter the domain: a cut one is not offered, the sentence names none.
		const longValid = `${'b'.repeat(40)}.${'c'.repeat(40)}.example`;
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain: longValid, startDomains: true }))).toBe(de['bulk.invalid.new_link_domain_judged']!.replace('{where}', 'im Shopify-Admin'));
		// Control: at 64 characters it is named in the judged sentence too.
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain: sixtyFour, startDomains: true }))).toContain(`„${sixtyFour}“ unter „Erlaubte Link-Domains“`);
		expect(bulkInvalidText('new_link_domain', true, true, DE, ctx({ linkDomain: 'a\u202eb.example' }))).not.toContain('\u202e');
	});

	it('words a cut-off or over-long description as one to change by hand, and names the owner to a mandate', () => {
		const mandate = bulkMandateI18n(DE);
		// U-101: where the products are managed, by the list's form.
		const cutOff = (where: string) => `Die Antwort des Modells für dieses Produkt war länger als erlaubt und wurde abgeschnitten. lynox schreibt hier nichts, die übrigen Produkte sind davon nicht betroffen. Bearbeite die Texte dieses Produkts bei Bedarf selbst ${where}.`;
		expect(bulkInvalidText('cut_off', true, true, DE, ctx({ judgesHtml: true }))).toBe(cutOff('im Shopify-Admin'));
		expect(bulkInvalidText('cut_off', false, true, DE, ctx({ judgesHtml: true, listForm: 'woocommerce', host: 'shop.example.com' }))).toBe(cutOff('in WordPress unter Produkte'));
		expect(bulkInvalidText('cut_off', false, true, DE, ctx({ judgesHtml: true, listForm: null, host: 'api.example.com' }))).toBe(cutOff('dort, wo du die Produkte verwaltest'));
		// In English, with English places.
		const cutOffEn = (where: string) => `The model's answer for this product was longer than allowed and was cut off. lynox writes nothing here; the other products are not affected. Edit this product's texts yourself ${where} if needed.`;
		expect(bulkInvalidText('cut_off', true, true, EN, ctx({ judgesHtml: true }))).toBe(cutOffEn('in the Shopify admin'));
		expect(bulkInvalidText('cut_off', false, true, EN, ctx({ judgesHtml: true, listForm: 'woocommerce', host: 'shop.example.com' }))).toBe(cutOffEn('in WordPress under Products'));
		// It names no act of the owner's: a mandate reads the same sentence.
		expect(bulkInvalidText('cut_off', true, true, mandate, ctx({ judgesHtml: true }))).toBe(cutOff('im Shopify-Admin'));
		// A run whose judge decides no description keeps the sentence that says to plan again.
		expect(bulkInvalidText('cut_off', true, true, DE, ctx({ judgesHtml: false }))).toBe(de['bulk.invalid.cut_off']);
		// U-186: one sentence per form, the whole product left out; the owner named to a mandate.
		const shop = 'Die neue Beschreibung dieses Produkts ist nach dem Aufbereiten für Shopify länger, als der Lauf erlaubt. lynox ändert dieses Produkt nicht. Ändere die Beschreibung bei Bedarf selbst in Shopify; die übrigen Produkte ';
		const woo = 'Die neue Beschreibung oder Kurzbeschreibung dieses Produkts ist nach dem Aufbereiten länger, als der Lauf erlaubt. lynox ändert dieses Produkt nicht. Ändere den Text bei Bedarf selbst in WordPress unter Produkte; die übrigen Produkte ';
		for (const listForm of ['shopify', 'shopify_filtered']) {
			expect(bulkInvalidText('html_too_long', true, true, DE, ctx({ judgesHtml: true, listForm }))).toBe(`${shop}kannst du trotzdem freigeben.`);
			expect(bulkInvalidText('html_too_long', true, true, mandate, ctx({ judgesHtml: true, listForm }))).toBe(`${shop}kann der Inhaber trotzdem freigeben.`);
		}
		const wooCtx = ctx({ judgesHtml: true, listForm: 'woocommerce', host: 'shop.example.com' });
		expect(bulkInvalidText('html_too_long', false, true, DE, wooCtx)).toBe(`${woo}kannst du trotzdem freigeben.`);
		expect(bulkInvalidText('html_too_long', false, true, mandate, wooCtx)).toBe(`${woo}kann der Inhaber trotzdem freigeben.`);
	});

	it('words the markup refusals on Shopify without the bracket of what it found', () => {
		for (const reason of ['element_not_allowed', 'attribute_not_allowed']) {
			expect(bulkInvalidText(reason, true, true, DE, ctx())).toBe('Der neue Text enthält Formatierung, die lynox nicht schreibt. Darum ändert lynox dieses Produkt nicht. Bitte lynox im Chat, den Lauf neu zu planen; die Formatierung fällt dann weg.');
		}
		for (const reason of ['content_changed', 'new_img', 'not_canonical']) expect(bulkInvalidText(reason, true, true, DE, ctx())).toBe(de[`bulk.invalid.${reason}`]);
		// The page's tags dropped by the fragment name where to remove them: the Shopify admin (U-103).
		expect(bulkInvalidText('markup_dropped_before', true, true, DE, ctx())).toContain('im Shopify-Admin');
	});

	it('gives a list too large the step its form allows: fewer products on Shopify, a part of the list elsewhere', () => {
		const halted = (listForm: string, targetSystem = 'http:acme.myshopify.com') => ({
			phase: 'planned' as BulkRunDetailData['phase'], haltKey: 'listTooLarge', targetSystem, costUsd: 0, costCapUsd: null, judge: null,
			listFirstPage: null, judgeServedBy: null, judgeOwnKey: false, listForm,
		});
		const cause = 'Die Liste ist länger oder grösser, als ein Massenlauf fassen kann. Dieser Lauf lässt sich nicht fortsetzen; lynox hat nichts geändert.';
		for (const form of ['shopify', 'shopify_filtered']) {
			expect(bulkHaltText(halted(form), true, DE, false)).toEqual({ cause, before: 'Bitte lynox im Chat, den Lauf für weniger Produkte neu zu planen, etwa nur für bestimmte Produkttypen oder Anbieter.' });
		}
		expect(bulkHaltText(halted('woocommerce', 'http:shop.example.com'), true, DE, false)).toEqual({ cause, before: 'Lässt sich die Liste bei ihrer Quelle in kleinere Teile aufteilen, bitte lynox im Chat, für einen Teil davon einen neuen Lauf zu planen.' });
		// Only a list too large reads the Shopify step: another halt of a Shopify list keeps its own.
		for (const haltKey of ['listNoProgress', 'listNotAList']) {
			const shop = bulkHaltText({ ...halted('shopify'), haltKey }, true, DE, false);
			expect(shop?.before ?? '').not.toContain('weniger Produkte');
			expect(shop).toEqual(bulkHaltText({ ...halted('woocommerce', 'http:shop.example.com'), haltKey }, true, DE, false));
		}
	});
});

// The value with a mark behind each hidden character the run adds in place.
describe('bulkHiddenSegments', () => {
	const i18n = { t: (k: string) => k, tf: (k: string, v: Record<string, string>) => `${k}:${Object.values(v).join('|')}` };
	const textOf = (s: ReturnType<typeof bulkHiddenSegments>): string => s.map((p) => ('text' in p ? p.text : '')).join('');

	it('marks every occurrence of a code point named, and none of one not named', () => {
		const s = bulkHiddenSegments('Ke\u200ctab\u200cha und Wa\u00adsser', [0x200c], i18n);
		expect(s.filter((p) => 'mark' in p)).toHaveLength(2);
		expect(s.filter((p) => 'mark' in p).every((p) => 'label' in p && p.label === 'bulk.hidden.label:bulk.hidden.kind.zwnj (U+200C)')).toBe(true);
	});

	it('marks an emoji behind its whole grapheme, joiners and selector included, once', () => {
		const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}';
		const s = bulkHiddenSegments(`Team ${family}!`, [0x200d], i18n);
		expect(s).toEqual([{ text: `Team ${family}` }, { mark: 'bulk.hidden.mark', label: 'bulk.hidden.label:bulk.hidden.kind.zwj (U+200D)', codePoints: [0x200d] }, { text: '!' }]);
	});

	it('gives no mark to a character the page shows as its code point already', () => {
		// A soft hyphen at the end is not between letters: hidden, shown as its code point.
		expect(bulkHiddenSegments('Wasser\u00ad', [0x00ad], i18n)).toEqual([{ text: 'Wasser⟨U+00AD⟩' }]);
	});

	it('marks a character reference in an HTML field behind it, and none in a plain one', () => {
		const s = bulkHiddenSegments('<p>Glas&shy;karaffe</p>', [0x00ad], i18n, true);
		expect(s).toEqual([{ text: '<p>Glas&shy;' }, { mark: 'bulk.hidden.mark', label: 'bulk.hidden.label:bulk.hidden.kind.soft_hyphen (U+00AD)', codePoints: [0x00ad] }, { text: 'karaffe</p>' }]);
		expect(bulkHiddenSegments('Glas&shy;karaffe', [0x00ad], i18n)).toEqual([{ text: 'Glas&shy;karaffe' }]);
		// Leading zeros in any number, as a browser reads them.
		// Built, not written out: eleven zeros after `#` read like a colour to the hex guard.
		const padded = `&#${'0'.repeat(11)}173;`;
		expect(bulkHiddenSegments(`<p>Wa${padded}sser</p>`, [0x00ad], i18n, true).filter((p) => 'mark' in p)).toHaveLength(1);
	});

	it('marks a value that is not text in the JSON the page shows', () => {
		const v = { note: 'Ke\u200ctab' };
		const s = bulkHiddenSegments(bulkRawText(v), [0x200c], i18n);
		expect(s.filter((p) => 'mark' in p)).toHaveLength(1);
		expect(textOf(s)).toBe(bulkValueText(v));
	});

	it('prints the typed text of a printed code point apart, as the value shows it, also beside a mark', () => {
		const open = String.fromCodePoint(0x27E8);
		const close = String.fromCodePoint(0x27E9);
		const v = `Wa\u00adsser ${open}U+202E${close}rof`;
		const s = bulkHiddenSegments(v, [0x00ad], i18n);
		expect(s.filter((p) => 'mark' in p)).toHaveLength(1);
		expect(textOf(s)).toBe(`Wa\u00adsser ${open}U+27E8${close}U+202E${close}rof`);
		expect(textOf(s)).toBe(bulkValueText(v));
	});

	// The mark is the page's: the segments' text is the value as the preview shows it, never more.
	it('keeps the value\'s text whole beside the marks', () => {
		for (const v of ['Glas\u00adkaraffe', '<p title="a\u00adb">Wa\u00adsser</p>', 'x ❤\ufe0f \u200b', 'Ketab\u200cha\u200e.', '']) {
			expect(textOf(bulkHiddenSegments(v, [0x00ad, 0x200c, 0x200e, 0xfe0f], i18n)), v).toBe(bulkValueText(v) === '' ? '' : bulkValueText(v));
		}
	});
});

describe('bulkUncheckedCountText', () => {
	const i18n = { t: (k: string) => k, tf: (k: string, v: Record<string, string>) => `${k}:${v['n'] ?? ''}` };
	it('names targets or products, one in the singular, and none at zero or unknown', () => {
		expect(bulkUncheckedCountText(3, false, i18n)).toBe('bulk.unchecked.count:3');
		expect(bulkUncheckedCountText(1, false, i18n)).toBe('bulk.unchecked.count_one:1');
		expect(bulkUncheckedCountText(3, true, i18n)).toBe('bulk.unchecked.count_products:3');
		expect(bulkUncheckedCountText(1, true, i18n)).toBe('bulk.unchecked.count_products_one:1');
		expect(bulkUncheckedCountText(0, true, i18n)).toBeNull();
		expect(bulkUncheckedCountText(undefined, true, i18n)).toBeNull();
	});
	it('reads a field as unchecked only where the engine named it', () => {
		expect(bulkHiddenUnchecked({ hiddenUnchecked: ['descriptionHtml'] }, 'descriptionHtml')).toBe(true);
		expect(bulkHiddenUnchecked({ hiddenUnchecked: ['descriptionHtml'] }, 'title')).toBe(false);
		expect(bulkHiddenUnchecked({}, 'descriptionHtml')).toBe(false);
	});
});

describe('bulkHiddenCountText', () => {
	const i18n = { t: (k: string) => k, tf: (k: string, v: Record<string, string>) => `${k}:${v['n'] ?? ''}` };
	it('names several targets, one in the singular, and none at zero or unknown', () => {
		expect(bulkHiddenCountText(4, false, i18n)).toBe('bulk.hidden.count:4');
		expect(bulkHiddenCountText(1, false, i18n)).toBe('bulk.hidden.count_one:1');
		expect(bulkHiddenCountText(0, false, i18n)).toBeNull();
		expect(bulkHiddenCountText(null, false, i18n)).toBeNull();
	});

	it('names products on Shopify, as every count beside it does', () => {
		expect(bulkHiddenCountText(4, true, i18n)).toBe('bulk.hidden.count_products:4');
		expect(bulkHiddenCountText(1, true, i18n)).toBe('bulk.hidden.count_products_one:1');
	});
});

describe('a run the owner discarded before approving it, as the list and the step chip name it', () => {
	const DISCARDED = 'the owner discarded this run before approving it';
	it('reads "discarded" without the halted suffix; another end before approval reads "aborted"', () => {
		expect(bulkPhaseKey({ phase: 'aborted', haltKey: 'discarded' })).toBe('bulk.phase.discarded');
		expect(bulkPhaseHasSuffix({ phase: 'aborted', haltKey: 'discarded', haltReason: DISCARDED })).toBe(false);
		// The twins: another end before approval, and a run that is not aborted.
		expect(bulkPhaseKey({ phase: 'aborted', haltKey: 'mandateEnded' })).toBe('bulk.phase.aborted');
		expect(bulkPhaseHasSuffix({ phase: 'aborted', haltKey: 'mandateEnded', haltReason: 'x' })).toBe(false);
		// A halted run that is not aborted carries the suffix.
		expect(bulkPhaseHasSuffix({ phase: 'writing', haltKey: 'mandateEnded', haltReason: 'x' })).toBe(true);
		expect(bulkPhaseKey({ phase: 'previewed', haltKey: null })).toBe('bulk.phase.previewed');
		expect(bulkPhaseHasSuffix({ phase: 'previewed', haltKey: null, haltReason: null })).toBe(false);
	});

	it('names the last step of a discarded run "discarded", not "done"', () => {
		expect(bulkStepLabelKey({ phase: 'aborted', haltKey: 'discarded' }, 'done')).toBe('bulk.phase.discarded');
		expect(bulkStepLabelKey({ phase: 'aborted', haltKey: 'superseded' }, 'done')).toBe('bulk.step.done');
		expect(bulkStepLabelKey({ phase: 'aborted', haltKey: 'discarded' }, 'approval')).toBe('bulk.step.approval');
	});
});

describe('bulkSentenceParts (U-333)', () => {
	it('splits a sentence at its slot and fills the other placeholders around it, in order', () => {
		expect(bulkSentenceParts('Open {target} and check “{field}” there.', 'field', { target: 'P 7' }))
			.toEqual([{ text: 'Open P 7 and check “' }, { slot: true }, { text: '” there.' }]);
	});

	it('keeps a slot at either end without an empty piece, and every slot of a sentence that names it twice', () => {
		expect(bulkSentenceParts('{field}: x {field}', 'field', {})).toEqual([{ slot: true }, { text: ': x ' }, { slot: true }]);
		expect(bulkSentenceParts('sent unchanged: {fields}', 'fields', {})).toEqual([{ text: 'sent unchanged: ' }, { slot: true }]);
	});

	it('does not open a second slot for a value that holds the slot\'s own text', () => {
		expect(bulkSentenceParts('{target} and {field}', 'field', { target: '{field}' }))
			.toEqual([{ text: '{field} and ' }, { slot: true }]);
	});
});

describe('bulkSecretInContextKey', () => {
	it('picks the sentence by where the field lives', () => {
		expect(bulkSecretInContextKey(true, false)).toBe('bulk.invalid.secret_in_context');
		expect(bulkSecretInContextKey(false, true)).toBe('bulk.invalid.secret_in_context_column');
		expect(bulkSecretInContextKey(false, false)).toBe('bulk.invalid.secret_in_context_field');
	});
});

describe('bulkFieldShapeText for an amount', () => {
	const words: BulkI18n = { t: (k) => k, tf: (k, v) => `${k}:${Object.values(v).join('|')}` };
	it('words a price kept as text as an amount, with the text\'s bounds, and only where it is one', () => {
		expect(bulkFieldShapeText({ type: 'string' }, words, 'de-CH', true)).toBe('bulk.shape.amount');
		expect(bulkFieldShapeText({ type: 'string', maxLength: 20 }, words, 'de-CH', true)).toBe('bulk.shape.amount_max:20');
		expect(bulkFieldShapeText({ type: 'string', minLength: 0, maxLength: 20 }, words, 'de-CH', true)).toBe('bulk.shape.amount_max:20');
		expect(bulkFieldShapeText({ type: 'string', minLength: 1, maxLength: 20 }, words, 'de-CH', true)).toBe('bulk.shape.amount_range:1|20');
		expect(bulkFieldShapeText({ type: 'string', minLength: 5, maxLength: 5 }, words, 'de-CH', true)).toBe('bulk.shape.amount_exact:5');
		// A choice stays a choice, a number a number.
		expect(bulkFieldShapeText({ type: 'string', enum: ['9.90'] }, words, 'de-CH', true)).toBe('bulk.shape.choice');
		expect(bulkFieldShapeText({ type: 'number' }, words, 'de-CH', true)).toBe('bulk.shape.number');
		// Not an amount: the text's words, as before.
		expect(bulkFieldShapeText({ type: 'string', maxLength: 20 }, words, 'de-CH')).toBe('bulk.shape.text_max:20');
	});
});

// A schema arrives as JSON, where -0 survives `JSON.parse`; the shape reads 0, as it did before
// numbers were formatted in the UI language. So does a negative value too small to show, while a
// negative bound keeps its sign.
describe('bulkFieldShapeText with a negative zero or a negative bound', () => {
	const words: BulkI18n = { t: (k) => k, tf: (k, v) => `${k}:${Object.values(v).join('|')}` };
	it('reads a schema\'s -0 as 0 in both UI languages', () => {
		const shape = JSON.parse('{"type":"integer","minimum":-0,"maximum":9}') as unknown;
		expect(Object.is((shape as { minimum: number }).minimum, -0)).toBe(true);
		expect(bulkFieldShapeText(shape, words, 'de-CH')).toBe('bulk.shape.integer_range:0|9');
		expect(bulkFieldShapeText(shape, words, 'en-GB')).toBe('bulk.shape.integer_range:0|9');
	});
	it('reads a negative value too small to show as 0, and keeps the sign of a negative bound', () => {
		expect(bulkFieldShapeText({ type: 'number', minimum: -1e-30, maximum: 1 }, words, 'de-CH')).toBe('bulk.shape.number_range:0|1');
		expect(bulkFieldShapeText({ type: 'number', minimum: -5, maximum: -0.5 }, words, 'en-GB')).toBe('bulk.shape.number_range:-5|-0.5');
	});
});

describe('bulkVisibleName', () => {
	it('shows a joiner, a soft hyphen and a direction mark between letters, which running text keeps', () => {
		expect(bulkVisibleName('pri\u200cce')).toBe('pri⟨U+200C⟩ce');
		expect(bulkVisibleName('pri\u00adce')).toBe('pri⟨U+00AD⟩ce');
		expect(bulkVisibleName('a\u200f-1')).toBe('a⟨U+200F⟩-1');
		expect(bulkVisibleName('price')).toBe('price');
	});
});

describe('bulkFieldNameParts', () => {
	it('cuts a field name after each dot and underscore, not after a hyphen, and keeps its text', () => {
		const name = 'meta.regular-price_net';
		expect(bulkFieldNameParts(name, same)).toEqual(['meta.', 'regular-price_', 'net']);
		expect(bulkFieldNameParts(name, same).join('')).toBe(name);
		expect(bulkFieldNameParts('a__b', same)).toEqual(['a_', '_', 'b']);
		expect(bulkFieldNameParts('a.', same)).toEqual(['a.']);
		expect(bulkFieldNameParts('price', same)).toEqual(['price']);
		// An accent after a dot or an underscore stays with it as one character; it never opens a part alone.
		expect(bulkFieldNameParts('a.\u0301b', same)).toEqual(['a.\u0301', 'b']);
		expect(bulkFieldNameParts('a_\u0301_b', same)).toEqual(['a_\u0301', '_', 'b']);
		expect(bulkFieldNameParts('', same)).toEqual(['']);
	});

	it('leaves a field name longer than the limit whole, and cuts one at the limit', () => {
		const at = '_'.repeat(BULK_KEY_PARTS_MAX);
		expect(bulkFieldNameParts(at, same)).toHaveLength(BULK_KEY_PARTS_MAX);
		expect(bulkFieldNameParts(`${at}_`, same)).toEqual([`${at}_`]);
	});

	it('measures the limit on the name as stored, and cuts its shown form (U-610)', () => {
		// Stored within the limit; shown, each zero-width space is an eight-character mark, past it.
		const name = `${'a'.repeat(BULK_KEY_PARTS_MAX - 41)}_${'\u200B'.repeat(40)}`;
		expect(name.length).toBe(BULK_KEY_PARTS_MAX);
		const parts = bulkFieldNameParts(name, bulkVisibleName);
		expect(parts).toEqual([`${'a'.repeat(BULK_KEY_PARTS_MAX - 41)}_`, '\u27E8U+200B\u27E9'.repeat(40)]);
		// Past the limit as stored: whole, and still shown.
		expect(bulkFieldNameParts(`${name}x`, bulkVisibleName)).toEqual([bulkVisibleName(`${name}x`)]);
	});
});

describe('bulkKeyParts', () => {
	it('measures the limit on the key as stored, and cuts its shown form (U-610)', () => {
		const show = (text: string): string => text.replace(/\u200B/g, '\u27E8U+200B\u27E9');
		const key = `${'a'.repeat(BULK_KEY_PARTS_MAX - 41)}-${'\u200B'.repeat(40)}`;
		expect(key.length).toBe(BULK_KEY_PARTS_MAX);
		expect(bulkKeyParts(key, show)).toEqual([`${'a'.repeat(BULK_KEY_PARTS_MAX - 41)}-`, '\u27E8U+200B\u27E9'.repeat(40)]);
		expect(bulkKeyParts(`${key}x`, show)).toEqual([show(`${key}x`)]);
	});

	it('cuts a key after each hyphen, dot and underscore and keeps its text', () => {
		const key = 'a-b.c_d';
		expect(bulkKeyParts(key, same)).toEqual(['a-', 'b.', 'c_', 'd']);
		expect(bulkKeyParts(key, same).join('')).toBe(key);
	});

	// A key from the source can be a megabyte of separators: one part each would put a node per
	// character on the page.
	it('leaves a key longer than the limit whole, and cuts one at the limit', () => {
		const at = '-'.repeat(BULK_KEY_PARTS_MAX);
		expect(bulkKeyParts(at, same)).toHaveLength(BULK_KEY_PARTS_MAX);
		const over = '-'.repeat(1_048_576);
		expect(bulkKeyParts(over, same)).toEqual([over]);
		expect(bulkKeyParts(`${at}-`, same)).toEqual([`${at}-`]);
	});
});

// A start refused because the run's rule came from a saved artifact that changed, is gone or
// cannot be read now, and the sentence under such a rule: the page words each itself, and names
// the artifact by the title it had at planning, a value an access can write.
describe('the sentences about a rule taken from a saved artifact', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const Q = String.raw`'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"`;
	const ENTRY = new RegExp(String.raw`^\s*'(bulk\.(?:rule_source\.[a-z_]+|(?:start|restart|approve)\.rule_from_artifact[a-z_]*))': \{ de: (?:${Q}), en: (?:${Q}) \},$`);
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = (m[2] ?? m[3])!; en[m[1]!] = (m[4] ?? m[5])!; }
	}

	it('picks a sentence for every code, named only where a title is there and the artifact can be read', () => {
		expect(BULK_RULE_SOURCE_CODES.map((c) => [bulkRuleSourceKey(c, true), bulkRuleSourceKey(c, false)])).toEqual([
			['bulk.rule_source.changed_titled', 'bulk.rule_source.changed'],
			['bulk.rule_source.gone_titled', 'bulk.rule_source.gone'],
			['bulk.rule_source.unreadable', 'bulk.rule_source.unreadable'],
		]);
		expect(bulkRuleSourceKey('checksum', true)).toBeNull();
		expect(bulkRuleSourceKey(undefined, false)).toBeNull();
		expect([bulkRuleFromArtifactKey('start', true), bulkRuleFromArtifactKey('restart', false), bulkRuleFromArtifactKey('approve', false)])
			.toEqual(['bulk.start.rule_from_artifact', 'bulk.restart.rule_from_artifact_untitled', 'bulk.approve.rule_from_artifact_untitled']);
	});

	// After the start the artifact may have changed or gone: where judging goes on and at the approval
	// the sentence says the rule was taken when the run was planned, with no pointer to Artifacts (U-461).
	it('says at a restart and at the approval that the rule was taken when the run was planned, word for word', () => {
		const fr = 'Prüf, ob sie sagt, was du willst, bevor du die Beurteilung fortsetzt.';
		const fe = 'Check that it says what you want before you continue judging.';
		const ar = 'Prüf, ob sie sagt, was du willst, bevor du freigibst.';
		const ae = 'Check that it says what you want before you approve.';
		expect([de['bulk.restart.rule_from_artifact'], en['bulk.restart.rule_from_artifact']]).toEqual([`Diese Regel wurde beim Planen wörtlich aus {title} übernommen. ${fr}`, `This rule was taken word for word from {title} when the run was planned. ${fe}`]);
		expect([de['bulk.restart.rule_from_artifact_untitled'], en['bulk.restart.rule_from_artifact_untitled']]).toEqual([`Diese Regel wurde beim Planen wörtlich aus einem gespeicherten Artefakt übernommen. ${fr}`, `This rule was taken word for word from a saved artifact when the run was planned. ${fe}`]);
		expect([de['bulk.approve.rule_from_artifact'], en['bulk.approve.rule_from_artifact']]).toEqual([`Diese Regel wurde beim Planen wörtlich aus {title} übernommen. ${ar}`, `This rule was taken word for word from {title} when the run was planned. ${ae}`]);
		expect([de['bulk.approve.rule_from_artifact_untitled'], en['bulk.approve.rule_from_artifact_untitled']]).toEqual([`Diese Regel wurde beim Planen wörtlich aus einem gespeicherten Artefakt übernommen. ${ar}`, `This rule was taken word for word from a saved artifact when the run was planned. ${ae}`]);
	});

	it('takes a title only when it is text with more than spaces', () => {
		expect([bulkArtifactTitle('Regeln'), bulkArtifactTitle(''), bulkArtifactTitle('  \n'), bulkArtifactTitle(undefined), bulkArtifactTitle(null), bulkArtifactTitle(7)])
			.toEqual(['Regeln', null, null, null, null, null]);
	});

	it('has each sentence in both languages; a named one has its title slot and no quote marks of its own around it', () => {
		const keys = [...BULK_RULE_SOURCE_CODES.flatMap((c) => [bulkRuleSourceKey(c, true)!, bulkRuleSourceKey(c, false)!]),
			...(['start', 'restart', 'approve'] as const).flatMap((s) => [bulkRuleFromArtifactKey(s, true), bulkRuleFromArtifactKey(s, false)])];
		for (const key of new Set(keys)) {
			for (const table of [de, en]) {
				expect(table[key], key).toBeDefined();
				expect(table[key]!.includes('{title}'), key).toBe(key.endsWith('_titled') || key.endsWith('.rule_from_artifact'));
				expect(table[key], key).not.toMatch(/[„“”"»«]\{title\}|\{title\}[„“”"»«]/);
			}
		}
	});
});

// An answer the rule refused names the field and the rule it broke: read from the i18n
// source, both languages, word for word; never a value, which the engine does not keep.
describe('the sentence for an answer the rule refused', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = m[2]!.replace(/\\'/g, "'"); en[m[1]!] = m[3]!.replace(/\\'/g, "'"); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from({ ...de, 'bulk.field.shopify.seo_title': 'SEO-Titel' });
	const EN = from({ ...en, 'bulk.field.shopify.seo_title': 'SEO title' });
	const host = 'acme.myshopify.com';
	const seo = { field: 'seo_title', kind: 'maxLength', limit: 60 };
	const ctx = (refusal: unknown, dataStore = false) => ({ field: undefined, host, dataStore, refusal: refusal as never });

	it('names the field and the limit on a Shopify run, in German and English', () => {
		expect(bulkInvalidText('verdict_invalid', true, true, DE, ctx(seo))).toBe(
			'Das Modell hat für dieses Produkt keine verwertbare Antwort gegeben. Feld SEO-Titel: Der Text ist länger als 60 Zeichen. lynox schreibt nichts. Bitte lynox im Chat, den Lauf neu zu planen; hilft das nicht, pass die Regel für dieses Feld an.',
		);
		expect(bulkInvalidText('verdict_invalid', true, true, EN, ctx(seo))).toBe(
			'The model gave no usable answer for this product. Field SEO title: the text is longer than 60 characters. lynox writes nothing. Ask lynox in the chat to plan the run again; if that does not help, change the rule for this field.',
		);
	});

	it('names the field by the rule on any other run', () => {
		expect(bulkInvalidText('verdict_invalid', false, true, DE, { ...ctx({ field: 'summary', kind: 'minLength', limit: 3 }, true), host: null })).toBe(
			'Das Modell hat für dieses Ziel keine verwertbare Antwort gegeben. Feld summary: Der Text ist kürzer als 3 Zeichen. lynox schreibt nichts. Bitte lynox im Chat, den Lauf neu zu planen; hilft das nicht, pass die Regel für dieses Feld an.',
		);
		expect(bulkInvalidText('verdict_invalid', false, true, EN, { ...ctx({ field: 'summary', kind: 'minLength', limit: 3 }, true), host: null })).toBe(
			'The model gave no usable answer for this target. Field summary: the text is shorter than 3 characters. lynox writes nothing. Ask lynox in the chat to plan the run again; if that does not help, change the rule for this field.',
		);
	});

	it('has a sentence for every rule kind in both languages', () => {
		for (const kind of BULK_REFUSAL_KINDS) {
			expect(de[`bulk.invalid.refusal.${kind}`], kind).toBeDefined();
			expect(en[`bulk.invalid.refusal.${kind}`], kind).toBeDefined();
			expect(bulkRefusalText({ field: 'title', kind, limit: 2 }, false, null, EN), kind).not.toContain('bulk.invalid');
		}
	});

	it('words each rule kind as agreed, in German and English', () => {
		const agreed: Record<string, [string, string]> = {
			maxLength: ['Der Text ist länger als 2 Zeichen', 'the text is longer than 2 characters'],
			minLength: ['Der Text ist kürzer als 2 Zeichen', 'the text is shorter than 2 characters'],
			maximum: ['Der Wert ist grösser als 2', 'the value is greater than 2'],
			minimum: ['Der Wert ist kleiner als 2', 'the value is less than 2'],
			maxItems: ['Die Liste hat mehr als 2 Einträge', 'the list has more than 2 entries'],
			enum: ['Der Wert gehört nicht zu den erlaubten Werten', 'the value is not one of the allowed values'],
			pattern: ['Der Wert hat nicht die verlangte Form', 'the value is not in the required form'],
			type: ['Der Wert hat den falschen Typ', 'the value has the wrong type'],
			required: ['Das Feld fehlt', 'the field is missing'],
		};
		expect(Object.keys(agreed).sort()).toEqual([...BULK_REFUSAL_KINDS].sort());
		for (const [kind, [deRule, enRule]] of Object.entries(agreed)) {
			expect(bulkRefusalSentence({ field: 'title', kind: kind as never, limit: 2 }, false, DE)?.rule, kind).toBe(deRule);
			expect(bulkRefusalSentence({ field: 'title', kind: kind as never, limit: 2 }, false, EN)?.rule, kind).toBe(enRule);
		}
	});

	it('reads the sentence without a field where none was kept, the kind is unknown or a bound is missing', () => {
		const plain = bulkInvalidText('verdict_invalid', true, true, DE);
		expect(plain).toBe(de['bulk.invalid.verdict_invalid']);
		expect(bulkInvalidText('verdict_invalid', true, true, DE, ctx(undefined))).toBe(plain);
		expect(bulkInvalidText('verdict_invalid', true, true, DE, ctx({ field: 'seo_title', kind: 'shout' }))).toBe(plain);
		expect(bulkInvalidText('verdict_invalid', true, true, DE, ctx({ field: 'seo_title', kind: 'maxLength' }))).toBe(plain);
	});

	it('words a target on any other run by its kept field, else by the agreed sentence, never by its code', () => {
		const deTarget = 'Das Modell hat für dieses Ziel keine verwertbare Antwort gegeben. lynox schreibt nichts. Bitte lynox im Chat, den Lauf neu zu planen; hilft das nicht, formulier die Regel genauer.';
		const enTarget = 'The model gave no usable answer for this target. lynox writes nothing. Ask lynox in the chat to plan the run again; if that does not help, state the rule more precisely.';
		const other = { ...ctx(undefined), host: null };
		for (const [i18n, sentence] of [[DE, deTarget], [EN, enTarget]] as const) {
			// No context, no detail, an unknown kind, a bounded kind without its bound; a data-store run too.
			expect(bulkInvalidText('verdict_invalid', false, true, i18n)).toBe(sentence);
			expect(bulkInvalidText('verdict_invalid', false, false, i18n, other)).toBe(sentence);
			expect(bulkInvalidText('verdict_invalid', false, true, i18n, { ...other, refusal: { field: 'summary', kind: 'shout' } })).toBe(sentence);
			expect(bulkInvalidText('verdict_invalid', false, true, i18n, { ...other, refusal: { field: 'summary', kind: 'maxLength' } })).toBe(sentence);
			expect(bulkInvalidText('verdict_invalid', false, true, i18n, { ...ctx(undefined, true), host: null })).toBe(sentence);
		}
		expect(bulkInvalidText('verdict_invalid', false, true, DE)).not.toContain('Grund:');
		expect(bulkInvalidText('verdict_invalid', false, true, EN)).not.toContain('reason:');
		// A kept field still names the field and the rule there, ahead of the sentence without one.
		const kept = { ...other, refusal: { field: 'summary', kind: 'minLength', limit: 3 } };
		expect(bulkInvalidText('verdict_invalid', false, true, DE, kept)).toBe(
			'Das Modell hat für dieses Ziel keine verwertbare Antwort gegeben. Feld summary: Der Text ist kürzer als 3 Zeichen. lynox schreibt nichts. Bitte lynox im Chat, den Lauf neu zu planen; hilft das nicht, pass die Regel für dieses Feld an.',
		);
		// A Shopify run keeps its own sentence about the product.
		expect(bulkInvalidText('verdict_invalid', true, true, EN)).toBe(en['bulk.invalid.verdict_invalid']);
	});
});

// The step that decides each target's values has one name: „Beurteilung“ / "judging" (U-339).
// „Urteil“ stays for the result of one target. A sweep over every bulk sentence, so a sentence
// that arrives later with another word for the step fails here, not in a review.
describe('every bulk sentence names the judging step with one word', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const Q = String.raw`'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"`;
	// Some keys are aligned with more than one space before their brace.
	const ENTRY = new RegExp(String.raw`^\s*'(bulk\.[^']+)':\s+\{ de: (?:${Q}), en: (?:${Q}) \},$`);
	const KEY = /^\s*'(bulk\.[^']+)':\s+\{/;
	const read = (lines: readonly string[]): Record<string, { de: string; en: string }> => {
		const out: Record<string, { de: string; en: string }> = {};
		for (const l of lines) {
			const m = ENTRY.exec(l);
			if (m) out[m[1]!] = { de: (m[2] ?? m[3])!, en: (m[4] ?? m[5])! };
		}
		return out;
	};
	const sentences = read(source.split('\n'));
	// „urteilt“ only as a word of its own, so „beurteilt“ passes; „bewertet“ in any case.
	const banned = (s: { de: string; en: string }): string[] => [
		...(/(?<!\p{L})urteilt/u.test(s.de) ? ['urteilt'] : []),
		...(/(?<!\p{L})[Bb]ewertet/u.test(s.de) ? ['bewertet'] : []),
		...(/the judging/.test(s.en) ? ['the judging'] : []),
	];

	it('reads every bulk sentence of the table, one line each, as many as a plain count of the keys finds', () => {
		const lines = source.split('\n');
		const keys = lines.flatMap((l) => KEY.exec(l)?.[1] ?? []);
		// A count that knows nothing of the format: every line that starts with a bulk key.
		const counted = lines.filter((l) => /^\s*'bulk\./.test(l)).length;
		expect(keys.length).toBeGreaterThan(500);
		expect(keys.length).toBe(counted);
		expect(Object.keys(sentences).length).toBe(counted);
		expect(Object.keys(sentences).sort()).toEqual([...new Set(keys)].sort());
	});

	it('reads an aligned line and one in double quotes with an escape', () => {
		expect(read([
			"\t'bulk.x.aligned':        { de: 'ausgerichtet', en: 'aligned' },",
			`\t'bulk.x.quoted': { de: "Er sagt \\"nein\\" und es\\'s", en: "it\\'s" },`,
		])).toEqual({
			'bulk.x.aligned': { de: 'ausgerichtet', en: 'aligned' },
			'bulk.x.quoted': { de: 'Er sagt \\"nein\\" und es\\\'s', en: "it\\'s" },
		});
	});

	it('says neither „urteilt“ nor „bewertet“ in German, nor "the judging" in English, in any bulk sentence', () => {
		expect(Object.entries(sentences).flatMap(([k, s]) => banned(s).map((w) => `${k}: ${w}`))).toEqual([]);
	});

	it('catches each word it bans, and lets „beurteilt“ and „Urteil“ pass', () => {
		expect(banned({ de: 'lynox urteilt …', en: '' })).toEqual(['urteilt']);
		expect(banned({ de: 'Bewertet wurde nichts.', en: '' })).toEqual(['bewertet']);
		expect(banned({ de: 'nichts bewertet', en: '' })).toEqual(['bewertet']);
		expect(banned({ de: '', en: 'before you start the judging.' })).toEqual(['the judging']);
		expect(banned({ de: 'lynox beurteilt die Ziele … das Urteil steht', en: 'start judging' })).toEqual([]);
	});

	it('words the sentences bound for the working line, an unreadable rule and a missing model', () => {
		expect(sentences['bulk.working.judge']!.de).toBe('lynox beurteilt die Ziele … {k} von {n}');
		expect(sentences['bulk.working.judge_open']!.de).toBe('lynox beurteilt die Ziele …');
		expect(sentences['bulk.rule_source.unreadable']!.de).toContain(' Beurteilt wurde nichts. ');
		expect(sentences['bulk.start.no_judge_model']!.en).toMatch(/^No AI model is available right now to judge the targets of this run, so it cannot be started\. /);
	});
});

describe('a host slot and the mark after it', () => {
	it('carries a mark of up to two characters after a space with the slot, and leaves a longer word as text', () => {
		const host = 'shop-a.example.com';
		expect(bulkHostGlued(`reads at ${host} …`, host)).toEqual([{ text: 'reads at ' }, { slot: true, tail: '…' }]);
		expect(bulkHostGlued(`at ${host} ?! then`, host)).toEqual([{ text: 'at ' }, { slot: true, tail: '?!' }, { text: ' then' }]);
		expect(bulkHostGlued(`at ${host} and more`, host)).toEqual([{ text: 'at ' }, { slot: true, tail: '' }, { text: ' and more' }]);
		expect(bulkHostGlued(`at ${host}`, host)).toEqual([{ text: 'at ' }, { slot: true, tail: '' }]);
		expect(bulkHostGlued(`at ${host} …`, null)).toEqual([{ text: `at ${host} …` }]);
		// A mark right after the host, with no space, stays text.
		expect(bulkHostGlued(`at ${host}. …`, host)).toEqual([{ text: 'at ' }, { slot: true, tail: '' }, { text: '. …' }]);
		// Each slot takes its own mark, a second one too.
		expect(bulkHostGlued(`${host} … and ${host} …`, host)).toEqual([{ slot: true, tail: '…' }, { text: ' and ' }, { slot: true, tail: '…' }]);
		// A character outside the basic plane counts as one: two of them are a mark, three are a word.
		expect(bulkHostGlued(`at ${host} 🙂🙂 next`, host)).toEqual([{ text: 'at ' }, { slot: true, tail: '🙂🙂' }, { text: ' next' }]);
		expect(bulkHostGlued(`at ${host} 🙂🙂🙂 next`, host)).toEqual([{ text: 'at ' }, { slot: true, tail: '' }, { text: ' 🙂🙂🙂 next' }]);
	});
});

// U-580: behind a line that counts some hosts, the list of all of them, each group the rarest first.
describe('the list of every host behind a spread line', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: (?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)") \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		if (m) { de[m[1]!] = m[2]!.replace(/\\'/g, "'"); en[m[1]!] = (m[3] ?? m[4]!).replace(/\\(['"])/g, '$1'); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from(de);
	const EN = from(en);
	const outliers = (spread: NonNullable<Parameters<typeof bulkOutlierSpreadAll>[0]>['spread']) => ({ decided: 100, measured: true, flagged: [], spread });

	it('groups the hosts that mark a row before the others, each the rarest first, with how many verdicts add each', () => {
		const hosts = [...Array.from({ length: 21 }, (_, i) => `m${String(i).padStart(2, '0')}.example`), 'oft.example', 'mittel.example', 'selten.example'];
		const hostCounts = [...Array.from({ length: 20 }, () => 2), 1, 30, 9, 4];
		const [all] = bulkOutlierSpreadAll(outliers([{ kind: 'link', count: 100, hosts, marked: 21, hostCounts }]), DE, ['link']);
		expect(all!.show).toBe('Alle 24 Hosts zeigen');
		expect(all!.hide).toBe('Hosts ausblenden');
		expect(all!.groups.map((g) => g.title)).toEqual(['Aus markierten Beurteilungen (21)', 'Weitere (3)']);
		// The one host a single verdict adds stands first in its group, ahead of the twenty added twice.
		expect(all!.groups[0]!.hosts[0]).toEqual({ host: 'm20.example', count: '· in 1 Beurteilung' });
		expect(all!.groups[0]!.hosts[1]).toEqual({ host: 'm00.example', count: '· in 2 Beurteilungen' });
		expect(all!.groups[1]!.hosts).toEqual([
			{ host: 'selten.example', count: '· in 4 Beurteilungen' }, { host: 'mittel.example', count: '· in 9 Beurteilungen' }, { host: 'oft.example', count: '· in 30 Beurteilungen' },
		]);
	});

	it('words an address line with domains, in English as well, and leaves out an empty group', () => {
		const hosts = Array.from({ length: 7 }, (_, i) => `d${String(i)}.example`);
		const [all] = bulkOutlierSpreadAll(outliers([{ kind: 'email', count: 30, hosts, marked: 0, hostCounts: [7, 6, 5, 4, 3, 2, 1] }]), EN, ['email']);
		expect(all!.show).toBe('Show all 7 domains');
		expect(all!.hide).toBe('Hide domains');
		expect(all!.groups.map((g) => g.title)).toEqual(['Others (7)']);
		expect(all!.groups[0]!.hosts[0]).toEqual({ host: 'd6.example', count: '· in 1 verdict' });
		expect(all!.groups[0]!.hosts[6]).toEqual({ host: 'd0.example', count: '· in 7 verdicts' });
		expect(bulkOutlierSpreadAll(outliers([{ kind: 'email', count: 30, hosts, marked: 0, hostCounts: [7, 6, 5, 4, 3, 2, 1] }]), DE)[0]!.show).toBe('Alle 7 Domains zeigen');
	});

	it('offers the next hosts of a group past those the engine sent under a button that names how many, for links and for domains', () => {
		expect(BULK_SPREAD_ALL_FIRST).toBe(200);
		// The page the view fetches is the one the engine sends: a button names what one click shows.
		expect(SPREAD_PAGE).toBe(BULK_SPREAD_ALL_FIRST);
		const hostsOf = (n: number, p = 'h'): string[] => Array.from({ length: n }, (_, i) => `${p}${String(i).padStart(4, '0')}.example`);
		// As the engine sends a line: at most 200 of each group, and how many each holds.
		const line = (kind: 'link' | 'email', marked: number, others: number) => {
			const m = Math.min(marked, 200);
			const first = hostsOf(Math.min(others, 200), 'o');
			return {
				kind, count: 999, hosts: [...hostsOf(m), ...first.slice(0, 20)], marked: m, hostCounts: [...hostsOf(m), ...first.slice(0, 20)].map(() => 1),
				markedTotal: marked, othersTotal: others, othersFirst: { hosts: first, counts: first.map(() => 1) },
			};
		};
		const [a] = bulkOutlierSpreadAll(outliers([line('link', 203, 201)]), DE, ['link']);
		expect(a!.show).toBe('Alle 404 Hosts zeigen');
		expect(a!.groups.map((g) => g.more)).toEqual(['Weitere 3 Hosts zeigen', '1 weiteren Host zeigen']);
		// Each group shows what it holds so far, and its button fetches from there on.
		expect(a!.groups.map((g) => [g.group, g.hosts.length, g.offset])).toEqual([['marked', 200, 200], ['others', 200, 200]]);
		expect(bulkOutlierSpreadAll(outliers([line('link', 203, 201)]), EN, ['link'])[0]!.groups.map((g) => g.more)).toEqual(['Show 3 more hosts', 'Show 1 more host']);
		expect(bulkOutlierSpreadAll(outliers([line('email', 202, 201)]), DE, ['email'])[0]!.groups.map((g) => g.more)).toEqual(['Weitere 2 Domains zeigen', '1 weitere Domain zeigen']);
		expect(bulkOutlierSpreadAll(outliers([line('email', 202, 201)]), EN, ['email'])[0]!.groups.map((g) => g.more)).toEqual(['Show 2 more domains', 'Show 1 more domain']);
		// A group past two pages offers the next 200, not the whole rest.
		expect(bulkOutlierSpreadAll(outliers([line('link', 650, 0)]), DE, ['link'])[0]!.groups.map((g) => g.more)).toEqual(['Weitere 200 Hosts zeigen']);
		// Exactly 200 needs no button.
		expect(bulkOutlierSpreadAll(outliers([line('link', 200, 6)]), DE, ['link'])[0]!.groups.map((g) => g.more)).toEqual([null, null]);
	});

	it('shows a fetched page after the hosts the engine sent, and the button once the group is whole no more', () => {
		const hostsOf = (n: number, p: string): string[] => Array.from({ length: n }, (_, i) => `${p}${String(i).padStart(4, '0')}.example`);
		const marked = hostsOf(200, 'm');
		const line = { kind: 'link' as const, count: 999, hosts: marked, marked: 200, hostCounts: marked.map(() => 1), markedTotal: 203, othersTotal: 0, othersFirst: { hosts: [], counts: [] } };
		const rest = { hosts: ['late1.example', 'late2.example', 'late3.example'], counts: [1, 1, 2] };
		const [a] = bulkOutlierSpreadAll(outliers([line]), DE, ['link'], { 'link:marked': rest });
		const g = a!.groups[0]!;
		expect(g.hosts.slice(-3).map((h) => [h.host, h.count])).toEqual([['late1.example', '· in 1 Beurteilung'], ['late2.example', '· in 1 Beurteilung'], ['late3.example', '· in 2 Beurteilungen']]);
		expect([g.hosts.length, g.offset, g.more]).toEqual([203, 203, null]);
		// A page fetched for another kind or group is not shown here.
		expect(bulkOutlierSpreadAll(outliers([line]), DE, ['link'], { 'email:marked': rest, 'link:others': rest })[0]!.groups[0]!.hosts).toHaveLength(200);
	});

	it('counts the hosts a line leaves out from the size of each group, not from the hosts the engine sent', () => {
		const hostsOf = (n: number, p: string): string[] => Array.from({ length: n }, (_, i) => `${p}${String(i)}.example`);
		const sent = [...hostsOf(200, 'm'), ...hostsOf(20, 'o')];
		const parts = bulkOutlierSpreadParts(outliers([{ kind: 'link', count: 999, hosts: sent, marked: 200, hostCounts: sent.map(() => 1), markedTotal: 5000, othersTotal: 900 }]), DE);
		const text = parts[0]!.map((p) => ('host' in p ? p.host + p.after : p.text)).join('');
		expect(text).toContain('895');
		expect(text).toContain('4980');
	});

	it('builds the groups only for a line that is open, and offers the button for a closed one', () => {
		const hosts = Array.from({ length: 7 }, (_, i) => `d${String(i)}.example`);
		const line = { kind: 'link' as const, count: 30, hosts, marked: 0, hostCounts: [7, 6, 5, 4, 3, 2, 1] };
		expect(bulkOutlierSpreadAll(outliers([line]), DE)).toEqual([{ show: 'Alle 7 Hosts zeigen', hide: 'Hosts ausblenden', groups: [] }]);
		expect(bulkOutlierSpreadAll(outliers([line]), DE, ['email'])[0]!.groups).toEqual([]);
		expect(bulkOutlierSpreadAll(outliers([line]), DE, ['link'])[0]!.groups).toHaveLength(1);
	});

	it('offers no list for a line that names every host, has none, or comes without the counts', () => {
		const five = Array.from({ length: 5 }, (_, i) => `h${String(i)}.example`);
		const twenty = Array.from({ length: 20 }, (_, i) => `x${String(i)}.example`);
		expect(bulkOutlierSpreadAll(outliers([
			{ kind: 'link', count: 9, hosts: five, marked: 0, hostCounts: [1, 1, 1, 1, 1] },
			{ kind: 'link', count: 40, hosts: [...twenty, ...five], marked: 20, hostCounts: [...twenty, ...five].map(() => 1) },
			{ kind: 'phone', count: 40, hosts: [] },
			{ kind: 'link', count: 40, hosts: [], marked: 0, hostCounts: [] },
			{ kind: 'link', count: 40, hosts: [...twenty, 'y.example'], marked: 21 },
			{ kind: 'link', count: 40, hosts: [...twenty, 'y.example'], marked: 21, hostCounts: [1] },
		]), DE)).toEqual([null, null, null, null, null, null]);
		// One more of either kind than the line names, and the list is offered.
		expect(bulkOutlierSpreadAll(outliers([{ kind: 'link', count: 9, hosts: [...five, 'z.example'], marked: 0, hostCounts: [1, 1, 1, 1, 1, 1] }]), DE)[0]).not.toBeNull();
		expect(bulkOutlierSpreadAll(null, DE)).toEqual([]);
	});

	it('shows a hidden character in a host', () => {
		const hosts = [...Array.from({ length: 6 }, (_, i) => `h${String(i)}.example`), 'x\u200bshop.example'];
		const [all] = bulkOutlierSpreadAll(outliers([{ kind: 'link', count: 9, hosts, marked: 0, hostCounts: [1, 1, 1, 1, 1, 1, 1] }]), DE, ['link']);
		expect(all!.groups[0]!.hosts.map((h) => h.host)).toContain('x\u27e8U+200B\u27e9shop.example');
	});
});

describe('bulkFieldSourceCheck — how the start view says a judged field is checked', () => {
	const num = { type: 'number' };
	const int = { type: 'integer' };
	const str = { type: 'string', maxLength: 40 };
	it('marks a literal field literal, every other number field unchecked, and every other field of that rule free', () => {
		const rule = { literal: ['material'] };
		expect(bulkFieldSourceCheck(rule, 'material', str)).toBe('literal');
		expect(bulkFieldSourceCheck(rule, 'title', str)).toBe('free');
		expect(bulkFieldSourceCheck(rule, 'weight', num)).toBe('unchecked');
		expect(bulkFieldSourceCheck(rule, 'price', num)).toBe('unchecked');
		expect(bulkFieldSourceCheck(rule, 'count', int)).toBe('unchecked');
	});
	it('marks a number field of a rule without literal fields unchecked, and says nothing of its text fields', () => {
		const rule = {};
		expect(bulkFieldSourceCheck(rule, 'weight', num)).toBe('unchecked');
		expect(bulkFieldSourceCheck(rule, 'count', int)).toBe('unchecked');
		expect(bulkFieldSourceCheck(rule, 'title', str)).toBeNull();
		expect(bulkFieldSourceCheck(rule, 'odd', null)).toBeNull();
	});
});

describe('the line over a list whose sample is due, and the row where the sample ends', () => {
	const t: BulkI18n = { t: (k) => `<${k}>`, tf: (k, vars) => `${k}${JSON.stringify(vars)}` };
	const marks = (...seqs: number[]) => ({ decided: 40, measured: true, spread: [], flagged: seqs.map((seq) => ({ seq, reasons: ['changed_fields' as const] })) });
	const sample = (seqs: number[]) => ({ seqs, seen: 0, total: seqs.length });

	// Every phase and halt the engine serves a sample in, and the cases of the split (U-591).
	const ROWS: [string, string, ReturnType<typeof sample> | null, ReturnType<typeof marks>, string | null][] = [
		['previewed, marked and drawn', 'previewed', sample([1, 2, 3, 4]), marks(1, 2), 'bulk.sample.lead{"m":"4","k":"2","s":"2"}'],
		['previewed, a mark outside the sample not counted', 'previewed', sample([1, 2, 3, 4]), marks(1, 2, 9), 'bulk.sample.lead{"m":"4","k":"2","s":"2"}'],
		['previewed, one marked', 'previewed', sample([1, 2, 3]), marks(1), 'bulk.sample.lead_one{"m":"3","s":"2"}'],
		['previewed, one drawn', 'previewed', sample([1, 2, 3]), marks(1, 2), 'bulk.sample.lead_one_drawn{"m":"3","k":"2"}'],
		['previewed, one of each', 'previewed', sample([1, 2]), marks(1), 'bulk.sample.lead_one_one{"m":"2","s":"1"}'],
		['previewed, none marked (k=0)', 'previewed', sample([1, 2]), marks(), 'bulk.sample.lead_none{"m":"2"}'],
		['previewed, every row marked (s=0)', 'previewed', sample([1, 2]), marks(1, 2), 'bulk.sample.lead_all_marked{"m":"2"}'],
		['previewed, one verdict, marked (m=1, k=1, s=0)', 'previewed', sample([1]), marks(1), '<bulk.sample.lead_single_marked>'],
		['previewed, one verdict, drawn (m=1, k=0)', 'previewed', sample([1]), marks(), '<bulk.sample.lead_single_drawn>'],
		['previewed, one verdict, a mark outside it', 'previewed', sample([1]), marks(2), '<bulk.sample.lead_single_drawn>'],
		['writing, one verdict', 'writing', sample([1]), marks(1), '<bulk.sample.lead_probe_single>'],
		['approved, one verdict', 'approved', sample([1]), marks(), '<bulk.sample.lead_probe_single>'],
		['approved, before it writes', 'approved', sample([1, 2, 3]), marks(1), 'bulk.sample.lead_probe{"m":"3"}'],
		['writing, at the probe', 'writing', sample([1, 2, 3]), marks(1), 'bulk.sample.lead_probe{"m":"3"}'],
		['writing, at another halt', 'writing', sample([1, 2, 3]), marks(), 'bulk.sample.lead_probe{"m":"3"}'],
		['previewed, no sample', 'previewed', null, marks(1), null],
		['writing, no sample', 'writing', null, marks(), null],
		['previewed, an empty sample', 'previewed', sample([]), marks(), null],
	];
	it.each(ROWS)('words the line over the list for %s', (_name, phase, due, flagged, expected) => {
		expect(bulkSampleLeadText(due, flagged, phase, t)).toBe(expected);
	});

	it('counts the verdicts after the sample, one alone, and none', () => {
		expect(bulkSampleRestText(28, t)).toBe('bulk.sample.rest{"r":"28"}');
		expect(bulkSampleRestText(1, t)).toBe('<bulk.sample.rest_one>');
		expect(bulkSampleRestText(0, t)).toBeNull();
	});

	it('words the block, the hint under the button and the refusal for a sample of many and of one', () => {
		const one = { seqs: [3], seen: 0, total: 1 };
		const many = { seqs: [1, 2], seen: 1, total: 2 };
		expect(bulkSampleBlockText(many, true, t)).toBe('bulk.approve.sample{"n":"1","m":"2"}');
		expect(bulkSampleBlockText(many, false, t)).toBe('bulk.probe.sample{"n":"1","m":"2"}');
		expect(bulkSampleBlockText(one, true, t)).toBe('bulk.approve.sample_single{"n":"0"}');
		expect(bulkSampleBlockText(one, false, t)).toBe('bulk.probe.sample_single{"n":"0"}');
		expect(bulkSampleFirstText(many, true, t)).toBe('bulk.approve.sample_first{"m":"2"}');
		expect(bulkSampleFirstText(many, false, t)).toBe('bulk.probe.sample_first{"m":"2"}');
		expect(bulkSampleFirstText(one, true, t)).toBe('<bulk.approve.sample_first_single>');
		expect(bulkSampleFirstText(one, false, t)).toBe('<bulk.probe.sample_first_single>');
		expect(bulkSampleRefusedText(many, t)).toBe('bulk.approve.refused.sample_unseen{"n":"1","m":"2"}');
		expect(bulkSampleRefusedText(one, t)).toBe('<bulk.approve.refused.sample_unseen_single>');
		expect(bulkSampleRefusedText(null, t)).toBe('bulk.approve.refused.sample_unseen{"n":"0","m":"0"}');
	});
});

describe('a finished undo with targets it could not take back', () => {
	const source = readFileSync(fileURLToPath(new URL('../i18n.svelte.ts', import.meta.url)), 'utf8');
	const ENTRY = /^\s*'([^']+)': \{ de: '((?:[^'\\]|\\.)*)', en: '((?:[^'\\]|\\.)*)' \},$/;
	const de: Record<string, string> = {};
	const en: Record<string, string> = {};
	for (const l of source.split('\n')) {
		const m = ENTRY.exec(l);
		const read = (v: string): string => v.replace(/\\'/g, "'");
		if (m) { de[m[1]!] = read(m[2]!); en[m[1]!] = read(m[3]!); }
	}
	const from = (table: Record<string, string>): BulkI18n => ({
		t: (k) => table[k] ?? k,
		tf: (k, vars) => Object.entries(vars).reduce((s, [name, v]) => s.split(`{${name}}`).join(v), table[k] ?? k),
	});
	const DE = from(de);
	const EN = from(en);
	const undo = { kind: 'undo', phase: 'done', atomic: false, failed: 1, passUnclear: 0, sourceRunId: 'src' } as const;
	it('says they are not taken back and links the words to the run it undoes, in German and English, and for a mandate', () => {
		expect(bulkUndoFailedParts(undo, DE)).toEqual({
			before: 'Bei einem Ziel hat diese Rücknahme nichts zurückgenommen: Das Senden ist gescheitert, dort stehen noch Werte des Laufs. Starte eine neue Rücknahme auf der ',
			link: 'Seite des Massenlaufs',
			after: ', den sie zurücknimmt: lynox liest dann jedes Ziel zuerst und nimmt nur zurück, was dort noch vom Lauf steht.',
		});
		expect(bulkUndoFailedParts({ ...undo, failed: 3 }, DE)?.before).toMatch(/^Bei 3 Zielen hat diese Rücknahme nichts zurückgenommen/);
		expect(bulkUndoFailedParts({ ...undo, failed: 3 }, EN)?.before).toBe('On 3 targets this undo took nothing back: sending failed, and they still hold values of the run. Start a new undo from the ');
		// A failed target whose send is unclear has the unclear sentence instead: counted once.
		expect(bulkUndoFailedParts({ ...undo, failed: 3, passUnclear: 1 }, DE)?.before).toMatch(/^Bei 2 Zielen hat diese Rücknahme/);
		// Only a failed target whose send is unclear (`passUnclear`) is taken off: an unclear one
		// that is not failed is not counted in it, so it takes nothing off.
		expect(bulkUndoFailedParts({ ...undo, failed: 1, passUnclear: 0 }, DE)?.before).toMatch(/^Bei einem Ziel hat diese Rücknahme/);
		expect(bulkUndoFailedParts(undo, bulkMandateI18n(DE))?.before).toMatch(/nur der Inhaber dieser Instanz starten, auf der $/);
		expect(bulkUndoFailedParts({ ...undo, failed: 3 }, bulkMandateI18n(EN))?.before).toMatch(/^On 3 targets this undo took nothing back: .* Only the owner of this instance can start a new undo, from the $/);
	});
	it('says nothing for a write, an undo not done, an atomic one, no failed target, or no run it undoes', () => {
		expect(bulkUndoFailedParts({ ...undo, kind: 'apply' }, DE)).toBeNull();
		expect(bulkUndoFailedParts({ ...undo, phase: 'writing' }, DE)).toBeNull();
		expect(bulkUndoFailedParts({ ...undo, atomic: true }, DE)).toBeNull();
		expect(bulkUndoFailedParts({ ...undo, failed: 0 }, DE)).toBeNull();
		expect(bulkUndoFailedParts({ ...undo, failed: 2, passUnclear: 2 }, DE)).toBeNull();
		expect(bulkUndoFailedParts({ ...undo, sourceRunId: null }, DE)).toBeNull();
	});
});
