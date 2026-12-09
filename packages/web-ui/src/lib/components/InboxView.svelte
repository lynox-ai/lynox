<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/stores';
	import { get } from 'svelte/store';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { listInboxRules } from '../api/inbox-rules-read.js';
	import { getApiBase } from '../config.svelte.js';
	import { isRaisedOpen } from '../utils/inbox-raised.js';
	import { bulkUndoMessage } from '../utils/inbox-bulk-undo.js';
	import { followUpLine, withFollowUpLine } from '../utils/inbox-follow-up.js';
	import { newChat, sendMessage } from '../stores/chat.svelte.js';
	import {
		closeItem,
		dismissReclassifyBanner,
		getInboxCounts,
		getInboxItems,
		getInboxRuleFilter,
		getRulesPendingCount,
		getLastAction,
		getReclassifyBanner,
		getSelectedItemId,
		getSnoozedCount,
		getSnoozedItems,
		isInboxAvailable,
		isLoading,
		isLoadingSnoozed,
		isSelectedForBulk,
		loadInboxCounts,
		loadInboxItems,
		loadSnoozedItems,
		onColdStartCompletion,
		openItem,
		rulesPendingLabel,
		runColdStartBackfillForAllAccounts,
		setInboxRuleFilter,
		setItemAction,
		setItemSnooze,
		startColdStartPolling,
		startInboxVisibilityRefresh,
		toggleBulkSelection,
		clearBulkSelection,
		undoBulk,
		undoLastAction,
		type BulkAction,
		type InboxItem,
		type InboxZone,
	} from '../stores/inbox.svelte.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { accountShortLabel } from '../utils/account-label.js';
	import { rowHeadline, rowLabel, rowOwnDate, rowSender, shownIsSensitive, shownReplyFraming } from '../utils/inbox-shown.js';
	import { keyToInboxAction, shouldIgnoreShortcut } from '../utils/inbox-shortcuts.js';
	import { isTouchPrimary } from '../utils/touch-detect.js';
	import Checkbox from '../primitives/Checkbox.svelte';
	import ColdStartBanner from './ColdStartBanner.svelte';
	import InboxBulkBar from './InboxBulkBar.svelte';
	import InboxContextSidebar from './InboxContextSidebar.svelte';
	import InboxKopilotCard from './InboxKopilotCard.svelte';
	import InboxReadingPane from './InboxReadingPane.svelte';
	import InboxSearchBar from './InboxSearchBar.svelte';
	import InboxTriagePane from './InboxTriagePane.svelte';
	import InboxZoneRail from './InboxZoneRail.svelte';
	import KeyboardShortcutsHelp from './KeyboardShortcutsHelp.svelte';

	let zone = $state<InboxZone>('requires_user');
	let openSnoozeFor = $state<string | null>(null);
	let selectedItemId = $state<string | null>(null);
	let searchQuery = $state('');
	let helpOpen = $state(false);
	let coldStartButtonBusy = $state(false);
	let triageMode = $state(false);
	// Lifted out of TriagePane so the `s` keyboard shortcut can open the snooze
	// menu inside the focused-mail pane without bridging refs.
	let triageSnoozeOpen = $state(false);
	// Gate items-fetch on counts-loaded so the $effect below doesn't race
	// onMount's initial load (without this the bucket gets fetched twice).
	let countsLoaded = $state(false);
	const touchPrimary = isTouchPrimary();

	// "Mail from this rule": `?ruleId=` filters the bucket lists to the items that rule filed;
	// `zone` opens the bucket it files into, `accountId` finds its name. Read once, on arrival:
	// the store keeps the filter for every later load until it is cleared.
	const BUCKET_ZONES: ReadonlyArray<InboxZone> = ['requires_user', 'draft_ready', 'auto_handled'];
	const arrival = get(page).url.searchParams;
	setInboxRuleFilter(arrival.get('ruleId'));
	const arrivalZone = BUCKET_ZONES.find((z) => z === arrival.get('zone'));
	if (getInboxRuleFilter() !== null && arrivalZone !== undefined) zone = arrivalZone;
	let ruleFilterId = $state<string | null>(getInboxRuleFilter());
	let ruleFilterName = $state<string | null>(null);

	// The mobile zone pills scroll sideways at narrow widths. The active one is brought into view
	// once the row is built (counts loaded, so the badges stand, and the web font in, which widens
	// the pills; a link may open "Handled today", past the edge) and when the zone changes; never
	// on a later count change. Only the row scrolls, sideways: the list around it keeps its place.
	let mobileZoneRow = $state<HTMLElement | null>(null);
	let zoneRowBuilt = $state(false);
	$effect(() => {
		if (!countsLoaded || zoneRowBuilt) return;
		const fontsIn = typeof document !== 'undefined' && 'fonts' in document ? document.fonts.ready : Promise.resolve();
		const built = (): void => { zoneRowBuilt = true; };
		void fontsIn.then(built, built);
	});
	$effect(() => {
		const active = zone;
		const row = mobileZoneRow;
		if (!zoneRowBuilt || row === null) return;
		const tab = row.querySelector<HTMLElement>(`[data-zone="${active}"]`);
		if (tab === null) return;
		const start = tab.offsetLeft;
		const end = start + tab.offsetWidth;
		if (start < row.scrollLeft) row.scrollLeft = start;
		else if (end > row.scrollLeft + row.clientWidth) row.scrollLeft = end - row.clientWidth;
		updateZoneRowCut();
	});

	// A pill cut at either edge of the row gets a fade there, so the cut reads as "more this way".
	let zoneRowCutStart = $state(false);
	let zoneRowCutEnd = $state(false);
	function updateZoneRowCut(): void {
		const row = mobileZoneRow;
		if (row === null) return;
		zoneRowCutStart = row.scrollLeft > 1;
		zoneRowCutEnd = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
	}
	$effect(() => {
		const row = mobileZoneRow;
		if (row === null || typeof ResizeObserver === 'undefined') return;
		// The row's own box and its content: a badge that appears later widens the pills without
		// resizing the row.
		const ro = new ResizeObserver(() => updateZoneRowCut());
		ro.observe(row);
		for (const child of row.children) ro.observe(child);
		return () => ro.disconnect();
	});

	async function resolveRuleFilterName(ruleId: string, accountId: string): Promise<void> {
		const list = await listInboxRules(getApiBase(), accountId);
		const rule = list?.find((r) => r.id === ruleId);
		if (rule === undefined || ruleFilterId !== ruleId) return;
		ruleFilterName = rule.name !== undefined && rule.name.length > 0 ? rule.name : rule.matcherValue;
	}

	function clearRuleFilter(): void {
		setInboxRuleFilter(null);
		ruleFilterId = null;
		ruleFilterName = null;
		void goto('/app/inbox', { replaceState: true, keepFocus: true, noScroll: true });
	}

	let cleanupVisibility: (() => void) | undefined;
	let cleanupColdStart: (() => void) | undefined;
	let cleanupColdStartListener: (() => void) | undefined;
	let cleanupKeyHandler: (() => void) | undefined;

	onMount(async () => {
		const arrivalAccount = arrival.get('accountId');
		if (ruleFilterId !== null && arrivalAccount !== null && arrivalAccount.length > 0) {
			void resolveRuleFilterName(ruleFilterId, arrivalAccount);
		}
		await loadInboxCounts();
		countsLoaded = true;
		cleanupColdStart = startColdStartPolling();
		cleanupColdStartListener = onColdStartCompletion(() => {
			void loadInboxCounts();
			if (zone === 'snoozed') void loadSnoozedItems();
			else void loadInboxItems(zone);
		});
		cleanupVisibility = startInboxVisibilityRefresh();
		if (!touchPrimary && typeof window !== 'undefined') {
			window.addEventListener('keydown', onKeyDown);
			cleanupKeyHandler = () => window.removeEventListener('keydown', onKeyDown);
		}
	});

	onDestroy(() => {
		// The filter belongs to this visit of the inbox, not to the next one.
		setInboxRuleFilter(null);
		cleanupVisibility?.();
		cleanupColdStart?.();
		cleanupColdStartListener?.();
		cleanupKeyHandler?.();
	});

	// The snoozed list cannot be filtered by rule (the server refuses the pair): leaving for it
	// clears the filter rather than showing every snoozed mail under the rule's chip.
	$effect(() => {
		if (zone === 'snoozed' && ruleFilterId !== null) clearRuleFilter();
	});

	$effect(() => {
		if (!countsLoaded) return;
		void ruleFilterId;
		if (zone && isInboxAvailable()) {
			if (zone === 'snoozed') {
				void loadSnoozedItems(50, 0);
			} else {
				void loadInboxItems(zone, 50, 0, searchQuery);
			}
			if (zone !== 'requires_user') selectedItemId = null;
			openSnoozeFor = null;
		}
	});

	// Clear the bulk selection when the zone changes — a selection made in one
	// zone can't be acted on in another (bulk targets the zone's bucket; a
	// snoozed-zone selection would silently no-op). Depends ONLY on `zone` so
	// typing in the search box doesn't drop an in-progress selection.
	$effect(() => {
		void zone;
		clearBulkSelection();
	});

	// Triage is needs-you only; force it off when the user navigates away.
	$effect(() => {
		if (zone !== 'requires_user' && triageMode) {
			triageMode = false;
			triageSnoozeOpen = false;
		}
	});

	function visibleItems(): InboxItem[] {
		if (zone === 'snoozed') return getSnoozedItems();
		return getInboxItems(zone).filter((i) => !i.userAction);
	}

	async function moveSelection(delta: 1 | -1): Promise<void> {
		const items = visibleItems();
		if (items.length === 0) {
			selectedItemId = null;
			return;
		}
		const currentIdx = selectedItemId === null
			? -1
			: items.findIndex((i) => i.id === selectedItemId);
		const nextIdx = currentIdx === -1
			? (delta === 1 ? 0 : items.length - 1)
			: Math.max(0, Math.min(items.length - 1, currentIdx + delta));
		// Capture the resolved id BEFORE awaiting tick so a rapid second J/K
		// can't redirect scrollIntoView to a stale target.
		const targetId = items[nextIdx]?.id ?? null;
		selectedItemId = targetId;
		if (targetId === null) return;
		if (triageMode) {
			void openItem(targetId);
			return;
		}
		await tick();
		if (typeof document === 'undefined') return;
		// CSS.escape: the id comes from the API and is well-typed today, but a
		// malformed upstream value containing `"` or `]` would otherwise corrupt
		// the attribute selector. `behavior:'auto'` keeps rapid J/K from
		// stacking smooth-scroll animations.
		document
			.querySelector(`[data-inbox-item-id="${CSS.escape(targetId)}"]`)
			?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
	}

	async function archiveSelected(): Promise<void> {
		const before = visibleItems();
		const idx = selectedItemId === null
			? -1
			: before.findIndex((i) => i.id === selectedItemId);
		if (idx === -1) return;
		const item = before[idx];
		if (!item) return;
		await setItemAction(item.id, 'archived');
		const after = visibleItems();
		const nextId = after.length === 0
			? null
			: after[Math.min(idx, after.length - 1)]?.id ?? null;
		selectedItemId = nextId;
		// In triage mode the reader IS the queue cursor — keep it in sync with
		// the freshly-stepped selection, otherwise the just-archived mail's
		// body lingers until the user nudges j/k.
		if (triageMode) {
			if (nextId !== null) void openItem(nextId);
			else closeItem();
		}
	}

	function openSnoozeForSelected(): void {
		const item = visibleItems().find((i) => i.id === selectedItemId);
		if (!item) return;
		openSnoozeFor = item.id;
	}

	async function undoOrHint(): Promise<void> {
		if (getLastAction() === null) {
			addToast(t('inbox.undo_empty'), 'info');
			return;
		}
		await undoLastAction();
	}

	// Bulk actions surface their 60s undo through the shared toast (one toast
	// region, not a second stack colliding in the same corner). The toast
	// auto-dismisses after the undo window; clicking "Rückgängig" reverses it.
	// The copy reflects the actual action — a snooze must not read "hidden".
	function showBulkUndo(bulkId: string, action: Extract<BulkAction, 'archived' | 'snoozed'>, count: number): void {
		const undoZone = zone === 'snoozed' ? 'requires_user' : zone;
		addToast(
			bulkUndoMessage(action, count),
			'info',
			60_000,
			{ label: t('inbox.bulk_undo'), handler: () => void undoBulk(bulkId, undoZone) },
		);
	}

	function closeOverlays(): void {
		if (helpOpen) { helpOpen = false; return; }
		if (triageSnoozeOpen) { triageSnoozeOpen = false; return; }
		if (openSnoozeFor !== null) { openSnoozeFor = null; return; }
		// In triage mode, Escape exits triage rather than closing the item —
		// matches the user's mental model: Esc backs out of the focused mode.
		if (triageMode) { triageMode = false; return; }
	}

	// Replying / composing is chat-with-context, not a bespoke composer: open a
	// fresh chat seeded with the mail item (the agent drafts + sends via
	// mail_reply), or a blank compose chat for a brand-new mail.
	function replyInChat(item: InboxItem): void {
		newChat();
		// A row that shows another mail than the item's own names none of its values here: the
		// server's context for the item carries them (see shownReplyFraming).
		const framing = shownReplyFraming(item, t) ?? `${t('inbox.reply_in_chat_prompt')} „${item.subject}".`;
		void sendMessage(framing, undefined, undefined, { context: { kind: 'mail', id: item.id } });
		void goto('/app');
	}

	function replyInChatForSelected(): void {
		const item = visibleItems().find((i) => i.id === selectedItemId);
		if (item) replyInChat(item);
	}

	function composeInChat(): void {
		newChat();
		void sendMessage(t('inbox.compose_in_chat_prompt'));
		void goto('/app');
	}

	// Bulk-escalate: open ONE chat with the selected items loaded as context so
	// the agent works through them via mail_reply — the chat-over-bespoke-UI path
	// for the "I selected 12 mails, now what" case (no bulk composer). Clear the
	// selection first since we're navigating away from the list.
	function escalateBulkToChat(ids: string[]): void {
		if (ids.length === 0) return;
		clearBulkSelection();
		newChat();
		void sendMessage(t('inbox.bulk_escalate_prompt'), undefined, undefined, {
			context: { kind: 'mail-batch', ids },
		});
		void goto('/app');
	}

	function pickItem(item: InboxItem): void {
		selectedItemId = item.id;
		void openItem(item.id);
	}

	function startTriage(): void {
		if (zone !== 'requires_user') zone = 'requires_user';
		const queue = visibleItems();
		if (queue.length === 0) {
			addToast(t('inbox.triage_done'), 'info');
			return;
		}
		// Re-pick the first item when the prior selection is gone from the
		// queue (archived/snoozed from another tab) — otherwise triage opens
		// to an empty pane until the user nudges j/k.
		const stillThere = selectedItemId !== null && queue.some((i) => i.id === selectedItemId);
		if (!stillThere) {
			selectedItemId = queue[0]!.id;
			void openItem(queue[0]!.id);
		}
		triageMode = true;
	}

	function exitTriage(): void {
		triageMode = false;
		// Reset the bindable so a future re-entry doesn't propagate a stale
		// snoozeMenuOpen=true into TriagePane on mount.
		triageSnoozeOpen = false;
	}

	function toggleTriage(): void {
		if (triageMode) exitTriage();
		else startTriage();
	}

	function onKeyDown(event: KeyboardEvent): void {
		if (!event.isTrusted) return;
		if (shouldIgnoreShortcut(event.target)) return;
		const action = keyToInboxAction(event);
		if (!action) return;
		if (action.kind === 'toggle_help') {
			event.preventDefault();
			helpOpen = !helpOpen;
			return;
		}
		if (action.kind === 'close') {
			if (helpOpen || triageSnoozeOpen || openSnoozeFor !== null || triageMode) {
				event.preventDefault();
				closeOverlays();
			}
			return;
		}
		if (action.kind === 'toggle_triage') {
			event.preventDefault();
			toggleTriage();
			return;
		}
		if (zone !== 'requires_user') return;
		event.preventDefault();
		switch (action.kind) {
			case 'next': void moveSelection(1); break;
			case 'prev': void moveSelection(-1); break;
			case 'archive': void archiveSelected(); break;
			case 'snooze':
				// In triage the list isn't rendered, so the legacy openSnoozeFor
				// pill would be invisible — drive the TriagePane menu via its
				// bindable prop instead.
				if (triageMode) triageSnoozeOpen = !triageSnoozeOpen;
				else openSnoozeForSelected();
				break;
			case 'undo': void undoOrHint(); break;
			case 'reply': replyInChatForSelected(); break;
		}
	}

	function dateFormat(iso: string): string {
		const d = new Date(iso);
		const locale = getLocale() === 'de' ? 'de-CH' : 'en-US';
		const now = new Date();
		const sameDay = d.toDateString() === now.toDateString();
		return sameDay
			? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
			: d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
	}

	/** The row's time: that of the newest message where the row announces one, else the mail the
	 *  row shows (the item's own, or the one shown in place of a delivery failure notice). */
	function rowTime(item: InboxItem): string {
		const latest = item.followUps?.latestAt;
		if (latest !== undefined && followUpLine(item, t, tf) !== undefined) return latest;
		return rowOwnDate(item);
	}

	function channelLabel(_c: InboxItem['channel']): string {
		return t('inbox.channel_email');
	}

	const HOUR_MS = 3_600_000;
	const DAY_MS = 24 * HOUR_MS;
	const snoozePresets = $derived<ReadonlyArray<{ label: string; deltaMs: number }>>([
		{ label: t('inbox.snooze_1h'), deltaMs: HOUR_MS },
		{ label: t('inbox.snooze_today'), deltaMs: 6 * HOUR_MS },
		{ label: t('inbox.snooze_tomorrow'), deltaMs: DAY_MS },
		{ label: t('inbox.snooze_week'), deltaMs: 7 * DAY_MS },
	]);

	async function onArchive(item: InboxItem): Promise<void> {
		await setItemAction(item.id, 'archived');
		if (zone === 'snoozed') {
			await loadSnoozedItems();
			await loadInboxCounts();
		}
	}

	async function onSnoozePreset(item: InboxItem, deltaMs: number): Promise<void> {
		const until = new Date(Date.now() + deltaMs);
		await setItemSnooze(item.id, until);
		openSnoozeFor = null;
	}

	async function unsnooze(item: InboxItem): Promise<void> {
		await setItemSnooze(item.id, null);
		await loadSnoozedItems();
		await loadInboxCounts();
	}

	function snoozeCountdown(until: string): string {
		const d = new Date(until);
		if (Number.isNaN(d.getTime())) return '';
		const ms = d.getTime() - Date.now();
		if (ms < 0) return dateFormat(until);
		const min = Math.round(ms / 60_000);
		const hr = Math.round(ms / 3_600_000);
		const day = Math.round(ms / 86_400_000);
		const isDE = getLocale() === 'de';
		if (min < 60) return isDE ? `in ${min} Min` : `in ${min} min`;
		if (hr < 24) return isDE ? `in ${hr} Std` : `in ${hr}h`;
		if (day < 14) return isDE ? `in ${day} Tagen` : `in ${day}d`;
		return dateFormat(until);
	}

	const readingOpen = $derived(getSelectedItemId() !== null);

	function refreshAfterAction(): void {
		void loadInboxCounts();
		if (zone === 'snoozed') void loadSnoozedItems();
		else void loadInboxItems(zone);
	}
</script>

<!--
	3-pane layout (Variant B-default + C-toggle):
	- < md (mobile): single-pane stack. Zone selector lives as horizontal pills
	  at the top of the list view; clicking an item swaps in the reading pane.
	  The zone-rail is hidden — its width budget is too expensive on phones.
	- md … lg (tablet / small laptop): zone-rail + ONE content column that swaps
	  list ↔ reader (like mobile, but with the rail). Side-by-side list+reader
	  would crush the reader to ~170px in this band, so it is deferred to lg.
	- ≥ lg: zone-rail (left, ~190px) + list (mid, fixed 400px) + reader (right,
	  flex-1). Reader defaults to the Inbox-Kopilot card; selecting an item swaps
	  in the reading pane.
	- Triage mode: zone-rail stays, list+reader columns are replaced by the
	  full-width triage pane (one-mail-at-a-time). Toggle via the rail button
	  or `t` shortcut. Esc exits.
-->
<!-- `data-owns-scroll`: this page scrolls itself (list pane, reading pane and
	triage pane each have their own overflow-y-auto) and pins interactive
	chrome to the bottom edge (the triage footer). AppShell's page slot must
	therefore not be a scroll container here — same iOS displacement class as
	the chat composer; see [data-app-shell-slot]:has(…) in app.css. -->
<div data-owns-scroll class="flex h-full" role="region" aria-label={t('inbox.title')}>
	<InboxZoneRail
		{zone}
		onZoneChange={(z) => (zone = z)}
		onCompose={composeInChat}
		onTriageToggle={toggleTriage}
		triageActive={triageMode}
		onHelp={() => (helpOpen = true)}
		showHelp={!touchPrimary}
	/>

	{#if triageMode}
		<!-- Triage mode owns the entire right side on desktop, full screen on mobile. -->
		<div class="flex-1 flex flex-col min-w-0 overflow-hidden">
			<InboxTriagePane
				onActionApplied={refreshAfterAction}
				onExit={exitTriage}
				bind:snoozeMenuOpen={triageSnoozeOpen}
			/>
		</div>
	{:else}
		<!-- List column -->
		<div
			class="{readingOpen ? 'hidden lg:flex' : 'flex'} flex-col flex-1 lg:flex-none lg:w-[400px] lg:shrink-0 lg:border-r lg:border-border min-w-0 overflow-y-auto"
			aria-live="polite"
		>
			<div class="p-4 sm:p-5 pb-[max(1rem,env(safe-area-inset-bottom))]">
				<!-- Mobile-only header with title + compose. The desktop header lives
					in the zone-rail's bottom section. -->
				<div class="flex items-center justify-between gap-2 mb-3 md:hidden">
					<h1 class="text-lg font-light tracking-tight">{t('inbox.title')}</h1>
					<button
						type="button"
						onclick={() => composeInChat()}
						class="rounded-[var(--radius-sm)] border border-accent bg-accent text-accent-fg px-3 py-1.5 text-[11px] hover:opacity-90"
					>{t('inbox.compose_new')}</button>
				</div>

				{#if !isInboxAvailable()}
					<div class="rounded-[var(--radius-md)] bg-bg-subtle border border-border px-4 py-6 text-sm text-text-muted">
						{t('inbox.unavailable')}
					</div>
				{:else}
					{@const counts = getInboxCounts()}
					{@const reclassifyBanner = getReclassifyBanner()}
					<ColdStartBanner />
					<InboxSearchBar value={searchQuery} onChange={(q) => (searchQuery = q)} />
					<InboxBulkBar
						onApplied={(bulkId, action, count) => showBulkUndo(bulkId, action, count)}
						onEscalate={escalateBulkToChat}
					/>
					{#if reclassifyBanner}
						<div
							class="mb-3 flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-accent bg-accent/5 px-3 py-2 text-[12px] text-text"
							role="status"
							aria-live="polite"
						>
							<span>{t('inbox.reclassify_banner_text').replace('{count}', String(reclassifyBanner.count))}</span>
							<div class="flex items-center gap-1.5">
								<button
									type="button"
									class="rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1 text-[11px] text-text-muted hover:text-text"
									onclick={() => {
										refreshAfterAction();
										dismissReclassifyBanner();
									}}
								>{t('inbox.reclassify_banner_refresh')}</button>
								<button
									type="button"
									class="rounded-[var(--radius-sm)] px-2 py-1 text-[11px] text-text-subtle hover:text-text"
									onclick={() => dismissReclassifyBanner()}
									aria-label={t('inbox.reclassify_banner_dismiss')}
								>×</button>
							</div>
						</div>
					{/if}

					<!-- Mobile-only zone pills (md+ uses InboxZoneRail), then the rules entry the rail
						carries on md+. -->
					<div class="md:hidden relative mb-3 -mx-4">
					<div class="relative flex items-center gap-1 overflow-x-auto scrollbar-none px-4 py-1" bind:this={mobileZoneRow} onscroll={updateZoneRowCut} data-testid="inbox-zone-row">
						<div
							class="flex shrink-0 gap-1"
							role="tablist"
							aria-label={t('inbox.title')}
						>
							<button
								role="tab"
								data-zone="requires_user"
								aria-selected={zone === 'requires_user'}
								onclick={() => (zone = 'requires_user')}
								class="shrink-0 rounded-[var(--radius-sm)] px-3 py-1.5 text-sm transition-colors flex items-center gap-2 {zone === 'requires_user' ? 'bg-accent/10 text-accent-text' : 'text-text-muted hover:text-text'}"
							>
								<span>{t('inbox.zone_needs_you')}</span>
								{#if counts.requires_user > 0}
									<span class="rounded-full bg-accent/15 text-accent-text px-1.5 text-[10px] font-mono">{counts.requires_user}</span>
								{/if}
							</button>
							<button
								role="tab"
								data-zone="draft_ready"
								aria-selected={zone === 'draft_ready'}
								onclick={() => (zone = 'draft_ready')}
								class="shrink-0 rounded-[var(--radius-sm)] px-3 py-1.5 text-sm transition-colors flex items-center gap-2 {zone === 'draft_ready' ? 'bg-accent/10 text-accent-text' : 'text-text-muted hover:text-text'}"
							>
								<span>{t('inbox.zone_drafted')}</span>
								{#if counts.draft_ready > 0}
									<span class="rounded-full bg-bg-muted text-text-muted px-1.5 text-[10px] font-mono">{counts.draft_ready}</span>
								{/if}
							</button>
							<button
								role="tab"
								data-zone="auto_handled"
								aria-selected={zone === 'auto_handled'}
								onclick={() => (zone = 'auto_handled')}
								class="shrink-0 rounded-[var(--radius-sm)] px-3 py-1.5 text-sm transition-colors flex items-center gap-2 {zone === 'auto_handled' ? 'bg-accent/10 text-accent-text' : 'text-text-muted hover:text-text'}"
							>
								<span>{t('inbox.zone_handled')}</span>
								{#if counts.auto_handled > 0}
									<span class="rounded-full bg-bg-muted text-text-muted px-1.5 text-[10px] font-mono">{counts.auto_handled}</span>
								{/if}
							</button>
							<button
								role="tab"
								data-zone="snoozed"
								aria-selected={zone === 'snoozed'}
								onclick={() => (zone = 'snoozed')}
								class="shrink-0 rounded-[var(--radius-sm)] px-3 py-1.5 text-sm transition-colors flex items-center gap-2 {zone === 'snoozed' ? 'bg-accent/10 text-accent-text' : 'text-text-muted hover:text-text'}"
							>
								<span>{t('inbox.zone_snoozed')}</span>
								{#if getSnoozedCount() > 0}
									<span class="rounded-full bg-bg-muted text-text-muted px-1.5 text-[10px] font-mono">{getSnoozedCount()}</span>
								{/if}
							</button>
						</div>
						<a
							href="/app/inbox/rules"
							class="shrink-0 rounded-[var(--radius-sm)] px-3 py-1.5 text-sm text-text-muted hover:text-text flex items-center gap-2"
							data-testid="inbox-pill-rules"
						>
							<span>{t('inbox.rules_link')}</span>
							{#if getRulesPendingCount() > 0}
								<span class="rounded-full bg-accent/15 text-accent-text px-1.5 text-[10px] font-mono" aria-hidden="true">{getRulesPendingCount()}</span>
								<span class="sr-only">{rulesPendingLabel(getRulesPendingCount())}</span>
							{/if}
						</a>
					</div>
					{#if zoneRowCutStart}
						<div class="pointer-events-none absolute inset-y-0 left-0 w-8 bg-gradient-to-r from-bg to-transparent" aria-hidden="true" data-testid="inbox-zone-row-cut-start"></div>
					{/if}
					{#if zoneRowCutEnd}
						<div class="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-bg to-transparent" aria-hidden="true" data-testid="inbox-zone-row-cut-end"></div>
					{/if}
					</div>

					{#if ruleFilterId !== null}
						<div class="mb-3 flex items-center gap-2" data-testid="inbox-rule-filter">
							<span class="inline-flex min-w-0 items-center rounded-full border border-accent/40 bg-accent/10 px-2.5 py-1 text-[12px] text-accent-text">
								<span class="truncate">{tf('inbox.rule_filter_chip', { name: ruleFilterName ?? ruleFilterId })}</span>
							</span>
							<button
								type="button"
								onclick={clearRuleFilter}
								class="shrink-0 rounded-[var(--radius-sm)] px-2 py-1 text-[11px] text-text-subtle hover:text-text min-h-[32px] pointer-coarse:min-h-[44px]"
							>{t('inbox.rule_filter_clear')}</button>
						</div>
					{/if}

					{#if zone === 'snoozed' ? isLoadingSnoozed() : isLoading(zone)}
						<p class="text-text-subtle text-sm">{t('inbox.loading')}</p>
					{:else}
						<!-- Filter !userAction here too so the list mirrors visibleItems()
							in the keyboard handler — otherwise just-archived rows flash. -->
						{@const items = zone === 'snoozed' ? getSnoozedItems() : getInboxItems(zone).filter((i) => !i.userAction)}
						{#if items.length === 0}
							<p class="text-text-subtle text-sm">
								{#if ruleFilterId !== null}{t('inbox.rule_filter_empty')}
								{:else if zone === 'requires_user'}{t('inbox.empty_needs_you')}
								{:else if zone === 'draft_ready'}{t('inbox.empty_drafted')}
								{:else if zone === 'snoozed'}{t('inbox.empty_snoozed')}
								{:else}{t('inbox.empty_handled')}
								{/if}
							</p>
							{@const allEmpty = counts.requires_user === 0 && counts.draft_ready === 0 && counts.auto_handled === 0}
							{#if allEmpty && ruleFilterId === null}
								<div class="mt-3">
									<button
										type="button"
										onclick={async () => {
											coldStartButtonBusy = true;
											try { await runColdStartBackfillForAllAccounts(); }
											finally { coldStartButtonBusy = false; }
										}}
										disabled={coldStartButtonBusy}
										class="text-[12px] px-3 py-1.5 rounded-[var(--radius-sm)] border border-border hover:bg-bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
									>
										{coldStartButtonBusy ? t('inbox.cold_start_trigger_busy') : t('inbox.cold_start_trigger_button')}
									</button>
									<p class="text-[11px] text-text-subtle mt-1.5">{t('inbox.cold_start_trigger_hint')}</p>
								</div>
							{/if}
						{:else}
							{@const visibleIds = items.map((i) => i.id)}
							<!-- Mid-density list rows (B-variant): two visible lines per row.
								Line 1: headline (subject or AI fallback), date.
								Line 2: sender · channel · account.
								Action chips removed from the row — the reader has them, bulk bar
								handles multi-select, snooze opens inline only when explicitly
								requested. Massive vertical-density win vs. the prior card layout. -->
							<ul class="space-y-0.5" role="list">
								{#each items as item (item.id)}
									{@const isActiveSelection = (zone === 'requires_user' && selectedItemId === item.id) || (readingOpen && getSelectedItemId() === item.id)}
									{@const sender = rowSender(item)}
									<li
										role="listitem"
										data-inbox-item-id={item.id}
										aria-current={isActiveSelection ? 'true' : undefined}
										class="rounded-[var(--radius-sm)] border transition-colors {isActiveSelection ? 'border-accent bg-accent/5' : 'border-transparent hover:border-border hover:bg-bg-subtle/60'}"
									>
										<div class="flex items-start gap-2 px-2 py-2">
											<!-- Bulk-select is for the actionable buckets only; snoozed items
											     aren't targeted by applyBulkAction, so hide the checkbox there
											     rather than offer a no-op selection. -->
											{#if zone !== 'snoozed'}
												<div class="mt-1">
													<Checkbox
														checked={isSelectedForBulk(item.id)}
														onclick={(e) => toggleBulkSelection(item.id, visibleIds, e.shiftKey)}
														ariaLabel={tf('inbox.select_item', { label: withFollowUpLine(item, rowLabel(item, t), t, tf) })}
													/>
												</div>
											{/if}
											<button
												type="button"
												class="min-w-0 flex-1 text-left cursor-pointer"
												onclick={() => {
													selectedItemId = item.id;
													void openItem(item.id);
												}}
												aria-label={`${t('inbox.reading_open')}: ${withFollowUpLine(item, rowLabel(item, t), t, tf)}`}
											>
												<div class="flex items-baseline justify-between gap-2 mb-0.5">
													<p class="text-sm font-medium text-text leading-snug truncate flex items-center gap-1.5" title={item.shown !== undefined ? rowHeadline(item, t) : item.subject?.trim() ? item.subject : withFollowUpLine(item, item.reasonDe, t, tf)}>
														{#if zone === 'snoozed' && item.notifyOnUnsnooze === true}
															<!-- Reminder badge — distinguishes "remind me at X" from silent
															     snooze in the same Snoozed zone. -->
															<span class="shrink-0 inline-block w-1.5 h-1.5 rounded-full bg-accent-text" aria-label={t('inbox.reminder_badge_label')} title={t('inbox.reminder_badge_label')}></span>
														{/if}
														<span class="truncate">{rowHeadline(item, t)}</span>
													</p>
													<span class="shrink-0 text-[11px] text-text-subtle tabular-nums">
														{zone === 'snoozed' && item.snoozeUntil
															? snoozeCountdown(item.snoozeUntil)
															: dateFormat(rowTime(item))}
													</span>
												</div>
												<div class="flex items-center gap-1.5 text-[11px] text-text-subtle min-w-0">
													<span class="truncate" title={sender.address || item.accountId}>
														{sender.label || accountShortLabel(item.accountId)}
													</span>
													<span aria-hidden="true">·</span>
													<span class="shrink-0">{channelLabel(item.channel)}</span>
													{#if item.classifierVersion === 'sensitive-prefilter' || isRaisedOpen(item) || shownIsSensitive(item)}
														<span aria-hidden="true">·</span>
														<span class="shrink-0 text-warning" role="img" aria-label={t('inbox.sensitive_mark')}>⚠</span>
													{/if}
												</div>
												{#if isRaisedOpen(item)}
													<p class="mt-0.5 text-[11px] text-text-subtle min-w-0 break-words [overflow-wrap:anywhere]">{t('inbox.raised_reason')}</p>
												{:else if followUpLine(item, t, tf) !== undefined}
													<p class="mt-0.5 text-[11px] text-text-subtle min-w-0 break-words [overflow-wrap:anywhere]" data-testid="inbox-follow-up-line">{followUpLine(item, t, tf)}</p>
												{/if}
											</button>
										</div>
										{#if zone === 'snoozed'}
											<div class="flex flex-wrap items-center gap-1 px-2 pb-2 pl-9">
												<button
													onclick={() => void unsnooze(item)}
													class="rounded-[var(--radius-sm)] border border-accent bg-accent/10 text-accent-text px-2.5 py-1 text-[11px] hover:opacity-90 min-h-[32px] pointer-coarse:min-h-[44px]"
													aria-label={t('inbox.action_unsnooze')}
												>{t('inbox.action_unsnooze')}</button>
												<button
													onclick={() => void onArchive(item)}
													class="rounded-[var(--radius-sm)] border border-border bg-bg px-2.5 py-1 text-[11px] text-text-muted hover:text-text hover:border-border-hover min-h-[32px] pointer-coarse:min-h-[44px]"
													aria-label={t('inbox.action_archive')}
													title={t('inbox.hide_mailbox_note')}
												>{t('inbox.action_archive')}</button>
											</div>
										{/if}
										{#if openSnoozeFor === item.id}
											<div class="flex flex-wrap gap-1.5 px-2 pb-2 pl-9">
												{#each snoozePresets as preset (preset.label)}
													<button
														onclick={() => void onSnoozePreset(item, preset.deltaMs)}
														class="rounded-[var(--radius-sm)] bg-bg-muted text-text-muted hover:text-text px-2.5 py-1 text-[11px] min-h-[32px] pointer-coarse:min-h-[44px]"
													>{preset.label}</button>
												{/each}
											</div>
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
					{/if}
				{/if}
			</div>
		</div>

		<!-- Reader column (lg+ inline; below lg it swaps in over the list): defaults to
			Kopilot card, swaps to ReadingPane when an item is selected.
			Mail-Context-Sidebar mounts ONCE — its wrapper switches between an
			lg+ inline split column and an md/sm drawer overlay via CSS-only
			positioning so the component fetches context exactly once per item. -->
		<div
			class="{readingOpen ? 'flex' : 'hidden lg:flex'} flex-1 min-w-0 overflow-hidden"
		>
			<!-- lg:min-w floor: the reader is the only flex-shrinkable column in
				this row (zone-rail, list, and the context sidebar are all
				shrink-0). Without a floor, an open context column + expanded app
				nav at intermediate widths (~1100-1300px) squeezed the reader to a
				few px and the parent's overflow-hidden clipped it — so the subject
				+ body wrapped one character per line (reported 2026-06-03). The
				floor keeps the reader readable; the secondary context column
				yields/clips first instead. Inert on wide viewports where the
				reader is already wider. -->
			<div class="flex flex-1 flex-col min-w-0 lg:min-w-[380px] overflow-hidden relative">
				{#if readingOpen}
					<!-- Context (sender / recent threads / followups …) renders
						stacked below the mail body + thread history, inside the
						reading pane's scroll container — mirrors THREAD-VERLAUF.
						The former narrow right-side column was removed (2026-06-03)
						because it clipped at every width. -->
					<InboxReadingPane
						onActionApplied={refreshAfterAction}
						showBack
					>
						<div class="mt-6">
							<InboxContextSidebar inline itemId={getSelectedItemId()} />
						</div>
					</InboxReadingPane>
				{:else}
					<InboxKopilotCard
						onPickItem={pickItem}
						onStartTriage={startTriage}
					/>
				{/if}
			</div>
		</div>
	{/if}
</div>

<KeyboardShortcutsHelp open={helpOpen} onClose={() => (helpOpen = false)} />
