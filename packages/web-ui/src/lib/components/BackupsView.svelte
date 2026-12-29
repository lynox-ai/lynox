<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { saveFailedText, throwIfRefused } from '../api/save-refusal.js';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { pickBackupConfig, fetchBackupConfig, fetchRestorePreview, requestRestore, restoreSkippedLines, retentionChangeFromNever, backupFailedKey, retentionConfirmKey, type BackupConfigFields } from '../backup-config.js';
	import { backupCoverageNotice, containedLeftOutLine, stampedLeftOutLine, type BackupCoverageFields } from '../backup-coverage.js';
	import { BACKUP_PLANS, readBackupPlan, planLabelKey, planConfirmKey, planConfirmVars, type BackupPlan, type BackupPlanView } from '../backup-plan.js';
	import { isManaged, managedWayOut, loadManagedStatus } from '../stores/integrations/managed.svelte.js';
	import { isMandateSession, isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import ViewerUnavailableNotice from './settings-readonly/ViewerUnavailableNotice.svelte';
	import OwnerOnlyNotice from './settings-readonly/OwnerOnlyNotice.svelte';
	import ReadOnlyRows from './settings-readonly/ReadOnlyRows.svelte';
	import { onOff, orNotSet } from './settings-readonly/values.js';

	interface Backup extends BackupCoverageFields { backup_id: string; version: string; created_at: string; encrypted: boolean; file_count?: number; total_bytes?: number; files?: { size_bytes?: number }[]; checksum: string; }

	type Config = BackupConfigFields;

	/** On a hosted instance the engine keeps no backup longer than this, whatever the setting says. */
	const MANAGED_MAX_DAYS = 30;

	/** The retention as it applies: on a hosted instance a longer or switched-off one counts as the bound. */
	function shownRetention(): string {
		const days = config.backup_retention_days;
		if (isManaged()) return orNotSet(days === undefined || days <= 0 || days > MANAGED_MAX_DAYS ? MANAGED_MAX_DAYS : days);
		return neverDelete ? t('backups.retention_never_value') : orNotSet(days);
	}

	let backups = $state<Backup[]>([]);
	let loading = $state(true);
	let creating = $state(false);
	let restoring = $state<string | null>(null);
	let confirmRestore = $state<string | null>(null);
	/**
	 * The live stamped data a restore would take away, read when the confirmation opens:
	 * `'checking'` until the preview answered, and the confirm button stays locked until then.
	 */
	let restoreLoss = $state<{ tables: number; cards: number } | 'unknown' | 'checking' | null>(null);

	/** Counts the openings of the confirmation, so an answer can tell whether it is for the one still open. */
	let restoreOpening = 0;

	async function openRestoreConfirm(backupId: string): Promise<void> {
		const opening = ++restoreOpening;
		restoreLoss = 'checking';
		confirmRestore = backupId;
		const loss = await fetchRestorePreview(getApiBase());
		// Only for this opening, still open: a slow answer lands neither on another backup's
		// confirmation nor on a later opening of the same one.
		if (opening === restoreOpening && confirmRestore === backupId) restoreLoss = loss;
	}
	/** A restore the engine refused for want of a proof of origin, with its reason, awaiting a second yes. */
	let unverified = $state<{ id: string; reason: string; mismatch: boolean } | null>(null);
	/** After a restore that left entries out: what was not written and where it still is (U-132). Stays until closed. */
	let skippedNotice = $state<string[] | null>(null);
	/** After a restore of a backup that left stamped data out: the line saying so. */
	let restoredStampedLine = $state<string | null>(null);
	/** After a restore of a backup that left contained content out: the line saying so. */
	let restoredContainedLine = $state<string | null>(null);
	/** A restore refused by a lock holder the engine cannot check: it names a file to remove on the host, so it stays until closed or the next restore starts. */
	let lockNotice = $state(false);
	/** The lock file the notice names, as the engine calls it. */
	const LOCK_FILE_NAME = '.restore-lock';
	let error = $state('');

	// Backup settings (loaded from config)
	let config = $state<Config>({});
	let configLoading = $state(true);
	let configError = $state('');
	let saving = $state(false);
	let saved = $state(false);
	// A stored retention of 0 ("never delete") can no longer be chosen, but stays until the user
	// picks a number of days (see retentionChangeFromNever). While it is stored, the view says so
	// and offers an empty field for days; the stored 0 itself is re-sent unchanged on every save.
	let neverDelete = $state(false);
	let newDays = $state<number | null>(null);
	/** Days the user entered from "never delete", awaiting the yes that older backups go. */
	let confirmDays = $state<number | null>(null);
	let retentionInput = $state<HTMLInputElement>();

	// The backup plan (`backup-plan.ts`). No control until the engine's answer was read: a control
	// drawn from a guess would let a save replace a plan the page never saw.
	let planView = $state<BackupPlanView>({ kind: 'none' });
	let chosenPlan = $state<BackupPlan>('off');
	/** The plan the owner chose and saved, awaiting the yes; the save is the plan's confirmation. */
	let confirmPlan = $state<BackupPlan | null>(null);
	let savingPlan = $state(false);
	// An unconfirmed row counts as no stored plan: every choice, Off included, can be saved over it.
	const storedPlan = $derived(planView.kind === 'plan' && planView.confirmed ? planView.plan : null);

	function showPlan(view: BackupPlanView): void {
		planView = view;
		if (view.kind === 'plan') chosenPlan = view.plan;
	}

	async function loadPlan() {
		try {
			const res = await fetch(`${getApiBase()}/backups/schedule`);
			showPlan(res.ok ? readBackupPlan(await res.json()) : { kind: 'none' });
		} catch { showPlan({ kind: 'none' }); }
	}

	async function applyPlan() {
		if (confirmPlan === null) return;
		savingPlan = true;
		try {
			const res = await fetch(`${getApiBase()}/backups/schedule`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ plan: confirmPlan })
			});
			await throwIfRefused(res);
			showPlan(readBackupPlan(await res.json()));
			confirmPlan = null;
			addToast(t('backups.plan_saved'), 'success');
		} catch (e) {
			addToast(saveFailedText(e, t('common.save_failed')), 'error');
		}
		savingPlan = false;
	}

	const dateLocale = (): string => (getLocale() === 'de' ? 'de-CH' : 'en-US');
	function formatWhen(iso: string): string {
		return new Date(iso).toLocaleString(dateLocale(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
	}
	// The question names the time, and for a weekly plan the day, where the owner is.
	function confirmText(plan: BackupPlan): string {
		return plan === 'off' ? t(planConfirmKey(plan)) : tf(planConfirmKey(plan), planConfirmVars(plan, new Date(), dateLocale()));
	}

	async function loadBackups() {
		loading = true; error = '';
		try {
			const res = await fetch(`${getApiBase()}/backups`);
			ensureOk(res);
			const data = (await res.json()) as { backups: Backup[] };
			backups = data.backups;
		} catch (e) { error = loadFailedText(e); }
		loading = false;
	}

	async function loadConfig() {
		configLoading = true;
		configError = '';
		// Both directions go through pickBackupConfig (see backup-config.ts). On a failed read the
		// form stays hidden: shown with defaults, a save would overwrite the real settings.
		let failure: unknown;
		const loaded = await fetchBackupConfig(getApiBase(), (cause) => { failure = cause; });
		if (loaded) {
			config = loaded;
			neverDelete = loaded.backup_retention_days === 0;
		} else configError = loadFailedText(failure);
		configLoading = false;
	}

	async function saveConfig(): Promise<boolean> {
		let ok = false;
		saving = true;
		try {
			// Send ONLY the three backup fields — schema is `.strict()`, so any
			// stray response-only field from GET would 400 the whole save.
			const payload: Config = pickBackupConfig(config);
			const res = await fetch(`${getApiBase()}/config`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});
			await throwIfRefused(res);
			ok = true;
			saved = true;
			setTimeout(() => (saved = false), 2000);
		} catch (e) {
			addToast(saveFailedText(e, t('common.save_failed')), 'error');
		}
		saving = false;
		return ok;
	}

	function onSave() {
		if (neverDelete) {
			const change = retentionChangeFromNever(newDays, retentionInput?.validity.badInput === true);
			if (change.kind === 'invalid') { retentionInput?.reportValidity(); return; }
			if (change.kind === 'confirm') { confirmDays = change.days; return; }
		}
		void saveConfig();
	}

	async function applyRetention() {
		if (confirmDays === null) return;
		config.backup_retention_days = confirmDays;
		if (await saveConfig()) {
			neverDelete = false;
			newDays = null;
			confirmDays = null;
		} else {
			// Not saved: the engine still holds 0, so the view goes on showing it.
			config.backup_retention_days = 0;
		}
	}

	async function createBackup() {
		creating = true;
		try {
			const res = await fetch(`${getApiBase()}/backups`, { method: 'POST' });
			const answer = (await res.json().catch(() => null)) as { success?: unknown; code?: unknown } | null;
			if (res.status === 409 && answer?.code === 'erasure_in_progress') {
				addToast(t('backups.create_erasing'), 'error', 12000);
			} else if (res.status === 500 || answer?.success === false) {
				// Not every 5xx: a 502 or 504 is a proxy's, and the backup may still finish. The engine's
				// reason is not shown: it can name files.
				addToast(t(backupFailedKey(managedWayOut())), 'error', 12000);
				// A backup that failed its check is on disk and listed.
				await loadBackups();
			} else {
				ensureOk(res);
				addToast(t('backups.created'), 'success');
				await loadBackups();
			}
		} catch { addToast(t('common.error'), 'error'); }
		creating = false;
	}

	async function restoreBackup(backupId: string, allowUnverified = false) {
		restoring = backupId;
		lockNotice = false;
		// What an earlier restore left out belongs to that backup: a new attempt, whatever it comes to, does not keep it.
		restoredStampedLine = null;
		restoredContainedLine = null;
		try {
			const outcome = await requestRestore(getApiBase(), backupId, allowUnverified);
			unverified = null;
			if (outcome.kind === 'restored') {
				// What the backup left out of stamped data: a muted line of its own, not part of the
				// warning about skipped entries, in the tone the list uses.
				restoredStampedLine = outcome.stampedLeftOut !== undefined ? stampedLeftOutLine(outcome.stampedLeftOut, 'backup', tf) : null;
				restoredContainedLine = outcome.containedLeftOut !== undefined ? containedLeftOutLine(outcome.containedLeftOut, 'restore', tf) : null;
				if (outcome.skipped.length > 0) {
					// A list of paths is not read in a toast's six seconds: it stays in the view instead.
					const encrypted = backups.find((b) => b.backup_id === backupId)?.encrypted === true;
					skippedNotice = restoreSkippedLines(outcome.skipped, outcome.backupPath, encrypted, t, tf);
				} else {
					addToast(t('backups.restore_success'), 'success', 6000);
				}
			} else if (outcome.kind === 'ask') {
				unverified = { id: backupId, reason: outcome.reason, mismatch: outcome.mismatch };
			} else if (outcome.kind === 'running') {
				addToast(t('backups.restore_running'), 'error', 12000);
			} else if (outcome.kind === 'import_running') {
				addToast(t('backups.restore_import_running'), 'error', 12000);
			} else if (outcome.kind === 'lock_unchecked') {
				// It names a file to remove on the host: read in a shell, not in a toast's seconds.
				lockNotice = true;
			} else {
				addToast(outcome.error ?? t('backups.restore_failed'), 'error', 6000);
			}
			await loadBackups();
		} catch {
			addToast(t('backups.restore_failed'), 'error');
		}
		restoring = null;
		confirmRestore = null;
	}

	// The engine sends the totals; an engine from before they existed sends only the `files` list.
	function fileCount(b: Backup): number { return b.file_count ?? b.files?.length ?? 0; }
	function totalBytes(b: Backup): number { return b.total_bytes ?? (b.files ?? []).reduce((s, f) => s + (f.size_bytes ?? 0), 0); }

	function formatSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / 1048576).toFixed(1)} MB`;
	}

	$effect(() => { void loadBackups(); /* catches and sets its error */ void loadConfig(); /* never rejects; a failed read hides the settings and shows an error */ void loadPlan(); /* never rejects; no answer it reads shows no plan control */ void loadManagedStatus(); /* never rejects; picks the way out a coverage notice names */ void loadSettingsViewer(); /* never rejects; a mandate gets the settings as text */ });

	const inputClass = 'w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2 text-sm focus:border-accent focus:outline-none';
	const cardClass = 'rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4';
</script>

<div class="p-6 max-w-4xl mx-auto">
	<a href="/app/settings" class="text-xs text-text-subtle hover:text-text transition-colors">&larr; {t('settings.back')}</a>
	<ViewerUnavailableNotice />
	<div class="flex items-center justify-between mb-4 mt-2">
		<h1 class="text-xl font-light tracking-tight">{t('backups.title')}</h1>
		<!-- Creating a backup and restoring one are the owner's (POST /api/backups is owner-only, a restore
		     admin-only): a mandate sees the list and the settings as text, and the owner gets them once
		     the server said whose session it is. -->
		{#if isOwnerSession()}
		<button onclick={createBackup} disabled={creating}
			class="rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-50">
			{creating ? t('backups.creating') : t('backups.create')}
		</button>
		{/if}
	</div>

	{#if isMandateSession()}
		<div class="mb-4"><OwnerOnlyNotice /></div>
	{/if}

	{#if error}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{error}</div>
	{/if}

	{#if skippedNotice}
		<div class="rounded-[var(--radius-md)] bg-warning/10 border border-warning/20 px-4 py-3 text-sm mb-4" role="status" data-testid="restore-skipped">
			{#each skippedNotice as line}
				<p class="break-words [overflow-wrap:anywhere] mb-1 last:mb-0">{line}</p>
			{/each}
			<button onclick={() => skippedNotice = null}
				class="mt-2 rounded-[var(--radius-sm)] border border-border px-3 py-1 text-xs hover:bg-bg-subtle">
				{t('common.dismiss')}
			</button>
		</div>
	{/if}

	{#if restoredStampedLine || restoredContainedLine}
		<div class="rounded-[var(--radius-md)] border border-border px-4 py-3 text-xs text-text-muted mb-4" role="status" data-testid="restore-stamped-left-out">
			{#if restoredStampedLine}<p class="mb-1">{restoredStampedLine}</p>{/if}
			{#if restoredContainedLine}<p class="mb-1" data-testid="restore-contained-lost">{restoredContainedLine}</p>{/if}
			<button onclick={() => { restoredStampedLine = null; restoredContainedLine = null; }}
				class="mt-1 rounded-[var(--radius-sm)] border border-border px-3 py-1 text-xs hover:bg-bg-subtle">
				{t('common.dismiss')}
			</button>
		</div>
	{/if}

	{#if lockNotice}
		<div class="rounded-[var(--radius-md)] bg-warning/10 border border-warning/20 px-4 py-3 text-sm mb-4" role="status" data-testid="restore-lock-unchecked">
			<!-- The file name is kept on one line: broken at its hyphen it no longer reads as one name. -->
			<p class="break-words">{#each t('backups.restore_lock_unchecked').split(LOCK_FILE_NAME) as part, i (i)}{#if i > 0}<span class="whitespace-nowrap" data-testid="restore-lock-file">{LOCK_FILE_NAME}</span>{/if}{part}{/each}</p>
			<button onclick={() => lockNotice = false}
				class="mt-2 rounded-[var(--radius-sm)] border border-border px-3 py-1 text-xs hover:bg-bg-subtle">
				{t('common.dismiss')}
			</button>
		</div>
	{/if}

	<!-- Backup List -->
	{#if loading}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else if backups.length === 0}
		<p class="text-text-subtle text-sm">{t('backups.no_backups')}</p>
	{:else}
		<div class="space-y-2 mb-8">
			{#each backups as backup}
				{@const coverage = backupCoverageNotice(backup, managedWayOut())}
				<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle px-4 py-3">
					<div class="flex items-center justify-between">
						<span class="text-sm font-mono">{new Date(backup.created_at).toLocaleString(getLocale() === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
						<div class="flex items-center gap-2">
							{#if backup.encrypted}
								<span class="text-xs rounded-[var(--radius-sm)] bg-success/15 text-success px-1.5 py-0.5">{t('backups.encrypted')}</span>
							{/if}
							{#if coverage?.badge}
								<span data-testid="backup-coverage-badge" class="text-xs rounded-[var(--radius-sm)] px-1.5 py-0.5 {coverage.tone === 'warning' ? 'bg-warning/15 text-warning' : 'bg-border text-text-muted'}">{t(coverage.badge)}</span>
							{/if}
							<span class="text-xs text-text-muted">{fileCount(backup)} {t(fileCount(backup) === 1 ? 'backups.files_one' : 'backups.files')}</span>
						</div>
					</div>
					{#if coverage && coverage.lines.length > 0}
						<p data-testid="backup-coverage-line" class="mt-1.5 text-xs {coverage.tone === 'warning' ? 'text-warning' : 'text-text-muted'}">{coverage.lines.map((key) => t(key)).join(' ')}</p>
					{/if}
					{#if coverage?.stamped}
						<p data-testid="backup-stamped-left-out" class="mt-1.5 text-xs text-text-muted">{stampedLeftOutLine(coverage.stamped, 'backup', tf)}</p>
					{/if}
					{#if coverage?.contained}
						<p data-testid="backup-contained-left-out" class="mt-1.5 text-xs text-text-muted">{containedLeftOutLine(coverage.contained, 'backup', tf)}</p>
					{/if}
					<!-- Wraps: the restore's confirmation takes a line of its own, full width. -->
					<div class="flex flex-wrap items-center justify-between gap-y-1.5 mt-1.5">
						<div class="flex gap-2 text-xs text-text-subtle">
							<span>v{backup.version}</span>
							<span>{formatSize(totalBytes(backup))}</span>
						</div>
						{#if !isOwnerSession()}
							<!-- no restore until the server said this is the owner's session -->
						{:else if unverified?.id === backup.backup_id}
							<div class="flex flex-col items-end gap-1.5">
								<span class="text-xs text-warning">{t(unverified.mismatch ? 'backups.restore_mismatch' : 'backups.restore_unverified')}</span>
								<div class="flex items-center gap-2">
									<button
										onclick={() => restoreBackup(backup.backup_id, true)}
										disabled={restoring !== null}
										class="rounded-[var(--radius-sm)] bg-warning/15 border border-warning/30 px-2 py-0.5 text-xs text-warning hover:bg-warning/25 disabled:opacity-50"
									>
										{restoring === backup.backup_id ? t('backups.restoring') : t(unverified.mismatch ? 'backups.restore_anyway' : 'backups.restore_unverified_confirm')}
									</button>
									<button
										onclick={() => unverified = null}
										class="rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-xs text-text-muted hover:text-text"
									>
										{t('backups.cancel')}
									</button>
								</div>
							</div>
						{:else if confirmRestore === backup.backup_id}
							<div class="w-full flex flex-col gap-1.5" data-testid="restore-confirm-block">
								{#if restoreLoss !== null && restoreLoss !== 'checking'}
									<p data-testid="restore-stamped-lost" class="text-xs text-warning">{restoreLoss === 'unknown' ? t('backups.restore_stamped_unknown') : stampedLeftOutLine(restoreLoss, 'restore', tf)}</p>
								{/if}
								<div class="flex flex-wrap items-center justify-end gap-2">
									<span class="text-xs text-warning">{t('backups.restore_confirm')}</span>
									<button
										onclick={() => restoreBackup(backup.backup_id)}
										disabled={restoring !== null || restoreLoss === 'checking'}
										aria-busy={restoreLoss === 'checking'}
										data-testid="restore-confirm"
										class="rounded-[var(--radius-sm)] bg-warning/15 border border-warning/30 px-2 py-0.5 text-xs text-warning hover:bg-warning/25 disabled:opacity-50"
									>
										{restoring === backup.backup_id ? t('backups.restoring') : t('backups.restore')}
									</button>
									<button
										onclick={() => confirmRestore = null}
										class="rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-xs text-text-muted hover:text-text"
									>
										{t('backups.cancel')}
									</button>
								</div>
							</div>
						{:else}
							<button
								onclick={() => openRestoreConfirm(backup.backup_id)}
								disabled={restoring !== null}
								class="rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-xs text-text-muted hover:text-text hover:border-border-hover transition-all disabled:opacity-50"
							>
								{t('backups.restore')}
							</button>
						{/if}
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Backup plan: the owner sets it here and nowhere else; a hosted instance has none -->
	{#if planView.kind === 'plan' && isOwnerSession()}
		<h2 class="text-xs font-mono uppercase tracking-widest text-text-subtle mt-8 mb-3">{t('backups.plan')}</h2>
		<div class={cardClass} data-testid="backup-plan">
			<p id="backup-plan-desc" class="text-xs text-text-muted mb-3">{t('backups.plan_desc')}</p>
			{#if !planView.confirmed}
				<p class="text-xs text-warning mb-3" data-testid="backup-plan-unconfirmed">{t('backups.plan_unconfirmed')}</p>
			{/if}
			<div role="radiogroup" aria-label={t('backups.plan')} aria-describedby="backup-plan-desc" class="flex flex-wrap gap-2">
				{#each BACKUP_PLANS as plan (plan)}
					<button
						role="radio"
						aria-checked={chosenPlan === plan}
						onclick={() => { chosenPlan = plan; confirmPlan = null; }}
						class="rounded-[var(--radius-sm)] border px-3 py-1 text-sm {chosenPlan === plan ? 'border-accent bg-accent/10 text-text' : 'border-border text-text-muted hover:text-text'}"
					>
						{t(planLabelKey(plan))}
					</button>
				{/each}
			</div>
			{#if planView.nextRunAt}
				<p class="mt-3 text-xs text-text-muted" data-testid="backup-plan-next">{tf('backups.plan_next', { when: formatWhen(planView.nextRunAt) })}</p>
			{/if}
			<!-- Present for as long as the card is, so the question is announced when its text appears. -->
			<!-- The warning colour only where backups end: switching off. -->
			<span role="status" class="block text-xs {confirmPlan === 'off' ? 'text-warning' : 'text-text'}">{#if confirmPlan !== null}<span class="block mt-3">{confirmText(confirmPlan)}</span>{/if}</span>
			<div class="mt-3 flex items-center gap-2">
				{#if confirmPlan !== null}
					<button
						onclick={applyPlan}
						disabled={savingPlan}
						class="rounded-[var(--radius-sm)] px-2 py-0.5 text-xs disabled:opacity-50 {confirmPlan === 'off' ? 'bg-warning/15 border border-warning/30 text-warning hover:bg-warning/25' : 'border border-border text-text hover:bg-bg-muted'}"
					>
						{t('backups.retention_apply')}
					</button>
					<button
						onclick={() => (confirmPlan = null)}
						class="rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-xs text-text-muted hover:text-text"
					>
						{t('backups.cancel')}
					</button>
				{:else}
					<button
						onclick={() => (confirmPlan = chosenPlan)}
						disabled={chosenPlan === storedPlan}
						class="rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
					>
						{t('backups.plan_save')}
					</button>
				{/if}
			</div>
		</div>
	{/if}

	<!-- Backup Settings -->
	{#if configError}
		<p role="alert" class="mt-8 text-sm text-danger">{configError}</p>
	{:else if !configLoading}
		<h2 class="text-xs font-mono uppercase tracking-widest text-text-subtle mt-8 mb-3">{t('backups.settings')}</h2>

		{#if isMandateSession()}
			<ReadOnlyRows rows={[
				...(planView.kind === 'plan' ? [{ label: t('backups.plan'), value: t(planLabelKey(planView.plan)) }] : []),
				{ label: t('config.backup_retention'), value: shownRetention() },
				{ label: t('config.backup_encrypt'), value: onOff(config.backup_encrypt) },
			]} />
		{:else}
		<div class="space-y-4">

			<div class={cardClass}>
				<label for="backup-retention" class="block text-sm font-medium mb-1">{t('config.backup_retention')}</label>
				{#if isManaged()}
					<p id="backup-retention-managed" class="text-xs text-text-muted mb-2">{t('backups.retention_managed')}</p>
				{/if}
				{#if neverDelete}
					{#if !isManaged()}<p id="backup-retention-never" class="text-xs text-text-muted mb-2">{t('backups.retention_never')}</p>{/if}
					<input id="backup-retention" type="number" min="1" max="365" step="1" placeholder="30" aria-describedby={isManaged() ? 'backup-retention-managed' : 'backup-retention-never'}
						bind:this={retentionInput} bind:value={newDays} oninput={() => (confirmDays = null)} class="{inputClass} font-mono" />
					<!-- Present for as long as the field is, so the confirmation is announced when its text
					     appears: a live region inserted together with its text often is not. -->
					<span role="status" class="block text-xs text-warning">{#if confirmDays !== null}<span class="block mt-2">{tf(retentionConfirmKey(managedWayOut()), { days: String(confirmDays) })}</span>{/if}</span>
					{#if confirmDays !== null}
						<div class="mt-2 flex flex-col gap-2">
							<div class="flex items-center gap-2">
								<button
									onclick={applyRetention}
									disabled={saving}
									class="rounded-[var(--radius-sm)] bg-warning/15 border border-warning/30 px-2 py-0.5 text-xs text-warning hover:bg-warning/25 disabled:opacity-50"
								>
									{t('backups.retention_apply')}
								</button>
								<button
									onclick={() => (confirmDays = null)}
									class="rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-xs text-text-muted hover:text-text"
								>
									{t('backups.cancel')}
								</button>
							</div>
						</div>
					{/if}
				{:else}
					<input id="backup-retention" type="number" min="1" placeholder="30" aria-describedby={isManaged() ? 'backup-retention-managed' : undefined}
						bind:value={config.backup_retention_days} class="{inputClass} font-mono" />
				{/if}
			</div>

			<div class="{cardClass} flex items-center justify-between">
				<div>
					<p class="text-sm font-medium">{t('config.backup_encrypt')}</p>
					<p class="text-xs text-text-muted mt-1">{t('config.backup_encrypt_desc')}</p>
				</div>
				<button onclick={() => config.backup_encrypt = !config.backup_encrypt} class="relative w-10 h-6 rounded-full transition-colors shrink-0 {config.backup_encrypt ? 'bg-accent' : 'bg-border'}" aria-label="Toggle"><span class="absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform {config.backup_encrypt ? 'translate-x-4' : ''}"></span></button>
			</div>

			<div class="flex items-center gap-3 pt-2">
				<button
					onclick={onSave}
					disabled={saving}
					class="rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
				>
					{saving ? t('settings.saving') : t('settings.save')}
				</button>
				{#if saved}
					<span class="text-sm text-success">{t('settings.saved')}</span>
				{/if}
			</div>
		</div>
		{/if}
	{/if}
</div>
