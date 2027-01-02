// Shapes and pure helpers for the bulk-run surface (BulkRunsView, BulkRunDetail). The shapes
// mirror what core's `/api/bulk/runs…` routes return; only the fields the surface reads.
// The translator comes in as an argument: i18n is a Svelte module, and these stay testable
// without the Svelte plugin.

import { printCodePoint, visibleText } from '../visible-text.js';
import { hiddenCharIndexes, inPlaceReferences } from '../hidden-chars.js';
import { startDomainOf } from './bulk-start-domains.js';
import { fillTemplate } from '../i18n-fill.js';

/** The two i18n lookups the helpers need, `t` and `tf` from `i18n.svelte.ts`. */
export interface BulkI18n {
	t: (key: string) => string;
	tf: (key: string, vars: Record<string, string>) => string;
}

/** The sentences that name the owner's own act ("you approved", "you took out", "the limit you
 *  set"). Every such act is the owner's alone (the routes refuse a mandate), so a mandate's
 *  session reads each in its `_mandate` form, which names the owner instead (ux U-111). */
export const BULK_MANDATE_KEYS: ReadonlySet<string> = new Set([
	'bulk.intro', 'bulk.deselect.taken_out', 'bulk.unsourced.over', 'bulk.unsourced.legend', 'bulk.unsourced.legend_unread', 'bulk.unsourced.legend_data', 'bulk.unsourced.legend_data_unread',
	'bulk.skipped.products', 'bulk.skipped.targets', 'bulk.skipped.both_products', 'bulk.skipped.both_targets', 'bulk.skipped.taken_out',
	'bulk.halt.probeRequired', 'bulk.halt.shopifyWriteOff', 'bulk.halt.costCap', 'bulk.halt.superseded', 'bulk.halt.discarded',
	'bulk.halt.mandateEnded', 'bulk.halt.checksum', 'bulk.markup.restores_note', 'bulk.markup.restores_note_active',
	// Only the owner starts a new undo: a mandate reads that the owner can.
	'bulk.undo_failed',
	// Only the owner approves: a mandate reads that the owner can still approve the rest.
	'bulk.invalid.html_too_long', 'bulk.invalid.html_too_long_woocommerce',
	'bulk.halt.consentOutdated', 'bulk.halt.consentOutdated_more',
	// Only the owner connects: a mandate reads that the owner has to (U-374).
	'bulk.halt.productWriteNotAsked', 'bulk.halt.productWriteNotAsked_more',
	'bulk.halt.consentOutdated_undo', 'bulk.halt.consentOutdated_more_undo', 'bulk.halt.discarded_undo',
	// Only the owner starts an undo again: a mandate reads that the owner does it, and where.
	'bulk.sent_unknown.one_undo', 'bulk.sent_unknown.many_undo', 'bulk.halt.metafieldDefinitionRefused_undo',
	// Only the owner undoes a run again: a mandate reads that the owner can, once the change is there.
	'bulk.sent_unknown.one_after_undo', 'bulk.sent_unknown.many_after_undo',
	'bulk.target_error.write_failed_undo_unchanged', 'bulk.target_error.redirect_undo_unchanged', 'bulk.target_error.sent_unknown_undo_unchanged',
	// Only the owner plans an undo: a mandate reads that the owner starts a rolled-back one again.
	'bulk.halt.atomicRolledBack_undo', 'bulk.halt.atomicTimeRolledBack_undo',
	'bulk.invalid.before_has_shop_markup', 'bulk.invalid.before_has_shop_markup_undated',
	// Bulk runs on again after the lynox team turned them off: a mandate reads only that, the owner goes on.
	'bulk.halt.bulkRunsOff_before', 'bulk.halt.atomicOff_step', 'bulk.halt.atomicOff_step_undo',
	// Only the owner starts the judge again, with the model now: a mandate reads that the owner can.
	'bulk.halt.judgeModelChanged', 'bulk.halt.judgeModelChanged_unknown',
]);

/** `i18n` as a mandate's session reads it: the keys above in their `_mandate` form, a key's
 *  singular (`_one`, {@link bulkOne}) in its `_mandate_one` form. */
export function bulkMandateI18n(i18n: BulkI18n): BulkI18n {
	const key = (k: string): string => {
		if (BULK_MANDATE_KEYS.has(k)) return `${k}_mandate`;
		const base = k.endsWith('_one') ? k.slice(0, -'_one'.length) : null;
		return base !== null && BULK_MANDATE_KEYS.has(base) ? `${base}_mandate_one` : k;
	};
	return { t: (k) => i18n.t(key(k)), tf: (k, vars) => i18n.tf(key(k), vars) };
}

/** A count's sentence at one: the key's `_one` form, which says "1 product", not "1 products".
 *  Only for the keys that have a worded singular. */
export function bulkOne(key: string, n: number): string {
	return n === 1 ? `${key}_one` : key;
}

/** The halts an undo reaches whose sentence names the write: an undo has its own (U-335). */
const BULK_UNDO_HALT_WORDS: ReadonlySet<string> = new Set([
	'bulk.halt.consentOutdated', 'bulk.halt.consentOutdated_more', 'bulk.halt.contract', 'bulk.halt.markupAddedByShop',
	'bulk.halt.markupAddedByShop_before', 'bulk.halt.atomicRolledBack', 'bulk.halt.atomicTimeRolledBack', 'bulk.halt.discarded', 'bulk.halt.runUnrecorded',
	'bulk.halt.storeRequestRefused', 'bulk.halt.storeRequestRefused_kept', 'bulk.halt.bulkRunsOff',
	'bulk.halt.atomicOffRolledBack', 'bulk.halt.atomicOff_step', 'bulk.halt.metafieldDefinitionRefused', 'bulk.halt.writeFormUnconfirmed', 'bulk.halt.shownFormOnly',
]);

/** A halt sentence's key in the words of the run's kind: an undo's `_undo` form where it has one. */
export function bulkHaltKeyOf(run: { kind?: 'apply' | 'undo' | undefined }, key: string): string {
	return run.kind === 'undo' && BULK_UNDO_HALT_WORDS.has(key) ? `${key}_undo` : key;
}

export type BulkPhase = 'planned' | 'previewed' | 'approved' | 'writing' | 'done' | 'aborted' | 'undone';
export type BulkChange = 'update' | 'create' | 'delete' | 'unchanged' | 'invalid';

/** A run's targets by class, as the engine counts them: taken out, left out by the plan,
 *  unchanged, written and taken back since, written, in conflict, sent without a clear answer,
 *  failed, taken back without being written, and the rest. */
export interface BulkHeads {
	deselected: number; invalid: number; unchanged: number; takenBack: number; written: number;
	conflict: number; unclear: number; failed: number; settled: number; open: number;
	/** Judged and unchanged although a field was left unwritten for a reason of its own
	 *  ({@link BulkTarget.unwritten}); counted apart from `unchanged`. Absent from an older engine. */
	noNewValue?: number | undefined;
}

/** Why a field of a judged target kept its value although the verdict did not keep the target:
 *  the judge proposed none, its value was found nowhere in the product data, or only in a text the
 *  check does not read (formatted text, a compound field). `no_data`: the judge set no field and
 *  said what the data do not give (U-543); the target is not written. */
export type BulkUnwrittenReason = 'omitted' | 'not_found' | 'source_unread' | 'no_data';
export const BULK_UNWRITTEN_REASONS: readonly BulkUnwrittenReason[] = ['omitted', 'not_found', 'source_unread', 'no_data'];

export interface BulkRun {
	id: string;
	createdAt: string;
	targetSystem: string;
	/** The table a data-store run changes; null or absent for every other system. */
	targetCollection?: string | null;
	phase: BulkPhase;
	total: number;
	changes: Record<BulkChange, number>;
	applied: number;
	failed: number;
	conflicts: number;
	/** Targets not written because an earlier send reached them without a clear answer; the
	 *  engine does not send to them again. */
	sentUnknown: number;
	/** A write run whose every `sentUnknown` target an undo found as before ({@link BulkTarget.undoFoundBefore}):
	 *  a change that still arrives is taken back by another undo, not planned again. Set only where
	 *  it holds; an older engine sends none. */
	undoFinished?: true | undefined;
	/** The run's list as the engine counts it; null for a run without one. Absent from an engine
	 *  older than the field, which reads as no list. The runs list carries it too, from the run's own row.
	 *  `pagesRead` is how many pages of it were read so far; absent on an older engine. */
	list?: { state: string; pagesRead?: number | undefined } | null;
	/** Written targets the store kept with markup lynox did not send. Optional: an older engine sends none. */
	shopAddedMarkup?: number | undefined;
	/** Written targets whose store kept a description otherwise than sent, without outside markup: counted, not halted. */
	hostRewrote?: number | undefined;
	/** Its contents were emptied after 90 days without activity: counts stand, no undo, no resume.
	 *  Absent on an older engine, which reads as not emptied. */
	purged?: boolean | undefined;
	undone: number;
	/** Every target in exactly one class; the classes sum to `total`. Absent on an older engine. */
	heads?: BulkHeads | undefined;
	kind: 'apply' | 'undo';
	atomic: boolean;
	sourceRunId: string | null;
	/** The run the owner started in this one's place (halt `superseded`); absent from an older engine. */
	supersededBy?: string | null | undefined;
	writeMethod: string | null;
	probeConfirmed: boolean;
	writeForm: 'measured' | 'unmeasured' | null;
	haltReason: string | null;
	/** The halt by name (a key of core's BULK_HALT_REASONS); the surface words its sentences on it. */
	haltKey: string | null;
	costUsd: number;
	costCapUsd: number | null;
	/** `judged`: targets with a verdict, a refused one included; absent on an older engine. */
	judge: { tier: string; unjudged: number; judged?: number | undefined; sourceUnread?: number | undefined; noData?: number | undefined } | null;
	/** The form a list run reads, as stored (detail only). */
	listForm?: string | null | undefined;
	/** A judged run whose rule decides an HTML field (detail only). */
	judgesHtml?: boolean | undefined;
	/** A run given its targets one by one, every one of which, as the engine stores them, is a
	 *  WooCommerce product (detail only; absent on an older engine). */
	wooProductsOnly?: boolean | undefined;
	/** The most different targets the approval lets the write reach; null before an approval. */
	maxTargets: number | null;
	/** Targets that failed in any pass; null for a run approved before this was counted. */
	failedOnce: number | null;
	/** Of the targets this pass recorded as failed, those whose send is unclear now. Absent on an
	 *  older engine. */
	passUnclear?: number | undefined;
	/** How many targets may fail in one pass without the failure-rate halt. */
	failureLimit: number;
	/** The targets a resume tries again; every failure of the next pass is one of them. */
	resumeOpen: number;
	/** Of those, the most the next pass may write to under the approved maximum. */
	resumeTries: number;
	/** Of those, the most the next pass sends to: not a target left unclear (`sentUnknown`),
	 *  which it only reads at the provider. Zero with unclear targets open: writing on only checks. */
	resumeSends: number;
	/** Writing targets the owner took out before approving; not counted in `changes`. */
	deselected: number;
}

export interface BulkRunDetailData extends BulkRun {
	checksum: string | null;
	/** Whether the values can come from shop data (planned in a chat that read store data, or the
	 *  run reads data that carries a store's stamp): the
	 *  approval then says they become public, can hold text from orders or customers, and stay
	 *  after disconnecting. Absent from an engine that does not send it. */
	valuesFromShopData?: boolean;
	/** Whether the run was planned in a chat opened from a chat that read store data: what was copied
	 *  into it can hold text from orders or customers. Absent from an engine that does not send it. */
	plannedFromShopChat?: boolean;
	/** Why the run may not go past one target, and where it stands towards a probe (the engine's
	 *  `step`), read now; served at a halt for want of a probe and at a halt at the maximum, null
	 *  where its probe holds. Absent from an engine that does not send it. `stuck`: with `step` null,
	 *  every target writing on could still send failed on what it would send. */
	probeBlock?: { missing: { kind: string; cause: string }[]; step: 'write_one' | 'confirm' | 'too_many' | 'already_first' | null; stuck?: 'secret' | undefined } | null;
	/** Targets the owner has not taken out that add hidden characters the page marks; null where
	 *  the run is neither approved nor confirmed from this page. */
	hiddenAddsTargets?: number | null | undefined;
	/** Targets with an HTML field too large or too complex to check for hidden characters. */
	hiddenUncheckedTargets?: number | null | undefined;
	/** A judged run's verdicts that differ from the rest of it, where the preview can be approved;
	 *  null elsewhere. A reading order, never a check. */
	judgeOutliers?: BulkJudgeOutliers | null | undefined;
	/** How many of a judged run's verdict rows came on screen on the owner's page, of how many; `capped`
	 *  where the approval goes to at most `firstRunMax` targets until an earlier judged run on the host
	 *  and form was confirmed; `confirmed`: the owner confirmed having looked through this run's
	 *  verdicts; `confirmable`: that confirmation can count, so the page offers it. Null for a run
	 *  without a judge. */
	/** `counts`: the run was first approved within `firstRunMax`, so its confirmation lifts its own cap. */
	judgeSeen?: { seen: number; judged: number; firstRunMax: number; capped: boolean; counts?: boolean; confirmed?: boolean; confirmable?: boolean } | null | undefined;
	/** The verdicts the page must show before a later judged run on its host is approved: the sample
	 *  the engine drew and the ones it marked as different, with how many the page showed. Null where
	 *  the run needs none, and on an engine without it. */
	judgeSample?: BulkSampleBlock | null | undefined;
	/** The targets the run writes that state a number nothing they read carries, of how many it
	 *  writes, and whether it kept what it read (else the legend says it compared with the old text
	 *  alone). `seen`: how many of those targets came on screen on the owner's page; the approval
	 *  waits until all did or were taken out. `sameValue`: whether the run writes one value to every
	 *  target (a list without a rule). Null where the run cannot be approved. */
	unsourced?: { targets: number; of: number; read: boolean; products?: boolean | undefined; seen?: number | undefined; sameValue?: boolean | undefined } | null | undefined;
	writeFormNote: string | null;
	writeFormConfirmation: string | null;
	/** Whether the engine asks the owner's confirmation of an unmeasured form before approving or
	 *  writing on this run: an unmeasured apply run before its approval, one whose form became
	 *  unmeasured after an approval that did not confirm it, an undo whose chain's run did not
	 *  confirm it. Absent on an engine without it: then an apply run is asked at its approval and
	 *  writing on only once the engine refuses it. */
	writeFormAsks?: boolean | undefined;
	judgeModel: string | null;
	resumesAt: string | null;
	/** The target the run waits on as its probe. `found`: lynox sent to it without a clear answer
	 *  and then found it as planned, so it cannot say it wrote it; absent reads as written.
	 *  `widens`: the engine files a confirmation of it for later runs too; absent reads as this run
	 *  only, so the page never promises more than the engine does. */
	probe: { key: string; fields: string[]; found?: boolean; widens?: boolean } | null;
	/** A Shopify run halted because its connection does not yet cover some of its fields: those
	 *  fields. Absent or null for every other run. */
	consentFields?: string[] | null;
	/** Whether this run confirmed a probe of its own: it stays a step the run went through once
	 *  the probe holds. Absent reads as false. */
	probeOwn?: boolean;
	/** Targets an undo would take back now, a failed external write that may have landed included. */
	undoable: number;
	/** Of `undoable`: the written targets, and those with a send of which it is open whether the
	 *  change arrived. A target whose sends the host all refused is in neither. Absent from an
	 *  engine before this field. */
	undoableParts?: { written: number; open: number };
	/** Targets the write found already holding their planned value: counted as unchanged, never
	 *  written, so an undo leaves them as they are. Optional: an older engine sends none. */
	foundAsPlanned?: number | undefined;
	/** For an undo: how many of the targets it gives a value back take back a write never confirmed. */
	undoOpen?: number;
	/** A Shopify run that writes through a connection a mandate set up, shown to the owner before the
	 *  approval: the provider and who set it up (`by`, a name or an address; null when unknown).
	 *  Null or absent for the owner's own connection. */
	connectedBy?: { provider: string; by: string | null } | null;
	/** A list still to be read: the address its first page is read at, and the checksum the start presents. */
	listFirstPage: string | null;
	/** A Shopify list narrowed to a product type and/or vendor: the values as the planner gave them (supplied text). */
	listFilters: Readonly<Record<string, string | readonly string[]>> | null;
	/** A run over products named by title, once previewed: the named titles no product of the run
	 *  holds (supplied text). Null or absent for any other run and on an older engine. */
	listTitlesNotFound?: readonly string[] | null | undefined;
	listStartChecksum: string | null;
	/** An undone run: the undo that took it back and when its last target was taken back. Absent on an older engine. */
	undoneBy?: { runId: string; at: string } | null | undefined;
	/** Until when what the run wrote can be taken back (its last activity plus 90 days). Null or
	 *  absent where nothing empties it, nothing is to undo, or it was emptied. */
	undoUntil?: string | null | undefined;
	/** Emptying idle runs is on and has no effect on this instance (no vault key). Absent on an older engine. */
	retentionBlocked?: 'no_vault_key' | null | undefined;
	/** The engine's note on a list read page by page (English). */
	listNote: string | null;
	/** A judged run's rule as the owner starts it (owner only), and its hash the start presents. */
	judgeRule: { rule: string; schema: { properties: Record<string, unknown> }; tier: string; context?: string[] | undefined; literal?: string[] | undefined; formattedContext?: string[] | undefined } | null;
	/** Set when the rule is an artifact's text, taken word for word; `title` is the artifact's title
	 *  as planned. The owner's only, as the rule is; absent on an older engine. */
	ruleFromArtifact?: { title?: string | undefined } | null | undefined;
	judgeRuleHash: string | null;
	/** Who would judge the run now: the provider serving the call and the model's catalog name. */
	judgeServedBy: { provider: string; label: string } | null;
	/** The judge the owner's latest start was shown, in the same form, or null where none was kept
	 *  (never started, or started before it was kept): a halt on a changed model names both. */
	judgeServedAtStart?: { provider: string; label: string } | null | undefined;
	/** An instance with its own model key: the engine refuses every start of a judged run there. */
	judgeOwnKey: boolean;
	/** The link domains the owner allowed at the start of a judged list run, besides the store's
	 *  own (PRD shopify-preset §20.2 item 5); null or absent where none were given. */
	startDomains?: string[] | null;
}

/** Whether a run takes allowed link domains: a judged run over a list on an external store, the
 *  only start the engine accepts them at. Its start offers the field; its restart and its
 *  approval show the list, which is fixed from the judge's first start on. */
export function bulkTakesStartDomains(run: Pick<BulkRunDetailData, 'judge' | 'list' | 'targetSystem'>): boolean {
	return run.judge !== null && (run.list ?? null) !== null && bulkHostOf(run.targetSystem) !== null;
}

/** The word over a halted run's cause: it says whether the run can go on from there (U-342). An
 *  owner's stop is a stop, not a halt: „angehalten“ is the word of a run that stopped where its
 *  approval, a failure or a limit told it to and can be continued. An aborted run cannot: one
 *  lynox ended reads „abgebrochen“, or „ersetzt“ where a newer run took its place; one the owner
 *  stopped reads „gestoppt“ as any owner's stop. `startStep`: the sentence under it names the
 *  start the viewer makes (a start button the page shows to the owner). */
export function bulkHaltHeadKey(run: Pick<BulkRun, 'haltKey'> & Partial<Pick<BulkRun, 'phase'>>, startStep = false): 'bulk.head.stopped' | 'bulk.head.halted' | 'bulk.head.discarded' | 'bulk.head.aborted' | 'bulk.head.replaced' | 'bulk.head.next' | 'bulk.head.waiting' {
	// A discarded run reads "Discarded" next to the sentence and the chip that say so (U-324).
	if (run.haltKey === 'discarded') return 'bulk.head.discarded';
	if (bulkOwnerStopped(run)) return 'bulk.head.stopped';
	if (run.phase === 'aborted') return run.haltKey === 'superseded' ? 'bulk.head.replaced' : 'bulk.head.aborted';
	// A run that waits for its start has not halted (U-437): it reads "Next step" where its sentence
	// names the start the viewer makes (`startStep`), else "Waiting".
	if (run.phase === 'planned' && (run.haltKey === 'awaitingStart' || run.haltKey === 'listed')) return startStep ? 'bulk.head.next' : 'bulk.head.waiting';
	return 'bulk.head.halted';
}

/** A run's phase as the list names it. An aborted run reads who or what ended it, as the run page's
 *  head does (U-342): one the owner discarded before approving it „verworfen“ (U-324), one the
 *  owner stopped and lynox rolled back „gestoppt“, one a newer run replaced „ersetzt“, and one
 *  lynox ended „abgebrochen“. Every other run by its phase. */
export function bulkPhaseKey(run: Pick<BulkRun, 'phase' | 'haltKey'>): string {
	if (run.phase === 'aborted') {
		if (run.haltKey === 'discarded') return 'bulk.phase.discarded';
		if (bulkOwnerStopped(run)) return 'bulk.phase.stopped';
		if (run.haltKey === 'superseded') return 'bulk.phase.replaced';
	}
	return `bulk.phase.${run.phase}`;
}

/** A run's phase carries the halted or stopped suffix in the list. An aborted one does not: its
 *  phase already says how it ended, and „angehalten“ would say it can go on (U-342). */
export function bulkPhaseHasSuffix(run: Pick<BulkRun, 'phase' | 'haltKey' | 'haltReason'>): boolean {
	return run.haltReason !== null && run.phase !== 'aborted';
}

/** The same distinction for the suffix on a run's phase in the list. */
export function bulkHaltSuffixKey(run: Pick<BulkRun, 'haltKey'>): 'bulk.stopped_suffix' | 'bulk.halted_suffix' {
	return bulkOwnerStopped(run) ? 'bulk.stopped_suffix' : 'bulk.halted_suffix';
}

/** The halts an owner's stop ends in: the same act reads the same with or without the atomic
 *  rollback after it, on the run page and in the list (U-342). */
const BULK_OWNER_STOPS = new Set(['stoppedByOwner', 'atomicStoppedRolledBack', 'atomicStoppedRollbackIncomplete']);
function bulkOwnerStopped(run: Pick<BulkRun, 'haltKey'>): boolean {
	return run.haltKey !== null && BULK_OWNER_STOPS.has(run.haltKey);
}

/** The start a waiting run takes: read its targets, read its list, start its judging — or none,
 *  for a judged run no model can judge now. Null for a run that does not wait for a start. */
export type BulkStartKind = 'read' | 'list' | 'judge' | 'no_judge' | 'judge_own_key';

export function bulkStartKind(run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'listFirstPage' | 'judge' | 'judgeServedBy' | 'judgeOwnKey'>): BulkStartKind | null {
	if (!bulkWaitsForStart(run)) return null;
	// A judged run that cannot be judged is not started at all — not even its list, whose read
	// would send requests to the host for a run that can never go on.
	if (run.judge !== null && run.judgeOwnKey) return 'judge_own_key';
	if (run.judge !== null && run.judgeServedBy === null) return 'no_judge';
	// A list's first start reads only the list, judged or not.
	if (run.listFirstPage !== null) return 'list';
	return run.judge !== null ? 'judge' : 'read';
}

/** A planned run's halts that a restart moves on from, each with its own sentence on the page
 *  (`bulk.halt.<key>`). The waiting halts (`awaitingStart`, `listed`) are starts, not restarts. */
const BULK_RESTART_AS_IS = new Set([
	'unavailable', 'timeBudget', 'consecutiveFailures', 'stoppedByOwner', 'listUnreadable', 'credential', 'unauthorized',
	'forbiddenRead',
	'blocked', 'creditRefused', 'spendLimit', 'judgeModel', 'judgeProvider', 'judgeModelChanged', 'costCap', 'unrecorded', 'listReadFailed', 'shopInactive',
	'storeAccessEnded', 'storeClientMisnamed',
	// Turned off by the lynox team: the page opens only once bulk runs are on again, so going on helps.
	'bulkRunsOff',
	// A store's own cause: going on helps once it is gone (lynox fixed it, or a few minutes passed).
	'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable',
]);
/** Halts a restart would meet again on the same targets: the run has to be planned again. */
const BULK_RESTART_NONE = new Set([
	// Halted in the pass that emptied the run: nothing is left to read on.
	'idle',
	'contract', 'listFormWithdrawn', 'listFilterWithdrawn', 'listNotAList', 'listTooLarge', 'listNoProgress', 'listOrder', 'formCost', 'metafieldDefinitionRefused', 'metafieldJudgeType', 'shopifyReadOff', 'shopifySelfHosted', 'shopifyNoApiVersion',
	// The store connection is being erased: nothing more goes out through it.
	'connectionErasing',
	// A run holding a store chat's data whose target or connections the lock refuses: going on meets
	// the same refusal.
	'containedTarget',
	// A data-store run that may not write to its table (removed and created again, or holding data
	// a store chat read): going on meets the same table.
	'targetCollectionChanged',
	// The store's pass refuses the request as it is formed: going on sends the same one again.
	'storeRequestRefused']);

/** The note beside a run no restart moves on: plan it again, as a rule. Not for a self-hosted
 *  instance, which no plan reaches a store from, and none for a missing setting of lynox's, whose
 *  own sentence already says that going on does not help (U-232). None either where the halt's own
 *  sentences already ask to plan it again in the chat (U-685): a list too large says it in each of
 *  its forms, so the note would say it twice, and a read the sweep halted (`idle`) says it in its own. */
export function bulkRestartNoneNote(haltKey: string | null): 'bulk.restart.none' | 'bulk.restart.none_self_hosted' | null {
	if (haltKey === 'shopifySelfHosted') return 'bulk.restart.none_self_hosted';
	if (haltKey === 'shopifyNoApiVersion' || haltKey === 'connectionErasing' || haltKey === 'containedTarget' || haltKey === 'listTooLarge' || haltKey === 'idle') return null;
	return 'bulk.restart.none';
}

/** How a planned run that halted on a failure goes on: read on, read its list on, judge on, judge
 *  on under a higher spend limit — or not at all (`none`, `no_judge`, `judge_own_key`). Null for a
 *  run that did not halt that way, or on a halt this page has no sentence for: then it shows the
 *  engine's reason and offers nothing. */
export type BulkRestartKind = 'read' | 'list' | 'judge' | 'judge_cap' | 'none' | 'no_judge' | 'judge_own_key';

export function bulkRestartKind(run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'listFirstPage' | 'judge' | 'judgeServedBy' | 'judgeOwnKey'>): BulkRestartKind | null {
	if (run.phase !== 'planned' || run.haltKey === null) return null;
	if (BULK_RESTART_NONE.has(run.haltKey)) return 'none';
	if (!BULK_RESTART_AS_IS.has(run.haltKey)) return null;
	// As at the start: a judged run that cannot be judged is not moved on, not even its list.
	if (run.judge !== null && run.judgeOwnKey) return 'judge_own_key';
	if (run.judge !== null && run.judgeServedBy === null) return 'no_judge';
	// A list still being read reads on from its page, judged or not.
	if (run.listFirstPage !== null) return 'list';
	if (run.judge !== null) return run.haltKey === 'costCap' ? 'judge_cap' : 'judge';
	return 'read';
}

/** The restarts the page offers no button for. */
const BULK_NO_RESTART_BUTTON: ReadonlySet<BulkRestartKind> = new Set(['none', 'no_judge', 'judge_own_key']);
/** A planned run's steps that tell the owner to go on, or that they can: shown only with a button to do so. */
const BULK_BEFORE_PROMISES_GOING_ON: ReadonlySet<string> = new Set([
	'bulk.halt.unavailable_before', 'bulk.halt.unavailable_judge_before', 'bulk.halt.unauthorized_before',
	'bulk.halt.forbiddenRead_before',
	'bulk.halt.blocked_before_managed', 'bulk.halt.blocked_before_selfhost', 'bulk.halt.creditRefused_before',
	'bulk.halt.spendLimit_before_managed', 'bulk.halt.spendLimit_before_selfhost', 'bulk.halt.consecutiveFailures_before',
	'bulk.halt.storeAccessEnded_before', 'bulk.halt.storeClientMisnamed_before',
	'bulk.halt.shopifyNotSetUp_before', 'bulk.halt.shopifyUnconfirmed_before', 'bulk.halt.shopifyNotCleared_before',
	'bulk.halt.containmentUnwritable_before', 'bulk.halt.bulkRunsOff_before',
]);

/** A store's own causes that going on moves past once they are gone (U-232): the cause says only
 *  what happened, the step that promises going on stands where the page offers it, and a mandate
 *  reads that the owner can go on (`_before_mandate`). */
const BULK_STORE_CAUSES_GOING_ON: ReadonlySet<string> = new Set([
	'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable',
]);
/** A store's own causes no going on gets past: the page says the cause in every phase and offers
 *  nothing to go on with. */
const BULK_STORE_CAUSES_NO_WAY_ON: ReadonlySet<string> = new Set(['shopifySelfHosted', 'shopifyNoApiVersion', 'connectionErasing', 'containedTarget']);
/** Halts a run meets in planning and again while writing, with one sentence for both that offers
 *  nothing to go on with: in every phase the page says it, never the engine's reason. A metafield's
 *  definition is checked when the run is planned and again before each pass writes. */
const BULK_CAUSES_EVERY_PHASE: ReadonlySet<string> = new Set(['metafieldDefinitionRefused', 'metafieldJudgeType']);

/** The namespace of the metafields a Shopify run writes; a halt's sentence boxes it as a name. */
export const BULK_METAFIELD_NAMESPACE = 'custom';

/** The sentence of a halt in {@link BULK_CAUSES_EVERY_PHASE}, in an undo's own words where it has
 *  them (it is started again from the run it undoes, not planned again): as text, and as parts with
 *  the namespace and the link to that run as slots, for the page to box and link. Null for any
 *  other halt. */
export function bulkEveryPhaseCause(
	run: { haltKey: string | null; kind?: 'apply' | 'undo' | undefined },
	i18n: BulkI18n,
): { text: string; parts: BulkTemplatePart[] } | null {
	if (run.haltKey === null || !BULK_CAUSES_EVERY_PHASE.has(run.haltKey)) return null;
	const key = bulkHaltKeyOf(run, `bulk.halt.${run.haltKey}`);
	const vars = { namespace: BULK_METAFIELD_NAMESPACE, link: i18n.t('bulk.resume.none_undo_link') };
	return { text: i18n.tf(key, vars), parts: bulkTemplateParts(i18n.t(key), ['namespace', 'link'], {}) };
}

/** The page's own sentences for a planned run's halt: why it halted, and what the owner can do
 *  first. `managed`: whether this instance is a managed one; unknown reads as managed, the
 *  instances lynox runs. Null on a halt this page has no sentence for, and on a run past its
 *  plan: a write run halts on some of the same keys for other reasons (three failed writes,
 *  not reads), so it keeps the engine's reason. */
export function bulkHaltText(
	run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'targetSystem' | 'costUsd' | 'costCapUsd' | 'judge' | 'listFirstPage' | 'judgeServedBy' | 'judgeOwnKey'> & { listForm?: string | null | undefined; listFilters?: BulkRunDetailData['listFilters'] | undefined; judgeServedAtStart?: BulkRunDetailData['judgeServedAtStart'] },
	managed: boolean | null,
	i18n: BulkI18n,
	/** Whether the preview marks a target with a failure ({@link bulkShowsFailure}). */
	failureMarked: boolean,
): { cause: string; before: string | null } | null {
	const key = run.haltKey;
	if (run.phase !== 'planned' || key === null || !(BULK_RESTART_AS_IS.has(key) || BULK_RESTART_NONE.has(key))) return null;
	if (key === 'judgeModel' || key === 'judgeProvider') return { cause: i18n.t('bulk.start.no_judge_model'), before: null };
	// The model changed since the start: both named as the start showed them (U-826). Where the
	// judge has no model now, the run cannot go on with one, and the page says that instead.
	if (key === 'judgeModelChanged') {
		if (run.judgeServedBy === null) return { cause: i18n.t('bulk.start.no_judge_model'), before: null };
		const now = bulkJudgeServedText(run.judgeServedBy);
		const atStart = run.judgeServedAtStart ?? null;
		return {
			cause: atStart === null ? i18n.tf('bulk.halt.judgeModelChanged_unknown', { now }) : i18n.tf('bulk.halt.judgeModelChanged', { before: bulkJudgeServedText(atStart), now }),
			before: null,
		};
	}
	// A run over a few products named by title that listed more than five: its own sentence says
	// what happened and what to do (U-672).
	if (key === 'listTooLarge' && run.listFilters?.['title'] !== undefined) return { cause: i18n.t('bulk.halt.listTooLarge_title'), before: null };
	// An external run's name is its host, so `{provider}` and `{host}` read the same there.
	const name = bulkSystemName(run.targetSystem, i18n);
	const vars = {
		provider: name,
		host: name,
		cap: bulkUsd(run.costCapUsd ?? 0),
		spent: bulkUsd(run.costUsd),
		namespace: BULK_METAFIELD_NAMESPACE,
	};
	const tier = managed === false ? 'selfhost' : 'managed';
	// A judged run's `unavailable` may also be its model; a run without a judge has none to blame.
	const judgedUnavailable = key === 'unavailable' && run.judge !== null;
	const beforeKey = key === 'blocked' || key === 'spendLimit' ? `bulk.halt.${key}_before_${tier}`
		: judgedUnavailable ? 'bulk.halt.unavailable_judge_before'
		// A Shopify list narrows by product type or vendor; any other list only where its source splits (U-186).
		: key === 'listTooLarge' && (run.listForm === 'shopify' || run.listForm === 'shopify_filtered') ? 'bulk.halt.listTooLarge_before_shopify'
		: `bulk.halt.${key}_before`;
	// A step that promises going on stands only where the page offers to go on (ux U-105 L1): a
	// run that cannot be moved on as it is gets the warning's way instead.
	const offersRestart = !BULK_NO_RESTART_BUTTON.has(bulkRestartKind(run) ?? 'none');
	// "Check the targets with an error in the preview" only where the preview marks one.
	if (key === 'consecutiveFailures' && !failureMarked) return { cause: i18n.tf(`bulk.halt.${key}`, vars), before: null };
	const before = BULK_BEFORE_PROMISES_GOING_ON.has(beforeKey) && !offersRestart ? beforeKey : i18n.tf(beforeKey, vars);
	// A read or judging run turned off by the lynox team wrote nothing: its own sentence says so.
	const causeKey = judgedUnavailable ? 'bulk.halt.unavailable_judge' : key === 'bulkRunsOff' ? 'bulk.halt.bulkRunsOff_read' : `bulk.halt.${key}`;
	return { cause: i18n.tf(causeKey, vars), before: before === beforeKey ? null : before };
}

/** A write run's halts that writing on moves on from, each with its own sentence on the page. */
const BULK_RESUME_WRITE = new Set([
	'runUnrecorded', 'unavailable', 'timeBudget', 'stoppedByOwner', 'unrecorded', 'unauthorized', 'credential', 'blocked',
	'forbiddenWrite', 'forbiddenRead',
	'expired', 'failureRate', 'consecutiveFailures', 'shopifyWriteOff', 'markupAddedByShop',
	'storeAccessEnded', 'storeClientMisnamed',
	'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable', 'bulkRunsOff',
	// A form that became unmeasured after an approval that did not confirm it: writing on with the
	// owner's confirmation gets past it (the page asks for it, `bulkResumeNeedsConfirm`).
	'writeFormUnconfirmed',
]);
/** Whether writing on a run asks the owner to confirm an unmeasured form first: the run halted
 *  because no approval confirmed the form it writes, or the engine says it asks for it. */
export function bulkResumeNeedsConfirm(run: Pick<BulkRunDetailData, 'haltKey'> & Partial<Pick<BulkRunDetailData, 'writeFormAsks'>>): boolean {
	return run.haltKey === 'writeFormUnconfirmed' || run.writeFormAsks === true;
}
/** Whether approving an undo asks the owner to confirm an unmeasured form first: only where the
 *  engine says so. An undo's form is measured on what it writes back, and the confirmation its
 *  chain's run gave holds for it, which only the engine can tell. */
export function bulkUndoNeedsConfirm(run: Pick<BulkRunDetailData, 'writeForm'> & Partial<Pick<BulkRunDetailData, 'writeFormAsks'>>): boolean {
	return run.writeForm === 'unmeasured' && run.writeFormAsks === true;
}
/** Halts writing on would not get past: the run has changed since it was approved (the engine
 *  refuses), or a target lies outside what it may write (it would halt there again), or a target
 *  sets a WooCommerce field lynox cannot read as stored (the send refuses it again). */
// `ownerOnly` (an owner-only halt as another reader reads it, U-752) stands in no such set on purpose:
// one of the causes behind it lets the owner write on and the other does not, and the reader is told
// only that the run cannot go on for now.
const BULK_RESUME_NONE = new Set(['checksum', 'contract', 'consentOutdated', 'storeRequestRefused', 'productWriteNotAsked', 'markupRuleChanged', 'priceRuleChanged', 'connectionErasing', 'containedTarget', 'targetCollectionChanged', 'shownFormOnly']);

/** The fields a connection does not cover yet, by name with their article, joined with "und"/"and";
 *  "these fields" where one has no name on this page (U-281). */
export function bulkConsentFields(fields: readonly string[] | null | undefined, i18n: BulkI18n): string {
	const known = new Set(['title', 'descriptionHtml', 'seo_title', 'seo_description', 'alt']);
	const list = fields ?? [];
	if (list.length === 0 || list.some((f) => !known.has(f))) return i18n.t('bulk.consent.fields_other');
	const names = list.map((f) => i18n.t(`bulk.consent.field.${f}`));
	return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} ${i18n.t('bulk.consent.and')} ${names[names.length - 1]!}`;
}

/** How an approved run that halted goes on: write on (`write`), write on under a higher maximum
 *  (`max`), only check the targets an earlier send left unclear (`check`: the next pass would send
 *  nothing and only read those at the provider; offered again after a check that did not find
 *  them, since a change can arrive late), not at all because the run would send nothing more
 *  (`nothing`: every target left had changed at the provider since its send, a conflict), or not
 *  at all because the run changed (`none`). A run at its maximum whose probe
 *  holds is offered `max`: a higher maximum checks them too. Null for a run that did not halt while writing, for one at its
 *  probe (it has its own way on), and on a halt this page has no sentence for: then it shows the
 *  engine's reason and offers nothing. Null too where the engine would refuse the resume for want
 *  of a probe: without one, a run writes on only under a maximum of one target, so a higher
 *  maximum is refused, and so is writing on under a maximum above one. */
export type BulkResumeKind = 'write' | 'max' | 'check' | 'nothing' | 'none';

/** What the engine says writing on would do for a write run without a confirmed probe that halted
 *  at its maximum of one with nothing written and nothing unclear: `write` where its one send was
 *  answered and writing on sends a target again (the engine's `step` is `write_one`: the provider
 *  refused that change, and writing on sends it again, no other target, U-520); `nothing` where
 *  writing on sends nothing (`step` null: the target has changed at the provider since, or may not
 *  be sent). The engine judges each target; this page reads its answer and counts nothing itself.
 *  Null for any other run, an undo, and a run whose answer this page did not get. */
export function bulkFirstSendWay(
	run: Pick<BulkRunDetailData, 'haltKey' | 'probeConfirmed' | 'maxTargets' | 'changes' | 'sentUnknown'> & Partial<Pick<BulkRunDetailData, 'applied' | 'heads' | 'kind' | 'probeBlock'>>,
): 'write' | 'nothing' | null {
	if (run.kind === 'undo' || run.applied === undefined || run.probeBlock === undefined || run.probeBlock === null) return null;
	if (run.probeConfirmed || run.haltKey !== 'maxTargets' || (run.maxTargets ?? bulkWriting(run)) > 1) return null;
	if (run.sentUnknown !== 0 || bulkWroteCount({ applied: run.applied, heads: run.heads }) !== 0) return null;
	return run.probeBlock.step === 'write_one' ? 'write' : run.probeBlock.step === null ? 'nothing' : null;
}

export function bulkResumeKind(
	run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'probe' | 'haltReason' | 'probeConfirmed' | 'maxTargets' | 'changes' | 'sentUnknown' | 'resumeSends' | 'resumeTries' | 'resumeOpen' | 'conflicts'> & Partial<Pick<BulkRunDetailData, 'applied' | 'heads' | 'kind' | 'probeBlock'>>,
): BulkResumeKind | null {
	if ((run.phase !== 'approved' && run.phase !== 'writing') || run.haltKey === null || bulkAtProbe(run)) return null;
	if (BULK_RESUME_NONE.has(run.haltKey)) return 'none';
	// Every target left within the maximum (`resumeOpen === resumeTries`: none held back by it,
	// which writing on under a higher maximum would send), none of them sent to again, none still
	// unclear, and every one a conflict (`conflicts === resumeTries`, and some are left): each was
	// sent to without a clear answer and has a third value at the provider now. Not a target a
	// loop still holds within the claim bound, which is neither unclear on this page nor a conflict.
	if (BULK_RESUME_WRITE.has(run.haltKey) && run.resumeOpen === run.resumeTries && run.resumeSends === 0
		&& run.sentUnknown === 0 && run.conflicts > 0 && run.conflicts === run.resumeTries) return 'nothing';
	const narrow = (run.maxTargets ?? bulkWriting(run)) <= 1;
	if (run.sentUnknown > 0 && run.resumeSends === 0 && (run.haltKey === 'maxTargets' || BULK_RESUME_WRITE.has(run.haltKey))
		&& (run.probeConfirmed ? run.haltKey !== 'maxTargets' : narrow)) return 'check';
	const first = bulkFirstSendWay(run);
	if (first !== null) return first;
	if (!run.probeConfirmed && (run.haltKey === 'maxTargets' || !narrow)) return null;
	if (run.haltKey === 'maxTargets') return 'max';
	return BULK_RESUME_WRITE.has(run.haltKey) ? 'write' : null;
}

/**
 * The key of the line under writing on that says what stays (`bulk.resume.kept_*`), for a run that
 * writes on (`write`, `max`): null where the page shows none. The `_none` forms say nothing was
 * confirmed as written yet. One source for the line and for the cause above it, which leaves out
 * what this line says ({@link bulkHaltCause}).
 */
function bulkResumeKeptKey(
	run: Pick<BulkRunDetailData, 'maxTargets' | 'resumeTries' | 'resumeOpen' | 'applied' | 'heads' | 'haltKey' | 'probeConfirmed' | 'changes' | 'sentUnknown'> & Partial<Pick<BulkRunDetailData, 'kind' | 'probeBlock'>>,
	kind: BulkResumeKind,
): string | null {
	if (kind !== 'write' && kind !== 'max') return null;
	// The refused first send's sentence already says what writing on sends: that change, no other
	// target; "lynox now tries the remaining targets" would contradict it.
	if (bulkFirstSendWay(run) === 'write') return null;
	const verb = run.kind === 'undo' ? 'undo' : 'write';
	const capped = kind === 'max' || run.resumeTries < run.resumeOpen;
	// For an undo too: a target it found already back on the old value was not taken back by it.
	const written = bulkWroteCount(run);
	return `bulk.resume.kept_${verb}${written === 0 ? '_none' : ''}${capped ? '_capped' : ''}`;
}

/** Whether the page, refusing an undo as stale (`undo_stale`), says that what it took back stays
 *  (`bulk.resume.kept_undo_stays`): only where it took something back. The page renders that line
 *  by this, and the halt's cause leaves its own such sentence out by it ({@link bulkHaltCause}). */
export function bulkStaleUndoKeeps(run: Pick<BulkRunDetailData, 'applied' | 'heads'>, staleUndo: boolean): boolean {
	return staleUndo && bulkWroteCount(run) > 0;
}

/** How many targets the run's own writes reached: the head's written and taken back. A target
 *  found already holding its value (the head's `unchanged`) was not written by the run, by a write
 *  run or an undo alike, so a sentence that says what the run wrote stays does not count it. An
 *  engine that sends no head classes counts what it applied. */
export function bulkWroteCount(run: Pick<BulkRunDetailData, 'applied' | 'heads'>): number {
	return run.heads !== undefined ? run.heads.written + run.heads.takenBack : run.applied;
}

/** The page's own sentences for a write run's halt (`bulkResumeKind` not null): why it halted,
 *  what the owner can do first, and for a halt on failures how many failed so far and what the
 *  next pass may still fail. Every count comes from the engine: the page computes none of them. */
export function bulkResumeText(
	run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'probe' | 'haltReason' | 'probeConfirmed' | 'changes' | 'targetSystem' | 'maxTargets' | 'applied' | 'failed' | 'failedOnce' | 'failureLimit' | 'resumeOpen' | 'resumeTries' | 'sentUnknown' | 'resumeSends' | 'conflicts' | 'heads' | 'passUnclear'> & Partial<Pick<BulkRunDetailData, 'consentFields' | 'kind' | 'probeBlock'>>,
	managed: boolean | null,
	i18n: BulkI18n,
	/** How many targets the preview marks with a failure ({@link bulkShowsFailure}), or whether it
	 *  marks any where the count is not known: only then does the page tell the owner to check the
	 *  target or targets with an error in the preview, in the singular for exactly one. */
	failureMarked: boolean | number,
): { cause: string; before: string | null; check: string | null; after: string | null; kept: string | null; soFar: string | null; allows: string | null } | null {
	const kind = bulkResumeKind(run);
	if (kind === null) return null;
	const key = run.haltKey!;
	const name = bulkSystemName(run.targetSystem, i18n);
	const vars = { provider: name, host: name, max: String(run.maxTargets ?? 0) };
	const tier = managed === false ? 'selfhost' : 'managed';
	const limit = run.failureLimit;
	const open = run.resumeOpen;
	const failures = key === 'failureRate' || key === 'consecutiveFailures';
	// An undo takes its targets back: its own words wherever the sentence names the write (U-335).
	const verb = run.kind === 'undo' ? 'undo' : 'write';
	// A write's failure rate names this pass's failed and unclear targets; an undo keeps its own words.
	const cause = key === 'failureRate' ? (verb === 'write' ? bulkFailureRateCause(run, limit, i18n) : limit === 0 ? i18n.t(`bulk.halt.failureRate_${verb}0`) : i18n.tf(`bulk.halt.failureRate_${verb}`, { limit: String(limit) }))
		: key === 'consecutiveFailures' ? i18n.t(`bulk.halt.consecutiveFailures_${verb}`)
		: key === 'unrecorded' ? i18n.tf(`bulk.halt.unrecorded_${verb}`, vars)
		// Not the maximum but the provider stopped this run: its one send was refused (U-520).
		: key === 'maxTargets' && bulkFirstSendWay(run) === 'write' ? i18n.tf('bulk.halt.maxTargets_refused', vars)
		: key === 'maxTargets' && run.maxTargets === 1 ? i18n.t('bulk.halt.maxTargets_one')
		// Going on by checking: the cause leaves out "continue it here", the way follows the check.
		: key === 'shopifyWriteOff' && kind === 'check' ? i18n.t('bulk.halt.shopifyWriteOff_check')
		// "wrote nothing" only where nothing of the run was written or sent.
		: key === 'consentOutdated' ? i18n.tf(bulkHaltKeyOf(run, bulkWroteCount(run) === 0 && run.sentUnknown === 0 ? 'bulk.halt.consentOutdated' : 'bulk.halt.consentOutdated_more'), {
			field: bulkConsentFields(run.consentFields, i18n), path: `${i18n.t('nav.settings')} → ${i18n.t('settings.apis')}`,
		})
		: key === 'productWriteNotAsked' ? i18n.t(bulkHaltKeyOf(run, bulkWroteCount(run) === 0 && run.sentUnknown === 0 ? 'bulk.halt.productWriteNotAsked' : 'bulk.halt.productWriteNotAsked_more'))
		// An undo's way is to reset the values in WooCommerce, which the sentence names.
		: key === 'shownFormOnly' ? i18n.tf(bulkHaltKeyOf(run, 'bulk.halt.shownFormOnly'), { where: i18n.t('bulk.invalid.where_woocommerce') })
		: key === 'markupRuleChanged' ? i18n.t(bulkWroteCount(run) === 0 && run.sentUnknown === 0 ? 'bulk.halt.markupRuleChanged' : 'bulk.halt.markupRuleChanged_more')
		: key === 'priceRuleChanged' ? i18n.t(bulkWroteCount(run) === 0 && run.sentUnknown === 0 ? 'bulk.halt.priceRuleChanged' : 'bulk.halt.priceRuleChanged_more')
		: i18n.tf(bulkHaltKeyOf(run, `bulk.halt.${key}`), vars);
	// "Check the targets with an error in the preview" only where the preview marks one.
	const beforeKey = failures ? (failureMarked === false || failureMarked === 0 ? null : `bulk.halt.failures_before_${verb}${failureMarked === 1 ? '_one' : ''}`)
		: key === 'credential' ? 'bulk.halt.credential_before'
		: key === 'unauthorized' || key === 'unavailable' || key === 'forbiddenWrite' || key === 'forbiddenRead' ? `bulk.halt.${key}_before`
		: key === 'blocked' || key === 'shopifyWriteOff' ? `bulk.halt.${key}_before_${tier}`
		: key === 'markupAddedByShop' ? bulkHaltKeyOf(run, 'bulk.halt.markupAddedByShop_before')
		// Writing on meets the same refusal until the store is connected again or its profile fixed.
		: key === 'storeAccessEnded' || key === 'storeClientMisnamed' ? `bulk.halt.${key}_before`
		: BULK_STORE_CAUSES_GOING_ON.has(key) ? `bulk.halt.${key}_before`
		: key === 'bulkRunsOff' ? 'bulk.halt.bulkRunsOff_before'
		// What a value carries is the owner's to take out before the run is planned again; an undo
		// writes back what the store held, which has nothing to take out (U-232).
		: key === 'storeRequestRefused' && run.kind !== 'undo' ? 'bulk.halt.storeRequestRefused_before'
		: null;
	const before = beforeKey === null ? null : i18n.tf(beforeKey, vars);
	// What was written (or taken back) before the refused request stays; from it on nothing was
	// sent. Said only where something was: before the first target the cause says it all.
	const stays = key === 'storeRequestRefused' && bulkWroteCount(run) > 0 ? i18n.t(bulkHaltKeyOf(run, 'bulk.halt.storeRequestRefused_kept')) : null;
	if (kind === 'none') return { cause, before, check: null, after: null, kept: stays, soFar: null, allows: null };
	// Nothing to send: no step before writing on applies, and what is left needs a new run.
	// After the one answered send of a run without a probe, where the engine says every target it
	// could still send failed on what it would send: the other reason (a target changed at the
	// provider) does not hold, so the page names the one that does (U-520 N1).
	const secret = run.probeBlock?.stuck === 'secret' && bulkFirstSendWay(run) === 'nothing';
	// Turned off by the lynox team: the page says they work again, though nothing is left to continue with.
	const nothingBefore = key === 'bulkRunsOff' ? i18n.t('bulk.halt.bulkRunsOff_before_check') : null;
	if (kind === 'nothing') return { cause, before: nothingBefore, check: i18n.tf(`bulk.resume.nothing_left${run.kind === 'undo' ? '_undo' : secret ? '_secret' : ''}`, vars), after: null, kept: null, soFar: null, allows: null };
	// The next step is to check, not to continue: checking sends nothing, so the failures' "before
	// you continue writing" does not apply. What would stop the check too (no access, a host the
	// instance may not reach, Shopify bulk switched off) comes first and ends with checking; anything
	// else follows the check.
	if (kind === 'check') {
		const check = run.sentUnknown === 1 ? i18n.tf('bulk.resume.check_before', vars)
			: i18n.tf('bulk.resume.check_before_many', { ...vars, n: String(run.sentUnknown) });
		const first = key === 'unauthorized' ? 'bulk.halt.unauthorized_before_check'
			// The check reads too: an access that may not read cannot check either (U-551 N2). A refused
			// write needs no step before it, since checking sends nothing.
			: key === 'forbiddenRead' ? 'bulk.halt.forbiddenRead_before_check'
			: key === 'blocked' || key === 'shopifyWriteOff' ? `bulk.halt.${key}_before_check_${tier}`
			: key === 'credential' ? 'bulk.halt.credential_before'
			// A store whose access ended or whose profile names its app wrongly cannot be read either.
			: key === 'storeAccessEnded' || key === 'storeClientMisnamed' ? `bulk.halt.${key}_before_check`
			// A store refusing for its own cause refuses the check too, until the cause is gone.
			: BULK_STORE_CAUSES_GOING_ON.has(key) ? `bulk.halt.${key}_before_check`
			// Turned off by the lynox team: they work again, and checking is the way on.
			: key === 'bulkRunsOff' ? 'bulk.halt.bulkRunsOff_before_check'
			: null;
		const then = key === 'unavailable' ? 'bulk.halt.unavailable_before_check'
			: key === 'markupAddedByShop' ? bulkHaltKeyOf(run, 'bulk.halt.markupAddedByShop_before')
			: null;
		return { cause, before: first === null ? null : i18n.tf(first, vars), check, after: then === null ? null : i18n.tf(then, vars), kept: null, soFar: null, allows: null };
	}
	// "All the rest" holds only when the approved maximum does not stop the pass first; a run
	// written on under a new maximum is bounded by that one. With no target confirmed as written,
	// nothing is said to stay: a write sent and failed may still have reached its target, which the
	// next try reads first and counts as written. A target found already holding its value was not
	// written by the run (the head's `unchanged`), so it does not count: the applied ones less those
	// are the head's written and taken back.
	const keptKey = bulkResumeKeptKey(run, kind);
	const kept = keptKey === null ? null : i18n.t(keptKey);
	if (!failures) return { cause, before, check: null, after: null, kept, soFar: null, allows: null };
	const f = run.failed;
	// The counting sentence only where it adds a number: not where every target that failed so far
	// is the one or the ones the cause already counts in this pass (U-573).
	if (run.failedOnce !== null && run.failedOnce === bulkCauseFailedCount(run, key, verb, limit)) {
		return { cause, before, check: null, after: null, kept, soFar: null, allows: bulkResumeAllows(limit, open, i18n, run.kind === 'undo') };
	}
	const soFar = run.failedOnce === null
		? (f === 1 ? i18n.t('bulk.resume.failed_so_far_at_least_one') : i18n.tf('bulk.resume.failed_so_far_at_least', { n: String(f) }))
		: (run.failedOnce === 1 ? i18n.t('bulk.resume.failed_so_far_one') : i18n.tf('bulk.resume.failed_so_far', { n: String(run.failedOnce) }));
	return { cause, before, check: null, after: null, kept, soFar, allows: bulkResumeAllows(limit, open, i18n, run.kind === 'undo') };
}

/** How many failed targets the cause of a halt on failures names as the whole count ({@link bulkResumeText}):
 *  one, where the sentence says a single target could not be written or taken back; null wherever it
 *  names a limit ("more than {limit}"), unclear sends, or no number. A pass with unclear sends is never
 *  that one: the engine counts an unclear send among the targets failed so far as well. */
function bulkCauseFailedCount(run: Pick<BulkRunDetailData, 'heads' | 'passUnclear'>, key: string, verb: 'write' | 'undo', limit: number): number | null {
	if (key !== 'failureRate' || limit !== 0) return null;
	// A write's cause counts this pass's failed and unclear targets apart where both are known.
	if (verb === 'write' && run.heads?.failed !== undefined && run.passUnclear !== undefined && run.passUnclear !== 0) return null;
	return 1;
}

/** Why a write run halted on its failure rate, with this pass's numbers: the targets that failed
 *  now (`heads.failed`) and those whose send is unclear (`passUnclear`). A timeout counts toward
 *  the halt, but it is not a target that could not be written. An older engine without these
 *  counts gets the sentence on the limit. */
function bulkFailureRateCause(run: Pick<BulkRunDetailData, 'heads' | 'passUnclear'>, limit: number, i18n: BulkI18n): string {
	const f = run.heads?.failed;
	const u = run.passUnclear;
	if (f === undefined || u === undefined || u === 0) {
		return limit === 0 ? i18n.t('bulk.halt.failureRate_write0') : i18n.tf('bulk.halt.failureRate_write', { limit: String(limit) });
	}
	if (f === 0) return u === 1 ? i18n.t('bulk.halt.failureRate_unclear_one') : i18n.tf('bulk.halt.failureRate_unclear', { n: String(u) });
	return i18n.tf(`bulk.halt.failureRate_mixed_${f === 1 ? 'f1' : 'fn'}_${u === 1 ? 'u1' : 'un'}`, { f: String(f), u: String(u) });
}

/** Whether the preview marks this target with a failure: a write or read failure the row shows
 *  as such ({@link bulkShowsTargetError}), under its diff or in its place. A conflict and a send
 *  without a clear answer are not failures. A target left out after its second failed read shows
 *  that read's failure too. */
export function bulkShowsFailure(target: Pick<BulkTarget, 'error' | 'change' | 'diff' | 'applied'>): boolean {
	if (target.change === 'invalid') return target.error === 'read_failed';
	return bulkShowsTargetError(target) && target.error !== 'conflict' && target.error !== 'sent_unknown';
}

/** The error codes a target still to write can carry, each with its own sentence under
 *  `bulk.target_error.`: a read in planning that failed once, and every write failure. */
const BULK_TARGET_ERROR_CODES: ReadonlySet<string> = new Set([
	'read_failed', 'write_failed', 'forbidden', 'path_changed', 'redirect', 'secret', 'conflict', 'sent_unknown',
]);
/** The codes that come before or after a send: their sentence says whether the change may have
 *  arrived, by whether a send to the target has no clear answer ({@link BulkTarget.sendUnclear}). */
const BULK_TARGET_ERROR_SENT: ReadonlySet<string> = new Set(['write_failed', 'redirect']);
/** The errors of a send left open: a target a rollback or an undo settled reads as standing before. */
const BULK_TARGET_ERROR_SETTLES: ReadonlySet<string> = new Set(['write_failed', 'redirect', 'sent_unknown']);

/** Whether a preview row shows its target's error as a sentence ({@link bulkTargetErrorText}):
 *  under the diff, or in its place where there is none. Not on a target left out at planning,
 *  which shows its reason instead, and not on a target recorded as applied: its error is one a
 *  loop that lost its claim left on it, not the target's. */
export function bulkShowsTargetError(target: Pick<BulkTarget, 'error' | 'change' | 'diff' | 'applied'>): boolean {
	return target.error !== null && target.change !== 'invalid' && target.applied !== true;
}

/** The sentence a preview row shows for a target's error. A code this page does not know reads
 *  as a neutral sentence, never as the code itself. A failed write or a redirect says the change
 *  did not arrive only where the engine says no send to the target is unclear; an engine that
 *  does not say gets the sentence that leaves it open, which claims less. A local run (no host)
 *  has no provider to check: its open failed write points to the target itself. On a local run
 *  a failed write is open unless a rollback settled it: its writer may throw after it wrote, and
 *  the engine still counts that send as refused, so no unclear send there does not mean the change
 *  did not arrive. A target a rollback or an undo settled reads as standing before, first. A
 *  target a finished undo found as before while the run's send may still land says how to take
 *  that change back: check at the provider, and undo the run again if it is there. */
export function bulkTargetErrorText(target: Pick<BulkTarget, 'error' | 'sendUnclear'> & Partial<Pick<BulkTarget, 'undone' | 'applied' | 'undoFoundBefore'>>, local: boolean, i18n: Pick<BulkI18n, 't'>): string {
	const error = target.error ?? '';
	if (!BULK_TARGET_ERROR_CODES.has(error)) return i18n.t('bulk.target_error.other');
	// A send left open that a rollback or an undo settled since: it wrote the value back or found
	// it there, so the target stands as before, whether the send arrived or not. Said as such, not
	// as open (U-424). Only a write run's page lists its targets past the approval, so the sentence
	// names the run.
	if (BULK_TARGET_ERROR_SETTLES.has(error) && target.undone === true && target.applied !== true) {
		return i18n.t(`bulk.target_error.${error}_settled`);
	}
	// The owner wanted the run taken back, and the undo found the old value, but the run's own send
	// may still land: said as such, with the way back, not only as open.
	if (BULK_TARGET_ERROR_SETTLES.has(error) && target.undoFoundBefore === true && target.undone !== true && target.applied !== true && !local) {
		return i18n.t(`bulk.target_error.${error}_undo_unchanged`);
	}
	if (BULK_TARGET_ERROR_SENT.has(error) && target.sendUnclear === false && !local) return i18n.t(`bulk.target_error.${error}_not_arrived`);
	return i18n.t(`bulk.target_error.${error}${local && error === 'write_failed' ? '_local' : ''}`);
}

/** What writing on lets fail before the run stops again. The next pass's failures are bounded
 *  by the open targets, not by the approved maximum: a target can fail before it is sent to.
 *  Null with nothing open: writing on then only ends the run. */
function bulkResumeAllows(limit: number, open: number, i18n: BulkI18n, undo: boolean): string | null {
	if (open === 0) return null;
	// An undo's sentence says "continuing", not "writing on" (U-335).
	const k = (key: string): string => `bulk.resume.${key}${undo ? '_undo' : ''}`;
	if (limit < open) {
		if (limit === 0) return i18n.t(k('allows_again_zero'));
		if (limit === 1) return i18n.t(k('allows_again_one'));
		// Up to two, three in a row cannot come first: the third failure passes the limit too.
		if (limit === 2) return i18n.tf(k('allows_again_few'), { limit: String(limit) });
		return i18n.tf(k('allows_again'), { limit: String(limit) });
	}
	if (open >= 3) return i18n.t(k('allows_only_consecutive'));
	return open === 1 ? i18n.t(k('allows_no_failure_stop_one')) : i18n.tf(k('allows_no_failure_stop'), { open: String(open) });
}

/** Whether the page shows the sentence that continuing does not help beside a halt no resume moves
 *  on. Not where the halt's own sentence says it and names the way: for a WooCommerce field lynox
 *  cannot read as stored, the undo's sentence (start the undo again) would be wrong, as a new undo
 *  halts at the same target. */
export function bulkResumeNoneShown(haltKey: string | null): boolean {
	return haltKey !== 'shownFormOnly';
}

/** The words of a halted run's resume that do not depend on why it halted: its button, the
 *  sentence that continuing approves it again, and the sentence where continuing does not help,
 *  split around the link to the run an undo takes back. An undo has its own (U-335): it takes
 *  targets back, and it is started again only from the page of the run it undoes. */
export function bulkResumeWords(run: Pick<BulkRun, 'kind' | 'haltKey'>, i18n: Pick<BulkI18n, 't'>): {
	button: string; window: string; none: { before: string; link: string | null; after: string };
} {
	if (run.kind !== 'undo') {
		return { button: i18n.t('bulk.resume.write'), window: i18n.t('bulk.resume.window'), none: { before: i18n.t('bulk.resume.none'), link: null, after: '' } };
	}
	// A halt that names its own step first (reconnect the store) is followed by starting again "afterwards" (U-335).
	const [before = '', after = ''] = i18n.t(run.haltKey === 'consentOutdated' ? 'bulk.resume.none_undo_after' : 'bulk.resume.none_undo').split('{link}');
	return { button: i18n.t('bulk.resume.write_undo'), window: i18n.t('bulk.resume.window_undo'), none: { before, link: i18n.t('bulk.resume.none_undo_link'), after } };
}

/** The maximum a run halted at its maximum writes on with, or null: a whole number above the
 *  current maximum and at most every target it writes. The same maximum would halt it at once. */
export function bulkResumeMax(input: unknown, current: number | null, all: number): number | null {
	const n = typeof input === 'number' ? input : typeof input === 'string' && /^\d+$/.test(input.trim()) ? Number(input.trim()) : Number.NaN;
	if (!Number.isInteger(n) || n < 1 || n > all || (current !== null && n <= current)) return null;
	return n;
}

/** The run fields that decide what the page says about unclear sends. */
type BulkSentUnknownRun = Pick<BulkRunDetailData, 'sentUnknown' | 'phase' | 'haltKey' | 'haltReason'> & Partial<Pick<BulkRunDetailData, 'undoFinished'>> & Partial<Pick<BulkRun, 'kind'>>;

/** The key of the sentence about unclear sends: a write's, an undo's while it still runs (it
 *  cannot be started again then, so the sentence only says that the way on follows once it
 *  stops), or a stopped undo's, which says to start it again from the run it undoes. */
function bulkSentUnknownKey(run: BulkSentUnknownRun): string {
	const n = run.sentUnknown === 1 ? 'one' : 'many';
	// After a finished undo the owner wants the change gone: one that still lands is undone again.
	if (run.kind !== 'undo') return `bulk.sent_unknown.${n}${run.undoFinished === true ? '_after_undo' : ''}`;
	return `bulk.sent_unknown.${n}_undo${bulkEngineWorking(run) ? '_running' : ''}`;
}

/** What the page says about the targets an earlier send reached without a clear answer, or
 *  null when there are none. It hangs on their number and on the kind of run alone: the same on
 *  every halt, on a finished run, and for every run size. A write sends the owner to the chat to
 *  plan it again; an undo is not planned there. A stopped undo says to start it again from the
 *  run it undoes, whose new pass reads each target first and sends only where the change still
 *  stands; a mandate reads that the owner does that (`view`, {@link bulkMandateI18n}). An undo
 *  that still runs says only that the way on follows once it stops: starting it again is refused
 *  while it runs. The link words stand unlinked here; {@link bulkSentUnknownParts} links them. */
export function bulkSentUnknownText(run: BulkSentUnknownRun, i18n: BulkI18n): string | null {
	if (run.sentUnknown <= 0) return null;
	return i18n.tf(bulkSentUnknownKey(run), { count: String(run.sentUnknown), link: i18n.t('bulk.resume.none_undo_link') });
}

/** A stopped undo's sentence about unclear sends, split around the words the page links to the
 *  run it undoes. Null for a write, for no unclear send, for an undo that still runs (its sentence
 *  names no page), and for an undo that names no run (its sentence then stands as
 *  {@link bulkSentUnknownText} words it). */
export function bulkSentUnknownParts(
	run: BulkSentUnknownRun & Pick<BulkRun, 'sourceRunId'>,
	i18n: BulkI18n,
): { before: string; link: string; after: string } | null {
	if (run.kind !== 'undo' || run.sentUnknown <= 0 || run.sourceRunId === null || bulkEngineWorking(run)) return null;
	const [before = '', after = ''] = i18n.tf(bulkSentUnknownKey(run), { count: String(run.sentUnknown) }).split('{link}');
	return { before, link: i18n.t('bulk.resume.none_undo_link'), after };
}

/** A finished undo's sentence about the targets it could not take back, split around the words
 *  the page links to the run it undoes: their sends failed, so they still hold values of that run,
 *  and a new undo from that run's page reads each target first and takes back what is still there.
 *  A failed target whose send is unclear (`passUnclear`, both at once) has its own sentence
 *  ({@link bulkSentUnknownParts}), so this one counts the rest. Null for a
 *  write, for an undo that is not done (a halted one is resumed, not planned anew), an atomic one
 *  (it rolls back as a whole), and one without such a target or a run it undoes. */
export function bulkUndoFailedParts(
	run: Pick<BulkRun, 'kind' | 'phase' | 'atomic' | 'failed' | 'sourceRunId'> & Pick<BulkRunDetailData, 'passUnclear'>,
	i18n: BulkI18n,
): { before: string; link: string; after: string } | null {
	const n = run.failed - (run.passUnclear ?? 0);
	if (run.kind !== 'undo' || run.phase !== 'done' || run.atomic || n <= 0 || run.sourceRunId === null) return null;
	const [before = '', after = ''] = i18n.tf(bulkOne('bulk.undo_failed', n), { count: String(n) }).split('{link}');
	return { before, link: i18n.t('bulk.resume.none_undo_link'), after };
}

/** Whether `/api/config` says this is a managed instance: its config carries `managed` (the
 *  billing tier) only there, and a self-hosted one has no such field. Unknown (null) when the
 *  answer is not a config: a refused or failed request carries an error body, which has no tier
 *  either and would read as self-hosted. */
export function bulkManagedOf(ok: boolean, data: unknown): boolean | null {
	if (!ok || typeof data !== 'object' || data === null) return null;
	return !!(data as Record<string, unknown>)['managed'];
}

/** An amount in US dollars as the halt sentences show it, without a currency sign: to the cent,
 *  and to the hundredth of a cent below one cent, so a small spend is not shown as nothing. */
export function bulkUsd(usd: number): string {
	return usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2);
}

/** The spend limit a run halted on its limit restarts with, or null: an amount `bulkCostCap`
 *  takes, and above the current limit. A limit just above what is spent would halt again at once:
 *  the run halts before a target whose worst case could cross it. */
export function bulkRestartCap(input: string, current: number | null): number | null {
	const cap = bulkCostCap(input);
	return cap === null || (current !== null && cap <= current) ? null : cap;
}

/** A merge of two contacts as `GET /api/merges` lists it. */
export interface BulkMerge {
	id: string;
	createdAt: string;
	dupName: string;
	canonicalName: string;
	applied: boolean;
	inEffect: boolean;
	superseded: boolean;
	dataStoreRows: number;
	threadRows: number;
}

/** A merge's status chip (`bulk.merges.<state>`). A merge that crashed half way never took
 *  effect, so it is not "no longer" in effect. */
export function bulkMergeState(m: Pick<BulkMerge, 'applied' | 'inEffect' | 'superseded'>): 'not_completed' | 'in_effect' | 'superseded' | 'not_in_effect' {
	if (!m.applied) return 'not_completed';
	if (m.inEffect) return 'in_effect';
	return m.superseded ? 'superseded' : 'not_in_effect';
}

/** What a merge moved over, each count in its own form: „1 Datenzeile, 3 Gespräche“. */
export function bulkMergeLinkedText(m: Pick<BulkMerge, 'dataStoreRows' | 'threadRows'>, i18n: Pick<BulkI18n, 'tf'>): string {
	const rows = i18n.tf(bulkOne('bulk.merges.rows', m.dataStoreRows), { n: String(m.dataStoreRows) });
	const threads = i18n.tf(bulkOne('bulk.merges.threads', m.threadRows), { n: String(m.threadRows) });
	return i18n.tf('bulk.merges.linked', { rows, threads });
}

/** Whether the page offers "Take back" for a merge: only one that completed and is in effect.
 *  A merge that crashed after the contact graph is in effect in the graph and still not
 *  completed (`applied: false`), and the route refuses it. */
export function bulkMergeTakeable(m: Pick<BulkMerge, 'applied' | 'inEffect'>): boolean {
	return m.applied && m.inEffect;
}

/** The rollback route's codes (`MERGE_REFUSAL_CODES` in the engine), each with its sentence. */
const BULK_MERGE_REFUSALS = new Map<unknown, string>([
	['merge_not_found', 'not_found'],
	['merge_not_applied', 'not_applied'],
	['merge_missing', 'missing'],
	['merge_superseded', 'superseded'],
	['merge_not_in_effect', 'not_in_effect'],
	['merge_unavailable', 'unavailable'],
	['merge_partial', 'partial'],
	['merge_failed', 'failed'],
]);

/** What the page says after "Yes, take it back", read from the route's status and code, never
 *  from its English sentence. `merges`: the list as loaded after the answer. A chain names the
 *  merge in the way only when the route names it AND that merge is in the list, so the owner
 *  can find it there (`goTo`); a chain the route could not name is the dead end. An answer
 *  the page cannot read says it is not certain what came of it. */
export function bulkMergeAnswer(
	status: number,
	body: unknown,
	merge: Pick<BulkMerge, 'id' | 'dupName' | 'canonicalName'>,
	merges: readonly Pick<BulkMerge, 'id' | 'dupName' | 'canonicalName' | 'applied' | 'inEffect'>[],
	i18n: BulkI18n,
): { text: string; ok: boolean; goTo: string | null } {
	const names = { dup: bulkIsolatedName(merge.dupName), canonical: bulkIsolatedName(merge.canonicalName) };
	if (status >= 200 && status < 300) return { text: i18n.tf('bulk.merges.done', names), ok: true, goTo: null };
	const said = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
	const refused = (key: string): { text: string; ok: boolean; goTo: string | null } =>
		({ text: i18n.tf(`bulk.merges.refused.${key}`, names), ok: false, goTo: null });
	// The owner-only refusal carries no code. A 403 with one (an access that has ended) is
	// refused before the route as well: nothing was taken back, for another reason.
	if (status === 403) return refused(said['code'] === undefined ? 'forbidden' : 'failed');
	if (said['code'] === 'merge_chained') {
		if (typeof said['blocking'] !== 'string') return refused('chained_unnamed');
		// Named by the route, but in the list as loaded after the answer it is gone or no longer
		// one to take back (taken back in another tab, say): the step named is not there now.
		const blocking = merges.find((m) => m.id === said['blocking'] && m.id !== merge.id && bulkMergeTakeable(m));
		if (!blocking) return refused('chained_changed');
		return {
			text: i18n.tf('bulk.merges.refused.chained_named', { dup2: bulkIsolatedName(blocking.dupName), canonical2: bulkIsolatedName(blocking.canonicalName) }),
			ok: false,
			goTo: blocking.id,
		};
	}
	const key = BULK_MERGE_REFUSALS.get(said['code']);
	return refused(key ?? 'unclear');
}

/** Text the owner reads before a run acts on it, every hidden character shown as its code point
 *  (see `visible-text.ts`, which the approval queue shares). */
export const bulkVisibleText: (text: string) => string = visibleText;
/** A name (a field's key) with every hidden character shown, also the ones running text keeps in
 *  place between letters (a joiner, a soft hyphen, a direction mark): a key is a name, not running
 *  text, so `pri` + ZWNJ + `ce` must not read as `price` (as the engine checks keys). */
export function bulkVisibleName(name: string): string {
	return visibleText(name, { inPlace: false });
}

/** A name inside a sentence (a list filter's value, a merge's name): shown as a name
 *  ({@link bulkVisibleName}), and isolated from the text around it (FSI … PDI, U-610), so a name
 *  written right to left cannot pull the words or the other name beside it out of their order. */
export function bulkIsolatedName(name: string): string {
	return `\u2068${bulkVisibleName(name)}\u2069`;
}

/** The widest part of a field's own name, in columns of the monospace font, that stays whole in its
 *  box (U-597): a column is at least as wide as such a part, so it never breaks inside. A wider part
 *  breaks where the line ends; held whole it would push the table past the screen. About the width a
 *  390 px screen leaves the value column when the target's column gives up its room. */
export const BULK_FIELD_PART_WHOLE_MAX = 24;

/** Characters a monospace font may draw two columns wide: East Asian wide and fullwidth forms, emoji and
 *  the symbol blocks around them. Counting a narrow one twice only lets its part break a little sooner. */
const WIDE_CHAR = /[\u1100-\u115F\u2600-\u27BF\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F000}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;

/** Whether a part of a field's own name stays whole in its box: its width in monospace columns, a wide
 *  character counted twice, is at most {@link BULK_FIELD_PART_WHOLE_MAX}. */
export function bulkFieldPartWhole(part: string): boolean {
	let width = 0;
	for (const ch of part) width += WIDE_CHAR.test(ch) ? 2 : 1;
	return width <= BULK_FIELD_PART_WHOLE_MAX;
}

/** Above this length a key is not cut: a part per separator would cost a node each, without bound.
 *  Measured on the key as stored, never on its shown form (U-610): a hidden character counts once,
 *  not as the length of its mark. */
export const BULK_KEY_PARTS_MAX = 256;

/** A target key, shown by `show`, cut after each hyphen, dot and underscore, where it may break
 *  (U-341). A key longer than {@link BULK_KEY_PARTS_MAX} as stored stays whole: in the table its
 *  column grows, in the list of what an undo deletes it wraps where it would leave its box. A
 *  hidden character's mark holds no separator, so it cuts the shown key where the stored one is cut. */
export function bulkKeyParts(key: string, show: (text: string) => string): string[] {
	const shown = show(key);
	if (key.length > BULK_KEY_PARTS_MAX) return [shown];
	return shown.split(/(?<=[-._])/);
}

/** A field name, shown by `show`, in parts, each a place its box may break after: an underscore or
 *  a dot. A hyphen is no such place; the page glues it to the character after it (`HyphenGlue`,
 *  U-387). A name longer than {@link BULK_KEY_PARTS_MAX} as stored stays whole. */
export function bulkFieldNameParts(name: string, show: (text: string) => string): string[] {
	const shown = show(name);
	if (name.length > BULK_KEY_PARTS_MAX) return [shown];
	// Cut between the characters a reader sees, so a mark that follows a dot or an underscore (an
	// accent) stays with it rather than opening the next part on its own.
	const parts: string[] = [];
	let part = '';
	for (const g of graphemes(shown)) {
		part += g;
		if (g[0] === '.' || g[0] === '_') { parts.push(part); part = ''; }
	}
	if (part !== '' || parts.length === 0) parts.push(part);
	return parts;
}

/** How a target's name or key fits its column (U-387). On a narrow screen a piece longer than the line
 *  breaks inside it (`anywhere`, which also lets the table shrink to the screen). From `sm` the name
 *  column is capped (at most 20rem and 30% of the viewport, about 40% of the table) so the values the
 *  owner checks keep their room; a piece longer than the cap breaks inside it, one that fits never does
 *  (`break-word` keeps the column at least as wide as such a piece). */
export const BULK_NAME_FIT = '[overflow-wrap:anywhere] sm:max-w-[min(20rem,30vw)] sm:[overflow-wrap:break-word]';

/** A target's name (a product's title) cut where it may break inside its box (U-387): after a space,
 *  a slash, a dot or an underscore, never at a hyphen. Each piece keeps what ends it: the spaces after
 *  it, and a run of separators whole. No cut after a dot or a slash between two digits (`1.5 kg`, `3/4`
 *  read as one number), and none after separators that open a word (`.NET`, a loose dot). A name above
 *  {@link BULK_KEY_PARTS_MAX} characters stays one piece. */
export function bulkNameParts(name: string): string[] {
	if (name.length > BULK_KEY_PARTS_MAX) return [name];
	// Each tests a reader's character by its first code point: the marks after it do not change it.
	const sep = /^[./_]/;
	const space = /^\s/;
	const digit = /^\p{Nd}/u;
	// Cut between the characters a reader sees, so a mark that follows a space or a separator (an
	// accent) stays with it rather than opening the next piece on its own.
	const g = graphemes(name);
	const pieces: string[] = [];
	let start = 0;
	for (let i = 0; i < g.length - 1; i++) {
		const c = g[i] ?? '';
		const next = g[i + 1] ?? '';
		const cut = space.test(c)
			? !space.test(next)
			: sep.test(c) && !sep.test(next) && !space.test(next)
				&& !(c !== '_' && digit.test(g[i - 1] ?? '') && digit.test(next))
				&& g.slice(start, i + 1).some((ch) => !sep.test(ch));
		if (cut) {
			pieces.push(g.slice(start, i + 1).join(''));
			start = i + 1;
		}
	}
	if (start < g.length) pieces.push(g.slice(start).join(''));
	return pieces;
}

/** At most this many characters of a refused link's domain on the page (U-311). */
export const BULK_LINK_DOMAIN_SHOWN_MAX = 64;
/** A refused link's domain as the page names it: visible as text, and cut with „…“ past
 *  {@link BULK_LINK_DOMAIN_SHOWN_MAX} characters, the „…“ counted. */
export function bulkLinkDomainShown(domain: string): string {
	const chars = [...bulkVisibleText(domain)];
	return chars.length <= BULK_LINK_DOMAIN_SHOWN_MAX ? chars.join('') : `${chars.slice(0, BULK_LINK_DOMAIN_SHOWN_MAX - 1).join('')}…`;
}

/** The start refusals of a run whose rule came from a saved artifact, by the engine's code. */
export const BULK_RULE_SOURCE_CODES: readonly string[] = ['rule_source_changed', 'rule_source_gone', 'rule_source_unreadable'];

/** An artifact's title as the page may name it: the one it had when the run was planned, or null
 *  when it had none (absent, not text, or only spaces). An access can write a title, so the page
 *  draws it as a value someone else wrote (`shownValue`, `MarkedLine`), never as its own words. */
export function bulkArtifactTitle(title: unknown): string | null {
	return typeof title === 'string' && title.trim() !== '' ? title : null;
}

/** The key of the owner's sentence for a start the engine refused because the rule's artifact
 *  changed, is gone or cannot be read now; null for any other code. `titled` picks the sentence
 *  that names the artifact by its planned title; one that cannot be read is never named. */
export function bulkRuleSourceKey(code: string | undefined, titled: boolean): string | null {
	if (code === 'rule_source_unreadable') return 'bulk.rule_source.unreadable';
	if (code !== 'rule_source_changed' && code !== 'rule_source_gone') return null;
	return `bulk.rule_source.${code === 'rule_source_changed' ? 'changed' : 'gone'}${titled ? '_titled' : ''}`;
}

/** The key of the sentence under a rule taken word for word from a saved artifact, in place of
 *  "lynox wrote this rule": at the start of judging, where judging goes on after a halt, or at the
 *  approval, named by its planned title when it had one. */
export function bulkRuleFromArtifactKey(step: 'start' | 'restart' | 'approve', titled: boolean): string {
	return `bulk.${step}.rule_from_artifact${titled ? '' : '_untitled'}`;
}

/** A list of more values than this is folded until the owner shows it all (ux U-175). */
export const BULK_LIST_FILTER_UNFOLDED_MAX = 5;
/** How many values a folded list shows before the count of the rest. */
const BULK_LIST_FILTER_FOLDED_SHOWN = 3;

/** How many values the folded filter line leaves out a click would show: every value of each
 *  list longer than {@link BULK_LIST_FILTER_UNFOLDED_MAX}, together. 0 when nothing folds. */
export function bulkListFilterFolded(filters: Readonly<Record<string, string | readonly string[]>> | null): number {
	if (filters === null) return 0;
	return Object.values(filters).reduce((n, v) => (typeof v !== 'string' && v.length > BULK_LIST_FILTER_UNFOLDED_MAX ? n + v.length : n), 0);
}

/** The line naming a filtered Shopify list's group, where the run is started and approved. The
 *  values are the planner's and name the scope the owner approves, so each is shown as a name and
 *  isolated ({@link bulkIsolatedName}). Null without a group.
 *  `folded` shows each list of more than {@link BULK_LIST_FILTER_UNFOLDED_MAX} values folded. */
export function bulkListFilterText(filters: Readonly<Record<string, string | readonly string[]>> | null, i18n: BulkI18n, folded = false): string | null {
	if (filters === null) return null;
	const values = bulkFilterValues(i18n, folded);
	const type = filters['product_type'];
	const vendor = filters['vendor'];
	// Products named by title stand alone: "the products", as two may share a title (U-670).
	const title = filters['title'];
	if (title !== undefined) return i18n.tf(typeof title === 'string' ? 'bulk.list.filter_title' : 'bulk.list.filter_titles', { titles: values(title) });
	if (type !== undefined && vendor !== undefined) return i18n.tf('bulk.list.filter_both', { type: values(type), vendor: values(vendor) });
	if (type !== undefined) return i18n.tf('bulk.list.filter_type', { type: values(type) });
	if (vendor !== undefined) return i18n.tf('bulk.list.filter_vendor', { vendor: values(vendor) });
	return null;
}

/** A filter's values for its line: every value in its own quotes, they are the scope the owner
 *  approves. Folded, a long list shows its first values and the count of the rest, so the line
 *  stays true (U-175). */
function bulkFilterValues(i18n: BulkI18n, folded: boolean): (v: string | readonly string[]) => string {
	return (v) => {
		const quoted = (typeof v === 'string' ? [v] : v).map((x) => i18n.tf('bulk.list.value', { value: bulkIsolatedName(x) }));
		if (folded && quoted.length > BULK_LIST_FILTER_UNFOLDED_MAX) {
			return `${quoted.slice(0, BULK_LIST_FILTER_FOLDED_SHOWN).join(', ')} ${i18n.tf('bulk.list.more', { n: String(quoted.length - BULK_LIST_FILTER_FOLDED_SHOWN) })}`;
		}
		return quoted.length === 1 ? quoted[0]! : `${quoted.slice(0, -1).join(', ')} ${i18n.t('bulk.list.or')} ${quoted[quoted.length - 1]!}`;
	};
}

/** The line naming the statuses a Shopify product list reads, under the group's line; `{}` is a
 *  list of every product. A store's search lists drafts, archived products and gift cards unless a
 *  status narrows it, and the targets name none of them as such. Null for a list that is not a
 *  store's products. A status filter naming every status narrows nothing, so it reads as no status
 *  filter: a planner asked for every product often lists all of them, and "only" beside the whole
 *  set would promise a narrowing there is not. */
export function bulkListStatusText(filters: Readonly<Record<string, string | readonly string[]>> | null, i18n: BulkI18n): string | null {
	// Products named by title: the title line names them, in whatever status they are.
	if (filters === null || filters['title'] !== undefined) return null;
	const status = filters['status'];
	if (status !== undefined) {
		const values = typeof status === 'string' ? [status] : status;
		// Exactly the four (four entries holding all four repeat none): a stored list with another
		// value or a repeat is one the engine reads nothing for, and its line names the values as they came.
		const everyStatus = values.length === BULK_STORE_STATUSES.length && BULK_STORE_STATUSES.every((s) => values.includes(s));
		if (!everyStatus) {
			const names = values.map((s) => bulkStatusName(s, i18n));
			return i18n.tf('bulk.list.filter_status', { status: bulkFilterValues(i18n, false)(names) });
		}
	}
	const group = filters['product_type'] !== undefined || filters['vendor'] !== undefined;
	return i18n.t(group ? 'bulk.list.any_status' : 'bulk.list.all_status');
}

/** The line naming the titles of a run over products named by title that no product of the run
 *  holds, above the targets where the run is approved (U-670): each title isolated in its own
 *  quotes, as the filter line names it; null when every title was found or the run names none. */
export function bulkTitlesNotFoundText(missing: readonly string[] | null | undefined, i18n: BulkI18n): string | null {
	if (!missing || missing.length === 0) return null;
	const quoted = missing.map((x) => i18n.tf('bulk.list.value', { value: bulkIsolatedName(x) }));
	return missing.length === 1
		? i18n.tf('bulk.list.title_not_found', { title: quoted[0]! })
		: i18n.tf('bulk.list.titles_not_found', { titles: quoted.join(', ') });
}

/** Every status a Shopify product can have, as the store's search spells them. */
const BULK_STORE_STATUSES: readonly string[] = ['active', 'draft', 'archived', 'unlisted'];

/** A Shopify product status by its name in the page's language; one no store has, as it came. */
function bulkStatusName(status: string, i18n: BulkI18n): string {
	return BULK_STORE_STATUSES.includes(status) ? i18n.t(`bulk.list.status.${status}`) : status;
}

/** The provider that serves a judge call, by name. */
export function bulkJudgeProviderName(provider: string): string {
	const names: Record<string, string> = { anthropic: 'Anthropic', vertex: 'Google Vertex', mistral: 'Mistral', fireworks: 'Fireworks' };
	return names[provider] ?? provider;
}

/** A judge as the start names it: „Anbieter · Modell“. */
export function bulkJudgeServedText(served: { provider: string; label: string }): string {
	return `${bulkJudgeProviderName(served.provider)} · ${served.label}`;
}

/** The spend limit the owner typed, in US dollars, or null when it is not an amount above zero
 *  to the cent. The value returned is what the start sends: the page shows the field, not a
 *  rounded copy of it. */
export function bulkCostCap(input: unknown): number | null {
	const text = typeof input === 'number' ? String(input) : typeof input === 'string' ? input.trim().replace(',', '.') : '';
	if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
	const usd = Number(text);
	return Number.isFinite(usd) && usd > 0 ? usd : null;
}

export type TargetDiff =
	| { kind: 'none' }
	| { kind: 'text'; from: number; removed: string[]; added: string[] }
	| { kind: 'fields'; fields: { field: string; before: unknown; after: unknown }[] };

export interface BulkTarget {
	seq: number;
	key: string;
	/** A Shopify product's title or a WooCommerce product's name as the store answered the preview's
	 *  read; on an image target of a Shopify image run, its product's title from the media list.
	 *  Optional: an older engine sends none, nor does any other target or a product without one.
	 *  Text, never markup. */
	title?: string | undefined;
	/** Another target of the run holds the same title: the page tells the two apart (U-685). */
	titleShared?: true | undefined;
	/** Beside `titleShared` only: the product's handle (a WooCommerce product's slug) as the same read answered. */
	handle?: string | undefined;
	/** An image target of a Shopify image run: where it sits, as the run's media list answered
	 *  ({@link BulkTargetImage}). Absent on every other target and from an older engine. */
	image?: BulkTargetImage | undefined;
	sentUnchanged?: string[] | undefined;
	/** The fields the verdict left unwritten, each with why, in the order of the rule's schema.
	 *  Absent where there is none, on a refused target and from an older engine. `missing`: with
	 *  `no_data` only, the judge's line on what the data do not give — model text, one line. */
	unwritten?: { field: string; reason: BulkUnwrittenReason; missing?: string | undefined }[] | undefined;
	/** On a translation run's target: per field, the text it translates, whole, `null` where none is
	 *  kept, and the locale of its language where the store named one. Absent on every other target
	 *  and from an older engine. */
	originals?: BulkOriginal[] | undefined;
	change: BulkChange;
	diff: TargetDiff;
	error: string | null;
	/** The owner took it out of the write before approving. */
	deselected: boolean;
	/** This run wrote it (not found already as planned). Optional: an older engine sends neither. */
	written?: boolean | undefined;
	/** The write found it already holding its planned value and sent nothing (the head's
	 *  unchanged): its row says so instead of a change. Set only where it holds. */
	found?: true | undefined;
	/** A rollback or an undo took this run's write back. */
	undone?: boolean | undefined;
	/** Beside an error on a target still to write only: recorded as applied. Optional: an older
	 *  engine sends it nowhere. */
	applied?: boolean | undefined;
	/** Beside an error on a target still to write only: a send to it has no clear answer, so the
	 *  change may have arrived. Optional: an older engine sends it nowhere. */
	sendUnclear?: boolean | undefined;
	/** Beside an error on an external write run's target only: a finished undo found it as before,
	 *  while this run's send has no clear answer, so the change may still arrive. Set only where it holds. */
	undoFoundBefore?: true | undefined;
	/** Written, and the store kept it with markup lynox did not send: the target the halt
	 *  `markupAddedByShop` is about. Set only where it holds. */
	shopAddedMarkup?: true | undefined;
	/** Written, and the store kept the description otherwise than sent, without outside markup. */
	hostRewrote?: true | undefined;
	/** With `before_has_shop_markup`: when the earlier write that left this description marked was
	 *  applied, or null where that run is no longer kept. */
	shopMarkedAt?: string | null | undefined;
	/** The fields behind a Shopify product page's SEO title and description whose text gains an `&`,
	 *  which a theme may show as `&amp;`. A note; nothing is refused. */
	seoEntityFields?: string[] | undefined;
	/** Refused for `shortcode_changed`: each field the shortcode check refuses, with its whole
	 *  planned value, for the owner to copy into the shop (1130). Set only where one holds. */
	refusedValues?: { field: string; value: string; codePoints?: number[] | undefined }[] | undefined;
	/** A data-store plan's refused target: the column it could not write, and the value it planned
	 *  for it unless that held a secret. Optional: an older engine sends none, nor any other run. */
	rejected?: { field: string; value?: unknown } | undefined;
	/** The target's row as the plan read it: on a refused data-store target, where the value the
	 *  column holds now is read. Optional: only what this page reads is typed. */
	before?: { absent: boolean; value?: unknown } | null | undefined;
	/** With `secret_in_context`: the field the judge only reads that held it, by its name. */
	contextField?: string | undefined;
	/** With `new_link_domain` or `new_link_domain_unread`: the domain the refused link points to, as the engine recorded it. */
	linkDomain?: string | undefined;
	/** With `verdict_invalid`: the field of the rule the model's answer broke, the rule's kind and
	 *  its bound, all from the rule (never the answer). Absent on older rows. */
	refusalDetail?: BulkRefusalDetail | undefined;
	/** Per HTML field an `update` target changes: the elements and comments its new value adds and
	 *  removes, each with its full value (PRD shopify-preset §20.2 item 5, sec-core M3). Computed by
	 *  the engine from the parser's tree; the page only lists it, as text. */
	markupChanges?: BulkFieldMarkupChange[] | undefined;
	/** Per text field an `update` or `create` target writes: the hidden characters it holds more of
	 *  than its before-image, where text may carry one and the page would not show it. Counted by
	 *  the engine; the page marks every occurrence of each in that field ({@link bulkHiddenSegments}). */
	hiddenAdds?: { field: string; codePoints: number[]; html?: true | undefined }[] | undefined;
	/** Per changed text field: the numbers and measures its new value states that neither the
	 *  before-image nor the target's read carries, with every place each stands in the value as
	 *  {@link bulkRawText} gives it (UTF-16 offsets, end excluded). */
	unsourced?: { field: string; spans: [number, number][]; words?: [number, number][] | undefined; claims: string[] }[] | undefined;
	/** How many entries {@link unsourcedList} has, or past its most how many claims: the chip's number. */
	unsourcedCount?: number | undefined;
	/** Every claim without a source the target states, in the words the text shows (U-638): what the
	 *  approval counts. Absent past the most a list shows ({@link unsourcedOver}). */
	unsourcedList?: { ids: string[]; excerpt: string }[] | undefined;
	/** What the page sends once the list came on screen; the engine takes it only for this list. */
	unsourcedHash?: string | undefined;
	/** Too many claims to list: the target is not approved while it is written. */
	unsourcedOver?: true | undefined;
	/** HTML fields not checked for hidden characters: too large or too complex to read. */
	hiddenUnchecked?: string[] | undefined;
	/** An undo's target that takes back a write never confirmed: of it, it is open whether the
	 *  change reached the provider, and the undo checks it first. Set only where it holds; an older
	 *  engine sends none. */
	undoOpen?: true | undefined;
}

/** One element or comment a new value adds or removes, as the engine's parser read it. */
export interface BulkMarkupItem {
	kind: 'element' | 'comment';
	namespace: string;
	element: string;
	attributes: (readonly [name: string, value: string])[];
	/** The raw text of an element that holds it (a `script`, a `style`), or a comment's text. */
	text: string | null;
	/** Inside a `template`'s content. */
	inTemplate: boolean;
}

export interface BulkFieldMarkupChange {
	field: string;
	added: BulkMarkupItem[];
	removed: BulkMarkupItem[];
	/** An added item lies outside what a write may add (the engine's allowlist): on an undo, markup
	 *  from before the run that it writes back. Optional: an older engine sends none. */
	addsOutsideAllowlist?: boolean | undefined;
	/** Every added item is one the engine can tell is harmless: the undo's
	 *  sentence then says only that it was there before. Absent (an older engine) reads as false. */
	addsOnlyPassive?: boolean | undefined;
	/** The value or its before-image is larger or nested deeper than the engine reads: nothing is
	 *  listed, and the note says so instead of calling the list complete. */
	unread?: boolean | undefined;
}

/** An element or comment as code text, every attribute with its whole value (sec-core M3: a
 *  rewrite must not hide what a link points to). Never markup: the page sets it as text. Hidden
 *  characters show as their marks (`bulkVisibleText`). A `"` in a value shows as `&quot;`, so a
 *  value cannot close its quote and seem to set a second attribute, and a `&` as `&amp;`, so a
 *  typed `&quot;` does not read as a quote; an element outside HTML
 *  carries its namespace (`svg:a`), so an SVG link does not read as an HTML one.
 *  Names are replaced the same way, and a `<` in them as `&lt;`, so an attribute named `x="y`
 *  does not read as an attribute with a value; a `:` in an HTML element's name shows as `&colon;`,
 *  so it does not read as a namespace. Names and values are not running text: every hidden
 *  character in them shows (`inPlace: false`), also one allowed between letters, so a soft hyphen
 *  in a link target is marked. A tab or line break in a name or value shows as its mark too, not
 *  as layout (a URL parser drops it, so a target broken over lines would read as its first line),
 *  and so does any space in a name other than the plain one: the tokenizer ends a name only at
 *  ASCII whitespace, so `a` + U+00A0 + `href` is one name that would read as two.
 *  The same holds in a value, except in one that is running text (`alt`, `title` and the like,
 *  BULK_MARKUP_PROSE_ATTRIBUTES): a list attribute (`rel`, `class`, `sandbox`) splits only at
 *  ASCII whitespace, so `nofollow` + U+00A0 + `noopener` is one token that would read as two, and
 *  an attribute not in that set is read as such a value.
 *  An element's text is running text only in an HTML `title` and `textarea` (BULK_MARKUP_PROSE_TEXT);
 *  in an SVG or MathML one and in every other element (`script`, `style`, `noscript`, `iframe`, and any the engine adds later)
 *  it is code or markup some reader renders, read as a value is: a joiner between letters is part
 *  of a name it uses, so it is marked as well, and in `style` so is any space other than the plain
 *  one, which CSS reads as part of a name (`.a` + U+00A0 + `b` is one class).
 *  A tab or line break shows as its mark in every text but script and style, whose layout is the
 *  code's: as layout it could make the text's end read as a second line of the list. The page
 *  draws every line of an item after its first one indented, so a line break kept in script or
 *  style and a long value the page wraps do not start where an item starts.
 *  The result is the line as the page shows it: it must not be passed through
 *  `bulkVisibleText` again, which would mark the marks. */
export function bulkMarkupItemText(item: BulkMarkupItem): string {
	return bulkMarkupItemParts(item).map((p) => p.text).join('');
}

/** Values that are running text, not names or lists of tokens: a space other than the plain one
 *  stays as it is in them. Every other attribute's value shows it as its mark. */
const BULK_MARKUP_PROSE_ATTRIBUTES = new Set([
	'alt', 'title', 'placeholder', 'label', 'abbr', 'summary',
	'aria-label', 'aria-description', 'aria-roledescription', 'aria-placeholder', 'aria-valuetext',
]);

/** HTML elements whose text is running text; the same names in SVG or MathML, and every other
 *  element, read as code (see {@link bulkMarkupItemText}). Only for an item in the HTML namespace. */
const BULK_MARKUP_PROSE_TEXT = new Set(['title', 'textarea']);

/** A piece of a markup line: the line's own syntax, or a name, a value or a text the item carries. */
export interface BulkMarkupPart {
	text: string;
	/** A name, value or text from the item: the page sets it apart (`bdi`), so letters written right
	 *  to left in it cannot carry the quotes, `=` and the next attribute out of their order. */
	own: boolean;
	/** The direction of its isolate: `ltr` for a name, a value that is not running text, and an
	 *  element's text that is not, which read left to right whatever letter comes first (`//` + a Hebrew letter +
	 *  `.evil.example/bank.example` must not read backwards, ending in the bank); `auto` for running
	 *  text, which reads in its own direction. `null` for the line's own syntax. */
	dir: 'ltr' | 'auto' | null;
}

/** The line of {@link bulkMarkupItemText}, cut where the page isolates what the item carries. */
export function bulkMarkupItemParts(item: BulkMarkupItem): BulkMarkupPart[] {
	const syntax = (text: string): BulkMarkupPart => ({ text, own: false, dir: null });
	const own = (text: string, dir: 'ltr' | 'auto' = 'ltr'): BulkMarkupPart => ({ text, own: true, dir });
	// printCodePoint only on the characters marked here: it would mark the `⟨` of every mark too.
	const markedWhere = (s: string, mark: (c: string) => boolean): string =>
		Array.from(s, (c) => (mark(c) ? printCodePoint(c, true) : c)).join('');
	const layout = (c: string): boolean => c === '\t' || c === '\n' || c === '\r';
	const space = (c: string): boolean => c !== ' ' && /\p{Zs}/u.test(c);
	const layoutMarked = (s: string, spaces: boolean): string =>
		markedWhere(s, (c) => layout(c) || (spaces && space(c)));
	if (item.kind === 'comment') {
		// Read in its frame, as the line shows it: a mark allowed before punctuation stays in place before `-->`.
		const framed = bulkVisibleText(`<!--${item.text ?? ''}-->`).slice('<!--'.length, -'-->'.length);
		return [syntax('<!--'), own(layoutMarked(framed, false), 'auto'), syntax('-->')];
	}
	const replaced = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
	const marked = (s: string, spaces: boolean): string => layoutMarked(visibleText(s, { inPlace: false }), spaces);
	const shownName = (s: string): string => marked(replaced(s).replaceAll('<', '&lt;'), true);
	const element = shownName(item.element);
	const name: BulkMarkupPart[] = item.namespace === 'html'
		? [own(element.replaceAll(':', '&colon;'))]
		: [syntax(`${item.namespace}:`), own(element)];
	const parts: BulkMarkupPart[] = [syntax('<'), ...name];
	for (const [attr, value] of item.attributes) {
		const prose = BULK_MARKUP_PROSE_ATTRIBUTES.has(attr.toLowerCase());
		parts.push(syntax(' '), own(shownName(attr)), syntax('="'), own(marked(replaced(value), !prose), prose ? 'auto' : 'ltr'), syntax('"'));
	}
	parts.push(syntax('>'));
	if (item.text === null) return parts.filter((p) => p.text !== '');
	const tag = item.element.toLowerCase();
	// Only in HTML: an SVG or MathML title or textarea can hold HTML through an integration point,
	// and the engine gives it the text of all it holds, a link included.
	const prose = item.namespace === 'html' && BULK_MARKUP_PROSE_TEXT.has(tag);
	const text = visibleText(item.text, { inPlace: prose });
	const shown = prose ? own(layoutMarked(text, false), 'auto')
		: own(tag === 'style' ? markedWhere(text, space) : tag === 'script' ? text : layoutMarked(text, false), 'ltr');
	parts.push(shown, syntax('</'), ...name, syntax('>'));
	return parts.filter((p) => p.text !== '');
}

/** One line of a target's markup list. */
export interface BulkMarkupLine {
	/** `added` or `removed`, by the run's kind: a write's „neu/entfernt“, an undo's „stellt wieder
	 *  her / nimmt wieder heraus“ (ux U-151). */
	label: string;
	code: string;
	/** `code` cut where the page sets a name, value or text apart ({@link bulkMarkupItemParts}). */
	parts: BulkMarkupPart[];
	/** Set where the element sits inside a `template`'s content. */
	template: string | null;
}

/** What the page lists for one field's markup change (ux U-151): a head naming the field on a
 *  write (none on an undo, whose lines say what it restores); on an undo that writes back markup
 *  outside the allowlist, the sentence that it was in the shop before the run (U-092, in a
 *  mandate's words through `i18n`); the lines; and the note that plain formatting is left out,
 *  without which the list would read as complete. */
export function bulkMarkupList(
	change: BulkFieldMarkupChange, undo: boolean, fieldName: string, i18n: BulkI18n,
): { head: string | null; restoresNote: string | null; restoresActive: boolean; lines: BulkMarkupLine[]; note: string } {
	const template = i18n.t('bulk.markup.in_template');
	const line = (key: string) => (item: BulkMarkupItem): BulkMarkupLine => {
		const parts = bulkMarkupItemParts(item);
		return { label: i18n.t(key), code: parts.map((p) => p.text).join(''), parts, template: item.inTemplate ? template : null };
	};
	// Only harmless markup restored: the sentence stands neutral, not as a warning about the owner's
	// own table. An engine that does not say reads as active.
	const restoresActive = change.addsOnlyPassive !== true;
	return {
		head: undo ? null : i18n.tf('bulk.markup.head', { field: fieldName }),
		restoresNote: undo && change.addsOutsideAllowlist === true
			? i18n.t(restoresActive ? 'bulk.markup.restores_note_active' : 'bulk.markup.restores_note')
			: null,
		restoresActive,
		lines: [
			...change.added.map(line(undo ? 'bulk.markup.restores' : 'bulk.markup.added')),
			...change.removed.map(line(undo ? 'bulk.markup.removes' : 'bulk.markup.removed')),
		],
		note: i18n.t(change.unread === true ? 'bulk.markup.unread_note' : 'bulk.markup.plain_note'),
	};
}

/** How much of a long value the preview shows before „show the whole text“ (ux U-103). */
export const BULK_VALUE_SHOWN_CHARS = 1000;
export const BULK_VALUE_SHOWN_LINES = 12;

/** The part of a value the preview shows folded, and whether it was cut. The copy button never
 *  takes this: it copies the whole value. */
export function bulkFoldedValue(value: string): { shown: string; cut: boolean } {
	let shown = value.slice(0, BULK_VALUE_SHOWN_CHARS);
	const lines = shown.split('\n');
	if (lines.length > BULK_VALUE_SHOWN_LINES) shown = lines.slice(0, BULK_VALUE_SHOWN_LINES).join('\n');
	return { shown, cut: shown.length < value.length };
}

/** The external host of a run's target system, or null for a local run. */
export function bulkHostOf(targetSystem: string): string | null {
	return targetSystem.startsWith('http:') ? targetSystem.slice('http:'.length) : null;
}

/** A Shopify store's host, as the engine's preset derives it (`core/src/core/shopify-graphql.ts`):
 *  one label of at most 63 characters. */
const SHOPIFY_STORE_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;

/** Whether an external run writes to a Shopify store. */
export function bulkIsShopifyHost(host: string | null): boolean {
	return host !== null && SHOPIFY_STORE_HOST.test(host);
}

/** A Shopify product's key, exactly: the number is taken from nothing else (a key in any other
 *  form gets no link). */
const SHOPIFY_PRODUCT_GID = /^gid:\/\/shopify\/Product\/(\d+)$/;

/** A translation target's key, exactly as the engine builds it (`shopifyTranslationTargetKey`,
 *  core/src/core/shopify-graphql.ts): the product, the locale it writes, and the text's key. The
 *  key is never shown: the product is named by its title or number, the locale by its language. */
const SHOPIFY_TRANSLATION_TARGET = /^gid:\/\/shopify\/Product\/([1-9][0-9]*)#([a-z]{2,3}(?:-(?:[A-Z]{2}|[A-Z][a-z]{3}))?)\/[a-z_]+$/;

/** Where an image target sits, as the engine's list of its run answered: its position among its
 *  product's images (`n`, from 1), how many there are (`of`, only where the list held all of them),
 *  its product's number (`parent`), and whether the list showed it at another product too. */
export interface BulkTargetImage {
	n: number;
	of?: number | undefined;
	parent: number;
	shared?: true | undefined;
}

/** A Shopify image's key, exactly as the engine lists it. Never shown as a name. */
const SHOPIFY_MEDIA_IMAGE_GID = /^gid:\/\/shopify\/MediaImage\/[1-9][0-9]*$/;

/** Whether a target is an image of a Shopify image run: its key is an image's, on a store. */
export function bulkIsShopifyImage(targetSystem: string, target: { key: string }): boolean {
	return bulkIsShopifyHost(bulkHostOf(targetSystem)) && SHOPIFY_MEDIA_IMAGE_GID.test(target.key);
}

/** The image part of an image target's name: „Bild 2 von 3“ where the list held all of its
 *  product's images, else „Bild 2“, each with „ · auch an anderen Produkten“ where the list showed the
 *  same image at another product too. `titled`: it follows its product's title (EN lower case). Null
 *  without a position: a target listed before positions were kept. */
export function bulkImagePlaceText(image: Pick<BulkTargetImage, 'n' | 'of' | 'shared'> | undefined, titled: boolean, i18n: Pick<BulkI18n, 'tf'>): string | null {
	if (image === undefined) return null;
	const n = String(image.n);
	const place = image.of !== undefined
		? i18n.tf(titled ? 'bulk.target.image_n_of' : 'bulk.target.image_alone_n_of', { n, of: String(image.of) })
		: i18n.tf(titled ? 'bulk.target.image_n' : 'bulk.target.image_alone_n', { n });
	return image.shared === true ? `${place} · ${i18n.tf('bulk.target.image_shared', {})}` : place;
}

/** An image target's whole name as one line: „<Produkt> · Bild 2 von 3“, without a title
 *  „Bild 2 von 3“, without a title and a position „Bild ohne Namen“. Never its key. The title is the
 *  store's text, every hidden character shown. */
export function bulkImageName(title: string | undefined, image: Pick<BulkTargetImage, 'n' | 'of' | 'shared'> | undefined, i18n: Pick<BulkI18n, 'tf'>): string {
	const named = title !== undefined && title.trim() !== '' ? bulkVisibleText(title) : null;
	const place = bulkImagePlaceText(image, named !== null, i18n);
	if (named !== null) return place === null ? named : `${named} · ${place}`;
	return place ?? i18n.tf('bulk.target.image_unnamed', {});
}

/** How a target is named to the owner. On a Shopify run with a product key, or a translation
 *  target of one: its number and the link to it in the store's admin (https, the run's own host),
 *  and on a translation target the locale it writes (`locale`). Anything else is named by its key
 *  alone. The title, where the engine stored one, comes beside it from the target itself. */
export interface BulkTargetName {
	number: string | null;
	adminUrl: string | null;
	locale?: string | undefined;
	/** An image of a Shopify image run: named by its product and its place ({@link bulkImageName}),
	 *  linked to its product in the store's admin where the list gave the product. */
	image?: true | undefined;
}

export function bulkTargetName(targetSystem: string, target: { key: string; image?: Pick<BulkTargetImage, 'parent'> | undefined }): BulkTargetName {
	const host = bulkHostOf(targetSystem);
	if (!bulkIsShopifyHost(host)) return { number: null, adminUrl: null };
	if (SHOPIFY_MEDIA_IMAGE_GID.test(target.key)) {
		const parent = target.image?.parent;
		return parent !== undefined && Number.isSafeInteger(parent) && parent > 0
			? { number: String(parent), adminUrl: `https://${host}/admin/products/${String(parent)}`, image: true }
			: { number: null, adminUrl: null, image: true };
	}
	const m = SHOPIFY_PRODUCT_GID.exec(target.key);
	if (m !== null) return { number: m[1]!, adminUrl: `https://${host}/admin/products/${m[1]}` };
	const tr = SHOPIFY_TRANSLATION_TARGET.exec(target.key);
	if (tr === null) return { number: null, adminUrl: null };
	return { number: tr[1]!, adminUrl: `https://${host}/admin/products/${tr[1]}`, locale: tr[2]! };
}

/** A locale's language in the page's language (`de`: „Französisch“, `en`: „French“), from the
 *  browser's own names; where it has none, the locale itself. Never the target's key. */
export function bulkLanguageName(locale: string, uiLang: string): string {
	try {
		const name = new Intl.DisplayNames([uiLang], { type: 'language', fallback: 'none' }).of(locale);
		return name === undefined || name === '' ? locale : name;
	} catch {
		return locale;
	}
}

/** A target's name in a sentence: „Produkt <Zahl>“ for a Shopify product, with „ · <Sprache>“ on a
 *  translation target where the page's language is given, else its key. The dot and the language are
 *  joined by a no-break space: a line breaks only before the dot (U-782). */
export function bulkTargetLabel(targetSystem: string, target: { key: string; image?: BulkTargetImage | undefined; loaded?: boolean | undefined }, i18n: Pick<BulkI18n, 'tf'>, uiLang?: string): string {
	const name = bulkTargetName(targetSystem, target);
	// An image is named by its place, never by its key; one the page has not loaded says so.
	if (name.image === true) return target.loaded === false ? i18n.tf('bulk.target.image_not_loaded', {}) : bulkImageName(undefined, target.image, i18n);
	// A key is a name: every hidden character marked, as the target list shows it (U-610).
	if (name.number === null) return bulkVisibleName(target.key);
	const product = i18n.tf('bulk.target.product', { n: name.number });
	return name.locale !== undefined && uiLang !== undefined ? `${product} ·\u00A0${bulkLanguageName(name.locale, uiLang)}` : product;
}

/** Whether a run's key may be read as a WooCommerce address: only on an external run
 *  (`http:<host>`), as the engine decides (`wooProductsOnly`: an external run and a key's path).
 *  A `workspace` or `data_store` run keys its targets by whatever string its plan chose, and one
 *  shaped like a shop's address names no product there: it keeps its key, its fields their own
 *  names. Every reading of a key as a WooCommerce address goes through this. */
function bulkWooKeyRun(targetSystem: string): boolean {
	return bulkHostOf(targetSystem) !== null;
}

/** A WooCommerce product's id, read from its address only when the address is exactly a product
 *  (`…/wp-json/wc/v3/products/<id>`, a closing slash allowed) and the run is external
 *  ({@link bulkWooKeyRun}); null for anything else. */
const WOO_PRODUCT_ID = /\/wp-json\/wc\/v3\/products\/(\d+)\/?$/;
export function bulkWooProductId(targetSystem: string, key: string): string | null {
	if (!bulkWooKeyRun(targetSystem)) return null;
	let path: string;
	try { path = new URL(key).pathname; } catch { return null; }
	// Leading zeros are not part of the id WooCommerce shows and writes (`products/0011` is product 11).
	return WOO_PRODUCT_ID.exec(path)?.[1]?.replace(/^0+(?=\d)/, '') ?? null;
}

/** A WooCommerce product variation's ids, read from its address only when the address is exactly a
 *  variation (`…/wp-json/wc/v3/products/<id>/variations/<id>`, a closing slash allowed) and the run is
 *  external ({@link bulkWooKeyRun}), each without its leading zeros as {@link bulkWooProductId} reads a
 *  product's; null for anything else. */
const WOO_VARIATION_IDS = /\/wp-json\/wc\/v3\/products\/(\d+)\/variations\/(\d+)\/?$/;
export function bulkWooVariationIds(targetSystem: string, key: string): { product: string; variation: string } | null {
	if (!bulkWooKeyRun(targetSystem)) return null;
	let path: string;
	try { path = new URL(key).pathname; } catch { return null; }
	const m = WOO_VARIATION_IDS.exec(path);
	if (m === null) return null;
	return { product: m[1]!.replace(/^0+(?=\d)/, ''), variation: m[2]!.replace(/^0+(?=\d)/, '') };
}

/** The probe's target as its sentence names it (U-550): by the title the store's read answered, in
 *  the value box, with a WooCommerce product's id after it when its address gives one; without a
 *  title, „Produkt <Zahl>“ for a Shopify product (lynox's own word, the admin link is below), else
 *  the address in the value box. A WooCommerce variation's title is its attribute label: the box holds
 *  the label alone, the store's text, and the variation's and its product's id follow it as a
 *  product's id does (`variation`, {@link bulkProbeNameAfter}): no word of lynox's stands before the
 *  store's text. Every text is made visible (control and bidi characters shown). */
export type BulkProbeTarget =
	| { kind: 'name'; name: string; id: string | null; variation?: { product: string; variation: string } | undefined; language?: string | undefined; place?: string | undefined }
	| { kind: 'product'; text: string }
	| { kind: 'key'; key: string };
export function bulkProbeTarget(targetSystem: string, target: { key: string; title?: string | undefined; image?: BulkTargetImage | undefined; loaded?: boolean | undefined; found?: boolean | undefined }, i18n: Pick<BulkI18n, 'tf'>, uiLang?: string): BulkProbeTarget {
	const name = bulkTargetName(targetSystem, target);
	// An image of a Shopify image run, in the target list's words: its product's title in the
	// box with its place after it („· Bild 2 von 3“), without a title its place alone, never its key.
	// One the page has not loaded: that it is not loaded here yet, in the case its sentence takes
	// (`found`: „eine Änderung an …“). A loaded one without a title takes the mid-sentence forms
	// there too (EN lower case: „a change to image 2 of 3“).
	if (name.image === true) {
		if (target.loaded === false) return { kind: 'product', text: i18n.tf(target.found === true ? 'bulk.probe.image_not_loaded_at' : 'bulk.probe.image_not_loaded', {}) };
		if (target.title !== undefined && target.title.trim() !== '') {
			const place = bulkImagePlaceText(target.image, true, i18n);
			return { kind: 'name', name: bulkVisibleText(target.title), id: null, ...(place !== null ? { place } : {}) };
		}
		if (target.found === true) return { kind: 'product', text: bulkImagePlaceText(target.image, true, i18n) ?? i18n.tf('bulk.probe.image_unnamed_at', {}) };
		return { kind: 'product', text: bulkImageName(undefined, target.image, i18n) };
	}
	if (target.title !== undefined && target.title.trim() !== '') {
		const variation = name.adminUrl === null ? bulkWooVariationIds(targetSystem, target.key) : null;
		if (variation !== null) return { kind: 'name', name: bulkVisibleText(target.title), id: null, variation };
		// A translation target's language follows its product's title, as in the target list.
		const language = name.locale !== undefined && uiLang !== undefined ? { language: bulkLanguageName(name.locale, uiLang) } : {};
		return { kind: 'name', name: bulkVisibleText(target.title), id: name.adminUrl === null ? bulkWooProductId(targetSystem, target.key) : null, ...language };
	}
	if (name.number !== null) return { kind: 'product', text: bulkTargetLabel(targetSystem, target, i18n, uiLang) };
	// A key is a name: every hidden character marked, and the box shows it in storage order (U-610).
	return { kind: 'key', key: bulkVisibleName(target.key) };
}

/** What follows the probe's name box: a WooCommerce product's „(ID n)“, a variation's
 *  „(Variante v von Produkt p)“, the same words the target list puts below them; null: nothing, the
 *  name stands alone. What of it stays on the box's last line, {@link bulkProbeNameAfterParts} says. */
export function bulkProbeNameAfter(target: { id: string | null; variation?: { product: string; variation: string } | undefined }, i18n: Pick<BulkI18n, 'tf'>): string | null {
	if (target.variation !== undefined) return i18n.tf('bulk.target.woo_variation_id', { v: target.variation.variation, p: target.variation.product });
	return target.id !== null ? i18n.tf('bulk.target.woo_id', { n: target.id }) : null;
}

/** A name cut at its spaces, each piece keeping the spaces that end it: the box wraps only there
 *  (U-423(1)), and a piece longer than the line breaks inside it. A no-break space stays inside its
 *  piece: the store put it there so the line does not break (`0,8 l`). */
export function bulkNameWords(name: string): string[] {
	return name.match(/[^ \t\n\r]+[ \t\n\r]*|[ \t\n\r]+/g) ?? [];
}

/** The room the probe's name box leaves on its last line for what is bound to it (U-550): the no-break
 *  space, the text glued to the box (`glued` of {@link bulkProbeNameAfterParts}, never the whole of a
 *  variation's ids) and one character more for its letters, some wider than a digit, and one
 *  punctuation mark. „(ID 11)“ takes nine, a variation's „(Variante“ eleven. A translation target's
 *  „ · <Sprache>“ (`language`) is held on that line too: its space, dot and no-break space, its letters
 *  and one more (U-782). Null: none, the box may take the full width. */
export function bulkProbeNameRoom(after: string | null, bound: boolean, language: string | null = null): string | null {
	const chars = (after !== null ? after.length + 2 : 0) + (bound ? 1 : 0) + (language !== null ? language.length + 4 : 0);
	return chars === 0 ? null : `calc(100% - ${String(chars)}ch)`;
}

/** The text after the probe's name box ({@link bulkProbeNameAfter}) cut in two: `glued`, kept on the
 *  box's last line by a no-break space, and `rest`, which wraps as running text (empty: nothing).
 *  A product's short „(ID n)“ stays glued whole. A variation's „(Variante v von Produkt p)“ keeps only
 *  its first word glued: glued whole, its thirty-odd characters left the name box room for a few
 *  letters at a phone's width, and the label broke letter by letter. A punctuation mark bound after
 *  the target then follows the rest's last word. Null: nothing follows the box. */
export function bulkProbeNameAfterParts(target: { id: string | null; variation?: { product: string; variation: string } | undefined }, i18n: Pick<BulkI18n, 'tf'>): { glued: string; rest: string } | null {
	const after = bulkProbeNameAfter(target, i18n);
	if (after === null) return null;
	if (target.variation === undefined) return { glued: after, rest: '' };
	const space = after.search(/[ \t\n\r]/);
	return space <= 0 ? { glued: after, rest: '' } : { glued: after.slice(0, space), rest: after.slice(space) };
}

/** The probe's name box's least width, whatever the text after it: never below twelve characters
 *  (nor the line), so no glued text, however long, leaves the name a few letters per line. Capped at
 *  the name's own length, counted in graphemes, so a short name's box is not padded out: the box sets
 *  its letters in a monospace face, a character to each `ch`, and an emoji joined from several code
 *  points draws as one. Combining marks are dropped first, for a browser without `Intl.Segmenter`. */
export function bulkProbeNameFloor(name: string): string {
	const chars = Math.min(12, graphemes(name.replace(/\p{M}/gu, '')).length);
	return `min(100%, ${String(chars)}ch)`;
}

/** The fields a Shopify run writes or its judge reads (U-140), each with the i18n key of its readable name. */
const SHOPIFY_FIELD_KEYS: Readonly<Record<string, string>> = {
	title: 'bulk.field.shopify.title',
	descriptionHtml: 'bulk.field.shopify.descriptionHtml',
	seo_title: 'bulk.field.shopify.seo_title',
	seo_description: 'bulk.field.shopify.seo_description',
	productType: 'bulk.field.shopify.productType',
	vendor: 'bulk.field.shopify.vendor',
	tags: 'bulk.field.shopify.tags',
	// An image run's one field, the image's alt text.
	alt: 'bulk.field.shopify.alt',
	// A translation run's texts, each named as the text it translates (U-772).
	tr_title: 'bulk.field.shopify.tr_title',
	tr_meta_title: 'bulk.field.shopify.tr_meta_title',
	tr_meta_description: 'bulk.field.shopify.tr_meta_description',
	tr_body_html: 'bulk.field.shopify.tr_body_html',
};

/** The WooCommerce product fields a run can write or its judge reads (U-597), each with the i18n key
 *  of the name the shop's own German admin gives it. The stock fields are not among them: a bulk
 *  write does not set them. */
const WOOCOMMERCE_FIELD_KEYS: Readonly<Record<string, string>> = {
	name: 'bulk.field.woocommerce.name',
	description: 'bulk.field.woocommerce.description',
	short_description: 'bulk.field.woocommerce.short_description',
	regular_price: 'bulk.field.woocommerce.regular_price',
	sale_price: 'bulk.field.woocommerce.sale_price',
	sku: 'bulk.field.woocommerce.sku',
	status: 'bulk.field.woocommerce.status',
	slug: 'bulk.field.woocommerce.slug',
	tags: 'bulk.field.woocommerce.tags',
	categories: 'bulk.field.woocommerce.categories',
};

/** Whether a field belongs to a WooCommerce product, decided for each address on its own: the address
 *  is exactly a product's or a product variation's (a variation's fields carry its product's names). A run that writes a product and a category labels the product's fields and
 *  keeps the category's raw, and nothing the page has loaded changes how a field already shown reads.
 *  Without an address (the lists of the run's fields as a whole: the rule's fields, its context) the
 *  run's list form says so, or for a run given its targets one by one the engine's word that every
 *  target it stores is a product or a variation (`productsOnly`), all or none. Never the targets a page has loaded:
 *  no list without an address may depend on them. WooCommerce runs on the shop's own host, so the
 *  host cannot tell; but only an external run writes to a shop at all ({@link bulkWooKeyRun}), so a
 *  `workspace` or `data_store` run is never one, whatever its keys look like. */
export function bulkIsWooRun(targetSystem: string, listForm: string | null | undefined, key: string | undefined, productsOnly: boolean | undefined = false): boolean {
	if (!bulkWooKeyRun(targetSystem)) return false;
	return key !== undefined ? bulkWooProductId(targetSystem, key) !== null || bulkWooVariationIds(targetSystem, key) !== null : listForm === 'woocommerce' || productsOnly === true;
}

/** The WooCommerce fields that hold a price: the shop keeps them as text, and the owner reads an amount. */
const WOOCOMMERCE_AMOUNT_FIELDS: ReadonlySet<string> = new Set(['regular_price', 'sale_price']);

/** Whether a field's shape reads as an amount: a price of a WooCommerce product, decided as its label
 *  is ({@link bulkIsWooRun}), never by the field's name alone on another host. */
export function bulkFieldIsAmount(host: string | null, field: string, woo: boolean): boolean {
	return woo && !bulkIsShopifyHost(host) && WOOCOMMERCE_AMOUNT_FIELDS.has(field);
}

/** The i18n key of a field's readable name on this host, or null: the field is then shown by its own
 *  name. `woo`: the run writes WooCommerce products ({@link bulkIsWooRun}). */
export function bulkFieldLabelKey(host: string | null, field: string, woo = false): string | null {
	const keys = bulkIsShopifyHost(host) ? SHOPIFY_FIELD_KEYS : woo ? WOOCOMMERCE_FIELD_KEYS : null;
	return keys !== null && Object.hasOwn(keys, field) ? keys[field]! : null;
}

/** A metafield of the store's own a Shopify run writes, by the name the Shopify admin shows for
 *  it (`custom.material` for `metafield:custom.material`); null for any other field or host. The key
 *  is the engine's: two to 64 of a-z, 0-9 and `_`. */
export function bulkMetafieldName(host: string | null, field: string): string | null {
	const m = /^metafield:(custom\.[a-z0-9_]{2,64})$/.exec(field);
	return bulkIsShopifyHost(host) && m !== null ? m[1]! : null;
}

/** Field names as the owner reads them, joined: a readable name where the host has one, a metafield
 *  as the word for it and its name, else the field's own name, shown through {@link bulkVisibleText}
 *  — a field name is the planner's text. */
export function bulkFieldNamesText(host: string | null, fields: readonly string[], label: (key: string) => string, woo = false): string {
	return fields.map((f) => {
		const key = bulkFieldLabelKey(host, f, woo);
		if (key !== null) return label(key);
		const meta = bulkMetafieldName(host, f);
		return meta === null ? bulkVisibleText(f) : `${label('bulk.field.shopify.metafield')} ${meta}`;
	}).join(', ');
}

/** One piece of a sentence split at a field-name slot: plain text, or the place where the field
 *  names stand. */
export type BulkSentencePart = { text: string } | { slot: true };

/** A template sentence split at its `{slot}` placeholder, every other placeholder filled from
 *  `vars` (U-333). The page renders the slot itself, so a field name the planner set can stand in
 *  its value box inside the sentence while the words around it stay lynox's, in the order the
 *  language has them. The template is split BEFORE it is filled, so a value that holds the text
 *  `{slot}` cannot open a second slot. */
export function bulkSentenceParts(template: string, slot: string, vars: Record<string, string>): BulkSentencePart[] {
	const pieces = template.split(`{${slot}}`);
	const parts: BulkSentencePart[] = [];
	pieces.forEach((piece, i) => {
		if (i > 0) parts.push({ slot: true });
		const text = fillTemplate(piece, vars);
		if (text !== '') parts.push({ text });
	});
	return parts;
}

/** The sentence key for a target refused because a field it only reads held a credential: by
 *  where the field lives (Shopify product, data-store column, any other list's entry). */
export function bulkSecretInContextKey(shopify: boolean, dataStore: boolean): string {
	return `bulk.invalid.${shopify ? 'secret_in_context' : dataStore ? 'secret_in_context_column' : 'secret_in_context_field'}`;
}

/** A field's shape in a judged rule, in words (U-333): the four shapes the engine's rule takes
 *  (text with a length, a choice, a number or whole number with bounds, yes/no). A choice says only
 *  "one of:" here: its values are the planner's text and are shown one by one by
 *  {@link bulkFieldChoices}, each in its own box, so a quote inside a value cannot end it. A shape
 *  the page does not know says nothing rather than showing the schema as JSON. */
export function bulkFieldShapeText(shape: unknown, i18n: BulkI18n, locale = 'en-GB', amount = false): string | null {
	if (typeof shape !== 'object' || shape === null) return null;
	const s = shape as Record<string, unknown>;
	// Numbers as the UI language writes them (32’000, 0.0000001), never as JavaScript prints them (1e-7).
	// A value that reads as zero has no sign: a schema's -0, or a negative value too small to show.
	// (Not `signDisplay: 'negative'`: an engine that predates that value throws on it.)
	const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 20 });
	const num = (v: unknown): string | null => {
		if (typeof v !== 'number' || !Number.isFinite(v)) return null;
		const text = format.format(v);
		return /^-[0.,]*$/.test(text) ? text.slice(1) : text;
	};
	switch (s['type']) {
		case 'string': {
			if (bulkFieldChoices(s) !== null) return i18n.t('bulk.shape.choice');
			// A price kept as text ({@link bulkFieldIsAmount}) reads as an amount, its bounds as the text's.
			const kind = amount ? 'amount' : 'text';
			const max = num(s['maxLength']);
			if (max === null) return i18n.t(`bulk.shape.${kind}`);
			const min = num(s['minLength']);
			if (min === null || s['minLength'] === 0) return i18n.tf(`bulk.shape.${kind}_max`, { max });
			return min === max ? i18n.tf(`bulk.shape.${kind}_exact`, { n: max }) : i18n.tf(`bulk.shape.${kind}_range`, { min, max });
		}
		case 'number':
		case 'integer': {
			const kind = s['type'] === 'integer' ? 'integer' : 'number';
			const min = num(s['minimum']);
			const max = num(s['maximum']);
			if (min !== null && max !== null) return i18n.tf(`bulk.shape.${kind}_range`, { min, max });
			if (min !== null) return i18n.tf(`bulk.shape.${kind}_min`, { min });
			if (max !== null) return i18n.tf(`bulk.shape.${kind}_max`, { max });
			return i18n.t(`bulk.shape.${kind}`);
		}
		case 'boolean':
			return i18n.t('bulk.shape.boolean');
		default:
			return null;
	}
}

/** The values of a choice field in a judged rule, as the planner wrote them, or null for a field
 *  that is no choice. Shown through {@link bulkVisibleText} by the caller. */
export function bulkFieldChoices(shape: unknown): string[] | null {
	if (typeof shape !== 'object' || shape === null) return null;
	const choices = (shape as Record<string, unknown>)['enum'];
	return (shape as Record<string, unknown>)['type'] === 'string' && Array.isArray(choices) && choices.length > 0 && choices.every((c) => typeof c === 'string')
		? (choices as string[]) : null;
}

/** The locale numbers are written in for the UI language. */
export function bulkNumberLocale(lang: string): string {
	return lang === 'de' ? 'de-CH' : 'en-GB';
}

/** Why a restart that needs a new cost limit is disabled, as the line under its button, or null:
 *  only while the field is empty (an entered, too low amount has its own line). */
export function bulkRestartHintKey(restartKind: string, capInput: string): string | null {
	return restartKind === 'judge_cap' && capInput === '' ? 'bulk.restart.hint_cap' : null;
}

/** Why the judged run's start button is disabled, as the line under it (U-333), or null. The cost
 *  limit is named only while its field is empty: an entered, invalid amount has its own line. */
export function bulkStartHintKey(capInput: string, startDomainsValid: boolean): string | null {
	const cap = capInput === '';
	if (cap && !startDomainsValid) return 'bulk.start.hint_both';
	if (cap) return 'bulk.start.hint_cap';
	if (!startDomainsValid) return 'bulk.start.hint_domains';
	return null;
}

/** The table a data-store run changes, by its name, or null: another system, or an engine that
 *  does not say. Boxed as code where it stands, like a host, since the owner named it. */
export function bulkTableOf(run: Pick<BulkRun, 'targetSystem' | 'targetCollection'>): string | null {
	if (run.targetSystem !== 'data_store') return null;
	const table = run.targetCollection;
	return typeof table === 'string' && table !== '' ? table : null;
}

/** A previewed run of which no target would be written, and none the owner took out: every one is
 *  one lynox leaves out or finds unchanged. The
 *  list shows it by its own status, and its page marks no step after the preview: there is
 *  nothing to approve. */
export function bulkNothingToApprove(run: Pick<BulkRun, 'phase' | 'changes'> & { deselected?: number }): boolean {
	// A target the owner took out can be taken back in: that run still has something to approve.
	return run.phase === 'previewed' && bulkWriting(run) === 0 && (run.deselected ?? 0) === 0;
}

/** The reason every target of a run shares, where the sentence for it names no target: said once
 *  over the table instead of in each row. Only where every target of the run is one lynox leaves
 *  out for it, and at least two are. */
export function bulkSharedInvalid(run: Pick<BulkRun, 'total' | 'changes'>, targets: readonly Pick<BulkTarget, 'change' | 'error'>[]): string | null {
	if (run.total < 2 || run.changes.invalid !== run.total || targets.length !== run.total) return null;
	const reason = targets[0]?.error;
	if (typeof reason !== 'string' || (BULK_INVALID_LOCAL[reason] === undefined && reason !== 'translation_price')) return null;
	return targets.every((x) => x.change === 'invalid' && x.error === reason) ? reason : null;
}

/** The sentence for a reason every target of a run shares ({@link bulkSharedInvalid}), said once
 *  for all of them. `shopify` is the condition by which the line above the targets says
 *  "products" ({@link bulkSkippedHead}): a sentence that has a product form takes it there, so
 *  the page has one noun for the same things. */
export function bulkSharedInvalidText(reason: string, n: number, i18n: BulkI18n, shopify = false): string {
	const key = BULK_INVALID_LOCAL[reason] ?? reason;
	return i18n.tf(`bulk.invalid_all.${key}${shopify && BULK_INVALID_PRODUCTS.has(key) ? '_products' : ''}`, { n: String(n) });
}

/** The columns a data-store run's targets change, by name, in the order they first come: only of
 *  the targets it writes (a target left out may name a column the table does not have). */
export function bulkChangedColumns(targets: readonly Pick<BulkTarget, 'diff' | 'change' | 'deselected'>[]): string[] {
	const seen = new Set<string>();
	for (const x of targets) {
		if (x.deselected === true || (x.change !== 'update' && x.change !== 'create') || x.diff.kind !== 'fields') continue;
		for (const f of x.diff.fields) seen.add(f.field);
	}
	return [...seen];
}

/** The columns a data-store run's plan could not write, where it writes none: what a run whose every
 *  target is refused was about. */
export function bulkRejectedColumns(targets: readonly Pick<BulkTarget, 'change' | 'rejected'>[]): string[] {
	const seen = new Set<string>();
	for (const x of targets) if (x.change === 'invalid' && x.rejected !== undefined) seen.add(x.rejected.field);
	return [...seen];
}

/** The value a refused data-store target's column holds now, or null where its row holds none (a
 *  column the table lacks, a row the run would create). */
export function bulkRejectedNow(target: Pick<BulkTarget, 'rejected' | 'before'>): { value: unknown } | null {
	const row = target.before;
	if (target.rejected === undefined || row === null || row === undefined || row.absent || row.value === null || typeof row.value !== 'object') return null;
	const value = row.value as Record<string, unknown>;
	return Object.hasOwn(value, target.rejected.field) ? { value: value[target.rejected.field] } : null;
}

/** The target system as the owner reads it: the host of an external run, a name otherwise. */
export function bulkSystemName(targetSystem: string, i18n: BulkI18n): string {
	const host = bulkHostOf(targetSystem);
	if (host !== null) return host;
	const key = `bulk.system.${targetSystem}`;
	const name = i18n.t(key);
	return name === key ? targetSystem : name;
}

/** How a host the planner set stands among the page's own words: boxed as code, like a field
 *  name the planner set (U-333), so it never reads as part of the sentence. */
export const BULK_HOST_BOX = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono font-normal text-text';

/** A boxed value (a host, an address) cut where it may wrap: after a dot, a slash or a space, never
 *  at a hyphen inside a name (U-423, the rule of the run page's headings): `summer-shoes-test.` /
 *  `myshopify.com`. Each piece keeps the dots, slashes and spaces that end it. */
export function bulkBoxParts(value: string): string[] {
	return value.match(/[^./\s]+[./]*\s*|[./\s]+/g) ?? [];
}

export type BulkTemplatePart = { text: string } | { slot: string };

/** A template sentence split at each of the named placeholders, every other placeholder filled from
 *  `vars`: the page renders each slot itself, so a value the planner or the owner set stands boxed
 *  and the sentence around it stays the page's. */
export function bulkTemplateParts(template: string, slots: readonly string[], vars: Record<string, string>): BulkTemplatePart[] {
	const parts: BulkTemplatePart[] = [];
	for (const piece of template.split(new RegExp(`(\\{(?:${slots.join('|')})\\})`))) {
		const slot = /^\{(\w+)\}$/.exec(piece)?.[1];
		if (slot !== undefined && slots.includes(slot)) parts.push({ slot });
		else { const text = fillTemplate(piece, vars); if (text !== '') parts.push({ text }); }
	}
	return parts;
}

export type BulkPlacedPart = { text: string } | { slot: string; after: string };

/** Punctuation that closes a sentence or a quote right after a value. */
const BULK_BOUND_AFTER = /^[.,:;!?)\]\u201C\u201D\u2019"\u00BB]+/;

/** A template's parts with the punctuation that directly follows a boxed value (one of `boxed`) taken
 *  into that slot as `after`, so the page keeps it on the box's last line (U-389 N5, U-550 N1): a full
 *  stop never starts a line alone. The rest of the text stays a text part. */
export function bulkBindAfter(parts: readonly BulkTemplatePart[], boxed: readonly string[]): BulkPlacedPart[] {
	const out: BulkPlacedPart[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		if ('text' in part) { out.push(part); continue; }
		const next = parts[i + 1];
		const after = boxed.includes(part.slot) && next !== undefined && 'text' in next ? (BULK_BOUND_AFTER.exec(next.text)?.[0] ?? '') : '';
		out.push({ slot: part.slot, after });
		if (after !== '') {
			const rest = (next as { text: string }).text.slice(after.length);
			if (rest !== '') out.push({ text: rest });
			i++;
		}
	}
	return out;
}

// A letter, mark, digit, format character or underscore beside a name makes it part of a longer
// name; so does a dot that a browser reads as a full stop (U+3002, U+FF0E, U+FF61) before a further
// label, or before what joins a name on (any of HOST_JOINED, such as an escape or a hyphen, or a
// second dot: `shop.ch.%65vil`, `shop.ch.-evil`, `shop.ch..evil`). A user, a port, an escape or the
// page's mark for a hidden character beside it
// (`shop.ch@other`, `other%2Eshop.ch`, `shop.ch\u27E8U+200B\u27E9other`), or a hyphen, makes it part
// of another address too.
const HOST_NAME_PART = /[\p{L}\p{M}\p{N}\p{Cf}_]/u;
const HOST_DOT = /[.\u3002\uFF0E\uFF61]/u;
const HOST_JOINED = /[@%:\u27E8\u27E9-]/u;

/** Whether a character, as written or after NFKC (which turns a fullwidth hyphen into `-`, a circled
 *  letter into a letter and the trade mark sign into `TM`, close to how a browser reads a host
 *  name), matches `chars`. */
function hostReads(ch: string, chars: RegExp): boolean {
	return chars.test(ch) || chars.test(ch.normalize('NFKC'));
}

/** The character (a whole code point) that ends `text` before `at`, or `''`. */
function charBefore(text: string, at: number): string {
	if (at <= 0) return '';
	const low = text.charCodeAt(at - 1);
	return low >= 0xdc00 && low <= 0xdfff && at >= 2 ? text.slice(at - 2, at) : text.slice(at - 1, at);
}

/** The character (a whole code point) that starts `text` at `at`, or `''`. */
function charAt(text: string, at: number): string {
	const cp = text.codePointAt(at);
	return cp === undefined ? '' : String.fromCodePoint(cp);
}

/** A text split at every place it names the host as a whole name, which the page boxes: for the
 *  run page's texts that name it among other words (a halt's cause, what continuing does). The host
 *  inside a longer name (`api.shop.ch`, `shop.ch.other.example`, `myshop.ch`, `shop.ch_x`, a name in
 *  another script, a neighbour a browser reads as a name's character) stays text, so a target's key
 *  or a remote's message never gets a box that vouches for part of a foreign name. The neighbours
 *  are read after NFKC, an approximation of how a browser reads a host name, not by listing more
 *  characters. Without a host, the text whole. */
export function bulkHostSplit(text: string, host: string | null): BulkSentencePart[] {
	if (host === null || host === '') return [{ text }];
	const parts: BulkSentencePart[] = [];
	let from = 0;
	for (let at = text.indexOf(host); at !== -1; at = text.indexOf(host, at + 1)) {
		if (at < from) continue;
		const before = charBefore(text, at);
		const end = at + host.length;
		const after = charAt(text, end);
		const afterNext = after === '' ? '' : charAt(text, end + after.length);
		const joinedBefore = before !== '' && (hostReads(before, HOST_NAME_PART) || hostReads(before, HOST_DOT) || hostReads(before, HOST_JOINED));
		const joinedAfter = after !== '' && (hostReads(after, HOST_NAME_PART) || hostReads(after, HOST_JOINED)
			|| (hostReads(after, HOST_DOT) && afterNext !== ''
				&& (hostReads(afterNext, HOST_NAME_PART) || hostReads(afterNext, HOST_JOINED) || hostReads(afterNext, HOST_DOT))));
		if (joinedBefore || joinedAfter) continue;
		if (at > from) parts.push({ text: text.slice(from, at) });
		parts.push({ slot: true });
		from = end;
	}
	if (from < text.length) parts.push({ text: text.slice(from) });
	return parts;
}

/** A host slot of {@link bulkHostSplit} with what follows it after a space when that is at most two
 *  characters (an ellipsis, a closing mark, also a short word or number), so the page can keep it on
 *  the box's last line instead of leaving it alone on a line of its own. A longer word stays text. */
export type BulkHostGluedPart = { text: string } | { slot: true; tail: string };

/** A text split as {@link bulkHostSplit} splits it, each host slot carrying the mark of at most
 *  two characters that follows it after a space; the space and the mark leave the text. */
export function bulkHostGlued(text: string, host: string | null): BulkHostGluedPart[] {
	const parts = bulkHostSplit(text, host);
	const out: BulkHostGluedPart[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		if (!('slot' in part)) {
			if (part.text !== '') out.push(part);
			continue;
		}
		const next = parts[i + 1];
		const mark = next !== undefined && 'text' in next ? /^\s+(\S{1,2})(?=\s|$)/u.exec(next.text) : null;
		if (next !== undefined && 'text' in next && mark !== null) {
			out.push({ slot: true, tail: mark[1]! });
			parts[i + 1] = { text: next.text.slice(mark[0].length) };
		} else {
			out.push({ slot: true, tail: '' });
		}
	}
	return out;
}

/** A run's label in parts: the host of an external run is the slot the page boxes; a system lynox
 *  names itself is text. While its counts are still pending (see bulkCountsPending) the size reads
 *  "–", as the head's counts do. A run whose list was not read (see bulkListUnread) is named by
 *  that, not by a size of 0. */
export function bulkLabelParts(run: Pick<BulkRun, 'kind' | 'total' | 'targetSystem' | 'targetCollection'>, i18n: BulkI18n, countsPending = false, listUnread: BulkListUnread | null = null): BulkSentencePart[] {
	if (!bulkHostOf(run.targetSystem) && bulkTableOf(run) === null) return [{ text: bulkLabel(run, i18n, countsPending, listUnread) }];
	if (listUnread !== null) return bulkSentenceParts(i18n.t(BULK_LIST_UNREAD_KEY[listUnread]), 'target', {});
	const one = !countsPending && run.total === 1 ? '_one' : '';
	const n = countsPending ? i18n.t('bulk.head.counts_pending') : String(run.total);
	return bulkSentenceParts(i18n.t(run.kind === 'undo' ? `bulk.label_undo${one}` : `bulk.label${one}`), 'target', { n });
}

/** A run has no title: it is named by its size and where it writes. While its counts are still
 *  pending (see bulkCountsPending) the size reads "–", as the head's counts do. A run whose list was
 *  not read (see bulkListUnread) says so instead of a size of 0. */
export function bulkLabel(run: Pick<BulkRun, 'kind' | 'total' | 'targetSystem'>, i18n: BulkI18n, countsPending = false, listUnread: BulkListUnread | null = null): string {
	if (listUnread !== null) return i18n.tf(BULK_LIST_UNREAD_KEY[listUnread], { target: bulkSystemName(run.targetSystem, i18n) });
	const one = !countsPending && run.total === 1 ? '_one' : '';
	const n = countsPending ? i18n.t('bulk.head.counts_pending') : String(run.total);
	return i18n.tf(run.kind === 'undo' ? `bulk.label_undo${one}` : `bulk.label${one}`, { n, target: bulkSystemName(run.targetSystem, i18n) });
}

/** A run's label in the list: the same as `bulkLabel` without the host, which the row names once
 *  on its own (below sm in the date line, from sm in the target column). A run whose list was not
 *  read (see bulkListUnread) is named by that, as in `bulkLabel`. */
export function bulkListLabel(run: Pick<BulkRun, 'kind' | 'total'>, i18n: BulkI18n, countsPending = false, listUnread: BulkListUnread | null = null): string {
	if (listUnread !== null) return i18n.t(BULK_LIST_LABEL_UNREAD_KEY[listUnread]);
	const one = !countsPending && run.total === 1 ? '_one' : '';
	const n = countsPending ? i18n.t('bulk.head.counts_pending') : String(run.total);
	return i18n.tf(run.kind === 'undo' ? `bulk.list_label_undo${one}` : `bulk.list_label${one}`, { n });
}

/** The undo offer's sentence: written targets only, written plus targets of which it is open
 *  whether the change arrived, or only those. The open ones are named apart from the written ones
 *  (the head's count), because the undo reads them first and resets only where the run's value is.
 *  Targets the write found already holding their value follow in a sentence of their own: they stay. */
export function bulkUndoExplainText(run: Pick<BulkRunDetailData, 'undoableParts' | 'foundAsPlanned'> & { changes?: Pick<BulkRunDetailData['changes'], 'delete'> }, i18n: BulkI18n): string {
	const open = run.undoableParts?.open ?? 0;
	let text: string;
	if (open === 0) text = i18n.t('bulk.undo.explain');
	else {
		const one = open === 1 ? '_one' : '';
		const key = run.undoableParts!.written > 0 ? `bulk.undo.explain_open${one}` : `bulk.undo.explain_open_only${one}`;
		text = i18n.tf(key, { n: String(open) });
	}
	// A target the write found already holding its value was not written, so the undo leaves it:
	// said here, before the owner prepares it, as the approval's count leaves it out.
	const found = run.foundAsPlanned ?? 0;
	if (found <= 0) return text;
	// An entry to delete that was gone already holds no value, so "held the planned value" is wrong
	// for it. A run with a delete in it says "already as planned", which holds for every found target.
	const key = (run.changes?.delete ?? 0) > 0 ? 'bulk.undo.explain_found_as_planned' : 'bulk.undo.explain_found';
	return `${text} ${i18n.tf(found === 1 ? `${key}_one` : key, { n: String(found) })}`;
}

/** The undo approval's count sentence. `n` is every target the undo gives a value back; of those,
 *  `undoOpen` take back a write that was never confirmed, so they are not counted as getting a
 *  value back but named as checked first. The counts leave out the targets the owner took out.
 *  Where none gets a value back, the sentence says why: the owner took out every target that got
 *  one (`tookOut`, one of the listed targets is taken out); no listed target gets its previous value back, say because the shop kept markup of
 *  its own on each (`listed`, the table holds a target, none taken out); or a source that only
 *  created entries. With no entry to delete either, the approval is locked. */
export function bulkUndoApproveText(
	run: Pick<BulkRunDetailData, 'changes' | 'undoOpen'>,
	i18n: BulkI18n,
	opts: { tookOut?: boolean; listed?: boolean } = {},
): string {
	const n = run.changes.update + run.changes.create;
	if (n === 0) {
		const deletes = run.changes.delete;
		const { tookOut = false, listed = false } = opts;
		if (deletes === 0) return i18n.t(tookOut ? 'bulk.undo.all_taken_out' : 'bulk.undo.nothing_back');
		const key = tookOut ? 'bulk.undo.only_deletes' : (listed ? 'bulk.undo.none_back_deletes' : 'bulk.undo.deletes_only');
		return i18n.tf(bulkOne(key, deletes), { n: String(deletes) });
	}
	const open = Math.min(run.undoOpen ?? 0, n);
	if (open === 0) return i18n.tf(bulkOne('bulk.undo.approve_explain', n), { n: String(n) });
	const openOne = open === 1 ? '_one' : '';
	const written = n - open;
	if (written === 0) return i18n.tf(`bulk.undo.approve_open_only${openOne}`, { n: String(open) });
	const head = i18n.tf(written === 1 ? 'bulk.undo.approve_written_one' : 'bulk.undo.approve_written', { w: String(written) });
	return `${head} ${i18n.tf(`bulk.undo.approve_open_more${openOne}`, { n: String(open) })} ${i18n.t('bulk.undo.approve_changed_stay')}`;
}

/** The line about targets that held another value than expected when lynox last read them, or
 *  null when there are none. Worded for every case: after a send without a clear answer lynox did
 *  send to them (so not "not written"), an undo expects what its source wrote (so not "since the
 *  preview"), a later resume reads them again (so of the last read only), and a local run has no
 *  provider to name. */
export function bulkConflictsText(run: Pick<BulkRun, 'conflicts' | 'heads'>, i18n: BulkI18n): string | null {
	// The head's conflicts where the engine sends them: a target two loops raced on is written
	// and still carries the losing loop's conflict, and lynox did not leave it as it was.
	const n = run.heads?.conflict ?? run.conflicts;
	if (n <= 0) return null;
	return n === 1 ? i18n.t('bulk.conflicts_one') : i18n.tf('bulk.conflicts', { n: String(n) });
}

/** Targets the run writes — the most an approval can let it write. */
export function bulkWriting(run: Pick<BulkRun, 'changes'>): number {
	return run.changes.update + run.changes.create + run.changes.delete;
}

/** The most this approval may let the run write: all its targets, or the first judged run's
 *  size where the engine holds it there ({@link BulkRunDetailData} `judgeSeen.capped`). */
export function bulkApproveMost(run: Pick<BulkRunDetailData, 'changes' | 'judgeSeen'>): number {
	const all = bulkWriting(run);
	return run.judgeSeen?.capped === true ? Math.min(all, run.judgeSeen.firstRunMax) : all;
}

/** Whether the run stands at its probe: an external run that wrote one target and halted.
 *  The server names a probe only where confirming it can succeed. A run that finished is not
 *  at its probe: it has nothing left to write. */
export function bulkAtProbe(run: Pick<BulkRunDetailData, 'probe' | 'haltReason' | 'phase'>): boolean {
	return run.probe !== null && run.haltReason !== null && run.phase === 'writing';
}

/** Whether a planned run waits for the owner to start it, rather than having halted on a failure. */
export function bulkWaitsForStart(run: Pick<BulkRun, 'phase' | 'haltKey'>): boolean {
	return run.phase === 'planned' && (run.haltKey === 'awaitingStart' || run.haltKey === 'listed');
}

/** Whether the engine is moving the run on by itself right now: reading its list or judging it
 *  (planned, no halt), or writing it (approved, or writing without a halt). Every other state
 *  waits for the owner or has ended, so the page has nothing to wait for there. */
export function bulkEngineWorking(run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'haltReason'>): boolean {
	// Any halt, by its key or by a reason this page does not know (an engine newer than the page).
	if (run.haltKey !== null || run.haltReason !== null) return false;
	return run.phase === 'planned' || run.phase === 'approved' || run.phase === 'writing';
}

/** Whether the engine is reading the run's list now, by what the runs list knows of a run: the
 *  same step as the page's {@link bulkWorkingStep} `list`, while the list is still to be read and
 *  no halt stands (a list is read before the run can be approved, so no phase needs naming). The
 *  list's title and count then read „–“ as the page's do: nothing is counted yet. */
export function bulkReadsList(run: Pick<BulkRun, 'phase' | 'haltKey' | 'haltReason' | 'list'>): boolean {
	return bulkEngineWorking(run) && run.list?.state === 'pending';
}

/** A run planned from a list that has not read it and knows no target: `later` while it waits for
 *  its start or halted where going on reads on, `never` where it halted on a cause it has to be
 *  planned again for (its list is not read by this run). */
export type BulkListUnread = 'later' | 'never';

const BULK_LIST_UNREAD_KEY: Record<BulkListUnread, string> = { later: 'bulk.label_list_unread', never: 'bulk.label_list_not_read' };
const BULK_LIST_LABEL_UNREAD_KEY: Record<BulkListUnread, string> = { later: 'bulk.list_label_list_unread', never: 'bulk.list_label_list_not_read' };

/** Where a run planned from a list stands while it has not read the list and knows no target (see
 *  BulkListUnread), or null. Its size of 0 would read as an empty list, and the dash as a list being
 *  read now, so the title names the list as not read. A read that halted part-way counts the targets
 *  it found; a run that ended before its list was read only counts. */
export function bulkListUnread(run: Pick<BulkRun, 'phase' | 'total' | 'haltKey' | 'haltReason' | 'list'>): BulkListUnread | null {
	if (run.phase !== 'planned' || run.total !== 0 || run.list?.state !== 'pending' || bulkEngineWorking(run)) return null;
	return run.haltKey !== null && BULK_RESTART_NONE.has(run.haltKey) ? 'never' : 'later';
}

/** The step the engine is working on while it moves a run on by itself, for the page's working
 *  line: reading the list (its first page is set only while the list is still being read),
 *  reading the targets, judging them (a judged run reads them in the same step), writing, or
 *  taking a run back (an undo writes too). Null for a run the engine is not working on ({@link bulkEngineWorking}). */
export type BulkWorkingStep = 'list' | 'read' | 'judge' | 'write' | 'undo';

export function bulkWorkingStep(run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'haltReason' | 'listFirstPage' | 'judge' | 'kind'>): BulkWorkingStep | null {
	if (!bulkEngineWorking(run)) return null;
	if (run.phase === 'approved' || run.phase === 'writing') return run.kind === 'undo' ? 'undo' : 'write';
	if (run.listFirstPage !== null) return 'list';
	return run.judge !== null ? 'judge' : 'read';
}

/** The working line of a step: its key and the run's numbers it names. Judging counts the
 *  verdicts out of the targets the judge reads (an engine that does not count them gets the
 *  line without numbers); writing and taking back count the targets done out of those the run
 *  plans to write. A target the read turns invalid leaves the judge's count: the targets it
 *  judges can shrink while it reads them. Reading the list or the targets names no number: the engine does not count it. */
export function bulkWorkingLine(
	step: BulkWorkingStep,
	run: Pick<BulkRun, 'judge' | 'applied' | 'changes'>,
): { key: string; params: Record<string, string> } {
	if (step === 'judge') {
		const judged = run.judge?.judged;
		if (judged === undefined) return { key: 'bulk.working.judge_open', params: {} };
		return { key: 'bulk.working.judge', params: { k: String(judged), n: String(judged + (run.judge?.unjudged ?? 0)) } };
	}
	if (step === 'write' || step === 'undo') {
		// Out of every target the run plans to write: `applied` counts each once, one found as
		// planned too, so it never passes them. Read as done, not as written: the head counts a
		// target found so as unchanged. An approval or a probe that ends the write earlier
		// halts the run, and the halt's sentence says why; the line is gone then.
		return { key: `bulk.working.${step}`, params: { a: String(run.applied), n: String(bulkWriting(run)) } };
	}
	return { key: `bulk.working.${step}`, params: {} };
}

/** Whether the run's size is not known yet: while the list is read, the targets are still being
 *  found, so the title and the head show a dash instead of a number. */
export function bulkCountsPending(step: BulkWorkingStep | null): boolean {
	return step === 'list';
}

/** Phases before the run writes: planned (reading, judging), previewed, approved. */
const BULK_BEFORE_WRITE: ReadonlySet<BulkPhase> = new Set(['planned', 'previewed', 'approved']);

/** The head's counts. While the list is read there is nothing to count yet. Until the run has
 *  begun to write (the probe or the run), only the number of targets stands: a „geschrieben 0 ·
 *  Konflikte 0 · fehlgeschlagen 0“ before any write reads as a finished run. Once a target is
 *  written, in conflict or failed, the counts stand whatever the phase: each target in one class
 *  ({@link bulkHeadParts}), so they add up to the number of targets. An engine that sends no
 *  classes gets the overlapping counts it has, and an apply run among them also the targets taken
 *  out, which no other count holds. */
export function bulkHeadCounts(
	step: BulkWorkingStep | null,
	run: Pick<BulkRunDetailData, 'kind' | 'phase' | 'total' | 'applied' | 'conflicts' | 'failed' | 'heads' | 'haltKey' | 'probe' | 'haltReason'> & { deselected?: number },
	i18n: BulkI18n,
): string {
	if (step === 'list') return i18n.t('bulk.head.counts_pending');
	const n = String(run.total);
	if (BULK_BEFORE_WRITE.has(run.phase) && run.applied === 0 && run.conflicts === 0 && run.failed === 0) return i18n.tf(bulkOne('bulk.heads.total', run.total), { n });
	if (run.heads === undefined) {
		// An older engine sends no classes: a target taken out still counts beside the ones written.
		if (run.kind !== 'undo' && (run.deselected ?? 0) > 0) return i18n.tf('bulk.head.counts_taken_out', { n, a: String(run.applied), d: String(run.deselected), c: String(run.conflicts), f: String(run.failed) });
		return i18n.tf(run.kind === 'undo' ? 'bulk.head.counts_undo' : 'bulk.head.counts', { n, a: String(run.applied), c: String(run.conflicts), f: String(run.failed) });
	}
	return i18n.tf(bulkOne('bulk.heads.line', run.total), { n, parts: bulkHeadParts(run, run.heads, i18n).join(' · ') });
}

/** Phases after which the run writes nothing more. */
const BULK_ENDED: ReadonlySet<BulkPhase> = new Set(['done', 'aborted', 'undone']);

/** The classes the head names, in the engine's rank order, except that the written targets
 *  come before the ones taken back. Written, conflicts and failed always
 *  stand, at 0 too: they are what the owner looks for. Every other class stands only when it
 *  holds a target. A target taken back without having been written (`settled`: a send whose
 *  answer was never recorded, which the rollback wrote back or found as before) reads „wie
 *  vorher“, apart from the ones taken back: whether the send arrived is not known, so it is
 *  neither called taken back nor not written (U-491). An undo run's writes are what it took
 *  back, and what it in turn took back is restored. The rest is pending while the run may still
 *  write it. Once the run has ended, or halted with no way on (`bulkResumeKind` `none`), lynox
 *  has no result for it: it may hold a send whose answer was never recorded, so it is not called
 *  not written. */
export function bulkHeadParts(run: Pick<BulkRunDetailData, 'kind' | 'phase' | 'haltKey' | 'probe' | 'haltReason'>, heads: BulkHeads, i18n: BulkI18n): string[] {
	const undo = run.kind === 'undo';
	const noWayOn = BULK_ENDED.has(run.phase) || ((run.phase === 'approved' || run.phase === 'writing')
		&& run.haltKey !== null && BULK_RESUME_NONE.has(run.haltKey) && !bulkAtProbe(run));
	const parts: [key: string, n: number, always: boolean][] = [
		['bulk.heads.deselected', heads.deselected, false],
		['bulk.heads.invalid', heads.invalid, false],
		['bulk.heads.no_new_value', heads.noNewValue ?? 0, false],
		['bulk.heads.unchanged', heads.unchanged, false],
		[undo ? 'bulk.heads.undone' : 'bulk.heads.written', heads.written, true],
		[undo ? 'bulk.heads.restored' : 'bulk.heads.undone', heads.takenBack, false],
		['bulk.heads.as_before', heads.settled, false],
		[bulkOne('bulk.heads.conflict', heads.conflict), heads.conflict, true],
		[bulkOne('bulk.heads.unclear', heads.unclear), heads.unclear, false],
		['bulk.heads.failed', heads.failed, true],
		[noWayOn ? 'bulk.heads.no_result' : 'bulk.heads.open', heads.open, false],
	];
	return parts.filter(([, n, always]) => always || n > 0).map(([key, n]) => i18n.tf(key, { n: String(n) }));
}

/** How the page follows a run the engine is moving on: it asks for the run every `BULK_FOLLOW_MS`
 *  while the tab is visible, loads it whole once the run stopped working, and gives up after
 *  `BULK_FOLLOW_MAX_MS` (a run still working then is reloaded by the owner). The engine allows a
 *  client (by IP) 120 requests a minute, and an idle tab already asks about 28 (active runs every
 *  4 s, the status bar every 30 s): one ask every 5 s adds 12. A refused ask (429 or any failure)
 *  waits longer each time — twice as long, at least as long as Retry-After says, at most
 *  `BULK_FOLLOW_BACKOFF_MAX_MS` — and never turns the page into an error. */
export const BULK_FOLLOW_MS = 5000;

/** Whether the page shows `target` among the changes rather than fold it with the unchanged ones:
 *  every change, and an unchanged target that left a field unwritten for a reason of its own, so
 *  the owner sees why lynox wrote nothing there (U-785). */
export function bulkShownAsChange(target: Pick<BulkTarget, 'change' | 'unwritten'>): boolean {
	return target.change !== 'unchanged' || (target.unwritten?.length ?? 0) > 0;
}

/** The i18n key of the reason a field was left unwritten (U-785); an unknown reason reads as not
 *  found. A table run's target is a row: a value not found is said of the row's data, not of a product. */
export function bulkUnwrittenReasonKey(reason: string, dataStore = false): string {
	const known = (BULK_UNWRITTEN_REASONS as readonly string[]).includes(reason) ? reason : 'not_found';
	return `bulk.preview.unwritten.${known === 'not_found' && dataStore ? 'not_found_row' : known}`;
}
export const BULK_FOLLOW_MAX_MS = 10 * 60 * 1000;
export const BULK_FOLLOW_BACKOFF_MAX_MS = 60_000;

/** The sentence for a load of the bulk pages that failed. The engine answers 429 when one
 *  client sent too many requests within its window; that is not an engine that cannot be
 *  reached, so it gets its own sentence. Only when every failed answer was a 429: a network
 *  error (no status, `null`) or any other status keeps `common.load_failed`. */
export function bulkLoadErrorKey(failed: readonly (number | null)[]): 'common.rate_limited' | 'common.load_failed' {
	return failed.length > 0 && failed.every((s) => s === 429) ? 'common.rate_limited' : 'common.load_failed';
}

/** The sentence for a load of one run's page that failed. A run the engine no longer holds
 *  answers 404 with `not_found`: a later plan removed it over the limit, or an unapproved judged
 *  run expired. That is not an engine out of reach, so it has a sentence of its own. A 404 without
 *  the code (bulk runs switched off) keeps the load sentence. */
export function bulkRunLoadErrorKey(status: number | null, code?: string | null): 'bulk.run_gone' | 'common.rate_limited' | 'common.load_failed' {
	return status === 404 && code === 'not_found' ? 'bulk.run_gone' : bulkLoadErrorKey([status]);
}

/** A load of a run's page that failed on an answer, with the answer's status. A thrown error
 *  of another kind (no answer at all) carries none. */
export class BulkLoadFailed extends Error {
	constructor(readonly status: number | null, readonly code: string | null = null) {
		super('bulk load failed');
	}
}

/** The next wait of a follow loop after an ask: back to the base after a good answer, longer
 *  after a refused one (`retryAfterS` from a 429's Retry-After, when it names seconds). */
export function bulkFollowDelay(prev: number, ok: boolean, retryAfterS: number | null): number {
	if (ok) return BULK_FOLLOW_MS;
	const asked = retryAfterS !== null && Number.isFinite(retryAfterS) && retryAfterS > 0 ? retryAfterS * 1000 : 0;
	return Math.min(Math.max(prev * 2, asked), BULK_FOLLOW_BACKOFF_MAX_MS);
}

/** Whether the run can be taken back now: an apply run that stopped, has something an undo
 *  would take back, and is not at its probe (that has its own way back). An atomic run is taken
 *  back whole or not at all, so only once it finished: the engine refuses any other
 *  (`atomic_partial`), and one that aborted has already rolled back what it could. */
export function bulkCanUndo(run: Pick<BulkRunDetailData, 'kind' | 'phase' | 'haltReason' | 'undoable' | 'probe' | 'atomic'> & Partial<Pick<BulkRunDetailData, 'undoableParts'>>): boolean {
	if (run.kind !== 'apply' || run.undoable <= 0 || bulkAtProbe(run)) return false;
	// Only what the head shows as written, or a send of which it is open whether it arrived: a run
	// whose every other send the host refused changed nothing an undo could take back. This trusts
	// the engine's reading of a refusal: a send counts as refused only on an answer that says the
	// host did not act; a timeout or an unreadable answer stays open.
	if (run.undoableParts !== undefined && run.undoableParts.written + run.undoableParts.open === 0) return false;
	if (run.atomic) return run.phase === 'done';
	return run.phase === 'done' || run.phase === 'aborted' || (run.phase === 'writing' && run.haltReason !== null);
}

/** The halts that end an atomic run in a rollback, each with its own sentence on the page
 *  (`bulk.halt.<key>`). The incomplete ones name targets, which the page marks. */
const BULK_ROLLED_BACK = new Set(['atomicRolledBack', 'atomicStoppedRolledBack', 'atomicTimeRolledBack', 'atomicOffRolledBack']);
const BULK_ROLLBACK_INCOMPLETE = new Set(['atomicRollbackIncomplete', 'atomicStoppedRollbackIncomplete', 'atomicTimeRollbackIncomplete', 'atomicOffRollbackIncomplete']);
/** The rollbacks the lynox team turning bulk runs off ended in: the page opens only once they are
 *  on again, and their sentence ends with the way on (a mandate's names no act of the owner's). */
const BULK_ROLLED_BACK_OFF = new Set(['atomicOffRolledBack', 'atomicOffRollbackIncomplete']);

/** The page's own sentence for an atomic run that rolled back, and whether the rollback left
 *  targets to mark. Null for any other run: it keeps the other sentences or the engine's reason.
 *  A rolled-back run offers no way on: it is aborted, so neither writing on nor an undo applies. */
export function bulkRollbackText(
	run: Pick<BulkRun, 'phase' | 'haltKey'> & Partial<Pick<BulkRun, 'kind'>>,
	i18n: BulkI18n,
	/** A session the page offers no act (a mandate's, or one whose owner is not known yet): it is
	 *  asked to plan nothing, so the lynox team's off reads only that bulk runs work again. */
	noAct = false,
): { cause: string; incomplete: boolean } | null {
	const key = run.haltKey;
	if (run.phase !== 'aborted' || key === null) return null;
	const incomplete = BULK_ROLLBACK_INCOMPLETE.has(key);
	if (!incomplete && !BULK_ROLLED_BACK.has(key)) return null;
	// An undo's names the run it takes back: the page links those words ({@link bulkRolledBackParts}).
	const cause = i18n.tf(bulkHaltKeyOf(run, `bulk.halt.${key}`), { link: i18n.t('bulk.resume.none_undo_link') });
	// An undo's step names the undo; a session with no act reads only that bulk runs work again, named
	// here (`_mandate`), not left to the mandate's wording: a session whose owner is not known has none.
	const stepKey = bulkHaltKeyOf(run, 'bulk.halt.atomicOff_step');
	return { cause: BULK_ROLLED_BACK_OFF.has(key) ? `${cause} ${i18n.t(noAct ? `${stepKey}_mandate` : stepKey)}` : cause, incomplete };
}

/** An atomic undo that rolled back says to start it again from the page of the run it undoes:
 *  its sentence split around the words the page links to that run. Null for any other run, and
 *  for an undo that names no run (its sentence then stands as {@link bulkRollbackText} words it). */
export function bulkRolledBackParts(
	run: Pick<BulkRun, 'phase' | 'haltKey' | 'kind' | 'sourceRunId'>,
	i18n: Pick<BulkI18n, 't'>,
): { before: string; link: string; after: string } | null {
	if (run.kind !== 'undo' || run.phase !== 'aborted' || run.sourceRunId === null) return null;
	if (run.haltKey !== 'atomicRolledBack' && run.haltKey !== 'atomicTimeRolledBack') return null;
	// A mandate's form names no way to start it, so it has no words to link (U-437).
	const text = i18n.t(`bulk.halt.${run.haltKey}_undo`);
	if (!text.includes('{link}')) return null;
	const [before = '', after = ''] = text.split('{link}');
	return { before, link: i18n.t('bulk.resume.none_undo_link'), after };
}

/** The halts that end an unapproved run before it wrote anything: another judged run took its
 *  place, or the access that planned it ended. Both leave the run aborted. */
const BULK_ENDED_UNAPPROVED = new Set(['superseded', 'mandateEnded', 'discarded']);

/** The label key of the button that starts a run waiting for its start, exactly as the page
 *  shows it; null where the page shows no button (a judge it cannot use, or a list or judge
 *  the run lacks the data to show). */
export function bulkStartButtonKey(
	run: Pick<BulkRunDetailData, 'listFirstPage' | 'judgeServedBy' | 'judgeRule'>,
	kind: BulkStartKind | null,
	supersedable: boolean,
): string | null {
	if (kind === 'read') return 'bulk.start.read';
	if (kind === 'list') return run.listFirstPage ? 'bulk.start.list' : null;
	if (kind === 'judge') return run.judgeServedBy && run.judgeRule ? (supersedable ? 'bulk.start.supersede_yes' : 'bulk.start.judge') : null;
	return null;
}

/** The page's own sentences for the halts that neither a restart nor writing on moves past: a
 *  run waiting for its start, one at a probe it may not write past yet, and one ended before it
 *  was approved. `cause` replaces the engine's reason; `step` says what the owner does next.
 *  `startButton`: the label of the start button the page shows ({@link bulkStartButtonKey}),
 *  null when it shows none. Null on any other halt. */
export function bulkStateText(
	run: Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'probe' | 'haltReason' | 'listFirstPage' | 'judge' | 'judgeServedBy' | 'judgeOwnKey'> & Partial<Pick<BulkRunDetailData, 'kind'>>,
	startButton: string | null,
	i18n: BulkI18n,
): { cause: string; step: string | null } | null {
	const key = run.haltKey;
	if (key === null) return null;
	if (bulkWaitsForStart(run)) {
		if (startButton !== null) return { cause: i18n.tf(`bulk.halt.${key}_start`, { button: startButton }), step: null };
		// No button: a judge the run cannot use has its note on the page; a judge it can use but
		// no button means the rule went only to the owner, and someone else is looking.
		return { cause: i18n.t(bulkStartKind(run) === 'judge' ? 'bulk.halt.wait_owner_only' : 'bulk.halt.wait_no_start'), step: null };
	}
	// Set only while writing (bulk-apply), where the probe panel can stand.
	if (key === 'probeRequired' && run.phase === 'writing') {
		// The probe panel stands only where the server offers a probe confirming can file.
		return { cause: i18n.t('bulk.halt.probeRequired'), step: i18n.t(bulkAtProbe(run) ? 'bulk.halt.probeRequired_confirm' : 'bulk.halt.probeRequired_replan') };
	}
	if (run.phase === 'aborted' && BULK_ENDED_UNAPPROVED.has(key)) return { cause: i18n.t(bulkHaltKeyOf(run, `bulk.halt.${key}`)), step: null };
	return null;
}

/** What the page says under "halted because": its own sentence where it has one, else the
 *  engine's reason. `startButton` as for {@link bulkStateText}. `mandate`: a session the page
 *  offers no act (a mandate's, or one whose owner is not known yet) is shown no step that names a
 *  button it does not see: a run waiting for its start says who starts it. */
export function bulkHaltCause(
	run: Parameters<typeof bulkHaltText>[0] & Parameters<typeof bulkResumeText>[0] & Parameters<typeof bulkStateText>[0],
	managed: boolean | null,
	startButton: string | null,
	i18n: BulkI18n,
	mandate = false,
	/** Whether the page refuses writing on for good (`resumeHopeless` on the page): it then shows the
	 *  line of what stays under the halt only for an undo refused as stale ({@link bulkStaleUndoKeeps}). */
	hopeless = false,
	/** Whether that refusal was an undo's as stale (`staleUndo` on the page). */
	staleUndo = false,
): string {
	// A halt whose cause is the owner's alone: the server gives any other reader this key in place of
	// the cause (U-752), and the page says no more than that the owner sees why.
	if (run.haltKey === 'ownerOnly') return i18n.t('bulk.halt.ownerOnly');
	if (bulkAtProbe(run) && run.haltKey === 'maxTargets') return i18n.t('bulk.halted_after_probe');
	// Turned off by the lynox team: where the owner's block below says what stays — the line under
	// writing on (`kept_write`, `kept_undo`, not their `_none`), or under a stale undo's refusal
	// (`kept_undo_stays`) — the cause leaves out its own such sentence.
	if (run.haltKey === 'bulkRunsOff' && !mandate) {
		const kind = bulkResumeKind(run);
		const keptKey = kind === null ? null : bulkResumeKeptKey(run, kind);
		const staysBelow = hopeless ? bulkStaleUndoKeeps(run, staleUndo) : keptKey !== null && !keptKey.includes('_none');
		if (staysBelow) return i18n.t(`${bulkHaltKeyOf(run, 'bulk.halt.bulkRunsOff')}_kept`);
	}
	const own = bulkHaltText(run, managed, i18n, false)?.cause ?? bulkResumeText(run, managed, i18n, false)?.cause ?? bulkRollbackText(run, i18n, mandate)?.cause
		// A store's own cause has the page's sentence in every phase, never the engine's reason.
		?? (run.haltKey !== null && (BULK_STORE_CAUSES_NO_WAY_ON.has(run.haltKey) || BULK_STORE_CAUSES_GOING_ON.has(run.haltKey)) ? i18n.t(`bulk.halt.${run.haltKey}`) : undefined)
		?? (run.haltKey !== null && BULK_CAUSES_EVERY_PHASE.has(run.haltKey) ? bulkEveryPhaseCause(run, i18n)!.text : undefined)
		// A form no approval confirmed, where the page offers no writing on (`bulkResumeKind` null):
		// a run approved wide on a probe of the form as it was measured needs a probe of its own of
		// the unmeasured form now, which no page confirms for it. Its sentence names the way there
		// is, never a confirmation the page does not offer. A run at its probe is not such a run: its
		// probe block offers the confirmation, so the cause is the form's own sentence that asks for it.
		?? (run.haltKey === 'writeFormUnconfirmed' && (run.phase === 'approved' || run.phase === 'writing')
			? i18n.t(bulkAtProbe(run) ? bulkHaltKeyOf(run, 'bulk.halt.writeFormUnconfirmed') : 'bulk.halt.writeFormUnconfirmed_replan')
			: undefined);
	if (own !== undefined) {
		// A mandate sees no step to go on with: it reads that the owner can, where the page offers the owner that.
		const key = run.haltKey;
		if (mandate && key !== null && BULK_STORE_CAUSES_GOING_ON.has(key) && bulkOwnerGoesOn(run)) return `${own} ${i18n.t(`bulk.halt.${key}_before_mandate`)}`;
		// Turned off by the lynox team: a mandate, or a session whose owner is not known yet, reads only
		// that bulk runs work again, never the owner's "you can continue" (named, as the store causes do).
		if (mandate && key === 'bulkRunsOff' && bulkOwnerGoesOn(run)) return `${own} ${i18n.t('bulk.halt.bulkRunsOff_before_mandate')}`;
		return own;
	}
	if (mandate && bulkWaitsForStart(run)) return i18n.t('bulk.halt.wait_owner_only');
	const state = bulkStateText(run, startButton, i18n);
	if (state !== null) return state.step === null || mandate ? state.cause : `${state.cause} ${state.step}`;
	return run.haltReason ?? '';
}

/** The page's sentence for a start check's refusal on a store's own cause (the engine's code
 *  `reach_approve_<cause>` or `reach_resume_<cause>`, U-232): approving says to approve again once
 *  the cause is gone, writing on says the halt's cause. Null for any other code. */
export function bulkReachRefusalKey(code: string): string | null {
	const m = /^reach_(approve|resume)_([A-Za-z]+)$/.exec(code);
	if (m === null || !(BULK_STORE_CAUSES_GOING_ON.has(m[2]!) || BULK_STORE_CAUSES_NO_WAY_ON.has(m[2]!))) return null;
	return m[1] === 'approve' ? `bulk.reach.approve.${m[2]!}` : `bulk.halt.${m[2]!}`;
}

/** Whether a start check refused approving or writing on, on a store's cause that no wait and no
 *  retry clears (the instance is self-hosted; the store's preset pins no API version): the page then
 *  offers neither for that run, and the cause stands as the reason. */
export function bulkReachHopeless(code: string | undefined): boolean {
	const m = code === undefined ? null : /^reach_(?:approve|resume)_([A-Za-z]+)$/.exec(code);
	return m !== null && BULK_STORE_CAUSES_NO_WAY_ON.has(m[1]!);
}

/** Whether an undo refused approving or writing on for good: an undo whose run changed since it
 *  was planned (`undo_stale`), or a run with a finished undo (`source_undone`). Every further press
 *  meets the same refusal. The second clears only where an undo of that undo finishes, and an undo
 *  that wrote nothing has none: the way on is a new plan, as its sentence says. */
export function bulkUndoHopeless(code: string | undefined): boolean {
	return code === 'undo_stale' || code === 'source_undone';
}

/** The sentence a refusal that turns approving and writing on off stands as, at the button it
 *  turned off: a store's cause no retry clears, or one of {@link bulkUndoHopeless}. */
export function bulkHopelessKey(code: string): string | null {
	return bulkUndoHopeless(code) ? `bulk.resume.refused.${code}` : bulkReachRefusalKey(code);
}

/** Whether the page offers the owner to continue the run from this halt: a restart for a planned
 *  run, writing on for one that wrote. Not checking: that is not continuing the run, and the
 *  mandate's sentence says the owner can continue it. */
function bulkOwnerGoesOn(run: Parameters<typeof bulkHaltText>[0] & Parameters<typeof bulkResumeText>[0]): boolean {
	if (run.phase === 'planned') {
		const restart = bulkRestartKind(run);
		return restart !== null && !BULK_NO_RESTART_BUTTON.has(restart);
	}
	const resume = bulkResumeKind(run);
	return resume === 'write' || resume === 'max';
}

/** The address the support halts point to. */
export const BULK_SUPPORT_EMAIL = 'support@lynox.ai';

/** The halts whose sentence on a managed instance sends the owner to support. */
const BULK_SUPPORT_HALTS = new Set(['blocked', 'shopifyWriteOff']);

/** A `mailto:` link to support for a halt whose sentence names support, with a subject naming
 *  the run and its host and nothing else from the run; null on any other halt, on a
 *  self-hosted instance, and where the page shows no such sentence. */
export function bulkSupportMailto(
	run: Pick<BulkRunDetailData, 'id' | 'phase' | 'haltKey' | 'targetSystem' | 'probe' | 'haltReason' | 'probeConfirmed' | 'maxTargets' | 'changes' | 'listFirstPage' | 'judge' | 'judgeServedBy' | 'judgeOwnKey' | 'sentUnknown' | 'resumeSends' | 'resumeTries' | 'resumeOpen' | 'conflicts'>,
	managed: boolean | null,
	i18n: BulkI18n,
): string | null {
	if (managed === false || run.haltKey === null || !BULK_SUPPORT_HALTS.has(run.haltKey)) return null;
	// The sentence stands with the way on: a restart for a planned run, writing on for one that wrote.
	// `nothing` leaves the halt's own sentence out, so the link has nothing to stand with.
	const resumeKind = run.phase === 'planned' ? null : bulkResumeKind(run);
	// A planned run the page offers no restart for shows no step that promises one (ux U-105 L1),
	// so no sentence for the link either.
	const restartKind = run.phase === 'planned' ? bulkRestartKind(run) : null;
	const shown = run.phase === 'planned' ? restartKind !== null && !BULK_NO_RESTART_BUTTON.has(restartKind)
		: resumeKind !== null && resumeKind !== 'nothing';
	if (!shown) return null;
	const subject = i18n.tf('bulk.halt.support_subject', { run: run.id, host: bulkSystemName(run.targetSystem, i18n) });
	return `mailto:${BULK_SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;
}

/** Whether an atomic run's rollback did not complete, so the page has targets to mark. The page
 *  then loads every target: a mark on a page the owner never opens would not be seen. */
export function bulkRollbackIncomplete(run: Pick<BulkRun, 'phase' | 'haltKey'>): boolean {
	return run.phase === 'aborted' && run.haltKey !== null && BULK_ROLLBACK_INCOMPLETE.has(run.haltKey);
}

/** Whether the page marks this target: the run's rollback did not complete, and this is a
 *  target it wrote, or sent to without recording it, and did not take back. */
export function bulkRollbackLeft(run: Pick<BulkRun, 'phase' | 'haltKey'>, target: Pick<BulkTarget, 'written' | 'undone'>): boolean {
	return bulkRollbackIncomplete(run) && target.written === true && target.undone !== true;
}

/** Whether the page marks this target as taken back: the run wrote it and an undo or a rollback
 *  took that write back. A target the run never wrote, that a rollback only settled, or one found
 *  already as planned, is not marked: nothing of the run's changed there. */
export function bulkTakenBack(target: Pick<BulkTarget, 'written' | 'undone'>): boolean {
	return target.written === true && target.undone === true;
}

/** Per target the owner still writes: how many OTHER targets get the same new value in the same
 *  field. A judge can give different products one value (three products with one SEO title), and
 *  the preview showed each row alone. Only text values count, a target's own text such as a
 *  product's title or an image's alt text; a target that writes a list, a number or a flag into a
 *  field is not counted for that field at all. Field changes only, by their exact new text; an
 *  empty or missing value is no value, though a target that clears the field still writes it. On
 *  a run without a judge, a field in which every target that writes it gets one value is not marked:
 *  that is the order („set every SEO title to …“), not a duplicate. A judged run has no fixed
 *  value, so one value for all its targets is marked. A target that shares values in several
 *  fields counts its largest group. Targets without a shared value are absent. A field the judge
 *  fills from a fixed list of choices (`choiceFields`) is not counted either: many targets getting
 *  the same choice is what such a field is for. */
export function bulkSameValueOthers(
	targets: readonly Pick<BulkTarget, 'seq' | 'change' | 'diff' | 'deselected'>[],
	{ judged, choiceFields }: { judged: boolean; choiceFields?: ReadonlySet<string> },
): Map<number, number> {
	// Per field: who writes it, and who gets which value.
	const byField = new Map<string, { writers: Set<number>; values: Map<string, Set<number>> }>();
	for (const x of targets) {
		if (x.deselected || (x.change !== 'update' && x.change !== 'create') || x.diff.kind !== 'fields') continue;
		for (const { field, after } of x.diff.fields) {
			// A list, a number or a flag is no target's own text, and neither is one of a field's choices.
			if (after !== null && after !== undefined && typeof after !== 'string') continue;
			if (choiceFields?.has(field) === true) continue;
			let f = byField.get(field);
			if (f === undefined) { f = { writers: new Set(), values: new Map() }; byField.set(field, f); }
			// Every target that writes the field counts toward „all“, also one that clears it.
			f.writers.add(x.seq);
			if (typeof after !== 'string' || after.trim() === '') continue;
			const seqs = f.values.get(after);
			if (seqs === undefined) f.values.set(after, new Set([x.seq]));
			else seqs.add(x.seq);
		}
	}
	const others = new Map<number, number>();
	for (const { writers, values } of byField.values()) {
		for (const seqs of values.values()) {
			if (seqs.size < 2) continue;
			// One value for every target that writes this field: the order itself, unless a judge chose it.
			if (!judged && seqs.size === writers.size) continue;
			for (const seq of seqs) others.set(seq, Math.max(others.get(seq) ?? 0, seqs.size - 1));
		}
	}
	return others;
}

/** The fields a judged run's rule fills from a fixed list of choices (an `enum` in its schema). */
export function bulkChoiceFields(rule: Pick<NonNullable<BulkRunDetailData['judgeRule']>, 'schema'> | null): Set<string> {
	if (rule === null) return new Set();
	return new Set(Object.entries(rule.schema.properties).filter(([, shape]) => bulkFieldChoices(shape) !== null).map(([field]) => field));
}

/** How many targets the owner still writes whose SEO text gains an `&`: the products
 *  the preview's line names. One the owner took out is not counted. */
export function bulkSeoEntityCount(targets: readonly Pick<BulkTarget, 'seoEntityFields' | 'deselected'>[]): number {
	return targets.filter((x) => (x.seoEntityFields?.length ?? 0) > 0 && x.deselected !== true).length;
}

export const BULK_STEPS = ['planned', 'preview', 'approval', 'probe', 'run', 'done'] as const;
export type BulkStepName = (typeof BULK_STEPS)[number];

type BulkStepRun = Pick<BulkRunDetailData, 'probe' | 'haltReason' | 'phase' | 'targetSystem' | 'probeConfirmed' | 'probeOwn' | 'changes'>
	& Partial<Pick<BulkRunDetailData, 'haltKey' | 'applied' | 'conflicts' | 'failed' | 'sentUnknown' | 'deselected'>>;

/** Whether the run has a probe step: two or more targets to write (counted as the write counts
 *  them), and its probe does not hold yet or it confirmed one of its own. A run at its probe is
 *  the first: the server names a probe only for an external run whose probe does not hold.
 *  With one target the one write is the whole run, also where the engine files it as a probe. */
export function bulkHasProbeStep(run: BulkStepRun): boolean {
	if (bulkWriting(run) < 2) return false;
	return (bulkHostOf(run.targetSystem) !== null && !run.probeConfirmed) || run.probeOwn === true;
}

/** The steps the run shows: {@link BULK_STEPS}, without the probe where it has none. */
export function bulkSteps(run: BulkStepRun): readonly BulkStepName[] {
	return bulkHasProbeStep(run) ? BULK_STEPS : BULK_STEPS.filter((s) => s !== 'probe');
}

/** Which of {@link BULK_STEPS} the run is at, or null where the page cannot know. A run without
 *  a probe step writes its one target under "run", though the engine may hold it there as at a
 *  probe. The chip marks the step the run stands at, not how it ended (U-342): an approved run
 *  that halted before it sent anything still stands at its approval; an aborted run stands where
 *  it was writing; a run that ended before its approval may never have been previewed, so no
 *  step is marked, except a discarded one, whose last step reads „verworfen“. */
export function bulkStep(run: BulkStepRun): BulkStepName | null {
	if (run.phase === 'planned') return 'planned';
	// Nothing to approve: the run stands at its preview, and no step after it is marked.
	if (run.phase === 'previewed') return bulkNothingToApprove(run) ? 'preview' : 'approval';
	if (bulkAtProbe(run) && bulkHasProbeStep(run)) return 'probe';
	if (run.phase === 'approved' && run.haltReason !== null && bulkSentNothing(run)) return 'approval';
	if (run.phase === 'approved' || run.phase === 'writing') return 'run';
	if (run.phase === 'aborted') {
		if (run.haltKey === 'discarded') return 'done';
		return run.haltKey !== null && run.haltKey !== undefined && BULK_ENDED_UNAPPROVED.has(run.haltKey) ? null : 'run';
	}
	return 'done';
}

/** Whether the run has sent nothing yet: nothing written, in conflict, failed or sent unknown. A
 *  count the page was not given does not count as none: the run then stands at its run. */
function bulkSentNothing(run: BulkStepRun): boolean {
	return [run.applied, run.conflicts, run.failed, run.sentUnknown].every((n) => n === 0);
}

/** The i18n key of a step's chip. An undone run's last step reads as the list reads its phase
 *  („zurückgenommen“), not „fertig“: its values are no longer live. A discarded run's reads
 *  „verworfen“ the same way: it was never written. */
export function bulkStepLabelKey(run: Pick<BulkRun, 'phase'> & Partial<Pick<BulkRun, 'haltKey'>>, step: BulkStepName): string {
	if (step === 'done' && run.phase === 'undone') return 'bulk.phase.undone';
	if (step === 'done' && run.phase === 'aborted' && run.haltKey === 'discarded') return 'bulk.phase.discarded';
	return `bulk.step.${step}`;
}

/** Whether a target's after-value is shown as not live: an undo or a rollback took it back, or, on
 *  a run taken back, the owner took it out before the write, so it never was. */
export function bulkAfterTakenBack(run: Pick<BulkRun, 'phase'>, target: Pick<BulkTarget, 'undone' | 'deselected'>): boolean {
	return target.undone === true || (run.phase === 'undone' && target.deselected === true);
}

/** Whether a read list took more than one page, so that the note on a list read page by page
 *  holds: one page is one answer of the host, read at one instant. Where the engine does not say
 *  how many pages it read (an older engine), the note stays. */
export function bulkListReadPaged(run: Pick<BulkRun, 'list'>): boolean {
	return run.list?.pagesRead === undefined || run.list.pagesRead > 1;
}

/** A time as the engine sends it, or null when it reads as none. The engine's tables stamp rows
 *  with SQLite's `datetime('now')`: UTC, written without a zone (`2026-11-12 07:53:09`), which
 *  `new Date` would read as local time. A time without a zone is therefore read as UTC; one
 *  with a zone (an ISO string ending in `Z` or an offset) as it says. */
export function bulkTime(value: string): Date | null {
	const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
	const d = new Date(zoneless ? `${value.replace(' ', 'T')}Z` : value);
	return Number.isNaN(d.getTime()) ? null : d;
}

/** A time from the engine in the viewer's local time, as the bulk pages show it; the year only
 *  where asked for. The value itself where it does not read as a time. */
export function bulkWhen(value: string, locale: string, withYear: boolean): string {
	const d = bulkTime(value);
	if (d === null) return value;
	return d.toLocaleString(locale === 'de' ? 'de-CH' : 'en-US', {
		day: '2-digit', month: '2-digit', ...(withYear ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit',
	});
}

/** The line under an undo offer: until which day the run can still be taken back, in the
 *  viewer's date format. Null where the engine names no such day, or a value that is no time. */
export function bulkUndoUntilText(run: Pick<BulkRunDetailData, 'undoUntil'>, locale: string, i18n: BulkI18n): string | null {
	if (!run.undoUntil) return null;
	const d = bulkTime(run.undoUntil);
	if (d === null) return null;
	const date = d.toLocaleDateString(locale === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric' });
	return i18n.tf('bulk.undo.until', { date });
}

/** The sentence over an undone run: when it was taken back and how many targets have their value
 *  back. Null for a run that is not undone, or an engine that does not name its undo. */
export function bulkUndoneText(
	run: Pick<BulkRunDetailData, 'phase' | 'undone' | 'undoneBy'>, locale: string, i18n: BulkI18n,
): string | null {
	if (run.phase !== 'undone' || !run.undoneBy) return null;
	const d = bulkTime(run.undoneBy.at);
	if (d === null) return null;
	const loc = locale === 'de' ? 'de-CH' : 'en-US';
	const date = d.toLocaleDateString(loc, { day: '2-digit', month: '2-digit', year: 'numeric' });
	const time = d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
	return run.undone === 1
		? i18n.tf('bulk.undone.sentence_one', { date, time })
		: i18n.tf('bulk.undone.sentence', { date, time, n: String(run.undone) });
}

/** An unapproved plan the engine deleted to stay under its cap when the owner planned an undo, as
 *  the undo's route names it (core `BulkDroppedRun`). */
export interface BulkUndoDropped {
	targetSystem: string;
	/** The table a data-store plan changed; absent from an engine that does not say. */
	targetCollection?: string | null;
	/** UTC, as `datetime('now')` writes it. */
	createdAt: string;
	targets: number;
	listUnread: boolean;
	/** Already replaced by a run the owner started: nothing of it was lost. */
	replaced: boolean;
}

/** A piece of the note over an undo just planned: words, or a host the page shows in its value box
 *  together with the punctuation that follows it, so the two do not break apart (U-552 N1). */
export type BulkUndoDroppedPart = { text: string } | { host: string; after: string };

/** The note over an undo just planned, naming the plans its planning deleted (U-552): one sentence
 *  for one plan; for several a head, one line per plan and a closing sentence. */
export type BulkUndoDroppedNote = { one: BulkUndoDroppedPart[] } | { head: string; items: BulkUndoDroppedPart[][]; tail: string };

/** Text parts merged, and the punctuation after a host moved onto it. */
function bulkBindAfterHost(parts: BulkUndoDroppedPart[]): BulkUndoDroppedPart[] {
	const out: BulkUndoDroppedPart[] = [];
	for (const part of parts) {
		const last = out[out.length - 1];
		if ('text' in part && last !== undefined && 'host' in last && last.after === '') {
			const mark = /^[,.;:!?]+/.exec(part.text)?.[0] ?? '';
			if (mark !== '') out[out.length - 1] = { host: last.host, after: mark };
			const rest = part.text.slice(mark.length);
			if (rest !== '') out.push({ text: rest });
		} else if ('text' in part && last !== undefined && 'text' in last) {
			out[out.length - 1] = { text: last.text + part.text };
		} else if (!('text' in part) || part.text !== '') {
			out.push(part);
		}
	}
	return out;
}

/** One deleted plan: its label (the host boxed) and when it was planned, date and time unbroken. */
function bulkUndoDroppedItem(d: BulkUndoDropped, locale: string, i18n: BulkI18n): BulkUndoDroppedPart[] {
	const host = bulkHostOf(d.targetSystem);
	const table = bulkTableOf(d);
	// The plan is gone, so a list it had not read to the end will not be read: "not read".
	// A data-store plan's table stands where a host would, after the word that says it is a table.
	const label = bulkLabelParts({ kind: 'apply', total: d.targets, targetSystem: d.targetSystem, targetCollection: d.targetCollection ?? null }, i18n, false, d.listUnread ? 'never' : null)
		.flatMap((p): BulkUndoDroppedPart[] => ('slot' in p ? (host === null && table !== null ? [{ text: `${i18n.t('bulk.system.table')} ` }, { host: table, after: '' }] : [{ host: host ?? '', after: '' }]) : [p]));
	const when = bulkWhen(d.createdAt, locale, true).replace(/ /g, '\u00a0');
	return bulkSentenceParts(i18n.t('bulk.undo.dropped_run'), 'run', { when }).flatMap((p) => ('slot' in p ? label : [p]));
}

/** The note over an undo just planned (see {@link BulkUndoDroppedNote}). A plan another run had
 *  already replaced is not named: nothing of it was lost, as with one the owner discarded. Null
 *  when no plan is left to name. */
export function bulkUndoDroppedNote(dropped: readonly BulkUndoDropped[], max: number, locale: string, i18n: BulkI18n): BulkUndoDroppedNote | null {
	const named = dropped.filter((d) => !d.replaced);
	if (named.length === 0) return null;
	if (named.length === 1) {
		const item = bulkUndoDroppedItem(named[0]!, locale, i18n);
		return { one: bulkBindAfterHost(bulkSentenceParts(i18n.t('bulk.undo.dropped_one'), 'run', { max: String(max) }).flatMap((p) => ('slot' in p ? item : [p]))) };
	}
	return {
		head: i18n.tf('bulk.undo.dropped_head', { max: String(max), n: String(named.length) }),
		items: named.map((d) => bulkBindAfterHost(bulkUndoDroppedItem(d, locale, i18n))),
		tail: i18n.t('bulk.undo.dropped_tail'),
	};
}

/** The sentence of each reason a Shopify run leaves a target out for (core `BulkInvalidReason`),
 *  as the i18n key under `bulk.invalid.`. Reasons that read the same share a key. */
const BULK_INVALID_SHOPIFY: Readonly<Record<string, string>> = {
	not_found: 'not_found', redirect: 'redirect', not_json: 'not_json', read_failed: 'read_failed', bad_url: 'bad_url',
	secret_in_target: 'secret_in_target', secret_in_after: 'secret_in_after', secret_in_before: 'secret_in_before',
	mail_api: 'mail_api', field_missing: 'field_missing',
	before_not_object: 'shape', after_not_object: 'shape', field_not_scalar: 'shape',
	list_item_no_id: 'list_item', list_item_bad_id: 'list_item', list_item_not_object: 'list_item', list_item_outside_list: 'list_item',
	list_item_mismatch: 'list_item_mismatch',
	list_item_truncated: 'list_item_truncated',
	not_in_filter: 'not_in_filter',
	cut_off: 'cut_off', verdict_invalid: 'verdict_invalid', verdict_without_after: 'verdict_without_after',
	markup_in_text: 'markup_in_text', hidden_char: 'hidden_char', seo_text_refused: 'seo_text_refused', shop_added_markup: 'shop_added_markup',
	// The HTML check's refusals reach a Shopify owner since descriptions are written.
	element_not_allowed: 'markup_not_allowed', attribute_not_allowed: 'markup_not_allowed', content_changed: 'content_changed',
	new_img: 'new_img', not_canonical: 'not_canonical',
	comment_added: 'comment_added_shopify', html_too_long: 'html_too_long',
	// A translation checked against the German text it translates.
	translation_new_mark: 'translation_new_mark', translation_seo_mark: 'translation_seo_mark', translation_new_number: 'translation_new_number', translation_price: 'translation_price',
	translation_foreign_char: 'translation_foreign_char', translation_markup: 'translation_markup', translation_body_markup: 'translation_body_markup',
	translation_body_not_allowed: 'translation_body_not_allowed', translation_body_unreadable: 'translation_body_unreadable', translation_body_source: 'translation_body_source',
	translation_body_placeholder: 'translation_body_placeholder', translation_body_bracket: 'translation_body_bracket',
	translation_body_attribute_word: 'translation_body_attribute_word', translation_body_dropped_tag: 'translation_body_dropped_tag',
	translation_too_long: 'translation_too_long', translation_length: 'translation_length',
	translation_empty: 'translation_empty', translation_no_source: 'translation_no_source',
	translation_source_too_long: 'translation_source_too_long', translation_context_too_long: 'translation_context_too_long',
};
/** The rule a model's answer broke, as the engine keeps it with `verdict_invalid`. */
export interface BulkRefusalDetail {
	field: string;
	kind: string;
	limit?: number | undefined;
}
/** The rule kinds the page words; a kind it does not know reads as the sentence without a field. */
export const BULK_REFUSAL_KINDS: readonly string[] = ['required', 'type', 'enum', 'pattern', 'maxLength', 'minLength', 'minimum', 'maximum', 'maxItems'];
/** Kinds whose sentence names the rule's bound. */
const BULK_REFUSAL_BOUNDED: ReadonlySet<string> = new Set(['maxLength', 'minLength', 'minimum', 'maximum', 'maxItems']);

/**
 * The sentence for an answer the rule refused, unfilled, and the rule it broke (with its bound)
 * as the text for its `{rule}`; null where the engine kept no such detail or its kind is not one
 * the page words: the caller then reads the sentence without a field. The page splits the
 * sentence at `{field}` before anything is filled ({@link bulkSentenceParts}) and puts the field
 * in as it names fields elsewhere (a readable name, or the rule's own name set apart).
 */
export function bulkRefusalSentence(
	detail: BulkRefusalDetail | undefined, shopify: boolean, i18n: BulkI18n,
): { template: string; rule: string } | null {
	if (detail === undefined || !BULK_REFUSAL_KINDS.includes(detail.kind)) return null;
	const bounded = BULK_REFUSAL_BOUNDED.has(detail.kind);
	if (bounded && (detail.limit === undefined || !Number.isFinite(detail.limit))) return null;
	const rule = bounded ? i18n.tf(`bulk.invalid.refusal.${detail.kind}`, { n: String(detail.limit) }) : i18n.t(`bulk.invalid.refusal.${detail.kind}`);
	return { template: i18n.t(shopify ? 'bulk.invalid.verdict_refused' : 'bulk.invalid.verdict_refused_target'), rule };
}

/** {@link bulkRefusalSentence} as text: the field by its readable name, or the rule's own name. It
 *  knows a Shopify store's names only; the run page names a WooCommerce run's fields through its own
 *  field-name box. */
export function bulkRefusalText(
	detail: BulkRefusalDetail | undefined, shopify: boolean, host: string | null, i18n: BulkI18n,
): string | null {
	const sentence = bulkRefusalSentence(detail, shopify, i18n);
	if (sentence === null || detail === undefined) return null;
	return fillTemplate(sentence.template, { field: bulkFieldNamesText(host, [detail.field], (k) => i18n.t(k)), rule: sentence.rule });
}

/** Reasons with a sentence of their own on every run, not only on Shopify: the HTML check's refusals
 *  of tags the page reads, whose way out differs from planning again, and of links, in a
 *  shortcode as much as in HTML. */
const BULK_INVALID_ANY_FORM: Readonly<Record<string, string>> = {
	markup_dropped: 'markup_dropped', markup_dropped_before: 'markup_dropped_before',
	shortcode_changed: 'shortcode_changed', shortcode_unreadable: 'shortcode_unreadable',
	new_link_domain: 'new_link_domain', new_link_domain_unread: 'new_link_domain_unread',
	url_scheme: 'url_scheme', url_control_char: 'url_control_char',
};
/** The HTML check's refusals whose Shopify sentence holds on a WooCommerce run as well. */
const BULK_INVALID_HTML: Readonly<Record<string, string>> = {
	element_not_allowed: 'markup_not_allowed', attribute_not_allowed: 'markup_not_allowed', content_changed: 'content_changed', new_img: 'new_img',
};
/** Reasons a workspace or data-store run records: a sentence of their own on every run (U-273).
 *  `target_too_large` is recorded by an external run and by any judged run too, a Shopify one included. */
const BULK_INVALID_LOCAL: Readonly<Record<string, string>> = {
	path_outside_workspace: 'path_outside_workspace', unreadable: 'unreadable', not_text: 'not_text',
	after_not_text: 'after_not_text', target_too_large: 'target_too_large',
	unknown_column: 'unknown_column', subject_column: 'subject_column', bad_value: 'bad_value', bad_key: 'bad_key',
};
/** The shared reasons a Shopify run records too, whose sentence has a form that says "products". */
const BULK_INVALID_PRODUCTS: ReadonlySet<string> = new Set(['target_too_large']);
/** The program an effect field belongs to, as the sentence names it (core `OUTBOUND_EFFECT_FIELDS`):
 *  bexio on its host under one of its API versions; WooCommerce where the target's path is one of
 *  its own (`/wc/`, `/wc-api`) and no WordPress route follows it, since a site may serve its REST
 *  routes under any prefix; every other target as "the app", which is general but never wrong. */
export function bulkEffectApp(host: string | null, target?: string): 'bexio' | 'woocommerce' | null {
	if (host === null || host === '') return null;
	let path: string;
	try {
		path = new URL(target ?? '').pathname;
	} catch {
		return null;
	}
	if (host.toLowerCase() === 'api.bexio.com') return /^\/\d+\.\d+\//.test(path) ? 'bexio' : null;
	if (/\/(?:wp\/v\d+|batch\/v\d+)(?:\/|$)/i.test(path)) return null;
	return /\/wc(?:-api)?(?:\/|$)/i.test(path) ? 'woocommerce' : null;
}
/** The refusals of taking a target out or putting it back that the owner's page words by
 *  their code (`bulk.deselect.refused.<code>`), not by the engine's English. */
export const BULK_DESELECT_REFUSALS: readonly string[] = ['atomic_undo', 'not_writing', 'not_taken_out'];
/** Sentences a managed instance follows with a way to support; a self-hosted one has none to name. */
const BULK_INVALID_SUPPORT: Readonly<Record<string, string>> = {
	not_json: 'bulk.invalid.persists_support', read_failed: 'bulk.invalid.persists_support', shape: 'bulk.invalid.many_support',
};

/** What the owner reads under a target lynox leaves out: on a Shopify run what is wrong, that
 *  lynox does not change it, and the next step; elsewhere a reason without a sentence of its own
 *  by its code and the step every run has. Unknown (not yet loaded) reads as managed, as the halt
 *  sentences do. It knows a Shopify store's field names only; the run page names a WooCommerce
 *  run's fields through its own field-name box. */
export function bulkInvalidText(
	reason: string, shopify: boolean, managed: boolean | null, i18n: BulkI18n,
	/** With `secret_in_context`: the field that held it, and whether the run is a data-store run's.
	 *  With `before_has_shop_markup`: the date of the earlier write, already formatted, or null.
	 *  `listForm`: the stored list form; `judgesHtml`: the run's rule decides an HTML field;
	 *  `startDomains`: the run takes allowed link domains at the start of judging ({@link bulkTakesStartDomains});
	 *  `linkDomain`: with `new_link_domain` or `new_link_domain_unread`, the domain the refused link points to;
	 *  `refusal`: with `verdict_invalid`, the field and rule the answer broke ({@link bulkRefusalText});
	 *  `target`: with `effect_field`, the target's address, which names the program ({@link bulkEffectApp}). */
	context?: {
		field: string | undefined; host: string | null; dataStore: boolean; markedDate?: string | null | undefined;
		listForm?: string | null | undefined; judgesHtml?: boolean | undefined; startDomains?: boolean; linkDomain?: string | undefined;
		refusal?: BulkRefusalDetail | undefined; target?: string | undefined;
		/** The run reads products named by title: a product the search listed under another spelling says so by its title (U-672). */
		titled?: boolean | undefined;
	},
): string {
	// An answer the rule refused names the field and the rule it broke, on every run.
	if (reason === 'verdict_invalid') {
		const refused = bulkRefusalText(context?.refusal, shopify, context?.host ?? null, i18n);
		if (refused !== null) return refused;
		// Without that detail, a run that is not Shopify's says so for its target, not by the code.
		if (!shopify) return i18n.t('bulk.invalid.verdict_invalid_target');
	}
	// The description an earlier run wrote and the store added markup to: named
	// by that run's date, so the owner can find it; without the date where the run is gone.
	if (reason === 'before_has_shop_markup') {
		const date = context?.markedDate ?? null;
		return date === null ? i18n.t('bulk.invalid.before_has_shop_markup_undated') : i18n.tf('bulk.invalid.before_has_shop_markup', { date });
	}
	// The field the judge only reads that held a credential, named so the owner knows which one to
	// clean (U-140): on Shopify by its readable name, in the data store by the owner's column name,
	// on any other list by the field's name as the list has it. The engine records the field with
	// the reason, in one write; a target without it (none today) still reads as the sentence, with
	// a dash where the name would be.
	if (reason === 'secret_in_context') {
		const name = context?.field;
		const field = name === undefined ? '—' : shopify ? bulkFieldNamesText(context?.host ?? null, [name], (k) => i18n.t(k)) : bulkVisibleText(name);
		return i18n.tf(bulkSecretInContextKey(shopify, context?.dataStore === true), { field });
	}
	// It keeps its advice beside a note on titles no product holds: that note asks for a new run for
	// other titles, this line to plan this run again with the title as the store shows it (U-685).
	if (reason === 'not_in_filter' && shopify && context?.titled === true) return i18n.t('bulk.invalid.not_in_filter_title');
	// A WooCommerce run has two HTML fields and the ledger names neither: its own sentence (U-186).
	if (reason === 'html_too_long' && context?.listForm === 'woocommerce') return i18n.t('bulk.invalid.html_too_long_woocommerce');
	// WooCommerce's block editor reads a comment as a block: its own sentence there.
	if (reason === 'comment_added' && context?.listForm === 'woocommerce') return i18n.t('bulk.invalid.comment_added_woocommerce');
	// Refused on any target whose site runs shortcodes: a WooCommerce list's products, and any address a
	// WordPress site serves (a post, a page, a run without a list). The way out is WordPress itself: under
	// Products for a WooCommerce list, WordPress alone where the run does not say what the target is.
	if (reason === 'shortcode_added') {
		const where = context?.listForm === 'woocommerce' ? 'bulk.invalid.where_woocommerce' : 'bulk.invalid.where_wordpress';
		return i18n.tf('bulk.invalid.shortcode_added', { where: i18n.t(where) });
	}
	// The HTML check's other refusals read as on Shopify: their sentences name a product and its
	// description, which a WooCommerce product has too (U-539).
	const wooHtml = context?.listForm === 'woocommerce' ? BULK_INVALID_HTML[reason] : undefined;
	if (wooHtml !== undefined) return i18n.t(`bulk.invalid.${wooHtml}`);
	// A description cut off is one the owner may keep by hand, where the products are managed (U-101).
	if (reason === 'cut_off' && context?.judgesHtml === true) {
		const where = shopify ? 'where_shopify' : context.listForm === 'woocommerce' ? 'where_woocommerce' : 'where_other';
		return i18n.tf('bulk.invalid.cut_off_html', { where: i18n.t(`bulk.invalid.${where}`) });
	}
	// Recorded only for a WooCommerce address whose field no read returns as stored: the sentence names WooCommerce.
	if (reason === 'shown_form_only') return i18n.tf('bulk.invalid.shown_form_only', { where: i18n.t('bulk.invalid.where_woocommerce') });
	if (reason === 'effect_field') {
		const app = bulkEffectApp(context?.host ?? null, context?.target);
		return i18n.tf('bulk.invalid.effect_field', { in_app: i18n.t(app === null ? 'bulk.invalid.in_app_unknown' : `bulk.invalid.in_app_${app}`) });
	}
	const local = BULK_INVALID_LOCAL[reason];
	if (local !== undefined) return i18n.t(`bulk.invalid.${local}`);
	const anyForm = BULK_INVALID_ANY_FORM[reason];
	if (anyForm !== undefined) {
		// A run that takes allowed link domains at the start of judging names that field as a way out,
		// for a domain the field takes (not an address, not a name without a dot); the list is fixed
		// from the first start, so the way is to plan the run again. Every other run, and a domain the
		// page was not told, reads the sentence without it.
		const addable = context?.linkDomain !== undefined && startDomainOf(context.linkDomain) !== null;
		const key = anyForm === 'new_link_domain' && context?.startDomains === true && addable ? 'new_link_domain_judged' : anyForm;
		const where = i18n.t(shopify ? 'bulk.invalid.where_shopify' : 'bulk.invalid.where_other');
		// The refused domain by name where the engine may show it (U-311): written by the model, so
		// shown as text only and cut to a length; without it, the sentence that names none.
		if ((anyForm === 'new_link_domain' || anyForm === 'new_link_domain_unread') && context?.linkDomain !== undefined && context.linkDomain !== '') {
			const domain = bulkLinkDomainShown(context.linkDomain);
			// The judged sentence asks the owner to enter this domain: a cut one would be entered cut.
			if (key !== 'new_link_domain_judged' || domain === bulkVisibleText(context.linkDomain)) {
				return i18n.tf(`bulk.invalid.${key}_named`, { domain, where });
			}
		}
		return i18n.tf(`bulk.invalid.${key}`, { where });
	}
	const key = shopify ? BULK_INVALID_SHOPIFY[reason] : undefined;
	if (key === undefined) return i18n.tf('bulk.invalid.other', { code: bulkVisibleText(reason) });
	const support = BULK_INVALID_SUPPORT[key];
	const text = i18n.t(`bulk.invalid.${key}`);
	return support !== undefined && managed !== false ? `${text} ${i18n.t(support)}` : text;
}

/** Whether every target lynox leaves out carries its own advice to plan the run again: on a run
 *  over products named by title, each one a product listed under another spelling. Only from the
 *  targets loaded, and only when all the run's left-out targets are among them; otherwise the line
 *  above them keeps the advice, said twice rather than never (U-685). */
export function bulkRowsAdvise(
	run: Pick<BulkRun, 'changes'>,
	targets: readonly Pick<BulkTarget, 'change' | 'error'>[],
	shopify: boolean,
	titled: boolean,
): boolean {
	if (!shopify || !titled || run.changes.invalid === 0) return false;
	const left = targets.filter((t) => t.change === 'invalid');
	return left.length === run.changes.invalid && left.every((t) => t.error === 'not_in_filter');
}

/** Reasons planning the run again is no way out of: a new plan meets them with the same text. One is
 *  met again only mostly, as `translation_price` where the translation alone names the price; its
 *  sentence names the way out, so the page advises no new plan there either. */
const BULK_INVALID_STAYS: ReadonlySet<string> = new Set(['translation_price', 'translation_source_too_long', 'translation_context_too_long']);

/** Whether every target lynox leaves out is left out for one of {@link BULK_INVALID_STAYS}, so the
 *  line above them does not advise one. Only when all the left-out targets are loaded, as
 *  {@link bulkRowsAdvise}; one target with another reason keeps the advice. */
export function bulkReplanIdle(run: Pick<BulkRun, 'changes'>, targets: readonly Pick<BulkTarget, 'change' | 'error'>[]): boolean {
	const left = targets.filter((x) => x.change === 'invalid');
	return left.length > 0 && left.length === run.changes.invalid && left.every((x) => typeof x.error === 'string' && BULK_INVALID_STAYS.has(x.error));
}

/** The line above a preview's targets: how many lynox leaves out and the owner took out, and
 *  whether anything is left to approve. `nothing` disables the approval: the engine would
 *  refuse it (`nothing_to_apply`), and a button that only fails after the click says less.
 *  Where every target is left out, it asks to plan the run again, unless `advised`: a note on
 *  the cause, or each target left out ({@link bulkRowsAdvise}), carries that advice already, and
 *  the page says it once, where the cause is (U-685). `sharedReason` holds only where at least
 *  two targets are left out ({@link bulkSharedInvalid}), so its sentences have no form for one. */
export function bulkSkippedHead(
	run: Pick<BulkRun, 'changes' | 'deselected' | 'judge'>,
	shopify: boolean,
	i18n: BulkI18n,
	advised = false,
	/** The reason every target shares stands once over the table ({@link bulkSharedInvalid}): the
	 *  sentence then does not send the owner to each target for it. */
	sharedReason = false,
	/** A new plan meets the same causes again ({@link bulkReplanIdle}): where every
	 *  target is left out, the line neither advises one nor says what one costs. */
	idle = false,
): { text: string | null; nothing: boolean } {
	const n = run.changes.invalid;
	const m = run.deselected;
	const noun = shopify ? 'products' : 'targets';
	const judged = n > 0 && run.judge !== null ? ` ${i18n.t(shopify ? 'bulk.skipped.judged' : 'bulk.skipped.judged_targets')}` : '';
	if (bulkWriting(run) === 0) {
		// "All" holds only where every target is one lynox leaves out.
		const all = n > 0 && m === 0 && run.changes.unchanged === 0;
		// The reason every target shares stands over the table, not in the rows: the line names no rows for it.
		const key = all && sharedReason ? `bulk.nothing.all_skipped_${noun}_shared` : bulkOne(`bulk.nothing.all_skipped_${noun}`, n);
		const text = all ? i18n.tf(key, { n: String(n) }) : i18n.t(`bulk.nothing.${noun}`);
		const replan = all && !advised && !idle ? ` ${i18n.t('bulk.nothing.replan')}` : '';
		return { text: text + replan + (all && idle ? '' : judged), nothing: true };
	}
	if (n > 0 && m > 0) return { text: i18n.tf(bulkOne(`bulk.skipped.both_${noun}`, n), { n: String(n), m: String(m) }) + judged, nothing: false };
	if (n > 0) return { text: i18n.tf(bulkOne(`bulk.skipped.${noun}`, n), { n: String(n) }) + judged, nothing: false };
	if (m > 0) return { text: i18n.tf('bulk.skipped.taken_out', { m: String(m) }), nothing: false };
	return { text: null, nothing: false };
}

export interface BulkOriginal { field: string; text: string | null; locale?: string | undefined }

/** The text a field of a translation target translates, or null for a field that is no translation:
 *  the page then shows before and after as for any other run. */
export function bulkOriginalOf(target: Pick<BulkTarget, 'originals'>, field: string): BulkOriginal | null {
	return target.originals?.find((o) => o.field === field) ?? null;
}

/** The marks that turn the order a text is read in without being seen (left-to-right, right-to-left,
 *  Arabic letter mark). A text may carry them, so they are not printed as the controls that do more are. */
const DIRECTION_MARKS: readonly number[] = [0x200e, 0x200f, 0x061c];

/** The hidden characters marked where a translation stands beside its original, and whether the field
 *  is HTML, so their references (`&rlm;`) count too. The same set for the original, the new and the
 *  previous translation: those the new one adds, and always the direction marks, which turn the text
 *  around where they stand. Another hidden character that the new one only keeps is marked in none. */
export function bulkTranslationMarks(target: Pick<BulkTarget, 'hiddenAdds'>, field: string): { codePoints: number[]; html: boolean } {
	return { codePoints: [...bulkHiddenAddsOf(target, field), ...DIRECTION_MARKS], html: field === 'tr_body_html' };
}

/** The label over an original: its language where the store named one, else that it is the shop's
 *  main language (U-797). */
export function bulkOriginalLabel(original: { locale?: string | undefined }, i18n: BulkI18n, uiLang: string): string {
	return original.locale === undefined ? i18n.t('bulk.original.label_unknown') : i18n.tf('bulk.original.label', { language: bulkLanguageName(original.locale, uiLang) });
}

/** A value of a target as the preview shows it: text as it is, anything else as JSON. */
export function bulkValueText(v: unknown): string {
	if (v === undefined || v === null || v === '') return '';
	return bulkVisibleText(typeof v === 'string' ? v : JSON.stringify(v));
}

/** The fields a row of an approval not drawn yet names in place of its values: those of a diff by
 *  field, none for a diff of text lines. */
export function bulkPlaceholderFields(target: Pick<BulkTarget, 'diff'>): string[] {
	return target.diff.kind === 'fields' ? target.diff.fields.map((f) => f.field) : [];
}

/** The values of a row not drawn yet, as plain text the browser's find reaches: each original, then
 *  before and after of each field, or the lines of a text; one per line. The page puts it in as text,
 *  never as markup, and draws the row once the find lands in it. */
export function bulkPlaceholderText(target: Pick<BulkTarget, 'diff' | 'originals'>): string {
	const parts = (target.originals ?? []).map((o) => bulkVisibleText(o.text ?? ''));
	if (target.diff.kind === 'fields') for (const f of target.diff.fields) parts.push(bulkValueText(f.before), bulkValueText(f.after));
	else if (target.diff.kind === 'text') parts.push(...[...target.diff.removed, ...target.diff.added].map(bulkVisibleText));
	return parts.filter((p) => p !== '').join('\n');
}

/** The line over an approval's button while the page has not drawn every target it lists: what
 *  the page has shown, never what was read, nor what the approval writes. Counts in the page's number locale. */
export function bulkNotShownText(total: number, notShown: number, locale: string, i18n: BulkI18n): string {
	const format = new Intl.NumberFormat(locale);
	return i18n.tf(bulkOne('bulk.approve.not_shown', notShown), { total: format.format(total), n: format.format(notShown) });
}

/** A piece of a value as the preview shows it: text, or the mark behind a character the run adds
 *  and the text would not show ({@link bulkHiddenSegments}). */
export type BulkValueSegment = { text: string } | { mark: string; label: string; codePoints: number[] };

/** The kind of a hidden character a run may add in place, by the key of its name. */
const HIDDEN_KIND_KEYS: Readonly<Record<number, string>> = {
	0x00ad: 'bulk.hidden.kind.soft_hyphen',
	0x200c: 'bulk.hidden.kind.zwnj',
	0x200e: 'bulk.hidden.kind.direction',
	0x200f: 'bulk.hidden.kind.direction',
	0x061c: 'bulk.hidden.kind.direction',
	0x200d: 'bulk.hidden.kind.zwj',
	0xfe0f: 'bulk.hidden.kind.vs16',
};

/** `text` cut into graphemes; where the browser has no `Intl.Segmenter`, into code points, so a
 *  mark may then stand inside an emoji but is never left out. */
function graphemes(text: string): string[] {
	return Array.from(eachGrapheme(text));
}

/** {@link graphemes} one by one, for a reader that may stop early in a long text. */
function* eachGrapheme(text: string): Generator<string> {
	if (typeof Intl.Segmenter !== 'function') yield* text;
	else for (const s of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text)) yield s.segment;
}

function codePointName(cp: number): string {
	return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * A value as the preview shows it, with a mark behind each character of `codePoints` the text
 * would not show: hidden characters the engine counted more of in this field than its
 * before-image holds (`hiddenAdds`). Every occurrence is marked, not
 * only the new ones. A mark stands behind the whole grapheme, so an emoji is never cut, and names
 * the kind and code point only in its label. A character the page already shows as its code point
 * gets no mark. In an HTML field (`html`), a character reference that stands for one (`&shy;`) is
 * marked behind it too: the source shows it as text, the store's page carries the character. The
 * segments' text, joined, is the value as {@link bulkValueText} shows it: the mark is the page's,
 * never part of the value.
 */
export function bulkHiddenSegments(text: string, codePoints: readonly number[], i18n: BulkI18n, html = false): BulkValueSegment[] {
	return hiddenSegments(text, codePoints, i18n, html, Infinity).segments;
}

/** {@link bulkHiddenSegments} with at most `most` marks. `cut`: one more was due, and from there on
 *  the text stands without them, whole. */
function hiddenSegments(text: string, codePoints: readonly number[], i18n: BulkI18n, html: boolean, most: number): { segments: BulkValueSegment[]; cut: boolean } {
	const shown = new Set(hiddenCharIndexes(text));
	const marked = new Set(codePoints);
	// Where a marked reference ends, by its UTF-16 offset: its mark follows the grapheme it ends in.
	// They come in the order of the text, so each is looked at once (`next`): a value may be long and
	// full of them, and searched anew for every grapheme it would freeze the page.
	const references = html ? inPlaceReferences(text).filter((r) => marked.has(r.cp)) : [];
	const out: BulkValueSegment[] = [];
	let drawn = 0;
	let pending = '';
	let at = 0;
	let offset = 0;
	let next = 0;
	for (const segment of eachGrapheme(text)) {
		const kinds: number[] = [];
		for (const c of segment) {
			const cp = c.codePointAt(0)!;
			const printed = printCodePoint(c, shown.has(at));
			if (printed !== c) pending += printed;
			else {
				pending += c;
				if (marked.has(cp) && !kinds.includes(cp)) kinds.push(cp);
			}
			at++;
		}
		const end = offset + segment.length;
		for (; next < references.length && references[next]!.end <= end; next++) {
			const { cp } = references[next]!;
			if (!kinds.includes(cp)) kinds.push(cp);
		}
		offset = end;
		if (kinds.length === 0) continue;
		if (drawn === most) {
			out.push({ text: pending + Array.from(text.slice(offset), (c, i) => printCodePoint(c, shown.has(at + i))).join('') });
			return { segments: out, cut: true };
		}
		drawn++;
		out.push({ text: pending });
		pending = '';
		const names = kinds.map((cp) => `${i18n.t(HIDDEN_KIND_KEYS[cp] ?? 'bulk.hidden.kind.other')} (${codePointName(cp)})`);
		out.push({ mark: i18n.t('bulk.hidden.mark'), label: i18n.tf('bulk.hidden.label', { kind: names.join(', ') }), codePoints: kinds });
	}
	if (pending !== '' || out.length === 0) out.push({ text: pending });
	return { segments: out, cut: false };
}

/** The most marks the page draws in all its previous translations together. An approval lists every
 *  target at once, and nothing bounds how many such characters a store's own translation holds:
 *  some thousand marks hold the page up for seconds. */
export const BULK_PREVIOUS_MARKS_MAX = 1000;

/** The previous translation of each target shown beside its original, by {@link bulkPreviousKey}: its
 *  text with the marks of {@link bulkTranslationMarks}, up to {@link BULK_PREVIOUS_MARKS_MAX} over
 *  `targets` in their order. `cut`: a mark is missing in this one; the text never is. Only here:
 *  nothing of a previous translation is written, and the original and the new one keep every mark. */
export function bulkPreviousValues(targets: readonly BulkTarget[], i18n: BulkI18n): Map<string, { segments: BulkValueSegment[]; cut: boolean }> {
	const out = new Map<string, { segments: BulkValueSegment[]; cut: boolean }>();
	let left = BULK_PREVIOUS_MARKS_MAX;
	for (const target of targets) {
		if (target.originals === undefined || target.diff.kind !== 'fields') continue;
		for (const f of target.diff.fields) {
			const marks = bulkTranslationMarks(target, f.field);
			const value = hiddenSegments(bulkRawText(f.before), marks.codePoints, i18n, marks.html, left);
			left -= value.segments.filter((p) => 'mark' in p).length;
			out.set(bulkPreviousKey(target, f.field), value);
		}
	}
	return out;
}

export function bulkPreviousKey(target: Pick<BulkTarget, 'seq'>, field: string): string {
	return `${String(target.seq)} ${field}`;
}

/** A value as text before its hidden characters are shown: text as it is, anything else as JSON,
 *  the text {@link bulkValueText} shows and {@link bulkHiddenSegments} marks. */
export function bulkRawText(v: unknown): string {
	if (v === undefined || v === null || v === '') return '';
	return typeof v === 'string' ? v : JSON.stringify(v);
}

/** The code points a target's field adds that the preview marks; none for a field it does not name. */
export function bulkHiddenAddsOf(target: Pick<BulkTarget, 'hiddenAdds'>, field: string): number[] {
	return target.hiddenAdds?.find((h) => h.field === field)?.codePoints ?? [];
}

/** A piece of a new value: plain, or a number, measure or claim word nothing the run read carries;
 *  a word (`word`) is marked in a shape of its own. */
export type BulkClaimPiece = { text: string; unsourced?: true | undefined; word?: true | undefined };

/** The places in a target's field that state a number nothing the run read carries. */
export function bulkUnsourcedOf(target: Pick<BulkTarget, 'unsourced'>, field: string): [number, number][] {
	return target.unsourced?.find((u) => u.field === field)?.spans ?? [];
}

/** Those of {@link bulkUnsourcedOf} that are a claim word. */
export function bulkUnsourcedWordsOf(target: Pick<BulkTarget, 'unsourced'>, field: string): [number, number][] {
	return target.unsourced?.find((u) => u.field === field)?.words ?? [];
}

/**
 * `text` cut at the places `spans` name, each place a piece of its own. Places that overlap, run
 * past the text or stand inside a surrogate pair are dropped, never shifted: a mark the engine
 * did not compute is never shown. The pieces joined are `text`.
 */
export function bulkClaimPieces(text: string, spans: readonly (readonly [number, number])[], words: readonly (readonly [number, number])[] = []): BulkClaimPiece[] {
	const isWord = new Set(words.map(([a, b]) => `${String(a)}:${String(b)}`));
	const inside = (i: number): boolean => i > 0 && i < text.length
		&& /[\uDC00-\uDFFF]/.test(text[i]!) && /[\uD800-\uDBFF]/.test(text[i - 1]!);
	const out: BulkClaimPiece[] = [];
	let at = 0;
	for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
		if (start < at || end <= start || end > text.length || inside(start) || inside(end)) continue;
		if (start > at) out.push({ text: text.slice(at, start) });
		out.push({ text: text.slice(start, end), unsourced: true, ...(isWord.has(`${String(start)}:${String(end)}`) ? { word: true as const } : {}) });
		at = end;
	}
	if (at < text.length || out.length === 0) out.push({ text: text.slice(at) });
	return out;
}

/** The places of one changed line of a target that is one text: the engine counts them in its changed
 *  lines joined by a line break (`diff.added`); here they are moved into line `i`. A place across a
 *  line break (a number, its unit on the next line) is marked on each line it reaches, cut to it. */
export function bulkLineSpans(spans: readonly (readonly [number, number])[], lines: readonly string[], i: number): [number, number][] {
	let at = 0;
	for (let j = 0; j < i; j++) at += lines[j]!.length + 1;
	const end = at + (lines[i]?.length ?? 0);
	return spans.filter(([a, b]) => a < end && b > at).map(([a, b]): [number, number] => [Math.max(a, at) - at, Math.min(b, end) - at]);
}

/** The line under the filter: how many targets it shows. */
export function bulkUnsourcedFilteredText(n: number, i18n: BulkI18n): string {
	return n === 1 ? i18n.t('bulk.unsourced.filtered_one') : i18n.tf('bulk.unsourced.filtered', { n: String(n) });
}

/** A target's chip: how many numbers it states that nothing the run read carries; none at zero. */
export function bulkUnsourcedChip(target: Pick<BulkTarget, 'unsourcedCount'>, i18n: BulkI18n): string | null {
	const n = target.unsourcedCount ?? 0;
	return n > 0 ? i18n.tf('bulk.unsourced.chip', { n: String(n) }) : null;
}

/** The approval's sentence: how many of the targets the run writes state such a number. None at zero. */
export function bulkUnsourcedCountText(counts: BulkRunDetailData['unsourced'], i18n: BulkI18n, overTargets = 0): string | null {
	if (counts === null || counts === undefined || counts.targets <= 0) return null;
	// Every counted target past the most claims: none carries a mark, so the sentence does not say
	// they are marked (U-638 N5). `overTargets` counts only loaded ones, so a page not yet loaded
	// keeps the sentence.
	const unmarked = overTargets >= counts.targets ? '_unmarked' : '';
	if (counts.of === 1) return i18n.t(`bulk.unsourced.count_single${unmarked}`);
	return i18n.tf(`${bulkOne('bulk.unsourced.count', counts.targets)}${unmarked}`, { x: String(counts.targets), y: String(counts.of) });
}

/** Under the approval's sentence: how many of the marked targets came on screen so far. None where
 *  nothing is marked, or the engine did not count it. */
export function bulkUnsourcedSeenText(counts: BulkRunDetailData['unsourced'], i18n: BulkI18n): string | null {
	if (counts === null || counts === undefined || counts.targets <= 0 || typeof counts.seen !== 'number') return null;
	return i18n.tf('bulk.unsourced.seen', { n: String(Math.min(counts.seen, counts.targets)), x: String(counts.targets) });
}

/** Under that: where more than half of the targets the run writes are marked, the way out is a sharper
 *  rule and a new plan, not reading them one by one. A run that writes one value to every
 *  target has no rule: from its first marked target on, it asks to check the value. */
export function bulkUnsourcedManyText(counts: BulkRunDetailData['unsourced'], i18n: BulkI18n): string | null {
	// Not for a run of one target: there, checking it or taking it out is the way.
	if (counts === null || counts === undefined || counts.of <= 1 || counts.targets <= 0) return null;
	// A run that writes one value to every target has no rule to tighten: its value is
	// checked for every target, from the first marked one on.
	if (counts.sameValue === true) return i18n.t('bulk.unsourced.same_value');
	return counts.targets * 2 > counts.of ? i18n.t('bulk.unsourced.many') : null;
}

/** The button that takes every marked target out at once: the count is the sentence's. */
export function bulkUnsourcedDeselectText(counts: BulkRunDetailData['unsourced'], i18n: BulkI18n): string | null {
	if (counts === null || counts === undefined || counts.targets <= 0) return null;
	return counts.targets === 1 ? i18n.t('bulk.unsourced.deselect_one') : i18n.tf('bulk.unsourced.deselect', { x: String(counts.targets) });
}

/** The marked targets the run still writes first, the rest after, each in its order. */
export function bulkUnsourcedOrder<T extends { seq: number; unsourcedCount?: number | undefined; deselected?: boolean | undefined }>(targets: readonly T[]): T[] {
	const marked = (t: T): boolean => (t.unsourcedCount ?? 0) > 0 && t.deselected !== true;
	return [...targets.filter(marked), ...targets.filter((t) => !marked(t))];
}

/** The refusal of an approval while a marked target was not on screen: the engine's counts. */
export function bulkUnsourcedRefusedText(block: unknown, i18n: BulkI18n): string {
	const b = typeof block === 'object' && block !== null ? block as { seen?: unknown; targets?: unknown } : {};
	const x = typeof b.targets === 'number' ? b.targets : 0;
	const n = typeof b.seen === 'number' ? Math.min(b.seen, x) : 0;
	return x === 1 ? i18n.t('bulk.approve.refused.unsourced_unseen_single') : i18n.tf('bulk.approve.refused.unsourced_unseen', { n: String(n), x: String(x) });
}

/** The legend's key: whether the run kept what it read, or compared with the old text alone; and
 *  whether what it read is a shop's product data or other data (a file, a data store). */
export function bulkUnsourcedLegendKey(counts: BulkRunDetailData['unsourced']): string {
	const data = counts?.products === false ? '_data' : '';
	return counts?.read === false ? `bulk.unsourced.legend${data}_unread` : `bulk.unsourced.legend${data}`;
}

/** Whether the engine counted a target's field as HTML, whose character references are marked too. */
export function bulkHiddenHtml(target: Pick<BulkTarget, 'hiddenAdds'>, field: string): boolean {
	return target.hiddenAdds?.find((h) => h.field === field)?.html === true;
}

/** Why a verdict is listed first (engine `bulk-outliers.ts`). */
export type BulkOutlierReason = 'changed_fields' | 'length_jump' | 'new_link' | 'new_email' | 'new_phone' | 'new_script' | 'rare_value';
export type BulkMarkerKind = 'link' | 'email' | 'phone' | 'script';

export interface BulkJudgeOutliers {
	decided: number;
	measured: boolean;
	flagged: { seq: number; reasons: BulkOutlierReason[] }[];
	/** `marked`: how many of `hosts`, at its start, mark a row; absent counts as none. `seqs`: the
	 *  verdicts that add the kind, in plan order; absent, the line offers no way to show them.
	 *  `hostCounts`: how many verdicts add each of `hosts`, in its order; absent, the view offers no list
	 *  of all hosts, since without the counts the one a single verdict adds does not stand out.
	 *  `markedTotal`, `othersTotal`: how many hosts each group holds, where `hosts` carries only the first
	 *  of them; `othersFirst`: the others' first page in the list's order. The rest of a group comes a page
	 *  at a time ({@link BulkSpreadPage}), bound to `digest`. */
	spread: {
		kind: BulkMarkerKind; count: number; hosts: string[]; marked?: number; hostCounts?: number[]; seqs?: number[];
		markedTotal?: number; othersTotal?: number; othersFirst?: BulkSpreadPage;
	}[];
	/** What every page of hosts the view fetches is bound to: a page with another is not shown. */
	digest?: string;
}

/** The two groups of a line's hosts: those that mark a row, then the others. */
export type BulkSpreadGroup = 'marked' | 'others';
/** A part of a group's hosts in the list's order, with how many verdicts add each. */
export interface BulkSpreadPage { hosts: string[]; counts: number[] }

/** How many flagged verdicts the view lists first; the count line names the rest (U-387). */
export const BULK_OUTLIERS_FIRST = 50;

/** The targets in the order the approval view lists them: the first {@link BULK_OUTLIERS_FIRST}
 *  flagged ones in their own order, then every other in its own order (U-387). */
/** A judged run's sample as the engine serves it ({@link BulkRunDetailData} `judgeSample`). */
export interface BulkSampleBlock { seqs: number[]; seen: number; total: number }

/** The sample block of an engine answer, where it is one; anything else is none. */
export function bulkSampleOf(raw: unknown): BulkSampleBlock | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const { seqs, seen, total } = raw as { seqs?: unknown; seen?: unknown; total?: unknown };
	if (!Array.isArray(seqs) || !seqs.every((x) => Number.isSafeInteger(x)) || !Number.isSafeInteger(seen) || !Number.isSafeInteger(total)) return null;
	return { seqs: seqs as number[], seen: seen as number, total: total as number };
}

/** The verdicts the approval waits for first, in the order the list had them, then the rest. */
export function bulkSampleOrder<T extends { seq: number }>(targets: readonly T[], sample: BulkSampleBlock | null | undefined): T[] {
	if (!sample || sample.seqs.length === 0) return [...targets];
	const due = new Set(sample.seqs);
	return [...targets.filter((t) => due.has(t.seq)), ...targets.filter((t) => !due.has(t.seq))];
}

/**
 * The line over the list while a sample is due (U-591): how many of the first rows differ and how many
 * lynox drew, and that they are read before the approval. Once the run is approved it is read before
 * the run writes on, at a probe or any other halt; the marks' reasons are not served then, so the line
 * does not split them. Null without a sample: the line on the marks alone stands.
 */
export function bulkSampleLeadText(sample: BulkSampleBlock | null | undefined, outliers: BulkJudgeOutliers | null | undefined, phase: string, i18n: BulkI18n): string | null {
	if (!sample || sample.total === 0) return null;
	const m = String(sample.total);
	const due = new Set(sample.seqs);
	const k = (outliers?.flagged ?? []).filter((f) => due.has(f.seq)).length;
	// One verdict alone: named in the singular, marked or drawn.
	if (sample.total === 1) return phase !== 'previewed' ? i18n.t('bulk.sample.lead_probe_single') : i18n.t(k === 1 ? 'bulk.sample.lead_single_marked' : 'bulk.sample.lead_single_drawn');
	if (phase !== 'previewed') return i18n.tf('bulk.sample.lead_probe', { m });
	const s = sample.total - k;
	if (k === 0) return i18n.tf('bulk.sample.lead_none', { m });
	if (s === 0) return i18n.tf('bulk.sample.lead_all_marked', { m });
	if (k === 1) return i18n.tf(s === 1 ? 'bulk.sample.lead_one_one' : 'bulk.sample.lead_one', { m, s: String(s) });
	if (s === 1) return i18n.tf('bulk.sample.lead_one_drawn', { m, k: String(k) });
	return i18n.tf('bulk.sample.lead', { m, k: String(k), s: String(s) });
}

/**
 * The block over the button that holds for the sample, with the count seen so far: before the
 * approval, or before the run writes on (at the probe and at a resume past the approval). One
 * verdict alone is named in the singular.
 */
export function bulkSampleBlockText(sample: BulkSampleBlock, approval: boolean, i18n: BulkI18n): string {
	const at = approval ? 'approve' : 'probe';
	const n = String(sample.seen);
	return sample.total === 1 ? i18n.tf(`bulk.${at}.sample_single`, { n }) : i18n.tf(`bulk.${at}.sample`, { n, m: String(sample.total) });
}

/** The hint under the button the sample holds: what frees it. One verdict alone in the singular. */
export function bulkSampleFirstText(sample: BulkSampleBlock, approval: boolean, i18n: BulkI18n): string {
	const at = approval ? 'approve' : 'probe';
	return sample.total === 1 ? i18n.t(`bulk.${at}.sample_first_single`) : i18n.tf(`bulk.${at}.sample_first`, { m: String(sample.total) });
}

/** The refusal of an act for its sample, with the engine's count; one verdict alone in the singular, without a count. */
export function bulkSampleRefusedText(sample: BulkSampleBlock | null, i18n: BulkI18n): string {
	const n = String(sample?.seen ?? 0);
	// One verdict alone is unseen whenever this is refused: no count to give.
	return sample?.total === 1 ? i18n.t('bulk.approve.refused.sample_unseen_single') : i18n.tf('bulk.approve.refused.sample_unseen', { n, m: String(sample?.total ?? 0) });
}

/** The thin row after the sample: how many verdicts follow it. Null when none do. */
export function bulkSampleRestText(rest: number, i18n: BulkI18n): string | null {
	if (rest <= 0) return null;
	return rest === 1 ? i18n.t('bulk.sample.rest_one') : i18n.tf('bulk.sample.rest', { r: String(rest) });
}

/** Whether the approval still waits for the page to show verdicts of the sample. */
export function bulkSampleOpen(sample: BulkSampleBlock | null | undefined): boolean {
	return sample !== null && sample !== undefined && sample.seen < sample.total;
}

export function bulkOutlierOrder<T extends { seq: number }>(targets: readonly T[], outliers: BulkJudgeOutliers | null | undefined): T[] {
	if (!outliers || outliers.flagged.length === 0) return [...targets];
	const first = new Set(outliers.flagged.slice(0, BULK_OUTLIERS_FIRST).map((f) => f.seq));
	return [...targets.filter((t) => first.has(t.seq)), ...targets.filter((t) => !first.has(t.seq))];
}

/** Each flagged target's reasons by its seq, looked up once per row. */
export function bulkOutlierReasonMap(outliers: BulkJudgeOutliers | null | undefined): Map<number, BulkOutlierReason[]> {
	return new Map((outliers?.flagged ?? []).map((f) => [f.seq, f.reasons]));
}

/** The line over the list (U-387): how many verdicts differ, that they come first, and that one
 *  that does not stand out can still be wrong. Under 20 verdicts: read every one. */
export function bulkOutlierCountText(outliers: BulkJudgeOutliers | null | undefined, i18n: BulkI18n): string | null {
	if (!outliers) return null;
	if (!outliers.measured) return i18n.t('bulk.outliers.small');
	const n = outliers.flagged.length;
	if (n === 0) return i18n.t('bulk.outliers.none');
	if (n > BULK_OUTLIERS_FIRST) return i18n.tf('bulk.outliers.over', { n: String(n), first: String(BULK_OUTLIERS_FIRST) });
	return i18n.tf(bulkOne('bulk.outliers.count', n), { n: String(n) });
}

/** How many hosts that mark no row a line names; the rest it counts. */
export const BULK_SPREAD_UNMARKED_SHOWN = 5;
/** How many hosts that mark a row a line names; the rest it counts in a sentence of its own: past
 *  this many, a host planted among throwaway ones hides by their number, not by a fold. */
export const BULK_SPREAD_MARKED_SHOWN = 20;

/** A part of a line of {@link bulkOutlierSpreadParts}: the page's own words, or one host as shown with
 *  the punctuation right after it (`after`), which the page keeps on the box's last line. */
export type BulkSpreadPart = { text: string } | { host: string; after: string };

/** Marks a host's place in a line while it is built. Only these marks and the counts go into the
 *  sentence; the hosts go straight into the parts, so no host can stand in for a mark. */
const SPREAD_HOST = (i: number): string => `\u0000${String(i)}\u0000`;

/** The lines for a kind of marker many verdicts add (U-387): count, kind and hosts as text,
 *  never as a link. The way out stands once below them ({@link bulkOutlierSpreadClosing}, U-417). The hosts that mark a row come first, up to twenty, the rarest
 *  first: past the first fifty flagged rows the line is the one place they show. Then up to five of the
 *  others and how many more, and how many more marking hosts there are, in a sentence of its own.
 *  Each line comes in parts, each host its own part, so the page sets it apart as a value someone
 *  else wrote, in a box, as text and never as a link, and breaks it only after a dot (U-387, U-401). */
export function bulkOutlierSpreadParts(outliers: BulkJudgeOutliers | null | undefined, i18n: BulkI18n): BulkSpreadPart[][] {
	if (!outliers) return [];
	return outliers.spread.map((s) => {
		const n = String(s.count);
		// A host is not running text: every hidden character in it is shown (`inPlace: false`).
		const marked = Math.min(Math.max(s.marked ?? 0, 0), s.hosts.length);
		const others = s.hosts.slice(marked);
		const shownMarked = Math.min(marked, BULK_SPREAD_MARKED_SHOWN);
		const shownOthers = Math.min(others.length, BULK_SPREAD_UNMARKED_SHOWN);
		const shown = [...s.hosts.slice(0, shownMarked), ...others.slice(0, shownOthers)].map((h) => visibleText(h, { inPlace: false }));
		const listed = shown.map((_, i) => SPREAD_HOST(i));
		// The engine sends the first hosts of each group only; the counts are of the whole group.
		const rest = Math.max(s.othersTotal ?? others.length, others.length) - shownOthers;
		const markedRest = Math.max(s.markedTotal ?? marked, marked) - shownMarked;
		const hosts = s.kind === 'link' || s.kind === 'email'
			? (rest > 0
				? i18n.tf(`bulk.outliers.spread.${s.kind}_hosts_more`, { hosts: listed.join(', '), k: String(rest) })
				: i18n.tf(`bulk.outliers.spread.${s.kind}_hosts`, { hosts: listed.join(', ') }))
				+ (markedRest > 0 ? i18n.tf(bulkOne(`bulk.outliers.spread.${s.kind}_marked_more`, markedRest), { m: String(markedRest) }) : '')
			: '';
		const line = i18n.tf(bulkOne(`bulk.outliers.spread.${s.kind}`, s.count), { n, hosts });
		const parts: BulkSpreadPart[] = [];
		line.split(/\u0000(\d+)\u0000/).forEach((piece, i) => {
			const last = parts[parts.length - 1];
			if (i % 2 === 1) parts.push({ host: shown[Number(piece)] ?? '', after: '' });
			else if (last !== undefined && 'host' in last) {
				// A comma or full stop right after a host stays with it, never at the start of the next line.
				const after = /^[,.;:]/u.exec(piece)?.[0] ?? '';
				last.after = after;
				if (piece.length > after.length) parts.push({ text: piece.slice(after.length) });
			} else if (piece !== '') parts.push({ text: piece });
		});
		return parts;
	});
}

/** A host of the list behind a line of {@link bulkOutlierSpreadParts}, with how many verdicts add it. */
export interface BulkSpreadHost { host: string; count: string }
/** The list of every host behind a line that counts some (U-580): the button's words, and the hosts
 *  in two groups — those that mark a row, then the others — each the rarest first, so the one a
 *  single verdict adds stands at the top of its group. An empty group is left out. */
export interface BulkSpreadAll {
	show: string;
	hide: string;
	/** `more`: the button under the hosts of a group shown so far, which fetches the next
	 *  {@link BULK_SPREAD_ALL_FIRST} of it from `offset` on; null once the group is shown whole. */
	groups: { group: BulkSpreadGroup; title: string; hosts: BulkSpreadHost[]; more: string | null; offset: number }[];
}

/** How many hosts of a group the engine sends at once, and the view shows before its button for the
 *  next ones: a run can carry tens of thousands, and the answer and the page stay bounded. */
export const BULK_SPREAD_ALL_FIRST = 200;

/** The list of all hosts for each line of {@link bulkOutlierSpreadParts}, in the same order, or null for a
 *  line that names every host it has already, has no hosts, or comes without the count of each. The
 *  groups are built only for the kinds in `open`: a run may carry many hosts, and a line nobody opened
 *  costs the page nothing but its button. `fetched`: the pages fetched since, by `kind:group`, shown
 *  after the hosts the engine sent. */
export function bulkOutlierSpreadAll(
	outliers: BulkJudgeOutliers | null | undefined, i18n: BulkI18n, open: readonly BulkMarkerKind[] = [],
	fetched: Readonly<Record<string, BulkSpreadPage>> = {},
): (BulkSpreadAll | null)[] {
	if (!outliers) return [];
	return outliers.spread.map((s) => {
		if (s.kind !== 'link' && s.kind !== 'email') return null;
		const counts = s.hostCounts;
		if (counts === undefined || counts.length !== s.hosts.length) return null;
		const marked = Math.min(Math.max(s.marked ?? 0, 0), s.hosts.length);
		// What the engine sent of each group, in the list's order, and how many the group holds.
		const sent: Record<BulkSpreadGroup, { page: BulkSpreadPage; total: number }> = {
			marked: { page: { hosts: s.hosts.slice(0, marked), counts: counts.slice(0, marked) }, total: Math.max(s.markedTotal ?? marked, marked) },
			others: s.othersFirst !== undefined
				? { page: s.othersFirst, total: Math.max(s.othersTotal ?? 0, s.othersFirst.hosts.length) }
				: { page: { hosts: s.hosts.slice(marked), counts: counts.slice(marked) }, total: s.hosts.length - marked },
		};
		// The same test as the line: it names up to so many of each, and counts the rest.
		if (sent.marked.total <= BULK_SPREAD_MARKED_SHOWN && sent.others.total <= BULK_SPREAD_UNMARKED_SHOWN) return null;
		const show = i18n.tf(`bulk.outliers.spread.all_show_${s.kind}`, { total: String(sent.marked.total + sent.others.total) });
		const hide = i18n.t(`bulk.outliers.spread.all_hide_${s.kind}`);
		if (!open.includes(s.kind)) return { show, hide, groups: [] };
		const groups: BulkSpreadAll['groups'] = [];
		for (const group of ['marked', 'others'] as const) {
			const { page, total } = sent[group];
			if (total === 0) continue;
			const more = fetched[`${s.kind}:${group}`];
			const entries = [...page.hosts, ...(more?.hosts ?? [])].map((host, i) => ({
				host: visibleText(host, { inPlace: false }), n: (i < page.hosts.length ? page.counts[i] : more?.counts[i - page.hosts.length]) ?? 0, i,
			}));
			// The rarest first; hosts added as often keep the engine's order.
			const hosts = entries.sort((a, b) => a.n - b.n || a.i - b.i)
				.map((e) => ({ host: e.host, count: i18n.tf(bulkOne('bulk.outliers.spread.all_in', e.n), { n: String(e.n) }) }));
			const next = Math.min(total - hosts.length, BULK_SPREAD_ALL_FIRST);
			groups.push({
				group,
				title: group === 'marked' ? i18n.tf('bulk.outliers.spread.all_marked', { m: String(total) }) : i18n.tf('bulk.outliers.spread.all_others', { k: String(total) }),
				hosts,
				more: next > 0 ? i18n.tf(bulkOne(`bulk.outliers.spread.all_more_${s.kind}`, next), { n: String(next) }) : null,
				offset: hosts.length,
			});
		}
		return { show, hide, groups };
	});
}

/** The sentence below the lines of {@link bulkOutlierSpreadParts}, once however many there are (U-417),
 *  or null for none. */
export function bulkOutlierSpreadClosing(outliers: BulkJudgeOutliers | null | undefined, i18n: BulkI18n): string | null {
	return outliers && outliers.spread.length > 0 ? i18n.t('bulk.outliers.spread.closing') : null;
}

/** The verdicts a run line shows the table on, or null where no kind is chosen or the server named none. */
export function bulkOutlierSpreadSeqs(outliers: BulkJudgeOutliers | null | undefined, kind: BulkMarkerKind | null): Set<number> | null {
	if (!outliers || kind === null) return null;
	const seqs = outliers.spread.find((s) => s.kind === kind)?.seqs;
	return seqs === undefined ? null : new Set(seqs);
}

/** The button at the end of a line: the table on that line's verdicts alone, or back to all (U-417). */
export function bulkOutlierShowText(count: number, shown: boolean, i18n: BulkI18n): string {
	return shown ? i18n.t('bulk.outliers.spread.show_all') : i18n.tf(bulkOne('bulk.outliers.spread.show', count), { n: String(count) });
}

/** The line over a table shown on one line's verdicts alone (U-417): without it, a reader in the table
 *  takes it for the whole run, and the approval is for the whole run. */
export function bulkOutlierFilteredText(kind: BulkMarkerKind, count: number, i18n: BulkI18n): string {
	return i18n.tf(bulkOne(`bulk.outliers.filtered.${kind}`, count), { n: String(count) });
}

/** The line an approval and a probe's confirmation show when targets add hidden characters, or
 *  null for none (a mark among hundreds of targets is not left to be found). */
export function bulkHiddenCountText(n: number | null | undefined, shopify: boolean, i18n: BulkI18n): string | null {
	if (n === null || n === undefined || n <= 0) return null;
	// Products on Shopify, targets elsewhere, as every count beside it (U-218).
	return i18n.tf(bulkOne(shopify ? 'bulk.hidden.count_products' : 'bulk.hidden.count', n), { n: String(n) });
}

/** The line beside it for targets with a field lynox could not check for hidden characters, or
 *  null for none: a missing mark there says nothing (U-294). */
export function bulkUncheckedCountText(n: number | null | undefined, shopify: boolean, i18n: BulkI18n): string | null {
	if (n === null || n === undefined || n <= 0) return null;
	return i18n.tf(bulkOne(shopify ? 'bulk.unchecked.count_products' : 'bulk.unchecked.count', n), { n: String(n) });
}

/** Whether the engine could not check this field of a target for hidden characters. */
export function bulkHiddenUnchecked(target: Pick<BulkTarget, 'hiddenUnchecked'>, field: string): boolean {
	return target.hiddenUnchecked?.includes(field) === true;
}

/**
 * How a judged field is checked against the product's data, as the start view says it beside the
 * field: `literal` when its value must stand in the context word for word; `unchecked` for any
 * other number field, whose value nothing checks against a source; `free` for any other field of a
 * rule that names literal fields (the judge words it); null otherwise.
 */
export function bulkFieldSourceCheck(
	rule: Pick<NonNullable<BulkRunDetailData['judgeRule']>, 'literal'>,
	field: string,
	shape: unknown,
): 'literal' | 'free' | 'unchecked' | null {
	const literal = rule.literal ?? [];
	if (literal.includes(field)) return 'literal';
	const type = typeof shape === 'object' && shape !== null ? (shape as { type?: unknown }).type : undefined;
	if (type === 'number' || type === 'integer') return 'unchecked';
	return literal.length > 0 ? 'free' : null;
}

/**
 * The second sentence of the notice above every button that writes a run's values into a store, or
 * `null` when no notice stands: values that can come from shop data say so, and a run planned in a
 * chat opened from a shop chat says that what was copied into it can. Both true: the first, which
 * claims no more than the run's values have.
 */
export function bulkShopDataCheckKey(run: Pick<BulkRunDetailData, 'valuesFromShopData' | 'plannedFromShopChat'>): string | null {
	if (run.valuesFromShopData === true) return 'bulk.shop_data.check';
	if (run.plannedFromShopChat === true) return 'bulk.shop_data.check_planner';
	return null;
}

/** The judge's line on what the data do not give, where `target` is the third outcome (U-543):
 *  it left fields unwritten, every one for `no_data`. Null on every other target. Model text: the
 *  page shows it as text, never as markup or a link. */
export function bulkNoDataMissing(target: Pick<BulkTarget, 'unwritten'>): string | null {
	const u = target.unwritten ?? [];
	if (u.length === 0 || !u.every((x) => x.reason === 'no_data')) return null;
	const line = u[0]?.missing;
	return typeof line === 'string' && line !== '' ? line : null;
}

/** Whether a target can be taken to the chat (U-543): one the run has not written and did not refuse,
 *  whose data were not enough for at least one field, that the owner took out, or that states claims without a source. The
 *  server checks the same (`chatTargetOf`) and loads it; the page only decides whether to offer it. */
export function bulkDiscussable(target: Pick<BulkTarget, 'change' | 'written' | 'deselected' | 'unwritten' | 'unsourcedCount'>): boolean {
	if (target.change === 'invalid' || target.written === true) return false;
	return (target.unwritten ?? []).some((u) => u.reason === 'no_data') || target.deselected === true || (target.unsourcedCount ?? 0) > 0;
}

/** The target's name as the chat's reference line shows it (U-843): its title, every hidden
 *  character shown, else its label as the target list shows it („Produkt 8841“, else the key). Shown
 *  only, never sent. */
export function bulkDiscussName(targetSystem: string, target: Pick<BulkTarget, 'key' | 'title' | 'image'>, i18n: Pick<BulkI18n, 'tf'>, uiLang?: string): string {
	if (bulkIsShopifyImage(targetSystem, target)) return bulkImageName(target.title, target.image, i18n);
	const title = target.title?.trim() ?? '';
	return title !== '' ? bulkVisibleText(title) : bulkTargetLabel(targetSystem, target, i18n, uiLang);
}

/** Over the table while it shows only the targets without enough data (U-417: the reader must not
 *  take it for the whole run). */
export function bulkNoDataFilteredText(n: number, i18n: BulkI18n): string {
	return n === 1 ? i18n.t('bulk.no_data.filtered_one') : i18n.tf('bulk.no_data.filtered', { n: String(n) });
}

/** The approval's line on the targets the judge gave no new value because the data were not enough
 *  (U-543); null where there are none. */
export function bulkNoDataCountText(k: number, of: number, i18n: BulkI18n): string | null {
	if (k <= 0) return null;
	if (of === 1) return i18n.t('bulk.no_data.count_single');
	return k === 1 ? i18n.tf('bulk.no_data.count_one', { y: String(of) }) : i18n.tf('bulk.no_data.count', { k: String(k), y: String(of) });
}
