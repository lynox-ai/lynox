<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { NO_KNOWN_TARGETS } from '../stores/link-policy.js';
	import { t, tf } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import MarkdownRenderer from './MarkdownRenderer.svelte';
	import { isMandateSession, isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import ViewerUnavailableNotice from './settings-readonly/ViewerUnavailableNotice.svelte';

	// DK-UX: when durable memory is on, "Wissen" browses the ACTIVE knowledge_entries +
	// profile/playbook blocks instead of the legacy memory-file namespaces. Editing still
	// goes through chat; REMOVING does not, because the chat path is shut exactly when a
	// user notices a wrong fact (see `retireEntry`). Default false → the legacy UI below
	// renders unchanged.
	const { hasDurableMemory = false }: { hasDurableMemory?: boolean } = $props();

	/** A change the engine refused, with the key of the line to show for it. */
	class ChangeRefused extends Error {
		readonly key: string;
		constructor(key: string) { super(key); this.key = key; }
	}
	/**
	 * The refusal of a memory change: an engine that started without engine.db answers 409 with the
	 * code `engine_less` and gets its own line; any other refusal the generic one.
	 */
	async function changeRefusal(res: Response): Promise<ChangeRefused> {
		const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
		return new ChangeRefused(body?.code === 'engine_less' ? 'memory.change_engine_less' : 'common.save_failed');
	}
	function changeErrorKey(e: unknown): string {
		return e instanceof ChangeRefused ? e.key : 'common.save_failed';
	}

	const namespaces = ['knowledge', 'methods', 'status', 'learnings'] as const;
	let selectedNs = $state<(typeof namespaces)[number]>('knowledge');
	let content = $state<string | null>(null);
	let loading = $state(false);
	let editing = $state(false);
	let editContent = $state('');
	let saving = $state(false);
	let appendText = $state('');
	let deletePattern = $state('');
	let error = $state('');
	let editingIdx = $state<number | null>(null);
	let editingText = $state('');
	// Every change here is the owner's (the routes refuse a mandate): the buttons and fields show
	// only once the server said the session is the owner's. A mandate reads the entries, and once,
	// who changes them.
	const ownerActs = $derived(isOwnerSession());
	const mandate = $derived(isMandateSession());
	void loadSettingsViewer();

	// Knowledge-graph stats surfaced in the Wissen header (M5): a glanceable
	// "how much do I know" summary, mirroring StatusBar's /api/kg/stats panel.
	interface KgStats {
		memoryCount: number;
		entityCount: number;
		relationCount: number;
		communityCount: number;
	}
	let kgStats = $state<KgStats | null>(null);

	async function loadKgStats() {
		try {
			const res = await fetch(`${getApiBase()}/kg/stats`);
			if (res.ok) kgStats = (await res.json()) as KgStats;
		} catch { /* silent — stats are a non-critical header adornment */ }
	}

	// ── DK-UX read-surface state ──
	interface DkEntry { id: string; subjectName: string | null; kind: string; text: string; pinned: boolean; }
	let dkEntries = $state<DkEntry[]>([]);
	let dkProfile = $state('');
	let dkPlaybook = $state('');
	let dkLoading = $state(false);
	let dkError = $state('');
	let dkRetiringId = $state<string | null>(null);

	// A wrong fact has to be removable HERE, not only through chat. `memory_retire` refuses
	// on a turn that read external content — and the taint is conversation-sticky, so once
	// any tool has run, the chat path stays shut for the rest of that conversation. Which is
	// exactly when a user notices a wrong fact: while working. Without this the only recourse
	// is opening a fresh thread and remembering the wording, and a read-only Wissen view that
	// shows a wrong fact you cannot touch is worse than one that never showed it.
	//
	// Retire, not delete: the entry is superseded, not erased. Hard erasure stays with the
	// legacy pattern path (GDPR Art. 17) below, which is a different, louder promise.
	async function retireEntry(entry: DkEntry) {
		// `tf`, not `t(...).replace(...)`: entry text is model- and user-authored, and a `$&`
		// or `$'` in it rewrites the very message the user is agreeing to (see `tf`).
		if (!confirm(tf('knowledge.active.retire_confirm', { text: entry.text }))) return;
		dkRetiringId = entry.id;
		dkError = '';
		try {
			const res = await fetch(`${getApiBase()}/knowledge/entries/${encodeURIComponent(entry.id)}/retire`, {
				method: 'POST'
			});
			// A 404 is not a failure the user can act on — it means the entry is already gone
			// and this list is stale. That happens without any adversary: the agent retires it
			// via `memory_retire`, or a second tab did, and this view loads once and never
			// refreshes. Telling them to try again would be advice that can never succeed, next
			// to a row that stays on screen. Reload instead; the row disappears and they see why.
			if (res.status === 404) { await loadDurable(); return; }
			ensureOk(res);
			await loadDurable();
		} catch {
			dkError = t('knowledge.active.retire_failed');
		} finally {
			// Guarded: a reload may have replaced the list while this was in flight, and an
			// unconditional clear would release a button belonging to a different request.
			if (dkRetiringId === entry.id) dkRetiringId = null;
		}
	}

	async function loadDurable() {
		dkLoading = true;
		dkError = '';
		try {
			const [eRes, bRes] = await Promise.all([
				fetch(`${getApiBase()}/knowledge/entries`),
				fetch(`${getApiBase()}/knowledge/blocks`)
			]);
			ensureOk(eRes);
			ensureOk(bRes);
			const eBody = (await eRes.json()) as { entries: DkEntry[] };
			const bBody = (await bRes.json()) as { profile: string; playbook: string };
			dkEntries = eBody.entries;
			dkProfile = bBody.profile;
			dkPlaybook = bBody.playbook;
		} catch (e) {
			dkError = loadFailedText(e);
		}
		dkLoading = false;
	}

	async function loadNamespace() {
		loading = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/memory/${selectedNs}`);
			ensureOk(res);
			const data = (await res.json()) as { content: string | null };
			content = data.content;
		} catch (e) {
			error = loadFailedText(e);
		}
		loading = false;
		editing = false;
	}

	async function saveEdit() {
		saving = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/memory/${selectedNs}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ content: editContent })
			});
			if (!res.ok) throw await changeRefusal(res);
			await loadNamespace();
		} catch (e) {
			error = t(changeErrorKey(e));
		}
		saving = false;
	}

	async function appendEntry() {
		if (!appendText.trim()) return;
		saving = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/memory/${selectedNs}/append`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ text: '\n' + appendText })
			});
			if (!res.ok) throw await changeRefusal(res);
			appendText = '';
			await loadNamespace();
		} catch (e) {
			error = t(changeErrorKey(e));
		}
		saving = false;
	}


	async function updateEntry(oldLine: string, newText: string) {
		saving = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/memory/${selectedNs}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ old_content: oldLine, new_content: newText })
			});
			if (!res.ok) throw await changeRefusal(res);
			editingIdx = null;
			editingText = '';
			await loadNamespace();
		} catch (e) {
			error = t(changeErrorKey(e));
		}
		saving = false;
	}

	async function erasePattern() {
		const pattern = deletePattern.trim();
		if (!pattern) return;
		// Hard erase by substring (GDPR Art. 17). This is the ONLY user path that reaches
		// content with no visible notebook line — e.g. rows ingested from documents — which
		// the per-entry delete button (bound to rendered lines) cannot target.
		// Same hazard as in `retireEntry`: the pattern is typed by the user and lands in a
		// confirmation dialog, which has to be faithful.
		if (!confirm(tf('memory.erase_pattern_confirm', { pattern }))) return;
		saving = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/memory/${selectedNs}?pattern=${encodeURIComponent(pattern)}`, {
				method: 'DELETE'
			});
			if (!res.ok) throw await changeRefusal(res);
			deletePattern = '';
			await loadNamespace();
		} catch (e) {
			error = t(changeErrorKey(e));
		}
		saving = false;
	}

	async function deleteEntry(line: string) {
		// Erasure is permanent (hard-delete in both stores) and MemoryView was the only
		// destructive action without a confirm. Native confirm matches the rest of the
		// app's destructive-action UX (ApiStoreView, WorkflowLibraryView).
		if (!confirm(t('memory.delete_confirm'))) return;
		saving = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/memory/${selectedNs}?pattern=${encodeURIComponent(line)}`, {
				method: 'DELETE'
			});
			if (!res.ok) throw await changeRefusal(res);
			await loadNamespace();
		} catch (e) {
			error = t(changeErrorKey(e));
		}
		saving = false;
	}

	$effect(() => {
		if (hasDurableMemory) { void loadDurable(); return; }
		void loadNamespace(); /* catches and sets its error */
		editingIdx = null;
	});

	// Load once on mount — KG stats are workspace-wide, not per-namespace. (Legacy only;
	// the DK read-surface has its own entry count.)
	$effect(() => { if (!hasDurableMemory) void loadKgStats(); });
</script>

<div class="p-6 max-w-4xl mx-auto">
<ViewerUnavailableNotice />
{#if mandate}
	<p class="text-sm text-text-muted mb-4">{t('memory.owner_only_notice')}</p>
{/if}
{#if hasDurableMemory}
	<!-- DK-UX read-surface: active durable knowledge. Edits go via chat; a wrong entry can
	     be dropped here, because the chat path refuses on a turn that read external content. -->
	<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-2">
		<h1 class="text-xl font-light tracking-tight">{t('memory.title')}</h1>
		<span class="shrink-0 text-xs font-mono text-text-subtle">{dkEntries.length}&nbsp;{t('knowledge.active.count_label')}</span>
	</div>
	<p class="text-xs text-text-subtle mb-4">{t(mandate ? 'knowledge.active.subtitle_mandate' : 'knowledge.active.subtitle')}</p>

	{#if dkError}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{dkError}</div>
	{/if}

	{#if dkLoading}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else}
		{#if dkProfile.trim() || dkPlaybook.trim()}
			<div class="space-y-3 mb-5">
				{#if dkProfile.trim()}
					<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4">
						<p class="text-[10px] font-mono uppercase tracking-widest text-text-subtle mb-2">{t('knowledge.active.profile')}</p>
						<div class="text-sm text-text leading-relaxed memory-entry-md"><MarkdownRenderer links={NO_KNOWN_TARGETS} content={dkProfile} /></div>
					</div>
				{/if}
				{#if dkPlaybook.trim()}
					<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4">
						<p class="text-[10px] font-mono uppercase tracking-widest text-text-subtle mb-2">{t('knowledge.active.playbook')}</p>
						<div class="text-sm text-text leading-relaxed memory-entry-md"><MarkdownRenderer links={NO_KNOWN_TARGETS} content={dkPlaybook} /></div>
					</div>
				{/if}
			</div>
		{/if}

		{#if dkEntries.length === 0}
			<div class="text-text-subtle text-sm border border-dashed border-border rounded-[var(--radius-md)] px-4 py-6 text-center">
				{t(mandate ? 'knowledge.active.empty_mandate' : 'knowledge.active.empty')}
			</div>
		{:else}
			<div class="space-y-2">
				{#each dkEntries as entry (entry.id)}
					<div class="border border-border rounded-[var(--radius-md)] bg-bg-subtle p-3 space-y-1.5">
						<div class="flex items-center gap-2 text-[10px] text-text-muted font-mono">
							{#if entry.pinned}<span class="rounded-full bg-accent/15 text-accent-text px-1.5">{t('knowledge.active.pinned')}</span>{/if}
							{#if entry.subjectName}<span>→ {entry.subjectName}</span>{/if}
							<span>{entry.kind}</span>
							{#if ownerActs}
							<button
								type="button"
								class="ml-auto -my-1 px-2 py-1 rounded-[var(--radius-sm)] text-text-subtle hover:text-danger hover:bg-danger/10 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-text-subtle disabled:hover:bg-transparent transition-colors"
								disabled={dkRetiringId !== null}
								onclick={() => void retireEntry(entry)}
							>{dkRetiringId === entry.id ? t('knowledge.active.retiring') : t('knowledge.active.retire')}</button>
							{/if}
						</div>
						<p class="text-sm text-text whitespace-pre-wrap leading-relaxed">{entry.text}</p>
					</div>
				{/each}
			</div>
		{/if}

		{#if ownerActs}
			<p class="text-xs text-text-subtle mt-5">{t('knowledge.active.edit_hint')}</p>
		{/if}
	{/if}
{:else}
	<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-4">
		<h1 class="text-xl font-light tracking-tight">{t('memory.title')}</h1>
		{#if kgStats && (kgStats.memoryCount > 0 || kgStats.entityCount > 0)}
			<div class="shrink-0 flex items-center gap-3 text-xs font-mono text-text-subtle">
				<span>{kgStats.memoryCount}&nbsp;{t('status.memories')}</span>
				<span>{kgStats.entityCount}&nbsp;{t('status.entities')}</span>
				<span>{kgStats.relationCount}&nbsp;{t('status.relations')}</span>
			</div>
		{/if}
	</div>

	<div class="mb-6 space-y-2">
		<div class="flex flex-wrap gap-2">
			{#each namespaces as ns}
				<button
					onclick={() => { selectedNs = ns; }}
					title={t(`memory.ns.${ns}`)}
					class="rounded-[var(--radius-sm)] px-3 py-1.5 text-sm transition-all {selectedNs === ns
						? 'bg-accent/10 text-accent-text border border-accent/30'
						: 'text-text-muted hover:text-text border border-transparent'}"
				>
					{ns}
				</button>
			{/each}
		</div>
		<p class="text-xs text-text-subtle">{t(`memory.ns.${selectedNs}`)}</p>
	</div>

	{#if error}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{error}</div>
	{/if}

	{#if loading}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else if editing}
		<div class="space-y-3">
			<textarea
				bind:value={editContent}
				rows="15"
				class="w-full resize-y rounded-[var(--radius-md)] border border-border bg-bg-subtle px-4 py-3 font-mono text-sm text-text outline-none focus:border-border-hover"
			></textarea>
			<div class="flex gap-2">
				<button
					onclick={saveEdit}
					disabled={saving}
					class="rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm text-accent-fg hover:opacity-90 disabled:opacity-50"
				>
					{saving ? t('settings.saving') : t('settings.save')}
				</button>
				<button
					onclick={() => { editing = false; }}
					class="rounded-[var(--radius-sm)] border border-border px-4 py-2 text-sm text-text-muted hover:text-text"
				>
					{t('memory.cancel')}
				</button>
			</div>
		</div>
	{:else if content}
		<!-- Newest first: the document appends chronologically, so reverse for display. -->
		{@const entries = content.split('\n').filter(line => line.trim()).reverse()}
		<p class="text-xs text-text-subtle mb-2">{entries.length}&nbsp;{t('memory.entry_count_label')}</p>
		<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle divide-y divide-border">
			{#each entries as entry, i}
				{@const dateMatch = entry.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*/)}
				{@const date = dateMatch?.[1] ?? ''}
				{@const text = dateMatch ? entry.slice(dateMatch[0].length) : entry}
				<div class="px-4 py-3 group relative">
					{#if editingIdx === i}
						<!-- Inline edit mode -->
						<textarea
							bind:value={editingText}
							rows="3"
							class="w-full resize-none rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-2 text-sm text-text outline-none focus:border-border-hover"
						></textarea>
						<div class="flex gap-2 mt-2">
							<button
								onclick={() => updateEntry(entry, (date ? `[${date}] ` : '') + editingText)}
								disabled={saving}
								class="rounded-[var(--radius-sm)] bg-accent px-3 py-1 text-xs text-accent-fg hover:opacity-90 disabled:opacity-30"
							>{t('common.save')}</button>
							<button
								onclick={() => { editingIdx = null; }}
								class="rounded-[var(--radius-sm)] border border-border px-3 py-1 text-xs text-text-muted hover:text-text"
							>{t('memory.cancel')}</button>
						</div>
					{:else}
						<!-- Display mode — render the stored markdown, not raw source. -->
						<div class="text-sm text-text leading-relaxed pr-16 memory-entry-md">
							<MarkdownRenderer links={NO_KNOWN_TARGETS} content={text} />
						</div>
						{#if date}
							<p class="text-[10px] text-text-subtle mt-1.5 font-mono">{date}</p>
						{/if}
						<!-- Edit + Delete buttons (visible on hover), the owner's only -->
						{#if ownerActs}
						<div class="absolute top-2.5 right-3 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
							<button
								onclick={() => { editingIdx = i; editingText = text; }}
								class="rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-[10px] text-text-muted hover:text-text transition-colors"
							>{t('memory.edit')}</button>
							<button
								onclick={() => deleteEntry(entry)}
								class="rounded-[var(--radius-sm)] border border-danger/30 bg-danger/10 px-2 py-0.5 text-[10px] text-danger hover:bg-danger/20 transition-colors"
							>{t('memory.delete_button')}</button>
						</div>
						{/if}
					{/if}
				</div>
			{/each}
		</div>
	{:else}
		<div class="text-text-subtle text-sm space-y-1">
			<p>{t('memory.no_entries')} {selectedNs}.</p>
			{#if ownerActs}<p class="text-xs">{t('memory.no_entries_hint')}</p>{/if}
		</div>
	{/if}

	{#if ownerActs}
	<div class="mt-6 space-y-3">
		<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4 space-y-3">
			<p class="text-xs font-mono uppercase tracking-widest text-text-subtle">{t('memory.add_entry')}</p>
			<div class="flex gap-2">
				<input
					bind:value={appendText}
					placeholder={t('memory.add_placeholder')}
					class="flex-1 rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-border-hover"
				/>
				<button
					onclick={appendEntry}
					disabled={!appendText.trim() || saving}
					class="shrink-0 rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm text-accent-fg hover:opacity-90 disabled:opacity-50"
				>
					{t('memory.add_button')}
				</button>
			</div>
		</div>

		<div class="rounded-[var(--radius-md)] border border-danger/20 bg-danger/5 p-4 space-y-2">
			<p class="text-xs font-mono uppercase tracking-widest text-text-subtle">{t('memory.erase_pattern_label')}</p>
			<p class="text-xs text-text-muted">{t('memory.erase_pattern_hint')}</p>
			<div class="flex gap-2">
				<input
					bind:value={deletePattern}
					placeholder={t('memory.erase_pattern_placeholder')}
					class="flex-1 rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-danger/40"
				/>
				<button
					onclick={erasePattern}
					disabled={!deletePattern.trim() || saving}
					class="shrink-0 rounded-[var(--radius-sm)] border border-danger/30 bg-danger/10 px-4 py-2 text-sm text-danger hover:bg-danger/20 disabled:opacity-50"
				>
					{t('memory.erase_pattern_button')}
				</button>
			</div>
		</div>

	</div>
	{/if}
{/if}
</div>
