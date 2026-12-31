<!--
	BulkRunDetail — one bulk run: its steps, counts, preview per target, and the owner's next
	act (PRD bulk-changes-reversible §3.9): start a run that waits for its start, approve a
	preview, confirm a probe, prepare and approve an undo. Each act sends what this page was
	shown — the approval checksum, the list's start checksum or the judge rule's hash the route
	returned with the run — so a run that changed since is refused, not approved.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import { getApiBase } from '../config.svelte.js';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { loadFailedText } from '../load-failed.js';
	import { isMandateSession, isOwnerSession, isViewerKnown, viewerNote } from '../stores/settings-viewer.svelte.js';
	import ViewerUnavailableNotice from './settings-readonly/ViewerUnavailableNotice.svelte';
	import BulkRefusedValue from './BulkRefusedValue.svelte';
	import BulkRuleBox from './BulkRuleBox.svelte';
	import { markHidden } from '../utils/trigger-consent.js';
	import BulkStartDomains from './BulkStartDomains.svelte';
	import BulkHost from './BulkHost.svelte';
	import MarkedLine, { VALUE_BOX } from './MarkedLine.svelte';
	import WholeValue from './WholeValue.svelte';
	import HyphenGlue from './HyphenGlue.svelte';
	import { shownValue, VALUE_OPEN } from '../utils/plan-takeover.js';
	import {
		BULK_STEPS, bulkOriginalLabel, bulkOriginalOf, bulkPreviousKey, bulkPreviousValues, bulkTranslationMarks, type BulkValueSegment, bulkHostSplit, bulkHostGlued, bulkLabelParts, bulkTemplateParts, bulkMandateI18n, bulkOne, bulkAtProbe, bulkCanUndo, bulkCostCap, bulkHaltCause, bulkHaltHeadKey, bulkHaltText, bulkInvalidText, bulkRowsAdvise, bulkReplanIdle, bulkListFilterFolded, bulkListFilterText, bulkListStatusText, bulkTitlesNotFoundText, bulkSkippedHead, bulkFieldNamesText, bulkFieldLabelKey, bulkMetafieldName, bulkIsWooRun, bulkFieldIsAmount, bulkFieldShapeText, bulkFieldSourceCheck, bulkSentenceParts, bulkSecretInContextKey, bulkFieldChoices, bulkStartHintKey, bulkHostOf, bulkIsShopifyHost, bulkJudgeProviderName, bulkManagedOf, bulkMarkupList, bulkRestartCap, bulkRestartKind, bulkResumeKind, bulkResumeMax, bulkResumeNeedsConfirm, bulkUndoNeedsConfirm, bulkResumeNoneShown, bulkResumeText, bulkRollbackIncomplete, bulkRollbackLeft, bulkTakenBack, bulkSentUnknownText, bulkSentUnknownParts, bulkUndoFailedParts, bulkListUnread, bulkConflictsText, bulkSeoEntityCount, bulkStartButtonKey, bulkStartKind, bulkStep, bulkStepLabelKey, bulkSteps, bulkAfterTakenBack, bulkUndoneText, bulkTargetName, bulkTargetLabel, bulkLanguageName, bulkEngineWorking, bulkFollowDelay, BULK_FOLLOW_MS, BULK_FOLLOW_MAX_MS, bulkSupportMailto, bulkUsd, bulkVisibleText, bulkSystemName, bulkValueText, bulkWaitsForStart, bulkWriting, BULK_DESELECT_REFUSALS, bulkTakesStartDomains, bulkHiddenSegments, bulkHiddenAddsOf, bulkHiddenCountText, bulkOutlierOrder, bulkOutlierReasonMap, bulkOutlierCountText, bulkSampleLeadText, bulkSampleRestText, bulkSampleBlockText, bulkSampleFirstText, bulkSampleRefusedText, bulkOutlierSpreadParts, bulkOutlierSpreadAll, BULK_SPREAD_ALL_FIRST, bulkOutlierSpreadClosing, bulkOutlierSpreadSeqs, bulkOutlierShowText, bulkOutlierFilteredText, bulkRawText, bulkHiddenHtml, bulkUncheckedCountText, bulkHiddenUnchecked, bulkResumeWords, bulkRolledBackParts, bulkCountsPending, bulkStaleUndoKeeps, bulkHeadCounts, bulkWorkingLine, bulkWorkingStep, bulkUndoApproveText, bulkUndoExplainText, bulkArtifactTitle, bulkRuleFromArtifactKey, bulkRuleSourceKey, bulkRefusalSentence, bulkSameValueOthers, bulkChoiceFields, bulkNumberLocale, bulkRestartHintKey, bulkKeyParts, bulkFieldPartWhole, bulkListReadPaged, bulkWhen, bulkUndoUntilText, bulkNameParts, BULK_KEY_PARTS_MAX, BULK_NAME_FIT, type BulkSpreadGroup, type BulkSpreadPage, bulkUndoDroppedNote, type BulkUndoDropped, type BulkUndoDroppedPart, bulkPlaceholderFields, bulkPlaceholderText, bulkNotShownText, bulkUnsourcedOf, bulkUnsourcedWordsOf, bulkClaimPieces, bulkUnsourcedChip, bulkUnsourcedCountText, bulkUnsourcedSeenText, bulkUnsourcedManyText, bulkUnsourcedDeselectText, bulkUnsourcedOrder, bulkUnsourcedRefusedText, bulkUnsourcedLegendKey, bulkLineSpans, bulkUnsourcedFilteredText,
		type BulkOriginal, type BulkRunDetailData, type BulkTarget, type BulkTargetImage, bulkImageName, bulkImagePlaceText, type BulkSentencePart, type BulkMarkerKind, bulkRestartNoneNote, bulkReachRefusalKey, bulkReachHopeless, bulkUndoHopeless, bulkShowsFailure, bulkShowsTargetError, bulkTargetErrorText,
	} from './bulk-runs.js';
	import { bulkTableOf, bulkSharedInvalid, bulkSharedInvalidText, bulkChangedColumns, bulkRejectedColumns, bulkRejectedNow } from './bulk-runs.js';
	import { bulkHopelessKey, bulkApproveMost, bulkSampleOf, bulkSampleOrder, bulkSampleOpen, bulkShopDataCheckKey } from './bulk-runs.js';
	import { bulkProbeTarget, bulkProbeNameAfterParts, bulkProbeNameFloor, bulkWooProductId, bulkWooVariationIds, bulkNameWords, bulkProbeNameRoom, bulkBindAfter, BULK_HOST_BOX } from './bulk-runs.js';
	import { BulkLoadFailed, bulkLoadErrorKey, bulkRunLoadErrorKey } from './bulk-runs.js';
	import { bulkDiscussName } from './bulk-runs.js';
	import { bulkNoDataMissing, bulkNoDataCountText, bulkNoDataFilteredText, bulkDiscussable } from './bulk-runs.js';
	import { goto } from '$app/navigation';
	import { newChat, sendMessage } from '../stores/chat.svelte.js';
	import { bulkShownAsChange, bulkUnwrittenReasonKey } from './bulk-runs.js';
	import { bulkFieldNameParts, bulkVisibleName, BULK_METAFIELD_NAMESPACE, bulkEveryPhaseCause } from './bulk-runs.js';

	let { runId, onBack, onOpen }: { runId: string; onBack: () => void; onOpen: (id: string) => void } = $props();

	// A first page short enough that the owner's next act stays in view below it.
	const i18n = { t, tf };
	const FIRST_PAGE = 6;
	const PAGE = 500;

	let run = $state<BulkRunDetailData | null>(null);
	let targets = $state<BulkTarget[]>([]);
	// The targets as the last load brought them, set only there: taking one out, putting one back and
	// a seen report change `targets` or its order, never this.
	let loadedTargets = $state.raw<readonly BulkTarget[]>([]);
	let creates = $state<BulkTarget[]>([]);
	let loading = $state(true);
	let error = $state('');
	// A refusal may name a value someone else wrote (an artifact's title), between the marks
	// `shownValue` sets: the line is then drawn by `MarkedLine`, which sets the value apart.
	let actionError = $state('');
	// A start check that can never pass refused approving or writing on this run (its id and the
	// engine's code): both stay off for it, with the cause by the button, until the page shows
	// another run, is opened again, or is loaded by the owner's own act.
	let hopeless = $state<{ id: string; code: string } | null>(null);
	let hopelessLine = $state<HTMLParagraphElement | null>(null);
	let busy = $state(false);
	// The owner asked to discard the run and is shown the confirmation (U-324).
	let confirmingDiscard = $state(false);
	let unmeasuredOk = $state(false);
	// The run the engine refused to approve or write on until its unmeasured form is confirmed: the
	// page then asks for it there too, whatever the run halted on. Cleared once the act went through,
	// which recorded the confirmation with the run's approval.
	let resumeConfirmAsked = $state<string | null>(null);
	// Unchanged targets fold away: the owner checks what is written and what lynox leaves out.
	let showUnchanged = $state(false);
	// A run not loaded whole that leaves targets unchanged, or has written, opens on the targets its
	// plan changes, the written ones first and then the ones with an error, so what it wrote and what
	// failed is on the page however late in the run it comes (U-437). The unchanged ones and the rest load, in plan order, on the owner's ask.
	let changedOnly = $state(false);
	let probeOk = $state(false);
	let maxTargets = $state(1);
	// The spend limit of a judged start, as the owner types it; no default (there is no estimate).
	let capInput = $state('');
	// The started, unapproved judged run a judged start would end, once the engine has named it.
	let supersedable = $state<{ id: string; costUsd: number } | null>(null);
	// The link domains a judged list run's start allows, as the owner typed them, and whether
	// every line reads as a domain: a start with a wrong line waits, the engine's check is a net.
	let startDomains = $state<string[]>([]);
	let startDomainsValid = $state(true);
	// Whether this is a managed instance: two halt sentences name a different next step there.
	// Unknown (not yet loaded, or the config could not be read) reads as managed.
	let managed = $state<boolean | null>(null);

	async function json<T>(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: T }> {
		const res = await fetch(`${getApiBase()}${path}`, init);
		if (res.status === 429) lastRetryAfter = Number(res.headers.get('Retry-After'));
		const body = (await res.json().catch(() => ({}))) as T;
		return { ok: res.ok, status: res.status, body };
	}

	type PostBody = { error?: string; id?: string; code?: string; checksum?: string; title?: string; supersedable?: { id: string; costUsd: number };
		/** An undo's planning: the plans it deleted to stay under the cap, and that cap. */
		dropped?: unknown; previewCap?: unknown };
	function post(path: string, body?: unknown): Promise<{ ok: boolean; status: number; body: PostBody }> {
		return json(path, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body ?? {}),
		});
	}

	// The verdict rows that came on screen: each row of a judged run's approval, probe or resume view that
	// came on screen is reported once, a few at a time. The engine counts only what it was told; once all
	// were, the owner may confirm having looked through them, and a run past the first judged run's size
	// on a host and form needs an earlier one so confirmed.
	const seenQueued = new Set<number>();
	const seenSent = new Set<number>();
	let seenRun: string | null = null;
	let seenTimer: ReturnType<typeof setTimeout> | null = null;
	let seenObserver: IntersectionObserver | null = null;
	let seenGone = false;
	// The lists of claims without a source that came on screen (U-638), each with the hash shown beside
	// it: reported apart from the rows, as the engine counts them apart.
	const ackQueued = new Map<number, string>();
	const ackSent = new Set<number>();
	const ackEarly = new Map<number, string>();
	// Each report's number: only the newest answer may set the count and the cap.
	let seenAsked = 0;
	function seenLater(): void {
		if (!seenGone && seenTimer === null && (seenQueued.size > 0 || ackQueued.size > 0)) seenTimer = setTimeout(() => void sendSeen(), 400);
	}
	async function sendSeen(): Promise<void> {
		seenTimer = null;
		const id = seenRun;
		const seqs = [...seenQueued].slice(0, 500);
		const acks = [...ackQueued].slice(0, 500).map(([seq, hash]) => ({ seq, hash }));
		if (id === null || (seqs.length === 0 && acks.length === 0)) return;
		for (const seq of seqs) { seenQueued.delete(seq); seenSent.add(seq); }
		for (const { seq } of acks) { ackQueued.delete(seq); ackSent.add(seq); }
		const asked = ++seenAsked;
		let r: { ok: boolean; status: number; body: { seen?: number; judged?: number; capped?: boolean; confirmed?: boolean; confirmable?: boolean; sample?: unknown; unsourced?: { seen?: unknown } | null } } | null = null;
		try {
			r = await json(`/bulk/runs/${encodeURIComponent(id)}/seen`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(seqs.length > 0 ? { seqs } : {}), ...(acks.length > 0 ? { acks } : {}) }),
			});
		} catch { r = null; }
		if (r === null || !r.ok) {
			// Lost, turned away for now (429) or the engine failed: the rows and lists go with the page's
			// next report, never on a timer of their own. Refused (a run no longer in a reporting phase):
			// nothing of it is sent again, but a list that comes on screen again is reported again, so a
			// refusal the run outgrew never holds its approval. Only while the page still shows that run:
			// another run's queue must not take its numbers.
			if (seenRun === id && (r === null || r.status >= 500 || r.status === 429)) {
				for (const seq of seqs) { seenSent.delete(seq); seenQueued.add(seq); }
				for (const { seq, hash } of acks) { ackSent.delete(seq); ackQueued.set(seq, hash); }
			} else if (seenRun === id) {
				seenQueued.clear();
				ackQueued.clear();
				for (const { seq } of acks) ackSent.delete(seq);
			}
			return;
		}
		// The engine says whether the run is still held, and whether its confirmation can count: the cap
		// goes once an earlier run, or this one, is confirmed, and a most still at the old cap goes with it.
		if (asked === seenAsked && run?.id === id && run.judgeSeen && typeof r.body.seen === 'number' && typeof r.body.judged === 'number') {
			const capped = typeof r.body.capped === 'boolean' ? r.body.capped : run.judgeSeen.capped;
			const lifted = run.judgeSeen.capped && !capped;
			const judgeSeen = { ...run.judgeSeen, seen: r.body.seen, judged: r.body.judged, capped, ...(typeof r.body.confirmed === 'boolean' ? { confirmed: r.body.confirmed } : {}), ...(typeof r.body.confirmable === 'boolean' ? { confirmable: r.body.confirmable } : {}) };
			// And how much of the sample the approval waits for: none in the answer keeps what the page had.
			const sample = bulkSampleOf(r.body.sample);
			run = { ...run, judgeSeen, ...(sample !== null && run.judgeSample ? { judgeSample: sample } : {}) };
			if (lifted && maxTargets === judgeSeen.firstRunMax) maxTargets = bulkApproveMost(run);
		}
		// How many of the marked targets came on screen, as the engine counts them for the approval.
		const unsourcedSeen = r.body.unsourced?.seen;
		if (asked === seenAsked && run?.id === id && run.unsourced && typeof unsourcedSeen === 'number') run = { ...run, unsourced: { ...run.unsourced, seen: unsourcedSeen } };
		// Rows that came on screen while this report was out.
		seenLater();
	}
	// The owner's confirmation of having looked through the verdicts, offered once every row came on
	// screen: what lets the run count as a first judged run. Rows on screen alone do not.
	// The run whose confirmation is on its way: another run's box stays free meanwhile. The box is drawn
	// anew for each run (`{#key run.id}`), so a tick on one run does not stay on the next.
	let seenConfirming = $state<string | null>(null);
	// Runs confirmed on this page, each with the count of confirmations when it was confirmed: a load
	// asked before that does not clear its box; one asked after it that finds no confirmation (an undo
	// took the run back, and its confirmation with it) does.
	let seenConfirmCount = 0;
	const seenConfirmedRuns = new Map<string, number>();
	const forgetCleared = (body: BulkRunDetailData, askedAt: number): void => {
		const at = seenConfirmedRuns.get(body.id);
		if (at !== undefined && askedAt >= at && body.judgeSeen?.confirmed !== true) seenConfirmedRuns.delete(body.id);
	};
	// A sentence under the box after a confirmation did not go through: `failed` where the request
	// did not reach the engine (try again), `moot` where the engine says the run cannot count.
	let seenConfirmNote = $state<{ id: string; key: 'failed' | 'moot' } | null>(null);
	async function confirmSeen(box: HTMLInputElement): Promise<void> {
		if (run === null || !run.judgeSeen || seenConfirming === run.id) return;
		const id = run.id;
		seenConfirming = id;
		seenConfirmNote = null;
		let r: { ok: boolean; status: number; body: { seen?: number; judged?: number; capped?: boolean; confirmed?: boolean; code?: string } } | null = null;
		try {
			r = await json(`/bulk/runs/${encodeURIComponent(id)}/seen`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }),
			});
		} catch { r = null; }
		if (seenConfirming === id) seenConfirming = null;
		if (run?.id !== id || !run.judgeSeen) return;
		if (r !== null && r.ok && r.body.confirmed === true) {
			seenConfirmedRuns.set(id, ++seenConfirmCount);
			const capped = typeof r.body.capped === 'boolean' ? r.body.capped : run.judgeSeen.capped;
			const lifted = run.judgeSeen.capped && !capped;
			run = { ...run, judgeSeen: { ...run.judgeSeen, confirmed: true, capped } };
			if (lifted && maxTargets === run.judgeSeen!.firstRunMax) maxTargets = bulkApproveMost(run);
			return;
		}
		box.checked = false;
		// Did not reach the engine, or the engine failed: the owner may tick the box again.
		if (r === null || r.status >= 500) { seenConfirmNote = { id, key: 'failed' }; return; }
		// Refused: the page shows the run as it now is. Only a run that cannot count is said in words,
		// as the box goes away; the rest (a run gone, rows still to come, another reader) speak for themselves.
		if (r.body.code === 'wrong_phase') seenConfirmNote = { id, key: 'moot' };
		void load({ quiet: true });
	}
	const seenConfirmed = (r: BulkRunDetailData): boolean => r.judgeSeen?.confirmed === true || seenConfirmedRuns.has(r.id);
	// Rows on screen before the server said whose page this is: the observer does not report them
	// again, so they wait here and go to the queue once the reader is known to be the owner.
	const seenEarly = new Set<number>();
	// A row counts as on screen once each of its marks came on screen: one before its first cell's
	// content and one after the last content of each cell. This is friction, not proof that the owner
	// read the row: a jump or a clipped column can skip part of it. What counts for the first judged
	// run is the owner's confirmation, offered once every row came on screen (`confirmSeen`).
	// The marks of a row that came on screen so far.
	const SEEN_MARKS = ['start', 'name-end', 'values-end'] as const;
	// The mark after a marked target's list of claims without a source: its own report, never a verdict's.
	const UNSOURCED_LIST_MARK = 'unsourced-list';
	const seenMarks = new Map<number, Set<string>>();
	function onRowsSeen(entries: IntersectionObserverEntry[]): void {
		// A judged run's verdicts, and the targets marked for claims without a source (U-638): the
		// approval waits for both.
		if (run === null || (!run.judgeSeen && !approving)) return;
		const early = !isViewerKnown();
		if (!early && !seenReports) return;
		if (seenRun !== run.id) { seenRun = run.id; seenQueued.clear(); seenSent.clear(); seenEarly.clear(); seenMarks.clear(); ackQueued.clear(); ackSent.clear(); ackEarly.clear(); }
		// Rows are reported for a judged run's verdicts alone; a marked target's list on its own.
		const judged = !!run.judgeSeen;
		for (const e of entries) {
			// A mark of a row the page no longer shows (another run's, answered late) says nothing.
			if (!e.isIntersecting || !e.target.isConnected) continue;
			const el = e.target as HTMLElement;
			const seq = Number(el.dataset['seq']);
			const mark = el.dataset['seenMark'];
			if (!Number.isSafeInteger(seq) || mark === undefined) continue;
			if (mark === UNSOURCED_LIST_MARK) {
				// The list of a marked target came on screen: acknowledged with the hash shown beside it.
				const hash = el.dataset['unsourcedHash'];
				if (hash !== undefined && !ackSent.has(seq)) (early ? ackEarly : ackQueued).set(seq, hash);
				continue;
			}
			if (!judged || seenSent.has(seq)) continue;
			const marks = seenMarks.get(seq) ?? new Set<string>();
			marks.add(mark);
			seenMarks.set(seq, marks);
			if (SEEN_MARKS.every((m) => marks.has(m))) (early ? seenEarly : seenQueued).add(seq);
		}
		seenLater();
	}
	$effect(() => {
		if (!isViewerKnown() || (seenEarly.size === 0 && ackEarly.size === 0)) return;
		if (seenReports && run?.id === seenRun) {
			for (const seq of seenEarly) if (!seenSent.has(seq)) seenQueued.add(seq);
			for (const [seq, hash] of ackEarly) if (!ackSent.has(seq)) ackQueued.set(seq, hash);
		}
		seenEarly.clear();
		ackEarly.clear();
		seenLater();
	});
	// Nothing is reported once the page is gone: the pending send and the watch end with it.
	$effect(() => () => {
		seenGone = true;
		if (seenTimer !== null) clearTimeout(seenTimer);
		seenObserver?.disconnect();
	});
	/** Watch a mark of a target row for coming on screen; a no-op where the browser has no observer. */
	function seenMark(node: HTMLElement): { destroy(): void } {
		if (typeof IntersectionObserver === 'undefined') return { destroy() {} };
		seenObserver ??= new IntersectionObserver(onRowsSeen, { threshold: 0 });
		seenObserver.observe(node);
		return { destroy() { seenObserver?.unobserve(node); } };
	}

	/** A page of the run's targets. A failed fetch throws: an empty page would read as a run
	 *  with fewer targets than the approval covers. A refused answer throws with its status, so
	 *  the page can say why ({@link bulkLoadErrorKey}). */
	async function loadTargets(id: string, offset: number, limit: number, changed = false): Promise<BulkTarget[]> {
		const r = await json<{ targets?: BulkTarget[] }>(`/bulk/runs/${encodeURIComponent(id)}/targets?offset=${offset}&limit=${limit}${changed ? '&changed=1' : ''}`);
		if (!r.ok) throw new BulkLoadFailed(r.status, (r.body as { code?: unknown }).code === 'not_found' ? 'not_found' : null);
		if (!Array.isArray(r.body.targets)) throw new Error('targets');
		return r.body.targets;
	}

	/** Every target from `offset` on, page by page (the route serves at most PAGE at once). */
	async function loadFrom(id: string, offset: number, total: number): Promise<BulkTarget[]> {
		const out: BulkTarget[] = [];
		for (let at = offset; at < total; at += PAGE) {
			const page = await loadTargets(id, at, PAGE);
			out.push(...page);
			if (page.length < PAGE) break;
		}
		return out;
	}

	/** Every target an undo deletes — the entries its source created, listed in full. The
	 *  approval deletes all of them, so a list shorter than the run's own count is not shown
	 *  as the whole: it fails, and approving waits for a page that lists them all. */
	async function loadCreates(r: BulkRunDetailData): Promise<BulkTarget[]> {
		const out = (await loadFrom(r.id, 0, r.total)).filter((x) => x.change === 'delete');
		if (out.length !== r.changes.delete) throw new Error('creates');
		return out;
	}

	// The run a follow loop (below) belongs to: a new load for another run, or the page going
	// away, ends the loop of the one before.
	let following = 0;
	// The follow loop gave up after `BULK_FOLLOW_MAX_MS` while the run still worked: the page says so.
	let followStopped = $state(false);
	// What the engine's last 429 said to wait (Retry-After, seconds), for a follow loop's next wait.
	let lastRetryAfter: number | null = null;

	/** Ask for the run again while the engine moves it on by itself (a list read, a judging, a
	 *  write the owner started), so the page shows the next step without a reload. Only while the
	 *  tab is visible, one request an ask. While the run still works the page keeps what it shows:
	 *  its counts and the marks on its targets come from one load and agree. Once the run stopped
	 *  working, the page loads it once as on opening. A refused or failed ask or load leaves the
	 *  page as it is and waits longer ({@link bulkFollowDelay}); the loop ends once that load
	 *  succeeded, after `BULK_FOLLOW_MAX_MS`, or when the page shows another run. */
	async function follow(): Promise<void> {
		const mine = ++following;
		followStopped = false;
		const until = Date.now() + BULK_FOLLOW_MAX_MS;
		let delay = BULK_FOLLOW_MS;
		while (mine === following && run !== null && bulkEngineWorking(run) && Date.now() < until) {
			await new Promise((r) => setTimeout(r, delay));
			if (mine !== following) return;
			if (busy || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) continue;
			let res: Response | null = null;
			try {
				res = await fetch(`${getApiBase()}/bulk/runs/${encodeURIComponent(runId)}`);
			} catch {
				res = null;
			}
			if (mine !== following) return;
			const body = res?.ok ? ((await res.json().catch(() => null)) as BulkRunDetailData | null) : null;
			let retryAfter = res?.status === 429 ? Number(res.headers.get('Retry-After')) : null;
			let ok = body !== null;
			// A newer follow loop (another run, the page gone, a restarted follow) owns the page: this
			// answer is older than what it shows.
			if (mine !== following) return;
			const current = run;
			if (body !== null && bulkEngineWorking(body) && body.id === runId && current !== null) {
				if (body.phase !== current.phase || bulkWorkingStep(body) !== bulkWorkingStep(current)) {
					// Another step: the run is loaded anew, its targets and counts with it.
					lastRetryAfter = null;
					ok = await load({ quiet: true });
					if (!ok) retryAfter = lastRetryAfter;
				} else {
					// The same step: the page takes the run's progress from the ask, so the working line,
					// the head's counts, the warning about unclear sends, the cost and a pause move with the run. Every other count stays
					// as loaded, with the targets and their marks it speaks of; no input is offered then.
					run = {
						...current, applied: body.applied, conflicts: body.conflicts, failed: body.failed, heads: body.heads, sentUnknown: body.sentUnknown, judge: body.judge,
						costUsd: body.costUsd, resumesAt: body.resumesAt,
					};
				}
			}
			if (body !== null && !bulkEngineWorking(body)) {
				lastRetryAfter = null;
				ok = await load({ quiet: true });
				if (!ok) retryAfter = lastRetryAfter;
			}
			delay = bulkFollowDelay(delay, ok, retryAfter);
		}
		// Given up, not ended: the run still works and the page no longer asks.
		if (mine === following && run !== null && bulkEngineWorking(run) && Date.now() >= until) followStopped = true;
	}

	// Each load counts up; an answer is the page's only while no later load has begun. The run's id
	// alone does not tell: after A, B and back to A, the first load of A is no longer the page's.
	let loadGen = 0;

	/** Load the run and its targets. True when the page now shows them; false when the load
	 *  failed (a quiet load leaves the page as it was), the page moved on to another run, or a
	 *  later load replaced this one. */
	async function load(opts: { quiet?: boolean } = {}): Promise<boolean> {
		const quiet = opts.quiet === true;
		const id = runId;
		const gen = ++loadGen;
		const left = (): boolean => gen !== loadGen || id !== runId;
		if (!quiet) {
			loading = true;
			error = '';
			// A load the owner set off asks the run anew: a cause lynox fixed meanwhile no longer
			// keeps approving or writing on off, and the route answers again on the next press.
			hopeless = null;
			// So does a sentence about a confirmation: the quiet load after a refusal keeps it.
			seenConfirmNote = null;
		}
		try {
			const askedAt = seenConfirmCount;
			const r = await json<BulkRunDetailData>(`/bulk/runs/${encodeURIComponent(id)}`);
			if (left()) return false;
			if (r.ok) forgetCleared(r.body, askedAt);
			if (!r.ok) { if (!quiet) error = t(bulkRunLoadErrorKey(r.status, (r.body as { code?: unknown }).code === 'not_found' ? 'not_found' : null)); loading = false; return false; }
			// The run is shown only with its targets: a page that could not load them all shows
			// the error, never a run whose approval covers more than it lists.
			// A preview the owner approves is loaded whole: the approval covers every target, and
			// each one the owner may take out has to be on the page to be taken out.
			// So is a run whose rollback left targets: the sentence names the marked ones, and each
			// has to be on the page to be seen. So is a run with a product its store kept with markup
			// lynox did not send: the halt's sentence points at it, and the mark outlives that halt.
			// An undo the owner approves is loaded whole too: each target that writes markup back is
			// listed with it (1010), and an approval covers every one.
			const approving = r.body.phase === 'previewed';
			// An emptied run has no target left to list: its page shows the run alone, and the
			// targets route refuses it.
			const purged = r.body.purged === true;
			const whole = !purged && (approving || bulkRollbackIncomplete(r.body) || (r.body.shopAddedMarkup ?? 0) > 0 || (r.body.hostRewrote ?? 0) > 0
				// A run whose targets add hidden characters: its count says they are marked in the
				// preview, at a probe too, so each has to be on the page.
				|| (r.body.hiddenAddsTargets ?? 0) > 0
				// So does one with a field that could not be checked for them: its sentence stands under it.
				|| (r.body.hiddenUncheckedTargets ?? 0) > 0
				// So does one whose sample is still to be seen, at the probe too: it stands first in the list.
				|| bulkSampleOpen(r.body.judgeSample)
				// So does one halted on its failures while the page may still offer the step to check the
				// targets with an error: it stands only where one is marked, and a marked one may lie past
				// the first page. A run that ended keeps its halt but offers no step, and opens on the
				// targets it wrote. So does one halted on a refused write: its sentence names "this
				// target", which is marked, and may lie past the targets a first page shows.
				|| ((r.body.haltKey === 'failureRate' || r.body.haltKey === 'consecutiveFailures' || r.body.haltKey === 'forbiddenWrite')
					&& (r.body.phase === 'planned' || r.body.phase === 'approved' || r.body.phase === 'writing')));
			// Every page is asked for the run this load opened, never for one the page has moved to since.
			let firstChanged = !purged && !whole && (r.body.changes.unchanged > 0 || r.body.applied > 0);
			let shown = purged ? [] : whole ? await loadFrom(id, 0, r.body.total) : await loadTargets(id, 0, FIRST_PAGE, firstChanged);
			// A run whose plan changes nothing opens on its first page as before: its unchanged
			// targets are what there is to show.
			if (!purged && firstChanged && shown.length === 0 && !left()) {
				firstChanged = false;
				shown = await loadTargets(id, 0, FIRST_PAGE);
			}
			// A short page ends the loading early: fewer targets than the run's count are not the whole.
			if (left()) return false;
			if (whole && shown.length !== r.body.total) { if (!quiet) error = loadFailedText(); loading = false; return false; }
			const deleted = r.body.kind === 'undo' && !purged ? await loadCreates(r.body) : [];
			// A load for a run the page no longer shows, or that a later load replaced, writes nothing.
			if (left()) return false;
			// Another run's domains are never sent with this one, and its wrong line never holds
			// this one's start.
			if (r.body.id !== run?.id) { startDomains = []; startDomainsValid = true; actionError = ''; sampleRefusalText = ''; showUnchanged = false; hopeless = null; }
			run = r.body;
			targets = shown;
			loadedTargets = shown;
			changedOnly = firstChanged;
			creates = deleted;
			// A follow ask runs only while the engine works, when the page offers the owner no input.
			maxTargets = Math.max(1, bulkApproveMost(run));
			unmeasuredOk = false;
			probeOk = false;
			supersedable = null;
		} catch (e) {
			if (left()) return false;
			if (!quiet) error = t(e instanceof BulkLoadFailed ? bulkRunLoadErrorKey(e.status, e.code) : bulkLoadErrorKey([null]));
			loading = false;
			return false;
		}
		loading = false;
		if (!quiet && run !== null && bulkEngineWorking(run)) void follow();
		return true;
	}

	/** Loads the rest of the run; true once the page shows it. */
	async function showMore(): Promise<boolean> {
		// While another run loads, the page still shows the one before: its rest is not asked for.
		if (!run || run.id !== runId) return false;
		// A list that a load has replaced since, or a run the page has left, is not appended to; a
		// load of this run that failed and replaced nothing does not drop it.
		const id = run.id;
		const shown = targets;
		const left = (): boolean => runId !== id || targets !== shown;
		try {
			// A page that holds only the changed targets loads the run whole, in plan order.
			const whole = changedOnly;
			const more = await loadFrom(id, whole ? 0 : targets.length, run.total);
			if (left()) return false;
			targets = whole ? more : [...targets, ...more];
			loadedTargets = whole ? more : [...loadedTargets, ...more];
			changedOnly = false;
			return true;
		} catch (e) {
			if (left()) return false;
			actionError = t(e instanceof BulkLoadFailed ? bulkRunLoadErrorKey(e.status, e.code) : bulkLoadErrorKey([null]));
			return false;
		}
	}

	// The last act was refused for its sample: the page loads the run again after it.
	let sampleRefused = false;
	// And the refusal stands under the button the sample holds, in place of the hint (U-591), for as
	// long as it is what the page says: any other error that replaces it stands where errors stand.
	let sampleRefusalText = $state('');
	const sampleRefusal = $derived(sampleRefusalText !== '' && actionError === sampleRefusalText);
	// The undo approval's refusal for an unconfirmed form says to tick the box above: it stands by the box.
	const undoUnmeasuredRefusal = $derived(actionError !== '' && actionError === t('bulk.resume.refused.unmeasured_unconfirmed_undo_approve'));
	// Refused for a marked target not on screen (U-638): the refusal stands under the button row too,
	// where the owner clicked; any other error stands where errors stand.
	let unsourcedRefused = false;
	let unsourcedRefusalText = $state('');
	const unsourcedRefusal = $derived(unsourcedRefusalText !== '' && actionError === unsourcedRefusalText);
	async function act(fn: (id: string) => Promise<string | null>): Promise<void> {
		// While another run loads, the page still shows the one before: nothing it shows is sent
		// for the run it opens. Each act is bound to the run it began on: every request names that
		// run, and what comes back after the page moved to another run is not shown there.
		if (run === null || run.id !== runId) return;
		const id = runId;
		busy = true;
		actionError = '';
		sampleRefused = false;
		sampleRefusalText = '';
		unsourcedRefused = false;
		unsourcedRefusalText = '';
		try {
			const refusal = await fn(id);
			if (runId === id) {
				sampleRefusalText = refusal !== null && sampleRefused ? refusal : '';
				unsourcedRefusalText = refusal !== null && unsourcedRefused ? refusal : '';
				if (refusal !== null) actionError = refusal;
				else await load();
				// Refused for its sample: the run is loaded again, whole, with the sample the engine
				// has now, so every verdict of it is on the page to be seen. The cap the owner typed
				// stays (within what the run now allows); the ticks are asked again.
				if (refusal !== null && sampleRefused) {
					const typed = maxTargets;
					if (await load({ quiet: true }) && runId === id && run !== null) maxTargets = Math.max(1, Math.min(typed, bulkApproveMost(run)));
				}
			}
		} catch {
			if (runId === id) actionError = loadFailedText();
		}
		busy = false;
	}

	// A run no one can be shown to have planned is refused a resume by its code, worded here.
	// The refusals with a sentence of the page's own; the engine's English is the fallback.
	const REFUSAL_KEYS: Readonly<Record<string, string>> = {
		planner_unknown: 'bulk.resume.refused.planner_unknown',
		start_domains_invalid: 'bulk.start_domains.invalid',
		start_domains_frozen: 'bulk.start_domains.frozen',
		shopify_off: 'bulk.resume.refused.shopify_off',
		undo_stale: 'bulk.resume.refused.undo_stale',
		source_undone: 'bulk.resume.refused.source_undone',
		// Wherever the engine asks for the confirmation of an unmeasured form, the page asks for it
		// above the button (`resumeConfirmAsked`): never the engine's English.
		unmeasured_unconfirmed: 'bulk.resume.refused.unmeasured_unconfirmed',
		purged: 'bulk.purged.sentence',
		first_judged_run: 'bulk.approve.refused.first_judged_run',
		sample_unseen: 'bulk.approve.refused.sample_unseen',
		unsourced_unseen: 'bulk.approve.refused.unsourced_unseen',
		outliers_unknown: 'bulk.approve.refused.outliers_unknown',
		judge_model_changed: 'bulk.start.judge_model_changed',
	};
	/** After the refusal of a run while Shopify bulk changes are off, the way to turn them on —
	 *  unless the run halted on that switch, whose halt already says it above. A preview is
	 *  approved, not continued, once they are on: the support sentence says so. */
	const refusalWayOf = (code: string | undefined): string | null =>
		code === 'shopify_off' && run !== null && run.haltKey !== 'shopifyWriteOff'
			? t(managed === false ? 'bulk.halt.shopifyWriteOff_before_selfhost'
				: run.phase === 'previewed' ? 'bulk.halt.shopifyWriteOff_before_approve_managed' : 'bulk.halt.shopifyWriteOff_before_managed') : null;
	const hopelessReason = $derived.by(() => {
		if (hopeless === null || run === null || hopeless.id !== run.id) return null;
		const key = bulkHopelessKey(hopeless.code);
		return key !== null ? t(key) : null;
	});
	const refusalOf = (r: { ok: boolean; status: number; body: { error?: string; code?: string; title?: string } }): string | null => {
		if (r.ok) return null;
		// A 429 is the engine's rate limit, answered before the route ran: the act was not carried out
		// and can be tried again. Its own sentence, not the engine's English.
		if (r.status === 429) return t('common.rate_limited_action');
		const code = r.body.code;
		const title = code === 'rule_source_unreadable' ? null : bulkArtifactTitle(r.body.title);
		const ruleSourceKey = bulkRuleSourceKey(code, title !== null);
		if (ruleSourceKey !== null) return title !== null ? tf(ruleSourceKey, { title: shownValue(title) }) : t(ruleSourceKey);
		const key = code !== undefined && Object.hasOwn(REFUSAL_KEYS, code) ? REFUSAL_KEYS[code] : code !== undefined ? bulkReachRefusalKey(code) ?? undefined : undefined;
		if (key === undefined) return r.body.error ?? loadFailedText();
		// The engine's own most, like the field and the count line: never a number of the page's.
		if (code === 'first_judged_run') {
			const max = (r.body as { firstRun?: { max?: unknown } }).firstRun?.max;
			return tf(key, { max: String(typeof max === 'number' ? max : run?.judgeSeen?.firstRunMax ?? 50) });
		}
		// The engine's count of the marked targets on screen, and the page shows it from here on.
		if (code === 'unsourced_unseen') {
			const block = (r.body as { unsourced?: { seen?: unknown } }).unsourced;
			if (run?.unsourced && typeof block?.seen === 'number') run = { ...run, unsourced: { ...run.unsourced, seen: block.seen } };
			unsourcedRefused = true;
			return bulkUnsourcedRefusedText(block, view);
		}
		// The engine's count of the sample, and the page shows it from here on.
		if (code === 'sample_unseen') {
			const sample = bulkSampleOf((r.body as { sample?: unknown }).sample);
			if (sample !== null && run !== null) run = { ...run, judgeSample: sample };
			sampleRefused = true;
			return bulkSampleRefusedText(sample, view);
		}
		const way = refusalWayOf(code);
		return way !== null ? `${t(key)} ${way}` : t(key);
	};

	function approve(oneFirst: boolean): Promise<void> {
		return act(async (id) => {
			if (!run?.checksum) return loadFailedText();
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/approve`, {
				checksum: run.checksum,
				maxTargets: oneFirst ? 1 : maxTargets,
				...(run.writeForm === 'unmeasured' ? { unmeasuredConfirmed: unmeasuredOk } : {}),
			});
			return (await reachHopeless(id, r)) ? '' : refusalOf(r);
		});
	}

	/** After a toggle the run is asked for again — its counts and the checksum the approval
	 *  presents moved — but of its targets only the toggled one changed: it is marked here instead
	 *  of every page being loaded again. False where the run is no longer the preview this page
	 *  shows, could not be read, or is not the run the toggle answered: its checksum differs from
	 *  the one the toggle returned, so another view moved a target since (even a pair that cancels
	 *  out, which the counts cannot tell) and another row would be stale. The caller then loads it
	 *  whole. The toggle's compare-and-set proved the run was the one whose checksum the page holds,
	 *  and the ledger hashes its answer under the same lock as the write, so a run with the toggle's
	 *  checksum is that run plus this toggle, whoever else writes the database. */
	async function afterToggle(id: string, seq: number, deselected: boolean, checksum: string | undefined): Promise<boolean> {
		const before = run;
		const askedAt = seenConfirmCount;
		const r = await json<BulkRunDetailData>(`/bulk/runs/${encodeURIComponent(id)}`);
		if (r.ok) forgetCleared(r.body, askedAt);
		// A refused or failed ask carries no run, so no phase `previewed`.
		if (id !== runId || run !== before || before === null || r.body.phase !== 'previewed' || r.body.total !== before.total) return false;
		if (checksum === undefined || r.body.checksum !== checksum) return false;
		if (r.body.deselected !== before.deselected + (deselected ? 1 : -1)) return false;
		run = r.body;
		targets = targets.map((x) => (x.seq === seq ? { ...x, deselected } : x));
		maxTargets = Math.max(1, bulkApproveMost(r.body));
		unmeasuredOk = false;
		probeOk = false;
		supersedable = null;
		return true;
	}

	/** Take one target out of the write, or put it back, against the checksum this page showed:
	 *  each moves the checksum, so the page approves only the run as it now is. Like every act it is
	 *  bound to the run it began on: each request names that run, and what comes back after the page
	 *  moved to another run is not shown there. Unlike them it reloads only the run, not every target. */
	async function toggleSelected(target: BulkTarget): Promise<void> {
		if (run === null || run.id !== runId) return;
		const id = runId;
		busy = true;
		actionError = '';
		try {
			if (!run.checksum) {
				actionError = loadFailedText();
			} else {
				const deselect = target.deselected !== true;
				const r = await post(`/bulk/runs/${encodeURIComponent(id)}/targets/${target.seq}/${deselect ? 'deselect' : 'reselect'}`, { checksum: run.checksum });
				if (runId === id) {
					// The refusals the owner can meet here are worded by their code; the engine's English is the fallback.
					const code = r.body.code;
					if (!r.ok && code !== undefined && BULK_DESELECT_REFUSALS.includes(code)) actionError = t(`bulk.deselect.refused.${code}`);
					else if (!r.ok) actionError = refusalOf(r) ?? loadFailedText();
					else {
						// A run that could not be read after the toggle is loaded whole, so the page
						// shows no checksum from before a toggle that went through.
						const marked = await afterToggle(id, target.seq, deselect, r.body.checksum).catch(() => false);
						if (!marked && runId === id) await load();
					}
				}
			}
		} catch {
			if (runId === id) actionError = loadFailedText();
		}
		busy = false;
	}

	/** Take every target the preview marks for claims without a source out of the write in one act
	 *  (U-638): the engine picks them from its own marks, against the checksum this page showed. Each
	 *  comes back one by one, as after taking it out by hand. The page loads the run anew. */
	async function deselectUnsourced(): Promise<void> {
		if (run === null || run.id !== runId) return;
		const id = runId;
		busy = true;
		actionError = '';
		try {
			if (!run.checksum) {
				actionError = loadFailedText();
			} else {
				const r = await post(`/bulk/runs/${encodeURIComponent(id)}/deselect-unsourced`, { checksum: run.checksum });
				if (runId === id) {
					const code = r.body.code;
					if (!r.ok && code !== undefined && BULK_DESELECT_REFUSALS.includes(code)) actionError = t(`bulk.deselect.refused.${code}`);
					// Nothing left marked: another tab took them out; the run as it now is says so.
					else if (!r.ok && code !== 'none_marked') actionError = refusalOf(r) ?? loadFailedText();
					// Nothing marked is left to write: a filter on the marked ones would show only rows taken out.
					if (r.ok || code === 'none_marked') unsourcedOnlyFor = null;
					unmeasuredOk = false;
					probeOk = false;
					await load();
				}
			}
		} catch {
			if (runId === id) actionError = loadFailedText();
		}
		busy = false;
	}

	/** Discard a run before approving it: the owner's act alone (the route refuses a mandate), after
	 *  the confirmation; the page reloads and shows the run as discarded. */
	function discard(): Promise<void> {
		return act(async (id) => {
			const refusal = refusalOf(await post(`/bulk/runs/${encodeURIComponent(id)}/discard`));
			if (refusal === null) confirmingDiscard = false;
			return refusal;
		});
	}

	function approveUndo(): Promise<void> {
		return act(async (id) => {
			if (!run?.checksum) return loadFailedText();
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/approve`, {
				checksum: run.checksum,
				...(undoConfirm ? { unmeasuredConfirmed: unmeasuredOk } : {}),
			});
			if (r.ok) resumeConfirmAsked = null;
			// No approval confirmed the form the undo writes: the page asks for it above the button.
			else if (r.body.code === 'unmeasured_unconfirmed') {
				resumeConfirmAsked = id;
				unmeasuredOk = false;
				return t('bulk.resume.refused.unmeasured_unconfirmed_undo_approve');
			}
			return (await reachHopeless(id, r)) ? '' : refusalOf(r);
		});
	}

	/** Approving or writing on again would meet the same refusal: both go off for this run, and the
	 *  cause is said by the button instead of as the act's error line (the act then answers an
	 *  empty error, so the run is not reloaded). The button that was pressed goes off under the focus,
	 *  so the focus moves to the cause. */
	async function reachHopeless(id: string, r: { ok: boolean; body: PostBody }): Promise<boolean> {
		if (r.ok || !(bulkReachHopeless(r.body.code) || bulkUndoHopeless(r.body.code))) return false;
		// The page moved to another run while the approval was out: neither its state nor its focus.
		if (runId !== id) return true;
		hopeless = { id, code: r.body.code! };
		await tick();
		if (runId === id) hopelessLine?.focus();
		return true;
	}

	/** Confirm the probe, then resume with the cap the owner set — against the checksum of the
	 *  run as this page showed it. The checksum does not cover the probe, so confirming does
	 *  not move it; a run that changed since it was shown is refused, never resumed. A resume the
	 *  rate limit refuses after the confirmation was saved says the probe stands and only writing
	 *  on is to be tried again; confirming again only overwrites the same confirmation. */
	function confirmProbeAndResume(): Promise<void> {
		return act(async (id) => {
			if (!run?.checksum) return loadFailedText();
			const shown = run.checksum;
			const confirmed = await post(`/bulk/runs/${encodeURIComponent(id)}/confirm-probe`);
			if (!confirmed.ok) return refusalOf(confirmed);
			if (runId !== id) return null;
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/resume`, {
				checksum: shown, maxTargets,
				...(probeConfirm ? { unmeasuredConfirmed: unmeasuredOk } : {}),
			});
			if (r.status === 429) return tf('bulk.probe.confirmed_rate_limited', { button: t('bulk.probe.continue') });
			if (r.ok) resumeConfirmAsked = null;
			// No approval confirmed the form the run writes: the probe stands, and writing on waits for
			// the confirmation. The run is loaded again, so the page offers writing on with it.
			else if (r.body.code === 'unmeasured_unconfirmed') {
				resumeConfirmAsked = id;
				await load({ quiet: true });
				return t(undoWords('bulk.resume.refused.unmeasured_unconfirmed'));
			}
			return (await reachHopeless(id, r)) ? '' : refusalOf(r);
		});
	}

	/** Start a run that waits for its start, with what this page showed: a list read with the
	 *  list's start checksum, a judged start with the rule's hash and the spend limit as typed.
	 *  A judged start never ends another run unasked: the engine names it, the owner sees what
	 *  it has spent, and only a second click with its id ends it. */
	function start(supersedes?: string): Promise<void> {
		return act(async (id) => {
			if (!run) return loadFailedText();
			const kind = bulkStartKind(run);
			let body: Record<string, unknown> = {};
			if (kind === 'list') {
				if (!run.listStartChecksum) return loadFailedText();
				body = { listChecksum: run.listStartChecksum };
			} else if (kind === 'judge') {
				const cap = bulkCostCap(capInput);
				if (cap === null) return t('bulk.start.cap_invalid');
				if (!run.judgeRuleHash || !run.judgeModel || !run.judgeServedBy) return loadFailedText();
				body = {
					// The judge the page shows: the engine starts only while it would call that one (U-826).
					judgeRuleHash: run.judgeRuleHash, judgeModel: run.judgeModel, judgeProvider: run.judgeServedBy.provider, costCapUsd: cap,
					// Sent only when the owner gave some: without a list the run has none, as before.
					...(bulkTakesStartDomains(run) && startDomains.length > 0 ? { startDomains } : {}),
					...(supersedes !== undefined ? { supersedes } : {}),
				};
			} else if (kind !== 'read') {
				return loadFailedText();
			}
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/resume`, body);
			// The page moved to another run meanwhile: nothing of this answer is that run's.
			if (runId !== id) return null;
			if (!r.ok && r.body.code === 'supersede_required' && r.body.supersedable) {
				supersedable = r.body.supersedable;
				return '';
			}
			// A refused start may have changed the run (an ended mandate ends it): show it as it is now.
			// If that reload fails, the page shows the refusal in place of the run, not that loading failed.
			const refusal = refusalOf(r);
			if (refusal !== null) {
				await load();
				if (runId !== id) return null;
				// A refusal that names a value is not put in the run's place, where it would be drawn
				// without its value set apart: the page says loading failed, and the refusal shows
				// below the run once it loads. Nor is the rate limit's: it asks to try the act again,
				// and in the run's place there is no button to try it with, only the reload.
				if (error && !refusal.includes(VALUE_OPEN) && r.status !== 429) error = refusal;
			} else {
				// A started run that halts on its limit later offers an empty field, not this one.
				capInput = '';
			}
			return refusal;
		});
	}

	/** Move a planned run on that halted on a failure (`bulkRestartKind`), with what this page
	 *  showed: a list's start checksum, a judged run's rule hash, and on a run halted at its spend
	 *  limit the higher limit as typed. Without a new limit a judged run keeps the one it started
	 *  with. A judged restart ends another started judged run only as a start does: named first. */
	function restart(supersedes?: string): Promise<void> {
		return act(async (id) => {
			if (!run) return loadFailedText();
			const kind = bulkRestartKind(run);
			let body: Record<string, unknown> = {};
			if (kind === 'list') {
				if (!run.listStartChecksum) return loadFailedText();
				body = { listChecksum: run.listStartChecksum };
			} else if (kind === 'judge' || kind === 'judge_cap') {
				if (!run.judgeRuleHash || !run.judgeModel || !run.judgeServedBy) return loadFailedText();
				body = { judgeRuleHash: run.judgeRuleHash, judgeModel: run.judgeModel, judgeProvider: run.judgeServedBy.provider, ...(supersedes !== undefined ? { supersedes } : {}) };
				if (kind === 'judge_cap') {
					const cap = bulkRestartCap(capInput, run.costCapUsd);
					if (cap === null) return tf('bulk.restart.cap_low', { cap: bulkUsd(run.costCapUsd ?? 0) });
					body['costCapUsd'] = cap;
				}
			} else if (kind !== 'read') {
				return loadFailedText();
			}
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/resume`, body);
			// The page moved to another run meanwhile: nothing of this answer is that run's.
			if (runId !== id) return null;
			if (!r.ok && r.body.code === 'supersede_required' && r.body.supersedable) {
				supersedable = r.body.supersedable;
				return '';
			}
			const refusal = refusalOf(r);
			if (refusal !== null) {
				await load();
				if (runId !== id) return null;
				// A refusal that names a value is not put in the run's place, where it would be drawn
				// without its value set apart: the page says loading failed, and the refusal shows
				// below the run once it loads. Nor is the rate limit's: it asks to try the act again,
				// and in the run's place there is no button to try it with, only the reload.
				if (error && !refusal.includes(VALUE_OPEN) && r.status !== 429) error = refusal;
			} else {
				capInput = '';
			}
			return refusal;
		});
	}

	/** Write on a run that halted while writing (`bulkResumeKind`), against the checksum of the
	 *  run as this page showed it: a run that changed since is refused, never written on. A run
	 *  halted at its maximum writes on only under the higher maximum the owner typed. `check` is
	 *  the same resume: its pass would send nothing and only reads the unclear targets. */
	function resume(): Promise<void> {
		return act(async (id) => {
			if (!run?.checksum) return loadFailedText();
			const kind = bulkResumeKind(run);
			const body: Record<string, unknown> = { checksum: run.checksum };
			if (kind === 'max') {
				const max = bulkResumeMax(maxTargets, run.maxTargets, bulkApproveMost(run));
				if (max === null) return tf('bulk.resume.max_more', { max: String(run.maxTargets ?? 0), all: String(bulkApproveMost(run)) });
				body['maxTargets'] = max;
			} else if (kind !== 'write' && kind !== 'check') {
				return loadFailedText();
			}
			if (resumeConfirm) body['unmeasuredConfirmed'] = unmeasuredOk;
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/resume`, body);
			// The form became unmeasured after an approval that did not confirm it: the page asks for
			// the confirmation above the button, and the refusal says so.
			if (!r.ok && r.body.code === 'unmeasured_unconfirmed') {
				resumeConfirmAsked = id;
				unmeasuredOk = false;
				return t(undoWords('bulk.resume.refused.unmeasured_unconfirmed'));
			}
			// Written on: the confirmation is recorded with the approval, and a later halt does not ask again.
			if (r.ok) resumeConfirmAsked = null;
			return (await reachHopeless(id, r)) ? '' : refusalOf(r);
		});
	}

	/** The plans the engine deleted to make room for the undo just planned, held for that undo's page
	 *  only: the engine keeps nothing of them, so the note is not there when the undo is opened again. */
	let undoDropped = $state<{ runId: string; from: string; dropped: BulkUndoDropped[]; max: number; shown: boolean } | null>(null);
	// The page stays while the owner moves between runs. The note waits on the run the undo was
	// planned from until the undo opens (the move there is a navigation, not instant). Once the page
	// has shown the undo and moves on, or moves anywhere else first, the note is gone, so reaching the
	// undo later does not show it again.
	$effect(() => {
		if (undoDropped === null) return;
		if (undoDropped.runId === runId) { if (!undoDropped.shown) undoDropped.shown = true; }
		else if (undoDropped.shown || runId !== undoDropped.from) undoDropped = null;
	});

	/** Plan the undo of this run; it is a run of its own, opened for its second approval. */
	function planUndo(): Promise<void> {
		return act(async (id) => {
			const r = await post(`/bulk/runs/${encodeURIComponent(id)}/undo`);
			if (!r.ok) return refusalOf(r);
			// The undo opens over the run it was planned from, not over one the page moved to since.
			if (r.body.id && runId === id) {
				const dropped = Array.isArray(r.body.dropped) ? (r.body.dropped as BulkUndoDropped[]) : [];
				const max = typeof r.body.previewCap === 'number' ? r.body.previewCap : null;
				// An older engine sends neither: no note, as before.
				undoDropped = dropped.length > 0 && max !== null ? { runId: r.body.id, from: id, dropped, max, shown: false } : null;
				onOpen(r.body.id);
			}
			return null;
		});
	}

	function when(iso: string): string {
		return bulkWhen(iso, getLocale(), false);
	}
	/** The day an earlier write was applied, as the owner reads a date. */
	function markedDateText(iso: string): string | null {
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(getLocale() === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric' });
	}

	$effect(() => { void runId; following++; followStopped = false; void load(); });
	// The page going away ends a follow loop.
	$effect(() => () => { following++; });
	$effect(() => {
		const noteViewer = viewerNote();
		fetch(`${getApiBase()}/config`)
			.then(async (r) => {
				const body: unknown = r.ok ? await r.json() : null;
				managed = bulkManagedOf(r.ok, body);
				// Whose session reads the run: a mandate's sees it without the owner's acts.
				noteViewer(body);
			})
			.catch(() => { managed = null; });
	});

	// Between two sentences of the probe's confirmation.
	const SENTENCE_GAP = ' ';
	const host = $derived(run ? bulkHostOf(run.targetSystem) || null : null);
	// A data-store run's table, and the columns its targets change: the head names both. The columns
	// only once every target is loaded, so a first page never reads as the whole run.
	const table = $derived(run ? bulkTableOf(run) : null);
	// The columns the run writes; where it writes none, the ones its plan could not write, so a run whose
	// every target is refused still says what it was about.
	const columns = $derived.by(() => {
		if (table === null || run === null || targets.length !== run.total) return [];
		const written = bulkChangedColumns(targets);
		return written.length > 0 ? written : bulkRejectedColumns(targets);
	});
	// A reason every target shares stands once over the table, not in each row.
	const sharedInvalid = $derived(run ? bulkSharedInvalid(run, targets) : null);
	const atProbe = $derived(run !== null && bulkAtProbe(run));
	const step = $derived(run ? bulkStep(run) : 'planned');
	const steps = $derived(run ? bulkSteps(run) : BULK_STEPS);
	const undoneText = $derived(run ? bulkUndoneText(run, getLocale(), i18n) : null);
	const undoDroppedNote = $derived(undoDropped !== null && undoDropped.runId === runId
		? bulkUndoDroppedNote(undoDropped.dropped, undoDropped.max, getLocale(), i18n) : null);
	const undoUntilText = $derived(run ? bulkUndoUntilText(run, getLocale(), i18n) : null);
	const provider = $derived(run ? bulkSystemName(run.targetSystem, i18n) : '');
	// What the engine works on while it moves the run on by itself; the page keeps its counts until then.
	// The step cannot change while the page waits: a list read ends in its own halt (`listed`), the
	// judge is fixed at planning, and approved and writing are both the write. An interrupted run
	// that resumes later says so in its own line and gets no working line.
	const workingStep = $derived(run && !run.resumesAt ? bulkWorkingStep(run) : null);
	// A run whose list was not read names that in its title; its head has nothing to count.
	const listUnread = $derived(run !== null ? bulkListUnread(run) : null);
	const workingLine = $derived(run && workingStep !== null ? bulkWorkingLine(workingStep, run) : null);
	// The probe's target as the loaded targets hold it, where they do: its title, and an image's
	// place among its product's images and its product.
	const probeLoaded = $derived(run?.probe ? targets.find((t) => t.key === run!.probe!.key) : undefined);
	const probeLabel = $derived(run?.probe ? bulkTargetLabel(run.targetSystem, { key: run.probe.key, image: probeLoaded?.image, loaded: probeLoaded !== undefined }, i18n, getLocale()) : '');
	const probeTarget = $derived(run?.probe
		? bulkProbeTarget(run.targetSystem, { key: run.probe.key, title: probeLoaded?.title, image: probeLoaded?.image, loaded: probeLoaded !== undefined, found: run.probe.found === true }, i18n, getLocale())
		: null);
	// The probe's admin link: its target is often not among the targets the page shows. An image probe
	// has none.
	const probeName = $derived(run?.probe ? bulkTargetName(run.targetSystem, { key: run.probe.key }) : null);
	// The unmeasured note in English is the engine's own sentence; German is the approved translation.
	// What is written first, the line below it says (`one_first` / `only_one`), not the note.
	// The second sentence of the notice above every button that writes the run's values into a store, or null.
	const shopDataCheck = $derived(run ? bulkShopDataCheckKey(run) : null);
	const unmeasuredNote = $derived(getLocale() === 'de' || !run?.writeFormNote ? t('bulk.approve.unmeasured_note') : run.writeFormNote);
	const unmeasuredConfirmation = $derived(getLocale() === 'de' || !run?.writeFormConfirmation ? t('bulk.approve.unmeasured_confirm') : run.writeFormConfirmation);
	const canUndo = $derived(run !== null && bulkCanUndo(run));
	const startKind = $derived(run ? bulkStartKind(run) : null);
	// The start button's label, from the same source as the button itself: the halt sentence names it.
	const startButton = $derived(run ? bulkStartButtonKey(run, startKind, supersedable !== null) : null);
	// Why the judged start is disabled, as a line under its buttons (U-333); the button points to it.
	// Not while a start is under way: it empties the cost field before the page shows the started run.
	const startHint = $derived(busy ? null : bulkStartHintKey(capInput, startDomainsValid));
	const supportMail = $derived(run ? bulkSupportMailto(run, managed, i18n) : null);
	// Every act on this page is the owner's (the routes refuse a mandate), so its buttons show only
	// once the server said the session is the owner's: a mandate does not see them even while the
	// answer is out. The sentence and the wording for a mandate wait for the server to say so.
	const ownerActs = $derived(isOwnerSession());
	const mandate = $derived(isMandateSession());
	// A sentence that names an owner's act names the owner to a mandate.
	const view = $derived(mandate ? bulkMandateI18n(i18n) : i18n);
	const restartKind = $derived(run ? bulkRestartKind(run) : null);
	const restartHint = $derived(busy || restartKind === null ? null : bulkRestartHintKey(restartKind, capInput));
	const failureMarked = $derived(targets.some(bulkShowsFailure));
	const haltText = $derived(run ? bulkHaltText(run, managed, i18n, failureMarked) : null);
	// A long filter list is folded until the owner shows it all; for this run only (ux U-175).
	let filtersShownFor = $state<string | null>(null);
	const filtersFolded = $derived(run !== null && filtersShownFor !== run.id ? bulkListFilterFolded(run.listFilters) : 0);
	const listFilterText = $derived(run ? bulkListFilterText(run.listFilters, i18n, filtersFolded > 0) : null);
	// Which statuses a store's product list reads: drafts, archived products and gift cards unless a status narrows it.
	const listStatusText = $derived(run ? bulkListStatusText(run.listFilters, i18n) : null);
	const titlesNotFoundText = $derived(run ? bulkTitlesNotFoundText(run.listTitlesNotFound, i18n) : null);
	// A run over products named by title: a product left out for another spelling says so by its title.
	const titledRun = $derived(run?.listFilters?.['title'] !== undefined);
	let filterLine = $state<HTMLParagraphElement | null>(null);
	async function showAllFilters(): Promise<void> {
		if (run === null) return;
		filtersShownFor = run.id;
		// The button is gone: focus moves to the line it opened, not to nowhere.
		await tick();
		filterLine?.focus();
	}
	const resumeKind = $derived(run ? bulkResumeKind(run) : null);
	// An undo's own words where the sentence names writing on: neither its button nor its refusal says "write on".
	const undoWords = (key: string): string => (run?.kind === 'undo' ? `${key}_undo` : key);
	// Writing on asks for the confirmation of an unmeasured form: the run halted for it, or the engine
	// refused writing on without it.
	const resumeConfirm = $derived(run !== null && (bulkResumeNeedsConfirm(run) || resumeConfirmAsked === run.id));
	// Confirming the probe writes on: where the engine asks for the confirmation, the probe block asks
	// for it too, and the one click sends both.
	const probeConfirm = $derived(run !== null && (run.writeFormAsks === true || resumeConfirmAsked === run.id));
	// An undo is asked only where no approval of its chain confirmed the form it writes.
	const undoConfirm = $derived(run !== null && (bulkUndoNeedsConfirm(run) || resumeConfirmAsked === run.id));
	// Writing on was refused for good: only where the page offers writing on at all. A refusal that
	// answers after a load the owner set off can meet a run that halted otherwise meanwhile.
	/** An undo refused because the run it takes back changed since it was planned (`undo_stale`). */
	const staleUndo = $derived(hopelessReason !== null && hopeless?.code === 'undo_stale' && run?.kind === 'undo');
	const resumeHopeless = $derived(hopelessReason !== null && resumeKind !== null && resumeKind !== 'none' && resumeKind !== 'nothing');
	const failureMarkedCount = $derived(targets.filter(bulkShowsFailure).length);
	const resumeText = $derived(run ? bulkResumeText(run, managed, i18n, failureMarkedCount) : null);
	/** The section under a halt that no going on moves has nothing to show: its box is left out
	 *  (`bulkResumeNoneShown`), and no step before, support link or kept line stands in it. Then it
	 *  draws no line of its own under the halt's sentence. */
	const resumeSectionEmpty = $derived(resumeKind === 'none' && !bulkResumeNoneShown(run?.haltKey ?? null)
		&& !(resumeText?.before && !resumeHopeless) && !(supportMail && !resumeHopeless) && !resumeText?.kept);
	const resumeWords = $derived(run ? bulkResumeWords(run, i18n) : null);
	const rolledBack = $derived(run ? bulkRolledBackParts(run, view) : null);
	const sentUnknownText = $derived(run ? bulkSentUnknownText(run, view) : null);
	const sentUnknownParts = $derived(run ? bulkSentUnknownParts(run, view) : null);
	const undoFailedParts = $derived(run ? bulkUndoFailedParts(run, view) : null);
	const conflictsText = $derived(run ? bulkConflictsText(run, i18n) : null);
	const shopify = $derived(bulkIsShopifyHost(host));
	// A field is named by the shop's word where its own address is a WooCommerce product's (or the run's
	// list reads WooCommerce): a row by its target, the probe sentence by the probe, the run's own lists
	// by the list form, or for a run given its targets one by one by the engine's word that all are products.
	// Only on an external run: a workspace or data-store key that looks like a shop's address is just a key.
	const runWoo = $derived(run !== null && bulkIsWooRun(run.targetSystem, run.listForm, undefined, run.wooProductsOnly));
	const probeWoo = $derived(run !== null && bulkIsWooRun(run.targetSystem, run.listForm, run.probe?.key));
	const wooOf = (key: string): boolean => bulkIsWooRun(run?.targetSystem ?? '', run?.listForm, key);
	const approving = $derived(run !== null && run.phase === 'previewed' && run.kind === 'apply');
	/** Where the page reports the verdicts it shows: a judged run's preview, and the run once approved,
	 *  whose verdicts no longer change — the probe and the resume past the first run's size read them. */
	const seenReports = $derived(run !== null && ownerActs && run.kind === 'apply' && (run.phase === 'previewed' || run.phase === 'approved' || run.phase === 'writing'));
	type TranslationMarks = ReturnType<typeof bulkTranslationMarks>;
	/** Whether a row shows a translation beside its original: its values have labels of their own, so the
	 *  column's head names nothing for the eye. A row of the same run without an original (one refused)
	 *  then says „before → after“ itself, on a wide screen too. */
	const translated = $derived(targets.some((x) => x.originals !== undefined));
	// An undo the owner approves lists its targets as a write does (U-466): each product and the value
	// it gets back. The entries it deletes are listed apart, in the box under the approval, so its table
	// leaves them out.
	const undoApproving = $derived(run !== null && run.phase === 'previewed' && run.kind === 'undo');
	const listed = $derived(undoApproving ? targets.filter((x) => x.change !== 'delete') : targets);
	// A target is taken out of a write, and out of an undo, except of the undo of an atomic run: that
	// restores all of its targets or none (the ledger refuses it, `atomic_undo`). An undo refused as
	// stale runs no more, so taking a target out of it changes nothing: neither the button nor the
	// sentence that invites to it.
	const takesOut = $derived(approving || (undoApproving && run !== null && !run.atomic && !staleUndo));
	// The owner took out one of the targets that get a value back: the undo's sentence says so once
	// nothing but its deletes is left.
	const undoTookOut = $derived(undoApproving && listed.some((x) => x.deselected));
	// The note on titles no product holds, the reason every target shares over the table, or each
	// target left out, asks to plan again itself: the line above the targets does not as well (U-685).
	// Nor does it where a new plan would meet the same causes again.
	const skipped = $derived(run && approving ? bulkSkippedHead(run, shopify, view, titlesNotFoundText !== null || sharedInvalid !== null || bulkRowsAdvise(run, targets, shopify, titledRun), sharedInvalid !== null, bulkReplanIdle(run, targets)) : { text: null, nothing: false });
	// Counted over the loaded targets: a preview the owner approves is loaded whole.
	const seoEntity = $derived(approving ? bulkSeoEntityCount(targets) : 0);
	// Same: a preview the owner approves is loaded whole, so every target that shares a value is here.
	// A judged run whose rule this viewer is not sent cannot tell a field of fixed choices from a text,
	// so it marks nothing rather than every common choice.
	const sameValueJudged = $derived((run?.judge ?? null) !== null);
	const sameValue = $derived(approving && !(sameValueJudged && (run?.judgeRule ?? null) === null)
		? bulkSameValueOthers(targets, { judged: sameValueJudged, choiceFields: bulkChoiceFields(run?.judgeRule ?? null) })
		: new Map<number, number>());
	// The table on one run line's verdicts alone (U-417), for this run only; the line above the table says so.
	let spreadShown = $state<{ run: string; kind: BulkMarkerKind } | null>(null);
	const spreadKind = $derived(approving && run !== null && spreadShown?.run === run.id ? spreadShown.kind : null);
	const spreadSeqs = $derived(bulkOutlierSpreadSeqs(approving ? run?.judgeOutliers : null, spreadKind));
	// An unchanged target that left a field unwritten for a reason of its own stands with the changes,
	// so the owner sees why lynox wrote nothing there (U-785).
	const unfolded = $derived(showUnchanged ? listed : listed.filter(bulkShownAsChange));
	// Only the targets that state a number nothing the run read carries (U-532), for this run only.
	let unsourcedOnlyFor = $state<string | null>(null);
	const unsourcedOnly = $derived(approving && run !== null && unsourcedOnlyFor === run.id);
	const spreadTargets = $derived(spreadSeqs === null ? unfolded : unfolded.filter((x) => spreadSeqs.has(x.seq)));
	// Only the targets the judge gave no new value because the data were not enough (U-543), for this run only.
	let noDataOnlyFor = $state<string | null>(null);
	const noDataOnly = $derived(approving && run !== null && noDataOnlyFor === run.id);
	// The chat for a target without enough data, one the owner took out, or one with claims without a source (U-543): a fresh chat that carries only a reference
	// to the target and a fixed line; the server loads the target and frames its data.
	function discussInChat(target: BulkTarget): void {
		if (run === null) return;
		newChat();
		void sendMessage(t('bulk.discuss.prompt'), undefined, undefined, { context: { kind: 'bulk-target', runId: run.id, seq: target.seq }, reference: bulkDiscussName(run.targetSystem, target, i18n, getLocale()) });
		void goto('/app');
	}
	// The two filters exclude each other: a target without enough data holds no new claim to be unsourced.
	const shownTargets = $derived(noDataOnly ? spreadTargets.filter((x) => bulkNoDataMissing(x) !== null)
		: unsourcedOnly ? spreadTargets.filter((x) => (x.unsourcedCount ?? 0) > 0) : spreadTargets);
	function toggleSpread(kind: BulkMarkerKind): void {
		if (run === null) return;
		spreadShown = spreadKind === kind ? null : { run: run.id, kind };
	}
	// The buttons of the box by line: showing all from over the table removes that line, so the focus goes
	// back to the button of the same kind in the box.
	let spreadButtons = $state<(HTMLButtonElement | null)[]>([]);
	// Showing all from the approval: the focus stays at the approval, where the owner is; while its button
	// cannot be pressed, it goes to the button of that kind in the box.
	let approveButton = $state<HTMLButtonElement | null>(null);
	async function showAllAtApproval(): Promise<void> {
		const kind = spreadKind;
		spreadShown = null;
		await tick();
		if (approveButton !== null && !approveButton.disabled) { approveButton.focus(); return; }
		const i = (run?.judgeOutliers?.spread ?? []).findIndex((x) => x.kind === kind);
		if (i >= 0) spreadButtons[i]?.focus();
	}
	async function showAllFromTable(): Promise<void> {
		const kind = spreadKind;
		spreadShown = null;
		await tick();
		const i = (run?.judgeOutliers?.spread ?? []).findIndex((x) => x.kind === kind);
		if (i >= 0) spreadButtons[i]?.focus();
	}
	// The unchanged targets the run holds, as its counts say, while only the changed ones are loaded.
	// The route's changed page holds those as well: they are not folded (an unchanged target is never taken out).
	const foldedUnchanged = $derived(changedOnly && run !== null ? Math.max(0, run.changes.unchanged - (run.heads?.noNewValue ?? 0)) : listed.length - unfolded.length);
	async function showUnchangedTargets(): Promise<void> {
		// Unfolded only once they are on the page: a load that failed or was overtaken leaves the fold.
		if (changedOnly && !(await showMore())) return;
		showUnchanged = true;
	}
	const writes = (x: BulkTarget): boolean => x.change === 'update' || x.change === 'create' || x.change === 'delete';
	// The sentence under a field not checked for hidden characters: the way out only where the owner
	// can take the target out on this page (U-294).
	const uncheckedNoteKey = (x: BulkTarget): string =>
		takesOut && ownerActs && writes(x) && !x.deselected ? 'bulk.unchecked.field_take_out' : 'bulk.unchecked.field';
	// Hidden characters a target adds where text may carry one: the legend over the list
	// once any shown target is marked, and the count wherever the run is approved or confirmed.
	// A value taken back no longer holds what the legend says will be written (U-218): its mark
	// turns grey with it, and it calls for no legend.
	const hiddenMarked = $derived(run !== null && shownTargets.some((x) => (x.hiddenAdds?.length ?? 0) > 0 && !bulkAfterTakenBack(run!, x)));
	const hiddenCount = $derived(run ? bulkHiddenCountText(run.hiddenAddsTargets, shopify, view) : null);
	// Numbers a target states that nothing the run read carries (U-532): the legend under the list once
	// a shown, not taken back target is marked; the sentence wherever the run is approved.
	// Not for a target taken out of the write: nothing of it is approved.
	// A target past the most claims carries no marks (U-638 N4): it does not bring up the legend.
	const unsourcedMarked = $derived(approving && run !== null && shownTargets.some((x) => (x.unsourcedCount ?? 0) > 0 && x.unsourcedOver !== true && !bulkAfterTakenBack(run!, x) && x.deselected !== true));
	// The counted targets past the most claims, among those loaded: none of them carries a mark.
	const unsourcedOverTargets = $derived(targets.filter((x) => x.unsourcedOver === true && x.deselected !== true && (x.unsourcedCount ?? 0) > 0 && (x.change === 'update' || x.change === 'create')).length);
	const unsourcedCount = $derived(run && approving ? bulkUnsourcedCountText(run.unsourced, view, unsourcedOverTargets) : null);
	// The marks, their chip and their legend only while the run waits for its approval: they say what
	// to check before approving, and an undo writes back what the run read (U-638).
	// Past the most claims a list shows, the sentence stands for the list and the marks alike: a mark
	// that stops at the hundredth place would make the places after it look sourced (U-638 N4).
	const shownUnsourcedOf = (target: BulkTarget, field: string): [number, number][] => (approving && target.unsourcedOver !== true ? bulkUnsourcedOf(target, field) : []);
	const shownUnsourcedWordsOf = (target: BulkTarget, field: string): [number, number][] => (approving && target.unsourcedOver !== true ? bulkUnsourcedWordsOf(target, field) : []);
	// The refusal under the button row reads the count as it now is; once every marked target was on
	// screen it has nothing left to say.
	const unsourcedRefusalLive = $derived(run?.unsourced && run.unsourced.targets > 0 && (run.unsourced.seen ?? 0) < run.unsourced.targets ? bulkUnsourcedRefusedText(run.unsourced, view) : null);
	const unsourcedSeen = $derived(run && approving ? bulkUnsourcedSeenText(run.unsourced, view) : null);
	const noDataCount = $derived(run && approving ? bulkNoDataCountText(run.judge?.noData ?? 0, run.judge?.judged ?? 0, view) : null);
	const unsourcedMany = $derived(run && approving ? bulkUnsourcedManyText(run.unsourced, view) : null);
	// Every marked target out at once, where the owner takes targets out on this page (U-638).
	const unsourcedDeselect = $derived(run && approving && takesOut && ownerActs ? bulkUnsourcedDeselectText(run.unsourced, view) : null);
	const uncheckedCount = $derived(run ? bulkUncheckedCountText(run.hiddenUncheckedTargets, shopify, view) : null);
	// A judged run's verdicts that differ from the rest of it: listed first, each with its reasons, and
	// a line over the list that says this is a reading order, not a check (U-387).
	const outliers = $derived(approving ? run?.judgeOutliers ?? null : null);
	// The sample the approval waits for, and a probe's continuation past it: the engine serves it
	// only to the owner and only while the run can be approved or written on.
	const sample = $derived(run !== null && run.kind === 'apply' && (run.phase === 'previewed' || run.phase === 'approved' || run.phase === 'writing') ? run.judgeSample ?? null : null);
	const sampleSeqs = $derived(new Set(sample?.seqs ?? []));
	const sampleOpen = $derived(bulkSampleOpen(sample));
	// The verdicts the approval waits for first (marked ones first among them), then the rest.
	// Read in this order (U-638): the sample, then the targets marked for claims without a source, then the rest.
	const orderedTargets = $derived(bulkSampleOrder(approving ? bulkUnsourcedOrder(bulkOutlierOrder(shownTargets, outliers)) : bulkOutlierOrder(shownTargets, outliers), sample));
	// Cut once per load, over every target in the order of the plan: read from what the owner's acts
	// change, each click and each seen report would read every text anew, and marks would move between rows.
	const previousValues = $derived(bulkPreviousValues(loadedTargets, view));
	const outlierReasons = $derived(bulkOutlierReasonMap(outliers));
	// While a sample is due the line over the list names it; otherwise the line on the marks alone.
	const sampleLead = $derived(run !== null ? bulkSampleLeadText(sample, outliers, run.phase, view) : null);
	const outlierCount = $derived(sampleLead ?? bulkOutlierCountText(outliers, view));
	// Where the sample ends: the first row after it, and how many verdicts follow.
	const sampleRest = $derived(sample !== null && sample.total > 0 ? bulkSampleRestText((run?.judgeSeen?.judged ?? 0) - sample.total, view) : null);
	// A resume past the approval (to a higher cap) needs the sample seen, as the engine holds it.
	const resumeSample = $derived(resumeKind === 'max' && sample !== null && sample.total > 0);
	const firstAfterSample = $derived(sampleRest === null ? null : orderedTargets.find((x) => !sampleSeqs.has(x.seq))?.seq ?? null);
	// An approval draws its rows as they come near the screen: drawn all at once, a run whose originals
	// carry many marks kept the button out of reach for half a minute. The first rows are drawn at once,
	// the others stand as a name, their fields and a grey bar until they come near or the browser's find
	// lands in their values. A row drawn once stays drawn for this page, so the count of rows not shown
	// only falls. A row not drawn carries no seen mark: it never counts as on screen.
	const DRAWN_FIRST = 20;
	const DRAWN_PER_FRAME = 8;
	let drawTick = $state(0);
	const everDrawn = new Set<number>();
	let drawnFor: string | null = null;
	const drawQueue = new Set<number>();
	let drawFrame: number | null = null;
	let drawObserver: IntersectionObserver | null = null;
	const drawnSeqs = $derived.by(() => {
		void drawTick;
		const id = run?.id ?? null;
		if (drawnFor !== id) { drawnFor = id; everDrawn.clear(); drawQueue.clear(); }
		const all = !approving || typeof IntersectionObserver === 'undefined';
		orderedTargets.forEach((x, i) => { if (all || i < DRAWN_FIRST) everDrawn.add(x.seq); });
		return new Set(everDrawn);
	});
	// Of the targets the approval lists, those this page has not drawn yet; the line over the button says so.
	const notShown = $derived(approving ? unfolded.reduce((n, x) => n + (drawnSeqs.has(x.seq) ? 0 : 1), 0) : 0);
	function onRowsNear(entries: IntersectionObserverEntry[]): void {
		for (const e of entries) {
			const seq = Number((e.target as HTMLElement).dataset['seq']);
			if (!Number.isSafeInteger(seq)) continue;
			if (e.isIntersecting && e.target.isConnected) drawQueue.add(seq); else drawQueue.delete(seq);
		}
		drawSoon();
	}
	function drawSoon(): void {
		if (drawFrame === null && drawQueue.size > 0) drawFrame = requestAnimationFrame(drawStep);
	}
	// A few rows a frame: the rows near the screen grow as they are drawn and push the others away.
	function drawStep(): void {
		drawFrame = null;
		let n = 0;
		for (const seq of drawQueue) {
			if (n++ >= DRAWN_PER_FRAME) break;
			drawQueue.delete(seq);
			everDrawn.add(seq);
		}
		drawTick++;
		drawSoon();
	}
	/** The nearest box above `node` that scrolls it up and down, or null where the page itself scrolls. A box
	 *  that only scrolls sideways (the table's own) reads as scrolling in both axes, so it must also overflow. */
	function scrollingAncestor(node: HTMLElement): Element | null {
		for (let el = node.parentElement; el !== null; el = el.parentElement) {
			const y = getComputedStyle(el).overflowY;
			if ((y === 'auto' || y === 'scroll' || y === 'overlay') && el.scrollHeight > el.clientHeight) return el;
		}
		return null;
	}
	/** Watch a row not drawn yet for coming near the screen. The margin widens the root's box only: a box that
	 *  scrolls the rows clips them to itself, so it is the root, or the rows below it would never come near. */
	function drawWhenNear(node: HTMLElement): { destroy(): void } {
		if (typeof IntersectionObserver === 'undefined') return { destroy() {} };
		drawObserver ??= new IntersectionObserver(onRowsNear, { root: scrollingAncestor(node), rootMargin: '100% 0px 100% 0px' });
		drawObserver.observe(node);
		// A row taken off the page while it waited (a filter, another run) is not drawn by a later frame.
		return { destroy() { drawObserver?.unobserve(node); drawQueue.delete(Number(node.dataset['seq'])); } };
	}
	/** Draw a row not drawn yet once the browser's find lands in its hidden values. */
	function drawWhenFound(node: HTMLElement): { destroy(): void } {
		const found = (): void => {
			const seq = Number(node.dataset['seq']);
			if (!Number.isSafeInteger(seq)) return;
			everDrawn.add(seq);
			drawTick++;
		};
		node.addEventListener('beforematch', found);
		return { destroy() { node.removeEventListener('beforematch', found); } };
	}
	$effect(() => () => {
		if (drawFrame !== null) cancelAnimationFrame(drawFrame);
		drawObserver?.disconnect();
	});
	const outlierSpread = $derived(bulkOutlierSpreadParts(outliers, view));
	const outlierSpreadClosing = $derived(bulkOutlierSpreadClosing(outliers, view));
	// Every host behind a line that only counts some, on a click (U-580): which run and kinds are open.
	let spreadAllOpen = $state<{ run: string; kinds: BulkMarkerKind[] } | null>(null);
	const spreadAllKinds = $derived(run !== null && spreadAllOpen?.run === run.id ? spreadAllOpen.kinds : []);
	// The pages of hosts fetched since, by `kind:group`, for this run and the result the view holds.
	let spreadPages = $state<{ run: string; digest: string; pages: Record<string, BulkSpreadPage> } | null>(null);
	const spreadFetched = $derived(run !== null && outliers?.digest !== undefined && spreadPages?.run === run.id && spreadPages.digest === outliers.digest ? spreadPages.pages : {});
	const outlierSpreadAll = $derived(bulkOutlierSpreadAll(outliers, view, spreadAllKinds, spreadFetched));
	function toggleSpreadAll(kind: BulkMarkerKind): void {
		if (run === null) return;
		const open = spreadAllKinds.includes(kind);
		spreadAllOpen = { run: run.id, kinds: open ? spreadAllKinds.filter((k) => k !== kind) : [...spreadAllKinds, kind] };
	}
	// The next hosts of a group, a page at a time. A page bound to another result than the one shown is
	// dropped, and the run is loaded again: the engine serves pages of the result the view holds only.
	let spreadFetching = $state(false);
	async function showSpreadRest(kind: BulkMarkerKind, group: BulkSpreadGroup, offset: number): Promise<void> {
		const digest = outliers?.digest;
		if (run === null || digest === undefined || spreadFetching) return;
		const id = run.id;
		spreadFetching = true;
		try {
			const r = await json<{ digest?: string; offset?: unknown; hosts?: unknown; counts?: unknown }>(`/bulk/runs/${encodeURIComponent(id)}/spread-hosts?kind=${kind}&group=${group}&offset=${String(offset)}&limit=${String(BULK_SPREAD_ALL_FIRST)}&digest=${encodeURIComponent(digest)}`);
			const hosts = r.body.hosts;
			const counts = r.body.counts;
			if (run?.id !== id || outliers?.digest !== digest) return;
			if (!r.ok || r.body.digest !== digest || r.body.offset !== offset || !Array.isArray(hosts) || !Array.isArray(counts) || hosts.length !== counts.length
				|| !hosts.every((h) => typeof h === 'string') || !counts.every((n) => typeof n === 'number')) {
				if (r.status === 409 || (r.ok && r.body.digest !== digest)) await load({ quiet: true });
				return;
			}
			const held = spreadPages?.run === id && spreadPages.digest === digest ? spreadPages.pages : {};
			const key = `${kind}:${group}`;
			const before = held[key] ?? { hosts: [], counts: [] };
			spreadPages = { run: id, digest, pages: { ...held, [key]: { hosts: [...before.hosts, ...(hosts as string[])], counts: [...before.counts, ...(counts as number[])] } } };
		} catch {
			// The network failed: the list stays as it is, and the button can be clicked again.
		} finally {
			spreadFetching = false;
		}
	}
	// The rows the table shows, not the server's count: the line over the table says what is in it.
	const spreadCount = $derived(spreadSeqs === null ? 0 : shownTargets.length);

	// A target an undo took back reads grey as a whole row: its value and every mark beside it
	// are a record now, not what the run holds.
	const chipTone = (r: BulkRunDetailData, x: BulkTarget, tone: string): string =>
		bulkAfterTakenBack(r, x) ? 'bg-bg-muted text-text-subtle' : tone;

	const btn = 'rounded-[var(--radius-sm)] px-3 py-1.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed';
	const btnPrimary = `${btn} bg-accent text-accent-fg hover:opacity-90`;
	const btnPlain = `${btn} border border-border hover:bg-bg-muted`;
	const inputClass = 'w-24 rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1 text-sm';
</script>

<!-- Taking the run back: offered on its own, and beside writing on a run that halted. -->
{#snippet shopDataNotice(id: string)}
	{#if shopDataCheck !== null}
		<!-- Directly above each button that writes the run's values into the store (approve, write on past the
		     probe, write on after a halt): they become public, can hold text from orders or customers, and stay
		     after disconnecting. -->
		<div {id} class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2 space-y-1" data-bulk-shop-data-notice>
			<p>{t('bulk.shop_data.public')}</p>
			<p>{t(shopDataCheck)}</p>
			<p>{t('bulk.shop_data.disconnect')}</p>
		</div>
	{/if}
{/snippet}

{#snippet filterLineOf(text: string)}
	<p class="text-sm" tabindex="-1" bind:this={filterLine}>{filtersFolded > 0 ? `${text} ` : text}{#if filtersFolded > 0}<button type="button" class="underline text-accent hover:opacity-80" onclick={() => showAllFilters()}>{tf('bulk.list.showAll', { n: String(filtersFolded) })}</button>{/if}</p>
{/snippet}

<!-- Under an undo offer: until when it holds, or, where idle runs cannot be emptied for want of a
     vault key, that sentence in its place. -->
{#snippet undoLimit()}
	{#if run?.retentionBlocked === 'no_vault_key'}
		<p class="text-sm text-text-muted" data-testid="bulk-retention-blocked">{t('bulk.retention.no_vault_key')}</p>
	{:else if undoUntilText}
		<p class="text-sm text-text-muted" data-testid="bulk-undo-until">{undoUntilText}</p>
	{/if}
{/snippet}

{#snippet undoOffer()}
	<div class="space-y-3 border-t border-border pt-4">
		<h2 class="text-sm font-medium">{t('bulk.undo.title')}</h2>
		<p class="text-sm" data-testid="bulk-undo-explain">{bulkUndoExplainText(run!, i18n)}</p>
		{@render undoLimit()}
		<button type="button" class={btnPlain} disabled={busy} onclick={planUndo}>{t('bulk.undo.prepare')}</button>
	</div>
{/snippet}

<!-- A field's name (U-333): the host's readable name where lynox has one, as its own word; else the
     name the planner set, in a value box, so it does not read as a word of lynox's. -->
<!-- A field name's box moves to the next line as a whole, and breaks between its parts, after a
     dot or an underscore (U-341, U-387); a hyphen stays with the character after it (`HyphenGlue`),
     so no line ends after one. Each part is a box of its own, as in `WholeValue` (U-558): whole
     while it fits on a line; only a part longer than the whole line breaks inside (U-597), so a
     column is at least as wide as a name's longest part up to BULK_FIELD_PART_WHOLE_MAX columns.
     A longer part breaks where its line ends, so it never pushes the table past the screen. What follows the name (`after`, its colon) stands
     beside the box's last line in one flex row, so a line never starts with it and the box shrinks
     to leave it room (U-412). The box reads left to right whatever letter the name starts with:
     its parts are boxes of their own, which carry no direction, so a name led by a right-to-left
     letter would otherwise show its parts in reverse (as `MarkedValue`). Inside each part the
     characters stand in storage order too, digits and hyphens beside right-to-left letters included:
     a name is what the engine compares, so that is the order shown (U-610). Every hidden character in
     the name is shown, also one running text keeps between letters: a name is not running text. -->
{#snippet fieldName(field: string, after: string = '', woo: boolean = runWoo)}{@const key = bulkFieldLabelKey(host, field, woo)}{@const meta = bulkMetafieldName(host, field)}{#if key !== null}{t(key)}{after}{:else}{@const parts = bulkFieldNameParts(meta ?? field, bulkVisibleName)}{@const metaWord = meta === null ? '' : `${t('bulk.field.shopify.metafield')} `}{metaWord}<span class="inline-flex max-w-full items-baseline-last"><bdi dir="ltr" class="min-w-0 rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono text-text [unicode-bidi:isolate-override]" data-testid="bulk-field-own-name">{#each parts as part, i (i)}{#if i > 0}<wbr />{/if}<span class="inline-block max-w-full {bulkFieldPartWhole(part) ? '[overflow-wrap:break-word]' : '[overflow-wrap:anywhere]'} [unicode-bidi:isolate-override] [direction:ltr]"><HyphenGlue text={part} /></span>{/each}</bdi>{after}</span>{/if}{/snippet}
{#snippet fieldNames(fields: readonly string[], woo: boolean = runWoo)}{#each fields as f, i (i)}{i > 0 ? ', ' : ''}{@render fieldName(f, '', woo)}{/each}{/snippet}
<!-- The host the planner set, boxed as code wherever it stands among the page's words. -->
{#snippet hostBox()}<BulkHost value={host ?? ''} />{/snippet}
<!-- A data-store run's table by its boxed name, where a host would stand. -->
{#snippet tableBox()}{t('bulk.system.table')} <BulkHost value={table ?? ''} testid="bulk-table" />{/snippet}
<!-- A deleted plan's words with its host boxed; the punctuation after the box is one group with it,
     so it never starts a line of its own. The box may shrink to leave the mark its room, so a host
     longer than the line wraps inside its box and the mark stands after its last line. -->
{#snippet droppedParts(parts: BulkUndoDroppedPart[])}{#each parts as part, i (i)}{#if 'host' in part}<span class="inline-flex items-end max-w-full [&>code]:min-w-0" data-testid="bulk-undo-dropped-host-group"><BulkHost value={part.host} testid="bulk-undo-dropped-host" />{part.after}</span>{:else}{part.text}{/if}{/each}{/snippet}
<!-- A text of the page that names the host among its words: the host boxed wherever it stands. -->
{#snippet hostText(text: string)}{#each bulkHostSplit(text, host) as part, i (i)}{#if 'slot' in part}{@render hostBox()}{:else}{part.text}{/if}{/each}{/snippet}
<!-- The working line keeps its closing mark on the box's last line: box and mark do not break apart, the box leaves room for the mark, and inside the box the host wraps as everywhere else. -->
{#snippet hostTextGlued(text: string)}{#each bulkHostGlued(text, host) as part, i (i)}{#if 'slot' in part}{#if part.tail !== ''}<span class="whitespace-nowrap" data-testid="bulk-host-glued"><span class="inline-block max-w-[calc(100%-2ch)] whitespace-normal">{@render hostBox()}</span>{`\u00a0${part.tail}`}</span>{:else}{@render hostBox()}{/if}{:else}{part.text}{/if}{/each}{/snippet}
{#snippet ruleOrigin(step: 'start' | 'restart' | 'approve')}{#if run?.ruleFromArtifact}{@const title = bulkArtifactTitle(run.ruleFromArtifact.title)}<p class="text-sm text-text-muted mt-1" data-testid="bulk-rule-from-artifact"><MarkedLine text={title !== null ? tf(bulkRuleFromArtifactKey(step, true), { title: shownValue(title) }) : t(bulkRuleFromArtifactKey(step, false))} mono={false} /></p>{:else}<p class="text-sm text-text-muted mt-1" data-testid="bulk-rule-drafted">{t(`bulk.${step}.rule_drafted`)}</p>{/if}{/snippet}
{#snippet sentence(parts: BulkSentencePart[], fields: readonly string[], woo: boolean = runWoo)}{#each parts as part, i (i)}{#if 'slot' in part}{@render fieldNames(fields, woo)}{:else}{part.text}{/if}{/each}{/snippet}
<!-- The way on after an undo refused as stale: the page of the run it takes back. -->
<!-- Of a judged run's verdict rows, how many came on screen, and the owner's confirmation of having looked
     through them; until an earlier judged run on this host and form was confirmed, the run goes to at
     most the first run's size. -->
{#snippet judgeSeenLine()}{#if run?.judgeSeen}<p class="text-sm" data-testid="bulk-judge-seen">{run.judgeSeen.judged === 1 ? tf('bulk.approve.seen_single', { n: String(run.judgeSeen.seen) }) : tf('bulk.approve.seen', { n: String(run.judgeSeen.seen), m: String(run.judgeSeen.judged) })}{#if run.judgeSeen.capped}{SENTENCE_GAP}{tf('bulk.approve.first_run', { max: String(run.judgeSeen.firstRunMax) })}{SENTENCE_GAP}{tf(run.judgeSeen.counts === true ? 'bulk.approve.first_run_written' : 'bulk.approve.first_run_approve', { max: String(run.judgeSeen.firstRunMax) })}{/if}</p>
{#if ownerActs && run.kind === 'apply' && run.judgeSeen.judged > 0}{#if seenConfirmed(run) || (run.judgeSeen.confirmable === true && run.judgeSeen.seen >= run.judgeSeen.judged)}{#key run.id}<label class="flex gap-2 items-start text-sm" data-testid="bulk-seen-confirm"><input type="checkbox" class="mt-1" checked={seenConfirmed(run)} disabled={seenConfirmed(run) || seenConfirming === run.id} onchange={(e) => void confirmSeen(e.currentTarget)} /><span>{t('bulk.approve.seen_confirm')}</span></label>{/key}{:else if run.judgeSeen.confirmable === true && seenReports}<p class="text-sm text-text-subtle" data-testid="bulk-seen-confirm-pending">{t('bulk.approve.seen_confirm_pending')}</p>{/if}{/if}{#if seenConfirmNote !== null && seenConfirmNote.id === run.id && seenConfirmNote.key === 'failed'}<p class="text-sm" data-testid="bulk-seen-confirm-note">{t('bulk.approve.seen_confirm_failed')}</p>{/if}{/if}{/snippet}
{#snippet staleSource()}{#if staleUndo && run?.sourceRunId}<p class="text-sm"><button type="button" class={btnPlain} data-testid="bulk-stale-source" onclick={() => onOpen(run!.sourceRunId!)}>{t('bulk.undo.open_source')}</button></p>{/if}{/snippet}
<!-- The probe's target in its sentence (U-550): the store's name in the value box, wrapping only at its
     spaces, and a WooCommerce product's id after it, kept on the box's line; a variation's label the same
     way, with the variation's and its product's id after it (the box holds the store's text alone); without
     a name „Produkt <Zahl>“ for a Shopify product, else the address in the value box. Of a variation's ids
     only the first word stays on the box's line, the rest wraps: glued whole, they left the box a few
     letters wide on a phone. The box never gets narrower than its floor, whatever follows it. -->
{#snippet probeTargetText(bound: boolean)}{#if probeTarget !== null}{#if probeTarget.kind === 'name'}{@const after = bulkProbeNameAfterParts(probeTarget, i18n)}{@const room = bulkProbeNameRoom(after?.glued ?? null, bound && (after === null || after.rest === ''), probeTarget.language ?? null)}<span class={after !== null || bound ? 'whitespace-nowrap' : ''}><bdi data-foreign-value class="{BULK_HOST_BOX} inline-block whitespace-normal max-w-full" style:max-width={room} style:min-width={bulkProbeNameFloor(probeTarget.name)} data-testid="bulk-probe-name">{#each bulkNameWords(probeTarget.name) as piece, i (i)}{@const word = piece.trimEnd()}{#if word !== ''}<span class="inline-block max-w-full break-all">{word}</span>{/if}{piece.slice(word.length)}{/each}</bdi>{#if after !== null}&nbsp;{#if after.rest === ''}<span data-testid="bulk-probe-id">{after.glued}</span>{:else}<span data-testid="bulk-probe-id">{after.glued}<span class="whitespace-normal" data-testid="bulk-probe-id-rest">{after.rest}</span></span>{/if}{/if}</span>{probeTarget.language !== undefined ? ' ' : ''}{#if probeTarget.language !== undefined}<span class="whitespace-nowrap" data-testid="bulk-probe-language">·&nbsp;{probeTarget.language}</span>{/if}{probeTarget.place !== undefined ? ' ' : ''}{#if probeTarget.place !== undefined}<span data-testid="bulk-probe-image">·&nbsp;{probeTarget.place}</span>{/if}{:else if probeTarget.kind === 'product'}{probeTarget.text}{:else}<BulkHost value={probeTarget.key} testid="bulk-probe-key" {bound} ordered />{/if}{/if}{/snippet}
<!-- A sentence of the page split at its placeholders: the host boxed, the target's name and the field
     names as the page shows them. Text the page did not write (a target's key) is never searched for
     the host, so it cannot get a box that vouches for part of another name. -->
<!-- A value in a sentence, bound to the punctuation after it when there is any (U-550 N1). -->
{#snippet slotValue(slot: string, fields: readonly string[], bound: boolean, woo: boolean)}{#if slot === 'target'}{@render probeTargetText(bound)}{:else if slot === 'field'}{@render fieldNames(fields, woo)}{:else if host !== null}<BulkHost value={host} {bound} />{:else}{provider}{/if}{/snippet}
{#snippet placed(key: string, fields: readonly string[] = [], woo: boolean = runWoo)}{#each bulkBindAfter(bulkTemplateParts(t(key), ['provider', 'host', 'target', 'field'], {}), ['provider', 'host', 'target']) as part, i (i)}{#if 'text' in part}{part.text}{:else if part.after !== ''}<span class="whitespace-nowrap" data-testid="bulk-bound">{@render slotValue(part.slot, fields, true, woo)}{part.after}</span>{:else}{@render slotValue(part.slot, fields, false, woo)}{/if}{/each}{/snippet}

<!-- A target's new value with a mark behind each hidden character it adds where text may carry
     one: the word in the text, the kind and code point only in the label. In grey where it is not one
     of `added`, the characters the engine counted more of than before: it is kept, only moved, or
     was not checked, which its own note then says. -->
{#snippet markedValue(text: string, codePoints: number[], html: boolean, takenBack = false, added: number[] = codePoints)}
	{@render segments(bulkHiddenSegments(text, codePoints, view, html), takenBack, added)}
{/snippet}
{#snippet segments(parts: BulkValueSegment[], takenBack: boolean, added: number[])}
	{#each parts as part, i (i)}{#if 'mark' in part}<span class="mx-0.5 inline-block rounded-full px-1.5 text-[11px] {takenBack || !part.codePoints.some((cp) => added.includes(cp)) ? 'bg-bg-muted text-text-subtle' : 'bg-warning/15 border border-warning/40 text-warning'}" title={part.label} aria-label={part.label} data-testid="bulk-hidden-mark">{part.mark}</span>{:else}{part.text}{/if}{/each}
{/snippet}

<!-- A target's new value with each number or measure nothing the run read carries marked in place
     (U-532): its own mark, not the one of hidden characters, with the words for a screen reader
     behind it; a hidden character inside or beside it is still marked as such. A claim word gets a
     lighter mark, a dotted line alone (U-638): it is wrong more often than a number. -->
{#snippet claimedValue(text: string, spans: [number, number][], codePoints: number[], html: boolean, takenBack = false, words: [number, number][] = [], added: number[] = codePoints)}
	{#each bulkClaimPieces(text, spans, words) as piece, j (j)}{#if piece.unsourced}<span class="{piece.word ? 'underline decoration-dotted decoration-2' : 'whitespace-nowrap rounded-[var(--radius-sm)] px-0.5 underline decoration-solid'} underline-offset-2 {takenBack ? 'decoration-text-subtle' : piece.word ? 'decoration-warning' : 'bg-warning/15 decoration-warning'}" title={view.t(bulkUnsourcedLegendKey(run?.unsourced))} data-testid="bulk-unsourced-mark">{@render markedValue(piece.text, codePoints, html, takenBack, added)}<span class="sr-only">{t('bulk.unsourced.mark')}</span></span>{:else}{@render markedValue(piece.text, codePoints, html, takenBack, added)}{/if}{/each}
{/snippet}
<!-- One field's value before and after the write, as the preview, a run's page and a translation show
     it. A translation's previous value comes in the pieces its marks cut it into (`parts`), all grey;
     `marks`: those of its new value. -->
{#snippet beforeText(v: unknown, parts: BulkValueSegment[] | undefined)}{#if parts}{@render segments(parts, true, [])}{:else}{bulkValueText(v)}{/if}{/snippet}
{#snippet valueBefore(r: BulkRunDetailData, target: BulkTarget, f: { field: string; before: unknown }, parts?: BulkValueSegment[])}{#if target.undone === true}<span class="sr-only select-none" data-testid="bulk-before-label">{`${t('bulk.undone.sr_in_place')} `}</span>{/if}{#if bulkValueText(f.before) === ''}<span class="text-text-subtle">{t('bulk.preview.empty_value')}</span>{:else if bulkAfterTakenBack(r, target)}<span class="text-text" data-testid="bulk-before"><bdi>{@render beforeText(f.before, parts)}</bdi></span>{:else}<del class="text-danger no-underline bg-danger/10 dark:bg-danger/20 rounded-[var(--radius-sm)] px-0.5" data-testid="bulk-before"><bdi>{@render beforeText(f.before, parts)}</bdi></del>{/if}{/snippet}
{#snippet valueAfter(r: BulkRunDetailData, target: BulkTarget, f: { field: string; after: unknown }, marks?: TranslationMarks)}{@const added = bulkHiddenAddsOf(target, f.field)}{@const shown = marks ?? { codePoints: added, html: bulkHiddenHtml(target, f.field) }}{#if target.undone === true}<span class="sr-only select-none" data-testid="bulk-after-label">{`${t('bulk.undone.sr_taken_back')} `}</span>{/if}<svelte:element this={bulkAfterTakenBack(r, target) ? 'span' : 'ins'} class="{bulkAfterTakenBack(r, target) ? 'text-text-subtle' : 'text-success'} no-underline" data-testid="bulk-after"><bdi>{#if shownUnsourcedOf(target, f.field).length > 0}{@render claimedValue(bulkRawText(f.after), shownUnsourcedOf(target, f.field), shown.codePoints, shown.html, bulkAfterTakenBack(r, target), shownUnsourcedWordsOf(target, f.field), added)}{:else if shown.codePoints.length > 0}{@render markedValue(bulkRawText(f.after), shown.codePoints, shown.html, bulkAfterTakenBack(r, target), added)}{:else if bulkValueText(f.after) === '' && target.change !== 'delete'}<span class="text-text-subtle">{t('bulk.preview.empty_value')}</span>{:else}{bulkValueText(f.after)}{/if}</bdi></svelte:element>{/snippet}
<!-- A translated text beside the text it translates (U-797): the original and the new translation are
     what the owner compares, so they stand next to each other, the previous one below; on a narrow
     screen one under the other. Nothing is cut or folded. The three mark the same hidden characters. -->
{#snippet translatedValue(r: BulkRunDetailData, target: BulkTarget, f: { field: string; before: unknown; after: unknown }, original: BulkOriginal)}
	{@const marks = bulkTranslationMarks(target, f.field)}
	<div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 mt-0.5" data-testid="bulk-translated">
		<div class="min-w-0" data-testid="bulk-original">
			<div class="text-xs text-text-subtle" data-testid="bulk-original-label">{bulkOriginalLabel(original, i18n, getLocale())}</div>
			{#if original.text === null}<span class="text-text-subtle" data-testid="bulk-original-missing">{t('bulk.original.missing')}</span>{:else if bulkValueText(original.text) === ''}<span class="text-text-subtle">{t('bulk.preview.empty_value')}</span>{:else}<span class="text-text" data-testid="bulk-original-value"><bdi>{@render markedValue(bulkRawText(original.text), marks.codePoints, marks.html, true)}</bdi></span>{/if}
		</div>
		<div class="min-w-0" data-testid="bulk-translation-new">
			<div class="text-xs text-text-subtle">{t('bulk.original.new')}</div>
			{@render valueAfter(r, target, f, marks)}
		</div>
		<div class="min-w-0 sm:col-span-2" data-testid="bulk-translation-previous">
			{#if bulkValueText(f.before) === ''}<div class="text-xs text-text-subtle">{t('bulk.original.previous_none')}</div>{:else}
				<div class="text-xs text-text-subtle">{t('bulk.original.previous')}</div>
				{@const previous = previousValues.get(bulkPreviousKey(target, f.field))}
				{@render valueBefore(r, target, f, previous?.segments)}
				{#if previous?.cut}<div class="text-xs text-text-subtle" data-testid="bulk-marks-cut">{t('bulk.hidden.previous_cut')}</div>{/if}
			{/if}
		</div>
	</div>
{/snippet}

<!-- The markup a target's new value adds and removes in an HTML field (1010), as code text with
     every attribute whole (sec-core M3): set as text, never rendered, and wrapped so a long value
     stays in view. On an undo it says what the undo writes back and takes out. Each name, value
     and text of the item stands in its own `bdi`, so letters written right to left in one cannot
     carry the quotes, `=` and the next attribute out of their order. -->
<!-- A product target by its title where the store's read answered one (as text, never markup),
     with its admin link below; without a title, the link alone as before. A WooCommerce product has
     no admin link lynox knows: its name stands the same way, with its id below (U-550); without a
     name, its address. A WooCommerce variation stands by its attribute label after lynox's word
     („Variante: Größe M“), with the variation's and its product's id below; without a label, its
     address. Any other target that is not exactly a product's address (a category) keeps its
     address here, though the probe sentence names it by its title. -->
{#snippet targetTitle(title: string, second: { handle: string } | { number: string } | null = null, language: string | null = null, image: string | null = null)}
	<!-- The name is one box (U-387, as WholeValue): it moves to the next line whole while it fits on one.
	     Only a longer name breaks inside, after a space, a slash, a dot or an underscore, never at a hyphen;
	     a piece longer than the line, or from `sm` longer than the column's cap, breaks inside it; one that
	     fits never does (BULK_NAME_FIT). A name above BULK_KEY_PARTS_MAX is plain text that breaks between
	     its words, without a box per piece, by the same rule. -->
	{@const visible = bulkVisibleText(title)}
	{#if visible.length > BULK_KEY_PARTS_MAX}
		<span class="block text-sm {BULK_NAME_FIT}" data-testid="bulk-target-title">{visible}{@render titleSecond(second)}{@render targetLanguage(language)}{@render targetImage(image)}</span>
	{:else}
		{@const pieces = bulkNameParts(visible)}
		<span class="block text-sm"><span class="inline-block max-w-full sm:max-w-[min(20rem,30vw)]" data-testid="bulk-target-title">{#each pieces as piece, i (i)}{@const word = piece.trimEnd()}{#if word !== ''}<span class="inline-block max-w-full {BULK_NAME_FIT}">{word}</span>{/if}{piece.slice(word.length)}{#if i < pieces.length - 1 && word.length === piece.length}<wbr />{/if}{/each}{@render titleSecond(second)}{@render targetLanguage(language)}{@render targetImage(image)}</span></span>
	{/if}
{/snippet}
<!-- An image target's place among its product's images after the product's title: „· Bild 2 von 3“,
     lynox's words, never the image's key. A line breaks only before the dot, as before a language. -->
{#snippet targetImage(image: string | null)}
	{image !== null ? ' ' : ''}{#if image !== null}<span class="text-text-subtle" data-testid="bulk-target-image">·&nbsp;{image}</span>{/if}
{/snippet}
<!-- Beside a title another target of the run holds too, what tells the two apart (U-685): the handle the
     store's read answered, as part of an address left to right, or where there is none the product's number. -->
{#snippet titleSecond(second: { handle: string } | { number: string } | null)}
	{#if second !== null}<span class="text-text-subtle" data-testid="bulk-target-second">&nbsp;· {#if 'handle' in second}<bdi dir="ltr" data-testid="bulk-target-handle">{bulkVisibleText(second.handle)}</bdi>{:else}{tf('bulk.target.number', { n: second.number })}{/if}</span>{/if}
{/snippet}
<!-- A translation target's language beside its product: in the page's language, never its key. „· <Sprache>“
     is one unit that never breaks inside; a line breaks only before the dot (U-782), so no dot is left
     at a line's end. The space before it is an expression: a plain one at a block's start is dropped, `&#32;` too. -->
{#snippet targetLanguage(language: string | null)}
	{language !== null ? ' ' : ''}{#if language !== null}<span class="whitespace-nowrap text-text-subtle" data-testid="bulk-target-language">·&nbsp;{language}</span>{/if}
{/snippet}
{#snippet targetName(target: { key: string; title?: string | undefined; titleShared?: true | undefined; handle?: string | undefined; image?: BulkTargetImage | undefined; found?: boolean | undefined; change?: string | undefined })}
	{@const name = bulkTargetName(run?.targetSystem ?? '', target)}
	{@const language = name.locale !== undefined ? bulkLanguageName(name.locale, getLocale()) : null}
	<!-- An entry to delete that was gone already at the write is linked to nothing: the link would open what is no longer there. -->
	{@const gone = target.found === true && target.change === 'delete'}
	{@const wooId = name.adminUrl === null ? bulkWooProductId(run?.targetSystem ?? '', target.key) : null}
	{@const wooVariation = name.adminUrl === null ? bulkWooVariationIds(run?.targetSystem ?? '', target.key) : null}
	<!-- A WooCommerce product without a slug is told apart by the id its next line shows already. -->
	{@const second = target.titleShared !== true ? null : target.handle !== undefined && target.handle !== '' ? { handle: target.handle } : name.number !== null ? { number: name.number } : null}
	{#if name.image === true}
		<!-- An image of a Shopify image run: by its product's title from the run's own list and its
		     place among the product's images; without a title by its place alone; listed before either was
		     kept, as an image without a name. Never its key. Linked to its product as a product is. -->
		{#if target.title !== undefined && target.title.trim() !== ''}
			{@render targetTitle(target.title, second, null, bulkImagePlaceText(target.image, true, i18n))}
		{:else}
			<span class="block text-sm" data-testid="bulk-target-image-name">{bulkImageName(undefined, target.image, i18n)}</span>
		{/if}
		{#if name.adminUrl !== null && !gone}<a class="text-xs text-text-muted underline underline-offset-4 hover:text-text" href={name.adminUrl} target="_blank" rel="noopener noreferrer" title={t('bulk.target.open_admin')} data-testid="bulk-target-admin">{t('bulk.target.open_in_shop')}<span aria-hidden="true"> ↗</span></a>{/if}
	{:else if wooId !== null && target.title !== undefined && target.title.trim() !== ''}
		{@render targetTitle(target.title, second)}
		<span class="block text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="bulk-target-woo-id">{tf('bulk.target.woo_id', { n: wooId })}</span>
	{:else if wooVariation !== null && target.title !== undefined && target.title.trim() !== ''}
		<!-- No handle or number beside a label another variation holds too: the line below tells the two apart. -->
		{@render targetTitle(tf('bulk.target.woo_variation_label', { label: target.title }))}
		<span class="block text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="bulk-target-woo-variation">{tf('bulk.target.woo_variation_id', { v: wooVariation.variation, p: wooVariation.product })}</span>
	{:else if name.adminUrl === null && run?.targetSystem === 'data_store' && target.title !== undefined && target.title.trim() !== ''}
		<!-- A data-store row by its name, a cell of the row its before-image shows; the key it is found by
		     stays below, small, as the engine compares it. -->
		{@render targetTitle(target.title)}
		<code dir="ltr" class="block max-w-full text-xs text-text-muted [overflow-wrap:anywhere] [unicode-bidi:isolate-override]" data-testid="bulk-target-key">{bulkVisibleName(target.key)}</code>
	{:else if name.adminUrl === null}
		<!-- A key breaks after a hyphen, a dot or an underscore (U-341); a part longer than the line breaks
		     inside it, and from `sm` a part longer than the name column's cap (BULK_NAME_FIT, U-387). A key
		     above BULK_KEY_PARTS_MAX is one part. -->
		{@const parts = bulkKeyParts(target.key, bulkVisibleName)}
		<!-- A key is a name the engine compares as stored: shown in that order, left to right, even
		     where it holds letters written right to left, and every hidden character in it marked,
		     also one running text keeps between letters (U-610). -->
		<code dir="ltr" class="inline-block max-w-full text-xs {BULK_NAME_FIT} [unicode-bidi:isolate-override]" data-testid="bulk-target-key">{#each parts as part, i (i)}{part}{#if i < parts.length - 1}<wbr />{/if}{/each}</code>
	{:else if target.title !== undefined && target.title.trim() !== ''}
		{@render targetTitle(target.title, second, language)}
		{#if !gone}<a class="text-xs text-text-muted underline underline-offset-4 hover:text-text" href={name.adminUrl} target="_blank" rel="noopener noreferrer" title={t('bulk.target.open_admin')} data-testid="bulk-target-admin">{t('bulk.target.open_in_shop')}<span aria-hidden="true"> ↗</span></a>{/if}
	{:else if gone}
		<span class="text-sm" data-testid="bulk-target-gone">{tf('bulk.target.product', { n: name.number ?? '' })}</span>{@render targetLanguage(language)}
	{:else}
		<a class="text-sm underline underline-offset-4 hover:text-text" href={name.adminUrl} target="_blank" rel="noopener noreferrer" title={t('bulk.target.open_admin')} data-testid="bulk-target-admin">{tf('bulk.target.product', { n: name.number ?? '' })}<span aria-hidden="true"> ↗</span></a>{@render targetLanguage(language)}
	{/if}
{/snippet}

{#snippet markupList(target: BulkTarget, undo: boolean)}
	{#each target.markupChanges ?? [] as change (change.field)}
		{@const woo = wooOf(target.key)}
		{@const list = bulkMarkupList(change, undo, shopify || woo ? bulkFieldNamesText(host, [change.field], t, woo) : bulkVisibleText(change.field), view)}
		<div class="mt-1 text-xs [overflow-wrap:anywhere]" data-testid="bulk-markup">
			{#if list.head}<div class="text-text-subtle" data-testid="bulk-markup-head">{@render sentence(bulkSentenceParts(view.t('bulk.markup.head'), 'field', {}), [change.field], woo)}</div>{/if}
			{#if list.restoresNote}<p class={list.restoresActive ? 'text-warning' : 'text-text-subtle'} data-testid="bulk-markup-restores-note">{list.restoresNote}</p>{/if}
			<ul class="space-y-0.5">
				{#each list.lines as markupLine, i (i)}
					<!-- Hanging indent: a wrapped or broken line of an item starts to the right of where an item starts, so it cannot read as the next item. -->
					<li class="min-w-0 ps-4 -indent-4" data-testid="bulk-markup-line"><span class="text-text-subtle">{markupLine.label}</span> <code dir="ltr" class="whitespace-pre-wrap break-all">{#each markupLine.parts as markupPart, j (j)}{#if markupPart.own}<bdi dir={markupPart.dir} data-testid="bulk-markup-own">{markupPart.text}</bdi>{:else}{markupPart.text}{/if}{/each}</code><span class="text-text-subtle">{markupLine.template === null ? '' : ` ${markupLine.template}`}</span></li>
				{/each}
			</ul>
			<p class="text-text-subtle">{list.note}</p>
		</div>
	{/each}
{/snippet}

<div class="p-6 max-w-4xl mx-auto space-y-4">
	<ViewerUnavailableNotice />
	<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.back')}</button>

	{#if loading && run === null}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else if error || run === null}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger">{error || loadFailedText()}</div>
	{:else}
		<section class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4 space-y-4">
			<h1 class="text-lg font-medium" data-testid="bulk-title">{#each bulkLabelParts(run, i18n, bulkCountsPending(workingStep), listUnread) as part, i (i)}{#if 'slot' in part}{#if host !== null}{@render hostBox()}{:else}{@render tableBox()}{/if}{:else}{part.text}{/if}{/each}</h1>

			<ol class="flex flex-wrap gap-1.5 text-[11px]">
				{#each steps as s (s)}
					<li class="rounded-full px-2 py-0.5 {s === step ? 'bg-accent text-accent-fg' : 'bg-bg-muted text-text-muted'}" aria-current={s === step ? 'step' : undefined}>{t(bulkStepLabelKey(run, s))}</li>
				{/each}
			</ol>
			<!-- Under the head, not under the box: a run that cannot count shows no box, often because it
			     moved on (ended) since the page was loaded. -->
			{#if seenConfirmNote !== null && seenConfirmNote.id === run.id && seenConfirmNote.key === 'moot'}
				<p class="text-sm" data-testid="bulk-seen-confirm-note">{t('bulk.approve.seen_confirm_moot')}</p>
			{/if}
			{#if undoDroppedNote}
				<div class="text-sm rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2" data-testid="bulk-undo-dropped">
					{#if 'one' in undoDroppedNote}
						<p>{@render droppedParts(undoDroppedNote.one)}</p>
					{:else}
						<p data-testid="bulk-undo-dropped-head">{undoDroppedNote.head}</p>
						<ul class="list-disc pl-5 my-1">
							{#each undoDroppedNote.items as item, i (i)}<li data-testid="bulk-undo-dropped-item">{@render droppedParts(item)}</li>{/each}
						</ul>
						<p data-testid="bulk-undo-dropped-tail">{undoDroppedNote.tail}</p>
					{/if}
				</div>
			{/if}
			{#if undoneText}
				<p class="text-sm rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2" data-testid="bulk-undone">
					{undoneText}
					{#if run.undoneBy}
						<button type="button" class="{btnPlain} ml-1" onclick={() => onOpen(run!.undoneBy!.runId)}>{t('bulk.undone.open')}</button>
					{/if}
				</p>
			{/if}

			{#if run.purged}
				<div class="text-sm rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2 space-y-1" data-testid="bulk-purged">
					<p class="font-medium">{t('bulk.purged.marker')}</p>
					<p>{t('bulk.purged.sentence')}</p>
				</div>
			{/if}

			<dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
				<dt class="text-text-subtle">{t('bulk.head.target')}</dt>
				<dd>{#if host !== null}{@render hostBox()}{:else if table !== null}{@render tableBox()}{:else}{provider}{/if}{run.writeMethod ? ` · ${run.writeMethod}` : ''}</dd>
				{#if columns.length > 0}
				<dt class="text-text-subtle">{t(columns.length === 1 ? 'bulk.head.columns_one' : 'bulk.head.columns')}</dt>
				<dd data-testid="bulk-columns">{@render fieldNames(columns, false)}</dd>
				{/if}
				{#if listUnread === null}
				<dt class="text-text-subtle">{t('bulk.head.status')}</dt>
				<dd data-testid="bulk-counts">{bulkHeadCounts(workingStep, run, i18n)}</dd>
				{/if}
				{#if run.costUsd > 0 || run.costCapUsd !== null}
					<dt class="text-text-subtle">{t('bulk.head.cost')}</dt>
					<dd class="font-mono" data-testid="bulk-head-cost">{`${bulkUsd(run.costUsd)}\u00a0USD`}{run.costCapUsd !== null ? ` / ${bulkUsd(run.costCapUsd)}\u00a0USD` : ''}</dd>
				{/if}
				{#if run.haltReason}
					<dt class="text-text-subtle">{t(bulkHaltHeadKey(run, startButton !== null && ownerActs))}</dt>
					<!-- The engine's own words for a halt (its reason, when the page has no sentence for it) stay text. -->
					{@const cause = bulkHaltCause(run, managed, startButton === null ? null : t(startButton), view, !ownerActs, resumeHopeless, staleUndo)}
					{@const everyPhase = bulkEveryPhaseCause(run, view)}
					<!-- An atomic undo that rolled back links the run it takes back, where it says to start again (U-335). -->
					<!-- A run over products named by title says which titles before the one cause that speaks of them,
					     more than five products of those titles (U-676); a run waiting for its start shows them in its start block. -->
					<dd data-testid="bulk-halt-cause">{#if titledRun && run.haltKey === 'listTooLarge' && listFilterText}<div class="mb-1">{@render filterLineOf(listFilterText)}</div>{/if}{#if rolledBack}{rolledBack.before}<button type="button" class="underline text-accent hover:opacity-80" onclick={() => onOpen(run!.sourceRunId!)}>{rolledBack.link}</button>{rolledBack.after}{:else if cause === run.haltReason}{cause}{:else if everyPhase !== null && cause === everyPhase.text}{#each everyPhase.parts as part, i (i)}{#if 'text' in part}{part.text}{:else if part.slot === 'namespace'}<bdi dir="ltr" class="rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono text-text" data-testid="bulk-halt-namespace">{BULK_METAFIELD_NAMESPACE}</bdi>{:else if run.sourceRunId}<button type="button" class="underline text-accent hover:opacity-80" data-testid="bulk-halt-source-link" onclick={() => onOpen(run!.sourceRunId!)}>{view.t('bulk.resume.none_undo_link')}</button>{:else}{view.t('bulk.resume.none_undo_link')}{/if}{/each}{:else}{@render hostText(cause)}{/if}<!-- A replaced run names the run that took its place: the link goes there, as an undo links its source. -->{#if run.haltKey === 'superseded' && run.supersededBy}<button type="button" class="{btnPlain} ml-1" data-testid="bulk-superseded-open" onclick={() => onOpen(run!.supersededBy!)}>{t('bulk.superseded.open')}</button>{/if}</dd>
				{/if}
			</dl>

			{#if run.resumesAt}
				<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{tf('bulk.resumes_at', { time: when(run.resumesAt) })}</p>
			{/if}
			{#if workingStep !== null && followStopped}
				<p class="text-sm text-text-muted" data-testid="bulk-follow-stopped">{t('bulk.follow.stopped')}</p>
			{:else if workingLine !== null}
				<!-- The host stands in the same box as in the title and the target row; without a host the system's name stays text. -->
				<p class="text-sm text-text-muted" data-testid="bulk-working">{@render hostTextGlued(tf(workingLine.key, { provider, ...workingLine.params }))}</p>
			{/if}
			{#if bulkWaitsForStart(run) && !run.haltReason}
				<!-- A run waiting for its start says so in its head („Nächster Schritt“ or „Wartet“) next to
				     the chip „geplant“, for every reader (U-437); the sentence stands only where no head row does. -->
				<p class="text-sm text-text-muted">{t('bulk.awaiting_start')}</p>
			{/if}
			{#if run.phase === 'planned' && run.haltKey === 'listed'}
				{#if ownerActs}
					<p class="text-sm">{tf(bulkOne('bulk.start.listed', run.total), { n: String(run.total) })}</p>
				{/if}
				{#if bulkListReadPaged(run)}
					<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{t('bulk.start.list_note')}</p>
				{/if}
			{/if}
			{#if conflictsText}
				<p class="text-sm text-text-muted">{conflictsText}</p>
			{/if}
			{#if (run.hostRewrote ?? 0) > 0}
				<p class="text-sm text-text-muted" data-testid="bulk-host-rewrote-count">{run.hostRewrote === 1 ? t('bulk.run.host_rewrote_one') : tf('bulk.run.host_rewrote', { n: String(run.hostRewrote) })}</p>
			{/if}
			{#if undoFailedParts}
				<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-undo-failed">{undoFailedParts.before}<button type="button" class="underline text-accent hover:opacity-80" onclick={() => onOpen(run!.sourceRunId!)}>{undoFailedParts.link}</button>{undoFailedParts.after}</p>
			{/if}
			{#if sentUnknownText}
				<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-sent-unknown">{#if sentUnknownParts}{sentUnknownParts.before}<button type="button" class="underline text-accent hover:opacity-80" onclick={() => onOpen(run!.sourceRunId!)}>{sentUnknownParts.link}</button>{sentUnknownParts.after}{:else}{sentUnknownText}{/if}</p>
			{/if}

			{#if approving && ownerActs && run.judgeRule}
				<!-- What the values were decided by, for the owner who approves them: the rule the start showed (U-335). -->
				<div data-testid="bulk-approve-rule">
					<h2 class="text-sm font-medium mb-1">{t('bulk.start.rule')}</h2>
					<BulkRuleBox visibleRule={bulkVisibleText(run.judgeRule.rule)} />
					{@render ruleOrigin('approve')}
				</div>
			{/if}
			{#if (run.kind === 'apply' || undoApproving) && listed.length > 0}
				<div>
					<!-- An undo's count leaves out the entries it deletes, which are not in its table. -->
					<h2 class="text-sm font-medium mb-2">{tf('bulk.preview.title', { k: String(listed.length), n: String(run.total - (targets.length - listed.length)) })}</h2>
					{#if undoApproving && run.atomic && ownerActs && !staleUndo}
						<!-- Once over the table, instead of a button on each row that the ledger would refuse.
						     Refused as stale, the undo restores nothing, so the sentence that says how is gone. -->
						<p class="text-sm mb-2" data-testid="bulk-undo-atomic">{t('bulk.deselect.refused.atomic_undo')}</p>
					{/if}
					{#if skipped.text && !skipped.nothing}
						<p class="text-sm mb-2">{skipped.text}</p>
					{/if}
					{#if sharedInvalid !== null}
						<p class="text-sm mb-2" data-testid="bulk-invalid-shared">{bulkSharedInvalidText(sharedInvalid, run.total, view, shopify)}</p>
					{/if}
					{#if sameValue.size > 0}
						<p class="text-sm mb-2 rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-same-value-count">{tf(shopify ? 'bulk.preview.same_value' : 'bulk.preview.same_value_targets', { n: String(sameValue.size) })}</p>
					{/if}
					{#if seoEntity > 0}
						<p class="text-sm mb-2 rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-seo-entity-count">{seoEntity === 1 ? t('bulk.preview.seo_entity_one') : tf('bulk.preview.seo_entity', { n: String(seoEntity) })}</p>
					{/if}
					{#if outlierCount}
						<p class="text-sm mb-2 rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-outlier-count">{outlierCount}</p>
					{/if}
					{#if outlierSpread.length > 0 && outliers}
						<!-- One box: each kind's line, its button to show the table on those verdicts alone, and the way
						     out once below them (U-417). Hosts as text, never as a link: the warning must not be the
						     click. They come from verdict text, so a hidden character in one is shown. Each host is set
						     apart as a value someone else wrote, the box of the question card, and breaks only after a
						     dot, never at a hyphen (U-387, U-401): the owner checks it character by character. A comma
						     after a host stays on the box's last line: the box leaves room for it. -->
						<div class="text-sm mb-2 rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2 space-y-1" data-testid="bulk-outlier-spread-box">
							{#each outlierSpread as line, i (i)}
								{@const entry = outliers.spread[i]!}
								<p class="[overflow-wrap:anywhere]"><span data-testid="bulk-outlier-spread">{#each line as part, j (j)}{#if 'host' in part}<span class="whitespace-nowrap"><bdi data-foreign-value dir="ltr" class="{VALUE_BOX} font-mono inline-block whitespace-normal {part.after === '' ? 'max-w-full' : 'max-w-[calc(100%-1ch)]'}" data-testid="bulk-outlier-spread-host"><WholeValue value={part.host} kind="host" /></bdi>{part.after}</span>{:else}{bulkVisibleText(part.text)}{/if}{/each}</span>{#if entry.seqs !== undefined && entry.seqs.length > 0}<button type="button" class="block sm:inline sm:ml-1 whitespace-nowrap underline text-accent hover:opacity-80" data-testid="bulk-outlier-spread-show" bind:this={spreadButtons[i]} onclick={() => toggleSpread(entry.kind)}>{bulkOutlierShowText(entry.seqs.length, spreadKind === entry.kind, view)}</button>{/if}</p>
								{@const all = outlierSpreadAll[i] ?? null}
								{#if all !== null}
									{@const open = spreadAllKinds.includes(entry.kind)}
									<p><button type="button" class="whitespace-nowrap underline text-accent hover:opacity-80" data-testid="bulk-outlier-spread-all-toggle" aria-expanded={open} onclick={() => toggleSpreadAll(entry.kind)}>{open ? all.hide : all.show}</button></p>
									{#if open}
										<div class="space-y-2 pl-3 border-l border-warning/30" data-testid="bulk-outlier-spread-all">
											{#each all.groups as group, g (g)}
												<div>
													<p class="font-medium" data-testid="bulk-outlier-spread-all-group">{group.title}</p>
													<ul class="space-y-1">
														{#each group.hosts as h, k (k)}
															<li class="[overflow-wrap:anywhere]" data-testid="bulk-outlier-spread-all-host"><bdi data-foreign-value dir="ltr" class="{VALUE_BOX} font-mono inline-block whitespace-normal max-w-full"><WholeValue value={h.host} kind="host" /></bdi> <span class="whitespace-nowrap" data-testid="bulk-outlier-spread-all-count">{h.count}</span></li>
														{/each}
													</ul>
													{#if group.more !== null}
														<p><button type="button" class="whitespace-nowrap underline text-accent hover:opacity-80" data-testid="bulk-outlier-spread-all-more" disabled={spreadFetching} onclick={() => showSpreadRest(entry.kind, group.group, group.offset)}>{group.more}</button></p>
													{/if}
												</div>
											{/each}
										</div>
									{/if}
								{/if}
							{/each}
							{#if outlierSpreadClosing}
								<p data-testid="bulk-outlier-spread-closing">{outlierSpreadClosing}</p>
							{/if}
						</div>
					{/if}
					{#if hiddenMarked}
						<p class="text-sm mb-2 text-text-muted" data-testid="bulk-hidden-legend">{t('bulk.hidden.legend')}</p>
					{/if}
					{#if approving && run !== null && (run.unsourced?.targets ?? 0) > 0}
						<label class="mb-2 flex items-center gap-2 text-sm" data-testid="bulk-unsourced-filter">
							<input type="checkbox" checked={unsourcedOnly} onchange={(e) => { unsourcedOnlyFor = e.currentTarget.checked ? run!.id : null; if (e.currentTarget.checked) noDataOnlyFor = null; }} />
							{t('bulk.unsourced.filter')}
						</label>
						{#if unsourcedOnly}
							<p class="text-sm mb-2 rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2" data-testid="bulk-unsourced-filtered">{bulkUnsourcedFilteredText(shownTargets.length, view)}</p>
						{/if}
					{/if}
					{#if approving && run !== null && (run.judge?.noData ?? 0) > 0}
						<label class="mb-2 flex items-center gap-2 text-sm" data-testid="bulk-no-data-filter">
							<input type="checkbox" checked={noDataOnly} onchange={(e) => { noDataOnlyFor = e.currentTarget.checked ? run!.id : null; if (e.currentTarget.checked) unsourcedOnlyFor = null; }} />
							{t('bulk.no_data.filter')}
						</label>
						{#if noDataOnly}
							<p class="text-sm mb-2 rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2" data-testid="bulk-no-data-filtered">{bulkNoDataFilteredText(shownTargets.length, view)}</p>
						{/if}
					{/if}
					<!-- Said over the table itself: on a phone the box above is out of sight, and a reader in the table
					     would take it for the whole run, which the approval is for (U-417). -->
					<div aria-live="polite">
						{#if spreadKind !== null}
							<p class="text-sm mb-2 rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2" data-testid="bulk-outlier-filtered">{bulkOutlierFilteredText(spreadKind, spreadCount, view)} <button type="button" class="block sm:inline whitespace-nowrap underline text-accent hover:opacity-80" data-testid="bulk-outlier-filtered-all" onclick={() => showAllFromTable()}>{t('bulk.outliers.spread.show_all')}</button></p>
						{/if}
					</div>
					<div class="overflow-x-auto">
						<!-- The roles are not redundant here: on a narrow screen the rows show as blocks, which drops them (U-266). -->
						<!-- svelte-ignore a11y_no_redundant_roles -->
						<table class="w-full text-sm" role="table">
							<!-- On a narrow screen each target is one block: name, link and marks first, its fields below in the
							     full width (U-266 for an undo, U-387 for the preview). Side by side, the target column was too narrow
							     for its name. -->
							<thead class="hidden sm:table-header-group">
								<tr class="text-left text-xs text-text-subtle border-b border-border">
									<th class="py-1.5 pr-3 font-medium min-w-[8rem]" data-testid="bulk-target-column">{t('bulk.head.target')}</th>
									<th class="py-1.5 font-medium" data-testid="bulk-values-head">{#if translated}<span class="sr-only">{t('bulk.original.head')}</span>{:else}{t(undoApproving ? 'bulk.undo.now_back' : 'bulk.preview.before_after')}{/if}</th>
								</tr>
							</thead>
							<tbody>
								<!-- A new run gets new rows, so the rows it shares with the last one are watched afresh. -->
								{#key run.id}
								{#each orderedTargets as target (target.seq)}
									{#if target.seq === firstAfterSample && sampleRest !== null}
										<tr class="border-b border-border" data-testid="bulk-sample-rest"><td colspan="2" class="py-1 text-xs font-medium text-text-subtle">{sampleRest}</td></tr>
									{/if}
									{#if !drawnSeqs.has(target.seq)}
										<!-- Not drawn yet: its name, its fields and a grey bar where the values go, nothing that reads as a
										     value. Its values stand hidden as plain text, so the browser's find reaches them. -->
										<!-- svelte-ignore a11y_no_redundant_roles -->
										<tr role="row" class="block sm:table-row border-b border-border align-top {target.deselected ? 'opacity-60' : ''}" data-testid="bulk-target-placeholder" data-seq={target.seq} use:drawWhenNear>
											<td role="cell" class="block sm:table-cell pt-1.5 sm:pb-1.5 pr-3">{@render targetName(target)}{#if target.deselected}<div class="text-xs text-text-subtle" data-testid="bulk-placeholder-taken-out">{view.t('bulk.deselect.taken_out')}</div>{/if}</td>
											<td role="cell" class="block sm:table-cell pb-1.5 pt-1 sm:pt-1.5">
												{#each bulkPlaceholderFields(target) as field (field)}
													<div class="[overflow-wrap:anywhere]"><span class="text-text-subtle" data-testid="bulk-placeholder-field">{@render fieldName(field, ':', wooOf(target.key))}</span> <span aria-hidden="true" class="inline-block h-3 w-40 max-w-full rounded-[var(--radius-sm)] bg-bg-muted align-middle" data-testid="bulk-placeholder-bar"></span></div>
												{:else}
													<span aria-hidden="true" class="block h-3 w-40 max-w-full rounded-[var(--radius-sm)] bg-bg-muted" data-testid="bulk-placeholder-bar"></span>
												{/each}
												<div hidden="until-found" aria-hidden="true" class="whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="bulk-placeholder-text" data-seq={target.seq} use:drawWhenFound>{bulkPlaceholderText(target)}</div>
											</td>
										</tr>
									{:else}
									<!-- svelte-ignore a11y_no_redundant_roles -->
									<tr role="row" class="block sm:table-row border-b border-border align-top" data-testid="bulk-target-row" data-seq={target.seq}>
										<td role="cell" class="block sm:table-cell pt-1.5 sm:pb-1.5 pr-3{target.deselected ? ' opacity-60' : ''}" data-testid="bulk-target-cell">
											<span aria-hidden="true" class="block h-px" data-testid="bulk-seen-mark" data-seq={target.seq} data-seen-mark="start" use:seenMark></span>
											{@render targetName(target)}
											{#if undoApproving && target.undoOpen && !target.deselected}
												<!-- Of this target it is open whether the source's change arrived: the undo reads it first. -->
												<p class="text-xs text-text-muted" data-testid="bulk-undo-row-open">{t('bulk.undo.row_open')}</p>
											{/if}
											{#if target.shopAddedMarkup}
												<span class="ml-1 inline-block rounded-full px-1.5 text-[11px] {chipTone(run, target, 'bg-danger/15 border border-danger/40 text-danger')}" data-testid="bulk-shop-added-markup">{t('bulk.target.shop_added_markup')}</span>
											{/if}
											{#if target.hostRewrote && !target.shopAddedMarkup}
												<span class="ml-1 inline-block rounded-full px-1.5 text-[11px] {chipTone(run, target, 'bg-bg-subtle border border-border text-text-muted')}" data-testid="bulk-host-rewrote">{t('bulk.target.host_rewrote')}</span>
											{/if}
											{#if approving && bulkUnsourcedChip(target, view)}
												<span class="ml-1 inline-block rounded-full px-1.5 text-[11px] {chipTone(run, target, 'bg-warning/15 border border-warning/40 text-warning')}" data-testid="bulk-unsourced-chip">{bulkUnsourcedChip(target, view)}</span>
											{/if}
											{#if bulkNoDataMissing(target) !== null}
												<!-- Neutral: nothing is written (U-543). -->
												<span class="ml-1 inline-block rounded-full px-1.5 text-[11px] {chipTone(run, target, 'bg-bg-muted border border-border text-text-muted')}" data-testid="bulk-no-data-chip">{t('bulk.no_data.chip')}</span>
											{/if}
											{#if (target.seoEntityFields?.length ?? 0) > 0}
												<span class="ml-1 inline-block rounded-full px-1.5 text-[11px] {chipTone(run, target, 'bg-warning/15 border border-warning/40 text-warning')}" data-testid="bulk-seo-entity">{t('bulk.target.seo_entity')}</span>
											{/if}
											{#if (sameValue.get(target.seq) ?? 0) > 0}
												{@const n = sameValue.get(target.seq) ?? 0}
												<span class="ml-1 inline-block rounded-full bg-warning/15 border border-warning/40 px-1.5 text-[11px] text-warning" data-testid="bulk-same-value">{n === 1 ? t('bulk.target.same_value_one') : tf('bulk.target.same_value', { n: String(n) })}</span>
											{/if}
											<!-- A marked verdict carries its own reason; the others of the sample say they were drawn. -->
											{#if sampleSeqs.has(target.seq) && !outlierReasons.has(target.seq)}
												<span class="ml-1 inline-block whitespace-nowrap rounded-full bg-bg-muted border border-border px-1.5 text-[11px] text-text-subtle" data-testid="bulk-sampled">{t('bulk.target.sampled')}</span>
											{/if}
											{#each outlierReasons.get(target.seq) ?? [] as reason (reason)}
												<span class="ml-1 inline-block whitespace-nowrap rounded-full bg-warning/15 border border-warning/40 px-1.5 text-[11px] text-warning" data-testid="bulk-outlier">{t(`bulk.outlier.${reason}`)}</span>
											{/each}
											{#if bulkRollbackLeft(run, target)}
												<span class="ml-1 inline-block rounded-full bg-warning/15 border border-warning/40 px-1.5 text-[11px] text-warning" data-testid="bulk-rollback-left">{t('bulk.target.not_taken_back')}</span>
											{:else if bulkTakenBack(target)}
												<span class="ml-1 inline-block rounded-full bg-bg-muted px-1.5 text-[11px] text-text-subtle" data-testid="bulk-taken-back">{t('bulk.target.taken_back')}</span>
											{/if}
											<span aria-hidden="true" class="block h-px" data-testid="bulk-seen-mark" data-seq={target.seq} data-seen-mark="name-end" use:seenMark></span>
										</td>
										<td role="cell" class="block sm:table-cell pb-1.5 pt-1 sm:pt-1.5{target.deselected ? ' [&>*:not([data-row-way])]:opacity-60' : ''}" data-testid="bulk-values-cell">
											<!-- The column's head by the values on a narrow screen, in an undo and in the preview: only over a row that shows a pair of values. -->
											{#if target.found !== true && (target.diff.kind === 'fields' || target.diff.kind === 'text') && target.originals === undefined}<div class="{translated ? '' : 'sm:hidden '}text-xs text-text-subtle" data-testid="bulk-values-label">{t(undoApproving ? 'bulk.undo.now_back' : 'bulk.preview.before_after')}</div>{/if}
											<!-- Found already holding its planned value, the target was not written: its row says so and shows the value it holds, not a change lynox did not make. An entry to delete that was gone already is said to be removed, with no field under it: it holds no value, not an empty one. -->
											{#if target.found === true}<div class="text-xs text-text-subtle" data-testid="bulk-target-found">{t(target.change === 'delete' ? 'bulk.target.found_delete' : 'bulk.target.found')}</div>{/if}
											{#if target.diff.kind === 'fields' && !(target.found === true && target.change === 'delete')}
												{#each target.diff.fields as f (f.field)}
													<!-- A long value without spaces (HTML, a URL) breaks inside the cell instead of running past it. -->
													<div class="[overflow-wrap:anywhere]">
														<span class="text-text-subtle" data-testid="bulk-field-name">{@render fieldName(f.field, ':', wooOf(target.key))}</span>
														<!-- Written and taken back, the value before applies again and the grey one no longer does: a screen reader hears which is which, as the eye reads it from the colours. A target taken out before the write gets no label, its mark says it; the labels stay out of a copy. -->
														<!-- Each value is isolated, so two right-to-left values keep their sides of the arrow: old on the left, new on the right. -->
														{#if target.found === true}<span class="text-text" data-testid="bulk-found-value"><bdi>{bulkValueText(f.after) === '' ? t('bulk.preview.empty_value') : bulkValueText(f.after)}</bdi></span>{:else}
															{#if bulkOriginalOf(target, f.field) !== null}{@render translatedValue(run, target, f, bulkOriginalOf(target, f.field)!)}{:else}
																{@render valueBefore(run, target, f)}
																→ {@render valueAfter(run, target, f)}
															{/if}
														{/if}
														{#if bulkHiddenUnchecked(target, f.field)}
															<!-- Not checked for hidden characters: said under the field, and the way out only where the owner can take the target out here. -->
															<div class="text-xs text-text-subtle" data-testid="bulk-unchecked">{view.t(uncheckedNoteKey(target))}</div>
														{/if}
													</div>
												{/each}
											{:else if target.diff.kind === 'text' && target.found !== true}
												<pre class="text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{#each target.diff.removed as line, i (i)}{#if bulkAfterTakenBack(run, target)}{#if target.undone === true}<span class="sr-only select-none" data-testid="bulk-before-label">{`${t('bulk.undone.sr_in_place')} `}</span>{/if}<span class="text-text" data-testid="bulk-before">{bulkVisibleText(line)}</span>{:else}<del class="text-danger no-underline bg-danger/10 dark:bg-danger/20 rounded-[var(--radius-sm)] px-0.5" data-testid="bulk-before">- {bulkVisibleText(line)}</del>{/if}
{/each}{#each target.diff.added as line, i (i)}{#if target.undone === true}<span class="sr-only select-none" data-testid="bulk-after-label">{`${t('bulk.undone.sr_taken_back')} `}</span>{/if}<svelte:element this={bulkAfterTakenBack(run, target) ? 'span' : 'ins'} class="{bulkAfterTakenBack(run, target) ? 'text-text-subtle' : 'text-success'} no-underline" data-testid="bulk-after">{#if !bulkAfterTakenBack(run, target)}+ {/if}{@render claimedValue(line, bulkLineSpans(shownUnsourcedOf(target, ''), target.diff.added, i), bulkHiddenAddsOf(target, ''), false, bulkAfterTakenBack(run, target), bulkLineSpans(shownUnsourcedWordsOf(target, ''), target.diff.added, i))}</svelte:element>
{/each}</pre>
											{/if}
											{#if target.change === 'invalid' && target.rejected !== undefined}
												<!-- What a data-store plan could not write on this row: the column, the value it holds now and
												     the value the plan had for it, struck, as it is not written. A value that looked like a secret
												     is not kept: the line says so instead. -->
												{@const now = bulkRejectedNow(target)}
												<div class="[overflow-wrap:anywhere]" data-testid="bulk-rejected">
													<span class="text-text-subtle">{@render fieldName(target.rejected.field, ':', false)}</span>
													{#if now !== null}<span class="text-text" data-testid="bulk-rejected-now"><bdi>{bulkValueText(now.value) === '' ? t('bulk.preview.empty_value') : bulkValueText(now.value)}</bdi></span> →{/if}
													{#if Object.hasOwn(target.rejected, 'value')}<s class="text-text-subtle" data-testid="bulk-rejected-value"><bdi>{bulkValueText(target.rejected.value) === '' ? t('bulk.preview.empty_value') : bulkValueText(target.rejected.value)}</bdi></s> <span class="text-xs text-text-subtle">{t('bulk.rejected.not_written')}</span>{:else}<span class="text-xs text-text-subtle" data-testid="bulk-rejected-withheld">{t('bulk.rejected.withheld')}</span>{/if}
												</div>
											{/if}
											{#if bulkShowsTargetError(target)}
												<div class="text-text-subtle" data-testid="bulk-target-error">{bulkTargetErrorText(target, host === null, view)}</div>
											{/if}
											<!-- An undo says by the field what it writes back and takes out (U-266 (2)). -->
											<!-- The markup list compares the planned value with the value read at planning: on a target found already holding the planned value, lynox changed no markup either. -->
											{#if target.found !== true}{@render markupList(target, undoApproving)}{/if}
											{#if target.change === 'invalid' && target.error && sharedInvalid === null}
												<p class="text-sm" data-testid="bulk-invalid-text">{#if target.error === 'secret_in_context' && target.contextField !== undefined}{@render sentence(bulkSentenceParts(view.t(bulkSecretInContextKey(shopify, run.targetSystem === 'data_store')), 'field', {}), [target.contextField], wooOf(target.key))}{:else if target.error === 'verdict_invalid' && target.refusalDetail !== undefined && bulkRefusalSentence(target.refusalDetail, shopify, view) !== null}{@const refused = bulkRefusalSentence(target.refusalDetail, shopify, view)!}{@render sentence(bulkSentenceParts(refused.template, 'field', { rule: refused.rule }), [target.refusalDetail.field], wooOf(target.key))}{:else}{bulkInvalidText(target.error, shopify, managed, view, { field: target.contextField, host, dataStore: run.targetSystem === 'data_store', listForm: run.listForm, judgesHtml: run.judgesHtml, markedDate: target.shopMarkedAt ? markedDateText(target.shopMarkedAt) : null, startDomains: ownerActs && bulkTakesStartDomains(run), linkDomain: target.linkDomain, target: target.key, titled: titledRun })}{/if}</p>
												{#if target.error === 'shortcode_changed' && target.refusedValues}
													{#each target.refusedValues as { field, value, codePoints } (field)}
														{#if target.refusedValues.length > 1}<div class="mt-1 text-xs text-text-subtle" data-testid="bulk-refused-field">{@render fieldName(field, ':', wooOf(target.key))}</div>{/if}
														<BulkRefusedValue {value} codePoints={codePoints ?? []} />
													{/each}
												{/if}
											{/if}
											{#if approving && (target.unsourcedList !== undefined || target.unsourcedOver === true)}
												<!-- Every claim without a source the target states, in words (U-638): what the approval counts. The marks in the text are a help. -->
												{#if target.unsourcedOver === true}
													<p class="mt-1 text-sm" data-testid="bulk-unsourced-over">{view.t('bulk.unsourced.over')}</p>
												{:else if target.unsourcedList !== undefined}
													<p class="mt-1 text-sm [overflow-wrap:anywhere]" data-testid="bulk-unsourced-list"><span class="text-warning">{t('bulk.unsourced.list')}</span>{#each target.unsourcedList as entry, i (entry.ids.join(' '))}{i > 0 ? ', ' : ' '}<span data-testid="bulk-unsourced-entry" data-ids={entry.ids.join(' ')}>{entry.ids.includes(entry.excerpt) ? entry.excerpt : tf('bulk.list.value', { value: entry.excerpt })}</span>{/each}</p>
													{#if target.unsourcedHash !== undefined}<span aria-hidden="true" class="block h-px" data-testid="bulk-unsourced-list-mark" data-seq={target.seq} data-seen-mark="unsourced-list" data-unsourced-hash={target.unsourcedHash} use:seenMark></span>{/if}
												{/if}
											{/if}
											{#if target.deselected || (takesOut && writes(target))}
												<div class="mt-1 flex flex-wrap items-center gap-2 text-xs" data-row-way>
													{#if target.deselected}<span class="text-text-subtle">{view.t('bulk.deselect.taken_out')}</span>{/if}
													{#if takesOut && ownerActs}
														<button type="button" class="{btnPlain} text-xs" disabled={busy} onclick={() => toggleSelected(target)}>{t(target.deselected ? 'bulk.deselect.on' : 'bulk.deselect.off')}</button>
													{/if}
												</div>
											{/if}
											{#if bulkNoDataMissing(target) !== null}
												<!-- The data were not enough (U-543): the value the target holds stays; the judge's line, as text. -->
												<p class="mt-1 text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="bulk-no-data-line">{tf('bulk.no_data.missing', { missing: bulkVisibleText(bulkNoDataMissing(target) ?? '') })}</p>
											{:else if target.unwritten && target.unwritten.length > 0}
												<!-- The fields the verdict left unwritten, each with why (U-785): the value the target holds stays. -->
												<div class="mt-1 text-xs text-text-subtle [overflow-wrap:anywhere]" data-testid="bulk-unwritten">
													<div>{t('bulk.preview.unwritten')}</div>
													<ul class="list-none">
														{#each target.unwritten as u (u.field)}
															<li data-testid="bulk-unwritten-field" data-reason={u.reason}>{@render fieldName(u.field, '', wooOf(target.key))} — {t(bulkUnwrittenReasonKey(u.reason, run.targetSystem === 'data_store'))}</li>
														{/each}
													</ul>
												</div>
											{/if}
											<!-- A target found already holding its value was not changed by lynox: its row names no change, so no field that went along with one either. -->
											{#if target.found !== true && target.sentUnchanged && target.sentUnchanged.length > 0}
												<div class="text-xs text-text-subtle" data-testid="bulk-sent-unchanged">{@render sentence(bulkSentenceParts(t('bulk.preview.sent_unchanged'), 'fields', {}), target.sentUnchanged, wooOf(target.key))}</div>
											{/if}
											{#if approving && ownerActs && bulkDiscussable(target)}
												<button type="button" class="{btnPlain} text-xs mt-1 block sm:inline-block" data-row-way data-testid="bulk-discuss" onclick={() => discussInChat(target)}>{t('bulk.discuss.button')}</button>
											{/if}
											<span aria-hidden="true" class="block h-px" data-testid="bulk-seen-mark" data-seq={target.seq} data-seen-mark="values-end" use:seenMark></span>
										</td>
									</tr>
									{/if}
								{/each}
								{/key}
							</tbody>
						</table>
					</div>
					{#if unsourcedMarked}
						<p class="text-sm mt-2 text-text-muted" data-testid="bulk-unsourced-legend">{view.t(bulkUnsourcedLegendKey(run?.unsourced))}</p>
					{/if}
					{#if foldedUnchanged > 0 && spreadKind === null}
						<button type="button" class="{btnPlain} mt-2" onclick={showUnchangedTargets}>{tf(shopify ? bulkOne('bulk.preview.show_unchanged', foldedUnchanged) : bulkOne('bulk.preview.show_unchanged_targets', foldedUnchanged), { n: String(foldedUnchanged) })}</button>
					{/if}
					{#if targets.length < run.total}
						<button type="button" class="{btnPlain} mt-2" onclick={showMore}>{tf('bulk.preview.show_all', { n: String(run.total) })}</button>
					{/if}
				</div>
			{/if}

			{#if run.purged}
				<!-- An emptied run is neither approved, started, resumed nor undone: nothing to offer. -->
			{:else if mandate}
				<p class="text-sm border-t border-border pt-4">{t('bulk.owner_only_notice')}</p>
				<!-- A mandate reads the same line where the owner would see the undo offer. -->
				{#if canUndo}{@render undoLimit()}{/if}
			{:else if !ownerActs}
				<!-- Whose session it is is not known yet: no act is offered. -->
			{:else if startKind === 'read'}
				<div class="space-y-3 border-t border-border pt-4">
					<p class="text-sm" data-testid="bulk-read-explain">{@render placed('bulk.start.read_explain')}</p>
					<div class="flex flex-wrap gap-2">
						<button type="button" class={btnPrimary} disabled={busy} onclick={() => start()}>{t(startButton ?? 'bulk.start.read')}</button>
						<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
					</div>
				</div>
			{:else if startKind === 'list' && run.listFirstPage}
				<div class="space-y-3 border-t border-border pt-4">
					<!-- Split at the places of the host and the address, not at the host's name: the address may hold the
					     host too, and is a whole value in its own box (U-423). -->
					<p class="text-sm" data-testid="bulk-list-explain">{#each bulkTemplateParts(t('bulk.start.list_explain'), ['provider', 'address'], {}) as part, i (i)}{#if 'text' in part}{part.text}{:else if part.slot === 'address'}<BulkHost value={bulkVisibleText(run.listFirstPage)} testid="bulk-list-address" />{:else if host !== null}{@render hostBox()}{:else}{provider}{/if}{/each}</p>
					{#if listFilterText}{@render filterLineOf(listFilterText)}{/if}{#if listStatusText}<p class="text-sm">{listStatusText}</p>{/if}
					<div class="flex flex-wrap gap-2">
						<button type="button" class={btnPrimary} disabled={busy} onclick={() => start()}>{t(startButton ?? 'bulk.start.list')}</button>
						<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
					</div>
				</div>
			{:else if startKind === 'judge_own_key'}
				<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{t('bulk.start.judge_own_key')}</p>
			{:else if startKind === 'no_judge'}
				<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{t('bulk.start.no_judge_model')}</p>
			{:else if startKind === 'judge' && run.judgeServedBy && run.judgeRule}
				<div class="space-y-3 border-t border-border pt-4">
					<p class="text-sm">{tf('bulk.start.judge_explain', { provider: bulkJudgeProviderName(run.judgeServedBy.provider), model: run.judgeServedBy.label })}</p>
					<div data-testid="bulk-start-rule">
						<h3 class="text-xs font-medium text-text-subtle mb-1">{t('bulk.start.rule')}</h3>
						<BulkRuleBox visibleRule={bulkVisibleText(run.judgeRule.rule)} />
						<!-- The agent wrote the rule, from the owner's words or from data it read: the owner checks it (U-335). -->
						{@render ruleOrigin('start')}
					</div>
					<div>
						<h3 class="text-xs font-medium text-text-subtle mb-1">{t('bulk.start.fields')}</h3>
						<ul class="text-sm space-y-0.5">
							{#each Object.entries(run.judgeRule.schema.properties) as [field, shape] (field)}
								{@const shapeText = bulkFieldShapeText(shape, i18n, bulkNumberLocale(getLocale()), bulkFieldIsAmount(host, field, runWoo))}
								{@const sourceCheck = bulkFieldSourceCheck(run.judgeRule, field, shape)}
								<li data-testid="bulk-start-field">{@render fieldName(field, shapeText !== null ? ':' : '')}{shapeText === null ? '' : ' '}{#if shapeText !== null}<span class="text-text-subtle [overflow-wrap:anywhere]">{shapeText}{#each bulkFieldChoices(shape) ?? [] as choice, i (i)}{i === 0 ? ' ' : ', '}<bdi class="rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono text-text" data-testid="bulk-field-choice">"{bulkVisibleText(choice)}"</bdi>{/each}</span>{/if}{#if sourceCheck !== null}<span class="block text-xs text-text-muted" data-testid="bulk-start-field-check" data-check={sourceCheck}>{t(sourceCheck === 'literal' ? 'bulk.start.field_literal' : sourceCheck === 'free' ? 'bulk.start.field_free' : 'bulk.start.field_unchecked')}</span>{/if}</li>
							{/each}
						</ul>
					</div>
					{#if run.judgeRule.context && run.judgeRule.context.length > 0}
						<!-- The context C goes to the judge's provider too: shown before the start the hash binds (U-140). -->
						<div data-testid="bulk-start-context">
							<h3 class="text-xs font-medium text-text-subtle mb-1">{t('bulk.start.context_fields')}</h3>
							<ul class="text-sm space-y-0.5">
								{#each run.judgeRule.context as field (field)}
									<li>{@render fieldName(field)}{#if run.judgeRule.formattedContext?.includes(field) === true}<span class="block text-xs text-text-muted" data-testid="bulk-start-context-formatted">{t('bulk.start.context_formatted')}</span>{/if}</li>
								{/each}
							</ul>
							<p class="text-xs text-text-muted mt-1">{tf('bulk.start.context_explain', { provider: bulkJudgeProviderName(run.judgeServedBy.provider) })}</p>
						</div>
					{/if}
					<div class="text-sm space-y-1">
						<label class="flex flex-wrap items-center gap-2">
							{t('bulk.start.cap_prefix')}
							<input type="text" inputmode="decimal" class={inputClass} bind:value={capInput} aria-invalid={capInput !== '' && bulkCostCap(capInput) === null} />
							{t('bulk.start.cap_suffix')}
						</label>
						<p class="text-text-muted">{t('bulk.start.cap_explain')}</p>
						{#if capInput !== '' && bulkCostCap(capInput) === null}
							<p class="text-danger">{t('bulk.start.cap_invalid')}</p>
						{/if}
					</div>
					{#if host !== null && bulkTakesStartDomains(run)}
						{#key run.id}
							<BulkStartDomains storeHost={host} editable={true} bind:domains={startDomains} bind:valid={startDomainsValid} />
						{/key}
					{/if}
					{#if supersedable}
						<div class="space-y-2 text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">
							<p>{tf('bulk.start.supersede', { cost: `${bulkUsd(supersedable.costUsd)}\u00a0USD` })}</p>
							<div class="flex flex-wrap gap-2">
								<button type="button" class={btnPrimary} disabled={busy || bulkCostCap(capInput) === null || !startDomainsValid} aria-describedby={startHint === null ? undefined : 'bulk-start-hint'} onclick={() => start(supersedable!.id)}>{t(startButton ?? 'bulk.start.supersede_yes')}</button>
								<button type="button" class={btnPlain} onclick={() => { supersedable = null; }}>{t('bulk.not_now')}</button>
							</div>
						</div>
					{:else}
						<div class="flex flex-wrap gap-2">
							<button type="button" class={btnPrimary} disabled={busy || bulkCostCap(capInput) === null || !startDomainsValid} aria-describedby={startHint === null ? undefined : 'bulk-start-hint'} onclick={() => start()}>{t(startButton ?? 'bulk.start.judge')}</button>
							<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
						</div>
					{/if}
					{#if startHint !== null}
						<p id="bulk-start-hint" class="text-sm text-text-muted" data-testid="bulk-start-hint">{t(startHint)}</p>
					{/if}
				</div>
			{:else if restartKind !== null}
				{#if !(restartKind === 'none' && bulkRestartNoneNote(run.haltKey) === null && !haltText?.before && !supportMail)}
				<div class="space-y-3 border-t border-border pt-4" data-testid="bulk-restart">
					{#if haltText?.before}
						<p class="text-sm">{@render hostText(haltText.before)}</p>
					{/if}
					{#if supportMail}
						<p class="text-sm"><a href={supportMail} class="{btnPlain} inline-block">{t('bulk.halt.support_mail')}</a></p>
					{/if}
					{#if restartKind === 'none'}
						{@const noneNote = bulkRestartNoneNote(run.haltKey)}
						{#if noneNote !== null}
							<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-restart-none">{t(noneNote)}</p>
						{/if}
					{:else if restartKind === 'judge_own_key'}
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{t('bulk.start.judge_own_key')}</p>
					{:else if restartKind === 'no_judge'}
						{#if run.haltKey !== 'judgeModel' && run.haltKey !== 'judgeProvider' && run.haltKey !== 'judgeModelChanged'}
							<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{t('bulk.start.no_judge_model')}</p>
						{/if}
					{:else}
						{#if (restartKind === 'judge' || restartKind === 'judge_cap') && run.judgeRule}
							<!-- Judging again goes on with the same rule: the owner sees it as at the first start (U-340). -->
							<div data-testid="bulk-restart-rule">
								<h3 class="text-xs font-medium text-text-subtle mb-1">{t('bulk.start.rule')}</h3>
								<BulkRuleBox visibleRule={bulkVisibleText(run.judgeRule.rule)} />
								{@render ruleOrigin('restart')}
							</div>
						{/if}
						{#if restartKind === 'judge_cap'}
							<div class="text-sm space-y-1">
								<label class="flex flex-wrap items-center gap-2">
									{t('bulk.start.cap_prefix')}
									<input type="text" inputmode="decimal" class={inputClass} bind:value={capInput} aria-invalid={capInput !== '' && bulkRestartCap(capInput, run.costCapUsd) === null} />
									{t('bulk.start.cap_suffix')}
								</label>
								<p class="text-text-muted">{t('bulk.restart.cap_whole')} {t('bulk.start.cap_explain')}</p>
								{#if capInput !== '' && bulkRestartCap(capInput, run.costCapUsd) === null}
									<p class="text-danger">{tf('bulk.restart.cap_low', { cap: bulkUsd(run.costCapUsd ?? 0) })}</p>
								{/if}
							</div>
						{/if}
						{#if (restartKind === 'judge' || restartKind === 'judge_cap') && host !== null && bulkTakesStartDomains(run)}
							<BulkStartDomains storeHost={host} editable={false} domains={run.startDomains ?? []} />
						{/if}
						<p class="text-sm text-text-muted">{t(restartKind === 'list' ? 'bulk.restart.kept_list' : 'bulk.restart.kept')}</p>
						{#if supersedable}
							<div class="space-y-2 text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">
								<p>{tf('bulk.start.supersede', { cost: `${bulkUsd(supersedable.costUsd)}\u00a0USD` })}</p>
								<div class="flex flex-wrap gap-2">
									<button type="button" class={btnPrimary} disabled={busy || (restartKind === 'judge_cap' && bulkRestartCap(capInput, run.costCapUsd) === null)} aria-describedby={restartHint === null ? undefined : 'bulk-restart-hint'} onclick={() => restart(supersedable!.id)}>{t('bulk.start.supersede_yes')}</button>
									<button type="button" class={btnPlain} onclick={() => { supersedable = null; }}>{t('bulk.not_now')}</button>
								</div>
							</div>
						{:else}
							<div class="flex flex-wrap gap-2">
								<button type="button" class={btnPrimary} disabled={busy || (restartKind === 'judge_cap' && bulkRestartCap(capInput, run.costCapUsd) === null)} aria-describedby={restartHint === null ? undefined : 'bulk-restart-hint'} onclick={() => restart()}>{t(restartKind === 'list' ? 'bulk.restart.list' : restartKind === 'read' ? 'bulk.restart.read' : 'bulk.restart.judge')}</button>
								<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
							</div>
						{/if}
						{#if restartHint !== null}
							<p id="bulk-restart-hint" class="text-sm text-text-muted" data-testid="bulk-restart-hint">{t(restartHint)}</p>
						{/if}
					{/if}
				</div>
				{/if}
			{:else if resumeKind !== null && resumeText}
				<div class={resumeSectionEmpty ? '' : 'space-y-3 border-t border-border pt-4'} data-testid="bulk-resume-section">
					<!-- After a start check that can never pass, nothing promises writing on: the halt's cause,
					     the reason, and the buttons stay. -->
					{#if resumeText.before && !resumeHopeless}
						<p class="text-sm">{@render hostText(resumeText.before)}</p>
					{/if}
					<!-- The support link stands under the sentence that names support, which comes before the check. -->
					{#if supportMail && !resumeHopeless}
						<p class="text-sm"><a href={supportMail} class="{btnPlain} inline-block">{t('bulk.halt.support_mail')}</a></p>
					{/if}
					{#if resumeKind === 'none'}
						<!-- An undo starts again from the page of the run it takes back: the words link to it where the run names it.
						     Not where the halt's own sentence says going on does not help and names the way. -->
						{#if bulkResumeNoneShown(run.haltKey)}
							<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-resume-none">{resumeWords!.none.before}{#if resumeWords!.none.link !== null}{#if run.sourceRunId !== null}<button type="button" class="underline text-accent hover:opacity-80" onclick={() => onOpen(run!.sourceRunId!)}>{resumeWords!.none.link}</button>{:else}{resumeWords!.none.link}{/if}{/if}{resumeWords!.none.after}</p>
						{/if}
						{#if resumeText.kept}
							<p class="text-sm text-text-muted" data-testid="bulk-resume-kept">{@render hostText(resumeText.kept)}</p>
						{/if}
					{:else if resumeKind === 'nothing'}
						<p class="text-sm">{@render hostText(resumeText.check ?? '')}</p>
					{:else if resumeHopeless}
						<!-- An undo refused because its run changed: what it took back stays, and the way on is on
						     the page of that run, which says whether a new undo is offered. -->
						{#if bulkStaleUndoKeeps(run, staleUndo)}
							<p class="text-sm" data-testid="bulk-resume-kept">{t('bulk.resume.kept_undo_stays')}</p>
						{/if}
						<p id="bulk-resume-hopeless" class="text-sm text-danger" tabindex="-1" bind:this={hopelessLine} data-testid="bulk-resume-hopeless">{hopelessReason}</p>
						{@render staleSource()}
						<div class="flex flex-wrap gap-2">
							<button type="button" class={btnPrimary} disabled aria-describedby="bulk-resume-hopeless">{resumeKind === 'check' ? t('bulk.resume.check') : resumeWords!.button}</button>
							<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
						</div>
					{:else}
						{#if resumeText.soFar}
							<p class="text-sm">{@render hostText(resumeText.soFar)}</p>
						{/if}
						{#if resumeKind === 'max'}
							<div class="text-sm space-y-1">
								{@render judgeSeenLine()}
								<label class="flex flex-wrap items-center gap-2">
									{t('bulk.probe.in_total')}
									<input type="number" class={inputClass} min={(run.maxTargets ?? 0) + 1} max={bulkApproveMost(run)} bind:value={maxTargets} aria-invalid={bulkResumeMax(maxTargets, run.maxTargets, bulkApproveMost(run)) === null} />
									{t('bulk.probe.targets')}
								</label>
								{#if bulkResumeMax(maxTargets, run.maxTargets, bulkApproveMost(run)) === null}
									<p class="text-danger">{tf('bulk.resume.max_more', { max: String(run.maxTargets ?? 0), all: String(bulkApproveMost(run)) })}</p>
								{/if}
							</div>
						{/if}
						{#if resumeText.check}
							<p class="text-sm">{@render hostText(resumeText.check)}</p>
						{/if}
						{#if resumeText.after}
							<p class="text-sm">{@render hostText(resumeText.after)}</p>
						{/if}
						{#if resumeText.kept}
							<p class="text-sm text-text-muted">{@render hostText(resumeText.kept)}</p>
						{/if}
						{#if resumeKind !== 'check'}
							<!-- The window sentence first: what the failures allow then hangs on it ("Dabei …"). -->
							<p class="text-sm" data-testid="bulk-resume-window">{resumeText.allows ? `${resumeWords!.window} ` : resumeWords!.window}{#if resumeText.allows}{@render hostText(resumeText.allows)}{/if}</p>
						{/if}
						{#if resumeSample && sample !== null}
							<!-- Writing on past the approval waits for the sample, as the approval and the probe do (U-591). -->
							<p class="text-sm rounded-[var(--radius-sm)] {sampleOpen ? 'bg-warning/10 border border-warning/30' : 'bg-bg-muted border border-border'} px-3 py-2" data-testid="bulk-sample">{bulkSampleBlockText(sample, false, view)}</p>
						{/if}
						{#if resumeConfirm}
							<!-- The same note as at the approval, and a confirmation of its own that names writing on: the form is unmeasured now, and the approval did not confirm it. -->
							<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-resume-unmeasured-note">{unmeasuredNote}</p>
							<label class="flex gap-2 items-start text-sm">
								<input type="checkbox" bind:checked={unmeasuredOk} class="mt-1" data-testid="bulk-resume-unmeasured-confirm" />
								<span>{t(undoWords('bulk.resume.unmeasured_confirm'))}</span>
							</label>
						{/if}
						{#if resumeKind !== 'check'}
							<!-- Checking again reads the unclear targets and sends nothing: no notice above it. -->
							{@render shopDataNotice('bulk-resume-shop-data')}
						{/if}
						<div class="flex flex-wrap gap-2">
							<button type="button" class={btnPrimary} disabled={busy || (resumeKind === 'max' && bulkResumeMax(maxTargets, run.maxTargets, bulkApproveMost(run)) === null) || (resumeSample && sampleOpen) || (resumeConfirm && !unmeasuredOk)}
								aria-describedby={[shopDataCheck !== null && resumeKind !== 'check' ? 'bulk-resume-shop-data' : '', resumeSample && (sampleOpen || sampleRefusal) ? 'bulk-resume-sample-first' : '', resumeConfirm && !unmeasuredOk ? 'bulk-resume-confirm-first' : ''].filter((x) => x !== '').join(' ') || undefined} onclick={resume}>{resumeKind === 'check' ? t('bulk.resume.check') : resumeWords!.button}</button>
							<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
						</div>
						{#if resumeConfirm && !unmeasuredOk}
							<p id="bulk-resume-confirm-first" class="text-xs text-text-subtle" data-testid="bulk-resume-confirm-first">{t(undoWords('bulk.resume.confirm_first'))}</p>
						{/if}
						{#if resumeSample && sampleRefusal && actionError}
							<p id="bulk-resume-sample-first" class="text-sm text-danger" data-testid="bulk-action-error">{actionError}</p>
						{:else if resumeSample && sampleOpen && sample !== null}
							<p id="bulk-resume-sample-first" class="text-xs text-text-subtle" data-testid="bulk-resume-sample-first">{bulkSampleFirstText(sample, false, view)}</p>
						{/if}
					{/if}
				</div>
				{#if canUndo}
					{@render undoOffer()}
				{/if}
			{:else if run.phase === 'previewed' && run.kind === 'apply'}
				<div class="space-y-3 border-t border-border pt-4">
					<!-- Nothing left to write is said by the heading, not only by the sentence below it (U-685). -->
					<h2 class="text-sm font-medium">{t(skipped.nothing ? 'bulk.approve.title_nothing' : 'bulk.approve.title')}</h2>
					{#if skipped.nothing}
						<!-- Nothing left to write: no note on what a write does, no button that cannot act. -->
						<!-- A run over products named by title shows the titles, which the sentences below speak of (U-676). -->
						{#if titledRun && listFilterText}{@render filterLineOf(listFilterText)}{/if}
						<p id="bulk-approve-nothing" class="text-sm">{skipped.text}</p>
						{#if titlesNotFoundText}<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-titles-not-found">{titlesNotFoundText}</p>{/if}
						<div class="flex flex-wrap gap-2">
							<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
						</div>
					{:else}
					{#if listFilterText}{@render filterLineOf(listFilterText)}{/if}{#if listStatusText}<p class="text-sm">{listStatusText}</p>{/if}
					{#if titlesNotFoundText}<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-titles-not-found">{titlesNotFoundText}</p>{/if}
					{#if host !== null && bulkTakesStartDomains(run)}
						<BulkStartDomains storeHost={host} editable={false} domains={run.startDomains ?? []} />
					{/if}
					{#if run.writeForm === 'unmeasured'}
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">{unmeasuredNote}</p>
						<label class="flex gap-2 items-start text-sm">
							<input type="checkbox" bind:checked={unmeasuredOk} class="mt-1" />
							<span>{unmeasuredConfirmation}</span>
						</label>
					{/if}
					{#if hiddenCount}
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-hidden-count">{hiddenCount}</p>
					{/if}
					{#if unsourcedCount}
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-unsourced-count">{unsourcedCount}{unsourcedSeen ? ' ' : ''}{#if unsourcedSeen}<span data-testid="bulk-unsourced-seen">{unsourcedSeen}</span>{/if}</p>
						{#if unsourcedMany}
							<p class="text-sm" data-testid="bulk-unsourced-many">{unsourcedMany}</p>
						{/if}
						{#if unsourcedDeselect}
							<button type="button" class="self-start text-sm rounded-[var(--radius-sm)] border border-border px-3 py-1.5 hover:bg-bg-muted disabled:opacity-50" disabled={busy} onclick={() => void deselectUnsourced()} data-testid="bulk-unsourced-deselect">{unsourcedDeselect}</button>
						{/if}
					{/if}
					{#if noDataCount}
						<!-- Under the U-532 line: these are not counted as written (U-543). -->
						<p class="text-sm rounded-[var(--radius-sm)] bg-bg-muted border border-border px-3 py-2" data-testid="bulk-no-data-count">{noDataCount}</p>
					{/if}
					{#if uncheckedCount}
						<p class="text-sm" data-testid="bulk-unchecked-count">{uncheckedCount}</p>
					{/if}
					{#if bulkIsShopifyHost(host)}
						<p class="text-sm">{t('bulk.approve.shopify_visible')}</p>
					{/if}
					{#if run.judgeSeen}
						<!-- Of the verdict rows, how many came on screen; until an earlier judged run on this host
						     and form was confirmed, the approval goes to at most the first run's size. -->
						{@render judgeSeenLine()}
					{/if}
					{#if sample !== null && sample.total > 0}
						<!-- Past the host's first judged run: the sample and the marked verdicts, read before the approval. -->
						<p class="text-sm rounded-[var(--radius-sm)] {sampleOpen ? 'bg-warning/10 border border-warning/30' : 'bg-bg-muted border border-border'} px-3 py-2" data-testid="bulk-sample">{bulkSampleBlockText(sample, true, view)}</p>
					{/if}
					{#if host !== null && !run.probeConfirmed}
						<!-- With one target to write, the first is the whole run: nothing is left to approve after it. -->
						<p class="text-sm">{t(bulkWriting(run) === 1 ? 'bulk.approve.only_one' : 'bulk.approve.one_first')}</p>
					{:else}
						<label class="flex items-center gap-2 text-sm">
							{t('bulk.approve.at_most')}
							<input type="number" class={inputClass} min="1" max={bulkApproveMost(run)} bind:value={maxTargets} />
							{t('bulk.approve.targets_write')}
						</label>
					{/if}
					{#if spreadKind !== null && shownTargets.length < targets.length}
						<!-- The approval is for the whole run, the table may show part of it (U-417): of every verdict
						     of the run, however the table folds the unchanged ones. -->
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-approve-filtered">{tf('bulk.approve.filtered', { n: String(shownTargets.length), m: String(targets.length) })} <button type="button" class="block sm:inline whitespace-nowrap underline text-accent hover:opacity-80" data-testid="bulk-approve-filtered-all" onclick={() => showAllAtApproval()}>{t('bulk.outliers.spread.show_all')}</button></p>
					{/if}
					{#if run.connectedBy}
						<!-- Directly above the button: whose connection the write goes through, where a mandate set it up. -->
						<p class="text-sm" data-bulk-connected-by>{tf('bulk.approve.connected_by', { provider: markHidden(run.connectedBy.provider), person: markHidden(run.connectedBy.by ?? t('takeover.connection_someone')) })}</p>
					{/if}
					{@render shopDataNotice('bulk-approve-shop-data')}
					{#if notShown > 0}
						<!-- Directly over the button: what the page has shown, never what was read. -->
						<p class="text-sm" data-testid="bulk-approve-not-shown">{bulkNotShownText(unfolded.length, notShown, bulkNumberLocale(getLocale()), view)}</p>
					{/if}
					<div class="flex flex-wrap gap-2">
						<button type="button" class={btnPrimary} bind:this={approveButton}
							disabled={busy || hopelessReason !== null || sampleOpen || (run.writeForm === 'unmeasured' && !unmeasuredOk)}
							aria-describedby={hopelessReason !== null ? 'bulk-approve-hopeless' : [shopDataCheck !== null ? 'bulk-approve-shop-data' : '', sampleOpen || sampleRefusal ? 'bulk-approve-sample-first' : '', run.writeForm === 'unmeasured' && !unmeasuredOk ? 'bulk-approve-confirm-first' : ''].filter((x) => x !== '').join(' ') || undefined}
							onclick={() => approve(host !== null && !run!.probeConfirmed)}>
							{host !== null && !run.probeConfirmed ? t(bulkWriting(run) === 1 ? 'bulk.approve.write_only' : 'bulk.approve.write_one') : t('bulk.approve.approve')}
						</button>
						<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
					</div>
					{#if unsourcedRefusal && unsourcedRefusalLive}
						<p class="text-sm text-danger" data-testid="bulk-action-error">{unsourcedRefusalLive}</p>
					{/if}
					{#if hopelessReason !== null}
						<p id="bulk-approve-hopeless" class="text-sm text-danger" tabindex="-1" bind:this={hopelessLine} data-testid="bulk-approve-hopeless">{hopelessReason}</p>
					{:else}
						{#if sampleRefusal && actionError}
							<!-- Refused for its sample: the refusal says it, under the button, in place of the hint. -->
							<p id="bulk-approve-sample-first" class="text-sm text-danger" data-testid="bulk-action-error">{actionError}</p>
						{:else if sampleOpen && sample !== null}
							<p id="bulk-approve-sample-first" class="text-xs text-text-subtle" data-testid="bulk-approve-sample-first">{bulkSampleFirstText(sample, true, view)}</p>
						{/if}
						{#if run.writeForm === 'unmeasured' && !unmeasuredOk}
							<p id="bulk-approve-confirm-first" class="text-xs text-text-subtle">{t('bulk.approve.confirm_first')}</p>
						{/if}
					{/if}
					{/if}
				</div>
			{:else if atProbe && run.probe}
				<div class="space-y-3 border-t border-border pt-4">
					<h2 class="text-sm font-medium">{t('bulk.probe.title')}</h2>
					<p class="text-sm" data-testid="bulk-probe-explain">{#if run.probe.fields.length > 0}{@render placed(run.probe.found === true ? 'bulk.probe.explain_found' : 'bulk.probe.explain', run.probe.fields, probeWoo)}{:else}{@render placed(run.probe.found === true ? 'bulk.probe.explain_found_whole' : 'bulk.probe.explain_whole')}{/if}</p>
					{#if hiddenCount}
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-hidden-count">{hiddenCount}</p>
					{/if}
					{#if uncheckedCount}
						<p class="text-sm" data-testid="bulk-unchecked-count">{uncheckedCount}</p>
					{/if}
					{#if probeName?.adminUrl}
						<a class="text-sm underline underline-offset-4 hover:text-text" href={probeName.adminUrl} target="_blank" rel="noopener noreferrer" title={t('bulk.target.open_admin')} data-testid="bulk-probe-admin">{probeLabel}<span aria-hidden="true"> ↗</span></a>
					{/if}
					<label class="flex gap-2 items-start text-sm">
						<input type="checkbox" bind:checked={probeOk} class="mt-1" />
						<span data-testid="bulk-probe-confirm">{@render placed(run.probe.fields.length > 0 ? 'bulk.probe.confirm' : 'bulk.probe.confirm_whole')}{#if run.probe.widens === true}{SENTENCE_GAP}{@render placed('bulk.probe.confirm_measured')}{/if}</span>
					</label>
					{@render judgeSeenLine()}
					{#if sample !== null && sample.total > 0}
						<p class="text-sm rounded-[var(--radius-sm)] {sampleOpen ? 'bg-warning/10 border border-warning/30' : 'bg-bg-muted border border-border'} px-3 py-2" data-testid="bulk-sample">{bulkSampleBlockText(sample, false, view)}</p>
					{/if}
					<label class="flex items-center gap-2 text-sm">
						{t('bulk.probe.in_total')}
						<input type="number" class={inputClass} min="1" max={bulkApproveMost(run)} bind:value={maxTargets} />
						{t('bulk.probe.targets')}
					</label>
					{#if probeConfirm}
						<!-- Writing on past the probe asks for the confirmation of the unmeasured form no approval gave: the same note and statement as at writing on, sent with the one click. -->
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-probe-unmeasured-note">{unmeasuredNote}</p>
						<label class="flex gap-2 items-start text-sm">
							<input type="checkbox" bind:checked={unmeasuredOk} class="mt-1" data-testid="bulk-probe-unmeasured-confirm" />
							<span>{t(undoWords('bulk.resume.unmeasured_confirm'))}</span>
						</label>
					{/if}
					{@render shopDataNotice('bulk-probe-shop-data')}
					<div class="flex flex-wrap gap-2">
						<button type="button" class={btnPrimary} disabled={busy || !probeOk || hopelessReason !== null || sampleOpen || (probeConfirm && !unmeasuredOk)}
							aria-describedby={hopelessReason !== null ? 'bulk-probe-hopeless' : [shopDataCheck !== null ? 'bulk-probe-shop-data' : '', sampleOpen || sampleRefusal ? 'bulk-probe-sample-first' : !probeOk ? 'bulk-probe-tick-first' : probeConfirm && !unmeasuredOk ? 'bulk-probe-confirm-first' : ''].filter((x) => x !== '').join(' ') || undefined} onclick={confirmProbeAndResume}>{t('bulk.probe.continue')}</button>
						<button type="button" class={btnPlain} disabled={busy} onclick={planUndo}>{t('bulk.probe.undo_one')}</button>
					</div>
					{#if hopelessReason === null && sampleRefusal && actionError}
						<p id="bulk-probe-sample-first" class="text-sm text-danger" data-testid="bulk-action-error">{actionError}</p>
					{:else if hopelessReason === null && sampleOpen && sample !== null}
						<p id="bulk-probe-sample-first" class="text-xs text-text-subtle" data-testid="bulk-probe-sample-first">{bulkSampleFirstText(sample, false, view)}</p>
					{:else if hopelessReason === null && !probeOk}
						<!-- The sample first; once it was seen, what still holds the button is the tick. -->
						<p id="bulk-probe-tick-first" class="text-xs text-text-subtle" data-testid="bulk-probe-tick-first">{t('bulk.probe.tick_first')}</p>
					{:else if hopelessReason === null && probeConfirm && !unmeasuredOk}
						<p id="bulk-probe-confirm-first" class="text-xs text-text-subtle" data-testid="bulk-probe-confirm-first">{t(undoWords('bulk.resume.confirm_first'))}</p>
					{/if}
					{#if hopelessReason !== null}
						<p id="bulk-probe-hopeless" class="text-sm text-danger" tabindex="-1" bind:this={hopelessLine} data-testid="bulk-probe-hopeless">{hopelessReason}</p>
					{/if}
				</div>
			{:else if run.kind === 'undo' && run.phase === 'previewed'}
				<div class="space-y-3 border-t border-border pt-4">
					<h2 class="text-sm font-medium">{t('bulk.undo.approve_title')}</h2>
					<!-- The targets that get a value back are in the table above, each with the markup it writes
					     back; the entries the source created are listed here. With nothing left to write, the
					     sentence says why the approval is locked. Refused as stale, the undo gets no value back
					     anywhere and deletes nothing, so the sentences that say it would are gone; the entries
					     stand on the run it takes back, which its way on opens. -->
					{#if !staleUndo}
						<p id="bulk-undo-approve-explain" class="text-sm" data-testid="bulk-undo-approve-explain">{bulkUndoApproveText(run, i18n, { tookOut: undoTookOut, listed: listed.length > 0 })}</p>
					{/if}
					{#if run.changes.delete > 0 && !staleUndo}
						<div class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2">
							<p data-testid="bulk-undo-creates">{run.changes.delete === 1 ? t('bulk.undo.creates_one') : tf('bulk.undo.creates', { k: String(run.changes.delete) })}</p>
							<ul class="list-disc pl-5 mt-1">
								{#each creates as c (c.seq)}<li>{@render targetName(c)}</li>{/each}
							</ul>
						</div>
					{/if}
					{#if undoConfirm && !staleUndo}
						<!-- The form the undo writes is unmeasured now, and no approval of its chain confirmed it: the approval's note and statement. -->
						<p class="text-sm rounded-[var(--radius-sm)] bg-warning/10 border border-warning/30 px-3 py-2" data-testid="bulk-undo-unmeasured-note">{unmeasuredNote}</p>
						<label class="flex gap-2 items-start text-sm">
							<input type="checkbox" bind:checked={unmeasuredOk} class="mt-1" data-testid="bulk-undo-unmeasured-confirm" />
							<span>{unmeasuredConfirmation}</span>
						</label>
					{/if}
					<div class="flex flex-wrap gap-2">
						<!-- The ledger refuses an approval with nothing to write (`nothing_to_apply`): every target that would get a value back taken out, or every target refused. -->
						<button type="button" class={btnPrimary} disabled={busy || hopelessReason !== null || creates.length !== run.changes.delete || bulkWriting(run) === 0 || (undoConfirm && !unmeasuredOk)}
							aria-describedby={hopelessReason !== null ? 'bulk-approve-hopeless' : bulkWriting(run) === 0 ? 'bulk-undo-approve-explain' : undoConfirm && !unmeasuredOk ? 'bulk-undo-confirm-first' : undefined} onclick={approveUndo}>{t('bulk.undo.approve')}</button>
						<button type="button" class={btnPlain} onclick={onBack}>{t('bulk.not_now')}</button>
					</div>
					{#if hopelessReason !== null}
						<p id="bulk-approve-hopeless" class="text-sm text-danger" tabindex="-1" bind:this={hopelessLine} data-testid="bulk-approve-hopeless">{hopelessReason}</p>
						{@render staleSource()}
					{:else if undoConfirm && !unmeasuredOk && bulkWriting(run) > 0}
						<p id="bulk-undo-confirm-first" class="text-xs text-text-subtle" data-testid="bulk-undo-confirm-first">{t('bulk.approve.confirm_first')}</p>
					{/if}
					{#if undoUnmeasuredRefusal}
						<p class="text-sm text-danger" data-testid="bulk-action-error">{actionError}</p>
					{/if}
				</div>
			{:else if canUndo}
				{@render undoOffer()}
			{/if}

			<!-- Discarding a run before its approval: the owner's alone, never red, since lynox
			     writes nothing by it (U-324). A mandate asks the owner. -->
			{#if ownerActs && (run.phase === 'planned' || run.phase === 'previewed')}
				<div class="mt-3" data-testid="bulk-discard">
					{#if confirmingDiscard}
						<div role="group" aria-labelledby="bulk-discard-title" class="space-y-2 rounded border border-border p-3">
							<h3 id="bulk-discard-title" class="text-sm font-medium">{t('bulk.discard.confirm_title')}</h3>
							<p class="text-sm">{t('bulk.discard.confirm_text')}</p>
							<div class="flex flex-wrap gap-2">
								<button type="button" class={btnPlain} disabled={busy} onclick={discard} data-testid="bulk-discard-confirm">{t('bulk.discard.button')}</button>
								<button type="button" class={btnPlain} onclick={() => { confirmingDiscard = false; }}>{t('bulk.discard.cancel')}</button>
							</div>
						</div>
					{:else}
						<button type="button" class={btnPlain} disabled={busy} onclick={() => { confirmingDiscard = true; }} data-testid="bulk-discard-open">{t('bulk.discard.button')}</button>
					{/if}
				</div>
			{/if}
			{#if actionError && !sampleRefusal && !unsourcedRefusal && !undoUnmeasuredRefusal}
				<p class="text-sm text-danger" data-testid="bulk-action-error">{#if actionError.includes(VALUE_OPEN)}<MarkedLine text={actionError} mono={false} />{:else}{actionError}{/if}</p>
			{/if}
		</section>
	{/if}
</div>
