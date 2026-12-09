// === Inbox store ===
//
// Talks to the engine's `/api/inbox/*` surface (shipped in #266). The
// types are the on-the-wire JSON shape — keep them in sync with
// `core/src/integrations/inbox/state.ts` `InboxItem` + audit / counts.
//
// Phase 1b ships the Needs-You zone only; the other two zones reuse the
// same fetcher with a different bucket filter once their views land.

import {
	refreshItemBody as apiRefreshItemBody,
	type RefreshBodyFailure,
} from '../api/inbox-body.js';

export type { RefreshBodyFailure };
import { getApiBase } from '../config.svelte.js';
import { t, tf } from '../i18n.svelte.js';
import { addToast } from './toast.svelte.js';

export type InboxBucket = 'requires_user' | 'draft_ready' | 'auto_handled';
/**
 * UI-level zone: real backend buckets PLUS the synthetic 'snoozed' view.
 * Backend doesn't know about 'snoozed' — it's a `snoozedOnly=true` filter
 * over all buckets. Phase 4 replaces this with first-class `pending`.
 */
export type InboxZone = InboxBucket | 'snoozed';
export type InboxChannel = 'email';
export type InboxUserAction = 'archived' | 'replied' | 'snoozed' | 'unhandled';

export interface InboxItem {
	id: string;
	tenantId: string;
	accountId: string;
	channel: InboxChannel;
	threadKey: string;
	bucket: InboxBucket;
	confidence: number;
	reasonDe: string;
	classifiedAt: string; // ISO
	classifierVersion: string;
	userAction?: InboxUserAction | undefined;
	userActionAt?: string | undefined;
	draftId?: string | undefined;
	snoozeUntil?: string | undefined;
	snoozeCondition?: string | undefined;
	unsnoozeOnReply: boolean;
	// v11 envelope metadata — pre-v11 rows expose '' / undefined until the
	// operator-driven backfill endpoint (POST /api/inbox/backfill-metadata)
	// fills them in place.
	fromAddress: string;
	fromName?: string | undefined;
	subject: string;
	mailDate?: string | undefined; // ISO
	snippet?: string | undefined;
	messageId?: string | undefined;
	inReplyTo?: string | undefined;
	notifyOnUnsnooze?: boolean | undefined;
	notifiedAt?: string | undefined; // ISO
	/** The rule that filed this item; absent when none did, or once that rule is deleted. */
	matchedRuleId?: string | undefined;
	/** The rule that named this item but was not applied, or null when none was withheld. */
	ruleWithheld?: InboxRuleWithheld | null | undefined;
	/** Mail that came into the thread after this item's own mail while it is open; absent when none. */
	followUps?: InboxItemFollowUps | undefined;
	/** The prefilter rule the item's own mail met; `'bounce'` for a delivery failure notice. */
	prefilterRule?: string | undefined;
	/** For an item a delivery failure notice created: the newest mail of its thread after it,
	 *  which the list row shows in place of the notice. Absent when there is none. */
	shown?: InboxItemShown | undefined;
}

/** The mail the list row shows for an item a delivery failure notice created. Every field comes
 *  from that one mail; name and subject are absent when it reads as sensitive. */
export interface InboxItemShown {
	/** Thread-message row id, as `followUps.latestMessageId` names one. */
	id: string;
	fromAddress: string;
	fromName?: string | undefined;
	subject?: string | undefined;
	messageId: string;
	mailDate?: string | undefined; // ISO
	sensitive: boolean;
}

/** How many mails came into an open item's thread after its own mail, and the newest one's
 *  date, sender name (absent when that mail reads as sensitive) and thread-message row id. */
export interface InboxItemFollowUps {
	count: number;
	latestAt?: string | undefined; // ISO
	latestFromName?: string | undefined;
	latestMessageId: string;
}

/** Why a rule that named a mail was not applied, so the mail is shown instead. */
export type InboxRuleWithheldReason =
	| 'rule_withheld_sensitive'
	| 'rule_withheld_classifier'
	| 'rule_withheld_unchecked'
	| 'forwarded_by_person';

/** A rule withheld on an item, as it was when it was withheld. */
export interface InboxRuleWithheld {
	/** Null once the rule is deleted. */
	id: string | null;
	/** The rule's name when it was withheld; null when it had none. */
	name: string | null;
	reason: InboxRuleWithheldReason;
	/**
	 * What the rule matched. `from` or `list_id` with a classifier or unchecked reason: a fixed rule
	 * held back for the classifier's check, on the sender because the receiving server did not
	 * confirm it, on the list-id always. Null or absent on
	 * items from before the engine kept it: a description rule held back by the classifier, or a
	 * rule of any kind held back on a sensitive mail.
	 */
	matcherKind?: 'from' | 'subject_contains' | 'list_id' | 'matches_description' | null | undefined;
}

export interface InboxCounts {
	requires_user: number;
	draft_ready: number;
	auto_handled: number;
}

export interface InboxAuditEntry {
	id: string;
	tenantId: string;
	itemId: string;
	action: string;
	actor: string;
	payloadJson: string;
	createdAt: string;
}

// Cold-start wire shapes mirror `core/src/integrations/inbox/cold-start{,-tracker}.ts`.
// Update in lockstep when the API envelope changes.
export interface ColdStartProgress {
	accountId: string;
	uniqueThreads: number;
	enqueued: number;
	capped: boolean;
	capValue: number;
}

export interface ColdStartReport {
	accountId: string;
	uniqueThreads: number;
	enqueued: number;
	cappedAt: number | null;
	rejectedByQueue: number;
	estimatedCostUSD: number;
}

export interface ColdStartActiveEntry {
	accountId: string;
	status: 'running';
	startedAt: string;
	progress: ColdStartProgress | null;
}

export interface ColdStartRecentEntry {
	accountId: string;
	status: 'completed' | 'failed';
	startedAt: string;
	finishedAt: string;
	report: ColdStartReport | null;
	error: string | null;
}

export interface ColdStartSnapshot {
	active: ColdStartActiveEntry[];
	recent: ColdStartRecentEntry[];
}

const ZERO_COUNTS: InboxCounts = { requires_user: 0, draft_ready: 0, auto_handled: 0 };
const EMPTY_COLD_START: ColdStartSnapshot = { active: [], recent: [] };

let counts = $state<InboxCounts>(ZERO_COUNTS);
let snoozedCount = $state(0);
/** Rules the assistant proposed that wait for confirmation, over all accounts. */
let rulesPending = $state(0);
/** The same per account id; an account with none is left out. */
let rulesPendingByAccount = $state<Record<string, number>>({});
/** The rule whose items the bucket lists show, or null for all items. */
let ruleFilter = $state<string | null>(null);
let itemsByBucket = $state<Record<InboxBucket, InboxItem[]>>({
	requires_user: [],
	draft_ready: [],
	auto_handled: [],
});
let snoozedItems = $state<InboxItem[]>([]);
let loadingBucket = $state<InboxBucket | null>(null);
let loadingSnoozed = $state(false);
/** Top-level availability flag — flips to false once `/api/inbox/counts` returns 503. */
let available = $state(true);
let coldStart = $state<ColdStartSnapshot>(EMPTY_COLD_START);
let dismissedColdStart = $state<Record<string, true>>({});

export interface UndoableAction {
	kind: 'archive' | 'snooze';
	itemId: string;
}
let lastAction = $state<UndoableAction | null>(null);

// ── Bulk selection + undo (PRD-INBOX-PHASE-3 §"Bulk Actions") ──────────────

export type BulkAction = 'archived' | 'snoozed' | 'unhandled';

export interface BulkActionResult {
	bulkId: string;
	action: BulkAction;
	itemCount: number;
}

let selectedForBulk = $state(new Set<string>());
let lastSelectedId = $state<string | null>(null);

export function getSelectedForBulk(): ReadonlySet<string> {
	return selectedForBulk;
}

export function isSelectedForBulk(id: string): boolean {
	return selectedForBulk.has(id);
}

export function getSelectionCount(): number {
	return selectedForBulk.size;
}

/**
 * Toggle a single item. With `shift=true` and a previously-selected
 * anchor, select the inclusive range from the anchor to this id
 * across the given ordered list (the visible bucket).
 */
export function toggleBulkSelection(
	id: string,
	visibleOrderedIds: ReadonlyArray<string>,
	shift = false,
): void {
	const next = new Set(selectedForBulk);
	if (shift && lastSelectedId !== null) {
		const from = visibleOrderedIds.indexOf(lastSelectedId);
		const to = visibleOrderedIds.indexOf(id);
		if (from >= 0 && to >= 0) {
			const [lo, hi] = from < to ? [from, to] : [to, from];
			for (let i = lo; i <= hi; i += 1) next.add(visibleOrderedIds[i]!);
			selectedForBulk = next;
			return;
		}
	}
	if (next.has(id)) {
		next.delete(id);
	} else {
		next.add(id);
	}
	selectedForBulk = next;
	lastSelectedId = id;
}

export function clearBulkSelection(): void {
	selectedForBulk = new Set();
	lastSelectedId = null;
}

/**
 * Apply a bulk action to all currently-selected items. Optimistic UI
 * update: items are removed from their current bucket before the
 * server confirms — the UNDO path restores them if the user clicks
 * "Undo" within the 60s window.
 */
export async function applyBulkAction(action: BulkAction): Promise<BulkActionResult | null> {
	const ids = Array.from(selectedForBulk);
	if (ids.length === 0) return null;
	const res = await fetch(`${getApiBase()}/inbox/items/bulk-action`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ids, action }),
	});
	if (!res.ok) {
		addToast(t('inbox.error_bulk_action'), 'error');
		return null;
	}
	const data = (await res.json()) as { bulkId: string; applied: string[]; skipped: { id: string; reason: string }[] };
	// A bulk action is the newer action on these items: an earlier hide's toast no longer undoes them.
	for (const id of data.applied) hiddenByToast.delete(id);
	// Optimistic removal from each bucket.
	for (const bucket of ['requires_user', 'draft_ready', 'auto_handled'] as const) {
		itemsByBucket[bucket] = itemsByBucket[bucket].filter((i) => !data.applied.includes(i.id));
	}
	const result: BulkActionResult = {
		bulkId: data.bulkId,
		action,
		itemCount: data.applied.length,
	};
	clearBulkSelection();
	void loadInboxCounts();
	return result;
}

/** Reverse the bulk and refresh affected views. */
export async function undoBulk(bulkId: string, currentZone: InboxBucket): Promise<boolean> {
	const res = await fetch(`${getApiBase()}/inbox/undo/${encodeURIComponent(bulkId)}`, {
		method: 'POST',
	});
	if (!res.ok) {
		addToast(t('inbox.error_bulk_undo'), 'error');
		return false;
	}
	// Which items the undo touched is not in the answer, so every pending hide toast loses its undo,
	// those of items outside this bulk too: a missing undo is better than one over a restored state.
	hiddenByToast.clear();
	// Items that changed since the bulk action stay as they are; say so, with the real numbers.
	const body = (await res.json().catch(() => ({}))) as { reverted?: unknown; skipped?: unknown };
	if (typeof body.skipped === 'number' && body.skipped > 0 && typeof body.reverted === 'number') {
		addToast(tf('inbox.bulk_undo_skipped', { restored: String(body.reverted), skipped: String(body.skipped) }), 'info');
	}
	void loadInboxCounts();
	void loadInboxItems(currentZone);
	return true;
}

// ── Reading-Pane wire shapes ───────────────────────────────────────────────
//
// Backed by GET /api/inbox/items/:id/full and :id/thread. The store keeps
// the open-item state separate from `itemsByBucket` so closing the pane
// (or switching buckets) doesn't churn the list.

export interface InboxFullBody {
	md: string;
	source: 'cache' | 'missing';
	fetchedAt?: string | undefined; // ISO
}

export interface InboxItemFull {
	item: InboxItem;
	body: InboxFullBody;
}

export type InboxMessageDirection = 'inbound' | 'outbound' | 'unknown';

export interface InboxThreadMessage {
	id: string;
	tenantId: string;
	accountId: string;
	threadKey: string;
	messageId: string;
	inReplyTo?: string | undefined;
	fromAddress: string;
	fromName?: string | undefined;
	toJson?: string | undefined;
	ccJson?: string | undefined;
	subject: string;
	bodyMd?: string | undefined;
	mailDate?: string | undefined; // ISO
	snippet?: string | undefined;
	direction: InboxMessageDirection;
	fetchedAt: string; // ISO
	inboxItemId?: string | undefined;
	/** A received message the inbox kept without its text because it read as confidential. */
	confidential?: boolean | undefined;
}

export interface InboxThreadResponse {
	messages: InboxThreadMessage[];
	partial: boolean;
}

let selectedItemId = $state<string | null>(null);
let selectedFull = $state<InboxItemFull | null>(null);
let selectedThread = $state<InboxThreadResponse | null>(null);
let loadingSelected = $state(false);

export function getInboxCounts(): InboxCounts {
	return counts;
}

export function getInboxItems(bucket: InboxBucket): InboxItem[] {
	return itemsByBucket[bucket];
}

export function isLoading(bucket: InboxBucket): boolean {
	return loadingBucket === bucket;
}

export function isInboxAvailable(): boolean {
	return available;
}

export function getColdStartSnapshot(): ColdStartSnapshot {
	return coldStart;
}

/**
 * Visible active runs after honoring user-dismissals. A dismissal is keyed
 * by accountId so a new run on the same account re-shows the banner.
 */
export function getVisibleColdStartActive(): ColdStartActiveEntry[] {
	return coldStart.active.filter((a) => dismissedColdStart[a.accountId] !== true);
}

/**
 * Recently-completed runs that the user has not dismissed. Used to flash
 * a "Imported N threads ≈ $X" confirmation post-completion.
 */
export function getVisibleColdStartRecent(): ColdStartRecentEntry[] {
	return coldStart.recent.filter((r) => dismissedColdStart[r.accountId] !== true);
}

export function dismissColdStartForAccount(accountId: string): void {
	dismissedColdStart = { ...dismissedColdStart, [accountId]: true };
}

export function getLastAction(): UndoableAction | null {
	return lastAction;
}

// ── Reclassification banner ─────────────────────────────────────────────────
//
// PRD-INBOX-PHASE-3 §"Re-Classification mid-read": when the background
// classifier re-buckets items, show a banner with "N items moved, refresh?".
// PR 3b ships the plumbing — `notifyReclassifyBatch` is called from a
// future PR 3c signal source (classifier diff watcher). The banner UI in
// InboxView reads `getReclassifyBanner()` and clears via dismiss/refresh.

export interface ReclassifyBatch {
	/** How many items moved buckets in this batch. */
	count: number;
	/** Stable per-batch id so a second dismissal doesn't suppress a later batch. */
	batchId: string;
}

let reclassifyBanner = $state<ReclassifyBatch | null>(null);
let dismissedReclassifyBatchIds = new Set<string>();

export function getReclassifyBanner(): ReclassifyBatch | null {
	return reclassifyBanner;
}

export function notifyReclassifyBatch(count: number, batchId: string): void {
	if (count <= 0) return;
	if (dismissedReclassifyBatchIds.has(batchId)) return;
	reclassifyBanner = { count, batchId };
}

export function dismissReclassifyBanner(): void {
	if (reclassifyBanner !== null) {
		dismissedReclassifyBatchIds.add(reclassifyBanner.batchId);
	}
	reclassifyBanner = null;
}

// ── Reading-Pane store API ─────────────────────────────────────────────────

export function getSelectedItemId(): string | null {
	return selectedItemId;
}

export function getSelectedFull(): InboxItemFull | null {
	return selectedFull;
}

export function getSelectedThread(): InboxThreadResponse | null {
	return selectedThread;
}

export function isSelectedLoading(): boolean {
	return loadingSelected;
}

/**
 * Open an item in the Reading-Pane. Sets `selectedItemId` immediately so
 * the pane can render a skeleton; fetches `/full` then `/thread` async.
 * Last-write-wins on rapid clicks via the captured `requestId` guard so
 * a slow `/full` for an earlier click can't overwrite the current view.
 */
let _openRequestId = 0;
export async function openItem(id: string): Promise<void> {
	const requestId = ++_openRequestId;
	selectedItemId = id;
	selectedFull = null;
	selectedThread = null;
	loadingSelected = true;
	try {
		const [fullRes, threadRes] = await Promise.all([
			fetch(`${getApiBase()}/inbox/items/${encodeURIComponent(id)}/full`),
			fetch(`${getApiBase()}/inbox/items/${encodeURIComponent(id)}/thread`),
		]);
		// Stale-response guard: a newer openItem() bumped the request id.
		if (requestId !== _openRequestId) return;
		if (fullRes.ok) {
			selectedFull = (await fullRes.json()) as InboxItemFull;
		}
		if (threadRes.ok) {
			selectedThread = (await threadRes.json()) as InboxThreadResponse;
		}
	} catch {
		// Network error — pane will show its empty/error state via getters.
	} finally {
		if (requestId === _openRequestId) loadingSelected = false;
	}
}

export function closeItem(): void {
	selectedItemId = null;
	selectedFull = null;
	selectedThread = null;
	loadingSelected = false;
	_openRequestId += 1; // cancel any in-flight load
}

/**
 * Refresh the body cache for the currently-selected item — pulls the full
 * mail body from the provider and updates `selectedFull.body.md`. Used by
 * the reading pane's ↻ button so the user can see the full email after
 * landing on the cached snippet from classify-time.
 */
export async function refreshSelectedItemBody(): Promise<
	{ ok: true } | { ok: false; reason: RefreshBodyFailure }
> {
	const itemId = selectedItemId;
	if (!itemId) return { ok: false, reason: { kind: 'aborted' } };
	const result = await apiRefreshItemBody(getApiBase(), itemId);
	if (selectedItemId !== itemId) return { ok: false, reason: { kind: 'aborted' } };
	if (!result.ok) return result;
	if (selectedFull && selectedFull.item.id === itemId) {
		selectedFull = {
			...selectedFull,
			body: { md: result.bodyMd, source: 'cache', fetchedAt: new Date().toISOString() },
		};
	}
	return { ok: true };
}

/** Load per-bucket counts. Returns false when the runtime is not wired (flag off). */
export async function loadInboxCounts(): Promise<boolean> {
	try {
		const res = await fetch(`${getApiBase()}/inbox/counts`);
		if (res.status === 503) {
			available = false;
			return false;
		}
		if (!res.ok) return false;
		const data = (await res.json()) as { counts: InboxCounts; snoozed?: number; rulesPending?: number; rulesPendingByAccount?: unknown };
		counts = { ...ZERO_COUNTS, ...data.counts };
		snoozedCount = data.snoozed ?? 0;
		rulesPending = typeof data.rulesPending === 'number' && data.rulesPending > 0 ? data.rulesPending : 0;
		rulesPendingByAccount = pendingByAccount(data.rulesPendingByAccount);
		available = true;
		return true;
	} catch {
		return false;
	}
}

/** Snoozed-zone listing. Items sleeping with `snooze_until > now`, ordered by wake time ASC. */
export async function loadSnoozedItems(limit = 50, offset = 0): Promise<void> {
	loadingSnoozed = true;
	try {
		const params = new URLSearchParams({
			snoozedOnly: 'true',
			limit: String(limit),
			offset: String(offset),
		});
		const res = await fetch(`${getApiBase()}/inbox/items?${params.toString()}`);
		if (res.status === 503) {
			available = false;
			snoozedItems = [];
			return;
		}
		if (!res.ok) {
			addToast(t('inbox.error_load'), 'error');
			return;
		}
		const data = (await res.json()) as { items: InboxItem[] };
		snoozedItems = data.items;
	} catch {
		addToast(t('inbox.error_load'), 'error');
	} finally {
		loadingSnoozed = false;
	}
}

export function getSnoozedItems(): InboxItem[] {
	return snoozedItems;
}

export function isLoadingSnoozed(): boolean {
	return loadingSnoozed;
}

export function getSnoozedCount(): number {
	return snoozedCount;
}

/** How many rules the assistant proposed wait for confirmation, over all accounts. */
export function getRulesPendingCount(): number {
	return rulesPending;
}

/** How many proposals wait per account id; an account with none is not in it. */
export function getRulesPendingByAccount(): Readonly<Record<string, number>> {
	return rulesPendingByAccount;
}

/** The per-account counts of a counts body: positive whole numbers only, anything else dropped. */
function pendingByAccount(raw: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
	for (const [id, n] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof n === 'number' && Number.isInteger(n) && n > 0) out[id] = n;
	}
	return out;
}

/** The label of the count next to the rules entry: neutral, as a mandate sees it too. */
export function rulesPendingLabel(count: number): string {
	return count === 1 ? t('inbox.rules_pending_count_one') : tf('inbox.rules_pending_count', { count: String(count) });
}

/** A rule id as the server accepts it in `?ruleId=` (`rul_…`). */
const RULE_ID = /^rul_[A-Za-z0-9_-]{1,64}$/;

/**
 * Show only the items of one rule in the bucket lists, or all again with null. An id the server
 * would refuse is dropped. Every later load of a bucket keeps the filter until it is cleared.
 */
export function setInboxRuleFilter(ruleId: string | null): void {
	ruleFilter = ruleId !== null && RULE_ID.test(ruleId) ? ruleId : null;
}

export function getInboxRuleFilter(): string | null {
	return ruleFilter;
}

export async function loadInboxItems(
	bucket: InboxBucket,
	limit = 50,
	offset = 0,
	q?: string,
): Promise<void> {
	loadingBucket = bucket;
	try {
		const params = new URLSearchParams({
			bucket,
			limit: String(limit),
			offset: String(offset),
		});
		if (q !== undefined && q.length > 0) params.set('q', q);
		if (ruleFilter !== null) params.set('ruleId', ruleFilter);
		const res = await fetch(`${getApiBase()}/inbox/items?${params.toString()}`);
		if (res.status === 503) {
			available = false;
			itemsByBucket[bucket] = [];
			return;
		}
		if (!res.ok) {
			addToast(t('inbox.error_load'), 'error');
			return;
		}
		const data = (await res.json()) as { items: InboxItem[] };
		itemsByBucket[bucket] = data.items;
	} catch {
		addToast(t('inbox.error_load'), 'error');
	} finally {
		// Only clear if we still own the slot — a faster zone switch can
		// have already started a new load and reassigned loadingBucket.
		if (loadingBucket === bucket) loadingBucket = null;
	}
}

/**
 * Apply a user action (hide / reply / snooze / clear-to-unhandled).
 * Pass `null` to undo a prior action. Optimistic — rolls back on error.
 * Returns true when the server accepted the action.
 */
export async function setItemAction(
	id: string,
	action: InboxUserAction | null,
	at?: Date | undefined,
): Promise<boolean> {
	const found = findItemAcrossBuckets(id);
	const snapshot = found
		? { userAction: found.item.userAction, userActionAt: found.item.userActionAt }
		: null;
	if (found) {
		found.item.userAction = action ?? undefined;
		found.item.userActionAt = action ? (at ?? new Date()).toISOString() : undefined;
	}
	const res = await fetch(`${getApiBase()}/inbox/items/${encodeURIComponent(id)}/action`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ action, at: at?.toISOString() }),
	});
	if (!res.ok) {
		addToast(t('inbox.error_action'), 'error');
		if (found && snapshot) {
			found.item.userAction = snapshot.userAction;
			found.item.userActionAt = snapshot.userActionAt;
		}
		return false;
	}
	// A hide's toast undoes that hide only while it is the item's latest action.
	const hide = action === 'archived' ? ++hideSeq : undefined;
	if (hide !== undefined) hiddenByToast.set(id, hide);
	else hiddenByToast.delete(id);
	// UNDO (action=null) needs a reload to find which bucket the item moved back to.
	if (action === null) {
		// Undoing one item leaves a pending undo of another in place.
		if (lastAction === null || lastAction.itemId === id) lastAction = null;
		await Promise.all([loadInboxCounts(), loadInboxItems('requires_user')]);
	} else if (found) {
		itemsByBucket[found.bucket] = itemsByBucket[found.bucket].filter((i) => i.id !== id);
		if (action === 'archived') lastAction = { kind: 'archive', itemId: id };
		await loadInboxCounts();
	}
	// Hiding changes nothing in the mailbox; the confirmation says so, with its undo. An item the
	// zone lists do not hold (a snoozed one, or one they have not loaded) is confirmed all the same,
	// and its undo reloads the snoozed list too, where it may be shown.
	if (hide !== undefined) {
		const outsideLists = found === undefined;
		addToast(t('inbox.hide_mailbox_note'), 'info', 8_000, {
			label: t('inbox.bulk_undo'),
			handler: () => void undoHide(id, hide, outsideLists),
		});
	}
	return true;
}

/** Per item, the hide a toast may still undo: each hide has its own number. */
const hiddenByToast = new Map<string, number>();
let hideSeq = 0;

async function undoHide(id: string, hide: number, outsideLists: boolean): Promise<void> {
	if (hiddenByToast.get(id) !== hide) return;
	if (await setItemAction(id, null) && outsideLists) await loadSnoozedItems();
}

export type SnoozePreset = 'later_today' | 'tomorrow_morning' | 'monday_9am' | 'next_week';

export async function setItemSnooze(
	id: string,
	until: Date | null,
	condition?: string | null,
	unsnoozeOnReply = true,
	preset?: SnoozePreset | null,
	notifyOnUnsnooze = false,
): Promise<boolean> {
	const found = findItemAcrossBuckets(id);
	// When a preset is supplied the server resolves it timezone-aware;
	// pass the user's browser timezone so the cap-at-23:00 (later_today)
	// + next-Monday math anchors to the right wall clock.
	const timezone = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined;
	const body: Record<string, unknown> = {
		until: until?.toISOString() ?? null,
		condition: condition ?? null,
		unsnoozeOnReply,
		notifyOnUnsnooze,
	};
	if (preset !== undefined && preset !== null) {
		body['preset'] = preset;
		if (timezone !== undefined) body['timezone'] = timezone;
	}
	const res = await fetch(`${getApiBase()}/inbox/items/${encodeURIComponent(id)}/snooze`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		addToast(t('inbox.error_snooze'), 'error');
		return false;
	}
	hiddenByToast.delete(id);
	if (until !== null) {
		lastAction = { kind: 'snooze', itemId: id };
	} else {
		lastAction = null;
	}
	if (found) {
		itemsByBucket[found.bucket] = itemsByBucket[found.bucket].filter((i) => i.id !== id);
	}
	await loadInboxCounts();
	return true;
}

/**
 * Reverse the most recent undoable action (hide or snooze). No-op when
 * the slot is empty. The slot survives an inverse failure so the user can
 * press Z again once the network recovers — `setItem*` only mutates
 * `lastAction` on its own success path, so a failed inverse leaves the
 * original entry intact.
 */
export async function undoLastAction(): Promise<void> {
	const action = lastAction;
	if (!action) return;
	if (action.kind === 'archive') {
		await setItemAction(action.itemId, null);
	} else {
		await setItemSnooze(action.itemId, null);
	}
}

export async function loadItemAudit(id: string): Promise<InboxAuditEntry[]> {
	try {
		const res = await fetch(`${getApiBase()}/inbox/items/${encodeURIComponent(id)}/audit`);
		if (!res.ok) return [];
		const data = (await res.json()) as { entries: InboxAuditEntry[] };
		return data.entries;
	} catch {
		return [];
	}
}

function findItemAcrossBuckets(
	id: string,
): { item: InboxItem; bucket: InboxBucket } | undefined {
	for (const bucket of ['requires_user', 'draft_ready', 'auto_handled'] as const) {
		const item = itemsByBucket[bucket].find((i) => i.id === id);
		if (item) return { item, bucket };
	}
	return undefined;
}

/** Auto-refresh counts when the tab regains focus. */
export function startInboxVisibilityRefresh(): () => void {
	if (typeof document === 'undefined') return () => {};
	const handler = (): void => {
		if (document.visibilityState === 'visible') void loadInboxCounts();
	};
	document.addEventListener('visibilitychange', handler);
	return () => document.removeEventListener('visibilitychange', handler);
}

interface MailAccountSummary {
	id: string;
	address?: string | undefined;
}

/**
 * Trigger the cold-start backfill for every connected mail account. Used by
 * the empty-state button when the unified-inbox flag was flipped on AFTER the
 * accounts were already connected — `onAccountAdded` had no inbox runtime to
 * dispatch to at that point so no backfill ever ran.
 *
 * Force-true bypasses the per-account `hasAnyItemForAccount` short-circuit so
 * an operator can re-trigger even if a previous run partially populated the
 * inbox. Progress shows up on the cold-start banner via the existing polling.
 *
 * Returns the number of accounts that were successfully scheduled. Empty
 * arrays / fetch errors return 0 without throwing — the caller (a button
 * click handler) renders an inline toast on 0.
 */
export async function runColdStartBackfillForAllAccounts(): Promise<number> {
	let scheduled = 0;
	try {
		const accountsRes = await fetch(`${getApiBase()}/mail/accounts`);
		if (!accountsRes.ok) {
			addToast(t('inbox.cold_start_trigger_no_accounts'), 'error');
			return 0;
		}
		const body = (await accountsRes.json()) as { accounts?: MailAccountSummary[] };
		const accounts = Array.isArray(body.accounts) ? body.accounts : [];
		if (accounts.length === 0) {
			addToast(t('inbox.cold_start_trigger_no_accounts'), 'info');
			return 0;
		}
		for (const account of accounts) {
			if (typeof account.id !== 'string' || account.id.length === 0) continue;
			const res = await fetch(`${getApiBase()}/inbox/cold-start/run`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ accountId: account.id, force: true }),
			});
			if (res.status === 202) scheduled += 1;
		}
	} catch {
		// fall through; caller renders the toast on scheduled === 0
	}
	if (scheduled > 0) {
		addToast(t('inbox.cold_start_trigger_scheduled'), 'success');
		// Kick the snapshot once so the banner appears without waiting for the
		// next poll tick.
		void loadColdStart();
	} else {
		addToast(t('inbox.cold_start_trigger_failed'), 'error');
	}
	return scheduled;
}

/**
 * Listeners fired when a cold-start run completes — used by InboxView to
 * auto-refresh the queue without the user having to click anything. Keyed
 * by accountId so a second completion on the same account re-fires.
 */
const _coldStartCompletionListeners = new Set<(accountId: string) => void>();
let _seenCompletedAccountKeys = new Set<string>();

export function onColdStartCompletion(fn: (accountId: string) => void): () => void {
	_coldStartCompletionListeners.add(fn);
	return () => _coldStartCompletionListeners.delete(fn);
}

/** Fetch a single cold-start snapshot. Returns true on a successful fetch. */
export async function loadColdStart(): Promise<boolean> {
	try {
		const res = await fetch(`${getApiBase()}/inbox/cold-start`);
		if (!res.ok) return false;
		const data = (await res.json()) as ColdStartSnapshot;
		const next: ColdStartSnapshot = {
			active: Array.isArray(data.active) ? data.active : [],
			recent: Array.isArray(data.recent) ? data.recent : [],
		};
		// PRD-3 §"Auto-Refresh on Cold-Start Complete": fire the listeners
		// when a completed-entry first appears. Key by `${accountId}:${finishedAt}`
		// (when present) so a re-run on the same account re-fires.
		for (const entry of next.recent) {
			const key = `${entry.accountId}:${entry.finishedAt ?? entry.status}`;
			if (!_seenCompletedAccountKeys.has(key) && entry.status === 'completed') {
				_seenCompletedAccountKeys.add(key);
				for (const fn of _coldStartCompletionListeners) {
					try { fn(entry.accountId); } catch { /* listener errors must not break polling */ }
				}
			}
		}
		coldStart = next;
		return true;
	} catch {
		return false;
	}
}

/**
 * Poll the cold-start endpoint while a banner could be visible. Cadence:
 *   - 2 s while an active run is known
 *   - 15 s while idle (catches a newly-triggered run within ~15 s)
 *   - 60 s while the tab is hidden (battery + server)
 *   - exponential backoff capped at 60 s after consecutive fetch failures
 */
export function startColdStartPolling(): () => void {
	if (typeof window === 'undefined') return () => {};
	let cancelled = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let consecutiveFailures = 0;

	const nextDelayMs = (): number => {
		if (consecutiveFailures > 0) {
			return Math.min(60_000, 5000 * 2 ** (consecutiveFailures - 1));
		}
		if (typeof document !== 'undefined' && document.hidden) return 60_000;
		return coldStart.active.length > 0 ? 2000 : 15_000;
	};

	const tick = async (): Promise<void> => {
		if (cancelled) return;
		const ok = await loadColdStart();
		if (cancelled) return;
		consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
		timer = setTimeout(() => void tick(), nextDelayMs());
	};
	void tick();

	return () => {
		cancelled = true;
		if (timer !== null) clearTimeout(timer);
	};
}
