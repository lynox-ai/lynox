<script lang="ts">
	import { linkPolicyOfArtifact, NO_KNOWN_TARGETS, UNCHECKED_WORDS } from '../stores/link-policy.js';
	import type { LinkPolicy } from '../utils/allowed-targets.js';
	import {
		loadArtifacts,
		getArtifacts,
		getArtifact,
		deleteArtifact,
		getIsLoadingArtifacts,
		type Artifact,
		type ArtifactMeta,
	} from '../stores/artifacts.svelte.js';
	import { tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/stores';
	import { t, getLocale } from '../i18n.svelte.js';
	import { loadFailedText } from '../load-failed.js';
	import MarkdownRenderer from './MarkdownRenderer.svelte';
	import { addToast } from '../stores/toast.svelte.js';
	import { printHtmlDocument, printMarkdownDocument } from '../utils/artifact-print.js';
	import { artifactExportDocument, injectArtifactPreview as injectArtifactFit } from '../utils/artifact-frame.js';
	import { svgExportDocument } from '../utils/svg-export.js';
	import { attachArtifactFrame } from '../utils/artifact-frame-host.js';
	import { saveOrShareBlob } from '../utils/save-blob.js';

	let selected = $state<Artifact | null>(null);
	// True when `selected` was opened via the chat deep-link (?id=…) — drives
	// the toolbar back button to return to the chat instead of the gallery.
	let openedFromChat = $state(false);
	let confirmDelete = $state<string | null>(null);
	let deleteDialogRef = $state<HTMLDivElement | null>(null);
	let deleteDialogTrigger: HTMLElement | null = null;
	// $state (not a plain let) so the deep-link $effect re-evaluates its guard
	// when goBack() marks it consumed — otherwise a stale ?id= could race the
	// close and "resurrect" the preview ("Zurück geht nicht").
	let deepLinkConsumed = $state(false);

	const artifacts = $derived(getArtifacts());
	const isLoading = $derived(getIsLoadingArtifacts());

	$effect(() => {
		void loadArtifacts(); /* the store catches and keeps the last list */
	});

	// Deep-link: `/app/artifacts?id=…` (set by MarkdownRenderer's
	// "open-gallery" button on inline markdown artifacts) auto-opens that
	// artifact's preview once the list has loaded. One-shot — re-running
	// loadArtifacts shouldn't keep re-opening the same artifact, and a
	// hard reload (or back-nav after deleting the artifact) shouldn't
	// resurrect the open dialog.
	$effect(() => {
		if (deepLinkConsumed || isLoading || artifacts.length === 0) return;
		const id = $page.url.searchParams.get('id');
		if (!id) return;
		const match = artifacts.find(a => a.id === id);
		if (match) {
			deepLinkConsumed = true;
			// Strip the `?id=` from the URL so reload / back-nav doesn't
			// re-open the same artifact. keepFocus avoids stealing focus from
			// the about-to-mount preview dialog.
			void goto('/app/artifacts', { replaceState: true, keepFocus: true, noScroll: true });
			void openArtifact(match, true);
		}
	});

	// Keep an open preview fresh: when the artifact is edited elsewhere (the
	// agent's artifact_save / edit_file bumps its `version` in the refreshed
	// list), re-fetch its content so the preview never shows a stale render. (F5)
	$effect(() => {
		const open = selected;
		if (!open) return;
		const latest = artifacts.find(a => a.id === open.id);
		if (latest && (latest.version ?? 1) > (open.version ?? 1)) {
			void getArtifact(open.id).then(full => {
				// Only swap in if not older than what's shown — guards the
				// close-then-reopen-same-id race where a stale in-flight fetch
				// could otherwise clobber a freshly-reopened newer copy.
				if (full && selected?.id === full.id && (full.version ?? 1) >= (selected.version ?? 1)) {
					selected = full;
				}
			});
		}
	});

	// Focus dialog when it opens
	$effect(() => {
		if (confirmDelete) {
			void tick().then(() => deleteDialogRef?.focus());
		}
	});

	async function openArtifact(meta: ArtifactMeta, fromChat = false) {
		let failure: unknown;
		const full = await getArtifact(meta.id, (cause) => { failure = cause; });
		if (full) {
			openedFromChat = fromChat;
			selected = full;
		} else {
			addToast(loadFailedText(failure), 'error');
		}
	}

	function closePreview() {
		selected = null;
	}

	// Back action for the fullscreen preview: return to the chat when the
	// artifact was deep-linked from there, otherwise close back to the gallery.
	function goBack() {
		// Block the deep-link $effect from re-opening so the close can't be
		// raced/resurrected (the "Zurück geht nicht" bug).
		deepLinkConsumed = true;
		closePreview();
		if (openedFromChat) {
			// goto('/app') already navigates away from any ?id= URL — one nav.
			void goto('/app');
		} else if ($page.url.searchParams.has('id')) {
			// Gallery case with a lingering ?id=: strip it so a reload/back can't
			// re-open. Single goto; no competing navigation.
			void goto('/app/artifacts', { replaceState: true, keepFocus: true, noScroll: true });
		}
	}

	async function handleDelete(id: string) {
		await deleteArtifact(id);
		confirmDelete = null;
		if (selected?.id === id) selected = null;
	}

	function formatDate(iso: string): string {
		// Date AND time — "updated" without a time read as stale on a doc edited
		// minutes ago (2026-06-04). Locale-aware so it matches the UI.
		const locale = getLocale() === 'de' ? 'de-CH' : 'en-GB';
		return new Date(iso).toLocaleString(locale, {
			day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
		});
	}

	function formatDateTime(iso: string): string {
		return new Date(iso).toLocaleString('de-CH', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
	}


	/** CSP + a default viewport + the fit-to-width script so a wide artifact (A4
	 *  contract / deck) is fully visible on mobile. Logic in artifact-frame.ts. */
	function injectArtifactPreview(html: string): string {
		return injectArtifactFit(html);
	}

	/** The preview frame runs on the sandboxed frame endpoint and gets its document from
	 *  memory once it is ready (utils/artifact-frame-host.ts). */
	function artifactFrame(node: HTMLIFrameElement, html: string): void {
		attachArtifactFrame(node, html);
	}

	function typeIcon(type: string): string {
		if (type === 'mermaid') return '◇';
		if (type === 'svg') return '△';
		if (type === 'csv' || type === 'tsv' || type === 'json' || type === 'text') return '▤';
		return '⬡';
	}

	function mimeFor(type: string): string {
		if (type === 'html') return 'text/html';
		if (type === 'svg') return 'image/svg+xml';
		if (type === 'markdown') return 'text/markdown';
		if (type === 'csv') return 'text/csv';
		if (type === 'tsv') return 'text/tab-separated-values';
		if (type === 'json') return 'application/json';
		return 'text/plain'; // mermaid + text + unknown
	}

	function extensionFor(type: string): string {
		if (type === 'html') return 'html';
		if (type === 'svg') return 'svg';
		if (type === 'markdown') return 'md';
		if (type === 'mermaid') return 'mmd';
		if (type === 'csv') return 'csv';
		if (type === 'tsv') return 'tsv';
		if (type === 'json') return 'json';
		return 'txt'; // text + unknown
	}

	// iOS/Android → the native share sheet ("Save to Files"/"Save to Drive"); a raw
	// <a download> is a dead click on iOS. Desktop → direct download. Same helper as the inline
	// artifact pill's share; the file differs for svg only (the pill gives the html it shows).
	function exportArtifact(a: Artifact) {
		const base = a.title.replace(/\s+/g, '-').toLowerCase();
		// An html file keeps the artifact policy, as the chat's download does (artifactExportDocument).
		// An svg file cannot carry the policy, so it goes out without anything that reaches another
		// address (svgExportDocument). Content it cannot write as such a file (no svg in it, or
		// one that reads back differently once written) goes out as plain text, which a browser
		// opened on it only shows.
		let type = a.type;
		let body = a.content;
		if (a.type === 'html') body = artifactExportDocument(a.content);
		else if (a.type === 'svg') {
			const svg = svgExportDocument(a.content);
			if (svg === null) type = 'text';
			else body = svg;
		}
		void saveOrShareBlob(new Blob([body], { type: mimeFor(type) }), `${base}.${extensionFor(type)}`);
	}

	/** Save as PDF via the browser print pipeline — same path as the inline
	 *  artifact bubble, so the gallery exports identically. */
	// "Drucken" = the browser print pipeline (selectable PDF on desktop). A real
	// one-tap mobile PDF DOWNLOAD is a server-side follow-up (client-side
	// html2canvas can't faithfully render decks / hangs on complex HTML).
	/** The link policy of the open artifact (its chat's, or the run's that saved it), loaded when it
	 *  opens: a print opens a window in the click itself, with no time to ask first. Until it
	 *  arrives, every target is text. */
	let selectedLinks = $state<LinkPolicy>(NO_KNOWN_TARGETS);
	$effect(() => {
		const open = selected;
		selectedLinks = NO_KNOWN_TARGETS;
		if (open === null) return;
		void linkPolicyOfArtifact(open).then((p) => { if (selected === open) selectedLinks = p; });
	});

	function handlePrint(a: Artifact) {
		const ok = a.type === 'markdown'
			? printMarkdownDocument(a.content, a.title, selectedLinks, UNCHECKED_WORDS)
			: printHtmlDocument(a.content);
		if (!ok) addToast(t('artifacts.popup_blocked'), 'error', 5000);
	}

	$effect(() => {
		function handleEscape(e: KeyboardEvent) {
			if (e.key !== 'Escape') return;
			if (confirmDelete) confirmDelete = null;
			else if (selected) goBack();
		}
		window.addEventListener('keydown', handleEscape);
		return () => window.removeEventListener('keydown', handleEscape);
	});
</script>

<div class="flex flex-col h-full">
	<!-- Header -->
	<div class="flex items-center justify-between px-6 py-4 border-b border-border">
		<h1 class="text-lg font-light tracking-tight text-text">{t('artifacts.title')}</h1>
		<span class="text-xs text-text-subtle">{artifacts.length} {t('artifacts.items')}</span>
	</div>

	<!-- Content -->
	<div class="flex-1 overflow-y-auto p-6">
		{#if isLoading}
			<p class="text-text-muted text-sm">{t('artifacts.loading')}</p>
		{:else if artifacts.length === 0}
			<div class="flex flex-col items-center justify-center h-full gap-3 text-center">
				<span class="text-4xl opacity-20">⬡</span>
				<p class="text-text-muted text-sm max-w-xs">{t('artifacts.empty')}</p>
			</div>
		{:else}
			<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
				{#each artifacts as artifact (artifact.id)}
					<div
						class="group relative text-left rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4 transition-colors hover:border-accent/40 hover:bg-bg-muted cursor-pointer w-full"
						role="button"
						tabindex="0"
						onclick={() => openArtifact(artifact)}
						onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openArtifact(artifact); /* never rejects; a failed open is reported */ } }}
					>
						<div class="flex items-start gap-3">
							<span class="text-accent-text text-lg mt-0.5 opacity-60">{typeIcon(artifact.type)}</span>
							<div class="min-w-0 flex-1">
								<h3 class="text-sm font-medium text-text truncate">{artifact.title}</h3>
								{#if artifact.description}
									<p class="text-xs text-text-muted mt-1 line-clamp-2">{artifact.description}</p>
								{/if}
								<div class="flex items-center gap-2 mt-2">
									<span class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{artifact.type}</span>
									{#if (artifact.version ?? 1) > 1}
										<span class="text-[10px] font-mono text-text-subtle" title={t('artifacts.version_hint')}>v{artifact.version}</span>
									{/if}
									<span class="text-[10px] text-text-subtle">{formatDate(artifact.updatedAt)}</span>
									{#if artifact.lostOnSave}
										<span class="text-[10px] text-warning" data-testid="artifact-lost-badge">{t('artifacts.lost_badge')}</span>
									{/if}
								</div>
							</div>
						</div>

						<!-- Delete button -->
						<button
							type="button"
							class="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity text-text-subtle hover:text-danger text-xs p-1"
							onclick={(e) => { e.stopPropagation(); deleteDialogTrigger = e.currentTarget as HTMLElement; confirmDelete = artifact.id; }}
							title={t('artifacts.delete')}
						>✕</button>
					</div>
				{/each}
			</div>
		{/if}
	</div>
</div>

<!-- Delete confirmation -->
{#if confirmDelete}
	<div
		bind:this={deleteDialogRef}
		class="fixed inset-0 z-[9998] bg-bg-overlay/60 flex items-center justify-center"
		role="dialog" aria-modal="true" tabindex="-1"
		onclick={(e) => { if (e.target === e.currentTarget) { confirmDelete = null; deleteDialogTrigger?.focus(); } }}
		onkeydown={(e) => { if (e.key === 'Escape') { confirmDelete = null; deleteDialogTrigger?.focus(); } }}
		style="padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);"
	>
		<div class="bg-bg border border-border rounded-[var(--radius-md)] p-6 max-w-sm mx-4 space-y-4">
			<p class="text-sm text-text">{t('artifacts.confirm_delete')}</p>
			<div class="flex gap-3 justify-end">
				<button type="button" class="text-xs text-text-muted hover:text-text px-3 py-1.5" onclick={() => { confirmDelete = null; deleteDialogTrigger?.focus(); }}>{t('artifacts.cancel')}</button>
				<button type="button" class="text-xs text-danger hover:opacity-80 border border-danger/30 rounded-[var(--radius-sm)] px-3 py-1.5" onclick={() => handleDelete(confirmDelete!)}>{t('artifacts.delete')}</button>
			</div>
		</div>
	</div>
{/if}

<!-- Fullscreen preview -->
{#if selected}
	<div class="fixed inset-0 z-[9999] bg-bg flex flex-col" role="dialog" aria-modal="true" aria-label={selected.title} style="padding-top: env(safe-area-inset-top, 0px); padding-bottom: env(safe-area-inset-bottom, 0px);">
		<!-- Toolbar -->
		<div class="flex items-center gap-3 px-4 md:px-5 py-3 border-b border-border bg-bg-subtle shrink-0">
			<button type="button" class="text-text-muted hover:text-text text-sm py-2 pr-3 pl-1 -ml-1 min-h-[2.75rem] flex items-center shrink-0" onclick={goBack}>← {openedFromChat ? t('artifacts.back_to_chat') : t('artifacts.back')}</button>
			<h2 class="text-sm font-medium text-text flex-1 truncate">{selected.title}</h2>
			<!-- eslint-disable-next-line svelte/no-useless-mustaches -- the mustache keeps the leading space, which Svelte trims at the start of an {#if} block -->
			<span class="hidden sm:inline text-[10px] text-text-subtle whitespace-nowrap">{t('artifacts.updated')} {formatDateTime(selected.updatedAt)}{#if selected.version && selected.version > 1}{' · '}v{selected.version}{/if}</span>
			<span class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{selected.type}</span>
			{#if !selected.lostOnSave && (selected.type === 'html' || selected.type === 'markdown')}
				<!-- Print = selectable PDF on desktop; hidden on mobile where iOS
				     blocks auto-print (a real mobile PDF download is a server-side
				     follow-up). Mobile keeps "Teilen" (share sheet → Save to Files). -->
				<button type="button" class="text-xs text-text-muted hover:text-text border border-border rounded-[var(--radius-sm)] px-3 py-1 hidden sm:inline-block" onclick={() => handlePrint(selected!)}>{t('artifacts.print')}</button>
			{/if}
			{#if !selected.lostOnSave}
				<button type="button" class="text-xs text-text-muted hover:text-text border border-border rounded-[var(--radius-sm)] px-3 py-1" onclick={() => exportArtifact(selected!)}>{t('artifacts.share')}</button>
			{/if}
		</div>

		<!-- Artifact content -->
		<div class="flex-1 overflow-hidden">
			{#if selected.lostOnSave}
				<!-- The file holds the engine's placeholder, an English note addressed to the
				     model, not a document: show what happened instead of rendering it. -->
				<div class="p-6 overflow-auto h-full bg-bg">
					<div class="max-w-xl mx-auto rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 p-4 space-y-2" role="status" data-testid="artifact-lost-notice">
						<p class="text-sm font-medium text-text">{t('artifacts.lost_title')}</p>
						<p class="text-sm text-text-muted">{t('artifacts.lost_body')}</p>
					</div>
				</div>
			{:else if selected.type === 'html' || selected.type === 'svg'}
				<!-- A new version gets a new frame: the frame takes its document once. -->
				{#key `${selected.id}:${selected.version ?? 1}`}
					<iframe
						use:artifactFrame={injectArtifactPreview(selected.content)}
						sandbox="allow-scripts"
						class="w-full h-full border-none bg-bg-elevated"
						title={selected.title}
					></iframe>
				{/key}
			{:else if selected.type === 'mermaid'}
				<div class="p-6 overflow-auto h-full">
					{#await linkPolicyOfArtifact(selected)}
						<MarkdownRenderer links={NO_KNOWN_TARGETS} stamped={selected.stamped === true} content={'```mermaid\n' + selected.content + '\n```'} />
					{:then policy}
						<MarkdownRenderer links={policy} stamped={selected.stamped === true} content={'```mermaid\n' + selected.content + '\n```'} />
					{/await}
				</div>
			{:else if selected.type === 'markdown'}
				<div class="p-6 overflow-auto h-full bg-bg">
					<article class="max-w-3xl mx-auto">
						{#await linkPolicyOfArtifact(selected)}
							<MarkdownRenderer links={NO_KNOWN_TARGETS} stamped={selected.stamped === true} content={selected.content} />
						{:then policy}
							<MarkdownRenderer links={policy} stamped={selected.stamped === true} content={selected.content} />
						{/await}
					</article>
				</div>
			{:else}
				<!-- Data-file artifacts (csv/tsv/json/text) + any unknown type:
				     raw text preview. The toolbar Export button downloads the
				     real file via mimeFor()/extensionFor(). -->
				<div class="p-6 overflow-auto h-full bg-bg">
					<pre class="text-xs font-mono text-text-muted whitespace-pre">{selected.content}</pre>
				</div>
			{/if}
		</div>
	</div>
{/if}
